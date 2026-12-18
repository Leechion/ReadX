package researchbot

import (
	"context"
	"encoding/json"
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
	"hypothesis_ideation",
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

// NormalizeGoalStage maps legacy and shorthand goalStage values into canonical endpoints:
// ideation | survey_and_plan | experiment_only | manuscript_draft.
func NormalizeGoalStage(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "ideation", "idea", "ideas", "hypothesis_ideation":
		return "ideation"
	case "survey", "survey_and_plan", "plan", "experiment_plan":
		return "survey_and_plan"
	case "experiment_only", "full", "full_experiment", "code", "code_and_sanity", "result_synthesis":
		return "experiment_only"
	case "manuscript_draft", "manuscript", "draft", "":
		return "manuscript_draft"
	default:
		return "manuscript_draft"
	}
}

// GoalStageHumanLabel returns a plain, human-friendly label for each goalStage.
func GoalStageHumanLabel(stage string) string {
	switch NormalizeGoalStage(stage) {
	case "ideation":
		return "构思并筛选创新点（含查重与审稿预审）"
	case "survey_and_plan":
		return "文献调研 + 创新点 + 实验方案"
	case "experiment_only":
		return "跑通实验并汇总对比结果"
	default:
		return "全流程直到论文初稿"
	}
}

// DetectGoalStageIntent inspects a user's natural-language prompt to align goalStage
// automatically when they explicitly ask to stop at ideation or planning.
func DetectGoalStageIntent(text string) (goalStage string, wantGate bool) {
	lower := strings.ToLower(strings.TrimSpace(text))
	if lower == "" {
		return "", false
	}
	gateSignals := []string{"让我选", "我来选", "等我确认", "让我拍板", "先给我看", "给我几个选", "先帮我想几个", "先别急着"}
	for _, s := range gateSignals {
		if strings.Contains(lower, s) {
			wantGate = true
			break
		}
	}

	stopCodeOrPaper := []string{
		"先别写代码", "不要写代码", "不用写代码", "先不写代码", "暂不写代码",
		"先别写论文", "不要写论文", "不用写论文", "不写初稿", "先不写初稿",
		"只做调研和点子", "只要创新点", "只想创新点", "只构思创新点", "只找创新点", "仅构思",
	}
	for _, s := range stopCodeOrPaper {
		if strings.Contains(lower, s) {
			if strings.Contains(lower, "实验方案") || strings.Contains(lower, "实验设计") {
				return "survey_and_plan", wantGate
			}
			return "ideation", wantGate
		}
	}

	ideationSignals := []string{
		"想个创新点", "想一个创新点", "想两个创新点", "想几个创新点",
		"找个创新点", "找一个创新点", "找两个创新点", "找创新点",
		"构思创新点", "构思一个创新点", "构思 idea", "想几个 idea", "想个 idea",
		"找切入点", "还能往哪个创新点", "头脑风暴", "脑暴", "靠谱的创新点",
	}
	fullSignals := []string{
		"写初稿", "论文初稿", "写论文", "产出初稿", "英文顶会初稿", "跑完", "跑实验", "跑 2 组", "跑两组", "改代码", "实现代码", "三线表", "manuscript",
	}
	hasIdeation := false
	for _, s := range ideationSignals {
		if strings.Contains(lower, s) {
			hasIdeation = true
			break
		}
	}
	if !hasIdeation {
		return "", wantGate
	}
	for _, s := range fullSignals {
		if strings.Contains(lower, s) {
			return "", wantGate
		}
	}
	if strings.Contains(lower, "完整实验方案") || strings.Contains(lower, "实验矩阵") || strings.Contains(lower, "预注册") {
		return "survey_and_plan", wantGate
	}
	return "ideation", true
}

func pipelineStageLabel(stage string) string {
	switch stage {
	case "topic_scoping":
		return "确立选题"
	case "literature_survey":
		return "文献深挖"
	case "hypothesis_ideation":
		return "创新点构思与查重"
	case "experiment_plan":
		return "实验与探针方案"
	case "experiment_exec":
		return "代码实现与实测"
	case "result_synthesis":
		return "实验结果汇总"
	case "manuscript_draft":
		return "论文初稿与打磨"
	case "completed":
		return "已完成"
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
		return fmt.Sprintf("把「%s」最核心的痛点和评测指标捋清楚，然后叫 @Scout 去扒近一两年的代表作和局限性。", topic)
	case "literature_survey":
		return "由 @Scout 查全网论文和 ReadX 书库，重点盯住现有方法在哪失效、消融掉点在哪，把梳理结果写进 survey/literature_review.md 并登记真实引用。"
	case "hypothesis_ideation":
		return "由 @Architect 提出 3 个正交方向、不搞缝合的候选创新点，交给 @Scout 逐个反查撞车，再请 @Critic 像顶会审稿人一样毒舌预审并打分，最后由 @Chief 整理成提案卡交给用户拍板。"
	case "experiment_plan":
		return "由 @Architect 围绕选定的创新点，写出包含实验动机、系统架构与数学机制、分阶段训练与最小证伪探针、等预算/压力测试与消融矩阵、顶会论文构思及 5–7 步工程清单的完整实验方案白皮书（plan/experiment_plan.md）。"
	case "experiment_exec":
		return "由 @Engineer 根据 plan/experiment_plan.md 先列出可视化实验计划（update_experiment_plan），在隔离分支按步骤逐项实现并完成自检，再交给 @Runner 跑真实指标并请 @Critic 复核。"
	case "result_synthesis":
		return "由 Chief 汇总真实实验结果（results/experiment_results.md）并整理对比三线表，确认结果扎实后交给 @Writer 动笔或向用户交付。"
	case "manuscript_draft":
		return "由 @Writer 基于真实引用和实验数据写完 manuscript/manuscript.md 并做防幻觉核验，再和 @Critic 磨到满意，最后由 @Chief 收官总结。"
	default:
		return "接着往前推进这一步，说完结论记得交代下一位接棒的同伴。"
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
		g.GoalStage = NormalizeGoalStage(v)
	}
	if v := asString(args, "probeCmd"); v != "" {
		if g.PipelineMeta.ProbeCmd != v {
			g.PipelineMeta.ProbePassed = false
			g.PipelineMeta.LastRunKind = ""
		}
		g.PipelineMeta.ProbeCmd = v
	}
	if v := asString(args, "selectedIdeaId"); v != "" {
		g.PipelineMeta.SelectedIdeaID = v
		for _, c := range g.PipelineMeta.CandidateIdeas {
			if strings.EqualFold(c.ID, v) {
				g.PipelineMeta.SelectedIdeaTitle = c.Title
				break
			}
		}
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
		"probeCmd":         g.PipelineMeta.ProbeCmd,
		"inferredCommands": inferred,
		"frozenPaths":      g.FrozenPaths,
		"goalStage":        NormalizeGoalStage(g.GoalStage),
		"autoPilot":        g.AutoPilot,
		"pipelineStage":    g.PipelineStage,
	}, "{}")

	card := WidgetCard{
		ID:      newID("cfg"),
		Kind:    "config_receipt",
		Title:   "课题配置与硬件环境已对齐",
		Prompt:  fmt.Sprintf("目标：%s · 算力：%s", GoalStageHumanLabel(g.GoalStage), hwSummary),
		RawJSON: payloadJSON,
		Status:  "done",
	}
	trackNote := "已绑定本地代码仓，后面可以直接跑真实实验"
	if g.PipelineMeta.Track == "track_b_protocol" {
		trackNote = "暂未绑定代码仓，先做调研、构思创新点与预注册方案，绝不编造实验数字"
	}
	summary := fmt.Sprintf("配置已更新：%s；目标做到「%s」；当前硬件：%s（建议规模：%s）。",
		trackNote, GoalStageHumanLabel(g.GoalStage), hwSummary, hw.RecommendedScale)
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
		SenderName: "进度更新",
		Content:    fmt.Sprintf("进入「%s」%s", pipelineStageLabel(target), func() string { if summaryNote != "" { return " · " + summaryNote }; return "" }()),
		Status:     "done",
		CreatedAt:  nowISO(),
	}
	_ = e.store.InsertMessage(ctx, &sys)
	e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(ChatKindGroup), ChatID: g.ID, Payload: sys})

	// Stage transitions in research groups are driven deterministically by the single-baton relay chain;
	// only trigger an extra continuation when force-resumed from a milestone gate.
	if force && target != "completed" {
		continuationPrompt := fmt.Sprintf(
			"咱们已确认进入「%s」。接下来这一步：%s%s",
			pipelineStageLabel(target), pipelineStageGoal(target, g),
			func() string {
				if strings.TrimSpace(summaryNote) != "" {
					return "\n补充说明：" + strings.TrimSpace(summaryNote)
				}
				return ""
			}(),
		)
		go func(gid, prompt string) {
			_ = e.DispatchGroupMessage(context.Background(), gid, prompt, "进度更新")
		}(g.ID, continuationPrompt)
	}

	return fmt.Sprintf("已切到「%s」。", pipelineStageLabel(target)), nil, false, nil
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

