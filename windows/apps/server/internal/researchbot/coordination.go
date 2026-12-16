package researchbot

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"sync"
)

type CoordinationStore struct {
	mu      sync.Mutex
	db      *sql.DB
	workSeq int64
}

func NewCoordinationStore(db *sql.DB) *CoordinationStore {
	c := &CoordinationStore{db: db}
	var count int64
	_ = db.QueryRow(`SELECT COUNT(1) FROM researchbot_works`).Scan(&count)
	c.workSeq = count
	// Recover stale open works from prior crashed server sessions cleanly.
	_, _ = db.Exec(`UPDATE researchbot_works SET status = 'stopped', error_message = '服务器已重启', updated_at = ? WHERE status IN ('queued', 'working')`, nowISO())
	return c
}

func (c *CoordinationStore) nextWorkRef() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.workSeq++
	return fmt.Sprintf("W%d", c.workSeq)
}

func (c *CoordinationStore) CreateWork(ctx context.Context, botID, roomID, kind, deliverTo, goal string) (Work, error) {
	if deliverTo != "user" {
		deliverTo = "caller"
	}
	now := nowISO()
	w := Work{
		WorkID:    newID("wrk"),
		WorkRef:   c.nextWorkRef(),
		BotID:     botID,
		RoomID:    roomID,
		Kind:      kind,
		DeliverTo: deliverTo,
		Goal:      strings.TrimSpace(goal),
		Status:    "working",
		CreatedAt: now,
		UpdatedAt: now,
	}
	_, err := c.db.ExecContext(ctx, `
		INSERT INTO researchbot_works (
			work_id, work_ref, bot_id, room_id, parent_work_id, caller_bot_id, kind, deliver_to, goal, status, created_at, updated_at
		) VALUES (?, ?, ?, ?, '', '', ?, ?, ?, ?, ?, ?)
	`, w.WorkID, w.WorkRef, w.BotID, w.RoomID, w.Kind, w.DeliverTo, w.Goal, w.Status, w.CreatedAt, w.UpdatedAt)
	return w, err
}

// DetectWaitCycle checks if delegating from callerBotID to calleeBotID would close a wait cycle.
func (c *CoordinationStore) DetectWaitCycle(ctx context.Context, callerBotID, calleeBotID string) (bool, error) {
	if callerBotID == "" || calleeBotID == "" {
		return false, nil
	}
	if callerBotID == calleeBotID {
		return true, nil
	}
	rows, err := c.db.QueryContext(ctx, `SELECT caller_bot_id, callee_bot_id FROM researchbot_calls WHERE status IN ('open', 'waiting_answer')`)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	adj := make(map[string][]string)
	for rows.Next() {
		var u, v string
		if rows.Scan(&u, &v) == nil {
			adj[u] = append(adj[u], v)
		}
	}
	// BFS from calleeBotID -> if callerBotID is reachable, delegating caller -> callee closes a cycle.
	visited := map[string]bool{calleeBotID: true}
	queue := []string{calleeBotID}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		for _, nxt := range adj[cur] {
			if nxt == callerBotID {
				return true, nil
			}
			if !visited[nxt] {
				visited[nxt] = true
				queue = append(queue, nxt)
			}
		}
	}
	return false, nil
}

