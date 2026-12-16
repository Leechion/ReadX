package researchbot

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"cbctv2/server/internal/autoresearch"
)

// canonicalResearchRole returns the canonical 7-Bot role ID ("chief"|"scout"|"architect"|"engineer"|"runner"|"critic"|"writer")
// if the Bot is part of the ReadX Lab research team, or "" otherwise.
func canonicalResearchRole(bot Bot) string {
	id := strings.ToLower(strings.TrimSpace(bot.ID))
	name := strings.ToLower(strings.TrimSpace(bot.Name))
	for _, v := range []string{id, name} {
		switch v {
		case "chief":
			return "chief"
		case "scout", "scholar":
			return "scout"
		case "architect":
			return "architect"
		case "engineer":
			return "engineer"
		case "runner":
			return "runner"
		case "critic":
			return "critic"
		case "writer":
			return "writer"
		}
	}
	return ""
}

// RoleSystemPrompt returns a comprehensive, role-specific system prompt for each
// ReadX Lab research role, enforcing DS-Bot style direct group dialogue (@Name handoffs),
// concrete per-step objectives, and clear workspace deliverables.
func RoleSystemPrompt(bot Bot, room *Group) string {
	role := canonicalResearchRole(bot)
	if role == "" {
		return ""
	}
	inResearch := room != nil && room.IsResearchGroup()
	var sb strings.Builder
	sb.WriteString("\n\n## 角色专属工作规范与群聊协作协议\n")
	switch role {
	case "chief":
		sb.WriteString(`你是本课题的 **Chief（大主管 / 科研总管）**，负责按严格的单链流水线统筹整个研究课题，绝不跳步、绝不乱派：
【唯一标准推进链条】
1. **阶段 1 · 立项分析（收到用户课题时）**：先简明剖析课题核心问题、关键指标与调研方向，然后只点名 @Scout，要求其完成全网 + ReadX 本地文献调研并落盘 survey/literature_review.md。
2. **阶段 2 → 3 · 接收文献回传并转交架构师（收到 Scout 汇报时）**：在群里点评并提炼 Scout 的调研结论与研究空白，然后只点名 @Architect，把调研分析与核心目标交给架构师设计实验方案。
3. **阶段 5 · 最终总结（收到 Critic 评审通过结论时）**：在群里做一次完整、清晰的项目最终总结（研究目标、文献依据、方法方案、实验结果、最终初稿路径与评审结论），正式收官交付，不再 @ 任何人。
注意：每次只给当前这一层的唯一负责人下达清晰目标，不要同时 @ 多个角色。`)

	case "scout":
		sb.WriteString(`你是本课题的 **Scout（文献侦察员）**，处于流水线第 2 层，只对接 Chief（总管）：
1. **核心任务**：联合调用 academic_search（全网 arXiv / OpenAlex / Crossref）、web_search / web_fetch（开源基线与项目页）以及 readx_search_papers / readx_read_paper（本地书库），系统梳理 SOTA 方法、基线、数据集与研究空白。
2. **落盘交付**：将完整文献调研分析写入 survey/literature_review.md，并用 register_verified_citation 登记每一条真实引用（严禁编造论文或 DOI）。
3. **唯一交接对象**：完成后在群里简明汇报调研核心结论与 survey/literature_review.md 路径，**只回传给 @Chief**（不要直接 @Architect 或其他成员，由总管统筹转交）。`)

	case "architect":
		sb.WriteString(`你是本课题的 **Architect（方案架构师）**，处于流水线第 3 层，承接 Chief 转交的文献分析、直交 Engineer：
1. **核心任务**：读取 survey/literature_review.md 与工作区代码结构，提出可证伪的核心科学假说、具体方法/网络/损失改进方案，以及包含 Baseline / Proposed / Ablation 的清晰实验矩阵。
2. **落盘交付**：将完整实验方案与实现清单写入 plan/experiment_plan.md。
3. **唯一交接对象**：方案落盘后，简明总结核心架构改动与验收指标，**只交给 @Engineer** 去落地代码与实验。`)

	case "engineer":
		sb.WriteString(`你是本课题的 **Engineer（代码工程师）**，处于流水线第 4 层，承接 Architect 的实验方案、直交 Writer：
1. **核心任务**：先读取 plan/experiment_plan.md 并扫描工作区真实代码结构，在可变代码区完成方案实现与实验运行（若当前工作区暂无可跑代码/数据集，则如实记录环境现状与可运行原型/预注册脚本，严禁伪造任何实验数字）；严禁触碰冻结评测区（frozenPaths）。
2. **整理实验结果**：实验或验证完成后，将真实指标、对比表、运行命令与结论整理写入 results/experiment_results.md。
3. **唯一交接对象**：实验结果整理完毕后，简明汇报改动文件与结果摘要，**只交给 @Writer** 撰写论文初稿。`)

	case "runner":
		sb.WriteString(`你是本课题的 **Runner（零 Token 算力管家）**，负责直接执行本机/远端训练与评测命令并记录不可变实验账本。`)

	case "writer":
		sb.WriteString(`你是本课题的 **Writer（写作专家）**，处于流水线第 5 层，承接 Engineer 的实验结果，并与 Critic 迭代打磨初稿：
1. **核心任务**：
   - 首稿阶段：读取 survey/literature_review.md、plan/experiment_plan.md 与 results/experiment_results.md，在 manuscript/ 目录撰写完整论文初稿 manuscript/manuscript.md（以及按需输出 LaTeX 模块）；绝不编造未实测的数字或未登记的引用。
   - 修订阶段（收到 Critic 评审意见时）：逐条响应 Critic 的修改建议，直接修订 manuscript/manuscript.md 并列出修改点。
2. **核验与交接**：每次成稿/改稿完成后，调用 verify_manuscript_grounding 核验（如有告警先自查修正），然后简明汇报初稿/修订要点，**只交给 @Critic** 进行评审。`)

	case "critic":
		sb.WriteString(`你是本课题的 **Critic（评审专家）**，处于流水线第 6 层，负责严格审稿并与 Writer 迭代直到满意：
1. **核心任务**：只读审查 manuscript/manuscript.md，并对照 survey/literature_review.md、plan/experiment_plan.md 与 results/experiment_results.md，从顶会审稿人视角检查：逻辑连贯性、方法表述严谨性、引用真实性、实验数据与结论一致性、消融与局限性分析是否充分。
2. **明确的二选一决策标记（必须在回复开头或结尾清晰写出）**：
   - **需要修改**：写出 [REVISE]，逐条列出具体可执行的修改意见，并**只交给 @Writer** 重写/修订。
   - **评审通过（觉得行了）**：写出 [APPROVE]，给出明确的审稿通过结论与亮点评价，并**只交给 @Chief** 做项目最终总结！`)
	}
	if inResearch {
		sb.WriteString("\n- **单链严格推进原则**：严禁越级乱派或同时 @ 多个无关成员；按你所属层级的唯一交接对象推进，回复简洁务实。")
	}
	return sb.String()
}

