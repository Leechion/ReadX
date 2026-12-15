package autoresearch

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// ---- SQLite CRUD 封装 ----

func (e *LabEngine) insertProject(ctx context.Context, p LabProject) error {
	mJSON, _ := json.Marshal(p.MutablePaths)
	fJSON, _ := json.Marshal(p.FrozenPaths)
	sJSON, _ := json.Marshal(p.SeedDocKeys)
	rJSON, _ := json.Marshal(p.BotRoutes)
	hJSON, _ := json.Marshal(p.Hardware)
	iJSON, _ := json.Marshal(p.Intake)
	_, err := e.db.ExecContext(ctx, `
		INSERT INTO lab_projects (
			id, title, goal, domain, repo_path, mutable_paths_json, frozen_paths_json, frozen_sha256,
			seed_doc_keys_json, bot_routes_json, stage, status, budget_usd, spent_usd,
			gpu_budget_min, gpu_used_min, hardware_json, winner_branch_id, report_markdown,
			latex_project_id, canvas_board_id, error_message, created_at, updated_at, intake_json
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		p.ID, p.Title, p.Goal, p.Domain, p.RepoPath, string(mJSON), string(fJSON), p.FrozenSHA256,
		string(sJSON), string(rJSON), string(p.Stage), string(p.Status), p.BudgetUSD, p.SpentUSD,
		p.GPUBudgetMin, p.GPUUsedMin, string(hJSON), p.WinnerBranchID, p.ReportMarkdown,
		p.LatexProjectID, p.CanvasBoardID, p.ErrorMessage, p.CreatedAt, p.UpdatedAt, string(iJSON),
	)
	return err
}

func (e *LabEngine) updateProject(ctx context.Context, p LabProject) error {
	rJSON, _ := json.Marshal(p.BotRoutes)
	mJSON, _ := json.Marshal(p.MutablePaths)
	fJSON, _ := json.Marshal(p.FrozenPaths)
	sJSON, _ := json.Marshal(p.SeedDocKeys)
	iJSON, _ := json.Marshal(p.Intake)
	_, err := e.db.ExecContext(ctx, `
		UPDATE lab_projects SET
			title=?, repo_path=?, mutable_paths_json=?, frozen_paths_json=?, frozen_sha256=?,
			seed_doc_keys_json=?, bot_routes_json=?, intake_json=?, stage=?, status=?,
			budget_usd=?, spent_usd=?, gpu_budget_min=?, gpu_used_min=?, winner_branch_id=?,
			report_markdown=?, latex_project_id=?, canvas_board_id=?, error_message=?, updated_at=?
		WHERE id=?`,
		p.Title, p.RepoPath, string(mJSON), string(fJSON), p.FrozenSHA256,
		string(sJSON), string(rJSON), string(iJSON), string(p.Stage), string(p.Status),
		p.BudgetUSD, p.SpentUSD, p.GPUBudgetMin, p.GPUUsedMin, p.WinnerBranchID,
		p.ReportMarkdown, p.LatexProjectID, p.CanvasBoardID, p.ErrorMessage, p.UpdatedAt, p.ID,
	)
	return err
}

func (e *LabEngine) ListProjects(ctx context.Context) ([]LabProject, error) {
	rows, err := e.db.QueryContext(ctx, `
		SELECT id, title, goal, domain, repo_path, mutable_paths_json, frozen_paths_json, frozen_sha256,
			seed_doc_keys_json, bot_routes_json, stage, status, budget_usd, spent_usd,
			gpu_budget_min, gpu_used_min, hardware_json, winner_branch_id, report_markdown,
			latex_project_id, canvas_board_id, error_message, created_at, updated_at, intake_json
		FROM lab_projects ORDER BY updated_at DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []LabProject{}
	for rows.Next() {
		p, err := scanProject(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (e *LabEngine) GetProject(ctx context.Context, id string) (LabProject, error) {
	row := e.db.QueryRowContext(ctx, `
		SELECT id, title, goal, domain, repo_path, mutable_paths_json, frozen_paths_json, frozen_sha256,
			seed_doc_keys_json, bot_routes_json, stage, status, budget_usd, spent_usd,
			gpu_budget_min, gpu_used_min, hardware_json, winner_branch_id, report_markdown,
			latex_project_id, canvas_board_id, error_message, created_at, updated_at, intake_json
		FROM lab_projects WHERE id=?`, id)
	return scanProject(row)
}

func (e *LabEngine) DeleteProject(ctx context.Context, id string) error {
	e.cancelActive(id)
	res, err := e.db.ExecContext(ctx, `DELETE FROM lab_projects WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	if id != "" && !strings.ContainsAny(id, `/\`) {
		_ = os.RemoveAll(e.ProjectDir(id))
	}
	return nil
}

func (e *LabEngine) GetProjectDetail(ctx context.Context, id string) (ProjectDetail, error) {
	proj, err := e.GetProject(ctx, id)
	if err != nil {
		return ProjectDetail{}, err
	}
	branches, err := e.listBranches(ctx, id)
	if err != nil {
		return ProjectDetail{}, err
	}
	runs, err := ListProjectRuns(ctx, e.db, id)
	if err != nil {
		return ProjectDetail{}, err
	}
	msgs, err := e.bus.ListMessages(ctx, id)
	if err != nil {
		return ProjectDetail{}, err
	}
	var coordSnap *LabCoordinationSnapshot
	if e.coord != nil {
		coordSnap = e.coord.Snapshot(ctx, id)
	}
	return ProjectDetail{
		Project:       proj,
		Branches:      branches,
		Runs:          runs,
		Messages:      msgs,
		BotStatuses:   e.bus.SnapshotBotStatuses(id),
		StageMeta:     AllStages,
		Coordination:  coordSnap,
		LatexTable:    RenderLatexTable(proj, runs),
		MarkdownTable: RenderMarkdownTable(runs),
	}, nil
}

func (e *LabEngine) ResolveArtifactPath(projectID, relPath string) (string, error) {
	relPath = strings.TrimSpace(relPath)
	if relPath == "" || strings.Contains(relPath, "..") {
		return "", errors.New("非法产物路径")
	}
	root := filepath.Clean(e.ProjectDir(projectID))
	full := filepath.Clean(filepath.Join(root, filepath.FromSlash(relPath)))
	if !strings.HasPrefix(full, root+string(filepath.Separator)) {
		return "", errors.New("路径越界")
	}
	info, err := os.Stat(full)
	if err != nil || info.IsDir() {
		return "", os.ErrNotExist
	}
	return full, nil
}

func (e *LabEngine) insertBranch(ctx context.Context, b LabBranch) error {
	pJSON, _ := json.Marshal(b.Proposal)
	_, err := e.db.ExecContext(ctx, `
		INSERT INTO lab_branches (
			id, project_id, parent_branch_id, name, title, proposal_json, worktree_path, git_branch,
			status, debate_rounds, heal_rounds, token_used, gpu_minutes_used, budget_usd, spent_usd,
			critic_verdict, critic_notes, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		b.ID, b.ProjectID, b.ParentBranchID, b.Name, b.Title, string(pJSON), b.WorktreePath, b.GitBranch,
		string(b.Status), b.DebateRounds, b.HealRounds, b.TokenUsed, b.GPUMinutesUsed, b.BudgetUSD, b.SpentUSD,
		b.CriticVerdict, b.CriticNotes, b.CreatedAt, b.UpdatedAt,
	)
	return err
}

func (e *LabEngine) updateBranch(ctx context.Context, b LabBranch) error {
	pJSON, _ := json.Marshal(b.Proposal)
	_, err := e.db.ExecContext(ctx, `
		UPDATE lab_branches SET
			title=?, proposal_json=?, worktree_path=?, git_branch=?, status=?, debate_rounds=?, heal_rounds=?,
			token_used=?, gpu_minutes_used=?, budget_usd=?, spent_usd=?, critic_verdict=?, critic_notes=?, updated_at=?
		WHERE id=?`,
		b.Title, string(pJSON), b.WorktreePath, b.GitBranch, string(b.Status), b.DebateRounds, b.HealRounds,
		b.TokenUsed, b.GPUMinutesUsed, b.BudgetUSD, b.SpentUSD, b.CriticVerdict, b.CriticNotes, b.UpdatedAt, b.ID,
	)
	return err
}

func (e *LabEngine) listBranches(ctx context.Context, projectID string) ([]LabBranch, error) {
	rows, err := e.db.QueryContext(ctx, `
		SELECT id, project_id, parent_branch_id, name, title, proposal_json, worktree_path, git_branch,
			status, debate_rounds, heal_rounds, token_used, gpu_minutes_used, budget_usd, spent_usd,
			critic_verdict, critic_notes, created_at, updated_at
		FROM lab_branches WHERE project_id=? ORDER BY created_at ASC, rowid ASC`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []LabBranch{}
	for rows.Next() {
		b, err := scanBranch(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

func (e *LabEngine) getBranch(ctx context.Context, projectID, branchID string) (LabBranch, error) {
	row := e.db.QueryRowContext(ctx, `
		SELECT id, project_id, parent_branch_id, name, title, proposal_json, worktree_path, git_branch,
			status, debate_rounds, heal_rounds, token_used, gpu_minutes_used, budget_usd, spent_usd,
			critic_verdict, critic_notes, created_at, updated_at
		FROM lab_branches WHERE project_id=? AND id=?`, projectID, branchID)
	return scanBranch(row)
}

// uniqueBranchName 为同一课题下的新分支生成不重名的名称：冲突时追加 -2、-3… 后缀。
func (e *LabEngine) uniqueBranchName(ctx context.Context, projectID, desired string) string {
	base := strings.TrimSpace(desired)
	if base == "" {
		base = "exp"
	}
	existing, err := e.listBranches(ctx, projectID)
	if err != nil {
		return base
	}
	used := make(map[string]bool, len(existing))
	for _, b := range existing {
		used[b.Name] = true
	}
	if !used[base] {
		return base
	}
	for i := 2; ; i++ {
		cand := fmt.Sprintf("%s-%d", base, i)
		if !used[cand] {
			return cand
		}
	}
}

func (e *LabEngine) findMainBranch(ctx context.Context, projectID string) *LabBranch {
	branches, _ := e.listBranches(ctx, projectID)
	for i := range branches {
		if branches[i].Name == "main" {
			return &branches[i]
		}
	}
	return nil
}

func scanProject(s interface{ Scan(dest ...any) error }) (LabProject, error) {
	var p LabProject
	var mStr, fStr, sStr, rStr, hStr, stage, status, iStr string
	if err := s.Scan(
		&p.ID, &p.Title, &p.Goal, &p.Domain, &p.RepoPath, &mStr, &fStr, &p.FrozenSHA256,
		&sStr, &rStr, &stage, &status, &p.BudgetUSD, &p.SpentUSD,
		&p.GPUBudgetMin, &p.GPUUsedMin, &hStr, &p.WinnerBranchID, &p.ReportMarkdown,
		&p.LatexProjectID, &p.CanvasBoardID, &p.ErrorMessage, &p.CreatedAt, &p.UpdatedAt, &iStr,
	); err != nil {
		return LabProject{}, err
	}
	p.Stage = LabStage(stage)
	p.Status = ProjectStatus(status)
	_ = json.Unmarshal([]byte(mStr), &p.MutablePaths)
	_ = json.Unmarshal([]byte(fStr), &p.FrozenPaths)
	_ = json.Unmarshal([]byte(sStr), &p.SeedDocKeys)
	_ = json.Unmarshal([]byte(rStr), &p.BotRoutes)
	_ = json.Unmarshal([]byte(hStr), &p.Hardware)
	_ = json.Unmarshal([]byte(iStr), &p.Intake)
	// 历史课题（或用户自定义白名单）可能遗漏 train.py；读取时统一补齐，
	// 让已存在的课题恢复运行无需手工改库。
	p.MutablePaths, p.FrozenPaths = NormalizeZonePaths(p.MutablePaths, p.FrozenPaths)
	if p.Intake.Status == "" {
		// 兼容旧课题：统一进入新的立项访谈流程
		p.Intake = LabIntake{
			Status:          "questions",
			GoalPain:        p.Goal,
			RepoPath:        p.RepoPath,
			MutablePaths:    p.MutablePaths,
			FrozenPaths:     p.FrozenPaths,
			TargetStopStage: "report",
		}
		p.Stage = StageIntake
		p.Status = ProjectWaitingIntake
	}
	if p.Intake.TargetStopStage == "" {
		p.Intake.TargetStopStage = "report"
	}
	if p.SeedDocKeys == nil {
		p.SeedDocKeys = []string{}
	}
	if p.BotRoutes == nil {
		p.BotRoutes = DefaultBotRoutes()
	}
	return p, nil
}

func scanBranch(s interface{ Scan(dest ...any) error }) (LabBranch, error) {
	var b LabBranch
	var propStr, status string
	if err := s.Scan(
		&b.ID, &b.ProjectID, &b.ParentBranchID, &b.Name, &b.Title, &propStr, &b.WorktreePath, &b.GitBranch,
		&status, &b.DebateRounds, &b.HealRounds, &b.TokenUsed, &b.GPUMinutesUsed, &b.BudgetUSD, &b.SpentUSD,
		&b.CriticVerdict, &b.CriticNotes, &b.CreatedAt, &b.UpdatedAt,
	); err != nil {
		return LabBranch{}, err
	}
	b.Status = BranchStatus(status)
	_ = json.Unmarshal([]byte(propStr), &b.Proposal)
	return b, nil
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
