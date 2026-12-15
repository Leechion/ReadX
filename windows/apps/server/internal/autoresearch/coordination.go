package autoresearch

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
)

const stagnationPauseLimit = 3

// CoordinationStore 复刻 DS-Bot 的 SQLite 协调总账（works / calls / inbox / waits）：
// 负责持久化 Call & Return 委派树、等待图成环检测、单次原子结算、零唤醒 note_bot 与硬信号停滞守卫。
type CoordinationStore struct {
	db      *sql.DB
	bus     *EnvelopeBus
	refSeq  atomic.Int64
	inboxMu sync.Mutex
}

func NewCoordinationStore(db *sql.DB, bus *EnvelopeBus) *CoordinationStore {
	return &CoordinationStore{db: db, bus: bus}
}

func (c *CoordinationStore) nextWorkRef(ctx context.Context, projectID string) string {
	var count int
	_ = c.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM lab_works WHERE project_id=?`, projectID).Scan(&count)
	n := int(c.refSeq.Add(1))
	return fmt.Sprintf("W%d", count+n)
}

func computeWorkProgressSignature(revision int, workspaceDigest, outputDigest, errorSig string) string {
	raw := fmt.Sprintf("rev=%d|ws=%s|out=%s|err=%s", revision, strings.TrimSpace(workspaceDigest), strings.TrimSpace(outputDigest), failureSignature(errorSig))
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:8])
}

// CreateWork 创建一条顶层或子工作记录。
func (c *CoordinationStore) CreateWork(ctx context.Context, w LabWork) (LabWork, error) {
	if w.WorkID == "" {
		w.WorkID = newID("wrk")
	}
	if w.WorkRef == "" {
		w.WorkRef = c.nextWorkRef(ctx, w.ProjectID)
	}
	if w.RootWorkID == "" {
		if w.ParentWorkID != "" {
			var root string
			_ = c.db.QueryRowContext(ctx, `SELECT root_work_id FROM lab_works WHERE work_id=?`, w.ParentWorkID).Scan(&root)
			w.RootWorkID = firstNonEmpty(root, w.ParentWorkID)
		} else {
			w.RootWorkID = w.WorkID
		}
	}
	if w.Kind == "" {
		w.Kind = "room_work"
	}
	if w.LogicalAddress == "" {
		w.LogicalAddress = fmt.Sprintf("room:%s:%s", w.ProjectID, w.BotRole)
	}
	if w.Status == "" {
		w.Status = "running"
	}
	if w.Revision < 1 {
		w.Revision = 1
	}
	now := nowISO()
	if w.CreatedAt == "" {
		w.CreatedAt = now
	}
	w.UpdatedAt = now

	_, err := c.db.ExecContext(ctx, `
		INSERT INTO lab_works (
			work_id, work_ref, project_id, bot_role, kind, logical_address, status,
			parent_work_id, root_work_id, branch_id, title, revision,
			progress_signature, stagnation_key, stagnation_count, pause_reason,
			result_summary, error_message, created_at, updated_at, finished_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		w.WorkID, w.WorkRef, w.ProjectID, string(w.BotRole), w.Kind, w.LogicalAddress, w.Status,
		w.ParentWorkID, w.RootWorkID, w.BranchID, w.Title, w.Revision,
		w.ProgressSignature, w.WorkID, w.StagnationCount, w.PauseReason,
		w.ResultSummary, w.ErrorMessage, w.CreatedAt, w.UpdatedAt, w.FinishedAt,
	)
	if err != nil {
		return LabWork{}, err
	}
	c.emitWorkUpdate(ctx, w.ProjectID)
	return w, nil
}

