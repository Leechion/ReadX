package researchbot

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"cbctv2/server/internal/ai"
	"cbctv2/server/internal/db"
)

func openTestEngine(t *testing.T) (*Engine, string) {
	t.Helper()
	dir := t.TempDir()
	handle, err := db.Open(context.Background(), filepath.Join(dir, "reader.db"))
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = handle.Close() })
	if err := db.Migrate(context.Background(), handle); err != nil {
		t.Fatalf("db.Migrate: %v", err)
	}
	eng, err := NewEngine(handle, dir, ExternalHooks{})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	return eng, dir
}

func TestDefaultChiefCreateTeamDelegateCycleAndMemory(t *testing.T) {
	ctx := context.Background()
	eng, _ := openTestEngine(t)

	snap, err := eng.Snapshot(ctx)
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	if len(snap.Bots) != 1 || snap.Bots[0].ID != "chief" || !snap.Bots[0].IsMain {
		t.Fatalf("expected seeded Main Bot Chief, got %+v", snap.Bots)
	}

	var step int32
	eng.testLLM = func(ctx context.Context, bot Bot, messages []ai.Message, onDelta func(string)) (string, string, string, error) {
		n := atomic.AddInt32(&step, 1)
		if bot.ID == "chief" {
			switch n {
			case 1:
				return `{"tool":"create_bot","args":{"name":"写手","role":"文字","shape":"kitty","color":"orange","instructions":"写博客"}}`, "mock", "mock-v1", nil
			case 2:
				return `{"tool":"create_group","args":{"name":"小团队","members":["写手"]}}`, "mock", "mock-v1", nil
			case 3:
				return `{"tool":"delegate_work","args":{"to":"写手","goal":"给写手派一篇提纲"}}`, "mock", "mock-v1", nil
			default:
				if onDelta != nil {
					onDelta("写手已完成提纲。")
				}
				return "写手已完成提纲，已准备好写正文。", "mock", "mock-v1", nil
			}
		}
		// 写手 executes inside delegate_work
		return "《我用一个周末上线了个人博客》三段式提纲已完成。", "mock", "mock-v1", nil
	}

	if _, err := eng.SendUserMessage(ctx, ChatKindBot, "chief", "帮我建一个写手并拉群，再让他出个提纲", "", nil); err != nil {
		t.Fatalf("SendUserMessage: %v", err)
	}

	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		s2, _ := eng.Snapshot(ctx)
		if len(s2.Bots) >= 2 && len(s2.Groups) >= 1 && len(s2.Calls) >= 1 && s2.Calls[0].Status == "done" {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}

	sFinal, _ := eng.Snapshot(ctx)
	if len(sFinal.Bots) != 2 {
		t.Fatalf("expected 2 bots after create_bot, got %d", len(sFinal.Bots))
	}
	if len(sFinal.Groups) != 1 || sFinal.Groups[0].Name != "小团队" {
		t.Fatalf("expected group 小团队, got %+v", sFinal.Groups)
	}
	if len(sFinal.Calls) != 1 || sFinal.Calls[0].Status != "done" {
		t.Fatalf("expected settled call, got %+v", sFinal.Calls)
	}

	// Verify wait-cycle prevention: caller chief -> writer -> chief must be rejected
	w1, _ := eng.Coord().CreateWork(ctx, "chief", "", "user", "caller", "root")
	writerBot, _ := eng.Store().GetBot(ctx, "写手")
	w2, _, err := eng.Coord().CreateDelegatedWork(ctx, w1.WorkID, "chief", writerBot.ID, "", "caller", "sub")
	if err != nil {
		t.Fatalf("CreateDelegatedWork chief->writer: %v", err)
	}
	if _, _, err := eng.Coord().CreateDelegatedWork(ctx, w2.WorkID, writerBot.ID, "chief", "", "caller", "cycle"); err == nil {
		t.Fatalf("expected cycle error when writer delegates back to waiting chief")
	}

	// Verify silent note inbox consumption & memory snapshot/restore
	_ = eng.Coord().EnqueueNote(ctx, "chief", "Chief", writerBot.ID, "", "周末先上线静态站")
	notes, err := eng.Coord().ConsumeUnreadInbox(ctx, writerBot.ID)
	if err != nil || len(notes) != 1 || !strings.Contains(notes[0], "周末先上线静态站") {
		t.Fatalf("unexpected inbox notes: %+v, err=%v", notes, err)
	}

	_ = eng.Store().SaveMemoryMarkdown(ctx, "bot", writerBot.ID, "- 偏好短句")
	_ = eng.Store().SaveMemoryMarkdown(ctx, "bot", writerBot.ID, "- 偏好长句")
	snaps, _ := eng.Store().ListMemorySnapshots(ctx, "bot", writerBot.ID)
	if len(snaps) == 0 {
		t.Fatalf("expected memory snapshot created")
	}
	if err := eng.Store().RestoreMemorySnapshot(ctx, snaps[0].ID); err != nil {
		t.Fatalf("RestoreMemorySnapshot: %v", err)
	}
	mems, _ := eng.Store().ListMemories(ctx, "bot", writerBot.ID)
	if len(mems) != 1 || mems[0].Content != "偏好短句" {
		t.Fatalf("expected restored memory 偏好短句, got %+v", mems)
	}
}

