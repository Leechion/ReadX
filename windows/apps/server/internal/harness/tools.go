package harness

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"cbctv2/server/internal/ai"
	"cbctv2/server/internal/proctree"
	"golang.org/x/text/encoding/simplifiedchinese"
)

const (
	MaxReadBytes      = 512 << 10 // 512 KiB single-read cap
	MaxWriteBytes     = 4 << 20   // 4 MiB single-write cap
	MaxListEntries    = 400
	MaxListDepth      = 6
	MaxGrepMatches    = 80
	MaxGrepFileBytes  = 1 << 20 // 1 MiB
	MaxCommandOutput  = 32 << 10
	DefaultCmdTimeout = 30 * time.Second
	MaxCmdTimeout     = 120 * time.Second
)

var ignoredDirs = map[string]bool{
	".git":         true,
	"node_modules": true,
	"target":       true,
	"dist":         true,
	".next":        true,
	"build":        true,
	"__pycache__":  true,
}

func filteredCommandEnvironment(environ []string) []string {
	filtered := make([]string, 0, len(environ))
	for _, entry := range environ {
		key, _, ok := strings.Cut(entry, "=")
		if !ok || sensitiveCommandEnvironmentKey(key) {
			continue
		}
		filtered = append(filtered, entry)
	}
	return filtered
}

func sensitiveCommandEnvironmentKey(key string) bool {
	key = strings.ToUpper(key)
	if strings.HasPrefix(key, "CBCT_") {
		return true
	}
	for _, marker := range []string{
		"API_KEY", "APIKEY", "ACCESS_KEY", "TOKEN", "SECRET", "PASSWORD", "PASSWD",
		"CREDENTIAL", "PRIVATE_KEY", "SSH_AUTH_SOCK", "SSH_AGENT_PID", "OPENAI",
		"ANTHROPIC", "MINERU", "PADDLE", "WORKBUDDY", "ELECTRON_RUN_AS_NODE", "NODE_OPTIONS",
	} {
		if strings.Contains(key, marker) {
			return true
		}
	}
	return false
}

// ToolSpecs returns JSON Schemas for the 6 core ReadX Harness workspace tools.
func ToolSpecs() []ai.ToolSpec {
	return []ai.ToolSpec{
		{
			Name:        "read_file",
			Description: "Read a text file inside the workspace by 1-based line numbers (up to 512 KiB per call).",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path":       map[string]any{"type": "string", "description": "Relative file path inside workspace."},
					"start_line": map[string]any{"type": "integer", "description": "Optional 1-based start line (default 1)."},
					"end_line":   map[string]any{"type": "integer", "description": "Optional 1-based inclusive end line (default 250)."},
				},
				"required": []string{"path"},
			},
		},
		{
			Name:        "list_dir",
			Description: "Recursively list directories and files inside the workspace, skipping .git, node_modules, target, and dist.",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path":      map[string]any{"type": "string", "description": "Optional relative directory (default '.')."},
					"max_depth": map[string]any{"type": "integer", "description": "Optional recursion depth (1..6, default 3)."},
				},
			},
		},
		{
			Name:        "grep_search",
			Description: "Search text or regex patterns across workspace files, returning path:line: snippet.",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"pattern": map[string]any{"type": "string", "description": "Search pattern (regex or substring)."},
					"path":    map[string]any{"type": "string", "description": "Optional relative directory or file path (default '.')."},
					"glob":    map[string]any{"type": "string", "description": "Optional filename filter like *.tex or *.ts."},
					"regex":   map[string]any{"type": "boolean", "description": "Whether pattern is regex (default false = literal)."},
				},
				"required": []string{"pattern"},
			},
		},
		{
			Name:        "edit_file",
			Description: "Replace one exact unique old_string with new_string inside a workspace file atomically.",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path":       map[string]any{"type": "string", "description": "Relative file path inside workspace."},
					"old_string": map[string]any{"type": "string", "description": "Exact existing snippet (must match uniquely)."},
					"new_string": map[string]any{"type": "string", "description": "Replacement snippet."},
					"summary":    map[string]any{"type": "string", "description": "Short summary of the change."},
				},
				"required": []string{"path", "old_string", "new_string"},
			},
		},
		{
			Name:        "write_file",
			Description: "Create a new file or overwrite an existing file inside the workspace atomically (refuses stale external edits).",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path":    map[string]any{"type": "string", "description": "Relative file path inside workspace."},
					"content": map[string]any{"type": "string", "description": "Full file contents to write."},
					"summary": map[string]any{"type": "string", "description": "Short summary of the change."},
				},
				"required": []string{"path", "content"},
			},
		},
		{
			Name:        "run_command",
			Description: "Execute a shell command in workspaceRoot with bounded timeout and process-tree cleanup. Uses the current user permissions and is not OS-sandboxed by ReadX; approval is required unless granted for the current running session.",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"command":     map[string]any{"type": "string", "description": "Shell command to run in workspaceRoot."},
					"timeout_sec": map[string]any{"type": "integer", "description": "Optional timeout in seconds (1..120, default 30)."},
				},
				"required": []string{"command"},
			},
		},
	}
}

