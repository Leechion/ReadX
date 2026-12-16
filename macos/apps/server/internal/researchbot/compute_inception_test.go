package researchbot

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"cbctv2/server/internal/db"
)

func TestComputeNodeSecretEncryptionAndIsolation(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	handle, err := db.Open(ctx, filepath.Join(dir, "reader.db"))
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	defer handle.Close()

	eng, err := NewEngine(handle, dir, ExternalHooks{})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}

	plainPass := "super-secret-lab-ssh-password-9988"
	saved, err := eng.Store().SaveComputeNode(ctx, ComputeNodeSaveInput{
		Name:        "Lab-4090",
		Kind:        "remote_ssh",
		Host:        "10.0.0.88",
		Port:        2222,
		SSHUser:     "researcher",
		AuthKind:    "secret_password",
		SecretValue: plainPass,
		EnvInitCmd:  "conda activate med",
	})
	if err != nil {
		t.Fatalf("SaveComputeNode: %v", err)
	}
	if !saved.HasSecret {
		t.Fatalf("expected HasSecret=true")
	}

	// Verify reader.db stores ciphertext, never plaintext
	var rawStored string
	if err := handle.QueryRow(`SELECT value FROM researchbot_secrets WHERE name = ?`, saved.AuthRef).Scan(&rawStored); err != nil {
		t.Fatalf("query researchbot_secrets: %v", err)
	}
	if strings.Contains(rawStored, plainPass) || !strings.HasPrefix(rawStored, secretCipherPrefix) {
		t.Fatalf("expected encrypted secret in DB, got: %q", rawStored)
	}

	// Verify agent env injection & public secret listing exclude internal SSH credentials
	if list, err := eng.Store().ListSecrets(ctx); err != nil || len(list) != 0 {
		t.Fatalf("expected internal SSH secret hidden from ListSecrets, got %d (err=%v)", len(list), err)
	}
	if env := eng.Store().ResolveSecretEnv(ctx); len(env) != 0 {
		t.Fatalf("expected internal SSH secret excluded from ResolveSecretEnv, got %v", env)
	}

	// Verify in-memory decryption for Go SSH engine succeeds
	cfg, err := eng.Store().ResolveComputeNodeConfig(ctx, saved.ID)
	if err != nil {
		t.Fatalf("ResolveComputeNodeConfig: %v", err)
	}
	if cfg.SecretPlain != plainPass || cfg.Port != 2222 || cfg.SSHUser != "researcher" {
		t.Fatalf("unexpected resolved node config: %+v", cfg)
	}
}

func TestPreflightLocalRepoInferenceAndGroupInceptionPersistence(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	handle, err := db.Open(ctx, filepath.Join(dir, "reader.db"))
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	defer handle.Close()

	eng, err := NewEngine(handle, dir, ExternalHooks{})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}

	repo := filepath.Join(dir, "demo-repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(repo, "train.py"), []byte("print('psnr: 32.1')\n"), 0o644)
	_ = os.WriteFile(filepath.Join(repo, "eval.py"), []byte("print('ssim: 0.91')\n"), 0o644)

	pf := eng.PreflightGroupInception(ctx, GroupPreflightRequest{
		ComputeNodeID: "local",
		PathMode:      "local_only",
		RepoPath:      repo,
	})
	if !pf.OK {
		t.Fatalf("expected preflight OK, got error=%s checks=%+v", pf.Error, pf.Checks)
	}
	if pf.InferredTrainCmd != "python train.py" || pf.InferredEvalCmd != "python eval.py" {
		t.Fatalf("unexpected inferred cmds: train=%q eval=%q", pf.InferredTrainCmd, pf.InferredEvalCmd)
	}
	if pf.FrozenBaselineSHA256 == "" {
		t.Fatalf("expected non-empty FrozenBaselineSHA256")
	}

	// Persist inception contract on group and verify round-trip
	g := Group{
		ID:                   "grp_inception_test",
		Name:                 "课题：低剂量 CBCT 去伪影",
		Named:                true,
		Mode:                 "admin",
		AdminBotID:           "chief",
		Members:              eng.EnsureResearchTeamBots(ctx),
		TopicGoal:            "低剂量 CBCT 金属伪影去除轻量频域模块",
		TopicLocked:          true,
		SeedPapers:           []string{"paper_01"},
		ComputeNodeID:        "local",
		AssignedGPUIDs:       "0",
		ComputeTier:          pf.ComputeTier,
		PathMode:             "local_only",
		RepoPath:             repo,
		TrainCmd:             pf.InferredTrainCmd,
		EvalCmd:              pf.InferredEvalCmd,
		FrozenPaths:          pf.InferredFrozenPaths,
		FrozenBaselineSHA256: pf.FrozenBaselineSHA256,
		GoalStage:            "manuscript_draft",
		AutoPilot:            "full_auto",
	}
	if err := eng.Store().SaveGroup(ctx, g); err != nil {
		t.Fatalf("SaveGroup: %v", err)
	}
	loaded, err := eng.Store().GetGroup(ctx, g.ID)
	if err != nil || loaded == nil {
		t.Fatalf("GetGroup: %v", err)
	}
	if !loaded.TopicLocked || loaded.TopicGoal != g.TopicGoal || loaded.AssignedGPUIDs != "0" || len(loaded.Members) != 7 {
		t.Fatalf("unexpected persisted group inception contract: %+v", loaded)
	}
}