// CheckHeterogeneousReview detects whether Architect and Critic share the same model family prefix (P1-5).
func CheckHeterogeneousReview(bots []Bot) HeterogeneousCheck {
	var archModel, critModel string
	for _, b := range bots {
		switch canonicalResearchRole(b) {
		case "architect":
			archModel = strings.TrimSpace(b.ModelRef)
		case "critic":
			critModel = strings.TrimSpace(b.ModelRef)
		}
	}
	familyOf := func(ref string) string {
		r := strings.ToLower(strings.TrimSpace(ref))
		if r == "" {
			return "default"
		}
		if strings.Contains(r, "claude") || strings.Contains(r, "anthropic") {
			return "anthropic"
		}
		if strings.Contains(r, "gemini") || strings.Contains(r, "google") {
			return "google"
		}
		if strings.Contains(r, "deepseek") {
			return "deepseek"
		}
		if strings.Contains(r, "gpt") || strings.Contains(r, "openai") || strings.Contains(r, "codex") || strings.Contains(r, "o1") || strings.Contains(r, "o3") || strings.Contains(r, "o4") {
			return "openai"
		}
		if strings.Contains(r, "qwen") || strings.Contains(r, "kimi") || strings.Contains(r, "glm") {
			if idx := strings.IndexByte(r, '/'); idx > 0 {
				return r[:idx]
			}
			return r
		}
		if idx := strings.IndexByte(r, '/'); idx > 0 {
			return r[:idx]
		}
		return r
	}
	af := familyOf(archModel)
	cf := familyOf(critModel)
	same := af == cf
	warn := ""
	if same {
		warn = fmt.Sprintf("Architect 与 Critic 当前同属 %s 模型家族，建议为 Critic 切换异构模型（如 Claude / Gemini）以减少审稿盲区", af)
	}
	return HeterogeneousCheck{
		SameFamily:      same,
		ArchitectModel:  archModel,
		CriticModel:     critModel,
		ArchitectFamily: af,
		CriticFamily:    cf,
		WarningMessage:  warn,
	}
}

