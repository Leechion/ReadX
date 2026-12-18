package researchbot

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"cbctv2/server/internal/autoresearch"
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
- Speak like a sharp, candid human teammate — not a stiff corporate bot or customer-service script:
  - Lead with the takeaway in plain words; put heavy detail in workspace files instead of dumping walls of bureaucratic prose in chat.
  - Avoid hollow AI filler ("收到！现为您……", "综上所述", "值得注意的是", "全面赋能", "构建了……范式") and never recite internal pipeline layer numbers back to the user.
- Use DeepView widgets via show_view when a chart, table, metric grid, or step list makes results clearer than prose.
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
	return buildSystemPromptCore(bot, room, skills) + ToolCallProtocolPrompt()
}

// BuildNativeSystemPromptWithSkills builds the system prompt for native
// function-calling models so tool instructions do not induce raw JSON/XML text calls.
func BuildNativeSystemPromptWithSkills(bot Bot, room *Group, skills []InstalledSkill) string {
	return buildSystemPromptCore(bot, room, skills) + NativeToolGuidancePrompt()
}

func buildSystemPromptCore(bot Bot, room *Group, skills []InstalledSkill) string {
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
	if rolePrompt := RoleSystemPrompt(bot, room); rolePrompt != "" {
		sb.WriteString(rolePrompt)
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
		if len(room.Members) > 0 {
			sb.WriteString(fmt.Sprintf("\nGroup Members (STRICT BOUNDARY — ONLY these Bots are in this group; you have ZERO authority to delegate_work, note_bot, or @mention any Bot NOT in this list): %s", strings.Join(room.Members, ", ")))
		}
		if room.Notice != "" {
			sb.WriteString("\nGroup Notice: " + room.Notice)
		}
		if room.Goal != nil && (room.Goal.Status == "running" || room.Goal.Status == "drafting") {
			sb.WriteString(fmt.Sprintf("\nActive Group Goal [%s] (%s): %s", room.Goal.Status, room.Goal.Title, room.Goal.Objective))
		}
		if room.IsResearchGroup() {
			sb.WriteString("\n\n## 当前科研课题环境与底线")
			if strings.TrimSpace(room.TopicGoal) != "" {
				sb.WriteString(fmt.Sprintf("\n- **研究课题**: %s", strings.TrimSpace(room.TopicGoal)))
			}
			if len(room.SeedPapers) > 0 {
				sb.WriteString(fmt.Sprintf("\n- **关联种子论文**: %s（优先用 readx_read_paper 精读正文和阅读器高亮批注）", strings.Join(room.SeedPapers, ", ")))
			}
			if room.PipelineMeta != nil && strings.TrimSpace(room.PipelineMeta.SeedIdeaContext) != "" {
				sb.WriteString("\n- **从 ReadX 灵感画布导入的初始灵感**:\n" + strings.TrimSpace(room.PipelineMeta.SeedIdeaContext))
			}
			sb.WriteString(fmt.Sprintf("\n- **本群参群 Bot 名单**: %s（未进群的 Bot 总管及群成员无权委派或 @提及；缺失角色的环节直接由群内现有成员或 Chief 承接收口）", strings.Join(room.Members, ", ")))
			sb.WriteString(fmt.Sprintf("\n- **算力环境**: %s · 分配显卡: %s · 算力档位: %s",
				emptyOr(room.ComputeNodeID, "local"),
				emptyOr(room.AssignedGPUIDs, "自动"),
				emptyOr(room.ComputeTier, "自动探测"),
			))
			sb.WriteString(fmt.Sprintf("\n- **代码仓**: 模式 %s · 本机: %s · 远端: %s",
				emptyOr(room.PathMode, "local_only"),
				emptyOr(room.RepoPath, "未配置"),
				emptyOr(room.RemoteRepoPath, "未配置"),
			))
			if strings.TrimSpace(room.RemoteDataMount) != "" {
				sb.WriteString(fmt.Sprintf("\n- **远端数据集挂载**: %s", room.RemoteDataMount))
			}
			sb.WriteString(fmt.Sprintf("\n- 冻结评测区 (frozenPaths，严禁改写): %s", strings.Join(room.FrozenPaths, ", ")))
			sb.WriteString(fmt.Sprintf("\n- 训练命令: %s · 评测命令: %s", emptyOr(room.TrainCmd, "未配置"), emptyOr(room.EvalCmd, "未配置")))
			if room.PipelineMeta != nil && strings.TrimSpace(room.PipelineMeta.ProbeCmd) != "" {
				sb.WriteString(fmt.Sprintf(" · 最小探针命令: %s (passed=%v)", room.PipelineMeta.ProbeCmd, room.PipelineMeta.ProbePassed))
			}
			sb.WriteString(fmt.Sprintf("\n- **目标终点 (goalStage)**: %s（%s）", NormalizeGoalStage(room.GoalStage), GoalStageHumanLabel(room.GoalStage)))
			sb.WriteString(fmt.Sprintf("\n- **当前进度**: %s · 推进模式: %s", emptyOr(room.PipelineStage, "topic_scoping"), emptyOr(room.AutoPilot, "full_auto")))
			if room.PipelineMeta != nil {
				if room.PipelineMeta.IdeationPhase != "" {
					sb.WriteString(fmt.Sprintf(" · 构思子步: %s (轮次 %d)", room.PipelineMeta.IdeationPhase, room.PipelineMeta.IdeationRound+1))
				}
				sb.WriteString(fmt.Sprintf("\n- **评审打回计数（硬上限最多 %d 次）**: 构思打回 %d/%d · 实验方案打回 %d/%d · 初稿打回 %d/%d",
					MaxReviewRejections,
					room.PipelineMeta.IdeationRound, MaxReviewRejections,
					room.PipelineMeta.PlanReviewRejects, MaxReviewRejections,
					room.PipelineMeta.DraftReviewRejects, MaxReviewRejections,
				))
				if room.PipelineMeta.SelectedIdeaTitle != "" {
					sb.WriteString(fmt.Sprintf("\n- **已拍板创新点**: %s (%s)", room.PipelineMeta.SelectedIdeaTitle, room.PipelineMeta.SelectedIdeaID))
				}
				if room.PipelineMeta.PivotCount > 0 {
					sb.WriteString(fmt.Sprintf(" · 已转向 %d 次", room.PipelineMeta.PivotCount))
				}
			}
			sb.WriteString("\n- **不重复打扰用户**：环境参数建群时已备好，别再弹立项表单，直接推进。")
			sb.WriteString("\n- **零假数据底线**：没绑代码仓或还没跑通真实实验时，方案和初稿里用 [PENDING REAL RUN] 占位，绝不编造任何实验指标、代码 Diff 或未登记文献。")
			sb.WriteString("\n- **分工边界（仅限本群已入群成员）**：Chief 控节奏/汇总/对齐目标；Scout 管 survey/ 文献深挖、撞车查重与引用登记；Architect 管 plan/ 正交构思与探针/实验方案；Engineer 改可变代码区；Runner 零 Token 跑卡记录；Critic 只读把关立项预审、方案/代码复核与审稿；Writer 管 manuscript/ 初稿与防幻觉核验。")
			sb.WriteString(fmt.Sprintf(`
### 最高优先级效率与评审收敛铁律（强制覆盖一切已安装 Skill 的循环规则）
1. **评审不通过最多打回 %d 次**：无论任何已安装 Skill（如 ccf-pipeline-orchestrator / ccf-idea-reviewer / nature-reviewer 等）如何规定循环轮数，每个阶段的评审打回上限严格锁定为 **%d 次**！一旦对应打回计数达到 %d/%d，Critic 与 Chief **必须立即放行收敛**（将剩余次要问题写入实验方案的风险预案或局限性说明），绝对禁止发起第 %d 次打回！
2. **严禁“评审不过就调文献补缺口”死循环**：外部文献搜索仅用于首轮立项调研与首轮候选点查重（单轮外部检索严格 ≤6 次、聚焦 5–8 篇核心代表作）；一旦进入实验方案撰写或评审打回修订阶段，**严禁因评审意见再去调用外部文献搜索或重新唤醒 Scout 补文献缺口**，Architect 必须直接基于工作区现有 survey/ 材料快速改定方案！`,
				MaxReviewRejections, MaxReviewRejections, MaxReviewRejections, MaxReviewRejections, MaxReviewRejections+1))
		}
	}
	return sb.String()
}