func (c *CoordinationStore) CreateDelegatedWork(ctx context.Context, parentWorkID, callerBotID, calleeBotID, roomID, deliverTo, goal string) (Work, *Call, error) {
	cycle, err := c.DetectWaitCycle(ctx, callerBotID, calleeBotID)
	if err != nil {
		return Work{}, nil, err
	}
	if cycle {
		return Work{}, nil, fmt.Errorf("检测到委派等待环：%s 不能再次委派给正在等待你的 %s", callerBotID, calleeBotID)
	}
	if deliverTo != "user" {
		deliverTo = "caller"
	}
	now := nowISO()
	child := Work{
		WorkID:       newID("wrk"),
		WorkRef:      c.nextWorkRef(),
		BotID:        calleeBotID,
		RoomID:       roomID,
		ParentWorkID: parentWorkID,
		CallerBotID:  callerBotID,
		Kind:         "delegated",
		DeliverTo:    deliverTo,
		Goal:         strings.TrimSpace(goal),
		Status:       "working",
		CreatedAt:    now,
		UpdatedAt:    now,
	}
	tx, err := c.db.BeginTx(ctx, nil)
	if err != nil {
		return Work{}, nil, err
	}
	defer tx.Rollback()

	_, err = tx.ExecContext(ctx, `
		INSERT INTO researchbot_works (
			work_id, work_ref, bot_id, room_id, parent_work_id, caller_bot_id, kind, deliver_to, goal, status, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, 'delegated', ?, ?, 'working', ?, ?)
	`, child.WorkID, child.WorkRef, child.BotID, child.RoomID, child.ParentWorkID, child.CallerBotID, child.DeliverTo, child.Goal, child.CreatedAt, child.UpdatedAt)
	if err != nil {
		return Work{}, nil, err
	}

	var createdCall *Call
	if deliverTo == "caller" && parentWorkID != "" {
		call := &Call{
			CallID:       newID("call"),
			ParentWorkID: parentWorkID,
			ChildWorkID:  child.WorkID,
			CallerBotID:  callerBotID,
			CalleeBotID:  calleeBotID,
			RoomID:       roomID,
			Goal:         child.Goal,
			Status:       "open",
			CreatedAt:    now,
			UpdatedAt:    now,
		}
		_, err = tx.ExecContext(ctx, `
			INSERT INTO researchbot_calls (
				call_id, parent_work_id, child_work_id, caller_bot_id, callee_bot_id, room_id, goal, status, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
		`, call.CallID, call.ParentWorkID, call.ChildWorkID, call.CallerBotID, call.CalleeBotID, call.RoomID, call.Goal, call.CreatedAt, call.UpdatedAt)
		if err != nil {
			return Work{}, nil, err
		}
		_, err = tx.ExecContext(ctx, `
			INSERT INTO researchbot_waits (wait_id, work_id, blocker_kind, blocker_id, bot_id, room_id, reason, status, created_at)
			VALUES (?, ?, 'call', ?, ?, ?, ?, 'open', ?)
		`, newID("wait"), parentWorkID, call.CallID, callerBotID, roomID, "等待 "+calleeBotID+" 完成 #"+child.WorkRef, now)
		if err != nil {
			return Work{}, nil, err
		}
		createdCall = call
	}
	if err := tx.Commit(); err != nil {
		return Work{}, nil, err
	}
	return child, createdCall, nil
}

