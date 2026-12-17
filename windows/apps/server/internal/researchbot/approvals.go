package researchbot

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
)

type pendingApproval struct {
	ch chan string // buffered(1): "approve_once" | "approve_session" | "reject"
}

const (
	approvalCategoryFileWrite  = "file_write"
	approvalCategoryFileDelete = "file_delete"
	approvalCategoryCommand    = "command"
)

// requiredApprovalCategory decides whether toolName requires interactive user approval
// under the bot's active PermissionPreset:
//   - "full"     (完全访问): never requires approval
//   - "standard" (自动审查): workspace file writes/edits auto-allowed; delete_file & run_command require approval
//   - "workspace"(请求批准): all file writes/edits/deletes & shell commands require approval
//   - "readonly" (只读):     hard-blocked in executeTool without prompting
func requiredApprovalCategory(permissionPreset, toolName string) string {
	preset := NormalizePermissionPreset(permissionPreset)
	if preset == "" {
		preset = "full"
	}
	if preset == "full" || preset == "readonly" {
		return ""
	}
	switch toolName {
	case "delete_file":
		return approvalCategoryFileDelete
	case "run_command":
		return approvalCategoryCommand
	case "write_file", "patch_file", "mkdir", "rename_file", "create_worktree":
		if preset == "workspace" {
			return approvalCategoryFileWrite
		}
		return ""
	default:
		return ""
	}
}

func approvalCategoryLabel(category string) string {
	switch category {
	case approvalCategoryCommand:
		return "执行终端命令"
	case approvalCategoryFileDelete:
		return "删除文件 / 目录"
	case approvalCategoryFileWrite:
		return "写入 / 修改文件"
	default:
		return "敏感操作"
	}
}

func permissionPresetPromptSummary(preset string) string {
	switch NormalizePermissionPreset(preset) {
	case "readonly":
		return "readonly（只读：禁止写文件与执行命令）"
	case "workspace":
		return "workspace / 请求批准（改写文件、删除文件与执行命令前需等待用户批准）"
	case "standard":
		return "standard / 自动审查（工作区内写改文件自动放行；删除文件与执行命令需用户批准）"
	case "full":
		return "full / 完全访问（全部工具自动放行）"
	default:
		return "full / 完全访问"
	}
}

func (e *Engine) hasSessionApprovalGrant(sessionKey, category string) bool {
	if sessionKey == "" || category == "" {
		return false
	}
	e.approvalMu.Lock()
	defer e.approvalMu.Unlock()
	if e.sessionGrants == nil {
		return false
	}
	return e.sessionGrants[sessionKey][category]
}

func (e *Engine) grantSessionApproval(sessionKey, category string) {
	if sessionKey == "" || category == "" {
		return
	}
	e.approvalMu.Lock()
	defer e.approvalMu.Unlock()
	if e.sessionGrants == nil {
		e.sessionGrants = make(map[string]map[string]bool)
	}
	if e.sessionGrants[sessionKey] == nil {
		e.sessionGrants[sessionKey] = make(map[string]bool)
	}
	e.sessionGrants[sessionKey][category] = true
}

func normalizeApprovalDecision(raw string) (decision string, displayLabel string) {
	s := strings.ToLower(strings.TrimSpace(raw))
	switch {
	case s == "" || s == "reject" || s == "deny" || s == "denied" || s == "cancel" || s == "no" ||
		strings.Contains(s, "拒绝") || strings.Contains(s, "取消") || strings.Contains(s, "禁止") ||
		strings.Contains(s, "不批准") || strings.Contains(s, "不允许") || strings.Contains(s, "不同意") ||
		strings.Contains(s, "别") || strings.Contains(s, "不要") || strings.Contains(s, "不免批"):
		return "reject", "已拒绝此操作"
	case s == "approve_session" || strings.Contains(s, "本会话") || strings.Contains(s, "免批") || s == "session":
		return "approve_session", "已批准（本会话同类免批）"
	case s == "approve_once" || s == "approve" || strings.Contains(s, "批准") || strings.Contains(s, "允许") || strings.Contains(s, "同意"):
		return "approve_once", "已批准本次执行"
	default:
		return "reject", "已拒绝此操作"
	}
}

