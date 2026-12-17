package researchbot

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

type Store struct {
	mu                  sync.RWMutex
	db                  *sql.DB
	dataRoot            string
	msgSeq              int64
	secretKey           []byte // researchbot_secrets 静态加密主密钥（独立文件，不进 reader.db）
	onBeforeDeleteGroup func(ctx context.Context, groupID string)
}

func NewStore(db *sql.DB, dataRoot string) (*Store, error) {
	s := &Store{db: db, dataRoot: dataRoot}
	var maxSeq sql.NullInt64
	_ = db.QueryRow(`SELECT MAX(seq) FROM researchbot_messages`).Scan(&maxSeq)
	if maxSeq.Valid {
		s.msgSeq = maxSeq.Int64
	}
	if err := s.ensureDefaultTeam(context.Background()); err != nil {
		return nil, err
	}
	key, err := loadOrCreateSecretKey(dataRoot)
	if err != nil {
		return nil, fmt.Errorf("加载 DS-Bot 密钥主密钥失败: %w", err)
	}
	s.secretKey = key
	if err := s.encryptLegacySecrets(context.Background()); err != nil {
		return nil, fmt.Errorf("迁移明文密钥失败: %w", err)
	}
	return s, nil
}

func defaultPrefs() TeamPrefs {
	return TeamPrefs{
		Appearance: AppearancePrefs{
			Theme:        "readx",
			Mode:         "system",
			Accent:       "",
			Layout:       "bubble",
			Density:      "standard",
			AvatarMotion: "normal",
			Effects:      "full",
			MessageWidth: 80,
			FontSize:     14,
			ShowThinking: true,
		},
		EnterToSend:        true,
		DefaultBotModel:    "",
		DefaultPermission:  "full",
		MemorySizeTeam:     4000,
		MemorySizeGroup:    12000,
		MemorySizeBot:      8000,
		BackgroundAfterSec: 5,
	}
}

func (s *Store) ensureDefaultTeam(ctx context.Context) error {
	var count int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(1) FROM researchbot_bots`).Scan(&count); err != nil {
		return err
	}
	if count > 0 {
		return nil
	}
	now := nowISO()
	chief := Bot{
		ID:               "chief",
		Name:             "Chief",
		Role:             "总管",
		Shape:            "whale",
		Color:            "deepseek",
		IsMain:           true,
		Effort:           "medium",
		PresenceStatus:   "online",
		Instructions:     "你是用户 Bot 团队的 Chief of Staff（总管）。你负责帮用户搭建并协调专职 Bot（如写手、程序员、文献研究员、审稿Critic等）和群聊，用 delegate_work 派发具体任务，也可以随时创建或调整 Bot 与群聊。",
		PermissionPreset: "full",
		Pinned:           true,
		PinOrder:         0,
		CurrentPartID:    "part_1",
		Parts:            []ChatPart{{ID: "part_1", Title: "初始会话", CreatedAt: now}},
		CreatedAt:        now,
		UpdatedAt:        now,
	}
	if err := s.SaveBot(ctx, chief); err != nil {
		return err
	}
	// Seed Chief's initial greeting just like DS-Bot team.zh.png
	greet := Message{
		ID:         newID("msg"),
		ChatKind:   ChatKindBot,
		ChatID:     chief.ID,
		PartID:     chief.CurrentPartID,
		SenderKind: "bot",
		SenderID:   chief.ID,
		SenderName: chief.Name,
		Content:    "你好！我是 **Chief**，从现在起负责管理你的 Bot 团队。有需要做决定、派活或加新 Bot 的事，直接找我就行。\n\n先问一句：你希望团队先帮你做什么？",
		Status:     "done",
		CreatedAt:  now,
	}
	return s.InsertMessage(ctx, &greet)
}

func marshalJSON(v any, fallback string) string {
	b, err := json.Marshal(v)
	if err != nil || string(b) == "null" {
		return fallback
	}
	return string(b)
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func NormalizePresenceStatus(s string) string {
	switch strings.TrimSpace(s) {
	case "focus", "dnd":
		return strings.TrimSpace(s)
	default:
		return "online"
	}
}

func (s *Store) ListBots(ctx context.Context) ([]Bot, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, name, role, shape, color, avatar_image, is_main, engine, model_ref, effort,
		       presence_status, instructions, permission_preset, work_dir, extra_dirs_json, skill_ids_json, private_mode,
		       section_id, pinned, pin_order, hidden, current_part_id, parts_json, created_at, updated_at
		FROM researchbot_bots
		ORDER BY is_main DESC, pinned DESC, pin_order ASC, created_at ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Bot, 0)
	for rows.Next() {
		var b Bot
		var isMain, priv, pinned, hidden int
		var extraJSON, skillIDsJSON, partsJSON string
		if err := rows.Scan(
			&b.ID, &b.Name, &b.Role, &b.Shape, &b.Color, &b.AvatarImage,
			&isMain, &b.Engine, &b.ModelRef, &b.Effort, &b.PresenceStatus, &b.Instructions,
			&b.PermissionPreset, &b.WorkDir, &extraJSON, &skillIDsJSON, &priv,
			&b.SectionID, &pinned, &b.PinOrder, &hidden, &b.CurrentPartID, &partsJSON,
			&b.CreatedAt, &b.UpdatedAt,
		); err != nil {
			return nil, err
		}
		b.PresenceStatus = NormalizePresenceStatus(b.PresenceStatus)
		b.IsMain = isMain == 1
		b.PrivateMode = priv == 1
		b.Pinned = pinned == 1
		b.Hidden = hidden == 1
		_ = json.Unmarshal([]byte(extraJSON), &b.ExtraDirs)
		_ = json.Unmarshal([]byte(skillIDsJSON), &b.SkillIDs)
		_ = json.Unmarshal([]byte(partsJSON), &b.Parts)
		if b.ExtraDirs == nil {
			b.ExtraDirs = []string{}
		}
		if b.SkillIDs == nil {
			b.SkillIDs = []string{}
		}
		if len(b.Parts) == 0 {
			b.Parts = []ChatPart{{ID: b.CurrentPartID, CreatedAt: b.CreatedAt}}
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

func (s *Store) GetBot(ctx context.Context, idOrName string) (*Bot, error) {
	bots, err := s.ListBots(ctx)
	if err != nil {
		return nil, err
	}
	needle := strings.TrimSpace(idOrName)
	for i := range bots {
		if bots[i].ID == needle || strings.EqualFold(bots[i].Name, needle) {
			return &bots[i], nil
		}
	}
	return nil, nil
}

func (s *Store) SaveBot(ctx context.Context, b Bot) error {
	now := nowISO()
	if b.CreatedAt == "" {
		b.CreatedAt = now
	}
	b.UpdatedAt = now
	if b.CurrentPartID == "" {
		b.CurrentPartID = "part_1"
	}
	if len(b.Parts) == 0 {
		b.Parts = []ChatPart{{ID: b.CurrentPartID, CreatedAt: b.CreatedAt}}
	}
	if norm := NormalizePermissionPreset(b.PermissionPreset); norm != "" {
		b.PermissionPreset = norm
	} else {
		b.PermissionPreset = "full"
	}
	if b.Effort == "" {
		b.Effort = "medium"
	}
	b.PresenceStatus = NormalizePresenceStatus(b.PresenceStatus)
	if b.Shape == "" {
		b.Shape = "gumdrop"
	}
	if b.Color == "" {
		b.Color = "blue"
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO researchbot_bots (
			id, name, role, shape, color, avatar_image, is_main, engine, model_ref, effort,
			presence_status, instructions, permission_preset, work_dir, extra_dirs_json, skill_ids_json, private_mode,
			section_id, pinned, pin_order, hidden, current_part_id, parts_json, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			name = excluded.name,
			role = excluded.role,
			shape = excluded.shape,
			color = excluded.color,
			avatar_image = excluded.avatar_image,
			is_main = excluded.is_main,
			engine = excluded.engine,
			model_ref = excluded.model_ref,
			effort = excluded.effort,
			presence_status = excluded.presence_status,
			instructions = excluded.instructions,
			permission_preset = excluded.permission_preset,
			work_dir = excluded.work_dir,
			extra_dirs_json = excluded.extra_dirs_json,
			skill_ids_json = excluded.skill_ids_json,
			private_mode = excluded.private_mode,
			section_id = excluded.section_id,
			pinned = excluded.pinned,
			pin_order = excluded.pin_order,
			hidden = excluded.hidden,
			current_part_id = excluded.current_part_id,
			parts_json = excluded.parts_json,
			updated_at = excluded.updated_at
	`,
		b.ID, b.Name, b.Role, b.Shape, b.Color, b.AvatarImage, boolToInt(b.IsMain),
		b.Engine, b.ModelRef, b.Effort, b.PresenceStatus, b.Instructions, b.PermissionPreset, b.WorkDir,
		marshalJSON(b.ExtraDirs, "[]"), marshalJSON(b.SkillIDs, "[]"), boolToInt(b.PrivateMode), b.SectionID,
		boolToInt(b.Pinned), b.PinOrder, boolToInt(b.Hidden), b.CurrentPartID,
		marshalJSON(b.Parts, "[]"), b.CreatedAt, b.UpdatedAt,
	)
	return err
}