func (c *CoordinationStore) SettleWork(ctx context.Context, workID, status, summary, errMsg string) (parentWorkID string, remainingOpen int, err error) {
	if status != "done" && status != "failed" && status != "stopped" {
		status = "done"
	}
	callStatus := status
	now := nowISO()

	tx, err := c.db.BeginTx(ctx, nil)
	if err != nil {
		return "", 0, err
	}
	defer tx.Rollback()

	_, err = tx.ExecContext(ctx, `
		UPDATE researchbot_works
		SET status = ?, result_summary = ?, error_message = ?, updated_at = ?, finished_at = ?
		WHERE work_id = ?
	`, status, summary, errMsg, now, now, workID)
	if err != nil {
		return "", 0, err
	}

	var callID, callerWorkID string
	scanErr := tx.QueryRowContext(ctx, `SELECT call_id, parent_work_id FROM researchbot_calls WHERE child_work_id = ? AND status IN ('open', 'waiting_answer') LIMIT 1`, workID).Scan(&callID, &callerWorkID)
	if scanErr == nil && callID != "" {
		resText := summary
		if resText == "" && errMsg != "" {
			resText = errMsg
		}
		_, err = tx.ExecContext(ctx, `
			UPDATE researchbot_calls
			SET status = ?, result_summary = ?, updated_at = ?, settled_at = ?
			WHERE call_id = ?
		`, callStatus, resText, now, now, callID)
		if err != nil {
			return "", 0, err
		}
		_, _ = tx.ExecContext(ctx, `
			UPDATE researchbot_waits SET status = 'resolved', resolved_at = ?
			WHERE blocker_kind = 'call' AND blocker_id = ? AND status = 'open'
		`, now, callID)
		parentWorkID = callerWorkID
		_ = tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM researchbot_calls WHERE parent_work_id = ? AND status IN ('open', 'waiting_answer')`, callerWorkID).Scan(&remainingOpen)
	}
	_, _ = tx.ExecContext(ctx, `UPDATE researchbot_waits SET status = 'resolved', resolved_at = ? WHERE work_id = ? AND status = 'open'`, now, workID)
	if err := tx.Commit(); err != nil {
		return "", 0, err
	}
	return parentWorkID, remainingOpen, nil
}

func (c *CoordinationStore) RecordProgress(ctx context.Context, workID, key string) (stagnated bool, err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	var prevKey string
	var count int
	if err := c.db.QueryRowContext(ctx, `SELECT stagnation_key, stagnation_count FROM researchbot_works WHERE work_id = ?`, workID).Scan(&prevKey, &count); err != nil {
		return false, err
	}
	if key != "" && key == prevKey {
		count++
	} else {
		prevKey = key
		count = 1
	}
	now := nowISO()
	if count >= 3 {
		reason := "检测到连续 3 步无新进展（" + key + "），已暂停等待用户决策"
		_, err := c.db.ExecContext(ctx, `UPDATE researchbot_works SET stagnation_key = ?, stagnation_count = ?, status = 'paused', pause_reason = ?, updated_at = ? WHERE work_id = ?`,
			prevKey, count, reason, now, workID)
		return true, err
	}
	_, err = c.db.ExecContext(ctx, `UPDATE researchbot_works SET stagnation_key = ?, stagnation_count = ?, updated_at = ? WHERE work_id = ?`,
		prevKey, count, now, workID)
	return false, err
}

func (c *CoordinationStore) ResumeWork(ctx context.Context, workID string) error {
	now := nowISO()
	res, err := c.db.ExecContext(ctx, `UPDATE researchbot_works SET status = 'working', stagnation_count = 0, pause_reason = '', updated_at = ? WHERE work_id = ? AND status = 'paused'`, now, workID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return errors.New("该任务当前不在暂停状态")
	}
	return nil
}

func (c *CoordinationStore) CreateWait(ctx context.Context, workID, blockerKind, blockerID, botID, roomID, reason string) error {
	now := nowISO()
	_, err := c.db.ExecContext(ctx, `
		INSERT INTO researchbot_waits (wait_id, work_id, blocker_kind, blocker_id, bot_id, room_id, reason, status, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)
	`, newID("wait"), workID, blockerKind, blockerID, botID, roomID, reason, now)
	return err
}

func (c *CoordinationStore) DropWait(ctx context.Context, waitID string) error {
	now := nowISO()
	_, err := c.db.ExecContext(ctx, `UPDATE researchbot_waits SET status = 'dropped', resolved_at = ? WHERE wait_id = ? AND status = 'open'`, now, waitID)
	return err
}

func (c *CoordinationStore) CountUnreadInbox(ctx context.Context, recipientBotID string) (int, error) {
	var count int
	err := c.db.QueryRowContext(ctx, `SELECT COUNT(1) FROM researchbot_inbox WHERE recipient_bot_id = ? AND read_at = ''`, recipientBotID).Scan(&count)
	return count, err
}

func (c *CoordinationStore) EnqueueNote(ctx context.Context, senderBotID, senderName, recipientBotID, roomID, body string) error {
	_, err := c.db.ExecContext(ctx, `
		INSERT INTO researchbot_inbox (id, recipient_bot_id, sender_bot_id, sender_name, room_id, kind, body, read_at, created_at)
		VALUES (?, ?, ?, ?, ?, 'note', ?, '', ?)
	`, newID("inb"), recipientBotID, senderBotID, senderName, roomID, strings.TrimSpace(body), nowISO())
	return err
}

func (c *CoordinationStore) ConsumeUnreadInbox(ctx context.Context, recipientBotID string) ([]string, error) {
	rows, err := c.db.QueryContext(ctx, `
		SELECT id, sender_name, body, created_at FROM researchbot_inbox
		WHERE recipient_bot_id = ? AND read_at = ''
		ORDER BY created_at ASC LIMIT 20
	`, recipientBotID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids, notes []string
	for rows.Next() {
		var id, sender, body, at string
		if rows.Scan(&id, &sender, &body, &at) == nil {
			ids = append(ids, id)
			notes = append(notes, fmt.Sprintf("[来自 %s 的私下备注] %s", sender, body))
		}
	}
	now := nowISO()
	for _, id := range ids {
		_, _ = c.db.ExecContext(ctx, `UPDATE researchbot_inbox SET read_at = ? WHERE id = ?`, now, id)
	}
	return notes, nil
}

func (c *CoordinationStore) ListWorks(ctx context.Context) ([]Work, error) {
	rows, err := c.db.QueryContext(ctx, `
		SELECT work_id, work_ref, bot_id, room_id, parent_work_id, caller_bot_id, kind, deliver_to,
		       goal, status, stagnation_count, pause_reason, result_summary, error_message,
		       created_at, updated_at, finished_at
		FROM researchbot_works
		ORDER BY created_at DESC LIMIT 80
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Work, 0)
	for rows.Next() {
		var w Work
		if err := rows.Scan(&w.WorkID, &w.WorkRef, &w.BotID, &w.RoomID, &w.ParentWorkID, &w.CallerBotID,
			&w.Kind, &w.DeliverTo, &w.Goal, &w.Status, &w.StagnationCount, &w.PauseReason,
			&w.ResultSummary, &w.ErrorMessage, &w.CreatedAt, &w.UpdatedAt, &w.FinishedAt); err != nil {
			return nil, err
		}
		out = append(out, w)
	}
	return out, rows.Err()
}

