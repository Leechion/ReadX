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

	"cbctv2/server/internal/acp"
)

// BotAction 用于在 Go 引擎层做物理权限硬拦截。
type BotAction string

const (
	ActionWriteCode   BotAction = "write_code"
	ActionRunGPU      BotAction = "run_gpu"
	ActionWriteLedger BotAction = "write_ledger"
	ActionVeto        BotAction = "veto"
	ActionCallLLM     BotAction = "call_llm"
)

var botPermissionMap = map[BotRole]BotPermissionSpec{
	RoleChief: {
		Role:           RoleChief,
		DisplayName:    "课题总管（Chief）",
		ShortName:      "总管 Chief",
		Badge:          "调度/战报",
		Summary:        "拆解目标、向子 Bot 派单、发起立项审批卡、合并胜出分支并输出科研战报",
		AllowedTools:   []string{"read_ledger", "dispatch_bot", "open_approval", "merge_branch", "export_report"},
		ForbiddenZone:  "禁止写业务代码、禁止直接跑 GPU",
		CanWriteCode:   false,
		CanRunGPU:      false,
		CanWriteLedger: false,
		CanVeto:        false,
		CanCallLLM:     true,
	},
	RoleScout: {
		Role:           RoleScout,
		DisplayName:    "文献侦察（Scout）",
		ShortName:      "侦察 Scout",
		Badge:          "书库/外网",
		Summary:        "检索 ReadX 本地书库与 OpenAlex/Crossref，输出带引用的结构化方法卡",
		AllowedTools:   []string{"search_library", "search_scholar", "emit_method_card"},
		ForbiddenZone:  "无代码目录写权限、无 GPU 权限",
		CanWriteCode:   false,
		CanRunGPU:      false,
		CanWriteLedger: false,
		CanVeto:        false,
		CanCallLLM:     true,
	},
	RoleArchitect: {
		Role:           RoleArchitect,
		DisplayName:    "方案架构（Architect）",
		ShortName:      "架构 Arch",
		Badge:          "假说/DAG",
		Summary:        "读取负结果避坑库，读写假说 DAG 树，起草含机理/模块/预期/副作用的提案",
		AllowedTools:   []string{"read_negative_results", "write_hypothesis_dag", "draft_proposal"},
		ForbiddenZone:  "无代码写权限、无 GPU 权限",
		CanWriteCode:   false,
		CanRunGPU:      false,
		CanWriteLedger: false,
		CanVeto:        false,
		CanCallLLM:     true,
	},
	RoleEngineer: {
		Role:           RoleEngineer,
		DisplayName:    "代码工程（Engineer）",
		ShortName:      "工程 Eng",
		Badge:          "唯一写码",
		Summary:        "仅可在分支 git worktree 的 Mutable Zone 改码，并运行本地确定性 Sanity Gate 自检",
		AllowedTools:   []string{"edit_mutable_zone", "run_sanity_gate", "acp_cli"},
		ForbiddenZone:  "Frozen Zone（评测脚本与数据划分）物理只读，运行前校验 SHA-256",
		CanWriteCode:   true,
		CanRunGPU:      false,
		CanWriteLedger: false,
		CanVeto:        false,
		CanCallLLM:     true,
	},
	RoleRunner: {
		Role:           RoleRunner,
		DisplayName:    "算力管家（Runner）",
		ShortName:      "管家 Runner",
		Badge:          "零 Token",
		Summary:        "管理多卡/MPS/SSH 队列、跑冻结评测脚本、OOM 自动降 batch、发散早停并直写 SQLite 账本",
		AllowedTools:   []string{"schedule_gpu", "run_frozen_eval", "oom_downgrade", "early_stop", "write_sqlite_ledger"},
		ForbiddenZone:  "无改码权限、禁止调用大模型（严格零 Token）",
		CanWriteCode:   false,
		CanRunGPU:      true,
		CanWriteLedger: true,
		CanVeto:        false,
		CanCallLLM:     false,
	},
	RoleCritic: {
		Role:           RoleCritic,
		DisplayName:    "对抗审稿（Critic）",
		ShortName:      "审稿 Critic",
		Badge:          "一票否决",
		Summary:        "只读代码 Diff、SQLite 原始指标与可视化对比图，排查数据泄露与画质退化，拥有一票否决权",
		AllowedTools:   []string{"read_diff", "read_ledger", "inspect_images", "cast_veto"},
		ForbiddenZone:  "无改码权限；默认校验与 Architect 使用不同模型家族",
		CanWriteCode:   false,
		CanRunGPU:      false,
		CanWriteLedger: false,
		CanVeto:        true,
		CanCallLLM:     true,
	},
}