func (s *Store) DeleteBot(ctx context.Context, botID string) error {
	bots, err := s.ListBots(ctx)
	if err != nil {
		return err
	}
	var target *Bot
	mainCount := 0
	for i := range bots {
		if bots[i].IsMain {
			mainCount++
		}
		if bots[i].ID == botID {
			target = &bots[i]
		}
	}
	if target == nil {
		return fmt.Errorf("未找到 Bot: %s", botID)
	}
	if target.IsMain && mainCount <= 1 {
		return errors.New("不能删除唯一的 Main Bot")
	}
	// Remove bot from groups
	groups, err := s.ListGroups(ctx)
	if err == nil {
		for _, g := range groups {
			changed := false
			nextMembers := make([]string, 0, len(g.Members))
			for _, m := range g.Members {
				if m == botID {
					changed = true
					continue
				}
				nextMembers = append(nextMembers, m)
			}
			if g.AdminBotID == botID {
				changed = true
				if len(nextMembers) > 0 {
					g.AdminBotID = nextMembers[0]
				} else {
					g.AdminBotID = ""
				}
			}
			if changed {
				g.Members = nextMembers
				_ = s.SaveGroup(ctx, g)
			}
		}
	}
	_, _ = s.db.ExecContext(ctx, `DELETE FROM researchbot_messages WHERE chat_kind = 'bot' AND (chat_id = ? OR chat_id LIKE ?)`, botID, "%::"+botID)
	_, err = s.db.ExecContext(ctx, `DELETE FROM researchbot_bots WHERE id = ?`, botID)
	return err
}

