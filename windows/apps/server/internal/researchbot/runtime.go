package researchbot

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"cbctv2/server/internal/autoresearch"
)

// sessionRunEntry tracks a single isolated bot execution slot keyed by (botID, sessionKey, runID).
type sessionRunEntry struct {
	RunID      string
	SlotKey    string
	BotID      string
	ChatKind   ChatKind
	ChatID     string
	PartID     string
	SessionKey string
	WorkID     string
	Cancel     context.CancelFunc
	Activity   BotRuntimeActivity
}

// SessionRunRegistry isolates concurrent runs of the same Bot across different sessions
// (e.g. a background group/work run and a foreground 1v1 DM run) so neither cancels nor overwrites the other.
type SessionRunRegistry struct {
	mu   sync.RWMutex
	runs map[string]*sessionRunEntry // keyed by runID
}

func newSessionRunRegistry() *SessionRunRegistry {
	return &SessionRunRegistry{runs: make(map[string]*sessionRunEntry)}
}

func (r *SessionRunRegistry) Register(botID string, chatKind ChatKind, chatID, partID, workID string, cancel context.CancelFunc, act BotRuntimeActivity) (runID string, slotKey string) {
	runID = newID("run")
	sk := BuildSessionKey(chatKind, chatID, partID)
	slotKey = botID + "|" + sk
	act.BotID = botID
	act.ChatKind = string(chatKind)
	act.ChatID = chatID
	act.PartID = partID
	act.SessionKey = sk
	act.RunID = runID
	r.mu.Lock()
	r.runs[runID] = &sessionRunEntry{
		RunID:      runID,
		SlotKey:    slotKey,
		BotID:      botID,
		ChatKind:   chatKind,
		ChatID:     chatID,
		PartID:     partID,
		SessionKey: sk,
		WorkID:     workID,
		Cancel:     cancel,
		Activity:   act,
	}
	r.mu.Unlock()
	return runID, slotKey
}

func (r *SessionRunRegistry) UpdateActivity(runID string, act BotRuntimeActivity) (BotRuntimeActivity, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	entry, ok := r.runs[runID]
	if !ok {
		return act, false
	}
	act.BotID = entry.BotID
	act.ChatKind = string(entry.ChatKind)
	act.ChatID = entry.ChatID
	act.PartID = entry.PartID
	act.SessionKey = entry.SessionKey
	act.RunID = entry.RunID
	if act.RoomID == "" {
		act.RoomID = entry.Activity.RoomID
	}
	if act.WorkID == "" {
		act.WorkID = entry.WorkID
	}
	entry.Activity = act
	return act, true
}

func (r *SessionRunRegistry) HasGroupRuns(groupID string) bool {
	gid := strings.TrimSpace(groupID)
	if gid == "" {
		return false
	}
	scopedPrefix := gid + "::"
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, entry := range r.runs {
		if (entry.ChatKind == ChatKindGroup && entry.ChatID == gid) ||
			(entry.ChatKind == ChatKindBot && strings.HasPrefix(entry.ChatID, scopedPrefix)) ||
			entry.Activity.RoomID == gid {
			return true
		}
	}
	return false
}

func (r *SessionRunRegistry) Finish(runID string) (BotRuntimeActivity, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	entry, ok := r.runs[runID]
	if !ok {
		return BotRuntimeActivity{}, false
	}
	delete(r.runs, runID)
	return BotRuntimeActivity{
		BotID:      entry.BotID,
		ChatKind:   string(entry.ChatKind),
		ChatID:     entry.ChatID,
		PartID:     entry.PartID,
		SessionKey: entry.SessionKey,
		RunID:      entry.RunID,
		RoomID:     entry.Activity.RoomID,
		WorkID:     entry.WorkID,
		State:      "idle",
	}, true
}

func (r *SessionRunRegistry) Snapshot() []BotRuntimeActivity {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]BotRuntimeActivity, 0, len(r.runs))
	for _, entry := range r.runs {
		out = append(out, entry.Activity)
	}
	return out
}

func (r *SessionRunRegistry) CancelMatching(botID string, chatKind ChatKind, chatID, partID, runID string) (stoppedWorkIDs []string, idleActs []BotRuntimeActivity) {
	r.mu.Lock()
	var matched []*sessionRunEntry
	for _, entry := range r.runs {
		if runID != "" {
			if entry.RunID != runID {
				continue
			}
		} else {
			if botID != "" && entry.BotID != botID {
				continue
			}
			if chatKind != "" && entry.ChatKind != chatKind {
				continue
			}
			if chatID != "" && entry.ChatID != chatID {
				continue
			}
			if partID != "" && entry.PartID != partID {
				continue
			}
		}
		matched = append(matched, entry)
	}
	for _, entry := range matched {
		delete(r.runs, entry.RunID)
		if entry.WorkID != "" {
			stoppedWorkIDs = append(stoppedWorkIDs, entry.WorkID)
		}
		idleActs = append(idleActs, BotRuntimeActivity{
			BotID:      entry.BotID,
			ChatKind:   string(entry.ChatKind),
			ChatID:     entry.ChatID,
			PartID:     entry.PartID,
			SessionKey: entry.SessionKey,
			RunID:      entry.RunID,
			RoomID:     entry.Activity.RoomID,
			WorkID:     entry.WorkID,
			State:      "idle",
		})
	}
	r.mu.Unlock()
	for _, entry := range matched {
		if entry.Cancel != nil {
			entry.Cancel()
		}
	}
	return stoppedWorkIDs, idleActs
}

func (r *SessionRunRegistry) CancelGroup(groupID string) (stoppedWorkIDs []string, idleActs []BotRuntimeActivity) {
	gid := strings.TrimSpace(groupID)
	if gid == "" {
		return nil, nil
	}
	scopedPrefix := gid + "::"
	r.mu.Lock()
	var matched []*sessionRunEntry
	for _, entry := range r.runs {
		inGroupChat := entry.ChatKind == ChatKindGroup && entry.ChatID == gid
		inScopedBotChat := entry.ChatKind == ChatKindBot && strings.HasPrefix(entry.ChatID, scopedPrefix)
		inRoom := entry.Activity.RoomID == gid
		if inGroupChat || inScopedBotChat || inRoom {
			matched = append(matched, entry)
		}
	}
	for _, entry := range matched {
		delete(r.runs, entry.RunID)
		if entry.WorkID != "" {
			stoppedWorkIDs = append(stoppedWorkIDs, entry.WorkID)
		}
		idleActs = append(idleActs, BotRuntimeActivity{
			BotID:      entry.BotID,
			ChatKind:   string(entry.ChatKind),
			ChatID:     entry.ChatID,
			PartID:     entry.PartID,
			SessionKey: entry.SessionKey,
			RunID:      entry.RunID,
			RoomID:     entry.Activity.RoomID,
			WorkID:     entry.WorkID,
			State:      "idle",
		})
	}
	r.mu.Unlock()
	for _, entry := range matched {
		if entry.Cancel != nil {
			entry.Cancel()
		}
	}
	return stoppedWorkIDs, idleActs
}

type Engine struct {
	dataRoot string
	store    *Store
	coord    *CoordinationStore
	bus      *EventBus
	hooks    ExternalHooks
	testLLM  LLMCaller

	runs *SessionRunRegistry

	epochMu    sync.Mutex
	groupEpoch map[string]uint64

	rosterMu      sync.Mutex
	rosterPending bool

	approvalMu       sync.Mutex
	pendingApprovals map[string]*pendingApproval
	sessionGrants    map[string]map[string]bool
}

func (e *Engine) currentGroupEpoch(groupID string) uint64 {
	gid := strings.TrimSpace(groupID)
	if gid == "" {
		return 0
	}
	e.epochMu.Lock()
	defer e.epochMu.Unlock()
	if e.groupEpoch == nil {
		e.groupEpoch = make(map[string]uint64)
	}
	return e.groupEpoch[gid]
}

func (e *Engine) bumpGroupEpoch(groupID string) uint64 {
	gid := strings.TrimSpace(groupID)
	if gid == "" {
		return 0
	}
	e.epochMu.Lock()
	defer e.epochMu.Unlock()
	if e.groupEpoch == nil {
		e.groupEpoch = make(map[string]uint64)
	}
	e.groupEpoch[gid]++
	return e.groupEpoch[gid]
}

func NewEngine(db *sql.DB, dataRoot string, hooks ExternalHooks) (*Engine, error) {
	// dsbot → researchbot：把老数据目录搬到新位置，必须在任何读写之前。
	MigrateLegacyDataDir(dataRoot)
	store, err := NewStore(db, dataRoot)
	if err != nil {
		return nil, err
	}
	eng := &Engine{
		dataRoot:         dataRoot,
		store:            store,
		coord:            NewCoordinationStore(db),
		bus:              NewEventBus(),
		hooks:            hooks,
		runs:             newSessionRunRegistry(),
		groupEpoch:       make(map[string]uint64),
		pendingApprovals: make(map[string]*pendingApproval),
		sessionGrants:    make(map[string]map[string]bool),
	}
	store.onBeforeDeleteGroup = func(ctx context.Context, groupID string) {
		eng.StopGroupWithNotice(ctx, groupID, false)
	}
	eng.EnsureInitialBotSkillAssignments(context.Background())
	eng.EnsureResearchTeamUpgraded(context.Background())
	eng.EnsureDefaultPermissionUpgraded(context.Background())
	return eng, nil
}

// EnsureInitialBotSkillAssignments runs automatic role-based assignment once
// when existing bots have not been initialized with per-bot SkillIDs yet.
func (e *Engine) EnsureInitialBotSkillAssignments(ctx context.Context) {
	prefs, err := e.store.GetPrefs(ctx)
	if err != nil || prefs.SkillsAssignedInit {
		return
	}
	bots, err := e.store.ListBots(ctx)
	if err != nil || len(bots) == 0 {
		return
	}
	skills := e.ListInstalledSkills(ctx)
	if len(skills) == 0 {
		return
	}
	for _, b := range bots {
		if len(b.SkillIDs) > 0 {
			prefs.SkillsAssignedInit = true
			_ = e.store.SavePrefs(ctx, prefs)
			return
		}
	}
	_, _ = e.AutoAssignSkillsByRole(ctx)
}

// EnsureResearchTeamUpgraded seamlessly upgrades legacy 6-Bot research groups
// to the 7-Bot AutoResearch team by adding Writer (论文执笔) once on startup,
// without overwriting any existing Bot configurations or chat histories.
func (e *Engine) EnsureResearchTeamUpgraded(ctx context.Context) {
	prefs, err := e.store.GetPrefs(ctx)
	if err != nil || prefs.ResearchTeamV7Upgraded {
		return
	}
	groups, err := e.store.ListGroups(ctx)
	if err != nil || len(groups) == 0 {
		return
	}
	var researchGroups []Group
	for _, g := range groups {
		if g.IsResearchGroup() {
			researchGroups = append(researchGroups, g)
		}
	}
	if len(researchGroups) == 0 {
		return
	}

	now := nowISO()
	writer, _ := e.store.GetBot(ctx, "writer")
	if writer == nil {
		writer, _ = e.store.GetBot(ctx, "Writer")
	}
	writerCreated := false
	if writer == nil {
		w := Bot{
			ID:               "writer",
			Name:             "Writer",
			Role:             "论文执笔",
			Shape:            "acorn",
			Color:            "blue",
			Instructions:     "论文执笔（Writer）：物理沙箱严格锁定在 manuscript/ 目录，负责同步撰写 manuscript.md 与模块化 LaTeX 工程（main.tex / sections/*.tex），完成后必须调用 verify_manuscript_grounding 通过引用白名单与数值一致性双闸门核验。",
			Effort:           "medium",
			PermissionPreset: "full",
			CurrentPartID:    "part_1",
			Parts:            []ChatPart{{ID: "part_1", Title: "初始会话", CreatedAt: now}},
			CreatedAt:        now,
			UpdatedAt:        now,
		}
		if err := e.store.SaveBot(ctx, w); err == nil {
			writer = &w
			writerCreated = true
		}
	}
	if writer == nil {
		return
	}

	// Assign default role skills only to the newly created Writer without touching other Bots.
	if writerCreated {
		if bots, bErr := e.store.ListBots(ctx); bErr == nil {
			if skills := e.ListInstalledSkills(ctx); len(skills) > 0 {
				assignments := BuildRoleSkillAssignments(bots, skills)
				if wSkills := assignments[writer.ID]; len(wSkills) > 0 {
					writer.SkillIDs = wSkills
					_ = e.store.SaveBot(ctx, *writer)
				}
			}
		}
	}

	for _, g := range researchGroups {
		hasWriter := false
		for _, mid := range g.Members {
			if mid == writer.ID || strings.EqualFold(mid, "writer") {
				hasWriter = true
				break
			}
		}
		changed := false
		if !hasWriter {
			g.Members = append(g.Members, writer.ID)
			changed = true
		}
		if g.PipelineStage == "" {
			g.PipelineStage = "topic_scoping"
			changed = true
		}
		if g.AutoPilot == "" {
			g.AutoPilot = "full_auto"
			changed = true
		}
		if strings.TrimSpace(g.Notice) == "" || !strings.Contains(g.Notice, "Writer") {
			g.Notice = "7-Bot 全自动对话式科研团队：Chief 总管、Scout 文献、Architect 方案、Engineer 写码、Runner 零 Token 算力、Critic 对抗审稿、Writer 论文执笔。"
			changed = true
		}
		if changed {
			g.UpdatedAt = now
			_ = e.store.SaveGroup(ctx, g)
		}
	}

	prefs.ResearchTeamV7Upgraded = true
	_ = e.store.SavePrefs(ctx, prefs)
}

// StartScheduler launches a lightweight periodic runner for active DS-Bot scheduled tasks.
func (e *Engine) StartScheduler(ctx context.Context) {
	ticker := time.NewTicker(30 * time.Second)
	go func() {
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				e.runDueSchedules(ctx)
			}
		}
	}()
}

func (e *Engine) runDueSchedules(ctx context.Context) {
	list, err := e.store.ListSchedules(ctx)
	if err != nil {
		return
	}
	now := time.Now().UTC()
	for _, sc := range list {
		if !sc.Active || sc.NextRunAt == "" {
			continue
		}
		due, err := time.Parse(time.RFC3339Nano, sc.NextRunAt)
		if err != nil {
			due, err = time.Parse(time.RFC3339, sc.NextRunAt)
		}
		if err != nil || now.Before(due) {
			continue
		}
		if sc.TargetKind == "bot" {
			if tb, _ := e.store.GetBot(ctx, sc.TargetID); tb != nil {
				if tb.PresenceStatus == "dnd" {
					sc.LastRunAt = now.Format(time.RFC3339Nano)
					sc.NextRunAt = now.Add(time.Duration(max(60, sc.IntervalSec)) * time.Second).Format(time.RFC3339Nano)
					sc.LastStatus = "skipped_dnd"
					_, _ = e.store.SaveSchedule(ctx, sc)
					continue
				}
				if tb.PresenceStatus == "focus" {
					sc.LastRunAt = now.Format(time.RFC3339Nano)
					sc.NextRunAt = now.Add(time.Duration(max(60, sc.IntervalSec)) * time.Second).Format(time.RFC3339Nano)
					sc.LastStatus = "deferred_focus"
					_, _ = e.store.SaveSchedule(ctx, sc)
					continue
				}
			}
		}
		sc.LastRunAt = now.Format(time.RFC3339Nano)
		sc.NextRunAt = now.Add(time.Duration(max(60, sc.IntervalSec)) * time.Second).Format(time.RFC3339Nano)
		sc.LastStatus = "triggered"
		_, _ = e.store.SaveSchedule(ctx, sc)

		go func(item Schedule) {
			if item.TargetKind == "group" {
				_ = e.DispatchGroupMessage(context.Background(), item.TargetID, "[定时任务: "+item.Title+"] "+item.Prompt, "定时调度")
			} else {
				_, _ = e.SendUserMessage(context.Background(), ChatKindBot, item.TargetID, "[定时任务: "+item.Title+"] "+item.Prompt, "", nil)
			}
		}(sc)
	}
}

