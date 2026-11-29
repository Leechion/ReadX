package harness

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"
)

var (
	ErrUnsafePath = errors.New("工作区路径不安全")
)

const (
	MaxPathLength = 240
	maxComponents = 32
)

var windowsReserved = map[string]bool{
	"con": true, "prn": true, "aux": true, "nul": true,
	"com1": true, "com2": true, "com3": true, "com4": true, "com5": true,
	"com6": true, "com7": true, "com8": true, "com9": true,
	"lpt1": true, "lpt2": true, "lpt3": true, "lpt4": true, "lpt5": true,
	"lpt6": true, "lpt7": true, "lpt8": true, "lpt9": true,
}

// NormalizeRelativePath validates and normalizes a workspace-relative path.
func NormalizeRelativePath(raw string, allowRoot bool) (string, error) {
	if !utf8.ValidString(raw) {
		return "", fmt.Errorf("%w: 路径不是合法 UTF-8", ErrUnsafePath)
	}
	value := strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/")
	if allowRoot && (value == "" || value == "." || value == "./") {
		return ".", nil
	}
	value = strings.TrimPrefix(value, "./")
	if value == "" {
		return "", fmt.Errorf("%w: 路径为空", ErrUnsafePath)
	}
	if strings.HasPrefix(value, "/") {
		return "", fmt.Errorf("%w: 禁止使用绝对路径", ErrUnsafePath)
	}
	if len(value) >= 2 && value[1] == ':' {
		return "", fmt.Errorf("%w: 禁止使用盘符路径", ErrUnsafePath)
	}
	for _, r := range value {
		if unicode.IsControl(r) || r == 0x7f {
			return "", fmt.Errorf("%w: 路径包含控制字符", ErrUnsafePath)
		}
		switch r {
		case '\u2028', '\u2029', '\u0085', '\ufeff':
			return "", fmt.Errorf("%w: 路径包含不可见分隔符", ErrUnsafePath)
		}
	}
	parts := strings.Split(value, "/")
	cleaned := make([]string, 0, len(parts))
	for _, part := range parts {
		if part == "" || part == "." {
			continue
		}
		if part == ".." {
			return "", fmt.Errorf("%w: 禁止 .. 越界", ErrUnsafePath)
		}
		base := strings.ToLower(strings.TrimSuffix(part, filepath.Ext(part)))
		if windowsReserved[base] || windowsReserved[strings.ToLower(part)] {
			return "", fmt.Errorf("%w: 禁止系统保留设备名 %s", ErrUnsafePath, part)
		}
		cleaned = append(cleaned, part)
	}
	if len(cleaned) == 0 {
		if allowRoot {
			return ".", nil
		}
		return "", fmt.Errorf("%w: 路径为空", ErrUnsafePath)
	}
	if len(cleaned) > maxComponents {
		return "", fmt.Errorf("%w: 路径层级过深", ErrUnsafePath)
	}
	norm := strings.Join(cleaned, "/")
	if len(norm) > MaxPathLength {
		return "", fmt.Errorf("%w: 路径过长", ErrUnsafePath)
	}
	return norm, nil
}

// ResolveWorkspaceRoot verifies workspaceRoot exists, is a directory, and returns its symlink-resolved path.
func ResolveWorkspaceRoot(workspaceRoot string) (string, error) {
	trimmed := strings.TrimSpace(workspaceRoot)
	if trimmed == "" {
		return "", errors.New("未绑定工作区目录")
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return "", fmt.Errorf("工作区路径无效: %w", err)
	}
	info, err := os.Stat(abs)
	if err != nil {
		return "", fmt.Errorf("工作区目录不可访问: %w", err)
	}
	if !info.IsDir() {
		return "", errors.New("绑定的工作区路径不是目录")
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return abs, nil
	}
	return resolved, nil
}

// ResolveInWorkspace checks relative path safety plus symlink containment via filepath.Rel + EvalSymlinks.
func ResolveInWorkspace(workspaceRoot, rawPath string, forWrite, allowRoot bool) (rel string, abs string, err error) {
	rootResolved, err := ResolveWorkspaceRoot(workspaceRoot)
	if err != nil {
		return "", "", err
	}
	rel, err = NormalizeRelativePath(rawPath, allowRoot)
	if err != nil {
		return "", "", err
	}
	if rel == "." {
		return ".", rootResolved, nil
	}

	target := filepath.Join(rootResolved, filepath.FromSlash(rel))
	if err := ensureWithinRoot(rootResolved, target, forWrite); err != nil {
		return "", "", err
	}
	return rel, target, nil
}

func ensureWithinRoot(rootResolved, target string, forWrite bool) error {
	// Reject symlinks directly on existing targets or intermediate existing ancestors leaving root.
	probe := target
	for {
		info, err := os.Lstat(probe)
		if err == nil {
			if info.Mode()&os.ModeSymlink != 0 {
				linkTarget, rErr := filepath.EvalSymlinks(probe)
				if rErr != nil || !isSubpath(rootResolved, linkTarget) {
					return fmt.Errorf("%w: 拒绝符号链接越界", ErrUnsafePath)
				}
			}
			resolved, rErr := filepath.EvalSymlinks(probe)
			if rErr != nil {
				return fmt.Errorf("%w: 无法解析真实路径", ErrUnsafePath)
			}
			if !isSubpath(rootResolved, resolved) {
				return fmt.Errorf("%w: 路径逃逸出工作区", ErrUnsafePath)
			}
			break
		}
		if !os.IsNotExist(err) {
			return err
		}
		if !forWrite {
			return fmt.Errorf("文件或目录不存在: %s", filepath.Base(target))
		}
		parent := filepath.Dir(probe)
		if parent == probe {
			return fmt.Errorf("%w: 无有效工作区祖先目录", ErrUnsafePath)
		}
		probe = parent
	}
	if !isSubpath(rootResolved, target) {
		return fmt.Errorf("%w: 路径逃逸出工作区", ErrUnsafePath)
	}
	return nil
}

func isSubpath(root, candidate string) bool {
	rel, err := filepath.Rel(root, candidate)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}
