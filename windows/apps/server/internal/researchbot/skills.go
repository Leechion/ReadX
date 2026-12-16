package researchbot

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

const (
	maxSkillCopyFileBytes = 2 << 20 // 2 MB cap skips oversized sample PDF archives in skill repos
	maxSkillReadBytes     = 64 * 1024
)

type skillSourceMeta struct {
	Repo      string `json:"repo"`
	URL       string `json:"url"`
	UpdatedAt string `json:"updatedAt"`
}

type skillRootSpec struct {
	dir       string
	source    string // "managed" | "local"
	packHint  string // used when source == "local"
	removable bool
}

var githubRepoSlugRe = regexp.MustCompile(`^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$`)
var githubURLRe = regexp.MustCompile(`^https://github\.com/([A-Za-z0-9._-]+/[A-Za-z0-9._-]+?)(?:\.git)?(?:/tree/[^?#]+)?/?$`)

// ResolveSkillRepoTarget normalizes a preset alias, GitHub "owner/repo", or GitHub URL
// into (packName, canonicalSlug, cloneURL).
func ResolveSkillRepoTarget(input string) (pack string, slug string, cloneURL string, err error) {
	raw := strings.TrimSpace(input)
	if raw == "" {
		return "", "", "", fmt.Errorf("请输入 GitHub 仓库（如 Yuan1z0825/nature-skills）或预设包名")
	}
	lower := strings.ToLower(raw)
	switch lower {
	case "nature-skills", "nature-skill", "nature":
		return "nature-skills", "Yuan1z0825/nature-skills", "https://github.com/Yuan1z0825/nature-skills.git", nil
	case "ccfa-skills", "ccfa-skill", "ccfa":
		return "ccfa-skills", "mikubaka88/CCFA-Skills", "https://github.com/mikubaka88/CCFA-Skills.git", nil
	}
	if m := githubURLRe.FindStringSubmatch(raw); len(m) == 2 {
		slug = m[1]
	} else if githubRepoSlugRe.MatchString(raw) {
		slug = strings.TrimSuffix(raw, ".git")
	} else {
		return "", "", "", fmt.Errorf("仅支持 GitHub 仓库地址或 owner/repo 格式: %s", raw)
	}
	parts := strings.Split(slug, "/")
	pack = sanitizePackName(parts[1])
	if pack == "" {
		pack = "custom-skills"
	}
	return pack, slug, "https://github.com/" + slug + ".git", nil
}

func sanitizePackName(name string) string {
	lower := strings.ToLower(strings.TrimSpace(name))
	var b strings.Builder
	for _, r := range lower {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		}
	}
	return strings.Trim(b.String(), "-_")
}

func managedSkillsRoot(dataRoot string) string {
	return filepath.Join(dataRoot, "app", "researchbot", "skills")
}

// ParseSkillMarkdown parses SKILL.md YAML frontmatter (`name`, `description`) and body.
func ParseSkillMarkdown(raw string, fallbackName string) (name string, description string, body string) {
	text := strings.TrimPrefix(raw, "\xef\xbb\xbf")
	text = strings.ReplaceAll(text, "\r\n", "\n")
	text = strings.ReplaceAll(text, "\r", "\n")

	name = fallbackName
	body = strings.TrimSpace(text)

	if !strings.HasPrefix(text, "---\n") {
		return name, firstParagraph(body), body
	}
	rest := text[4:]
	endIdx := strings.Index(rest, "\n---\n")
	endLen := 5
	if endIdx < 0 {
		if strings.HasSuffix(rest, "\n---") {
			endIdx = len(rest) - 4
			endLen = 4
		}
	}
	if endIdx < 0 {
		return name, firstParagraph(body), body
	}

	fm := rest[:endIdx]
	body = strings.TrimSpace(rest[endIdx+endLen:])
	parsedName, parsedDesc := parseFrontmatterFields(fm)
	if parsedName != "" {
		name = parsedName
	}
	if parsedDesc != "" {
		description = parsedDesc
	} else {
		description = firstParagraph(body)
	}
	return name, description, body
}

