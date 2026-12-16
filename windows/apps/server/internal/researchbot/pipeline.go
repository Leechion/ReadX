package researchbot

import (
	"context"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"cbctv2/server/internal/autoresearch"
)

var PipelineStageOrder = []string{
	"topic_scoping",
	"literature_survey",
	"experiment_plan",
	"experiment_exec",
	"result_synthesis",
	"manuscript_draft",
	"completed",
}

func pipelineStageIndex(stage string) int {
	for i, s := range PipelineStageOrder {
		if s == stage {
			return i
		}
	}
	return 0
}

func pipelineStageLabel(stage string) string {
	switch stage {
	case "topic_scoping":
		return "阶段 1 · 确立选题"
	case "literature_survey":
		return "阶段 2 · 调研文献"
	case "experiment_plan":
		return "阶段 3a · 实验方案"
	case "experiment_exec":
		return "阶段 3b · 零 Token 实测"
	case "result_synthesis":
		return "阶段 4 · 实验结果汇总"
	case "manuscript_draft":
		return "阶段 5 · 初稿编写"
	case "completed":
		return "已完成 · 初稿交付"
	default:
		return stage
	}
}

func groupWorkspaceRoot(e *Engine, g *Group) string {
	if g == nil {
		return DefaultWorkspaceDir(e.dataRoot, "default")
	}
	defDir := filepath.Clean(DefaultWorkspaceDir(e.dataRoot, g.ID))
	workDir := strings.TrimSpace(g.WorkDir)
	repoPath := strings.TrimSpace(g.RepoPath)
	if workDir != "" && !strings.EqualFold(filepath.Clean(workDir), defDir) {
		return filepath.Clean(workDir)
	}
	if repoPath != "" {
		return filepath.Clean(repoPath)
	}
	if workDir != "" {
		return filepath.Clean(workDir)
	}
	_ = os.MkdirAll(defDir, 0o755)
	return defDir
}

func pipelineStageGoal(stage string, g *Group) string {
	topic := ""
	if g != nil {
		topic = strings.TrimSpace(g.TopicGoal)
		if topic == "" {
			topic = g.Name
		}
	}
	switch stage {
	case "topic_scoping":
		return fmt.Sprintf("明确课题「%s」的核心科学问题与评测指标，立刻 @Scout 启动文献调研并产出 survey/literature_review.md。", topic)
	case "literature_survey":
		return fmt.Sprintf("目标：由 @Scout 检索 ReadX 文献库与 SOTA 基线，写出 survey/literature_review.md 并登记真实引用白名单，完成后 @Architect 与 @Chief 推进方案设计。", )
	case "experiment_plan":
		return "目标：由 @Architect 基于文献结论设计可证伪假说、方法改动与消融矩阵，写入 plan/experiment_plan.md，并 @Critic 完成方案预审。"
	case "experiment_exec":
		return "目标：由 @Engineer 在绑定工作区代码仓实现方案并自检，再交 @Runner 实测指标与 @Critic 核查代码 Diff。"
	case "result_synthesis":
		return "目标：由 Chief 调用 aggregate_experiment_results 汇总有效实验账本并生成对比表格，确认无误后推进至初稿编写并 @Writer。"
	case "manuscript_draft":
		return "目标：由 @Writer 基于真实文献白名单与实验账本撰写 manuscript/manuscript.md 与 LaTeX 初稿，调用 verify_manuscript_grounding 核验通过后 @Critic 终审与 @Chief 交付。"
	default:
		return "请继续推进当前阶段目标并明确下一步负责人。"
	}
}

// inferRepoCommands scans a local repository root (README / Makefile / train.py / eval.py) to infer default commands.
func inferRepoCommands(repoPath string) (trainCmd string, evalCmd string, inferred bool) {
	if strings.TrimSpace(repoPath) == "" {
		return "", "", false
	}
	st, err := os.Stat(repoPath)
	if err != nil || !st.IsDir() {
		return "", "", false
	}
	for _, cand := range []string{"train.py", "scripts/train.py", "main.py"} {
		if _, err := os.Stat(filepath.Join(repoPath, filepath.FromSlash(cand))); err == nil {
			trainCmd = "python " + cand
			inferred = true
			break
		}
	}
	for _, cand := range []string{"eval.py", "evaluate.py", "test.py", "scripts/eval.py"} {
		if _, err := os.Stat(filepath.Join(repoPath, filepath.FromSlash(cand))); err == nil {
			evalCmd = "python " + cand
			inferred = true
			break
		}
	}
	return trainCmd, evalCmd, inferred
}