func TestSSEReplaySlashNewPartAndStagnation(t *testing.T) {
	ctx := context.Background()
	eng, _ := openTestEngine(t)

	_, backlog1, unsub1 := eng.Bus().Subscribe(0, "wrong-boot")
	defer unsub1()
	if len(backlog1) < 2 || backlog1[1].Type != "resync_required" {
		t.Fatalf("expected resync_required on mismatched bootId, got %+v", backlog1)
	}

	ev1 := eng.Bus().Publish(SSEEvent{Type: "activity", BotID: "chief"})
	ev2 := eng.Bus().Publish(SSEEvent{Type: "activity", BotID: "chief"})
	_, backlog2, unsub2 := eng.Bus().Subscribe(ev1.Seq, eng.Bus().BootID())
	defer unsub2()
	if len(backlog2) < 2 || backlog2[1].Seq != ev2.Seq {
		t.Fatalf("expected replayed event seq=%d, got %+v", ev2.Seq, backlog2)
	}

	// /new-part creates a clean segment preserving Chief
	if _, err := eng.SendUserMessage(ctx, ChatKindBot, "chief", "/new-part", "", nil); err != nil {
		t.Fatalf("/new-part failed: %v", err)
	}
	chief, _ := eng.Store().GetBot(ctx, "chief")
	if len(chief.Parts) != 2 || chief.CurrentPartID == "part_1" {
		t.Fatalf("expected new part created, got %+v", chief.Parts)
	}

	// Stagnation 3-strike pause & resume
	w, _ := eng.Coord().CreateWork(ctx, "chief", "", "user", "caller", "loop check")
	for i := 1; i <= 3; i++ {
		stagnated, err := eng.Coord().RecordProgress(ctx, w.WorkID, "same_key")
		if err != nil {
			t.Fatalf("RecordProgress %d: %v", i, err)
		}
		if i < 3 && stagnated {
			t.Fatalf("stagnated too early at step %d", i)
		}
		if i == 3 && !stagnated {
			t.Fatalf("expected stagnation at 3rd strike")
		}
	}
	if err := eng.Coord().ResumeWork(ctx, w.WorkID); err != nil {
		t.Fatalf("ResumeWork: %v", err)
	}
}

