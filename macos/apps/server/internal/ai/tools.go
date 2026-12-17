package ai

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"time"
)

// ToolSpec defines a local workspace tool advertised to LLM providers.
type ToolSpec struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	Parameters  map[string]any `json:"parameters"`
}

// ToolCall represents a single model-invoked tool call returned in a turn.
type ToolCall struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// ToolMessage represents a turn inside a ReAct tool-calling conversation.
type ToolMessage struct {
	Role       string
	Content    string
	Images     []ImageInput
	ToolCalls  []ToolCall
	ToolCallID string
	ToolName   string
	IsError    bool
}

// ToolTurnResult captures assistant text and/or tool calls produced by one step.
type ToolTurnResult struct {
	Content          string
	ReasoningContent string
	ToolCalls        []ToolCall
	FinishReason     string
}

// CLIToolEvent surfaces internal tool executions emitted by local CLIs (Codex / Claude Code).
type CLIToolEvent struct {
	ID            string
	ToolName      string
	Label         string
	Status        string // "running" | "completed" | "failed"
	InputPreview  string
	OutputPreview string
	Locations     []string
	IsError       bool
}

// WorkspaceRunOptions configures native Harness passthrough for CLI providers.
type WorkspaceRunOptions struct {
	WorkDir             string
	AllowWorkspaceWrite bool
	OnToolEvent         func(CLIToolEvent)
}

// StreamWithTools runs one model turn supporting OpenAI tool_calls, Anthropic
// tool_use/tool_result, and workspace-enabled CLI providers.
func (c *Client) StreamWithTools(
	ctx context.Context,
	messages []ToolMessage,
	tools []ToolSpec,
	temperature float64,
	timeout time.Duration,
	onDelta func(string),
	workspace ...WorkspaceRunOptions,
) (ToolTurnResult, error) {
	if timeout <= 0 {
		timeout = RequestTimeout
	}
	timeout = c.operationTimeout(timeout)
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	if c.cfg.IsCLI() {
		plain := make([]Message, 0, len(messages))
		for _, m := range messages {
			content := m.Content
			if m.Role == "tool" && m.ToolName != "" {
				content = fmt.Sprintf("[tool_result:%s]\n%s", m.ToolName, m.Content)
			} else if m.Role == "assistant" && content == "" && len(m.ToolCalls) > 0 {
				names := make([]string, 0, len(m.ToolCalls))
				for _, tc := range m.ToolCalls {
					if tc.Name != "" {
						names = append(names, tc.Name)
					}
				}
				content = fmt.Sprintf("[tool_calls: %s]", strings.Join(names, ", "))
			}
			plain = append(plain, Message{Role: m.Role, Content: content, Images: m.Images})
		}
		if messagesHaveImages(plain) {
			if err := validateMessageImages(plain); err != nil {
				return ToolTurnResult{}, err
			}
			text, err := c.streamCLIWithImages(ctx, plain, messageImageBytes(plain), onDelta)
			return ToolTurnResult{Content: text, FinishReason: "stop"}, err
		}
		var ws WorkspaceRunOptions
		if len(workspace) > 0 {
			ws = workspace[0]
		}
		text, err := c.streamCLIWithWorkspace(ctx, plain, ws, onDelta)
		return ToolTurnResult{Content: text, FinishReason: "stop"}, err
	}

	if c.cfg.ProviderName() == "anthropic" {
		return c.streamAnthropicWithTools(ctx, messages, tools, temperature, onDelta)
	}
	return c.streamOpenAIWithTools(ctx, messages, tools, temperature, timeout, onDelta)
}