func clipApprovalPreview(s string, maxRunes int) string {
	trimmed := strings.TrimSpace(s)
	if trimmed == "" {
		return ""
	}
	runes := []rune(trimmed)
	if len(runes) <= maxRunes {
		return trimmed
	}
	return string(runes[:maxRunes]) + "\n…（已截断）"
}

func buildApprovalWidget(bot Bot, toolName, category, label string, args map[string]any) WidgetCard {
	title := "请求批准：" + approvalCategoryLabel(category)
	risk := "medium"
	if category == approvalCategoryCommand || category == approvalCategoryFileDelete {
		risk = "high"
	}

	targetPath := asString(args, "path")
	if toolName == "rename_file" {
		from := asString(args, "from")
		to := asString(args, "to")
		targetPath = strings.TrimSpace(from) + " → " + strings.TrimSpace(to)
	} else if toolName == "create_worktree" {
		targetPath = asString(args, "branch")
	}
	command := asString(args, "command")
	preview := ""
	switch toolName {
	case "write_file":
		title = "请求批准：写入文件"
		preview = clipApprovalPreview(asString(args, "content"), 320)
	case "patch_file":
		title = "请求批准：修改文件"
		preview = clipApprovalPreview(asString(args, "replacement"), 320)
	case "mkdir":
		title = "请求批准：新建目录"
	case "rename_file":
		title = "请求批准：重命名 / 移动文件"
	case "delete_file":
		title = "请求批准：删除文件"
	case "run_command":
		title = "请求批准：执行终端命令"
	case "create_worktree":
		title = "请求批准：创建隔离代码分支"
	}

	prompt := fmt.Sprintf("%s 申请执行「%s」", emptyOr(bot.Name, bot.ID), label)
	if command != "" {
		prompt = fmt.Sprintf("%s 申请执行终端命令，请核对命令内容后决定是否放行。", emptyOr(bot.Name, bot.ID))
	} else if targetPath != "" {
		prompt = fmt.Sprintf("%s 申请对路径 `%s` 执行「%s」，请确认是否放行。", emptyOr(bot.Name, bot.ID), targetPath, approvalCategoryLabel(category))
	}

	payload := map[string]any{
		"tool":             toolName,
		"category":         category,
		"categoryLabel":    approvalCategoryLabel(category),
		"risk":             risk,
		"permissionPreset": NormalizePermissionPreset(bot.PermissionPreset),
		"botId":            bot.ID,
		"botName":          emptyOr(bot.Name, bot.ID),
		"label":            label,
		"path":             targetPath,
		"command":          command,
		"preview":          preview,
	}
	rawBytes, _ := json.Marshal(payload)

	return WidgetCard{
		ID:      newID("apr"),
		Kind:    "approval",
		Title:   title,
		Prompt:  prompt,
		RawJSON: string(rawBytes),
		Status:  "pending",
		Options: []WidgetOption{
			{ID: "approve_once", Label: "批准本次", Description: "仅放行当前这一次操作"},
			{ID: "approve_session", Label: "本会话同类免批", Description: "当前对话内同类操作不再重复询问"},
			{ID: "reject", Label: "拒绝", Description: "阻止本次操作并告知 Bot"},
		},
	}
}