type ToolOutcome struct {
	Output        string
	Locations     []string
	IsError       bool
	Mutated       bool
	UndoRemaining int
	Rejected      bool
}

func (o ToolOutcome) toolError(msg string) ToolOutcome {
	o.Output = msg
	o.IsError = true
	return o
}

func execReadFile(workspaceRoot string, undo *UndoManager, argsJSON string) ToolOutcome {
	var args struct {
		Path      string `json:"path"`
		StartLine int    `json:"start_line"`
		EndLine   int    `json:"end_line"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return ToolOutcome{}.toolError("read_file 参数不是合法 JSON: " + err.Error())
	}
	rel, abs, err := ResolveInWorkspace(workspaceRoot, args.Path, false, false)
	if err != nil {
		return ToolOutcome{}.toolError(err.Error())
	}
	info, err := os.Stat(abs)
	if err != nil {
		return ToolOutcome{}.toolError("读取失败: " + err.Error())
	}
	if info.IsDir() {
		return ToolOutcome{}.toolError("目标是目录，请使用 list_dir")
	}
	if info.Size() > MaxReadBytes {
		return ToolOutcome{}.toolError(fmt.Sprintf("文件大小 %d 字节超过单次读取上限 %d KiB，请缩小范围或 grep_search", info.Size(), MaxReadBytes>>10))
	}
	data, err := os.ReadFile(abs)
	if err != nil {
		return ToolOutcome{}.toolError("读取文件失败: " + err.Error())
	}
	if len(data) > MaxReadBytes {
		return ToolOutcome{}.toolError("文件超过 512 KiB 单次读取上限")
	}
	if bytes.IndexByte(data, 0) >= 0 {
		return ToolOutcome{}.toolError("目标似乎是二进制文件，无法按文本读取")
	}
	if undo != nil {
		undo.RecordHash(workspaceRoot, rel, data)
	}

	lines := strings.Split(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n")
	start := args.StartLine
	if start < 1 {
		start = 1
	}
	end := args.EndLine
	if end < start {
		end = start + 249
	}
	if start > len(lines) {
		return ToolOutcome{
			Output:    fmt.Sprintf("文件 %s 共 %d 行，请求的起始行 %d 超出范围。", rel, len(lines), start),
			Locations: []string{rel},
		}
	}
	if end > len(lines) {
		end = len(lines)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "File: %s (lines %d-%d of %d)\n", rel, start, end, len(lines))
	for i := start; i <= end; i++ {
		fmt.Fprintf(&b, "L%d: %s\n", i, lines[i-1])
	}
	return ToolOutcome{
		Output:    b.String(),
		Locations: []string{fmt.Sprintf("%s:%d", rel, start)},
	}
}

func execListDir(workspaceRoot, argsJSON string) ToolOutcome {
	var args struct {
		Path     string `json:"path"`
		MaxDepth int    `json:"max_depth"`
	}
	if strings.TrimSpace(argsJSON) != "" {
		if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
			return ToolOutcome{}.toolError("list_dir 参数不是合法 JSON: " + err.Error())
		}
	}
	rel, abs, err := ResolveInWorkspace(workspaceRoot, args.Path, false, true)
	if err != nil {
		return ToolOutcome{}.toolError(err.Error())
	}
	maxDepth := args.MaxDepth
	if maxDepth <= 0 {
		maxDepth = 3
	}
	if maxDepth > MaxListDepth {
		maxDepth = MaxListDepth
	}

	var entries []string
	truncated := false
	_ = filepath.WalkDir(abs, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if p == abs {
			return nil
		}
		name := d.Name()
		if d.IsDir() && ignoredDirs[name] {
			return filepath.SkipDir
		}
		subRel, _ := filepath.Rel(abs, p)
		subSlash := filepath.ToSlash(subRel)
		depth := strings.Count(subSlash, "/") + 1
		if depth > maxDepth {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if len(entries) >= MaxListEntries {
			truncated = true
			return fs.SkipAll
		}
		suffix := ""
		if d.IsDir() {
			suffix = "/"
		}
		entries = append(entries, subSlash+suffix)
		return nil
	})
	sort.Strings(entries)
	var b strings.Builder
	fmt.Fprintf(&b, "Directory: %s (%d entries", rel, len(entries))
	if truncated {
		b.WriteString(", truncated")
	}
	b.WriteString(")\n")
	for _, e := range entries {
		b.WriteString(e)
		b.WriteByte('\n')
	}
	locs := entries
	if len(locs) > 6 {
		locs = locs[:6]
	}
	return ToolOutcome{Output: b.String(), Locations: locs}
}

func execGrepSearch(workspaceRoot, argsJSON string) ToolOutcome {
	var args struct {
		Pattern string `json:"pattern"`
		Path    string `json:"path"`
		Glob    string `json:"glob"`
		Regex   bool   `json:"regex"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return ToolOutcome{}.toolError("grep_search 参数不是合法 JSON: " + err.Error())
	}
	pattern := strings.TrimSpace(args.Pattern)
	if pattern == "" {
		return ToolOutcome{}.toolError("grep_search 需要非空 pattern")
	}
	_, abs, err := ResolveInWorkspace(workspaceRoot, args.Path, false, true)
	if err != nil {
		return ToolOutcome{}.toolError(err.Error())
	}
	var re *regexp.Regexp
	if args.Regex {
		re, err = regexp.Compile(pattern)
		if err != nil {
			return ToolOutcome{}.toolError("无效正则表达式: " + err.Error())
		}
	}
	lowerPattern := strings.ToLower(pattern)

	var hits []string
	var locs []string
	rootResolved, rootErr := ResolveWorkspaceRoot(workspaceRoot)
	if rootErr != nil {
		return ToolOutcome{}.toolError(rootErr.Error())
	}

	scanFile := func(filePath string) {
		if len(hits) >= MaxGrepMatches {
			return
		}
		if args.Glob != "" {
			matched, mErr := filepath.Match(args.Glob, filepath.Base(filePath))
			if mErr != nil || !matched {
				return
			}
		}
		info, sErr := os.Lstat(filePath)
		if sErr != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Size() > MaxGrepFileBytes {
			return
		}
		if err := ensureWithinRoot(rootResolved, filePath, false); err != nil {
			return
		}
		file, openErr := os.Open(filePath)
		if openErr != nil {
			return
		}
		defer file.Close()
		openedInfo, statErr := file.Stat()
		if statErr != nil || !os.SameFile(info, openedInfo) || !openedInfo.Mode().IsRegular() || openedInfo.Size() > MaxGrepFileBytes {
			return
		}
		data, rErr := io.ReadAll(io.LimitReader(file, MaxGrepFileBytes+1))
		if rErr != nil || len(data) > MaxGrepFileBytes || bytes.IndexByte(data, 0) >= 0 {
			return
		}
		rel, _ := filepath.Rel(rootResolved, filePath)
		relSlash := filepath.ToSlash(rel)
		scanner := bufio.NewScanner(bytes.NewReader(data))
		scanner.Buffer(make([]byte, 0, 16*1024), 512*1024)
		lineNo := 0
		for scanner.Scan() {
			lineNo++
			line := scanner.Text()
			matched := false
			if re != nil {
				matched = re.MatchString(line)
			} else {
				matched = strings.Contains(strings.ToLower(line), lowerPattern)
			}
			if !matched {
				continue
			}
			snippet := strings.TrimSpace(line)
			if len([]rune(snippet)) > 160 {
				snippet = string([]rune(snippet)[:160]) + "…"
			}
			loc := fmt.Sprintf("%s:%d", relSlash, lineNo)
			hits = append(hits, fmt.Sprintf("%s: %s", loc, snippet))
			if len(locs) < 6 {
				locs = append(locs, loc)
			}
			if len(hits) >= MaxGrepMatches {
				return
			}
		}
	}

	info, sErr := os.Stat(abs)
	if sErr == nil && !info.IsDir() {
		scanFile(abs)
	} else {
		_ = filepath.WalkDir(abs, func(p string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return nil
			}
			if d.Type()&fs.ModeSymlink != 0 {
				return nil
			}
			if d.IsDir() {
				if p != abs && ignoredDirs[d.Name()] {
					return filepath.SkipDir
				}
				return nil
			}
			scanFile(p)
			if len(hits) >= MaxGrepMatches {
				return fs.SkipAll
			}
			return nil
		})
	}
	if len(hits) == 0 {
		return ToolOutcome{Output: "未检索到匹配结果：" + pattern}
	}
	return ToolOutcome{Output: strings.Join(hits, "\n"), Locations: locs}
}

