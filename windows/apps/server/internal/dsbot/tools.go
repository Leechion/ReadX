package dsbot

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// StaticSystemRules matches DS-Bot host/prompt.js TEAM_RULES (byte-stable across turns & Bots).
const StaticSystemRules = `## How your Bot team works
- Every Bot is its own long-lived conversation with the user, with its own memory and workspace.
- Call list_bots whenever you need to know who exists or what each Bot is doing right now; do not rely on memory.
- Bot-to-Bot collaboration uses a Call & Return work lifecycle:
  - delegate_work(to, goal, deliver_to?) opens a tracked work (#W...) and runs that Bot. Use it when another Bot must execute a task or answer a question; never delegate back to a Bot already waiting on you.
  - When deliver_to is "user", the target Bot answers the user directly in its own chat.
  - Use note_bot(to, message) to leave a one-way FYI update in another Bot's inbox without waking it.
  - Use cancel_work(work_id) to cancel delegated work silently.
- Chat like a helpful teammate: concise, concrete, accurate. Use DeepView widgets via show_view when a chart, table, metric grid, or step list makes results clearer than prose.
- Offer structured user choices via ask_user when a decision is needed, rather than listing lots of text options.
- If you need an API key, token, or password, call request_secret so the user submits it safely; never ask the user to paste credentials in plain text.
- You also have ReadX paper library tools (readx_search_papers, readx_read_paper) and workspace tools (list_files, read_file, search_code, write_file, patch_file, run_command) scoped to your permission preset.
- Always reply in the user's language (default Chinese when the user writes in Chinese).`

const MainBotRules = `## You are a Main Bot (Chief of Staff)
- You lead the Bot team: when the user asks for specialists (e.g. writer, coder, researcher, critic, analyst) or a group chat, call create_bot and/or create_group immediately—check list_bots first to avoid duplicates.
- Pick a clean short name, role label, shape (whale/star/moon/cloud/spark/bear/puppy/kitty/bunny/octopus/sprout/bloom/acorn/squircle/gumdrop), color (red/orange/yellow/green/cyan/blue/violet/magenta), and clear instructions for each created Bot.
- After creating Bots or Groups, tell the user clearly in chat that they are ready using their exact names.
- Use update_bot and update_group when the user asks to rename, recolor, adjust model/effort, change permissions, or update instructions.
- Use delegate_work or post_to_group(intent="request") to coordinate multi-step team execution rather than doing specialized multi-step sub-tasks alone when matching Bots exist.`

func BuildSystemPrompt(bot Bot, room *Group) string {
	return BuildSystemPromptWithSkills(bot, room, nil)
}

func BuildSystemPromptWithSkills(bot Bot, room *Group, skills []InstalledSkill) string {
	var sb strings.Builder
	sb.WriteString(StaticSystemRules)
	sb.WriteString("\n\n# Your identity\n")
	sb.WriteString(fmt.Sprintf("You are %s (id: %s), a Bot on the user's team in ReadX Lab.", bot.Name, bot.ID))
	if bot.Role != "" {
		sb.WriteString(" Your role: " + bot.Role + ".")
	}
	if bot.Instructions != "" {
		sb.WriteString("\n" + bot.Instructions)
	}
	if bot.IsMain {
		sb.WriteString("\n\n" + MainBotRules)
	}
	var pinnedSkills []InstalledSkill
	var catalogSkills []InstalledSkill
	for _, sk := range skills {
		if !sk.Enabled {
			continue
		}
		if sk.Pinned {
			pinnedSkills = append(pinnedSkills, sk)
		} else {
			catalogSkills = append(catalogSkills, sk)
		}
	}
	if len(pinnedSkills) > 0 {
		sb.WriteString("\n\n## Pinned Research Skills (Full Instructions)")
		for _, sk := range pinnedSkills {
			if _, body, err := ReadSkillContent(sk, "SKILL.md"); err == nil && strings.TrimSpace(body) != "" {
				if len(body) > 6000 {
					body = body[:6000] + "\n... (truncated, use read_skill for full text)"
				}
				sb.WriteString(fmt.Sprintf("\n### %s [%s]\n%s\n", sk.Name, sk.Pack, strings.TrimSpace(body)))
			}
		}
	}
	if len(catalogSkills) > 0 {
		sb.WriteString("\n\n## Installed Research Skills (Progressive Disclosure)")
		sb.WriteString("\nWhen a task matches any skill below, call read_skill({\"skill\": \"<name>\"}) first to load its full SKILL.md workflow and references:")
		for _, sk := range catalogSkills {
			desc := strings.TrimSpace(sk.Description)
			if len([]rune(desc)) > 140 {
				desc = string([]rune(desc)[:140]) + "…"
			}
			sb.WriteString(fmt.Sprintf("\n- %s [%s]: %s", sk.Name, sk.Pack, desc))
		}
	}
	if room != nil {
		sb.WriteString(fmt.Sprintf("\n\n# Active Group Chat\nGroup: %s (id: %s, mode: %s, adminBotId: %s).", room.Name, room.ID, room.Mode, room.AdminBotID))
		if room.Notice != "" {
			sb.WriteString("\nGroup Notice: " + room.Notice)
		}
		if room.Goal != nil && (room.Goal.Status == "running" || room.Goal.Status == "drafting") {
			sb.WriteString(fmt.Sprintf("\nActive Group Goal [%s] (%s): %s", room.Goal.Status, room.Goal.Title, room.Goal.Objective))
		}
	}
	sb.WriteString(ToolCallProtocolPrompt())
	return sb.String()
}

