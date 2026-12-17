package autoresearch

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// DefaultFrozenPaths 默认保护的评测脚本与数据划分目录。
var DefaultFrozenPaths = []string{
	"eval/",
	"evaluation/",
	"evaluate.py",
	"eval.py",
	"data/splits/",
	"splits/",
	"metrics.py",
}

// AssertMutablePath 校验相对路径是否落在只读评测保护区（Frozen Zone）内。
// 若命中保护路径或尝试路径穿越，返回错误以阻止写入。
func AssertMutablePath(relPath string, frozenPaths []string) error {
	clean := filepath.ToSlash(filepath.Clean(strings.TrimSpace(relPath)))
	if clean == "." || clean == "" || strings.HasPrefix(clean, "..") || filepath.IsAbs(relPath) {
		return fmt.Errorf("非法或越界的文件路径: %s", relPath)
	}
	if len(frozenPaths) == 0 {
		frozenPaths = DefaultFrozenPaths
	}
	for _, fp := range frozenPaths {
		f := strings.TrimPrefix(filepath.ToSlash(strings.TrimSpace(fp)), "./")
		if f == "" {
			continue
		}
		if strings.HasSuffix(f, "/") {
			if strings.HasPrefix(clean, f) || clean+"/" == f {
				return fmt.Errorf("评测保护区（Frozen Zone）禁止修改: %s（命中规则 %s）", clean, f)
			}
		} else if clean == f || strings.HasPrefix(clean, f+"/") {
			return fmt.Errorf("评测保护区（Frozen Zone）禁止修改: %s（命中规则 %s）", clean, f)
		}
	}
	return nil
}

func isPathFrozen(relPath string, frozenPaths []string) bool {
	return AssertMutablePath(relPath, frozenPaths) != nil
}

// IsGitRepo 检查目录是否为有效 git 仓库。
func IsGitRepo(ctx context.Context, dir string) bool {
	if strings.TrimSpace(dir) == "" {
		return false
	}
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		return false
	}
	cmd := exec.CommandContext(ctx, "git", "-C", dir, "rev-parse", "--is-inside-work-tree")
	out, err := cmd.Output()
	return err == nil && strings.TrimSpace(string(out)) == "true"
}

// EnsureGitRepo 确保本地目录已初始化为 Git 仓库，并建立初始基线提交以便统计增删行数与分支 Diff。
func EnsureGitRepo(ctx context.Context, dir string) error {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return nil
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	if IsGitRepo(ctx, dir) {
		return nil
	}
	initCmd := exec.CommandContext(ctx, "git", "-C", dir, "init", "-b", "main")
	if out, err := initCmd.CombinedOutput(); err != nil {
		// 兼容旧版 git 不支持 -b 参数
		fallback := exec.CommandContext(ctx, "git", "-C", dir, "init")
		if out2, err2 := fallback.CombinedOutput(); err2 != nil {
			return fmt.Errorf("git init 失败: %v (%s / %s)", err2, strings.TrimSpace(string(out)), strings.TrimSpace(string(out2)))
		}
	}
	// 仅在本仓库设置默认提交身份（若全局未配置），不触碰全局 gitconfig
	if exec.CommandContext(ctx, "git", "-C", dir, "config", "user.name").Run() != nil {
		_ = exec.CommandContext(ctx, "git", "-C", dir, "config", "user.name", "ReadX Lab").Run()
	}
	if exec.CommandContext(ctx, "git", "-C", dir, "config", "user.email").Run() != nil {
		_ = exec.CommandContext(ctx, "git", "-C", dir, "config", "user.email", "lab@readx.local").Run()
	}
	_ = exec.CommandContext(ctx, "git", "-C", dir, "add", "-A").Run()
	_ = exec.CommandContext(ctx, "git", "-C", dir, "commit", "--allow-empty", "-m", "chore: initialize ReadX Lab workspace").Run()
	return nil
}

// SanitizeBranchName 将任意分支标题清洗为合法的 git 分支名。
func SanitizeBranchName(name string) string {
	s := strings.TrimSpace(name)
	if s == "" {
		return "exp-branch"
	}
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '/' || r == '.' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	out := strings.Trim(b.String(), "-./")
	if out == "" {
		return "exp-branch"
	}
	return out
}

