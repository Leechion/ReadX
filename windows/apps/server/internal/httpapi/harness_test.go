package httpapi

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestHarnessRoutesEnforcePolicyAndAskApproveUndo(t *testing.T) {
	ws := t.TempDir()
	target := filepath.Join(ws, "notes.txt")
	if err := os.WriteFile(target, []byte("initial line\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	var calls atomic.Int32
	mockUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		flusher := w.(http.Flusher)
		if n == 1 {
			// Step 1: invoke edit_file in Ask mode
			chunk1 := map[string]any{
				"choices": []any{map[string]any{
					"delta": map[string]any{
						"tool_calls": []any{map[string]any{
							"index": 0,
							"id":    "call_edit_1",
							"type":  "function",
							"function": map[string]any{
								"name":      "edit_file",
								"arguments": `{"path":"notes.txt","old_string":"initial line","new_string":"edited by harness","summary":"更新说明"}`,
							},
						}},
					},
				}},
			}
			b1, _ := json.Marshal(chunk1)
			_, _ = io.WriteString(w, "data: "+string(b1)+"\n\n")
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"finish_reason\":\"tool_calls\",\"delta\":{}}]}\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			flusher.Flush()
			return
		}
		// Step 2: summarize after approval
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"已完成修改 notes.txt。\"}}]}\n\n")
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"finish_reason\":\"stop\",\"delta\":{}}]}\n\n")
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
		flusher.Flush()
	}))
	defer mockUpstream.Close()

	bundle := newLatexBundle(t)
	writeAIConfig(t, bundle, mockUpstream.URL)

	// Deny policy must block /v1/ai/harness/chat with HTTP 403 before tool loop starts
	res, _ := post(t, bundle, http.MethodPatch, "/v1/processing/policy", `{"scope":"library","mode":"deny"}`)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("failed to set deny policy: %d", res.StatusCode)
	}
	chatBody, _ := json.Marshal(map[string]any{
		"workspaceDir": ws,
		"mode":         "ask",
		"question":     "更新 notes.txt",
	})
	deniedRes, _ := post(t, bundle, http.MethodPost, "/v1/ai/harness/chat", string(chatBody))
	if deniedRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 when library processing policy is deny, got %d", deniedRes.StatusCode)
	}
	if calls.Load() != 0 {
		t.Fatalf("denied request must not reach upstream AI")
	}

	// Switch policy to allow and test interactive Ask -> Approve -> Undo cycle
	res, _ = post(t, bundle, http.MethodPatch, "/v1/processing/policy", `{"scope":"library","mode":"allow"}`)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("failed to set allow policy: %d", res.StatusCode)
	}

	req, _ := http.NewRequest(http.MethodPost, bundle.frontend.URL+"/v1/ai/harness/chat", bytes.NewReader(chatBody))
	req.Header.Set("Authorization", "Bearer "+bundle.token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := bundle.frontend.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 SSE stream, got %d", resp.StatusCode)
	}

	scanner := bufio.NewScanner(resp.Body)
	sawDone := false
	approvedOnce := false
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		raw := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		var evt map[string]any
		if json.Unmarshal([]byte(raw), &evt) != nil {
			continue
		}
		if apr, ok := evt["approval_request"].(map[string]any); ok {
			aprID, _ := apr["id"].(string)
			if aprID == "" {
				t.Fatalf("missing approval id: %v", apr)
			}
			// Disk must still be untouched while waiting for approval
			diskNow, _ := os.ReadFile(target)
			if string(diskNow) != "initial line\n" {
				t.Fatalf("Ask mode modified disk before approval: %q", string(diskNow))
			}
			approveBody, _ := json.Marshal(map[string]any{"approvalId": aprID, "approved": true})
			apRes, _ := post(t, bundle, http.MethodPost, "/v1/ai/harness/approve", string(approveBody))
			if apRes.StatusCode != http.StatusOK {
				t.Fatalf("approve failed: %d", apRes.StatusCode)
			}
			approvedOnce = true
		}
		if done, _ := evt["done"].(bool); done {
			sawDone = true
		}
	}
	if !approvedOnce || !sawDone {
		t.Fatalf("expected approval_request + done, got approvedOnce=%v sawDone=%v", approvedOnce, sawDone)
	}
	afterEdit, _ := os.ReadFile(target)
	if string(afterEdit) != "edited by harness\n" {
		t.Fatalf("expected updated file after approval, got %q", string(afterEdit))
	}

	// Undo must restore original disk file cleanly even if library policy is ask
	res, _ = post(t, bundle, http.MethodPatch, "/v1/processing/policy", `{"scope":"library","mode":"ask"}`)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("failed to reset ask policy: %d", res.StatusCode)
	}
	undoBody, _ := json.Marshal(map[string]any{"workspaceDir": ws})
	undoRes, undoPayload := post(t, bundle, http.MethodPost, "/v1/ai/harness/undo", string(undoBody))
	if undoRes.StatusCode != http.StatusOK || undoPayload["undone"] != true {
		t.Fatalf("undo failed: %d %v", undoRes.StatusCode, undoPayload)
	}
	restored, _ := os.ReadFile(target)
	if string(restored) != "initial line\n" {
		t.Fatalf("undo did not restore original file: %q", string(restored))
	}
}