func (s *Store) ListGroups(ctx context.Context) ([]Group, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, name, named, notice, avatar_image, mode, admin_bot_id, members_json,
		       permission_preset, work_dir, extra_dirs_json, section_id, pinned, pin_order,
		       hidden, repo_path, frozen_paths_json, train_cmd, eval_cmd, goal_stage,
		       pipeline_stage, auto_pilot, pipeline_meta_json,
		       topic_goal, topic_locked, seed_papers_json, compute_node_id, assigned_gpu_ids,
		       compute_tier, path_mode, remote_repo_path, remote_data_mount, frozen_baseline_sha256,
		       goal_json, past_goals_json, todos_json, tasks_json, current_part_id,
		       parts_json, created_at, updated_at
		FROM researchbot_groups
		ORDER BY pinned DESC, pin_order ASC, created_at ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Group, 0)
	for rows.Next() {
		var g Group
		var named, pinned, hidden, topicLocked int
		var membersJSON, extraJSON, frozenJSON, metaJSON, seedPapersJSON, goalJSON, pastGoalsJSON, todosJSON, tasksJSON, partsJSON string
		if err := rows.Scan(
			&g.ID, &g.Name, &named, &g.Notice, &g.AvatarImage, &g.Mode, &g.AdminBotID,
			&membersJSON, &g.PermissionPreset, &g.WorkDir, &extraJSON, &g.SectionID,
			&pinned, &g.PinOrder, &hidden, &g.RepoPath, &frozenJSON, &g.TrainCmd, &g.EvalCmd, &g.GoalStage,
			&g.PipelineStage, &g.AutoPilot, &metaJSON,
			&g.TopicGoal, &topicLocked, &seedPapersJSON, &g.ComputeNodeID, &g.AssignedGPUIDs,
			&g.ComputeTier, &g.PathMode, &g.RemoteRepoPath, &g.RemoteDataMount, &g.FrozenBaselineSHA256,
			&goalJSON, &pastGoalsJSON, &todosJSON,
			&tasksJSON, &g.CurrentPartID, &partsJSON, &g.CreatedAt, &g.UpdatedAt,
		); err != nil {
			return nil, err
		}
		g.Named = named == 1
		g.Pinned = pinned == 1
		g.Hidden = hidden == 1
		g.TopicLocked = topicLocked == 1
		if g.ComputeNodeID == "" {
			g.ComputeNodeID = "local"
		}
		_ = json.Unmarshal([]byte(membersJSON), &g.Members)
		_ = json.Unmarshal([]byte(extraJSON), &g.ExtraDirs)
		_ = json.Unmarshal([]byte(frozenJSON), &g.FrozenPaths)
		_ = json.Unmarshal([]byte(seedPapersJSON), &g.SeedPapers)
		if metaJSON != "" && metaJSON != "{}" && metaJSON != "null" {
			var meta ResearchPipelineMeta
			if json.Unmarshal([]byte(metaJSON), &meta) == nil {
				g.PipelineMeta = &meta
			}
		}
		if g.AutoPilot == "" {
			g.AutoPilot = "full_auto"
		}
		if goalJSON != "" && goalJSON != "null" {
			var goal Goal
			if json.Unmarshal([]byte(goalJSON), &goal) == nil && goal.ID != "" {
				g.Goal = &goal
			}
		}
		_ = json.Unmarshal([]byte(pastGoalsJSON), &g.PastGoals)
		_ = json.Unmarshal([]byte(todosJSON), &g.Todos)
		_ = json.Unmarshal([]byte(tasksJSON), &g.Tasks)
		_ = json.Unmarshal([]byte(partsJSON), &g.Parts)
		if g.Members == nil {
			g.Members = []string{}
		}
		if g.FrozenPaths == nil {
			g.FrozenPaths = []string{}
		}
		if g.Todos == nil {
			g.Todos = []GroupTodo{}
		}
		if g.Tasks == nil {
			g.Tasks = []GroupTask{}
		}
		if len(g.Parts) == 0 {
			g.Parts = []ChatPart{{ID: g.CurrentPartID, CreatedAt: g.CreatedAt}}
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

func (s *Store) GetGroup(ctx context.Context, idOrName string) (*Group, error) {
	groups, err := s.ListGroups(ctx)
	if err != nil {
		return nil, err
	}
	needle := strings.TrimSpace(idOrName)
	for i := range groups {
		if groups[i].ID == needle || strings.EqualFold(groups[i].Name, needle) {
			return &groups[i], nil
		}
	}
	return nil, nil
}

func (s *Store) SaveGroup(ctx context.Context, g Group) error {
	now := nowISO()
	if g.CreatedAt == "" {
		g.CreatedAt = now
	}
	g.UpdatedAt = now
	if g.Mode != "everyone" {
		g.Mode = "admin"
	}
	if g.CurrentPartID == "" {
		g.CurrentPartID = "part_1"
	}
	if len(g.Parts) == 0 {
		g.Parts = []ChatPart{{ID: g.CurrentPartID, CreatedAt: g.CreatedAt}}
	}
	if norm := NormalizePermissionPreset(g.PermissionPreset); norm != "" {
		g.PermissionPreset = norm
	} else {
		g.PermissionPreset = "full"
	}
	goalJSON := "null"
	if g.Goal != nil {
		goalJSON = marshalJSON(g.Goal, "null")
	}
	metaJSON := "{}"
	if g.PipelineMeta != nil {
		metaJSON = marshalJSON(g.PipelineMeta, "{}")
	}
	if g.AutoPilot != "milestone_gate" {
		g.AutoPilot = "full_auto"
	}
	if g.PipelineStage == "" && g.IsResearchGroup() {
		g.PipelineStage = "topic_scoping"
	}
	if g.ComputeNodeID == "" {
		g.ComputeNodeID = "local"
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO researchbot_groups (
			id, name, named, notice, avatar_image, mode, admin_bot_id, members_json,
			permission_preset, work_dir, extra_dirs_json, section_id, pinned, pin_order,
			hidden, repo_path, frozen_paths_json, train_cmd, eval_cmd, goal_stage,
			pipeline_stage, auto_pilot, pipeline_meta_json,
			topic_goal, topic_locked, seed_papers_json, compute_node_id, assigned_gpu_ids,
			compute_tier, path_mode, remote_repo_path, remote_data_mount, frozen_baseline_sha256,
			goal_json, past_goals_json, todos_json, tasks_json, current_part_id,
			parts_json, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			name = excluded.name,
			named = excluded.named,
			notice = excluded.notice,
			avatar_image = excluded.avatar_image,
			mode = excluded.mode,
			admin_bot_id = excluded.admin_bot_id,
			members_json = excluded.members_json,
			permission_preset = excluded.permission_preset,
			work_dir = excluded.work_dir,
			extra_dirs_json = excluded.extra_dirs_json,
			section_id = excluded.section_id,
			pinned = excluded.pinned,
			pin_order = excluded.pin_order,
			hidden = excluded.hidden,
			repo_path = excluded.repo_path,
			frozen_paths_json = excluded.frozen_paths_json,
			train_cmd = excluded.train_cmd,
			eval_cmd = excluded.eval_cmd,
			goal_stage = excluded.goal_stage,
			pipeline_stage = excluded.pipeline_stage,
			auto_pilot = excluded.auto_pilot,
			pipeline_meta_json = excluded.pipeline_meta_json,
			topic_goal = excluded.topic_goal,
			topic_locked = excluded.topic_locked,
			seed_papers_json = excluded.seed_papers_json,
			compute_node_id = excluded.compute_node_id,
			assigned_gpu_ids = excluded.assigned_gpu_ids,
			compute_tier = excluded.compute_tier,
			path_mode = excluded.path_mode,
			remote_repo_path = excluded.remote_repo_path,
			remote_data_mount = excluded.remote_data_mount,
			frozen_baseline_sha256 = excluded.frozen_baseline_sha256,
			goal_json = excluded.goal_json,
			past_goals_json = excluded.past_goals_json,
			todos_json = excluded.todos_json,
			tasks_json = excluded.tasks_json,
			current_part_id = excluded.current_part_id,
			parts_json = excluded.parts_json,
			updated_at = excluded.updated_at
	`,
		g.ID, g.Name, boolToInt(g.Named), g.Notice, g.AvatarImage, g.Mode, g.AdminBotID,
		marshalJSON(g.Members, "[]"), g.PermissionPreset, g.WorkDir, marshalJSON(g.ExtraDirs, "[]"),
		g.SectionID, boolToInt(g.Pinned), g.PinOrder, boolToInt(g.Hidden),
		strings.TrimSpace(g.RepoPath), marshalJSON(g.FrozenPaths, "[]"), strings.TrimSpace(g.TrainCmd), strings.TrimSpace(g.EvalCmd), strings.TrimSpace(g.GoalStage),
		strings.TrimSpace(g.PipelineStage), g.AutoPilot, metaJSON,
		strings.TrimSpace(g.TopicGoal), boolToInt(g.TopicLocked), marshalJSON(g.SeedPapers, "[]"),
		strings.TrimSpace(g.ComputeNodeID), strings.TrimSpace(g.AssignedGPUIDs), strings.TrimSpace(g.ComputeTier),
		strings.TrimSpace(g.PathMode), strings.TrimSpace(g.RemoteRepoPath), strings.TrimSpace(g.RemoteDataMount), strings.TrimSpace(g.FrozenBaselineSHA256),
		goalJSON, marshalJSON(g.PastGoals, "[]"), marshalJSON(g.Todos, "[]"), marshalJSON(g.Tasks, "[]"),
		g.CurrentPartID, marshalJSON(g.Parts, "[]"), g.CreatedAt, g.UpdatedAt,
	)
	return err
}

func (s *Store) InsertExperimentRun(ctx context.Context, r ExperimentRun) error {
	if r.ID == "" {
		r.ID = newID("run")
	}
	if r.CreatedAt == "" {
		r.CreatedAt = nowISO()
	}
	if r.RoleTag == "" {
		r.RoleTag = "proposed"
	}
	if r.ReviewStatus == "" {
		r.ReviewStatus = "pending"
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO researchbot_experiment_runs (
			id, group_id, branch, role_tag, commit_sha, command, final_command, work_dir,
			hardware_label, exit_code, success, oom_downgrades, runtime_sec,
			frozen_intact, frozen_sha256, metrics_json, artifacts_json,
			stdout_tail, stderr_tail, review_status, review_note, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`,
		r.ID, r.GroupID, r.Branch, r.RoleTag, r.CommitSHA, r.Command, r.FinalCommand, r.WorkDir,
		r.HardwareLabel, r.ExitCode, boolToInt(r.Success), r.OOMDowngrades, r.RuntimeSec,
		boolToInt(r.FrozenIntact), r.FrozenSHA256, marshalJSON(r.Metrics, "{}"), marshalJSON(r.Artifacts, "[]"),
		r.StdoutTail, r.StderrTail, r.ReviewStatus, r.ReviewNote, r.CreatedAt,
	)
	return err
}

func (s *Store) ListExperimentRuns(ctx context.Context, groupID string) ([]ExperimentRun, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, group_id, branch, role_tag, commit_sha, command, final_command, work_dir,
		       hardware_label, exit_code, success, oom_downgrades, runtime_sec,
		       frozen_intact, frozen_sha256, metrics_json, artifacts_json,
		       stdout_tail, stderr_tail, review_status, review_note, created_at
		FROM researchbot_experiment_runs
		WHERE group_id = ?
		ORDER BY created_at DESC
	`, groupID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]ExperimentRun, 0)
	for rows.Next() {
		var r ExperimentRun
		var succ, intact int
		var metricsJSON, artsJSON string
		if err := rows.Scan(
			&r.ID, &r.GroupID, &r.Branch, &r.RoleTag, &r.CommitSHA, &r.Command, &r.FinalCommand, &r.WorkDir,
			&r.HardwareLabel, &r.ExitCode, &succ, &r.OOMDowngrades, &r.RuntimeSec,
			&intact, &r.FrozenSHA256, &metricsJSON, &artsJSON,
			&r.StdoutTail, &r.StderrTail, &r.ReviewStatus, &r.ReviewNote, &r.CreatedAt,
		); err != nil {
			return nil, err
		}
		r.Success = succ == 1
		r.FrozenIntact = intact == 1
		r.Metrics = map[string]float64{}
		_ = json.Unmarshal([]byte(metricsJSON), &r.Metrics)
		r.Artifacts = []string{}
		_ = json.Unmarshal([]byte(artsJSON), &r.Artifacts)
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) UpdateExperimentRunReview(ctx context.Context, groupID, branch, status, note string) error {
	if status != "approved" && status != "vetoed" && status != "pending" {
		status = "vetoed"
	}
	_, err := s.db.ExecContext(ctx, `
		UPDATE researchbot_experiment_runs
		SET review_status = ?, review_note = ?
		WHERE group_id = ? AND (branch = ? OR id = ?)
	`, status, strings.TrimSpace(note), groupID, strings.TrimSpace(branch), strings.TrimSpace(branch))
	return err
}

func (s *Store) UpsertVerifiedCitation(ctx context.Context, c VerifiedCitation) error {
	if c.ID == "" {
		c.ID = newID("cit")
	}
	if c.CreatedAt == "" {
		c.CreatedAt = nowISO()
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO researchbot_verified_citations (
			id, group_id, cite_key, doc_key, title, authors, year, venue, doi, arxiv_id, bibtex, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(group_id, cite_key) DO UPDATE SET
			doc_key = excluded.doc_key,
			title = excluded.title,
			authors = excluded.authors,
			year = excluded.year,
			venue = excluded.venue,
			doi = excluded.doi,
			arxiv_id = excluded.arxiv_id,
			bibtex = excluded.bibtex
	`, c.ID, c.GroupID, strings.TrimSpace(c.CiteKey), strings.TrimSpace(c.DocKey), strings.TrimSpace(c.Title),
		strings.TrimSpace(c.Authors), c.Year, strings.TrimSpace(c.Venue), strings.TrimSpace(c.DOI),
		strings.TrimSpace(c.ArxivID), strings.TrimSpace(c.BibTeX), c.CreatedAt)
	return err
}

func (s *Store) ListVerifiedCitations(ctx context.Context, groupID string) ([]VerifiedCitation, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, group_id, cite_key, doc_key, title, authors, year, venue, doi, arxiv_id, bibtex, created_at
		FROM researchbot_verified_citations
		WHERE group_id = ?
		ORDER BY created_at ASC
	`, groupID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]VerifiedCitation, 0)
	for rows.Next() {
		var c VerifiedCitation
		if err := rows.Scan(&c.ID, &c.GroupID, &c.CiteKey, &c.DocKey, &c.Title, &c.Authors, &c.Year, &c.Venue, &c.DOI, &c.ArxivID, &c.BibTeX, &c.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// ListChatPreviews returns the latest message summary keyed by "bot:<id>" / "group:<id>"
// in a single query so the frontend roster avoids N+1 message fetches on mount.
func (s *Store) ListChatPreviews(ctx context.Context) map[string]string {
	out := map[string]string{}
	rows, err := s.db.QueryContext(ctx, `
		SELECT m.chat_kind, m.chat_id, m.content
		FROM researchbot_messages m
		INNER JOIN (
			SELECT chat_kind, chat_id, MAX(seq) AS max_seq
			FROM researchbot_messages
			WHERE chat_kind IN ('bot', 'group') AND TRIM(content) != ''
			GROUP BY chat_kind, chat_id
		) latest
		ON m.chat_kind = latest.chat_kind AND m.chat_id = latest.chat_id AND m.seq = latest.max_seq
	`)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var ck, cid, content string
		if rows.Scan(&ck, &cid, &content) != nil {
			continue
		}
		text := strings.Join(strings.Fields(strings.TrimSpace(content)), " ")
		runes := []rune(text)
		if len(runes) > 80 {
			text = string(runes[:80]) + "…"
		}
		out[ck+":"+cid] = text
	}
	return out
}

func (s *Store) DeleteGroup(ctx context.Context, groupID string) error {
	if s.onBeforeDeleteGroup != nil {
		s.onBeforeDeleteGroup(ctx, groupID)
	}
	_, _ = s.db.ExecContext(ctx, `DELETE FROM researchbot_messages WHERE chat_kind = 'work' AND work_id IN (SELECT work_id FROM researchbot_works WHERE room_id = ?)`, groupID)
	_, _ = s.db.ExecContext(ctx, `DELETE FROM researchbot_messages WHERE chat_kind = 'group' AND chat_id = ?`, groupID)
	_, _ = s.db.ExecContext(ctx, `DELETE FROM researchbot_messages WHERE chat_kind = 'bot' AND chat_id LIKE ?`, groupID+"::%")
	_, _ = s.db.ExecContext(ctx, `DELETE FROM researchbot_experiment_runs WHERE group_id = ?`, groupID)
	_, _ = s.db.ExecContext(ctx, `DELETE FROM researchbot_verified_citations WHERE group_id = ?`, groupID)
	_, _ = s.db.ExecContext(ctx, `DELETE FROM researchbot_waits WHERE room_id = ?`, groupID)
	_, _ = s.db.ExecContext(ctx, `DELETE FROM researchbot_calls WHERE room_id = ?`, groupID)
	_, _ = s.db.ExecContext(ctx, `DELETE FROM researchbot_works WHERE room_id = ?`, groupID)
	_, _ = s.db.ExecContext(ctx, `DELETE FROM researchbot_inbox WHERE room_id = ?`, groupID)
	_, _ = s.db.ExecContext(ctx, `DELETE FROM researchbot_memories WHERE scope = 'group' AND owner_id = ?`, groupID)
	_, _ = s.db.ExecContext(ctx, `DELETE FROM researchbot_memory_snapshots WHERE scope = 'group' AND owner_id = ?`, groupID)
	_, _ = s.db.ExecContext(ctx, `DELETE FROM researchbot_schedules WHERE target_kind = 'group' AND target_id = ?`, groupID)
	_, err := s.db.ExecContext(ctx, `DELETE FROM researchbot_groups WHERE id = ?`, groupID)
	return err
}

func (s *Store) ListSections(ctx context.Context) ([]Section, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, name, color, collapsed, sort_order, created_at FROM researchbot_sections ORDER BY sort_order ASC, created_at ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Section, 0)
	for rows.Next() {
		var sec Section
		var collapsed int
		if err := rows.Scan(&sec.ID, &sec.Name, &sec.Color, &collapsed, &sec.SortOrder, &sec.CreatedAt); err != nil {
			return nil, err
		}
		sec.Collapsed = collapsed == 1
		out = append(out, sec)
	}
	return out, rows.Err()
}

func (s *Store) SaveSection(ctx context.Context, sec Section) error {
	if sec.ID == "" {
		sec.ID = newID("sec")
	}
	if sec.CreatedAt == "" {
		sec.CreatedAt = nowISO()
	}
	if sec.Color == "" {
		sec.Color = "gray"
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO researchbot_sections (id, name, color, collapsed, sort_order, created_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			name = excluded.name,
			color = excluded.color,
			collapsed = excluded.collapsed,
			sort_order = excluded.sort_order
	`, sec.ID, sec.Name, sec.Color, boolToInt(sec.Collapsed), sec.SortOrder, sec.CreatedAt)
	return err
}

func (s *Store) DeleteSection(ctx context.Context, secID string) error {
	_, _ = s.db.ExecContext(ctx, `UPDATE researchbot_bots SET section_id = '' WHERE section_id = ?`, secID)
	_, _ = s.db.ExecContext(ctx, `UPDATE researchbot_groups SET section_id = '' WHERE section_id = ?`, secID)
	_, err := s.db.ExecContext(ctx, `DELETE FROM researchbot_sections WHERE id = ?`, secID)
	return err
}

func (s *Store) InsertMessage(ctx context.Context, m *Message) error {
	s.mu.Lock()
	s.msgSeq++
	m.Seq = s.msgSeq
	s.mu.Unlock()
	if m.ID == "" {
		m.ID = newID("msg")
	}
	if m.CreatedAt == "" {
		m.CreatedAt = nowISO()
	}
	if m.Status == "" {
		m.Status = "done"
	}
	if m.PartID == "" {
		m.PartID = "part_1"
	}
	usageJSON := "null"
	if m.Usage != nil {
		usageJSON = marshalJSON(m.Usage, "null")
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO researchbot_messages (
			id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name,
			recipient_id, work_id, reply_to_msg_id, thinking, content, tool_calls_json,
			widgets_json, attachments_json, reactions_json, usage_json, status, duration_ms, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`,
		m.ID, m.Seq, string(m.ChatKind), m.ChatID, m.PartID, m.SenderKind, m.SenderID,
		m.SenderName, m.RecipientID, m.WorkID, m.ReplyToMsgID, m.Thinking, m.Content,
		marshalJSON(m.ToolCalls, "[]"), marshalJSON(m.Widgets, "[]"),
		marshalJSON(m.Attachments, "[]"), marshalJSON(m.Reactions, "[]"),
		usageJSON, m.Status, m.DurationMs, m.CreatedAt,
	)
	return err
}

func (s *Store) UpdateMessage(ctx context.Context, m *Message) error {
	usageJSON := "null"
	if m.Usage != nil {
		usageJSON = marshalJSON(m.Usage, "null")
	}
	_, err := s.db.ExecContext(ctx, `
		UPDATE researchbot_messages
		SET thinking = ?, content = ?, tool_calls_json = ?, widgets_json = ?,
		    reactions_json = ?, usage_json = ?, status = ?, duration_ms = ?
		WHERE id = ?
	`,
		m.Thinking, m.Content, marshalJSON(m.ToolCalls, "[]"), marshalJSON(m.Widgets, "[]"),
		marshalJSON(m.Reactions, "[]"), usageJSON, m.Status, m.DurationMs, m.ID,
	)
	return err
}

func scanMessageRow(rows *sql.Rows) (Message, error) {
	var m Message
	var ck, tcJSON, wJSON, attJSON, reactJSON, usageJSON string
	if err := rows.Scan(
		&m.ID, &m.Seq, &ck, &m.ChatID, &m.PartID, &m.SenderKind, &m.SenderID,
		&m.SenderName, &m.RecipientID, &m.WorkID, &m.ReplyToMsgID, &m.Thinking,
		&m.Content, &tcJSON, &wJSON, &attJSON, &reactJSON, &usageJSON, &m.Status, &m.DurationMs, &m.CreatedAt,
	); err != nil {
		return m, err
	}
	m.ChatKind = ChatKind(ck)
	_ = json.Unmarshal([]byte(tcJSON), &m.ToolCalls)
	_ = json.Unmarshal([]byte(wJSON), &m.Widgets)
	_ = json.Unmarshal([]byte(attJSON), &m.Attachments)
	_ = json.Unmarshal([]byte(reactJSON), &m.Reactions)
	if usageJSON != "" && usageJSON != "null" {
		var u MessageUsage
		if json.Unmarshal([]byte(usageJSON), &u) == nil {
			m.Usage = &u
		}
	}
	return m, nil
}

func (s *Store) GetMessage(ctx context.Context, id string) (*Message, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name,
		       recipient_id, work_id, reply_to_msg_id, thinking, content, tool_calls_json,
		       widgets_json, attachments_json, reactions_json, usage_json, status, duration_ms, created_at
		FROM researchbot_messages WHERE id = ?
	`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	if !rows.Next() {
		return nil, nil
	}
	m, err := scanMessageRow(rows)
	if err != nil {
		return nil, err
	}
	return &m, nil
}

func (s *Store) ListMessages(ctx context.Context, chatKind ChatKind, chatID, partID string, limit int) ([]Message, error) {
	if limit <= 0 {
		limit = 200
	}
	var rows *sql.Rows
	var err error
	if partID != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name,
			       recipient_id, work_id, reply_to_msg_id, thinking, content, tool_calls_json,
			       widgets_json, attachments_json, reactions_json, usage_json, status, duration_ms, created_at
			FROM researchbot_messages
			WHERE chat_kind = ? AND chat_id = ? AND part_id = ?
			ORDER BY seq ASC, created_at ASC
			LIMIT ?
		`, string(chatKind), chatID, partID, limit)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name,
			       recipient_id, work_id, reply_to_msg_id, thinking, content, tool_calls_json,
			       widgets_json, attachments_json, reactions_json, usage_json, status, duration_ms, created_at
			FROM researchbot_messages
			WHERE chat_kind = ? AND chat_id = ?
			ORDER BY seq ASC, created_at ASC
			LIMIT ?
		`, string(chatKind), chatID, limit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Message, 0)
	for rows.Next() {
		m, err := scanMessageRow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func (s *Store) SearchMessages(ctx context.Context, query string, chatKind ChatKind, chatID string, limit int) ([]Message, error) {
	if limit <= 0 {
		limit = 40
	}
	like := "%" + strings.TrimSpace(query) + "%"
	var rows *sql.Rows
	var err error
	if chatID != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name,
			       recipient_id, work_id, reply_to_msg_id, thinking, content, tool_calls_json,
			       widgets_json, attachments_json, reactions_json, usage_json, status, duration_ms, created_at
			FROM researchbot_messages
			WHERE chat_kind = ? AND chat_id = ? AND content LIKE ?
			ORDER BY seq DESC
			LIMIT ?
		`, string(chatKind), chatID, like, limit)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name,
			       recipient_id, work_id, reply_to_msg_id, thinking, content, tool_calls_json,
			       widgets_json, attachments_json, reactions_json, usage_json, status, duration_ms, created_at
			FROM researchbot_messages
			WHERE content LIKE ?
			ORDER BY seq DESC
			LIMIT ?
		`, like, limit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Message, 0)
	for rows.Next() {
		m, err := scanMessageRow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func (s *Store) StartNewPart(ctx context.Context, chatKind ChatKind, chatID, title string) (ChatPart, error) {
	now := nowISO()
	part := ChatPart{
		ID:        fmt.Sprintf("part_%d", time.Now().UnixMilli()),
		Title:     title,
		CreatedAt: now,
	}
	if chatKind == ChatKindBot {
		_, realBotID := ParseScopedBotChatID(chatID)
		bot, err := s.GetBot(ctx, realBotID)
		if err != nil || bot == nil {
			return part, fmt.Errorf("未找到 Bot: %s", realBotID)
		}
		bot.Parts = append(bot.Parts, part)
		bot.CurrentPartID = part.ID
		return part, s.SaveBot(ctx, *bot)
	}
	if chatKind == ChatKindGroup {
		g, err := s.GetGroup(ctx, chatID)
		if err != nil || g == nil {
			return part, fmt.Errorf("未找到群聊: %s", chatID)
		}
		g.Parts = append(g.Parts, part)
		g.CurrentPartID = part.ID
		return part, s.SaveGroup(ctx, *g)
	}
	return part, nil
}

func (s *Store) GetPrefs(ctx context.Context) (TeamPrefs, error) {
	prefs := defaultPrefs()
	var val string
	err := s.db.QueryRowContext(ctx, `SELECT value_json FROM researchbot_prefs WHERE key = 'team_prefs'`).Scan(&val)
	if err == nil && val != "" {
		_ = json.Unmarshal([]byte(val), &prefs)
	}
	if prefs.Appearance.Theme == "" {
		prefs.Appearance.Theme = "readx"
	}
	if prefs.Appearance.Layout == "" {
		prefs.Appearance.Layout = "bubble"
	}
	if prefs.Appearance.MessageWidth < 50 || prefs.Appearance.MessageWidth > 100 {
		prefs.Appearance.MessageWidth = 80
	}
	if prefs.Appearance.FontSize < 12 || prefs.Appearance.FontSize > 20 {
		prefs.Appearance.FontSize = 14
	}
	if prefs.MemorySizeTeam <= 0 {
		prefs.MemorySizeTeam = 4000
	}
	if prefs.MemorySizeGroup <= 0 {
		prefs.MemorySizeGroup = 12000
	}
	if prefs.MemorySizeBot <= 0 {
		prefs.MemorySizeBot = 8000
	}
	return prefs, nil
}

func (s *Store) SavePrefs(ctx context.Context, prefs TeamPrefs) error {
	now := nowISO()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO researchbot_prefs (key, value_json, updated_at) VALUES ('team_prefs', ?, ?)
		ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
	`, marshalJSON(prefs, "{}"), now)
	return err
}

func maskSecret(v string) string {
	v = strings.TrimSpace(v)
	if v == "" {
		return ""
	}
	if len(v) <= 8 {
		return "****"
	}
	return v[:4] + "…" + v[len(v)-4:]
}

type ProviderRecord struct {
	Provider
	APIKey string `json:"-"`
}

func (s *Store) ListProviders(ctx context.Context) ([]ProviderRecord, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, name, kind, base_url, api_key, models_json, enabled, created_at, updated_at FROM researchbot_providers ORDER BY created_at ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]ProviderRecord, 0)
	for rows.Next() {
		var r ProviderRecord
		var modelsJSON string
		var enabled int
		if err := rows.Scan(&r.ID, &r.Name, &r.Kind, &r.BaseURL, &r.APIKey, &modelsJSON, &enabled, &r.CreatedAt, &r.UpdatedAt); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(modelsJSON), &r.Models)
		if r.Models == nil {
			r.Models = []ProviderModel{}
		}
		r.Enabled = enabled == 1
		r.HasKey = strings.TrimSpace(r.APIKey) != ""
		r.APIKeyMasked = maskSecret(r.APIKey)
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) SaveProvider(ctx context.Context, p Provider, rawAPIKey string) (ProviderRecord, error) {
	now := nowISO()
	if p.ID == "" {
		p.ID = newID("prv")
	}
	var existingKey string
	_ = s.db.QueryRowContext(ctx, `SELECT api_key FROM researchbot_providers WHERE id = ?`, p.ID).Scan(&existingKey)
	if strings.TrimSpace(rawAPIKey) == "" {
		rawAPIKey = existingKey
	}
	if p.CreatedAt == "" {
		p.CreatedAt = now
	}
	p.UpdatedAt = now
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO researchbot_providers (id, name, kind, base_url, api_key, models_json, enabled, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			name = excluded.name,
			kind = excluded.kind,
			base_url = excluded.base_url,
			api_key = excluded.api_key,
			models_json = excluded.models_json,
			enabled = excluded.enabled,
			updated_at = excluded.updated_at
	`, p.ID, p.Name, p.Kind, strings.TrimSpace(p.BaseURL), strings.TrimSpace(rawAPIKey), marshalJSON(p.Models, "[]"), boolToInt(p.Enabled), p.CreatedAt, p.UpdatedAt)
	p.HasKey = strings.TrimSpace(rawAPIKey) != ""
	p.APIKeyMasked = maskSecret(rawAPIKey)
	return ProviderRecord{Provider: p, APIKey: rawAPIKey}, err
}

func (s *Store) DeleteProvider(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM researchbot_providers WHERE id = ?`, id)
	return err
}

func (s *Store) memoryFilePath(scope, ownerID string) string {
	safeOwner := strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			return r
		}
		return '_'
	}, ownerID)
	if safeOwner == "" {
		safeOwner = "global"
	}
	return filepath.Join(s.dataRoot, "app", "researchbot", "memory", scope+"_"+safeOwner+".md")
}

func (s *Store) syncMemoryDisk(ctx context.Context, scope, ownerID string) {
	entries, err := s.ListMemories(ctx, scope, ownerID)
	if err != nil {
		return
	}
	var sb strings.Builder
	for _, e := range entries {
		if !e.Enabled {
			continue
		}
		sb.WriteString("- [")
		sb.WriteString(e.Kind)
		sb.WriteString("] ")
		sb.WriteString(e.Content)
		sb.WriteByte('\n')
	}
	p := s.memoryFilePath(scope, ownerID)
	_ = os.MkdirAll(filepath.Dir(p), 0o755)
	_ = os.WriteFile(p, []byte(sb.String()), 0o600)
}

func (s *Store) ListMemories(ctx context.Context, scope, ownerID string) ([]MemoryEntry, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, scope, owner_id, content, kind, enabled, created_at, updated_at
		FROM researchbot_memories
		WHERE scope = ? AND owner_id = ?
		ORDER BY created_at DESC
	`, scope, ownerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]MemoryEntry, 0)
	for rows.Next() {
		var m MemoryEntry
		var enabled int
		if err := rows.Scan(&m.ID, &m.Scope, &m.OwnerID, &m.Content, &m.Kind, &enabled, &m.CreatedAt, &m.UpdatedAt); err != nil {
			return nil, err
		}
		m.Enabled = enabled == 1
		out = append(out, m)
	}
	return out, rows.Err()
}

func (s *Store) AddMemory(ctx context.Context, scope, ownerID, content, kind string) (MemoryEntry, error) {
	now := nowISO()
	if kind == "" {
		kind = "note"
	}
	m := MemoryEntry{
		ID:        newID("mem"),
		Scope:     scope,
		OwnerID:   ownerID,
		Content:   strings.TrimSpace(content),
		Kind:      kind,
		Enabled:   true,
		CreatedAt: now,
		UpdatedAt: now,
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO researchbot_memories (id, scope, owner_id, content, kind, enabled, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, 1, ?, ?)
	`, m.ID, m.Scope, m.OwnerID, m.Content, m.Kind, m.CreatedAt, m.UpdatedAt)
	if err == nil {
		s.syncMemoryDisk(ctx, scope, ownerID)
	}
	return m, err
}

func (s *Store) SaveMemoryMarkdown(ctx context.Context, scope, ownerID, markdown string) error {
	// Snapshot previous entries first for restore
	existing, _ := s.ListMemories(ctx, scope, ownerID)
	var prev strings.Builder
	for _, e := range existing {
		if e.Enabled {
			prev.WriteString("- ")
			prev.WriteString(e.Content)
			prev.WriteByte('\n')
		}
	}
	if prev.Len() > 0 {
		_, _ = s.db.ExecContext(ctx, `INSERT INTO researchbot_memory_snapshots (id, scope, owner_id, markdown, note, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
			newID("msnap"), scope, ownerID, prev.String(), "自动快照", nowISO())
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM researchbot_memories WHERE scope = ? AND owner_id = ?`, scope, ownerID)
	if err != nil {
		return err
	}
	for _, line := range strings.Split(markdown, "\n") {
		clean := strings.TrimSpace(line)
		clean = strings.TrimPrefix(clean, "- ")
		clean = strings.TrimPrefix(clean, "* ")
		clean = strings.TrimSpace(clean)
		if clean == "" {
			continue
		}
		_, _ = s.AddMemory(ctx, scope, ownerID, clean, "note")
	}
	return nil
}

func (s *Store) ToggleOrDeleteMemory(ctx context.Context, id string, enabled *bool, del bool) error {
	var scope, ownerID string
	_ = s.db.QueryRowContext(ctx, `SELECT scope, owner_id FROM researchbot_memories WHERE id = ?`, id).Scan(&scope, &ownerID)
	var err error
	if del {
		_, err = s.db.ExecContext(ctx, `DELETE FROM researchbot_memories WHERE id = ?`, id)
	} else if enabled != nil {
		_, err = s.db.ExecContext(ctx, `UPDATE researchbot_memories SET enabled = ?, updated_at = ? WHERE id = ?`, boolToInt(*enabled), nowISO(), id)
	}
	if err == nil && scope != "" {
		s.syncMemoryDisk(ctx, scope, ownerID)
	}
	return err
}

func (s *Store) ListMemorySnapshots(ctx context.Context, scope, ownerID string) ([]MemorySnapshot, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, scope, owner_id, markdown, note, created_at
		FROM researchbot_memory_snapshots
		WHERE scope = ? AND owner_id = ?
		ORDER BY created_at DESC LIMIT 20
	`, scope, ownerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]MemorySnapshot, 0)
	for rows.Next() {
		var snap MemorySnapshot
		if err := rows.Scan(&snap.ID, &snap.Scope, &snap.OwnerID, &snap.Markdown, &snap.Note, &snap.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, snap)
	}
	return out, rows.Err()
}

func (s *Store) RestoreMemorySnapshot(ctx context.Context, snapshotID string) error {
	var scope, ownerID, markdown string
	if err := s.db.QueryRowContext(ctx, `SELECT scope, owner_id, markdown FROM researchbot_memory_snapshots WHERE id = ?`, snapshotID).Scan(&scope, &ownerID, &markdown); err != nil {
		return err
	}
	return s.SaveMemoryMarkdown(ctx, scope, ownerID, markdown)
}

func (s *Store) ListSchedules(ctx context.Context) ([]Schedule, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, target_kind, target_id, title, prompt, rrule, interval_sec,
		       next_run_at, last_run_at, last_status, active, created_at, updated_at
		FROM researchbot_schedules ORDER BY created_at DESC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Schedule, 0)
	for rows.Next() {
		var sc Schedule
		var active int
		if err := rows.Scan(&sc.ID, &sc.TargetKind, &sc.TargetID, &sc.Title, &sc.Prompt, &sc.RRule,
			&sc.IntervalSec, &sc.NextRunAt, &sc.LastRunAt, &sc.LastStatus, &active, &sc.CreatedAt, &sc.UpdatedAt); err != nil {
			return nil, err
		}
		sc.Active = active == 1
		out = append(out, sc)
	}
	return out, rows.Err()
}