// OnBotPresenceChanged executes real state-transition behavior (e.g. flushing queued DND inbox on returning Online).
func (e *Engine) OnBotPresenceChanged(ctx context.Context, bot Bot, prevStatus string) {
	if prevStatus == "dnd" && bot.PresenceStatus == "online" {
		unreadCount, err := e.coord.CountUnreadInbox(ctx, bot.ID)
		if err != nil || unreadCount <= 0 {
			return
		}
		sys := Message{
			ID:         newID("sys"),
			ChatKind:   ChatKindBot,
			ChatID:     bot.ID,
			PartID:     bot.CurrentPartID,
			SenderKind: "system",
			SenderName: "系统",
			Content:    fmt.Sprintf("%s 已切回 Online，正在汇总处理勿扰期间收件箱中的 %d 条待办消息", bot.Name, unreadCount),
			Status:     "done",
			CreatedAt:  nowISO(),
		}
		_ = e.store.InsertMessage(ctx, &sys)
		e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(ChatKindBot), ChatID: bot.ID, Payload: sys})

		summaryPrompt := fmt.Sprintf("你刚结束勿扰模式回到 Online 状态。请查阅上方收件箱中的 %d 条未读消息与委托待办，统一向用户汇报并逐一处理或给出后续建议。", unreadCount)
		work, _ := e.coord.CreateWork(ctx, bot.ID, "", "inbox_flush", "user", summaryPrompt)
		e.publishRoster(ctx)
		go func(b Bot, w Work, txt string) {
			_, runErr := e.runBotTurn(context.Background(), ChatKindBot, b.ID, b.CurrentPartID, b, nil, &w, txt)
			if runErr != nil {
				_, _, _ = e.coord.SettleWork(context.Background(), w.WorkID, "failed", "", runErr.Error())
			} else {
				_, _, _ = e.coord.SettleWork(context.Background(), w.WorkID, "done", "ok", "")
			}
			e.publishRoster(context.Background())
		}(bot, work, summaryPrompt)
	}
}

func (e *Engine) Store() *Store             { return e.store }
func (e *Engine) Coord() *CoordinationStore { return e.coord }
func (e *Engine) Bus() *EventBus            { return e.bus }

func (e *Engine) publishActivity(act BotRuntimeActivity) {
	e.bus.Publish(SSEEvent{
		Type:       "activity",
		BotID:      act.BotID,
		ChatKind:   act.ChatKind,
		ChatID:     act.ChatID,
		PartID:     act.PartID,
		SessionKey: act.SessionKey,
		RunID:      act.RunID,
		Payload:    act,
	})
}

func (e *Engine) snapshotActivities() []BotRuntimeActivity {
	return e.runs.Snapshot()
}

// StopBot cancels all active runs for botID (legacy unscoped fallback).
func (e *Engine) StopBot(ctx context.Context, botID string) {
	e.StopBotScoped(ctx, botID, "", "", "", "")
}

// StopBotScoped cancels only the run(s) matching the given (botID, chatKind, chatID, partID, runID) scope
// so stopping a 1v1 DM never kills background group or delegated work runs of the same Bot.
// When botID == "__group__" (or chatKind == ChatKindGroup && runID == ""), it atomically stops the entire group and its relay chain.
func (e *Engine) StopBotScoped(ctx context.Context, botID string, chatKind ChatKind, chatID, partID, runID string) int {
	if botID == "__group__" && chatID != "" {
		return e.StopGroupWithNotice(ctx, chatID, true)
	}
	if chatKind == ChatKindGroup && chatID != "" && runID == "" {
		return e.StopGroupWithNotice(ctx, chatID, true)
	}
	workIDs, idleActs := e.runs.CancelMatching(botID, chatKind, chatID, partID, runID)
	now := nowISO()
	if len(workIDs) > 0 {
		for _, wid := range workIDs {
			_, _ = e.store.db.ExecContext(ctx, `UPDATE researchbot_works SET status = 'stopped', updated_at = ? WHERE work_id = ? AND status IN ('queued', 'working')`, now, wid)
		}
	} else if chatKind == "" && chatID == "" && runID == "" && botID != "" {
		_, _ = e.store.db.ExecContext(ctx, `UPDATE researchbot_works SET status = 'stopped', updated_at = ? WHERE bot_id = ? AND status IN ('queued', 'working')`, now, botID)
	}
	for _, act := range idleActs {
		e.publishActivity(act)
	}
	e.publishRoster(ctx)
	return len(idleActs)
}

// StopGroup cancels all active runs belonging to a group and posts a stopped notice when active work existed.
func (e *Engine) StopGroup(ctx context.Context, groupID string) int {
	return e.StopGroupWithNotice(ctx, groupID, true)
}

// StopGroupWithNotice bumps the group's relay epoch (preventing any in-flight turn from spawning downstream relays),
// cancels all active runs in group chat, group::bot DMs, and room works, settles queued/working works, and optionally posts a chat notice.
func (e *Engine) StopGroupWithNotice(ctx context.Context, groupID string, postNotice bool) int {
	gid := strings.TrimSpace(groupID)
	if gid == "" {
		return 0
	}
	e.bumpGroupEpoch(gid)
	workIDs, idleActs := e.runs.CancelGroup(gid)
	now := nowISO()
	for _, wid := range workIDs {
		_, _ = e.store.db.ExecContext(ctx, `UPDATE researchbot_works SET status = 'stopped', updated_at = ?, finished_at = ? WHERE work_id = ? AND status IN ('queued', 'working', 'waiting', 'paused')`, now, now, wid)
	}
	res, _ := e.store.db.ExecContext(ctx, `UPDATE researchbot_works SET status = 'stopped', updated_at = ?, finished_at = ? WHERE room_id = ? AND status IN ('queued', 'working', 'waiting', 'paused')`, now, now, gid)
	var affected int64
	if res != nil {
		affected, _ = res.RowsAffected()
	}
	_, _ = e.store.db.ExecContext(ctx, `UPDATE researchbot_waits SET status = 'dropped', resolved_at = ? WHERE room_id = ? AND status = 'open'`, now, gid)
	for _, act := range idleActs {
		e.publishActivity(act)
	}
	if postNotice && (len(idleActs) > 0 || affected > 0) {
		partID := "part_1"
		if g, err := e.store.GetGroup(ctx, gid); err == nil && g != nil && g.CurrentPartID != "" {
			partID = g.CurrentPartID
		}
		sys := Message{
			ID:         newID("sys"),
			ChatKind:   ChatKindGroup,
			ChatID:     gid,
			PartID:     partID,
			SenderKind: "system",
			SenderName: "系统",
			Content:    "⏹ 已中断当前推进任务。你可以直接在群聊发消息调整方向，或随时继续。",
			Status:     "done",
			CreatedAt:  now,
		}
		if e.store.InsertMessage(ctx, &sys) == nil {
			e.bus.Publish(SSEEvent{
				Type:       "message",
				ChatKind:   string(ChatKindGroup),
				ChatID:     gid,
				PartID:     partID,
				SessionKey: BuildSessionKey(ChatKindGroup, gid, partID),
				MessageID:  sys.ID,
				Payload:    sys,
			})
		}
	}
	e.publishRoster(ctx)
	return len(idleActs) + int(affected)
}

func isExplicitStopMessage(text string) bool {
	s := strings.ToLower(strings.TrimSpace(text))
	s = strings.Trim(s, "。！!.,，~ ")
	switch s {
	case "/stop", "stop", "停", "停止", "暂停", "中断", "停下", "停一下", "先停", "先停一下", "别跑了", "停止任务", "中断任务", "暂停任务":
		return true
	}
	return false
}

func (e *Engine) publishRoster(ctx context.Context) {
	e.rosterMu.Lock()
	if e.rosterPending {
		e.rosterMu.Unlock()
		return
	}
	e.rosterPending = true
	e.rosterMu.Unlock()

	time.AfterFunc(120*time.Millisecond, func() {
		e.rosterMu.Lock()
		e.rosterPending = false
		e.rosterMu.Unlock()
		snap, err := e.Snapshot(context.Background())
		if err == nil {
			e.bus.Publish(SSEEvent{Type: "roster", Payload: snap})
		}
	})
}

func (e *Engine) DiscoverLocalAgents() []LocalAgentInfo {
	defs := []struct {
		route  string
		name   string
		cmd    string
		models []string
	}{
		{"cli/claude", "Claude Code", "claude", []string{"cli/claude/default", "cli/claude/sonnet", "cli/claude/opus"}},
		{"cli/codex", "Codex CLI", "codex", []string{"cli/codex/default", "cli/codex/gpt-5.4"}},
		{"cli/gemini", "Gemini CLI", "gemini", []string{"cli/gemini/default", "cli/gemini/pro"}},
	}
	out := make([]LocalAgentInfo, 0, len(defs))
	for _, d := range defs {
		p, err := exec.LookPath(d.cmd)
		out = append(out, LocalAgentInfo{
			Route:     d.route,
			Name:      d.name,
			Available: err == nil && p != "",
			Path:      p,
			Models:    d.models,
		})
	}
	return out
}

func providerDedupKey(kind, baseURL string) string {
	return strings.ToLower(strings.TrimSpace(kind)) + "|" + strings.TrimRight(strings.TrimSpace(baseURL), "/")
}

func (e *Engine) ListAllProviders(ctx context.Context) ([]Provider, error) {
	records, err := e.store.ListProviders(ctx)
	if err != nil {
		return nil, err
	}
	storedKeys := make(map[string]bool, len(records))
	for _, r := range records {
		storedKeys[providerDedupKey(r.Kind, r.BaseURL)] = true
	}

	out := make([]Provider, 0, len(records)+4)
	if e.hooks.ListReadXProviders != nil {
		bridged := e.hooks.ListReadXProviders(ctx)
		for _, bp := range bridged {
			if bp.ID == "readx-default" {
				out = append(out, bp.Provider)
				break
			}
		}
		for _, r := range records {
			out = append(out, r.Provider)
		}
		for _, bp := range bridged {
			if bp.ID == "readx-default" {
				continue
			}
			if storedKeys[providerDedupKey(bp.Kind, bp.BaseURL)] {
				continue
			}
			out = append(out, bp.Provider)
		}
		return out, nil
	}

	if e.hooks.ResolveDefaultAI != nil {
		p, base, mdl, _, _, ready := e.hooks.ResolveDefaultAI()
		if ready {
			out = append(out, Provider{
				ID:       "readx-default",
				Name:     "ReadX 全局 AI (" + p + ")",
				Kind:     p,
				BaseURL:  base,
				HasKey:   true,
				Enabled:  true,
				ReadOnly: true,
				Models:   []ProviderModel{{ID: mdl, Name: mdl, Efforts: []string{"low", "medium", "high"}}},
			})
		}
	}
	for _, r := range records {
		out = append(out, r.Provider)
	}
	return out, nil
}

func (e *Engine) DataRoot() string {
	return e.dataRoot
}

func (e *Engine) ListInstalledSkills(ctx context.Context) []InstalledSkill {
	prefs, _ := e.store.GetPrefs(ctx)
	disabled := make(map[string]bool, len(prefs.DisabledSkillIDs))
	for _, id := range prefs.DisabledSkillIDs {
		disabled[id] = true
	}
	pinned := make(map[string]bool, len(prefs.PinnedSkillIDs))
	for _, id := range prefs.PinnedSkillIDs {
		pinned[id] = true
	}
	return ScanInstalledSkills(e.dataRoot, disabled, pinned)
}

func (e *Engine) SetSkillState(ctx context.Context, skillID string, enabled *bool, pinned *bool) error {
	skillID = strings.TrimSpace(skillID)
	if skillID == "" {
		return fmt.Errorf("缺少技能 ID")
	}
	prefs, err := e.store.GetPrefs(ctx)
	if err != nil {
		return err
	}
	if enabled != nil {
		prefs.DisabledSkillIDs = toggleIDSlice(prefs.DisabledSkillIDs, skillID, !*enabled)
	}
	if pinned != nil {
		prefs.PinnedSkillIDs = toggleIDSlice(prefs.PinnedSkillIDs, skillID, *pinned)
	}
	if err := e.store.SavePrefs(ctx, prefs); err != nil {
		return err
	}
	snap, _ := e.Snapshot(ctx)
	e.bus.Publish(SSEEvent{Type: "roster", Payload: snap})
	return nil
}

// AutoAssignSkillsByRole distributes all installed skills across the team's Bots based on role.
func (e *Engine) AutoAssignSkillsByRole(ctx context.Context) (map[string][]string, error) {
	bots, err := e.store.ListBots(ctx)
	if err != nil {
		return nil, err
	}
	skills := e.ListInstalledSkills(ctx)
	assignments := BuildRoleSkillAssignments(bots, skills)
	for _, b := range bots {
		b.SkillIDs = assignments[b.ID]
		if err := e.store.SaveBot(ctx, b); err != nil {
			return nil, err
		}
	}
	prefs, err := e.store.GetPrefs(ctx)
	if err == nil {
		prefs.SkillsAssignedInit = true
		_ = e.store.SavePrefs(ctx, prefs)
	}
	e.publishRoster(ctx)
	return assignments, nil
}

// AssignBotSkills sets the complete skillIds list on a single Bot.
func (e *Engine) AssignBotSkills(ctx context.Context, botID string, skillIDs []string) (*Bot, error) {
	bot, err := e.store.GetBot(ctx, botID)
	if err != nil || bot == nil {
		return nil, fmt.Errorf("未找到 Bot: %s", botID)
	}
	cleaned := make([]string, 0, len(skillIDs))
	for _, id := range skillIDs {
		trimmed := strings.TrimSpace(id)
		if trimmed != "" {
			cleaned = appendUniqueString(cleaned, trimmed)
		}
	}
	bot.SkillIDs = cleaned
	if err := e.store.SaveBot(ctx, *bot); err != nil {
		return nil, err
	}
	prefs, err := e.store.GetPrefs(ctx)
	if err == nil && !prefs.SkillsAssignedInit {
		prefs.SkillsAssignedInit = true
		_ = e.store.SavePrefs(ctx, prefs)
	}
	e.publishRoster(ctx)
	return bot, nil
}

// ToggleSkillForBot assigns or unassigns one skill ID on a Bot.
func (e *Engine) ToggleSkillForBot(ctx context.Context, botID, skillID string, assigned bool) (*Bot, error) {
	bot, err := e.store.GetBot(ctx, botID)
	if err != nil || bot == nil {
		return nil, fmt.Errorf("未找到 Bot: %s", botID)
	}
	bot.SkillIDs = toggleIDSlice(bot.SkillIDs, strings.TrimSpace(skillID), assigned)
	if err := e.store.SaveBot(ctx, *bot); err != nil {
		return nil, err
	}
	prefs, err := e.store.GetPrefs(ctx)
	if err == nil && !prefs.SkillsAssignedInit {
		prefs.SkillsAssignedInit = true
		_ = e.store.SavePrefs(ctx, prefs)
	}
	e.publishRoster(ctx)
	return bot, nil
}

func toggleIDSlice(list []string, target string, include bool) []string {
	out := make([]string, 0, len(list)+1)
	seen := false
	for _, item := range list {
		if item == target {
			seen = true
			if include {
				out = append(out, item)
			}
			continue
		}
		out = append(out, item)
	}
	if include && !seen {
		out = append(out, target)
	}
	return out
}

func (e *Engine) Snapshot(ctx context.Context) (RosterSnapshot, error) {
	bots, err := e.store.ListBots(ctx)
	if err != nil {
		return RosterSnapshot{}, err
	}
	groups, err := e.store.ListGroups(ctx)
	if err != nil {
		return RosterSnapshot{}, err
	}
	sections, _ := e.store.ListSections(ctx)
	prefs, _ := e.store.GetPrefs(ctx)
	providers, _ := e.ListAllProviders(ctx)
	schedules, _ := e.store.ListSchedules(ctx)
	secrets, _ := e.store.ListSecrets(ctx)
	works, _ := e.coord.ListWorks(ctx)
	calls, _ := e.coord.ListCalls(ctx)
	waits, _ := e.coord.ListWaits(ctx)
	computeNodes, _ := e.store.ListComputeNodes(ctx)

	mainIDs := make([]string, 0)
	for _, b := range bots {
		if b.IsMain {
			mainIDs = append(mainIDs, b.ID)
		}
	}
	if sections == nil {
		sections = []Section{}
	}
	if providers == nil {
		providers = []Provider{}
	}
	if schedules == nil {
		schedules = []Schedule{}
	}
	if secrets == nil {
		secrets = []SecretEntry{}
	}
	if works == nil {
		works = []Work{}
	}
	if calls == nil {
		calls = []Call{}
	}
	if waits == nil {
		waits = []Wait{}
	}
	installedSkills := e.ListInstalledSkills(ctx)
	if installedSkills == nil {
		installedSkills = []InstalledSkill{}
	}
	previews := e.store.ListChatPreviews(ctx)
	het := CheckHeterogeneousReview(bots)
	return RosterSnapshot{
		Bots:               bots,
		Groups:             groups,
		Sections:           sections,
		MainBotIDs:         mainIDs,
		Prefs:              prefs,
		Providers:          providers,
		LocalAgents:        e.DiscoverLocalAgents(),
		InstalledSkills:    installedSkills,
		Schedules:          schedules,
		Secrets:            secrets,
		Works:              works,
		Calls:              calls,
		Waits:              waits,
		Activities:         e.snapshotActivities(),
		ComputeNodes:       computeNodes,
		Previews:           previews,
		HeterogeneousCheck: &het,
	}, nil
}

var mentionRe = regexp.MustCompile(`@([A-Za-z0-9_\-\x{4e00}-\x{9fa5}]+)`)

func (e *Engine) SendUserMessage(ctx context.Context, chatKind ChatKind, chatID, text, replyTo string, attachments []MessageAttachment) (Message, error) {
	return e.SendUserMessageWithOptions(ctx, chatKind, chatID, text, replyTo, attachments, TurnOptions{})
}