// DetectWaitCycle 检查在 projectID 内，callerRole 委派给 calleeRole（或 parentWork -> childRole）是否形成直接/传递等待环。
func (c *CoordinationStore) DetectWaitCycle(ctx context.Context, projectID string, callerRole, calleeRole BotRole) (bool, []BotRole) {
	if callerRole == "" || calleeRole == "" {
		return false, nil
	}
	if callerRole == calleeRole {
		return true, []BotRole{callerRole, calleeRole}
	}
	rows, err := c.db.QueryContext(ctx, `
		SELECT caller_role, callee_role FROM lab_calls
		WHERE project_id=? AND status='open'`, projectID)
	if err != nil {
		return false, nil
	}
	defer rows.Close()
	adj := map[BotRole][]BotRole{}
	for rows.Next() {
		var fromStr, toStr string
		if rows.Scan(&fromStr, &toStr) == nil {
			from := BotRole(fromStr)
			to := BotRole(toStr)
			adj[from] = append(adj[from], to)
		}
	}
	// BFS 从 calleeRole 出发看是否能回到 callerRole（加入 caller -> callee 后即形成环）
	visited := map[BotRole]bool{calleeRole: true}
	parent := map[BotRole]BotRole{}
	queue := []BotRole{calleeRole}
	for len(queue) > 0 {
		curr := queue[0]
		queue = queue[1:]
		for _, nxt := range adj[curr] {
			if nxt == callerRole {
				path := []BotRole{callerRole, calleeRole}
				chain := []BotRole{}
				for cur := curr; cur != "" && cur != calleeRole; cur = parent[cur] {
					chain = append([]BotRole{cur}, chain...)
				}
				path = append(path, chain...)
				path = append(path, callerRole)
				return true, path
			}
			if !visited[nxt] {
				visited[nxt] = true
				parent[nxt] = curr
				queue = append(queue, nxt)
			}
		}
	}
	return false, nil
}

