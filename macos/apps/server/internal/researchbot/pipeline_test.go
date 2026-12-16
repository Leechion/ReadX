package researchbot

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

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
