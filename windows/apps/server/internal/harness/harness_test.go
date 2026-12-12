package harness

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"cbctv2/server/internal/ai"
	"cbctv2/server/internal/appstate"
	"golang.org/x/text/encoding/simplifiedchinese"
)

func TestSandboxRejectsTraversalAndSymlinkEscape(t *testing.T) {
	ws := t.TempDir()
	outside := t.TempDir()
	secret := filepath.Join(outside, "secret.txt")
	if err := os.WriteFile(secret, []byte("top-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws, "ok.txt"), []byte("line1\nline2\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. Traversal & drive & absolute rejections
	for _, bad := range []string{"../secret.txt", "a/../../b", "/etc/passwd", "C:/Windows/win.ini", "CON.txt"} {
		if _, _, err := ResolveInWorkspace(ws, bad, false, false); err == nil {
			t.Fatalf("expected unsafe path error for %q", bad)
		}
	}

	// 2. Symlink outside workspace rejection (skip if OS lacks symlink privilege)
	linkPath := filepath.Join(ws, "escape.txt")
	if err := os.Symlink(secret, linkPath); err == nil {
		if _, _, err := ResolveInWorkspace(ws, "escape.txt", false, false); err == nil {
			t.Fatalf("expected symlink escape to be rejected")
		}
		grep := execGrepSearch(ws, `{"pattern":"top-secret","path":"."}`)
		if grep.IsError || len(grep.Locations) > 0 || strings.Contains(grep.Output, "escape.txt") || !strings.Contains(grep.Output, "未检索到") {
			t.Fatalf("grep_search leaked a symlink target outside the workspace: %+v", grep)
		}
	}

	// 3. Valid read inside workspace
	out := execReadFile(ws, NewUndoManager(), `{"path":"ok.txt","start_line":1,"end_line":2}`)
	if out.IsError || !strings.Contains(out.Output, "L1: line1") {
		t.Fatalf("unexpected read_file output: %+v", out)
	}
}

func TestEditWriteAskApprovalAnd30StepUndoStack(t *testing.T) {
	ws := t.TempDir()
	target := filepath.Join(ws, "main.tex")
	if err := os.WriteFile(target, []byte("hello world\nsecond line\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	undo := NewUndoManager()
	broker := NewApprovalBroker()

	// 1. Rejection in Ask mode must NOT touch disk
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	args, _ := json.Marshal(map[string]string{
		"path":       "main.tex",
		"old_string": "hello world",
		"new_string": "updated world",
	})
	rejectOutcome := execEditFile(ctx, ws, undo, broker, "sess-1", ModeAsk, "tc-1", string(args), func(req ApprovalRequest) {
		if req.Kind != "edit" || !strings.Contains(req.Diff, "- hello world") {
			t.Errorf("unexpected approval request: %+v", req)
		}
		go func() { _, _ = broker.Resolve(req.ID, false, "once", "不要改这一行") }()
	})
	if !rejectOutcome.Rejected || !rejectOutcome.IsError {
		t.Fatalf("expected rejected outcome, got %+v", rejectOutcome)
	}
	disk, _ := os.ReadFile(target)
	if string(disk) != "hello world\nsecond line\n" {
		t.Fatalf("rejected edit mutated disk: %q", string(disk))
	}

	// 2. Approved edit with scope="session" grants Always Allow for file_write in sess-1
	approveOutcome := execEditFile(ctx, ws, undo, broker, "sess-1", ModeAsk, "tc-2", string(args), func(req ApprovalRequest) {
		go func() { _, _ = broker.Resolve(req.ID, true, "session", "") }()
	})
	if approveOutcome.IsError || !approveOutcome.Mutated || approveOutcome.UndoRemaining != 1 {
		t.Fatalf("expected successful edit, got %+v", approveOutcome)
	}
	disk, _ = os.ReadFile(target)
	if string(disk) != "updated world\nsecond line\n" {
		t.Fatalf("edit did not write expected content: %q", string(disk))
	}

	// 3. Subsequent write_file in Ask mode under sess-1 bypasses prompt via Always Allow!
	writeNewArgs, _ := json.Marshal(map[string]string{"path": "sub/auto.txt", "content": "allowed in session"})
	prompted := false
	autoByGrant := execWriteFile(ctx, ws, undo, broker, "sess-1", ModeAsk, "tc-2b", string(writeNewArgs), func(req ApprovalRequest) {
		prompted = true
	})
	if prompted || autoByGrant.IsError || !autoByGrant.Mutated {
		t.Fatalf("expected Always Allow to bypass Ask prompt cleanly: prompted=%v out=%+v", prompted, autoByGrant)
	}
	_, _ = undo.UndoLast(ws)

	// 4. Stale overwrite guard for write_file
	// Externally alter main.tex without reading via harness again
	if err := os.WriteFile(target, []byte("external edit!\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	writeArgs, _ := json.Marshal(map[string]string{"path": "main.tex", "content": "clobber"})
	staleOutcome := execWriteFile(ctx, ws, undo, broker, "sess-1", ModeAuto, "tc-3", string(writeArgs), nil)
	if !staleOutcome.IsError || !strings.Contains(staleOutcome.Output, "外部程序修改") {
		t.Fatalf("expected stale write rejection, got %+v", staleOutcome)
	}

	// 5. Undo restores original file content cleanly
	newArgs, _ := json.Marshal(map[string]string{"path": "sub/new.txt", "content": "fresh"})
	newOut := execWriteFile(ctx, ws, undo, broker, "sess-1", ModeAuto, "tc-4", string(newArgs), nil)
	if newOut.IsError || newOut.UndoRemaining != 2 {
		t.Fatalf("expected new file write, got %+v", newOut)
	}
	u1, err := undo.UndoLast(ws)
	if err != nil || !u1.Removed || u1.Path != "sub/new.txt" {
		t.Fatalf("expected undo of created file to remove it: %+v err=%v", u1, err)
	}
	if _, err := os.Stat(filepath.Join(ws, "sub", "new.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected sub/new.txt removed on undo")
	}
	u2, err := undo.UndoLast(ws)
	if err != nil || u2.Path != "main.tex" || u2.Remaining != 0 {
		t.Fatalf("expected second undo to restore main.tex: %+v err=%v", u2, err)
	}
	restored, _ := os.ReadFile(target)
	if string(restored) != "hello world\nsecond line\n" {
		t.Fatalf("unexpected restored content: %q", string(restored))
	}
}

func TestRunCommandStreamingAndProcessTreeTimeout(t *testing.T) {
	ws := t.TempDir()
	broker := NewApprovalBroker()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	cmd := "echo harness-ok"
	args, _ := json.Marshal(map[string]any{"command": cmd, "timeout_sec": 5})
	var logs []string
	approvals := 0
	approveCommand := func(req ApprovalRequest) {
		approvals++
		if req.Category != ApprovalCategoryCommand {
			t.Errorf("unexpected approval category: %q", req.Category)
		}
		if _, err := broker.Resolve(req.ID, true, "once", ""); err != nil {
			t.Errorf("failed to approve command: %v", err)
		}
	}
	out := execRunCommand(ctx, ws, broker, "sess-cmd", ModeAuto, "cmd-1", string(args), approveCommand, func(tail string) {
		logs = append(logs, tail)
	})
	if out.IsError || !strings.Contains(out.Output, "harness-ok") {
		t.Fatalf("unexpected command output: %+v", out)
	}
	if len(logs) == 0 || !strings.Contains(logs[len(logs)-1], "harness-ok") {
		t.Fatalf("expected live streaming log callback, got %+v", logs)
	}

	// Verify timeout cancels long-running child process cleanly
	longCmd := "sleep 10"
	if runtime.GOOS == "windows" {
		longCmd = "ping -n 15 127.0.0.1 >nul"
	}
	longArgs, _ := json.Marshal(map[string]any{"command": longCmd, "timeout_sec": 1})
	started := time.Now()
	timeoutOut := execRunCommand(ctx, ws, broker, "sess-cmd", ModeAuto, "cmd-2", string(longArgs), approveCommand, nil)
	if !timeoutOut.IsError || !strings.Contains(timeoutOut.Output, "超时") {
		t.Fatalf("expected timeout error, got %+v", timeoutOut)
	}
	if approvals != 2 {
		t.Fatalf("expected Auto mode to request approval for both commands, got %d approvals", approvals)
	}
	if time.Since(started) > 4*time.Second {
		t.Fatalf("process tree termination took too long: %s", time.Since(started))
	}
}

func TestFilteredCommandEnvironmentRemovesSecrets(t *testing.T) {
	env := filteredCommandEnvironment([]string{
		"PATH=/usr/bin",
		"HOME=/tmp/home",
		"OPENAI_API_KEY=secret",
		"AWS_SECRET_ACCESS_KEY=secret",
		"CBCT_SERVER_TOKEN=secret",
		"SSH_AUTH_SOCK=/tmp/agent.sock",
		"NODE_OPTIONS=--require=secret.js",
	})
	joined := strings.Join(env, "\n")
	if !strings.Contains(joined, "PATH=/usr/bin") || !strings.Contains(joined, "HOME=/tmp/home") {
		t.Fatalf("filtered environment dropped expected runtime variables: %v", env)
	}
	for _, secret := range []string{"OPENAI_API_KEY", "AWS_SECRET_ACCESS_KEY", "CBCT_SERVER_TOKEN", "SSH_AUTH_SOCK", "NODE_OPTIONS"} {
		if strings.Contains(joined, secret) {
			t.Fatalf("sensitive environment variable %q was retained: %v", secret, env)
		}
	}
}

func TestCommandApprovalGrantIsNotPersisted(t *testing.T) {
	ctx := context.Background()
	sessions := NewSessionStore(nil)
	sessions.mem["legacy-command-grant"] = SessionRecord{
		SessionID: "legacy-command-grant",
		AlwaysAllow: map[string]bool{
			ApprovalCategoryFileWrite: true,
			ApprovalCategoryCommand:   true,
		},
	}
	legacy, ok, err := sessions.Load(ctx, "legacy-command-grant")
	if err != nil || !ok || legacy.AlwaysAllow[ApprovalCategoryCommand] {
		t.Fatalf("legacy command grant was restored: session=%+v ok=%v err=%v", legacy, ok, err)
	}
	if sessions.mem["legacy-command-grant"].AlwaysAllow[ApprovalCategoryCommand] {
		t.Fatal("legacy command grant was not cleared from the in-memory session")
	}
	if err := sessions.Save(ctx, SessionRecord{
		SessionID: "persist-command-grant",
		AlwaysAllow: map[string]bool{
			ApprovalCategoryFileWrite: true,
			ApprovalCategoryCommand:   true,
		},
	}); err != nil {
		t.Fatal(err)
	}
	loaded, ok, err := sessions.Load(ctx, "persist-command-grant")
	if err != nil || !ok {
		t.Fatalf("session load failed: ok=%v err=%v", ok, err)
	}
	if loaded.AlwaysAllow[ApprovalCategoryCommand] || !loaded.AlwaysAllow[ApprovalCategoryFileWrite] {
		t.Fatalf("unexpected persisted approvals: %+v", loaded.AlwaysAllow)
	}
	if err := sessions.GrantAlwaysAllow(ctx, "persist-command-grant", ApprovalCategoryCommand); err != nil {
		t.Fatal(err)
	}
	loaded, _, _ = sessions.Load(ctx, "persist-command-grant")
	if loaded.AlwaysAllow[ApprovalCategoryCommand] {
		t.Fatalf("command approval was persisted after explicit grant: %+v", loaded.AlwaysAllow)
	}

	broker := NewApprovalBroker()
	broker.SeedSessionGrants("persist-command-grant", map[string]bool{ApprovalCategoryCommand: true})
	if broker.IsSessionAllowed("persist-command-grant", ApprovalCategoryCommand) {
		t.Fatal("persisted command grant was restored into the broker")
	}
}

type memKV struct {
	data map[string][]byte
}

func (m *memKV) Get(_ context.Context, key string) ([]byte, bool, error) {
	v, ok := m.data[key]
	if !ok {
		return nil, false, nil
	}
	return append([]byte(nil), v...), true, nil
}

func (m *memKV) Put(_ context.Context, key string, data []byte) error {
	if m.data == nil {
		m.data = map[string][]byte{}
	}
	m.data[key] = append([]byte(nil), data...)
	return nil
}

func TestSessionHistorySanitizationTrimAndDelete(t *testing.T) {
	// 1. sanitizeToolHistory removes incomplete trailing tool_calls and orphaned leading tool messages
	dirty := []ai.ToolMessage{
		{Role: "tool", ToolCallID: "orphan", Content: "stale"},
		{Role: "user", Content: "turn 1"},
		{Role: "assistant", ToolCalls: []ai.ToolCall{{ID: "c1", Name: "read_file"}}},
		{Role: "tool", ToolCallID: "c1", Content: "ok"},
		{Role: "assistant", Content: "ans 1"},
		{Role: "user", Content: "turn 2"},
		{Role: "assistant", ToolCalls: []ai.ToolCall{{ID: "c2a", Name: "read_file"}, {ID: "c2b", Name: "edit_file"}}},
		{Role: "tool", ToolCallID: "c2a", Content: "only one replied"},
	}
	trimmed := TrimToolMessages(dirty, 6)
	if len(trimmed) < 2 || trimmed[0].Role != "user" {
		t.Fatalf("expected trimmed history to start on user turn, got: %+v", trimmed)
	}
	for _, m := range trimmed {
		if m.ToolCallID == "orphan" || m.ToolCallID == "c2a" {
			t.Fatalf("expected dirty tool message stripped, still present: %+v", m)
		}
	}

	// 2. TrimLastUserTurn cleanly rolls back the last user exchange
	beforeRegen := TrimLastUserTurn(dirty)
	if len(beforeRegen) != 4 || beforeRegen[0].Content != "turn 1" || beforeRegen[3].Content != "ans 1" {
		t.Fatalf("unexpected TrimLastUserTurn result: %+v", beforeRegen)
	}

	// 3. Backing Store Delete -> Load reports exists=false even when tombstone "{}" is stored
	kv := &memKV{}
	store := NewSessionStore(appstate.New(kv))
	ctx := context.Background()
	if err := store.Save(ctx, SessionRecord{SessionID: "hs-del-1", WorkspaceRoot: "/ws", Mode: ModeAsk, TurnCount: 1}); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := store.Load(ctx, "hs-del-1"); err != nil || !ok {
		t.Fatalf("expected saved session loadable, ok=%v err=%v", ok, err)
	}
	if err := store.Delete(ctx, "hs-del-1"); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := store.Load(ctx, "hs-del-1"); err != nil || ok {
		t.Fatalf("expected deleted session Load to report ok=false, got ok=%v err=%v", ok, err)
	}
	list, err := store.List(ctx)
	if err != nil || len(list) != 0 {
		t.Fatalf("expected deleted session removed from index, got list=%+v err=%v", list, err)
	}
}

func TestDecodeConsoleBytesHandlesGBKAndMixedLines(t *testing.T) {
	msg := "'head' 不是内部或外部命令，也不是可运行的程序\n或批处理文件。\n"
	gbkBytes, err := simplifiedchinese.GB18030.NewEncoder().Bytes([]byte(msg))
	if err != nil {
		t.Fatal(err)
	}
	if got := decodeConsoleBytes(gbkBytes); got != msg {
		t.Fatalf("expected clean GBK decode %q, got %q", msg, got)
	}

	// Mixed line: valid UTF-8 line followed by GBK line must preserve both cleanly.
	utfLine := []byte("正在检查 main.tex…\n")
	mixed := append(utfLine, gbkBytes...)
	want := "正在检查 main.tex…\n" + msg
	if got := decodeConsoleBytes(mixed); got != want {
		t.Fatalf("expected clean mixed decode %q, got %q", want, got)
	}

	// Incomplete trailing UTF-8 sequence during live streaming flush must not produce U+FFFD or GBK garbling.
	partial := utfLine[:len(utfLine)-2] // truncates inside trailing '…' (E2 80 A6)
	if got := decodeConsoleBytes(partial); got != "正在检查 main.tex" || strings.ContainsRune(got, '\ufffd') {
		t.Fatalf("expected trimmed clean UTF-8 prefix, got %q", got)
	}
}