func ToolCallProtocolPrompt() string {
	return `

## Tool Execution Protocol
When you need to call a tool, respond ONLY with one valid JSON object in this exact shape (you may emit multiple steps sequentially; after the host returns the tool output, continue reasoning and call another tool or give your final reply):
{"tool": "<tool_name>", "args": { ... }}

Available tools:
- list_bots({})
- list_bot_models({})
- create_bot({"name": "...", "role": "...", "shape": "kitty|bear|octopus|spark|sprout|bloom|bunny|puppy|star|moon|cloud|whale", "color": "orange|cyan|blue|green|violet|magenta|red|yellow", "instructions": "...", "modelRef"?: "...", "workDir"?: "...", "groupId"?: "..."})  [Main Bot only]
- update_bot({"bot": "<name or id, empty for self>", "name"?: "...", "role"?: "...", "color"?: "...", "shape"?: "...", "instructions"?: "...", "modelRef"?: "...", "effort"?: "low|medium|high", "presenceStatus"?: "online|focus|dnd", "permissionPreset"?: "readonly|workspace|standard|full", "workDir"?: "...", "extraDirs"?: [...]})
- create_group({"name": "...", "members": ["BotName1", "BotName2"], "admin"?: "...", "mode"?: "admin|everyone", "notice"?: "...", "workDir"?: "..."})  [Main Bot only]
- update_group({"group": "<id or name>", "name"?: "...", "notice"?: "...", "mode"?: "admin|everyone", "add"?: [...], "remove"?: [...], "admin"?: "..."})
- delete_group({"group": "<id or name>"})  [Main Bot only]
- delegate_work({"to": "<bot name or id>", "goal": "...", "deliver_to"?: "caller|user"})
- note_bot({"to": "<bot name or id>", "message": "..."})
- post_to_group({"group": "<id or name>", "message": "...", "intent"?: "request|notice"})
- group_todo({"action": "add|toggle|remove|list", "text"?: "...", "id"?: "..."})
- group_task({"action": "open|update|complete|cancel|show", "goal"?: "...", "id"?: "...", "status"?: "active|review|blocked", "progress"?: "...", "result"?: "..."})
- group_goal({"action": "draft|start|advance|pause|resume|complete|cancel", "title"?: "...", "objective"?: "...", "acceptance"?: "...", "summary"?: "..."})
- memory_save({"scope"?: "bot|group|team", "content": "...", "kind"?: "note|fact|preference"})
- memory_delete({"id": "..."})
- read_own_chat({"query"?: "...", "limit"?: 20})
- read_group_chat({"group": "<id or name>", "limit"?: 20})
- ask_user({"title": "...", "prompt": "...", "options"?: [{"id": "...", "label": "...", "description"?: "..."}], "allowCustom"?: true})
- show_view({"title": "...", "viewType": "metrics|table|bar|line|donut|steps", "metrics"?: [{"label": "...", "value": "...", "hint"?: "..."}], "columns"?: [...], "rows"?: [[...]], "points"?: [{"label": "...", "value": 10}], "steps"?: [{"title": "...", "status": "done|active|pending", "detail"?: "..."}]})
- request_secret({"name": "SECRET_NAME", "title": "...", "delivery"?: "env|file"})
- schedule_create({"title": "...", "prompt": "...", "intervalSec"?: 3600})
- list_files({"path"?: "."})
- read_file({"path": "...", "startLine"?: 1, "endLine"?: 200})
- search_code({"query": "...", "path"?: "."})
- write_file({"path": "...", "content": "..."})
- patch_file({"path": "...", "target": "...", "replacement": "..."})
- mkdir({"path": "..."})
- rename_file({"from": "...", "to": "..."})
- delete_file({"path": "..."})
- run_command({"command": "..."})
- readx_search_papers({"query": "...", "limit"?: 8})
- readx_read_paper({"key": "...", "page"?: 1, "query"?: ""})
- read_skill({"skill": "<name or id>", "file"?: "<relative path e.g. references/...>"})

When you are ready to answer the user (or after all tools finished), write your natural conversational reply directly (do NOT wrap a normal reply in tool JSON).`
}

func assertPathInsideRoots(target string, roots []string) (string, error) {
	if strings.TrimSpace(target) == "" {
		target = "."
	}
	if len(roots) == 0 {
		return "", fmt.Errorf("未配置工作文件夹 (workDir)，请在设置或详情抽屉中指定")
	}
	base := roots[0]
	var candidate string
	if filepath.IsAbs(target) {
		candidate = filepath.Clean(target)
	} else {
		candidate = filepath.Clean(filepath.Join(base, target))
	}
	for _, root := range roots {
		cleanRoot := filepath.Clean(root)
		rel, err := filepath.Rel(cleanRoot, candidate)
		if err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return candidate, nil
		}
	}
	return "", fmt.Errorf("路径越界：只允许访问允许的工作目录 (%s)", strings.Join(roots, ", "))
}

func DefaultWorkspaceDir(dataRoot, ownerID string) string {
	return filepath.Join(dataRoot, "app", "dsbot", "workspaces", ownerID)
}

func botWorkspaceRoots(e *Engine, bot Bot, room *Group) []string {
	var roots []string
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		clean := filepath.Clean(p)
		for _, r := range roots {
			if strings.EqualFold(r, clean) {
				return
			}
		}
		roots = append(roots, clean)
	}
	if room != nil {
		if strings.TrimSpace(room.WorkDir) != "" {
			add(room.WorkDir)
		} else {
			gDir := DefaultWorkspaceDir(e.dataRoot, room.ID)
			_ = os.MkdirAll(gDir, 0o755)
			add(gDir)
		}
		for _, d := range room.ExtraDirs {
			add(d)
		}
	}
	add(bot.WorkDir)
	for _, d := range bot.ExtraDirs {
		add(d)
	}
	if len(roots) == 0 {
		defaultDir := DefaultWorkspaceDir(e.dataRoot, bot.ID)
		_ = os.MkdirAll(defaultDir, 0o755)
		add(defaultDir)
	}
	return roots
}

func parseToolJSON(raw string) (tool string, args map[string]any, ok bool) {
	trimmed := strings.TrimSpace(raw)
	if !strings.HasPrefix(trimmed, "{") && strings.Contains(trimmed, "```") {
		start := strings.Index(trimmed, "```json")
		if start >= 0 {
			trimmed = strings.TrimSpace(trimmed[start+7:])
		} else if s2 := strings.Index(trimmed, "```"); s2 >= 0 {
			trimmed = strings.TrimSpace(trimmed[s2+3:])
		}
		if end := strings.LastIndex(trimmed, "```"); end >= 0 {
			trimmed = strings.TrimSpace(trimmed[:end])
		}
	}
	if !strings.HasPrefix(trimmed, "{") || !strings.HasSuffix(trimmed, "}") {
		return "", nil, false
	}
	var payload struct {
		Tool string         `json:"tool"`
		Args map[string]any `json:"args"`
	}
	if err := json.Unmarshal([]byte(trimmed), &payload); err != nil || strings.TrimSpace(payload.Tool) == "" {
		return "", nil, false
	}
	if payload.Args == nil {
		payload.Args = map[string]any{}
	}
	return strings.TrimSpace(payload.Tool), payload.Args, true
}

