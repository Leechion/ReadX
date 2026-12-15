package autoresearch

import (
	"bytes"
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
	"strings"
)

var (
	DefaultMutablePaths = []string{"models/", "losses/", "train.py"}
	DefaultFrozenPaths  = []string{"eval.py", "metrics.py", "splits/"}
)

// NormalizeZonePaths 补齐默认的 Mutable/Frozen 路径配置，
// 并保证引擎唯一写码入口 train.py 始终位于可变白名单内。
func NormalizeZonePaths(mutable, frozen []string) ([]string, []string) {
	m := cleanPathList(mutable)
	if len(m) == 0 {
		m = append([]string(nil), DefaultMutablePaths...)
	}
	f := cleanPathList(frozen)
	if len(f) == 0 {
		f = append([]string(nil), DefaultFrozenPaths...)
	}
	m = ensureEntryScriptMutable(m, f)
	return m, f
}

// ensureEntryScriptMutable 在用户自定义 Mutable Zone 遗漏 train.py 时自动补齐，
// 避免 Engineer 写入入口脚本时被自己的白名单拦截；若 train.py 被显式列入冻结区则保持原样，
// 由写入校验给出明确的 Frozen Zone 只读错误。
func ensureEntryScriptMutable(mutable, frozen []string) []string {
	if zonePathCovered(mutable, "train.py") || zonePathCovered(frozen, "train.py") {
		return mutable
	}
	return append(mutable, "train.py")
}

func zonePathCovered(patterns []string, rel string) bool {
	for _, p := range patterns {
		if matchZonePath(rel, p) {
			return true
		}
	}
	return false
}

func cleanPathList(items []string) []string {
	out := make([]string, 0, len(items))
	seen := map[string]struct{}{}
	for _, raw := range items {
		p := strings.TrimSpace(filepath.ToSlash(raw))
		p = strings.TrimPrefix(p, "./")
		if p == "" || strings.Contains(p, "..") {
			continue
		}
		if _, ok := seen[p]; !ok {
			seen[p] = struct{}{}
			out = append(out, p)
		}
	}
	return out
}

// ComputeFrozenSHA256 对 root 下所有 frozenPaths 文件按确定性排序计算全量 SHA-256 指纹。
func ComputeFrozenSHA256(root string, frozenPaths []string) (string, []string, error) {
	if strings.TrimSpace(root) == "" {
		return "", nil, nil
	}
	files := collectZoneFiles(root, frozenPaths)
	h := sha256.New()
	for _, rel := range files {
		full := filepath.Join(root, filepath.FromSlash(rel))
		f, err := os.Open(full)
		if err != nil {
			return "", files, err
		}
		h.Write([]byte(rel))
		h.Write([]byte{0})
		_, copyErr := io.Copy(h, f)
		_ = f.Close()
		if copyErr != nil {
			return "", files, copyErr
		}
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil)), files, nil
}

// VerifyFrozenZone 在每次 Runner 执行前校验 Frozen Zone 指纹是否被篡改。
func VerifyFrozenZone(worktreeRoot string, frozenPaths []string, expectedSHA string) (bool, string, error) {
	actual, _, err := ComputeFrozenSHA256(worktreeRoot, frozenPaths)
	if err != nil {
		return false, "", err
	}
	if expectedSHA == "" {
		return true, actual, nil
	}
	return actual == expectedSHA, actual, nil
}

// AssertMutablePath 物理拦截对 Frozen Zone 或越界路径的写操作（仅允许写入 Mutable Zone）。
func AssertMutablePath(relPath string, mutablePaths, frozenPaths []string) error {
	clean := strings.TrimPrefix(filepath.ToSlash(filepath.Clean(relPath)), "./")
	if clean == "" || strings.HasPrefix(clean, "..") || filepath.IsAbs(relPath) {
		return fmt.Errorf("越界路径禁止写入：%s", relPath)
	}
	for _, fp := range frozenPaths {
		if matchZonePath(clean, fp) {
			return fmt.Errorf("Frozen Zone 物理只读，禁止写入评测文件：%s", clean)
		}
	}
	for _, mp := range mutablePaths {
		if matchZonePath(clean, mp) {
			return nil
		}
	}
	return fmt.Errorf("路径 %s 不在允许修改的 Mutable Zone 白名单内", clean)
}

func matchZonePath(rel, pattern string) bool {
	p := strings.TrimPrefix(filepath.ToSlash(pattern), "./")
	if strings.HasSuffix(p, "/") {
		return strings.HasPrefix(rel, p) || rel == strings.TrimSuffix(p, "/")
	}
	return rel == p || strings.HasPrefix(rel, p+"/")
}