func TestHarnessLatexProjectContextAndAutoEditUndo(t *testing.T) {
	bundle := newLatexBundle(t)
	projectID := createLatexProject(t, bundle)

	var seenSystem string
	var calls atomic.Int32
	mockUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		bodyBytes, _ := io.ReadAll(r.Body)
		var reqPayload struct {
			Messages []struct {
				Role    string `json:"role"`
				Content string `json:"content"`
			} `json:"messages"`
		}
		_ = json.Unmarshal(bodyBytes, &reqPayload)
		if len(reqPayload.Messages) > 0 && reqPayload.Messages[0].Role == "system" {
			seenSystem = reqPayload.Messages[0].Content
		}

		w.Header().Set("Content-Type", "text/event-stream")
		flusher := w.(http.Flusher)
		if n == 1 {
			chunk1 := map[string]any{
				"choices": []any{map[string]any{
					"delta": map[string]any{
						"tool_calls": []any{map[string]any{
							"index": 0,
							"id":    "call_tex_1",
							"type":  "function",
							"function": map[string]any{
								"name":      "write_file",
								"arguments": `{"path":"main.tex","content":"\\documentclass{article}\n\\begin{document}\nUpdated by Harness\n\\end{document}\n","summary":"更新 LaTeX 主文件"}`,
							},
						}},
					},
				}},
			}
			b1, _ := json.Marshal(chunk1)
			_, _ = io.WriteString(w, "data: "+string(b1)+"\n\n")
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"finish_reason\":\"tool_calls\",\"delta\":{}}]}\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			flusher.Flush()
			return
		}
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"已自动更新 main.tex。\"}}]}\n\n")
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"finish_reason\":\"stop\",\"delta\":{}}]}\n\n")
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
		flusher.Flush()
	}))
	defer mockUpstream.Close()

	writeAIConfig(t, bundle, mockUpstream.URL)
	if res, _ := post(t, bundle, http.MethodPatch, "/v1/processing/policy", `{"scope":"library","mode":"allow"}`); res.StatusCode != http.StatusOK {
		t.Fatalf("failed to set allow policy: %d", res.StatusCode)
	}

	orig := readProjectFile(t, bundle, projectID, "main.tex")
	body, _ := json.Marshal(map[string]any{
		"projectId": projectID,
		"filePath":  "main.tex",
		"source":    orig + "\n% unsaved local note",
		"mode":      "auto",
		"question":  "@编译排错 请更新 main.tex",
	})
	req, _ := http.NewRequest(http.MethodPost, bundle.frontend.URL+"/v1/ai/harness/chat", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+bundle.token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := bundle.frontend.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()

	scanner := bufio.NewScanner(resp.Body)
	sawMutated := false
	sawDone := false
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		var evt map[string]any
		if json.Unmarshal([]byte(strings.TrimSpace(strings.TrimPrefix(line, "data:"))), &evt) != nil {
			continue
		}
		if tr, ok := evt["tool_result"].(map[string]any); ok && tr["mutated"] == true {
			sawMutated = true
		}
		if evt["done"] == true {
			sawDone = true
		}
	}
	if !sawMutated || !sawDone {
		t.Fatalf("expected mutated tool_result + done, got sawMutated=%v sawDone=%v", sawMutated, sawDone)
	}
	if !strings.Contains(seenSystem, "编译排错专家") || !strings.Contains(seenSystem, "<unsaved-editor-buffer path=\"main.tex\">") {
		t.Fatalf("expected persona + unsaved buffer context in system prompt")
	}
	if got := readProjectFile(t, bundle, projectID, "main.tex"); !strings.Contains(got, "Updated by Harness") {
		t.Fatalf("expected main.tex updated on disk, got %q", got)
	}

	undoBody, _ := json.Marshal(map[string]any{"projectId": projectID})
	if res, payload := post(t, bundle, http.MethodPost, "/v1/ai/harness/undo", string(undoBody)); res.StatusCode != http.StatusOK || payload["undone"] != true {
		t.Fatalf("expected undo ok: %d %v", res.StatusCode, payload)
	}
	if got := readProjectFile(t, bundle, projectID, "main.tex"); got != orig {
		t.Fatalf("expected undo to restore original main.tex")
	}
}