func normalizeTurnEffort(effort string) string {
	trimmed := strings.ToLower(strings.TrimSpace(effort))
	switch trimmed {
	case "":
		return ""
	case "simple", "简单":
		return "low"
	case "deep", "深度":
		return "high"
	case "中度":
		return "medium"
	case "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra":
		return trimmed
	default:
		return ""
	}
}

// NormalizePermissionPreset maps UI/API aliases (ask/auto/full/workspace/standard/readonly)
// to the canonical storage preset value, or "" when unrecognized.
func NormalizePermissionPreset(preset string) string {
	switch strings.ToLower(strings.TrimSpace(preset)) {
	case "readonly", "workspace", "standard", "full":
		return strings.ToLower(strings.TrimSpace(preset))
	case "ask":
		return "workspace"
	case "auto":
		return "standard"
	default:
		return ""
	}
}

func normalizeTurnPermission(preset string) string {
	return NormalizePermissionPreset(preset)
}

// applyTurnOptions returns a copy of bot with per-turn overrides applied.
func applyTurnOptions(bot Bot, opts TurnOptions) Bot {
	if model := strings.TrimSpace(opts.Model); model != "" {
		if strings.Contains(model, "/") {
			bot.ModelRef = model
		} else {
			bot.ModelRef = "readx-default/" + model
		}
	}
	if effort := normalizeTurnEffort(opts.Effort); effort != "" {
		bot.Effort = effort
		bot.ForcedEffort = effort
	}
	if preset := normalizeTurnPermission(opts.PermissionPreset); preset != "" {
		bot.PermissionPreset = preset
	}
	return bot
}

// SendUserMessageWithOptions sends a user message and applies optional
// per-turn model / effort / permission overrides to the responding bot(s).
func (e *Engine) SendUserMessageWithOptions(ctx context.Context, chatKind ChatKind, chatID, text, replyTo string, attachments []MessageAttachment, opts TurnOptions) (Message, error) {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" && len(attachments) == 0 {
		return Message{}, fmt.Errorf("消息不能为空")
	}

	partID := "part_1"
	var bot *Bot
	var room *Group

	if chatKind == ChatKindBot || chatKind == ChatKindSide {
		scopedGroupID, realBotID := ParseScopedBotChatID(chatID)
		b, err := e.store.GetBot(ctx, realBotID)
		if err != nil || b == nil {
			return Message{}, fmt.Errorf("未找到 Bot: %s", realBotID)
		}
		bot = b
		partID = b.CurrentPartID
		if scopedGroupID != "" {
			if g, gErr := e.store.GetGroup(ctx, scopedGroupID); gErr == nil && g != nil {
				room = g
			}
		}
	} else if chatKind == ChatKindGroup {
		g, err := e.store.GetGroup(ctx, chatID)
		if err != nil || g == nil {
			return Message{}, fmt.Errorf("未找到群聊: %s", chatID)
		}
		room = g
		partID = g.CurrentPartID
	}

	// Slash commands: /new-part, /note, /goal
	if strings.HasPrefix(trimmed, "/new-part") {
		part, err := e.store.StartNewPart(ctx, chatKind, chatID, "")
		if err != nil {
			return Message{}, err
		}
		sys := Message{
			ID:         newID("sys"),
			ChatKind:   chatKind,
			ChatID:     chatID,
			PartID:     part.ID,
			SenderKind: "system",
			SenderName: "系统",
			Content:    "已开启新对话段落（保留配置与长期记忆）",
			Status:     "done",
			CreatedAt:  nowISO(),
		}
		_ = e.store.InsertMessage(ctx, &sys)
		e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(chatKind), ChatID: chatID, Payload: sys})
		e.publishRoster(ctx)
		return sys, nil
	}

	if strings.HasPrefix(trimmed, "/note ") {
		body := strings.TrimSpace(strings.TrimPrefix(trimmed, "/note "))
		targetBot := bot
		if m := mentionRe.FindStringSubmatch(body); len(m) == 2 {
			if found, _ := e.store.GetBot(ctx, m[1]); found != nil {
				targetBot = found
				body = strings.TrimSpace(strings.Replace(body, m[0], "", 1))
			}
		}
		if targetBot == nil {
			return Message{}, fmt.Errorf("请用 /note @Bot名称 指定接收备注的 Bot")
		}
		_ = e.coord.EnqueueNote(ctx, "user", "用户", targetBot.ID, "", body)
		sys := Message{
			ID:         newID("sys"),
			ChatKind:   chatKind,
			ChatID:     chatID,
			PartID:     partID,
			SenderKind: "system",
			SenderName: "系统",
			Content:    fmt.Sprintf("已写入静默备注给 %s（不唤醒）：%s", targetBot.Name, body),
			Status:     "done",
			CreatedAt:  nowISO(),
		}
		_ = e.store.InsertMessage(ctx, &sys)
		e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(chatKind), ChatID: chatID, Payload: sys})
		return sys, nil
	}

	msgID := newID("msg")
	persistedAttachments, attachErr := e.persistAttachments(msgID, attachments)
	if attachErr != nil {
		return Message{}, attachErr
	}
	attachments = persistedAttachments
	userMsg := Message{
		ID:           msgID,
		ChatKind:     chatKind,
		ChatID:       chatID,
		PartID:       partID,
		SenderKind:   "user",
		SenderID:     "user",
		SenderName:   "你",
		ReplyToMsgID: replyTo,
		Content:      trimmed,
		Attachments:  attachments,
		Status:       "done",
		CreatedAt:    nowISO(),
	}
	if err := e.store.InsertMessage(ctx, &userMsg); err != nil {
		return Message{}, err
	}
	e.bus.Publish(SSEEvent{
		Type:       "message",
		ChatKind:   string(chatKind),
		ChatID:     chatID,
		PartID:     partID,
		SessionKey: BuildSessionKey(chatKind, chatID, partID),
		MessageID:  userMsg.ID,
		Payload:    userMsg,
	})

	promptText := trimmed
	if len(attachments) > 0 {
		var attNotes []string
		for _, a := range attachments {
			line := fmt.Sprintf("[附件 %s (%s)]", a.Name, a.Kind)
			if a.Path != "" {
				line += " path=" + a.Path
			}
			if a.Excerpt != "" {
				line += "\n" + a.Excerpt
			}
			attNotes = append(attNotes, line)
		}
		promptText += "\n\n" + strings.Join(attNotes, "\n")
	}

	if chatKind == ChatKindBot || chatKind == ChatKindSide {
		if isExplicitStopMessage(trimmed) {
			e.StopBotScoped(ctx, bot.ID, chatKind, chatID, partID, "")
			sys := Message{
				ID:         newID("sys"),
				ChatKind:   chatKind,
				ChatID:     chatID,
				PartID:     partID,
				SenderKind: "system",
				SenderName: "系统",
				Content:    "⏹ 已中断当前任务。",
				Status:     "done",
				CreatedAt:  nowISO(),
			}
			_ = e.store.InsertMessage(ctx, &sys)
			e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(chatKind), ChatID: chatID, PartID: partID, SessionKey: BuildSessionKey(chatKind, chatID, partID), MessageID: sys.ID, Payload: sys})
			return userMsg, nil
		}
		if bot.PresenceStatus == "dnd" {
			_ = e.coord.EnqueueNote(ctx, "user", "用户", bot.ID, "", promptText)
			sys := Message{
				ID:         newID("sys"),
				ChatKind:   chatKind,
				ChatID:     chatID,
				PartID:     partID,
				SenderKind: "system",
				SenderName: "系统",
				Content:    fmt.Sprintf("%s 当前处于勿扰模式，消息已存入静默收件箱（切回 Online 后自动汇总处理）", bot.Name),
				Status:     "done",
				CreatedAt:  nowISO(),
			}
			_ = e.store.InsertMessage(ctx, &sys)
			e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(chatKind), ChatID: chatID, Payload: sys})
			return userMsg, nil
		}
		// Preempt any in-flight turn on the same Bot chat slot so the user's new steering message takes effect immediately.
		_, prevIdle := e.runs.CancelMatching(bot.ID, chatKind, chatID, partID, "")
		for _, act := range prevIdle {
			e.publishActivity(act)
		}
		scopedRoomID := ""
		if room != nil {
			scopedRoomID = room.ID
		}
		work, _ := e.coord.CreateWork(ctx, bot.ID, scopedRoomID, "user", "user", promptText)
		e.publishRoster(ctx)
		go func(b Bot, w Work, txt string, scopedRoom *Group, targetChatID string) {
			b = applyTurnOptions(b, opts)
			activeRoom := scopedRoom
			if activeRoom == nil && strings.Index(targetChatID, "::") < 0 {
				// Standalone legacy DM: fall back to the bot's active research group if any.
				if groups, gErr := e.store.ListGroups(context.Background()); gErr == nil {
					for i := range groups {
						g := &groups[i]
						if g.Hidden || !g.IsResearchGroup() {
							continue
						}
						isMember := g.AdminBotID == b.ID
						for _, mid := range g.Members {
							if mid == b.ID {
								isMember = true
								break
							}
						}
						if isMember {
							activeRoom = g
							break
						}
					}
				}
			}
			var startEpoch uint64
			if activeRoom != nil {
				startEpoch = e.currentGroupEpoch(activeRoom.ID)
			}
			reply, runErr := e.runBotTurn(context.Background(), chatKind, targetChatID, partID, b, activeRoom, &w, txt)
			if runErr != nil {
				status := "failed"
				if strings.Contains(strings.ToLower(runErr.Error()), "canceled") {
					status = "stopped"
				}
				_, _, _ = e.coord.SettleWork(context.Background(), w.WorkID, status, "", runErr.Error())
			} else {
				_, _, _ = e.coord.SettleWork(context.Background(), w.WorkID, "done", reply, "")
			}
			e.publishRoster(context.Background())
			// If a specialist in a research group finishes work and @mentions teammates (or @Chief),
			// mirror the report into the group chat and trigger the next relay step automatically.
			if runErr == nil && activeRoom != nil && e.currentGroupEpoch(activeRoom.ID) == startEpoch && strings.TrimSpace(reply) != "" && mentionRe.MatchString(reply) {
				groupPartID := emptyOr(activeRoom.CurrentPartID, "part_1")
				groupMsg := Message{
					ID:         newID("msg"),
					ChatKind:   ChatKindGroup,
					ChatID:     activeRoom.ID,
					PartID:     groupPartID,
					SenderKind: "bot",
					SenderID:   b.ID,
					SenderName: b.Name,
					WorkID:     w.WorkID,
					Content:    strings.TrimSpace(reply),
					Status:     "done",
					CreatedAt:  nowISO(),
				}
				if e.store.InsertMessage(context.Background(), &groupMsg) == nil {
					e.bus.Publish(SSEEvent{
						Type:       "message",
						ChatKind:   string(ChatKindGroup),
						ChatID:     activeRoom.ID,
						PartID:     groupPartID,
						SessionKey: BuildSessionKey(ChatKindGroup, activeRoom.ID, groupPartID),
						BotID:      b.ID,
						MessageID:  groupMsg.ID,
						Payload:    groupMsg,
					})
				}
				e.dispatchGroupRelayWithEpoch(context.Background(), activeRoom, b, reply, 0, startEpoch)
			}
		}(*bot, work, promptText, room, chatID)
		return userMsg, nil
	}

	if isExplicitStopMessage(trimmed) {
		stopped := e.StopGroupWithNotice(ctx, room.ID, true)
		if stopped == 0 {
			sys := Message{
				ID:         newID("sys"),
				ChatKind:   ChatKindGroup,
				ChatID:     room.ID,
				PartID:     partID,
				SenderKind: "system",
				SenderName: "系统",
				Content:    "当前没有正在执行的群任务，随时可以发消息继续。",
				Status:     "done",
				CreatedAt:  nowISO(),
			}
			_ = e.store.InsertMessage(ctx, &sys)
			e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(ChatKindGroup), ChatID: room.ID, PartID: partID, SessionKey: BuildSessionKey(ChatKindGroup, room.ID, partID), MessageID: sys.ID, Payload: sys})
		}
		return userMsg, nil
	}

	// If the group currently has active runs, preemptively cancel the in-flight obsolete step
	// and advance groupEpoch so the team immediately pivots to the user's new steering message!
	if e.runs.HasGroupRuns(room.ID) {
		e.StopGroupWithNotice(ctx, room.ID, false)
	}

	go func(gid, txt string, turnOpts TurnOptions) {
		_ = e.DispatchGroupMessageWithOptions(context.Background(), gid, txt, "用户", turnOpts)
	}(room.ID, promptText, opts)
	return userMsg, nil
}

func (e *Engine) DispatchGroupMessage(ctx context.Context, groupID, promptText, callerName string) error {
	return e.DispatchGroupMessageWithOptions(ctx, groupID, promptText, callerName, TurnOptions{})
}

func (e *Engine) DispatchGroupMessageWithOptions(ctx context.Context, groupID, promptText, callerName string, opts TurnOptions) error {
	room, err := e.store.GetGroup(ctx, groupID)
	if err != nil || room == nil {
		return fmt.Errorf("未找到群聊: %s", groupID)
	}
	startEpoch := e.currentGroupEpoch(room.ID)
	bots, _ := e.store.ListBots(ctx)
	byID := map[string]Bot{}
	byName := map[string]Bot{}
	for _, b := range bots {
		byID[b.ID] = b
		byName[strings.ToLower(b.Name)] = b
	}

	// Research group intent auto-alignment & natural-language idea selection
	if room.IsResearchGroup() && callerName == "用户" {
		stage := strings.TrimSpace(room.PipelineStage)
		if stage == "" {
			stage = "topic_scoping"
		}
		if stage == "hypothesis_ideation" && room.PipelineMeta != nil && room.PipelineMeta.IdeationPhase == "pitch_ready" && len(room.PipelineMeta.CandidateIdeas) > 0 {
			if pickedID, upgradeGoal := DetectIdeaSelectionFromReply(room, promptText); pickedID != "" {
				if _, selErr := e.SelectInnovationIdea(ctx, room.ID, pickedID, upgradeGoal, promptText, false); selErr == nil {
					if refreshed, rErr := e.store.GetGroup(ctx, room.ID); rErr == nil && refreshed != nil {
						room = refreshed
					}
				}
			}
		} else if stage == "topic_scoping" {
			if detectedGoal, wantGate := DetectGoalStageIntent(promptText); detectedGoal != "" || wantGate {
				changed := false
				if detectedGoal != "" && NormalizeGoalStage(room.GoalStage) != detectedGoal {
					room.GoalStage = detectedGoal
					changed = true
				}
				if wantGate && room.AutoPilot != "milestone_gate" && detectedGoal != "ideation" {
					room.AutoPilot = "milestone_gate"
					changed = true
				}
				if changed {
					_ = e.store.SaveGroup(ctx, *room)
					e.publishRoster(ctx)
				}
			}
		}
	}

	// Collect explicit @Name mentions among group members
	var targets []Bot
	seen := map[string]bool{}
	memberSet := map[string]bool{}
	for _, mid := range room.Members {
		memberSet[mid] = true
	}
	for _, m := range mentionRe.FindAllStringSubmatch(promptText, -1) {
		if b, ok := byName[strings.ToLower(m[1])]; ok && memberSet[b.ID] && !seen[b.ID] {
			seen[b.ID] = true
			targets = append(targets, b)
		}
	}
	if len(targets) == 0 {
		if room.Mode == "everyone" {
			// Admin first (if in group), then online members (skip focus/dnd from unmentioned group broadcasts)
			if admin, ok := byID[room.AdminBotID]; ok && memberSet[admin.ID] && admin.PresenceStatus != "focus" && admin.PresenceStatus != "dnd" {
				seen[admin.ID] = true
				targets = append(targets, admin)
			}
			for _, mid := range room.Members {
				if b, ok := byID[mid]; ok && !seen[b.ID] && b.PresenceStatus != "focus" && b.PresenceStatus != "dnd" {
					seen[b.ID] = true
					targets = append(targets, b)
				}
			}
			if len(targets) == 0 {
				if admin, ok := byID[room.AdminBotID]; ok && memberSet[admin.ID] {
					targets = append(targets, admin)
				} else if len(room.Members) > 0 {
					if b, ok := byID[room.Members[0]]; ok {
						targets = append(targets, b)
					}
				}
			}
		} else {
			if admin, ok := byID[room.AdminBotID]; ok && (len(memberSet) == 0 || memberSet[admin.ID]) {
				targets = append(targets, admin)
			} else if len(room.Members) > 0 {
				if b, ok := byID[room.Members[0]]; ok {
					targets = append(targets, b)
				}
			}
		}
	}

	// Queue DND targets into silent inbox instead of waking them
	var activeTargets []Bot
	for _, target := range targets {
		if target.PresenceStatus == "dnd" {
			_ = e.coord.EnqueueNote(ctx, "group:"+room.ID, callerName, target.ID, room.ID, fmt.Sprintf("[群聊 %s] %s", room.Name, promptText))
			sys := Message{
				ID:         newID("sys"),
				ChatKind:   ChatKindGroup,
				ChatID:     room.ID,
				PartID:     room.CurrentPartID,
				SenderKind: "system",
				SenderName: "系统",
				Content:    fmt.Sprintf("%s 当前处于勿扰模式，群消息已留存至其静默收件箱", target.Name),
				Status:     "done",
				CreatedAt:  nowISO(),
			}
			_ = e.store.InsertMessage(ctx, &sys)
			e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(ChatKindGroup), ChatID: room.ID, Payload: sys})
			continue
		}
		activeTargets = append(activeTargets, target)
	}

	// Wake selected active bots in parallel
	var wg sync.WaitGroup
	for _, target := range activeTargets {
		wg.Add(1)
		go func(b Bot) {
			defer wg.Done()
			if e.currentGroupEpoch(room.ID) != startEpoch {
				return
			}
			b = applyTurnOptions(b, opts)
			work, _ := e.coord.CreateWork(ctx, b.ID, room.ID, "group_request", "user", promptText)
			e.publishRoster(ctx)
			reply, runErr := e.runBotTurn(ctx, ChatKindGroup, room.ID, room.CurrentPartID, b, room, &work,
				fmt.Sprintf("[群聊 %s · 来自 %s]\n%s", room.Name, callerName, promptText))
			if runErr != nil {
				status := "failed"
				if strings.Contains(strings.ToLower(runErr.Error()), "canceled") {
					status = "stopped"
				}
				_, _, _ = e.coord.SettleWork(ctx, work.WorkID, status, "", runErr.Error())
			} else {
				_, _, _ = e.coord.SettleWork(ctx, work.WorkID, "done", reply, "")
			}
			e.publishRoster(ctx)
			if runErr == nil && e.currentGroupEpoch(room.ID) == startEpoch && strings.TrimSpace(reply) != "" {
				if room.IsResearchGroup() && canonicalResearchRole(b) == "chief" && e.hasDelegatedChildWorks(ctx, work.WorkID) && !strings.Contains(reply, "@") {
					if latest, gErr := e.store.GetGroup(ctx, room.ID); gErr == nil && latest != nil {
						if NormalizeGoalStage(latest.GoalStage) == "ideation" || (latest.PipelineMeta != nil && len(latest.PipelineMeta.CandidateIdeas) > 0 && latest.PipelineMeta.SelectedIdeaID == "") {
							e.ensureIdeaPitchCardOnLatestChiefMsg(ctx, latest, b.ID)
						}
					}
					return
				}
				e.dispatchGroupRelayWithEpoch(context.Background(), room, b, reply, 0, startEpoch)
			}
		}(target)
	}
	wg.Wait()
	return nil
}