// EnsureWorktree 为科研实验分支创建或复用独立的 git worktree，并锁定 Frozen Zone 为只读。
func EnsureWorktree(ctx context.Context, repoPath, worktreeBaseDir, branchName string, frozenPaths []string) (worktreePath string, isGit bool, err error) {
	repoPath = strings.TrimSpace(repoPath)
	if repoPath == "" {
		return "", false, errors.New("未配置本地代码仓路径（repoPath），无法创建隔离分支")
	}
	st, statErr := os.Stat(repoPath)
	if statErr != nil || !st.IsDir() {
		return "", false, fmt.Errorf("本地代码仓路径不存在或不是目录: %s", repoPath)
	}
	safeBranch := SanitizeBranchName(branchName)
	if strings.TrimSpace(worktreeBaseDir) == "" {
		worktreeBaseDir = filepath.Join(filepath.Dir(repoPath), ".readx-worktrees")
	}
	if err := os.MkdirAll(worktreeBaseDir, 0o755); err != nil {
		return "", false, err
	}
	targetDir := filepath.Join(worktreeBaseDir, strings.ReplaceAll(safeBranch, "/", "_"))

	if IsGitRepo(ctx, repoPath) {
		if _, err := os.Stat(filepath.Join(targetDir, ".git")); err == nil {
			ProtectFrozenZone(targetDir, frozenPaths)
			return targetDir, true, nil
		}
		// 检查分支是否已存在
		check := exec.CommandContext(ctx, "git", "-C", repoPath, "show-ref", "--verify", "--quiet", "refs/heads/"+safeBranch)
		var cmd *exec.Cmd
		if check.Run() == nil {
			cmd = exec.CommandContext(ctx, "git", "-C", repoPath, "worktree", "add", targetDir, safeBranch)
		} else {
			cmd = exec.CommandContext(ctx, "git", "-C", repoPath, "worktree", "add", "-b", safeBranch, targetDir)
		}
		if out, err := cmd.CombinedOutput(); err != nil {
			return "", true, fmt.Errorf("创建 git worktree 失败: %v (%s)", err, strings.TrimSpace(string(out)))
		}
		ProtectFrozenZone(targetDir, frozenPaths)
		return targetDir, true, nil
	}

	// 非 git 目录：复制一份浅快照到隔离目录并保护评测区
	if _, err := os.Stat(targetDir); err != nil {
		if err := copyDirShallow(repoPath, targetDir); err != nil {
			return "", false, fmt.Errorf("创建隔离工作区快照失败: %w", err)
		}
	}
	ProtectFrozenZone(targetDir, frozenPaths)
	return targetDir, false, nil
}

// ProtectFrozenZone 将 worktree 中的评测保护区文件设为只读权限（0444）。
func ProtectFrozenZone(worktreePath string, frozenPaths []string) {
	if strings.TrimSpace(worktreePath) == "" {
		return
	}
	if len(frozenPaths) == 0 {
		frozenPaths = DefaultFrozenPaths
	}
	for _, fp := range frozenPaths {
		rel := strings.TrimPrefix(filepath.ToSlash(strings.TrimSpace(fp)), "./")
		if rel == "" || strings.HasPrefix(rel, "..") {
			continue
		}
		full := filepath.Join(worktreePath, filepath.FromSlash(rel))
		info, err := os.Stat(full)
		if err != nil {
			continue
		}
		if !info.IsDir() {
			_ = os.Chmod(full, 0o444)
			continue
		}
		_ = filepath.Walk(full, func(path string, fi os.FileInfo, walkErr error) error {
			if walkErr != nil || fi == nil || fi.IsDir() {
				return nil
			}
			_ = os.Chmod(path, 0o444)
			return nil
		})
	}
}