func buildSimpleDiff(path, before, after string) string {
	bLines := strings.Split(strings.ReplaceAll(before, "\r\n", "\n"), "\n")
	aLines := strings.Split(strings.ReplaceAll(after, "\r\n", "\n"), "\n")
	var out strings.Builder
	fmt.Fprintf(&out, "--- %s (before)\n+++ %s (after)\n", path, path)
	prefix := 0
	for prefix < len(bLines) && prefix < len(aLines) && bLines[prefix] == aLines[prefix] {
		prefix++
	}
	suffix := 0
	for suffix < len(bLines)-prefix && suffix < len(aLines)-prefix &&
		bLines[len(bLines)-1-suffix] == aLines[len(aLines)-1-suffix] {
		suffix++
	}
	ctxStart := prefix - 2
	if ctxStart < 0 {
		ctxStart = 0
	}
	bEnd := len(bLines) - suffix
	aEnd := len(aLines) - suffix
	for i := ctxStart; i < prefix; i++ {
		out.WriteString("  " + bLines[i] + "\n")
	}
	for i := prefix; i < bEnd && out.Len() < 12000; i++ {
		out.WriteString("- " + bLines[i] + "\n")
	}
	for i := prefix; i < aEnd && out.Len() < 12000; i++ {
		out.WriteString("+ " + aLines[i] + "\n")
	}
	return out.String()
}