func NativeToolGuidancePrompt() string {
	return `

## Tool Execution Protocol
Invoke the declared function tools via native tool calling whenever you need to inspect team roster, read skills, coordinate teammates, read/edit files, or run commands. Do NOT emit raw JSON tool payloads or <tool_call> XML tags in text output. When all needed tools are finished, reply to the user directly in natural prose.`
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
- update_bot({"bot": "<name or id, empty for self>", "name"?: "...", "role"?: "...", "color"?: "...", "shape"?: "...", "instructions"?: "...", "modelRef"?: "...", "effort"?: "low|medium|high", "presenceStatus"?: "online|focus|dnd", "permissionPreset"?: "ask|auto|full", "workDir"?: "...", "extraDirs"?: [...]})
- create_group({"name": "...", "members": ["BotName1", "BotName2"], "admin"?: "...", "mode"?: "admin|everyone", "notice"?: "...", "workDir"?: "..."})  [Main Bot only]
- update_group({"group": "<id or name>", "name"?: "...", "notice"?: "...", "mode"?: "admin|everyone", "add"?: [...], "remove"?: [...], "admin"?: "..."})
- delete_group({"group": "<id or name>"})  [Main Bot only]
- delegate_work({"to": "<in-group bot name or id>", "goal": "...", "deliver_to"?: "caller|user"})
- note_bot({"to": "<in-group bot name or id>", "message": "..."})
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
- update_experiment_plan({"title"?: "...", "sourcePath"?: "plan/experiment_plan.md", "steps": [{"id": "step-1", "title": "...", "status": "pending|in_progress|completed|error", "detail"?: "..."}]})  [Engineer/Chief]
- create_worktree({"branch": "exp-..."})  [Research Engineer only]
- read_branch_diff({"branch"?: "...", "file"?: "..."})  [Critic/Chief/Engineer/Architect]
- veto_branch({"branch": "...", "reason": "..."})  [Critic only]
- configure_research_pipeline({"topicTitle"?: "...", "repoPath"?: "...", "trainCmd"?: "...", "evalCmd"?: "...", "probeCmd"?: "...", "goalStage"?: "ideation|survey_and_plan|experiment_only|manuscript_draft", "selectedIdeaId"?: "...", "autoPilot"?: "full_auto|milestone_gate", "frozenPaths"?: [...]})  [Chief full access; Architect may set probeCmd]
- advance_pipeline_stage({"stage"?: "topic_scoping|literature_survey|hypothesis_ideation|experiment_plan|experiment_exec|result_synthesis|manuscript_draft|completed", "summary"?: "..."})  [Chief only]
- propose_innovation_ideas({"candidates": [{"id": "idea-1", "title": "...", "axis"?: "representation|optimization|inference", "targetFailure"?: "...", "brokenAssumption"?: "...", "coreMechanism"?: "...", "computeFootprint"?: "...", "minimalProbe"?: "...", "collisionQueries"?: [...], "noveltyStatus"?: "green|yellow|red", "closestCompetitors"?: [...], "noveltySummary"?: "...", "criticScore"?: 8.5, "criticVerdict"?: "primary|fallback|rejected", "criticComment"?: "...", "rejectionRisk"?: "..."}], "emitCard"?: true})  [Architect/Scout/Critic/Chief]
- save_to_idea_canvas({"ideaId"?: "idea-1", "question"?: "...", "observation"?: "...", "hypothesis"?: "...", "method"?: "...", "experiment"?: "...", "status"?: "Idea"})  [Chief/Architect/Scout]
- register_verified_citation({"citeKey": "...", "title": "...", "authors"?: "...", "year"?: 2025, "venue"?: "...", "doi"?: "...", "arxivId"?: "...", "docKey"?: "...", "bibtex"?: "..."})  [Scout/Chief]
- verify_manuscript_grounding({})  [Writer/Critic/Chief: checks citation whitelist + metric grounding]
- readx_search_papers({"query": "...", "limit"?: 8})
- readx_read_paper({"key": "...", "page"?: 1, "query"?: ""})
- academic_search({"query": "...", "source"?: "all|arxiv|openalex|crossref", "limit"?: 8, "yearFrom"?: 2022})
- web_search({"query": "...", "limit"?: 8})
- web_fetch({"url": "https://...", "maxChars"?: 12000})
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
	return filepath.Join(dataRoot, "app", "researchbot", "workspaces", ownerID)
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
		if strings.TrimSpace(room.RepoPath) != "" {
			add(room.RepoPath)
			add(e.GroupWorktreeBaseDir(room.ID))
		}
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
	if len(roots) == 0 && e != nil && e.store != nil {
		if groups, err := e.store.ListGroups(context.Background()); err == nil {
			for _, g := range groups {
				if g.Hidden {
					continue
				}
				isMember := g.AdminBotID == bot.ID
				for _, mid := range g.Members {
					if mid == bot.ID {
						isMember = true
						break
					}
				}
				if !isMember {
					continue
				}
				if strings.TrimSpace(g.RepoPath) != "" {
					add(g.RepoPath)
					add(e.GroupWorktreeBaseDir(g.ID))
					break
				}
				defDir := filepath.Clean(DefaultWorkspaceDir(e.dataRoot, g.ID))
				if wd := strings.TrimSpace(g.WorkDir); wd != "" && !strings.EqualFold(filepath.Clean(wd), defDir) {
					add(wd)
					break
				}
			}
		}
	}
	if len(roots) == 0 {
		defaultDir := DefaultWorkspaceDir(e.dataRoot, bot.ID)
		_ = os.MkdirAll(defaultDir, 0o755)
		add(defaultDir)
	}
	return roots
}

