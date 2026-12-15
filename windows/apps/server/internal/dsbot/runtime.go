package dsbot

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"time"
)

type Engine struct {
	dataRoot string
	store    *Store
	coord    *CoordinationStore
	bus      *EventBus
	hooks    ExternalHooks
	testLLM  LLMCaller

	actMu      sync.RWMutex
	activities map[string]BotRuntimeActivity

	cancelMu sync.Mutex
	cancels  map[string]context.CancelFunc
}

func NewEngine(db *sql.DB, dataRoot string, hooks ExternalHooks) (*Engine, error) {
	store, err := NewStore(db, dataRoot)
	if err != nil {
		return nil, err
	}
	eng := &Engine{
		dataRoot:   dataRoot,
		store:      store,
		coord:      NewCoordinationStore(db),
		bus:        NewEventBus(),
		hooks:      hooks,
		activities: make(map[string]BotRuntimeActivity),
		cancels:    make(map[string]context.CancelFunc),
	}
	eng.EnsureInitialBotSkillAssignments(context.Background())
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

func (e *Engine) Store() *Store                  { return e.store }
func (e *Engine) Coord() *CoordinationStore      { return e.coord }
func (e *Engine) Bus() *EventBus                 { return e.bus }

func (e *Engine) setActivity(botID string, act BotRuntimeActivity) {
	e.actMu.Lock()
	e.activities[botID] = act
	e.actMu.Unlock()
	e.bus.Publish(SSEEvent{Type: "activity", BotID: botID, ChatID: act.ChatID, Payload: act})
}

func (e *Engine) snapshotActivities() []BotRuntimeActivity {
	e.actMu.RLock()
	defer e.actMu.RUnlock()
	out := make([]BotRuntimeActivity, 0, len(e.activities))
	for _, a := range e.activities {
		out = append(out, a)
	}
	return out
}

func (e *Engine) registerBotCancel(botID string, fn context.CancelFunc) {
	e.cancelMu.Lock()
	e.cancels[botID] = fn
	e.cancelMu.Unlock()
}

func (e *Engine) clearBotCancel(botID string) {
	e.cancelMu.Lock()
	delete(e.cancels, botID)
	e.cancelMu.Unlock()
}

func (e *Engine) StopBot(ctx context.Context, botID string) {
	e.cancelMu.Lock()
	fn := e.cancels[botID]
	e.cancelMu.Unlock()
	if fn != nil {
		fn()
	}
	_, _ = e.store.db.ExecContext(ctx, `UPDATE dsbot_works SET status = 'stopped', updated_at = ? WHERE bot_id = ? AND status IN ('queued', 'working')`, nowISO(), botID)
	e.setActivity(botID, BotRuntimeActivity{BotID: botID, State: "idle"})
	e.publishRoster(ctx)
}

func (e *Engine) publishRoster(ctx context.Context) {
	snap, err := e.Snapshot(ctx)
	if err == nil {
		e.bus.Publish(SSEEvent{Type: "roster", Payload: snap})
	}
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
	return RosterSnapshot{
		Bots:            bots,
		Groups:          groups,
		Sections:        sections,
		MainBotIDs:      mainIDs,
		Prefs:           prefs,
		Providers:       providers,
		LocalAgents:     e.DiscoverLocalAgents(),
		InstalledSkills: installedSkills,
		Schedules:       schedules,
		Secrets:         secrets,
		Works:           works,
		Calls:           calls,
		Waits:           waits,
		Activities:      e.snapshotActivities(),
	}, nil
}

var mentionRe = regexp.MustCompile(`@([A-Za-z0-9_\-\x{4e00}-\x{9fa5}]+)`)

func (e *Engine) SendUserMessage(ctx context.Context, chatKind ChatKind, chatID, text, replyTo string, attachments []MessageAttachment) (Message, error) {
	return e.SendUserMessageWithOptions(ctx, chatKind, chatID, text, replyTo, attachments, TurnOptions{})
}

func normalizeTurnEffort(effort string) string {
	switch strings.ToLower(strings.TrimSpace(effort)) {
	case "low", "simple", "简单":
		return "low"
	case "medium", "中度":
		return "medium"
	case "high", "deep", "深度":
		return "high"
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
		b, err := e.store.GetBot(ctx, chatID)
		if err != nil || b == nil {
			return Message{}, fmt.Errorf("未找到 Bot: %s", chatID)
		}
		bot = b
		partID = b.CurrentPartID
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
	e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(chatKind), ChatID: chatID, Payload: userMsg})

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
		work, _ := e.coord.CreateWork(ctx, bot.ID, "", "user", "user", promptText)
		e.publishRoster(ctx)
		go func(b Bot, w Work, txt string) {
			b = applyTurnOptions(b, opts)
			_, runErr := e.runBotTurn(context.Background(), chatKind, b.ID, partID, b, nil, &w, txt)
			if runErr != nil {
				_, _, _ = e.coord.SettleWork(context.Background(), w.WorkID, "failed", "", runErr.Error())
			} else {
				_, _, _ = e.coord.SettleWork(context.Background(), w.WorkID, "done", "ok", "")
			}
			e.publishRoster(context.Background())
		}(*bot, work, promptText)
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
			_, runErr := e.runBotTurn(ctx, ChatKindGroup, room.ID, room.CurrentPartID, b, room, &work,
				fmt.Sprintf("[群聊 %s · 来自 %s]\n%s", room.Name, callerName, promptText))
			if runErr != nil {
				_, _, _ = e.coord.SettleWork(ctx, work.WorkID, "failed", "", runErr.Error())
			} else {
				_, _, _ = e.coord.SettleWork(ctx, work.WorkID, "done", "ok", "")
			}
			e.publishRoster(ctx)
		}(target)
	}
	wg.Wait()
	return nil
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