// normalizeIdeaOrdinal extracts a 1-based ordinal index from common candidate ID variants
// ("idea-1", "idea_1", "idea 1", "cand-1", "方案1", "方案一", "1") so Scout/Critic updates never duplicate cards.
func normalizeIdeaOrdinal(raw string) int {
	s := strings.ToLower(strings.TrimSpace(raw))
	if s == "" {
		return 0
	}
	cnMap := map[string]int{
		"一": 1, "二": 2, "三": 3, "四": 4, "五": 5,
	}
	for _, prefix := range []string{"idea-", "idea_", "idea ", "idea", "cand-", "cand_", "candidate-", "candidate_", "方案 ", "方案", "点子 ", "点子", "候选 ", "候选", "#"} {
		if strings.HasPrefix(s, prefix) {
			s = strings.TrimSpace(strings.TrimPrefix(s, prefix))
			break
		}
	}
	if n, ok := cnMap[s]; ok {
		return n
	}
	if len(s) == 1 && s[0] >= '1' && s[0] <= '9' {
		return int(s[0] - '0')
	}
	return 0
}

func addTriedIdeaID(list []string, id string) []string {
	trimmed := strings.TrimSpace(id)
	if trimmed == "" {
		return list
	}
	for _, item := range list {
		if strings.EqualFold(strings.TrimSpace(item), trimmed) {
			return list
		}
	}
	return append(list, trimmed)
}

// SubmitIdeaCandidates upserts structured innovation candidates into the group's pipeline metadata,
// writes plan/innovation_proposals.md, and optionally emits an interactive idea_pitch widget card.
func (e *Engine) SubmitIdeaCandidates(ctx context.Context, groupID string, incoming []InnovationCandidate, emitCard bool) (string, []WidgetCard, error) {
	g, err := e.store.GetGroup(ctx, groupID)
	if err != nil || g == nil {
		return "", nil, fmt.Errorf("未找到科研课题群: %s", groupID)
	}
	if g.PipelineMeta == nil {
		g.PipelineMeta = &ResearchPipelineMeta{}
	}

	existing := append([]InnovationCandidate(nil), g.PipelineMeta.CandidateIdeas...)
	matchedExisting := map[int]bool{}
	for idx, inc := range incoming {
		inc.ID = strings.TrimSpace(inc.ID)
		inc.Title = strings.TrimSpace(inc.Title)
		if inc.ID == "" {
			inc.ID = fmt.Sprintf("idea-%d", idx+1)
		}
		if inc.Title == "" && inc.CoreMechanism != "" {
			inc.Title = firstLineClip(inc.CoreMechanism, 36)
		}
		matched := -1
		// 1. Exact ID or Title match
		for i := range existing {
			if strings.EqualFold(existing[i].ID, inc.ID) || (inc.Title != "" && strings.EqualFold(existing[i].Title, inc.Title)) {
				matched = i
				break
			}
		}
		// 2. Normalized ordinal match on ID ("idea_1" / "Idea 1" / "1" -> "idea-1")
		if matched < 0 {
			if ord := normalizeIdeaOrdinal(inc.ID); ord > 0 {
				for i := range existing {
					if normalizeIdeaOrdinal(existing[i].ID) == ord && !matchedExisting[i] {
						matched = i
						break
					}
				}
				if matched < 0 && ord-1 < len(existing) && !matchedExisting[ord-1] {
					matched = ord - 1
				}
			}
		}
		// 3. Substring title match when Scout/Critic prefixes e.g. "方案1：..."
		if matched < 0 && len([]rune(inc.Title)) >= 4 {
			incLower := strings.ToLower(inc.Title)
			for i := range existing {
				if matchedExisting[i] || len([]rune(existing[i].Title)) < 4 {
					continue
				}
				exLower := strings.ToLower(existing[i].Title)
				if strings.Contains(incLower, exLower) || strings.Contains(exLower, incLower) {
					matched = i
					break
				}
			}
		}
		// 4. Positional fallback when incoming count matches existing count
		if matched < 0 && len(existing) > 0 && len(incoming) == len(existing) && idx < len(existing) && !matchedExisting[idx] {
			matched = idx
		}

		if matched >= 0 {
			matchedExisting[matched] = true
			existing[matched] = mergeInnovationCandidate(existing[matched], inc)
		} else {
			if ord := normalizeIdeaOrdinal(inc.ID); ord > 0 {
				inc.ID = fmt.Sprintf("idea-%d", ord)
			}
			if inc.NoveltyStatus == "" {
				inc.NoveltyStatus = "unchecked"
			}
			existing = append(existing, inc)
		}
	}
	g.PipelineMeta.CandidateIdeas = existing

	// Persist human-readable plan/innovation_proposals.md in group workspace.
	wsRoot := groupWorkspaceRoot(e, g)
	_ = os.MkdirAll(filepath.Join(wsRoot, "plan"), 0o755)
	_ = os.WriteFile(filepath.Join(wsRoot, "plan", "innovation_proposals.md"), []byte(formatInnovationProposalsMarkdown(g)), 0o644)

	if err := e.store.SaveGroup(ctx, *g); err != nil {
		return "", nil, err
	}
	e.publishRoster(ctx)

	var widgets []WidgetCard
	if emitCard && len(existing) > 0 {
		widgets = []WidgetCard{BuildIdeaPitchCard(g)}
	}
	summary := fmt.Sprintf("已登记/更新 %d 个候选创新点，并同步到 plan/innovation_proposals.md。", len(existing))
	if emitCard {
		summary += " 提案对比卡已发到群里，等你拍板选方案。"
	}
	return summary, widgets, nil
}

