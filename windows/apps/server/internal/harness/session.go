package harness

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	"cbctv2/server/internal/ai"
	"cbctv2/server/internal/appstate"
)

const (
	ApprovalCategoryFileWrite = "file_write"
	ApprovalCategoryCommand   = "command"
	MaxPersistedMessages      = 40
	MaxPersistedSessions      = 60
	harnessSessionsIndexKey   = "harness.sessions.index.v1"
)

func ApprovalCategoryForTool(toolName string) string {
	switch toolName {
	case "edit_file", "write_file":
		return ApprovalCategoryFileWrite
	case "run_command":
		return ApprovalCategoryCommand
	default:
		return toolName
	}
}

func NewSessionID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return "hs-" + hex.EncodeToString(b[:])
}

func sessionStateKey(id string) string {
	return "harness.session." + id
}

func persistedApprovalGrants(grants map[string]bool) map[string]bool {
	if grants[ApprovalCategoryFileWrite] {
		return map[string]bool{ApprovalCategoryFileWrite: true}
	}
	return nil
}

func hasTransientApprovalGrant(grants map[string]bool) bool {
	for category, allowed := range grants {
		if allowed && category != ApprovalCategoryFileWrite {
			return true
		}
	}
	return false
}

// SessionSummary is a lightweight entry in the persisted session index.
type SessionSummary struct {
	SessionID      string          `json:"sessionId"`
	WorkspaceRoot  string          `json:"workspaceRoot"`
	WorkspaceLabel string          `json:"workspaceLabel,omitempty"`
	ProjectID      string          `json:"projectId,omitempty"`
	PaperKey       string          `json:"paperKey,omitempty"`
	Mode           string          `json:"mode"`
	AlwaysAllow    map[string]bool `json:"alwaysAllow,omitempty"`
	TurnCount      int             `json:"turnCount"`
	UpdatedAt      string          `json:"updatedAt"`
}

// SessionRecord persists full multi-turn Harness tool messages and file-write grants across reloads.
type SessionRecord struct {
	SessionID      string           `json:"sessionId"`
	WorkspaceRoot  string           `json:"workspaceRoot"`
	WorkspaceLabel string           `json:"workspaceLabel,omitempty"`
	ProjectID      string           `json:"projectId,omitempty"`
	PaperKey       string           `json:"paperKey,omitempty"`
	Mode           string           `json:"mode"`
	AlwaysAllow    map[string]bool  `json:"alwaysAllow,omitempty"`
	Messages       []ai.ToolMessage `json:"messages,omitempty"`
	ToolTraces     []ToolTraceEvent `json:"toolTraces,omitempty"`
	TurnCount      int              `json:"turnCount"`
	UpdatedAt      string           `json:"updatedAt"`
}

// SessionStore persists Harness sessions via appstate.Store without altering SQLite schema.
type SessionStore struct {
	store *appstate.Store
	mu    sync.Mutex
	mem   map[string]SessionRecord
}

func NewSessionStore(store *appstate.Store) *SessionStore {
	return &SessionStore{
		store: store,
		mem:   map[string]SessionRecord{},
	}
}

func sanitizeSessionID(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 96 {
		return ""
	}
	for _, r := range trimmed {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			continue
		}
		return ""
	}
	return trimmed
}

// TrimToolMessages caps persisted ReAct history while keeping assistant(tool_calls)
// paired with their matching role:"tool" results and starting on a user turn.
func TrimToolMessages(msgs []ai.ToolMessage, keep int) []ai.ToolMessage {
	cleaned := sanitizeToolHistory(msgs)
	if keep <= 0 || len(cleaned) <= keep {
		return cleaned
	}
	start := len(cleaned) - keep
	for start < len(cleaned) && cleaned[start].Role != "user" {
		start++
	}
	if start >= len(cleaned) {
		for back := len(cleaned) - keep - 1; back >= 0; back-- {
			if cleaned[back].Role == "user" {
				start = back
				break
			}
		}
		if start >= len(cleaned) {
			return nil
		}
	}
	return append([]ai.ToolMessage(nil), cleaned[start:]...)
}

// TrimLastUserTurn removes the final user turn (and its tool/assistant replies)
// so regenerating an answer does not duplicate the preceding turn.
func TrimLastUserTurn(msgs []ai.ToolMessage) []ai.ToolMessage {
	cleaned := sanitizeToolHistory(msgs)
	for i := len(cleaned) - 1; i >= 0; i-- {
		if cleaned[i].Role == "user" {
			return append([]ai.ToolMessage(nil), cleaned[:i]...)
		}
	}
	return nil
}

