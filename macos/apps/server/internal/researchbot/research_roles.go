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
				if strings.TrimSpace(room.RepoPath) == "" {
					return fmt.Errorf("未配置本地代码仓路径（repoPath），当前课题应止步于调研与方案阶段，禁止伪造代码修改")
				}
				if strings.HasPrefix(norm, "survey/") || strings.HasPrefix(norm, "results/") || strings.HasPrefix(norm, "manuscript/") {
					return fmt.Errorf("7-Bot 权限隔离拦截：代码工程（Engineer）禁止修改 survey/results/manuscript 文档区：%s", targetPath)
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
			return fmt.Errorf("7-Bot 权限隔离拦截：%s（%s）无命令执行与算力权限，请委派给 Engineer（自检）或 Runner（零 Token 实验）", bot.Name, emptyOr(bot.Role, role))
		}
		if inResearch && strings.TrimSpace(room.RepoPath) == "" {
			return fmt.Errorf("未配置本地代码仓路径（repoPath），当前课题止步于调研与方案阶段，禁止运行实验命令")
		}

	case "create_worktree":
		if role != "engineer" {
			return fmt.Errorf("7-Bot 权限隔离拦截：仅代码工程（Engineer）允许创建实验分支 worktree")
		}
		if room == nil || strings.TrimSpace(room.RepoPath) == "" {
			return fmt.Errorf("未配置本地代码仓路径（repoPath），严禁创建假分支，请先通过对话或详情抽屉配置本地代码仓")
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

	// Strict No-Fake-Data Guard
	if room == nil || strings.TrimSpace(room.RepoPath) == "" || (strings.TrimSpace(room.TrainCmd) == "" && strings.TrimSpace(room.EvalCmd) == "") {
		notice := "**[算力管家 Runner · 零 Token 护栏拦截]**\n\n" +
			"当前课题群尚未配置本地代码仓路径（`repoPath`）或训练/评测命令（`trainCmd` / `evalCmd`）。\n" +
			"按照 ReadX Lab 护栏规则，系统已止步于**文献调研与方案设计**阶段，绝不会编造假分支或假实验指标。\n\n" +
			"如需开始真实实验，请在右侧「详情抽屉 → 群设置」填写本地代码仓与运行命令后再次 `@Runner`。"
		return postRunnerMessage(notice, nil, nil, "done")
	}

	// Pick command: prefer evalCmd if user specifically asked for eval/评测
	cmd := strings.TrimSpace(room.TrainCmd)
	lowerInput := strings.ToLower(userInput)
	if strings.TrimSpace(room.EvalCmd) != "" && (cmd == "" || strings.Contains(lowerInput, "eval") || strings.Contains(userInput, "评测")) {
		cmd = strings.TrimSpace(room.EvalCmd)
	}

	// Pick execution directory: if an experimental worktree exists, use the latest non-main worktree; else repoPath
	runDir := strings.TrimSpace(room.RepoPath)
	branchLabel := "main"
	commitSHA := ""
	if branches, err := autoresearch.ListWorktrees(ctx, room.RepoPath, e.GroupWorktreeBaseDir(room.ID)); err == nil {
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
	frozenIntact, frozenSHA, _ := autoresearch.VerifyWorktreeFrozenIntact(room.RepoPath, runDir, room.FrozenPaths)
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
