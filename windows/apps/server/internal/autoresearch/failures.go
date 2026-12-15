package autoresearch

// 复刻自 DS-Bot 的失败分类学（coordination-db.go:44-88）与调度器退避策略
// （dsh-adapter.js:44-46）：瞬态错误按上限次数指数退避重试；永久错误立即
// fail-loud 不重试；凭据/配额类阻断错误必须升级为可见的暂停卡片，而不是
// 静默失败或盲目重试。

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
)

// sigNoise 归一化错误签名中的高熵噪声（十六进制 id、时间戳、地址），否则
// 动态路径/时间戳会让每次失败的签名都不同，无进展检测永远不触发。
var sigNoise = regexp.MustCompile(`([0-9a-f]{8,})|(\d{4}-\d{2}-\d{2}[T ][0-9:.]+)|\d+\.\d+s`)

// failureSignature 归一化错误信息作为无进展检测签名（DS-Bot no-progress
// 检测复刻：dsh-adapter 的 deterministic error signature）。
func failureSignature(reason string) string {
	lines := strings.Split(strings.TrimSpace(reason), "\n")
	sig := strings.ToLower(strings.TrimSpace(lines[0]))
	if sig == "" {
		return ""
	}
	sig = sigNoise.ReplaceAllString(sig, "#")
	if len(sig) > 160 {
		sig = sig[:160]
	}
	return sig
}

// noProgressStreakLimit 连续多少次相同错误签名判定为「无进展空转」。
// 对齐 DS-Bot 的 CONSECUTIVE_TOOL_ERROR_PAUSE 思路：不做硬性轮数上限，
// 而是看错误是否实质变化；连续相同即提前终止并给出可见说明。
const noProgressStreakLimit = 2

const (
	llmMaxAttempts    = 3
	llmRetryBaseDelay = 500 * time.Millisecond
	llmRetryMaxDelay  = 10 * time.Second
)

// LLMFailureClass 对齐 DS-Bot 的 failure taxonomy。
type LLMFailureClass int

const (
	FailureTransient LLMFailureClass = iota // 限流/超时/流断开/服务端 5xx —— 退避重试
	FailurePermanent                        // 请求/内容/上下文错误 —— 立即 fail-loud
	FailureBlocking                         // 鉴权/配额/计费 —— 用户必须修复，bot 转入阻断态
)

func (c LLMFailureClass) String() string {
	switch c {
	case FailureTransient:
		return "transient"
	case FailurePermanent:
		return "permanent"
	case FailureBlocking:
		return "blocking"
	}
	return "unknown"
}

var llmTransientKeywords = []string{
	"rate limit", "ratelimit", "429", "timeout", "timed out", "stream closed",
	"connection reset", "broken pipe", "server error", "502", "503", "504", "529",
	"overloaded", "temporarily unavailable", "service unavailable",
}

var llmBlockingKeywords = []string{
	"401", "403", "unauthorized", "forbidden", "invalid api key", "invalid_api_key",
	"authentication", "api key not valid", "quota", "insufficient", "billing",
	"credit", "subscription", "not logged in", "请先登录",
}

var llmPermanentKeywords = []string{
	"400", "bad request", "invalid request", "content policy", "content_policy",
	"content filter", "request too large", "context length", "maximum context",
	"404", "not found", "unsupported", "invalid model",
}

// classifyLLMFailure 把底层错误归入 DS-Bot 式失败分类。关键词命中顺序：
// blocking > permanent > transient，未识别默认按 transient 处理（可重试）。
func classifyLLMFailure(err error) (LLMFailureClass, string) {
	if err == nil {
		return FailureTransient, ""
	}
	msg := strings.ToLower(err.Error())
	for _, kw := range llmBlockingKeywords {
		if strings.Contains(msg, kw) {
			return FailureBlocking, kw
		}
	}
	for _, kw := range llmPermanentKeywords {
		if strings.Contains(msg, kw) {
			return FailurePermanent, kw
		}
	}
	for _, kw := range llmTransientKeywords {
		if strings.Contains(msg, kw) {
			return FailureTransient, kw
		}
	}
	return FailureTransient, ""
}