func (s *Store) SaveSchedule(ctx context.Context, sc Schedule) (Schedule, error) {
	now := nowISO()
	if sc.ID == "" {
		sc.ID = newID("sch")
	}
	if sc.IntervalSec <= 0 {
		sc.IntervalSec = 3600
	}
	if sc.NextRunAt == "" {
		sc.NextRunAt = time.Now().UTC().Add(time.Duration(sc.IntervalSec) * time.Second).Format(time.RFC3339Nano)
	}
	if sc.CreatedAt == "" {
		sc.CreatedAt = now
	}
	sc.UpdatedAt = now
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO researchbot_schedules (
			id, target_kind, target_id, title, prompt, rrule, interval_sec,
			next_run_at, last_run_at, last_status, active, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			title = excluded.title,
			prompt = excluded.prompt,
			rrule = excluded.rrule,
			interval_sec = excluded.interval_sec,
			next_run_at = excluded.next_run_at,
			last_run_at = excluded.last_run_at,
			last_status = excluded.last_status,
			active = excluded.active,
			updated_at = excluded.updated_at
	`, sc.ID, sc.TargetKind, sc.TargetID, sc.Title, sc.Prompt, sc.RRule, sc.IntervalSec,
		sc.NextRunAt, sc.LastRunAt, sc.LastStatus, boolToInt(sc.Active), sc.CreatedAt, sc.UpdatedAt)
	return sc, err
}

func (s *Store) DeleteSchedule(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM researchbot_schedules WHERE id = ?`, id)
	return err
}

