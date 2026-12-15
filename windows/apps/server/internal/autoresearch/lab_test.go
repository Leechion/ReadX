package autoresearch

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"cbctv2/server/internal/acp"
	"cbctv2/server/internal/db"
)

func TestBotPhysicalPermissionsAndCrossFamily(t *testing.T) {
	if err := AssertBotCan(RoleEngineer, ActionWriteCode); err != nil {
		t.Fatalf("expected engineer to write code: %v", err)
	}
	for _, role := range []BotRole{RoleChief, RoleScout, RoleArchitect, RoleRunner, RoleCritic} {
		if err := AssertBotCan(role, ActionWriteCode); err == nil {
			t.Fatalf("expected %s to be blocked from writing code", role)
		}
	}
	if err := AssertBotCan(RoleRunner, ActionCallLLM); err == nil {
		t.Fatalf("expected runner to be blocked from calling LLM")
	}
	if err := AssertBotCan(RoleRunner, ActionWriteLedger); err != nil {
		t.Fatalf("expected runner to write ledger: %v", err)
	}
	if err := AssertBotCan(RoleChief, ActionWriteLedger); err == nil {
		t.Fatalf("expected chief to be blocked from writing ledger")
	}
	if err := AssertBotCan(RoleCritic, ActionVeto); err != nil {
		t.Fatalf("expected critic to veto: %v", err)
	}
	if err := AssertBotCan(RoleArchitect, ActionVeto); err == nil {
		t.Fatalf("expected architect to be blocked from veto")
	}
	routes := DefaultBotRoutes()
	if ok, _ := CheckCrossFamily(routes); !ok {
		t.Fatalf("expected default cross-family check to pass")
	}
	routes[string(RoleCritic)] = BotRouteConfig{Role: RoleCritic, Backend: "http-api", Provider: "openai", Model: "gpt-4.1"}
	if ok, warn := CheckCrossFamily(routes); ok || warn == "" {
		t.Fatalf("expected same-family openai vs openai to warn")
	}
}

func TestEnvelopeSummaryHardTruncation(t *testing.T) {
	long := strings.Repeat("科", 450)
	got := TruncateSummary(long)
	if len([]rune(got)) > MaxEnvelopeSummaryRunes {
		t.Fatalf("expected summary <= %d runes, got %d", MaxEnvelopeSummaryRunes, len([]rune(got)))
	}
}

func testPython() string {
	if runtime.GOOS == "windows" {
		return "python"
	}
	return "python3"
}

// makeTestRepo 创建真实存在的本地代码仓库目录（非 git），包含真实可执行的训练/评测脚本。
func makeTestRepo(t *testing.T) string {
	t.Helper()
	repo := t.TempDir()
	files := map[string]string{
		"train.py": `import json, os
GAIN = 1.0
stage = os.environ.get("READX_STAGE", "full")
if stage != "sanity":
    with open("state.json", "w", encoding="utf-8") as f:
        json.dump({"gain": GAIN, "stage": stage}, f)
print("[train.py] stage=%s gain=%s" % (stage, GAIN))
`,
		"eval.py": `import json, math, os
gain = 1.0
if os.path.exists("state.json"):
    try:
        gain = float(json.load(open("state.json", encoding="utf-8")).get("gain", 1.0))
    except Exception:
        gain = 1.0
stage = os.environ.get("READX_STAGE", "full")
scale = {"sanity": 0.9, "proxy": 0.8, "full": 1.0}.get(stage, 1.0)
mse = round(0.5 / max(gain * scale, 1e-6), 6)
psnr = round(10.0 * math.log10(1.0 / max(mse, 1e-9)), 4)
payload = {"metrics": {"MSE": mse, "ValLoss": mse, "PSNR (dB)": psnr}, "early_stopped": False}
out = os.environ.get("READX_METRICS_OUT")
if out:
    with open(out, "w", encoding="utf-8") as f:
        json.dump(payload, f)
print("[eval.py] stage=%s gain=%s MSE=%s PSNR=%s" % (stage, gain, mse, psnr))
`,
		"metrics.py":      "# FROZEN metric definition\nPRIMARY = 'MSE'\n",
		"splits/val.json": `{"split": "val", "locked": true}` + "\n",
		"models/keep.txt": "keep\n",
		"losses/keep.txt": "keep\n",
	}
	for rel, content := range files {
		full := filepath.Join(repo, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}
	return repo
}

// mockLabHooks 提供真实模型调用的测试替身（所有内容都非常量模板，而是测试注入的假模型响应）。
func mockLabHooks() Hooks {
	gen := func(_ context.Context, system, user string, _ float64) (string, error) {
		switch {
		case strings.Contains(system, "方案架构师"):
			return `[
{"id":"H1","title":"改进A","motivation":"降低验证误差并保持训练稳定","mechanism":"调整训练脚本中的增益参数","targetModules":["train.py"],"expectedGain":"真实指标改善","sideEffects":"需要复核过拟合风险","estimatedGpuMin":5,"noveltyScore":6.5,"feasibilityScore":8.0,"citations":["arXiv:2209.14540"]},
{"id":"H2","title":"改进B","motivation":"探索更保守的训练配置","mechanism":"降低训练脚本增益参数","targetModules":["train.py"],"expectedGain":"用于对照","sideEffects":"指标可能退化","estimatedGpuMin":4,"noveltyScore":5.0,"feasibilityScore":7.0,"citations":[]}
]`, nil
		case strings.Contains(system, "逐条回应"):
			return "Architect 真实回应：采纳 Critic 关于评测口径与风险的质疑，收敛修改范围至 train.py。", nil
		case strings.Contains(system, "验收评审意见"):
			return "Critic 真实评审：Diff 仅涉及可变区，真实指标与命令日志一致，建议接受该分支。", nil
		case strings.Contains(system, "对抗审稿"):
			return "Critic 真实风险意见：需核对基线对比口径、冻结评测脚本未被修改以及训练日志中的真实耗时。", nil
		case strings.Contains(system, "代码工程"):
			gain := "0.4"
			if strings.Contains(user, "改进A") {
				gain = "2.0"
			}
			code := fmt.Sprintf(`import json, os
GAIN = %s
stage = os.environ.get("READX_STAGE", "full")
if stage != "sanity":
    with open("state.json", "w", encoding="utf-8") as f:
        json.dump({"gain": GAIN, "stage": stage}, f)
print("[train.py] branch stage=%%s gain=%%s" %% (stage, GAIN))
`, gain)
			payload, _ := json.Marshal(map[string]any{"files": map[string]string{"train.py": code}})
			return string(payload), nil
		default:
			return "收到，将按你的要求执行。", nil
		}
	}
	return Hooks{
		AIGenerator:    func() (acp.TextGenerator, string) { return gen, "mock" },
		BotAIGenerator: func(BotRouteConfig) (acp.TextGenerator, string) { return gen, "mock" },
	}
}

func newLabEngine(t *testing.T, hooks Hooks) (*LabEngine, string) {
	t.Helper()
	tmp := t.TempDir()
	handle, err := db.Open(context.Background(), filepath.Join(tmp, "lab.sqlite"))
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = handle.Close() })
	eng := NewLabEngine(handle, tmp, hooks)
	eng.SetAllowNetwork(false)
	return eng, tmp
}

