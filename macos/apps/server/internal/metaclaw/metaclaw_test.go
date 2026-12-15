package metaclaw

import (
	"context"
	"os"
	"testing"
	"time"

	"cbctv2/server/internal/db"
)

func TestMetaClawDecayDistillAndInject(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	handle, err := db.Open(ctx, tmp+"/test.sqlite")
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	defer handle.Close()

	store := NewStore(handle, tmp)
	lesson, err := store.Distill(ctx, DistillInput{
		RunID:        "ar-test-1",
		SourceKind:   "alhf_gate",
		Stage:        "S12",
		Domain:       "Medical Imaging",
		HardwareTier: "apple-mps",
		Title:        "MPS 下避免 float64 报错",
		Symptom:      "TypeError: Cannot convert a MPS Tensor to float64 dtype",
		Action:       "在 Apple MPS 设备上统一使用 float32，并在导出指标前转 CPU float()",
		Tags:         []string{"mps", "pytorch"},
	})
	if err != nil {
		t.Fatalf("Distill failed: %v", err)
	}
	if lesson.SkillPath == "" {
		t.Fatalf("expected SKILL.md path to be populated")
	}
	if _, err := os.Stat(lesson.SkillPath); err != nil {
		t.Fatalf("expected SKILL.md to exist on disk: %v", err)
	}

	// 验证 30 天衰减公式
	now := time.Now().UTC()
	fresh := EffectiveScore(1.0, 0, now.Format(time.RFC3339), now)
	old := EffectiveScore(1.0, 0, now.Add(-30*24*time.Hour).Format(time.RFC3339), now)
	if old >= fresh*0.55 || old <= fresh*0.45 {
		t.Fatalf("expected 30-day half-life decay (~0.5), got fresh=%.3f old=%.3f", fresh, old)
	}

	// 验证精准召回与 Token 预算控制
	inj, err := store.Inject(ctx, Query{
		Stage:        "S12",
		Domain:       "Medical Imaging",
		HardwareTier: "apple-mps",
		TopK:         3,
		MaxTokens:    800,
	})
	if err != nil {
		t.Fatalf("Inject failed: %v", err)
	}
	if len(inj.Lessons) != 1 || inj.TokensEst > 800 {
		t.Fatalf("unexpected injection result: %+v", inj)
	}
}