// ComputeFrozenZoneSHA256 计算 worktree 内所有命中 frozenPaths 的文件集合的确定性 SHA-256 哈希及文件清单。
func ComputeFrozenZoneSHA256(worktreePath string, frozenPaths []string) (string, []string) {
	if strings.TrimSpace(worktreePath) == "" {
		return "", nil
	}
	if len(frozenPaths) == 0 {
		frozenPaths = DefaultFrozenPaths
	}
	seen := map[string]bool{}
	var files []string
	for _, fp := range frozenPaths {
		rel := strings.TrimPrefix(filepath.ToSlash(strings.TrimSpace(fp)), "./")
		if rel == "" || strings.HasPrefix(rel, "..") {
			continue
		}
		full := filepath.Join(worktreePath, filepath.FromSlash(rel))
		info, err := os.Stat(full)
		if err != nil {
			continue
		}
		if !info.IsDir() {
			if !seen[rel] {
				seen[rel] = true
				files = append(files, rel)
			}
			continue
		}
		_ = filepath.Walk(full, func(path string, fi os.FileInfo, walkErr error) error {
			if walkErr != nil || fi == nil || fi.IsDir() {
				return nil
			}
			r, rErr := filepath.Rel(worktreePath, path)
			if rErr != nil {
				return nil
			}
			rSlash := filepath.ToSlash(r)
			if !seen[rSlash] {
				seen[rSlash] = true
				files = append(files, rSlash)
			}
			return nil
		})
	}
	sort.Strings(files)
	if len(files) == 0 {
		return "", nil
	}
	h := sha256.New()
	for _, rel := range files {
		h.Write([]byte(rel))
		h.Write([]byte{0})
		data, err := os.ReadFile(filepath.Join(worktreePath, filepath.FromSlash(rel)))
		if err == nil {
			h.Write(data)
		}
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil)), files
}

// VerifyWorktreeFrozenIntact 比对 worktree 评测保护区 SHA-256 与基线仓库是否一致（防止 chmod +w 绕过 0444）。
func VerifyWorktreeFrozenIntact(repoPath, worktreePath string, frozenPaths []string) (intact bool, hash string, files []string) {
	wtHash, wtFiles := ComputeFrozenZoneSHA256(worktreePath, frozenPaths)
	if strings.TrimSpace(repoPath) == "" || filepath.Clean(repoPath) == filepath.Clean(worktreePath) {
		return true, wtHash, wtFiles
	}
	baseHash, _ := ComputeFrozenZoneSHA256(repoPath, frozenPaths)
	if baseHash == "" && wtHash == "" {
		return true, "", wtFiles
	}
	return baseHash == wtHash, wtHash, wtFiles
}

// ListWorktrees 列出代码仓当前的主分支与所有隔离 worktree 分支状态。
func ListWorktrees(ctx context.Context, repoPath, worktreeBaseDir string) ([]WorktreeBranch, error) {
	repoPath = strings.TrimSpace(repoPath)
	if repoPath == "" {
		return []WorktreeBranch{}, nil
	}
	st, err := os.Stat(repoPath)
	if err != nil || !st.IsDir() {
		return nil, fmt.Errorf("本地代码仓目录不存在: %s", repoPath)
	}

	if !IsGitRepo(ctx, repoPath) {
		out := []WorktreeBranch{{
			Name:   "main",
			Path:   repoPath,
			IsMain: true,
		}}
		if worktreeBaseDir != "" {
			if entries, err := os.ReadDir(worktreeBaseDir); err == nil {
				for _, e := range entries {
					if e.IsDir() {
						out = append(out, WorktreeBranch{
							Name: e.Name(),
							Path: filepath.Join(worktreeBaseDir, e.Name()),
						})
					}
				}
			}
		}
		return out, nil
	}

	cmd := exec.CommandContext(ctx, "git", "-C", repoPath, "worktree", "list", "--porcelain")
	raw, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("读取 git worktree 列表失败: %w", err)
	}
	var branches []WorktreeBranch
	var cur *WorktreeBranch
	flush := func() {
		if cur == nil {
			return
		}
		if cur.Name == "" {
			cur.Name = filepath.Base(cur.Path)
		}
		if len(branches) == 0 {
			cur.IsMain = true
		}
		dirty, changed := inspectWorktreeDirty(ctx, cur.Path)
		cur.Dirty = dirty
		cur.ChangedFiles = changed
		branches = append(branches, *cur)
		cur = nil
	}
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			flush()
			continue
		}
		switch {
		case strings.HasPrefix(line, "worktree "):
			flush()
			cur = &WorktreeBranch{Path: strings.TrimSpace(strings.TrimPrefix(line, "worktree "))}
		case strings.HasPrefix(line, "HEAD ") && cur != nil:
			head := strings.TrimSpace(strings.TrimPrefix(line, "HEAD "))
			if len(head) > 8 {
				head = head[:8]
			}
			cur.Head = head
		case strings.HasPrefix(line, "branch ") && cur != nil:
			ref := strings.TrimSpace(strings.TrimPrefix(line, "branch "))
			cur.Name = strings.TrimPrefix(ref, "refs/heads/")
		}
	}
	flush()
	return branches, nil
}