// CreateDelegatedWork 原子创建一个子委派工作（lab_works + lab_calls + lab_waits + lab_inbox[request]），先判环防死锁。
func (c *CoordinationStore) CreateDelegatedWork(ctx context.Context, projectID, parentWorkID string, caller, callee BotRole, branchID, title, goal string) (LabWork, LabCall, LabWait, error) {
	if cyc, path := c.DetectWaitCycle(ctx, projectID, caller, callee); cyc {
		names := make([]string, 0, len(path))
		for _, r := range path {
			names = append(names, string(r))
		}
		return LabWork{}, LabCall{}, LabWait{}, fmt.Errorf("检测到 Bot 等待图成环（%s）：禁止循环委派，请直接汇总当前上下文或请研究者介入", strings.Join(names, " -> "))
	}

	now := nowISO()
	childID := newID("wrk")
	childRef := c.nextWorkRef(ctx, projectID)
	callID := newID("call")
	waitID := newID("wait")

	rootID := childID
	returnAddr := fmt.Sprintf("room:%s:%s", projectID, caller)
	if parentWorkID != "" {
		var pRoot, pAddr string
		if err := c.db.QueryRowContext(ctx, `SELECT root_work_id, logical_address FROM lab_works WHERE work_id=?`, parentWorkID).Scan(&pRoot, &pAddr); err == nil {
			rootID = firstNonEmpty(pRoot, parentWorkID)
			if pAddr != "" {
				returnAddr = pAddr
			}
		}
	}

	tx, err := c.db.BeginTx(ctx, nil)
	if err != nil {
		return LabWork{}, LabCall{}, LabWait{}, err
	}
	defer func() { _ = tx.Rollback() }()

	child := LabWork{
		WorkID:         childID,
		WorkRef:        childRef,
		ProjectID:      projectID,
		BotRole:        callee,
		Kind:           "room_work",
		LogicalAddress: fmt.Sprintf("room:%s:%s", projectID, callee),
		Status:         "running",
		ParentWorkID:   parentWorkID,
		RootWorkID:     rootID,
		BranchID:       branchID,
		Title:          TruncateSummary(title),
		Revision:       1,
		CreatedAt:      now,
		UpdatedAt:      now,
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO lab_works (
			work_id, work_ref, project_id, bot_role, kind, logical_address, status,
			parent_work_id, root_work_id, branch_id, title, revision,
			progress_signature, stagnation_key, stagnation_count, pause_reason,
			result_summary, error_message, created_at, updated_at, finished_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, 0, '', '', '', ?, ?, '')`,
		child.WorkID, child.WorkRef, child.ProjectID, string(child.BotRole), child.Kind, child.LogicalAddress, child.Status,
		child.ParentWorkID, child.RootWorkID, child.BranchID, child.Title, child.Revision, child.WorkID, now, now,
	); err != nil {
		return LabWork{}, LabCall{}, LabWait{}, err
	}

	call := LabCall{
		CallID:        callID,
		ProjectID:     projectID,
		ParentWorkID:  parentWorkID,
		ChildWorkID:   childID,
		CallerRole:    caller,
		CalleeRole:    callee,
		ReturnAddress: returnAddr,
		Status:        "open",
		CreatedAt:     now,
		UpdatedAt:     now,
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO lab_calls (call_id, project_id, parent_work_id, child_work_id, caller_role, callee_role, return_address, status, result_summary, created_at, updated_at, settled_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, 'open', '', ?, ?, '')`,
		call.CallID, projectID, parentWorkID, childID, string(caller), string(callee), returnAddr, now, now,
	); err != nil {
		return LabWork{}, LabCall{}, LabWait{}, err
	}

	wait := LabWait{
		WaitID:       waitID,
		ProjectID:    projectID,
		WorkID:       parentWorkID,
		Kind:         "call",
		TargetID:     callID,
		TargetWorkID: childID,
		Status:       "open",
		CreatedAt:    now,
		UpdatedAt:    now,
	}
	if parentWorkID != "" {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO lab_waits (wait_id, project_id, work_id, kind, target_id, target_work_id, status, resolution, created_at, updated_at, resolved_at)
			VALUES (?, ?, ?, 'call', ?, ?, 'open', '', ?, ?, '')`,
			wait.WaitID, projectID, parentWorkID, callID, childID, now, now,
		); err != nil {
			return LabWork{}, LabCall{}, LabWait{}, err
		}
		_, _ = tx.ExecContext(ctx, `UPDATE lab_works SET status='waiting', updated_at=? WHERE work_id=? AND status='running'`, now, parentWorkID)
	}

	seq := 1
	_ = tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(seq), 0) + 1 FROM lab_inbox WHERE project_id=?`, projectID).Scan(&seq)
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO lab_inbox (id, project_id, work_id, seq, dedup_key, kind, sender_role, recipient_role, call_id, wait_id, body, read_at, created_at)
		VALUES (?, ?, ?, ?, '', 'request', ?, ?, ?, ?, ?, '', ?)`,
		newID("ibx"), projectID, childID, seq, string(caller), string(callee), callID, waitID, goal, now,
	); err != nil {
		return LabWork{}, LabCall{}, LabWait{}, err
	}

	if err := tx.Commit(); err != nil {
		return LabWork{}, LabCall{}, LabWait{}, err
	}
	c.emitWorkUpdate(ctx, projectID)
	return child, call, wait, nil
}

// SettleDelegatedWork 在单事务内原子结算一次委派：更新 child_work 终态 + 关闭 lab_call（受单次结算触发器保护）+ 关闭 lab_wait + 写入父工作结果入箱。
func (c *CoordinationStore) SettleDelegatedWork(ctx context.Context, callID, childWorkID, status, resultSummary, errMsg string) error {
	if status != "done" && status != "failed" && status != "stopped" {
		return fmt.Errorf("非法结算状态: %s", status)
	}
	now := nowISO()
	summary := TruncateSummary(firstNonEmpty(resultSummary, errMsg, "完成"))

	tx, err := c.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var projectID string
	_ = tx.QueryRowContext(ctx, `SELECT project_id FROM lab_works WHERE work_id=?`, childWorkID).Scan(&projectID)

	if _, err := tx.ExecContext(ctx, `
		UPDATE lab_works SET status=?, result_summary=?, error_message=?, updated_at=?, finished_at=?
		WHERE work_id=?`,
		status, summary, errMsg, now, now, childWorkID,
	); err != nil {
		return err
	}

	if callID != "" {
		var parentWorkID, callerRole, calleeRole, curStatus string
		if err := tx.QueryRowContext(ctx, `SELECT project_id, parent_work_id, caller_role, callee_role, status FROM lab_calls WHERE call_id=?`, callID).
			Scan(&projectID, &parentWorkID, &callerRole, &calleeRole, &curStatus); err == nil && curStatus == "open" {
			if _, err := tx.ExecContext(ctx, `
				UPDATE lab_calls SET status=?, result_summary=?, updated_at=?, settled_at=? WHERE call_id=? AND status='open'`,
				status, summary, now, now, callID,
			); err != nil {
				return err
			}
			_, _ = tx.ExecContext(ctx, `
				UPDATE lab_waits SET status='resolved', resolution=?, updated_at=?, resolved_at=?
				WHERE target_id=? AND status='open'`,
				status, now, now, callID,
			)
			if parentWorkID != "" {
				seq := 1
				_ = tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(seq), 0) + 1 FROM lab_inbox WHERE project_id=?`, projectID).Scan(&seq)
				_, _ = tx.ExecContext(ctx, `
					INSERT INTO lab_inbox (id, project_id, work_id, seq, dedup_key, kind, sender_role, recipient_role, call_id, wait_id, body, read_at, created_at)
					VALUES (?, ?, ?, ?, '', 'result', ?, ?, ?, '', ?, '', ?)`,
					newID("ibx"), projectID, parentWorkID, seq, calleeRole, callerRole, callID, summary, now,
				)
				var openWaits int
				_ = tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM lab_waits WHERE work_id=? AND status='open'`, parentWorkID).Scan(&openWaits)
				if openWaits == 0 {
					_, _ = tx.ExecContext(ctx, `UPDATE lab_works SET status='running', updated_at=? WHERE work_id=? AND status='waiting'`, now, parentWorkID)
				}
			}
		}
	}

	if err := tx.Commit(); err != nil {
		return err
	}
	if projectID != "" {
		c.emitWorkUpdate(ctx, projectID)
	}
	return nil
}

// FinishWork 完结一条无 call 依赖的独立工作单元（如阶段主工作、DM 会话）。
func (c *CoordinationStore) FinishWork(ctx context.Context, projectID, workID, status, summary, errMsg string) {
	if workID == "" {
		return
	}
	if status != "done" && status != "failed" && status != "stopped" {
		status = "done"
	}
	now := nowISO()
	_, _ = c.db.ExecContext(ctx, `
		UPDATE lab_works SET status=?, result_summary=?, error_message=?, updated_at=?, finished_at=?
		WHERE work_id=?`,
		status, TruncateSummary(summary), errMsg, now, now, workID,
	)
	if projectID != "" {
		c.emitWorkUpdate(ctx, projectID)
	}
}

// EnqueueNote 复刻 DS-Bot 的 note_bot：只写入 lab_inbox(kind='note')，零唤醒、绝不单独触发 LLM。
func (c *CoordinationStore) EnqueueNote(ctx context.Context, projectID string, sender, recipient BotRole, body, dedupKey string) (LabInboxEntry, error) {
	c.inboxMu.Lock()
	defer c.inboxMu.Unlock()

	now := nowISO()
	id := newID("ibx")
	seq := 1
	_ = c.db.QueryRowContext(ctx, `SELECT COALESCE(MAX(seq), 0) + 1 FROM lab_inbox WHERE project_id=?`, projectID).Scan(&seq)

	_, err := c.db.ExecContext(ctx, `
		INSERT INTO lab_inbox (id, project_id, work_id, seq, dedup_key, kind, sender_role, recipient_role, call_id, wait_id, body, read_at, created_at)
		VALUES (?, ?, '', ?, ?, 'note', ?, ?, '', '', ?, '', ?)`,
		id, projectID, seq, strings.TrimSpace(dedupKey), string(sender), string(recipient), strings.TrimSpace(body), now,
	)
	if err != nil {
		return LabInboxEntry{}, err
	}
	entry := LabInboxEntry{
		ID:            id,
		ProjectID:     projectID,
		Seq:           seq,
		Kind:          "note",
		SenderRole:    sender,
		RecipientRole: recipient,
		Body:          strings.TrimSpace(body),
		CreatedAt:     now,
	}
	c.emitWorkUpdate(ctx, projectID)
	return entry, nil
}

// ConsumeUnreadInbox 在目标 Bot 被真实唤醒执行前读取并标记已读（用于零唤醒注记/待处理结果附着上下文）。
func (c *CoordinationStore) ConsumeUnreadInbox(ctx context.Context, projectID string, role BotRole) []LabInboxEntry {
	c.inboxMu.Lock()
	defer c.inboxMu.Unlock()

	rows, err := c.db.QueryContext(ctx, `
		SELECT id, project_id, work_id, seq, kind, sender_role, recipient_role, call_id, wait_id, body, read_at, created_at
		FROM lab_inbox
		WHERE project_id=? AND recipient_role=? AND read_at=''
		ORDER BY seq ASC LIMIT 12`, projectID, string(role))
	if err != nil {
		return nil
	}
	defer rows.Close()
	out := []LabInboxEntry{}
	ids := []string{}
	for rows.Next() {
		var e LabInboxEntry
		var senderStr, recipStr string
		if rows.Scan(&e.ID, &e.ProjectID, &e.WorkID, &e.Seq, &e.Kind, &senderStr, &recipStr, &e.CallID, &e.WaitID, &e.Body, &e.ReadAt, &e.CreatedAt) == nil {
			e.SenderRole = BotRole(senderStr)
			e.RecipientRole = BotRole(recipStr)
			out = append(out, e)
			ids = append(ids, e.ID)
		}
	}
	now := nowISO()
	for _, id := range ids {
		_, _ = c.db.ExecContext(ctx, `UPDATE lab_inbox SET read_at=? WHERE id=?`, now, id)
	}
	return out
}

// RecordProgressAndCheckStagnation 记录硬信号进度签名；若连续 >= stagnationPauseLimit 次无变化，则暂停该工作并报停滞原因。
func (c *CoordinationStore) RecordProgressAndCheckStagnation(ctx context.Context, workID string, revision int, workspaceDigest, outputDigest, errorSig string) (paused bool, count int) {
	if workID == "" {
		return false, 0
	}
	sig := computeWorkProgressSignature(revision, workspaceDigest, outputDigest, errorSig)
	var prevSig, projectID string
	var prevCount int
	err := c.db.QueryRowContext(ctx, `SELECT project_id, progress_signature, stagnation_count FROM lab_works WHERE work_id=?`, workID).
		Scan(&projectID, &prevSig, &prevCount)
	if err != nil {
		return false, 0
	}
	nextCount := 0
	if prevSig != "" && prevSig == sig {
		nextCount = prevCount + 1
	}
	now := nowISO()
	if nextCount >= stagnationPauseLimit {
		reason := fmt.Sprintf("硬信号无进展守卫触发：连续 %d 次进度签名无实质变更（%s），工作已安全暂停等待人工核查", nextCount, sig)
		_, _ = c.db.ExecContext(ctx, `
			UPDATE lab_works SET progress_signature=?, stagnation_count=?, status='paused', pause_reason=?, updated_at=?
			WHERE work_id=?`, sig, nextCount, reason, now, workID)
		if projectID != "" {
			c.emitWorkUpdate(ctx, projectID)
		}
		return true, nextCount
	}
	_, _ = c.db.ExecContext(ctx, `
		UPDATE lab_works SET progress_signature=?, stagnation_count=?, updated_at=? WHERE work_id=?`,
		sig, nextCount, now, workID)
	return false, nextCount
}

// ResumePausedWork 恢复被停滞/重启中断的工作并清零停滞计数。
func (c *CoordinationStore) ResumePausedWork(ctx context.Context, projectID, workID string) error {
	now := nowISO()
	if workID != "" {
		_, err := c.db.ExecContext(ctx, `
			UPDATE lab_works SET status='running', stagnation_count=0, pause_reason='', updated_at=?
			WHERE project_id=? AND work_id=? AND status IN ('paused', 'needs_verification')`,
			now, projectID, workID)
		c.emitWorkUpdate(ctx, projectID)
		return err
	}
	_, err := c.db.ExecContext(ctx, `
		UPDATE lab_works SET status='running', stagnation_count=0, pause_reason='', updated_at=?
		WHERE project_id=? AND status IN ('paused', 'needs_verification')`,
		now, projectID)
	c.emitWorkUpdate(ctx, projectID)
	return err
}

// DropWait 复刻 DS-Bot 「不再等对方」单分支放弃能力。
func (c *CoordinationStore) DropWait(ctx context.Context, projectID, waitID, note string) error {
	now := nowISO()
	var workID, targetID string
	err := c.db.QueryRowContext(ctx, `SELECT work_id, target_id FROM lab_waits WHERE project_id=? AND wait_id=?`, projectID, waitID).
		Scan(&workID, &targetID)
	if err != nil {
		return errors.New("未找到对应等待记录")
	}
	resText := firstNonEmpty(strings.TrimSpace(note), "研究者选择放弃等待该分支")
	_, err = c.db.ExecContext(ctx, `UPDATE lab_waits SET status='cancelled', resolution=?, updated_at=?, resolved_at=? WHERE wait_id=?`, resText, now, now, waitID)
	if err != nil {
		return err
	}
	if targetID != "" {
		_, _ = c.db.ExecContext(ctx, `UPDATE lab_calls SET status='stopped', result_summary=?, updated_at=?, settled_at=? WHERE call_id=? AND status='open'`, resText, now, now, targetID)
	}
	if workID != "" {
		var openCount int
		_ = c.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM lab_waits WHERE work_id=? AND status='open'`, workID).Scan(&openCount)
		if openCount == 0 {
			_, _ = c.db.ExecContext(ctx, `UPDATE lab_works SET status='running', updated_at=? WHERE work_id=? AND status='waiting'`, now, workID)
		}
	}
	c.emitWorkUpdate(ctx, projectID)
	return nil
}