func AllBotPermissions() []BotPermissionSpec {
	order := []BotRole{RoleChief, RoleScout, RoleArchitect, RoleEngineer, RoleRunner, RoleCritic}
	out := make([]BotPermissionSpec, 0, len(order))
	for _, r := range order {
		out = append(out, botPermissionMap[r])
	}
	return out
}

func BotPermission(role BotRole) BotPermissionSpec {
	if spec, ok := botPermissionMap[role]; ok {
		return spec
	}
	return botPermissionMap[RoleChief]
}

// AssertBotCan 在 Go 层硬编码拦截越权动作。
func AssertBotCan(role BotRole, action BotAction) error {
	spec, ok := botPermissionMap[role]
	if !ok {
		return fmt.Errorf("未知角色 %s，拒绝执行 %s", role, action)
	}
	switch action {
	case ActionWriteCode:
		if !spec.CanWriteCode {
			return fmt.Errorf("物理权限拦截：%s 禁止修改业务代码（%s）", spec.DisplayName, spec.ForbiddenZone)
		}
	case ActionRunGPU:
		if !spec.CanRunGPU {
			return fmt.Errorf("物理权限拦截：%s 禁止直接占用训练算力（%s）", spec.DisplayName, spec.ForbiddenZone)
		}
	case ActionWriteLedger:
		if !spec.CanWriteLedger {
			return fmt.Errorf("物理权限拦截：仅算力管家（Runner）可写入不可变实验账本，拒绝 %s 写入", spec.DisplayName)
		}
	case ActionVeto:
		if !spec.CanVeto {
			return fmt.Errorf("物理权限拦截：仅对抗审稿（Critic）拥有一票否决权")
		}
	case ActionCallLLM:
		if !spec.CanCallLLM {
			return fmt.Errorf("物理权限拦截：%s 为严格零 Token 守护进程，禁止调用大模型", spec.DisplayName)
		}
	}
	return nil
}

// DefaultBotRoutes 返回 6 个 Bot 的默认模型/CLI 路由配置。
func DefaultBotRoutes() map[string]BotRouteConfig {
	return map[string]BotRouteConfig{
		string(RoleChief):     {Role: RoleChief, Backend: "http-api", Provider: "default", Model: "", ModelFamily: "default"},
		string(RoleScout):     {Role: RoleScout, Backend: "http-api", Provider: "default", Model: "", ModelFamily: "default"},
		string(RoleArchitect): {Role: RoleArchitect, Backend: "http-api", Provider: "openai", Model: "", ModelFamily: "openai"},
		string(RoleEngineer):  {Role: RoleEngineer, Backend: "auto", Provider: "acp-cli", Model: "", ModelFamily: "local-cli"},
		string(RoleRunner):    {Role: RoleRunner, Backend: "none", Provider: "zero-token", Model: "zero-token", ModelFamily: "none"},
		string(RoleCritic):    {Role: RoleCritic, Backend: "http-api", Provider: "anthropic", Model: "", ModelFamily: "anthropic"},
	}
}

// InferModelFamily 从 provider / model / backend 推断模型家族，用于 Critic != Architect 跨家族校验。
func InferModelFamily(r BotRouteConfig) string {
	if f := strings.ToLower(strings.TrimSpace(r.ModelFamily)); f != "" && f != "default" {
		return f
	}
	probe := strings.ToLower(r.Provider + " " + r.Model + " " + r.Backend)
	switch {
	case strings.Contains(probe, "claude") || strings.Contains(probe, "anthropic"):
		return "anthropic"
	case strings.Contains(probe, "gpt") || strings.Contains(probe, "o1") || strings.Contains(probe, "o3") || strings.Contains(probe, "codex") || strings.Contains(probe, "openai"):
		return "openai"
	case strings.Contains(probe, "gemini") || strings.Contains(probe, "google"):
		return "google"
	case strings.Contains(probe, "deepseek"):
		return "deepseek"
	case strings.Contains(probe, "qwen"):
		return "qwen"
	case strings.Contains(probe, "glm") || strings.Contains(probe, "zhipu"):
		return "glm"
	case strings.Contains(probe, "kimi") || strings.Contains(probe, "moonshot"):
		return "kimi"
	default:
		return "default"
	}
}