func TestPresenceStatusCapabilities(t *testing.T) {
	ctx := context.Background()
	eng, _ := openTestEngine(t)

	var calls int32
	eng.testLLM = func(ctx context.Context, bot Bot, messages []ai.Message, onDelta func(string)) (string, string, string, error) {
		atomic.AddInt32(&calls, 1)
		if bot.PresenceStatus == "focus" {
			found := false
			for _, m := range messages {
				if strings.Contains(m.Content, "Focus Mode Active") {
					found = true
				}
			}
			if !found {
				t.Errorf("expected Focus Mode Active instruction in prompt tail for %s", bot.Name)
			}
		}
		return "ok from " + bot.Name, "mock", "mock-1", nil
	}

	focusBot := Bot{ID: "writer", Name: "Writer", Role: "写手", PresenceStatus: "focus"}
	dndBot := Bot{ID: "critic", Name: "Critic", Role: "审稿", PresenceStatus: "dnd"}
	if err := eng.Store().SaveBot(ctx, focusBot); err != nil {
		t.Fatalf("SaveBot focusBot: %v", err)
	}
	if err := eng.Store().SaveBot(ctx, dndBot); err != nil {
		t.Fatalf("SaveBot dndBot: %v", err)
	}
	room := Group{
		ID:         "grp_status",
		Name:       "状态测试群",
		Mode:       "everyone",
		AdminBotID: "chief",
		Members:    []string{"chief", "writer", "critic"},
	}
	if err := eng.Store().SaveGroup(ctx, room); err != nil {
		t.Fatalf("SaveGroup: %v", err)
	}

	// 1. DND intercepts direct user message into silent inbox without calling LLM
	if _, err := eng.SendUserMessage(ctx, ChatKindBot, "critic", "请审阅第一段", "", nil); err != nil {
		t.Fatalf("SendUserMessage to dnd bot: %v", err)
	}
	if got := atomic.LoadInt32(&calls); got != 0 {
		t.Fatalf("expected 0 LLM calls for DND bot, got %d", got)
	}
	unread, err := eng.Coord().CountUnreadInbox(ctx, "critic")
	if err != nil || unread != 1 {
		t.Fatalf("expected 1 unread inbox item for critic, got %d (err=%v)", unread, err)
	}

	// 2. Group mode=everyone without @mention skips focusBot and dndBot, only wakes online chief
	if err := eng.DispatchGroupMessage(ctx, "grp_status", "大家同步一下进度", "用户"); err != nil {
		t.Fatalf("DispatchGroupMessage: %v", err)
	}
	if got := atomic.LoadInt32(&calls); got != 1 {
		t.Fatalf("expected only chief (1 call) for unmentioned broadcast, got %d", got)
	}

	// 3. Explicit @Writer in group wakes focusBot with Focus Mode instruction
	if err := eng.DispatchGroupMessage(ctx, "grp_status", "@Writer 写摘要", "用户"); err != nil {
		t.Fatalf("DispatchGroupMessage @Writer: %v", err)
	}
	if got := atomic.LoadInt32(&calls); got != 2 {
		t.Fatalf("expected focusBot call count 2, got %d", got)
	}

	// 4. Schedules skip dndBot and defer focusBot
	pastDue := time.Now().UTC().Add(-time.Minute).Format(time.RFC3339Nano)
	_, _ = eng.Store().SaveSchedule(ctx, Schedule{ID: "sch_dnd", TargetKind: "bot", TargetID: "critic", Title: "DND check", Prompt: "ping", IntervalSec: 60, NextRunAt: pastDue, Active: true})
	_, _ = eng.Store().SaveSchedule(ctx, Schedule{ID: "sch_focus", TargetKind: "bot", TargetID: "writer", Title: "Focus check", Prompt: "ping", IntervalSec: 60, NextRunAt: pastDue, Active: true})
	eng.runDueSchedules(ctx)
	schedules, _ := eng.Store().ListSchedules(ctx)
	statusByID := map[string]string{}
	for _, sc := range schedules {
		statusByID[sc.ID] = sc.LastStatus
	}
	if statusByID["sch_dnd"] != "skipped_dnd" || statusByID["sch_focus"] != "deferred_focus" {
		t.Fatalf("unexpected schedule statuses: %+v", statusByID)
	}

	// 5. Transitioning critic dnd -> online flushes queued inbox automatically
	critic, _ := eng.Store().GetBot(ctx, "critic")
	critic.PresenceStatus = "online"
	_ = eng.Store().SaveBot(ctx, *critic)
	eng.OnBotPresenceChanged(ctx, *critic, "dnd")

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		rem, _ := eng.Coord().CountUnreadInbox(ctx, "critic")
		if rem == 0 && atomic.LoadInt32(&calls) >= 3 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	rem, _ := eng.Coord().CountUnreadInbox(ctx, "critic")
	if rem != 0 {
		t.Fatalf("expected DND inbox to flush to 0 unread after returning online, still got %d", rem)
	}
}

