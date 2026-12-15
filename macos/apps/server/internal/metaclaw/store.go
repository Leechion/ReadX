// Package metaclaw 实现 ReadX-MetaClaw 跨任务科研经验沉淀引擎：
// 1. 将自愈修复 diff、REFINE/PIVOT 反思、Co-Pilot ALHF 人工修改、审稿意见提炼为结构化 Lesson + SKILL.md；
// 2. 采用 30 天指数衰减（half-life 30d）对历史经验动态加权；
// 3. 按 (domain, stage, hardware_tier) 精准召回 Top-K 并以 800 Token 上限注入阶段 Prompt。
package metaclaw

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const decayHalfLifeDays = 30.0

// Lesson 是沉淀在 SQLite 与磁盘 SKILL.md 中的单条科研经验。
type Lesson struct {
	ID           string   `json:"id"`
	SourceRunID  string   `json:"sourceRunId"`
	SourceKind   string   `json:"sourceKind"` // self_heal | refine | pivot | alhf_gate | review | manual
	Stage        string   `json:"stage"`
	Domain       string   `json:"domain"`
	HardwareTier string   `json:"hardwareTier"`
	Title        string   `json:"title"`
	Symptom      string   `json:"symptom"`
	Action       string   `json:"action"`
	Tags         []string `json:"tags"`
	Weight       float64  `json:"weight"`
	DecayedScore float64  `json:"decayedScore,omitempty"`
	HitCount     int      `json:"hitCount"`
	SkillPath    string   `json:"skillPath"`
	Enabled      bool     `json:"enabled"`
	CreatedAt    string   `json:"createdAt"`
	UpdatedAt    string   `json:"updatedAt"`
}

// Store 封装 SQLite 与磁盘 SKILL.md 的双写存储。
type Store struct {
	db        *sql.DB
	skillsDir string
}

func NewStore(db *sql.DB, dataRoot string) *Store {
	return &Store{
		db:        db,
		skillsDir: filepath.Join(dataRoot, "app", "autoresearch", "skills"),
	}
}

func (s *Store) SkillsDir() string { return s.skillsDir }

func newLessonID() string {
	buf := make([]byte, 8)
	_, _ = rand.Read(buf)
	return "skill-" + hex.EncodeToString(buf)
}