func execEditFile(
	ctx context.Context,
	workspaceRoot string,
	undo *UndoManager,
	broker *ApprovalBroker,
	sessionID string,
	mode string,
	toolCallID string,
	argsJSON string,
	onApproval func(ApprovalRequest),
) ToolOutcome {
	if mode == ModeReadonly {
		return ToolOutcome{}.toolError("当前为只读模式，禁止修改文件")
	}
	var args struct {
		Path      string `json:"path"`
		OldString string `json:"old_string"`
		NewString string `json:"new_string"`
		Summary   string `json:"summary"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return ToolOutcome{}.toolError("edit_file 参数不是合法 JSON: " + err.Error())
	}
	if args.OldString == "" {
		return ToolOutcome{}.toolError("edit_file 的 old_string 不能为空")
	}
	rel, abs, err := ResolveInWorkspace(workspaceRoot, args.Path, false, false)
	if err != nil {
		return ToolOutcome{}.toolError(err.Error())
	}
	info, err := os.Stat(abs)
	if err != nil {
		return ToolOutcome{}.toolError("读取目标文件失败: " + err.Error())
	}
	origBytes, err := os.ReadFile(abs)
	if err != nil {
		return ToolOutcome{}.toolError("读取目标文件失败: " + err.Error())
	}
	origText := string(origBytes)
	count := strings.Count(origText, args.OldString)
	usedCRLFNormalize := false
	if count == 0 && strings.Contains(origText, "\r\n") {
		normOrig := strings.ReplaceAll(origText, "\r\n", "\n")
		normOld := strings.ReplaceAll(args.OldString, "\r\n", "\n")
		count = strings.Count(normOrig, normOld)
		usedCRLFNormalize = count == 1
	}
	if count == 0 {
		return ToolOutcome{}.toolError("未在文件中找到匹配的 old_string，请先用 read_file 确认精确原文")
	}
	if count > 1 {
		return ToolOutcome{}.toolError(fmt.Sprintf("old_string 在文件中匹配到 %d 处，必须包含更多上下文以确保唯一匹配", count))
	}

	var updatedText string
	if usedCRLFNormalize {
		normOrig := strings.ReplaceAll(origText, "\r\n", "\n")
		normOld := strings.ReplaceAll(args.OldString, "\r\n", "\n")
		normNew := strings.ReplaceAll(args.NewString, "\r\n", "\n")
		replaced := strings.Replace(normOrig, normOld, normNew, 1)
		updatedText = strings.ReplaceAll(replaced, "\n", "\r\n")
	} else {
		updatedText = strings.Replace(origText, args.OldString, args.NewString, 1)
	}
	summary := strings.TrimSpace(args.Summary)
	if summary == "" {
		summary = "局部编辑 " + rel
	}

	if mode != ModeAuto && (broker == nil || !broker.IsSessionAllowed(sessionID, ApprovalCategoryFileWrite)) {
		if broker == nil {
			return ToolOutcome{}.toolError("未配置审批通道，Ask 模式下拒绝静默写盘")
		}
		decision, wErr := broker.Wait(ctx, ApprovalRequest{
			ToolCallID:    toolCallID,
			ToolName:      "edit_file",
			Category:      ApprovalCategoryFileWrite,
			Kind:          "edit",
			SessionID:     sessionID,
			WorkspaceRoot: workspaceRoot,
			Path:          rel,
			Summary:       summary,
			Original:      origText,
			Content:       updatedText,
			Diff:          buildSimpleDiff(rel, origText, updatedText),
		}, onApproval)
		if wErr != nil {
			return ToolOutcome{}.toolError("审批已取消: " + wErr.Error())
		}
		if !decision.Approved {
			reason := strings.TrimSpace(decision.Reason)
			if reason == "" {
				reason = "用户拒绝了本次文件编辑"
			}
			return ToolOutcome{Output: reason, Rejected: true, IsError: true, Locations: []string{rel}}
		}
		// Re-check disk before atomic write in case external edits happened during approval.
		latest, rErr := os.ReadFile(abs)
		if rErr != nil || !bytes.Equal(latest, origBytes) {
			return ToolOutcome{}.toolError("等待审批期间目标文件已在磁盘发生变更，已取消写入以避免覆盖")
		}
	}

	nextBytes := []byte(updatedText)
	if len(nextBytes) > MaxWriteBytes {
		return ToolOutcome{}.toolError("编辑后文件超过大小上限")
	}
	remaining := 0
	if undo != nil {
		remaining = undo.Push(UndoEntry{
			WorkspaceRoot:   workspaceRoot,
			RelPath:         rel,
			AbsPath:         abs,
			Summary:         summary,
			ExistedBefore:   true,
			PreviousContent: origBytes,
			PreviousMode:    info.Mode().Perm(),
			AfterHash:       HashBytes(nextBytes),
		})
	}
	if err := atomicWriteFile(abs, nextBytes, info.Mode().Perm()); err != nil {
		return ToolOutcome{}.toolError("原子写入失败: " + err.Error())
	}
	if undo != nil {
		undo.RecordHash(workspaceRoot, rel, nextBytes)
	}
	return ToolOutcome{
		Output:        fmt.Sprintf("已成功编辑 %s（可用撤销栈步数：%d）", rel, remaining),
		Locations:     []string{rel},
		Mutated:       true,
		UndoRemaining: remaining,
	}
}

func execWriteFile(
	ctx context.Context,
	workspaceRoot string,
	undo *UndoManager,
	broker *ApprovalBroker,
	sessionID string,
	mode string,
	toolCallID string,
	argsJSON string,
	onApproval func(ApprovalRequest),
) ToolOutcome {
	if mode == ModeReadonly {
		return ToolOutcome{}.toolError("当前为只读模式，禁止写入文件")
	}
	var args struct {
		Path    string `json:"path"`
		Content string `json:"content"`
		Summary string `json:"summary"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return ToolOutcome{}.toolError("write_file 参数不是合法 JSON: " + err.Error())
	}
	if len(args.Content) > MaxWriteBytes {
		return ToolOutcome{}.toolError("写入内容超过 4 MiB 上限")
	}
	rel, abs, err := ResolveInWorkspace(workspaceRoot, args.Path, true, false)
	if err != nil {
		return ToolOutcome{}.toolError(err.Error())
	}

	existed := false
	var prevBytes []byte
	var prevMode os.FileMode = 0o644
	if info, sErr := os.Stat(abs); sErr == nil {
		if info.IsDir() {
			return ToolOutcome{}.toolError("目标路径是一个目录，无法覆写")
		}
		existed = true
		prevMode = info.Mode().Perm()
		prevBytes, err = os.ReadFile(abs)
		if err != nil {
			return ToolOutcome{}.toolError("读取原文件失败: " + err.Error())
		}
		if undo != nil {
			if known, ok := undo.KnownHash(workspaceRoot, rel); ok && known != HashBytes(prevBytes) {
				return ToolOutcome{}.toolError("拒绝覆写：文件自上次读取后已被外部程序修改，请先 read_file 检查最新内容")
			}
		}
	} else if !errors.Is(sErr, os.ErrNotExist) {
		return ToolOutcome{}.toolError("检查目标文件失败: " + sErr.Error())
	}

	summary := strings.TrimSpace(args.Summary)
	if summary == "" {
		if existed {
			summary = "覆写文件 " + rel
		} else {
			summary = "新建文件 " + rel
		}
	}

	if mode != ModeAuto && (broker == nil || !broker.IsSessionAllowed(sessionID, ApprovalCategoryFileWrite)) {
		if broker == nil {
			return ToolOutcome{}.toolError("未配置审批通道，Ask 模式下拒绝静默写盘")
		}
		decision, wErr := broker.Wait(ctx, ApprovalRequest{
			ToolCallID:    toolCallID,
			ToolName:      "write_file",
			Category:      ApprovalCategoryFileWrite,
			Kind:          "write",
			SessionID:     sessionID,
			WorkspaceRoot: workspaceRoot,
			Path:          rel,
			Summary:       summary,
			Original:      string(prevBytes),
			Content:       args.Content,
			Diff:          buildSimpleDiff(rel, string(prevBytes), args.Content),
		}, onApproval)
		if wErr != nil {
			return ToolOutcome{}.toolError("审批已取消: " + wErr.Error())
		}
		if !decision.Approved {
			reason := strings.TrimSpace(decision.Reason)
			if reason == "" {
				reason = "用户拒绝了本次写盘操作"
			}
			return ToolOutcome{Output: reason, Rejected: true, IsError: true, Locations: []string{rel}}
		}
		// Re-check staleness after approval wait.
		if existed {
			latest, rErr := os.ReadFile(abs)
			if rErr != nil || !bytes.Equal(latest, prevBytes) {
				return ToolOutcome{}.toolError("等待审批期间目标文件已被外部修改，已拒绝覆盖")
			}
		} else if _, sErr := os.Stat(abs); sErr == nil {
			return ToolOutcome{}.toolError("等待审批期间外部已创建同名文件，已停止写入")
		}
	}

	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		return ToolOutcome{}.toolError("创建父目录失败: " + err.Error())
	}
	nextBytes := []byte(args.Content)
	remaining := 0
	if undo != nil {
		remaining = undo.Push(UndoEntry{
			WorkspaceRoot:   workspaceRoot,
			RelPath:         rel,
			AbsPath:         abs,
			Summary:         summary,
			ExistedBefore:   existed,
			PreviousContent: prevBytes,
			PreviousMode:    prevMode,
			AfterHash:       HashBytes(nextBytes),
		})
	}
	if err := atomicWriteFile(abs, nextBytes, prevMode); err != nil {
		return ToolOutcome{}.toolError("原子写盘失败: " + err.Error())
	}
	if undo != nil {
		undo.RecordHash(workspaceRoot, rel, nextBytes)
	}
	action := "新建"
	if existed {
		action = "写入"
	}
	return ToolOutcome{
		Output:        fmt.Sprintf("已%s %s（%d 字节，可撤销步数：%d）", action, rel, len(nextBytes), remaining),
		Locations:     []string{rel},
		Mutated:       true,
		UndoRemaining: remaining,
	}
}