func (e *Engine) hasDelegatedChildWorks(ctx context.Context, parentWorkID string) bool {
	if strings.TrimSpace(parentWorkID) == "" || e.coord == nil {
		return false
	}
	works, err := e.coord.ListWorks(ctx)
	if err != nil {
		return false
	}
	for _, w := range works {
		if w.ParentWorkID == parentWorkID {
			return true
		}
	}
	return false
}

const maxGroupRelayHops = 28

func isCriticApproved(reply string) bool {
	upper := strings.ToUpper(reply)
	if strings.Contains(upper, "[REVISE]") || strings.Contains(upper, "[REVISE_PLAN]") || strings.Contains(upper, "[RETHINK_IDEAS]") || strings.Contains(upper, "[REJECT]") {
		return false
	}
	if strings.Contains(upper, "[APPROVE]") || strings.Contains(upper, "[IDEA_READY]") || strings.Contains(upper, "[EXP_PASS]") {
		return true
	}
	reviseSignals := []string{"退回修改", "需要修改", "请重写", "请修订", "待修改", "不通过", "暂不通过", "打回"}
	for _, s := range reviseSignals {
		if strings.Contains(reply, s) {
			return false
		}
	}
	approveSignals := []string{"评审通过", "审查通过", "审稿通过", "可以交付", "同意接收", "无需继续修改", "准予通过", "我觉得行了", "可以定稿", "方案可行", "准予立项"}
	for _, s := range approveSignals {
		if strings.Contains(reply, s) {
			return true
		}
	}
	return false
}

// isCriticReviewRejected detects whether Critic rejected an idea set, experiment plan, or draft during review.
func isCriticReviewRejected(reply string) bool {
	upper := strings.ToUpper(reply)
	if strings.Contains(upper, "[RETHINK_IDEAS]") || strings.Contains(upper, "[REVISE_PLAN]") || strings.Contains(upper, "[REVISE]") || strings.Contains(upper, "[PLAN_REJECT]") || strings.Contains(upper, "[REJECT]") {
		return true
	}
	if strings.Contains(upper, "[IDEA_READY]") || strings.Contains(upper, "[APPROVE]") || strings.Contains(upper, "[EXP_PASS]") {
		return false
	}
	rejectSignals := []string{
		"评审不通过", "审查不通过", "预审不通过", "暂不通过", "不予通过", "不通过",
		"打回修改", "打回重写", "打回重做", "退回修改", "退回重想",
		"全部撞车", "全部淘汰", "换个切口重想", "三个方案都不行",
	}
	for _, s := range rejectSignals {
		if strings.Contains(reply, s) {
			return true
		}
	}
	return false
}

func isCriticRethinkIdeas(reply string) bool {
	upper := strings.ToUpper(reply)
	if strings.Contains(upper, "[IDEA_READY]") {
		return false
	}
	if strings.Contains(upper, "[RETHINK_IDEAS]") {
		return true
	}
	rethinkSignals := []string{"全部撞车", "全军覆没", "三个方案都不行", "重新构思", "换个切口重想", "全部淘汰"}
	for _, s := range rethinkSignals {
		if strings.Contains(reply, s) {
			return true
		}
	}
	return false
}

func isCriticFixBug(reply string) bool {
	upper := strings.ToUpper(reply)
	if strings.Contains(upper, "[FIX_BUG]") {
		return true
	}
	return false
}

func isCriticPivotIdea(reply string) bool {
	upper := strings.ToUpper(reply)
	if strings.Contains(upper, "[PIVOT_IDEA]") {
		return true
	}
	pivotSignals := []string{"假说被证伪", "假设不成立", "建议切换备选方案", "启用备选方案", "转向备选"}
	for _, s := range pivotSignals {
		if strings.Contains(reply, s) {
			return true
		}
	}
	return false
}

func hasExecutableTrackA(room *Group) bool {
	if room == nil || room.PathMode == "none" {
		return false
	}
	isTrackA := room.PipelineMeta != nil && room.PipelineMeta.Track == "track_a_code"
	if !isTrackA {
		return false
	}
	if strings.TrimSpace(room.TrainCmd) != "" || strings.TrimSpace(room.EvalCmd) != "" {
		return true
	}
	if room.PipelineMeta != nil && strings.TrimSpace(room.PipelineMeta.ProbeCmd) != "" {
		return true
	}
	if repo := effectiveRepoPath(room); repo != "" {
		if tc, ec, ok := inferRepoCommands(repo); ok && (tc != "" || ec != "") {
			return true
		}
	}
	return false
}

func hasFullCmdAfterProbe(room *Group) bool {
	if room == nil || room.PathMode == "none" || room.PipelineMeta == nil {
		return false
	}
	if room.PipelineMeta.LastRunKind != "probe" {
		return false
	}
	probe := strings.TrimSpace(room.PipelineMeta.ProbeCmd)
	full := strings.TrimSpace(room.TrainCmd)
	if full == "" {
		full = strings.TrimSpace(room.EvalCmd)
	}
	if full == "" {
		if repo := effectiveRepoPath(room); repo != "" {
			if tc, ec, ok := inferRepoCommands(repo); ok {
				full = emptyOr(tc, ec)
			}
		}
	}
	return full != "" && full != probe
}

func canPivotIdea(room *Group) bool {
	if room == nil || room.PipelineMeta == nil {
		return true
	}
	maxPivots := room.PipelineMeta.MaxPivots
	if maxPivots <= 0 {
		maxPivots = 2
	}
	return room.PipelineMeta.PivotCount < maxPivots
}

func (e *Engine) setGroupPipelineStage(ctx context.Context, room *Group, stage string) *Group {
	if room == nil || stage == "" || room.PipelineStage == stage {
		return room
	}
	latest, err := e.store.GetGroup(ctx, room.ID)
	if err == nil && latest != nil {
		room = latest
	}
	room.PipelineStage = stage
	if stage == "completed" {
		if room.PipelineMeta == nil {
			room.PipelineMeta = &ResearchPipelineMeta{}
		}
		room.PipelineMeta.ManuscriptReady = true
	}
	_ = e.store.SaveGroup(ctx, *room)
	e.publishRoster(ctx)
	return room
}

func (e *Engine) updateIdeationMeta(ctx context.Context, room *Group, phase string, incRound bool) *Group {
	if room == nil {
		return room
	}
	if latest, err := e.store.GetGroup(ctx, room.ID); err == nil && latest != nil {
		room = latest
	}
	if room.PipelineMeta == nil {
		room.PipelineMeta = &ResearchPipelineMeta{}
	}
	if phase != "" {
		room.PipelineMeta.IdeationPhase = phase
	}
	if incRound {
		room.PipelineMeta.IdeationRound++
	}
	_ = e.store.SaveGroup(ctx, *room)
	e.publishRoster(ctx)
	return room
}

func (e *Engine) updateReviewMeta(ctx context.Context, room *Group, incPlanReject, incPlanRevise, incDraftReject bool) *Group {
	if room == nil {
		return room
	}
	if latest, err := e.store.GetGroup(ctx, room.ID); err == nil && latest != nil {
		room = latest
	}
	if room.PipelineMeta == nil {
		room.PipelineMeta = &ResearchPipelineMeta{}
	}
	if incPlanReject {
		room.PipelineMeta.PlanReviewRejects++
	}
	if incPlanRevise {
		room.PipelineMeta.PlanPostRejectRevisions++
	}
	if incDraftReject {
		room.PipelineMeta.DraftReviewRejects++
	}
	_ = e.store.SaveGroup(ctx, *room)
	e.publishRoster(ctx)
	return room
}

type chainDecision struct {
	nextRole       string
	nextStage      string
	ideationPhase  string
	incIdeaRound   bool
	incPlanReject  bool
	incPlanRevise  bool
	incDraftReject bool
	autoSelect     bool
	triggerPivot   bool
	ensurePitch    bool
	taskHint       string
	markCompleted  bool
}

func nextResearchChainStep(room *Group, speaker Bot, replyText string, hop int) chainDecision {
	return nextResearchChainStepForMembers(room, speaker, replyText, hop, nil)
}