func (s *Store) ListSecrets(ctx context.Context) ([]SecretEntry, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT name, masked, delivery, created_at, updated_at FROM researchbot_secrets WHERE name NOT LIKE 'COMPUTE_NODE_%' ORDER BY name ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]SecretEntry, 0)
	for rows.Next() {
		var se SecretEntry
		if err := rows.Scan(&se.Name, &se.Masked, &se.Delivery, &se.CreatedAt, &se.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, se)
	}
	return out, rows.Err()
}

func (s *Store) SaveSecret(ctx context.Context, name, value, delivery string) error {
	now := nowISO()
	name = strings.ToUpper(strings.TrimSpace(name))
	if delivery != "file" {
		delivery = "env"
	}
	sealed, err := sealSecret(s.secretKey, name, value)
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO researchbot_secrets (name, masked, value, delivery, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(name) DO UPDATE SET
			masked = excluded.masked,
			value = excluded.value,
			delivery = excluded.delivery,
			updated_at = excluded.updated_at
	`, name, maskSecret(value), sealed, delivery, now, now)
	return err
}

func (s *Store) DeleteSecret(ctx context.Context, name string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM researchbot_secrets WHERE name = ?`, strings.ToUpper(strings.TrimSpace(name)))
	return err
}

func (s *Store) ResolveSecretEnv(ctx context.Context) []string {
	rows, err := s.db.QueryContext(ctx, `SELECT name, value FROM researchbot_secrets WHERE delivery = 'env'`)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var env []string
	for rows.Next() {
		var k, v string
		if rows.Scan(&k, &v) == nil && k != "" {
			plain, err := openSecret(s.secretKey, k, v)
			if err != nil {
				continue
			}
			v = plain
			env = append(env, "DSH_SECRET_"+k+"="+v)
			env = append(env, "READX_SECRET_"+k+"="+v)
		}
	}
	return env
}