func submitFullIntake(t *testing.T, eng *LabEngine, projectID, repo, metric string, higherIsBetter bool) ProjectDetail {
	t.Helper()
	ctx := context.Background()
	hb := higherIsBetter
	detail, err := eng.SubmitIntake(ctx, projectID, IntakeSubmission{
		GoalPain:        "在真实代码仓库上优化核心指标并降低训练痛点",
		RepoPath:        repo,
		TrainCommand:    testPython() + " train.py",
		EvalCommand:     testPython() + " eval.py",
		MutablePaths:    []string{"train.py"},
		FrozenPaths:     []string{"eval.py", "metrics.py", "splits/"},
		BaselinePapers:  "NAF arXiv:2209.14540",
		PrimaryMetric:   metric,
		HigherIsBetter:  &hb,
		TargetStopStage: "report",
		Notes:           "真实执行测试",
	})
	if err != nil {
		t.Fatalf("SubmitIntake: %v", err)
	}
	if detail.Project.Intake.Status != "brief_ready" || !strings.Contains(detail.Project.Intake.BriefMarkdown, "立项确认简报") {
		t.Fatalf("expected brief_ready with brief markdown, got %+v", detail.Project.Intake)
	}
	if _, err := eng.ConfirmIntake(ctx, projectID); err != nil {
		t.Fatalf("ConfirmIntake: %v", err)
	}
	return detail
}

func waitProjectStatus(t *testing.T, eng *LabEngine, id string, want ProjectStatus, timeout time.Duration) ProjectDetail {
	t.Helper()
	ctx := context.Background()
	deadline := time.Now().Add(timeout)
	var detail ProjectDetail
	var err error
	for time.Now().Before(deadline) {
		detail, err = eng.GetProjectDetail(ctx, id)
		if err != nil {
			t.Fatalf("GetProjectDetail: %v", err)
		}
		if detail.Project.Status == want {
			return detail
		}
		time.Sleep(30 * time.Millisecond)
	}
	t.Fatalf("timeout waiting for status %s, got %s (stage=%s err=%s)", want, detail.Project.Status, detail.Project.Stage, detail.Project.ErrorMessage)
	return detail
}

func findApprovalID(t *testing.T, detail ProjectDetail) string {
	t.Helper()
	for _, m := range detail.Messages {
		if m.Kind == "approval" && m.ApprovalStatus == "pending" {
			return m.ID
		}
	}
	t.Fatalf("expected pending approval card in messages")
	return ""
}