// RecoverStaleWorks 服务重启时把遗留 running 工作转为 needs_verification（对齐 DS-Bot 冷恢复原则）。
func (c *CoordinationStore) RecoverStaleWorks(ctx context.Context) {
	now := nowISO()
	_, _ = c.db.ExecContext(ctx, `
		UPDATE lab_works
		SET status='needs_verification', pause_reason='服务重启导致后台执行中断，请确认现场后继续', updated_at=?
		WHERE status='running'`, now)
}

func (c *CoordinationStore) GetRedebateUsed(ctx context.Context, projectID string) int {
	var used int
	_ = c.db.QueryRowContext(ctx, `SELECT redebate_used FROM lab_project_runtime WHERE project_id=?`, projectID).Scan(&used)
	return used
}

func (c *CoordinationStore) IncrementRedebateUsed(ctx context.Context, projectID string) int {
	next := c.GetRedebateUsed(ctx, projectID) + 1
	now := nowISO()
	_, _ = c.db.ExecContext(ctx, `
		INSERT INTO lab_project_runtime (project_id, redebate_used, updated_at)
		VALUES (?, ?, ?)
		ON CONFLICT(project_id) DO UPDATE SET redebate_used=excluded.redebate_used, updated_at=excluded.updated_at`,
		projectID, next, now)
	return next
}

