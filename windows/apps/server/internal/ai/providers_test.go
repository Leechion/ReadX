package ai

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestAnthropicStreamingCompletionAndTruncation(t *testing.T) {
	for _, stop := range []string{"end_turn", "max_tokens", ""} {
		t.Run(stop, func(t *testing.T) {
			up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/v1/messages" || r.Header.Get("x-api-key") != "secret" || r.Header.Get("anthropic-version") == "" {
					t.Error("protocol headers/path missing")
				}
				var body map[string]any
				_ = json.NewDecoder(r.Body).Decode(&body)
				if body["system"] != "system" || body["stream"] != true {
					t.Error(body)
				}
				fmt.Fprintln(w, `data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hello"}}`)
				if stop != "" {
					fmt.Fprintf(w, "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":%q}}\ndata: {\"type\":\"message_stop\"}\n", stop)
				}
			}))
			defer up.Close()
			var delta string
			answer, err := NewClient(Config{Provider: "anthropic", BaseURL: up.URL + "/v1", APIKey: "secret", Model: "fixture"}).Stream(context.Background(), []Message{{Role: "system", Content: "system"}, {Role: "user", Content: "question"}}, 0, func(s string) { delta += s })
			if answer != "hello" || delta != "hello" {
				t.Fatalf("lost deltas: %s %s", answer, delta)
			}
			if (stop == "end_turn") != (err == nil) {
				t.Fatalf("stop %q error %v", stop, err)
			}
		})
	}
}
func TestCLIHelperProcess(t *testing.T) {
	if os.Getenv("CBCT_TEST_HELPER_PROCESS") != "1" {
		return
	}
	fmt.Print(os.Getenv("CBCT_TEST_CLI_EVENTS"))
	os.Exit(0)
}


func TestCodexAppServerHelperProcess(t *testing.T) {
	if os.Getenv("CBCT_TEST_CODEX_APPSERVER") != "1" {
		return
	}
	encoder := json.NewEncoder(os.Stdout)
	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		var request struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params struct {
				Model          string         `json:"model"`
				Effort         string         `json:"effort"`
				Sandbox        string         `json:"sandbox"`
				ApprovalPolicy string         `json:"approvalPolicy"`
				Config         map[string]any `json:"config"`
			} `json:"params"`
		}
		if err := json.Unmarshal(scanner.Bytes(), &request); err != nil {
			os.Exit(2)
		}
		switch request.Method {
		case "initialize":
			_ = encoder.Encode(map[string]any{"id": request.ID, "result": map[string]any{}})
		case "thread/start":
			config := request.Params.Config
			if request.Params.Sandbox != "read-only" || request.Params.ApprovalPolicy != "never" || config["features.shell_tool"] != false {
				os.Exit(3)
			}
			_ = encoder.Encode(map[string]any{"id": request.ID, "result": map[string]any{"thread": map[string]string{"id": "test-thread"}}})
		case "turn/start":
			if request.Params.Model != "gpt-6.1-sol" || request.Params.Effort != "high" {
				os.Exit(4)
			}
			_ = encoder.Encode(map[string]any{"id": request.ID, "result": map[string]any{}})
			_ = encoder.Encode(map[string]any{"method": "item/agentMessage/delta", "params": map[string]any{"delta": "hello"}})
			_ = encoder.Encode(map[string]any{"method": "item/completed", "params": map[string]any{"item": map[string]string{"type": "agentMessage", "text": "hello"}}})
			_ = encoder.Encode(map[string]any{"method": "turn/completed", "params": map[string]any{"turn": map[string]any{"status": "completed", "items": []any{map[string]string{"type": "agentMessage", "text": "hello"}}}}})
		}
	}
	os.Exit(0)
}