// ConfigureResearchPipeline implements Chat-as-Config: persists research topic & execution params,
// probes local hardware, infers missing repo commands, and builds a config_receipt widget card.
func (e *Engine) ConfigureResearchPipeline(ctx context.Context, groupID string, args map[string]any) (string, []WidgetCard, error) {
	g, err := e.store.GetGroup(ctx, groupID)
	if err != nil || g == nil {
		return "", nil, fmt.Errorf("未找到科研课题群: %s", groupID)
	}
	if g.PipelineMeta == nil {
		g.PipelineMeta = &ResearchPipelineMeta{}
	}
	if v := asString(args, "topicTitle"); v != "" {
		g.PipelineMeta.TopicTitle = v
	} else if v := asString(args, "title"); v != "" {
		g.PipelineMeta.TopicTitle = v
	}
	if v := asString(args, "repoPath"); v != "" {
		g.RepoPath = filepath.Clean(v)
	}
	if v := asString(args, "trainCmd"); v != "" {
		g.TrainCmd = v
	}
	if v := asString(args, "evalCmd"); v != "" {
		g.EvalCmd = v
	}
	if v := asString(args, "autoPilot"); v == "full_auto" || v == "milestone_gate" {
		g.AutoPilot = v
	}
	if v := asString(args, "goalStage"); v != "" {
		g.GoalStage = v
	}
	if fp := asStringSlice(args, "frozenPaths"); len(fp) > 0 {
		g.FrozenPaths = fp
	} else if len(g.FrozenPaths) == 0 {
		g.FrozenPaths = append([]string(nil), autoresearch.DefaultFrozenPaths...)
	}

	inferred := false
	if strings.TrimSpace(g.RepoPath) != "" && strings.TrimSpace(g.TrainCmd) == "" && strings.TrimSpace(g.EvalCmd) == "" {
		tc, ec, ok := inferRepoCommands(g.RepoPath)
		if ok {
			g.TrainCmd = tc
			g.EvalCmd = ec
			inferred = true
		}
	}
	g.PipelineMeta.InferredCommands = inferred

	hw := autoresearch.ProbeHardware(ctx)
	g.PipelineMeta.HardwareTier = hw.Tier
	hwSummary := hw.Accelerator
	if hw.GPUName != "" {
		hwSummary = fmt.Sprintf("%s (%s, %dGB VRAM)", hw.Accelerator, hw.GPUName, hw.VRAMGB)
	} else {
		hwSummary = fmt.Sprintf("%s (%d cores, %dGB RAM)", hw.Accelerator, hw.CPUCores, hw.RAMGB)
	}
	g.PipelineMeta.HardwareSummary = hwSummary

	if strings.TrimSpace(g.RepoPath) != "" {
		g.PipelineMeta.Track = "track_a_code"
	} else {
		g.PipelineMeta.Track = "track_b_protocol"
	}
	if g.PipelineStage == "" {
		g.PipelineStage = "topic_scoping"
	}

	// Ensure structured workspace directories exist
	wsRoot := groupWorkspaceRoot(e, g)
	for _, sub := range []string{"plan", "survey", "results", "manuscript", "manuscript/sections", "manuscript/tables"} {
		_ = os.MkdirAll(filepath.Join(wsRoot, filepath.FromSlash(sub)), 0o755)
	}

	if err := e.store.SaveGroup(ctx, *g); err != nil {
		return "", nil, err
	}
	e.publishRoster(ctx)

	payloadJSON := marshalJSON(map[string]any{
		"topicTitle":       g.PipelineMeta.TopicTitle,
		"track":            g.PipelineMeta.Track,
		"hardwareTier":     hw.Tier,
		"hardwareSummary":  hwSummary,
		"recommendedScale": hw.RecommendedScale,
		"repoPath":         g.RepoPath,
		"trainCmd":         g.TrainCmd,
		"evalCmd":          g.EvalCmd,
		"inferredCommands": inferred,
		"frozenPaths":      g.FrozenPaths,
		"autoPilot":        g.AutoPilot,
		"pipelineStage":    g.PipelineStage,
	}, "{}")

	card := WidgetCard{
		ID:      newID("cfg"),
		Kind:    "config_receipt",
		Title:   "Chat-as-Config · 科研配置与算力已自动对齐",
		Prompt:  fmt.Sprintf("算力档位：%s · 执行模式：%s", hwSummary, g.AutoPilot),
		RawJSON: payloadJSON,
		Status:  "done",
	}
	trackNote := "轨道 A（已绑定本地代码仓，将执行零 Token 真实实验）"
	if g.PipelineMeta.Track == "track_b_protocol" {
		trackNote = "轨道 B（未绑定本地代码仓，将产出预注册实验协议与占位符初稿，严禁编造假数字）"
	}
	summary := fmt.Sprintf("已配置科研流水线：%s；本机算力：%s（建议规模：%s）；巡航模式：%s。",
		trackNote, hwSummary, hw.RecommendedScale, g.AutoPilot)
	return summary, []WidgetCard{card}, nil
}