func TestInstalledSkillsDiscoveryPromptAndReadTool(t *testing.T) {
	t.Setenv("RESEARCHBOT_DISABLE_HOME_SKILLS", "1")
	ctx := context.Background()
	eng, dir := openTestEngine(t)

	// Create two sample SKILL.md packs simulating Nature-Skills & CCFA-Skills
	natureDir := filepath.Join(dir, "app", "researchbot", "skills", "nature-skills", "nature-writing")
	if err := os.MkdirAll(filepath.Join(natureDir, "references"), 0o755); err != nil {
		t.Fatalf("mkdir natureDir: %v", err)
	}
	_ = os.WriteFile(filepath.Join(natureDir, "SKILL.md"), []byte(`---
name: nature-writing
description: >
  Write rigorous IMRaD manuscripts for Nature journals.
---

# Nature Manuscript Writing
Use evidence-backed topic sentences.
`), 0o644)
	_ = os.WriteFile(filepath.Join(natureDir, "references", "checklist.md"), []byte("Check every metric."), 0o644)

	ccfaDir := filepath.Join(dir, "app", "researchbot", "skills", "ccfa-skills", "ccf-humanization")
	if err := os.MkdirAll(ccfaDir, 0o755); err != nil {
		t.Fatalf("mkdir ccfaDir: %v", err)
	}
	_ = os.WriteFile(filepath.Join(ccfaDir, "SKILL.md"), []byte(`---
name: ccf-humanization
description: Eliminate AI-isms in academic English prose.
---

# CCF Humanization
Avoid robotic transitions.
`), 0o644)

	skills := eng.ListInstalledSkills(ctx)
	if len(skills) != 2 {
		t.Fatalf("expected 2 installed skills, got %d (%+v)", len(skills), skills)
	}
	if skills[0].Name != "nature-writing" || !skills[0].HasReferences || !skills[0].Enabled {
		t.Fatalf("unexpected nature skill parsed: %+v", skills[0])
	}
	if skills[1].Name != "ccf-humanization" || !skills[1].Enabled {
		t.Fatalf("unexpected ccfa skill parsed: %+v", skills[1])
	}

	// Pin nature-writing and disable ccf-humanization
	enFalse := false
	pinTrue := true
	if err := eng.SetSkillState(ctx, "nature-skills/nature-writing", nil, &pinTrue); err != nil {
		t.Fatalf("pin skill: %v", err)
	}
	if err := eng.SetSkillState(ctx, "ccfa-skills/ccf-humanization", &enFalse, nil); err != nil {
		t.Fatalf("disable skill: %v", err)
	}

	skills = eng.ListInstalledSkills(ctx)
	chief, _ := eng.Store().GetBot(ctx, "chief")
	prompt := BuildSystemPromptWithSkills(*chief, nil, skills)
	if !strings.Contains(prompt, "Use evidence-backed topic sentences.") {
		t.Fatalf("expected pinned skill body in system prompt, got:\n%s", prompt)
	}
	if strings.Contains(prompt, "ccf-humanization") {
		t.Fatalf("expected disabled skill excluded from system prompt")
	}

	// read_skill reads SKILL.md and reference files, and rejects traversal
	out, _, _, err := eng.executeTool(ctx, chief, nil, nil, "read_skill", map[string]any{"skill": "nature-writing"})
	if err != nil || !strings.Contains(out, "Use evidence-backed topic sentences.") || !strings.Contains(out, "references/checklist.md") {
		t.Fatalf("read_skill failed: err=%v out=%s", err, out)
	}
	refOut, _, _, err := eng.executeTool(ctx, chief, nil, nil, "read_skill", map[string]any{"skill": "nature-writing", "file": "references/checklist.md"})
	if err != nil || !strings.Contains(refOut, "Check every metric.") {
		t.Fatalf("read_skill ref failed: err=%v out=%s", err, refOut)
	}
	if _, _, _, err := eng.executeTool(ctx, chief, nil, nil, "read_skill", map[string]any{"skill": "nature-writing", "file": "../../secret.txt"}); err == nil {
		t.Fatalf("expected path traversal error from read_skill")
	}
	if _, _, _, err := eng.executeTool(ctx, chief, nil, nil, "read_skill", map[string]any{"skill": "ccf-humanization"}); err == nil {
		t.Fatalf("expected disabled skill error from read_skill")
	}
}