// sanitizeToolHistory drops trailing/incomplete assistant(tool_calls) blocks
// that do not have matching tool result messages for every invoked tool call.
func sanitizeToolHistory(msgs []ai.ToolMessage) []ai.ToolMessage {
	if len(msgs) == 0 {
		return nil
	}
	out := make([]ai.ToolMessage, 0, len(msgs))
	for i := 0; i < len(msgs); i++ {
		m := msgs[i]
		if m.Role == "tool" {
			// Skip orphaned leading tool messages.
			continue
		}
		if m.Role == "assistant" && len(m.ToolCalls) > 0 {
			needed := make(map[string]bool, len(m.ToolCalls))
			for _, tc := range m.ToolCalls {
				if tc.ID != "" {
					needed[tc.ID] = false
				}
			}
			j := i + 1
			matched := make([]ai.ToolMessage, 0, len(m.ToolCalls))
			for j < len(msgs) && msgs[j].Role == "tool" {
				if _, ok := needed[msgs[j].ToolCallID]; ok {
					needed[msgs[j].ToolCallID] = true
				}
				matched = append(matched, msgs[j])
				j++
			}
			complete := len(matched) >= len(m.ToolCalls)
			for _, seen := range needed {
				if !seen {
					complete = false
					break
				}
			}
			if !complete {
				i = j - 1
				continue
			}
			out = append(out, m)
			out = append(out, matched...)
			i = j - 1
			continue
		}
		out = append(out, m)
	}
	return out
}

func (s *SessionStore) Load(ctx context.Context, sessionID string) (SessionRecord, bool, error) {
	id := sanitizeSessionID(sessionID)
	if id == "" {
		return SessionRecord{}, false, nil
	}
	if s.store == nil {
		s.mu.Lock()
		rec, ok := s.mem[id]
		if ok && hasTransientApprovalGrant(rec.AlwaysAllow) {
			rec.AlwaysAllow = persistedApprovalGrants(rec.AlwaysAllow)
			s.mem[id] = cloneSessionRecord(rec)
		}
		s.mu.Unlock()
		rec.AlwaysAllow = persistedApprovalGrants(rec.AlwaysAllow)
		return cloneSessionRecord(rec), ok, nil
	}
	rec, ok, err := appstate.Load[SessionRecord](ctx, s.store, sessionStateKey(id))
	if err != nil || !ok || rec.SessionID == "" {
		return SessionRecord{}, false, err
	}
	needsMigration := hasTransientApprovalGrant(rec.AlwaysAllow)
	rec.AlwaysAllow = persistedApprovalGrants(rec.AlwaysAllow)
	if needsMigration {
		_ = s.Save(ctx, rec)
	}
	return rec, true, nil
}

func (s *SessionStore) Save(ctx context.Context, rec SessionRecord) error {
	id := sanitizeSessionID(rec.SessionID)
	if id == "" {
		return fmt.Errorf("无效的 Harness 会话 ID")
	}
	rec.SessionID = id
	rec.AlwaysAllow = persistedApprovalGrants(rec.AlwaysAllow)
	rec.Messages = TrimToolMessages(rec.Messages, MaxPersistedMessages)
	if len(rec.ToolTraces) > 80 {
		rec.ToolTraces = append([]ToolTraceEvent(nil), rec.ToolTraces[len(rec.ToolTraces)-80:]...)
	}
	if rec.UpdatedAt == "" {
		rec.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	}
	if s.store == nil {
		s.mu.Lock()
		s.mem[id] = cloneSessionRecord(rec)
		s.mu.Unlock()
		return nil
	}
	if err := s.store.Update(ctx, sessionStateKey(id), func(_ []byte, _ bool) ([]byte, error) {
		return json.Marshal(rec)
	}); err != nil {
		return err
	}
	summary := SessionSummary{
		SessionID:      rec.SessionID,
		WorkspaceRoot:  rec.WorkspaceRoot,
		WorkspaceLabel: rec.WorkspaceLabel,
		ProjectID:      rec.ProjectID,
		PaperKey:       rec.PaperKey,
		Mode:           rec.Mode,
		AlwaysAllow:    rec.AlwaysAllow,
		TurnCount:      rec.TurnCount,
		UpdatedAt:      rec.UpdatedAt,
	}
	return s.store.Update(ctx, harnessSessionsIndexKey, func(cur []byte, exists bool) ([]byte, error) {
		var list []SessionSummary
		if exists && len(cur) > 0 {
			_ = json.Unmarshal(cur, &list)
		}
		filtered := make([]SessionSummary, 0, len(list)+1)
		filtered = append(filtered, summary)
		for _, item := range list {
			if item.SessionID != summary.SessionID {
				filtered = append(filtered, item)
			}
			if len(filtered) >= MaxPersistedSessions {
				break
			}
		}
		return json.Marshal(filtered)
	})
}