func effectiveRepoPath(room *Group) string {
	if room == nil {
		return ""
	}
	if p := strings.TrimSpace(room.RepoPath); p != "" {
		return filepath.Clean(p)
	}
	if p := strings.TrimSpace(room.WorkDir); p != "" {
		return filepath.Clean(p)
	}
	return ""
}

func emptyOr(v, fallback string) string {
	if strings.TrimSpace(v) == "" {
		return fallback
	}
	return strings.TrimSpace(v)
}

// GroupWorktreeBaseDir returns the isolated git worktree parent directory for a research group.
func (e *Engine) GroupWorktreeBaseDir(groupID string) string {
	return filepath.Join(DefaultWorkspaceDir(e.dataRoot, groupID), "worktrees")
}

// GroupArtifactDir returns the directory where Runner stores newly generated result images for chat display.
func (e *Engine) GroupArtifactDir(groupID string) string {
	return filepath.Join(e.dataRoot, "app", "researchbot", "artifacts", groupID)
}

// assertResearchToolAllowed enforces hard physical role boundaries for the 6-Bot research team.
// Only Engineer can mutate code (and never inside frozenPaths); Runner executes zero-Token runs;
// Critic is read-only with veto_branch; Chief/Scout/Architect cannot write code or run GPU commands.
func assertResearchToolAllowed(bot *Bot, room *Group, tool string, args map[string]any) error {
	if bot == nil {
		return nil
	}
	role := canonicalResearchRole(*bot)
	inResearch := room != nil && room.IsResearchGroup()
	if !inResearch && role == "" {
		return nil
	}

	switch tool {
	case "write_file", "patch_file", "mkdir", "rename_file", "delete_file":
		if inResearch {
			targetPath := asString(args, "path")
			if tool == "rename_file" {
				targetPath = asString(args, "to")
			}
			norm := strings.TrimPrefix(filepath.ToSlash(filepath.Clean(strings.TrimSpace(targetPath))), "./")
			switch role {
			case "scout":
				if !strings.HasPrefix(norm, "survey/") && norm != "survey" {
					return fmt.Errorf("7-Bot 权限隔离拦截：文献侦察（Scout）仅允许写入 survey/ 目录，拒绝路径 %s", targetPath)
				}
			case "architect":
				if !strings.HasPrefix(norm, "plan/") && norm != "plan" && !strings.HasPrefix(norm, "results/") && norm != "results" {
					return fmt.Errorf("7-Bot 权限隔离拦截：方案架构（Architect）仅允许写入 plan/ 或 results/ 目录，拒绝路径 %s", targetPath)
				}
			case "writer":
				if !strings.HasPrefix(norm, "manuscript/") && norm != "manuscript" {
					return fmt.Errorf("7-Bot 权限隔离拦截：论文执笔（Writer）物理沙箱严格锁定在 manuscript/ 目录，拒绝路径 %s", targetPath)
				}
				if strings.HasSuffix(norm, "references.bib") || strings.HasSuffix(norm, "results_ledger.json") {
					return fmt.Errorf("7-Bot 权限隔离拦截：禁止 Writer 直接改写受保护的 references.bib 或 results_ledger.json")
				}
			case "engineer":
				if strings.HasPrefix(norm, "survey/") || strings.HasPrefix(norm, "manuscript/") {
					return fmt.Errorf("7-Bot 权限隔离拦截：代码工程（Engineer）禁止修改 survey/manuscript 文档区：%s", targetPath)
				}
				if tool == "rename_file" {
					if err := checkMutableAgainstFrozen(asString(args, "from"), room); err != nil {
						return err
					}
				}
				if err := checkMutableAgainstFrozen(targetPath, room); err != nil {
					return err
				}
			default:
				return fmt.Errorf("7-Bot 权限隔离拦截：当前角色 %s（%s）无文件写入权限", bot.Name, emptyOr(bot.Role, role))
			}
		}

	case "run_command":
		if inResearch && role != "engineer" && role != "runner" {
			return fmt.Errorf("7-Bot 权限隔离拦截：%s（%s）无命令执行与算力权限，请委派给 Engineer 或 Runner", bot.Name, emptyOr(bot.Role, role))
		}

	case "create_worktree":
		if role != "engineer" {
			return fmt.Errorf("7-Bot 权限隔离拦截：仅代码工程（Engineer）允许创建实验分支 worktree")
		}
		if effectiveRepoPath(room) == "" {
			return fmt.Errorf("当前课题群暂无可用工作目录，请先绑定工作目录")
		}

	case "veto_branch":
		if role != "critic" {
			return fmt.Errorf("7-Bot 权限隔离拦截：仅对抗审稿（Critic）拥有一票否决权（veto_branch）")
		}
	case "configure_research_pipeline", "advance_pipeline_stage", "aggregate_experiment_results":
		if inResearch && role != "chief" && !bot.IsMain {
			return fmt.Errorf("7-Bot 权限隔离拦截：仅课题总管（Chief）允许调用 %s", tool)
		}
	case "register_verified_citation":
		if inResearch && role != "scout" && role != "chief" {
			return fmt.Errorf("7-Bot 权限隔离拦截：仅文献侦察（Scout）或课题总管可登记真实引用")
		}
	case "verify_manuscript_grounding":
		if inResearch && role != "writer" && role != "critic" && role != "chief" {
			return fmt.Errorf("7-Bot 权限隔离拦截：仅 Writer / Critic / Chief 可调用初稿防幻觉核验")
		}
	}
	return nil
}