func TestRoleBasedSkillAssignmentAndScoping(t *testing.T) {
	t.Setenv("RESEARCHBOT_DISABLE_HOME_SKILLS", "1")
	ctx := context.Background()
	eng, dir := openTestEngine(t)

	// Verify all 43 skills in the role table resolve to valid specialist roles
	if len(skillRoleExactTable) != 43 {
		t.Fatalf("expected 43 entries in skillRoleExactTable, got %d", len(skillRoleExactTable))
	}

	// Create representative Nature & CCFA skill files on disk
	samples := map[string]string{
		"nature-skills/nature-academic-search":  "---\nname: nature-academic-search\ndescription: search lit\n---\nLit body",
		"nature-skills/nature-writing":          "---\nname: nature-writing\ndescription: draft paper\n---\nWrite body",
		"ccfa-skills/ccf-research-engineer":     "---\nname: ccf-research-engineer\ndescription: impl code\n---\nCode body",
		"nature-skills/nature-reviewer":         "---\nname: nature-reviewer\ndescription: peer review\n---\nReview body",
		"nature-skills/nature-figure":           "---\nname: nature-figure\ndescription: plot charts\n---\nPlot body",
		"ccfa-skills/ccf-pipeline-orchestrator": "---\nname: ccf-pipeline-orchestrator\ndescription: coordinate\n---\nOrch body",
	}
	for rel, body := range samples {
		p := filepath.Join(dir, "app", "researchbot", "skills", filepath.FromSlash(rel))
		if err := os.MkdirAll(p, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", rel, err)
		}
		if err := os.WriteFile(filepath.Join(p, "SKILL.md"), []byte(body), 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}

	// Seed research team bots (Chief, Scout, Architect, Engineer, Runner, Critic)
	if _, err := eng.SeedResearchTeam(ctx); err != nil {
		t.Fatalf("SeedResearchTeam: %v", err)
	}

	botsByID := map[string]Bot{}
	bots, _ := eng.Store().ListBots(ctx)
	for _, b := range bots {
		botsByID[b.ID] = b
	}
	expect := map[string]string{
		"scout":     "nature-skills/nature-academic-search",
		"architect": "nature-skills/nature-writing",
		"engineer":  "ccfa-skills/ccf-research-engineer",
		"critic":    "nature-skills/nature-reviewer",
		"runner":    "nature-skills/nature-figure",
		"chief":     "ccfa-skills/ccf-pipeline-orchestrator",
	}
	for botID, wantSkill := range expect {
		b := botsByID[botID]
		if len(b.SkillIDs) != 1 || b.SkillIDs[0] != wantSkill {
			t.Fatalf("bot %s expected skill [%s], got %+v", botID, wantSkill, b.SkillIDs)
		}
	}

	// Prompt isolation & read_skill access check
	allSkills := eng.ListInstalledSkills(ctx)
	scout := botsByID["scout"]
	scoutPrompt := BuildSystemPromptWithSkills(scout, nil, SkillsForBot(scout, allSkills))
	if !strings.Contains(scoutPrompt, "nature-academic-search") || strings.Contains(scoutPrompt, "ccf-research-engineer") {
		t.Fatalf("expected scout prompt scoped only to its assigned skills, got:\n%s", scoutPrompt)
	}
	if _, _, _, err := eng.executeTool(ctx, &scout, nil, nil, "read_skill", map[string]any{"skill": "ccf-research-engineer"}); err == nil {
		t.Fatalf("expected scout to be blocked from unassigned engineer skill")
	}

	// Arbitrary manual reassignment: assign ccf-research-engineer to Scout too
	if _, err := eng.ToggleSkillForBot(ctx, "scout", "ccfa-skills/ccf-research-engineer", true); err != nil {
		t.Fatalf("ToggleSkillForBot: %v", err)
	}
	reloaded, _ := eng.Store().GetBot(ctx, "scout")
	if _, _, _, err := eng.executeTool(ctx, reloaded, nil, nil, "read_skill", map[string]any{"skill": "ccf-research-engineer"}); err != nil {
		t.Fatalf("expected scout to access newly assigned skill, got err: %v", err)
	}
}

func TestReadXBridgedProvidersMergeAndDedup(t *testing.T) {
	ctx := context.Background()
	eng, _ := openTestEngine(t)

	eng.hooks.ListReadXProviders = func(ctx context.Context) []ProviderRecord {
		return []ProviderRecord{
			{
				Provider: Provider{
					ID: "readx-default", Name: "ReadX 全局 AI (workbuddy)", Kind: "workbuddy",
					HasKey: true, Enabled: true, ReadOnly: true,
					Models: []ProviderModel{{ID: "deepseek-v4.1-flash", Name: "deepseek-v4.1-flash"}},
				},
			},
			{
				Provider: Provider{
					ID: "readx-ch-ustc", Name: "api.llm.ustc.edu.cn (ReadX)", Kind: "openai", BaseURL: "https://api.llm.ustc.edu.cn",
					HasKey: true, Enabled: true, ReadOnly: true,
					Models: []ProviderModel{{ID: "deepseek-r1", Name: "deepseek-r1"}},
				},
				APIKey: "sk-ustc-secret",
			},
		}
	}

	providers, err := eng.ListAllProviders(ctx)
	if err != nil {
		t.Fatalf("ListAllProviders: %v", err)
	}
	if len(providers) != 2 {
		t.Fatalf("expected 2 bridged ReadX providers, got %d (%+v)", len(providers), providers)
	}

	// Importing the USTC channel into researchbot_providers deduplicates the read-only entry cleanly
	if _, err := eng.Store().SaveProvider(ctx, Provider{
		Name: "USTC AI", Kind: "openai", BaseURL: "https://api.llm.ustc.edu.cn",
		Models: []ProviderModel{{ID: "deepseek-r1", Name: "deepseek-r1"}}, Enabled: true,
	}, "sk-ustc-secret"); err != nil {
		t.Fatalf("SaveProvider: %v", err)
	}
	deduped, err := eng.ListAllProviders(ctx)
	if err != nil {
		t.Fatalf("ListAllProviders after save: %v", err)
	}
	if len(deduped) != 2 {
		t.Fatalf("expected bridged channel deduplicated after saving editable copy, got %d (%+v)", len(deduped), deduped)
	}
}

func TestResolveBotAIConfigPreservesWorkBuddyAuth(t *testing.T) {
	ctx := context.Background()
	eng, _ := openTestEngine(t)

	eng.hooks.ResolveDefaultAI = func() (string, string, string, string, string, bool) {
		return "workbuddy", "", "deepseek-v4.1-flash", "", "", true
	}
	eng.hooks.ResolveAIClient = func(kind, baseURL, model, apiKey, effort string) (ai.Config, error) {
		return ai.Config{
			Provider:        kind,
			BaseURL:         baseURL,
			Model:           model,
			APIKey:          apiKey,
			ReasoningEffort: effort,
			WorkBuddyAuth:   ai.WorkBuddyCredential{AccessToken: "wb-token-123"},
		}, nil
	}

	cfg, err := eng.resolveBotAIConfig(ctx, Bot{ID: "chief", Name: "Chief", Effort: "medium"})
	if err != nil {
		t.Fatalf("resolveBotAIConfig default workbuddy failed: %v", err)
	}
	if !cfg.Ready() || cfg.WorkBuddyAuth.AccessToken != "wb-token-123" {
		t.Fatalf("expected WorkBuddy credential preserved and Ready() == true, got %+v", cfg)
	}
}

func TestGroupAndBotWorkspaceCRUDTools(t *testing.T) {
	ctx := context.Background()
	eng, dir := openTestEngine(t)

	grpDir := filepath.Join(dir, "project_alpha")
	room := &Group{ID: "grp_alpha", Name: "Alpha", PermissionPreset: "workspace", WorkDir: grpDir}
	chief, _ := eng.Store().GetBot(ctx, "chief")

	if _, _, _, err := eng.executeTool(ctx, chief, room, nil, "mkdir", map[string]any{"path": "src"}); err != nil {
		t.Fatalf("mkdir failed: %v", err)
	}
	if _, _, _, err := eng.executeTool(ctx, chief, room, nil, "write_file", map[string]any{"path": "src/main.py", "content": "print(1)\n"}); err != nil {
		t.Fatalf("write_file failed: %v", err)
	}
	if _, _, _, err := eng.executeTool(ctx, chief, room, nil, "patch_file", map[string]any{"path": "src/main.py", "target": "print(1)", "replacement": "print(2)"}); err != nil {
		t.Fatalf("patch_file failed: %v", err)
	}
	if _, _, _, err := eng.executeTool(ctx, chief, room, nil, "rename_file", map[string]any{"from": "src/main.py", "to": "src/app.py"}); err != nil {
		t.Fatalf("rename_file failed: %v", err)
	}
	readOut, _, _, err := eng.executeTool(ctx, chief, room, nil, "read_file", map[string]any{"path": "src/app.py"})
	if err != nil || !strings.Contains(readOut, "print(2)") {
		t.Fatalf("expected patched renamed file content, got err=%v out=%s", err, readOut)
	}
	if _, _, _, err := eng.executeTool(ctx, chief, room, nil, "delete_file", map[string]any{"path": "src/app.py"}); err != nil {
		t.Fatalf("delete_file failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(grpDir, "src", "app.py")); !os.IsNotExist(err) {
		t.Fatalf("expected src/app.py deleted")
	}
	if _, _, _, err := eng.executeTool(ctx, chief, room, nil, "delete_file", map[string]any{"path": "."}); err == nil {
		t.Fatalf("expected deleting workspace root rejected")
	}
}

func TestSixBotResearchIsolationIntakeAndZeroTokenRunner(t *testing.T) {
	ctx := context.Background()
	eng, dir := openTestEngine(t)

	g, err := eng.SeedResearchTeam(ctx)
	if err != nil {
		t.Fatalf("SeedResearchTeam: %v", err)
	}
	if !g.IsResearchGroup() {
		t.Fatalf("expected seeded group to be recognized as research group")
	}

	// 1. SeedResearchTeam initializes 7-Bot Chat-as-Config welcome without blocking form,
	//    and on-demand PostResearchIntakeCard still works & Snapshot.Previews includes the group.
	eng.PostResearchIntakeCard(ctx, *g)
	msgs, err := eng.Store().ListMessages(ctx, ChatKindGroup, g.ID, g.CurrentPartID, 20)
	if err != nil || len(msgs) < 2 {
		t.Fatalf("expected intake message posted, got %d messages (err=%v)", len(msgs), err)
	}
	var intakeMsg *Message
	for i := range msgs {
		if len(msgs[i].Widgets) > 0 && strings.HasPrefix(msgs[i].Widgets[0].ID, "research_intake") {
			intakeMsg = &msgs[i]
			break
		}
	}
	if intakeMsg == nil {
		t.Fatalf("expected Chief research_intake ask_user card in group messages")
	}
	snap, err := eng.Snapshot(ctx)
	if err != nil || snap.Previews["group:"+g.ID] == "" {
		t.Fatalf("expected Snapshot.Previews to contain group preview, got %+v", snap.Previews)
	}

	// 2. Role permission isolation: Scout/Architect/Critic cannot write code; Engineer cannot touch Frozen Zone; only Critic can veto
	scout, _ := eng.Store().GetBot(ctx, "scout")
	engineer, _ := eng.Store().GetBot(ctx, "engineer")
	critic, _ := eng.Store().GetBot(ctx, "critic")
	runner, _ := eng.Store().GetBot(ctx, "runner")

	repoDir := filepath.Join(dir, "demo_repo")
	_ = os.MkdirAll(repoDir, 0o755)
	g.RepoPath = repoDir
	g.FrozenPaths = []string{"eval.py", "data/splits/"}
	_ = eng.Store().SaveGroup(ctx, *g)

	if _, _, _, err := eng.executeTool(ctx, scout, g, nil, "write_file", map[string]any{"path": "model.py", "content": "x=1"}); err == nil {
		t.Fatalf("expected Scout write_file blocked")
	}
	if _, _, _, err := eng.executeTool(ctx, engineer, g, nil, "write_file", map[string]any{"path": "eval.py", "content": "hack"}); err == nil {
		t.Fatalf("expected Engineer writing Frozen Zone eval.py blocked")
	}
	if _, _, _, err := eng.executeTool(ctx, engineer, g, nil, "veto_branch", map[string]any{"branch": "exp1", "reason": "bad"}); err == nil {
		t.Fatalf("expected Engineer veto_branch blocked")
	}
	if _, _, _, err := eng.executeTool(ctx, critic, g, nil, "veto_branch", map[string]any{"branch": "exp1", "reason": "data leakage"}); err != nil {
		t.Fatalf("expected Critic veto_branch allowed, got %v", err)
	}

	// 3. Zero-Token Runner: no LLM called; no-fake-data guard when trainCmd/evalCmd empty; real metrics + image when configured
	var llmCalls int32
	eng.testLLM = func(ctx context.Context, bot Bot, messages []ai.Message, onDelta func(string)) (string, string, string, error) {
		atomic.AddInt32(&llmCalls, 1)
		return "should not be called for runner", "mock", "mock", nil
	}
	outGuard, err := eng.runBotTurn(ctx, ChatKindGroup, g.ID, g.CurrentPartID, *runner, g, nil, "跑一下实验")
	if err != nil || !strings.Contains(outGuard, "零 Token 护栏拦截") {
		t.Fatalf("expected Runner no-fake-data guard notice, err=%v out=%s", err, outGuard)
	}
	if atomic.LoadInt32(&llmCalls) != 0 {
		t.Fatalf("expected 0 LLM calls for Runner")
	}

	g.TrainCmd = `printf 'psnr=35.25 ssim=0.951\n' && printf 'fake-png' > loss_curve.png`
	_ = eng.Store().SaveGroup(ctx, *g)
	outRun, err := eng.runBotTurn(ctx, ChatKindGroup, g.ID, g.CurrentPartID, *runner, g, nil, "运行训练")
	if err != nil || !strings.Contains(outRun, "Runner 零 Token 执行完成") {
		t.Fatalf("expected Runner execution success, err=%v out=%s", err, outRun)
	}
	if atomic.LoadInt32(&llmCalls) != 0 {
		t.Fatalf("expected 0 LLM calls for Runner after execution")
	}
	latestMsgs, _ := eng.Store().ListMessages(ctx, ChatKindGroup, g.ID, g.CurrentPartID, 20)
	last := latestMsgs[len(latestMsgs)-1]
	if len(last.Widgets) == 0 || last.Widgets[0].Kind != "deepview" || last.Widgets[0].ViewType != "table" {
		t.Fatalf("expected Runner to post DeepView metrics table card, got %+v", last.Widgets)
	}
	if len(last.Attachments) == 0 || last.Attachments[0].Kind != "image" {
		t.Fatalf("expected Runner to attach generated image, got %+v", last.Attachments)
	}
}