func TestHarnessSessionPersistenceAndAlwaysAllowAcrossTurns(t *testing.T) {
	ws := t.TempDir()
	target := filepath.Join(ws, "app.txt")
	if err := os.WriteFile(target, []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	var calls atomic.Int32
	var turn2SawToolHistory bool
	mockUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		bodyBytes, _ := io.ReadAll(r.Body)
		rawReq := string(bodyBytes)
		if n >= 3 && strings.Contains(rawReq, "call_persist_1") {
			turn2SawToolHistory = true
		}

		w.Header().Set("Content-Type", "text/event-stream")
		flusher := w.(http.Flusher)
		switch n {
		case 1:
			b, _ := json.Marshal(map[string]any{
				"choices": []any{map[string]any{
					"delta": map[string]any{
						"tool_calls": []any{map[string]any{
							"index": 0, "id": "call_persist_1", "type": "function",
							"function": map[string]any{
								"name":      "edit_file",
								"arguments": `{"path":"app.txt","old_string":"v1","new_string":"v2","summary":"第一轮编辑"}`,
							},
						}},
					},
				}},
			})
			_, _ = io.WriteString(w, "data: "+string(b)+"\n\n")
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"finish_reason\":\"tool_calls\",\"delta\":{}}]}\n\n")
		case 2:
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"第一轮完成。\"}}]}\n\n")
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"finish_reason\":\"stop\",\"delta\":{}}]}\n\n")
		case 3:
			b, _ := json.Marshal(map[string]any{
				"choices": []any{map[string]any{
					"delta": map[string]any{
						"tool_calls": []any{map[string]any{
							"index": 0, "id": "call_persist_2", "type": "function",
							"function": map[string]any{
								"name":      "edit_file",
								"arguments": `{"path":"app.txt","old_string":"v2","new_string":"v3","summary":"第二轮免审批编辑"}`,
							},
						}},
					},
				}},
			})
			_, _ = io.WriteString(w, "data: "+string(b)+"\n\n")
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"finish_reason\":\"tool_calls\",\"delta\":{}}]}\n\n")
		default:
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"第二轮完成。\"}}]}\n\n")
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"finish_reason\":\"stop\",\"delta\":{}}]}\n\n")
		}
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
		flusher.Flush()
	}))
	defer mockUpstream.Close()

	bundle := newLatexBundle(t)
	writeAIConfig(t, bundle, mockUpstream.URL)
	if res, _ := post(t, bundle, http.MethodPatch, "/v1/processing/policy", `{"scope":"library","mode":"allow"}`); res.StatusCode != http.StatusOK {
		t.Fatalf("failed to set allow policy: %d", res.StatusCode)
	}

	const sessID = "hs-persist-test"
	sendTurn := func(q string, approveSession bool) (sawApproval bool) {
		body, _ := json.Marshal(map[string]any{
			"sessionId":    sessID,
			"workspaceDir": ws,
			"mode":         "ask",
			"question":     q,
		})
		req, _ := http.NewRequest(http.MethodPost, bundle.frontend.URL+"/v1/ai/harness/chat", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+bundle.token)
		req.Header.Set("Content-Type", "application/json")
		resp, err := bundle.frontend.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		scanner := bufio.NewScanner(resp.Body)
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if !strings.HasPrefix(line, "data:") {
				continue
			}
			var evt map[string]any
			if json.Unmarshal([]byte(strings.TrimSpace(strings.TrimPrefix(line, "data:"))), &evt) != nil {
				continue
			}
			if apr, ok := evt["approval_request"].(map[string]any); ok {
				sawApproval = true
				aprID, _ := apr["id"].(string)
				scope := "once"
				if approveSession {
					scope = "session"
				}
				apBody, _ := json.Marshal(map[string]any{"approvalId": aprID, "approved": true, "scope": scope})
				apRes, _ := post(t, bundle, http.MethodPost, "/v1/ai/harness/approve", string(apBody))
				if apRes.StatusCode != http.StatusOK {
					t.Fatalf("approve failed: %d", apRes.StatusCode)
				}
			}
		}
		return sawApproval
	}

	if !sendTurn("请做第一轮修改", true) {
		t.Fatalf("expected approval prompt on turn 1")
	}
	if sendTurn("请继续做第二轮修改", false) {
		t.Fatalf("turn 2 should bypass Ask prompt via persisted Always Allow grant")
	}
	if !turn2SawToolHistory {
		t.Fatalf("expected turn 2 upstream request to include persisted turn 1 tool call history")
	}
	finalDisk, _ := os.ReadFile(target)
	if string(finalDisk) != "v3\n" {
		t.Fatalf("expected v3 after turn 2 auto-granted edit, got %q", string(finalDisk))
	}

	getReq, _ := http.NewRequest(http.MethodGet, bundle.frontend.URL+"/v1/ai/harness/session?sessionId="+sessID, nil)
	getReq.Header.Set("Authorization", "Bearer "+bundle.token)
	getRes, err := bundle.frontend.Client().Do(getReq)
	if err != nil || getRes.StatusCode != http.StatusOK {
		t.Fatalf("GET session failed: %v %v", err, getRes)
	}
	var sessPayload struct {
		Exists  bool `json:"exists"`
		Session struct {
			TurnCount   int             `json:"turnCount"`
			AlwaysAllow map[string]bool `json:"alwaysAllow"`
		} `json:"session"`
	}
	_ = json.NewDecoder(getRes.Body).Decode(&sessPayload)
	getRes.Body.Close()
	if !sessPayload.Exists || sessPayload.Session.TurnCount != 2 || !sessPayload.Session.AlwaysAllow["file_write"] {
		t.Fatalf("unexpected persisted session payload: %+v", sessPayload)
	}

	// Regenerating turn 2 must replace turn 2 rather than duplicating "请继续做第二轮修改"
	var turn3PromptCount int
	var calls2 atomic.Int32
	mockUpstream.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls2.Add(1)
		bodyBytes, _ := io.ReadAll(r.Body)
		turn3PromptCount = strings.Count(string(bodyBytes), "请继续做第二轮修改")
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"重新回答第二轮。\"}}]}\n\n")
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"finish_reason\":\"stop\",\"delta\":{}}]}\n\n")
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
		w.(http.Flusher).Flush()
	})
	regenBody, _ := json.Marshal(map[string]any{
		"sessionId":    sessID,
		"workspaceDir": ws,
		"mode":         "ask",
		"question":     "请继续做第二轮修改",
		"regenerate":   true,
	})
	regenReq, _ := http.NewRequest(http.MethodPost, bundle.frontend.URL+"/v1/ai/harness/chat", bytes.NewReader(regenBody))
	regenReq.Header.Set("Authorization", "Bearer "+bundle.token)
	regenReq.Header.Set("Content-Type", "application/json")
	regenResp, err := bundle.frontend.Client().Do(regenReq)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.ReadAll(regenResp.Body)
	regenResp.Body.Close()
	if calls2.Load() == 0 || turn3PromptCount != 1 {
		t.Fatalf("expected regenerate to replace prior turn cleanly (occurrences=%d)", turn3PromptCount)
	}

	// Sessions list & DELETE cleanup
	listReq, _ := http.NewRequest(http.MethodGet, bundle.frontend.URL+"/v1/ai/harness/sessions", nil)
	listReq.Header.Set("Authorization", "Bearer "+bundle.token)
	listResp, err := bundle.frontend.Client().Do(listReq)
	if err != nil || listResp.StatusCode != http.StatusOK {
		t.Fatalf("GET sessions failed: %v %v", err, listResp)
	}
	var listPayload struct {
		Sessions []struct {
			SessionID string `json:"sessionId"`
		} `json:"sessions"`
	}
	_ = json.NewDecoder(listResp.Body).Decode(&listPayload)
	listResp.Body.Close()
	if len(listPayload.Sessions) == 0 || listPayload.Sessions[0].SessionID != sessID {
		t.Fatalf("expected session in index list, got %+v", listPayload)
	}

	delReq, _ := http.NewRequest(http.MethodDelete, bundle.frontend.URL+"/v1/ai/harness/session?sessionId="+sessID, nil)
	delReq.Header.Set("Authorization", "Bearer "+bundle.token)
	delResp, err := bundle.frontend.Client().Do(delReq)
	if err != nil || delResp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE session failed: %v %v", err, delResp)
	}
	delResp.Body.Close()

	afterDelReq, _ := http.NewRequest(http.MethodGet, bundle.frontend.URL+"/v1/ai/harness/session?sessionId="+sessID, nil)
	afterDelReq.Header.Set("Authorization", "Bearer "+bundle.token)
	afterDelResp, _ := bundle.frontend.Client().Do(afterDelReq)
	var afterDelPayload struct {
		Exists bool `json:"exists"`
	}
	_ = json.NewDecoder(afterDelResp.Body).Decode(&afterDelPayload)
	afterDelResp.Body.Close()
	if afterDelPayload.Exists {
		t.Fatalf("expected deleted session GET to report exists=false")
	}
}