func parseFrontmatterFields(fm string) (name string, desc string) {
	lines := strings.Split(fm, "\n")
	for i := 0; i < len(lines); i++ {
		line := lines[i]
		if len(line) == 0 || line[0] == ' ' || line[0] == '\t' || strings.HasPrefix(strings.TrimSpace(line), "#") {
			continue
		}
		colon := strings.IndexByte(line, ':')
		if colon <= 0 {
			continue
		}
		key := strings.TrimSpace(line[:colon])
		val := strings.TrimSpace(line[colon+1:])
		switch key {
		case "name":
			name = unquoteYAML(val)
		case "description":
			if val == "|" || val == "|-" || val == ">" || val == ">-" {
				var collected []string
				for i+1 < len(lines) {
					next := lines[i+1]
					if strings.TrimSpace(next) == "" {
						i++
						continue
					}
					if !strings.HasPrefix(next, " ") && !strings.HasPrefix(next, "\t") {
						break
					}
					collected = append(collected, strings.TrimSpace(next))
					i++
				}
				desc = strings.Join(collected, " ")
			} else {
				desc = unquoteYAML(val)
			}
		}
	}
	return strings.TrimSpace(name), strings.TrimSpace(desc)
}

func unquoteYAML(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 2 {
		if (s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'') {
			return strings.TrimSpace(s[1 : len(s)-1])
		}
	}
	return s
}

func firstParagraph(md string) string {
	for _, line := range strings.Split(md, "\n") {
		t := strings.TrimSpace(line)
		if t == "" || strings.HasPrefix(t, "#") || strings.HasPrefix(t, "```") {
			continue
		}
		return t
	}
	return ""
}

// ScanInstalledSkills scans ReadX Lab's managed skills directory and optional user-home agent skill dirs.
func ScanInstalledSkills(dataRoot string, disabled, pinned map[string]bool) []InstalledSkill {
	roots := []skillRootSpec{
		{dir: managedSkillsRoot(dataRoot), source: "managed", removable: true},
	}
	if alt := filepath.Join(dataRoot, "researchbot", "skills"); alt != roots[0].dir {
		roots = append(roots, skillRootSpec{dir: alt, source: "managed", removable: false})
	}
	if os.Getenv("RESEARCHBOT_DISABLE_HOME_SKILLS") == "" {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			roots = append(roots,
				skillRootSpec{dir: filepath.Join(home, ".claude", "skills"), source: "local", packHint: "claude", removable: false},
				skillRootSpec{dir: filepath.Join(home, ".codex", "skills"), source: "local", packHint: "codex", removable: false},
				skillRootSpec{dir: filepath.Join(home, ".agents", "skills"), source: "local", packHint: "agents", removable: false},
			)
		}
	}
	return scanInstalledSkillsWithRoots(roots, disabled, pinned)
}

func scanInstalledSkillsWithRoots(roots []skillRootSpec, disabled, pinned map[string]bool) []InstalledSkill {
	out := make([]InstalledSkill, 0)
	seenID := map[string]bool{}

	for _, root := range roots {
		info, err := os.Stat(root.dir)
		if err != nil || !info.IsDir() {
			continue
		}
		if root.source == "managed" {
			entries, err := os.ReadDir(root.dir)
			if err != nil {
				continue
			}
			for _, ent := range entries {
				if !ent.IsDir() || strings.HasPrefix(ent.Name(), ".") {
					continue
				}
				packName := ent.Name()
				packDir := filepath.Join(root.dir, packName)
				sourceRepo := readPackSourceRepo(packDir)
				found := collectSkillsUnderDir(packDir, packName, root.source, sourceRepo, root.removable)
				for _, sk := range found {
					if seenID[sk.ID] {
						continue
					}
					seenID[sk.ID] = true
					sk.Enabled = !disabled[sk.ID]
					sk.Pinned = pinned[sk.ID]
					out = append(out, sk)
				}
			}
		} else {
			found := collectSkillsUnderDir(root.dir, root.packHint, root.source, "", root.removable)
			for _, sk := range found {
				if seenID[sk.ID] {
					continue
				}
				seenID[sk.ID] = true
				sk.Enabled = !disabled[sk.ID]
				sk.Pinned = pinned[sk.ID]
				out = append(out, sk)
			}
		}
	}

	sort.Slice(out, func(i, j int) bool {
		if out[i].Pack != out[j].Pack {
			return packPriority(out[i].Pack) < packPriority(out[j].Pack) || (packPriority(out[i].Pack) == packPriority(out[j].Pack) && out[i].Pack < out[j].Pack)
		}
		return out[i].Name < out[j].Name
	})
	return out
}

