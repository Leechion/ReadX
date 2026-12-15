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

const (
	MaxEnvelopeSummaryRunes = 300
	sseReplayRingLimit      = 512
)

type sseReplayFrame struct {
	seq   int64
	event LabEvent
}

// EnvelopeBus 负责 6-Bot 结构化信封校验、300 字硬截断、SQLite 持久化与带游标重放环的 SSE 实时广播。
// 复刻 DS-Bot feed.js：bootID + 单调 seq + 有界 replay ring（支持断线重连后 ?after=<seq>&boot=<bootId> 续传）。
type EnvelopeBus struct {
	db          *sql.DB
	bootID      string
	mu          sync.Mutex
	seq         int64
	replay      map[string][]sseReplayFrame // projectID -> bounded ring
	droppedSeq  map[string]int64
	subscribers map[string]map[chan LabEvent]struct{}
	botStatuses map[string]map[BotRole]BotStatus
}

func NewEnvelopeBus(db *sql.DB) *EnvelopeBus {
	return &EnvelopeBus{
		db:          db,
		bootID:      newID("boot"),
		replay:      make(map[string][]sseReplayFrame),
		droppedSeq:  make(map[string]int64),
		subscribers: make(map[string]map[chan LabEvent]struct{}),
		botStatuses: make(map[string]map[BotRole]BotStatus),
	}
}

func (b *EnvelopeBus) BootID() string { return b.bootID }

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

// MessageScopeThreadPrefix 子线程作用域前缀：带 ThreadID 的信封派生为 "thread:<id>"，主频道视图会并入展示。
const MessageScopeThreadPrefix = "thread:"