// nextResearchChainStepForMembers drives the falsifiable research pipeline while dynamically adapting
// to whichever specialist Bots were actually invited into room.Members (never routing to non-members).
func nextResearchChainStepForMembers(room *Group, speaker Bot, replyText string, hop int, bots []Bot) chainDecision {
	role := canonicalResearchRole(speaker)
	stage := strings.TrimSpace(room.PipelineStage)
	if stage == "" {
		stage = "topic_scoping"
	}
	goal := NormalizeGoalStage(room.GoalStage)
	meta := room.PipelineMeta
	if meta == nil {
		meta = &ResearchPipelineMeta{}
	}
	hasRole := func(target string) bool {
		return groupHasCanonicalRole(room, target, bots)
	}

	architectPlanHint := "请你在 plan/experiment_plan.md 写出完整的顶会级实验方案白皮书（完整包含：一、实验动机含主流路线结构缺陷表、新范式与可证伪核心科学假设；二、实验方法含 ASCII 总体架构框图、逐模块回扣动机的设计用意与显式数学方程、闭环探针/护栏机制、适配当前硬件的分阶段显存解耦训练策略与最小证伪探针及供工程阶段逐步执行的 5–7 步工程实现清单；三、实验设计含等预算/压力测试基准、四大阵营防审稿基线表、帕累托指标与 Ab1–Ab6 消融矩阵；四、顶会论文构思含双语题目、核心贡献、Fig.1–5 图表规划与审稿防线；若已绑代码仓请调用 configure_research_pipeline 设置 probeCmd），说完核心切口后交给本群下一位同伴继续。"
	engineerExecHint := "请先调用 read_file 通读 plan/experiment_plan.md（重点看核心模块数学机制、训练/探针配置与工程实现步骤清单，若本群无 Architect 则结合课题需求）并扫一眼工作区结构；**动手改代码前必须先调用 update_experiment_plan 列出 4–7 步实验执行计划（第 1 步设为 in_progress，其余设为 pending）**，随后在隔离分支一步一步实现并自检（严禁碰冻结评测区 frozenPaths），每完成一步实时调用 update_experiment_plan 标为 completed 并推进下一步 in_progress。若当前目录尚未放入真实数据/底座仓库，也请按计划把可运行模块与探针脚本完整写好并做语法/前向自检（写进 results/experiment_results.md，绝不编造数字），全部步骤完成后汇报交棒。"
	writerDraftHint := "请你结合已有调研（survey/literature_review.md）、实验方案（plan/experiment_plan.md）和实验记录（results/experiment_results.md），在 manuscript/manuscript.md 写出结构扎实的论文初稿（未实测指标老老实实用 [PENDING REAL RUN] 占位，严禁编造任何未登记引用或假指标），写完跑一遍 verify_manuscript_grounding 后交棒。"

	switch role {
	case "chief":
		switch stage {
		case "topic_scoping":
			if hasRole("scout") {
				return chainDecision{
					nextRole:  "scout",
					nextStage: "literature_survey",
					taskHint:  "帮咱们把近一两年最核心的代表作和基线摸一遍，别光抄摘要——重点扒它们的 Limitations、消融掉点规律和用户书库里的批注痛点。整理好写进 survey/literature_review.md（带一张「隐含假设与失效边界表」），把核验过的文献都登记进引用白名单。搞定后在群里用大白话跟 @Chief 碰一下结论。",
				}
			}
			if hasRole("architect") {
				return chainDecision{
					nextRole:      "architect",
					nextStage:     "hypothesis_ideation",
					ideationPhase: "candidates",
					taskHint:      "本群未拉 Scout 入群，直接由你结合当前硬件条件，沿着 3 个正交维度（表征/先验层、优化/监督层、推理/轻量适配层）构思 3 个候选创新点（不做 A+B 模块缝合，写清打破的旧假设、算力开销与最小证伪探针），写入 plan/innovation_candidates.md 并调用 propose_innovation_ideas 登记。",
				}
			}
			if hasRole("engineer") && goal != "ideation" && goal != "survey_and_plan" {
				return chainDecision{
					nextRole:  "engineer",
					nextStage: "experiment_exec",
					taskHint:  engineerExecHint,
				}
			}
			if hasRole("writer") && goal == "manuscript_draft" {
				return chainDecision{
					nextRole:  "writer",
					nextStage: "manuscript_draft",
					taskHint:  writerDraftHint,
				}
			}
			return chainDecision{}

		case "literature_survey":
			if hasRole("architect") {
				return chainDecision{
					nextRole:      "architect",
					nextStage:     "hypothesis_ideation",
					ideationPhase: "candidates",
					taskHint:      "Scout 的文献痛点和 Chief 的判断都齐了。请你结合当前硬件条件，沿着 3 个正交维度（表征/先验层、优化/监督层、推理/轻量适配层）构思 3 个候选创新点。记住：坚决不做 A+B 模块缝合怪，每个点子只动一个清晰的核心机制，写清打破了什么旧假设、算力开销、最小证伪探针，以及 3 组英文机制查重词。写进 plan/innovation_candidates.md 并调用 propose_innovation_ideas 登记，然后交棒给群内下一位同伴。",
				}
			}
			if goal == "ideation" || goal == "survey_and_plan" {
				return chainDecision{nextStage: "completed", markCompleted: true}
			}
			if hasRole("engineer") {
				return chainDecision{
					nextRole:  "engineer",
					nextStage: "experiment_exec",
					taskHint:  engineerExecHint,
				}
			}
			if hasRole("writer") {
				return chainDecision{
					nextRole:  "writer",
					nextStage: "manuscript_draft",
					taskHint:  writerDraftHint,
				}
			}
			return chainDecision{nextStage: "completed", markCompleted: true}

		case "hypothesis_ideation":
			// Chief just presented the IdeaPitchCard to the user.
			// Brake cleanly when the user only asked for ideation or enabled milestone_gate!
			if goal == "ideation" || room.AutoPilot == "milestone_gate" {
				return chainDecision{ensurePitch: true}
			}
			if hasRole("architect") {
				return chainDecision{
					nextRole:      "architect",
					nextStage:     "experiment_plan",
					ideationPhase: "selected",
					autoSelect:    true,
					ensurePitch:   true,
					taskHint:      "咱们全自动推进，默认采用评分最高的主选创新点（详情已落盘 plan/selected_idea.md）。" + architectPlanHint,
				}
			}
			if goal != "survey_and_plan" && hasRole("engineer") {
				return chainDecision{
					nextRole:    "engineer",
					nextStage:   "experiment_exec",
					autoSelect:  true,
					ensurePitch: true,
					taskHint:    engineerExecHint,
				}
			}
			if goal == "manuscript_draft" && hasRole("writer") {
				return chainDecision{
					nextRole:    "writer",
					nextStage:   "manuscript_draft",
					autoSelect:  true,
					ensurePitch: true,
					taskHint:    writerDraftHint,
				}
			}
			return chainDecision{ensurePitch: true, nextStage: "completed", markCompleted: true}

		case "experiment_plan":
			if hasRole("architect") {
				return chainDecision{
					nextRole:  "architect",
					nextStage: "experiment_plan",
					taskHint:  "用户已经拍板了选定方案（详见 plan/selected_idea.md）。" + architectPlanHint,
				}
			}
			if goal == "survey_and_plan" {
				return chainDecision{nextStage: "completed", markCompleted: true}
			}
			if hasRole("engineer") {
				return chainDecision{
					nextRole:  "engineer",
					nextStage: "experiment_exec",
					taskHint:  engineerExecHint,
				}
			}
			if goal == "manuscript_draft" && hasRole("writer") {
				return chainDecision{
					nextRole:  "writer",
					nextStage: "manuscript_draft",
					taskHint:  writerDraftHint,
				}
			}
			return chainDecision{nextStage: "completed", markCompleted: true}

		case "result_synthesis":
			if goal == "experiment_only" || goal == "survey_and_plan" || !hasRole("writer") {
				return chainDecision{nextStage: "completed", markCompleted: true}
			}
			return chainDecision{
				nextRole:  "writer",
				nextStage: "manuscript_draft",
				taskHint:  writerDraftHint,
			}

		case "manuscript_draft":
			return chainDecision{nextStage: "completed", markCompleted: true}
		default:
			return chainDecision{}
		}

	case "scout":
		if stage == "hypothesis_ideation" {
			if hasRole("critic") {
				return chainDecision{
					nextRole:      "critic",
					nextStage:     "hypothesis_ideation",
					ideationPhase: "critic_review",
					taskHint:      "Scout 已经拿候选点子的机制词去 arXiv/OpenAlex/GitHub 反查了一遍撞车情况（见 survey/novelty_check.md）。请你切换到最苛刻的顶会审稿人视角（可先读 ccf-idea-reviewer 技能），对照 plan/innovation_candidates.md 和 survey/novelty_check.md，从新颖性、科学自洽性、非平凡性（痛打 A+B 拼接）、算力可行性四维打 1–10 分，并用 propose_innovation_ideas 更新打分、主选/备选结论与最大拒稿风险。用大白话直说优缺点：至少有 1 个靠谱点子存活就带 [IDEA_READY] 交 @Chief；如果全撞车或全是水拼接就带 [RETHINK_IDEAS] 打回给 @Architect 换切口重想。",
				}
			}
			if hasRole("chief") {
				return chainDecision{
					nextRole:      "chief",
					nextStage:     "hypothesis_ideation",
					ideationPhase: "pitch_ready",
					ensurePitch:   true,
					taskHint:      "Scout 已完成候选创新点的撞车查重（survey/novelty_check.md），本群未配置 Critic，请你直接结合查重结论向用户汇报推荐方案并调用 propose_innovation_ideas(emitCard=true) 发出提案卡。",
				}
			}
			return chainDecision{}
		}
		if hasRole("chief") {
			return chainDecision{
				nextRole:  "chief",
				nextStage: "literature_survey",
				taskHint:  "Scout 刚把文献深挖和痛点矩阵写进 survey/literature_review.md 了。请你用几句大白话替用户提炼一下最值得打的核心矛盾，然后交由本群下一位同伴继续推进（若无下游成员则直接向用户收口汇报）。",
			}
		}
		if hasRole("architect") {
			return chainDecision{
				nextRole:      "architect",
				nextStage:     "hypothesis_ideation",
				ideationPhase: "candidates",
				taskHint:      "Scout 已完成文献痛点深挖（survey/literature_review.md），请围绕核心矛盾沿着 3 个正交维度提出 3 个候选创新点并写入 plan/innovation_candidates.md。",
			}
		}
		return chainDecision{}

	case "architect":
		if stage == "hypothesis_ideation" {
			// Only run Scout novelty_check on initial Round 0; post-rejection revision rounds skip Scout and hand straight back to Critic!
			if meta.IdeationRound == 0 && hasRole("scout") {
				return chainDecision{
					nextRole:      "scout",
					nextStage:     "hypothesis_ideation",
					ideationPhase: "novelty_check",
					taskHint:      "Architect 刚出了首轮 3 个候选创新点（见 plan/innovation_candidates.md）。请你合并精简关键词快速做一轮撞车排查（总检索调用 ≤5 次，扫 arXiv/OpenAlex/GitHub）：给每个点子标绿/黄/红灯并登记最接近竞品，结果写进 survey/novelty_check.md，同时用 propose_innovation_ideas 更新查重结论后立即交棒。",
				}
			}
			if hasRole("critic") {
				hint := "Architect 已给出 3 个正交候选创新点（plan/innovation_candidates.md），请你从新颖性、科学自洽性、非平凡性、算力可行性四维严格预审打分并用 propose_innovation_ideas 更新结论，至少 1 个靠谱带 [IDEA_READY] 交 @Chief；若全不过关且打回未满 2 次可带 [RETHINK_IDEAS] 打回 @Architect。"
				if meta.IdeationRound >= MaxReviewRejections {
					hint = fmt.Sprintf("Architect 已完成第 %d 轮打回重思并更新 plan/innovation_candidates.md（当前构思打回已达上限 %d/%d 次，严禁重调文献或第 %d 次打回）。请直接挑选其中最可行的一项标为 primary 并调用 propose_innovation_ideas 更新评分与风险提示，在末尾输出 [IDEA_READY] 交 @Chief 汇总。", meta.IdeationRound, meta.IdeationRound, MaxReviewRejections, MaxReviewRejections+1)
				} else if meta.IdeationRound > 0 {
					hint = fmt.Sprintf("Architect 已根据上一轮审稿意见修订候选创新点（当前已打回 %d/%d 次，本轮跳过外部文献重查）。请对照现有 survey/novelty_check.md 快速复审：有可用方案即带 [IDEA_READY] 交 @Chief；仅当仍全部不可行时才允许最后一次带 [RETHINK_IDEAS] 打回 @Architect。", meta.IdeationRound, MaxReviewRejections)
				}
				return chainDecision{
					nextRole:      "critic",
					nextStage:     "hypothesis_ideation",
					ideationPhase: "critic_review",
					taskHint:      hint,
				}
			}
			if hasRole("chief") {
				return chainDecision{
					nextRole:      "chief",
					nextStage:     "hypothesis_ideation",
					ideationPhase: "pitch_ready",
					ensurePitch:   true,
					taskHint:      "Architect 已完成候选创新点构思（plan/innovation_candidates.md），请你直接提炼亮点与风险并调用 propose_innovation_ideas(emitCard=true) 向用户发出提案卡。",
				}
			}
			return chainDecision{}
		}
		// Architect finished experiment_plan (either initial draft, 1st post-reject revision -> back to Critic, or 2nd post-reject revision -> converge immediately)
		if meta.PlanReviewRejects > 0 && meta.PlanReviewRejects < MaxReviewRejections && meta.PlanPostRejectRevisions < meta.PlanReviewRejects && hasRole("critic") {
			return chainDecision{
				nextRole:      "critic",
				nextStage:     "experiment_plan",
				incPlanRevise: true,
				taskHint:      fmt.Sprintf("Architect 已按审稿意见原位修订完 plan/experiment_plan.md（当前方案打回计数 %d/%d，最多打回 %d 次；严禁要求补查外部文献）。请快速复核核心假设与消融闭环：可行即带 [APPROVE] 放行；仅当仍有致命机制漏洞时可做最后一次 [REVISE_PLAN] 打回。", meta.PlanReviewRejects, MaxReviewRejections, MaxReviewRejections),
			}
		}
		markFinalRev := meta.PlanReviewRejects > 0 && meta.PlanPostRejectRevisions < meta.PlanReviewRejects
		if goal == "survey_and_plan" {
			if hasRole("chief") {
				return chainDecision{
					nextRole:      "chief",
					nextStage:     "result_synthesis",
					incPlanRevise: markFinalRev,
					taskHint:      "调研、创新点筛选和顶会级实验方案白皮书（plan/experiment_plan.md）都已定稿就绪，本次目标止步方案阶段。请你用简洁清楚的大白话给用户做个收口总结（选定方案、核心机制、探针与完整实验清单、文件位置），不再往下派人写代码。",
				}
			}
			return chainDecision{nextStage: "completed", incPlanRevise: markFinalRev, markCompleted: true}
		}
		if hasRole("engineer") {
			return chainDecision{
				nextRole:      "engineer",
				nextStage:     "experiment_exec",
				incPlanRevise: markFinalRev,
				taskHint:      "架构师已将完整的实验方案白皮书写入 plan/experiment_plan.md。" + engineerExecHint,
			}
		}
		if hasRole("runner") && hasExecutableTrackA(room) {
			return chainDecision{
				nextRole:      "runner",
				nextStage:     "experiment_exec",
				incPlanRevise: markFinalRev,
				taskHint:      "实验方案已就绪，请零 Token 执行真实探针/训练评测命令并记录实测指标。",
			}
		}
		if goal != "experiment_only" && hasRole("writer") {
			return chainDecision{
				nextRole:      "writer",
				nextStage:     "manuscript_draft",
				incPlanRevise: markFinalRev,
				taskHint:      writerDraftHint,
			}
		}
		if hasRole("chief") {
			return chainDecision{
				nextRole:      "chief",
				nextStage:     "result_synthesis",
				incPlanRevise: markFinalRev,
				taskHint:      "Architect 已完成顶会级实验方案白皮书（plan/experiment_plan.md），本群未拉代码或写作角色入群，请你直接向用户做清晰收口总结。",
			}
		}
		return chainDecision{nextStage: "completed", incPlanRevise: markFinalRev, markCompleted: true}

	case "engineer":
		if hasExecutableTrackA(room) && hasRole("runner") {
			return chainDecision{
				nextRole:  "runner",
				nextStage: "experiment_exec",
				taskHint:  "Engineer 已经在隔离分支改好代码并通过自检，现在请零 Token 执行真实探针/训练评测命令并记录实测指标与结果图。",
			}
		}
		if goal == "experiment_only" || !hasRole("writer") {
			if hasRole("chief") {
				return chainDecision{
					nextRole:  "chief",
					nextStage: "result_synthesis",
					taskHint:  "Engineer 已经完成了代码实现与验证记录（results/experiment_results.md）。请对照实测记录给用户做一次实在的结果总结并收尾。",
				}
			}
			return chainDecision{nextStage: "completed", markCompleted: true}
		}
		return chainDecision{
			nextRole:  "writer",
			nextStage: "manuscript_draft",
			taskHint:  "Engineer 已经整理好实现与实验情况（results/experiment_results.md）。" + writerDraftHint,
		}

	case "runner":
		if hasRole("critic") {
			return chainDecision{
				nextRole:  "critic",
				nextStage: "experiment_exec",
				taskHint:  "Runner 刚跑完零 Token 实测并记录了指标。请你用 read_branch_diff 核查一下代码改动有没有数据泄露、作弊或低级 Bug，再对比实测指标：\n- 跑通且结果站得住（探针轮通过后会自动接力跑全量实验，全量轮通过后会进汇总）→ 末尾带 [EXP_PASS]；\n- 明显是代码 Bug / 跑崩 / 需否决分支（先调 veto_branch）→ 末尾带 [FIX_BUG] 交 @Engineer 修；\n- 代码没错，但探针/实测证伪了当前假设（相比基线明显掉点）→ 末尾带 [PIVOT_IDEA] 退回 @Architect 切换备选创新点。",
			}
		}
		if hasRole("chief") {
			return chainDecision{
				nextRole:  "chief",
				nextStage: "result_synthesis",
				taskHint:  "Runner 已跑完零 Token 实测命令并生成实验记录（本群未配置 Critic），请你核对实测指标与产物，向用户汇报结果或衔接下一阶段。",
			}
		}
		return chainDecision{nextStage: "completed", markCompleted: true}

	case "writer":
		if hasRole("critic") {
			return chainDecision{
				nextRole:  "critic",
				nextStage: "manuscript_draft",
				taskHint:  fmt.Sprintf("Writer 刚提交/改好了论文初稿（manuscript/manuscript.md，当前初稿打回计数 %d/%d，最多打回 %d 次）。请对照文献笔记、方案和真实实验记录把关：确有硬伤且未满 %d 次打回可带 [REVISE] 交 @Writer；扎实可交付或已满 %d 次打回必须在末尾带 [APPROVE] 交 @Chief 收官。", meta.DraftReviewRejects, MaxReviewRejections, MaxReviewRejections, MaxReviewRejections, MaxReviewRejections),
			}
		}
		if hasRole("chief") {
			return chainDecision{
				nextRole:  "chief",
				nextStage: "manuscript_draft",
				taskHint:  "Writer 已完成论文初稿并通过防幻觉核验（manuscript/manuscript.md），本群未配置 Critic，请你直接给用户做完整收官交付。",
			}
		}
		return chainDecision{nextStage: "completed", markCompleted: true}

	case "critic":
		if stage == "hypothesis_ideation" {
			if isCriticRethinkIdeas(replyText) && meta.IdeationRound < MaxReviewRejections && hasRole("architect") {
				return chainDecision{
					nextRole:      "architect",
					nextStage:     "hypothesis_ideation",
					ideationPhase: "candidates",
					incIdeaRound:  true,
					taskHint:      fmt.Sprintf("候选创新点未通过本轮预审（即将进入第 %d/%d 次打回重思，最多打回 %d 次；严禁重新调用文献检索补缺口）。请直接基于现有 survey/ 材料避开撞车与缝合坑，换切口更新 plan/innovation_candidates.md 并调用 propose_innovation_ideas，完成后直接交回 @Critic。", meta.IdeationRound+1, MaxReviewRejections, MaxReviewRejections),
				}
			}
			if hasRole("chief") {
				return chainDecision{
					nextRole:      "chief",
					nextStage:     "hypothesis_ideation",
					ideationPhase: "pitch_ready",
					ensurePitch:   true,
					taskHint:      "查重和 Critic 预审已收敛完毕！请你用最实在、好懂的大白话向用户汇报推荐的候选方案（哪个最推荐、核心好在哪、需要注意的风险是什么），调用 propose_innovation_ideas(emitCard=true) 把交互式提案卡发出来让用户挑。如果当前目标只是构思创新点或开启了伴航模式，汇报完就停下等用户拍板，别继续往后派人。",
				}
			}
			return chainDecision{}
		}
		if stage == "experiment_plan" {
			if isCriticReviewRejected(replyText) && meta.PlanReviewRejects < MaxReviewRejections && hasRole("architect") {
				nextRejectCount := meta.PlanReviewRejects + 1
				hint := fmt.Sprintf("Critic 对实验方案提出了关键修改意见（第 %d/%d 次打回，最多打回 %d 次；严禁重新调用 Scout 查文献补缺口）。请直接基于工作区已有 survey/ 材料原位修订 plan/experiment_plan.md 并交回复核。", nextRejectCount, MaxReviewRejections, MaxReviewRejections)
				if nextRejectCount >= MaxReviewRejections {
					hint = fmt.Sprintf("Critic 对实验方案提出了第 %d/%d 次（最后一次）打回意见！请直接基于本地现有材料原位补齐 plan/experiment_plan.md 的核心问题并将残余边缘风险写入防线章节，改完即直接定稿推进，不再开启第 %d 轮打回！", nextRejectCount, MaxReviewRejections, MaxReviewRejections+1)
				}
				return chainDecision{
					nextRole:      "architect",
					nextStage:     "experiment_plan",
					incPlanReject: true,
					taskHint:      hint,
				}
			}
			if goal == "survey_and_plan" {
				if hasRole("chief") {
					return chainDecision{
						nextRole:  "chief",
						nextStage: "result_synthesis",
						taskHint:  "实验方案评审已收敛放行（plan/experiment_plan.md），本次目标止步方案阶段。请用干脆清楚的大白话向用户做收口总结（核心机制、探针与消融设计、文件位置），不再往下派人写代码。",
					}
				}
				return chainDecision{nextStage: "completed", markCompleted: true}
			}
			if hasRole("engineer") {
				return chainDecision{
					nextRole:  "engineer",
					nextStage: "experiment_exec",
					taskHint:  "实验方案已通过评审收敛（plan/experiment_plan.md）。" + engineerExecHint,
				}
			}
			if hasRole("runner") && hasExecutableTrackA(room) {
				return chainDecision{
					nextRole:  "runner",
					nextStage: "experiment_exec",
					taskHint:  "实验方案已通过评审收敛，请零 Token 执行真实探针/训练评测命令并记录实测指标。",
				}
			}
			if goal != "experiment_only" && hasRole("writer") {
				return chainDecision{
					nextRole:  "writer",
					nextStage: "manuscript_draft",
					taskHint:  writerDraftHint,
				}
			}
			if hasRole("chief") {
				return chainDecision{
					nextRole:  "chief",
					nextStage: "result_synthesis",
					taskHint:  "实验方案已通过评审收敛（plan/experiment_plan.md），请直接向用户做清晰收口汇报。",
				}
			}
			return chainDecision{nextStage: "completed", markCompleted: true}
		}
		if stage == "experiment_exec" {
			if isCriticFixBug(replyText) && hop < maxGroupRelayHops-6 && hasRole("engineer") {
				return chainDecision{
					nextRole:  "engineer",
					nextStage: "experiment_exec",
					taskHint:  "Critic 核查代码 Diff 和实测日志后发现实现问题或隐患，请先用 update_experiment_plan 列出修复与自检步骤，按意见修好代码自检后再次交棒复跑。",
				}
			}
			if isCriticPivotIdea(replyText) && canPivotIdea(room) && hasRole("architect") {
				return chainDecision{
					nextRole:     "architect",
					nextStage:    "experiment_plan",
					triggerPivot: true,
					taskHint:     "刚才那个假设在实测中被证伪了——科研里这很正常，负结果已经记录，别硬编理由。咱们自动切到备选创新点（或针对失败原因修正机制），请你完整更新四章顶会级实验方案白皮书 plan/experiment_plan.md（含更新后的工程实现步骤清单，如有新探针命令记得调 configure_research_pipeline 更新 probeCmd）并在新分支上推进下一轮验证。",
				}
			}
			if hasFullCmdAfterProbe(room) && hop < maxGroupRelayHops-6 && hasRole("runner") {
				return chainDecision{
					nextRole:  "runner",
					nextStage: "experiment_exec",
					taskHint:  "前期小规模验证已通过 Critic 复核，核心假设信号成立！现在请直接执行正式全量训练与评测命令（full run），把正式实测结果记录落盘。",
				}
			}
			if hasRole("chief") {
				return chainDecision{
					nextRole:  "chief",
					nextStage: "result_synthesis",
					taskHint:  "实验和 Critic 复核都收口了！请核对 results/experiment_results.md 与实测对比指标，用大白话跟用户汇报实测提升与关键发现。",
				}
			}
			return chainDecision{nextStage: "completed", markCompleted: true}
		}
		if stage == "manuscript_draft" {
			if !isCriticApproved(replyText) && meta.DraftReviewRejects < MaxReviewRejections && hop < maxGroupRelayHops-2 && hasRole("writer") {
				return chainDecision{
					nextRole:       "writer",
					nextStage:      "manuscript_draft",
					incDraftReject: true,
					taskHint:       fmt.Sprintf("Critic 提出了具体审稿修改意见（第 %d/%d 次打回，最多打回 %d 次；严禁重查外部文献）。请逐条消化并直接改好 manuscript/manuscript.md，跑一遍 verify_manuscript_grounding 后交回 @Critic。", meta.DraftReviewRejects+1, MaxReviewRejections, MaxReviewRejections),
				}
			}
			if hasRole("chief") {
				return chainDecision{
					nextRole:  "chief",
					nextStage: "manuscript_draft",
					taskHint:  "初稿审稿已收敛放行！请你用干脆利落的大白话给用户做一次完整收官：我们解决了什么痛点、最后定的是哪个创新点、实测效果（或预注册结论）如何、初稿和引用文件放在哪，收尾交付即可，不用再 @ 别人。",
				}
			}
			return chainDecision{nextStage: "completed", markCompleted: true}
		}
		if hasRole("chief") {
			return chainDecision{
				nextRole:  "chief",
				nextStage: stage,
				taskHint:  "Critic 已给出评审意见，请结合当前阶段进度收敛判断并向用户汇报或衔接下一步。",
			}
		}
		return chainDecision{}

	default:
		return chainDecision{}
	}
}

