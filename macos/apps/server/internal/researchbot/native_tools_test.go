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
	var chiefTurn, scoutTurn, archTurn, criticDraftRound int
	doneCh := make(chan struct{})
	var closeOnce sync.Once

	eng.testLLM = func(callCtx context.Context, bot Bot, messages []ai.Message, onDelta func(string)) (string, string, string, error) {
		role := canonicalResearchRole(bot)
		mu.Lock()
		order = append(order, role)
		var cTurn, sTurn, aTurn, crDraft int
		switch role {
		case "chief":
			chiefTurn++
			cTurn = chiefTurn
		case "scout":
			scoutTurn++
			sTurn = scoutTurn
		case "architect":
			archTurn++
			aTurn = archTurn
		case "critic":
			if len(order) > 7 {
				criticDraftRound++
				crDraft = criticDraftRound
			}
		}
		mu.Unlock()

		switch role {
		case "chief":
			switch cTurn {
			case 1:
				return "先把低剂量 CBCT 稀疏视角重建的核心痛点理一下，@Scout 帮我把近两年代表作的局限性扒出来。", "mock", "mock", nil
			case 2:
				return "Scout 挖到的伪影瓶颈很清晰，@Architect 沿三个正交维度出几个不缝合的候选创新点。", "mock", "mock", nil
			case 3:
				return "查重和审稿预审都过了，全自动模式先按主推方案 1 往下走。", "mock", "mock", nil
			default:
				closeOnce.Do(func() { close(doneCh) })
				return "收官总结：痛点梳理、查重筛选、预注册方案和初稿审稿都走完了，正式交付。", "mock", "mock", nil
			}
		case "scout":
			if sTurn == 1 {
				return "近两年代表作的失效边界写进 survey/literature_review.md 了，@Chief 你看下。", "mock", "mock", nil
			}
			return "3 个候选点我都去 arXiv 和 GitHub 反查了一遍，方案 1 绿灯、方案 2 黄灯、方案 3 撞车红灯，详情写进 survey/novelty_check.md，交 @Critic 把关。", "mock", "mock", nil
		case "architect":
			if aTurn == 1 {
				return "出了 3 个正交候选点写进 plan/innovation_candidates.md，交给 @Scout 查重。", "mock", "mock", nil
			}
			return "围绕选定方案写好了探针和消融计划 plan/experiment_plan.md，交给 @Engineer。", "mock", "mock", nil
		case "engineer":
			return "当前未绑代码仓，已把预注册原型和环境现状如实写进 results/experiment_results.md，交给 @Writer。", "mock", "mock", nil
		case "writer":
			return "初稿/修订稿写好放在 manuscript/manuscript.md 了，交 @Critic 审一下。", "mock", "mock", nil
		case "critic":
			if crDraft == 0 {
				return "方案 1 最扎实且不缝合，建议主推，方案 2 留作备选。\n[IDEA_READY]", "mock", "mock", nil
			}
			if crDraft == 1 {
				return "消融分析和局限性还不够透，补一下再给我看。\n[REVISE]", "mock", "mock", nil
			}
			return "改完后逻辑和证据都站得住了，可以收官交付。\n[APPROVE]", "mock", "mock", nil
		default:
			return "ok", "mock", "mock", nil
		}
	}

	if err := eng.DispatchGroupMessage(ctx, grp.ID, "请帮我完成低剂量 CBCT 稀疏视角重建研究并写出论文初稿", "用户"); err != nil {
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

	want := []string{
		"chief", "scout", "chief",
		"architect", "scout", "critic", "chief",
		"architect", "engineer", "writer", "critic", "writer", "critic", "chief",
	}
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