func TestHarnessUnboundedStepsBeyond20(t *testing.T) {
	ws := t.TempDir()
	if err := os.WriteFile(filepath.Join(ws, "step.txt"), []byte("ok\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	var calls atomic.Int32
	mockUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		if n <= 22 {
			chunk, _ := json.Marshal(map[string]any{
				"choices": []any{map[string]any{
					"delta": map[string]any{
						"tool_calls": []any{map[string]any{
							"index": 0, "id": "call_step_" + string(rune('a'+n)), "type": "function",
							"function": map[string]any{
								"name":      "read_file",
								"arguments": `{"path":"step.txt","start_line":1,"end_line":1}`,
							},
						}},
					},
				}},
			})
			_, _ = io.WriteString(w, "data: "+string(chunk)+"\n\n")
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"finish_reason\":\"tool_calls\",\"delta\":{}}]}\n\n")
		} else {
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"完成 22 步以上工具调用。\"}}]}\n\n")
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"finish_reason\":\"stop\",\"delta\":{}}]}\n\n")
		}
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
		w.(http.Flusher).Flush()
	}))
	defer mockUpstream.Close()

	bundle := newLatexBundle(t)
	writeAIConfig(t, bundle, mockUpstream.URL)
	if res, _ := post(t, bundle, http.MethodPatch, "/v1/processing/policy", `{"scope":"library","mode":"allow"}`); res.StatusCode != http.StatusOK {
		t.Fatalf("failed to set allow policy: %d", res.StatusCode)
	}

	body, _ := json.Marshal(map[string]any{
		"workspaceDir": ws,
		"mode":         "readonly",
		"question":     "连续检查超过 20 步",
	})
	req, _ := http.NewRequest(http.MethodPost, bundle.frontend.URL+"/v1/ai/harness/chat", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+bundle.token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := bundle.frontend.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	rawBytes, _ := io.ReadAll(resp.Body)
	raw := string(rawBytes)
	if !strings.Contains(raw, "完成 22 步以上工具调用") || strings.Contains(raw, "最大步数上限") {
		t.Fatalf("expected unbounded loop past 20 steps, got: %s", raw)
	}
	if calls.Load() != 23 {
		t.Fatalf("expected 23 upstream steps, got %d", calls.Load())
	}
}