func buildOpenAIToolPayload(model string, messages []ToolMessage, tools []ToolSpec, temperature float64, reasoningEffort string, stream bool) map[string]any {
	wireMessages := make([]map[string]any, 0, len(messages))
	for _, m := range messages {
		switch m.Role {
		case "assistant":
			entry := map[string]any{"role": "assistant"}
			if len(m.ToolCalls) > 0 {
				if m.Content != "" {
					entry["content"] = m.Content
				} else {
					entry["content"] = nil
				}
				calls := make([]map[string]any, 0, len(m.ToolCalls))
				for _, tc := range m.ToolCalls {
					args := strings.TrimSpace(tc.Arguments)
					if args == "" {
						args = "{}"
					}
					calls = append(calls, map[string]any{
						"id":   tc.ID,
						"type": "function",
						"function": map[string]any{
							"name":      tc.Name,
							"arguments": args,
						},
					})
				}
				entry["tool_calls"] = calls
			} else {
				entry["content"] = m.Content
			}
			wireMessages = append(wireMessages, entry)
		case "tool":
			entry := map[string]any{
				"role":         "tool",
				"tool_call_id": m.ToolCallID,
				"content":      m.Content,
			}
			if m.ToolName != "" {
				entry["name"] = m.ToolName
			}
			wireMessages = append(wireMessages, entry)
		default:
			if len(m.Images) > 0 {
				wireMessages = append(wireMessages, map[string]any{
					"role":    m.Role,
					"content": openAIContentWithImages(Message{Content: m.Content, Images: m.Images}),
				})
			} else {
				wireMessages = append(wireMessages, map[string]any{
					"role":    m.Role,
					"content": m.Content,
				})
			}
		}
	}

	payload := map[string]any{
		"model":       model,
		"messages":    wireMessages,
		"stream":      stream,
		"temperature": temperature,
	}
	if reasoningEffort != "" {
		payload["reasoning_effort"] = reasoningEffort
	}
	if len(tools) > 0 {
		wireTools := make([]map[string]any, 0, len(tools))
		for _, t := range tools {
			wireTools = append(wireTools, map[string]any{
				"type": "function",
				"function": map[string]any{
					"name":        t.Name,
					"description": t.Description,
					"parameters":  t.Parameters,
				},
			})
		}
		payload["tools"] = wireTools
		payload["tool_choice"] = "auto"
	}
	return payload
}

func (c *Client) streamOpenAIWithTools(
	ctx context.Context,
	messages []ToolMessage,
	tools []ToolSpec,
	temperature float64,
	timeout time.Duration,
	onDelta func(string),
) (ToolTurnResult, error) {
	effort := c.openAIReasoningEffort()
	stream := !c.requiresStreaming() || c.requiresStreaming() // Keep stream=true unless rejected.
	payload := buildOpenAIToolPayload(c.cfg.ModelName(), messages, tools, temperature, effort, stream)

	response, err := c.postRaw(ctx, payload, timeout)
	if err != nil && effort != "" && isUnsupportedReasoningEffortError(err) {
		delete(payload, "reasoning_effort")
		response, err = c.postRaw(ctx, payload, timeout)
	}
	if err != nil {
		if isNonStreamUnsupportedError(err) {
			c.markRequiresStreaming()
		} else if !isStreamUnsupportedError(err) {
			return ToolTurnResult{}, err
		}
		// Retry non-streaming when upstream disables streaming with tools.
		if isStreamUnsupportedError(err) {
			payload["stream"] = false
			return c.nonStreamOpenAIWithTools(ctx, payload, timeout, onDelta)
		}
		return ToolTurnResult{}, err
	}
	defer response.Body.Close()

	return readOpenAIToolSSE(ctx, response.Body, onDelta)
}

func isStreamUnsupportedError(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "stream") && (strings.Contains(msg, "unsupported") || strings.Contains(msg, "not supported") || strings.Contains(msg, "must be false"))
}