func (s *Store) RecordUsage(ctx context.Context, botID, roomID, provider, model string, inputTok, cacheReadTok, outputTok, calls int) error {
	if calls <= 0 {
		calls = 1
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO researchbot_usage (id, bot_id, room_id, provider, model, input_tokens, cache_read_tokens, output_tokens, calls, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, newID("use"), botID, roomID, provider, model, inputTok, cacheReadTok, outputTok, calls, nowISO())
	return err
}

func (s *Store) GetUsageSummary(ctx context.Context, days int) (UsageSummary, error) {
	if days <= 0 {
		days = 7
	}
	bots, _ := s.ListBots(ctx)
	botNames := make(map[string]string, len(bots))
	for _, b := range bots {
		botNames[b.ID] = b.Name
	}

	out := UsageSummary{
		Days:  make([]UsageBucket, 0, days),
		ByBot: make([]BotUsageSummary, 0),
	}
	byDay := make(map[string]*UsageBucket)
	now := time.Now()
	for i := days - 1; i >= 0; i-- {
		d := now.AddDate(0, 0, -i).Format("2006-01-02")
		byDay[d] = &UsageBucket{Day: d}
	}
	byBot := make(map[string]*BotUsageSummary)

	cutoff := now.AddDate(0, 0, -days).UTC().Format(time.RFC3339)
	rows, err := s.db.QueryContext(ctx, `
		SELECT bot_id, input_tokens, cache_read_tokens, output_tokens, calls, created_at
		FROM researchbot_usage WHERE created_at >= ?
	`, cutoff)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var botID, createdAt string
		var inTok, crTok, outTok, calls int
		if err := rows.Scan(&botID, &inTok, &crTok, &outTok, &calls, &createdAt); err != nil {
			return out, err
		}
		out.TotalInputTokens += inTok
		out.TotalCacheReadTokens += crTok
		out.TotalOutputTokens += outTok
		out.TotalCalls += calls

		dayKey := createdAt
		if len(dayKey) >= 10 {
			dayKey = dayKey[:10]
		}
		if b, ok := byDay[dayKey]; ok {
			b.InputTokens += inTok
			b.CacheReadTokens += crTok
			b.OutputTokens += outTok
			b.Calls += calls
		}
		bs, ok := byBot[botID]
		if !ok {
			name := botNames[botID]
			if name == "" {
				name = botID
			}
			bs = &BotUsageSummary{BotID: botID, BotName: name}
			byBot[botID] = bs
		}
		bs.InputTokens += inTok
		bs.CacheReadTokens += crTok
		bs.OutputTokens += outTok
		bs.Calls += calls
	}

	if out.TotalInputTokens+out.TotalCacheReadTokens > 0 {
		out.CacheHitRate = (out.TotalCacheReadTokens * 100) / (out.TotalInputTokens + out.TotalCacheReadTokens)
	}
	dayKeys := make([]string, 0, len(byDay))
	for k := range byDay {
		dayKeys = append(dayKeys, k)
	}
	sort.Strings(dayKeys)
	for _, k := range dayKeys {
		out.Days = append(out.Days, *byDay[k])
	}
	for _, bs := range byBot {
		denom := bs.InputTokens + bs.CacheReadTokens
		if denom > 0 {
			bs.CacheHitRate = (bs.CacheReadTokens * 100) / denom
		}
		out.ByBot = append(out.ByBot, *bs)
	}
	sort.Slice(out.ByBot, func(i, j int) bool {
		ti := out.ByBot[i].InputTokens + out.ByBot[i].OutputTokens
		tj := out.ByBot[j].InputTokens + out.ByBot[j].OutputTokens
		return ti > tj
	})
	return out, nil
}