func (e *Engine) ensureIdeaPitchCardOnLatestChiefMsg(ctx context.Context, room *Group, chiefID string) {
	if room == nil || room.PipelineMeta == nil || len(room.PipelineMeta.CandidateIdeas) == 0 {
		return
	}
	msgs, err := e.store.ListMessages(ctx, ChatKindGroup, room.ID, emptyOr(room.CurrentPartID, "part_1"), 6)
	if err != nil || len(msgs) == 0 {
		return
	}
	for i := len(msgs) - 1; i >= 0; i-- {
		m := msgs[i]
		if m.SenderKind != "bot" || m.SenderID != chiefID {
			continue
		}
		for _, w := range m.Widgets {
			if w.Kind == "idea_pitch" {
				return
			}
		}
		m.Widgets = append(m.Widgets, BuildIdeaPitchCard(room))
		if e.store.UpdateMessage(ctx, &m) == nil {
			e.bus.Publish(SSEEvent{
				Type:       "message",
				ChatKind:   string(ChatKindGroup),
				ChatID:     room.ID,
				PartID:     m.PartID,
				SessionKey: BuildSessionKey(ChatKindGroup, room.ID, m.PartID),
				BotID:      m.SenderID,
				MessageID:  m.ID,
				Payload:    m,
			})
		}
		return
	}
}

func findGroupBotByRole(room *Group, bots []Bot, targetRole string) (Bot, bool) {
	memberSet := map[string]bool{}
	for _, mid := range room.Members {
		trimmed := strings.ToLower(strings.TrimSpace(mid))
		if trimmed != "" {
			memberSet[trimmed] = true
		}
	}
	if len(memberSet) == 0 && room.AdminBotID != "" {
		memberSet[strings.ToLower(strings.TrimSpace(room.AdminBotID))] = true
	}
	for _, b := range bots {
		if !memberSet[strings.ToLower(strings.TrimSpace(b.ID))] {
			continue
		}
		if canonicalResearchRole(b) == targetRole || strings.EqualFold(b.ID, targetRole) {
			return b, true
		}
	}
	return Bot{}, false
}

// dispatchGroupRelay implements deterministic single-baton layer-by-layer relay for research groups
// and @mention relay for general collaboration groups.
func (e *Engine) dispatchGroupRelay(ctx context.Context, room *Group, speaker Bot, replyText string, hop int) {
	if room == nil {
		return
	}
	e.dispatchGroupRelayWithEpoch(ctx, room, speaker, replyText, hop, e.currentGroupEpoch(room.ID))
}

func (e *Engine) dispatchGroupRelayWithEpoch(ctx context.Context, room *Group, speaker Bot, replyText string, hop int, expectedEpoch uint64) {
	if room == nil || hop >= maxGroupRelayHops || strings.TrimSpace(replyText) == "" {
		return
	}
	if e.currentGroupEpoch(room.ID) != expectedEpoch {
		return
	}
	latestRoom, err := e.store.GetGroup(ctx, room.ID)
	if err == nil && latestRoom != nil {
		room = latestRoom
	}
	bots, _ := e.store.ListBots(ctx)

	// Strict single-baton deterministic pipeline for Research Groups (membership-aware).
	if room.IsResearchGroup() {
		dec := nextResearchChainStepForMembers(room, speaker, replyText, hop, bots)
		if dec.ensurePitch && canonicalResearchRole(speaker) == "chief" {
			e.ensureIdeaPitchCardOnLatestChiefMsg(ctx, room, speaker.ID)
		}
		if dec.markCompleted {
			e.setGroupPipelineStage(ctx, room, "completed")
			return
		}
		if dec.autoSelect && room.PipelineMeta != nil && len(room.PipelineMeta.CandidateIdeas) > 0 && room.PipelineMeta.SelectedIdeaID == "" {
			_, _ = e.SelectInnovationIdea(ctx, room.ID, "auto", "", "", false)
			if refreshed, rErr := e.store.GetGroup(ctx, room.ID); rErr == nil && refreshed != nil {
				room = refreshed
			}
		}
		if dec.triggerPivot {
			fallback, pErr := e.PivotToFallbackIdea(ctx, room.ID, firstLineClip(replyText, 180))
			if pErr == nil {
				if refreshed, rErr := e.store.GetGroup(ctx, room.ID); rErr == nil && refreshed != nil {
					room = refreshed
				}
				if fallback != nil {
					dec.taskHint = fmt.Sprintf("原假设在实测中被证伪，负结果已记入 results/pivot_log.md。咱们已自动切到备选创新点「%s」（%s）。请你基于这个新切口在 plan/experiment_plan.md 更新完整的四章实验方案白皮书（写清系统架构、最小探针、消融矩阵及供 @Engineer 执行的 5–7 步清单），再往下推进。", fallback.Title, fallback.CoreMechanism)
				}
			}
		}
		if dec.ideationPhase != "" || dec.incIdeaRound {
			room = e.updateIdeationMeta(ctx, room, dec.ideationPhase, dec.incIdeaRound)
		}
		if dec.incPlanReject || dec.incPlanRevise || dec.incDraftReject {
			room = e.updateReviewMeta(ctx, room, dec.incPlanReject, dec.incPlanRevise, dec.incDraftReject)
		}
		if dec.nextRole != "" {
			if e.currentGroupEpoch(room.ID) != expectedEpoch {
				return
			}
			target, ok := findGroupBotByRole(room, bots, dec.nextRole)
			if !ok || target.ID == speaker.ID {
				return
			}
			if target.PresenceStatus == "dnd" {
				_ = e.coord.EnqueueNote(ctx, speaker.ID, speaker.Name, target.ID, room.ID, fmt.Sprintf("[课题接力] %s\n\n%s", dec.taskHint, replyText))
				return
			}
			if dec.nextStage != "" {
				room = e.setGroupPipelineStage(ctx, room, dec.nextStage)
			}
			go e.runRelayTarget(context.Background(), *room, speaker, target, dec.taskHint, replyText, hop, expectedEpoch)
			return
		}
		// Explicit GoalStage brake (e.g. goalStage == "ideation" after Chief pitches): do NOT fall through to ad-hoc @mention dispatch.
		if dec.ensurePitch {
			return
		}
	}

	// Non-research groups (or ad-hoc Chief turn): follow explicit @mentions.
	byName := map[string]Bot{}
	for _, b := range bots {
		byName[strings.ToLower(strings.TrimSpace(b.Name))] = b
		byName[strings.ToLower(strings.TrimSpace(b.ID))] = b
	}
	memberSet := map[string]bool{}
	for _, mid := range room.Members {
		memberSet[mid] = true
	}

	var mentioned []Bot
	seen := map[string]bool{speaker.ID: true}
	for _, m := range mentionRe.FindAllStringSubmatch(replyText, -1) {
		key := strings.ToLower(strings.TrimSpace(m[1]))
		if b, ok := byName[key]; ok && memberSet[b.ID] && !seen[b.ID] {
			seen[b.ID] = true
			if b.PresenceStatus == "dnd" {
				_ = e.coord.EnqueueNote(ctx, speaker.ID, speaker.Name, b.ID, room.ID, fmt.Sprintf("[群聊 %s @提及] %s", room.Name, replyText))
				continue
			}
			mentioned = append(mentioned, b)
		}
	}
	for _, target := range mentioned {
		go e.runRelayTarget(context.Background(), *room, speaker, target, "", replyText, hop, expectedEpoch)
	}
}

func (e *Engine) runRelayTarget(ctx context.Context, rm Group, speaker Bot, tb Bot, taskHint string, upstreamReply string, hop int, expectedEpoch uint64) {
	if e.currentGroupEpoch(rm.ID) != expectedEpoch {
		return
	}
	groupPartID := emptyOr(rm.CurrentPartID, "part_1")
	isChief := canonicalResearchRole(tb) == "chief" || tb.ID == rm.AdminBotID

	var goalPrompt string
	if taskHint != "" {
		goalPrompt = fmt.Sprintf("%s\n\n（%s 刚在群里同步了这些进展：）\n%s", taskHint, speaker.Name, strings.TrimSpace(upstreamReply))
	} else {
		goalPrompt = fmt.Sprintf("（群「%s」里 %s 刚 @了你：）\n%s", rm.Name, speaker.Name, strings.TrimSpace(upstreamReply))
	}

	work, _ := e.coord.CreateWork(ctx, tb.ID, rm.ID, "group_relay", speaker.ID, firstLineClip(emptyOr(taskHint, upstreamReply), 180))
	e.publishRoster(ctx)

	// Chief speaks directly in the Group Chat; specialist members run live inside their own
	// conversation (ChatKindBot) so the user can watch tool progress & steer them, then report back to the group.
	if isChief {
		chiefReply, runErr := e.runBotTurn(ctx, ChatKindGroup, rm.ID, groupPartID, tb, &rm, &work, goalPrompt)
		if runErr != nil {
			status := "failed"
			if strings.Contains(strings.ToLower(runErr.Error()), "canceled") {
				status = "stopped"
			}
			_, _, _ = e.coord.SettleWork(ctx, work.WorkID, status, "", runErr.Error())
			e.publishRoster(ctx)
			return
		}
		_, _, _ = e.coord.SettleWork(ctx, work.WorkID, "done", chiefReply, "")
		e.publishRoster(ctx)
		if e.currentGroupEpoch(rm.ID) == expectedEpoch && strings.TrimSpace(chiefReply) != "" {
			e.dispatchGroupRelayWithEpoch(ctx, &rm, tb, chiefReply, hop+1, expectedEpoch)
		}
		return
	}

	partID := emptyOr(tb.CurrentPartID, "part_1")
	memberChatID := ScopedBotChatID(rm.ID, tb.ID)
	banner := Message{
		ID:         newID("msg"),
		ChatKind:   ChatKindBot,
		ChatID:     memberChatID,
		PartID:     partID,
		SenderKind: "user",
		SenderID:   speaker.ID,
		SenderName: fmt.Sprintf("%s · %s", speaker.Name, rm.Name),
		WorkID:     work.WorkID,
		Content:    goalPrompt,
		Status:     "done",
		CreatedAt:  nowISO(),
	}
	if e.store.InsertMessage(ctx, &banner) == nil {
		e.bus.Publish(SSEEvent{
			Type:       "message",
			ChatKind:   string(ChatKindBot),
			ChatID:     memberChatID,
			PartID:     partID,
			SessionKey: BuildSessionKey(ChatKindBot, memberChatID, partID),
			BotID:      tb.ID,
			MessageID:  banner.ID,
			Payload:    banner,
		})
	}

	targetReply, runErr := e.runBotTurn(ctx, ChatKindBot, memberChatID, partID, tb, &rm, &work, goalPrompt)
	if runErr != nil {
		status := "failed"
		if strings.Contains(strings.ToLower(runErr.Error()), "canceled") {
			status = "stopped"
		}
		_, _, _ = e.coord.SettleWork(ctx, work.WorkID, status, "", runErr.Error())
		e.publishRoster(ctx)
		return
	}
	_, _, _ = e.coord.SettleWork(ctx, work.WorkID, "done", targetReply, "")
	e.publishRoster(ctx)

	if e.currentGroupEpoch(rm.ID) != expectedEpoch {
		return
	}
	var mirrorWidgets []WidgetCard
	var mirrorAttachments []MessageAttachment
	if recent, rErr := e.store.ListMessages(ctx, ChatKindBot, memberChatID, partID, 3); rErr == nil {
		for i := len(recent) - 1; i >= 0; i-- {
			if recent[i].SenderKind == "bot" && recent[i].SenderID == tb.ID {
				for _, w := range recent[i].Widgets {
					switch w.Kind {
					case "execution_plan", "experiment_spec", "deepview", "manuscript_delivery", "config_receipt":
						mirrorWidgets = append(mirrorWidgets, w)
					}
				}
				mirrorAttachments = append(mirrorAttachments, recent[i].Attachments...)
				break
			}
		}
	}
	trimmedReply := strings.TrimSpace(targetReply)
	if trimmedReply == "" || strings.EqualFold(trimmedReply, "[PASS]") {
		if len(mirrorWidgets) > 0 {
			e.SyncGroupLiveMirrorMessage(ctx, &rm, tb, work.WorkID, mirrorWidgets, "", mirrorAttachments, "done")
		}
		return
	}
	if !e.SyncGroupLiveMirrorMessage(ctx, &rm, tb, work.WorkID, mirrorWidgets, trimmedReply, mirrorAttachments, "done") {
		groupMsg := Message{
			ID:          newID("msg"),
			ChatKind:    ChatKindGroup,
			ChatID:      rm.ID,
			PartID:      groupPartID,
			SenderKind:  "bot",
			SenderID:    tb.ID,
			SenderName:  tb.Name,
			WorkID:      work.WorkID,
			Content:     trimmedReply,
			Widgets:     mirrorWidgets,
			Attachments: mirrorAttachments,
			Status:      "done",
			CreatedAt:   nowISO(),
		}
		if e.store.InsertMessage(ctx, &groupMsg) == nil {
			e.bus.Publish(SSEEvent{
				Type:       "message",
				ChatKind:   string(ChatKindGroup),
				ChatID:     rm.ID,
				PartID:     groupPartID,
				SessionKey: BuildSessionKey(ChatKindGroup, rm.ID, groupPartID),
				BotID:      tb.ID,
				MessageID:  groupMsg.ID,
				Payload:    groupMsg,
			})
		}
	}
	e.dispatchGroupRelayWithEpoch(ctx, &rm, tb, trimmedReply, hop+1, expectedEpoch)
}