func inspectWorktreeDirty(ctx context.Context, dir string) (bool, int) {
	cmd := exec.CommandContext(ctx, "git", "-C", dir, "status", "--porcelain")
	out, err := cmd.Output()
	if err != nil {
		return false, 0
	}
	count := 0
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		if strings.TrimSpace(line) != "" {
			count++
		}
	}
	return count > 0, count
}

// ReadWorktreeFile 安全读取 worktree 内的单个文件内容（防路径穿越）。
func ReadWorktreeFile(worktreePath, relPath string) (string, error) {
	if strings.TrimSpace(worktreePath) == "" || strings.TrimSpace(relPath) == "" {
		return "", errors.New("路径为空")
	}
	absRoot, err := filepath.Abs(worktreePath)
	if err != nil {
		return "", err
	}
	cleanRel := filepath.Clean(strings.TrimSpace(relPath))
	if filepath.IsAbs(cleanRel) || strings.HasPrefix(cleanRel, "..") {
		return "", errors.New("禁止访问 worktree 外部路径")
	}
	full := filepath.Join(absRoot, cleanRel)
	relCheck, err := filepath.Rel(absRoot, full)
	if err != nil || strings.HasPrefix(relCheck, "..") {
		return "", errors.New("禁止访问 worktree 外部路径")
	}
	raw, err := os.ReadFile(full)
	if err != nil {
		return "", err
	}
	const maxBytes = 256 * 1024
	if len(raw) > maxBytes {
		return string(raw[:maxBytes]) + "\n\n... [内容超过 256KB 已截断]", nil
	}
	return string(raw), nil
}

// ComputeBranchDiff 计算指定 worktree 分支相对基线的真实 git diff 与变更文件列表。
func ComputeBranchDiff(ctx context.Context, repoPath, worktreePath, branchName, baseBranch string, frozenPaths []string, selectedFile string) BranchCodeDiff {
	if strings.TrimSpace(baseBranch) == "" {
		baseBranch = "HEAD"
	}
	res := BranchCodeDiff{
		BranchName:   branchName,
		BaseBranch:   baseBranch,
		WorktreePath: worktreePath,
		SelectedFile: strings.TrimSpace(selectedFile),
		Files:        []BranchFileChange{},
	}
	if strings.TrimSpace(worktreePath) == "" {
		worktreePath = repoPath
		res.WorktreePath = worktreePath
	}
	if strings.TrimSpace(worktreePath) == "" {
		res.Error = "未配置本地代码仓路径"
		return res
	}
	if _, err := os.Stat(worktreePath); err != nil {
		res.Error = "分支工作区目录不存在: " + worktreePath
		return res
	}

	if IsGitRepo(ctx, worktreePath) {
		res.IsGit = true
		// 检测当前分支相对主分支或工作区未提交的差异
		diffBase := resolveDiffBase(ctx, worktreePath, baseBranch)
		// 1. 变更文件统计（git diff --numstat）
		numCmd := exec.CommandContext(ctx, "git", "-C", worktreePath, "diff", "--numstat", diffBase)
		if out, err := numCmd.Output(); err == nil {
			for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
				if line == "" {
					continue
				}
				cols := strings.Split(line, "\t")
				if len(cols) < 3 {
					continue
				}
				add, _ := strconv.Atoi(cols[0])
				del, _ := strconv.Atoi(cols[1])
				p := cols[2]
				res.Files = append(res.Files, BranchFileChange{
					Path:      p,
					Status:    "modified",
					Additions: add,
					Deletions: del,
					Frozen:    isPathFrozen(p, frozenPaths),
				})
			}
		}
		// 补充 untracked 文件
		untrackedCmd := exec.CommandContext(ctx, "git", "-C", worktreePath, "ls-files", "--others", "--exclude-standard")
		if out, err := untrackedCmd.Output(); err == nil {
			seen := map[string]bool{}
			for _, f := range res.Files {
				seen[f.Path] = true
			}
			for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
				p := strings.TrimSpace(line)
				if p == "" || seen[p] {
					continue
				}
				res.Files = append(res.Files, BranchFileChange{
					Path:      p,
					Status:    "untracked",
					Additions: countFileLines(filepath.Join(worktreePath, filepath.FromSlash(p))),
					Deletions: 0,
					Frozen:    isPathFrozen(p, frozenPaths),
				})
			}
		}

		// 2. Unified Diff
		diffArgs := []string{"-C", worktreePath, "diff", "--no-color", diffBase}
		if res.SelectedFile != "" {
			diffArgs = append(diffArgs, "--", res.SelectedFile)
		}
		diffCmd := exec.CommandContext(ctx, "git", diffArgs...)
		if out, err := diffCmd.Output(); err == nil {
			txt := string(out)
			const maxDiff = 200 * 1024
			if len(txt) > maxDiff {
				txt = txt[:maxDiff] + "\n... [Diff 超过 200KB 已截断]"
			}
			res.DiffText = txt
		}

		totalAdd, totalDel := 0, 0
		for _, f := range res.Files {
			totalAdd += f.Additions
			totalDel += f.Deletions
		}
		res.Summary = fmt.Sprintf("%d 个变更文件（+%d / -%d）", len(res.Files), totalAdd, totalDel)
	} else {
		// 非 git 目录：列出工作区中的主要源码文件
		_ = filepath.Walk(worktreePath, func(path string, info os.FileInfo, err error) error {
			if err != nil || info == nil {
				return nil
			}
			if info.IsDir() {
				name := info.Name()
				if name == ".git" || name == "node_modules" || name == "__pycache__" || name == ".venv" {
					return filepath.SkipDir
				}
				return nil
			}
			if len(res.Files) >= 80 {
				return nil
			}
			rel, relErr := filepath.Rel(worktreePath, path)
			if relErr != nil {
				return nil
			}
			rel = filepath.ToSlash(rel)
			res.Files = append(res.Files, BranchFileChange{
				Path:      rel,
				Status:    "file",
				Additions: countFileLines(path),
				Deletions: 0,
				Frozen:    isPathFrozen(rel, frozenPaths),
			})
			return nil
		})
		res.Summary = fmt.Sprintf("非 Git 目录快照（共列出 %d 个文件）", len(res.Files))
	}

	if res.SelectedFile != "" {
		if content, err := ReadWorktreeFile(worktreePath, res.SelectedFile); err == nil {
			res.FileContent = content
		}
	}
	return res
}