// Publish 校验、截断并落盘一条 BotEnvelope（含三态协议 scope/dispatchMode/workId/toolCalls），同时通过 SSE 推送给前端。
func (b *EnvelopeBus) Publish(ctx context.Context, env BotEnvelope) (BotEnvelope, error) {
	if env.ID == "" {
		env.ID = newID("msg")
	}
	if env.Recipient == "" {
		env.Recipient = RoleAll
	}
	if strings.TrimSpace(env.Scope) == "" {
		if tid := strings.TrimSpace(env.ThreadID); tid != "" {
			env.Scope = MessageScopeThreadPrefix + tid
		} else {
			env.Scope = MessageScopeRoom
		}
	}
	if strings.TrimSpace(env.DispatchMode) == "" {
		switch env.Kind {
		case "steer":
			env.DispatchMode = DispatchInvite
		case "approval":
			env.DispatchMode = DispatchCall
		default:
			env.DispatchMode = DispatchVisible
		}
	}
	if env.CreatedAt == "" {
		env.CreatedAt = nowISO()
	}
	env.Summary = TruncateSummary(env.Summary)

	artJSON, _ := json.Marshal(env.ArtifactPaths)
	if env.ArtifactPaths == nil {
		artJSON = []byte("[]")
	}
	toolsJSON, _ := json.Marshal(env.ToolCalls)
	if env.ToolCalls == nil {
		toolsJSON = []byte("[]")
	}
	payloadStr := "{}"
	if len(env.Payload) > 0 {
		payloadStr = string(env.Payload)
	}

	_, err := b.db.ExecContext(ctx, `
		INSERT INTO lab_messages (
			id, project_id, thread_id, scope, dispatch_mode, work_id,
			sender, recipient, kind, branch_id, run_id,
			artifact_paths_json, tool_calls_json, summary, payload_json, approval_status, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		env.ID, env.ProjectID, env.ThreadID, env.Scope, env.DispatchMode, env.WorkID,
		string(env.Sender), string(env.Recipient), env.Kind,
		env.BranchID, env.RunID, string(artJSON), string(toolsJSON), env.Summary, payloadStr, env.ApprovalStatus, env.CreatedAt,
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

// ListMessages 按时间正序读取指定课题的全部信封（主频道 + 私聊 + 子线程）。
func (b *EnvelopeBus) ListMessages(ctx context.Context, projectID string) ([]BotEnvelope, error) {
	return b.listMessagesFiltered(ctx, projectID, "")
}

// ListMessagesByScope 读取指定作用域的信封（如 "room" 或 "dm:engineer"）。
func (b *EnvelopeBus) ListMessagesByScope(ctx context.Context, projectID, scope string) ([]BotEnvelope, error) {
	return b.listMessagesFiltered(ctx, projectID, scope)
}

func (b *EnvelopeBus) listMessagesFiltered(ctx context.Context, projectID, scope string) ([]BotEnvelope, error) {
	query := `
		SELECT id, project_id, thread_id, scope, dispatch_mode, work_id,
			sender, recipient, kind, branch_id, run_id,
			artifact_paths_json, tool_calls_json, summary, payload_json, approval_status, created_at
		FROM lab_messages WHERE project_id=?`
	args := []any{projectID}
	switch scope = strings.TrimSpace(scope); scope {
	case "":
	case MessageScopeRoom:
		// 主频道视图并入子线程（辩论/自检），与前端 scopeToChannel 的归并规则一致
		query += ` AND (scope=? OR scope LIKE 'thread:%')`
		args = append(args, scope)
	default:
		query += ` AND scope=?`
		args = append(args, scope)
	}
	query += ` ORDER BY created_at ASC, rowid ASC`

	rows, err := b.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []BotEnvelope{}
	for rows.Next() {
		var env BotEnvelope
		var sender, recipient, artStr, toolsStr, payloadStr string
		if err := rows.Scan(
			&env.ID, &env.ProjectID, &env.ThreadID, &env.Scope, &env.DispatchMode, &env.WorkID,
			&sender, &recipient, &env.Kind,
			&env.BranchID, &env.RunID, &artStr, &toolsStr, &env.Summary, &payloadStr, &env.ApprovalStatus, &env.CreatedAt,
		); err != nil {
			return nil, err
		}
		env.Sender = BotRole(sender)
		env.Recipient = BotRole(recipient)
		_ = json.Unmarshal([]byte(artStr), &env.ArtifactPaths)
		if strings.TrimSpace(toolsStr) != "" && strings.TrimSpace(toolsStr) != "[]" {
			_ = json.Unmarshal([]byte(toolsStr), &env.ToolCalls)
		}
		if strings.TrimSpace(payloadStr) != "" && strings.TrimSpace(payloadStr) != "{}" {
			env.Payload = json.RawMessage(payloadStr)
		}
		out = append(out, env)
	}
	return out, rows.Err()
}

// ClearScopeMessages 复刻 DS-Bot 的 /new-part：清空指定私聊频道当前对话记录，同时保留 MEMORY.md 与课题账本。
func (b *EnvelopeBus) ClearScopeMessages(ctx context.Context, projectID, scope string) error {
	scope = strings.TrimSpace(scope)
	if scope == "" || scope == MessageScopeRoom {
		return nil
	}
	_, err := b.db.ExecContext(ctx, `DELETE FROM lab_messages WHERE project_id=? AND scope=?`, projectID, scope)
	return err
}

// SetBotStatus 更新某课题中某个 Bot 的实时工作状态并推送 SSE。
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

// SnapshotBotStatuses 返回 6 个 Bot 当前状态快照。
func (b *EnvelopeBus) SnapshotBotStatuses(projectID string) []BotStatus {
	roles := []BotRole{RoleChief, RoleScout, RoleArchitect, RoleEngineer, RoleRunner, RoleCritic}
	b.mu.Lock()
	m := b.botStatuses[projectID]
	b.mu.Unlock()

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

// Subscribe 兼容旧接口的 SSE 订阅。
func (b *EnvelopeBus) Subscribe(projectID string) (<-chan LabEvent, func()) {
	_, _, _, _, ch, unsub := b.SubscribeWithCursor(projectID, -1, "")
	return ch, unsub
}

// SubscribeWithCursor 复刻 DS-Bot feed.js 游标续传订阅：
// 若 clientBoot == b.bootID 且 afterSeq >= droppedSeq，则精确补发 missed 事件；否则通知 resyncRequired。
func (b *EnvelopeBus) SubscribeWithCursor(projectID string, afterSeq int64, clientBoot string) (bootID string, currentSeq int64, resyncRequired bool, missed []LabEvent, ch <-chan LabEvent, unsub func()) {
	eventCh := make(chan LabEvent, 128)
	b.mu.Lock()
	if b.subscribers[projectID] == nil {
		b.subscribers[projectID] = make(map[chan LabEvent]struct{})
	}
	b.subscribers[projectID][eventCh] = struct{}{}

	bootID = b.bootID
	currentSeq = b.seq
	ring := b.replay[projectID]
	dropped := b.droppedSeq[projectID]

	if afterSeq >= 0 {
		if clientBoot != "" && clientBoot != bootID {
			resyncRequired = true
		} else if afterSeq < dropped {
			resyncRequired = true
		} else {
			for _, f := range ring {
				if f.seq > afterSeq {
					missed = append(missed, f.event)
				}
			}
		}
	}
	b.mu.Unlock()

	cancel := func() {
		b.mu.Lock()
		if subs, ok := b.subscribers[projectID]; ok {
			if _, exists := subs[eventCh]; exists {
				delete(subs, eventCh)
				close(eventCh)
			}
			if len(subs) == 0 {
				delete(b.subscribers, projectID)
			}
		}
		b.mu.Unlock()
	}
	return bootID, currentSeq, resyncRequired, missed, eventCh, cancel
}

func (b *EnvelopeBus) Broadcast(ev LabEvent) {
	if ev.Timestamp == "" {
		ev.Timestamp = nowISO()
	}
	b.mu.Lock()
	b.seq++
	ev.Seq = b.seq
	ev.BootID = b.bootID

	if ev.ProjectID != "" {
		ring := append(b.replay[ev.ProjectID], sseReplayFrame{seq: ev.Seq, event: ev})
		if len(ring) > sseReplayRingLimit {
			excess := len(ring) - sseReplayRingLimit
			b.droppedSeq[ev.ProjectID] = ring[excess-1].seq
			ring = append([]sseReplayFrame(nil), ring[excess:]...)
		}
		b.replay[ev.ProjectID] = ring
	}

	subs := b.subscribers[ev.ProjectID]
	for ch := range subs {
		select {
		case ch <- ev:
		default:
		}
	}
	b.mu.Unlock()
}

// BroadcastStream 推送 Bot 流式响应或实时工具轨迹帧（供前端 DeepViewRow 与打字流使用）。
func (b *EnvelopeBus) BroadcastStream(projectID string, chunk LabStreamChunk) {
	evType := "stream"
	if chunk.ToolCall != nil {
		evType = "tool_call"
	}
	b.Broadcast(LabEvent{
		Type:      evType,
		ProjectID: projectID,
		Payload:   chunk,
		Timestamp: nowISO(),
	})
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