func mergeInnovationCandidate(base, patch InnovationCandidate) InnovationCandidate {
	if base.ID == "" && patch.ID != "" {
		base.ID = patch.ID
	}
	if patch.Title != "" {
		base.Title = patch.Title
	}
	if patch.Axis != "" {
		base.Axis = patch.Axis
	}
	if patch.TargetFailure != "" {
		base.TargetFailure = patch.TargetFailure
	}
	if patch.BrokenAssumption != "" {
		base.BrokenAssumption = patch.BrokenAssumption
	}
	if patch.CoreMechanism != "" {
		base.CoreMechanism = patch.CoreMechanism
	}
	if patch.ComputeFootprint != "" {
		base.ComputeFootprint = patch.ComputeFootprint
	}
	if patch.MinimalProbe != "" {
		base.MinimalProbe = patch.MinimalProbe
	}
	if len(patch.CollisionQueries) > 0 {
		base.CollisionQueries = patch.CollisionQueries
	}
	if patch.NoveltyStatus != "" && patch.NoveltyStatus != "unchecked" {
		base.NoveltyStatus = strings.ToLower(strings.TrimSpace(patch.NoveltyStatus))
	} else if base.NoveltyStatus == "" {
		base.NoveltyStatus = "unchecked"
	}
	if len(patch.ClosestCompetitors) > 0 {
		base.ClosestCompetitors = patch.ClosestCompetitors
	}
	if patch.NoveltySummary != "" {
		base.NoveltySummary = patch.NoveltySummary
	}
	if patch.CriticScore > 0 {
		base.CriticScore = patch.CriticScore
	}
	if len(patch.CriticScores) > 0 {
		if base.CriticScores == nil {
			base.CriticScores = map[string]float64{}
		}
		for k, v := range patch.CriticScores {
			base.CriticScores[k] = v
		}
	}
	if patch.CriticVerdict != "" {
		base.CriticVerdict = strings.ToLower(strings.TrimSpace(patch.CriticVerdict))
	}
	if patch.CriticComment != "" {
		base.CriticComment = patch.CriticComment
	}
	if patch.RejectionRisk != "" {
		base.RejectionRisk = patch.RejectionRisk
	}
	if len(patch.SupportingCiteKeys) > 0 {
		base.SupportingCiteKeys = patch.SupportingCiteKeys
	}
	return base
}

func noveltyLabelCN(status string) string {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "green":
		return "🟢 明确空白"
	case "yellow":
		return "🟡 邻域迁移（需突出差异）"
	case "red":
		return "🔴 高度撞车（建议淘汰）"
	default:
		return "⚪ 待查重"
	}
}

func axisLabelCN(axis string) string {
	switch strings.ToLower(strings.TrimSpace(axis)) {
	case "representation":
		return "表征 / 归纳偏置层"
	case "optimization":
		return "优化 / 监督信号层"
	case "inference":
		return "推理 / 轻量适配层"
	default:
		return axis
	}
}

func formatInnovationProposalsMarkdown(g *Group) string {
	var sb strings.Builder
	title := g.Name
	if g.PipelineMeta != nil && strings.TrimSpace(g.PipelineMeta.TopicTitle) != "" {
		title = g.PipelineMeta.TopicTitle
	}
	sb.WriteString("# 候选创新点对比提案 · " + title + "\n\n")
	if g.PipelineMeta == nil || len(g.PipelineMeta.CandidateIdeas) == 0 {
		sb.WriteString("（暂无候选创新点）\n")
		return sb.String()
	}
	for i, c := range g.PipelineMeta.CandidateIdeas {
		sb.WriteString(fmt.Sprintf("## %d. %s (`%s`)\n", i+1, c.Title, c.ID))
		if c.Axis != "" {
			sb.WriteString("- **切入维度**：" + axisLabelCN(c.Axis) + "\n")
		}
		if c.TargetFailure != "" {
			sb.WriteString("- **瞄准的痛点**：" + c.TargetFailure + "\n")
		}
		if c.BrokenAssumption != "" {
			sb.WriteString("- **打破的旧假设**：" + c.BrokenAssumption + "\n")
		}
		sb.WriteString("- **核心机制**：" + c.CoreMechanism + "\n")
		if c.ComputeFootprint != "" {
			sb.WriteString("- **算力与改码成本**：" + c.ComputeFootprint + "\n")
		}
		if c.MinimalProbe != "" {
			sb.WriteString("- **最小证伪探针**：" + c.MinimalProbe + "\n")
		}
		sb.WriteString("- **查重结果**：" + noveltyLabelCN(c.NoveltyStatus))
		if c.NoveltySummary != "" {
			sb.WriteString(" — " + c.NoveltySummary)
		}
		sb.WriteString("\n")
		if len(c.ClosestCompetitors) > 0 {
			sb.WriteString("- **最接近竞品**：" + strings.Join(c.ClosestCompetitors, "；") + "\n")
		}
		if c.CriticScore > 0 || c.CriticComment != "" {
			sb.WriteString(fmt.Sprintf("- **审稿预审**：%.1f/10 (%s) — %s\n", c.CriticScore, emptyOr(c.CriticVerdict, "待定"), c.CriticComment))
		}
		if c.RejectionRisk != "" {
			sb.WriteString("- **最大拒稿风险**：" + c.RejectionRisk + "\n")
		}
		sb.WriteString("\n")
	}
	return sb.String()
}

// BuildIdeaPitchCard constructs the interactive IdeaPitchCard widget for the group's candidate ideas.
func BuildIdeaPitchCard(g *Group) WidgetCard {
	meta := g.PipelineMeta
	if meta == nil {
		meta = &ResearchPipelineMeta{}
	}
	payload := map[string]any{
		"groupId":         g.ID,
		"topicTitle":      emptyOr(meta.TopicTitle, emptyOr(g.TopicGoal, g.Name)),
		"candidates":      meta.CandidateIdeas,
		"selectedIdeaId":  meta.SelectedIdeaID,
		"goalStage":       NormalizeGoalStage(g.GoalStage),
		"hardwareSummary": meta.HardwareSummary,
		"track":           emptyOr(meta.Track, "track_b_protocol"),
		"ideationRound":   meta.IdeationRound,
	}
	status := "pending"
	answer := ""
	if meta.SelectedIdeaID != "" && meta.IdeationPhase == "selected" {
		status = "answered"
		answer = "已选定：" + emptyOr(meta.SelectedIdeaTitle, meta.SelectedIdeaID)
	}
	return WidgetCard{
		ID:      "idea_pitch_" + newID("wgt"),
		Kind:    "idea_pitch",
		Title:   "候选创新点提案（已完成查重与审稿预审）",
		Prompt:  "挑一个你最看好的点子继续设计实验，或者一键存进 ReadX 灵感画布；想微调也可以直接在群里说。",
		RawJSON: marshalJSON(payload, "{}"),
		Status:  status,
		Answer:  answer,
	}
}

func writeSelectedIdeaMarkdown(wsRoot string, chosen *InnovationCandidate, extraNote string) {
	if chosen == nil || wsRoot == "" {
		return
	}
	_ = os.MkdirAll(filepath.Join(wsRoot, "plan"), 0o755)
	var md strings.Builder
	md.WriteString(fmt.Sprintf("# 已拍板创新点：%s (`%s`)\n\n", chosen.Title, chosen.ID))
	if chosen.Axis != "" {
		md.WriteString("- **切入维度**：" + axisLabelCN(chosen.Axis) + "\n")
	}
	if chosen.TargetFailure != "" {
		md.WriteString("- **解决的痛点**：" + chosen.TargetFailure + "\n")
	}
	if chosen.BrokenAssumption != "" {
		md.WriteString("- **打破的旧假设**：" + chosen.BrokenAssumption + "\n")
	}
	md.WriteString("- **核心机制**：" + chosen.CoreMechanism + "\n")
	if chosen.ComputeFootprint != "" {
		md.WriteString("- **算力与改码预估**：" + chosen.ComputeFootprint + "\n")
	}
	if chosen.MinimalProbe != "" {
		md.WriteString("- **最小证伪探针**：" + chosen.MinimalProbe + "\n")
	}
	if len(chosen.ClosestCompetitors) > 0 {
		md.WriteString("- **最接近竞品**：" + strings.Join(chosen.ClosestCompetitors, "；") + "\n")
	}
	if chosen.CriticComment != "" {
		md.WriteString("- **审稿预审意见**：" + chosen.CriticComment + "\n")
	}
	if chosen.RejectionRisk != "" {
		md.WriteString("- **需重点防备的拒稿风险**：" + chosen.RejectionRisk + "\n")
	}
	if strings.TrimSpace(extraNote) != "" {
		md.WriteString("\n## 研究者补充要求\n" + strings.TrimSpace(extraNote) + "\n")
	}
	_ = os.WriteFile(filepath.Join(wsRoot, "plan", "selected_idea.md"), []byte(md.String()), 0o644)
}