func packPriority(pack string) int {
	switch pack {
	case "nature-skills":
		return 0
	case "ccfa-skills":
		return 1
	case "claude", "codex", "agents":
		return 3
	default:
		return 2
	}
}

func readPackSourceRepo(packDir string) string {
	raw, err := os.ReadFile(filepath.Join(packDir, ".source.json"))
	if err != nil {
		return ""
	}
	var meta skillSourceMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		return ""
	}
	return meta.Repo
}

func collectSkillsUnderDir(baseDir, pack, source, sourceRepo string, removable bool) []InstalledSkill {
	var out []InstalledSkill
	_ = filepath.WalkDir(baseDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			name := d.Name()
			if name == ".git" || name == "evaluation" || name == "node_modules" || name == "__pycache__" {
				return filepath.SkipDir
			}
			// Do not recurse into references/scripts/assets inside a skill directory
			if name == "references" || name == "scripts" || name == "assets" {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Name() != "SKILL.md" {
			return nil
		}
		skillDir := filepath.Dir(path)
		raw, err := os.ReadFile(path)
		if err != nil {
			return nil
		}
		fallbackName := filepath.Base(skillDir)
		if skillDir == baseDir {
			fallbackName = pack
		}
		name, desc, _ := ParseSkillMarkdown(string(raw), fallbackName)
		id := pack + "/" + fallbackName
		if fallbackName == pack {
			id = pack
		}
		relFiles, hasRefs, hasScripts := listSkillSupportFiles(skillDir)
		out = append(out, InstalledSkill{
			ID:            id,
			Name:          name,
			Pack:          pack,
			Source:        source,
			SourceRepo:    sourceRepo,
			Description:   desc,
			SkillPath:     path,
			RelFiles:      relFiles,
			HasReferences: hasRefs,
			HasScripts:    hasScripts,
			Enabled:       true,
			Removable:     removable,
		})
		return nil
	})
	return out
}

func listSkillSupportFiles(skillDir string) (files []string, hasRefs bool, hasScripts bool) {
	_ = filepath.WalkDir(skillDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			switch d.Name() {
			case ".git", "__pycache__", "node_modules":
				return filepath.SkipDir
			case "references":
				hasRefs = true
			case "scripts":
				hasScripts = true
			}
			return nil
		}
		if d.Name() == "SKILL.md" {
			return nil
		}
		rel, err := filepath.Rel(skillDir, path)
		if err != nil {
			return nil
		}
		files = append(files, filepath.ToSlash(rel))
		return nil
	})
	sort.Strings(files)
	if len(files) > 40 {
		files = files[:40]
	}
	return files, hasRefs, hasScripts
}