// AdvancePipelineStage transitions the research group to the next stage.
// In milestone_gate mode, pauses before experiment_plan or experiment_exec with a bouncy milestone_gate card.
// In full_auto mode (or force=true), schedules a fresh Stage Continuation work item (#W_next) with a clean 8-step budget.
func (e *Engine) AdvancePipelineStage(ctx context.Context, groupID, nextStage, summaryNote string, force bool) (string, []WidgetCard, bool, error) {
	g, err := e.store.GetGroup(ctx, groupID)
	if err != nil || g == nil {
		return "", nil, false, fmt.Errorf("未找到科研课题群: %s", groupID)
	}
	if g.PipelineMeta == nil {
		g.PipelineMeta = &ResearchPipelineMeta{}
	}
	target := strings.TrimSpace(nextStage)
	if target == "" {
		curIdx := pipelineStageIndex(g.PipelineStage)
		if curIdx+1 < len(PipelineStageOrder) {
			target = PipelineStageOrder[curIdx+1]
		} else {
			target = "completed"
		}
	}
	// Keep experiment_exec active: workspace directory serves as the project repository root.

	isMilestoneBoundary := target == "literature_survey" || target == "experiment_exec"
	if !force && g.AutoPilot == "milestone_gate" && isMilestoneBoundary {
		g.PipelineMeta.PendingMilestone = target
		g.PipelineMeta.PendingMilestoneDesc = emptyOr(summaryNote, "请确认本阶段成果并批准推进至下一阶段")
		_ = e.store.SaveGroup(ctx, *g)
		e.publishRoster(ctx)

		gatePayload := marshalJSON(map[string]any{
			"fromStage": g.PipelineStage,
			"nextStage": target,
			"nextLabel": pipelineStageLabel(target),
			"summary":   g.PipelineMeta.PendingMilestoneDesc,
			"track":     g.PipelineMeta.Track,
			"hardware":  g.PipelineMeta.HardwareSummary,
			"repoPath":  g.RepoPath,
			"members":   g.Members,
		}, "{}")
		card := WidgetCard{
			ID:       "milestone_" + newID("wgt"),
			Kind:     "milestone_gate",
			Title:    "里程碑伴航确认 · 即将进入 " + pipelineStageLabel(target),
			Prompt:   g.PipelineMeta.PendingMilestoneDesc,
			RawJSON:  gatePayload,
			Status:   "pending",
			Options:  []WidgetOption{{ID: "confirm_advance", Label: "确认推进至下一阶段"}, {ID: "revise", Label: "我想微调一下"}},
		}
		return fmt.Sprintf("当前处于里程碑伴航模式，已暂停等待用户确认进入「%s」。", pipelineStageLabel(target)), []WidgetCard{card}, true, nil
	}

	g.PipelineStage = target
	g.PipelineMeta.PendingMilestone = ""
	g.PipelineMeta.PendingMilestoneDesc = ""
	g.PipelineMeta.LastStageNote = strings.TrimSpace(summaryNote)
	if target == "completed" {
		g.PipelineMeta.ManuscriptReady = true
	}
	if err := e.store.SaveGroup(ctx, *g); err != nil {
		return "", nil, false, err
	}
	e.publishRoster(ctx)

	sys := Message{
		ID:         newID("sys"),
		ChatKind:   ChatKindGroup,
		ChatID:     g.ID,
		PartID:     g.CurrentPartID,
		SenderKind: "system",
		SenderName: "流水线调度",
		Content:    fmt.Sprintf("阶段跃迁 → **%s**%s", pipelineStageLabel(target), func() string { if summaryNote != "" { return " · " + summaryNote }; return "" }()),
		Status:     "done",
		CreatedAt:  nowISO(),
	}
	_ = e.store.InsertMessage(ctx, &sys)
	e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(ChatKindGroup), ChatID: g.ID, Payload: sys})

	// Stage transitions in research groups are driven deterministically by the single-baton relay chain;
	// only trigger an extra continuation when force-resumed from a milestone gate.
	if force && target != "completed" {
		continuationPrompt := fmt.Sprintf(
			"[阶段接力 · 自动推进]\n已正式进入「%s」。\n本阶段明确目标：%s\n上阶段交接说明：%s",
			pipelineStageLabel(target), pipelineStageGoal(target, g), emptyOr(summaryNote, "无"),
		)
		go func(gid, prompt string) {
			_ = e.DispatchGroupMessage(context.Background(), gid, prompt, "流水线调度")
		}(g.ID, continuationPrompt)
	}

	return fmt.Sprintf("已推进至 %s。", pipelineStageLabel(target)), nil, false, nil
}