func (s *SessionStore) GrantAlwaysAllow(ctx context.Context, sessionID, category string) error {
	id := sanitizeSessionID(sessionID)
	if id == "" || strings.TrimSpace(category) == "" {
		return nil
	}
	if category != ApprovalCategoryFileWrite {
		return nil
	}
	if s.store == nil {
		s.mu.Lock()
		rec := s.mem[id]
		if rec.SessionID == "" {
			rec.SessionID = id
		}
		if rec.AlwaysAllow == nil {
			rec.AlwaysAllow = map[string]bool{}
		}
		rec.AlwaysAllow[category] = true
		rec.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
		s.mem[id] = cloneSessionRecord(rec)
		s.mu.Unlock()
		return nil
	}
	return s.store.Update(ctx, sessionStateKey(id), func(cur []byte, exists bool) ([]byte, error) {
		var rec SessionRecord
		if exists && len(cur) > 0 {
			_ = json.Unmarshal(cur, &rec)
		}
		if rec.SessionID == "" {
			rec.SessionID = id
		}
		if rec.AlwaysAllow == nil {
			rec.AlwaysAllow = map[string]bool{}
		}
		rec.AlwaysAllow[category] = true
		rec.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
		return json.Marshal(rec)
	})
}

func (s *SessionStore) List(ctx context.Context) ([]SessionSummary, error) {
	if s.store == nil {
		s.mu.Lock()
		defer s.mu.Unlock()
		out := make([]SessionSummary, 0, len(s.mem))
		for _, rec := range s.mem {
			out = append(out, SessionSummary{
				SessionID:      rec.SessionID,
				WorkspaceRoot:  rec.WorkspaceRoot,
				WorkspaceLabel: rec.WorkspaceLabel,
				ProjectID:      rec.ProjectID,
				PaperKey:       rec.PaperKey,
				Mode:           rec.Mode,
				AlwaysAllow:    persistedApprovalGrants(rec.AlwaysAllow),
				TurnCount:      rec.TurnCount,
				UpdatedAt:      rec.UpdatedAt,
			})
		}
		return out, nil
	}
	list, ok, err := appstate.Load[[]SessionSummary](ctx, s.store, harnessSessionsIndexKey)
	if err != nil || !ok {
		return []SessionSummary{}, err
	}
	for i := range list {
		list[i].AlwaysAllow = persistedApprovalGrants(list[i].AlwaysAllow)
	}
	return list, nil
}

func (s *SessionStore) Delete(ctx context.Context, sessionID string) error {
	id := sanitizeSessionID(sessionID)
	if id == "" {
		return nil
	}
	if s.store == nil {
		s.mu.Lock()
		delete(s.mem, id)
		s.mu.Unlock()
		return nil
	}
	_ = s.store.Update(ctx, sessionStateKey(id), func(_ []byte, _ bool) ([]byte, error) {
		return []byte("{}"), nil
	})
	return s.store.Update(ctx, harnessSessionsIndexKey, func(cur []byte, exists bool) ([]byte, error) {
		if !exists || len(cur) == 0 {
			return []byte("[]"), nil
		}
		var list []SessionSummary
		if json.Unmarshal(cur, &list) != nil {
			return []byte("[]"), nil
		}
		next := make([]SessionSummary, 0, len(list))
		for _, item := range list {
			if item.SessionID != id {
				next = append(next, item)
			}
		}
		return json.Marshal(next)
	})
}

func cloneSessionRecord(src SessionRecord) SessionRecord {
	cp := src
	if src.AlwaysAllow != nil {
		cp.AlwaysAllow = make(map[string]bool, len(src.AlwaysAllow))
		for k, v := range src.AlwaysAllow {
			cp.AlwaysAllow[k] = v
		}
	}
	if src.Messages != nil {
		cp.Messages = append([]ai.ToolMessage(nil), src.Messages...)
	}
	if src.ToolTraces != nil {
		cp.ToolTraces = append([]ToolTraceEvent(nil), src.ToolTraces...)
	}
	return cp
}
