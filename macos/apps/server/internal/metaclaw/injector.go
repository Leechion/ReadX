package metaclaw

import (
	"context"
	"fmt"
	"sort"
	"strings"
)

// Query 定义阶段级经验召回的匹配维度。
type Query struct {
	Stage        string
	Domain       string
	HardwareTier string
	TopK         int
	MaxTokens    int
}

// InjectionResult 包含召回命中的经验列表与格式化后的 Prompt 注入块。
type InjectionResult struct {
	Lessons     []Lesson `json:"lessons"`
	PromptBlock string   `json:"promptBlock"`
	TokensEst   int      `json:"tokensEst"`
}

// Inject 按 (domain, stage, hardware_tier) 相关性 + 30 天衰减分值召回 Top-K，
// 并严格控制在 MaxTokens（默认 800）以内，避免污染上下文窗口。
func (s *Store) Inject(ctx context.Context, q Query) (InjectionResult, error) {
	if q.TopK <= 0 {
		q.TopK = 5
	}
	if q.MaxTokens <= 0 {
		q.MaxTokens = 800
	}
	all, err := s.List(ctx, true)
	if err != nil {
		return InjectionResult{}, err
	}

	type scored struct {
		lesson Lesson
		score  float64
	}
	stageLower := strings.ToLower(strings.TrimSpace(q.Stage))
	domainLower := strings.ToLower(strings.TrimSpace(q.Domain))
	hwLower := strings.ToLower(strings.TrimSpace(q.HardwareTier))

	candidates := make([]scored, 0, len(all))
	for _, item := range all {
		relevance := 0.5
		if item.Stage != "" {
			if strings.EqualFold(item.Stage, stageLower) {
				relevance += 1.2
			} else {
				// 明确绑定了其他阶段的经验降权
				relevance *= 0.35
			}
		}
		if item.Domain != "" && domainLower != "" {
			itemDomain := strings.ToLower(item.Domain)
			if strings.Contains(domainLower, itemDomain) || strings.Contains(itemDomain, domainLower) {
				relevance += 0.9
			}
		}
		if item.HardwareTier != "" && hwLower != "" {
			if strings.EqualFold(item.HardwareTier, hwLower) {
				relevance += 0.8
			}
		}
		total := item.DecayedScore * relevance
		if total > 0.15 {
			candidates = append(candidates, scored{lesson: item, score: total})
		}
	}

	sort.SliceStable(candidates, func(i, j int) bool {
		return candidates[i].score > candidates[j].score
	})

	var selected []Lesson
	var hitIDs []string
	var buf strings.Builder
	buf.WriteString("[MetaClaw 历史科研经验注入（按领域/阶段/算力档位精准召回）]\n")
	tokensUsed := 24

	for _, cand := range candidates {
		if len(selected) >= q.TopK {
			break
		}
		entry := fmt.Sprintf("- %s: %s", cand.lesson.Title, cand.lesson.Action)
		if cand.lesson.Symptom != "" {
			entry = fmt.Sprintf("- %s（触发：%s）→ %s", cand.lesson.Title, cand.lesson.Symptom, cand.lesson.Action)
		}
		est := (len([]rune(entry)) + 2) / 3
		if tokensUsed+est > q.MaxTokens {
			continue
		}
		buf.WriteString(entry)
		buf.WriteString("\n")
		tokensUsed += est
		selected = append(selected, cand.lesson)
		hitIDs = append(hitIDs, cand.lesson.ID)
	}

	if len(selected) == 0 {
		return InjectionResult{Lessons: []Lesson{}, PromptBlock: "", TokensEst: 0}, nil
	}
	s.IncrementHits(ctx, hitIDs)
	return InjectionResult{
		Lessons:     selected,
		PromptBlock: buf.String(),
		TokensEst:   tokensUsed,
	}, nil
}
