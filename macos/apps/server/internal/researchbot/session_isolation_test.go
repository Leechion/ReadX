package researchbot

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"cbctv2/server/internal/ai"
)

func TestWorkChannelIsolationProtectsPrivateDM(t *testing.T) {
	eng, grp := newTestPipelineEngine(t)
	ctx := context.Background()

	eng.testLLM = func(ctx context.Context, bot Bot, messages []ai.Message, onDelta func(string)) (string, string, string, error) {
		if onDelta != nil {
			onDelta("isolated-work-reply")
		}
		return "isolated-work-reply", "test", "mock", nil
	}

	// Seed existing 1v1 DM history with Scout
	scout, _ := eng.Store().GetBot(ctx, "scout")
	origPart := scout.CurrentPartID
	dmUser := Message{
		ID: newID("msg"), ChatKind: ChatKindBot, ChatID: scout.ID, PartID: origPart,
		SenderKind: "user", SenderID: "user", SenderName: "你", Content: "私聊历史第1条", Status: "done", CreatedAt: nowISO(),
	}
	if err := eng.Store().InsertMessage(ctx, &dmUser); err != nil {
		t.Fatalf("insert dm: %v", err)
	}

	// Chief delegates work to Scout inside the research group
	chief, _ := eng.Store().GetBot(ctx, "chief")
	parentWork, _ := eng.Coord().CreateWork(ctx, chief.ID, grp.ID, "group_request", "user", "调研 CBCT 文献")
	out, _, _, err := eng.executeTool(ctx, chief, grp, &parentWork, "delegate_work", map[string]any{
		"to":         "scout",
		"goal":       "检索最近 5 篇 CBCT 论文",
		"deliver_to": "caller",
	})
	if err != nil || !strings.Contains(out, "isolated-work-reply") {
		t.Fatalf("delegate_work failed: err=%v out=%s", err, out)
	}

	// 1. Scout's 1v1 DM must remain completely untouched (still only the original user DM)
	dmMsgs, err := eng.Store().ListMessages(ctx, ChatKindBot, scout.ID, origPart, 50)
	if err != nil {
		t.Fatalf("list dm: %v", err)
	}
	if len(dmMsgs) != 1 || dmMsgs[0].Content != "私聊历史第1条" {
		t.Fatalf("private DM was polluted by delegated work! got %d msgs: %+v", len(dmMsgs), dmMsgs)
	}
	// 2. Scout's CurrentPartID must not be rotated by background tasks
	scoutAfter, _ := eng.Store().GetBot(ctx, "scout")
	if scoutAfter.CurrentPartID != origPart {
		t.Fatalf("scout CurrentPartID changed from %q to %q", origPart, scoutAfter.CurrentPartID)
	}
	// 3. Delegated work messages must reside strictly in chat_kind='work'
	works, _ := eng.Coord().ListWorks(ctx)
	var childWorkID string
	for _, w := range works {
		if w.BotID == "scout" && w.Kind == "delegated" {
			childWorkID = w.WorkID
			break
		}
	}
	if childWorkID == "" {
		t.Fatalf("expected delegated child work for scout")
	}
	workMsgs, err := eng.Store().ListMessages(ctx, ChatKindWork, childWorkID, "main", 20)
	if err != nil || len(workMsgs) == 0 {
		t.Fatalf("expected messages in chat_kind=work for %s, got %d err=%v", childWorkID, len(workMsgs), err)
	}
}

