package harness

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"sync"
)

// ApprovalRequest describes a write or command awaiting explicit user decision.
type ApprovalRequest struct {
	ID            string `json:"id"`
	ToolCallID    string `json:"toolCallId"`
	ToolName      string `json:"toolName"`
	Category      string `json:"category"` // "file_write" | "command"
	Kind          string `json:"kind"`     // "edit" | "write" | "command"
	SessionID     string `json:"sessionId,omitempty"`
	WorkspaceRoot string `json:"workspaceRoot"`
	Path          string `json:"path,omitempty"`
	Summary       string `json:"summary,omitempty"`
	Original      string `json:"original,omitempty"`
	Content       string `json:"content,omitempty"`
	Diff          string `json:"diff,omitempty"`
	Command       string `json:"command,omitempty"`
	Cwd           string `json:"cwd,omitempty"`
}

// ApprovalDecision represents the user's approval response.
type ApprovalDecision struct {
	Approved bool
	Scope    string // "once" | "session"
	Reason   string
}

type pendingApprovalEntry struct {
	req ApprovalRequest
	ch  chan ApprovalDecision
}

// ApprovalBroker coordinates interactive approvals and in-process grants.
type ApprovalBroker struct {
	mu      sync.Mutex
	pending map[string]pendingApprovalEntry
	grants  map[string]map[string]bool // sessionID -> category -> allowed
}

func NewApprovalBroker() *ApprovalBroker {
	return &ApprovalBroker{
		pending: map[string]pendingApprovalEntry{},
		grants:  map[string]map[string]bool{},
	}
}

func (b *ApprovalBroker) SeedSessionGrants(sessionID string, allowed map[string]bool) {
	if sessionID == "" || len(allowed) == 0 {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	table, ok := b.grants[sessionID]
	if !ok {
		table = map[string]bool{}
		b.grants[sessionID] = table
	}
	for k, v := range allowed {
		if v && k == ApprovalCategoryFileWrite {
			table[k] = true
		}
	}
}

func (b *ApprovalBroker) IsSessionAllowed(sessionID, category string) bool {
	if sessionID == "" || category == "" {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.grants[sessionID][category]
}

func (b *ApprovalBroker) SessionGrantsSnapshot(sessionID string) map[string]bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	table := b.grants[sessionID]
	if len(table) == 0 {
		return nil
	}
	out := make(map[string]bool, len(table))
	for k, v := range table {
		out[k] = v
	}
	return out
}

func newApprovalID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return "apr-" + hex.EncodeToString(b[:])
}

// Wait blocks until the approval is resolved or ctx is canceled.
func (b *ApprovalBroker) Wait(ctx context.Context, req ApprovalRequest, notify func(ApprovalRequest)) (ApprovalDecision, error) {
	if req.ID == "" {
		req.ID = newApprovalID()
	}
	if req.Category == "" {
		req.Category = ApprovalCategoryForTool(req.ToolName)
	}
	ch := make(chan ApprovalDecision, 1)
	b.mu.Lock()
	b.pending[req.ID] = pendingApprovalEntry{req: req, ch: ch}
	b.mu.Unlock()

	defer func() {
		b.mu.Lock()
		delete(b.pending, req.ID)
		b.mu.Unlock()
	}()

	if notify != nil {
		notify(req)
	}

	select {
	case decision := <-ch:
		return decision, nil
	case <-ctx.Done():
		return ApprovalDecision{}, ctx.Err()
	}
}

// Resolve delivers a user decision (and optional Always Allow scope) to a waiting approval request.
func (b *ApprovalBroker) Resolve(approvalID string, approved bool, scope, reason string) (ApprovalRequest, error) {
	b.mu.Lock()
	entry, ok := b.pending[approvalID]
	if ok && approved && scope == "session" && entry.req.SessionID != "" {
		cat := entry.req.Category
		if cat == "" {
			cat = ApprovalCategoryForTool(entry.req.ToolName)
		}
		table, exists := b.grants[entry.req.SessionID]
		if !exists {
			table = map[string]bool{}
			b.grants[entry.req.SessionID] = table
		}
		table[cat] = true
	}
	b.mu.Unlock()
	if !ok {
		return ApprovalRequest{}, errors.New("审批请求不存在或已过期")
	}
	if scope != "session" {
		scope = "once"
	}
	select {
	case entry.ch <- ApprovalDecision{Approved: approved, Scope: scope, Reason: reason}:
		return entry.req, nil
	default:
		return ApprovalRequest{}, errors.New("审批请求已处理")
	}
}