// InstallSkillRepo clones a GitHub skill repository and installs all SKILL.md directories
// into <dataRoot>/app/researchbot/skills/<pack>/, skipping large (>2MB) binary sample payloads.
func InstallSkillRepo(ctx context.Context, dataRoot, repoSpec string) (pack string, installedCount int, err error) {
	pack, slug, cloneURL, err := ResolveSkillRepoTarget(repoSpec)
	if err != nil {
		return "", 0, err
	}
	tmpDir, err := os.MkdirTemp("", "readx-skill-clone-*")
	if err != nil {
		return "", 0, err
	}
	defer os.RemoveAll(tmpDir)

	cmd := exec.CommandContext(ctx, "git", "clone", "--depth", "1", cloneURL, tmpDir)
	if out, err := cmd.CombinedOutput(); err != nil {
		msg := strings.TrimSpace(string(out))
		if msg == "" {
			msg = err.Error()
		}
		return "", 0, fmt.Errorf("克隆技能仓库失败 (%s): %s", slug, msg)
	}

	var skillDirs []string
	_ = filepath.WalkDir(tmpDir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if d.IsDir() {
			switch d.Name() {
			case ".git", "evaluation", "node_modules", "__pycache__":
				return filepath.SkipDir
			}
			return nil
		}
		if d.Name() == "SKILL.md" {
			skillDirs = append(skillDirs, filepath.Dir(path))
		}
		return nil
	})
	if len(skillDirs) == 0 {
		return "", 0, fmt.Errorf("仓库 %s 中未发现 SKILL.md 技能定义", slug)
	}

	managedRoot := managedSkillsRoot(dataRoot)
	if err := os.MkdirAll(managedRoot, 0o755); err != nil {
		return "", 0, err
	}
	stageDir := filepath.Join(managedRoot, "."+pack+".staging")
	targetDir := filepath.Join(managedRoot, pack)
	_ = os.RemoveAll(stageDir)
	if err := os.MkdirAll(stageDir, 0o755); err != nil {
		return "", 0, err
	}

	for _, sDir := range skillDirs {
		relDir, err := filepath.Rel(tmpDir, sDir)
		if err != nil {
			continue
		}
		relSlash := filepath.ToSlash(relDir)
		// Normalize common `<repo>/skills/<skill-name>` layout cleanly while preserving unique names.
		if strings.HasPrefix(relSlash, "skills/") {
			relSlash = strings.TrimPrefix(relSlash, "skills/")
		}
		if relSlash == "." || relSlash == "" {
			relSlash = pack
		}
		destSkillDir := filepath.Join(stageDir, filepath.FromSlash(relSlash))
		if err := copySkillTree(sDir, destSkillDir); err != nil {
			_ = os.RemoveAll(stageDir)
			return "", 0, err
		}
		installedCount++
	}

	metaBytes, _ := json.MarshalIndent(skillSourceMeta{
		Repo:      slug,
		URL:       cloneURL,
		UpdatedAt: nowISO(),
	}, "", "  ")
	_ = os.WriteFile(filepath.Join(stageDir, ".source.json"), metaBytes, 0o644)

	backupDir := filepath.Join(managedRoot, "."+pack+".bak")
	_ = os.RemoveAll(backupDir)
	if _, err := os.Stat(targetDir); err == nil {
		_ = os.Rename(targetDir, backupDir)
	}
	if err := os.Rename(stageDir, targetDir); err != nil {
		_ = os.Rename(backupDir, targetDir)
		return "", 0, err
	}
	_ = os.RemoveAll(backupDir)
	return pack, installedCount, nil
}

func copySkillTree(srcDir, dstDir string) error {
	return filepath.WalkDir(srcDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		rel, err := filepath.Rel(srcDir, path)
		if err != nil {
			return nil
		}
		if d.IsDir() {
			switch d.Name() {
			case ".git", "node_modules", "__pycache__":
				return filepath.SkipDir
			}
			return os.MkdirAll(filepath.Join(dstDir, rel), 0o755)
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		if info.Size() > maxSkillCopyFileBytes {
			return nil
		}
		return copySingleFile(path, filepath.Join(dstDir, rel))
	})
}

func copySingleFile(src, dst string) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	defer out.Close()
	if _, err := io.Copy(out, in); err != nil {
		return err
	}
	return out.Close()
}