// awaitToolApproval inserts a pending approval WidgetCard into msg, publishes SSE updates,
// and blocks until the user responds via AnswerWidget or turnCtx is cancelled.
func (e *Engine) awaitToolApproval(
	turnCtx context.Context,
	chatKind ChatKind,
	chatID, partID, sessionKey, runID, roomID, workID string,
	msg *Message,
	bot Bot,
	toolName, category, label string,
	args map[string]any,
) (string, error) {
	w := buildApprovalWidget(bot, toolName, category, label, args)
	ch := make(chan string, 1)

	e.approvalMu.Lock()
	if e.pendingApprovals == nil {
		e.pendingApprovals = make(map[string]*pendingApproval)
	}
	e.pendingApprovals[w.ID] = &pendingApproval{ch: ch}
	e.approvalMu.Unlock()

	defer func() {
		e.approvalMu.Lock()
		delete(e.pendingApprovals, w.ID)
		e.approvalMu.Unlock()
	}()

	wIdx := len(msg.Widgets)
	msg.Widgets = append(msg.Widgets, w)
	_ = e.store.UpdateMessage(context.Background(), msg)
	if updatedAct, ok := e.runs.UpdateActivity(runID, BotRuntimeActivity{
		State:  "ask",
		Doing:  "等待批准：" + label,
		Since:  nowISO(),
		RoomID: roomID,
		WorkID: workID,
	}); ok {
		e.publishActivity(updatedAct)
	}
	e.bus.Publish(SSEEvent{
		Type:       "message",
		ChatKind:   string(chatKind),
		ChatID:     chatID,
		PartID:     partID,
		SessionKey: sessionKey,
		RunID:      runID,
		BotID:      bot.ID,
		MessageID:  msg.ID,
		Payload:    *msg,
	})

	select {
	case rawDecision := <-ch:
		decision, displayLabel := normalizeApprovalDecision(rawDecision)
		if decision == "approve_session" {
			e.grantSessionApproval(sessionKey, category)
		}
		now := nowISO()
		msg.Widgets[wIdx].Status = "answered"
		msg.Widgets[wIdx].Answer = displayLabel
		msg.Widgets[wIdx].AnsweredAt = now
		_ = e.store.UpdateMessage(context.Background(), msg)
		if updatedAct, ok := e.runs.UpdateActivity(runID, BotRuntimeActivity{
			State:  "work",
			Doing:  label,
			Since:  now,
			RoomID: roomID,
			WorkID: workID,
		}); ok {
			e.publishActivity(updatedAct)
		}
		e.bus.Publish(SSEEvent{
			Type:       "message",
			ChatKind:   string(chatKind),
			ChatID:     chatID,
			PartID:     partID,
			SessionKey: sessionKey,
			RunID:      runID,
			BotID:      bot.ID,
			MessageID:  msg.ID,
			Payload:    *msg,
		})
		return decision, nil

	case <-turnCtx.Done():
		now := nowISO()
		msg.Widgets[wIdx].Status = "cancelled"
		msg.Widgets[wIdx].Answer = "已中断"
		msg.Widgets[wIdx].AnsweredAt = now
		_ = e.store.UpdateMessage(context.Background(), msg)
		e.bus.Publish(SSEEvent{
			Type:       "message",
			ChatKind:   string(chatKind),
			ChatID:     chatID,
			PartID:     partID,
			SessionKey: sessionKey,
			RunID:      runID,
			BotID:      bot.ID,
			MessageID:  msg.ID,
			Payload:    *msg,
		})
		return "", turnCtx.Err()
	}
}

func (e *Engine) resolvePendingApproval(widgetID, rawAnswer string) (decision string, displayLabel string, delivered bool) {
	decision, displayLabel = normalizeApprovalDecision(rawAnswer)
	e.approvalMu.Lock()
	pending := e.pendingApprovals[widgetID]
	e.approvalMu.Unlock()
	if pending == nil {
		return decision, displayLabel, false
	}
	select {
	case pending.ch <- decision:
		return decision, displayLabel, true
	default:
		return decision, displayLabel, false
	}
}

// EnsureDefaultPermissionUpgraded runs a one-time idempotent migration upgrading
// legacy default "workspace" bots & global DefaultPermission to "full" so the
// autonomous 7-Bot research pipeline runs smoothly out of the box, while preserving
// any subsequent user choice to switch specific bots to "请求批准" or "自动审查".
func (e *Engine) EnsureDefaultPermissionUpgraded(ctx context.Context) {
	prefs, err := e.store.GetPrefs(ctx)
	if err != nil || prefs.DefaultPermFullUpgraded {
		return
	}
	if bots, bErr := e.store.ListBots(ctx); bErr == nil {
		for _, b := range bots {
			if b.PermissionPreset == "" || b.PermissionPreset == "workspace" {
				b.PermissionPreset = "full"
				_ = e.store.SaveBot(ctx, b)
			}
		}
	}
	if groups, gErr := e.store.ListGroups(ctx); gErr == nil {
		for _, g := range groups {
			if g.PermissionPreset == "" || g.PermissionPreset == "workspace" {
				g.PermissionPreset = "full"
				_ = e.store.SaveGroup(ctx, g)
			}
		}
	}
	if prefs.DefaultPermission == "" || prefs.DefaultPermission == "workspace" {
		prefs.DefaultPermission = "full"
	}
	prefs.DefaultPermFullUpgraded = true
	_ = e.store.SavePrefs(ctx, prefs)
}