// AggregateExperimentResults performs deterministic Go-level aggregation over immutable researchbot_experiment_runs.
// Filters out frozen_intact=false, exit_code!=0, role_tag="sanity", and Critic vetoed branches; computes Δ vs baseline
// and writes results/results_ledger.json + results/comparison_tables.tex + manuscript/tables/comparison_tables.tex.
func (e *Engine) AggregateExperimentResults(ctx context.Context, groupID string) (ExperimentAggregation, WidgetCard, error) {
	g, err := e.store.GetGroup(ctx, groupID)
	if err != nil || g == nil {
		return ExperimentAggregation{}, WidgetCard{}, fmt.Errorf("未找到科研课题群: %s", groupID)
	}
	runs, err := e.store.ListExperimentRuns(ctx, groupID)
	if err != nil {
		return ExperimentAggregation{}, WidgetCard{}, err
	}

	// Deduplicate by branch (keep latest run per branch)
	latestByBranch := map[string]ExperimentRun{}
	branchOrder := make([]string, 0)
	for _, r := range runs {
		if _, seen := latestByBranch[r.Branch]; !seen {
			latestByBranch[r.Branch] = r
			branchOrder = append(branchOrder, r.Branch)
		}
	}
	// Reverse to chronological order, putting baseline first
	for i, j := 0, len(branchOrder)-1; i < j; i, j = i+1, j-1 {
		branchOrder[i], branchOrder[j] = branchOrder[j], branchOrder[i]
	}

	metricSet := map[string]bool{}
	var baselineRun *ExperimentRun
	rows := make([]ExperimentAggregationRow, 0, len(branchOrder))

	// First pass: find baseline and collect all metric keys
	for _, br := range branchOrder {
		r := latestByBranch[br]
		excluded, reason := excludeReasonForRun(r)
		if !excluded {
			for k := range r.Metrics {
				metricSet[k] = true
			}
			if r.RoleTag == "baseline" && baselineRun == nil {
				cp := r
				baselineRun = &cp
			}
		}
		rows = append(rows, ExperimentAggregationRow{
			RunID:         r.ID,
			Branch:        r.Branch,
			RoleTag:       r.RoleTag,
			Metrics:       r.Metrics,
			Deltas:        map[string]float64{},
			OOMDowngrades: r.OOMDowngrades,
			RuntimeSec:    r.RuntimeSec,
			FrozenIntact:  r.FrozenIntact,
			FrozenSHA256:  r.FrozenSHA256,
			ReviewStatus:  r.ReviewStatus,
			ReviewNote:    r.ReviewNote,
			Artifacts:     r.Artifacts,
			Excluded:      excluded,
			ExcludeReason: reason,
		})
	}
	// If no explicit baseline tag, use first valid run as baseline
	if baselineRun == nil {
		for _, row := range rows {
			if !row.Excluded {
				r := latestByBranch[row.Branch]
				baselineRun = &r
				break
			}
		}
	}

	metricKeys := make([]string, 0, len(metricSet))
	for k := range metricSet {
		metricKeys = append(metricKeys, k)
	}
	sort.Strings(metricKeys)

	validCount, excludedCount := 0, 0
	for i := range rows {
		if rows[i].Excluded {
			excludedCount++
			continue
		}
		validCount++
		if baselineRun != nil && rows[i].Branch != baselineRun.Branch {
			for _, k := range metricKeys {
				v, ok1 := rows[i].Metrics[k]
				bv, ok2 := baselineRun.Metrics[k]
				if ok1 && ok2 {
					rows[i].Deltas[k] = math.Round((v-bv)*10000) / 10000
				}
			}
		}
	}

	baseBranch := ""
	if baselineRun != nil {
		baseBranch = baselineRun.Branch
	}
	latexTable := buildBooktabsLatexTable(metricKeys, rows, baseBranch)
	agg := ExperimentAggregation{
		GroupID:        groupID,
		BaselineBranch: baseBranch,
		MetricKeys:     metricKeys,
		ValidCount:     validCount,
		ExcludedCount:  excludedCount,
		Rows:           rows,
		LatexTable:     latexTable,
		GeneratedAt:    nowISO(),
	}

	wsRoot := groupWorkspaceRoot(e, g)
	_ = os.MkdirAll(filepath.Join(wsRoot, "results"), 0o755)
	_ = os.MkdirAll(filepath.Join(wsRoot, "manuscript", "tables"), 0o755)
	_ = os.WriteFile(filepath.Join(wsRoot, "results", "results_ledger.json"), []byte(marshalJSON(agg, "{}")), 0o644)
	_ = os.WriteFile(filepath.Join(wsRoot, "results", "comparison_tables.tex"), []byte(latexTable), 0o644)
	_ = os.WriteFile(filepath.Join(wsRoot, "manuscript", "tables", "comparison_tables.tex"), []byte(latexTable), 0o644)

	cols := append([]string{"分支", "角色"}, metricKeys...)
	cols = append(cols, "冻结区", "审稿状态")
	tableRows := make([][]string, 0, len(rows))
	for _, row := range rows {
		cells := []string{row.Branch, row.RoleTag}
		for _, k := range metricKeys {
			if val, ok := row.Metrics[k]; ok {
				s := fmt.Sprintf("%.4f", val)
				if d, okD := row.Deltas[k]; okD && row.Branch != baseBranch {
					sign := "+"
					if d < 0 {
						sign = ""
					}
					s += fmt.Sprintf(" (%s%.4f)", sign, d)
				}
				cells = append(cells, s)
			} else {
				cells = append(cells, "—")
			}
		}
		if row.FrozenIntact {
			cells = append(cells, "SHA-256 完整")
		} else {
			cells = append(cells, "冻结区异常(已剔除)")
		}
		if row.Excluded {
			cells = append(cells, "已剔除: "+row.ExcludeReason)
		} else {
			cells = append(cells, row.ReviewStatus)
		}
		tableRows = append(tableRows, cells)
	}

	widget := WidgetCard{
		ID:       newID("agg"),
		Kind:     "deepview",
		ViewType: "table",
		Title:    fmt.Sprintf("确定性实验账本汇总（有效 %d / 剔除 %d）", validCount, excludedCount),
		Columns:  cols,
		Rows:     tableRows,
		RawJSON:  marshalJSON(agg, "{}"),
		Status:   "done",
	}
	return agg, widget, nil
}