func (c *CoordinationStore) ListCalls(ctx context.Context) ([]Call, error) {
	rows, err := sQueryCalls(ctx, c.db)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Call, 0)
	for rows.Next() {
		var cl Call
		if err := rows.Scan(&cl.CallID, &cl.ParentWorkID, &cl.ChildWorkID, &cl.CallerBotID, &cl.CalleeBotID,
			&cl.RoomID, &cl.Goal, &cl.Status, &cl.Question, &cl.Answer, &cl.ResultSummary,
			&cl.CreatedAt, &cl.UpdatedAt, &cl.SettledAt); err != nil {
			return nil, err
		}
		out = append(out, cl)
	}
	return out, rows.Err()
}

func sQueryCalls(ctx context.Context, db *sql.DB) (*sql.Rows, error) {
	return db.QueryContext(ctx, `
		SELECT call_id, parent_work_id, child_work_id, caller_bot_id, callee_bot_id,
		       room_id, goal, status, question, answer, result_summary, created_at, updated_at, settled_at
		FROM researchbot_calls
		ORDER BY created_at DESC LIMIT 80
	`)
}

func (c *CoordinationStore) ListWaits(ctx context.Context) ([]Wait, error) {
	rows, err := c.db.QueryContext(ctx, `
		SELECT wait_id, work_id, blocker_kind, blocker_id, bot_id, room_id, reason, status, created_at, resolved_at
		FROM researchbot_waits
		ORDER BY created_at DESC LIMIT 80
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Wait, 0)
	for rows.Next() {
		var wt Wait
		if err := rows.Scan(&wt.WaitID, &wt.WorkID, &wt.BlockerKind, &wt.BlockerID, &wt.BotID,
			&wt.RoomID, &wt.Reason, &wt.Status, &wt.CreatedAt, &wt.ResolvedAt); err != nil {
			return nil, err
		}
		out = append(out, wt)
	}
	return out, rows.Err()
}