func execRunCommand(
	ctx context.Context,
	workspaceRoot string,
	broker *ApprovalBroker,
	sessionID string,
	mode string,
	toolCallID string,
	argsJSON string,
	onApproval func(ApprovalRequest),
	onLog func(tail string),
) ToolOutcome {
	if mode == ModeReadonly {
		return ToolOutcome{}.toolError("当前为只读模式，禁止执行终端命令")
	}
	var args struct {
		Command    string `json:"command"`
		TimeoutSec int    `json:"timeout_sec"`
	}
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return ToolOutcome{}.toolError("run_command 参数不是合法 JSON: " + err.Error())
	}
	command := strings.TrimSpace(args.Command)
	if command == "" {
		return ToolOutcome{}.toolError("command 不能为空")
	}
	rootResolved, err := ResolveWorkspaceRoot(workspaceRoot)
	if err != nil {
		return ToolOutcome{}.toolError(err.Error())
	}

	if broker == nil || !broker.IsSessionAllowed(sessionID, ApprovalCategoryCommand) {
		if broker == nil {
			return ToolOutcome{}.toolError("未配置审批通道，拒绝静默执行终端命令")
		}
		decision, wErr := broker.Wait(ctx, ApprovalRequest{
			ToolCallID:    toolCallID,
			ToolName:      "run_command",
			Category:      ApprovalCategoryCommand,
			Kind:          "command",
			SessionID:     sessionID,
			WorkspaceRoot: rootResolved,
			Command:       command,
			Cwd:           rootResolved,
			Summary:       "执行终端命令：" + command,
		}, onApproval)
		if wErr != nil {
			return ToolOutcome{}.toolError("命令审批已取消: " + wErr.Error())
		}
		if !decision.Approved {
			reason := strings.TrimSpace(decision.Reason)
			if reason == "" {
				reason = "用户拒绝执行此命令"
			}
			return ToolOutcome{Output: reason, Rejected: true, IsError: true}
		}
	}

	timeout := DefaultCmdTimeout
	if args.TimeoutSec > 0 {
		timeout = time.Duration(args.TimeoutSec) * time.Second
		if timeout > MaxCmdTimeout {
			timeout = MaxCmdTimeout
		}
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var cmd *exec.Cmd
	if runtime.GOOS == "windows" {
		cmd = exec.CommandContext(runCtx, "cmd.exe", "/c", command)
	} else {
		cmd = exec.CommandContext(runCtx, "sh", "-c", command)
	}
	cmd.Dir = rootResolved
	cmd.Env = filteredCommandEnvironment(os.Environ())
	proctree.Configure(cmd)

	outBuf := cappedBuffer{
		limit:   MaxCommandOutput,
		onFlush: onLog,
	}
	cmd.Stdout = &outBuf
	cmd.Stderr = &outBuf

	started := time.Now()
	runErr := cmd.Run()
	elapsed := time.Since(started).Round(time.Millisecond)
	output := outBuf.String()

	if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
		return ToolOutcome{
			Output:  fmt.Sprintf("命令超时（%s）并已终止进程树：\n%s", timeout, output),
			IsError: true,
		}
	}
	if errors.Is(runCtx.Err(), context.Canceled) {
		return ToolOutcome{
			Output:  fmt.Sprintf("命令已中断并终止进程树：\n%s", output),
			IsError: true,
		}
	}
	if runErr != nil {
		exitCode := -1
		var exitErr *exec.ExitError
		if errors.As(runErr, &exitErr) {
			exitCode = exitErr.ExitCode()
		}
		return ToolOutcome{
			Output:  fmt.Sprintf("命令退出码 %d（耗时 %s）：\n%s", exitCode, elapsed, output),
			IsError: true,
		}
	}
	if strings.TrimSpace(output) == "" {
		output = "(无输出)"
	}
	return ToolOutcome{
		Output: fmt.Sprintf("命令执行成功（exit 0，耗时 %s）：\n%s", elapsed, output),
	}
}