func (e *Engine) AnswerWidget(ctx context.Context, msgID, widgetID, answer string) error {
	m, err := e.store.GetMessage(ctx, msgID)
	if err != nil || m == nil {
		return fmt.Errorf("未找到消息: %s", msgID)
	}
	now := nowISO()
	var target *WidgetCard
	prevStatus := ""
	for i := range m.Widgets {
		if m.Widgets[i].ID == widgetID {
			prevStatus = m.Widgets[i].Status
			target = &m.Widgets[i]
			break
		}
	}
	if target == nil {
		return fmt.Errorf("未找到卡片: %s", widgetID)
	}
	if target.Kind == "approval" {
		if prevStatus != "pending" {
			return nil
		}
		_, _, delivered := e.resolvePendingApproval(widgetID, answer)
		if delivered {
			// Live turn owns msg in-memory; awaitToolApproval persists & publishes the settled widget
			// so AnswerWidget must not write a stale message snapshot back to SQLite.
			return nil
		}
		target.Status = "cancelled"
		target.Answer = "该审批请求已过期（任务已结束）"
		target.AnsweredAt = now
		if err := e.store.UpdateMessage(ctx, m); err != nil {
			return err
		}
		e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(m.ChatKind), ChatID: m.ChatID, PartID: m.PartID, Payload: *m})
		return nil
	}
	target.Status = "answered"
	target.Answer = answer
	target.AnsweredAt = now
	if target.Kind == "secret" && target.SecretName != "" {
		if err := e.store.SaveSecret(ctx, target.SecretName, answer, target.Delivery); err != nil {
			return err
		}
		target.Answer = "已安全保存密钥 $" + target.SecretName
		answer = "密钥 " + target.SecretName + " 已安全保存至环境变量（不回显明文）。请继续。"
		e.publishRoster(ctx)
	}
	if m.ChatKind == ChatKindGroup && target.Kind == "idea_pitch" {
		// Supported answer format: "select:<ideaId>:<nextGoalStage>" or JSON {"ideaId":"...","nextGoalStage":"...","note":"..."}
		var sel struct {
			IdeaID        string `json:"ideaId"`
			NextGoalStage string `json:"nextGoalStage"`
			Note          string `json:"note"`
		}
		if strings.HasPrefix(strings.TrimSpace(answer), "{") {
			_ = json.Unmarshal([]byte(answer), &sel)
		} else if strings.HasPrefix(answer, "select:") {
			parts := strings.SplitN(strings.TrimPrefix(answer, "select:"), ":", 2)
			sel.IdeaID = strings.TrimSpace(parts[0])
			if len(parts) > 1 {
				sel.NextGoalStage = strings.TrimSpace(parts[1])
			}
		} else {
			sel.IdeaID = strings.TrimSpace(answer)
		}
		if sel.IdeaID != "" {
			msgSummary, selErr := e.SelectInnovationIdea(ctx, m.ChatID, sel.IdeaID, sel.NextGoalStage, sel.Note, true)
			if selErr != nil {
				return selErr
			}
			if latestGrp, gErr := e.store.GetGroup(ctx, m.ChatID); gErr == nil && latestGrp != nil {
				target.RawJSON = BuildIdeaPitchCard(latestGrp).RawJSON
			}
			target.Answer = msgSummary
			if err := e.store.UpdateMessage(ctx, m); err != nil {
				return err
			}
			e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(m.ChatKind), ChatID: m.ChatID, Payload: *m})
			return nil
		}
	}
	if m.ChatKind == ChatKindGroup && target.Kind == "milestone_gate" {
		if strings.Contains(answer, "确认") || strings.EqualFold(strings.TrimSpace(answer), "confirm_advance") {
			var payload struct {
				NextStage string `json:"nextStage"`
				Summary   string `json:"summary"`
			}
			_ = json.Unmarshal([]byte(target.RawJSON), &payload)
			target.Answer = "已确认，推进至 " + pipelineStageLabel(payload.NextStage)
			if err := e.store.UpdateMessage(ctx, m); err != nil {
				return err
			}
			e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(m.ChatKind), ChatID: m.ChatID, Payload: *m})
			_, _, _, _ = e.AdvancePipelineStage(ctx, m.ChatID, payload.NextStage, payload.Summary, true)
			return nil
		}
	}
	if m.ChatKind == ChatKindGroup && (strings.HasPrefix(target.ID, "research_intake") || target.ViewType == "form") {
		if formatted := e.applyResearchIntakeAnswer(ctx, m.ChatID, answer); formatted != "" {
			target.Answer = formatted
			answer = formatted
		}
	}
	if err := e.store.UpdateMessage(ctx, m); err != nil {
		return err
	}
	e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(m.ChatKind), ChatID: m.ChatID, Payload: *m})

	if m.SenderID != "" {
		targetChatID := m.ChatID
		replyPrompt := fmt.Sprintf("[用户已回答确认卡片「%s」]\n选择/输入：%s\n请继续执行。", target.Title, answer)
		_, _ = e.SendUserMessage(ctx, m.ChatKind, targetChatID, replyPrompt, m.ID, nil)
	}
	return nil
}