// UninstallSkillPack removes a managed skill pack under <dataRoot>/app/researchbot/skills/<pack>.
func UninstallSkillPack(dataRoot, pack string) error {
	clean := sanitizePackName(pack)
	if clean == "" {
		return fmt.Errorf("无效技能包名称")
	}
	root := filepath.Clean(managedSkillsRoot(dataRoot))
	target := filepath.Clean(filepath.Join(root, clean))
	rel, err := filepath.Rel(root, target)
	if err != nil || rel == "." || strings.HasPrefix(rel, "..") || strings.ContainsRune(rel, os.PathSeparator) {
		return fmt.Errorf("拒绝越界删除技能包: %s", pack)
	}
	if _, err := os.Stat(target); os.IsNotExist(err) {
		return fmt.Errorf("未找到可卸载的技能包: %s", clean)
	}
	return os.RemoveAll(target)
}

// ReadSkillContent reads SKILL.md or a relative file inside skill's directory with path-traversal protection.
func ReadSkillContent(skill InstalledSkill, relFile string) (resolvedFile string, content string, err error) {
	skillDir := filepath.Dir(skill.SkillPath)
	rel := strings.TrimSpace(filepath.ToSlash(relFile))
	if rel == "" || rel == "." {
		rel = "SKILL.md"
	}
	target := filepath.Clean(filepath.Join(skillDir, filepath.FromSlash(rel)))
	cleanDir := filepath.Clean(skillDir)
	diff, err := filepath.Rel(cleanDir, target)
	if err != nil || diff == ".." || strings.HasPrefix(diff, ".."+string(os.PathSeparator)) {
		return "", "", fmt.Errorf("路径越界: %s", relFile)
	}
	raw, err := os.ReadFile(target)
	if err != nil {
		return "", "", err
	}
	text := string(raw)
	if len(text) > maxSkillReadBytes {
		text = text[:maxSkillReadBytes] + "\n\n... (文件超过 64KB，已截断)"
	}
	return filepath.ToSlash(diff), text, nil
}

func FindSkillByRef(skills []InstalledSkill, ref string) (InstalledSkill, bool) {
	q := strings.TrimSpace(strings.ToLower(ref))
	if q == "" {
		return InstalledSkill{}, false
	}
	for _, sk := range skills {
		if strings.ToLower(sk.ID) == q {
			return sk, true
		}
	}
	for _, sk := range skills {
		if strings.ToLower(sk.Name) == q {
			return sk, true
		}
	}
	for _, sk := range skills {
		if strings.HasSuffix(strings.ToLower(sk.ID), "/"+q) {
			return sk, true
		}
	}
	return InstalledSkill{}, false
}