// markBotBlocked 把阻断类失败升级为可见状态：bot 状态点转灰 + 频道系统卡片。
// 对齐 DS-Bot 的 bot.blocked + repair card（turns.js:20-41）。
func (e *LabEngine) markBotBlocked(ctx context.Context, proj *LabProject, role BotRole, stage LabStage, cause error) {
	perm := BotPermission(role)
	e.bus.SetBotStatus(proj.ID, role, false, "已阻断："+perm.ShortName, 0)
	summary := fmt.Sprintf("%s 因凭据/配额问题被阻断，需要修复后重试：%v", perm.ShortName, cause)
	payload, _ := json.Marshal(map[string]any{
		"error":   true,
		"title":   fmt.Sprintf("%s 已阻断", perm.ShortName),
		"reason":  cause.Error(),
		"class":   FailureBlocking.String(),
		"role":    role,
		"repair":  "在「机器人」页为该角色更换模型渠道或补齐凭据，然后继续/重试当前阶段",
		"blocked": true,
	})
	_, _ = e.bus.Publish(ctx, BotEnvelope{
		ProjectID: proj.ID,
		Sender:    role,
		Kind:      "system",
		Summary:   TruncateSummary(summary),
		Payload:   payload,
	})
}

// callBotLLMResilient 包装 callBotLLM：瞬态失败退避重试（重试对频道可见），
// 永久失败立即 fail-loud，阻断失败升级为可见阻断态。空响应按瞬态处理。
func (e *LabEngine) callBotLLMResilient(ctx context.Context, proj *LabProject, role BotRole, stage LabStage, system, prompt string, temp float64) (string, int, error) {
	perm := BotPermission(role)
	var lastErr error
	var lastTokens int
	for attempt := 1; attempt <= llmMaxAttempts; attempt++ {
		text, tokens, err := e.callBotLLM(ctx, role, proj.BotRoutes, e.ProjectDir(proj.ID), system, prompt, temp)
		lastTokens = tokens
		if err == nil && strings.TrimSpace(text) != "" {
			return strings.TrimSpace(text), tokens, nil
		}
		if err == nil {
			err = errors.New("模型/CLI 未返回任何内容")
		}
		lastErr = err
		class, keyword := classifyLLMFailure(err)

		if class == FailurePermanent {
			return "", lastTokens, &FailLoudError{
				Stage:    stage,
				Role:     role,
				Title:    fmt.Sprintf("%s 模型调用失败（永久错误，不重试）", perm.ShortName),
				Reason:   err.Error(),
				Guidance: defaultLLMGuidance(),
			}
		}
		if class == FailureBlocking {
			e.markBotBlocked(ctx, proj, role, stage, err)
			return "", lastTokens, &FailLoudError{
				Stage:    stage,
				Role:     role,
				Title:    fmt.Sprintf("%s 已阻断（凭据/配额）", perm.ShortName),
				Reason:   err.Error(),
				Guidance: "在「机器人」页为该角色更换模型渠道或补齐凭据，然后继续当前阶段。",
			}
		}

		if attempt < llmMaxAttempts && ctx.Err() == nil {
			delay := llmRetryBaseDelay << (attempt - 1)
			if delay > llmRetryMaxDelay {
				delay = llmRetryMaxDelay
			}
			summary := fmt.Sprintf("%s 第 %d 次调用失败（%s），%s 后自动重试（最多 %d 次）",
				perm.ShortName, attempt, keyword, delay, llmMaxAttempts)
			_, _ = e.bus.Publish(ctx, BotEnvelope{
				ProjectID: proj.ID,
				Sender:    role,
				Kind:      "system",
				Summary:   TruncateSummary(summary),
			})
			select {
			case <-time.After(delay):
			case <-ctx.Done():
				return "", lastTokens, ctx.Err()
			}
		}
	}
	return "", lastTokens, &FailLoudError{
		Stage:    stage,
		Role:     role,
		Title:    fmt.Sprintf("%s 模型调用失败（重试 %d 次后仍失败）", perm.ShortName, llmMaxAttempts),
		Reason:   lastErr.Error(),
		Guidance: defaultLLMGuidance(),
	}
}
