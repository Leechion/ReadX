package httpapi

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestLeePipelinePythonResolvesConfiguredWindowsVenv(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows venv launch behavior")
	}
	root := t.TempDir()
	venvPython := filepath.Join(root, ".retain-runtime", "Scripts", "python.exe")
	basePython := filepath.Join(root, "python", "python.exe")
	if err := os.MkdirAll(filepath.Dir(venvPython), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(basePython), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(venvPython, []byte("venv"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(basePython, []byte("base"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".retain-runtime", "pyvenv.cfg"), []byte("home = "+filepath.Dir(basePython)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	sitePackages := filepath.Join(root, ".retain-runtime", "Lib", "site-packages")
	if err := os.MkdirAll(sitePackages, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("READX_PYTHON", venvPython)

	gotPython, _, gotSitePackages, err := leePipelinePython(root)
	if err != nil {
		t.Fatal(err)
	}
	if gotPython != basePython {
		t.Fatalf("python = %q, want base interpreter %q", gotPython, basePython)
	}
	if gotSitePackages != sitePackages {
		t.Fatalf("site-packages = %q, want %q", gotSitePackages, sitePackages)
	}
}

func TestResourcesSitePackagesLayout(t *testing.T) {
	root := t.TempDir()
	if got := resourcesSitePackages(root); got != "" {
		t.Fatalf("missing site-packages returned %q, want empty", got)
	}
	want := filepath.Join(root, "python", "lib", "python3.12", "site-packages")
	if runtime.GOOS == "windows" {
		want = filepath.Join(root, "python", "Lib", "site-packages")
	}
	if err := os.MkdirAll(want, 0o755); err != nil {
		t.Fatal(err)
	}
	if got := resourcesSitePackages(root); got != want {
		t.Fatalf("resourcesSitePackages = %q, want %q", got, want)
	}
}

func TestProbeLeePythonRejectsMissingModules(t *testing.T) {
	if ok, msg := probeLeePython(filepath.Join(t.TempDir(), "missing-python"), ""); ok || msg == "" {
		t.Fatalf("expected failed probe for missing python, got ok=%v msg=%q", ok, msg)
	}
	if runtime.GOOS != "windows" {
		stubDir := t.TempDir()
		stub := filepath.Join(stubDir, "python3")
		if err := os.WriteFile(stub, []byte("#!/bin/sh\nexit 1\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		if ok, msg := probeLeePython(stub, ""); ok || msg == "" {
			t.Fatalf("expected failed probe for bare python stub, got ok=%v msg=%q", ok, msg)
		}
	}
}