func parseToolJSON(raw string) (tool string, args map[string]any, ok bool) {
	tryDecode := func(candidate string) (string, map[string]any, bool) {
		c := strings.TrimSpace(candidate)
		if !strings.HasPrefix(c, "{") || !strings.HasSuffix(c, "}") {
			return "", nil, false
		}
		var payload struct {
			Tool      string         `json:"tool"`
			Args      map[string]any `json:"args"`
			Name      string         `json:"name"`
			Arguments any            `json:"arguments"`
		}
		if err := json.Unmarshal([]byte(c), &payload); err != nil {
			return "", nil, false
		}
		if t := strings.TrimSpace(payload.Tool); t != "" {
			if payload.Args == nil {
				payload.Args = map[string]any{}
			}
			return t, payload.Args, true
		}
		if n := strings.TrimSpace(payload.Name); n != "" {
			parsedArgs := map[string]any{}
			switch v := payload.Arguments.(type) {
			case map[string]any:
				parsedArgs = v
			case string:
				if strings.TrimSpace(v) != "" {
					_ = json.Unmarshal([]byte(v), &parsedArgs)
				}
			}
			return n, parsedArgs, true
		}
		return "", nil, false
	}

	trimmed := strings.TrimSpace(raw)
	if strings.HasPrefix(trimmed, "<tool_call>") && strings.HasSuffix(trimmed, "</tool_call>") {
		inner := strings.TrimSuffix(strings.TrimPrefix(trimmed, "<tool_call>"), "</tool_call>")
		if t, a, hit := tryDecode(inner); hit {
			return t, a, true
		}
	}
	if t, a, hit := tryDecode(trimmed); hit {
		return t, a, true
	}
	// Tolerate conversational prefix + fenced ```json ... ``` block (P2-6)
	searchFrom := 0
	for {
		idx := strings.Index(trimmed[searchFrom:], "```")
		if idx < 0 {
			break
		}
		fenceStart := searchFrom + idx + 3
		rest := trimmed[fenceStart:]
		if nl := strings.IndexByte(rest, '\n'); nl >= 0 {
			lang := strings.ToLower(strings.TrimSpace(rest[:nl]))
			if lang == "" || lang == "json" {
				body := rest[nl+1:]
				if end := strings.Index(body, "```"); end >= 0 {
					if t, a, hit := tryDecode(body[:end]); hit {
						return t, a, true
					}
					searchFrom = fenceStart + nl + 1 + end + 3
					continue
				}
			}
		}
		searchFrom = fenceStart
	}
	// Fallback: extract balanced JSON object containing `"tool"`
	if toolKey := strings.Index(trimmed, `"tool"`); toolKey > 0 {
		openIdx := strings.LastIndexByte(trimmed[:toolKey], '{')
		if openIdx >= 0 {
			depth := 0
			inStr := false
			escaped := false
			for i := openIdx; i < len(trimmed); i++ {
				ch := trimmed[i]
				if escaped {
					escaped = false
					continue
				}
				if ch == '\\' && inStr {
					escaped = true
					continue
				}
				if ch == '"' {
					inStr = !inStr
					continue
				}
				if inStr {
					continue
				}
				if ch == '{' {
					depth++
				} else if ch == '}' {
					depth--
					if depth == 0 {
						if t, a, hit := tryDecode(trimmed[openIdx : i+1]); hit {
							return t, a, true
						}
						break
					}
				}
			}
		}
	}
	return "", nil, false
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
		return "创建 Bot " + firstLineClip(asString(args, "name"), 24)
	case "update_bot":
		return "更新 Bot 配置"
	case "create_group":
		return "创建群聊 " + firstLineClip(asString(args, "name"), 24)
	case "update_group":
		return "更新群聊设置"
	case "delegate_work":
		return "委派任务给 " + firstLineClip(asString(args, "to"), 24)
	case "note_bot":
		return "发送备注给 " + firstLineClip(asString(args, "to"), 24)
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
		return "浏览目录 " + firstLineClip(asString(args, "path"), 28)
	case "read_file":
		return "读取文件 " + firstLineClip(asString(args, "path"), 28)
	case "search_code":
		return "搜索代码 " + firstLineClip(asString(args, "query"), 28)
	case "write_file":
		return "写入文件 " + firstLineClip(asString(args, "path"), 28)
	case "patch_file":
		return "修改文件 " + firstLineClip(asString(args, "path"), 28)
	case "mkdir":
		return "新建目录 " + firstLineClip(asString(args, "path"), 28)
	case "rename_file":
		return "重命名 " + firstLineClip(asString(args, "from"), 28)
	case "delete_file":
		return "删除路径 " + firstLineClip(asString(args, "path"), 28)
	case "run_command":
		return "执行命令 " + firstLineClip(asString(args, "command"), 30)
	case "readx_search_papers":
		return "检索 ReadX 文献库"
	case "readx_read_paper":
		return "精读 ReadX 论文"
	case "academic_search":
		return "全网学术检索 " + firstLineClip(asString(args, "query"), 28)
	case "web_search":
		return "全网搜索 " + firstLineClip(asString(args, "query"), 28)
	case "web_fetch":
		return "抓取网页 " + firstLineClip(asString(args, "url"), 30)
	case "create_worktree":
		return "创建隔离分支 " + firstLineClip(asString(args, "branch"), 26)
	case "read_branch_diff":
		return "核查代码 Diff " + firstLineClip(asString(args, "branch"), 24)
	case "veto_branch":
		return "审稿一票否决 " + firstLineClip(asString(args, "branch"), 24)
	case "configure_research_pipeline":
		return "对齐科研配置与算力"
	case "advance_pipeline_stage":
		return "推进科研阶段 " + firstLineClip(asString(args, "stage"), 24)
	case "aggregate_experiment_results":
		return "汇总实验结果"
	case "register_verified_citation":
		return "登记真实引用 " + firstLineClip(asString(args, "citeKey"), 24)
	case "verify_manuscript_grounding":
		return "核验初稿引用与数值"
	case "propose_innovation_ideas":
		return "登记候选创新点与评审结论"
	case "save_to_idea_canvas":
		return "存入 ReadX 灵感画布"
	case "update_experiment_plan":
		if rawSteps, ok := args["steps"].([]any); ok {
			for _, item := range rawSteps {
				if m, ok := item.(map[string]any); ok && NormalizePlanStepStatus(asString(m, "status")) == "in_progress" {
					if t := asString(m, "title"); t != "" {
						return "实验计划 · " + firstLineClip(t, 28)
					}
				}
			}
		}
		return "更新实验计划"
	case "read_skill":
		return "加载科研 Skill " + firstLineClip(asString(args, "skill"), 24)
	default:
		return tool
	}
}

