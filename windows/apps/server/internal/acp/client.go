// Package acp 实现面向 AutoResearch 的 Agent Client Protocol (ACP) 与多后端抽象：
// 通过标准 JSON-RPC 2.0 over stdio 对接本地编码 Agent（Claude Code / Codex / Gemini / Kimi CLI），
// 并在无 CLI 时无缝回落到 ReadX 已配置的 HTTP API 客户端。
package acp

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Capability 描述某个执行后端的能力标签。
type Capability string

const (
	CapPlanning  Capability = "planning"
	CapCoding    Capability = "coding"
	CapDebugging Capability = "debugging"
	CapReviewing Capability = "reviewing"
	CapStreaming Capability = "streaming"
	CapLocalCLI  Capability = "local_cli"
)

// BackendInfo 返回给前端与状态机的后端探测信息。
type BackendInfo struct {
	ID           string       `json:"id"`
	Name         string       `json:"name"`
	Kind         string       `json:"kind"` // acp-cli | http-api
	Command      string       `json:"command,omitempty"`
	Available    bool         `json:"available"`
	Capabilities []Capability `json:"capabilities"`
	Detail       string       `json:"detail,omitempty"`
}

// SessionConfig 指定一次 ACP/AI 会话的边界。
type SessionConfig struct {
	WorkDir     string
	System      string
	Temperature float64
	Timeout     time.Duration
	Bridge      *PermissionBridge
}

// PromptRequest 发送给会话的单轮任务。
type PromptRequest struct {
	System      string
	Prompt      string
	Temperature float64
	OnDelta     func(string)
}

// PromptResponse 是会话单轮输出。
type PromptResponse struct {
	Text      string `json:"text"`
	BackendID string `json:"backendId"`
	ViaACP    bool   `json:"viaAcp"`
	TokensEst int    `json:"tokensEst"`
}

// Session 是持久化的单次科研/编码执行会话。
type Session interface {
	Prompt(ctx context.Context, req PromptRequest) (PromptResponse, error)
	Close() error
}

// ResearchBackend 统一抽象本地 ACP CLI 与 HTTP API 后端。
type ResearchBackend interface {
	ID() string
	Info() BackendInfo
	Capabilities() []Capability
	StartSession(ctx context.Context, cfg SessionConfig) (Session, error)
}

// ---- JSON-RPC 2.0 over stdio 客户端 ----

type rpcRequest struct {
	JSONRPC string `json:"jsonrpc"`
	ID      int64  `json:"id,omitempty"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      int64           `json:"id,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

// StdioClient 管理一个长生命周期的 JSON-RPC 2.0 子进程。
type StdioClient struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stdout io.ReadCloser
	bridge *PermissionBridge

	writeMu sync.Mutex
	nextID  atomic.Int64

	pendingMu sync.Mutex
	pending   map[int64]chan rpcResponse

	closed chan struct{}
	once   sync.Once
}

// StartStdioClient 启动 ACP 子进程并开启后台读循环。
func StartStdioClient(ctx context.Context, command string, args []string, workDir string, bridge *PermissionBridge) (*StdioClient, error) {
	if strings.TrimSpace(command) == "" {
		return nil, errors.New("acp: 命令不能为空")
	}
	cmd := exec.CommandContext(ctx, command, args...)
	if workDir != "" {
		cmd.Dir = workDir
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("acp: 创建 stdin 管道失败: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("acp: 创建 stdout 管道失败: %w", err)
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("acp: 启动子进程 %s 失败: %w", command, err)
	}
	c := &StdioClient{
		cmd:     cmd,
		stdin:   stdin,
		stdout:  stdout,
		bridge:  bridge,
		pending: make(map[int64]chan rpcResponse),
		closed:  make(chan struct{}),
	}
	go c.readLoop()
	return c, nil
}

func (c *StdioClient) readLoop() {
	defer c.Close()
	scanner := bufio.NewScanner(c.stdout)
	scanner.Buffer(make([]byte, 0, 64*1024), 4<<20)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var msg rpcResponse
		if err := json.Unmarshal([]byte(line), &msg); err != nil {
			continue
		}
		// 若服务端发起权限请求，通过 PermissionBridge 裁决并回写响应。
		if msg.Method == "session/request_permission" && msg.ID != 0 {
			c.handlePermissionRequest(msg)
			continue
		}
		if msg.ID != 0 {
			c.pendingMu.Lock()
			ch, ok := c.pending[msg.ID]
			if ok {
				delete(c.pending, msg.ID)
			}
			c.pendingMu.Unlock()
			if ok {
				ch <- msg
			}
		}
	}
}

func (c *StdioClient) handlePermissionRequest(msg rpcResponse) {
	var params struct {
		Operation string `json:"operation"`
		Path      string `json:"path"`
		Command   string `json:"command"`
	}
	_ = json.Unmarshal(msg.Params, &params)
	allowed := false
	reason := "默认拒绝未声明权限的操作"
	if c.bridge != nil {
		allowed, reason = c.bridge.Evaluate(params.Operation, params.Path, params.Command)
	}
	reply := map[string]any{
		"jsonrpc": "2.0",
		"id":      msg.ID,
		"result": map[string]any{
			"allowed": allowed,
			"reason":  reason,
		},
	}
	_ = c.writeLine(reply)
}

func (c *StdioClient) writeLine(payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_, err = c.stdin.Write(raw)
	return err
}

// Call 发送 JSON-RPC 请求并等待匹配 ID 的响应。
func (c *StdioClient) Call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	id := c.nextID.Add(1)
	ch := make(chan rpcResponse, 1)
	c.pendingMu.Lock()
	c.pending[id] = ch
	c.pendingMu.Unlock()

	err := c.writeLine(rpcRequest{
		JSONRPC: "2.0",
		ID:      id,
		Method:  method,
		Params:  params,
	})
	if err != nil {
		c.pendingMu.Lock()
		delete(c.pending, id)
		c.pendingMu.Unlock()
		return nil, err
	}

	select {
	case <-ctx.Done():
		c.pendingMu.Lock()
		delete(c.pending, id)
		c.pendingMu.Unlock()
		return nil, ctx.Err()
	case <-c.closed:
		return nil, errors.New("acp: 会话连接已关闭")
	case resp := <-ch:
		if resp.Error != nil {
			return nil, fmt.Errorf("acp rpc error (%d): %s", resp.Error.Code, resp.Error.Message)
		}
		return resp.Result, nil
	}
}

// Close 关闭 stdin 并结束子进程。
func (c *StdioClient) Close() error {
	c.once.Do(func() {
		close(c.closed)
		_ = c.stdin.Close()
		if c.cmd != nil && c.cmd.Process != nil {
			_ = c.cmd.Process.Kill()
			_, _ = c.cmd.Process.Wait()
		}
		c.pendingMu.Lock()
		for id, ch := range c.pending {
			close(ch)
			delete(c.pending, id)
		}
		c.pendingMu.Unlock()
	})
	return nil
}

// EstimateTokens 粗略估算中英混合文本的 Token 数（用于预算统计与上下文裁剪）。
func EstimateTokens(text string) int {
	if text == "" {
		return 0
	}
	runes := len([]rune(text))
	if runes < 4 {
		return 1
	}
	return (runes + 2) / 3
}