// syncLatestIdeaPitchWidget updates the most recent idea_pitch widget in the group chat
// so both button-click and plain-text selection highlight the chosen candidate card immediately.
func (e *Engine) syncLatestIdeaPitchWidget(ctx context.Context, g *Group, answerSummary string) {
	if g == nil {
		return
	}
	partID := emptyOr(g.CurrentPartID, "part_1")
	msgs, err := e.store.ListMessages(ctx, ChatKindGroup, g.ID, partID, 20)
	if err != nil || len(msgs) == 0 {
		return
	}
	for i := len(msgs) - 1; i >= 0; i-- {
		m := msgs[i]
		updatedIdx := -1
		for j := range m.Widgets {
			if m.Widgets[j].Kind == "idea_pitch" {
				updatedIdx = j
				break
			}
		}
		if updatedIdx < 0 {
			continue
		}
		fresh := BuildIdeaPitchCard(g)
		fresh.ID = m.Widgets[updatedIdx].ID
		fresh.Status = "answered"
		fresh.Answer = emptyOr(answerSummary, fresh.Answer)
		fresh.AnsweredAt = nowISO()
		m.Widgets[updatedIdx] = fresh
		if e.store.UpdateMessage(ctx, &m) == nil {
			e.bus.Publish(SSEEvent{
				Type:       "message",
				ChatKind:   string(ChatKindGroup),
				ChatID:     g.ID,
				PartID:     m.PartID,
				SessionKey: BuildSessionKey(ChatKindGroup, g.ID, m.PartID),
				BotID:      m.SenderID,
				MessageID:  m.ID,
				Payload:    m,
			})
		}
		return
	}
}

func pickPrimaryCandidate(candidates []InnovationCandidate) *InnovationCandidate {
	if len(candidates) == 0 {
		return nil
	}
	for i := range candidates {
		v := strings.ToLower(strings.TrimSpace(candidates[i].CriticVerdict))
		if v == "primary" && !strings.EqualFold(candidates[i].NoveltyStatus, "red") {
			return &candidates[i]
		}
	}
	bestIdx := -1
	bestScore := -1.0
	for i, c := range candidates {
		v := strings.ToLower(strings.TrimSpace(c.CriticVerdict))
		if v == "rejected" || v == "falsified" || strings.EqualFold(c.NoveltyStatus, "red") {
			continue
		}
		if c.CriticScore > bestScore {
			bestScore = c.CriticScore
			bestIdx = i
		}
	}
	if bestIdx >= 0 {
		return &candidates[bestIdx]
	}
	return &candidates[0]
}

// PickFallbackCandidate selects the next unattempted non-rejected idea for the Pivot loop.
func PickFallbackCandidate(g *Group) *InnovationCandidate {
	if g == nil || g.PipelineMeta == nil || len(g.PipelineMeta.CandidateIdeas) == 0 {
		return nil
	}
	tried := map[string]bool{}
	if cur := strings.ToLower(strings.TrimSpace(g.PipelineMeta.SelectedIdeaID)); cur != "" {
		tried[cur] = true
	}
	for _, id := range g.PipelineMeta.TriedIdeaIDs {
		if k := strings.ToLower(strings.TrimSpace(id)); k != "" {
			tried[k] = true
		}
	}
	isEligible := func(c *InnovationCandidate) bool {
		if c == nil {
			return false
		}
		if tried[strings.ToLower(strings.TrimSpace(c.ID))] {
			return false
		}
		v := strings.ToLower(strings.TrimSpace(c.CriticVerdict))
		if v == "rejected" || v == "falsified" || strings.EqualFold(c.NoveltyStatus, "red") {
			return false
		}
		return true
	}
	for i := range g.PipelineMeta.CandidateIdeas {
		c := &g.PipelineMeta.CandidateIdeas[i]
		if isEligible(c) && strings.EqualFold(c.CriticVerdict, "fallback") {
			return c
		}
	}
	var best *InnovationCandidate
	for i := range g.PipelineMeta.CandidateIdeas {
		c := &g.PipelineMeta.CandidateIdeas[i]
		if !isEligible(c) {
			continue
		}
		if best == nil || c.CriticScore > best.CriticScore {
			best = c
		}
	}
	return best
}

// SelectInnovationIdea locks a chosen candidate idea, writes plan/selected_idea.md,
// upgrades goalStage if requested, and optionally dispatches @Architect into experiment_plan.
func (e *Engine) SelectInnovationIdea(ctx context.Context, groupID, ideaID, nextGoalStage, extraNote string, triggerDispatch bool) (string, error) {
	g, err := e.store.GetGroup(ctx, groupID)
	if err != nil || g == nil {
		return "", fmt.Errorf("未找到科研课题群: %s", groupID)
	}
	if g.PipelineMeta == nil {
		g.PipelineMeta = &ResearchPipelineMeta{}
	}
	var chosen *InnovationCandidate
	trimmedID := strings.TrimSpace(ideaID)
	if trimmedID == "" || strings.EqualFold(trimmedID, "auto") {
		chosen = pickPrimaryCandidate(g.PipelineMeta.CandidateIdeas)
	} else {
		for i := range g.PipelineMeta.CandidateIdeas {
			c := &g.PipelineMeta.CandidateIdeas[i]
			if strings.EqualFold(c.ID, trimmedID) || strings.EqualFold(c.Title, trimmedID) {
				chosen = c
				break
			}
		}
		if chosen == nil {
			if ord := normalizeIdeaOrdinal(trimmedID); ord > 0 {
				for i := range g.PipelineMeta.CandidateIdeas {
					if normalizeIdeaOrdinal(g.PipelineMeta.CandidateIdeas[i].ID) == ord {
						chosen = &g.PipelineMeta.CandidateIdeas[i]
						break
					}
				}
				if chosen == nil && ord-1 < len(g.PipelineMeta.CandidateIdeas) {
					chosen = &g.PipelineMeta.CandidateIdeas[ord-1]
				}
			}
		}
	}
	if chosen == nil {
		return "", fmt.Errorf("未找到对应的候选创新点: %s", ideaID)
	}

	g.PipelineMeta.SelectedIdeaID = chosen.ID
	g.PipelineMeta.SelectedIdeaTitle = chosen.Title
	g.PipelineMeta.TriedIdeaIDs = addTriedIdeaID(g.PipelineMeta.TriedIdeaIDs, chosen.ID)
	g.PipelineMeta.IdeationPhase = "selected"
	g.PipelineMeta.ProbePassed = false
	g.PipelineMeta.LastRunKind = ""
	if strings.TrimSpace(nextGoalStage) != "" {
		g.GoalStage = NormalizeGoalStage(nextGoalStage)
	} else if NormalizeGoalStage(g.GoalStage) == "ideation" {
		g.GoalStage = "survey_and_plan"
	}
	g.PipelineStage = "experiment_plan"

	// Write plan/selected_idea.md
	wsRoot := groupWorkspaceRoot(e, g)
	writeSelectedIdeaMarkdown(wsRoot, chosen, extraNote)

	if err := e.store.SaveGroup(ctx, *g); err != nil {
		return "", err
	}
	msgText := fmt.Sprintf("已拍板采纳方案「%s」，接下来按「%s」继续推进。", chosen.Title, GoalStageHumanLabel(g.GoalStage))
	e.syncLatestIdeaPitchWidget(ctx, g, msgText)
	e.publishRoster(ctx)

	if triggerDispatch {
		sys := Message{
			ID:         newID("sys"),
			ChatKind:   ChatKindGroup,
			ChatID:     g.ID,
			PartID:     emptyOr(g.CurrentPartID, "part_1"),
			SenderKind: "system",
			SenderName: "已选定创新点",
			Content:    msgText,
			Status:     "done",
			CreatedAt:  nowISO(),
		}
		_ = e.store.InsertMessage(ctx, &sys)
		e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(ChatKindGroup), ChatID: g.ID, Payload: sys})

		kickoff := fmt.Sprintf("@Architect 就按方案「%s」（`%s`）往下做吧，核心机制：%s。请你在 plan/experiment_plan.md 写出完整的顶会级实验方案白皮书（涵盖：一、实验动机含主流缺陷表与核心科学假设；二、实验方法含 ASCII 总体架构图、逐模块数学方程、硬件显存解耦训练策略、5%%–10%% 算力最小证伪探针及供 @Engineer 逐步执行的 5–7 步工程实现清单；三、实验设计含等预算/压力测试基准、四大阵营防审稿基线表、帕累托指标与 Ab1–Ab6 消融矩阵；四、顶会论文构思含双语题目、核心贡献、Fig.1–5 图表规划与审稿防线；若已绑代码仓请调用 configure_research_pipeline 登记 probeCmd）。", chosen.Title, chosen.ID, chosen.CoreMechanism)
		if strings.TrimSpace(extraNote) != "" {
			kickoff += "\n另外注意一下我的补充想法：" + strings.TrimSpace(extraNote)
		}
		go func(gid, prompt string) {
			_ = e.DispatchGroupMessage(context.Background(), gid, prompt, "用户")
		}(g.ID, kickoff)
	}
	return msgText, nil
}

