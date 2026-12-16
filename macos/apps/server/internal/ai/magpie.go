package ai

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
)

// Magpie 本机网关：Magpie 把多个模型账户聚合到 127.0.0.1:3425，暴露 OpenAI 兼容接口
// （/v1/models、/v1/chat/completions 等），本机访问无需 API Key。
const (
	MagpieProvider       = "magpie"
	MagpieDefaultBaseURL = "http://127.0.0.1:3425/v1"
	MagpieDefaultModel   = "workbuddy/deepseek-v4.1-flash"
	MagpieRootURL        = "http://127.0.0.1:3425"
)

// MagpieModel 是 Magpie /v1/models 返回的模型条目（只取界面需要的字段）。
type MagpieModel struct {
	ID                       string   `json:"id"`
	DisplayName              string   `json:"display_name,omitempty"`
	Label                    string   `json:"magpie_label,omitempty"`
	OwnedBy                  string   `json:"owned_by,omitempty"`
	ContextLength            int      `json:"context_length,omitempty"`
	MaxOutputTokens          int      `json:"max_output_tokens,omitempty"`
	Free                     bool     `json:"free,omitempty"`
	Reasoning                bool     `json:"reasoning,omitempty"`
	ReasoningLevels          []string `json:"reasoning_levels,omitempty"`
	SupportedReasoningLevels []struct {
		Effort string `json:"effort"`
	} `json:"supported_reasoning_levels,omitempty"`
}

func normalizeMagpieReasoningLevels(levels []string) []string {
	out := make([]string, 0, len(levels))
	seen := map[string]bool{}
	for _, raw := range levels {
		level := strings.ToLower(strings.TrimSpace(raw))
		if level == "" || seen[level] {
			continue
		}
		seen[level] = true
		out = append(out, level)
	}
	return out
}

// MagpieModelInfo 是给 ReadX 前端使用的模型元数据（真实展示名、上下文长度、供应商分组等）。
type MagpieModelInfo struct {
	ID              string   `json:"id"`
	DisplayName     string   `json:"displayName,omitempty"`
	Label           string   `json:"label,omitempty"`
	OwnedBy         string   `json:"ownedBy,omitempty"`
	ContextLength   int      `json:"contextLength,omitempty"`
	MaxOutputTokens int      `json:"maxOutputTokens,omitempty"`
	Free            bool     `json:"free,omitempty"`
	Reasoning       bool     `json:"reasoning"`
	ReasoningLevels []string `json:"reasoningLevels,omitempty"`
}

func (m MagpieModel) Info() MagpieModelInfo {
	return MagpieModelInfo{
		ID:              m.ID,
		DisplayName:     strings.TrimSpace(m.DisplayName),
		Label:           strings.TrimSpace(m.Label),
		OwnedBy:         strings.TrimSpace(m.OwnedBy),
		ContextLength:   m.ContextLength,
		MaxOutputTokens: m.MaxOutputTokens,
		Free:            m.Free,
		Reasoning:       m.Reasoning,
		ReasoningLevels: append([]string(nil), m.ReasoningLevels...),
	}
}

// MagpieModelInfos 转换模型目录条目，保留 Magpie 返回顺序。
func MagpieModelInfos(items []MagpieModel) []MagpieModelInfo {
	out := make([]MagpieModelInfo, 0, len(items))
	for _, item := range items {
		out = append(out, item.Info())
	}
	return out
}

// MagpieBaseURL 返回规范化后的 Magpie OpenAI 兼容基础地址；留空时使用本机默认地址。
func (c Config) MagpieBaseURL() string {
	base := strings.TrimRight(strings.TrimSpace(c.BaseURL), "/")
	if base == "" {
		return MagpieDefaultBaseURL
	}
	return base
}

// NormalizeMagpieBaseURL 校验并返回 Magpie 网关地址；空值回落本机默认地址。
func NormalizeMagpieBaseURL(raw string) (string, error) {
	base := strings.TrimRight(strings.TrimSpace(raw), "/")
	if base == "" {
		return MagpieDefaultBaseURL, nil
	}
	parsed, err := url.Parse(base)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", fmt.Errorf("Magpie 网关地址无效，应形如 %s", MagpieDefaultBaseURL)
	}
	return base, nil
}

