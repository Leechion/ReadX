package latex

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestDetectRealtimeFindsBridgeInAppResourcesDir(t *testing.T) {
	tmp := t.TempDir()
	translatePackDir := filepath.Join(tmp, "translate-pack")
	appResourcesDir := filepath.Join(tmp, "app-resources")
	bridgePath := filepath.Join(appResourcesDir, "realtime-tex", "bridge.mjs")
	if err := os.MkdirAll(translatePackDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(bridgePath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bridgePath, []byte("export {};\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Setenv("READX_RESOURCES_DIR", translatePackDir)
	t.Setenv("CBCT_APP_RESOURCES_DIR", appResourcesDir)
	t.Setenv("READX_WORKSPACE_DIR", filepath.Join(tmp, "missing-workspace"))

	got := DetectRealtime(context.Background(), filepath.Join(tmp, "data"))
	wantAbs, err := filepath.Abs(bridgePath)
	if err != nil {
		t.Fatal(err)
	}
	if got.Bridge != wantAbs {
		t.Fatalf("DetectRealtime().Bridge = %q, want %q", got.Bridge, wantAbs)
	}
}