// PivotToFallbackIdea switches the group from a falsified hypothesis to its reserved fallback candidate.
func (e *Engine) PivotToFallbackIdea(ctx context.Context, groupID, falsificationReason string) (*InnovationCandidate, error) {
	g, err := e.store.GetGroup(ctx, groupID)
	if err != nil || g == nil {
		return nil, fmt.Errorf("未找到科研课题群: %s", groupID)
	}
	if g.PipelineMeta == nil {
		g.PipelineMeta = &ResearchPipelineMeta{}
	}
	maxPivots := g.PipelineMeta.MaxPivots
	if maxPivots <= 0 {
		maxPivots = 2
	}
	if g.PipelineMeta.PivotCount >= maxPivots {
		return nil, fmt.Errorf("已达到最大转向次数 (%d)", maxPivots)
	}
	prevID := strings.TrimSpace(g.PipelineMeta.SelectedIdeaID)
	if prevID != "" {
		g.PipelineMeta.TriedIdeaIDs = addTriedIdeaID(g.PipelineMeta.TriedIdeaIDs, prevID)
		for i := range g.PipelineMeta.CandidateIdeas {
			if strings.EqualFold(g.PipelineMeta.CandidateIdeas[i].ID, prevID) {
				g.PipelineMeta.CandidateIdeas[i].CriticVerdict = "falsified"
				break
			}
		}
	}
	fallback := PickFallbackCandidate(g)
	g.PipelineMeta.PivotCount++
	g.PipelineMeta.ProbeCmd = ""
	g.PipelineMeta.ProbePassed = false
	g.PipelineMeta.LastRunKind = ""
	g.PipelineMeta.ExecutionPlan = nil
	g.PipelineStage = "experiment_plan"

	wsRoot := groupWorkspaceRoot(e, g)
	if fallback != nil {
		g.PipelineMeta.SelectedIdeaID = fallback.ID
		g.PipelineMeta.SelectedIdeaTitle = fallback.Title
		g.PipelineMeta.TriedIdeaIDs = addTriedIdeaID(g.PipelineMeta.TriedIdeaIDs, fallback.ID)
		g.PipelineMeta.LastStageNote = fmt.Sprintf("原假设在实测中未达预期，已转向备选方案「%s」", fallback.Title)
		writeSelectedIdeaMarkdown(wsRoot, fallback, "由上一轮探针/实测证伪后自动切换至此备选方案；失败原因："+emptyOr(falsificationReason, "未能超越基线"))
	} else {
		g.PipelineMeta.LastStageNote = "原假设在探针实测中被证伪，回到方案层修正机制"
	}
	_ = os.MkdirAll(filepath.Join(wsRoot, "plan"), 0o755)
	_ = os.WriteFile(filepath.Join(wsRoot, "plan", "innovation_proposals.md"), []byte(formatInnovationProposalsMarkdown(g)), 0o644)

	_ = os.MkdirAll(filepath.Join(wsRoot, "results"), 0o755)
	pivotLogPath := filepath.Join(wsRoot, "results", "pivot_log.md")
	entry := fmt.Sprintf("\n### 第 %d 次转向（%s）\n- 失败原因：%s\n- 新选方案：%s\n",
		g.PipelineMeta.PivotCount, nowISO(), emptyOr(falsificationReason, "探针或实测未能超越基线"),
		func() string {
			if fallback != nil {
				return fallback.Title + " (" + fallback.ID + ")"
			}
			return "基于失败现象重新修正机制"
		}())
	prev, _ := os.ReadFile(pivotLogPath)
	_ = os.WriteFile(pivotLogPath, append(prev, []byte(entry)...), 0o644)

	if err := e.store.SaveGroup(ctx, *g); err != nil {
		return nil, err
	}
	e.publishRoster(ctx)
	return fallback, nil
}

// DetectIdeaSelectionFromReply checks if a user's plain chat reply picks one of the pitched candidates.
func DetectIdeaSelectionFromReply(room *Group, text string) (ideaID string, upgradeGoal string) {
	if room == nil || room.PipelineMeta == nil || len(room.PipelineMeta.CandidateIdeas) == 0 {
		return "", ""
	}
	trimmed := strings.TrimSpace(text)
	lower := strings.ToLower(trimmed)
	if trimmed == "" {
		return "", ""
	}
	pickVerbs := []string{"选", "采纳", "就按", "就用", "用第", "按第", "采用", "继续", "推进", "拍板", "定第", "pick", "choose", "select"}
	hasVerb := false
	for _, v := range pickVerbs {
		if strings.Contains(lower, v) {
			hasVerb = true
			break
		}
	}
	if !hasVerb {
		return "", ""
	}

	cands := room.PipelineMeta.CandidateIdeas
	for _, c := range cands {
		if c.ID != "" && strings.Contains(lower, strings.ToLower(c.ID)) {
			ideaID = c.ID
			break
		}
		if len([]rune(c.Title)) >= 4 && strings.Contains(lower, strings.ToLower(c.Title)) {
			ideaID = c.ID
			break
		}
	}
	if ideaID == "" {
		indexHints := []struct {
			idx      int
			patterns []string
		}{
			{0, []string{"第一个", "第1个", "方案1", "方案 1", "方案一", "点子1", "点子 1", "点子一", "候选1", "idea 1"}},
			{1, []string{"第二个", "第2个", "方案2", "方案 2", "方案二", "点子2", "点子 2", "点子二", "候选2", "idea 2"}},
			{2, []string{"第三个", "第3个", "方案3", "方案 3", "方案三", "点子3", "点子 3", "点子三", "候选3", "idea 3"}},
		}
		for _, h := range indexHints {
			if h.idx >= len(cands) {
				continue
			}
			for _, pat := range h.patterns {
				if strings.Contains(lower, pat) {
					ideaID = cands[h.idx].ID
					break
				}
			}
			if ideaID != "" {
				break
			}
		}
	}
	if ideaID == "" {
		return "", ""
	}
	if strings.Contains(lower, "初稿") || strings.Contains(lower, "论文") || strings.Contains(lower, "全流程") {
		upgradeGoal = "manuscript_draft"
	} else if strings.Contains(lower, "跑实验") || strings.Contains(lower, "做实验") || strings.Contains(lower, "实测") {
		upgradeGoal = "experiment_only"
	} else {
		upgradeGoal = "survey_and_plan"
	}
	return ideaID, upgradeGoal
}

