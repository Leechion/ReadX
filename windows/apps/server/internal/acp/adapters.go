package acp

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"time"
)

// TextGenerator 抽象 ReadX 既有的 HTTP AI 生成能力（由 httpapi 注入 ai.Client.Generate）。
type TextGenerator func(ctx context.Context, system, user string, temperature float64) (string, error)

// CLISpec 描述一个支持命令行或 ACP 模式的本地编程 Agent。
type CLISpec struct {
	ID           string
	Name         string
	Binaries     []string
	PromptArgs   func(prompt string) []string
	Capabilities []Capability
}

var defaultCLISpecs = []CLISpec{
	{
		ID:       "claude",
		Name:     "Claude Code CLI",
		Binaries: []string{"claude"},
		PromptArgs: func(prompt string) []string {
			return []string{"-p", prompt, "--output-format", "text"}
		},
		Capabilities: []Capability{CapPlanning, CapCoding, CapDebugging, CapReviewing, CapLocalCLI},
	},
	{
		ID:       "codex",
		Name:     "OpenAI Codex CLI",
		Binaries: []string{"codex"},
		PromptArgs: func(prompt string) []string {
			return []string{"exec", prompt}
		},
		Capabilities: []Capability{CapCoding, CapDebugging, CapPlanning, CapLocalCLI},
	},
	{
		ID:       "gemini",
		Name:     "Gemini CLI",
		Binaries: []string{"gemini"},
		PromptArgs: func(prompt string) []string {
			return []string{"-p", prompt}
		},
		Capabilities: []Capability{CapPlanning, CapCoding, CapReviewing, CapLocalCLI},
	},
	{
		ID:       "kimi",
		Name:     "Kimi CLI",
		Binaries: []string{"kimi"},
		PromptArgs: func(prompt string) []string {
			return []string{"--print", prompt}
		},
		Capabilities: []Capability{CapPlanning, CapCoding, CapReviewing, CapLocalCLI},
	},
}

// Registry 维护已探测的 ACP CLI 后端和 ReadX HTTP API 回落后端。
type Registry struct {
	backends map[string]ResearchBackend
	order    []string
}

// Discover 自动探测本机可用的 ACP CLI，并注册 HTTP API 后端。
func Discover(httpGen TextGenerator, httpDetail string) *Registry {
	reg := &Registry{
		backends: make(map[string]ResearchBackend),
	}
	for _, spec := range defaultCLISpecs {
		resolved := ""
		for _, bin := range spec.Binaries {
			if found, err := exec.LookPath(bin); err == nil && found != "" {
				resolved = found
				break
			}
		}
		b := &cliBackend{spec: spec, binaryPath: resolved}
		reg.backends[spec.ID] = b
		reg.order = append(reg.order, spec.ID)
	}
	httpBackend := &httpAPIBackend{
		gen:    httpGen,
		detail: httpDetail,
	}
	reg.backends[httpBackend.ID()] = httpBackend
	reg.order = append(reg.order, httpBackend.ID())
	return reg
}

// List 返回所有已知后端及其当前可用状态。
func (r *Registry) List() []BackendInfo {
	out := make([]BackendInfo, 0, len(r.order))
	for _, id := range r.order {
		if b, ok := r.backends[id]; ok {
			out = append(out, b.Info())
		}
	}
	return out
}

// Resolve 按用户偏好选择后端；prefer=="auto" 时按可用性优先：
// - coding/debugging 任务优先可用 ACP CLI，其次 http-api
// - 其他任务优先 http-api（稳定结构化 JSON），其次可用 ACP CLI
func (r *Registry) Resolve(prefer string, preferCLI bool) ResearchBackend {
	prefer = strings.ToLower(strings.TrimSpace(prefer))
	if prefer != "" && prefer != "auto" {
		if b, ok := r.backends[prefer]; ok && b.Info().Available {
			return b
		}
	}
	if preferCLI {
		for _, id := range r.order {
			if id == "http-api" {
				continue
			}
			if b, ok := r.backends[id]; ok && b.Info().Available {
				return b
			}
		}
	}
	if b, ok := r.backends["http-api"]; ok && b.Info().Available {
		return b
	}
	for _, id := range r.order {
		if b, ok := r.backends[id]; ok && b.Info().Available {
			return b
		}
	}
	return r.backends["http-api"]
}

// ---- CLI 后端实现 ----

type cliBackend struct {
	spec       CLISpec
	binaryPath string
}

func (b *cliBackend) ID() string { return b.spec.ID }

func (b *cliBackend) Capabilities() []Capability { return b.spec.Capabilities }

func (b *cliBackend) Info() BackendInfo {
	detail := "未在本机 PATH 检测到命令"
	if b.binaryPath != "" {
		detail = "已检测到本地 CLI：" + b.binaryPath
	}
	return BackendInfo{
		ID:           b.spec.ID,
		Name:         b.spec.Name,
		Kind:         "acp-cli",
		Command:      b.binaryPath,
		Available:    b.binaryPath != "",
		Capabilities: b.spec.Capabilities,
		Detail:       detail,
	}
}