func countFileLines(absPath string) int {
	info, err := os.Stat(absPath)
	if err != nil || info.IsDir() || info.Size() == 0 || info.Size() > 2*1024*1024 {
		return 0
	}
	data, err := os.ReadFile(absPath)
	if err != nil || len(data) == 0 {
		return 0
	}
	// Skip binary files containing NUL bytes in the first 4KB.
	checkLen := len(data)
	if checkLen > 4096 {
		checkLen = 4096
	}
	for i := 0; i < checkLen; i++ {
		if data[i] == 0 {
			return 0
		}
	}
	lines := strings.Count(string(data), "\n")
	if data[len(data)-1] != '\n' {
		lines++
	}
	return lines
}

func resolveDiffBase(ctx context.Context, worktreePath, baseBranch string) string {
	for _, candidate := range []string{baseBranch, "main", "master", "HEAD"} {
		candidate = strings.TrimSpace(candidate)
		if candidate == "" {
			continue
		}
		cmd := exec.CommandContext(ctx, "git", "-C", worktreePath, "rev-parse", "--verify", "--quiet", candidate)
		if cmd.Run() == nil {
			return candidate
		}
	}
	return "HEAD"
}

func copyDirShallow(src, dst string) error {
	if err := os.MkdirAll(dst, 0o755); err != nil {
		return err
	}
	return filepath.Walk(src, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return nil
		}
		rel, err := filepath.Rel(src, path)
		if err != nil || rel == "." {
			return nil
		}
		if info.IsDir() {
			name := info.Name()
			if name == ".git" || name == "node_modules" || name == "__pycache__" || name == ".venv" || name == ".readx-worktrees" {
				return filepath.SkipDir
			}
			return os.MkdirAll(filepath.Join(dst, rel), info.Mode())
		}
		if info.Size() > 20<<20 {
			return nil
		}
		return copyFile(path, filepath.Join(dst, rel), info.Mode())
	})
}

func copyFile(src, dst string, mode os.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	defer out.Close()
	_, err = io.Copy(out, in)
	return err
}