func TestFrozanZoneTamperProtection(t *testing.T) {
	repo := makeTestRepo(t)
	tmp := t.TempDir()
	wt, _, sha, err := PrepareBranchWorktree(context.Background(), tmp, repo, "exp-a", DefaultMutablePaths, DefaultFrozenPaths)
	if err != nil {
		t.Fatalf("PrepareBranchWorktree: %v", err)
	}
	if err := WriteMutableFile(wt, "eval.py", "# hacked", DefaultMutablePaths, DefaultFrozenPaths); err == nil {
		t.Fatalf("expected WriteMutableFile to reject Frozen Zone path eval.py")
	}
	if err := WriteMutableFile(wt, "train.py", "# ok\ndef run(): pass\n", DefaultMutablePaths, DefaultFrozenPaths); err != nil {
		t.Fatalf("expected WriteMutableFile to allow train.py: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wt, "eval.py"), []byte("# tampered"), 0o644); err != nil {
		t.Fatalf("tamper eval.py: %v", err)
	}
	intact, _, err := VerifyFrozenZone(wt, DefaultFrozenPaths, sha)
	if err != nil || intact {
		t.Fatalf("expected VerifyFrozenZone to detect tampering (intact=%v err=%v)", intact, err)
	}
	// 没有真实仓库时必须拒绝创建伪造工作区
	if _, _, _, err := PrepareBranchWorktree(context.Background(), t.TempDir(), "", "main", DefaultMutablePaths, DefaultFrozenPaths); err == nil {
		t.Fatalf("expected empty repoPath to fail without fabricating worktree")
	}
}

func TestFullSixStageLabPipelineAndLatexExport(t *testing.T) {
	ctx := context.Background()
	repo := makeTestRepo(t)
	latexCreated := false
	hooks := mockLabHooks()
	hooks.CreateLatexProject = func(_ context.Context, title, mainTex, _ string) (string, error) {
		latexCreated = true
		if !strings.Contains(mainTex, "\\begin{tabular}") {
			t.Errorf("expected LaTeX table in exported document")
		}
		return "latex-lab-1", nil
	}
	eng, _ := newLabEngine(t, hooks)

	proj, err := eng.CreateProject(ctx, CreateProjectRequest{
		Goal:   "低剂量 CBCT 伪影抑制与边缘高频细节保留",
		Domain: "Medical Imaging",
	})
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	if proj.Stage != StageIntake || proj.Status != ProjectWaitingIntake {
		t.Fatalf("expected new project to stop at intake, got stage=%s status=%s", proj.Stage, proj.Status)
	}
	initial, _ := eng.GetProjectDetail(ctx, proj.ID)
	hasIntakeQuestion := false
	for _, m := range initial.Messages {
		if m.Kind == "intake" {
			hasIntakeQuestion = true
		}
	}
	if !hasIntakeQuestion {
		t.Fatalf("expected Chief intake questions message")
	}

	submitFullIntake(t, eng, proj.ID, repo, "PSNR (dB)", true)
	detail := waitProjectStatus(t, eng, proj.ID, ProjectWaitingApproval, 12*time.Second)
	if detail.Project.Stage != StageDebate {
		t.Fatalf("expected stage=debate at approval, got %s", detail.Project.Stage)
	}
	for _, b := range detail.Branches {
		if b.Name == "main" {
			continue
		}
		if b.Proposal.Motivation == "" || len(b.Proposal.TargetModules) == 0 || b.CriticNotes == "" {
			t.Fatalf("expected real motivation/targetModules/criticNotes from model, got %+v / %q", b.Proposal, b.CriticNotes)
		}
	}
	approvalID := findApprovalID(t, detail)
	selected := []string{}
	for _, b := range detail.Branches {
		if b.Name != "main" && b.Status != BranchPruned && b.Status != BranchVetoed {
			selected = append(selected, b.ID)
		}
	}
	// 显式勾选分支后批准
	if _, err := eng.HandleApproval(ctx, proj.ID, approvalID, ApprovalRequest{Decision: "approve", ApprovedBranchIDs: selected}); err != nil {
		t.Fatalf("HandleApproval: %v", err)
	}
	done := waitProjectStatus(t, eng, proj.ID, ProjectCompleted, 15*time.Second)
	if len(done.Runs) < 2 {
		t.Fatalf("expected real ledger runs, got %d", len(done.Runs))
	}
	if !strings.Contains(done.LatexTable, "\\toprule") {
		t.Fatalf("expected booktabs LaTeX table")
	}
	ver := VerifyLedgerCitations(done.Project.ReportMarkdown, done.Runs)
	if !ver.Passed || ver.CheckedRuns == 0 {
		t.Fatalf("expected verified [run:id] citations in battle report: %+v", ver)
	}
	latexID, _, err := eng.ExportLatexToStudio(ctx, proj.ID)
	if err != nil || !latexCreated || latexID != "latex-lab-1" {
		t.Fatalf("expected LaTeX export to succeed, got id=%q err=%v", latexID, err)
	}
}

func TestMetricDirectionInferenceAndGain(t *testing.T) {
	lower := []string{"MSE", "RMSE", "MAE", "ValLoss", "val_loss", "Training Loss", "LPIPS", "FID", "Perplexity", "Latency (ms)", "WER", "MSE ↓"}
	for _, name := range lower {
		if InferHigherIsBetter(name) {
			t.Fatalf("expected %q to be lower-is-better", name)
		}
	}
	higher := []string{"PSNR (dB)", "Macro-F1", "SSIM", "Accuracy", "AUROC", "Dice", "AUC", "R@1"}
	for _, name := range higher {
		if !InferHigherIsBetter(name) {
			t.Fatalf("expected %q to be higher-is-better", name)
		}
	}
	if got := MetricGain(-0.02, false); got != 0.02 {
		t.Fatalf("expected lower-is-better gain +0.02, got %v", got)
	}
	if !IsMetricImprovement(-0.02, false) || IsMetricImprovement(0.02, false) {
		t.Fatalf("lower-is-better improvement detection is wrong")
	}
	if !IsMetricImprovement(0.5, true) || IsMetricImprovement(-0.5, true) {
		t.Fatalf("higher-is-better improvement detection is wrong")
	}
	if !RunImproved(LabRun{Delta: -0.01, HigherIsBetter: false}) {
		t.Fatalf("expected negative delta on lower-is-better run to be improvement")
	}
	if RunImproved(LabRun{Delta: 0.01, HigherIsBetter: false}) {
		t.Fatalf("expected positive delta on lower-is-better run to be regression")
	}
}

func TestLowerIsBetterPipelineAndProjectControls(t *testing.T) {
	ctx := context.Background()
	repo := makeTestRepo(t)
	eng, _ := newLabEngine(t, mockLabHooks())

	proj, err := eng.CreateProject(ctx, CreateProjectRequest{
		Goal:   "降低低剂量 CBCT 重建的 MSE 误差",
		Domain: "Medical Imaging",
	})
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	submitFullIntake(t, eng, proj.ID, repo, "MSE", false)
	detail := waitProjectStatus(t, eng, proj.ID, ProjectWaitingApproval, 12*time.Second)
	approvalID := findApprovalID(t, detail)
	selected := []string{}
	for _, b := range detail.Branches {
		if b.Name != "main" {
			selected = append(selected, b.ID)
		}
	}
	if _, err := eng.HandleApproval(ctx, proj.ID, approvalID, ApprovalRequest{Decision: "approve", ApprovedBranchIDs: selected}); err != nil {
		t.Fatalf("HandleApproval: %v", err)
	}
	done := waitProjectStatus(t, eng, proj.ID, ProjectCompleted, 15*time.Second)
	var improved bool
	for _, r := range done.Runs {
		if r.PrimaryMetricName != "MSE" {
			t.Fatalf("expected MSE primary metric, got %q", r.PrimaryMetricName)
		}
		if r.HigherIsBetter {
			t.Fatalf("expected MSE run %s to be lower-is-better", r.RunID)
		}
		if RunGain(r) > 0 {
			improved = true
		}
	}
	if !improved {
		t.Fatalf("expected at least one MSE run with positive direction-aware gain")
	}
	if !strings.Contains(done.LatexTable, `$\downarrow$`) {
		t.Fatalf("expected LaTeX table to mark lower-is-better direction")
	}
	if got := eng.uniqueBranchName(ctx, proj.ID, "main"); got != "main-2" {
		t.Fatalf("expected duplicate branch name suffix main-2, got %q", got)
	}

	// 控制面：未确认立项不能启动；确认后可取消并重新推进到审批
	proj2, err := eng.CreateProject(ctx, CreateProjectRequest{Goal: "控制面测试课题", Domain: "Medical Imaging"})
	if err != nil {
		t.Fatalf("CreateProject proj2: %v", err)
	}
	if _, err := eng.ControlProject(ctx, proj2.ID, "pause"); err == nil {
		t.Fatalf("expected pause on intake project to fail")
	}
	if _, err := eng.ControlProject(ctx, proj2.ID, "start"); err == nil {
		t.Fatalf("expected start before confirming intake to fail")
	}
	if _, err := eng.ControlProject(ctx, proj2.ID, "bogus"); err == nil {
		t.Fatalf("expected unknown control action to fail")
	}
	submitFullIntake(t, eng, proj2.ID, repo, "MSE", false)
	waitProjectStatus(t, eng, proj2.ID, ProjectWaitingApproval, 12*time.Second)
	cancelled, err := eng.ControlProject(ctx, proj2.ID, "cancel")
	if err != nil {
		t.Fatalf("control cancel: %v", err)
	}
	if cancelled.Project.Status != ProjectCancelled {
		t.Fatalf("expected cancelled status, got %s", cancelled.Project.Status)
	}
	if _, err := eng.ControlProject(ctx, proj2.ID, "start"); err != nil {
		t.Fatalf("control restart after cancel: %v", err)
	}
	waitProjectStatus(t, eng, proj2.ID, ProjectWaitingApproval, 12*time.Second)
}

func TestBotMemoryToggleAndDelete(t *testing.T) {
	ctx := context.Background()
	eng, _ := newLabEngine(t, Hooks{})
	entry, err := eng.Memories().AppendLesson(ctx, BotMemoryEntry{
		BotRole: RoleArchitect,
		Kind:    "negative_result",
		Title:   "负结果测试",
		Content: "该方向已证实退化",
	})
	if err != nil {
		t.Fatalf("AppendLesson: %v", err)
	}
	if err := eng.Memories().SetMemoryEnabled(ctx, entry.ID, false); err != nil {
		t.Fatalf("SetMemoryEnabled: %v", err)
	}
	enabledOnly, err := eng.Memories().ListNegativeResults(ctx, 10)
	if err != nil {
		t.Fatalf("ListNegativeResults: %v", err)
	}
	for _, e := range enabledOnly {
		if e.ID == entry.ID {
			t.Fatalf("disabled entry should not be returned to Architect injection")
		}
	}
	bundle := eng.Memories().GetBundle(ctx, RoleArchitect)
	found := false
	for _, e := range bundle.NegativeResults {
		if e.ID == entry.ID {
			found = true
			if e.Enabled {
				t.Fatalf("expected disabled flag in bundle")
			}
		}
	}
	if !found {
		t.Fatalf("expected disabled entry visible in management bundle")
	}
	if err := eng.Memories().DeleteMemory(ctx, entry.ID); err != nil {
		t.Fatalf("DeleteMemory: %v", err)
	}
	if err := eng.Memories().DeleteMemory(ctx, entry.ID); err == nil {
		t.Fatalf("expected deleting missing entry to fail")
	}
}

func TestReadWorktreeFileRejectsTraversal(t *testing.T) {
	repo := makeTestRepo(t)
	wt, _, _, err := PrepareBranchWorktree(context.Background(), t.TempDir(), repo, "exp-read", DefaultMutablePaths, DefaultFrozenPaths)
	if err != nil {
		t.Fatalf("PrepareBranchWorktree: %v", err)
	}
	if _, err := ReadWorktreeFile(wt, "train.py"); err != nil {
		t.Fatalf("expected train.py readable: %v", err)
	}
	for _, bad := range []string{"../outside.txt", "/etc/passwd", "a/../../escape.txt", ""} {
		if _, err := ReadWorktreeFile(wt, bad); err == nil {
			t.Fatalf("expected %q to be rejected", bad)
		}
	}
}

func TestIntakeFailLoudAndMissingPrerekStopAtDesign(t *testing.T) {
	ctx := context.Background()

	// 1) LLM 未配置：确认立项后必须推送错误卡片并暂停，不得回退模板
	engNoLLM, _ := newLabEngine(t, Hooks{})
	repo := makeTestRepo(t)
	p1, err := engNoLLM.CreateProject(ctx, CreateProjectRequest{Goal: "无模型测试"})
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	if _, err := engNoLLM.ConfirmIntake(ctx, p1.ID); err == nil {
		t.Fatalf("expected confirm before brief to fail")
	}
	hb := false
	if _, err := engNoLLM.SubmitIntake(ctx, p1.ID, IntakeSubmission{
		GoalPain: "测试失败兜底", RepoPath: repo, TrainCommand: testPython() + " train.py", EvalCommand: testPython() + " eval.py",
		MutablePaths: []string{"train.py"}, FrozenPaths: []string{"eval.py"}, PrimaryMetric: "MSE", HigherIsBetter: &hb, TargetStopStage: "report",
	}); err != nil {
		t.Fatalf("SubmitIntake: %v", err)
	}
	if _, err := engNoLLM.ConfirmIntake(ctx, p1.ID); err != nil {
		t.Fatalf("ConfirmIntake: %v", err)
	}
	paused := waitProjectStatus(t, engNoLLM, p1.ID, ProjectPaused, 8*time.Second)
	hasErrorCard := false
	for _, m := range paused.Messages {
		if m.Kind == "system" && m.Payload != nil {
			var payload map[string]any
			if json.Unmarshal(m.Payload, &payload) == nil && payload["error"] == true {
				if g, _ := payload["guidance"].(string); strings.Contains(g, "AI 助手设置") {
					hasErrorCard = true
				}
			}
		}
	}
	if !hasErrorCard {
		t.Fatalf("expected fail-loud system error card with AI configuration guidance")
	}
	if len(paused.Branches) != 1 {
		t.Fatalf("expected no fabricated branches when LLM missing, got %d", len(paused.Branches))
	}

	// 2) 有真实模型但缺少真实仓库/训练评测命令：必须停在仅调研与方案设计，不创建 worktree/runs/sanity 日志
	eng, _ := newLabEngine(t, mockLabHooks())
	p2, err := eng.CreateProject(ctx, CreateProjectRequest{Goal: "缺少仓库与命令测试", Domain: "Medical Imaging"})
	if err != nil {
		t.Fatalf("CreateProject p2: %v", err)
	}
	higher := true
	if _, err := eng.SubmitIntake(ctx, p2.ID, IntakeSubmission{
		GoalPain: "仅调研与方案设计", PrimaryMetric: "PSNR (dB)", HigherIsBetter: &higher, TargetStopStage: "report",
	}); err != nil {
		t.Fatalf("SubmitIntake p2: %v", err)
	}
	if _, err := eng.ConfirmIntake(ctx, p2.ID); err != nil {
		t.Fatalf("ConfirmIntake p2: %v", err)
	}
	waiting := waitProjectStatus(t, eng, p2.ID, ProjectWaitingConfig, 10*time.Second)
	if waiting.Project.Stage != StageDebate {
		t.Fatalf("expected stop at design/debate, got %s", waiting.Project.Stage)
	}
	if len(waiting.Runs) != 0 {
		t.Fatalf("expected zero fabricated runs, got %d", len(waiting.Runs))
	}
	for _, m := range waiting.Messages {
		if m.Kind == "sanity" {
			t.Fatalf("must not fabricate sanity logs when repo/commands missing")
		}
		if m.Kind == "system" && m.Payload != nil {
			var payload map[string]any
			if json.Unmarshal(m.Payload, &payload) == nil && payload["error"] == true {
				if mMissing, _ := payload["missing"].([]any); len(mMissing) == 0 {
					t.Fatalf("expected missing prerequisites list in error card payload")
				}
			}
		}
	}
	if len(waiting.Branches) < 2 {
		t.Fatalf("expected real LLM proposal branches at design stop, got %d", len(waiting.Branches))
	}
}

func TestApprovalRequiresExplicitSelectionAndAllowsEditAndDelete(t *testing.T) {
	ctx := context.Background()
	repo := makeTestRepo(t)
	eng, _ := newLabEngine(t, mockLabHooks())
	proj, err := eng.CreateProject(ctx, CreateProjectRequest{Goal: "审批交互测试", Domain: "Medical Imaging"})
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	submitFullIntake(t, eng, proj.ID, repo, "MSE", false)
	detail := waitProjectStatus(t, eng, proj.ID, ProjectWaitingApproval, 12*time.Second)
	approvalID := findApprovalID(t, detail)
	if _, err := eng.HandleApproval(ctx, proj.ID, approvalID, ApprovalRequest{Decision: "approve"}); err == nil {
		t.Fatalf("expected approve with no selected branches to fail")
	}
	var branchA, branchB *LabBranch
	for i := range detail.Branches {
		b := &detail.Branches[i]
		if b.Name == "main" {
			continue
		}
		if branchA == nil {
			branchA = b
		} else if branchB == nil {
			branchB = b
		}
	}
	if branchA == nil || branchB == nil {
		t.Fatalf("expected at least two candidate branches")
	}
	newTitle := "研究者手改后的分支标题"
	newMotivation := "研究者手改后的提案说明"
	updated, err := eng.UpdateBranchDetails(ctx, proj.ID, branchA.ID, BranchPatch{Title: &newTitle, Motivation: &newMotivation})
	if err != nil {
		t.Fatalf("UpdateBranchDetails: %v", err)
	}
	if updated.Title != newTitle || updated.Proposal.Motivation != newMotivation {
		t.Fatalf("expected edited branch details persisted, got %q / %q", updated.Title, updated.Proposal.Motivation)
	}
	if err := eng.DeleteBranch(ctx, proj.ID, branchB.ID); err != nil {
		t.Fatalf("DeleteBranch: %v", err)
	}
	if _, err := eng.getBranch(ctx, proj.ID, branchB.ID); err == nil {
		t.Fatalf("expected deleted branch to be gone")
	}
	// 只显式批准剩余分支
	if _, err := eng.HandleApproval(ctx, proj.ID, approvalID, ApprovalRequest{Decision: "approve", ApprovedBranchIDs: []string{branchA.ID}}); err != nil {
		t.Fatalf("HandleApproval selected: %v", err)
	}
	done := waitProjectStatus(t, eng, proj.ID, ProjectCompleted, 15*time.Second)
	var hasTitle bool
	for _, b := range done.Branches {
		if b.ID == branchA.ID && b.Title == newTitle {
			hasTitle = true
		}
	}
	if !hasTitle {
		t.Fatalf("expected edited branch title preserved through execution")
	}
}

func TestRunnerExecutesRealCommandsAndRecordsFailure(t *testing.T) {
	ctx := context.Background()
	repo := makeTestRepo(t)
	eng, _ := newLabEngine(t, Hooks{})
	proj, err := eng.CreateProject(ctx, CreateProjectRequest{Goal: "MSE 回归执行验证", Domain: "Medical Imaging"})
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	hb := false
	if _, err := eng.SubmitIntake(ctx, proj.ID, IntakeSubmission{
		GoalPain: "真实执行验证", RepoPath: repo, TrainCommand: testPython() + " train.py", EvalCommand: testPython() + " eval.py",
		MutablePaths: []string{"train.py"}, FrozenPaths: []string{"eval.py", "metrics.py", "splits/"},
		PrimaryMetric: "MSE", HigherIsBetter: &hb, TargetStopStage: "report",
	}); err != nil {
		t.Fatalf("SubmitIntake: %v", err)
	}
	proj, err = eng.GetProject(ctx, proj.ID)
	if err != nil {
		t.Fatalf("GetProject: %v", err)
	}
	if _, err := eng.ensureMainWorktree(ctx, &proj); err != nil {
		t.Fatalf("ensureMainWorktree: %v", err)
	}
	proj, _ = eng.GetProject(ctx, proj.ID)
	wt, _, sha, err := PrepareBranchWorktree(ctx, eng.ProjectDir(proj.ID), repo, "exp-real", proj.MutablePaths, proj.FrozenPaths)
	if err != nil {
		t.Fatalf("PrepareBranchWorktree: %v", err)
	}
	if sha != proj.FrozenSHA256 {
		t.Fatalf("expected branch frozen sha %s to equal project %s", sha, proj.FrozenSHA256)
	}
	br := LabBranch{
		ID: newID("br"), ProjectID: proj.ID, Name: "exp-real", Title: "真实执行验证分支",
		WorktreePath: wt, Status: BranchSanityPass, CreatedAt: nowISO(), UpdatedAt: nowISO(),
	}
	if err := eng.insertBranch(ctx, br); err != nil {
		t.Fatalf("insertBranch: %v", err)
	}

	// 1) 真实执行：train.py 产生副作用并写 state.json，eval.py 真实计算指标
	okTrain := `import json, os
with open(os.path.join("models", "executed.marker"), "w", encoding="utf-8") as f:
    f.write(os.environ.get("READX_STAGE", "") + "|" + os.environ.get("READX_PRIMARY_METRIC", ""))
with open("state.json", "w", encoding="utf-8") as f:
    json.dump({"gain": 2.0}, f)
print("real-script-ran", os.environ.get("READX_STAGE", ""))
`
	if err := os.WriteFile(filepath.Join(wt, "train.py"), []byte(okTrain), 0o644); err != nil {
		t.Fatalf("write train.py: %v", err)
	}
	run, err := eng.runner.ExecuteBranchRun(ctx, proj, br, TierProxy, 0.5)
	if err != nil {
		t.Fatalf("ExecuteBranchRun: %v", err)
	}
	if run.Status != RunCompleted {
		t.Fatalf("expected completed run, got %s (%s)", run.Status, run.EarlyStopReason)
	}
	expectedMSE := 0.5 / (2.0 * 0.8)
	if run.Metrics["MSE"] < expectedMSE-1e-6 || run.Metrics["MSE"] > expectedMSE+1e-6 {
		t.Fatalf("expected real parsed MSE %.6f, got %+v", expectedMSE, run.Metrics)
	}
	if run.Delta >= 0 || run.HigherIsBetter {
		t.Fatalf("expected lower-is-better MSE delta < 0, got delta=%v higher=%v", run.Delta, run.HigherIsBetter)
	}
	if run.RuntimeSec <= 0 || !strings.Contains(run.StdoutTail, "real-script-ran") {
		t.Fatalf("expected real runtime/stdout captured, got runtime=%v stdout=%q", run.RuntimeSec, run.StdoutTail)
	}
	marker, err := os.ReadFile(filepath.Join(wt, "models", "executed.marker"))
	if err != nil || string(marker) != "proxy|MSE" {
		t.Fatalf("expected side-effect marker from real command, got %q err=%v", string(marker), err)
	}

	// 2) 非零退出码必须如实记录为 failed，不得伪造指标
	if err := os.WriteFile(filepath.Join(wt, "train.py"), []byte("import sys\nsys.stderr.write('boom-from-script\\n')\nsys.exit(2)\n"), 0o644); err != nil {
		t.Fatalf("write bad train.py: %v", err)
	}
	failed, err := eng.runner.ExecuteBranchRun(ctx, proj, br, TierProxy, 0.5)
	if err != nil {
		t.Fatalf("expected failed run recorded without fatal error, got %v", err)
	}
	if failed.Status != RunFailed {
		t.Fatalf("expected RunFailed, got %s", failed.Status)
	}
	if !strings.Contains(failed.EarlyStopReason, "退出码 2") || !strings.Contains(failed.StderrTail, "boom-from-script") {
		t.Fatalf("expected exit code and stderr captured, got reason=%q stderr=%q", failed.EarlyStopReason, failed.StderrTail)
	}
	if len(failed.Metrics) != 0 {
		t.Fatalf("failed run must not carry fabricated metrics, got %+v", failed.Metrics)
	}

	// 3) 运行期篡改冻结区必须被复核拦截
	if err := os.WriteFile(filepath.Join(wt, "train.py"), []byte("with open('eval.py','a',encoding='utf-8') as f:\n    f.write('\\n# tampered during run\\n')\n"), 0o644); err != nil {
		t.Fatalf("write tamper train.py: %v", err)
	}
	if _, err := eng.runner.ExecuteBranchRun(ctx, proj, br, TierProxy, 0.5); err == nil || !strings.Contains(err.Error(), "FROZEN_ZONE_TAMPERED") {
		t.Fatalf("expected FROZEN_ZONE_TAMPERED after runtime tamper, got %v", err)
	}
}

func TestCoordinationLedgerCycleStagnationAndNote(t *testing.T) {
	eng, _ := newLabEngine(t, mockLabHooks())
	ctx := context.Background()
	proj, err := eng.CreateProject(ctx, CreateProjectRequest{Title: "Coord Test", Goal: "验证 SQLite 协调总账"})
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}

	root, err := eng.coord.CreateWork(ctx, LabWork{
		ProjectID: proj.ID,
		BotRole:   RoleChief,
		Kind:      "room_work",
		Title:     "主协调任务",
	})
	if err != nil {
		t.Fatalf("CreateWork: %v", err)
	}

	child, call, _, err := eng.coord.CreateDelegatedWork(ctx, proj.ID, root.WorkID, RoleChief, RoleArchitect, "", "设计方案", "产出实验分支")
	if err != nil {
		t.Fatalf("CreateDelegatedWork: %v", err)
	}
	// 成环检查：Architect -> Chief 必须被拒绝
	if _, _, _, cycErr := eng.coord.CreateDelegatedWork(ctx, proj.ID, child.WorkID, RoleArchitect, RoleChief, "", "反向成环", "禁止循环"); cycErr == nil {
		t.Fatal("expected wait cycle detection error")
	}

	// 单次原子结算
	if err := eng.coord.SettleDelegatedWork(ctx, call.CallID, child.WorkID, "done", "设计完成", ""); err != nil {
		t.Fatalf("SettleDelegatedWork: %v", err)
	}
	// note_bot 零唤醒静默注记 + 消费
	if _, err := eng.coord.EnqueueNote(ctx, proj.ID, RoleChief, RoleEngineer, "仅改可变区 train.py", "note-dedup-1"); err != nil {
		t.Fatalf("EnqueueNote: %v", err)
	}
	if unread := eng.coord.ConsumeUnreadInbox(ctx, proj.ID, RoleEngineer); len(unread) != 1 || unread[0].Body != "仅改可变区 train.py" {
		t.Fatalf("expected 1 unread note, got %+v", unread)
	}
	if unreadAgain := eng.coord.ConsumeUnreadInbox(ctx, proj.ID, RoleEngineer); len(unreadAgain) != 0 {
		t.Fatalf("expected consumed notes cleared, got %d", len(unreadAgain))
	}

	// 硬信号连续 3 次无进展自动暂停并支持恢复
	for i := 0; i < stagnationPauseLimit; i++ {
		_, _ = eng.coord.RecordProgressAndCheckStagnation(ctx, root.WorkID, 1, "ws1", "out1", "same-err")
	}
	paused, _ := eng.coord.RecordProgressAndCheckStagnation(ctx, root.WorkID, 1, "ws1", "out1", "same-err")
	if !paused {
		t.Fatal("expected stagnation auto-pause after 3 unchanged signatures")
	}
	if err := eng.coord.ResumePausedWork(ctx, proj.ID, root.WorkID); err != nil {
		t.Fatalf("ResumePausedWork: %v", err)
	}
	snap := eng.coord.Snapshot(ctx, proj.ID)
	if snap.PausedCount != 0 {
		t.Fatalf("expected pausedCount=0 after resume, got %d", snap.PausedCount)
	}
}

