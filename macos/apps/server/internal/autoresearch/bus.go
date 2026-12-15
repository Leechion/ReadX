package autoresearch

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"strings"
	"sync"
	"time"
)

const MaxEnvelopeSummaryRunes = 300

// EnvelopeBus 负责 6-Bot 结构化信封校验、300 字硬截断、SQLite 持久化与 SSE 实时广播。
type EnvelopeBus struct {
	db          *sql.DB
	mu          sync.Mutex
	subscribers map[string]map[chan LabEvent]struct{}
	botStatuses map[string]map[BotRole]BotStatus
}

func NewEnvelopeBus(db *sql.DB) *EnvelopeBus {
	return &EnvelopeBus{
		db:          db,
		subscribers: make(map[string]map[chan LabEvent]struct{}),
		botStatuses: make(map[string]map[BotRole]BotStatus),
	}
}

func newID(prefix string) string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return prefix + "-" + hex.EncodeToString(b)
}

func nowISO() string {
	return time.Now().UTC().Format(time.RFC3339Nano)
}

// TruncateSummary 在 Go 引擎层硬截断信封摘要至 <= 300 字符，杜绝长日志污染上下文。
func TruncateSummary(s string) string {
	s = strings.TrimSpace(s)
	runes := []rune(s)
	if len(runes) <= MaxEnvelopeSummaryRunes {
		return s
	}
	return string(runes[:MaxEnvelopeSummaryRunes-1]) + "…"
}