func TestEndpointCredentialsAreNotExposed(t *testing.T) {
	cfg := Config{BaseURL: "https://user:password@api.test/v1?api_key=secret#secret", APIKey: "real-key"}
	if _, err := cfg.Endpoint(); err == nil {
		t.Fatal("credential-bearing endpoint accepted")
	}
	raw, _ := json.Marshal(map[string]any{"status": cfg.Redact(), "baseURL": cfg.PublicBaseURL()})
	for _, secret := range []string{"password", "api_key", "real-key", "secret"} {
		if strings.Contains(string(raw), secret) {
			t.Fatalf("credential exposed: %s", raw)
		}
	}
}
func TestCLIAdaptersOnlyReturnAssistantOutputAndRequireCompletion(t *testing.T) {
	cases := []struct {
		name, events, want string
		success            bool
	}{
		{"claude", "{\"type\":\"stream_event\",\"event\":{\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"hello\"}}}\n{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"hello\"}]}}\n{\"type\":\"result\",\"subtype\":\"success\",\"result\":\"hello\"}\n", "hello", true},
		{"kimi", "{\"role\":\"tool\",\"content\":\"private log\"}\n{\"role\":\"assistant\",\"content\":\"hello\"}\n", "hello", true},
	}
	for index, tc := range cases {
		t.Run(fmt.Sprintf("%s-%d", tc.name, index), func(t *testing.T) {
			t.Setenv("CBCT_TEST_HELPER_PROCESS", "1")
			t.Setenv("CBCT_TEST_CLI_EVENTS", tc.events)
			client := NewClient(Config{Provider: tc.name})
			client.command = func(ctx context.Context, name string, args []string) (*exec.Cmd, error) {
				joined := strings.Join(args, " ")
				if name == "claude" && !strings.Contains(joined, "--strict-mcp-config") {
					t.Error("claude MCP isolation missing")
				}
				exe, err := os.Executable()
				return exec.CommandContext(ctx, exe, "-test.run=^TestCLIHelperProcess$"), err
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			var delta string
			answer, err := client.Stream(ctx, []Message{{Role: "user", Content: "fixture"}}, 0, func(s string) { delta += s })
			if (err == nil) != tc.success || answer != tc.want || delta != tc.want {
				t.Fatalf("answer=%q delta=%q err=%v", answer, delta, err)
			}
		})
	}
}

func TestCodexAppServerUsesSelectedModelAndEffort(t *testing.T) {
	t.Setenv("CBCT_TEST_CODEX_APPSERVER", "1")
	client := NewClient(Config{Provider: "codex", Model: "gpt-6.1-sol", ReasoningEffort: "high"})
	client.command = func(ctx context.Context, name string, args []string) (*exec.Cmd, error) {
		if name != "codex" || len(args) < 2 || args[0] != "app-server" || args[1] != "--listen" {
			t.Fatalf("unexpected Codex command: %s %v", name, args)
		}
		exe, err := os.Executable()
		if err != nil {
			return nil, err
		}
		cmd := exec.CommandContext(ctx, exe, "-test.run=^TestCodexAppServerHelperProcess$")
		configureCLIProcess(cmd)
		return cmd, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var delta string
	answer, err := client.Stream(ctx, []Message{{Role: "user", Content: "fixture"}}, 0, func(s string) { delta += s })
	if err != nil || answer != "hello" || delta != "hello" {
		t.Fatalf("answer=%q delta=%q err=%v", answer, delta, err)
	}
}

func TestCodexEffortSupportUsesCatalogUnionOnlyForDefaultModel(t *testing.T) {
	models := []CodexModel{
		{ID: "default", Model: "gpt-6.1-sol", IsDefault: true, SupportedEfforts: []ReasoningOption{{Effort: "low"}, {Effort: "high"}}},
		{ID: "other", Model: "gpt-6-luna", SupportedEfforts: []ReasoningOption{{Effort: "low"}, {Effort: "medium"}, {Effort: "xhigh"}}},
	}
	if !codexEffortSupported(models, "", "xhigh") {
		t.Fatal("default model selection should accept an effort available in the Codex catalog")
	}
	if codexEffortSupported(models, "gpt-6.1-sol", "xhigh") {
		t.Fatal("explicit model selection must reject an effort absent from that model")
	}
	if !codexEffortSupported(models, "other", "xhigh") {
		t.Fatal("model id should resolve to its catalog entry")
	}
}

func TestCodexModelCatalogDoesNotExposeUltraAsPerModelEffort(t *testing.T) {
	model := normalizeCodexModelEfforts(CodexModel{
		Model:            "gpt-6.1-sol",
		SupportedEfforts: []ReasoningOption{{Effort: "low"}, {Effort: "high"}, {Effort: "max"}, {Effort: "ultra"}},
	})
	want := []string{"low", "high", "max"}
	if len(model.SupportedEfforts) != len(want) {
		t.Fatalf("got efforts %v, want %v", model.SupportedEfforts, want)
	}
	for i, effort := range want {
		if model.SupportedEfforts[i].Effort != effort {
			t.Fatalf("got efforts %v, want %v", model.SupportedEfforts, want)
		}
	}
}

func TestCLIWorkspaceToolEventPassthrough(t *testing.T) {
	// 1. Claude CLI tool_use + array-formatted tool_result preserves InputPreview and OutputPreview
	claudeEvents := strings.Join([]string{
		`{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu-1","name":"Read","input":{"file_path":"main.tex"}}]}}`,
		`{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu-1","content":[{"type":"text","text":"\\section{Intro}"}],"is_error":false}]}}`,
		`{"type":"assistant","message":{"content":[{"type":"text","text":"done claude"}]}}`,
		`{"type":"result","subtype":"success","result":"done claude"}`,
	}, "\n") + "\n"

	t.Setenv("CBCT_TEST_HELPER_PROCESS", "1")
	t.Setenv("CBCT_TEST_CLI_EVENTS", claudeEvents)

	var seenArgs []string
	claudeClient := NewClient(Config{Provider: "claude"})
	claudeClient.command = func(ctx context.Context, name string, args []string) (*exec.Cmd, error) {
		seenArgs = append([]string(nil), args...)
		exe, err := os.Executable()
		return exec.CommandContext(ctx, exe, "-test.run=^TestCLIHelperProcess$"), err
	}
	var claudeTraces []CLIToolEvent
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	res, err := claudeClient.StreamWithTools(ctx, []ToolMessage{{Role: "user", Content: "check"}}, nil, 0.2, 5*time.Second, nil, WorkspaceRunOptions{
		WorkDir:             t.TempDir(),
		AllowWorkspaceWrite: false,
		OnToolEvent: func(ev CLIToolEvent) {
			claudeTraces = append(claudeTraces, ev)
		},
	})
	if err != nil || res.Content != "done claude" {
		t.Fatalf("claude StreamWithTools failed: res=%+v err=%v", res, err)
	}
	joinedArgs := strings.Join(seenArgs, " ")
	if !strings.Contains(joinedArgs, "--tools Read,Grep,Glob") || !strings.Contains(joinedArgs, "--allowedTools Read,Grep,Glob") {
		t.Fatalf("expected readonly claude args to restrict tools, got: %s", joinedArgs)
	}
	if len(claudeTraces) != 2 || claudeTraces[0].Status != "running" || claudeTraces[1].Status != "completed" {
		t.Fatalf("unexpected claude traces: %+v", claudeTraces)
	}
	if !strings.Contains(claudeTraces[1].InputPreview, "main.tex") || !strings.Contains(claudeTraces[1].OutputPreview, `\section{Intro}`) {
		t.Fatalf("expected InputPreview & decoded OutputPreview preserved on tool_result: %+v", claudeTraces[1])
	}

	// 2. Codex app-server commandExecution outputDelta + fileChange events
	if err := testCodexWorkspaceToolPassthrough(t); err != nil {
		t.Fatal(err)
	}
}

func testCodexWorkspaceToolPassthrough(t *testing.T) error {
	t.Helper()
	if os.Getenv("CBCT_TEST_CODEX_WORKSPACE_HELPER") == "1" {
		return nil
	}
	t.Setenv("CBCT_TEST_CODEX_WORKSPACE_HELPER", "1")
	client := NewClient(Config{Provider: "codex"})
	client.command = func(ctx context.Context, name string, args []string) (*exec.Cmd, error) {
		exe, err := os.Executable()
		if err != nil {
			return nil, err
		}
		cmd := exec.CommandContext(ctx, exe, "-test.run=^TestCodexWorkspaceHelperProcess$")
		configureCLIProcess(cmd)
		return cmd, nil
	}
	var traces []CLIToolEvent
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	res, err := client.StreamWithTools(ctx, []ToolMessage{{Role: "user", Content: "run tests"}}, nil, 0.2, 5*time.Second, nil, WorkspaceRunOptions{
		WorkDir:             t.TempDir(),
		AllowWorkspaceWrite: true,
		OnToolEvent: func(ev CLIToolEvent) {
			traces = append(traces, ev)
		},
	})
	if err != nil || res.Content != "all ok" {
		return fmt.Errorf("codex workspace failed: res=%+v err=%v", res, err)
	}
	if len(traces) < 4 {
		return fmt.Errorf("expected started + outputDelta + completed + fileChange traces, got %+v", traces)
	}
	var sawDeltaWithCmd, sawFileChange bool
	for _, tr := range traces {
		if tr.ToolName == "run_command" && tr.Status == "running" && strings.Contains(tr.OutputPreview, "line1") && strings.Contains(tr.InputPreview, "go test") {
			sawDeltaWithCmd = true
		}
		if tr.ToolName == "edit_file" && tr.Status == "completed" && len(tr.Locations) == 1 && tr.Locations[0] == "main.tex" {
			sawFileChange = true
		}
	}
	if !sawDeltaWithCmd || !sawFileChange {
		return fmt.Errorf("missing expected codex traces: %+v", traces)
	}
	return nil
}

func TestCodexWorkspaceHelperProcess(t *testing.T) {
	if os.Getenv("CBCT_TEST_CODEX_WORKSPACE_HELPER") != "1" {
		return
	}
	enc := json.NewEncoder(os.Stdout)
	scan := bufio.NewScanner(os.Stdin)
	for scan.Scan() {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params struct {
				Sandbox        string         `json:"sandbox"`
				ApprovalPolicy string         `json:"approvalPolicy"`
				Config         map[string]any `json:"config"`
			} `json:"params"`
		}
		if json.Unmarshal(scan.Bytes(), &req) != nil {
			os.Exit(2)
		}
		switch req.Method {
		case "initialize":
			_ = enc.Encode(map[string]any{"id": req.ID, "result": map[string]any{}})
		case "thread/start":
			if req.Params.Sandbox != "workspace-write" || req.Params.Config["features.shell_tool"] != true {
				os.Exit(3)
			}
			_ = enc.Encode(map[string]any{"id": req.ID, "result": map[string]any{"thread": map[string]string{"id": "ws-thread"}}})
		case "turn/start":
			_ = enc.Encode(map[string]any{"id": req.ID, "result": map[string]any{}})
			_ = enc.Encode(map[string]any{"method": "item/started", "params": map[string]any{"item": map[string]any{"id": "cmd-1", "type": "commandExecution", "command": "go test ./..."}}})
			_ = enc.Encode(map[string]any{"method": "item/commandExecution/outputDelta", "params": map[string]any{"itemId": "cmd-1", "delta": "line1\n"}})
			_ = enc.Encode(map[string]any{"method": "item/completed", "params": map[string]any{"item": map[string]any{"id": "cmd-1", "type": "commandExecution", "command": "go test ./...", "aggregatedOutput": "line1\nok\n", "status": "completed"}}})
			_ = enc.Encode(map[string]any{"method": "item/completed", "params": map[string]any{"item": map[string]any{"id": "fc-1", "type": "fileChange", "status": "completed", "changes": []any{map[string]string{"path": "main.tex", "kind": "update"}}}}})
			_ = enc.Encode(map[string]any{"method": "item/completed", "params": map[string]any{"item": map[string]any{"id": "msg-1", "type": "agentMessage", "text": "all ok"}}})
			_ = enc.Encode(map[string]any{"method": "turn/completed", "params": map[string]any{"turn": map[string]any{"status": "completed", "items": []any{map[string]string{"type": "agentMessage", "text": "all ok"}}}}})
		}
	}
	os.Exit(0)
}

func TestOpenAIReasoningEffortSendsAndFallsBack(t *testing.T) {
	var seenEfforts []string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		effort, _ := body["reasoning_effort"].(string)
		seenEfforts = append(seenEfforts, effort)
		if effort == "xhigh" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":{"message":"unsupported parameter: reasoning_effort"}}`))
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprintln(w, `data: {"choices":[{"delta":{"content":"ok"}}]}`)
		_, _ = fmt.Fprintln(w, `data: {"choices":[{"finish_reason":"stop","delta":{}}]}`)
		_, _ = fmt.Fprintln(w, `data: [DONE]`)
	}))
	defer up.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// 1. Custom HTTP model (deepseek-v4.1-flash) receives configured reasoning_effort
	clientHigh := NewClient(Config{Provider: "openai", BaseURL: up.URL + "/v1", APIKey: "k", Model: "deepseek-v4.1-flash", ReasoningEffort: "high"})
	ans, err := clientHigh.Stream(ctx, []Message{{Role: "user", Content: "hi"}}, 0, nil)
	if err != nil || ans != "ok" {
		t.Fatalf("expected Stream ok, got ans=%q err=%v", ans, err)
	}
	if len(seenEfforts) != 1 || seenEfforts[0] != "high" {
		t.Fatalf("expected reasoning_effort=high sent to model, got %v", seenEfforts)
	}

	// 2. Unsupported reasoning_effort triggers automatic fallback without error
	seenEfforts = nil
	clientFallback := NewClient(Config{Provider: "openai", BaseURL: up.URL + "/v1", APIKey: "k", Model: "deepseek-v4.1-flash", ReasoningEffort: "xhigh"})
	ans, err = clientFallback.Stream(ctx, []Message{{Role: "user", Content: "hi"}}, 0, nil)
	if err != nil || ans != "ok" {
		t.Fatalf("expected automatic fallback ok, got ans=%q err=%v", ans, err)
	}
	if len(seenEfforts) != 2 || seenEfforts[0] != "xhigh" || seenEfforts[1] != "" {
		t.Fatalf("expected xhigh followed by stripped retry, got %v", seenEfforts)
	}
}
