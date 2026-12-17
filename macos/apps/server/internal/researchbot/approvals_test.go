package researchbot

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"cbctv2/server/internal/ai"
)

func TestRequiredApprovalCategoryMatrix(t *testing.T) {
	cases := []struct {
		preset string
		tool   string
		want   string
	}{
		// full / default: never prompts
		{"full", "read_file", ""},
		{"full", "write_file", ""},
		{"full", "patch_file", ""},
		{"full", "mkdir", ""},
		{"full", "rename_file", ""},
		{"full", "create_worktree", ""},
		{"full", "delete_file", ""},
		{"full", "run_command", ""},
		{"", "write_file", ""},
		{"", "run_command", ""},

		// standard / auto: writes auto-allowed; delete & command require approval
		{"standard", "read_file", ""},
		{"standard", "write_file", ""},
		{"standard", "patch_file", ""},
		{"standard", "mkdir", ""},
		{"standard", "rename_file", ""},
		{"standard", "create_worktree", ""},
		{"standard", "delete_file", approvalCategoryFileDelete},
		{"standard", "run_command", approvalCategoryCommand},
		{"auto", "write_file", ""},
		{"auto", "delete_file", approvalCategoryFileDelete},
		{"auto", "run_command", approvalCategoryCommand},

		// workspace / ask: all mutating file tools + delete + command require approval
		{"workspace", "read_file", ""},
		{"workspace", "list_files", ""},
		{"workspace", "write_file", approvalCategoryFileWrite},
		{"workspace", "patch_file", approvalCategoryFileWrite},
		{"workspace", "mkdir", approvalCategoryFileWrite},
		{"workspace", "rename_file", approvalCategoryFileWrite},
		{"workspace", "create_worktree", approvalCategoryFileWrite},
		{"workspace", "delete_file", approvalCategoryFileDelete},
		{"workspace", "run_command", approvalCategoryCommand},
		{"ask", "write_file", approvalCategoryFileWrite},
		{"ask", "delete_file", approvalCategoryFileDelete},
		{"ask", "run_command", approvalCategoryCommand},

		// readonly: hard-blocked in executeTool without interactive prompt
		{"readonly", "write_file", ""},
		{"readonly", "delete_file", ""},
		{"readonly", "run_command", ""},
	}

	for _, tc := range cases {
		got := requiredApprovalCategory(tc.preset, tc.tool)
		if got != tc.want {
			t.Errorf("requiredApprovalCategory(%q, %q) = %q, want %q", tc.preset, tc.tool, got, tc.want)
		}
	}
}