// Publish 校验、截断并落盘一条 BotEnvelope，同时通过 SSE 推送给前端。
func (b *EnvelopeBus) Publish(ctx context.Context, env BotEnvelope) (BotEnvelope, error) {
	if env.ID == "" {
		env.ID = newID("msg")
	}
	if env.Recipient == "" {
		env.Recipient = RoleAll
	}
	if env.CreatedAt == "" {
		env.CreatedAt = nowISO()
	}
	env.Summary = TruncateSummary(env.Summary)

	artJSON, _ := json.Marshal(env.ArtifactPaths)
	if env.ArtifactPaths == nil {
		artJSON = []byte("[]")
	}
	payloadStr := "{}"
	if len(env.Payload) > 0 {
		payloadStr = string(env.Payload)
	}

	_, err := b.db.ExecContext(ctx, `
		INSERT INTO lab_messages (
			id, project_id, thread_id, sender, recipient, kind, branch_id, run_id,
			artifact_paths_json, summary, payload_json, approval_status, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		env.ID, env.ProjectID, env.ThreadID, string(env.Sender), string(env.Recipient), env.Kind,
		env.BranchID, env.RunID, string(artJSON), env.Summary, payloadStr, env.ApprovalStatus, env.CreatedAt,
	)
	if err != nil {
		return env, err
	}

	b.Broadcast(LabEvent{
		Type:      "message",
		ProjectID: env.ProjectID,
		Message:   env.Summary,
		Payload:   env,
		Timestamp: env.CreatedAt,
	})
	return env, nil
}

// UpdateApprovalStatus 更新主频道审批卡的状态。
func (b *EnvelopeBus) UpdateApprovalStatus(ctx context.Context, projectID, messageID, status string) error {
	_, err := b.db.ExecContext(ctx,
		`UPDATE lab_messages SET approval_status=? WHERE project_id=? AND id=?`,
		status, projectID, messageID)
	return err
}

// ListMessages 按时间正序读取指定课题的全部信封（主频道 + 子线程）。
func (b *EnvelopeBus) ListMessages(ctx context.Context, projectID string) ([]BotEnvelope, error) {
	rows, err := b.db.QueryContext(ctx, `
		SELECT id, project_id, thread_id, sender, recipient, kind, branch_id, run_id,
			artifact_paths_json, summary, payload_json, approval_status, created_at
		FROM lab_messages WHERE project_id=? ORDER BY created_at ASC, rowid ASC`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []BotEnvelope{}
	for rows.Next() {
		var env BotEnvelope
		var sender, recipient, artStr, payloadStr string
		if err := rows.Scan(
			&env.ID, &env.ProjectID, &env.ThreadID, &sender, &recipient, &env.Kind,
			&env.BranchID, &env.RunID, &artStr, &env.Summary, &payloadStr, &env.ApprovalStatus, &env.CreatedAt,
		); err != nil {
			return nil, err
		}
		env.Sender = BotRole(sender)
		env.Recipient = BotRole(recipient)
		_ = json.Unmarshal([]byte(artStr), &env.ArtifactPaths)
		if strings.TrimSpace(payloadStr) != "" && strings.TrimSpace(payloadStr) != "{}" {
			env.Payload = json.RawMessage(payloadStr)
		}
		out = append(out, env)
	}
	return out, rows.Err()
}

// SetBotStatus 更新某课题中某个 Bot 的实时工作状态并推送 SSE。
// 状态同时落库（lab_bot_status），复刻 DS-Bot 的重启恢复语义：进程重启后
// SnapshotBotStatuses 仍能还原最后状态，而不是全部静默回到「待命」。
func (b *EnvelopeBus) SetBotStatus(projectID string, role BotRole, active bool, activity string, gpuUtil int) {
	st := BotStatus{
		Role:       role,
		Active:     active,
		Activity:   activity,
		GPUUtilPct: gpuUtil,
		UpdatedAt:  nowISO(),
	}
	b.mu.Lock()
	if b.botStatuses[projectID] == nil {
		b.botStatuses[projectID] = make(map[BotRole]BotStatus)
	}
	b.botStatuses[projectID][role] = st
	b.mu.Unlock()

	// 持久化失败不影响内存状态与 SSE（诊断信息仍可用）。
	_, _ = b.db.Exec(
		`INSERT INTO lab_bot_status (project_id, role, active, activity, gpu_util, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?)
		 ON CONFLICT(project_id, role) DO UPDATE SET
		   active = excluded.active, activity = excluded.activity,
		   gpu_util = excluded.gpu_util, updated_at = excluded.updated_at`,
		projectID, string(role), boolToInt(active), activity, gpuUtil, st.UpdatedAt,
	)

	b.Broadcast(LabEvent{
		Type:      "bot_status",
		ProjectID: projectID,
		Payload:   st,
		Timestamp: st.UpdatedAt,
	})
}


// SnapshotBotStatuses 返回 6 个 Bot 当前状态快照。内存缺失的角色回读
// lab_bot_status 持久化行（服务重启后的恢复路径），再缺省为「待命」。
func (b *EnvelopeBus) SnapshotBotStatuses(projectID string) []BotStatus {
	roles := []BotRole{RoleChief, RoleScout, RoleArchitect, RoleEngineer, RoleRunner, RoleCritic}
	b.mu.Lock()
	m := b.botStatuses[projectID]
	b.mu.Unlock()

	// 内存里没有的角色，从持久化表恢复（重启后首查）。
	restored := map[BotRole]BotStatus{}
	rows, err := b.db.Query(
		`SELECT role, active, activity, gpu_util, updated_at FROM lab_bot_status WHERE project_id = ?`,
		projectID,
	)
	if err == nil {
		for rows.Next() {
			var roleStr string
			var st BotStatus
			var active int
			if err := rows.Scan(&roleStr, &active, &st.Activity, &st.GPUUtilPct, &st.UpdatedAt); err == nil {
				st.Role = BotRole(roleStr)
				st.Active = active != 0
				restored[st.Role] = st
			}
		}
		_ = rows.Close()
	}

	out := make([]BotStatus, 0, len(roles))
	for _, r := range roles {
		b.mu.Lock()
		st, ok := m[r]
		b.mu.Unlock()
		if !ok {
			st, ok = restored[r]
		}
		if !ok {
			st = BotStatus{Role: r, Active: false, Activity: "待命"}
		}
		out = append(out, st)
	}
	return out
}

// Subscribe 订阅课题 SSE 事件流。
func (b *EnvelopeBus) Subscribe(projectID string) (<-chan LabEvent, func()) {
	ch := make(chan LabEvent, 64)
	b.mu.Lock()
	if b.subscribers[projectID] == nil {
		b.subscribers[projectID] = make(map[chan LabEvent]struct{})
	}
	b.subscribers[projectID][ch] = struct{}{}
	b.mu.Unlock()

	unsub := func() {
		b.mu.Lock()
		if subs, ok := b.subscribers[projectID]; ok {
			delete(subs, ch)
			if len(subs) == 0 {
				delete(b.subscribers, projectID)
			}
		}
		b.mu.Unlock()
		close(ch)
	}
	return ch, unsub
}

func (b *EnvelopeBus) Broadcast(ev LabEvent) {
	if ev.Timestamp == "" {
		ev.Timestamp = nowISO()
	}
	b.mu.Lock()
	subs := b.subscribers[ev.ProjectID]
	for ch := range subs {
		select {
		case ch <- ev:
		default:
		}
	}
	b.mu.Unlock()
}

var mentionPattern = regexp.MustCompile(`(?i)@(chief|scout|architect|engineer|runner|critic|课题总管|文献侦察|方案架构|代码工程|算力管家|对抗审稿)`)

// ParseMentionTarget 从人类插话文本中识别 @Bot 目标，默认路由给 Chief。
func ParseMentionTarget(text string, explicit BotRole) BotRole {
	if explicit != "" && explicit != RoleAll && explicit != RoleHuman {
		return explicit
	}
	m := mentionPattern.FindStringSubmatch(text)
	if len(m) < 2 {
		return RoleChief
	}
	switch strings.ToLower(m[1]) {
	case "chief", "课题总管":
		return RoleChief
	case "scout", "文献侦察":
		return RoleScout
	case "architect", "方案架构":
		return RoleArchitect
	case "engineer", "代码工程":
		return RoleEngineer
	case "runner", "算力管家":
		return RoleRunner
	case "critic", "对抗审稿":
		return RoleCritic
	default:
		return RoleChief
	}
}