func excludeReasonForRun(r ExperimentRun) (bool, string) {
	if !r.FrozenIntact {
		return true, "Frozen Zone 完整性异常"
	}
	if r.ReviewStatus == "vetoed" {
		if r.ReviewNote != "" {
			return true, "Critic 否决: " + r.ReviewNote
		}
		return true, "Critic 一票否决"
	}
	if r.ExitCode != 0 || !r.Success {
		return true, fmt.Sprintf("运行失败 (exit=%d)", r.ExitCode)
	}
	if r.RoleTag == "sanity" {
		return true, "Sanity 自检分支不计入主表"
	}
	return false, ""
}

func buildBooktabsLatexTable(metricKeys []string, rows []ExperimentAggregationRow, baseBranch string) string {
	var validRows []ExperimentAggregationRow
	for _, r := range rows {
		if !r.Excluded {
			validRows = append(validRows, r)
		}
	}
	if len(validRows) == 0 {
		return "% [PENDING REAL RUN] 尚未产生有效实测实验记录，严禁编造指标数字。\n" +
			"\\begin{table}[t]\n\\centering\n\\caption{Quantitative comparison (Pending Real Experiment Run).}\n" +
			"\\begin{tabular}{lc}\n\\toprule\nMethod & Metrics \\\\\n\\midrule\nBaseline & [PENDING REAL RUN] \\\\\nProposed & [PENDING REAL RUN] \\\\\n\\bottomrule\n\\end{tabular}\n\\end{table}\n"
	}
	var sb strings.Builder
	sb.WriteString("\\begin{table}[t]\n\\centering\n\\caption{Quantitative comparison across verified experimental branches.}\n")
	sb.WriteString("\\begin{tabular}{l" + strings.Repeat("c", len(metricKeys)) + "}\n\\toprule\n")
	sb.WriteString("Branch")
	for _, k := range metricKeys {
		sb.WriteString(" & " + strings.ReplaceAll(strings.ToUpper(k), "_", "\\_"))
	}
	sb.WriteString(" \\\\\n\\midrule\n")
	for _, r := range validRows {
		sb.WriteString(strings.ReplaceAll(r.Branch, "_", "\\_"))
		for _, k := range metricKeys {
			if v, ok := r.Metrics[k]; ok {
				if d, hasD := r.Deltas[k]; hasD && r.Branch != baseBranch {
					sign := "+"
					if d < 0 {
						sign = ""
					}
					sb.WriteString(fmt.Sprintf(" & %.4f (%s%.4f)", v, sign, d))
				} else {
					sb.WriteString(fmt.Sprintf(" & %.4f", v))
				}
			} else {
				sb.WriteString(" & --")
			}
		}
		sb.WriteString(" \\\\\n")
	}
	sb.WriteString("\\bottomrule\n\\end{tabular}\n\\end{table}\n")
	return sb.String()
}