func (e *Engine) applyResearchIntakeAnswer(ctx context.Context, groupID, rawAnswer string) string {
	var form struct {
		Goal        string   `json:"goal"`
		Papers      string   `json:"papers"`
		RepoPath    string   `json:"repoPath"`
		TrainCmd    string   `json:"trainCmd"`
		EvalCmd     string   `json:"evalCmd"`
		GoalStage   string   `json:"goalStage"`
		FrozenPaths []string `json:"frozenPaths"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(rawAnswer)), &form); err != nil {
		return ""
	}
	g, err := e.store.GetGroup(ctx, groupID)
	if err != nil || g == nil {
		return ""
	}
	changed := false
	if rp := strings.TrimSpace(form.RepoPath); rp != "" {
		g.RepoPath = filepath.Clean(rp)
		changed = true
	}
	if tc := strings.TrimSpace(form.TrainCmd); tc != "" {
		g.TrainCmd = tc
		changed = true
	}
	if ec := strings.TrimSpace(form.EvalCmd); ec != "" {
		g.EvalCmd = ec
		changed = true
	}
	if gs := strings.TrimSpace(form.GoalStage); gs != "" {
		g.GoalStage = gs
		changed = true
	}
	if len(form.FrozenPaths) > 0 {
		g.FrozenPaths = form.FrozenPaths
		changed = true
	} else if len(g.FrozenPaths) == 0 {
		g.FrozenPaths = autoresearch.DefaultFrozenPaths
		changed = true
	}
	if changed {
		_ = e.store.SaveGroup(ctx, *g)
		e.publishRoster(ctx)
	}
	var lines []string
	if strings.TrimSpace(form.Goal) != "" {
		lines = append(lines, "课题目标："+strings.TrimSpace(form.Goal))
	}
	if strings.TrimSpace(form.Papers) != "" {
		lines = append(lines, "参考论文："+strings.TrimSpace(form.Papers))
	}
	if g.RepoPath != "" {
		lines = append(lines, "本地代码仓："+g.RepoPath)
	} else {
		lines = append(lines, "本地代码仓：（未填写，仅止步于调研与方案阶段）")
	}
	if g.TrainCmd != "" {
		lines = append(lines, "训练命令："+g.TrainCmd)
	}
	if g.EvalCmd != "" {
		lines = append(lines, "评测命令："+g.EvalCmd)
	}
	if g.GoalStage != "" {
		lines = append(lines, "目标阶段："+g.GoalStage)
	}
	return strings.Join(lines, "\n")
}

func (e *Engine) ToggleReaction(ctx context.Context, msgID, emoji string) (*Message, error) {
	m, err := e.store.GetMessage(ctx, msgID)
	if err != nil || m == nil {
		return nil, fmt.Errorf("未找到消息: %s", msgID)
	}
	found := false
	next := make([]MessageReaction, 0, len(m.Reactions))
	for _, r := range m.Reactions {
		if r.Emoji == emoji {
			found = true
			hasUser := false
			keptUsers := make([]string, 0, len(r.Users))
			for _, u := range r.Users {
				if u == "user" {
					hasUser = true
				} else {
					keptUsers = append(keptUsers, u)
				}
			}
			if !hasUser {
				keptUsers = append(keptUsers, "user")
			}
			if len(keptUsers) > 0 {
				r.Users = keptUsers
				next = append(next, r)
			}
		} else {
			next = append(next, r)
		}
	}
	if !found {
		next = append(next, MessageReaction{Emoji: emoji, Users: []string{"user"}})
	}
	m.Reactions = next
	if err := e.store.UpdateMessage(ctx, m); err != nil {
		return nil, err
	}
	e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(m.ChatKind), ChatID: m.ChatID, Payload: *m})
	return m, nil
}

// PostResearchIntakeCard posts Chief's initial ask_user intake form card in a newly created research group
// so the user confirms research goal, reference papers, local repo path, run commands, and target stage before dispatch.
func (e *Engine) PostResearchIntakeCard(ctx context.Context, g Group) *Message {
	chiefID := g.AdminBotID
	if chiefID == "" {
		chiefID = "chief"
	}
	chiefName := "Chief"
	if b, _ := e.store.GetBot(ctx, chiefID); b != nil && b.Name != "" {
		chiefName = b.Name
	}
	now := nowISO()
	initPayload, _ := json.Marshal(map[string]any{
		"repoPath":    g.RepoPath,
		"trainCmd":    g.TrainCmd,
		"evalCmd":     g.EvalCmd,
		"goalStage":   emptyOr(g.GoalStage, "survey_and_plan"),
		"frozenPaths": g.FrozenPaths,
	})
	card := WidgetCard{
		ID:          "research_intake_" + newID("wgt"),
		Kind:        "ask_user",
		ViewType:    "form",
		Title:       "立项访谈 · 确认课题目标与实验环境",
		Prompt:      "请确认本课题的研究目标、参考论文、本地代码仓路径、运行命令与目标阶段；确认后我将按 6-Bot 权限分工派单（未填本地代码仓与命令时将止步于调研与方案阶段，绝不伪造实验结果）。",
		AllowCustom: true,
		RawJSON:     string(initPayload),
		Status:      "pending",
	}
	msg := Message{
		ID:         newID("msg"),
		ChatKind:   ChatKindGroup,
		ChatID:     g.ID,
		PartID:     emptyOr(g.CurrentPartID, "part_1"),
		SenderKind: "bot",
		SenderID:   chiefID,
		SenderName: chiefName,
		Content:    "欢迎进入 **ReadX Lab 科研课题群**！在开始派单前，请先通过下方立项访谈卡确认课题目标与本地实验环境：",
		Widgets:    []WidgetCard{card},
		Status:     "done",
		CreatedAt:  now,
	}
	if err := e.store.InsertMessage(ctx, &msg); err != nil {
		return nil
	}
	e.bus.Publish(SSEEvent{
		Type:      "message",
		ChatKind:  string(ChatKindGroup),
		ChatID:    g.ID,
		BotID:     chiefID,
		MessageID: msg.ID,
		Payload:   msg,
	})
	return &msg
}

// SeedResearchTeam initializes the 7-Bot ReadX Lab research team
// (Chief, Scout, Architect, Engineer, Runner, Critic, Writer)
// and creates a pure-dialogue AutoResearch topic group in full_auto mode (Chat-as-Config, no blocking intake form).
func (e *Engine) SeedResearchTeam(ctx context.Context) (*Group, error) {
	now := nowISO()
	chief, _ := e.store.GetBot(ctx, "chief")
	chiefID := "chief"
	if chief != nil {
		chiefID = chief.ID
	}
	specs := []Bot{
		{ID: "scout", Name: "Scout", Role: "文献侦察", Shape: "owl", Color: "cyan", Instructions: "文献侦察（Scout）：专注 ReadX 本地书库与学术检索，提炼 SOTA 与开源基线；仅可写入 survey/，并用 register_verified_citation 登记真实引用白名单。无代码写权限与算力权限。"},
		{ID: "architect", Name: "Architect", Role: "方案架构", Shape: "star", Color: "violet", Instructions: "方案架构（Architect）：基于文献调研与历史教训提出可证伪假说与多分支实验矩阵（baseline/proposed/ablation），仅可写入 plan/ 与 results/，主动接受 Critic 对抗审查。无代码写权限。"},
		{ID: "engineer", Name: "Engineer", Role: "代码工程", Shape: "octopus", Color: "green", Instructions: "代码工程（Engineer）：唯一允许写码的成员，可自动扫描本地仓库推断训练/评测命令，并在独立 git worktree 的可变代码区改码自检；严禁触碰冻结评测区（Frozen Zone）。"},
		{ID: "runner", Name: "Runner", Role: "算力管家（零 Token）", Shape: "sprout", Color: "magenta", Instructions: "算力管家（Runner）：零 Token 本地命令执行器，不调用大模型，直接运行训练/评测命令、处理 OOM 降级，并将实测指标写入不可变实验账本并回传结果图。"},
		{ID: "critic", Name: "Critic", Role: "对抗审稿", Shape: "bear", Color: "orange", Instructions: "对抗审稿（Critic）：只读代码 Diff、实验账本与初稿，在方案预审、实验审查、初稿终审三道关卡核查数据泄露与伪影问题，必要时调用 veto_branch 一票否决。无写码权限。"},
		{ID: "writer", Name: "Writer", Role: "论文执笔", Shape: "acorn", Color: "blue", Instructions: "论文执笔（Writer）：物理沙箱严格锁定在 manuscript/ 目录，负责同步撰写 manuscript.md 与模块化 LaTeX 工程（main.tex / sections/*.tex），完成后必须调用 verify_manuscript_grounding 通过引用白名单与数值一致性双闸门核验。"},
	}
	var memberIDs []string
	memberIDs = append(memberIDs, chiefID)
	allSkills := e.ListInstalledSkills(ctx)
	for _, spec := range specs {
		existing, _ := e.store.GetBot(ctx, spec.ID)
		if existing == nil {
			existing, _ = e.store.GetBot(ctx, spec.Name)
		}
		if existing != nil {
			memberIDs = append(memberIDs, existing.ID)
			continue
		}
		spec.Effort = "medium"
		spec.PermissionPreset = "full"
		spec.CurrentPartID = "part_1"
		spec.Parts = []ChatPart{{ID: "part_1", Title: "初始会话", CreatedAt: now}}
		spec.CreatedAt = now
		spec.UpdatedAt = now
		_ = e.store.SaveBot(ctx, spec)
		memberIDs = append(memberIDs, spec.ID)
	}
	if len(allSkills) > 0 {
		_, _ = e.AutoAssignSkillsByRole(ctx)
	}
	grpName := "科研课题群"
	if existingGrp, _ := e.store.GetGroup(ctx, grpName); existingGrp != nil {
		// Upgrade existing 6-Bot group seamlessly to include Writer + default pipeline metadata
		hasWriter := false
		for _, mid := range existingGrp.Members {
			if mid == "writer" {
				hasWriter = true
				break
			}
		}
		if !hasWriter {
			existingGrp.Members = append(existingGrp.Members, "writer")
		}
		if existingGrp.PipelineStage == "" {
			existingGrp.PipelineStage = "topic_scoping"
		}
		if existingGrp.AutoPilot == "" {
			existingGrp.AutoPilot = "full_auto"
		}
		existingGrp.Notice = "7-Bot 全自动对话式科研团队：Chief 总管、Scout 文献、Architect 方案、Engineer 写码、Runner 零 Token 算力、Critic 对抗审稿、Writer 论文执笔。"
		_ = e.store.SaveGroup(ctx, *existingGrp)
		e.publishRoster(ctx)
		return existingGrp, nil
	}
	grpID := newID("grp")
	grpWorkDir := DefaultWorkspaceDir(e.dataRoot, grpID)
	_ = os.MkdirAll(grpWorkDir, 0o755)
	hw := autoresearch.ProbeHardware(ctx)
	hwSummary := hw.Accelerator
	if hw.GPUName != "" {
		hwSummary = fmt.Sprintf("%s (%s, %dGB)", hw.Accelerator, hw.GPUName, hw.VRAMGB)
	}
	g := Group{
		ID:               grpID,
		Name:             grpName,
		Named:            true,
		Notice:           "7-Bot 全自动对话式科研团队：Chief 总管、Scout 文献、Architect 方案、Engineer 写码、Runner 零 Token 算力、Critic 对抗审稿、Writer 论文执笔。",
		Mode:             "admin",
		AdminBotID:       chiefID,
		Members:          memberIDs,
		PermissionPreset: "full",
		WorkDir:          grpWorkDir,
		Pinned:           true,
		FrozenPaths:      append([]string(nil), autoresearch.DefaultFrozenPaths...),
		GoalStage:        "manuscript_draft",
		PipelineStage:    "topic_scoping",
		AutoPilot:        "full_auto",
		PipelineMeta: &ResearchPipelineMeta{
			Track:           "track_b_protocol",
			HardwareTier:    hw.Tier,
			HardwareSummary: hwSummary,
		},
		Todos:         []GroupTodo{},
		Tasks:         []GroupTask{},
		CurrentPartID: "part_1",
		Parts:         []ChatPart{{ID: "part_1", Title: "初始会话", CreatedAt: now}},
		CreatedAt:     now,
		UpdatedAt:     now,
	}
	if err := e.store.SaveGroup(ctx, g); err != nil {
		return nil, err
	}
	sys := Message{
		ID:         newID("sys"),
		ChatKind:   ChatKindGroup,
		ChatID:     g.ID,
		PartID:     g.CurrentPartID,
		SenderKind: "system",
		SenderName: "系统",
		Content:    "7 人科研小队已就位（Chief、Scout、Architect、Engineer、Runner、Critic、Writer）。直接丢一句你想研究的方向就行——想只脑暴创新点、只出方案，还是跑完整实验写初稿都可以。",
		Status:     "done",
		CreatedAt:  now,
	}
	_ = e.store.InsertMessage(ctx, &sys)
	e.publishRoster(ctx)
	return &g, nil
}

// DispatchManualWork creates and launches an isolated background work order (chat_kind='work')
// assigned directly by the user to a target Bot without polluting the Bot's 1v1 private DM.
func (e *Engine) DispatchManualWork(ctx context.Context, botID, roomID, goal, deliverTo string) (*Work, error) {
	goal = strings.TrimSpace(goal)
	if goal == "" {
		return nil, fmt.Errorf("派单目标不能为空")
	}
	targetBot, err := e.store.GetBot(ctx, strings.TrimSpace(botID))
	if err != nil || targetBot == nil {
		return nil, fmt.Errorf("未找到目标 Bot: %s", botID)
	}
	if deliverTo != "user" && deliverTo != "silent" {
		deliverTo = "user"
	}
	var room *Group
	if strings.TrimSpace(roomID) != "" {
		room, _ = e.store.GetGroup(ctx, strings.TrimSpace(roomID))
	}
	if targetBot.PresenceStatus == "dnd" {
		_ = e.coord.EnqueueNote(ctx, "user", "用户", targetBot.ID, strings.TrimSpace(roomID), "[勿扰期间手动派单] "+goal)
		return nil, fmt.Errorf("%s 当前处于勿扰模式，任务已存入其静默收件箱，切回 Online 后自动处理", targetBot.Name)
	}
	cw, _, err := e.coord.CreateDelegatedWork(ctx, "", "user", targetBot.ID, strings.TrimSpace(roomID), deliverTo, goal)
	if err != nil {
		return nil, err
	}
	// Persist the initial dispatch prompt inside the isolated work track so audit views immediately show it.
	dispatchMsg := Message{
		ID:         newID("msg"),
		ChatKind:   ChatKindWork,
		ChatID:     cw.WorkID,
		PartID:     "main",
		SenderKind: "user",
		SenderID:   "user",
		SenderName: "派单指令",
		WorkID:     cw.WorkID,
		Content:    goal,
		Status:     "done",
		CreatedAt:  nowISO(),
	}
	_ = e.store.InsertMessage(ctx, &dispatchMsg)
	e.publishRoster(ctx)

	workPrompt := fmt.Sprintf("[Work #%s Manual Dispatch]\n%s", cw.WorkRef, cw.Goal)
	go func(bw Bot, w Work, rm *Group) {
		reply, runErr := e.runBotTurn(context.Background(), ChatKindWork, w.WorkID, "main", bw, rm, &w, workPrompt)
		if runErr != nil {
			_, _, _ = e.coord.SettleWork(context.Background(), w.WorkID, "failed", "", runErr.Error())
			e.publishRoster(context.Background())
			return
		}
		_, _, _ = e.coord.SettleWork(context.Background(), w.WorkID, "done", reply, "")
		if w.DeliverTo == "user" && rm != nil && strings.TrimSpace(reply) != "" {
			deliverMsg := Message{
				ID:         newID("msg"),
				ChatKind:   ChatKindGroup,
				ChatID:     rm.ID,
				PartID:     rm.CurrentPartID,
				SenderKind: "bot",
				SenderID:   bw.ID,
				SenderName: bw.Name,
				WorkID:     w.WorkID,
				Content:    fmt.Sprintf("【工单 #%s 已完成】\n%s", w.WorkRef, reply),
				Status:     "done",
				CreatedAt:  nowISO(),
			}
			if e.store.InsertMessage(context.Background(), &deliverMsg) == nil {
				e.bus.Publish(SSEEvent{
					Type:       "message",
					ChatKind:   string(ChatKindGroup),
					ChatID:     rm.ID,
					PartID:     rm.CurrentPartID,
					SessionKey: BuildSessionKey(ChatKindGroup, rm.ID, rm.CurrentPartID),
					BotID:      bw.ID,
					MessageID:  deliverMsg.ID,
					Payload:    deliverMsg,
				})
			}
		}
		e.publishRoster(context.Background())
	}(*targetBot, cw, room)

	return &cw, nil
}

// ProbeComputeNode probes either local or remote SSH compute hardware, persists the cached report & TOFU host fingerprint, and returns the updated node.
func (e *Engine) ProbeComputeNode(ctx context.Context, nodeID string) (*ComputeNode, error) {
	cfg, err := e.store.ResolveComputeNodeConfig(ctx, nodeID)
	if err != nil {
		return nil, err
	}
	rep, err := autoresearch.ProbeNodeHardware(ctx, cfg)
	if err != nil {
		return nil, err
	}
	hw := convertNodeHardware(rep)
	if err := e.store.UpdateComputeNodeProbe(ctx, cfg.ID, hw, rep.HostFingerprint); err != nil {
		return nil, err
	}
	e.publishRoster(ctx)
	return e.store.GetComputeNode(ctx, cfg.ID)
}

func convertNodeHardware(rep autoresearch.NodeHardwareReport) ComputeNodeHardware {
	gpus := make([]GpuDevice, 0, len(rep.GPUs))
	for _, g := range rep.GPUs {
		gpus = append(gpus, GpuDevice{
			Index:          g.Index,
			Name:           g.Name,
			MemoryTotalMB:  g.MemoryTotalMB,
			MemoryFreeMB:   g.MemoryFreeMB,
			UtilizationPct: g.UtilizationPct,
		})
	}
	return ComputeNodeHardware{
		Tier:             rep.Tier,
		Accelerator:      rep.Accelerator,
		GPUs:             gpus,
		CPUCores:         rep.CPUCores,
		RAMGB:            rep.RAMGB,
		DiskFreeGB:       rep.DiskFreeGB,
		PythonPath:       rep.PythonPath,
		TorchCUDA:        rep.TorchCUDA,
		OS:               rep.OS,
		Summary:          rep.Summary,
		RecommendedScale: rep.RecommendedScale,
		Notes:            rep.Notes,
	}
}

// PreflightGroupInception verifies SSH/local compute connectivity, GPU budget for assignedGpuIds,
// repository existence/writability/git status, and infers train/eval/frozen defaults before creating a group.
func (e *Engine) PreflightGroupInception(ctx context.Context, req GroupPreflightRequest) GroupPreflightResult {
	res := GroupPreflightResult{
		OK:     true,
		Checks: make([]PreflightCheckItem, 0, 4),
	}
	nodeID := strings.TrimSpace(req.ComputeNodeID)
	if nodeID == "" {
		nodeID = "local"
	}
	cfg, err := e.store.ResolveComputeNodeConfig(ctx, nodeID)
	if err != nil {
		res.OK = false
		res.Error = err.Error()
		res.Checks = append(res.Checks, PreflightCheckItem{Key: "compute", Label: "算力节点配置", Status: "error", Message: err.Error()})
		return res
	}

	rep, err := autoresearch.ProbeNodeHardware(ctx, cfg)
	if err != nil {
		res.OK = false
		res.Error = err.Error()
		res.Checks = append(res.Checks, PreflightCheckItem{Key: "compute", Label: "算力连通与 GPU 探测", Status: "error", Message: err.Error()})
		return res
	}
	tier, _, scale, summary := autoresearch.ComputeTierForGPUs(rep, req.AssignedGPUIDs)
	hw := convertNodeHardware(rep)
	hw.Tier = tier
	hw.Summary = summary
	hw.RecommendedScale = scale
	_ = e.store.UpdateComputeNodeProbe(ctx, cfg.ID, hw, rep.HostFingerprint)

	res.ComputeTier = tier
	res.Hardware = &hw
	res.HostFingerprint = rep.HostFingerprint
	res.DiskFreeGB = rep.DiskFreeGB
	gpuMsg := summary
	if strings.TrimSpace(req.AssignedGPUIDs) != "" {
		gpuMsg = fmt.Sprintf("锁定 GPU [%s] · %s", strings.TrimSpace(req.AssignedGPUIDs), summary)
	}
	res.Checks = append(res.Checks, PreflightCheckItem{Key: "compute", Label: "算力连通与显存探测", Status: "ok", Message: gpuMsg})

	pathMode := strings.TrimSpace(req.PathMode)
	if pathMode == "" {
		if cfg.Kind == "remote_ssh" {
			if strings.TrimSpace(req.RemoteRepoPath) != "" {
				pathMode = "remote_direct"
			} else {
				pathMode = "none"
			}
		} else if strings.TrimSpace(req.RepoPath) != "" {
			pathMode = "local_only"
		} else {
			pathMode = "none"
		}
	}

	if pathMode == "none" {
		res.InferredFrozenPaths = append([]string(nil), autoresearch.DefaultFrozenPaths...)
		res.Checks = append(res.Checks, PreflightCheckItem{
			Key:     "path",
			Label:   "项目路径绑定",
			Status:  "skipped",
			Message: "纯调研与预注册方案模式（未绑定代码仓，自动启用防造假护栏）",
		})
		return res
	}

	scan, scanErr := autoresearch.ScanRepo(ctx, cfg, pathMode, req.RepoPath, req.RemoteRepoPath)
	if scanErr != nil {
		res.OK = false
		res.Error = scanErr.Error()
		res.Checks = append(res.Checks, PreflightCheckItem{Key: "path", Label: "项目路径校验", Status: "error", Message: scanErr.Error()})
		return res
	}

	res.IsGitRepo = scan.IsGitRepo
	res.InferredTrainCmd = scan.InferredTrainCmd
	res.InferredEvalCmd = scan.InferredEvalCmd
	res.InferredFrozenPaths = scan.InferredFrozenPaths
	res.FrozenBaselineSHA256 = scan.FrozenBaselineSHA256
	if scan.DiskFreeGB > 0 {
		res.DiskFreeGB = scan.DiskFreeGB
		if scan.DiskFreeGB < 5 {
			res.Warnings = append(res.Warnings, fmt.Sprintf("目标目录剩余磁盘空间仅 %d GB，建议清理空间后再跑长训练", scan.DiskFreeGB))
		}
	}
	pathMsg := "目录可读写"
	if scan.IsGitRepo {
		pathMsg += " · Git 仓库已就绪（支持 Worktree 分支隔离）"
	} else {
		pathMsg += " · 非 Git 仓库（将启用目录快照沙箱）"
	}
	res.Checks = append(res.Checks, PreflightCheckItem{Key: "path", Label: "项目路径与 Git 核验", Status: "ok", Message: pathMsg})

	cmdMsg := "未自动识别到标准 train/eval 脚本，可手动填写或交由 Engineer 进群探测"
	cmdStatus := "warn"
	if scan.InferredTrainCmd != "" || scan.InferredEvalCmd != "" {
		cmdStatus = "ok"
		cmdMsg = fmt.Sprintf("已推断训练：%s · 评测：%s", emptyOr(scan.InferredTrainCmd, "待定"), emptyOr(scan.InferredEvalCmd, "待定"))
	}
	res.Checks = append(res.Checks, PreflightCheckItem{Key: "scripts", Label: "脚本自动推断与冻结区", Status: cmdStatus, Message: cmdMsg})
	return res
}

// ResearchTeamRolesForGoalStage returns the canonical ordered Bot IDs needed for a given goalStage.
func ResearchTeamRolesForGoalStage(goalStage string) []string {
	switch NormalizeGoalStage(goalStage) {
	case "ideation", "survey_and_plan":
		return []string{"chief", "scout", "architect", "critic"}
	case "experiment_only":
		return []string{"chief", "scout", "architect", "engineer", "runner", "critic"}
	default:
		return []string{"chief", "scout", "architect", "engineer", "runner", "critic", "writer"}
	}
}

// EnsureResearchTeamBots guarantees all 7 canonical research team Bots exist and returns their ordered IDs.
func (e *Engine) EnsureResearchTeamBots(ctx context.Context) []string {
	return e.EnsureResearchTeamBotsForGoal(ctx, "manuscript_draft")
}

// EnsureResearchTeamBotsForGoal guarantees only the research team Bots required for goalStage exist and returns their ordered IDs.
func (e *Engine) EnsureResearchTeamBotsForGoal(ctx context.Context, goalStage string) []string {
	now := nowISO()
	chiefID := "chief"
	if chief, _ := e.store.GetBot(ctx, "chief"); chief != nil {
		chiefID = chief.ID
	}
	wanted := make(map[string]bool)
	for _, r := range ResearchTeamRolesForGoalStage(goalStage) {
		wanted[r] = true
	}
	specs := []Bot{
		{ID: "scout", Name: "Scout", Role: "文献侦察", Shape: "owl", Color: "cyan", Instructions: "文献侦察（Scout）：专注 ReadX 本地书库与学术检索，提炼 SOTA 与开源基线；仅可写入 survey/，并用 register_verified_citation 登记真实引用白名单。无代码写权限与算力权限。"},
		{ID: "architect", Name: "Architect", Role: "方案架构", Shape: "star", Color: "violet", Instructions: "方案架构（Architect）：基于文献调研与历史教训提出可证伪假说与多分支实验矩阵（baseline/proposed/ablation），仅可写入 plan/ 与 results/，主动接受 Critic 对抗审查。无代码写权限。"},
		{ID: "engineer", Name: "Engineer", Role: "代码工程", Shape: "octopus", Color: "green", Instructions: "代码工程（Engineer）：唯一允许写码的成员，可自动扫描本地或远端仓库推断训练/评测命令，并在独立 git worktree 的可变代码区改码自检；严禁触碰冻结评测区（Frozen Zone）。"},
		{ID: "runner", Name: "Runner", Role: "算力管家（零 Token）", Shape: "sprout", Color: "magenta", Instructions: "算力管家（Runner）：零 Token 本地/远端 SSH 命令执行器，不调用大模型，直接运行训练/评测命令、处理 OOM 降级，并将实测指标写入不可变实验账本并回传结果图。"},
		{ID: "critic", Name: "Critic", Role: "对抗审稿", Shape: "bear", Color: "orange", Instructions: "对抗审稿（Critic）：只读代码 Diff、实验账本与初稿，在方案预审、实验审查、初稿终审三道关卡核查数据泄露与伪影问题，必要时调用 veto_branch 一票否决。无写码权限。"},
		{ID: "writer", Name: "Writer", Role: "论文执笔", Shape: "acorn", Color: "blue", Instructions: "论文执笔（Writer）：物理沙箱严格锁定在 manuscript/ 目录，负责同步撰写 manuscript.md 与模块化 LaTeX 工程（main.tex / sections/*.tex），完成后必须调用 verify_manuscript_grounding 通过引用白名单与数值一致性双闸门核验。"},
	}
	ids := []string{chiefID}
	createdAny := false
	for _, spec := range specs {
		if !wanted[spec.ID] {
			continue
		}
		existing, _ := e.store.GetBot(ctx, spec.ID)
		if existing == nil {
			existing, _ = e.store.GetBot(ctx, spec.Name)
		}
		if existing != nil {
			ids = append(ids, existing.ID)
			continue
		}
		spec.Effort = "medium"
		spec.PermissionPreset = "full"
		spec.CurrentPartID = "part_1"
		spec.Parts = []ChatPart{{ID: "part_1", Title: "初始会话", CreatedAt: now}}
		spec.CreatedAt = now
		spec.UpdatedAt = now
		_ = e.store.SaveBot(ctx, spec)
		ids = append(ids, spec.ID)
		createdAny = true
	}
	if createdAny {
		if bots, err := e.store.ListBots(ctx); err == nil {
			if skills := e.ListInstalledSkills(ctx); len(skills) > 0 {
				assignments := BuildRoleSkillAssignments(bots, skills)
				for _, b := range bots {
					if len(b.SkillIDs) == 0 && len(assignments[b.ID]) > 0 {
						b.SkillIDs = assignments[b.ID]
						_ = e.store.SaveBot(ctx, b)
					}
				}
			}
		}
	}
	return ids
}