// SaveCandidateToIdeaCanvas bridges a ReadX Lab candidate idea (or manual idea input) into ReadX's ResearchIdeas store.
func (e *Engine) SaveCandidateToIdeaCanvas(ctx context.Context, groupID, ideaID string, manual *ResearchIdeaSaveInput) (map[string]any, error) {
	if e.hooks.SaveResearchIdea == nil {
		return nil, fmt.Errorf("当前环境未连接 ReadX 灵感画布存储")
	}
	g, err := e.store.GetGroup(ctx, groupID)
	if err != nil || g == nil {
		return nil, fmt.Errorf("未找到科研课题群: %s", groupID)
	}
	var input ResearchIdeaSaveInput
	var citeKeys []string
	if manual != nil && strings.TrimSpace(manual.Question) != "" {
		input = *manual
	} else {
		if g.PipelineMeta == nil || len(g.PipelineMeta.CandidateIdeas) == 0 {
			return nil, fmt.Errorf("当前课题群还没有可保存的候选创新点")
		}
		var target *InnovationCandidate
		trimmedID := strings.TrimSpace(ideaID)
		if trimmedID == "" {
			target = pickPrimaryCandidate(g.PipelineMeta.CandidateIdeas)
		} else {
			for i := range g.PipelineMeta.CandidateIdeas {
				if strings.EqualFold(g.PipelineMeta.CandidateIdeas[i].ID, trimmedID) {
					target = &g.PipelineMeta.CandidateIdeas[i]
					break
				}
			}
		}
		if target == nil {
			return nil, fmt.Errorf("未找到候选创新点: %s", ideaID)
		}
		topic := emptyOr(g.TopicGoal, g.Name)
		input = ResearchIdeaSaveInput{
			Question:    fmt.Sprintf("[%s] %s", firstLineClip(topic, 28), target.Title),
			Observation: strings.TrimSpace(strings.Join(nonEmptyStrings(target.TargetFailure, "旧假设："+target.BrokenAssumption, target.NoveltySummary), "\n")),
			Hypothesis:  target.CoreMechanism,
			Method:      strings.TrimSpace(strings.Join(nonEmptyStrings(axisLabelCN(target.Axis), target.CoreMechanism, "算力评估："+target.ComputeFootprint), "\n")),
			Experiment:  strings.TrimSpace(strings.Join(nonEmptyStrings("最小探针："+target.MinimalProbe, "审稿预审："+target.CriticComment, "风险提示："+target.RejectionRisk), "\n")),
			Status:      "Idea",
		}
		if strings.EqualFold(g.PipelineMeta.SelectedIdeaID, target.ID) {
			input.Status = "Planned"
		}
		citeKeys = target.SupportingCiteKeys
	}

	// Attach verified citations from this group as "研究建议" evidence entries.
	if len(input.Evidence) == 0 {
		citations, _ := e.store.ListVerifiedCitations(ctx, groupID)
		citeSet := map[string]bool{}
		for _, k := range citeKeys {
			citeSet[strings.ToLower(strings.TrimSpace(k))] = true
		}
		for _, c := range citations {
			if len(citeSet) > 0 && !citeSet[strings.ToLower(strings.TrimSpace(c.CiteKey))] {
				continue
			}
			ref := c.Title
			if c.DOI != "" {
				ref += " (DOI: " + c.DOI + ")"
			} else if c.ArxivID != "" {
				ref += " (arXiv:" + c.ArxivID + ")"
			}
			input.Evidence = append(input.Evidence, ResearchIdeaEvidenceInput{
				PaperKey:   c.DocKey,
				PaperTitle: c.Title,
				Origin:     "研究建议",
				Excerpt:    fmt.Sprintf("已核验引用 [@%s] (%d, %s): %s", c.CiteKey, c.Year, emptyOr(c.Venue, "arXiv"), ref),
			})
			if len(input.Evidence) >= 5 {
				break
			}
		}
	}
	return e.hooks.SaveResearchIdea(ctx, input)
}

func nonEmptyStrings(items ...string) []string {
	out := make([]string, 0, len(items))
	for _, s := range items {
		t := strings.TrimSpace(s)
		if t != "" && !strings.HasSuffix(t, "：") {
			out = append(out, t)
		}
	}
	return out
}

// NormalizePlanStepStatus maps model status variants to canonical ExecutionPlanStep statuses:
// pending | in_progress | completed | error.
func NormalizePlanStepStatus(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "in_progress", "in-progress", "inprogress", "running", "active", "working", "doing", "current":
		return "in_progress"
	case "completed", "complete", "done", "ok", "passed", "success", "finished":
		return "completed"
	case "error", "failed", "blocked":
		return "error"
	default:
		return "pending"
	}
}

// BuildExecutionPlanCard renders an ExecutionPlan as an inline "execution_plan" WidgetCard.
func BuildExecutionPlanCard(plan ExecutionPlan) WidgetCard {
	allDone := len(plan.Steps) > 0
	hasError := false
	for _, st := range plan.Steps {
		if st.Status != "completed" {
			allDone = false
		}
		if st.Status == "error" {
			hasError = true
		}
	}
	cardStatus := "pending"
	if allDone {
		cardStatus = "done"
	} else if hasError {
		cardStatus = "error"
	}
	id := "exec_plan"
	if strings.TrimSpace(plan.PlanID) != "" {
		id = "exec_plan_" + strings.TrimSpace(plan.PlanID)
	}
	return WidgetCard{
		ID:      id,
		Kind:    "execution_plan",
		Title:   plan.Title,
		RawJSON: marshalJSON(plan, "{}"),
		Status:  cardStatus,
	}
}