var skillRoleExactTable = map[string]string{
	// Chief (总管: 统筹、流程、脚手架、全局协作基座)
	"ccfa-skills/ccf-pipeline-orchestrator": "chief",
	"ccfa-skills/ccf-project-scaffolder":    "chief",
	"ccfa-skills/ccf-common":                "chief",
	"ccfa-skills/ccf-humanization":          "chief",
	"ccfa-skills/ccf-skill-forger":          "chief",
	"nature-skills/nature-shared":           "chief",
	"nature-skills/nature-paper-to-patent":  "chief",

	// Scholar (文献侦察: 检索、下载、精读、翻译、追踪、范例卡)
	"ccfa-skills/ccf-literature-monitor":     "scholar",
	"ccfa-skills/ccf-literature-searcher":    "scholar",
	"ccfa-skills/ccf-paper-to-exemplar":      "scholar",
	"nature-skills/nature-academic-search":   "scholar",
	"nature-skills/nature-downloader":        "scholar",
	"nature-skills/nature-literature-pipeline": "scholar",
	"nature-skills/nature-paper-card":        "scholar",
	"nature-skills/nature-paper-xray":        "scholar",
	"nature-skills/nature-reader":            "scholar",
	"nature-skills/nature-paper-trans":       "scholar",

	// Architect (方案架构: 构思优化、实验设计、开题、论文撰稿润色)
	"ccfa-skills/ccf-idea-optimizer":      "architect",
	"ccfa-skills/ccf-experiment-designer": "architect",
	"ccfa-skills/ccf-paper-writer":        "architect",
	"nature-skills/nature-writing":        "architect",
	"nature-skills/nature-polishing":      "architect",
	"nature-skills/nature-proposal-writer": "architect",
	"nature-skills/nature-social-science": "architect",
	"nature-skills/nature-rockmech":       "architect",

	// Engineer (代码实验: 代码复现、实验记录、数据/代码可用性)
	"ccfa-skills/ccf-research-engineer":   "engineer",
	"nature-skills/nature-experiment-log": "engineer",
	"nature-skills/nature-data":           "engineer",

	// Critic (审稿质询: 审稿、完整性审计、Rebuttal、引文/投稿校验)
	"ccfa-skills/ccf-idea-reviewer":      "critic",
	"ccfa-skills/ccf-paper-reviewer":     "critic",
	"ccfa-skills/ccf-integrity-auditor":  "critic",
	"ccfa-skills/ccf-rebuttal-writer":    "critic",
	"ccfa-skills/ccf-submission-checker": "critic",
	"nature-skills/nature-reviewer":      "critic",
	"nature-skills/nature-response":      "critic",
	"nature-skills/nature-citation":      "critic",
	"nature-skills/nature-ref-verifier":  "critic",

	// Analyst (数据分析: 统计审计、科学绘图、视觉排版、PPT/Word 交付)
	"nature-skills/nature-statistics":  "analyst",
	"nature-skills/nature-figure":      "analyst",
	"ccfa-skills/ccf-visual-composer":  "analyst",
	"nature-skills/nature-paper2ppt":   "analyst",
	"nature-skills/nature-image2ppt":   "analyst",
	"nature-skills/nature-paper2word":  "analyst",
}

// RoleKeyForSkill determines the ideal research specialist role key
// (chief | scholar | architect | engineer | critic | analyst) for any skill.
func RoleKeyForSkill(sk InstalledSkill) string {
	if role, ok := skillRoleExactTable[strings.ToLower(sk.ID)]; ok {
		return role
	}
	hay := strings.ToLower(sk.ID + " " + sk.Name + " " + sk.Description)
	switch {
	case strings.Contains(hay, "review") || strings.Contains(hay, "rebuttal") || strings.Contains(hay, "response") ||
		strings.Contains(hay, "integrity") || strings.Contains(hay, "audit") || strings.Contains(hay, "verifier") ||
		strings.Contains(hay, "submission") || strings.Contains(hay, "citation") || strings.Contains(hay, "审稿"):
		return "critic"
	case strings.Contains(hay, "literature") || strings.Contains(hay, "search") || strings.Contains(hay, "reader") ||
		strings.Contains(hay, "xray") || strings.Contains(hay, "paper-card") || strings.Contains(hay, "trans") ||
		strings.Contains(hay, "download") || strings.Contains(hay, "exemplar") || strings.Contains(hay, "文献"):
		return "scholar"
	case strings.Contains(hay, "figure") || strings.Contains(hay, "visual") || strings.Contains(hay, "stat") ||
		strings.Contains(hay, "chart") || strings.Contains(hay, "ppt") || strings.Contains(hay, "word") ||
		strings.Contains(hay, "图表") || strings.Contains(hay, "统计"):
		return "analyst"
	case strings.Contains(hay, "engineer") || strings.Contains(hay, "code") || strings.Contains(hay, "debug") ||
		strings.Contains(hay, "experiment-log") || strings.Contains(hay, "data") || strings.Contains(hay, "代码"):
		return "engineer"
	case strings.Contains(hay, "idea") || strings.Contains(hay, "design") || strings.Contains(hay, "writing") ||
		strings.Contains(hay, "writer") || strings.Contains(hay, "polish") || strings.Contains(hay, "proposal") ||
		strings.Contains(hay, "写作") || strings.Contains(hay, "架构"):
		return "architect"
	default:
		return "chief"
	}
}