func TestConcurrentDMAndGroupRunsScopedStop(t *testing.T) {
	eng, grp := newTestPipelineEngine(t)
	ctx := context.Background()

	workStarted := make(chan struct{})
	dmStarted := make(chan struct{})
	releaseWork := make(chan struct{})

	eng.testLLM = func(callCtx context.Context, bot Bot, messages []ai.Message, onDelta func(string)) (string, string, string, error) {
		last := messages[len(messages)-1].Content
		if strings.HasPrefix(last, "GROUP_TASK_MARKER") {
			close(workStarted)
			select {
			case <-releaseWork:
				return "group-work-completed", "test", "mock", nil
			case <-callCtx.Done():
				return "", "test", "mock", callCtx.Err()
			}
		}
		close(dmStarted)
		<-callCtx.Done()
		return "", "test", "mock", callCtx.Err()
	}

	scout, _ := eng.Store().GetBot(ctx, "scout")
	workA, _ := eng.Coord().CreateWork(ctx, scout.ID, grp.ID, "delegated", "caller", "GROUP_TASK_MARKER")
	workB, _ := eng.Coord().CreateWork(ctx, scout.ID, "", "user", "user", "DM_TASK_MARKER")

	var wg sync.WaitGroup
	var errA, errB error
	var replyA string
	wg.Add(2)
	go func() {
		defer wg.Done()
		replyA, errA = eng.runBotTurn(context.Background(), ChatKindWork, workA.WorkID, "main", *scout, grp, &workA, "GROUP_TASK_MARKER")
	}()
	go func() {
		defer wg.Done()
		_, errB = eng.runBotTurn(context.Background(), ChatKindBot, scout.ID, scout.CurrentPartID, *scout, nil, &workB, "DM_TASK_MARKER")
	}()

	<-workStarted
	<-dmStarted

	// Both runs of Scout must be visible simultaneously in SessionRunRegistry
	acts := eng.snapshotActivities()
	scoutCount := 0
	for _, a := range acts {
		if a.BotID == "scout" && a.State == "work" {
			scoutCount++
		}
	}
	if scoutCount != 2 {
		t.Fatalf("expected 2 concurrent active slots for scout, got %d (%+v)", scoutCount, acts)
	}

	// Scoped stop on Scout's 1v1 DM MUST cancel ONLY DM run_B, leaving group work_A alive!
	stopped := eng.StopBotScoped(ctx, scout.ID, ChatKindBot, scout.ID, scout.CurrentPartID, "")
	if stopped != 1 {
		t.Fatalf("expected StopBotScoped to stop 1 DM run, stopped %d", stopped)
	}

	// Give cancellation a moment, then release group work_A
	time.Sleep(30 * time.Millisecond)
	close(releaseWork)
	wg.Wait()

	if errB == nil {
		t.Fatalf("expected DM run_B to be cancelled")
	}
	if errA != nil || replyA != "group-work-completed" {
		t.Fatalf("expected group work_A to survive DM stop and complete cleanly, got reply=%q err=%v", replyA, errA)
	}
}

func TestMemoryTailIsolatesPrivateFromGroupAndShowsReadOnlyStatus(t *testing.T) {
	eng, grp := newTestPipelineEngine(t)
	ctx := context.Background()

	_, _ = eng.Store().AddMemory(ctx, "group", grp.ID, "GROUP_SECRET_PROTOCOL", "note")
	_, _ = eng.Store().AddMemory(ctx, "bot", "scout", "PRIVATE_USER_PREF", "preference")
	_, _ = eng.Coord().CreateWork(ctx, "scout", grp.ID, "delegated", "caller", "正在检索2026年CBCT顶会文献")

	scout, _ := eng.Store().GetBot(ctx, "scout")

	dmTail := eng.buildMemoryTail(ctx, ChatKindBot, *scout, grp)
	if strings.Contains(dmTail, "GROUP_SECRET_PROTOCOL") {
		t.Fatalf("private DM memory tail leaked group memory:\n%s", dmTail)
	}
	if !strings.Contains(dmTail, "PRIVATE_USER_PREF") {
		t.Fatalf("private DM memory tail missing bot private memory:\n%s", dmTail)
	}
	if !strings.Contains(dmTail, "Background Active Works") || !strings.Contains(dmTail, "CBCT顶会文献") {
		t.Fatalf("private DM memory tail missing read-only active work status:\n%s", dmTail)
	}

	workTail := eng.buildMemoryTail(ctx, ChatKindWork, *scout, grp)
	if strings.Contains(workTail, "PRIVATE_USER_PREF") {
		t.Fatalf("work channel memory tail leaked private bot memory:\n%s", workTail)
	}
	if !strings.Contains(workTail, "GROUP_SECRET_PROTOCOL") {
		t.Fatalf("work channel memory tail missing group memory:\n%s", workTail)
	}
}