// MagpieModels 真实读取 Magpie /v1/models，返回模型 id 与展示名；不编造任何模型。
func MagpieModels(ctx context.Context, baseURL, apiKey string) ([]MagpieModel, error) {
	base, err := NormalizeMagpieBaseURL(baseURL)
	if err != nil {
		return nil, err
	}
	endpoint := base
	if !strings.HasSuffix(endpoint, "/models") {
		endpoint += "/models"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	if key := strings.TrimSpace(apiKey); key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	res, err := NewHTTPClient().Do(req)
	if err != nil {
		return nil, fmt.Errorf("连接 Magpie 网关失败（请确认 Magpie 正在运行）：%w", err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, 4<<20))
	if err != nil {
		return nil, err
	}
	if res.StatusCode != http.StatusOK {
		text := strings.TrimSpace(string(body))
		if len([]rune(text)) > 160 {
			text = string([]rune(text)[:160])
		}
		if text == "" {
			text = http.StatusText(res.StatusCode)
		}
		return nil, fmt.Errorf("Magpie 返回 HTTP %d：%s", res.StatusCode, text)
	}
	var decoded struct {
		Data []MagpieModel `json:"data"`
	}
	if err := json.Unmarshal(body, &decoded); err != nil {
		return nil, fmt.Errorf("解析 Magpie 模型列表失败：%w", err)
	}
	out := make([]MagpieModel, 0, len(decoded.Data))
	seen := map[string]bool{}
	for _, m := range decoded.Data {
		id := strings.TrimSpace(m.ID)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		m.ID = id
		levels := normalizeMagpieReasoningLevels(m.ReasoningLevels)
		if len(levels) == 0 {
			for _, supported := range m.SupportedReasoningLevels {
				if effort := strings.TrimSpace(supported.Effort); effort != "" {
					levels = normalizeMagpieReasoningLevels(append(levels, effort))
				}
			}
		}
		m.ReasoningLevels = levels
		if len(levels) > 0 {
			m.Reasoning = true
		}
		m.DisplayName = strings.TrimSpace(m.DisplayName)
		m.OwnedBy = strings.TrimSpace(m.OwnedBy)
		out = append(out, m)
	}
	return out, nil
}

// MagpieStatus 探测本机 Magpie 网关根端点，供设置界面显示连接状态。
type MagpieStatus struct {
	Available  bool   `json:"available"`
	BaseURL    string `json:"baseURL"`
	Version    string `json:"version,omitempty"`
	ModelCount int    `json:"modelCount,omitempty"`
	Error      string `json:"error,omitempty"`
}

func ProbeMagpie(ctx context.Context, baseURL string) MagpieStatus {
	status := MagpieStatus{BaseURL: MagpieDefaultBaseURL}
	if normalized, err := NormalizeMagpieBaseURL(baseURL); err == nil {
		status.BaseURL = normalized
		if u, parseErr := url.Parse(normalized); parseErr == nil && u.Host != "" && (strings.Contains(u.Host, "127.0.0.1") || strings.Contains(u.Host, "localhost")) && u.Port() != "" {
			status.BaseURL = normalized
		}
	}
	rootURL := MagpieRootURL
	if u, parseErr := url.Parse(status.BaseURL); parseErr == nil && u.Scheme != "" && u.Host != "" {
		rootURL = u.Scheme + "://" + u.Host
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rootURL+"/", nil)
	if err != nil {
		status.Error = err.Error()
		return status
	}
	res, err := NewHTTPClient().Do(req)
	if err != nil {
		status.Error = "未检测到运行中的 Magpie 网关"
		return status
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode != http.StatusOK {
		status.Error = fmt.Sprintf("Magpie 返回 HTTP %d", res.StatusCode)
		return status
	}
	var root struct {
		Name    string `json:"name"`
		Version string `json:"version"`
		Models  int    `json:"models"`
	}
	if json.Unmarshal(body, &root) == nil && root.Name == "magpie" {
		status.Available = true
		status.Version = root.Version
		status.ModelCount = root.Models
		return status
	}
	status.Error = "端口上的服务不是 Magpie 网关"
	return status
}
