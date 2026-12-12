package harness

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"
)

const MaxUndoSteps = 30

// UndoEntry stores pre-mutation file state for atomic rollback.
type UndoEntry struct {
	ID              string
	WorkspaceRoot   string
	RelPath         string
	AbsPath         string
	Summary         string
	ExistedBefore   bool
	PreviousContent []byte
	PreviousMode    os.FileMode
	AfterHash       string
	CreatedAt       time.Time
}

// UndoResult reports the effect of restoring the most recent edit/write.
type UndoResult struct {
	Undone    bool   `json:"undone"`
	Path      string `json:"path"`
	Summary   string `json:"summary"`
	Removed   bool   `json:"removed,omitempty"`
	Remaining int    `json:"remaining"`
}

// UndoManager maintains per-workspace 30-step undo stacks and read/write hashes
// for staleness protection.
type UndoManager struct {
	mu          sync.Mutex
	stacks      map[string][]UndoEntry
	knownHashes map[string]map[string]string // workspaceRoot -> relPath -> sha256
}

func NewUndoManager() *UndoManager {
	return &UndoManager{
		stacks:      map[string][]UndoEntry{},
		knownHashes: map[string]map[string]string{},
	}
}

func HashBytes(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func canonicalUndoRoot(workspaceRoot string) string {
	if resolved, err := ResolveWorkspaceRoot(workspaceRoot); err == nil {
		return resolved
	}
	return workspaceRoot
}

func (m *UndoManager) RecordHash(workspaceRoot, relPath string, data []byte) {
	root := canonicalUndoRoot(workspaceRoot)
	m.mu.Lock()
	defer m.mu.Unlock()
	table, ok := m.knownHashes[root]
	if !ok {
		table = map[string]string{}
		m.knownHashes[root] = table
	}
	table[relPath] = HashBytes(data)
}

func (m *UndoManager) KnownHash(workspaceRoot, relPath string) (string, bool) {
	root := canonicalUndoRoot(workspaceRoot)
	m.mu.Lock()
	defer m.mu.Unlock()
	table, ok := m.knownHashes[root]
	if !ok {
		return "", false
	}
	h, exists := table[relPath]
	return h, exists
}

func (m *UndoManager) Push(entry UndoEntry) int {
	entry.WorkspaceRoot = canonicalUndoRoot(entry.WorkspaceRoot)
	m.mu.Lock()
	defer m.mu.Unlock()
	if entry.ID == "" {
		var raw [6]byte
		_, _ = rand.Read(raw[:])
		entry.ID = "undo-" + hex.EncodeToString(raw[:])
	}
	if entry.CreatedAt.IsZero() {
		entry.CreatedAt = time.Now().UTC()
	}
	stack := append(m.stacks[entry.WorkspaceRoot], entry)
	if len(stack) > MaxUndoSteps {
		stack = stack[len(stack)-MaxUndoSteps:]
	}
	m.stacks[entry.WorkspaceRoot] = stack
	return len(stack)
}

func (m *UndoManager) Count(workspaceRoot string) int {
	root := canonicalUndoRoot(workspaceRoot)
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.stacks[root])
}

func (m *UndoManager) UndoLast(workspaceRoot string) (UndoResult, error) {
	resolvedRoot, err := ResolveWorkspaceRoot(workspaceRoot)
	if err != nil {
		return UndoResult{}, err
	}

	m.mu.Lock()
	stack := m.stacks[resolvedRoot]
	if len(stack) == 0 {
		m.mu.Unlock()
		return UndoResult{}, errors.New("当前工作区没有可撤销的修改")
	}
	entry := stack[len(stack)-1]
	m.stacks[resolvedRoot] = stack[:len(stack)-1]
	remaining := len(m.stacks[resolvedRoot])
	m.mu.Unlock()

	if !entry.ExistedBefore {
		if rmErr := os.Remove(entry.AbsPath); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			return UndoResult{}, fmt.Errorf("撤销删除新建文件失败: %w", rmErr)
		}
		m.mu.Lock()
		if table, ok := m.knownHashes[resolvedRoot]; ok {
			delete(table, entry.RelPath)
		}
		m.mu.Unlock()
		return UndoResult{
			Undone:    true,
			Path:      entry.RelPath,
			Summary:   entry.Summary,
			Removed:   true,
			Remaining: remaining,
		}, nil
	}

	mode := entry.PreviousMode
	if mode == 0 {
		mode = 0o644
	}
	if writeErr := atomicWriteFile(entry.AbsPath, entry.PreviousContent, mode); writeErr != nil {
		return UndoResult{}, fmt.Errorf("撤销恢复文件失败: %w", writeErr)
	}
	m.RecordHash(resolvedRoot, entry.RelPath, entry.PreviousContent)
	return UndoResult{
		Undone:    true,
		Path:      entry.RelPath,
		Summary:   entry.Summary,
		Remaining: remaining,
	}, nil
}

// atomicWriteFile writes to a sibling temporary file and atomically renames over target.
func atomicWriteFile(target string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(target)
	tmp, err := os.CreateTemp(dir, ".readx-harness-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, target); err != nil {
		return err
	}
	cleanup = false
	return nil
}