func waitForPendingApproval(t *testing.T, eng *Engine, timeout time.Duration) (string, WidgetCard) {
	t.Helper()
	ctx := context.Background()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		msgs, err := eng.Store().ListMessages(ctx, ChatKindBot, "chief", "", 50)
		if err == nil {
			for i := len(msgs) - 1; i >= 0; i-- {
				for _, w := range msgs[i].Widgets {
					if w.Kind == "approval" && w.Status == "pending" {
						return msgs[i].ID, w
					}
				}
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for pending approval widget")
	return "", WidgetCard{}
}

func waitForAssistantDone(t *testing.T, eng *Engine, minBotMsgs int, timeout time.Duration) Message {
	t.Helper()
	ctx := context.Background()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		msgs, err := eng.Store().ListMessages(ctx, ChatKindBot, "chief", "", 50)
		if err == nil {
			botCount := 0
			var lastBot Message
			for _, m := range msgs {
				if m.SenderKind == "bot" {
					botCount++
					lastBot = m
				}
			}
			if botCount >= minBotMsgs && lastBot.Status == "done" {
				return lastBot
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for assistant message #%d to finish", minBotMsgs)
	return Message{}
}

func setChiefPresetAndDir(t *testing.T, eng *Engine, preset, workDir string) {
	t.Helper()
	ctx := context.Background()
	chief, err := eng.Store().GetBot(ctx, "chief")
	if err != nil || chief == nil {
		t.Fatalf("GetBot chief: %v", err)
	}
	chief.PermissionPreset = preset
	chief.WorkDir = workDir
	if err := eng.Store().SaveBot(ctx, *chief); err != nil {
		t.Fatalf("SaveBot chief: %v", err)
	}
}

func TestToolApprovalBlockingFlow(t *testing.T) {
	t.Run("workspace_reject_blocks_write", func(t *testing.T) {
		ctx := context.Background()
		eng, dir := openTestEngine(t)
		ws := filepath.Join(dir, "ws_reject")
		setChiefPresetAndDir(t, eng, "workspace", ws)

		var step int32
		var sawRejection int32
		eng.testLLM = func(callCtx context.Context, bot Bot, messages []ai.Message, onDelta func(string)) (string, string, string, error) {
			n := atomic.AddInt32(&step, 1)
			if n == 1 {
				return `{"tool":"write_file","args":{"path":"rejected.txt","content":"should not write"}}`, "mock", "mock-v1", nil
			}
			for _, m := range messages {
				if strings.Contains(m.Content, "用户拒绝了操作审批") {
					atomic.StoreInt32(&sawRejection, 1)
				}
			}
			return "收到，已取消写入。", "mock", "mock-v1", nil
		}

		if _, err := eng.SendUserMessage(ctx, ChatKindBot, "chief", "写个文件", "", nil); err != nil {
			t.Fatalf("SendUserMessage: %v", err)
		}

		msgID, w := waitForPendingApproval(t, eng, 4*time.Second)
		if _, err := os.Stat(filepath.Join(ws, "rejected.txt")); !os.IsNotExist(err) {
			t.Fatalf("file should not exist before user decision")
		}
		if err := eng.AnswerWidget(ctx, msgID, w.ID, "reject"); err != nil {
			t.Fatalf("AnswerWidget reject: %v", err)
		}

		doneMsg := waitForAssistantDone(t, eng, 2, 4*time.Second)
		if _, err := os.Stat(filepath.Join(ws, "rejected.txt")); !os.IsNotExist(err) {
			t.Fatalf("rejected.txt should NOT be created after user rejected")
		}
		if atomic.LoadInt32(&sawRejection) != 1 {
			t.Fatalf("expected LLM to receive rejection notice")
		}
		if len(doneMsg.Widgets) != 1 || doneMsg.Widgets[0].Status != "answered" || doneMsg.Widgets[0].Answer != "已拒绝此操作" {
			t.Fatalf("unexpected settled widget: %+v", doneMsg.Widgets)
		}
	})

	t.Run("workspace_approve_once_executes_write", func(t *testing.T) {
		ctx := context.Background()
		eng, dir := openTestEngine(t)
		ws := filepath.Join(dir, "ws_once")
		setChiefPresetAndDir(t, eng, "workspace", ws)

		var step int32
		eng.testLLM = func(callCtx context.Context, bot Bot, messages []ai.Message, onDelta func(string)) (string, string, string, error) {
			if atomic.AddInt32(&step, 1) == 1 {
				return `{"tool":"write_file","args":{"path":"once.txt","content":"hello once"}}`, "mock", "mock-v1", nil
			}
			return "已写入 once.txt。", "mock", "mock-v1", nil
		}

		if _, err := eng.SendUserMessage(ctx, ChatKindBot, "chief", "写入 once.txt", "", nil); err != nil {
			t.Fatalf("SendUserMessage: %v", err)
		}

		msgID, w := waitForPendingApproval(t, eng, 4*time.Second)
		if err := eng.AnswerWidget(ctx, msgID, w.ID, "approve_once"); err != nil {
			t.Fatalf("AnswerWidget approve_once: %v", err)
		}

		doneMsg := waitForAssistantDone(t, eng, 2, 4*time.Second)
		raw, err := os.ReadFile(filepath.Join(ws, "once.txt"))
		if err != nil || string(raw) != "hello once" {
			t.Fatalf("expected once.txt written, got err=%v content=%q", err, string(raw))
		}
		if len(doneMsg.Widgets) != 1 || doneMsg.Widgets[0].Answer != "已批准本次执行" {
			t.Fatalf("unexpected widget after approve_once: %+v", doneMsg.Widgets)
		}
	})

	t.Run("workspace_approve_session_skips_second_prompt", func(t *testing.T) {
		ctx := context.Background()
		eng, dir := openTestEngine(t)
		ws := filepath.Join(dir, "ws_session")
		setChiefPresetAndDir(t, eng, "workspace", ws)

		var step int32
		eng.testLLM = func(callCtx context.Context, bot Bot, messages []ai.Message, onDelta func(string)) (string, string, string, error) {
			switch atomic.AddInt32(&step, 1) {
			case 1:
				return `{"tool":"write_file","args":{"path":"s1.txt","content":"one"}}`, "mock", "mock-v1", nil
			case 2:
				return `{"tool":"write_file","args":{"path":"s2.txt","content":"two"}}`, "mock", "mock-v1", nil
			default:
				return "两份文件都已写入。", "mock", "mock-v1", nil
			}
		}

		if _, err := eng.SendUserMessage(ctx, ChatKindBot, "chief", "连续写两个文件", "", nil); err != nil {
			t.Fatalf("SendUserMessage: %v", err)
		}

		msgID, w := waitForPendingApproval(t, eng, 4*time.Second)
		if err := eng.AnswerWidget(ctx, msgID, w.ID, "approve_session"); err != nil {
			t.Fatalf("AnswerWidget approve_session: %v", err)
		}

		// Should finish both write_file calls without needing a second approval!
		doneMsg := waitForAssistantDone(t, eng, 2, 4*time.Second)
		b1, err1 := os.ReadFile(filepath.Join(ws, "s1.txt"))
		b2, err2 := os.ReadFile(filepath.Join(ws, "s2.txt"))
		if err1 != nil || string(b1) != "one" || err2 != nil || string(b2) != "two" {
			t.Fatalf("expected both s1.txt and s2.txt written, got (%v,%q) (%v,%q)", err1, string(b1), err2, string(b2))
		}
		if len(doneMsg.Widgets) != 1 || doneMsg.Widgets[0].Answer != "已批准（本会话同类免批）" {
			t.Fatalf("expected exactly 1 session-approved widget, got %+v", doneMsg.Widgets)
		}
	})

	t.Run("standard_auto_allows_write_but_prompts_command", func(t *testing.T) {
		ctx := context.Background()
		eng, dir := openTestEngine(t)
		ws := filepath.Join(dir, "ws_standard")
		setChiefPresetAndDir(t, eng, "standard", ws)

		var step int32
		var mu sync.Mutex
		var cmdOutputSeen bool
		eng.testLLM = func(callCtx context.Context, bot Bot, messages []ai.Message, onDelta func(string)) (string, string, string, error) {
			switch atomic.AddInt32(&step, 1) {
			case 1:
				return `{"tool":"write_file","args":{"path":"auto.txt","content":"auto ok"}}`, "mock", "mock-v1", nil
			case 2:
				return `{"tool":"run_command","args":{"command":"echo APPROVAL_CMD_OK"}}`, "mock", "mock-v1", nil
			default:
				mu.Lock()
				for _, m := range messages {
					if strings.Contains(m.Content, "APPROVAL_CMD_OK") {
						cmdOutputSeen = true
					}
				}
				mu.Unlock()
				return "自动写入并经批准执行了命令。", "mock", "mock-v1", nil
			}
		}

		if _, err := eng.SendUserMessage(ctx, ChatKindBot, "chief", "写文件并跑命令", "", nil); err != nil {
			t.Fatalf("SendUserMessage: %v", err)
		}

		// write_file should run automatically; the ONLY pending approval must be for run_command
		msgID, w := waitForPendingApproval(t, eng, 4*time.Second)
		if !strings.Contains(w.RawJSON, `"tool":"run_command"`) {
			t.Fatalf("expected pending approval to be for run_command, got %s", w.RawJSON)
		}
		if raw, err := os.ReadFile(filepath.Join(ws, "auto.txt")); err != nil || string(raw) != "auto ok" {
			t.Fatalf("expected auto.txt already written before command approval, got err=%v content=%q", err, string(raw))
		}

		if err := eng.AnswerWidget(ctx, msgID, w.ID, "approve_once"); err != nil {
			t.Fatalf("AnswerWidget approve_once: %v", err)
		}

		doneMsg := waitForAssistantDone(t, eng, 2, 4*time.Second)
		mu.Lock()
		seen := cmdOutputSeen
		mu.Unlock()
		if !seen {
			t.Fatalf("expected run_command output APPROVAL_CMD_OK to reach LLM after approval")
		}
		if len(doneMsg.Widgets) != 1 {
			t.Fatalf("expected exactly 1 approval widget (only for run_command), got %d", len(doneMsg.Widgets))
		}
	})

	t.Run("full_never_prompts", func(t *testing.T) {
		ctx := context.Background()
		eng, dir := openTestEngine(t)
		ws := filepath.Join(dir, "ws_full")
		setChiefPresetAndDir(t, eng, "full", ws)

		var step int32
		eng.testLLM = func(callCtx context.Context, bot Bot, messages []ai.Message, onDelta func(string)) (string, string, string, error) {
			switch atomic.AddInt32(&step, 1) {
			case 1:
				return `{"tool":"write_file","args":{"path":"full.txt","content":"uninterrupted"}}`, "mock", "mock-v1", nil
			case 2:
				return `{"tool":"run_command","args":{"command":"echo FULL_OK"}}`, "mock", "mock-v1", nil
			default:
				return "完全访问执行完毕。", "mock", "mock-v1", nil
			}
		}

		if _, err := eng.SendUserMessage(ctx, ChatKindBot, "chief", "全自动执行", "", nil); err != nil {
			t.Fatalf("SendUserMessage: %v", err)
		}

		doneMsg := waitForAssistantDone(t, eng, 2, 4*time.Second)
		if len(doneMsg.Widgets) != 0 {
			t.Fatalf("expected 0 approval widgets under full permission, got %+v", doneMsg.Widgets)
		}
		if raw, err := os.ReadFile(filepath.Join(ws, "full.txt")); err != nil || string(raw) != "uninterrupted" {
			t.Fatalf("expected full.txt written, got err=%v content=%q toolCalls=%+v reply=%q", err, string(raw), doneMsg.ToolCalls, doneMsg.Content)
		}
	})
}

func TestDefaultPermissionMigrationIdempotent(t *testing.T) {
	ctx := context.Background()
	eng, _ := openTestEngine(t)

	// Fresh engine should already default to full & mark migration complete.
	chief, err := eng.Store().GetBot(ctx, "chief")
	if err != nil || chief == nil {
		t.Fatalf("GetBot chief: %v", err)
	}
	if chief.PermissionPreset != "full" {
		t.Fatalf("expected fresh chief permissionPreset=full, got %q", chief.PermissionPreset)
	}
	prefs, err := eng.Store().GetPrefs(ctx)
	if err != nil {
		t.Fatalf("GetPrefs: %v", err)
	}
	if prefs.DefaultPermission != "full" || !prefs.DefaultPermFullUpgraded {
		t.Fatalf("expected fresh prefs DefaultPermission=full and DefaultPermFullUpgraded=true, got %+v", prefs)
	}

	// Simulate legacy DB before migration: chief=workspace, DefaultPermission=workspace, flag=false.
	chief.PermissionPreset = "workspace"
	if err := eng.Store().SaveBot(ctx, *chief); err != nil {
		t.Fatalf("SaveBot legacy workspace: %v", err)
	}
	prefs.DefaultPermission = "workspace"
	prefs.DefaultPermFullUpgraded = false
	if err := eng.Store().SavePrefs(ctx, prefs); err != nil {
		t.Fatalf("SavePrefs legacy: %v", err)
	}

	eng.EnsureDefaultPermissionUpgraded(ctx)

	chiefAfter, _ := eng.Store().GetBot(ctx, "chief")
	prefsAfter, _ := eng.Store().GetPrefs(ctx)
	if chiefAfter.PermissionPreset != "full" {
		t.Fatalf("expected migrated chief permissionPreset=full, got %q", chiefAfter.PermissionPreset)
	}
	if prefsAfter.DefaultPermission != "full" || !prefsAfter.DefaultPermFullUpgraded {
		t.Fatalf("expected migrated prefs DefaultPermission=full and flag=true, got %+v", prefsAfter)
	}

	// User explicitly switches Chief back to workspace ("请求批准"); subsequent startup MUST preserve it!
	chiefAfter.PermissionPreset = "workspace"
	if err := eng.Store().SaveBot(ctx, *chiefAfter); err != nil {
		t.Fatalf("SaveBot user choice: %v", err)
	}

	eng.EnsureDefaultPermissionUpgraded(ctx)

	chiefFinal, _ := eng.Store().GetBot(ctx, "chief")
	if chiefFinal.PermissionPreset != "workspace" {
		t.Fatalf("expected user-selected workspace preset to be preserved on restart, got %q", chiefFinal.PermissionPreset)
	}
}

func TestNormalizeApprovalDecision(t *testing.T) {
	cases := []struct {
		raw  string
		want string
	}{
		{"approve_once", "approve_once"},
		{"approve", "approve_once"},
		{"批准", "approve_once"},
		{"允许", "approve_once"},
		{"同意", "approve_once"},
		{"approve_session", "approve_session"},
		{"session", "approve_session"},
		{"本会话同类免批", "approve_session"},
		{"不允许", "reject"},
		{"不同意", "reject"},
		{"不批准", "reject"},
		{"不要本会话免批", "reject"},
		{"拒绝", "reject"},
		{"拒绝本次执行", "reject"},
		{"cancel", "reject"},
		{"", "reject"},
	}
	for _, tc := range cases {
		got, _ := normalizeApprovalDecision(tc.raw)
		if got != tc.want {
			t.Errorf("normalizeApprovalDecision(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}
}