// SeedResearchTeam creates a complete 科研团队 preset (Scholar, Architect, Engineer, Critic, Analyst + Group) on demand.
func (e *Engine) SeedResearchTeam(ctx context.Context) (*Group, error) {
	now := nowISO()
	chief, _ := e.store.GetBot(ctx, "chief")
	chiefID := "chief"
	if chief != nil {
		chiefID = chief.ID
	}
	specs := []Bot{
		{ID: "scholar", Name: "Scholar", Role: "文献侦察", Shape: "owl", Color: "cyan", Instructions: "专注 ReadX 论文检索、综述梳理与相关工作对比。善用 readx_search_papers 和 readx_read_paper。"},
		{ID: "architect", Name: "Architect", Role: "方案架构", Shape: "star", Color: "violet", Instructions: "提出清晰、可验证的研究假设与实验方案，并主动请 Critic 审查漏洞。"},
		{ID: "engineer", Name: "Engineer", Role: "代码实验", Shape: "octopus", Color: "green", Instructions: "在授权工作区内编写与修改实验代码、跑通复现脚本、报告客观指标。"},
		{ID: "critic", Name: "Critic", Role: "审稿质询", Shape: "bear", Color: "orange", Instructions: "以顶会审稿人视角严苛核查数据泄漏、对照缺失、过拟合与结论严谨性。"},
		{ID: "analyst", Name: "Analyst", Role: "数据分析", Shape: "sprout", Color: "magenta", Instructions: "汇总实验结果与图表展示，擅用 show_view 绘制对比图与指标卡。"},
	}
	var memberIDs []string
	memberIDs = append(memberIDs, chiefID)
	allSkills := e.ListInstalledSkills(ctx)
	for _, spec := range specs {
		existing, _ := e.store.GetBot(ctx, spec.Name)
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
	grpName := "科研实验团队"
	if existingGrp, _ := e.store.GetGroup(ctx, grpName); existingGrp != nil {
		e.publishRoster(ctx)
		return existingGrp, nil
	}
	grpID := newID("grp")
	grpWorkDir := DefaultWorkspaceDir(e.dataRoot, grpID)
	_ = os.MkdirAll(grpWorkDir, 0o755)
	g := Group{
		ID:               grpID,
		Name:             grpName,
		Named:            true,
		Notice:           "在群内直接提出研究想法，@ 特定成员或交给 Chief 统筹分工与实验验证。",
		Mode:             "admin",
		AdminBotID:       chiefID,
		Members:          memberIDs,
		PermissionPreset: "workspace",
		WorkDir:          grpWorkDir,
		Pinned:           true,
		Todos:            []GroupTodo{},
		Tasks:            []GroupTask{},
		CurrentPartID:    "part_1",
		Parts:            []ChatPart{{ID: "part_1", Title: "初始会话", CreatedAt: now}},
		CreatedAt:        now,
		UpdatedAt:        now,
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
		Content:    "已就绪科研协作团队：Chief（总管）、Scholar（文献）、Architect（架构）、Engineer（工程）、Critic（质询）、Analyst（分析）",
		Status:     "done",
		CreatedAt:  now,
	}
	_ = e.store.InsertMessage(ctx, &sys)
	e.publishRoster(ctx)
	return &g, nil
}
