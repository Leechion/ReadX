package ai

import (
	"context"
	"strings"
	"testing"
)

func TestReadOpenAIToolSSEAccumulatesToolCalls(t *testing.T) {
	sse := strings.Join([]string{
		`data: {"choices":[{"delta":{"content":"Let me check "}}]}`,
		`data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_abc","type":"function","function":{"name":"read_file","arguments":"{\"path\":"}}]}}]}`,
		`data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"main.tex\",\"start_line\":1}"}}]}}]}`,
		`data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}`,
		`data: [DONE]`,
	}, "\n")

	var streamed strings.Builder
	res, err := readOpenAIToolSSE(context.Background(), strings.NewReader(sse), func(d string) {
		streamed.WriteString(d)
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if streamed.String() != "Let me check " || res.Content != "Let me check " {
		t.Fatalf("unexpected content: streamed=%q content=%q", streamed.String(), res.Content)
	}
	if len(res.ToolCalls) != 1 {
		t.Fatalf("expected 1 tool call, got %d", len(res.ToolCalls))
	}
	if res.ToolCalls[0].ID != "call_abc" || res.ToolCalls[0].Name != "read_file" {
		t.Fatalf("unexpected tool call metadata: %+v", res.ToolCalls[0])
	}
	if res.ToolCalls[0].Arguments != `{"path":"main.tex","start_line":1}` {
		t.Fatalf("unexpected tool arguments: %q", res.ToolCalls[0].Arguments)
	}
}

func TestReadAnthropicToolSSEAccumulatesToolUse(t *testing.T) {
	sse := strings.Join([]string{
		`data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`,
		`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Checking..."}}`,
		`data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"grep_search","input":{}}}`,
		`data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"pattern\":\"TODO\"}"}}`,
		`data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}`,
		`data: {"type":"message_stop"}`,
	}, "\n")

	res, err := readAnthropicToolSSE(strings.NewReader(sse), nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if res.Content != "Checking..." || len(res.ToolCalls) != 1 {
		t.Fatalf("unexpected result: %+v", res)
	}
	if res.ToolCalls[0].ID != "toolu_1" || res.ToolCalls[0].Name != "grep_search" || res.ToolCalls[0].Arguments != `{"pattern":"TODO"}` {
		t.Fatalf("unexpected tool_use: %+v", res.ToolCalls[0])
	}
}