// CheckCrossFamily 校验 Critic 与 Architect 是否绑定在不同模型家族，避免同源盲点。
func CheckCrossFamily(routes map[string]BotRouteConfig) (bool, string) {
	arch := routes[string(RoleArchitect)]
	crit := routes[string(RoleCritic)]
	famA := InferModelFamily(arch)
	famC := InferModelFamily(crit)
	if famA == "default" && famC == "default" {
		return false, "建议为方案架构（Architect）与对抗审稿（Critic）指定不同厂商的模型家族，降低同源盲点。"
	}
	if famA == famC {
		return false, fmt.Sprintf("当前方案架构（Architect）与对抗审稿（Critic）均为 %s 家族，建议为 Critic 切换其他厂商模型。", famA)
	}
	return true, ""
}

// ---- Bot 私域 MEMORY.md 与负结果避坑库 ----

type BotMemoryStore struct {
	db       *sql.DB
	dataRoot string
}

func NewBotMemoryStore(db *sql.DB, dataRoot string) *BotMemoryStore {
	return &BotMemoryStore{db: db, dataRoot: dataRoot}
}

func (s *BotMemoryStore) MemoryFilePath(role BotRole) string {
	return filepath.Join(s.dataRoot, "app", "autoresearch", "bots", string(role), "MEMORY.md")
}

func (s *BotMemoryStore) defaultMemoryTemplate(role BotRole) string {
	spec := BotPermission(role)
	return fmt.Sprintf("# %s 私域记忆\n\n- 职责：%s\n- 物理边界：%s\n\n## 沉淀经验\n", spec.DisplayName, spec.Summary, spec.ForbiddenZone)
}

// ReadMarkdown 读取某 Bot 独立的 MEMORY.md（若不存在则自动初始化）。
func (s *BotMemoryStore) ReadMarkdown(role BotRole) (string, string) {
	p := s.MemoryFilePath(role)
	raw, err := os.ReadFile(p)
	if err != nil {
		tmpl := s.defaultMemoryTemplate(role)
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		_ = os.WriteFile(p, []byte(tmpl), 0o644)
		return tmpl, p
	}
	return string(raw), p
}

// WriteMarkdown 保存某 Bot 的私域 MEMORY.md。
func (s *BotMemoryStore) WriteMarkdown(role BotRole, content string) (string, error) {
	p := s.MemoryFilePath(role)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return p, err
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		return p, err
	}
	return p, nil
}