func collectZoneFiles(root string, patterns []string) []string {
	found := map[string]struct{}{}
	for _, pat := range patterns {
		trimmed := strings.TrimSuffix(strings.TrimPrefix(filepath.ToSlash(pat), "./"), "/")
		target := filepath.Join(root, filepath.FromSlash(trimmed))
		info, err := os.Stat(target)
		if err != nil {
			continue
		}
		if !info.IsDir() {
			found[trimmed] = struct{}{}
			continue
		}
		_ = filepath.Walk(target, func(p string, fi os.FileInfo, walkErr error) error {
			if walkErr != nil || fi == nil || fi.IsDir() {
				return nil
			}
			rel, err := filepath.Rel(root, p)
			if err == nil {
				found[filepath.ToSlash(rel)] = struct{}{}
			}
			return nil
		})
	}
	out := make([]string, 0, len(found))
	for k := range found {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// PrepareBranchWorktree 为实验分支创建真实隔离工作区：
// - 必须提供真实存在的本地代码仓库目录；不创建任何伪造骨架文件；
// - 若 repoPath 是 git 仓库，使用原生 git worktree add -B <branch>；
// - 否则复制真实仓库文件到隔离目录（跳过 .git 等元目录）。
func PrepareBranchWorktree(ctx context.Context, projectDir, repoPath, branchName string, mutablePaths, frozenPaths []string) (worktreePath, gitBranch, frozenSHA string, err error) {
	repoPath = strings.TrimSpace(repoPath)
	if repoPath == "" {
		return "", "", "", errors.New("未绑定本地代码仓库路径，禁止创建隔离工作区")
	}
	info, statErr := os.Stat(repoPath)
	if statErr != nil || !info.IsDir() {
		return "", "", "", fmt.Errorf("本地代码仓库目录不存在或不可访问：%s", repoPath)
	}
	entries, readErr := os.ReadDir(repoPath)
	if readErr != nil || len(entries) == 0 {
		return "", "", "", fmt.Errorf("本地代码仓库目录为空：%s", repoPath)
	}
	safeName := sanitizeBranchSlug(branchName)
	worktreePath = filepath.Join(projectDir, "worktrees", safeName)
	gitBranch = "lab/" + safeName

	if isGitRepo(ctx, repoPath) {
		if err := os.MkdirAll(filepath.Dir(worktreePath), 0o755); err != nil {
			return "", "", "", err
		}
		if _, err := os.Stat(worktreePath); err == nil {
			_, _, _ = runGit(ctx, repoPath, "worktree", "remove", "--force", worktreePath)
			_ = os.RemoveAll(worktreePath)
		}
		if _, stderr, addErr := runGit(ctx, repoPath, "worktree", "add", "-B", gitBranch, worktreePath); addErr != nil {
			return "", "", "", fmt.Errorf("创建 git worktree 失败: %s", strings.TrimSpace(stderr))
		}
		sha, _, shaErr := ComputeFrozenSHA256(worktreePath, frozenPaths)
		if shaErr != nil {
			return "", "", "", shaErr
		}
		return worktreePath, gitBranch, sha, nil
	}

	// 非 git 真实目录：完整复制仓库到隔离目录（跳过 .git 等）
	if err := os.RemoveAll(worktreePath); err != nil {
		return "", "", "", err
	}
	if err := copyRepoTree(repoPath, worktreePath); err != nil {
		return "", "", "", fmt.Errorf("复制本地代码仓库失败: %w", err)
	}
	sha, _, err := ComputeFrozenSHA256(worktreePath, frozenPaths)
	return worktreePath, gitBranch, sha, err
}

// WriteMutableFile 供 Engineer 在物理白名单保护下修改分支代码。
func WriteMutableFile(worktreePath, relPath, content string, mutablePaths, frozenPaths []string) error {
	if err := AssertBotCan(RoleEngineer, ActionWriteCode); err != nil {
		return err
	}
	if err := AssertMutablePath(relPath, mutablePaths, frozenPaths); err != nil {
		return err
	}
	full := filepath.Join(worktreePath, filepath.FromSlash(relPath))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		return err
	}
	return os.WriteFile(full, []byte(content), 0o644)
}

// ReadWorktreeFile 读取隔离 worktree 内的单个文件；拒绝绝对路径、目录穿越与非普通文件。
func ReadWorktreeFile(worktreePath, relPath string) (string, error) {
	clean := strings.TrimSpace(strings.ReplaceAll(relPath, "\\", "/"))
	if clean == "" {
		return "", errors.New("文件路径为空")
	}
	if strings.HasPrefix(clean, "/") || filepath.IsAbs(clean) {
		return "", errors.New("文件路径非法")
	}
	clean = filepath.ToSlash(filepath.Clean(filepath.FromSlash(clean)))
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") {
		return "", errors.New("文件路径非法")
	}
	rootAbs, err := filepath.Abs(worktreePath)
	if err != nil {
		return "", err
	}
	full := filepath.Join(rootAbs, filepath.FromSlash(clean))
	rel, err := filepath.Rel(rootAbs, full)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", errors.New("文件路径越界")
	}
	info, err := os.Stat(full)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("不是普通文件")
	}
	if info.Size() > 2<<20 {
		return "", errors.New("文件超过 2MB 展示上限")
	}
	b, err := os.ReadFile(full)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// ComputeBranchDiff 返回分支的代码变更 Diff 以及 Mutable/Frozen 锁状态。
