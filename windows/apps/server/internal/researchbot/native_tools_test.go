package researchbot

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"cbctv2/server/internal/ai"
)

func TestNativeToolCallingAndCutShortRetry(t *testing.T) {
	var hits int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		n := atomic.AddInt32(&hits, 1)
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)

		switch n {
		case 1:
			tools, _ := body["tools"].([]any)
			if len(tools) == 0 {
				_, _ = fmt.Fprintln(w, `data: {"error":{"message":"missing native tools in request"}}`)
				_, _ = fmt.Fprintln(w, `data: [DONE]`)
				return
			}
			_, _ = fmt.Fprintln(w, `data: {"error":{"message":"the model's tool call, written as text, was cut short; it is not sent on as the answer"}}`)
			_, _ = fmt.Fprintln(w, `data: [DONE]`)
		case 2:
			_, _ = fmt.Fprintln(w, `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"list_bots","arguments":"{}"}}]},"finish_reason":null}]}`)
			_, _ = fmt.Fprintln(w, `data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}`)
			_, _ = fmt.Fprintln(w, `data: [DONE]`)
		default:
			_, _ = fmt.Fprintln(w, `data: {"choices":[{"delta":{"content":"团队已就绪。"},"finish_reason":"stop"}]}`)
			_, _ = fmt.Fprintln(w, `data: [DONE]`)
		}
	}))
	defer srv.Close()

	eng, _ := openTestEngine(t)
	ctx := context.Background()
	prv, err := eng.Store().SaveProvider(ctx, Provider{
		ID:      "prv_test_magpie",
		Name:    "Test Gateway",
		Kind:    "magpie",
		BaseURL: srv.URL + "/v1",
		Enabled: true,
	}, "")
	if err != nil {
		t.Fatalf("SaveProvider: %v", err)
	}

	chief, err := eng.Store().GetBot(ctx, "chief")
	if err != nil || chief == nil {
		t.Fatalf("expected chief bot, err=%v", err)
	}
	chief.ModelRef = prv.ID + "/qoder-cn/qmodel_latest"
	if err := eng.Store().SaveBot(ctx, *chief); err != nil {
		t.Fatalf("SaveBot: %v", err)
	}

	reply, err := eng.runBotTurn(ctx, ChatKindBot, chief.ID, chief.CurrentPartID, *chief, nil, nil, "检查团队状态")
	if err != nil {
		t.Fatalf("expected retry + native tool_calls to succeed, got err=%v", err)
	}
	if !strings.Contains(reply, "团队已就绪") {
		t.Fatalf("unexpected reply: %q", reply)
	}
	if got := atomic.LoadInt32(&hits); got != 3 {
		t.Fatalf("expected 3 upstream requests (cut-short -> native tool_call -> final reply), got %d", got)
	}
}

func TestNativeToolUnsupportedFallsBackToTextProtocol(t *testing.T) {
	var hits int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		n := atomic.AddInt32(&hits, 1)
		if n == 1 {
			http.Error(w, `{"error":{"message":"tools parameter is not supported for this model"}}`, http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprintln(w, `data: {"choices":[{"delta":{"content":"兼容模式正常响应"},"finish_reason":"stop"}]}`)
		_, _ = fmt.Fprintln(w, `data: [DONE]`)
	}))
	defer srv.Close()

	eng, _ := openTestEngine(t)
	ctx := context.Background()
	prv, err := eng.Store().SaveProvider(ctx, Provider{
		ID:      "prv_no_tools",
		Name:    "NoTools",
		Kind:    "openai",
		BaseURL: srv.URL + "/v1",
		Enabled: true,
	}, "sk-test")
	if err != nil {
		t.Fatalf("SaveProvider: %v", err)
	}
	chief, _ := eng.Store().GetBot(ctx, "chief")
	chief.ModelRef = prv.ID + "/legacy-model"
	_ = eng.Store().SaveBot(ctx, *chief)

	reply, err := eng.runBotTurn(ctx, ChatKindBot, chief.ID, chief.CurrentPartID, *chief, nil, nil, "你好")
	if err != nil {
		t.Fatalf("expected fallback after tools unsupported error, got err=%v", err)
	}
	if !strings.Contains(reply, "兼容模式正常响应") {
		t.Fatalf("unexpected fallback reply: %q", reply)
	}
}