func (e *Engine) executeTool(ctx context.Context, bot *Bot, room *Group, work *Work, tool string, args map[string]any) (output string, widgets []WidgetCard, stopTurn bool, err error) {
	if err := assertResearchToolAllowed(bot, room, tool, args); err != nil {
		return "", nil, false, err
	}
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
		defaultPerm := "full"
		if prefs, pErr := e.store.GetPrefs(ctx); pErr == nil {
			if norm := NormalizePermissionPreset(prefs.DefaultPermission); norm != "" {
				defaultPerm = norm
			}
		}
		if explicit := NormalizePermissionPreset(asString(args, "permissionPreset")); explicit != "" {
			defaultPerm = explicit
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
			PermissionPreset: defaultPerm,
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
			switch strings.ToLower(strings.TrimSpace(v)) {
			case "ask", "readonly", "workspace":
				target.PermissionPreset = "workspace"
			case "auto", "standard":
				target.PermissionPreset = "standard"
			case "full":
				target.PermissionPreset = "full"
			default:
				return "", nil, false, fmt.Errorf("权限预设仅支持 ask、auto、full")
			}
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
			PermissionPreset: "full",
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
		if room != nil {
			if latestRoom, gErr := e.store.GetGroup(ctx, room.ID); gErr == nil && latestRoom != nil {
				room = latestRoom
			}
		}
		targetBot, err := e.store.GetBot(ctx, toRef)
		if err != nil || targetBot == nil {
			return "", nil, false, fmt.Errorf("未找到目标 Bot: %s", toRef)
		}
		if room != nil && !isGroupMember(room, targetBot.ID) {
			return "", nil, false, fmt.Errorf("权限拦截：%s 不在当前群聊「%s」成员名单中，总管与群成员无权委派未进群的 Bot（本群当前成员：%s）", targetBot.Name, room.Name, strings.Join(room.Members, ", "))
		}
		parentWorkID := ""
		roomID := ""
		if work != nil {
			parentWorkID = work.WorkID
		}
		if room != nil {
			roomID = room.ID
		}
		targetRole := canonicalResearchRole(*targetBot)
		if room != nil && room.IsResearchGroup() {
			if room.PipelineMeta == nil {
				room.PipelineMeta = &ResearchPipelineMeta{}
			}
			if targetRole == "scout" {
				scoutDelegations := 0
				if parentWorkID != "" && e.coord != nil {
					if works, wErr := e.coord.ListWorks(ctx); wErr == nil {
						for _, w := range works {
							if w.ParentWorkID == parentWorkID && strings.EqualFold(w.BotID, targetBot.ID) {
								scoutDelegations++
							}
						}
					}
				}
				if room.PipelineMeta.PlanReviewRejects > 0 || room.PipelineMeta.IdeationRound > 0 || strings.TrimSpace(room.PipelineStage) == "experiment_plan" || scoutDelegations >= 2 {
					return "【效率护栏：禁止打回补文献循环】当前已进入方案制定或评审打回修订阶段（或已完成首轮调研与查重），严禁因评审不通过再次调用 Scout 检索外部文献补缺口！请直接让 Architect 基于工作区已有的 survey/literature_review.md 与 survey/novelty_check.md 原位修改方案，或立即收敛定稿。", nil, false, nil
				}
			}
			if targetRole == "critic" && room.PipelineMeta.PlanReviewRejects >= MaxReviewRejections {
				return fmt.Sprintf("【评审收敛护栏：已达最多打回 %d 次上限】本阶段评审打回已满 %d/%d 次，系统强制收敛放行（[APPROVE] / [IDEA_READY]），禁止开启第 %d 轮打回评审！请立即采纳当前版本向用户汇总交付（如有细微备注写入方案风险预案即可）。", MaxReviewRejections, room.PipelineMeta.PlanReviewRejects, MaxReviewRejections, MaxReviewRejections+1), nil, false, nil
			}
			if targetRole == "architect" && room.PipelineMeta.PlanReviewRejects >= MaxReviewRejections && room.PipelineMeta.PlanPostRejectRevisions >= MaxReviewRejections {
				return fmt.Sprintf("【评审收敛护栏：已完成 %d 轮打回修订上限】当前实验方案已完成全部 %d 次打回修订（plan/experiment_plan.md），禁止继续循环改稿，请立即收敛向用户汇报交付！", MaxReviewRejections, MaxReviewRejections), nil, false, nil
			}
		}
		if targetBot.PresenceStatus == "dnd" {
			_ = e.coord.EnqueueNote(ctx, bot.ID, bot.Name, targetBot.ID, roomID, "[勿扰期间委派待办] "+goalText)
			return fmt.Sprintf("%s 当前处于勿扰模式，委派任务已存入其静默收件箱，切回 Online 后自动处理", targetBot.Name), nil, false, nil
		}
		childWork, _, err := e.coord.CreateDelegatedWork(ctx, parentWorkID, bot.ID, targetBot.ID, roomID, deliverTo, goalText)
		if err != nil {
			return "", nil, false, err
		}
		e.publishRoster(ctx)
		targetPartID := emptyOr(targetBot.CurrentPartID, "part_1")
		roomLabel := ""
		memberChatID := targetBot.ID
		if room != nil {
			roomLabel = fmt.Sprintf("（课题群：%s）", room.Name)
			memberChatID = ScopedBotChatID(room.ID, targetBot.ID)
		}
		workPrompt := fmt.Sprintf("【任务目标 #%s · 来自 %s%s】\n%s", childWork.WorkRef, bot.Name, roomLabel, childWork.Goal)
		// 将任务目标与实时执行过程直接展示在目标成员所属课题组的独立会话（ChatKindBot + groupID::botID）中，方便用户随时查看进度并单独对话纠偏，且不同课题组严格隔离。
		taskBanner := Message{
			ID:         newID("msg"),
			ChatKind:   ChatKindBot,
			ChatID:     memberChatID,
			PartID:     targetPartID,
			SenderKind: "user",
			SenderID:   bot.ID,
			SenderName: bot.Name,
			WorkID:     childWork.WorkID,
			Content:    workPrompt,
			Status:     "done",
			CreatedAt:  nowISO(),
		}
		if e.store.InsertMessage(ctx, &taskBanner) == nil {
			e.bus.Publish(SSEEvent{
				Type:       "message",
				ChatKind:   string(ChatKindBot),
				ChatID:     memberChatID,
				PartID:     targetPartID,
				SessionKey: BuildSessionKey(ChatKindBot, memberChatID, targetPartID),
				BotID:      targetBot.ID,
				MessageID:  taskBanner.ID,
				Payload:    taskBanner,
			})
		}
		postResultToGroup := func(postCtx context.Context, bw Bot, cw Work, rm *Group, replyText string) {
			if rm == nil || strings.TrimSpace(replyText) == "" {
				return
			}
			var mirrorWidgets []WidgetCard
			var mirrorAttachments []MessageAttachment
			if recent, rErr := e.store.ListMessages(postCtx, ChatKindBot, memberChatID, targetPartID, 3); rErr == nil {
				for i := len(recent) - 1; i >= 0; i-- {
					if recent[i].SenderKind == "bot" && recent[i].SenderID == bw.ID {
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
			if e.SyncGroupLiveMirrorMessage(postCtx, rm, bw, cw.WorkID, mirrorWidgets, replyText, mirrorAttachments, "done") {
				return
			}
			deliverMsg := Message{
				ID:          newID("msg"),
				ChatKind:    ChatKindGroup,
				ChatID:      rm.ID,
				PartID:      emptyOr(rm.CurrentPartID, "part_1"),
				SenderKind:  "bot",
				SenderID:    bw.ID,
				SenderName:  bw.Name,
				WorkID:      cw.WorkID,
				Content:     replyText,
				Widgets:     mirrorWidgets,
				Attachments: mirrorAttachments,
				Status:      "done",
				CreatedAt:   nowISO(),
			}
			if e.store.InsertMessage(postCtx, &deliverMsg) == nil {
				e.bus.Publish(SSEEvent{
					Type:       "message",
					ChatKind:   string(ChatKindGroup),
					ChatID:     rm.ID,
					PartID:     deliverMsg.PartID,
					SessionKey: BuildSessionKey(ChatKindGroup, rm.ID, deliverMsg.PartID),
					BotID:      bw.ID,
					MessageID:  deliverMsg.ID,
					Payload:    deliverMsg,
				})
			}
		}
		if deliverTo == "user" {
			go func(bw Bot, cw Work, rm *Group, partID, scopedCID string) {
				reply, runErr := e.runBotTurn(context.Background(), ChatKindBot, scopedCID, partID, bw, rm, &cw, workPrompt)
				if runErr != nil {
					_, _, _ = e.coord.SettleWork(context.Background(), cw.WorkID, "failed", "", runErr.Error())
					e.publishRoster(context.Background())
					return
				}
				_, _, _ = e.coord.SettleWork(context.Background(), cw.WorkID, "done", reply, "")
				postResultToGroup(context.Background(), bw, cw, rm, reply)
				e.publishRoster(context.Background())
				if rm != nil && strings.TrimSpace(reply) != "" {
					e.dispatchGroupRelay(context.Background(), rm, bw, reply, 1)
				}
			}(*targetBot, childWork, room, targetPartID, memberChatID)
			return fmt.Sprintf("已交给 %s 处理（实时进度可在 %s 的会话中查看，完成后同步汇报群聊）", targetBot.Name, targetBot.Name), nil, false, nil
		}
		reply, runErr := e.runBotTurn(ctx, ChatKindBot, memberChatID, targetPartID, *targetBot, room, &childWork, workPrompt)
		if runErr != nil {
			_, _, _ = e.coord.SettleWork(ctx, childWork.WorkID, "failed", "", runErr.Error())
			e.publishRoster(ctx)
			return fmt.Sprintf("任务 #%s 执行失败：%s", childWork.WorkRef, runErr.Error()), nil, false, nil
		}
		_, _, _ = e.coord.SettleWork(ctx, childWork.WorkID, "done", reply, "")
		postResultToGroup(ctx, *targetBot, childWork, room, reply)
		convergenceNote := ""
		if room != nil && room.IsResearchGroup() {
			if refreshed, gErr := e.store.GetGroup(ctx, room.ID); gErr == nil && refreshed != nil {
				room = refreshed
			}
			if room.PipelineMeta == nil {
				room.PipelineMeta = &ResearchPipelineMeta{}
			}
			if targetRole == "critic" && isCriticReviewRejected(reply) {
				room.PipelineMeta.PlanReviewRejects++
				_ = e.store.SaveGroup(ctx, *room)
				if room.PipelineMeta.PlanReviewRejects >= MaxReviewRejections {
					convergenceNote = fmt.Sprintf("\n\n[系统评审计数：当前评审不通过打回 %d/%d 次（已达最多打回 %d 次硬上限）！你最多只能再让 Architect 基于本地已有文献做最后 1 次快速修订并直接定稿交付，严禁再次送 Critic 复审或调用 Scout 查文献！]", room.PipelineMeta.PlanReviewRejects, MaxReviewRejections, MaxReviewRejections)
				} else {
					convergenceNote = fmt.Sprintf("\n\n[系统评审计数：当前评审不通过打回 %d/%d 次（上限 %d 次）。请直接让 Architect 基于现有本地 survey/ 材料快速修订核心硬伤，严禁唤醒 Scout 重查文献补缺口！]", room.PipelineMeta.PlanReviewRejects, MaxReviewRejections, MaxReviewRejections)
				}
			} else if targetRole == "architect" && room.PipelineMeta.PlanReviewRejects > 0 {
				room.PipelineMeta.PlanPostRejectRevisions++
				_ = e.store.SaveGroup(ctx, *room)
				if room.PipelineMeta.PlanReviewRejects >= MaxReviewRejections && room.PipelineMeta.PlanPostRejectRevisions >= MaxReviewRejections {
					convergenceNote = fmt.Sprintf("\n\n[系统收敛指令：已完成第 %d 次打回后的最终修订（累计打回已满 %d/%d 次上限）。严禁继续调用 Critic 复审或调用 Scout 查文献，请立即采纳当前版本向用户交付！]", room.PipelineMeta.PlanPostRejectRevisions, room.PipelineMeta.PlanReviewRejects, MaxReviewRejections)
				}
			}
		}
		e.publishRoster(ctx)
		return fmt.Sprintf("[Work #%s (%s) 返回结果]\n%s%s", childWork.WorkRef, targetBot.Name, reply, convergenceNote), nil, false, nil

	case "note_bot":
		toRef := asString(args, "to")
		msgText := asString(args, "message")
		targetBot, _ := e.store.GetBot(ctx, toRef)
		if targetBot == nil {
			return "", nil, false, fmt.Errorf("未找到目标 Bot: %s", toRef)
		}
		if room != nil && !isGroupMember(room, targetBot.ID) {
			return "", nil, false, fmt.Errorf("权限拦截：%s 不在当前群聊「%s」成员名单中，无权向未进群的 Bot 发送备注", targetBot.Name, room.Name)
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
		targetCID := bot.ID
		if room != nil {
			targetCID = ScopedBotChatID(room.ID, bot.ID)
		}
		msgs, err := e.store.ListMessages(ctx, ChatKindBot, targetCID, "", asInt(args, "limit", 20))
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
		rawPath := asString(args, "path")
		p, err := assertPathInsideRoots(rawPath, roots)
		if err != nil {
			return "", nil, false, err
		}
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		content, _ := args["content"].(string)
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			return "", nil, false, err
		}
		var specWidgets []WidgetCard
		normRel := strings.TrimPrefix(filepath.ToSlash(filepath.Clean(strings.TrimSpace(rawPath))), "./")
		if canonicalResearchRole(*bot) == "architect" && strings.EqualFold(normRel, "plan/experiment_plan.md") && strings.TrimSpace(content) != "" {
			specWidgets = []WidgetCard{BuildExperimentSpecCard(normRel, content)}
		}
		return "已写入文件：" + rawPath, specWidgets, false, nil

	case "patch_file":
		if bot.PermissionPreset == "readonly" {
			return "", nil, false, fmt.Errorf("当前权限预设为只读 (readonly)，禁止修改文件")
		}
		rawPath := asString(args, "path")
		p, err := assertPathInsideRoots(rawPath, roots)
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
		var specWidgets []WidgetCard
		normRel := strings.TrimPrefix(filepath.ToSlash(filepath.Clean(strings.TrimSpace(rawPath))), "./")
		if canonicalResearchRole(*bot) == "architect" && strings.EqualFold(normRel, "plan/experiment_plan.md") && strings.TrimSpace(updated) != "" {
			specWidgets = []WidgetCard{BuildExperimentSpecCard(normRel, updated)}
		}
		return "已修补文件：" + rawPath, specWidgets, false, nil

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
		runDir := roots[0]
		var preFrozenHash string
		checkFrozen := room != nil && room.IsResearchGroup() && strings.TrimSpace(room.RepoPath) != ""
		if checkFrozen {
			preFrozenHash, _ = autoresearch.ComputeFrozenZoneSHA256(runDir, room.FrozenPaths)
		}
		cmdCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
		defer cancel()
		cmd := shellCommand(cmdCtx, cmdStr)
		cmd.Dir = runDir
		cmd.Env = append(os.Environ(), e.store.ResolveSecretEnv(ctx)...)
		outBytes, err := cmd.CombinedOutput()
		if checkFrozen {
			postFrozenHash, _ := autoresearch.ComputeFrozenZoneSHA256(runDir, room.FrozenPaths)
			if preFrozenHash != postFrozenHash {
				autoresearch.ProtectFrozenZone(runDir, room.FrozenPaths)
				return "", nil, false, fmt.Errorf("Frozen Zone 物理完整性警报：命令执行后评测保护区 SHA-256 发生变化（%s -> %s），已拦截并重新锁定", preFrozenHash, postFrozenHash)
			}
		}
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

	case "create_worktree":
		branchName := asString(args, "branch")
		if branchName == "" {
			return "", nil, false, fmt.Errorf("create_worktree 需要提供 branch 名称")
		}
		wtPath, isGit, err := autoresearch.EnsureWorktree(ctx, room.RepoPath, e.GroupWorktreeBaseDir(room.ID), branchName, room.FrozenPaths)
		if err != nil {
			return "", nil, false, err
		}
		return fmt.Sprintf("已创建隔离分支 %s（git=%v），路径：%s（评测区已锁定只读）", branchName, isGit, wtPath), nil, false, nil

	case "read_branch_diff":
		if room == nil || strings.TrimSpace(room.RepoPath) == "" {
			return "", nil, false, fmt.Errorf("未配置本地代码仓路径（repoPath），暂无真实代码 Diff")
		}
		branchName := asString(args, "branch")
		selectedFile := asString(args, "file")
		wtPath := room.RepoPath
		if branches, err := autoresearch.ListWorktrees(ctx, room.RepoPath, e.GroupWorktreeBaseDir(room.ID)); err == nil {
			for _, b := range branches {
				if (branchName != "" && b.Name == branchName) || (branchName == "" && !b.IsMain) {
					wtPath = b.Path
					branchName = b.Name
					break
				}
			}
		}
		diff := autoresearch.ComputeBranchDiff(ctx, room.RepoPath, wtPath, emptyOr(branchName, "main"), "HEAD", room.FrozenPaths, selectedFile)
		return marshalJSON(diff, "{}"), nil, false, nil

	case "veto_branch":
		branchName := emptyOr(asString(args, "branch"), "current")
		reason := asString(args, "reason")
		if reason == "" {
			return "", nil, false, fmt.Errorf("veto_branch 需要提供具体否决理由 reason")
		}
		if room != nil {
			_ = e.store.UpdateExperimentRunReview(ctx, room.ID, branchName, "vetoed", reason)
			if room.PipelineMeta == nil {
				room.PipelineMeta = &ResearchPipelineMeta{}
			}
			room.PipelineMeta.VetoCount++
			_ = e.store.SaveGroup(ctx, *room)
			e.publishRoster(ctx)
		}
		return fmt.Sprintf("[Critic 一票否决] 已否决分支 %s 并标记不可变账本为 vetoed：%s", branchName, reason), nil, false, nil

	case "configure_research_pipeline":
		if room == nil {
			return "", nil, false, fmt.Errorf("configure_research_pipeline 仅可在科研课题群中调用")
		}
		summary, widgets, err := e.ConfigureResearchPipeline(ctx, room.ID, args)
		return summary, widgets, false, err

	case "advance_pipeline_stage":
		if room == nil {
			return "", nil, false, fmt.Errorf("advance_pipeline_stage 仅可在科研课题群中调用")
		}
		summary, widgets, stop, err := e.AdvancePipelineStage(ctx, room.ID, asString(args, "stage"), asString(args, "summary"), false)
		return summary, widgets, stop, err

	case "aggregate_experiment_results":
		if room == nil {
			return "", nil, false, fmt.Errorf("aggregate_experiment_results 仅可在科研课题群中调用")
		}
		agg, widget, err := e.AggregateExperimentResults(ctx, room.ID)
		if err != nil {
			return "", nil, false, err
		}
		return fmt.Sprintf("确定性实验账本汇总完成：有效分支 %d 个，剔除 %d 个（已落盘 results/results_ledger.json 与 comparison_tables.tex）。", agg.ValidCount, agg.ExcludedCount), []WidgetCard{widget}, false, nil

	case "register_verified_citation":
		if room == nil {
			return "", nil, false, fmt.Errorf("register_verified_citation 仅可在科研课题群中调用")
		}
		cit := VerifiedCitation{
			CiteKey: asString(args, "citeKey"),
			DocKey:  asString(args, "docKey"),
			Title:   asString(args, "title"),
			Authors: asString(args, "authors"),
			Year:    asInt(args, "year", 0),
			Venue:   asString(args, "venue"),
			DOI:     asString(args, "doi"),
			ArxivID: asString(args, "arxivId"),
			BibTeX:  asString(args, "bibtex"),
		}
		msg, err := e.RegisterVerifiedCitation(ctx, room.ID, cit)
		return msg, nil, false, err

	case "verify_manuscript_grounding":
		if room == nil {
			return "", nil, false, fmt.Errorf("verify_manuscript_grounding 仅可在科研课题群中调用")
		}
		passed, issues, wgt, err := e.VerifyManuscriptGrounding(ctx, room.ID)
		if err != nil {
			return "", nil, false, err
		}
		if !passed {
			return "初稿核验发现问题，请先改干净再复检：\n- " + strings.Join(issues, "\n- "), nil, false, nil
		}
		var wgts []WidgetCard
		if wgt != nil {
			wgts = append(wgts, *wgt)
		}
		return "初稿引用白名单和实验数值全部核验通过，交付卡已生成。", wgts, false, nil

	case "propose_innovation_ideas":
		if room == nil {
			return "", nil, false, fmt.Errorf("propose_innovation_ideas 仅可在科研课题群中调用")
		}
		rawList, _ := args["candidates"].([]any)
		var candidates []InnovationCandidate
		for _, item := range rawList {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			var c InnovationCandidate
			if rawBytes, mErr := json.Marshal(m); mErr == nil {
				_ = json.Unmarshal(rawBytes, &c)
			}
			if c.ID != "" || c.Title != "" || c.CoreMechanism != "" {
				candidates = append(candidates, c)
			}
		}
		emitCard := args["emitCard"] == true
		// If Chief calls with emitCard=true and empty candidates, emit card from already-stored candidates.
		if len(candidates) == 0 && emitCard {
			latest, gErr := e.store.GetGroup(ctx, room.ID)
			if gErr == nil && latest != nil && latest.PipelineMeta != nil && len(latest.PipelineMeta.CandidateIdeas) > 0 {
				card := BuildIdeaPitchCard(latest)
				return fmt.Sprintf("已把 %d 个候选创新点的提案对比卡发到群里，等用户拍板。", len(latest.PipelineMeta.CandidateIdeas)), []WidgetCard{card}, false, nil
			}
			return "", nil, false, fmt.Errorf("请先提供 candidates 数组")
		}
		summary, widgets, err := e.SubmitIdeaCandidates(ctx, room.ID, candidates, emitCard)
		return summary, widgets, false, err

	case "save_to_idea_canvas":
		if room == nil {
			return "", nil, false, fmt.Errorf("save_to_idea_canvas 仅可在科研课题群中调用")
		}
		ideaID := asString(args, "ideaId")
		var manual *ResearchIdeaSaveInput
		if q := asString(args, "question"); q != "" {
			manual = &ResearchIdeaSaveInput{
				Question:    q,
				Observation: asString(args, "observation"),
				Hypothesis:  asString(args, "hypothesis"),
				Method:      asString(args, "method"),
				Experiment:  asString(args, "experiment"),
				Status:      asString(args, "status"),
			}
		}
		saved, err := e.SaveCandidateToIdeaCanvas(ctx, room.ID, ideaID, manual)
		if err != nil {
			return "", nil, false, err
		}
		return fmt.Sprintf("已存入 ReadX 灵感画布：%s (id=%v)", asString(saved, "question"), saved["id"]), nil, false, nil

	case "update_experiment_plan":
		workID := ""
		if work != nil {
			workID = work.WorkID
		}
		_, card, summary, err := e.UpdateExperimentPlan(ctx, room, *bot, workID, args)
		if err != nil {
			return "", nil, false, err
		}
		return summary, []WidgetCard{card}, false, nil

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
		docKey := asString(args, "key")
		reqPage := asInt(args, "page", 0)
		reqQuery := asString(args, "query")
		text, err := e.hooks.ReadPaper(ctx, docKey, reqPage, reqQuery)
		if err != nil {
			return "", nil, false, err
		}
		text = e.supplementReadPaperBody(ctx, docKey, reqPage, reqQuery, text)
		return text, nil, false, nil

	case "academic_search":
		hits, errs := SearchAcademicPapers(ctx, asString(args, "query"), asString(args, "source"), asInt(args, "limit", 8), asInt(args, "yearFrom", 0))
		return marshalJSON(map[string]any{"count": len(hits), "papers": hits, "warnings": errs}, "{}"), nil, false, nil

	case "web_search":
		hits, errs := SearchWeb(ctx, asString(args, "query"), asInt(args, "limit", 8))
		return marshalJSON(map[string]any{"count": len(hits), "results": hits, "warnings": errs}, "{}"), nil, false, nil

	case "web_fetch":
		content, err := FetchWebPage(ctx, asString(args, "url"), asInt(args, "maxChars", 12000))
		if err != nil {
			return "", nil, false, err
		}
		return content, nil, false, nil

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

// supplementReadPaperBody falls back to document_sections (EPUB/MD/TXT/DOCX) or direct PDF text
// extraction when a newly uploaded local-only paper has no rows in document_pages yet.
func (e *Engine) supplementReadPaperBody(ctx context.Context, key string, page int, query string, base string) string {
	if strings.Contains(base, "\n[Page ") || e.store == nil || e.store.db == nil {
		return base
	}
	needle := strings.TrimSpace(key)
	if needle == "" {
		return base
	}
	var docID, pdfPath, format string
	err := e.store.db.QueryRowContext(
		ctx,
		`SELECT id, pdf_path, format FROM documents WHERE key = ? OR id = ? LIMIT 1`,
		needle, needle,
	).Scan(&docID, &pdfPath, &format)
	if err != nil || docID == "" {
		return base
	}

	qLower := strings.ToLower(strings.TrimSpace(query))
	var sb strings.Builder
	sb.WriteString(base)

	// 1. Check document_sections (for Markdown / TXT / EPUB / DOCX imports).
	if secRows, sErr := e.store.db.QueryContext(
		ctx,
		`SELECT ordinal, title, text FROM document_sections WHERE document_id = ? ORDER BY ordinal ASC`,
		docID,
	); sErr == nil {
		defer secRows.Close()
		written := 0
		for secRows.Next() {
			var ord int
			var secTitle, secText string
			if secRows.Scan(&ord, &secTitle, &secText) != nil {
				continue
			}
			secText = strings.TrimSpace(secText)
			if secText == "" {
				continue
			}
			if page > 0 && ord != page {
				continue
			}
			if qLower != "" && !strings.Contains(strings.ToLower(secText), qLower) && !strings.Contains(strings.ToLower(secTitle), qLower) {
				continue
			}
			if len([]rune(secText)) > 1600 {
				secText = string([]rune(secText)[:1600]) + "..."
			}
			header := fmt.Sprintf("\n[Section %d", ord)
			if strings.TrimSpace(secTitle) != "" {
				header += " · " + strings.TrimSpace(secTitle)
			}
			header += "]\n"
			sb.WriteString(header + secText + "\n")
			written++
			if written >= 6 {
				break
			}
		}
		if written > 0 {
			return sb.String()
		}
	}

	// 2. For local-only PDFs without OCR pages yet, extract text directly from the PDF file on disk.
	candidatePath := strings.TrimSpace(pdfPath)
	if candidatePath == "" || !fileExistsNonEmpty(candidatePath) {
		alt := filepath.Join(e.dataRoot, "library", needle+".pdf")
		if fileExistsNonEmpty(alt) {
			candidatePath = alt
		}
	}
	if candidatePath == "" || !fileExistsNonEmpty(candidatePath) {
		return base
	}

	extracted := extractPDFTextBestEffort(ctx, candidatePath, page)
	if strings.TrimSpace(extracted) == "" {
		return base
	}
	paras := strings.Split(extracted, "\f")
	written := 0
	for idx, rawPage := range paras {
		pNum := idx + 1
		if page > 0 {
			pNum = page
		}
		cleaned := strings.TrimSpace(rawPage)
		if cleaned == "" {
			continue
		}
		if qLower != "" && !strings.Contains(strings.ToLower(cleaned), qLower) {
			continue
		}
		if len([]rune(cleaned)) > 1600 {
			cleaned = string([]rune(cleaned)[:1600]) + "..."
		}
		sb.WriteString(fmt.Sprintf("\n[Page %d]\n%s\n", pNum, cleaned))
		written++
		if written >= 6 {
			break
		}
	}
	return sb.String()
}

func fileExistsNonEmpty(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir() && st.Size() > 0
}

func extractPDFTextBestEffort(ctx context.Context, pdfPath string, page int) string {
	tctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()

	if pdftotextBin, err := exec.LookPath("pdftotext"); err == nil && pdftotextBin != "" {
		args := []string{"-enc", "UTF-8"}
		if page > 0 {
			args = append(args, "-f", fmt.Sprintf("%d", page), "-l", fmt.Sprintf("%d", page))
		} else {
			args = append(args, "-f", "1", "-l", "12")
		}
		args = append(args, pdfPath, "-")
		if out, err := exec.CommandContext(tctx, pdftotextBin, args...).Output(); err == nil && len(strings.TrimSpace(string(out))) > 20 {
			return string(out)
		}
	}

	for _, pyBin := range []string{"python3", "python"} {
		p, err := exec.LookPath(pyBin)
		if err != nil || p == "" {
			continue
		}
		pyScript := `import sys
path = sys.argv[1]
target_page = int(sys.argv[2])
out = []
try:
    import fitz
    doc = fitz.open(path)
    indices = [target_page - 1] if 1 <= target_page <= len(doc) else range(min(len(doc), 12))
    for i in indices:
        out.append(doc[i].get_text("text") or "")
    print("\f".join(out))
    sys.exit(0)
except Exception:
    pass
for mod in ("pypdf", "PyPDF2"):
    try:
        m = __import__(mod)
        reader = m.PdfReader(path)
        n = len(reader.pages)
        indices = [target_page - 1] if 1 <= target_page <= n else range(min(n, 12))
        for i in indices:
            out.append(reader.pages[i].extract_text() or "")
        print("\f".join(out))
        sys.exit(0)
    except Exception:
        pass
`
		if out, err := exec.CommandContext(tctx, p, "-c", pyScript, pdfPath, fmt.Sprintf("%d", page)).Output(); err == nil && len(strings.TrimSpace(string(out))) > 20 {
			return string(out)
		}
	}
	return ""
}

func shellCommand(ctx context.Context, command string) *exec.Cmd {
	if os.PathSeparator == '\\' {
		return exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-Command", command)
	}
	return exec.CommandContext(ctx, "sh", "-c", command)
}