func (b *cliBackend) StartSession(_ context.Context, cfg SessionConfig) (Session, error) {
	if b.binaryPath == "" {
		return nil, fmt.Errorf("acp: 后端 %s 未安装或不在 PATH 中", b.spec.ID)
	}
	return &cliSession{
		backend: b,
		cfg:     cfg,
	}, nil
}

type cliSession struct {
	backend *cliBackend
	cfg     SessionConfig
}

func (s *cliSession) Prompt(ctx context.Context, req PromptRequest) (PromptResponse, error) {
	timeout := s.cfg.Timeout
	if timeout <= 0 {
		timeout = 3 * time.Minute
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	fullPrompt := req.Prompt
	if strings.TrimSpace(req.System) != "" {
		fullPrompt = fmt.Sprintf("[SYSTEM]\n%s\n\n[USER]\n%s", strings.TrimSpace(req.System), req.Prompt)
	}
	args := s.backend.spec.PromptArgs(fullPrompt)
	cmdLine := s.backend.binaryPath + " " + strings.Join(args, " ")
	if s.cfg.Bridge != nil {
		if ok, reason := s.cfg.Bridge.Evaluate("exec", s.cfg.WorkDir, cmdLine); !ok {
			return PromptResponse{}, fmt.Errorf("acp(%s) 权限拦截: %s", s.backend.spec.ID, reason)
		}
		if s.cfg.WorkDir != "" && !s.cfg.Bridge.IsPathInsideWorkspace(s.cfg.WorkDir) {
			return PromptResponse{}, fmt.Errorf("acp(%s) 权限拦截: 工作目录越界", s.backend.spec.ID)
		}
	}
	cmd := exec.CommandContext(runCtx, s.backend.binaryPath, args...)
	if s.cfg.WorkDir != "" {
		cmd.Dir = s.cfg.WorkDir
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		errMsg := strings.TrimSpace(stderr.String())
		if errMsg == "" {
			errMsg = err.Error()
		}
		return PromptResponse{}, fmt.Errorf("acp(%s) 执行失败: %s", s.backend.spec.ID, errMsg)
	}
	text := strings.TrimSpace(stdout.String())
	if req.OnDelta != nil && text != "" {
		req.OnDelta(text)
	}
	return PromptResponse{
		Text:      text,
		BackendID: s.backend.spec.ID,
		ViaACP:    true,
		TokensEst: EstimateTokens(fullPrompt) + EstimateTokens(text),
	}, nil
}

func (s *cliSession) Close() error { return nil }

// ---- ReadX HTTP API 回落后端 ----

type httpAPIBackend struct {
	gen    TextGenerator
	detail string
}

func (b *httpAPIBackend) ID() string { return "http-api" }

func (b *httpAPIBackend) Capabilities() []Capability {
	return []Capability{CapPlanning, CapCoding, CapDebugging, CapReviewing}
}

func (b *httpAPIBackend) Info() BackendInfo {
	detail := b.detail
	if detail == "" {
		if b.gen != nil {
			detail = "复用 ReadX AI 设置中的模型接口"
		} else {
			detail = "尚未配置 ReadX AI 模型接口"
		}
	}
	return BackendInfo{
		ID:           "http-api",
		Name:         "ReadX 内置 AI 接口",
		Kind:         "http-api",
		Available:    b.gen != nil,
		Capabilities: b.Capabilities(),
		Detail:       detail,
	}
}

func (b *httpAPIBackend) StartSession(_ context.Context, cfg SessionConfig) (Session, error) {
	if b.gen == nil {
		return nil, errors.New("acp: ReadX AI 接口尚未配置")
	}
	return &httpAPISession{gen: b.gen, cfg: cfg}, nil
}

type httpAPISession struct {
	gen TextGenerator
	cfg SessionConfig
}

func (s *httpAPISession) Prompt(ctx context.Context, req PromptRequest) (PromptResponse, error) {
	temp := req.Temperature
	if temp == 0 && s.cfg.Temperature > 0 {
		temp = s.cfg.Temperature
	}
	system := req.System
	if system == "" {
		system = s.cfg.System
	}
	text, err := s.gen(ctx, system, req.Prompt, temp)
	if err != nil {
		return PromptResponse{}, err
	}
	if req.OnDelta != nil && text != "" {
		req.OnDelta(text)
	}
	return PromptResponse{
		Text:      text,
		BackendID: "http-api",
		ViaACP:    false,
		TokensEst: EstimateTokens(system) + EstimateTokens(req.Prompt) + EstimateTokens(text),
	}, nil
}

func (s *httpAPISession) Close() error { return nil }
