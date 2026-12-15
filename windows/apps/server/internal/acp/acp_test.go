package acp

import (
	"context"
	"path/filepath"
	"testing"
)

func TestPermissionBridgeWorkspaceGuard(t *testing.T) {
	root := t.TempDir()
	bridge := &PermissionBridge{WorkspaceRoot: root, AllowNetwork: false}

	ok, _ := bridge.Evaluate("write", filepath.Join(root, "exp-v1", "train.py"), "")
	if !ok {
		t.Fatalf("expected write inside workspace to be allowed")
	}

	ok, _ = bridge.Evaluate("write", filepath.Join(root, "..", "escape.py"), "")
	if ok {
		t.Fatalf("expected path traversal outside workspace to be denied")
	}

	ok, _ = bridge.Evaluate("exec", "", "rm -rf /")
	if ok {
		t.Fatalf("expected dangerous rm -rf command to be blocked")
	}

	ok, _ = bridge.Evaluate("exec", "", "python3 run_experiment.py")
	if !ok {
		t.Fatalf("expected safe python execution to be allowed")
	}
}

func TestDiscoverAndHTTPFallback(t *testing.T) {
	called := false
	reg := Discover(func(_ context.Context, _, user string, _ float64) (string, error) {
		called = true
		return "echo:" + user, nil
	}, "test-http")

	list := reg.List()
	if len(list) < 5 {
		t.Fatalf("expected at least 5 backends (4 CLIs + http-api), got %d", len(list))
	}

	backend := reg.Resolve("http-api", false)
	if backend == nil || backend.ID() != "http-api" {
		t.Fatalf("expected http-api backend, got %#v", backend)
	}
	sess, err := backend.StartSession(context.Background(), SessionConfig{})
	if err != nil {
		t.Fatalf("StartSession failed: %v", err)
	}
	defer sess.Close()
	resp, err := sess.Prompt(context.Background(), PromptRequest{Prompt: "hello"})
	if err != nil {
		t.Fatalf("Prompt failed: %v", err)
	}
	if !called || resp.Text != "echo:hello" {
		t.Fatalf("unexpected response: %+v", resp)
	}
}