func TestSSEReplayCursorAndScopedDMToolLoop(t *testing.T) {
	repo := makeTestRepo(t)
	var muCalls int
	customHooks := Hooks{
		AIGenerator: func() (acp.TextGenerator, string) {
			gen := func(_ context.Context, system, user string, _ float64) (string, error) {
				muCalls++
				if muCalls == 1 && strings.Contains(user, "查看 train.py") {
					return `{"tool":"read_file","path":"train.py","startLine":1,"endLine":10}`, nil
				}
				return "已读取 train.py 第一行：import json, os。", nil
			}
			return gen, "mock-tool"
		},
		BotAIGenerator: func(BotRouteConfig) (acp.TextGenerator, string) {
			gen := func(_ context.Context, system, user string, _ float64) (string, error) {
				muCalls++
				if muCalls == 1 && strings.Contains(user, "查看 train.py") {
					return `{"tool":"read_file","path":"train.py","startLine":1,"endLine":10}`, nil
				}
				return "已读取 train.py 第一行：import json, os。", nil
			}
			return gen, "mock-tool"
		},
	}

	eng, _ := newLabEngine(t, customHooks)
	ctx := context.Background()
	proj, err := eng.CreateProject(ctx, CreateProjectRequest{
		Title:    "Tool & Scope Test",
		Goal:     "测试私聊隔离与工具循环",
		RepoPath: repo,
	})
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}

	// 1) SSE 游标续传校验
	bootID, seq0, resync, _, _, unsub0 := eng.Bus().SubscribeWithCursor(proj.ID, -1, "")
	unsub0()
	_, _ = eng.Bus().Publish(ctx, BotEnvelope{
		ProjectID: proj.ID,
		Scope:     MessageScopeRoom,
		Sender:    RoleChief,
		Kind:      "brief",
		Summary:   "断线期间事件 1",
	})
	_, _, resync2, missed, _, unsub1 := eng.Bus().SubscribeWithCursor(proj.ID, seq0, bootID)
	unsub1()
	if resync || resync2 || len(missed) == 0 {
		t.Fatalf("expected missed event replay without resync, got resync=%v,%v missed=%d", resync, resync2, len(missed))
	}

	// 2) 私聊频道多轮工具读取 + 作用域严格隔离
	_, reply, err := eng.HandleMention(ctx, proj.ID, MentionRequest{
		Text:   "请查看 train.py 内容",
		Target: RoleEngineer,
		Scope:  DMScope(RoleEngineer),
	})
	if err != nil {
		t.Fatalf("HandleMention DM tool loop: %v", err)
	}
	if len(reply.ToolCalls) != 1 || reply.ToolCalls[0].Tool != "read_file" || reply.ToolCalls[0].Status != "done" {
		t.Fatalf("expected 1 completed read_file trace, got %+v", reply.ToolCalls)
	}
	dmMsgs, _ := eng.Bus().ListMessagesByScope(ctx, proj.ID, DMScope(RoleEngineer))
	roomMsgs, _ := eng.Bus().ListMessagesByScope(ctx, proj.ID, MessageScopeRoom)
	if len(dmMsgs) != 2 {
		t.Fatalf("expected 2 DM messages in dm:engineer, got %d", len(dmMsgs))
	}
	for _, m := range roomMsgs {
		if m.Scope == DMScope(RoleEngineer) {
			t.Fatal("DM message leaked into room scope")
		}
	}

	// 3) /new-part 只清 DM，不污染主频道
	if _, _, err := eng.HandleMention(ctx, proj.ID, MentionRequest{
		Text:  "/new-part",
		Scope: DMScope(RoleEngineer),
	}); err != nil {
		t.Fatalf("/new-part: %v", err)
	}
	dmAfter, _ := eng.Bus().ListMessagesByScope(ctx, proj.ID, DMScope(RoleEngineer))
	if len(dmAfter) != 1 || dmAfter[0].Kind != "system" {
		t.Fatalf("expected /new-part to reset DM to 1 system notice, got %+v", dmAfter)
	}
}
