package researchbot

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"cbctv2/server/internal/ai"
	"cbctv2/server/internal/db"
)

func newTestPipelineEngine(t *testing.T) (*Engine, *Group) {
	t.Helper()
	dataRoot := t.TempDir()
	handle, err := db.Open(context.Background(), filepath.Join(dataRoot, "reader.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { _ = handle.Close() })
	eng, err := NewEngine(handle, dataRoot, ExternalHooks{})
	if err != nil {
		t.Fatalf("new engine: %v", err)
	}
	grp, err := eng.SeedResearchTeam(context.Background())
	if err != nil {
		t.Fatalf("seed 7-bot team: %v", err)
	}
	return eng, grp
}

func TestSeedResearchTeamCreates7BotsWithWriter(t *testing.T) {
	eng, grp := newTestPipelineEngine(t)
	bots, err := eng.Store().ListBots(context.Background())
	if err != nil {
		t.Fatalf("list bots: %v", err)
	}
	foundWriter := false
	for _, b := range bots {
		if b.ID == "writer" {
			foundWriter = true
		}
	}
	if !foundWriter {
		t.Fatalf("expected 7th bot writer to be seeded")
	}
	if grp.PipelineStage != "topic_scoping" || grp.AutoPilot != "full_auto" {
		t.Fatalf("unexpected initial pipeline state: stage=%q autopilot=%q", grp.PipelineStage, grp.AutoPilot)
	}
}

func TestRunnerImmutableLedgerAndAggregation(t *testing.T) {
	eng, grp := newTestPipelineEngine(t)
	ctx := context.Background()

	// Insert baseline, proposed, vetoed, and tampered frozen runs
	runs := []ExperimentRun{
		{
			ID: "run_base", GroupID: grp.ID, Branch: "exp/baseline", RoleTag: "baseline",
			Command: "python eval.py", ExitCode: 0, Success: true, FrozenIntact: true, FrozenSHA256: "abc123",
			Metrics: map[string]float64{"psnr": 30.0, "ssim": 0.9100}, ReviewStatus: "approved", CreatedAt: "2026-12-16T00:01:00Z",
		},
		{
			ID: "run_prop", GroupID: grp.ID, Branch: "exp/proposed", RoleTag: "proposed",
			Command: "python eval.py", ExitCode: 0, Success: true, FrozenIntact: true, FrozenSHA256: "abc123",
			Metrics: map[string]float64{"psnr": 31.5, "ssim": 0.9350}, ReviewStatus: "approved", CreatedAt: "2026-12-16T00:02:00Z",
		},
		{
			ID: "run_veto", GroupID: grp.ID, Branch: "exp/bad", RoleTag: "ablation",
			Command: "python eval.py", ExitCode: 0, Success: true, FrozenIntact: true, FrozenSHA256: "abc123",
			Metrics: map[string]float64{"psnr": 35.0, "ssim": 0.9900}, ReviewStatus: "vetoed", ReviewNote: "数据泄露", CreatedAt: "2026-12-16T00:03:00Z",
		},
		{
			ID: "run_tamper", GroupID: grp.ID, Branch: "exp/tampered", RoleTag: "proposed",
			Command: "python eval.py", ExitCode: 0, Success: true, FrozenIntact: false, FrozenSHA256: "bad999",
			Metrics: map[string]float64{"psnr": 40.0}, ReviewStatus: "pending", CreatedAt: "2026-12-16T00:04:00Z",
		},
	}
	for _, r := range runs {
		if err := eng.Store().InsertExperimentRun(ctx, r); err != nil {
			t.Fatalf("insert run %s: %v", r.ID, err)
		}
	}

	// Verify SQLite trigger blocks tampering metrics_json
	if _, err := eng.Store().db.ExecContext(ctx, `UPDATE researchbot_experiment_runs SET metrics_json = '{"psnr":99.9}' WHERE id = 'run_prop'`); err == nil {
		t.Fatalf("expected immutable trigger to reject tampering metrics_json")
	}

	agg, _, err := eng.AggregateExperimentResults(ctx, grp.ID)
	if err != nil {
		t.Fatalf("aggregate: %v", err)
	}
	if agg.ValidCount != 2 || agg.ExcludedCount != 2 {
		t.Fatalf("expected valid=2 excluded=2, got valid=%d excluded=%d", agg.ValidCount, agg.ExcludedCount)
	}
	if !strings.Contains(agg.LatexTable, "+1.5000") {
		t.Fatalf("expected baseline delta +1.5000 in booktabs table, got:\n%s", agg.LatexTable)
	}
}

func TestVerifyManuscriptGroundingBlocksGhostCiteAndFakeMetrics(t *testing.T) {
	eng, grp := newTestPipelineEngine(t)
	ctx := context.Background()

	if _, err := eng.RegisterVerifiedCitation(ctx, grp.ID, VerifiedCitation{
		CiteKey: "naf2022", Title: "NAF", Year: 2022, ArxivID: "2209.14540",
	}); err != nil {
		t.Fatalf("register citation: %v", err)
	}

	wsRoot := groupWorkspaceRoot(eng, grp)
	msDir := filepath.Join(wsRoot, "manuscript")
	_ = os.MkdirAll(msDir, 0o755)
	_ = os.WriteFile(filepath.Join(msDir, "manuscript.md"), []byte(
		"# Draft\nBased on [@naf2022] and \\cite{ghost2099}, our method achieves PSNR = 34.52 dB.\n",
	), 0o644)

	passed, issues, _, err := eng.VerifyManuscriptGrounding(ctx, grp.ID)
	if err != nil {
		t.Fatalf("verify grounding: %v", err)
	}
	if passed {
		t.Fatalf("expected grounding check to fail on ghost cite and fabricated metric")
	}
	joined := strings.Join(issues, "\n")
	if !strings.Contains(joined, "ghost2099") || !strings.Contains(joined, "34.52") {
		t.Fatalf("expected both ghost cite and fake metric errors, got:\n%s", joined)
	}

	// Fix manuscript -> should pass
	_ = os.WriteFile(filepath.Join(msDir, "manuscript.md"), []byte(
		"# Draft\nBased on [@naf2022], results are [PENDING REAL RUN].\n",
	), 0o644)
	passed, issues, wgt, err := eng.VerifyManuscriptGrounding(ctx, grp.ID)
	if err != nil || !passed || wgt == nil {
		t.Fatalf("expected clean manuscript to pass grounding: passed=%v err=%v issues=%v", passed, err, issues)
	}
}

func TestParseToolJSONWithConversationalPrefix(t *testing.T) {
	raw := "好的，我先为您配置科研流水线并探测本机算力：\n```json\n{\"tool\": \"configure_research_pipeline\", \"args\": {\"topicTitle\": \"CBCT MAR\"}}\n```"
	tool, args, ok := parseToolJSON(raw)
	if !ok || tool != "configure_research_pipeline" || asString(args, "topicTitle") != "CBCT MAR" {
		t.Fatalf("expected fenced tool JSON with prefix to parse, got ok=%v tool=%q args=%v", ok, tool, args)
	}
}

func TestGoalStageIntentDetectionAndIdeationBrake(t *testing.T) {
	if gs, gate := DetectGoalStageIntent("先别写代码，帮我围绕 CBCT 金属伪影去除想两个靠谱的创新点让我选"); gs != "ideation" || !gate {
		t.Fatalf("expected ideation intent + gate, got goal=%q gate=%v", gs, gate)
	}
	if gs, _ := DetectGoalStageIntent("帮我围绕低剂量 CBCT 找一个创新点，跑完 2 组消融实验并写出英文顶会初稿"); gs != "" {
		t.Fatalf("expected full-pipeline prompt not to downgrade to ideation, got %q", gs)
	}

	eng, grp := newTestPipelineEngine(t)
	ctx := context.Background()
	grp.TopicGoal = "低剂量 CBCT 金属伪影去除"
	grp.TopicLocked = true
	grp.PipelineStage = "topic_scoping"
	grp.GoalStage = "manuscript_draft"
	_ = eng.Store().SaveGroup(ctx, *grp)

	var mu sync.Mutex
	var order []string
	var chiefCalls, scoutCalls int
	pitchedCh := make(chan struct{})
	var closeOnce sync.Once

	eng.testLLM = func(callCtx context.Context, bot Bot, messages []ai.Message, onDelta func(string)) (string, string, string, error) {
		role := canonicalResearchRole(bot)
		mu.Lock()
		order = append(order, role)
		if role == "chief" {
			chiefCalls++
		}
		if role == "scout" {
			scoutCalls++
		}
		cTurn, sTurn := chiefCalls, scoutCalls
		mu.Unlock()

		switch role {
		case "chief":
			switch cTurn {
			case 1:
				return "明白，这次只帮你挑靠谱创新点，不动代码。@Scout 先去扒近两年金属伪影去除的局限性。", "mock", "mock", nil
			case 2:
				return "核心矛盾就在正弦图金属截断导致的边界振铃，@Architect 沿三个正交方向想三个不缝合的点子。", "mock", "mock", nil
			default:
				closeOnce.Do(func() { close(pitchedCh) })
				return "查重和审稿预审都跑完了，方案 1 最稳且单卡可跑，方案 2 适合做备选，提案卡贴下面了，你来拍板。", "mock", "mock", nil
			}
		case "scout":
			if sTurn == 1 {
				return "近两年代表作局限性已整理到 survey/literature_review.md，交 @Chief。", "mock", "mock", nil
			}
			// Simulate updating novelty status via SubmitIdeaCandidates
			_, _, _ = eng.SubmitIdeaCandidates(callCtx, grp.ID, []InnovationCandidate{
				{ID: "idea-1", NoveltyStatus: "green", NoveltySummary: "arXiv 与 GitHub 未见同类解耦机制"},
				{ID: "idea-2", NoveltyStatus: "yellow", NoveltySummary: "邻域有类似正则，但在 CBCT 金属边界尚未验证"},
			}, false)
			return "反查完了，方案 1 明确空白，方案 2 需强化差异化，交给 @Critic 把关。", "mock", "mock", nil
		case "architect":
			_, _, _ = eng.SubmitIdeaCandidates(callCtx, grp.ID, []InnovationCandidate{
				{ID: "idea-1", Title: "双域不确定性引导衰减", Axis: "representation", CoreMechanism: "利用投影域金属边界不确定性显式门控高频重建分支", ComputeFootprint: "单卡 16GB 可跑"},
				{ID: "idea-2", Title: "课程式伪影梯度解耦", Axis: "optimization", CoreMechanism: "按金属遮挡强度分阶段平衡正弦图与图像域梯度冲突", ComputeFootprint: "单卡 16GB 可跑"},
			}, false)
			return "两个核心正交方案已写进 plan/innovation_candidates.md，请 @Scout 反查撞车。", "mock", "mock", nil
		case "critic":
			_, _, _ = eng.SubmitIdeaCandidates(callCtx, grp.ID, []InnovationCandidate{
				{ID: "idea-1", CriticScore: 8.6, CriticVerdict: "primary", CriticComment: "切口精准、不缝合，单卡能落地", RejectionRisk: "需补充极端多颗金属牙场景消融"},
				{ID: "idea-2", CriticScore: 7.4, CriticVerdict: "fallback", CriticComment: "思路合理但需证明优于常规加权损失"},
			}, false)
			return "两个方案都不算水缝合，方案 1 可主推，方案 2 留作备选。\n[IDEA_READY]", "mock", "mock", nil
		default:
			return "should not run", "mock", "mock", nil
		}
	}

	if err := eng.DispatchGroupMessage(ctx, grp.ID, "先别写代码和论文，帮我围绕低剂量 CBCT 金属伪影去除想两个靠谱的创新点让我选", "用户"); err != nil {
		t.Fatalf("DispatchGroupMessage: %v", err)
	}

	select {
	case <-pitchedCh:
		time.Sleep(200 * time.Millisecond)
	case <-time.After(8 * time.Second):
		t.Fatalf("timed out waiting for ideation pitch; order=%v", order)
	}

	mu.Lock()
	got := append([]string(nil), order...)
	mu.Unlock()
	want := []string{"chief", "scout", "chief", "architect", "scout", "critic", "chief"}
	if strings.Join(got, "->") != strings.Join(want, "->") {
		t.Fatalf("expected ideation brake after chief pitch:\ngot:  %v\nwant: %v", got, want)
	}

	reloaded, _ := eng.Store().GetGroup(ctx, grp.ID)
	if reloaded.GoalStage != "ideation" || reloaded.PipelineStage != "hypothesis_ideation" {
		t.Fatalf("expected goalStage=ideation and pipelineStage=hypothesis_ideation, got goal=%q stage=%q", reloaded.GoalStage, reloaded.PipelineStage)
	}
	msgs, _ := eng.Store().ListMessages(ctx, ChatKindGroup, grp.ID, reloaded.CurrentPartID, 20)
	foundPitchCard := false
	for _, m := range msgs {
		for _, w := range m.Widgets {
			if w.Kind == "idea_pitch" {
				foundPitchCard = true
			}
		}
	}
	if !foundPitchCard {
		t.Fatalf("expected idea_pitch card attached to Chief's message")
	}

	// Select idea-2 and verify plan/selected_idea.md + goalStage upgrade
	if _, err := eng.SelectInnovationIdea(ctx, grp.ID, "idea-2", "survey_and_plan", "优先测试高金属密度子集", false); err != nil {
		t.Fatalf("SelectInnovationIdea: %v", err)
	}
	selectedRaw, err := os.ReadFile(filepath.Join(groupWorkspaceRoot(eng, reloaded), "plan", "selected_idea.md"))
	if err != nil || !strings.Contains(string(selectedRaw), "课程式伪影梯度解耦") {
		t.Fatalf("expected plan/selected_idea.md written for idea-2, err=%v content=%s", err, string(selectedRaw))
	}
}

func TestTrackARunnerRelayAndCriticPivotToFallback(t *testing.T) {
	eng, grp := newTestPipelineEngine(t)
	ctx := context.Background()
	repoDir := t.TempDir()
	grp.RepoPath = repoDir
	grp.PathMode = "local_only"
	grp.TrainCmd = `printf 'psnr=29.10 ssim=0.880\n'`
	grp.PipelineStage = "experiment_plan"
	grp.GoalStage = "experiment_only"
	grp.PipelineMeta = &ResearchPipelineMeta{
		Track:             "track_a_code",
		SelectedIdeaID:    "idea-1",
		SelectedIdeaTitle: "主选方案 A",
		MaxPivots:         2,
		CandidateIdeas: []InnovationCandidate{
			{ID: "idea-1", Title: "主选方案 A", CoreMechanism: "机制 A", CriticVerdict: "primary", CriticScore: 8.5, NoveltyStatus: "green"},
			{ID: "idea-2", Title: "备选方案 B", CoreMechanism: "机制 B", CriticVerdict: "fallback", CriticScore: 7.9, NoveltyStatus: "green"},
		},
	}
	_ = eng.Store().SaveGroup(ctx, *grp)

	// Engineer -> Runner (Track A)
	engBot, _ := eng.Store().GetBot(ctx, "engineer")
	dec1 := nextResearchChainStep(grp, *engBot, "代码改好了", 1)
	if dec1.nextRole != "runner" {
		t.Fatalf("expected Track A engineer to relay to runner, got %+v", dec1)
	}

	// Runner -> Critic
	grp.PipelineStage = "experiment_exec"
	runnerBot, _ := eng.Store().GetBot(ctx, "runner")
	dec2 := nextResearchChainStep(grp, *runnerBot, "Runner 零 Token 执行完成", 2)
	if dec2.nextRole != "critic" {
		t.Fatalf("expected runner to relay to critic, got %+v", dec2)
	}

	// Critic [PIVOT_IDEA] -> Architect with triggerPivot=true
	criticBot, _ := eng.Store().GetBot(ctx, "critic")
	dec3 := nextResearchChainStep(grp, *criticBot, "代码没问题，但探针指标比基线掉了 1.2 dB，假设被证伪。\n[PIVOT_IDEA]", 3)
	if dec3.nextRole != "architect" || !dec3.triggerPivot || dec3.nextStage != "experiment_plan" {
		t.Fatalf("expected critic [PIVOT_IDEA] to trigger pivot back to architect/experiment_plan, got %+v", dec3)
	}

	fallback, err := eng.PivotToFallbackIdea(ctx, grp.ID, "探针 PSNR 下降 1.2 dB")
	if err != nil || fallback == nil || fallback.ID != "idea-2" {
		t.Fatalf("expected pivot to idea-2, got fallback=%+v err=%v", fallback, err)
	}
	afterPivot, _ := eng.Store().GetGroup(ctx, grp.ID)
	if afterPivot.PipelineMeta.PivotCount != 1 || afterPivot.PipelineMeta.SelectedIdeaID != "idea-2" {
		t.Fatalf("unexpected pivot state: %+v", afterPivot.PipelineMeta)
	}
}

func TestSaveCandidateToIdeaCanvasAndArxivSectionExtraction(t *testing.T) {
	eng, grp := newTestPipelineEngine(t)
	ctx := context.Background()

	var captured ResearchIdeaSaveInput
	eng.hooks.SaveResearchIdea = func(ctx context.Context, input ResearchIdeaSaveInput) (map[string]any, error) {
		captured = input
		return map[string]any{"id": "idea-saved-1", "question": input.Question, "status": "Idea"}, nil
	}
	_, _ = eng.RegisterVerifiedCitation(ctx, grp.ID, VerifiedCitation{
		CiteKey: "du2024mar", Title: "Metal Artifact Reduction in CBCT", Year: 2024, Venue: "IEEE TMI", DOI: "10.1109/tmi.2024.0001",
	})
	_, _, err := eng.SubmitIdeaCandidates(ctx, grp.ID, []InnovationCandidate{
		{
			ID:                 "idea-1",
			Title:              "双域边界不确定性门控",
			Axis:               "representation",
			TargetFailure:      "高密度金属边界振铃严重",
			BrokenAssumption:   "现有网络默认投影域插值无误差",
			CoreMechanism:      "显式估计金属边界不确定性以动态调节频域残差权重",
			MinimalProbe:       "在 10 例高金属切片子集上检查边界梯度误差是否下降",
			SupportingCiteKeys: []string{"du2024mar"},
		},
	}, false)
	if err != nil {
		t.Fatalf("SubmitIdeaCandidates: %v", err)
	}

	saved, err := eng.SaveCandidateToIdeaCanvas(ctx, grp.ID, "idea-1", nil)
	if err != nil || saved["id"] != "idea-saved-1" {
		t.Fatalf("SaveCandidateToIdeaCanvas failed: saved=%+v err=%v", saved, err)
	}
	if len(captured.Evidence) != 1 || captured.Evidence[0].Origin != "研究建议" {
		t.Fatalf("expected verified citation attached as 研究建议 evidence, got %+v", captured.Evidence)
	}

	// OpenAlex inverted index abstract reconstruction
	abs := reconstructOpenAlexAbstract(map[string][]int{"Sparse": {0}, "CBCT": {1}, "fails": {2}, "under": {3}, "metal": {4}}, 1600)
	if abs != "Sparse CBCT fails under metal" {
		t.Fatalf("unexpected OpenAlex abstract: %q", abs)
	}

	// arXiv HTML focused section extraction preserves Limitations and Conclusion even on long papers
	filler := strings.Repeat("Detailed derivation and unrelated background paragraph text. ", 250)
	longPaper := "Abstract\nWe study sparse-view CBCT.\n\n1 Introduction\n" + filler +
		"\n\n5 Limitations\nOur method degrades sharply under severe metal implants.\n\n6 Conclusion\nFuture work should decouple metal traces.\n"
	focused := extractArxivFocusedSections(longPaper, 4000)
	if !strings.Contains(focused, "degrades sharply under severe metal implants") || !strings.Contains(focused, "decouple metal traces") {
		t.Fatalf("expected arXiv focused extraction to keep Limitations & Conclusion, got:\n%s", focused)
	}
}

func TestProbeThenFullRunMultiPivotAndIDNormalization(t *testing.T) {
	eng, grp := newTestPipelineEngine(t)
	ctx := context.Background()
	repoDir := t.TempDir()
	grp.RepoPath = repoDir
	grp.PathMode = "local_only"
	grp.TrainCmd = `printf 'psnr=31.40 ssim=0.912\n'`
	grp.PipelineStage = "experiment_exec"
	grp.GoalStage = "experiment_only"
	grp.PipelineMeta = &ResearchPipelineMeta{
		Track:    "track_a_code",
		MaxPivots: 2,
	}
	_ = eng.Store().SaveGroup(ctx, *grp)

	// 1. Architect may set probeCmd via configure_research_pipeline, but cannot mutate frozenPaths
	archBot, _ := eng.Store().GetBot(ctx, "architect")
	if err := assertResearchToolAllowed(archBot, grp, "configure_research_pipeline", map[string]any{"probeCmd": `printf 'psnr=28.10\n'`}); err != nil {
		t.Fatalf("expected Architect to be allowed to set probeCmd, got %v", err)
	}
	if err := assertResearchToolAllowed(archBot, grp, "configure_research_pipeline", map[string]any{"frozenPaths": []any{"eval.py"}}); err == nil {
		t.Fatalf("expected Architect to be blocked from modifying frozenPaths")
	}
	if _, _, err := eng.ConfigureResearchPipeline(ctx, grp.ID, map[string]any{"probeCmd": `printf 'psnr=28.10\n'`}); err != nil {
		t.Fatalf("ConfigureResearchPipeline(probeCmd): %v", err)
	}

	// 2. Submit 3 candidates, then update with "idea_1" / "2" / "方案3" variants — should NOT duplicate beyond 3
	_, _, _ = eng.SubmitIdeaCandidates(ctx, grp.ID, []InnovationCandidate{
		{ID: "idea-1", Title: "方案 A", CoreMechanism: "机制 A"},
		{ID: "idea-2", Title: "方案 B", CoreMechanism: "机制 B"},
		{ID: "idea-3", Title: "方案 C", CoreMechanism: "机制 C"},
	}, false)
	_, widgets, _ := eng.SubmitIdeaCandidates(ctx, grp.ID, []InnovationCandidate{
		{ID: "idea_1", NoveltyStatus: "green", CriticScore: 8.8, CriticVerdict: "primary"},
		{ID: "2", NoveltyStatus: "green", CriticScore: 8.1, CriticVerdict: "fallback"},
		{ID: "方案3", NoveltyStatus: "yellow", CriticScore: 7.5, CriticVerdict: "fallback"},
	}, true)
	reloaded, _ := eng.Store().GetGroup(ctx, grp.ID)
	if len(reloaded.PipelineMeta.CandidateIdeas) != 3 {
		t.Fatalf("expected 3 merged candidates (no duplicates), got %d", len(reloaded.PipelineMeta.CandidateIdeas))
	}

	// Seed Chief pitch message and verify SelectInnovationIdea syncs widget RawJSON.selectedIdeaId & status
	pitchMsg := Message{
		ID: newID("msg"), ChatKind: ChatKindGroup, ChatID: grp.ID, PartID: reloaded.CurrentPartID,
		SenderKind: "bot", SenderID: "chief", SenderName: "Chief", Content: "请拍板", Widgets: widgets, Status: "done", CreatedAt: nowISO(),
	}
	_ = eng.Store().InsertMessage(ctx, &pitchMsg)
	if _, err := eng.SelectInnovationIdea(ctx, grp.ID, "idea-1", "experiment_only", "", false); err != nil {
		t.Fatalf("SelectInnovationIdea: %v", err)
	}
	msgs, _ := eng.Store().ListMessages(ctx, ChatKindGroup, grp.ID, reloaded.CurrentPartID, 5)
	if len(msgs) == 0 || len(msgs[len(msgs)-1].Widgets) == 0 || msgs[len(msgs)-1].Widgets[0].Status != "answered" || !strings.Contains(msgs[len(msgs)-1].Widgets[0].RawJSON, `"selectedIdeaId":"idea-1"`) {
		t.Fatalf("expected pitch widget synced with selectedIdeaId=idea-1, got %+v", msgs)
	}

	// 3. Multi-pivot must advance idea-1 -> idea-2 -> idea-3 without looping back to idea-1
	fb1, err := eng.PivotToFallbackIdea(ctx, grp.ID, "idea-1 探针证伪")
	if err != nil || fb1 == nil || fb1.ID != "idea-2" {
		t.Fatalf("expected 1st pivot -> idea-2, got %+v err=%v", fb1, err)
	}
	fb2, err := eng.PivotToFallbackIdea(ctx, grp.ID, "idea-2 探针证伪")
	if err != nil || fb2 == nil || fb2.ID != "idea-3" {
		t.Fatalf("expected 2nd pivot -> idea-3 (not looping to idea-1), got %+v err=%v", fb2, err)
	}

	// 4. Two-phase Probe -> Full Run relay & sanity ledger isolation
	_, _, _ = eng.ConfigureResearchPipeline(ctx, grp.ID, map[string]any{"probeCmd": `printf 'psnr=28.10\n'`})
	grpNow, _ := eng.Store().GetGroup(ctx, grp.ID)
	grpNow.PipelineStage = "experiment_exec"
	_ = eng.Store().SaveGroup(ctx, *grpNow)

	runnerBot, _ := eng.Store().GetBot(ctx, "runner")
	criticBot, _ := eng.Store().GetBot(ctx, "critic")

	// Run 1: Probe executes -> RoleTag=="sanity", LastRunKind=="probe"
	if _, err := eng.runZeroTokenRunnerTurn(ctx, ChatKindGroup, grp.ID, grpNow.CurrentPartID, "run1", *runnerBot, grpNow, nil, "执行最小验证"); err != nil {
		t.Fatalf("probe runner turn: %v", err)
	}
	afterProbe, _ := eng.Store().GetGroup(ctx, grp.ID)
	if !afterProbe.PipelineMeta.ProbePassed || afterProbe.PipelineMeta.LastRunKind != "probe" {
		t.Fatalf("expected ProbePassed=true and LastRunKind=probe, got %+v", afterProbe.PipelineMeta)
	}
	decAfterProbe := nextResearchChainStep(afterProbe, *criticBot, "探针信号成立 [EXP_PASS]", 3)
	if decAfterProbe.nextRole != "runner" || decAfterProbe.nextStage != "experiment_exec" {
		t.Fatalf("expected Critic [EXP_PASS] after probe to relay back to runner for full run, got %+v", decAfterProbe)
	}

	// Run 2: Full TrainCmd executes -> RoleTag!="sanity", LastRunKind=="full", then Critic [EXP_PASS] -> chief/result_synthesis
	if _, err := eng.runZeroTokenRunnerTurn(ctx, ChatKindGroup, grp.ID, afterProbe.CurrentPartID, "run2", *runnerBot, afterProbe, nil, decAfterProbe.taskHint); err != nil {
		t.Fatalf("full runner turn: %v", err)
	}
	afterFull, _ := eng.Store().GetGroup(ctx, grp.ID)
	if afterFull.PipelineMeta.LastRunKind != "full" {
		t.Fatalf("expected LastRunKind=full, got %+v", afterFull.PipelineMeta)
	}
	decAfterFull := nextResearchChainStep(afterFull, *criticBot, "全量结果扎实 [EXP_PASS]", 5)
	if decAfterFull.nextRole != "chief" || decAfterFull.nextStage != "result_synthesis" {
		t.Fatalf("expected Critic [EXP_PASS] after full run to relay to chief/result_synthesis, got %+v", decAfterFull)
	}
	agg, _, err := eng.AggregateExperimentResults(ctx, grp.ID)
	if err != nil || agg.ValidCount != 1 || agg.ExcludedCount != 1 {
		t.Fatalf("expected 1 valid full run and 1 excluded sanity probe run in aggregation, got valid=%d excluded=%d err=%v", agg.ValidCount, agg.ExcludedCount, err)
	}
}

func TestArchitectSpecCardAndEngineerLiveExecutionPlan(t *testing.T) {
	eng, _ := openTestEngine(t)
	ctx := context.Background()
	grp, err := eng.SeedResearchTeam(ctx)
	if err != nil {
		t.Fatalf("SeedResearchTeam: %v", err)
	}

	whitepaper := `# PhysAgent-SSD：面向空间掩模调制低剂量 CBCT 的物理感知闭环重建实验方案白皮书

> **文档定位**：本白皮书面向 MICCAI / IEEE TMI 投稿标准，严格适配多卡 RTX 2080 Ti (11GB)。

## 一、 实验动机（Experimental Motivation）
> **核心科学假设**：通过低秩物理逆解与置信度门控状态空间扫描，在等剂量下超越稀疏视角范式。

## 二、 实验方法（Experimental Methodology: PhysAgent-SSD）
### 2.5 供 Engineer 逐步执行的工程实现步骤清单
1. 建立隔离实验分支并实现 Mask-Aware LR-PInv 模块
2. 实现 Tri-Axis MG-SSD 主干与 Polar-DeRing 去环头
3. 编写最小证伪探针脚本并执行前向/反传自检

## 三、 实验设计（Experimental Design）
## 四、 顶会/顶刊论文构思（Paper Conceptualization）
`
	specCard := BuildExperimentSpecCard("plan/experiment_plan.md", whitepaper)
	if specCard.Kind != "experiment_spec" || !strings.Contains(specCard.Title, "PhysAgent-SSD") {
		t.Fatalf("unexpected specCard: %+v", specCard)
	}
	if !strings.Contains(specCard.RawJSON, "建立隔离实验分支") || !strings.Contains(specCard.RawJSON, "核心科学假设") && !strings.Contains(specCard.RawJSON, "低秩物理逆解") {
		t.Fatalf("expected parsed hypothesis and stepPreview in specCard RawJSON, got %s", specCard.RawJSON)
	}

	engBot, _ := eng.Store().GetBot(ctx, "engineer")
	// Step 1 active, Step 2 & 3 pending (also verify duplicate in_progress normalization)
	plan1, card1, _, err := eng.UpdateExperimentPlan(ctx, grp, *engBot, "wrk_plan_1", map[string]any{
		"steps": []any{
			map[string]any{"id": "s1", "title": "实现 Mask-Aware LR-PInv 低秩逆解层", "status": "in_progress"},
			map[string]any{"id": "s2", "title": "实现 Tri-Axis MG-SSD 三轴状态空间扫描", "status": "running"},
			map[string]any{"id": "s3", "title": "执行最小探针张量与梯度自检", "status": "pending"},
		},
	})
	if err != nil {
		t.Fatalf("UpdateExperimentPlan 1: %v", err)
	}
	if plan1.Steps[0].Status != "in_progress" || plan1.Steps[1].Status != "pending" {
		t.Fatalf("expected single in_progress enforcement, got %+v", plan1.Steps)
	}
	// Live mirror into Group Chat while streaming
	if !eng.SyncGroupLiveMirrorMessage(ctx, grp, *engBot, "wrk_plan_1", []WidgetCard{card1}, "", nil, "streaming") {
		t.Fatalf("expected SyncGroupLiveMirrorMessage to create live group message")
	}

	// Step 1 completed, Step 2 in_progress -> same PlanID, single card upserted in place
	plan2, card2, _, err := eng.UpdateExperimentPlan(ctx, grp, *engBot, "wrk_plan_1", map[string]any{
		"steps": []any{
			map[string]any{"id": "s1", "title": "实现 Mask-Aware LR-PInv 低秩逆解层", "status": "completed"},
			map[string]any{"id": "s2", "title": "实现 Tri-Axis MG-SSD 三轴状态空间扫描", "status": "in_progress"},
			map[string]any{"id": "s3", "title": "执行最小探针张量与梯度自检", "status": "pending"},
		},
	})
	if err != nil || plan2.PlanID != plan1.PlanID {
		t.Fatalf("expected stable PlanID %s, got %s err=%v", plan1.PlanID, plan2.PlanID, err)
	}
	merged := UpsertMessageWidgets([]WidgetCard{card1}, []WidgetCard{card2})
	if len(merged) != 1 {
		t.Fatalf("expected UpsertMessageWidgets to replace singleton execution_plan in place, got %d widgets", len(merged))
	}

	// Turn finishes cleanly -> FinalizeExecutionPlanOnTurnEnd marks lingering in_progress as completed,
	// and SyncGroupLiveMirrorMessage merges final prose into the exact same Group Chat message (no duplicate!).
	settled := eng.FinalizeExecutionPlanOnTurnEnd(ctx, grp.ID, merged, false)
	eng.SyncGroupLiveMirrorMessage(ctx, grp, *engBot, "wrk_plan_1", settled, "全部模块与探针自检已完成，移交 @Runner", nil, "done")

	gMsgs, _ := eng.Store().ListMessages(ctx, ChatKindGroup, grp.ID, grp.CurrentPartID, 10)
	botCount := 0
	for _, m := range gMsgs {
		if m.SenderID == "engineer" && m.WorkID == "wrk_plan_1" {
			botCount++
			if m.Status != "done" || !strings.Contains(m.Content, "全部模块与探针自检已完成") || len(m.Widgets) != 1 {
				t.Fatalf("unexpected finalized live group message: %+v", m)
			}
			if strings.Contains(m.Widgets[0].RawJSON, `"status":"in_progress"`) {
				t.Fatalf("expected no lingering in_progress step after turn settle, got %s", m.Widgets[0].RawJSON)
			}
		}
	}
	if botCount != 1 {
		t.Fatalf("expected exactly 1 merged engineer message in group chat, got %d", botCount)
	}
}

func TestSelectiveGroupMembershipBlocksUnauthorizedDelegationAndAdaptsChain(t *testing.T) {
	eng, grp := newTestPipelineEngine(t)
	ctx := context.Background()

	// Configure a lean 3-Bot ideation group: only Chief + Scout + Architect (no Critic/Engineer/Runner/Writer)
	grp.Members = []string{"chief", "scout", "architect"}
	grp.AdminBotID = "chief"
	grp.GoalStage = "ideation"
	grp.PipelineStage = "hypothesis_ideation"
	_ = eng.Store().SaveGroup(ctx, *grp)

	chiefBot, _ := eng.Store().GetBot(ctx, "chief")
	scoutBot, _ := eng.Store().GetBot(ctx, "scout")

	// 1. Chief attempting to delegate_work or note_bot to Engineer (not in grp.Members) MUST be rejected!
	if _, _, _, err := eng.executeTool(ctx, chiefBot, grp, nil, "delegate_work", map[string]any{
		"to":   "engineer",
		"goal": "帮忙改一段代码",
	}); err == nil || !strings.Contains(err.Error(), "无权委派") {
		t.Fatalf("expected delegate_work to non-member Engineer to fail with permission error, got err=%v", err)
	}
	if _, _, _, err := eng.executeTool(ctx, chiefBot, grp, nil, "note_bot", map[string]any{
		"to":      "writer",
		"message": "准备写初稿",
	}); err == nil || !strings.Contains(err.Error(), "不在当前群聊") {
		t.Fatalf("expected note_bot to non-member Writer to fail with permission error, got err=%v", err)
	}

	// 2. Scout finishing novelty check in a group WITHOUT Critic must smoothly route back to Chief (not dead-end on Critic!)
	dec := nextResearchChainStep(grp, *scoutBot, "查重全部完成，均未撞车", 2)
	if dec.nextRole != "chief" || !dec.ensurePitch {
		t.Fatalf("expected Scout in Critic-less group to route directly to Chief pitch, got %+v", dec)
	}

	// 3. Long shell commands in toolHumanLabel must be clipped so the dynamic island never overflows
	longCmd := "python3 -u train_physagent_ssd.py --config configs/mask_cbct_2080ti.yaml --epochs 120 --batch-size 4 --lr 2e-4 --lambda-phys 0.5 --lambda-dering 0.2 --save-dir /data/experiments/run_001"
	lbl := toolHumanLabel("run_command", map[string]any{"command": longCmd})
	if len([]rune(lbl)) > 42 {
		t.Fatalf("expected toolHumanLabel to clip long command, got len=%d label=%q", len([]rune(lbl)), lbl)
	}
}

func TestMaxTwoReviewRejectionsAndLiteratureBudgetCap(t *testing.T) {
	eng, grp := newTestPipelineEngine(t)
	ctx := context.Background()
	grp.TopicGoal = "CBCT 稀疏视角重建"
	grp.TopicLocked = true
	grp.GoalStage = "survey_and_plan"
	grp.PipelineStage = "hypothesis_ideation"
	grp.PipelineMeta = &ResearchPipelineMeta{}
	_ = eng.Store().SaveGroup(ctx, *grp)

	chiefBot, _ := eng.Store().GetBot(ctx, "chief")
	scoutBot, _ := eng.Store().GetBot(ctx, "scout")
	archBot, _ := eng.Store().GetBot(ctx, "architect")
	criticBot, _ := eng.Store().GetBot(ctx, "critic")

	// 1. Literature tool scoping: Architect and Critic must NOT have slow external web/academic search tools in Research Groups
	archSpecs := map[string]bool{}
	for _, s := range ResearchBotToolSpecs(*archBot, grp) {
		archSpecs[s.Name] = true
	}
	if archSpecs["academic_search"] || archSpecs["web_search"] || archSpecs["web_fetch"] {
		t.Fatalf("expected external search tools stripped from Architect in research group")
	}
	if err := assertResearchToolAllowed(criticBot, grp, "academic_search", map[string]any{"query": "cbct"}); err == nil {
		t.Fatalf("expected Critic to be blocked from calling academic_search in research group")
	}
	if maxExternalLiteratureCallsForTurn(*scoutBot, grp) != 6 {
		t.Fatalf("expected Scout initial external search cap = 6, got %d", maxExternalLiteratureCallsForTurn(*scoutBot, grp))
	}

	// 2. Ideation relay: max 2 rejections, and revision rounds skip Scout completely!
	// Rejection #1 (IdeationRound 0 -> 1)
	dRej1 := nextResearchChainStep(grp, *criticBot, "三个方案全是缝合怪，打回重想。\n[RETHINK_IDEAS]", 4)
	if dRej1.nextRole != "architect" || !dRej1.incIdeaRound {
		t.Fatalf("expected 1st ideation rejection to bounce to architect with incIdeaRound, got %+v", dRej1)
	}
	grp.PipelineMeta.IdeationRound = 1
	// Architect revision #1 MUST skip Scout and go straight to Critic!
	dArchRev1 := nextResearchChainStep(grp, *archBot, "已重新构思三个正交方案", 5)
	if dArchRev1.nextRole != "critic" {
		t.Fatalf("expected Architect revision round (IdeationRound=1) to skip Scout and route straight to Critic, got %+v", dArchRev1)
	}
	// Rejection #2 (IdeationRound 1 -> 2)
	dRej2 := nextResearchChainStep(grp, *criticBot, "还是不够犀利，再打回一次。\n[RETHINK_IDEAS]", 6)
	if dRej2.nextRole != "architect" || !dRej2.incIdeaRound {
		t.Fatalf("expected 2nd ideation rejection to bounce to architect with incIdeaRound, got %+v", dRej2)
	}
	grp.PipelineMeta.IdeationRound = 2
	// Attempted 3rd rejection MUST be blocked and forced to converge to Chief!
	dRej3 := nextResearchChainStep(grp, *criticBot, "我还想打回第三次。\n[RETHINK_IDEAS]", 8)
	if dRej3.nextRole != "chief" || !dRej3.ensurePitch || dRej3.incIdeaRound {
		t.Fatalf("expected 3rd ideation rejection to be forbidden and auto-advance to Chief pitch, got %+v", dRej3)
	}

	// 3. Experiment plan relay: max 2 rejections, zero Scout calls, auto-advance after 2!
	grp.PipelineStage = "experiment_plan"
	grp.PipelineMeta.PlanReviewRejects = 0
	grp.PipelineMeta.PlanPostRejectRevisions = 0
	pRej1 := nextResearchChainStep(grp, *criticBot, "消融设计缺关键基线，打回修改。\n[REVISE_PLAN]", 2)
	if pRej1.nextRole != "architect" || !pRej1.incPlanReject {
		t.Fatalf("expected 1st plan rejection to bounce to architect, got %+v", pRej1)
	}
	grp.PipelineMeta.PlanReviewRejects = 1
	pRev1 := nextResearchChainStep(grp, *archBot, "已补齐防审稿基线表", 3)
	if pRev1.nextRole != "critic" || !pRev1.incPlanRevise {
		t.Fatalf("expected 1st plan revision to return to critic, got %+v", pRev1)
	}
	grp.PipelineMeta.PlanPostRejectRevisions = 1
	pRej2 := nextResearchChainStep(grp, *criticBot, "探针判据还需量化，第二次打回。\n[REVISE_PLAN]", 4)
	if pRej2.nextRole != "architect" || !pRej2.incPlanReject {
		t.Fatalf("expected 2nd plan rejection to bounce to architect, got %+v", pRej2)
	}
	grp.PipelineMeta.PlanReviewRejects = 2
	// Architect completing 2nd revision advances straight to Chief (survey_and_plan) without 3rd review!
	pRev2 := nextResearchChainStep(grp, *archBot, "已量化探针判据并定稿", 5)
	if pRev2.nextRole != "chief" || pRev2.nextStage != "result_synthesis" {
		t.Fatalf("expected 2nd plan revision to converge directly to Chief result_synthesis, got %+v", pRev2)
	}
	// Even if Critic runs at PlanReviewRejects == 2, a 3rd rejection is strictly blocked!
	pRej3 := nextResearchChainStep(grp, *criticBot, "继续打回第三次。\n[REVISE_PLAN]", 6)
	if pRej3.nextRole != "chief" || pRej3.incPlanReject {
		t.Fatalf("expected 3rd plan rejection to be blocked and route to Chief, got %+v", pRej3)
	}

	// 4. Synchronous delegate_work guard: block Scout literature re-calls on rejection rounds & cap Critic rejections at 2
	grp.PipelineStage = "experiment_plan"
	grp.PipelineMeta.IdeationRound = 0
	grp.PipelineMeta.PlanReviewRejects = 0
	grp.PipelineMeta.PlanPostRejectRevisions = 0
	_ = eng.Store().SaveGroup(ctx, *grp)

	var scoutTurns, archTurns, criticTurns int
	eng.testLLM = func(callCtx context.Context, bot Bot, messages []ai.Message, onDelta func(string)) (string, string, string, error) {
		switch canonicalResearchRole(bot) {
		case "scout":
			scoutTurns++
			return "调研完成", "mock", "mock", nil
		case "architect":
			archTurns++
			return "实验方案已修订完成", "mock", "mock", nil
		case "critic":
			criticTurns++
			return "评审不通过，需要打回修改。\n[REVISE_PLAN]", "mock", "mock", nil
		default:
			return "ok", "mock", "mock", nil
		}
	}

	parentWork, _ := eng.Coord().CreateWork(ctx, chiefBot.ID, grp.ID, "group_request", "user", "制定实验方案")
	// Critic rejection #1
	out1, _, _, err := eng.executeTool(ctx, chiefBot, grp, &parentWork, "delegate_work", map[string]any{"to": "critic", "goal": "评审方案"})
	if err != nil || !strings.Contains(out1, "1/2") {
		t.Fatalf("expected 1/2 rejection counter on 1st Critic reject, got out=%q err=%v", out1, err)
	}
	// Chief trying to wake Scout to fill literature gaps after rejection MUST be intercepted without calling Scout LLM!
	outScout, _, _, err := eng.executeTool(ctx, chiefBot, grp, &parentWork, "delegate_work", map[string]any{"to": "scout", "goal": "补查文献缺口"})
	if err != nil || scoutTurns != 0 || !strings.Contains(outScout, "禁止打回补文献循环") {
		t.Fatalf("expected Scout delegation blocked during rejection round (scoutTurns=%d), got out=%q err=%v", scoutTurns, outScout, err)
	}
	// Architect revision #1 -> Critic rejection #2 -> Architect revision #2
	_, _, _, _ = eng.executeTool(ctx, chiefBot, grp, &parentWork, "delegate_work", map[string]any{"to": "architect", "goal": "第1次修订方案"})
	out2, _, _, _ := eng.executeTool(ctx, chiefBot, grp, &parentWork, "delegate_work", map[string]any{"to": "critic", "goal": "复审方案"})
	if !strings.Contains(out2, "2/2") {
		t.Fatalf("expected 2/2 rejection counter on 2nd Critic reject, got out=%q", out2)
	}
	outArch2, _, _, _ := eng.executeTool(ctx, chiefBot, grp, &parentWork, "delegate_work", map[string]any{"to": "architect", "goal": "第2次最终修订"})
	if !strings.Contains(outArch2, "最终修订") {
		t.Fatalf("expected final revision convergence notice after 2nd revision, got out=%q", outArch2)
	}
	// Attempting a 3rd Critic review or 3rd Architect revision MUST short-circuit without invoking LLM!
	outCrit3, _, _, _ := eng.executeTool(ctx, chiefBot, grp, &parentWork, "delegate_work", map[string]any{"to": "critic", "goal": "第3次评审"})
	if criticTurns != 2 || !strings.Contains(outCrit3, "已达最多打回 2 次上限") {
		t.Fatalf("expected 3rd Critic delegation short-circuited (criticTurns=%d), got out=%q", criticTurns, outCrit3)
	}
	outArch3, _, _, _ := eng.executeTool(ctx, chiefBot, grp, &parentWork, "delegate_work", map[string]any{"to": "architect", "goal": "第3次改稿"})
	if archTurns != 2 || !strings.Contains(outArch3, "已完成 2 轮打回修订上限") {
		t.Fatalf("expected 3rd post-reject Architect delegation short-circuited (archTurns=%d), got out=%q", archTurns, outArch3)
	}
}