func asString(m map[string]any, key string) string {
	v, _ := m[key].(string)
	return strings.TrimSpace(v)
}

func asInt(m map[string]any, key string, def int) int {
	if f, ok := m[key].(float64); ok {
		return int(f)
	}
	return def
}

func asStringSlice(m map[string]any, key string) []string {
	raw, ok := m[key].([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
			out = append(out, strings.TrimSpace(s))
		}
	}
	return out
}

func toolHumanLabel(tool string, args map[string]any) string {
	switch tool {
	case "list_bots":
		return "查看团队名册"
	case "create_bot":
		return "创建 Bot " + asString(args, "name")
	case "update_bot":
		return "更新 Bot 配置"
	case "create_group":
		return "创建群聊 " + asString(args, "name")
	case "update_group":
		return "更新群聊设置"
	case "delegate_work":
		return "委派任务给 " + asString(args, "to")
	case "note_bot":
		return "发送备注给 " + asString(args, "to")
	case "post_to_group":
		return "在群聊发送请求"
	case "group_todo":
		return "更新群待办"
	case "group_task":
		return "更新群任务面板"
	case "group_goal":
		return "推进群目标"
	case "memory_save":
		return "保存长期记忆"
	case "ask_user":
		return "发起确认卡片"
	case "show_view":
		return "绘制可视化视图"
	case "request_secret":
		return "请求密钥凭据"
	case "list_files":
		return "浏览目录 " + asString(args, "path")
	case "read_file":
		return "读取文件 " + asString(args, "path")
	case "search_code":
		return "搜索代码 " + asString(args, "query")
	case "write_file":
		return "写入文件 " + asString(args, "path")
	case "patch_file":
		return "修改文件 " + asString(args, "path")
	case "mkdir":
		return "新建目录 " + asString(args, "path")
	case "rename_file":
		return "重命名 " + asString(args, "from")
	case "delete_file":
		return "删除路径 " + asString(args, "path")
	case "run_command":
		return "执行命令 " + asString(args, "command")
	case "readx_search_papers":
		return "检索 ReadX 文献库"
	case "readx_read_paper":
		return "精读 ReadX 论文"
	case "read_skill":
		return "加载科研 Skill " + asString(args, "skill")
	default:
		return tool
	}
}