// Snapshot 返回指定课题的协调快照（用于 ProjectDetail 与 work_update SSE）。
func (c *CoordinationStore) Snapshot(ctx context.Context, projectID string) *LabCoordinationSnapshot {
	snap := &LabCoordinationSnapshot{
		Works:       []LabWork{},
		Calls:       []LabCall{},
		Waits:       []LabWait{},
		UnreadInbox: []LabInboxEntry{},
	}
	wRows, err := c.db.QueryContext(ctx, `
		SELECT work_id, work_ref, project_id, bot_role, kind, logical_address, status,
			parent_work_id, root_work_id, branch_id, title, revision,
			progress_signature, stagnation_count, pause_reason, result_summary, error_message,
			created_at, updated_at, finished_at
		FROM lab_works WHERE project_id=? ORDER BY created_at DESC LIMIT 40`, projectID)
	if err == nil {
		defer wRows.Close()
		for wRows.Next() {
			var w LabWork
			var roleStr string
			if wRows.Scan(&w.WorkID, &w.WorkRef, &w.ProjectID, &roleStr, &w.Kind, &w.LogicalAddress, &w.Status,
				&w.ParentWorkID, &w.RootWorkID, &w.BranchID, &w.Title, &w.Revision,
				&w.ProgressSignature, &w.StagnationCount, &w.PauseReason, &w.ResultSummary, &w.ErrorMessage,
				&w.CreatedAt, &w.UpdatedAt, &w.FinishedAt) == nil {
				w.BotRole = BotRole(roleStr)
				snap.Works = append(snap.Works, w)
				switch w.Status {
				case "running", "queued":
					snap.ActiveCount++
				case "waiting":
					snap.WaitingCount++
				case "paused", "needs_verification":
					snap.PausedCount++
					if snap.BlockedSummary == "" {
						snap.BlockedSummary = firstNonEmpty(w.PauseReason, w.Title)
					}
				}
			}
		}
	}

	cRows, err := c.db.QueryContext(ctx, `
		SELECT call_id, project_id, parent_work_id, child_work_id, caller_role, callee_role, return_address, status, result_summary, created_at, updated_at, settled_at
		FROM lab_calls WHERE project_id=? ORDER BY created_at DESC LIMIT 40`, projectID)
	if err == nil {
		defer cRows.Close()
		for cRows.Next() {
			var cl LabCall
			var callerStr, calleeStr string
			if cRows.Scan(&cl.CallID, &cl.ProjectID, &cl.ParentWorkID, &cl.ChildWorkID, &callerStr, &calleeStr, &cl.ReturnAddress, &cl.Status, &cl.ResultSummary, &cl.CreatedAt, &cl.UpdatedAt, &cl.SettledAt) == nil {
				cl.CallerRole = BotRole(callerStr)
				cl.CalleeRole = BotRole(calleeStr)
				snap.Calls = append(snap.Calls, cl)
			}
		}
	}

	wtRows, err := c.db.QueryContext(ctx, `
		SELECT wait_id, project_id, work_id, kind, target_id, target_work_id, status, resolution, created_at, updated_at, resolved_at
		FROM lab_waits WHERE project_id=? AND status='open' ORDER BY created_at DESC LIMIT 40`, projectID)
	if err == nil {
		defer wtRows.Close()
		for wtRows.Next() {
			var wt LabWait
			if wtRows.Scan(&wt.WaitID, &wt.ProjectID, &wt.WorkID, &wt.Kind, &wt.TargetID, &wt.TargetWorkID, &wt.Status, &wt.Resolution, &wt.CreatedAt, &wt.UpdatedAt, &wt.ResolvedAt) == nil {
				snap.Waits = append(snap.Waits, wt)
			}
		}
		snap.PendingWaits = len(snap.Waits)
	}

	iRows, err := c.db.QueryContext(ctx, `
		SELECT id, project_id, work_id, seq, kind, sender_role, recipient_role, call_id, wait_id, body, read_at, created_at
		FROM lab_inbox WHERE project_id=? AND read_at='' ORDER BY seq DESC LIMIT 20`, projectID)
	if err == nil {
		defer iRows.Close()
		for iRows.Next() {
			var e LabInboxEntry
			var sStr, rStr string
			if iRows.Scan(&e.ID, &e.ProjectID, &e.WorkID, &e.Seq, &e.Kind, &sStr, &rStr, &e.CallID, &e.WaitID, &e.Body, &e.ReadAt, &e.CreatedAt) == nil {
				e.SenderRole = BotRole(sStr)
				e.RecipientRole = BotRole(rStr)
				snap.UnreadInbox = append(snap.UnreadInbox, e)
			}
		}
	}
	return snap
}

func (c *CoordinationStore) emitWorkUpdate(ctx context.Context, projectID string) {
	if c.bus == nil || projectID == "" {
		return
	}
	snap := c.Snapshot(ctx, projectID)
	c.bus.Broadcast(LabEvent{
		Type:      "work_update",
		ProjectID: projectID,
		Payload:   snap,
	})
}
