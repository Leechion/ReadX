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
	entry.Activity = act
	return act, true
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

type Engine struct {
	dataRoot string
	store    *Store
	coord    *CoordinationStore
	bus      *EventBus
	hooks    ExternalHooks
	testLLM  LLMCaller

	runs *SessionRunRegistry

	rosterMu      sync.Mutex
	rosterPending bool
}

func NewEngine(db *sql.DB, dataRoot string, hooks ExternalHooks) (*Engine, error) {
	// dsbot → researchbot：把老数据目录搬到新位置，必须在任何读写之前。
	MigrateLegacyDataDir(dataRoot)
	store, err := NewStore(db, dataRoot)
	if err != nil {
		return nil, err
	}
	eng := &Engine{
		dataRoot: dataRoot,
		store:    store,
		coord:    NewCoordinationStore(db),
		bus:      NewEventBus(),
		hooks:    hooks,
		runs:     newSessionRunRegistry(),
	}
	eng.EnsureInitialBotSkillAssignments(context.Background())
	eng.EnsureResearchTeamUpgraded(context.Background())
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
			PermissionPreset: "workspace",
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
func (e *Engine) StopBotScoped(ctx context.Context, botID string, chatKind ChatKind, chatID, partID, runID string) int {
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

func normalizeTurnPermission(preset string) string {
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
			reply, runErr := e.runBotTurn(context.Background(), chatKind, targetChatID, partID, b, activeRoom, &w, txt)
			if runErr != nil {
				_, _, _ = e.coord.SettleWork(context.Background(), w.WorkID, "failed", "", runErr.Error())
			} else {
				_, _, _ = e.coord.SettleWork(context.Background(), w.WorkID, "done", reply, "")
			}
			e.publishRoster(context.Background())
			// If a specialist in a research group finishes work and @mentions teammates (or @Chief),
			// mirror the report into the group chat and trigger the next relay step automatically.
			if runErr == nil && activeRoom != nil && strings.TrimSpace(reply) != "" && mentionRe.MatchString(reply) {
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
				e.dispatchGroupRelay(context.Background(), activeRoom, b, reply, 0)
			}
		}(*bot, work, promptText, room, chatID)
		return userMsg, nil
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
	bots, _ := e.store.ListBots(ctx)
	byID := map[string]Bot{}
	byName := map[string]Bot{}
	for _, b := range bots {
		byID[b.ID] = b
		byName[strings.ToLower(b.Name)] = b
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
			// Admin first, then online members (skip focus/dnd from unmentioned group broadcasts)
			if admin, ok := byID[room.AdminBotID]; ok && admin.PresenceStatus != "focus" && admin.PresenceStatus != "dnd" {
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
				if admin, ok := byID[room.AdminBotID]; ok {
					targets = append(targets, admin)
				}
			}
		} else {
			if admin, ok := byID[room.AdminBotID]; ok {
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
			b = applyTurnOptions(b, opts)
			work, _ := e.coord.CreateWork(ctx, b.ID, room.ID, "group_request", "user", promptText)
			e.publishRoster(ctx)
			reply, runErr := e.runBotTurn(ctx, ChatKindGroup, room.ID, room.CurrentPartID, b, room, &work,
				fmt.Sprintf("[群聊 %s · 来自 %s]\n%s", room.Name, callerName, promptText))
			if runErr != nil {
				_, _, _ = e.coord.SettleWork(ctx, work.WorkID, "failed", "", runErr.Error())
			} else {
				_, _, _ = e.coord.SettleWork(ctx, work.WorkID, "done", reply, "")
			}
			e.publishRoster(ctx)
			if runErr == nil && strings.TrimSpace(reply) != "" {
				e.dispatchGroupRelay(context.Background(), room, b, reply, 0)
			}
		}(target)
	}
	wg.Wait()
	return nil
}

const maxGroupRelayHops = 20

func isCriticApproved(reply string) bool {
	upper := strings.ToUpper(reply)
	if strings.Contains(upper, "[REVISE]") {
		return false
	}
	if strings.Contains(upper, "[APPROVE]") {
		return true
	}
	reviseSignals := []string{"退回修改", "需要修改", "请重写", "请修订", "待修改", "不通过", "暂不通过"}
	for _, s := range reviseSignals {
		if strings.Contains(reply, s) {
			return false
		}
	}
	approveSignals := []string{"评审通过", "审查通过", "审稿通过", "可以交付", "同意接收", "无需继续修改", "准予通过", "我觉得行了", "可以定稿"}
	for _, s := range approveSignals {
		if strings.Contains(reply, s) {
			return true
		}
	}
	return false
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

// nextResearchChainStep enforces the strict linear layer-by-layer research pipeline:
// Chief (topic analysis) -> Scout (literature) -> Chief (forward analysis) -> Architect (plan)
// -> Engineer (implement & organize results) -> Writer (draft) <-> Critic (review loop until [APPROVE])
// -> Chief (final summary -> completed).
func nextResearchChainStep(room *Group, speaker Bot, replyText string, hop int) (nextRole string, nextStage string, taskHint string, markCompleted bool) {
	role := canonicalResearchRole(speaker)
	stage := strings.TrimSpace(room.PipelineStage)
	if stage == "" {
		stage = "topic_scoping"
	}
	switch role {
	case "chief":
		switch stage {
		case "topic_scoping":
			return "scout", "literature_survey",
				"【第 2 层 · 文献调研】请联合使用 academic_search（arXiv/OpenAlex/Crossref）、web_search/web_fetch 与 readx_search_papers 完成全网+本地文献调研，将分析写入 survey/literature_review.md 并用 register_verified_citation 登记真实引用，完成后只回传给 @Chief。",
				false
		case "literature_survey":
			return "architect", "experiment_plan",
				"【第 3 层 · 实验方案设计】请阅读 survey/literature_review.md 与 Chief 的调研点评，设计可证伪假说与完整实验矩阵，写入 plan/experiment_plan.md，完成后只交给 @Engineer。",
				false
		case "result_synthesis":
			return "", "completed", "", true
		case "completed":
			return "", "", "", false
		default:
			return "", "", "", false
		}
	case "scout":
		return "chief", "literature_survey",
			"【文献调研已回传 · 请转交架构师】Scout 已完成文献调研分析（survey/literature_review.md）。请你在群里点评提炼调研结果，然后直接传给 @Architect 设计实验方案。",
			false
	case "architect":
		return "engineer", "experiment_exec",
			"【第 4 层 · 代码实现与实验结果整理】Architect 已完成实验方案（plan/experiment_plan.md）。请在工作区完成实现与实验验证，将实验结果整理写入 results/experiment_results.md，完成后只交给 @Writer 撰写初稿。",
			false
	case "engineer":
		return "writer", "manuscript_draft",
			"【第 5 层 · 论文初稿撰写】Engineer 已完成实现并整理实验结果（results/experiment_results.md）。请结合 survey/literature_review.md、plan/experiment_plan.md 与 results/experiment_results.md，在 manuscript/manuscript.md 撰写完整初稿并调用 verify_manuscript_grounding 核验，完成后只交给 @Critic 评审。",
			false
	case "writer":
		return "critic", "manuscript_draft",
			"【第 6 层 · 评审专家审稿】Writer 已提交/修订论文初稿（manuscript/manuscript.md）。请严格评审：若需修改请写出 [REVISE] 并列出具体建议交给 @Writer；若觉得可以交付请写出 [APPROVE] 并交给 @Chief 做最终总结。",
			false
	case "critic":
		if isCriticApproved(replyText) || hop >= maxGroupRelayHops-2 {
			return "chief", "result_synthesis",
				"【第 7 层 · 大主管最终总结】Critic 已评审通过论文初稿！请在群里做完整的项目最终总结（研究课题、文献结论、实验方案、实验结果、最终初稿路径与评审结论），正式收官交付，不再 @ 任何人。",
				false
		}
		return "writer", "manuscript_draft",
			"【初稿修订 · 响应评审意见】Critic 提出了修改建议，请逐条对照评审意见修订/重写 manuscript/manuscript.md，完成后调用 verify_manuscript_grounding 核验并交回 @Critic 复审。",
			false
	default:
		return "", "", "", false
	}
}

func findGroupBotByRole(room *Group, bots []Bot, targetRole string) (Bot, bool) {
	memberSet := map[string]bool{}
	for _, mid := range room.Members {
		memberSet[mid] = true
	}
	if room.AdminBotID != "" {
		memberSet[room.AdminBotID] = true
	}
	for _, b := range bots {
		if !memberSet[b.ID] {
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
	if room == nil || hop >= maxGroupRelayHops || strings.TrimSpace(replyText) == "" {
		return
	}
	latestRoom, err := e.store.GetGroup(ctx, room.ID)
	if err == nil && latestRoom != nil {
		room = latestRoom
	}
	bots, _ := e.store.ListBots(ctx)

	// Strict single-baton deterministic pipeline for Research Groups.
	if room.IsResearchGroup() {
		nextRole, nextStage, taskHint, markCompleted := nextResearchChainStep(room, speaker, replyText, hop)
		if markCompleted {
			e.setGroupPipelineStage(ctx, room, "completed")
			return
		}
		if nextRole != "" {
			target, ok := findGroupBotByRole(room, bots, nextRole)
			if !ok || target.ID == speaker.ID {
				return
			}
			if target.PresenceStatus == "dnd" {
				_ = e.coord.EnqueueNote(ctx, speaker.ID, speaker.Name, target.ID, room.ID, fmt.Sprintf("[课题流水线交接] %s\n\n%s", taskHint, replyText))
				return
			}
			if nextStage != "" {
				room = e.setGroupPipelineStage(ctx, room, nextStage)
			}
			go e.runRelayTarget(context.Background(), *room, speaker, target, taskHint, replyText, hop)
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
		go e.runRelayTarget(context.Background(), *room, speaker, target, "", replyText, hop)
	}
}

func (e *Engine) runRelayTarget(ctx context.Context, rm Group, speaker Bot, tb Bot, taskHint string, upstreamReply string, hop int) {
	groupPartID := emptyOr(rm.CurrentPartID, "part_1")
	isChief := canonicalResearchRole(tb) == "chief" || tb.ID == rm.AdminBotID

	var goalPrompt string
	if taskHint != "" {
		goalPrompt = fmt.Sprintf("%s\n\n【来自 %s 的上一层汇报】\n%s", taskHint, speaker.Name, strings.TrimSpace(upstreamReply))
	} else {
		goalPrompt = fmt.Sprintf("【来自课题群「%s」· %s @你】\n%s", rm.Name, speaker.Name, strings.TrimSpace(upstreamReply))
	}

	work, _ := e.coord.CreateWork(ctx, tb.ID, rm.ID, "group_relay", speaker.ID, firstLineClip(emptyOr(taskHint, upstreamReply), 180))
	e.publishRoster(ctx)

	// Chief speaks directly in the Group Chat; specialist members run live inside their own
	// conversation (ChatKindBot) so the user can watch tool progress & steer them, then report back to the group.
	if isChief {
		chiefReply, runErr := e.runBotTurn(ctx, ChatKindGroup, rm.ID, groupPartID, tb, &rm, &work, goalPrompt)
		if runErr != nil {
			_, _, _ = e.coord.SettleWork(ctx, work.WorkID, "failed", "", runErr.Error())
			e.publishRoster(ctx)
			return
		}
		_, _, _ = e.coord.SettleWork(ctx, work.WorkID, "done", chiefReply, "")
		e.publishRoster(ctx)
		if strings.TrimSpace(chiefReply) != "" {
			e.dispatchGroupRelay(ctx, &rm, tb, chiefReply, hop+1)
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
		_, _, _ = e.coord.SettleWork(ctx, work.WorkID, "failed", "", runErr.Error())
		e.publishRoster(ctx)
		return
	}
	_, _, _ = e.coord.SettleWork(ctx, work.WorkID, "done", targetReply, "")
	e.publishRoster(ctx)

	trimmedReply := strings.TrimSpace(targetReply)
	if trimmedReply == "" || strings.EqualFold(trimmedReply, "[PASS]") {
		return
	}
	groupMsg := Message{
		ID:         newID("msg"),
		ChatKind:   ChatKindGroup,
		ChatID:     rm.ID,
		PartID:     groupPartID,
		SenderKind: "bot",
		SenderID:   tb.ID,
		SenderName: tb.Name,
		WorkID:     work.WorkID,
		Content:    trimmedReply,
		Status:     "done",
		CreatedAt:  nowISO(),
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
	e.dispatchGroupRelay(ctx, &rm, tb, trimmedReply, hop+1)
}

func (e *Engine) AnswerWidget(ctx context.Context, msgID, widgetID, answer string) error {
	m, err := e.store.GetMessage(ctx, msgID)
	if err != nil || m == nil {
		return fmt.Errorf("未找到消息: %s", msgID)
	}
	now := nowISO()
	var target *WidgetCard
	for i := range m.Widgets {
		if m.Widgets[i].ID == widgetID {
			m.Widgets[i].Status = "answered"
			m.Widgets[i].Answer = answer
			m.Widgets[i].AnsweredAt = now
			target = &m.Widgets[i]
			break
		}
	}
	if target == nil {
		return fmt.Errorf("未找到卡片: %s", widgetID)
	}
	if target.Kind == "secret" && target.SecretName != "" {
		if err := e.store.SaveSecret(ctx, target.SecretName, answer, target.Delivery); err != nil {
			return err
		}
		target.Answer = "已安全保存密钥 $" + target.SecretName
		answer = "密钥 " + target.SecretName + " 已安全保存至环境变量（不回显明文）。请继续。"
		e.publishRoster(ctx)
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
		spec.PermissionPreset = "workspace"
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
		PermissionPreset: "workspace",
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
		Content:    "已初始化 7-Bot 全自动科研课题群（Chat-as-Config · 全自动巡航就绪）：Chief、Scout、Architect、Engineer、Runner（0-Token）、Critic、Writer。直接发一句话即可启动五阶段闭环。",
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

// EnsureResearchTeamBots guarantees all 7 canonical research team Bots exist and returns their ordered IDs.
func (e *Engine) EnsureResearchTeamBots(ctx context.Context) []string {
	now := nowISO()
	chiefID := "chief"
	if chief, _ := e.store.GetBot(ctx, "chief"); chief != nil {
		chiefID = chief.ID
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
		existing, _ := e.store.GetBot(ctx, spec.ID)
		if existing == nil {
			existing, _ = e.store.GetBot(ctx, spec.Name)
		}
		if existing != nil {
			ids = append(ids, existing.ID)
			continue
		}
		spec.Effort = "medium"
		spec.PermissionPreset = "workspace"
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