func matchBotForRoleKey(bots []Bot, roleKey string) string {
	aliases := map[string][]string{
		"scholar":   {"scout", "scholar"},
		"architect": {"architect"},
		"engineer":  {"engineer"},
		"critic":    {"critic"},
		"analyst":   {"analyst", "runner"},
		"writer":    {"writer"},
		"chief":     {"chief"},
	}
	for _, b := range bots {
		if strings.EqualFold(b.ID, roleKey) || strings.EqualFold(b.Name, roleKey) {
			return b.ID
		}
		for _, alias := range aliases[roleKey] {
			if strings.EqualFold(b.ID, alias) || strings.EqualFold(b.Name, alias) {
				return b.ID
			}
		}
	}
	roleKeywords := map[string][]string{
		"scholar":   {"文献", "综述", "检索", "阅读", "scholar", "literature"},
		"architect": {"架构", "方案", "写作", "撰稿", "architect", "writer", "proposal"},
		"engineer":  {"代码", "工程", "实验", "复现", "engineer", "coder", "dev"},
		"critic":    {"审稿", "质询", "评审", "审计", "critic", "reviewer"},
		"analyst":   {"分析", "统计", "图表", "数据", "可视化", "analyst", "data"},
		"writer":    {"执笔", "初稿", "写作", "writer"},
		"chief":     {"总管", "统筹", "chief"},
	}
	for _, b := range bots {
		hay := strings.ToLower(b.Name + " " + b.Role + " " + b.Instructions)
		for _, kw := range roleKeywords[roleKey] {
			if strings.Contains(hay, kw) {
				return b.ID
			}
		}
	}
	for _, b := range bots {
		if b.IsMain {
			return b.ID
		}
	}
	if len(bots) > 0 {
		return bots[0].ID
	}
	return ""
}

// BuildRoleSkillAssignments distributes all skills across bots by their roles.
func BuildRoleSkillAssignments(bots []Bot, skills []InstalledSkill) map[string][]string {
	out := make(map[string][]string, len(bots))
	for _, b := range bots {
		out[b.ID] = []string{}
	}
	for _, sk := range skills {
		roleKey := RoleKeyForSkill(sk)
		targetBotID := matchBotForRoleKey(bots, roleKey)
		if targetBotID == "" {
			continue
		}
		out[targetBotID] = appendUniqueString(out[targetBotID], sk.ID)
		// Ensure both Scout and Scholar receive literature/search skills when both exist.
		if roleKey == "scholar" {
			for _, b := range bots {
				if (strings.EqualFold(b.ID, "scout") || strings.EqualFold(b.ID, "scholar")) && b.ID != targetBotID {
					out[b.ID] = appendUniqueString(out[b.ID], sk.ID)
				}
			}
		}
	}
	return out
}

func appendUniqueString(list []string, item string) []string {
	for _, existing := range list {
		if existing == item {
			return list
		}
	}
	return append(list, item)
}

// SkillsForBot filters installed skills down to those enabled AND assigned to this Bot
// (or globally pinned by the user).
func SkillsForBot(bot Bot, skills []InstalledSkill) []InstalledSkill {
	assigned := make(map[string]bool, len(bot.SkillIDs))
	for _, id := range bot.SkillIDs {
		assigned[strings.ToLower(strings.TrimSpace(id))] = true
	}
	out := make([]InstalledSkill, 0, len(bot.SkillIDs)+4)
	for _, sk := range skills {
		if !sk.Enabled {
			continue
		}
		if sk.Pinned || assigned[strings.ToLower(sk.ID)] || assigned[strings.ToLower(sk.Name)] {
			out = append(out, sk)
		}
	}
	return out
}

func BotHasSkillAccess(bot Bot, sk InstalledSkill) bool {
	if !sk.Enabled {
		return false
	}
	if sk.Pinned {
		return true
	}
	for _, id := range bot.SkillIDs {
		norm := strings.ToLower(strings.TrimSpace(id))
		if norm == strings.ToLower(sk.ID) || norm == strings.ToLower(sk.Name) {
			return true
		}
	}
	return false
}