// RegisterVerifiedCitation persists a verified citation and regenerates survey/references.bib & manuscript/references.bib.
func (e *Engine) RegisterVerifiedCitation(ctx context.Context, groupID string, c VerifiedCitation) (string, error) {
	g, err := e.store.GetGroup(ctx, groupID)
	if err != nil || g == nil {
		return "", fmt.Errorf("未找到科研课题群: %s", groupID)
	}
	c.GroupID = groupID
	c.CiteKey = strings.TrimSpace(c.CiteKey)
	if c.CiteKey == "" || strings.TrimSpace(c.Title) == "" {
		return "", fmt.Errorf("登记真实引用必须提供 citeKey 与 title")
	}
	if strings.TrimSpace(c.DOI) == "" && strings.TrimSpace(c.ArxivID) == "" && strings.TrimSpace(c.DocKey) == "" {
		return "", fmt.Errorf("防幽灵文献拦截：必须提供真实 doi、arxivId 或 ReadX 书库 docKey 之一")
	}
	if strings.TrimSpace(c.BibTeX) == "" {
		c.BibTeX = fmt.Sprintf("@article{%s,\n  title={%s},\n  author={%s},\n  year={%d},\n  journal={%s}\n}\n",
			c.CiteKey, c.Title, emptyOr(c.Authors, "Unknown"), c.Year, emptyOr(c.Venue, "arXiv"))
	}
	if err := e.store.UpsertVerifiedCitation(ctx, c); err != nil {
		return "", err
	}
	list, _ := e.store.ListVerifiedCitations(ctx, groupID)
	var bib strings.Builder
	for _, item := range list {
		bib.WriteString(strings.TrimSpace(item.BibTeX) + "\n\n")
	}
	wsRoot := groupWorkspaceRoot(e, g)
	_ = os.MkdirAll(filepath.Join(wsRoot, "survey"), 0o755)
	_ = os.MkdirAll(filepath.Join(wsRoot, "manuscript"), 0o755)
	_ = os.WriteFile(filepath.Join(wsRoot, "survey", "references.bib"), []byte(bib.String()), 0o644)
	_ = os.WriteFile(filepath.Join(wsRoot, "manuscript", "references.bib"), []byte(bib.String()), 0o644)

	if g.PipelineMeta == nil {
		g.PipelineMeta = &ResearchPipelineMeta{}
	}
	g.PipelineMeta.VerifiedCitations = len(list)
	_ = e.store.SaveGroup(ctx, *g)
	e.publishRoster(ctx)
	return fmt.Sprintf("已登记真实引用 `%s`（当前引用白名单共 %d 篇，已同步至 survey/references.bib 与 manuscript/references.bib）", c.CiteKey, len(list)), nil
}

var (
	texCiteRe    = regexp.MustCompile(`\\cite[a-zA-Z]*\{([^}]+)\}`)
	mdCiteRe     = regexp.MustCompile(`\[@([A-Za-z0-9_:\-\.]+)\]`)
	fakeMetricRe = regexp.MustCompile(`(?i)\b(?:psnr|ssim|dice|iou|auc|f1|accuracy|mae|rmse)\s*(?:=|is|reaches|achieves|:)\s*(\d+\.\d+)`)
)