type cappedBuffer struct {
	mu        sync.Mutex
	buf       bytes.Buffer
	limit     int
	truncated bool
	lastEmit  time.Time
	onFlush   func(tail string)
}

func (b *cappedBuffer) Write(p []byte) (int, error) {
	var preview string
	shouldEmit := false

	b.mu.Lock()
	if b.buf.Len() < b.limit {
		remain := b.limit - b.buf.Len()
		if len(p) <= remain {
			_, _ = b.buf.Write(p)
		} else {
			_, _ = b.buf.Write(p[:remain])
			b.truncated = true
		}
	} else {
		b.truncated = true
	}
	if b.onFlush != nil && time.Since(b.lastEmit) >= 120*time.Millisecond {
		b.lastEmit = time.Now()
		preview = tailRunes(decodeConsoleBytes(b.buf.Bytes()), 600)
		shouldEmit = preview != ""
	}
	b.mu.Unlock()

	if shouldEmit {
		b.onFlush(preview)
	}
	return len(p), nil
}

func (b *cappedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	text := decodeConsoleBytes(b.buf.Bytes())
	if b.truncated {
		text += "\n...[output truncated at 32 KiB]"
	}
	return text
}

func trimIncompleteUTF8Tail(raw []byte) []byte {
	n := len(raw)
	for i := 1; i <= 3 && i <= n; i++ {
		b := raw[n-i]
		if b < 0x80 {
			return raw
		}
		if b >= 0xC0 {
			if !utf8.FullRune(raw[n-i:]) {
				return raw[:n-i]
			}
			return raw
		}
	}
	return raw
}