func (c *Client) nonStreamOpenAIWithTools(ctx context.Context, payload map[string]any, timeout time.Duration, onDelta func(string)) (ToolTurnResult, error) {
	response, err := c.postRaw(ctx, payload, timeout)
	if err != nil {
		return ToolTurnResult{}, err
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, (8<<20)+1))
	if err != nil {
		return ToolTurnResult{}, &transportError{err: fmt.Errorf("读取接口响应失败: %w", err)}
	}
	if len(body) > 8<<20 {
		return ToolTurnResult{}, fmt.Errorf("接口响应超过 8 MiB 上限")
	}
	var decoded struct {
		Choices []struct {
			FinishReason string `json:"finish_reason"`
			Message      struct {
				Content          string `json:"content"`
				ReasoningContent string `json:"reasoning_content"`
				ToolCalls        []struct {
					ID       string `json:"id"`
					Function struct {
						Name      string `json:"name"`
						Arguments string `json:"arguments"`
					} `json:"function"`
				} `json:"tool_calls"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(body, &decoded); err != nil {
		return ToolTurnResult{}, fmt.Errorf("接口返回不是合法 JSON: %w", err)
	}
	if len(decoded.Choices) == 0 {
		return ToolTurnResult{}, fmt.Errorf("（模型没有返回内容，检查 config.json 里的模型名是否正确）")
	}
	choice := decoded.Choices[0]
	out := ToolTurnResult{
		Content:          choice.Message.Content,
		ReasoningContent: choice.Message.ReasoningContent,
		FinishReason:     choice.FinishReason,
	}
	for i, tc := range choice.Message.ToolCalls {
		id := strings.TrimSpace(tc.ID)
		if id == "" {
			id = fmt.Sprintf("call_%d", i+1)
		}
		out.ToolCalls = append(out.ToolCalls, ToolCall{
			ID:        id,
			Name:      tc.Function.Name,
			Arguments: tc.Function.Arguments,
		})
	}
	if out.Content != "" && onDelta != nil {
		onDelta(out.Content)
	}
	if out.Content == "" && len(out.ToolCalls) == 0 {
		return out, fmt.Errorf("（模型没有返回内容，检查 config.json 里的模型名是否正确）")
	}
	return out, nil
}

type openAIToolCallDelta struct {
	Index    *int   `json:"index"`
	ID       string `json:"id"`
	Type     string `json:"type"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

func readOpenAIToolSSE(ctx context.Context, r io.Reader, onDelta func(string)) (ToolTurnResult, error) {
	var full strings.Builder
	var reasoningBuilder strings.Builder
	completed := false
	finishReason := ""
	callsByIndex := map[int]*ToolCall{}

	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 64*1024), 2<<20)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		payload := strings.TrimSpace(line[len("data:"):])
		if payload == "[DONE]" {
			completed = true
			break
		}
		var errPayload struct {
			Error struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal([]byte(payload), &errPayload) == nil && errPayload.Error.Message != "" {
			return ToolTurnResult{Content: full.String()}, fmt.Errorf("接口返回错误：%s", errPayload.Error.Message)
		}
		var chunk struct {
			Choices []struct {
				FinishReason string `json:"finish_reason"`
				Delta        struct {
					Content          string                `json:"content"`
					ReasoningContent string                `json:"reasoning_content"`
					ToolCalls        []openAIToolCallDelta `json:"tool_calls"`
				} `json:"delta"`
				Message struct {
					Content          string                `json:"content"`
					ReasoningContent string                `json:"reasoning_content"`
					ToolCalls        []openAIToolCallDelta `json:"tool_calls"`
				} `json:"message"`
			} `json:"choices"`
		}
		if json.Unmarshal([]byte(payload), &chunk) != nil || len(chunk.Choices) == 0 {
			continue
		}
		choice := chunk.Choices[0]
		if choice.FinishReason != "" {
			finishReason = choice.FinishReason
			switch choice.FinishReason {
			case "stop", "eos", "end_turn", "stop_sequence", "tool_calls", "function_call":
				completed = true
			default:
				return ToolTurnResult{Content: full.String(), FinishReason: finishReason}, fmt.Errorf("生成未完成（%s），请重试。", choice.FinishReason)
			}
		}
		content := choice.Delta.Content
		if content == "" {
			content = choice.Message.Content
		}
		if content != "" {
			full.WriteString(content)
			if onDelta != nil {
				onDelta(content)
			}
		}
		if choice.Delta.ReasoningContent != "" {
			reasoningBuilder.WriteString(choice.Delta.ReasoningContent)
		} else if choice.Message.ReasoningContent != "" {
			reasoningBuilder.WriteString(choice.Message.ReasoningContent)
		}
		incomingCalls := choice.Delta.ToolCalls
		if len(incomingCalls) == 0 {
			incomingCalls = choice.Message.ToolCalls
		}
		for i, tc := range incomingCalls {
			idx := i
			if tc.Index != nil {
				idx = *tc.Index
			}
			acc, ok := callsByIndex[idx]
			if !ok {
				acc = &ToolCall{}
				callsByIndex[idx] = acc
			}
			if tc.ID != "" {
				acc.ID = tc.ID
			}
			if tc.Function.Name != "" {
				acc.Name += tc.Function.Name
			}
			if tc.Function.Arguments != "" {
				acc.Arguments += tc.Function.Arguments
			}
		}
		if completed {
			break
		}
	}
	if err := scanner.Err(); err != nil && ctx.Err() == nil {
		return ToolTurnResult{Content: full.String()}, &transportError{err: fmt.Errorf("请求失败：%s", err.Error())}
	}
	indices := make([]int, 0, len(callsByIndex))
	for idx := range callsByIndex {
		indices = append(indices, idx)
	}
	sort.Ints(indices)
	toolCalls := make([]ToolCall, 0, len(indices))
	for n, idx := range indices {
		tc := *callsByIndex[idx]
		if strings.TrimSpace(tc.Name) == "" {
			continue
		}
		if strings.TrimSpace(tc.ID) == "" {
			tc.ID = fmt.Sprintf("call_%d", n+1)
		}
		if strings.TrimSpace(tc.Arguments) == "" {
			tc.Arguments = "{}"
		}
		toolCalls = append(toolCalls, tc)
	}

	out := ToolTurnResult{
		Content:          full.String(),
		ReasoningContent: reasoningBuilder.String(),
		ToolCalls:        toolCalls,
		FinishReason:     finishReason,
	}
	if out.Content == "" && len(out.ToolCalls) == 0 && out.ReasoningContent != "" {
		out.Content = out.ReasoningContent
		if onDelta != nil {
			onDelta(out.Content)
		}
	}
	if out.Content == "" && len(out.ToolCalls) == 0 {
		return out, fmt.Errorf("（助教没有返回内容，检查 config.json 里的模型名是否正确）")
	}
	if !completed {
		return out, &transportError{err: fmt.Errorf("连接中断，回答未完成，请重试。")}
	}
	return out, nil
}

func (c *Client) streamAnthropicWithTools(
	ctx context.Context,
	messages []ToolMessage,
	tools []ToolSpec,
	temperature float64,
	onDelta func(string),
) (ToolTurnResult, error) {
	endpoint, err := c.cfg.Endpoint()
	if err != nil {
		return ToolTurnResult{}, err
	}
	var system []string
	wireMessages := make([]map[string]any, 0, len(messages))
	for i := 0; i < len(messages); i++ {
		m := messages[i]
		switch m.Role {
		case "system":
			system = append(system, m.Content)
		case "assistant":
			if len(m.ToolCalls) > 0 {
				blocks := []map[string]any{}
				if m.Content != "" {
					blocks = append(blocks, map[string]any{"type": "text", "text": m.Content})
				}
				for _, tc := range m.ToolCalls {
					var inputObj any = map[string]any{}
					if strings.TrimSpace(tc.Arguments) != "" {
						var parsed any
						if json.Unmarshal([]byte(tc.Arguments), &parsed) == nil && parsed != nil {
							inputObj = parsed
						}
					}
					blocks = append(blocks, map[string]any{
						"type":  "tool_use",
						"id":    tc.ID,
						"name":  tc.Name,
						"input": inputObj,
					})
				}
				wireMessages = append(wireMessages, map[string]any{"role": "assistant", "content": blocks})
			} else {
				wireMessages = append(wireMessages, map[string]any{"role": "assistant", "content": m.Content})
			}
		case "tool":
			// Coalesce consecutive tool results into a single user message for Anthropic.
			blocks := []map[string]any{}
			for i < len(messages) && messages[i].Role == "tool" {
				tm := messages[i]
				blocks = append(blocks, map[string]any{
					"type":        "tool_result",
					"tool_use_id": tm.ToolCallID,
					"content":     tm.Content,
					"is_error":    tm.IsError,
				})
				i++
			}
			i--
			wireMessages = append(wireMessages, map[string]any{"role": "user", "content": blocks})
		default:
			if len(m.Images) > 0 {
				parts := []any{map[string]any{"type": "text", "text": m.Content}}
				for _, img := range m.Images {
					mime := NormalizeImageMIME(img.MIME)
					if mime == "" {
						mime = "image/png"
					}
					parts = append(parts, map[string]any{
						"type": "image",
						"source": map[string]any{
							"type":       "base64",
							"media_type": mime,
							"data":       base64.StdEncoding.EncodeToString(img.Data),
						},
					})
				}
				wireMessages = append(wireMessages, map[string]any{"role": "user", "content": parts})
			} else {
				wireMessages = append(wireMessages, map[string]any{"role": "user", "content": m.Content})
			}
		}
	}

	reqBody := map[string]any{
		"model":       c.cfg.ModelName(),
		"system":      strings.Join(system, "\n\n"),
		"messages":    wireMessages,
		"max_tokens":  8192,
		"temperature": temperature,
		"stream":      true,
	}
	if len(tools) > 0 {
		wireTools := make([]map[string]any, 0, len(tools))
		for _, t := range tools {
			wireTools = append(wireTools, map[string]any{
				"name":         t.Name,
				"description":  t.Description,
				"input_schema": t.Parameters,
			})
		}
		reqBody["tools"] = wireTools
	}
	payload, _ := json.Marshal(reqBody)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return ToolTurnResult{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("x-api-key", c.cfg.APIKey)
	req.Header.Set("anthropic-version", "2023-06-01")
	res, err := c.http.Do(req)
	if err != nil {
		return ToolTurnResult{}, fmt.Errorf("Anthropic 连接失败")
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return ToolTurnResult{}, statusFailure(res, c.cfg.APIKey)
	}

	return readAnthropicToolSSE(res.Body, onDelta)
}

func readAnthropicToolSSE(r io.Reader, onDelta func(string)) (ToolTurnResult, error) {
	var full strings.Builder
	stopReason := ""
	completed := false
	type blockAcc struct {
		id   string
		name string
		args strings.Builder
	}
	toolBlocks := map[int]*blockAcc{}

	s := bufio.NewScanner(r)
	s.Buffer(make([]byte, 65536), 2<<20)
	for s.Scan() {
		line := strings.TrimSpace(s.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		raw := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		var event struct {
			Type         string `json:"type"`
			Index        int    `json:"index"`
			ContentBlock struct {
				Type  string          `json:"type"`
				ID    string          `json:"id"`
				Name  string          `json:"name"`
				Input json.RawMessage `json:"input"`
			} `json:"content_block"`
			Delta struct {
				Type        string `json:"type"`
				Text        string `json:"text"`
				PartialJSON string `json:"partial_json"`
				StopReason  string `json:"stop_reason"`
			} `json:"delta"`
		}
		if json.Unmarshal([]byte(raw), &event) != nil {
			continue
		}
		switch event.Type {
		case "content_block_start":
			if event.ContentBlock.Type == "tool_use" {
				acc := &blockAcc{id: event.ContentBlock.ID, name: event.ContentBlock.Name}
				if trimmed := strings.TrimSpace(string(event.ContentBlock.Input)); trimmed != "" && trimmed != "{}" && trimmed != "null" {
					acc.args.WriteString(trimmed)
				}
				toolBlocks[event.Index] = acc
			}
		case "content_block_delta":
			switch event.Delta.Type {
			case "text_delta":
				if event.Delta.Text != "" {
					full.WriteString(event.Delta.Text)
					if onDelta != nil {
						onDelta(event.Delta.Text)
					}
				}
			case "input_json_delta":
				if acc, ok := toolBlocks[event.Index]; ok {
					acc.args.WriteString(event.Delta.PartialJSON)
				}
			}
		case "message_delta":
			if event.Delta.StopReason != "" {
				stopReason = event.Delta.StopReason
			}
		case "message_stop":
			completed = true
		case "error":
			return ToolTurnResult{Content: full.String()}, fmt.Errorf("Anthropic 流返回错误，回答未完成")
		}
	}
	if err := s.Err(); err != nil || !completed {
		return ToolTurnResult{Content: full.String(), FinishReason: stopReason}, fmt.Errorf("Anthropic 回答未完成（%s）", stopReason)
	}

	indices := make([]int, 0, len(toolBlocks))
	for idx := range toolBlocks {
		indices = append(indices, idx)
	}
	sort.Ints(indices)
	toolCalls := make([]ToolCall, 0, len(indices))
	for n, idx := range indices {
		acc := toolBlocks[idx]
		args := strings.TrimSpace(acc.args.String())
		if args == "" {
			args = "{}"
		}
		id := strings.TrimSpace(acc.id)
		if id == "" {
			id = fmt.Sprintf("toolu_%d", n+1)
		}
		toolCalls = append(toolCalls, ToolCall{ID: id, Name: acc.name, Arguments: args})
	}
	if full.Len() == 0 && len(toolCalls) == 0 {
		return ToolTurnResult{}, fmt.Errorf("Anthropic 回答为空（%s）", stopReason)
	}
	return ToolTurnResult{
		Content:      full.String(),
		ToolCalls:    toolCalls,
		FinishReason: stopReason,
	}, nil
}