// EffectiveScore 计算带 30 天指数衰减与命中加成的综合分值。
func EffectiveScore(weight float64, hitCount int, updatedAt string, now time.Time) float64 {
	if weight <= 0 {
		weight = 1.0
	}
	ageDays := 0.0
	if ts, err := time.Parse(time.RFC3339, updatedAt); err == nil {
		ageDays = math.Max(0, now.Sub(ts).Hours()/24.0)
	}
	decay := math.Pow(0.5, ageDays/decayHalfLifeDays)
	boost := 1.0 + math.Log1p(float64(maxInt(0, hitCount)))*0.25
	return weight * decay * boost
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

// Save 写入或更新一条经验，并同步落盘 SKILL.md。
func (s *Store) Save(ctx context.Context, lesson Lesson) (Lesson, error) {
	now := time.Now().UTC().Format(time.RFC3339)
	if strings.TrimSpace(lesson.ID) == "" {
		lesson.ID = newLessonID()
	}
	if strings.TrimSpace(lesson.SourceKind) == "" {
		lesson.SourceKind = "manual"
	}
	if lesson.Weight <= 0 {
		lesson.Weight = 1.0
	}
	if lesson.Tags == nil {
		lesson.Tags = []string{}
	}
	if lesson.CreatedAt == "" {
		lesson.CreatedAt = now
	}
	lesson.UpdatedAt = now
	if lesson.Title == "" {
		lesson.Title = "未命名科研经验"
	}

	// 写入标准 SKILL.md 文件，便于人工审阅与导出。
	skillPath, err := s.writeSkillMarkdown(lesson)
	if err == nil {
		lesson.SkillPath = skillPath
	}

	tagsRaw, _ := json.Marshal(lesson.Tags)
	enabledInt := 0
	if lesson.Enabled {
		enabledInt = 1
	}
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO autoresearch_lessons (
			id, source_run_id, source_kind, stage, domain, hardware_tier,
			title, symptom, action, tags_json, weight, hit_count, skill_path,
			enabled, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			source_kind = excluded.source_kind,
			stage = excluded.stage,
			domain = excluded.domain,
			hardware_tier = excluded.hardware_tier,
			title = excluded.title,
			symptom = excluded.symptom,
			action = excluded.action,
			tags_json = excluded.tags_json,
			weight = excluded.weight,
			skill_path = excluded.skill_path,
			enabled = excluded.enabled,
			updated_at = excluded.updated_at
	`,
		lesson.ID, lesson.SourceRunID, lesson.SourceKind, lesson.Stage, lesson.Domain, lesson.HardwareTier,
		lesson.Title, lesson.Symptom, lesson.Action, string(tagsRaw), lesson.Weight, lesson.HitCount, lesson.SkillPath,
		enabledInt, lesson.CreatedAt, lesson.UpdatedAt,
	)
	if err != nil {
		return Lesson{}, fmt.Errorf("metaclaw: 保存经验失败: %w", err)
	}
	lesson.DecayedScore = EffectiveScore(lesson.Weight, lesson.HitCount, lesson.UpdatedAt, time.Now().UTC())
	return lesson, nil
}

func (s *Store) writeSkillMarkdown(lesson Lesson) (string, error) {
	if s.skillsDir == "" {
		return "", nil
	}
	dir := filepath.Join(s.skillsDir, lesson.ID)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	path := filepath.Join(dir, "SKILL.md")
	var b strings.Builder
	b.WriteString("---\n")
	fmt.Fprintf(&b, "id: %s\n", lesson.ID)
	fmt.Fprintf(&b, "title: %q\n", lesson.Title)
	fmt.Fprintf(&b, "source_kind: %s\n", lesson.SourceKind)
	if lesson.Stage != "" {
		fmt.Fprintf(&b, "stage: %s\n", lesson.Stage)
	}
	if lesson.Domain != "" {
		fmt.Fprintf(&b, "domain: %q\n", lesson.Domain)
	}
	if lesson.HardwareTier != "" {
		fmt.Fprintf(&b, "hardware_tier: %s\n", lesson.HardwareTier)
	}
	fmt.Fprintf(&b, "weight: %.2f\n", lesson.Weight)
	fmt.Fprintf(&b, "updated_at: %s\n", lesson.UpdatedAt)
	b.WriteString("---\n\n")
	fmt.Fprintf(&b, "# %s\n\n", lesson.Title)
	if strings.TrimSpace(lesson.Symptom) != "" {
		b.WriteString("## 触发情境 / 问题表征\n")
		b.WriteString(strings.TrimSpace(lesson.Symptom))
		b.WriteString("\n\n")
	}
	b.WriteString("## 可复用策略 / 避坑指南\n")
	b.WriteString(strings.TrimSpace(lesson.Action))
	b.WriteString("\n")
	if err := os.WriteFile(path, []byte(b.String()), 0o644); err != nil {
		return "", err
	}
	return path, nil
}

// List 列出经验库条目，并计算当前衰减分值。
func (s *Store) List(ctx context.Context, onlyEnabled bool) ([]Lesson, error) {
	query := `SELECT id, source_run_id, source_kind, stage, domain, hardware_tier,
		title, symptom, action, tags_json, weight, hit_count, skill_path, enabled, created_at, updated_at
		FROM autoresearch_lessons`
	if onlyEnabled {
		query += ` WHERE enabled = 1`
	}
	query += ` ORDER BY updated_at DESC`
	rows, err := s.db.QueryContext(ctx, query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	now := time.Now().UTC()
	out := []Lesson{}
	for rows.Next() {
		var item Lesson
		var tagsRaw string
		var enabledInt int
		if err := rows.Scan(
			&item.ID, &item.SourceRunID, &item.SourceKind, &item.Stage, &item.Domain, &item.HardwareTier,
			&item.Title, &item.Symptom, &item.Action, &tagsRaw, &item.Weight, &item.HitCount, &item.SkillPath,
			&enabledInt, &item.CreatedAt, &item.UpdatedAt,
		); err != nil {
			return nil, err
		}
		item.Enabled = enabledInt != 0
		if err := json.Unmarshal([]byte(tagsRaw), &item.Tags); err != nil || item.Tags == nil {
			item.Tags = []string{}
		}
		item.DecayedScore = EffectiveScore(item.Weight, item.HitCount, item.UpdatedAt, now)
		out = append(out, item)
	}
	sort.SliceStable(out, func(i, j int) bool {
		return out[i].DecayedScore > out[j].DecayedScore
	})
	return out, rows.Err()
}

// SetEnabled 启用或禁用某条经验。
func (s *Store) SetEnabled(ctx context.Context, id string, enabled bool) error {
	flag := 0
	if enabled {
		flag = 1
	}
	res, err := s.db.ExecContext(ctx,
		`UPDATE autoresearch_lessons SET enabled = ?, updated_at = ? WHERE id = ?`,
		flag, time.Now().UTC().Format(time.RFC3339), id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// Delete 删除一条经验及其 SKILL.md 目录。
func (s *Store) Delete(ctx context.Context, id string) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM autoresearch_lessons WHERE id = ?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	if s.skillsDir != "" && id != "" && !strings.ContainsAny(id, `/\`) {
		_ = os.RemoveAll(filepath.Join(s.skillsDir, id))
	}
	return nil
}

// IncrementHits 在经验被注入到阶段 Prompt 后增加命中计数。
func (s *Store) IncrementHits(ctx context.Context, ids []string) {
	if len(ids) == 0 {
		return
	}
	now := time.Now().UTC().Format(time.RFC3339)
	for _, id := range ids {
		_, _ = s.db.ExecContext(ctx,
			`UPDATE autoresearch_lessons SET hit_count = hit_count + 1, updated_at = ? WHERE id = ?`,
			now, id)
	}
}