// VerifyManuscriptGrounding enforces the deterministic dual-gate anti-hallucination check:
// Gate 1: Every \cite{key} and [@key] in manuscript/ MUST exist in researchbot_verified_citations or references.bib.
// Gate 2: In Track B (no real runs), fabricated metric decimals are blocked; in Track A, cited metric decimals must match results_ledger.json.
func (e *Engine) VerifyManuscriptGrounding(ctx context.Context, groupID string) (passed bool, issues []string, widget *WidgetCard, err error) {
	g, err := e.store.GetGroup(ctx, groupID)
	if err != nil || g == nil {
		return false, nil, nil, fmt.Errorf("未找到科研课题群: %s", groupID)
	}
	wsRoot := groupWorkspaceRoot(e, g)
	msDir := filepath.Join(wsRoot, "manuscript")
	citations, _ := e.store.ListVerifiedCitations(ctx, groupID)
	allowedKeys := map[string]bool{}
	for _, c := range citations {
		allowedKeys[strings.TrimSpace(c.CiteKey)] = true
	}
	// Also allow keys already written in survey/references.bib
	if bibRaw, rErr := os.ReadFile(filepath.Join(wsRoot, "survey", "references.bib")); rErr == nil {
		entryRe := regexp.MustCompile(`@[a-zA-Z]+\{([^,\s]+),`)
		for _, m := range entryRe.FindAllStringSubmatch(string(bibRaw), -1) {
			allowedKeys[strings.TrimSpace(m[1])] = true
		}
	}

	runs, _ := e.store.ListExperimentRuns(ctx, groupID)
	allowedNumbers := map[string]bool{}
	hasValidRuns := false
	for _, r := range runs {
		if excluded, _ := excludeReasonForRun(r); !excluded {
			hasValidRuns = true
			for _, v := range r.Metrics {
				allowedNumbers[fmt.Sprintf("%.2f", v)] = true
				allowedNumbers[fmt.Sprintf("%.3f", v)] = true
				allowedNumbers[fmt.Sprintf("%.4f", v)] = true
				allowedNumbers[strings.TrimRight(strings.TrimRight(fmt.Sprintf("%.4f", v), "0"), ".")] = true
			}
		}
	}

	foundFiles := 0
	_ = filepath.Walk(msDir, func(path string, info os.FileInfo, wErr error) error {
		if wErr != nil || info == nil || info.IsDir() {
			return nil
		}
		ext := strings.ToLower(filepath.Ext(info.Name()))
		if ext != ".md" && ext != ".tex" {
			return nil
		}
		foundFiles++
		raw, rErr := os.ReadFile(path)
		if rErr != nil {
			return nil
		}
		rel, _ := filepath.Rel(msDir, path)
		content := string(raw)

		// Gate 1: citation whitelist
		for _, m := range texCiteRe.FindAllStringSubmatch(content, -1) {
			for _, k := range strings.Split(m[1], ",") {
				key := strings.TrimSpace(k)
				if key != "" && !allowedKeys[key] {
					issues = append(issues, fmt.Sprintf("[幽灵引用拦截] %s 出现未登记引用 \\cite{%s}", filepath.ToSlash(rel), key))
				}
			}
		}
		for _, m := range mdCiteRe.FindAllStringSubmatch(content, -1) {
			key := strings.TrimSpace(m[1])
			if key != "" && !allowedKeys[key] {
				issues = append(issues, fmt.Sprintf("[幽灵引用拦截] %s 出现未登记引用 [@%s]", filepath.ToSlash(rel), key))
			}
		}

		// Gate 2: metric grounding
		for _, m := range fakeMetricRe.FindAllStringSubmatch(content, -1) {
			num := strings.TrimSpace(m[1])
			if !hasValidRuns {
				issues = append(issues, fmt.Sprintf("[防假数字拦截] %s 在无真实实验记录（轨道 B）下出现具体指标值 %s，请替换为 [PENDING REAL RUN]", filepath.ToSlash(rel), m[0]))
			} else if !allowedNumbers[num] {
				issues = append(issues, fmt.Sprintf("[数值对齐告警] %s 中的指标 %s 未在不可变实验账本 results_ledger.json 中找到对应实测值", filepath.ToSlash(rel), m[0]))
			}
		}
		return nil
	})

	if foundFiles == 0 {
		issues = append(issues, "manuscript/ 目录下尚未生成任何 .md 或 .tex 初稿文件")
	}

	passed = len(issues) == 0
	if g.PipelineMeta == nil {
		g.PipelineMeta = &ResearchPipelineMeta{}
	}
	g.PipelineMeta.GroundingPassed = passed
	g.PipelineMeta.GroundingCheckedAt = nowISO()
	g.PipelineMeta.GroundingErrors = issues
	g.PipelineMeta.VerifiedCitations = len(allowedKeys)
	if passed {
		g.PipelineMeta.ManuscriptReady = true
	}
	_ = e.store.SaveGroup(ctx, *g)
	e.publishRoster(ctx)

	if passed {
		bundle, _ := e.InspectManuscriptBundle(ctx, groupID, "")
		w := WidgetCard{
			ID:      newID("ms"),
			Kind:    "manuscript_delivery",
			Title:   emptyOr(g.PipelineMeta.TopicTitle, g.Name+" · 论文初稿交付包"),
			Prompt:  fmt.Sprintf("已通过引用白名单（%d 篇）与实验数值双闸门核验，可直接预览或一键导入 ReadX LaTeX Studio。", len(allowedKeys)),
			RawJSON: marshalJSON(bundle, "{}"),
			Status:  "done",
		}
		widget = &w
	}
	return passed, issues, widget, nil
}