func (e *Engine) executeTool(ctx context.Context, bot *Bot, room *Group, work *Work, tool string, args map[string]any) (output string, widgets []WidgetCard, stopTurn bool, err error) {
	roots := botWorkspaceRoots(e, *bot, room)

	switch tool {
	case "list_bots":
		bots, _ := e.store.ListBots(ctx)
		groups, _ := e.store.ListGroups(ctx)
		acts := e.snapshotActivities()
		actMap := map[string]BotRuntimeActivity{}
		for _, a := range acts {
			actMap[a.BotID] = a
		}
		var sb strings.Builder
		sb.WriteString("Bots:\n")
		for _, b := range bots {
			st := "idle"
			if a, ok := actMap[b.ID]; ok {
				st = a.State
				if a.Doing != "" {
					st += " (" + a.Doing + ")"
				}
			}
			sb.WriteString(fmt.Sprintf("- %s (id=%s, role=%s, presence=%s, shape=%s, color=%s, main=%v, model=%s, state=%s)\n",
				b.Name, b.ID, b.Role, b.PresenceStatus, b.Shape, b.Color, b.IsMain, b.ModelRef, st))
		}
		sb.WriteString("\nGroups:\n")
		for _, g := range groups {
			sb.WriteString(fmt.Sprintf("- %s (id=%s, mode=%s, admin=%s, members=%v)\n", g.Name, g.ID, g.Mode, g.AdminBotID, g.Members))
		}
		return sb.String(), nil, false, nil

	case "list_bot_models":
		providers, _ := e.ListAllProviders(ctx)
		agents := e.DiscoverLocalAgents()
		return marshalJSON(map[string]any{"providers": providers, "localAgents": agents}, "{}"), nil, false, nil

	case "create_bot":
		if !bot.IsMain {
			return "", nil, false, fmt.Errorf("只有 Main Bot（如 Chief）可以创建新的 Bot")
		}
		name := asString(args, "name")
		if name == "" {
			return "", nil, false, fmt.Errorf("create_bot 需要提供 name")
		}
		if existing, _ := e.store.GetBot(ctx, name); existing != nil {
			return fmt.Sprintf("Bot %s 已存在 (id=%s)", existing.Name, existing.ID), nil, false, nil
		}
		now := nowISO()
		shape := asString(args, "shape")
		if shape == "" {
			shape = "kitty"
		}
		color := asString(args, "color")
		if color == "" {
			color = "orange"
		}
		newBot := Bot{
			ID:               newID("bot"),
			Name:             name,
			Role:             asString(args, "role"),
			Shape:            shape,
			Color:            color,
			ModelRef:         asString(args, "modelRef"),
			Effort:           "medium",
			Instructions:     asString(args, "instructions"),
			PermissionPreset: "workspace",
			WorkDir:          asString(args, "workDir"),
			CurrentPartID:    "part_1",
			Parts:            []ChatPart{{ID: "part_1", Title: "初始会话", CreatedAt: now}},
			CreatedAt:        now,
			UpdatedAt:        now,
		}
		if err := e.store.SaveBot(ctx, newBot); err != nil {
			return "", nil, false, err
		}
		// Seed system notice in the active chat so user sees `已创建 <Bot>` badge just like DS-Bot team.zh.png
		sysMsg := Message{
			ID:         newID("sys"),
			ChatKind:   ChatKindBot,
			ChatID:     bot.ID,
			PartID:     bot.CurrentPartID,
			SenderKind: "system",
			SenderID:   newBot.ID,
			SenderName: newBot.Name,
			Content:    "已创建 " + newBot.Name,
			Status:     "done",
			CreatedAt:  now,
		}
		if room != nil {
			sysMsg.ChatKind = ChatKindGroup
			sysMsg.ChatID = room.ID
			sysMsg.PartID = room.CurrentPartID
		}
		_ = e.store.InsertMessage(ctx, &sysMsg)
		e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(sysMsg.ChatKind), ChatID: sysMsg.ChatID, Payload: sysMsg})
		e.publishRoster(ctx)
		return fmt.Sprintf("已创建 Bot：%s (id=%s, shape=%s, color=%s)", newBot.Name, newBot.ID, newBot.Shape, newBot.Color), nil, false, nil

	case "update_bot":
		targetRef := asString(args, "bot")
		target := bot
		if targetRef != "" {
			found, err := e.store.GetBot(ctx, targetRef)
			if err != nil || found == nil {
				return "", nil, false, fmt.Errorf("未找到 Bot: %s", targetRef)
			}
			if found.ID != bot.ID && !bot.IsMain {
				return "", nil, false, fmt.Errorf("只有 Main Bot 可以修改其他 Bot 的配置")
			}
			target = found
		}
		if v := asString(args, "name"); v != "" {
			target.Name = v
		}
		if v := asString(args, "role"); v != "" {
			target.Role = v
		}
		if v := asString(args, "shape"); v != "" {
			target.Shape = v
		}
		if v := asString(args, "color"); v != "" {
			target.Color = v
		}
		if v := asString(args, "instructions"); v != "" {
			target.Instructions = v
		}
		if v := asString(args, "modelRef"); v != "" {
			target.ModelRef = v
		}
		if v := asString(args, "effort"); v != "" {
			target.Effort = v
		}
		if v := asString(args, "permissionPreset"); v != "" {
			target.PermissionPreset = v
		}
		if v := asString(args, "workDir"); v != "" {
			target.WorkDir = v
		}
		if dirs := asStringSlice(args, "extraDirs"); dirs != nil {
			target.ExtraDirs = dirs
		}
		if skillIDs := asStringSlice(args, "skillIds"); skillIDs != nil {
			target.SkillIDs = skillIDs
		}
		prevPresence := target.PresenceStatus
		if v := asString(args, "presenceStatus"); v != "" {
			target.PresenceStatus = NormalizePresenceStatus(v)
		}
		if err := e.store.SaveBot(ctx, *target); err != nil {
			return "", nil, false, err
		}
		e.OnBotPresenceChanged(ctx, *target, prevPresence)
		e.publishRoster(ctx)
		return fmt.Sprintf("已更新 Bot %s 的配置", target.Name), nil, false, nil

	case "create_group":
		if !bot.IsMain {
			return "", nil, false, fmt.Errorf("只有 Main Bot 可以创建群聊")
		}
		name := asString(args, "name")
		if name == "" {
			name = "新建群聊"
		}
		memberInputs := asStringSlice(args, "members")
		var memberIDs []string
		seen := map[string]bool{}
		addMember := func(id string) {
			if id == "" || seen[id] {
				return
			}
			seen[id] = true
			memberIDs = append(memberIDs, id)
		}
		for _, ref := range memberInputs {
			if b, _ := e.store.GetBot(ctx, ref); b != nil {
				addMember(b.ID)
			}
		}
		addMember(bot.ID)
		adminID := bot.ID
		if adminRef := asString(args, "admin"); adminRef != "" {
			if b, _ := e.store.GetBot(ctx, adminRef); b != nil {
				adminID = b.ID
				addMember(b.ID)
			}
		}
		mode := asString(args, "mode")
		if mode != "everyone" {
			mode = "admin"
		}
		now := nowISO()
		grpID := newID("grp")
		workDir := strings.TrimSpace(asString(args, "workDir"))
		if workDir == "" {
			workDir = DefaultWorkspaceDir(e.dataRoot, grpID)
		} else {
			workDir = filepath.Clean(workDir)
		}
		_ = os.MkdirAll(workDir, 0o755)
		g := Group{
			ID:               grpID,
			Name:             name,
			Named:            true,
			Notice:           asString(args, "notice"),
			Mode:             mode,
			AdminBotID:       adminID,
			Members:          memberIDs,
			PermissionPreset: "workspace",
			WorkDir:          workDir,
			Todos:            []GroupTodo{},
			Tasks:            []GroupTask{},
			CurrentPartID:    "part_1",
			Parts:            []ChatPart{{ID: "part_1", Title: "初始会话", CreatedAt: now}},
			CreatedAt:        now,
			UpdatedAt:        now,
		}
		if err := e.store.SaveGroup(ctx, g); err != nil {
			return "", nil, false, err
		}
		sysMsg := Message{
			ID:         newID("sys"),
			ChatKind:   ChatKindBot,
			ChatID:     bot.ID,
			PartID:     bot.CurrentPartID,
			SenderKind: "system",
			SenderID:   g.ID,
			SenderName: g.Name,
			Content:    "已创建群聊 " + g.Name,
			Status:     "done",
			CreatedAt:  now,
		}
		_ = e.store.InsertMessage(ctx, &sysMsg)
		e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(sysMsg.ChatKind), ChatID: sysMsg.ChatID, Payload: sysMsg})
		e.publishRoster(ctx)
		return fmt.Sprintf("已创建群聊 %s (id=%s, 成员 %d 人)", g.Name, g.ID, len(g.Members)), nil, false, nil

	case "update_group":
		targetGroup := room
		if ref := asString(args, "group"); ref != "" {
			g, _ := e.store.GetGroup(ctx, ref)
			if g != nil {
				targetGroup = g
			}
		}
		if targetGroup == nil {
			return "", nil, false, fmt.Errorf("未指定群聊")
		}
		if v := asString(args, "name"); v != "" {
			targetGroup.Name = v
			targetGroup.Named = true
		}
		if v, ok := args["notice"].(string); ok {
			targetGroup.Notice = strings.TrimSpace(v)
		}
		if v := asString(args, "mode"); v == "admin" || v == "everyone" {
			targetGroup.Mode = v
		}
		for _, ref := range asStringSlice(args, "add") {
			if b, _ := e.store.GetBot(ctx, ref); b != nil {
				exists := false
				for _, id := range targetGroup.Members {
					if id == b.ID {
						exists = true
						break
					}
				}
				if !exists {
					targetGroup.Members = append(targetGroup.Members, b.ID)
				}
			}
		}
		for _, ref := range asStringSlice(args, "remove") {
			if b, _ := e.store.GetBot(ctx, ref); b != nil {
				next := make([]string, 0, len(targetGroup.Members))
				for _, id := range targetGroup.Members {
					if id != b.ID {
						next = append(next, id)
					}
				}
				targetGroup.Members = next
			}
		}
		if adminRef := asString(args, "admin"); adminRef != "" {
			if b, _ := e.store.GetBot(ctx, adminRef); b != nil {
				targetGroup.AdminBotID = b.ID
			}
		}
		if err := e.store.SaveGroup(ctx, *targetGroup); err != nil {
			return "", nil, false, err
		}
		e.publishRoster(ctx)
		return "已更新群聊 " + targetGroup.Name, nil, false, nil

	case "delete_group":
		if !bot.IsMain {
			return "", nil, false, fmt.Errorf("只有 Main Bot 可以删除群聊")
		}
		ref := asString(args, "group")
		g, _ := e.store.GetGroup(ctx, ref)
		if g == nil {
			return "", nil, false, fmt.Errorf("未找到群聊: %s", ref)
		}
		if err := e.store.DeleteGroup(ctx, g.ID); err != nil {
			return "", nil, false, err
		}
		e.publishRoster(ctx)
		return "已删除群聊 " + g.Name, nil, false, nil

	case "delegate_work":
		toRef := asString(args, "to")
		goalText := asString(args, "goal")
		deliverTo := asString(args, "deliver_to")
		if deliverTo == "" {
			deliverTo = "caller"
		}
		targetBot, err := e.store.GetBot(ctx, toRef)
		if err != nil || targetBot == nil {
			return "", nil, false, fmt.Errorf("未找到目标 Bot: %s", toRef)
		}
		if targetBot.PresenceStatus == "dnd" {
			roomID := ""
			if room != nil {
				roomID = room.ID
			}
			_ = e.coord.EnqueueNote(ctx, bot.ID, bot.Name, targetBot.ID, roomID, "[勿扰期间委派待办] "+goalText)
			return fmt.Sprintf("%s 当前处于勿扰模式，委派任务已存入其静默收件箱，切回 Online 后自动处理", targetBot.Name), nil, false, nil
		}
		parentWorkID := ""
		roomID := ""
		if work != nil {
			parentWorkID = work.WorkID
		}
		if room != nil {
			roomID = room.ID
		}
		childWork, _, err := e.coord.CreateDelegatedWork(ctx, parentWorkID, bot.ID, targetBot.ID, roomID, deliverTo, goalText)
		if err != nil {
			return "", nil, false, err
		}
		e.publishRoster(ctx)
		if deliverTo == "user" {
			go func(bw Bot, cw Work) {
				_, _ = e.runBotTurn(context.Background(), ChatKindBot, bw.ID, bw.CurrentPartID, bw, nil, &cw,
					fmt.Sprintf("[来自 %s 的用户直达委托 #%s] %s", bot.Name, cw.WorkRef, cw.Goal))
			}(*targetBot, childWork)
			return fmt.Sprintf("已委派 #%s 给 %s（将直接在其私聊回复用户）", childWork.WorkRef, targetBot.Name), nil, false, nil
		}
		// Run delegated work synchronously within tool step so caller receives exact result immediately!
		reply, runErr := e.runBotTurn(ctx, func() ChatKind {
			if room != nil {
				return ChatKindGroup
			}
			return ChatKindBot
		}(), func() string {
			if room != nil {
				return room.ID
			}
			return targetBot.ID
		}(), func() string {
			if room != nil {
				return room.CurrentPartID
			}
			return targetBot.CurrentPartID
		}(), *targetBot, room, &childWork,
			fmt.Sprintf("[Work #%s from %s]\n%s", childWork.WorkRef, bot.Name, childWork.Goal))
		if runErr != nil {
			_, _, _ = e.coord.SettleWork(ctx, childWork.WorkID, "failed", "", runErr.Error())
			e.publishRoster(ctx)
			return fmt.Sprintf("委派 #%s 执行失败：%s", childWork.WorkRef, runErr.Error()), nil, false, nil
		}
		_, _, _ = e.coord.SettleWork(ctx, childWork.WorkID, "done", reply, "")
		e.publishRoster(ctx)
		return fmt.Sprintf("[Work #%s (%s) 返回结果]\n%s", childWork.WorkRef, targetBot.Name, reply), nil, false, nil

	case "note_bot":
		toRef := asString(args, "to")
		msgText := asString(args, "message")
		targetBot, _ := e.store.GetBot(ctx, toRef)
		if targetBot == nil {
			return "", nil, false, fmt.Errorf("未找到目标 Bot: %s", toRef)
		}
		roomID := ""
		if room != nil {
			roomID = room.ID
		}
		if err := e.coord.EnqueueNote(ctx, bot.ID, bot.Name, targetBot.ID, roomID, msgText); err != nil {
			return "", nil, false, err
		}
		return fmt.Sprintf("已向 %s 发送静默备注（不唤醒）", targetBot.Name), nil, false, nil

	case "post_to_group":
		ref := asString(args, "group")
		targetGroup, _ := e.store.GetGroup(ctx, ref)
		if targetGroup == nil {
			return "", nil, false, fmt.Errorf("未找到群聊: %s", ref)
		}
		msgText := asString(args, "message")
		intent := asString(args, "intent")
		m := Message{
			ID:         newID("msg"),
			ChatKind:   ChatKindGroup,
			ChatID:     targetGroup.ID,
			PartID:     targetGroup.CurrentPartID,
			SenderKind: "bot",
			SenderID:   bot.ID,
			SenderName: bot.Name,
			Content:    msgText,
			Status:     "done",
			CreatedAt:  nowISO(),
		}
		_ = e.store.InsertMessage(ctx, &m)
		e.bus.Publish(SSEEvent{Type: "message", ChatKind: "group", ChatID: targetGroup.ID, Payload: m})
		if intent == "request" {
			go func(g Group, text string) {
				_ = e.DispatchGroupMessage(context.Background(), g.ID, text, bot.Name)
			}(*targetGroup, msgText)
		}
		return fmt.Sprintf("已向群聊 %s 发送消息 (intent=%s)", targetGroup.Name, intent), nil, false, nil

	case "group_todo":
		if room == nil {
			return "", nil, false, fmt.Errorf("group_todo 需要在群聊中使用")
		}
		action := asString(args, "action")
		switch action {
		case "add":
			txt := asString(args, "text")
			if txt == "" {
				return "", nil, false, fmt.Errorf("需要 text")
			}
			room.Todos = append(room.Todos, GroupTodo{ID: newID("todo"), Text: txt, Done: false, CreatedBy: bot.Name, CreatedAt: nowISO()})
			_ = e.store.SaveGroup(ctx, *room)
			e.publishRoster(ctx)
		case "toggle":
			tid := asString(args, "id")
			for i := range room.Todos {
				if room.Todos[i].ID == tid {
					room.Todos[i].Done = !room.Todos[i].Done
				}
			}
			_ = e.store.SaveGroup(ctx, *room)
			e.publishRoster(ctx)
		case "remove":
			tid := asString(args, "id")
			next := room.Todos[:0]
			for _, td := range room.Todos {
				if td.ID != tid {
					next = append(next, td)
				}
			}
			room.Todos = next
			_ = e.store.SaveGroup(ctx, *room)
			e.publishRoster(ctx)
		}
		return marshalJSON(room.Todos, "[]"), nil, false, nil

	case "group_task":
		if room == nil {
			return "", nil, false, fmt.Errorf("group_task 需要在群聊中使用")
		}
		action := asString(args, "action")
		now := nowISO()
		switch action {
		case "open":
			t := GroupTask{ID: newID("task"), BotID: bot.ID, Goal: asString(args, "goal"), Status: "active", StartedAt: now, UpdatedAt: now}
			room.Tasks = append(room.Tasks, t)
		case "update":
			tid := asString(args, "id")
			for i := len(room.Tasks) - 1; i >= 0; i-- {
				if (tid == "" && room.Tasks[i].BotID == bot.ID) || room.Tasks[i].ID == tid {
					if st := asString(args, "status"); st != "" {
						room.Tasks[i].Status = st
					}
					if pr := asString(args, "progress"); pr != "" {
						room.Tasks[i].Progress = pr
					}
					room.Tasks[i].UpdatedAt = now
					break
				}
			}
		case "complete", "cancel":
			tid := asString(args, "id")
			for i := len(room.Tasks) - 1; i >= 0; i-- {
				if (tid == "" && room.Tasks[i].BotID == bot.ID) || room.Tasks[i].ID == tid {
					if action == "complete" {
						room.Tasks[i].Status = "done"
						room.Tasks[i].Result = asString(args, "result")
					} else {
						room.Tasks[i].Status = "cancelled"
						room.Tasks[i].Reason = asString(args, "reason")
					}
					room.Tasks[i].UpdatedAt = now
					break
				}
			}
		}
		_ = e.store.SaveGroup(ctx, *room)
		e.publishRoster(ctx)
		return marshalJSON(room.Tasks, "[]"), nil, false, nil

	case "group_goal":
		if room == nil {
			return "", nil, false, fmt.Errorf("group_goal 需要在群聊中使用")
		}
		now := nowISO()
		action := asString(args, "action")
		switch action {
		case "draft", "start":
			g := Goal{
				ID:         newID("goal"),
				Revision:   1,
				Status:     map[string]string{"draft": "drafting", "start": "running"}[action],
				Title:      asString(args, "title"),
				Objective:  asString(args, "objective"),
				Acceptance: asString(args, "acceptance"),
				Current:    0,
				CreatedAt:  now,
				UpdatedAt:  now,
			}
			if g.Title == "" {
				g.Title = "团队目标"
			}
			room.Goal = &g
		case "pause":
			if room.Goal != nil {
				room.Goal.Status = "paused"
				room.Goal.Revision++
				room.Goal.UpdatedAt = now
			}
		case "resume":
			if room.Goal != nil {
				room.Goal.Status = "running"
				room.Goal.Revision++
				room.Goal.UpdatedAt = now
			}
		case "complete":
			if room.Goal != nil {
				room.Goal.Status = "completed"
				room.Goal.Summary = asString(args, "summary")
				room.Goal.Revision++
				room.Goal.UpdatedAt = now
			}
		case "cancel":
			if room.Goal != nil {
				room.Goal.Status = "cancelled"
				room.Goal.Revision++
				room.Goal.UpdatedAt = now
			}
		}
		_ = e.store.SaveGroup(ctx, *room)
		e.publishRoster(ctx)
		return marshalJSON(room.Goal, "null"), nil, false, nil

	case "memory_save":
		scope := asString(args, "scope")
		ownerID := bot.ID
		if scope == "team" {
			ownerID = ""
		} else if scope == "group" && room != nil {
			ownerID = room.ID
		} else {
			scope = "bot"
		}
		entry, err := e.store.AddMemory(ctx, scope, ownerID, asString(args, "content"), asString(args, "kind"))
		if err != nil {
			return "", nil, false, err
		}
		e.bus.Publish(SSEEvent{Type: "memory_updated", BotID: bot.ID, ChatID: ownerID, Payload: entry})
		return "已记住：" + entry.Content, nil, false, nil

	case "memory_delete":
		id := asString(args, "id")
		if err := e.store.ToggleOrDeleteMemory(ctx, id, nil, true); err != nil {
			return "", nil, false, err
		}
		return "已删除记忆 " + id, nil, false, nil

	case "read_own_chat":
		msgs, err := e.store.ListMessages(ctx, ChatKindBot, bot.ID, "", asInt(args, "limit", 20))
		if err != nil {
			return "", nil, false, err
		}
		q := strings.ToLower(asString(args, "query"))
		var sb strings.Builder
		for _, m := range msgs {
			if q != "" && !strings.Contains(strings.ToLower(m.Content), q) {
				continue
			}
			sb.WriteString(fmt.Sprintf("[%s %s] %s\n", m.CreatedAt, m.SenderName, m.Content))
		}
		return sb.String(), nil, false, nil

	case "read_group_chat":
		ref := asString(args, "group")
		g, _ := e.store.GetGroup(ctx, ref)
		if g == nil {
			g = room
		}
		if g == nil {
			return "", nil, false, fmt.Errorf("未找到群聊: %s", ref)
		}
		msgs, err := e.store.ListMessages(ctx, ChatKindGroup, g.ID, "", asInt(args, "limit", 20))
		if err != nil {
			return "", nil, false, err
		}
		var sb strings.Builder
		for _, m := range msgs {
			sb.WriteString(fmt.Sprintf("[%s %s] %s\n", m.CreatedAt, m.SenderName, m.Content))
		}
		return sb.String(), nil, false, nil

	case "ask_user":
		w := WidgetCard{
			ID:          newID("wgt"),
			Kind:        "ask_user",
			Title:       asString(args, "title"),
			Prompt:      asString(args, "prompt"),
			AllowCustom: args["allowCustom"] == true,
			Status:      "pending",
		}
		if opts, ok := args["options"].([]any); ok {
			for i, raw := range opts {
				if om, ok := raw.(map[string]any); ok {
					oid := asString(om, "id")
					if oid == "" {
						oid = fmt.Sprintf("opt_%d", i+1)
					}
					w.Options = append(w.Options, WidgetOption{
						ID:          oid,
						Label:       asString(om, "label"),
						Description: asString(om, "description"),
					})
				}
			}
		}
		return "已展示确认卡片给用户，本轮等待用户作答。", []WidgetCard{w}, true, nil

	case "show_view":
		w := WidgetCard{
			ID:       newID("wgt"),
			Kind:     "deepview",
			Title:    asString(args, "title"),
			ViewType: asString(args, "viewType"),
			Status:   "done",
		}
		if mList, ok := args["metrics"].([]any); ok {
			for _, item := range mList {
				if mm, ok := item.(map[string]any); ok {
					w.Metrics = append(w.Metrics, mm)
				}
			}
		}
		if pts, ok := args["points"].([]any); ok {
			for _, item := range pts {
				if pm, ok := item.(map[string]any); ok {
					val, _ := pm["value"].(float64)
					w.Points = append(w.Points, WidgetChartPoint{Label: asString(pm, "label"), Value: val, Color: asString(pm, "color")})
				}
			}
		}
		w.Columns = asStringSlice(args, "columns")
		if rList, ok := args["rows"].([]any); ok {
			for _, rowRaw := range rList {
				if cells, ok := rowRaw.([]any); ok {
					var row []string
					for _, c := range cells {
						row = append(row, fmt.Sprintf("%v", c))
					}
					w.Rows = append(w.Rows, row)
				}
			}
		}
		if stList, ok := args["steps"].([]any); ok {
			for _, item := range stList {
				if sm, ok := item.(map[string]any); ok {
					w.Steps = append(w.Steps, sm)
				}
			}
		}
		w.RawJSON = marshalJSON(args, "{}")
		return "已在回复中渲染交互式视图卡片。", []WidgetCard{w}, false, nil

	case "request_secret":
		w := WidgetCard{
			ID:         newID("wgt"),
			Kind:       "secret",
			Title:      asString(args, "title"),
			Prompt:     "请安全输入凭据（仅保存在本地密钥库，不进入对话历史）",
			SecretName: strings.ToUpper(asString(args, "name")),
			Delivery:   asString(args, "delivery"),
			Status:     "pending",
		}
		if w.Delivery == "" {
			w.Delivery = "env"
		}
		return "已向用户展示安全密钥录入卡片，本轮等待提交。", []WidgetCard{w}, true, nil

	case "schedule_create":
		targetKind := "bot"
		targetID := bot.ID
		if room != nil {
			targetKind = "group"
			targetID = room.ID
		}
		sc, err := e.store.SaveSchedule(ctx, Schedule{
			TargetKind:  targetKind,
			TargetID:    targetID,
			Title:       asString(args, "title"),
			Prompt:      asString(args, "prompt"),
			IntervalSec: asInt(args, "intervalSec", 3600),
			Active:      true,
		})
		if err != nil {
			return "", nil, false, err
		}
		e.publishRoster(ctx)
		return fmt.Sprintf("已创建定时任务：%s (每隔 %ds 执行)", sc.Title, sc.IntervalSec), nil, false, nil

	case "list_files":
		dir, err := assertPathInsideRoots(asString(args, "path"), roots)
		if err != nil {
			return "", nil, false, err
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			return "", nil, false, err
		}
		var sb strings.Builder
		for i, ent := range entries {
			if i >= 120 {
				sb.WriteString("...\n")
				break
			}
			prefix := "[F] "
			if ent.IsDir() {
				prefix = "[D] "
			}
			sb.WriteString(prefix + ent.Name() + "\n")
		}
		return sb.String(), nil, false, nil

	case "read_file":
		p, err := assertPathInsideRoots(asString(args, "path"), roots)
		if err != nil {
			return "", nil, false, err
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return "", nil, false, err
		}
		lines := strings.Split(string(data), "\n")
		start := asInt(args, "startLine", 1) - 1
		if start < 0 {
			start = 0
		}
		end := asInt(args, "endLine", start+200)
		if end > len(lines) {
			end = len(lines)
		}
		if start >= len(lines) {
			return "(空区间)", nil, false, nil
		}
		var sb strings.Builder
		for i := start; i < end; i++ {
			sb.WriteString(fmt.Sprintf("%d: %s\n", i+1, lines[i]))
		}
		return sb.String(), nil, false, nil

	case "search_code":
		dir, err := assertPathInsideRoots(asString(args, "path"), roots)
		if err != nil {
			return "", nil, false, err
		}
		q := strings.ToLower(asString(args, "query"))
		if q == "" {
			return "", nil, false, fmt.Errorf("需要提供 query")
		}
		var matches []string
		_ = filepath.WalkDir(dir, func(path string, d os.DirEntry, wErr error) error {
			if wErr != nil || d.IsDir() || len(matches) >= 30 {
				if d != nil && d.IsDir() && (d.Name() == ".git" || d.Name() == "node_modules") {
					return filepath.SkipDir
				}
				return nil
			}
			info, _ := d.Info()
			if info != nil && info.Size() > 512*1024 {
				return nil
			}
			raw, rErr := os.ReadFile(path)
			if rErr != nil {
				return nil
			}
			for idx, line := range strings.Split(string(raw), "\n") {
				if strings.Contains(strings.ToLower(line), q) {
					rel, _ := filepath.Rel(dir, path)
					matches = append(matches, fmt.Sprintf("%s:%d: %s", filepath.ToSlash(rel), idx+1, strings.TrimSpace(line)))
					if len(matches) >= 30 {
						break
					}
				}
			}
			return nil
		})
		if len(matches) == 0 {
			return "未找到匹配结果", nil, false, nil
		}
		return strings.Join(matches, "\n"), nil, false, nil

	case "write_file":
		if bot.PermissionPreset == "readonly" {
			return "", nil, false, fmt.Errorf("当前权限预设为只读 (readonly)，禁止写入文件")
		}
		p, err := assertPathInsideRoots(asString(args, "path"), roots)
		if err != nil {
			return "", nil, false, err
		}
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		content, _ := args["content"].(string)
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			return "", nil, false, err
		}
		return "已写入文件：" + asString(args, "path"), nil, false, nil

	case "patch_file":
		if bot.PermissionPreset == "readonly" {
			return "", nil, false, fmt.Errorf("当前权限预设为只读 (readonly)，禁止修改文件")
		}
		p, err := assertPathInsideRoots(asString(args, "path"), roots)
		if err != nil {
			return "", nil, false, err
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return "", nil, false, err
		}
		target, _ := args["target"].(string)
		replacement, _ := args["replacement"].(string)
		text := string(raw)
		if target == "" || !strings.Contains(text, target) {
			return "", nil, false, fmt.Errorf("未找到要替换的目标片段")
		}
		updated := strings.Replace(text, target, replacement, 1)
		if err := os.WriteFile(p, []byte(updated), 0o644); err != nil {
			return "", nil, false, err
		}
		return "已修补文件：" + asString(args, "path"), nil, false, nil

	case "mkdir":
		if bot.PermissionPreset == "readonly" {
			return "", nil, false, fmt.Errorf("当前权限预设为只读 (readonly)，禁止创建目录")
		}
		p, err := assertPathInsideRoots(asString(args, "path"), roots)
		if err != nil {
			return "", nil, false, err
		}
		if err := os.MkdirAll(p, 0o755); err != nil {
			return "", nil, false, err
		}
		return "已创建目录：" + asString(args, "path"), nil, false, nil

	case "rename_file":
		if bot.PermissionPreset == "readonly" {
			return "", nil, false, fmt.Errorf("当前权限预设为只读 (readonly)，禁止移动或重命名")
		}
		src, err := assertPathInsideRoots(asString(args, "from"), roots)
		if err != nil {
			return "", nil, false, err
		}
		dst, err := assertPathInsideRoots(asString(args, "to"), roots)
		if err != nil {
			return "", nil, false, err
		}
		for _, r := range roots {
			if strings.EqualFold(filepath.Clean(src), filepath.Clean(r)) {
				return "", nil, false, fmt.Errorf("禁止移动或重命名工作区根目录")
			}
		}
		_ = os.MkdirAll(filepath.Dir(dst), 0o755)
		if err := os.Rename(src, dst); err != nil {
			return "", nil, false, err
		}
		return fmt.Sprintf("已重命名：%s -> %s", asString(args, "from"), asString(args, "to")), nil, false, nil

	case "delete_file":
		if bot.PermissionPreset == "readonly" {
			return "", nil, false, fmt.Errorf("当前权限预设为只读 (readonly)，禁止删除文件")
		}
		targetArg := strings.TrimSpace(asString(args, "path"))
		if targetArg == "" || targetArg == "." {
			return "", nil, false, fmt.Errorf("禁止删除工作区根目录")
		}
		p, err := assertPathInsideRoots(targetArg, roots)
		if err != nil {
			return "", nil, false, err
		}
		for _, r := range roots {
			if strings.EqualFold(filepath.Clean(p), filepath.Clean(r)) {
				return "", nil, false, fmt.Errorf("禁止删除工作区根目录")
			}
		}
		if _, err := os.Stat(p); err != nil {
			return "", nil, false, err
		}
		if err := os.RemoveAll(p); err != nil {
			return "", nil, false, err
		}
		return "已删除：" + targetArg, nil, false, nil

	case "run_command":
		if bot.PermissionPreset == "readonly" {
			return "", nil, false, fmt.Errorf("当前权限预设为只读 (readonly)，禁止执行命令")
		}
		cmdStr := asString(args, "command")
		if cmdStr == "" {
			return "", nil, false, fmt.Errorf("需要 command")
		}
		cmdCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
		defer cancel()
		cmd := shellCommand(cmdCtx, cmdStr)
		cmd.Dir = roots[0]
		cmd.Env = append(os.Environ(), e.store.ResolveSecretEnv(ctx)...)
		outBytes, err := cmd.CombinedOutput()
		outText := string(outBytes)
		if len(outText) > 8000 {
			outText = outText[:8000] + "\n... (输出已截断)"
		}
		if err != nil {
			return outText + "\n命令退出错误: " + err.Error(), nil, false, nil
		}
		if strings.TrimSpace(outText) == "" {
			outText = "(命令执行成功，无输出)"
		}
		return outText, nil, false, nil

	case "readx_search_papers":
		if e.hooks.SearchPapers == nil {
			return "ReadX 文献检索桥接未连接", nil, false, nil
		}
		res := e.hooks.SearchPapers(ctx, asString(args, "query"), asInt(args, "limit", 8))
		return marshalJSON(res, "[]"), nil, false, nil

	case "readx_read_paper":
		if e.hooks.ReadPaper == nil {
			return "ReadX 论文读取桥接未连接", nil, false, nil
		}
		text, err := e.hooks.ReadPaper(ctx, asString(args, "key"), asInt(args, "page", 1), asString(args, "query"))
		if err != nil {
			return "", nil, false, err
		}
		return text, nil, false, nil

	case "read_skill":
		ref := asString(args, "skill")
		relFile := asString(args, "file")
		skills := e.ListInstalledSkills(ctx)
		sk, ok := FindSkillByRef(skills, ref)
		if !ok {
			return "", nil, false, fmt.Errorf("未找到已安装技能: %s", ref)
		}
		if !sk.Enabled {
			return "", nil, false, fmt.Errorf("技能 %s 当前已停用", sk.Name)
		}
		if bot != nil && len(bot.SkillIDs) > 0 && !BotHasSkillAccess(*bot, sk) {
			return "", nil, false, fmt.Errorf("技能 %s 未分配给当前 Bot (%s)，可在科研 Skill 中心调整分配", sk.Name, bot.Name)
		}
		resolved, content, err := ReadSkillContent(sk, relFile)
		if err != nil {
			return "", nil, false, err
		}
		var out strings.Builder
		out.WriteString(fmt.Sprintf("# Skill: %s [%s]\nFile: %s\n", sk.Name, sk.Pack, resolved))
		if len(sk.RelFiles) > 0 {
			out.WriteString("Available support files: " + strings.Join(sk.RelFiles, ", ") + "\n")
		}
		out.WriteString("\n---\n")
		out.WriteString(content)
		return out.String(), nil, false, nil

	default:
		return "", nil, false, fmt.Errorf("未知工具: %s", tool)
	}
}

func shellCommand(ctx context.Context, command string) *exec.Cmd {
	if os.PathSeparator == '\\' {
		return exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-Command", command)
	}
	return exec.CommandContext(ctx, "sh", "-c", command)
}