// UpdateExperimentPlan creates or updates the step-by-step Engineer execution checklist,
// writes plan/execution_checklist.md, persists group.PipelineMeta.ExecutionPlan, and returns the updated widget.
func (e *Engine) UpdateExperimentPlan(ctx context.Context, room *Group, bot Bot, workID string, args map[string]any) (ExecutionPlan, WidgetCard, string, error) {
	rawSteps, _ := args["steps"].([]any)
	steps := make([]ExecutionPlanStep, 0, len(rawSteps))
	seenInProgress := false
	doneCount := 0
	activeTitle := ""
	for i, item := range rawSteps {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		title := strings.TrimSpace(asString(m, "title"))
		if title == "" {
			title = strings.TrimSpace(asString(m, "label"))
		}
		if title == "" {
			title = strings.TrimSpace(asString(m, "text"))
		}
		if title == "" {
			continue
		}
		sid := strings.TrimSpace(asString(m, "id"))
		if sid == "" {
			sid = fmt.Sprintf("step-%d", i+1)
		}
		st := NormalizePlanStepStatus(asString(m, "status"))
		if st == "in_progress" {
			if seenInProgress {
				st = "pending"
			} else {
				seenInProgress = true
				activeTitle = title
			}
		}
		if st == "completed" {
			doneCount++
		}
		steps = append(steps, ExecutionPlanStep{
			ID:     sid,
			Title:  title,
			Status: st,
			Detail: strings.TrimSpace(asString(m, "detail")),
		})
	}
	if len(steps) == 0 {
		return ExecutionPlan{}, WidgetCard{}, "", fmt.Errorf("update_experiment_plan 至少需要包含 1 个有效步骤（steps）")
	}

	planID := newID("eplan")
	planTitle := strings.TrimSpace(asString(args, "title"))
	srcPath := strings.TrimSpace(asString(args, "sourcePath"))
	if srcPath == "" {
		srcPath = "plan/experiment_plan.md"
	}

	var latestGroup *Group
	if room != nil {
		if g, gErr := e.store.GetGroup(ctx, room.ID); gErr == nil && g != nil {
			latestGroup = g
		} else {
			latestGroup = room
		}
		if latestGroup.PipelineMeta != nil && latestGroup.PipelineMeta.ExecutionPlan != nil {
			prev := latestGroup.PipelineMeta.ExecutionPlan
			if prev.PlanID != "" && (workID == "" || prev.WorkID == "" || prev.WorkID == workID) {
				planID = prev.PlanID
			}
			if planTitle == "" {
				planTitle = prev.Title
			}
		}
	}

	plan := ExecutionPlan{
		PlanID:     planID,
		WorkID:     workID,
		Title:      planTitle,
		SourcePath: srcPath,
		UpdatedBy:  emptyOr(bot.Name, bot.ID),
		UpdatedAt:  nowISO(),
		Steps:      steps,
	}

	if latestGroup != nil {
		if latestGroup.PipelineMeta == nil {
			latestGroup.PipelineMeta = &ResearchPipelineMeta{}
		}
		cp := plan
		latestGroup.PipelineMeta.ExecutionPlan = &cp
		_ = e.store.SaveGroup(ctx, *latestGroup)
		wsRoot := groupWorkspaceRoot(e, latestGroup)
		_ = os.MkdirAll(filepath.Join(wsRoot, "plan"), 0o755)
		_ = os.WriteFile(filepath.Join(wsRoot, "plan", "execution_checklist.md"), []byte(formatExecutionPlanMarkdown(plan)), 0o644)
		e.publishRoster(ctx)
	} else {
		roots := botWorkspaceRoots(e, bot, nil)
		if len(roots) > 0 {
			_ = os.MkdirAll(filepath.Join(roots[0], "plan"), 0o755)
			_ = os.WriteFile(filepath.Join(roots[0], "plan", "execution_checklist.md"), []byte(formatExecutionPlanMarkdown(plan)), 0o644)
		}
	}

	card := BuildExecutionPlanCard(plan)
	summary := fmt.Sprintf("实验计划已更新（已完成 %d/%d 步）", doneCount, len(steps))
	if activeTitle != "" {
		summary += " · 当前执行：" + activeTitle
	}
	return plan, card, summary, nil
}

func formatExecutionPlanMarkdown(plan ExecutionPlan) string {
	var sb strings.Builder
	title := emptyOr(plan.Title, "工程师实验落地计划")
	sb.WriteString("# " + title + "\n\n")
	if plan.SourcePath != "" {
		sb.WriteString("- 依据方案：`" + plan.SourcePath + "`\n")
	}
	sb.WriteString("- 最近更新：" + plan.UpdatedAt + " (" + plan.UpdatedBy + ")\n\n")
	for i, st := range plan.Steps {
		mark := "[ ]"
		switch st.Status {
		case "completed":
			mark = "[x]"
		case "in_progress":
			mark = "[~]"
		case "error":
			mark = "[!]"
		}
		line := fmt.Sprintf("%d. %s %s", i+1, mark, st.Title)
		if st.Detail != "" {
			line += " — " + st.Detail
		}
		sb.WriteString(line + "\n")
	}
	return sb.String()
}

// ParseExperimentSpecSummary extracts structured whitepaper metadata from plan/experiment_plan.md.
func ParseExperimentSpecSummary(relPath, content string) ExperimentSpecSummary {
	cleanPath := strings.TrimPrefix(filepath.ToSlash(filepath.Clean(strings.TrimSpace(relPath))), "./")
	if cleanPath == "" || cleanPath == "." {
		cleanPath = "plan/experiment_plan.md"
	}
	title := "实验方案白皮书"
	var positioning, hypothesis string
	var sections []string
	var stepPreview []string

	lines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")
	inCodeBlock := false
	inEngineerSteps := false
	stepBulletRe := regexp.MustCompile(`^(?:\d+[\.\)]|[-*])\s+(.+)$`)
	stripMd := func(s string) string {
		s = strings.TrimSpace(s)
		s = strings.ReplaceAll(s, "**", "")
		s = strings.ReplaceAll(s, "`", "")
		return strings.TrimSpace(s)
	}

	for _, rawLine := range lines {
		line := strings.TrimSpace(rawLine)
		if strings.HasPrefix(line, "```") {
			inCodeBlock = !inCodeBlock
			continue
		}
		if inCodeBlock || line == "" {
			continue
		}
		if strings.HasPrefix(line, "# ") && title == "实验方案白皮书" {
			title = stripMd(strings.TrimPrefix(line, "# "))
			continue
		}
		if strings.HasPrefix(line, ">") {
			q := stripMd(strings.TrimLeft(line, "> "))
			if strings.Contains(q, "文档定位") && positioning == "" {
				positioning = strings.TrimPrefix(strings.TrimPrefix(q, "文档定位："), "文档定位:")
				positioning = strings.TrimSpace(positioning)
			} else if strings.Contains(q, "核心科学假设") && hypothesis == "" {
				hypothesis = strings.TrimPrefix(strings.TrimPrefix(q, "核心科学假设："), "核心科学假设:")
				hypothesis = strings.TrimSpace(hypothesis)
			} else if positioning == "" && len([]rune(q)) >= 12 {
				positioning = q
			}
			continue
		}
		if strings.HasPrefix(line, "## ") {
			sec := stripMd(strings.TrimPrefix(line, "## "))
			if sec != "" && len(sections) < 6 {
				sections = append(sections, sec)
			}
			inEngineerSteps = strings.Contains(sec, "工程") || strings.Contains(strings.ToLower(sec), "implementation") || strings.Contains(sec, "执行步骤")
			continue
		}
		if strings.HasPrefix(line, "### ") {
			sub := stripMd(strings.TrimPrefix(line, "### "))
			if strings.Contains(sub, "工程") || strings.Contains(sub, "步骤清单") || strings.Contains(strings.ToLower(sub), "engineer") || strings.Contains(strings.ToLower(sub), "implementation") {
				inEngineerSteps = true
			} else if inEngineerSteps {
				inEngineerSteps = false
			}
			continue
		}
		if inEngineerSteps && len(stepPreview) < 7 {
			if m := stepBulletRe.FindStringSubmatch(line); len(m) == 2 {
				stepText := firstLineClip(stripMd(m[1]), 72)
				if stepText != "" {
					stepPreview = append(stepPreview, stepText)
				}
			}
		}
	}

	return ExperimentSpecSummary{
		Path:        cleanPath,
		Title:       title,
		Positioning: firstLineClip(positioning, 180),
		Hypothesis:  firstLineClip(hypothesis, 220),
		Sections:    sections,
		StepPreview: stepPreview,
		CharCount:   len([]rune(content)),
		UpdatedAt:   nowISO(),
	}
}