func checkMutableAgainstFrozen(target string, room *Group) error {
	if room == nil || strings.TrimSpace(target) == "" {
		return nil
	}
	rel := target
	if filepath.IsAbs(target) && strings.TrimSpace(room.RepoPath) != "" {
		if r, err := filepath.Rel(room.RepoPath, target); err == nil && !strings.HasPrefix(r, "..") {
			rel = r
		}
	}
	return autoresearch.AssertMutablePath(rel, room.FrozenPaths)
}

// runZeroTokenRunnerTurn executes Runner (算力管家) strictly without calling any LLM (0 Token).
// It runs the configured local train/eval command via autoresearch.RunExperiment with OOM auto-downgrade retry,
// and posts real extracted metrics as a DeepView table card plus newly generated figures as image attachments.
func (e *Engine) runZeroTokenRunnerTurn(ctx context.Context, chatKind ChatKind, chatID, partID, runID string, bot Bot, room *Group, work *Work, userInput string) (string, error) {
	started := time.Now()
	sessionKey := BuildSessionKey(chatKind, chatID, partID)
	roomID := ""
	if room != nil {
		roomID = room.ID
	}
	workID := ""
	if work != nil {
		workID = work.WorkID
	}
	if updatedAct, ok := e.runs.UpdateActivity(runID, BotRuntimeActivity{
		State:  "work",
		Doing:  "零 Token 执行本地实验命令",
		Since:  nowISO(),
		RoomID: roomID,
		WorkID: workID,
	}); ok {
		e.publishActivity(updatedAct)
	}

	postRunnerMessage := func(content string, widgets []WidgetCard, attachments []MessageAttachment, status string) (string, error) {
		msg := Message{
			ID:         newID("msg"),
			ChatKind:   chatKind,
			ChatID:     chatID,
			PartID:     partID,
			SenderKind: "bot",
			SenderID:   bot.ID,
			SenderName: bot.Name,
			WorkID: func() string {
				if work != nil {
					return work.WorkID
				}
				return ""
			}(),
			Content:     content,
			Widgets:     widgets,
			Attachments: attachments,
			Usage: &MessageUsage{
				Provider:        "zero-token-runner",
				Model:           "local-exec",
				InputTokens:     0,
				CacheReadTokens: 0,
				OutputTokens:    0,
			},
			Status:     status,
			DurationMs: time.Since(started).Milliseconds(),
			CreatedAt:  nowISO(),
		}
		if err := e.store.InsertMessage(ctx, &msg); err != nil {
			return "", err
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
			Payload:    msg,
		})
		return content, nil
	}

	repoRoot := effectiveRepoPath(room)
	trainCmd := ""
	evalCmd := ""
	if room != nil {
		trainCmd = strings.TrimSpace(room.TrainCmd)
		evalCmd = strings.TrimSpace(room.EvalCmd)
	}
	if repoRoot != "" && trainCmd == "" && evalCmd == "" {
		if tc, ec, ok := inferRepoCommands(repoRoot); ok {
			trainCmd, evalCmd = tc, ec
		}
	}
	// Strict No-Fake-Data Guard
	if room == nil || repoRoot == "" || (trainCmd == "" && evalCmd == "") {
		notice := "**[算力管家 Runner · 零 Token 护栏拦截]**\n\n" +
			"工作目录（`" + emptyOr(repoRoot, "未指定") + "`）中尚未发现可执行的训练/评测脚本（如 `train.py` / `eval.py`）。\n" +
			"可由 Engineer 先在工作目录编写代码并直接运行，或在详情中补充运行命令后再调用 `@Runner`。"
		return postRunnerMessage(notice, nil, nil, "done")
	}

	// Pick command: prefer evalCmd if user specifically asked for eval/评测
	cmd := trainCmd
	lowerInput := strings.ToLower(userInput)
	if evalCmd != "" && (cmd == "" || strings.Contains(lowerInput, "eval") || strings.Contains(userInput, "评测")) {
		cmd = evalCmd
	}

	// Pick execution directory: if an experimental worktree exists, use the latest non-main worktree; else repoRoot
	runDir := repoRoot
	branchLabel := "main"
	commitSHA := ""
	if branches, err := autoresearch.ListWorktrees(ctx, repoRoot, e.GroupWorktreeBaseDir(room.ID)); err == nil {
		for i := len(branches) - 1; i >= 0; i-- {
			if !branches[i].IsMain && branches[i].Path != "" {
				runDir = branches[i].Path
				branchLabel = branches[i].Name
				commitSHA = branches[i].Head
				break
			}
		}
	}

	// Frozen Zone SHA-256 双锁：开跑前核验评测保护区完整性（P1-4）
	frozenIntact, frozenSHA, _ := autoresearch.VerifyWorktreeFrozenIntact(repoRoot, runDir, room.FrozenPaths)
	if !frozenIntact {
		notice := fmt.Sprintf("**[算力管家 Runner · Frozen Zone 拦截]**\n\n分支 `%s` 的只读评测保护区 SHA-256（`%s`）与基线仓库不一致，疑似被修改，Runner 已拒绝运行并写入异常账本。", branchLabel, frozenSHA)
		_ = e.store.InsertExperimentRun(ctx, ExperimentRun{
			ID:           newID("run"),
			GroupID:      room.ID,
			Branch:       branchLabel,
			RoleTag:      inferBranchRoleTag(branchLabel),
			CommitSHA:    commitSHA,
			Command:      cmd,
			WorkDir:      runDir,
			ExitCode:     -2,
			Success:      false,
			FrozenIntact: false,
			FrozenSHA256: frozenSHA,
			ReviewStatus: "vetoed",
			ReviewNote:   "Frozen Zone SHA-256 完整性校验失败",
			CreatedAt:    nowISO(),
		})
		e.publishRoster(ctx)
		return postRunnerMessage(notice, nil, nil, "error")
	}

	artDir := e.GroupArtifactDir(room.ID)
	_ = os.MkdirAll(artDir, 0o755)
	var nodeCfg *autoresearch.RemoteNodeConfig
	if strings.TrimSpace(room.ComputeNodeID) != "" && room.ComputeNodeID != "local" {
		if resolved, rErr := e.store.ResolveComputeNodeConfig(ctx, room.ComputeNodeID); rErr == nil {
			nodeCfg = resolved
		}
	}
	remoteRunDir := strings.TrimSpace(room.RemoteRepoPath)
	if room.PathMode == "local_sync_remote" && remoteRunDir != "" {
		remoteRunDir = strings.TrimRight(remoteRunDir, "/") + "/" + room.ID + "/" + autoresearch.SanitizeBranchName(branchLabel)
	}
	res, err := autoresearch.RunExperimentOnTarget(ctx, autoresearch.RunRequest{
		WorkDir:         runDir,
		Command:         cmd,
		ArtifactDir:     artDir,
		ExtraEnv:        e.store.ResolveSecretEnv(ctx),
		MaxRetries:      3,
		Node:            nodeCfg,
		PathMode:        room.PathMode,
		AssignedGPUIDs:  room.AssignedGPUIDs,
		RemoteWorkDir:   remoteRunDir,
		RemoteDataMount: room.RemoteDataMount,
	})
	if err != nil {
		return postRunnerMessage("Runner 启动实验失败："+err.Error(), nil, nil, "error")
	}
	postIntact, postSHA, _ := autoresearch.VerifyWorktreeFrozenIntact(room.RepoPath, runDir, room.FrozenPaths)
	if !postIntact {
		frozenIntact = false
		frozenSHA = postSHA
	}

	artifactNames := make([]string, 0, len(res.ArtifactPaths))
	for _, fullPath := range res.ArtifactPaths {
		artifactNames = append(artifactNames, filepath.Base(fullPath))
	}
	runRecord := ExperimentRun{
		ID:            newID("run"),
		GroupID:       room.ID,
		Branch:        branchLabel,
		RoleTag:       inferBranchRoleTag(branchLabel),
		CommitSHA:     commitSHA,
		Command:       cmd,
		FinalCommand:  res.FinalCommand,
		WorkDir:       runDir,
		HardwareLabel: emptyOr(res.HardwareLabel, "cpu"),
		ExitCode:      res.ExitCode,
		Success:       res.Success && frozenIntact,
		OOMDowngrades: res.OOMDowngrades,
		RuntimeSec:    res.RuntimeSec,
		FrozenIntact:  frozenIntact,
		FrozenSHA256:  frozenSHA,
		Metrics:       res.Metrics,
		Artifacts:     artifactNames,
		StdoutTail:    firstTailClip(res.StdoutTail, 1500),
		StderrTail:    firstTailClip(res.StderrTail, 1500),
		ReviewStatus:  "pending",
		CreatedAt:     nowISO(),
	}
	if !frozenIntact {
		runRecord.ReviewStatus = "vetoed"
		runRecord.ReviewNote = "运行期间 Frozen Zone 哈希发生变更"
	}
	_ = e.store.InsertExperimentRun(ctx, runRecord)
	e.publishRoster(ctx)

	// Build DeepView table widget for extracted metrics
	rows := [][]string{
		{"执行分支", branchLabel},
		{"算力环境", emptyOr(res.HardwareLabel, "cpu")},
		{"运行状态", func() string {
			if res.Success {
				return fmt.Sprintf("成功 (exit=0, 耗时 %.2fs)", res.RuntimeSec)
			}
			return fmt.Sprintf("失败 (exit=%d, 耗时 %.2fs)", res.ExitCode, res.RuntimeSec)
		}()},
		{"OOM 自动降级", fmt.Sprintf("%d 次", res.OOMDowngrades)},
	}
	metricKeys := make([]string, 0, len(res.Metrics))
	for k := range res.Metrics {
		metricKeys = append(metricKeys, k)
	}
	sort.Strings(metricKeys)
	for _, k := range metricKeys {
		rows = append(rows, []string{k, fmt.Sprintf("%.4f", res.Metrics[k])})
	}
	widget := WidgetCard{
		ID:       newID("wgt"),
		Kind:     "deepview",
		Title:    fmt.Sprintf("Runner 零 Token 实验结果 · %s", branchLabel),
		ViewType: "table",
		Columns:  []string{"项目 / 指标", "实测值"},
		Rows:     rows,
		Status:   "done",
	}

	// Attach newly generated images
	var attachments []MessageAttachment
	for _, fullPath := range res.ArtifactPaths {
		base := filepath.Base(fullPath)
		attachments = append(attachments, MessageAttachment{
			Name:    base,
			Kind:    "image",
			Path:    fullPath,
			DataURL: fmt.Sprintf("/v1/researchbot/groups/%s/artifact?path=%s", url.PathEscape(room.ID), url.QueryEscape(base)),
		})
	}

	var sb strings.Builder
	if res.Success {
		sb.WriteString(fmt.Sprintf("**[Runner 零 Token 执行完成]** 分支 `%s` · 耗时 `%.2fs` · OOM 降级 `%d` 次\n", branchLabel, res.RuntimeSec, res.OOMDowngrades))
	} else {
		sb.WriteString(fmt.Sprintf("**[Runner 零 Token 执行失败]** 分支 `%s` · %s\n", branchLabel, res.FailureReason))
	}
	sb.WriteString(fmt.Sprintf("执行命令：`%s`\n", res.FinalCommand))
	if len(metricKeys) == 0 {
		sb.WriteString("未从输出中解析到结构化数值指标（可在脚本 stdout 输出 JSON 或 `psnr=xx` / `loss=xx` 格式）。\n")
	}
	if len(attachments) > 0 {
		sb.WriteString(fmt.Sprintf("已自动收集并回传 %d 张新生成的结果图像。\n", len(attachments)))
	}
	if res.StdoutTail != "" {
		sb.WriteString("\n```text\n" + firstTailClip(res.StdoutTail, 900) + "\n```")
	}
	if !res.Success && res.StderrTail != "" {
		sb.WriteString("\n**Stderr 尾部：**\n```text\n" + firstTailClip(res.StderrTail, 900) + "\n```")
	}

	status := "done"
	if !res.Success {
		status = "error"
	}
	return postRunnerMessage(sb.String(), []WidgetCard{widget}, attachments, status)
}

func inferBranchRoleTag(branch string) string {
	b := strings.ToLower(strings.TrimSpace(branch))
	switch {
	case strings.Contains(b, "baseline") || b == "main" || b == "master":
		return "baseline"
	case strings.Contains(b, "ablation") || strings.Contains(b, "abl"):
		return "ablation"
	case strings.Contains(b, "sanity") || strings.Contains(b, "dry"):
		return "sanity"
	default:
		return "proposed"
	}
}

func firstTailClip(s string, maxChars int) string {
	s = strings.TrimSpace(s)
	if len(s) <= maxChars {
		return s
	}
	return "…\n" + s[len(s)-maxChars:]
}