func TestParseToolJSONVariantsAndRoleSpecs(t *testing.T) {
	if tool, args, ok := parseToolJSON(`<tool_call>{"tool":"list_bots","args":{}}</tool_call>`); !ok || tool != "list_bots" || args == nil {
		t.Fatalf("expected wrapped <tool_call> JSON to parse, got ok=%v tool=%q args=%v", ok, tool, args)
	}
	if tool, args, ok := parseToolJSON(`{"name":"read_file","arguments":{"path":"README.md"}}`); !ok || tool != "read_file" || asString(args, "path") != "README.md" {
		t.Fatalf("expected {name,arguments} JSON to parse, got ok=%v tool=%q args=%v", ok, tool, args)
	}

	room := &Group{
		ID:          "grp_res",
		Name:        "课题：CBCT",
		TopicGoal:   "低剂量 CBCT",
		TopicLocked: true,
		RepoPath:    "E:/repo",
	}
	chief := Bot{ID: "chief", Name: "Chief", Role: "总管", IsMain: true}
	critic := Bot{ID: "critic", Name: "Critic", Role: "审稿 Critic"}

	chiefNames := map[string]bool{}
	for _, s := range ResearchBotToolSpecs(chief, room) {
		chiefNames[s.Name] = true
	}
	if !chiefNames["configure_research_pipeline"] || !chiefNames["create_bot"] || chiefNames["veto_branch"] {
		t.Fatalf("unexpected Chief tool specs: configure=%v create_bot=%v veto=%v",
			chiefNames["configure_research_pipeline"], chiefNames["create_bot"], chiefNames["veto_branch"])
	}

	criticNames := map[string]bool{}
	for _, s := range ResearchBotToolSpecs(critic, room) {
		criticNames[s.Name] = true
	}
	if !criticNames["veto_branch"] || !criticNames["read_branch_diff"] || criticNames["write_file"] {
		t.Fatalf("unexpected Critic tool specs: veto=%v diff=%v write=%v",
			criticNames["veto_branch"], criticNames["read_branch_diff"], criticNames["write_file"])
	}
}

func TestLinearResearchChainWithWriterCriticLoop(t *testing.T) {
	eng, _ := openTestEngine(t)
	ctx := context.Background()
	grp, err := eng.SeedResearchTeam(ctx)
	if err != nil {
		t.Fatalf("SeedResearchTeam: %v", err)
	}
	grp.TopicGoal = "低剂量 CBCT 稀疏视角重建"
	grp.TopicLocked = true
	grp.PipelineStage = "topic_scoping"
	if err := eng.Store().SaveGroup(ctx, *grp); err != nil {
		t.Fatalf("SaveGroup: %v", err)
	}

	var mu sync.Mutex
	var order []string
	var criticRound int
	doneCh := make(chan struct{})
	var closeOnce sync.Once

	eng.testLLM = func(callCtx context.Context, bot Bot, messages []ai.Message, onDelta func(string)) (string, string, string, error) {
		role := canonicalResearchRole(bot)
		mu.Lock()
		order = append(order, role)
		stepCount := len(order)
		curCriticRound := criticRound
		if role == "critic" {
			criticRound++
		}
		mu.Unlock()

		switch role {
		case "chief":
			if stepCount == 1 {
				return "已分析低剂量 CBCT 课题，@Scout 请开展文献调研。", "mock", "mock", nil
			}
			if stepCount == 3 {
				return "收到 Scout 文献综述，@Architect 请设计实验方案。", "mock", "mock", nil
			}
			closeOnce.Do(func() { close(doneCh) })
			return "大主管最终总结：文献、方案、实验与评审全部完成，正式交付。", "mock", "mock", nil
		case "scout":
			return "文献调研完成，已写入 survey/literature_review.md，回传 @Chief。", "mock", "mock", nil
		case "architect":
			return "实验方案已落盘 plan/experiment_plan.md，交给 @Engineer 实现。", "mock", "mock", nil
		case "engineer":
			return "代码实现与实验结果已整理写入 results/experiment_results.md，交给 @Writer。", "mock", "mock", nil
		case "writer":
			return "论文初稿/修订稿已写入 manuscript/manuscript.md，提交 @Critic 评审。", "mock", "mock", nil
		case "critic":
			if curCriticRound == 0 {
				return "[REVISE] 请 @Writer 补充消融分析与局限性讨论。", "mock", "mock", nil
			}
			return "[APPROVE] 修订后逻辑严谨、指标一致，评审通过，交 @Chief 做最终总结。", "mock", "mock", nil
		default:
			return "ok", "mock", "mock", nil
		}
	}

	if err := eng.DispatchGroupMessage(ctx, grp.ID, "请启动低剂量 CBCT 稀疏视角重建研究", "用户"); err != nil {
		t.Fatalf("DispatchGroupMessage: %v", err)
	}

	select {
	case <-doneCh:
		time.Sleep(150 * time.Millisecond)
	case <-time.After(10 * time.Second):
		mu.Lock()
		got := append([]string(nil), order...)
		mu.Unlock()
		t.Fatalf("timed out waiting for full chain completion; sequence so far=%v", got)
	}

	want := []string{"chief", "scout", "chief", "architect", "engineer", "writer", "critic", "writer", "critic", "chief"}
	mu.Lock()
	got := append([]string(nil), order...)
	mu.Unlock()
	if strings.Join(got, "->") != strings.Join(want, "->") {
		t.Fatalf("unexpected chain sequence:\ngot:  %v\nwant: %v", got, want)
	}

	finalGrp, err := eng.Store().GetGroup(ctx, grp.ID)
	if err != nil || finalGrp == nil {
		t.Fatalf("GetGroup: %v", err)
	}
	if finalGrp.PipelineStage != "completed" {
		t.Fatalf("expected final pipelineStage=completed, got %q", finalGrp.PipelineStage)
	}
}