// 可选 file 参数用于读取指定单文件源码（不传则默认展示 train.py）。
func ComputeBranchDiff(ctx context.Context, proj LabProject, br LabBranch, file ...string) BranchCodeDiff {
	out := BranchCodeDiff{
		BranchID:     br.ID,
		BranchName:   br.Name,
		WorktreePath: br.WorktreePath,
		FrozenSHA256: proj.FrozenSHA256,
		FrozenIntact: true,
		MutableFiles: []string{},
		FrozenFiles:  []string{},
	}
	if br.WorktreePath == "" {
		return out
	}
	out.MutableFiles = collectZoneFiles(br.WorktreePath, proj.MutablePaths)
	out.FrozenFiles = collectZoneFiles(br.WorktreePath, proj.FrozenPaths)
	intact, actual, _ := VerifyFrozenZone(br.WorktreePath, proj.FrozenPaths, proj.FrozenSHA256)
	out.FrozenIntact = intact
	if actual != "" {
		out.FrozenSHA256 = actual
	}

	explicitFile := ""
	if len(file) > 0 {
		explicitFile = strings.TrimSpace(file[0])
	}

	if isGitRepo(ctx, br.WorktreePath) {
		args := []string{"diff", "HEAD"}
		if explicitFile != "" {
			args = append(args, "--", filepath.ToSlash(explicitFile))
		}
		if diff, _, err := runGit(ctx, br.WorktreePath, args...); err == nil && strings.TrimSpace(diff) != "" {
			out.DiffText = diff
		}
	}

	selectedFile := explicitFile
	if selectedFile == "" && len(out.MutableFiles) > 0 {
		selectedFile = out.MutableFiles[0]
	}
	if selectedFile != "" {
		if content, err := ReadWorktreeFile(br.WorktreePath, selectedFile); err == nil {
			out.ActiveFileName = filepath.ToSlash(selectedFile)
			out.ActiveFileContent = content
		}
	}
	return out
}

func copyRepoTree(srcRoot, dstRoot string) error {
	skip := map[string]bool{".git": true, "node_modules": true, "__pycache__": true, ".venv": true, "venv": true, ".mypy_cache": true, ".pytest_cache": true}
	return filepath.Walk(srcRoot, func(p string, fi os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if fi == nil {
			return nil
		}
		if fi.IsDir() && p != srcRoot && skip[fi.Name()] {
			return filepath.SkipDir
		}
		rel, err := filepath.Rel(srcRoot, p)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		dst := filepath.Join(dstRoot, rel)
		if fi.IsDir() {
			return os.MkdirAll(dst, fi.Mode().Perm())
		}
		if !fi.Mode().IsRegular() {
			return nil
		}
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			return err
		}
		return copyFile(p, dst)
	})
}

func isGitRepo(ctx context.Context, dir string) bool {
	if strings.TrimSpace(dir) == "" {
		return false
	}
	if _, err := os.Stat(filepath.Join(dir, ".git")); err != nil {
		return false
	}
	_, _, err := runGit(ctx, dir, "rev-parse", "--is-inside-work-tree")
	return err == nil
}

func runGit(ctx context.Context, dir string, args ...string) (string, string, error) {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	var out, errBuf bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errBuf
	err := cmd.Run()
	return out.String(), errBuf.String(), err
}

func sanitizeBranchSlug(name string) string {
	s := strings.ToLower(strings.TrimSpace(name))
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	res := strings.Trim(b.String(), "-")
	if res == "" {
		return "branch"
	}
	return res
}