// AppendLesson 同时写入 SQLite lab_bot_memories 并追加到对应 Bot 的 MEMORY.md。
func (s *BotMemoryStore) AppendLesson(ctx context.Context, entry BotMemoryEntry) (BotMemoryEntry, error) {
	if entry.ID == "" {
		entry.ID = newID("mem")
	}
	if entry.Kind == "" {
		entry.Kind = "memory"
	}
	now := nowISO()
	entry.CreatedAt = now
	entry.UpdatedAt = now
	entry.Enabled = true
	entry.MemoryMDPath = s.MemoryFilePath(entry.BotRole)

	_, err := s.db.ExecContext(ctx, `
		INSERT INTO lab_bot_memories (
			id, project_id, bot_role, branch_id, kind, title, content, memory_md_path, enabled, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
		entry.ID, entry.ProjectID, string(entry.BotRole), entry.BranchID, entry.Kind,
		entry.Title, entry.Content, entry.MemoryMDPath, entry.CreatedAt, entry.UpdatedAt,
	)
	if err != nil {
		return entry, err
	}

	md, _ := s.ReadMarkdown(entry.BotRole)
	line := fmt.Sprintf("\n- **[%s] %s**：%s\n", entry.Kind, entry.Title, entry.Content)
	_, _ = s.WriteMarkdown(entry.BotRole, strings.TrimRight(md, "\n")+line)
	return entry, nil
}

// ListByRole 读取指定 Bot 的记忆条目。
func (s *BotMemoryStore) ListByRole(ctx context.Context, role BotRole, limit int) ([]BotMemoryEntry, error) {
	if limit <= 0 {
		limit = 30
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, project_id, bot_role, branch_id, kind, title, content, memory_md_path, enabled, created_at, updated_at
		FROM lab_bot_memories WHERE bot_role=? ORDER BY updated_at DESC LIMIT ?`, string(role), limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanMemories(rows)
}

// ListNegativeResults 读取全局负结果避坑账本（供 Architect 立项前查阅，避免重复踩坑）。
func (s *BotMemoryStore) ListNegativeResults(ctx context.Context, limit int) ([]BotMemoryEntry, error) {
	if limit <= 0 {
		limit = 20
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, project_id, bot_role, branch_id, kind, title, content, memory_md_path, enabled, created_at, updated_at
		FROM lab_bot_memories WHERE kind IN ('negative_result', 'pitfall') AND enabled=1
		ORDER BY updated_at DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanMemories(rows)
}

// ListNegativeResultsAll 读取含已禁用条目在内的全部负结果/踩坑记录，供管理界面启用、禁用或删除。
func (s *BotMemoryStore) ListNegativeResultsAll(ctx context.Context, limit int) ([]BotMemoryEntry, error) {
	if limit <= 0 {
		limit = 50
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, project_id, bot_role, branch_id, kind, title, content, memory_md_path, enabled, created_at, updated_at
		FROM lab_bot_memories WHERE kind IN ('negative_result', 'pitfall')
		ORDER BY enabled DESC, updated_at DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanMemories(rows)
}

// SetMemoryEnabled 启用或禁用单条记忆/负结果记录。
func (s *BotMemoryStore) SetMemoryEnabled(ctx context.Context, id string, enabled bool) error {
	res, err := s.db.ExecContext(ctx, `UPDATE lab_bot_memories SET enabled=?, updated_at=? WHERE id=?`,
		boolToInt(enabled), nowISO(), id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// DeleteMemory 永久删除单条记忆/负结果记录。
func (s *BotMemoryStore) DeleteMemory(ctx context.Context, id string) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM lab_bot_memories WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

func (s *BotMemoryStore) GetBundle(ctx context.Context, role BotRole) BotMemoryBundle {
	md, p := s.ReadMarkdown(role)
	entries, _ := s.ListByRole(ctx, role, 30)
	negs, _ := s.ListNegativeResultsAll(ctx, 50)
	return BotMemoryBundle{
		Role:            role,
		MemoryMDPath:    p,
		Markdown:        md,
		Entries:         entries,
		NegativeResults: negs,
	}
}

func scanMemories(rows *sql.Rows) ([]BotMemoryEntry, error) {
	out := []BotMemoryEntry{}
	for rows.Next() {
		var m BotMemoryEntry
		var role string
		var enabled int
		if err := rows.Scan(
			&m.ID, &m.ProjectID, &role, &m.BranchID, &m.Kind, &m.Title, &m.Content,
			&m.MemoryMDPath, &enabled, &m.CreatedAt, &m.UpdatedAt,
		); err != nil {
			return nil, err
		}
		m.BotRole = BotRole(role)
		m.Enabled = enabled != 0
		out = append(out, m)
	}
	return out, rows.Err()
}

// ---- 全局 Bot 路由配置持久化（JSON 文件，轻量化零迁移） ----

func (e *LabEngine) botConfigFilePath() string {
	return filepath.Join(e.dataRoot, "app", "autoresearch", "bot_routes.json")
}

// loadBotRoutesRaw 读取持久化的 6-Bot 模型路由（保留敏感 APIKey 供服务端调用）。
// 按文件 mtime+size 做进程内缓存：模型调用不再每次同步读盘，手工编辑文件后自动失效。
func (e *LabEngine) loadBotRoutesRaw() map[string]BotRouteConfig {
	p := e.botConfigFilePath()
	info, statErr := os.Stat(p)
	e.routesMu.Lock()
	defer e.routesMu.Unlock()
	if statErr != nil {
		e.routesCache = nil
		return DefaultBotRoutes()
	}
	if e.routesCache != nil && e.routesModNano == info.ModTime().UnixNano() && e.routesSize == info.Size() {
		return cloneBotRoutes(e.routesCache)
	}
	routes, ok := parseBotRoutesFile(p)
	if ok {
		e.routesCache = routes
		e.routesModNano = info.ModTime().UnixNano()
		e.routesSize = info.Size()
	}
	return cloneBotRoutes(routes)
}

func (e *LabEngine) invalidateBotRoutesCache() {
	e.routesMu.Lock()
	e.routesCache = nil
	e.routesMu.Unlock()
}

func cloneBotRoutes(in map[string]BotRouteConfig) map[string]BotRouteConfig {
	out := make(map[string]BotRouteConfig, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

// parseBotRoutesFile 解析路由文件；ok=false 表示读取或解析失败（不写入缓存）。
func parseBotRoutesFile(p string) (map[string]BotRouteConfig, bool) {
	routes := DefaultBotRoutes()
	raw, err := os.ReadFile(p)
	if err != nil {
		return routes, false
	}
	var saved map[string]BotRouteConfig
	if json.Unmarshal(raw, &saved) == nil {
		for k, v := range saved {
			if k == string(RoleRunner) {
				v.Backend = "none"
				v.Provider = "zero-token"
				v.Model = "zero-token"
				v.ModelFamily = "none"
			}
			v.Role = BotRole(k)
			if v.ModelFamily == "" {
				v.ModelFamily = InferModelFamily(v)
			}
			routes[k] = v
		}
		return routes, true
	}
	return routes, false
}

func maskSecretKey(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if len(s) <= 8 {
		return "••••••••"
	}
	return s[:3] + "••••" + s[len(s)-4:]
}

func redactBotRoutes(routes map[string]BotRouteConfig) map[string]BotRouteConfig {
	out := make(map[string]BotRouteConfig, len(routes))
	for k, v := range routes {
		if strings.TrimSpace(v.APIKey) != "" {
			v.APIKeyMasked = maskSecretKey(v.APIKey)
			v.APIKey = ""
		}
		out[k] = v
	}
	return out
}

func (e *LabEngine) LoadBotRoutes() map[string]BotRouteConfig {
	return redactBotRoutes(e.loadBotRoutesRaw())
}

// legacyClearAPIKeySentinel 兼容旧调用方用魔法值清空密钥；新调用方请使用 clearApiKey 字段。
const legacyClearAPIKeySentinel = "__clear__"

// mergeBotRouteInputs 合并提交的路由：空 APIKey 沿用已保存密钥，clearApiKey（或旧魔法值）显式清空。
func mergeBotRouteInputs(existing, routes map[string]BotRouteConfig) map[string]BotRouteConfig {
	merged := DefaultBotRoutes()
	for k, v := range routes {
		if k == string(RoleRunner) {
			// Runner 物理锁死为零 Token
			continue
		}
		v.Role = BotRole(k)
		v.APIKeyMasked = ""
		key := strings.TrimSpace(v.APIKey)
		switch {
		case v.ClearAPIKey || key == legacyClearAPIKeySentinel:
			v.APIKey = ""
		case key == "":
			v.APIKey = ""
			if prev, ok := existing[k]; ok {
				v.APIKey = prev.APIKey
			}
		default:
			v.APIKey = key
		}
		v.ClearAPIKey = false
		if v.ModelFamily == "" {
			v.ModelFamily = InferModelFamily(v)
		}
		merged[k] = v
	}
	return merged
}

func (e *LabEngine) SaveBotRoutes(routes map[string]BotRouteConfig) (BotConfigState, error) {
	merged := mergeBotRouteInputs(e.loadBotRoutesRaw(), routes)
	p := e.botConfigFilePath()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return BotConfigState{}, err
	}
	b, _ := json.MarshalIndent(merged, "", "  ")
	writeErr := os.WriteFile(p, b, 0o600)
	e.invalidateBotRoutesCache()
	if writeErr != nil {
		return BotConfigState{}, writeErr
	}
	safe := redactBotRoutes(merged)
	ok, warn := CheckCrossFamily(safe)
	return BotConfigState{
		Routes:             safe,
		Permissions:        AllBotPermissions(),
		CrossFamilyOK:      ok,
		CrossFamilyWarning: warn,
	}, nil
}

func (e *LabEngine) GetBotConfigState() BotConfigState {
	routes := e.LoadBotRoutes()
	ok, warn := CheckCrossFamily(routes)
	return BotConfigState{
		Routes:             routes,
		Permissions:        AllBotPermissions(),
		CrossFamilyOK:      ok,
		CrossFamilyWarning: warn,
	}
}

// UpdateProjectBotRoutes 把全局 Bot 路由快照同步写入指定课题，使当前项目后续调用使用新配置。
func (e *LabEngine) UpdateProjectBotRoutes(ctx context.Context, projectID string, routes map[string]BotRouteConfig) error {
	proj, err := e.GetProject(ctx, projectID)
	if err != nil {
		return err
	}
	merged := mergeBotRouteInputs(e.loadBotRoutesRaw(), routes)
	proj.BotRoutes = redactBotRoutes(merged)
	proj.UpdatedAt = nowISO()
	if err := e.updateProject(ctx, proj); err != nil {
		return err
	}
	e.bus.Broadcast(LabEvent{Type: "project_status", ProjectID: projectID, Stage: proj.Stage, Payload: proj})
	return nil
}

// callBotLLM 按 Bot 路由配置调用 LLM 或 ACP CLI，并先做物理权限拦截与 ACP PermissionBridge 接入。
func (e *LabEngine) callBotLLM(ctx context.Context, role BotRole, routes map[string]BotRouteConfig, workDir, system, prompt string, temp float64) (string, int, error) {
	if err := AssertBotCan(role, ActionCallLLM); err != nil {
		return "", 0, err
	}
	if !e.allowNetwork && e.hooks.AIGenerator == nil {
		return "", 0, errors.New("offline fallback mode")
	}

	rawRoutes := e.loadBotRoutesRaw()
	route := routes[string(role)]
	if strings.TrimSpace(route.APIKey) == "" {
		if diskRoute, ok := rawRoutes[string(role)]; ok && strings.TrimSpace(diskRoute.APIKey) != "" {
			route.APIKey = diskRoute.APIKey
		}
	}

	var baseGen acp.TextGenerator
	var detail string
	if e.hooks.AIGenerator != nil {
		baseGen, detail = e.hooks.AIGenerator()
	}
	reg := acp.Discover(baseGen, detail)
	bridge := &acp.PermissionBridge{
		WorkspaceRoot: workDir,
		AllowNetwork:  e.allowNetwork,
	}

	// 修复 auto 路由优先级：在允许联网的真实运行时，当 Engineer 或明确偏好 acp-cli 时优先探测本机可用 CLI（受 PermissionBridge 保护）；
	// 离线/单测模式（!e.allowNetwork）跳过外部 CLI 子进程，确保走确定性注入生成器。
	preferCLI := e.allowNetwork && ((role == RoleEngineer && route.Backend != "http-api") || strings.EqualFold(route.Provider, "acp-cli"))
	if route.Backend == "auto" && preferCLI {
		if cli := reg.Resolve("auto", true); cli != nil && cli.ID() != "http-api" && cli.Info().Available {
			sess, err := cli.StartSession(ctx, acp.SessionConfig{
				WorkDir:     workDir,
				System:      system,
				Temperature: temp,
				Bridge:      bridge,
			})
			if err == nil {
				resp, pErr := sess.Prompt(ctx, acp.PromptRequest{System: system, Prompt: prompt, Temperature: temp})
				// 立即关闭：失败会回退到 http-api 等后续渠道，不能让 CLI 会话挂到函数返回
				_ = sess.Close()
				if pErr == nil && strings.TrimSpace(resp.Text) != "" {
					return strings.TrimSpace(resp.Text), resp.TokensEst, nil
				}
			}
		}
	}

	if e.hooks.BotAIGenerator != nil && (route.Backend == "" || route.Backend == "http-api" || route.Backend == "auto") {
		if gen, _ := e.hooks.BotAIGenerator(route); gen != nil {
			text, err := gen(ctx, system, prompt, temp)
			if err == nil && strings.TrimSpace(text) != "" {
				return strings.TrimSpace(text), acp.EstimateTokens(system+prompt) + acp.EstimateTokens(text), nil
			}
			if err != nil && route.Backend == "http-api" {
				return "", 0, err
			}
		}
	}

	resolvePrefer := route.Backend
	if !e.allowNetwork && resolvePrefer == "auto" {
		resolvePrefer = "http-api"
	}
	backend := reg.Resolve(resolvePrefer, preferCLI)
	if backend == nil || !backend.Info().Available {
		return "", 0, errors.New("no available backend for bot " + string(role))
	}
	sess, err := backend.StartSession(ctx, acp.SessionConfig{
		WorkDir:     workDir,
		System:      system,
		Temperature: temp,
		Bridge:      bridge,
	})
	if err != nil {
		return "", 0, err
	}
	defer sess.Close()
	resp, err := sess.Prompt(ctx, acp.PromptRequest{
		System:      system,
		Prompt:      prompt,
		Temperature: temp,
	})
	if err != nil {
		return "", 0, err
	}
	return strings.TrimSpace(resp.Text), resp.TokensEst, nil
}
