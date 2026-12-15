package metaclaw

import (
	"context"
	"fmt"
	"strings"
)

// DistillInput 描述一次可提炼为经验的事件（自愈修复、REFINE/PIVOT 反思、Co-Pilot ALHF 修改、审稿批评）。
type DistillInput struct {
	RunID        string
	SourceKind   string // self_heal | refine | pivot | alhf_gate | review
	Stage        string
	Domain       string
	HardwareTier string
	Title        string
	Symptom      string
	Action       string
	Tags         []string
	Weight       float64
}

// Distill 将一次科研过程中的纠偏或教训沉淀到 MetaClaw，并自动去重/提升权重。
func (s *Store) Distill(ctx context.Context, in DistillInput) (Lesson, error) {
	action := strings.TrimSpace(in.Action)
	if action == "" {
		return Lesson{}, fmt.Errorf("metaclaw: action 不能为空")
	}
	title := strings.TrimSpace(in.Title)
	if title == "" {
		title = fmt.Sprintf("[%s] %s 经验", in.Stage, in.SourceKind)
	}
	weight := in.Weight
	if weight <= 0 {
		switch in.SourceKind {
		case "alhf_gate":
			// 人工在 Co-Pilot Gate 上的修改具有最高先验权重
			weight = 1.6
		case "pivot":
			weight = 1.4
		case "self_heal":
			weight = 1.25
		case "review":
			weight = 1.15
		default:
			weight = 1.0
		}
	}
	return s.Save(ctx, Lesson{
		SourceRunID:  in.RunID,
		SourceKind:   in.SourceKind,
		Stage:        in.Stage,
		Domain:       strings.TrimSpace(in.Domain),
		HardwareTier: strings.TrimSpace(in.HardwareTier),
		Title:        title,
		Symptom:      strings.TrimSpace(in.Symptom),
		Action:       action,
		Tags:         in.Tags,
		Weight:       weight,
		Enabled:      true,
	})
}