// InspectManuscriptBundle scans manuscript/ in the group's workspace and returns file list + selected content.
func (e *Engine) InspectManuscriptBundle(ctx context.Context, groupID, selectedFile string) (ManuscriptBundle, error) {
	g, err := e.store.GetGroup(ctx, groupID)
	if err != nil || g == nil {
		return ManuscriptBundle{}, fmt.Errorf("未找到科研课题群: %s", groupID)
	}
	wsRoot := groupWorkspaceRoot(e, g)
	msDir := filepath.Join(wsRoot, "manuscript")
	files := make([]ManuscriptFile, 0)
	latexReady := false

	_ = filepath.Walk(msDir, func(path string, info os.FileInfo, wErr error) error {
		if wErr != nil || info == nil || info.IsDir() {
			return nil
		}
		rel, rErr := filepath.Rel(msDir, path)
		if rErr != nil {
			return nil
		}
		relSlash := filepath.ToSlash(rel)
		ext := strings.ToLower(filepath.Ext(info.Name()))
		kind := "other"
		switch ext {
		case ".md":
			kind = "markdown"
		case ".tex":
			if strings.HasPrefix(relSlash, "tables/") {
				kind = "table"
			} else {
				kind = "latex"
			}
			if info.Name() == "main.tex" {
				latexReady = true
			}
		case ".bib":
			kind = "bibtex"
		}
		files = append(files, ManuscriptFile{
			Path:      relSlash,
			Name:      info.Name(),
			Kind:      kind,
			SizeBytes: info.Size(),
			UpdatedAt: info.ModTime().UTC().Format("2006-01-02T15:04:05Z"),
		})
		return nil
	})
	sort.Slice(files, func(i, j int) bool {
		priority := func(p string) int {
			switch p {
			case "manuscript.md":
				return 0
			case "main.tex":
				return 1
			case "references.bib":
				return 2
			default:
				return 3
			}
		}
		pi, pj := priority(files[i].Path), priority(files[j].Path)
		if pi != pj {
			return pi < pj
		}
		return files[i].Path < files[j].Path
	})

	activeFile := strings.TrimSpace(selectedFile)
	if activeFile == "" && len(files) > 0 {
		activeFile = files[0].Path
	}
	activeContent := ""
	if activeFile != "" {
		cleanRel := filepath.Clean(filepath.FromSlash(activeFile))
		if !filepath.IsAbs(cleanRel) && !strings.HasPrefix(cleanRel, "..") {
			if raw, rErr := os.ReadFile(filepath.Join(msDir, cleanRel)); rErr == nil {
				if len(raw) > 256*1024 {
					activeContent = string(raw[:256*1024]) + "\n... (内容已截断)"
				} else {
					activeContent = string(raw)
				}
			}
		}
	}

	citations, _ := e.store.ListVerifiedCitations(ctx, groupID)
	runs, _ := e.store.ListExperimentRuns(ctx, groupID)
	hasRealRuns := false
	for _, r := range runs {
		if ex, _ := excludeReasonForRun(r); !ex {
			hasRealRuns = true
			break
		}
	}

	meta := g.PipelineMeta
	if meta == nil {
		meta = &ResearchPipelineMeta{}
	}
	return ManuscriptBundle{
		GroupID:         groupID,
		Title:           emptyOr(meta.TopicTitle, g.Name),
		Track:           emptyOr(meta.Track, "track_b_protocol"),
		Files:           files,
		ActiveFile:      activeFile,
		ActiveContent:   activeContent,
		Citations:       citations,
		GroundingPassed: meta.GroundingPassed,
		GroundingErrors: meta.GroundingErrors,
		LatexReady:      latexReady,
		LatexProjectID:  meta.LatexProjectID,
		HasRealRuns:     hasRealRuns,
	}, nil
}