// decodeConsoleBytes decodes streamed or captured console bytes into valid UTF-8,
// converting non-UTF-8 lines (such as Windows cmd.exe GBK/CP936 error output) line-by-line
// so UTF-8 tool output and GBK shell messages never turn into U+FFFD mojibake.
func decodeConsoleBytes(raw []byte) string {
	if len(raw) == 0 {
		return ""
	}
	trimmed := trimIncompleteUTF8Tail(raw)
	if utf8.Valid(trimmed) {
		return string(trimmed)
	}
	var out strings.Builder
	out.Grow(len(trimmed))
	start := 0
	for i := 0; i <= len(trimmed); i++ {
		if i < len(trimmed) && trimmed[i] != '\n' {
			continue
		}
		end := i
		if i < len(trimmed) {
			end = i + 1
		}
		line := trimmed[start:end]
		start = end
		if len(line) == 0 {
			continue
		}
		if utf8.Valid(line) {
			out.Write(line)
			continue
		}
		if decoded, err := simplifiedchinese.GB18030.NewDecoder().Bytes(line); err == nil {
			if bytes.Contains(decoded, []byte("\ufffd")) && len(line) > 1 {
				if retry, retryErr := simplifiedchinese.GB18030.NewDecoder().Bytes(line[:len(line)-1]); retryErr == nil && !bytes.Contains(retry, []byte("\ufffd")) {
					out.Write(retry)
					continue
				}
			}
			if utf8.Valid(decoded) {
				out.Write(decoded)
				continue
			}
		}
		out.WriteString(strings.ToValidUTF8(string(line), ""))
	}
	return out.String()
}

func tailRunes(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return "…" + string(r[len(r)-max:])
}

var _ io.Writer = (*cappedBuffer)(nil)
