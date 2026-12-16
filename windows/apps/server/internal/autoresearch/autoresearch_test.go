package autoresearch

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestAssertMutablePath(t *testing.T) {
	if err := AssertMutablePath("eval/test.py", nil); err == nil {
		t.Fatalf("expected default frozen eval/ path to be rejected")
	}
	if err := AssertMutablePath("src/model.py", nil); err != nil {
		t.Fatalf("expected mutable src/model.py to pass, got %v", err)
	}
	if err := AssertMutablePath("benchmarks/score.py", []string{"benchmarks/"}); err == nil {
		t.Fatalf("expected custom frozen benchmarks/ path to be rejected")
	}
	if err := AssertMutablePath("../escape.py", nil); err == nil {
		t.Fatalf("expected path traversal to be rejected")
	}
}

func TestDowngradeBatchInCommand(t *testing.T) {
	next, changed := downgradeBatchInCommand("python train.py --batch_size 32 --grad_accum 1")
	if !changed {
		t.Fatalf("expected command to change")
	}
	if !strings.Contains(next, "--batch_size 16") || !strings.Contains(next, "--grad_accum 2") {
		t.Fatalf("unexpected downgraded command: %s", next)
	}
}

func TestRunExperimentMetricsAndArtifacts(t *testing.T) {
	dir := t.TempDir()
	artDir := t.TempDir()
	res, err := RunExperiment(context.Background(), RunRequest{
		WorkDir:     dir,
		ArtifactDir: artDir,
		Command:     `printf '{"psnr": 34.52, "ssim": 0.941}\nloss=0.123\n' && printf 'fake-png' > curve.png`,
	})
	if err != nil {
		t.Fatalf("RunExperiment failed: %v", err)
	}
	if !res.Success || res.ExitCode != 0 {
		t.Fatalf("expected success, got exit=%d reason=%s", res.ExitCode, res.FailureReason)
	}
	if res.Metrics["psnr"] != 34.52 || res.Metrics["ssim"] != 0.941 || res.Metrics["loss"] != 0.123 {
		t.Fatalf("unexpected metrics: %+v", res.Metrics)
	}
	if len(res.ArtifactPaths) != 1 {
		t.Fatalf("expected 1 image artifact, got %+v", res.ArtifactPaths)
	}
}

func TestRunExperimentNoFakeGuard(t *testing.T) {
	if _, err := RunExperiment(context.Background(), RunRequest{WorkDir: "", Command: "echo hi"}); err == nil {
		t.Fatalf("expected empty WorkDir to fail")
	}
	if _, err := RunExperiment(context.Background(), RunRequest{WorkDir: t.TempDir(), Command: ""}); err == nil {
		t.Fatalf("expected empty Command to fail")
	}
}

func TestEnsureWorktreeAndDiff(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	repo := t.TempDir()
	wtBase := t.TempDir()

	runGit := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", repo}, args...)...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v (%s)", args, err, string(out))
		}
	}
	runGit("init")
	runGit("config", "user.email", "test@readx.local")
	runGit("config", "user.name", "ReadX Test")
	if err := os.WriteFile(filepath.Join(repo, "train.py"), []byte("lr = 1e-3\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(repo, "eval"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "eval", "eval.py"), []byte("print('frozen')\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit("add", ".")
	runGit("commit", "-m", "init")

	wtPath, isGit, err := EnsureWorktree(context.Background(), repo, wtBase, "exp-lr", []string{"eval/"})
	if err != nil || !isGit {
		t.Fatalf("EnsureWorktree failed: isGit=%v err=%v", isGit, err)
	}
	if err := os.WriteFile(filepath.Join(wtPath, "train.py"), []byte("lr = 5e-4\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	diff := ComputeBranchDiff(context.Background(), repo, wtPath, "exp-lr", "HEAD", []string{"eval/"}, "train.py")
	if !diff.IsGit || len(diff.Files) == 0 || !strings.Contains(diff.DiffText, "5e-4") {
		t.Fatalf("unexpected diff: %+v", diff)
	}
	branches, err := ListWorktrees(context.Background(), repo, wtBase)
	if err != nil || len(branches) < 2 {
		t.Fatalf("expected at least 2 worktrees, got %+v err=%v", branches, err)
	}
}