// BuildExperimentSpecCard builds a summary card for Architect's plan/experiment_plan.md whitepaper.
func BuildExperimentSpecCard(relPath, content string) WidgetCard {
	spec := ParseExperimentSpecSummary(relPath, content)
	return WidgetCard{
		ID:      "exp_spec_" + strings.ReplaceAll(spec.Path, "/", "_"),
		Kind:    "experiment_spec",
		Title:   spec.Title,
		Prompt:  spec.Positioning,
		RawJSON: marshalJSON(spec, "{}"),
		Status:  "done",
	}
}

// UpsertMessageWidgets merges new tool widgets into a message's widget slice, updating singleton
// live progress/spec cards ("execution_plan", "experiment_spec") in place instead of stacking duplicates.
func UpsertMessageWidgets(existing []WidgetCard, incoming []WidgetCard) []WidgetCard {
	if len(incoming) == 0 {
		return existing
	}
	out := append([]WidgetCard(nil), existing...)
	for _, nw := range incoming {
		singletonByKind := nw.Kind == "execution_plan" || nw.Kind == "experiment_spec"
		replaced := false
		for i := range out {
			if (nw.ID != "" && out[i].ID == nw.ID) || (singletonByKind && out[i].Kind == nw.Kind) {
				out[i] = nw
				replaced = true
				break
			}
		}
		if !replaced {
			out = append(out, nw)
		}
	}
	return out
}

// FinalizeExecutionPlanOnTurnEnd settles any remaining in_progress step on an ExecutionPlan card
// when the Bot turn finishes cleanly (or marks card Status="cancelled" when interrupted), preventing stuck spinners.
func (e *Engine) FinalizeExecutionPlanOnTurnEnd(ctx context.Context, groupID string, widgets []WidgetCard, turnCanceled bool) []WidgetCard {
	if len(widgets) == 0 {
		return widgets
	}
	out := append([]WidgetCard(nil), widgets...)
	for i := range out {
		if out[i].Kind != "execution_plan" || strings.TrimSpace(out[i].RawJSON) == "" {
			continue
		}
		var plan ExecutionPlan
		if err := json.Unmarshal([]byte(out[i].RawJSON), &plan); err != nil || len(plan.Steps) == 0 {
			continue
		}
		changed := false
		if turnCanceled {
			if out[i].Status != "cancelled" {
				out[i].Status = "cancelled"
				changed = true
			}
		} else {
			for j := range plan.Steps {
				if plan.Steps[j].Status == "in_progress" {
					plan.Steps[j].Status = "completed"
					changed = true
				}
			}
		}
		if changed {
			if !turnCanceled {
				plan.UpdatedAt = nowISO()
				out[i] = BuildExecutionPlanCard(plan)
				if groupID != "" {
					if g, gErr := e.store.GetGroup(ctx, groupID); gErr == nil && g != nil {
						if g.PipelineMeta == nil {
							g.PipelineMeta = &ResearchPipelineMeta{}
						}
						cp := plan
						g.PipelineMeta.ExecutionPlan = &cp
						_ = e.store.SaveGroup(ctx, *g)
						wsRoot := groupWorkspaceRoot(e, g)
						_ = os.MkdirAll(filepath.Join(wsRoot, "plan"), 0o755)
						_ = os.WriteFile(filepath.Join(wsRoot, "plan", "execution_checklist.md"), []byte(formatExecutionPlanMarkdown(plan)), 0o644)
						e.publishRoster(ctx)
					}
				}
			} else {
				out[i].RawJSON = marshalJSON(plan, "{}")
			}
		}
	}
	return out
}

// SyncGroupLiveMirrorMessage mirrors a specialist Bot's live execution_plan (during streaming)
// and merges its final reply/widgets/attachments into the same Group Chat message when finished.
// Returns true if a Group Chat message was created or updated in place.
func (e *Engine) SyncGroupLiveMirrorMessage(
	ctx context.Context,
	room *Group,
	bot Bot,
	workID string,
	widgets []WidgetCard,
	finalContent string,
	finalAttachments []MessageAttachment,
	status string,
) bool {
	if room == nil || strings.TrimSpace(workID) == "" {
		return false
	}
	var mirrorable []WidgetCard
	for _, w := range widgets {
		switch w.Kind {
		case "execution_plan", "experiment_spec", "deepview", "manuscript_delivery", "config_receipt":
			mirrorable = append(mirrorable, w)
		}
	}

	groupPartID := emptyOr(room.CurrentPartID, "part_1")
	recent, err := e.store.ListMessages(ctx, ChatKindGroup, room.ID, groupPartID, 16)
	var existing *Message
	if err == nil {
		for i := len(recent) - 1; i >= 0; i-- {
			if recent[i].SenderKind == "bot" && recent[i].SenderID == bot.ID && recent[i].WorkID == workID {
				cp := recent[i]
				existing = &cp
				break
			}
		}
	}

	if existing == nil {
		// Only create an early streaming placeholder in Group Chat when there is an active execution_plan widget.
		if status != "streaming" {
			return false
		}
		hasExecPlan := false
		for _, w := range mirrorable {
			if w.Kind == "execution_plan" {
				hasExecPlan = true
				break
			}
		}
		if !hasExecPlan {
			return false
		}
		liveMsg := Message{
			ID:         newID("msg"),
			ChatKind:   ChatKindGroup,
			ChatID:     room.ID,
			PartID:     groupPartID,
			SenderKind: "bot",
			SenderID:   bot.ID,
			SenderName: bot.Name,
			WorkID:     workID,
			Content:    "",
			Widgets:    mirrorable,
			Status:     "streaming",
			CreatedAt:  nowISO(),
		}
		if e.store.InsertMessage(ctx, &liveMsg) == nil {
			e.bus.Publish(SSEEvent{
				Type:       "message",
				ChatKind:   string(ChatKindGroup),
				ChatID:     room.ID,
				PartID:     groupPartID,
				SessionKey: BuildSessionKey(ChatKindGroup, room.ID, groupPartID),
				BotID:      bot.ID,
				MessageID:  liveMsg.ID,
				Payload:    liveMsg,
			})
			return true
		}
		return false
	}

	if len(mirrorable) > 0 {
		existing.Widgets = UpsertMessageWidgets(existing.Widgets, mirrorable)
	}
	if strings.TrimSpace(finalContent) != "" {
		existing.Content = strings.TrimSpace(finalContent)
	} else if status == "stopped" && strings.TrimSpace(existing.Content) == "" {
		existing.Content = "*(已中断)*"
	}
	if len(finalAttachments) > 0 {
		existing.Attachments = finalAttachments
	}
	if status != "" {
		existing.Status = status
	}
	if e.store.UpdateMessage(ctx, existing) == nil {
		e.bus.Publish(SSEEvent{
			Type:       "message",
			ChatKind:   string(ChatKindGroup),
			ChatID:     room.ID,
			PartID:     groupPartID,
			SessionKey: BuildSessionKey(ChatKindGroup, room.ID, groupPartID),
			BotID:      bot.ID,
			MessageID:  existing.ID,
			Payload:    *existing,
		})
		return true
	}
	return false
}

