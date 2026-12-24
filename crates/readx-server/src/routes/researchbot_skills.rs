//! ReadX Lab（ResearchBot）科研 Skill 完整纯 Rust 引擎：
//! - 递归扫描托管技能包（`<dataRoot>/app/researchbot/skills/<pack>/**/SKILL.md`）与本机技能目录（`~/.claude/skills`、`~/.codex/skills`、`~/.agents/skills`）
//! - 完整 YAML frontmatter 解析（含多行 `|` / `>` description、BOM/CRLF 兼容、首段兜底）与 `.source.json` 来源元数据
//! - 技能启停（`disabledSkillIds`）与全局常驻（`pinnedSkillIds`）持久化至 `researchbot_prefs`
//! - 42+ 项精确角色表 + 关键词兜底的 Bot 智能分配（`auto-assign`）与单项/批量分配（`assign`）
//! - GitHub 仓库与预设包（`nature-skills` / `ccfa-skills`）一键 `git clone --depth 1` 安装与安全卸载
//! - 渐进式披露 System Prompt 构造 + `read_skill` Agent 工具安全读取（防路径穿越 + UTF-8 安全 64KB 截断）
//! - 7 人科研团队预设初始化（`POST /v1/researchbot/presets/research-team`）

use crate::routes::researchbot::{build_roster_snapshot, load_bots, load_groups};
use crate::state::{api_err, now_iso, AppState};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use regex::Regex;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use uuid::Uuid;
use walkdir::WalkDir;

const MAX_SKILL_COPY_FILE_BYTES: u64 = 2 << 20; // 2 MB
const MAX_SKILL_READ_BYTES: usize = 64 * 1024;
const MAX_PINNED_PROMPT_BYTES: usize = 6000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledSkill {
    pub id: String,
    pub name: String,
    pub pack: String,
    pub source: String, // "managed" | "local"
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub source_repo: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub skill_path: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rel_files: Vec<String>,
    pub has_references: bool,
    pub has_scripts: bool,
    pub enabled: bool,
    pub pinned: bool,
    pub removable: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub problem: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SkillSourceMeta {
    #[serde(default)]
    repo: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    updated_at: String,
}

#[derive(Debug, Clone)]
pub(crate) struct SkillRootSpec {
    pub dir: PathBuf,
    pub source: &'static str, // "managed" | "local"
    pub pack_hint: String,
    pub removable: bool,
}

fn hide_console(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

pub fn managed_skills_root(data_root: &Path) -> PathBuf {
    data_root.join("app").join("researchbot").join("skills")
}

fn user_home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
}

pub fn sanitize_pack_name(name: &str) -> String {
    let lower = name.trim().to_ascii_lowercase();
    let cleaned: String = lower
        .chars()
        .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '-' || *c == '_')
        .collect();
    cleaned.trim_matches(|c| c == '-' || c == '_').to_string()
}

/// 将预设别名、GitHub `owner/repo` 或 GitHub URL 规范化为 `(pack_name, slug, clone_url)`。
pub fn resolve_skill_repo_target(input: &str) -> Result<(String, String, String), String> {
    static SLUG_RE: OnceLock<Regex> = OnceLock::new();
    static URL_RE: OnceLock<Regex> = OnceLock::new();
    let slug_re = SLUG_RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$").unwrap());
    let url_re = URL_RE.get_or_init(|| {
        Regex::new(r"^https://github\.com/([A-Za-z0-9._-]+/[A-Za-z0-9._-]+?)(?:\.git)?(?:/tree/[^?#]+)?/?$").unwrap()
    });

    let raw = input.trim();
    if raw.is_empty() {
        return Err("请输入 GitHub 仓库（如 Yuan1z0825/nature-skills）或预设包名".into());
    }
    match raw.to_ascii_lowercase().as_str() {
        "nature-skills" | "nature-skill" | "nature" => {
            return Ok((
                "nature-skills".into(),
                "Yuan1z0825/nature-skills".into(),
                "https://github.com/Yuan1z0825/nature-skills.git".into(),
            ));
        }
        "ccfa-skills" | "ccfa-skill" | "ccfa" => {
            return Ok((
                "ccfa-skills".into(),
                "mikubaka88/CCFA-Skills".into(),
                "https://github.com/mikubaka88/CCFA-Skills.git".into(),
            ));
        }
        _ => {}
    }

    let slug = if let Some(caps) = url_re.captures(raw) {
        caps.get(1).map(|m| m.as_str()).unwrap_or("").to_string()
    } else if slug_re.is_match(raw) {
        raw.trim_end_matches(".git").to_string()
    } else {
        return Err(format!("仅支持 GitHub 仓库地址或 owner/repo 格式: {raw}"));
    };

    let repo_part = slug.split('/').nth(1).unwrap_or("");
    let mut pack = sanitize_pack_name(repo_part);
    if pack.is_empty() {
        pack = "custom-skills".into();
    }
    let clone_url = format!("https://github.com/{slug}.git");
    Ok((pack, slug, clone_url))
}

fn unquote_yaml(s: &str) -> String {
    let s = s.trim();
    if s.len() >= 2 {
        let bytes = s.as_bytes();
        if (bytes[0] == b'"' && bytes[s.len() - 1] == b'"')
            || (bytes[0] == b'\'' && bytes[s.len() - 1] == b'\'')
        {
            return s[1..s.len() - 1].trim().to_string();
        }
    }
    s.to_string()
}

fn first_paragraph(md: &str) -> String {
    for line in md.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with('#') || t.starts_with("```") {
            continue;
        }
        return t.to_string();
    }
    String::new()
}

fn parse_frontmatter_fields(fm: &str) -> (String, String) {
    let lines: Vec<&str> = fm.split('\n').collect();
    let mut name = String::new();
    let mut desc = String::new();
    let mut i = 0usize;
    while i < lines.len() {
        let line = lines[i];
        let trimmed = line.trim();
        if line.is_empty()
            || line.starts_with(' ')
            || line.starts_with('\t')
            || trimmed.starts_with('#')
        {
            i += 1;
            continue;
        }
        if let Some(colon) = line.find(':') {
            if colon > 0 {
                let key = line[..colon].trim();
                let val = line[colon + 1..].trim();
                match key {
                    "name" => name = unquote_yaml(val),
                    "description" => {
                        if matches!(val, "|" | "|-" | ">" | ">-") {
                            let mut collected = Vec::new();
                            while i + 1 < lines.len() {
                                let next = lines[i + 1];
                                if next.trim().is_empty() {
                                    i += 1;
                                    continue;
                                }
                                if !next.starts_with(' ') && !next.starts_with('\t') {
                                    break;
                                }
                                collected.push(next.trim().to_string());
                                i += 1;
                            }
                            desc = collected.join(" ");
                        } else {
                            desc = unquote_yaml(val);
                        }
                    }
                    _ => {}
                }
            }
        }
        i += 1;
    }
    (name.trim().to_string(), desc.trim().to_string())
}

/// 解析 `SKILL.md` 的 YAML frontmatter（`name`, `description`）与正文。
pub fn parse_skill_markdown(raw: &str, fallback_name: &str) -> (String, String, String) {
    let text = raw
        .trim_start_matches('\u{feff}')
        .replace("\r\n", "\n")
        .replace('\r', "\n");

    let mut name = fallback_name.to_string();
    let mut body = text.trim().to_string();

    if !text.starts_with("---\n") {
        let desc = first_paragraph(&body);
        return (name, desc, body);
    }

    let rest = &text[4..];
    let (end_idx, end_len) = if let Some(idx) = rest.find("\n---\n") {
        (Some(idx), 5usize)
    } else if rest.ends_with("\n---") {
        (Some(rest.len() - 4), 4usize)
    } else {
        (None, 0usize)
    };

    let Some(end_idx) = end_idx else {
        let desc = first_paragraph(&body);
        return (name, desc, body);
    };

    let fm = &rest[..end_idx];
    body = rest[end_idx + end_len..].trim().to_string();
    let (parsed_name, parsed_desc) = parse_frontmatter_fields(fm);
    if !parsed_name.is_empty() {
        name = parsed_name;
    }
    let description = if !parsed_desc.is_empty() {
        parsed_desc
    } else {
        first_paragraph(&body)
    };
    (name, description, body)
}

fn pack_priority(pack: &str) -> u8 {
    match pack {
        "nature-skills" => 0,
        "ccfa-skills" => 1,
        "claude" | "codex" | "agents" => 3,
        _ => 2,
    }
}

fn read_pack_source_repo(pack_dir: &Path) -> String {
    let raw = match fs::read_to_string(pack_dir.join(".source.json")) {
        Ok(s) => s,
        Err(_) => return String::new(),
    };
    serde_json::from_str::<SkillSourceMeta>(&raw)
        .map(|m| m.repo)
        .unwrap_or_default()
}

fn path_to_slash(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

fn list_skill_support_files(skill_dir: &Path) -> (Vec<String>, bool, bool) {
    let mut files = Vec::new();
    let mut has_refs = false;
    let mut has_scripts = false;

    let walker = WalkDir::new(skill_dir).into_iter().filter_entry(|e| {
        if e.depth() == 0 {
            return true;
        }
        if e.file_type().is_dir() {
            let n = e.file_name().to_string_lossy();
            if matches!(n.as_ref(), ".git" | "__pycache__" | "node_modules") {
                return false;
            }
        }
        true
    });

    for entry in walker.flatten() {
        if entry.depth() == 0 {
            continue;
        }
        if entry.file_type().is_dir() {
            let n = entry.file_name().to_string_lossy();
            if n == "references" {
                has_refs = true;
            } else if n == "scripts" {
                has_scripts = true;
            }
            continue;
        }
        if entry.file_name().to_string_lossy() == "SKILL.md" {
            continue;
        }
        if let Ok(rel) = entry.path().strip_prefix(skill_dir) {
            files.push(path_to_slash(rel));
        }
    }

    files.sort();
    files.truncate(40);
    (files, has_refs, has_scripts)
}

fn collect_skills_under_dir(
    base_dir: &Path,
    pack: &str,
    source: &str,
    source_repo: &str,
    removable: bool,
) -> Vec<InstalledSkill> {
    let mut out = Vec::new();
    let walker = WalkDir::new(base_dir).into_iter().filter_entry(|e| {
        if e.depth() == 0 {
            return true;
        }
        if e.file_type().is_dir() {
            let n = e.file_name().to_string_lossy();
            if matches!(
                n.as_ref(),
                ".git" | "evaluation" | "node_modules" | "__pycache__" | "references" | "scripts" | "assets"
            ) {
                return false;
            }
        }
        true
    });

    for entry in walker.flatten() {
        if !entry.file_type().is_file() {
            continue;
        }
        if entry.file_name().to_string_lossy() != "SKILL.md" {
            continue;
        }
        let path = entry.path();
        let Some(skill_dir) = path.parent() else {
            continue;
        };
        let Ok(raw) = fs::read_to_string(path) else {
            continue;
        };
        let fallback_name = if skill_dir == base_dir {
            pack.to_string()
        } else {
            skill_dir
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| pack.to_string())
        };
        let (name, description, _) = parse_skill_markdown(&raw, &fallback_name);
        let problem = validate_skill_spec(&name, &description);
        let id = if fallback_name == pack {
            pack.to_string()
        } else {
            format!("{pack}/{fallback_name}")
        };
        let (rel_files, has_references, has_scripts) = list_skill_support_files(skill_dir);
        out.push(InstalledSkill {
            id,
            name,
            pack: pack.to_string(),
            source: source.to_string(),
            source_repo: source_repo.to_string(),
            description,
            skill_path: path.display().to_string(),
            rel_files,
            has_references,
            has_scripts,
            enabled: true,
            pinned: false,
            removable,
            problem,
        });
    }
    out
}

pub(crate) fn scan_installed_skills_with_roots(
    roots: &[SkillRootSpec],
    disabled: &HashSet<String>,
    pinned: &HashSet<String>,
) -> Vec<InstalledSkill> {
    let mut out = Vec::new();
    let mut seen_id = HashSet::new();

    for root in roots {
        if !root.dir.is_dir() {
            continue;
        }
        if root.source == "managed" {
            let Ok(entries) = fs::read_dir(&root.dir) else {
                continue;
            };
            for ent in entries.flatten() {
                let path = ent.path();
                if !path.is_dir() {
                    continue;
                }
                let pack_name = ent.file_name().to_string_lossy().to_string();
                if pack_name.starts_with('.') {
                    continue;
                }
                let source_repo = read_pack_source_repo(&path);
                for mut sk in collect_skills_under_dir(
                    &path,
                    &pack_name,
                    root.source,
                    &source_repo,
                    root.removable,
                ) {
                    if !seen_id.insert(sk.id.clone()) {
                        continue;
                    }
                    sk.enabled = !disabled.contains(&sk.id);
                    sk.pinned = pinned.contains(&sk.id);
                    out.push(sk);
                }
            }
        } else {
            for mut sk in collect_skills_under_dir(
                &root.dir,
                &root.pack_hint,
                root.source,
                "",
                root.removable,
            ) {
                if !seen_id.insert(sk.id.clone()) {
                    continue;
                }
                sk.enabled = !disabled.contains(&sk.id);
                sk.pinned = pinned.contains(&sk.id);
                out.push(sk);
            }
        }
    }

    out.sort_by(|a, b| {
        if a.pack != b.pack {
            pack_priority(&a.pack)
                .cmp(&pack_priority(&b.pack))
                .then_with(|| a.pack.cmp(&b.pack))
        } else {
            a.name.cmp(&b.name)
        }
    });
    out
}

const SKILLS_CACHE_TTL: Duration = Duration::from_secs(20);
static SKILLS_SCAN_CACHE: OnceLock<Mutex<Option<(Instant, PathBuf, Vec<InstalledSkill>)>>> =
    OnceLock::new();

pub fn invalidate_skills_cache() {
    if let Some(lock) = SKILLS_SCAN_CACHE.get() {
        if let Ok(mut guard) = lock.lock() {
            *guard = None;
        }
    }
}

pub fn scan_installed_skills(
    data_root: &Path,
    disabled: &HashSet<String>,
    pinned: &HashSet<String>,
) -> Vec<InstalledSkill> {
    let cache = SKILLS_SCAN_CACHE.get_or_init(|| Mutex::new(None));
    let mut skills = if let Ok(guard) = cache.lock() {
        if let Some((ts, cached_root, cached_skills)) = guard.as_ref() {
            if cached_root == data_root && ts.elapsed() < SKILLS_CACHE_TTL {
                Some(cached_skills.clone())
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };

    if skills.is_none() {
        let primary = managed_skills_root(data_root);
        let mut roots = vec![SkillRootSpec {
            dir: primary.clone(),
            source: "managed",
            pack_hint: String::new(),
            removable: true,
        }];
        let alt = data_root.join("researchbot").join("skills");
        if alt != primary {
            roots.push(SkillRootSpec {
                dir: alt,
                source: "managed",
                pack_hint: String::new(),
                removable: false,
            });
        }
        if std::env::var("RESEARCHBOT_DISABLE_HOME_SKILLS")
            .unwrap_or_default()
            .is_empty()
        {
            if let Some(home) = user_home_dir() {
                roots.push(SkillRootSpec {
                    dir: home.join(".claude").join("skills"),
                    source: "local",
                    pack_hint: "claude".into(),
                    removable: false,
                });
                roots.push(SkillRootSpec {
                    dir: home.join(".codex").join("skills"),
                    source: "local",
                    pack_hint: "codex".into(),
                    removable: false,
                });
                roots.push(SkillRootSpec {
                    dir: home.join(".agents").join("skills"),
                    source: "local",
                    pack_hint: "agents".into(),
                    removable: false,
                });
            }
        }
        let empty = HashSet::new();
        let scanned = scan_installed_skills_with_roots(&roots, &empty, &empty);
        if let Ok(mut guard) = cache.lock() {
            *guard = Some((Instant::now(), data_root.to_path_buf(), scanned.clone()));
        }
        skills = Some(scanned);
    }

    let mut out = skills.unwrap_or_default();
    for sk in &mut out {
        sk.enabled = !disabled.contains(&sk.id);
        sk.pinned = pinned.contains(&sk.id);
    }
    out
}

fn load_team_prefs_value(state: &AppState) -> Value {
    let default_val = json!({
        "appearance": { "theme": "readx", "mode": "system", "layout": "bubble", "density": "standard", "avatarMotion": "normal", "effects": "full", "messageWidth": 80, "fontSize": 14, "showThinking": true },
        "enterToSend": true,
        "defaultPermission": "full",
        "memorySizeTeam": 4000,
        "memorySizeGroup": 12000,
        "memorySizeBot": 8000,
        "backgroundAfterSec": 60,
        "disabledSkillIds": [],
        "pinnedSkillIds": [],
    });
    state
        .db_lock()
        .ok()
        .and_then(|conn| {
            conn.query_row(
                "SELECT value_json FROM researchbot_prefs WHERE key = 'team_prefs'",
                [],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .ok()
            .flatten()
        })
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .filter(|v| v.is_object())
        .unwrap_or(default_val)
}

fn save_team_prefs_value(state: &AppState, prefs: &Value) -> Result<(), String> {
    let conn = state.db_lock().map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO researchbot_prefs(key, value_json, updated_at) VALUES('team_prefs', ?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        params![prefs.to_string(), now_iso()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn extract_string_set(prefs: &Value, field: &str) -> HashSet<String> {
    prefs
        .get(field)
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(str::trim))
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default()
}

fn toggle_string_array(prefs: &mut Value, field: &str, target: &str, include: bool) {
    let Some(obj) = prefs.as_object_mut() else {
        return;
    };
    let mut list: Vec<String> = obj
        .get(field)
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let mut out = Vec::with_capacity(list.len() + 1);
    let mut seen = false;
    for item in list.drain(..) {
        if item == target {
            seen = true;
            if include {
                out.push(item);
            }
            continue;
        }
        out.push(item);
    }
    if include && !seen {
        out.push(target.to_string());
    }
    obj.insert(field.to_string(), json!(out));
}

pub fn list_installed_skills(state: &AppState) -> Vec<InstalledSkill> {
    let prefs = load_team_prefs_value(state);
    let disabled = extract_string_set(&prefs, "disabledSkillIds");
    let pinned = extract_string_set(&prefs, "pinnedSkillIds");
    scan_installed_skills(&state.cfg.data_root, &disabled, &pinned)
}

pub fn list_installed_skills_json(state: &AppState) -> Vec<Value> {
    list_installed_skills(state)
        .into_iter()
        .filter_map(|sk| serde_json::to_value(sk).ok())
        .collect()
}

pub fn find_skill_by_ref<'a>(skills: &'a [InstalledSkill], reference: &str) -> Option<&'a InstalledSkill> {
    let q = reference.trim().to_ascii_lowercase();
    if q.is_empty() {
        return None;
    }
    if let Some(sk) = skills.iter().find(|s| s.id.to_ascii_lowercase() == q) {
        return Some(sk);
    }
    if let Some(sk) = skills.iter().find(|s| s.name.to_ascii_lowercase() == q) {
        return Some(sk);
    }
    let suffix = format!("/{q}");
    skills
        .iter()
        .find(|s| s.id.to_ascii_lowercase().ends_with(&suffix))
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut idx = max_bytes;
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    &s[..idx]
}

/// 安全读取 Skill 目录内的 `SKILL.md` 或相对支持文件（防 `..` 路径穿越 + 64KB UTF-8 截断）。
pub fn read_skill_content(skill: &InstalledSkill, rel_file: &str) -> Result<(String, String), String> {
    let skill_dir = Path::new(&skill.skill_path)
        .parent()
        .ok_or_else(|| "技能路径无效".to_string())?;
    let rel_norm = rel_file.trim().replace('\\', "/");
    let rel = if rel_norm.is_empty() || rel_norm == "." {
        "SKILL.md"
    } else {
        rel_norm.as_str()
    };

    let mut clean_rel = PathBuf::new();
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(seg) => clean_rel.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("路径越界: {rel_file}"));
            }
        }
    }
    if clean_rel.as_os_str().is_empty() {
        clean_rel.push("SKILL.md");
    }

    let target = skill_dir.join(&clean_rel);
    if !target.starts_with(skill_dir) {
        return Err(format!("路径越界: {rel_file}"));
    }
    let raw = fs::read_to_string(&target).map_err(|e| format!("读取失败 ({}): {e}", path_to_slash(&clean_rel)))?;
    let content = if raw.len() > MAX_SKILL_READ_BYTES {
        format!(
            "{}\n\n... (文件超过 64KB，已截断)",
            truncate_utf8_bytes(&raw, MAX_SKILL_READ_BYTES)
        )
    } else {
        raw
    };
    Ok((path_to_slash(&clean_rel), content))
}

/// 42+ 项精确角色映射 + 关键词兜底，100% 对齐原版 Go `RoleKeyForSkill`。
pub fn role_key_for_skill(sk: &InstalledSkill) -> &'static str {
    match sk.id.to_ascii_lowercase().as_str() {
        // Chief (总管: 统筹、流程、脚手架、全局协作基座)
        "ccfa-skills/ccf-pipeline-orchestrator"
        | "ccfa-skills/ccf-project-scaffolder"
        | "ccfa-skills/ccf-common"
        | "ccfa-skills/ccf-humanization"
        | "ccfa-skills/ccf-skill-forger"
        | "nature-skills/nature-shared"
        | "nature-skills/nature-paper-to-patent" => return "chief",

        // Scholar (文献侦察: 检索、下载、精读、翻译、追踪、范例卡)
        "ccfa-skills/ccf-literature-monitor"
        | "ccfa-skills/ccf-literature-searcher"
        | "ccfa-skills/ccf-paper-to-exemplar"
        | "nature-skills/nature-academic-search"
        | "nature-skills/nature-downloader"
        | "nature-skills/nature-literature-pipeline"
        | "nature-skills/nature-paper-card"
        | "nature-skills/nature-paper-xray"
        | "nature-skills/nature-reader"
        | "nature-skills/nature-paper-trans"
        | "readx-research/scout-web-search" => return "scholar",

        // Architect (方案架构: 构思优化、实验设计、开题、论文撰稿润色)
        "ccfa-skills/ccf-idea-optimizer"
        | "ccfa-skills/ccf-experiment-designer"
        | "ccfa-skills/ccf-paper-writer"
        | "nature-skills/nature-writing"
        | "nature-skills/nature-polishing"
        | "nature-skills/nature-proposal-writer"
        | "nature-skills/nature-social-science"
        | "nature-skills/nature-rockmech" => return "architect",

        // Engineer (代码实验: 代码复现、实验记录、数据/代码可用性)
        "ccfa-skills/ccf-research-engineer"
        | "nature-skills/nature-experiment-log"
        | "nature-skills/nature-data" => return "engineer",

        // Critic (审稿质询: 审稿、完整性审计、Rebuttal、引文/投稿校验)
        "ccfa-skills/ccf-idea-reviewer"
        | "ccfa-skills/ccf-paper-reviewer"
        | "ccfa-skills/ccf-integrity-auditor"
        | "ccfa-skills/ccf-rebuttal-writer"
        | "ccfa-skills/ccf-submission-checker"
        | "nature-skills/nature-reviewer"
        | "nature-skills/nature-response"
        | "nature-skills/nature-citation"
        | "nature-skills/nature-ref-verifier" => return "critic",

        // Analyst (数据分析: 统计审计、科学绘图、视觉排版、PPT/Word 交付)
        "nature-skills/nature-statistics"
        | "nature-skills/nature-figure"
        | "ccfa-skills/ccf-visual-composer"
        | "nature-skills/nature-paper2ppt"
        | "nature-skills/nature-image2ppt"
        | "nature-skills/nature-paper2word" => return "analyst",
        _ => {}
    }

    let hay = format!("{} {} {}", sk.id, sk.name, sk.description).to_ascii_lowercase();
    let raw_hay = format!("{} {} {}", sk.id, sk.name, sk.description);
    if hay.contains("review")
        || hay.contains("rebuttal")
        || hay.contains("response")
        || hay.contains("integrity")
        || hay.contains("audit")
        || hay.contains("verifier")
        || hay.contains("submission")
        || hay.contains("citation")
        || raw_hay.contains("审稿")
    {
        "critic"
    } else if hay.contains("literature")
        || hay.contains("search")
        || hay.contains("reader")
        || hay.contains("xray")
        || hay.contains("paper-card")
        || hay.contains("trans")
        || hay.contains("download")
        || hay.contains("exemplar")
        || raw_hay.contains("文献")
    {
        "scholar"
    } else if hay.contains("figure")
        || hay.contains("visual")
        || hay.contains("stat")
        || hay.contains("chart")
        || hay.contains("ppt")
        || hay.contains("word")
        || raw_hay.contains("图表")
        || raw_hay.contains("统计")
    {
        "analyst"
    } else if hay.contains("engineer")
        || hay.contains("code")
        || hay.contains("debug")
        || hay.contains("experiment-log")
        || hay.contains("data")
        || raw_hay.contains("代码")
    {
        "engineer"
    } else if hay.contains("idea")
        || hay.contains("design")
        || hay.contains("writing")
        || hay.contains("writer")
        || hay.contains("polish")
        || hay.contains("proposal")
        || raw_hay.contains("写作")
        || raw_hay.contains("架构")
    {
        "architect"
    } else {
        "chief"
    }
}

#[derive(Debug, Clone)]
pub struct BotBrief {
    pub id: String,
    pub name: String,
    pub role: String,
    pub instructions: String,
    pub is_main: bool,
    pub skill_ids: Vec<String>,
}

fn match_bot_for_role_key(bots: &[BotBrief], role_key: &str) -> String {
    let aliases: &[&str] = match role_key {
        "scholar" => &["scout", "scholar"],
        "architect" => &["architect"],
        "engineer" => &["engineer"],
        "critic" => &["critic"],
        "analyst" => &["analyst", "runner"],
        "writer" => &["writer"],
        "chief" => &["chief"],
        _ => &[],
    };
    for b in bots {
        if b.id.eq_ignore_ascii_case(role_key) || b.name.eq_ignore_ascii_case(role_key) {
            return b.id.clone();
        }
        for alias in aliases {
            if b.id.eq_ignore_ascii_case(alias) || b.name.eq_ignore_ascii_case(alias) {
                return b.id.clone();
            }
        }
    }
    let keywords: &[&str] = match role_key {
        "scholar" => &["文献", "综述", "检索", "阅读", "scholar", "literature"],
        "architect" => &["架构", "方案", "写作", "撰稿", "architect", "writer", "proposal"],
        "engineer" => &["代码", "工程", "实验", "复现", "engineer", "coder", "dev"],
        "critic" => &["审稿", "质询", "评审", "审计", "critic", "reviewer"],
        "analyst" => &["分析", "统计", "图表", "数据", "可视化", "analyst", "data"],
        "writer" => &["执笔", "初稿", "写作", "writer"],
        "chief" => &["总管", "统筹", "chief"],
        _ => &[],
    };
    for b in bots {
        let hay_raw = format!("{} {} {}", b.name, b.role, b.instructions);
        let hay_low = hay_raw.to_ascii_lowercase();
        for kw in keywords {
            if hay_raw.contains(kw) || hay_low.contains(kw) {
                return b.id.clone();
            }
        }
    }
    if let Some(main_bot) = bots.iter().find(|b| b.is_main) {
        return main_bot.id.clone();
    }
    bots.first().map(|b| b.id.clone()).unwrap_or_default()
}

fn push_unique(list: &mut Vec<String>, item: String) {
    if !list.iter().any(|x| x == &item) {
        list.push(item);
    }
}

pub fn build_role_skill_assignments(
    bots: &[BotBrief],
    skills: &[InstalledSkill],
) -> HashMap<String, Vec<String>> {
    let mut out: HashMap<String, Vec<String>> = bots
        .iter()
        .map(|b| (b.id.clone(), Vec::new()))
        .collect();

    for sk in skills {
        let role_key = role_key_for_skill(sk);
        let target_bot_id = match_bot_for_role_key(bots, role_key);
        if target_bot_id.is_empty() {
            continue;
        }
        if let Some(entry) = out.get_mut(&target_bot_id) {
            push_unique(entry, sk.id.clone());
        }
        // 同时存在 Scout 和 Scholar 时，两者都分到文献/检索类 Skill。
        if role_key == "scholar" {
            for b in bots {
                if (b.id.eq_ignore_ascii_case("scout") || b.id.eq_ignore_ascii_case("scholar"))
                    && b.id != target_bot_id
                {
                    if let Some(entry) = out.get_mut(&b.id) {
                        push_unique(entry, sk.id.clone());
                    }
                }
            }
        }
    }
    out
}

pub fn skills_for_bot(bot_skill_ids: &[String], skills: &[InstalledSkill]) -> Vec<InstalledSkill> {
    let assigned: HashSet<String> = bot_skill_ids
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    skills
        .iter()
        .filter(|sk| {
            sk.enabled
                && (sk.pinned
                    || assigned.contains(&sk.id.to_ascii_lowercase())
                    || assigned.contains(&sk.name.to_ascii_lowercase()))
        })
        .cloned()
        .collect()
}

pub fn bot_has_skill_access(bot_skill_ids: &[String], sk: &InstalledSkill) -> bool {
    if !sk.enabled {
        return false;
    }
    if sk.pinned {
        return true;
    }
    let sk_id = sk.id.to_ascii_lowercase();
    let sk_name = sk.name.to_ascii_lowercase();
    bot_skill_ids.iter().any(|id| {
        let norm = id.trim().to_ascii_lowercase();
        norm == sk_id || norm == sk_name
    })
}

fn load_bot_briefs(state: &AppState) -> Vec<BotBrief> {
    load_bots(state)
        .into_iter()
        .map(|b| BotBrief {
            id: b["id"].as_str().unwrap_or("").to_string(),
            name: b["name"].as_str().unwrap_or("").to_string(),
            role: b["role"].as_str().unwrap_or("").to_string(),
            instructions: b["instructions"].as_str().unwrap_or("").to_string(),
            is_main: b["isMain"].as_bool().unwrap_or(false),
            skill_ids: b["skillIds"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default(),
        })
        .filter(|b| !b.id.is_empty())
        .collect()
}

/// 为指定 Bot 拼装 System Prompt 的科研 Skill 片段（全局常驻全文 + 已分配渐进式披露目录）。
pub fn build_skills_prompt_section(state: &AppState, bot_id: &str) -> String {
    let all_skills = list_installed_skills(state);
    if all_skills.is_empty() {
        return String::new();
    }
    let bots = load_bot_briefs(state);
    let bot_skill_ids = bots
        .iter()
        .find(|b| b.id == bot_id)
        .map(|b| b.skill_ids.clone())
        .unwrap_or_default();

    let bot_skills = skills_for_bot(&bot_skill_ids, &all_skills);
    if bot_skills.is_empty() {
        return String::new();
    }

    let mut pinned = Vec::new();
    let mut catalog = Vec::new();
    for sk in bot_skills {
        if !sk.enabled {
            continue;
        }
        if sk.pinned {
            pinned.push(sk);
        } else {
            catalog.push(sk);
        }
    }

    let mut out = String::new();
    if !pinned.is_empty() {
        out.push_str("\n\n## Pinned Research Skills (Full Instructions)");
        for sk in &pinned {
            if let Ok((_, body)) = read_skill_content(sk, "SKILL.md") {
                let trimmed = body.trim();
                if !trimmed.is_empty() {
                    let snippet = if trimmed.len() > MAX_PINNED_PROMPT_BYTES {
                        format!(
                            "{}\n... (truncated, use read_skill for full text)",
                            truncate_utf8_bytes(trimmed, MAX_PINNED_PROMPT_BYTES)
                        )
                    } else {
                        trimmed.to_string()
                    };
                    out.push_str(&format!("\n### {} [{}]\n{}\n", sk.name, sk.pack, snippet));
                }
            }
        }
    }
    if !catalog.is_empty() {
        out.push_str("\n\n## Installed Research Skills (Progressive Disclosure)");
        out.push_str("\nWhen a task matches any skill below, call read_skill({\"skill\": \"<name>\"}) first to load its full SKILL.md workflow and references:");
        for sk in &catalog {
            let desc_raw = sk.description.trim();
            let desc: String = if desc_raw.chars().count() > 140 {
                format!("{}…", desc_raw.chars().take(140).collect::<String>())
            } else {
                desc_raw.to_string()
            };
            out.push_str(&format!("\n- {} [{}]: {}", sk.name, sk.pack, desc));
        }
    }
    out
}

/// 供自主 Agent 循环的 `read_skill` 工具调用。
pub fn execute_read_skill_tool(
    state: &AppState,
    bot_id: &str,
    skill_ref: &str,
    rel_file: &str,
) -> (bool, String) {
    let skills = list_installed_skills(state);
    let Some(sk) = find_skill_by_ref(&skills, skill_ref) else {
        return (false, format!("未找到已安装技能: {skill_ref}"));
    };
    if !sk.enabled {
        return (false, format!("技能 {} 当前已停用", sk.name));
    }
    let bots = load_bot_briefs(state);
    if let Some(bot) = bots.iter().find(|b| b.id == bot_id) {
        if !bot.skill_ids.is_empty() && !bot_has_skill_access(&bot.skill_ids, sk) {
            return (
                false,
                format!(
                    "技能 {} 未分配给当前 Bot ({})，可在科研 Skill 中心调整分配",
                    sk.name, bot.name
                ),
            );
        }
    }
    match read_skill_content(sk, rel_file) {
        Ok((resolved, content)) => {
            let mut out = format!("# Skill: {} [{}]\nFile: {resolved}\n", sk.name, sk.pack);
            if !sk.rel_files.is_empty() {
                out.push_str("Available support files: ");
                out.push_str(&sk.rel_files.join(", "));
                out.push('\n');
            }
            out.push_str("\n---\n");
            out.push_str(&content);
            (true, out)
        }
        Err(e) => (false, e),
    }
}

fn copy_skill_tree(src_dir: &Path, dst_dir: &Path) -> Result<(), String> {
    let walker = WalkDir::new(src_dir).into_iter().filter_entry(|e| {
        if e.depth() == 0 {
            return true;
        }
        if e.file_type().is_dir() {
            let n = e.file_name().to_string_lossy();
            if matches!(n.as_ref(), ".git" | "node_modules" | "__pycache__") {
                return false;
            }
        }
        true
    });

    for entry in walker.flatten() {
        let path = entry.path();
        let Ok(rel) = path.strip_prefix(src_dir) else {
            continue;
        };
        let target = dst_dir.join(rel);
        if entry.file_type().is_dir() {
            fs::create_dir_all(&target).map_err(|e| format!("创建目录失败: {e}"))?;
        } else if entry.file_type().is_file() {
            let len = entry.metadata().map(|m| m.len()).unwrap_or(0);
            if len > MAX_SKILL_COPY_FILE_BYTES {
                continue;
            }
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("创建父目录失败: {e}"))?;
            }
            fs::copy(path, &target).map_err(|e| format!("复制文件失败: {e}"))?;
        }
    }
    Ok(())
}

/// 克隆 GitHub 仓库并将全部 `SKILL.md` 目录原子安装至 `<dataRoot>/app/researchbot/skills/<pack>/`。
pub fn install_skill_repo(data_root: &Path, repo_spec: &str) -> Result<(String, usize), String> {
    let (pack, slug, clone_url) = resolve_skill_repo_target(repo_spec)?;
    let tmp_dir = std::env::temp_dir().join(format!("readx-skill-clone-{}", Uuid::new_v4()));
    let _ = fs::remove_dir_all(&tmp_dir);

    let mut cmd = Command::new("git");
    hide_console(&mut cmd);
    cmd.args(["clone", "--depth", "1", &clone_url])
        .arg(&tmp_dir);
    let output = cmd
        .output()
        .map_err(|e| format!("无法调用 git 克隆仓库 ({slug}): {e}"))?;
    if !output.status.success() {
        let _ = fs::remove_dir_all(&tmp_dir);
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let msg = if !stderr.is_empty() { stderr } else { stdout };
        return Err(format!("克隆技能仓库失败 ({slug}): {msg}"));
    }

    let mut skill_dirs = Vec::new();
    let walker = WalkDir::new(&tmp_dir).into_iter().filter_entry(|e| {
        if e.depth() == 0 {
            return true;
        }
        if e.file_type().is_dir() {
            let n = e.file_name().to_string_lossy();
            if matches!(n.as_ref(), ".git" | "evaluation" | "node_modules" | "__pycache__") {
                return false;
            }
        }
        true
    });
    for entry in walker.flatten() {
        if entry.file_type().is_file() && entry.file_name().to_string_lossy() == "SKILL.md" {
            if let Some(parent) = entry.path().parent() {
                skill_dirs.push(parent.to_path_buf());
            }
        }
    }

    if skill_dirs.is_empty() {
        let _ = fs::remove_dir_all(&tmp_dir);
        return Err(format!("仓库 {slug} 中未发现 SKILL.md 技能定义"));
    }

    let managed_root = managed_skills_root(data_root);
    fs::create_dir_all(&managed_root).map_err(|e| format!("创建技能根目录失败: {e}"))?;
    let stage_dir = managed_root.join(format!(".{pack}.staging"));
    let target_dir = managed_root.join(&pack);
    let _ = fs::remove_dir_all(&stage_dir);
    fs::create_dir_all(&stage_dir).map_err(|e| format!("创建暂存目录失败: {e}"))?;

    let mut installed_count = 0usize;
    for s_dir in &skill_dirs {
        let Ok(rel_dir) = s_dir.strip_prefix(&tmp_dir) else {
            continue;
        };
        let mut rel_slash = path_to_slash(rel_dir);
        if let Some(stripped) = rel_slash.strip_prefix("skills/") {
            rel_slash = stripped.to_string();
        }
        if rel_slash.is_empty() || rel_slash == "." {
            rel_slash = pack.clone();
        }
        let dest = stage_dir.join(rel_slash.replace('/', std::path::MAIN_SEPARATOR_STR));
        if let Err(e) = copy_skill_tree(s_dir, &dest) {
            let _ = fs::remove_dir_all(&stage_dir);
            let _ = fs::remove_dir_all(&tmp_dir);
            return Err(e);
        }
        installed_count += 1;
    }

    let meta = SkillSourceMeta {
        repo: slug,
        url: clone_url,
        updated_at: now_iso(),
    };
    if let Ok(meta_json) = serde_json::to_string_pretty(&meta) {
        let _ = fs::write(stage_dir.join(".source.json"), meta_json);
    }

    let backup_dir = managed_root.join(format!(".{pack}.bak"));
    let _ = fs::remove_dir_all(&backup_dir);
    let had_target = target_dir.exists();
    if had_target {
        let _ = fs::rename(&target_dir, &backup_dir);
    }
    if let Err(e) = fs::rename(&stage_dir, &target_dir) {
        if had_target {
            let _ = fs::rename(&backup_dir, &target_dir);
        }
        let _ = fs::remove_dir_all(&stage_dir);
        let _ = fs::remove_dir_all(&tmp_dir);
        return Err(format!("替换技能包目录失败: {e}"));
    }
    let _ = fs::remove_dir_all(&backup_dir);
    let _ = fs::remove_dir_all(&tmp_dir);
    invalidate_skills_cache();
    Ok((pack, installed_count))
}

pub fn uninstall_skill_pack(data_root: &Path, pack: &str) -> Result<(), String> {
    let clean = sanitize_pack_name(pack);
    if clean.is_empty() {
        return Err("无效技能包名称".into());
    }
    let root = managed_skills_root(data_root);
    let target = root.join(&clean);
    if target.parent() != Some(root.as_path()) {
        return Err(format!("拒绝越界删除技能包: {pack}"));
    }
    if !target.exists() {
        return Err(format!("未找到可卸载的技能包: {clean}"));
    }
    fs::remove_dir_all(&target).map_err(|e| format!("卸载技能包失败: {e}"))?;
    invalidate_skills_cache();
    Ok(())
}

pub fn auto_assign_skills_by_role_sync(state: &AppState) -> Result<HashMap<String, Vec<String>>, String> {
    let bots = load_bot_briefs(state);
    let skills = list_installed_skills(state);
    let assignments = build_role_skill_assignments(&bots, &skills);
    let now = now_iso();
    {
        let conn = state.db_lock().map_err(|e| e.to_string())?;
        for b in &bots {
            let list = assignments.get(&b.id).cloned().unwrap_or_default();
            let encoded = serde_json::to_string(&list).unwrap_or_else(|_| "[]".into());
            conn.execute(
                "UPDATE researchbot_bots SET skill_ids_json = ?1, updated_at = ?2 WHERE id = ?3",
                params![encoded, now, b.id],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    let mut prefs = load_team_prefs_value(state);
    if let Some(obj) = prefs.as_object_mut() {
        obj.insert("skillsAssignedInit".into(), json!(true));
    }
    let _ = save_team_prefs_value(state, &prefs);
    Ok(assignments)
}

/// 首次启动时若所有 Bot 尚未初始化技能分配且存在已安装 Skill，自动按职责执行一次分配。
pub fn ensure_initial_bot_skill_assignments(state: &AppState) {
    let mut prefs = load_team_prefs_value(state);
    if prefs
        .get("skillsAssignedInit")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        return;
    }
    let bots = load_bot_briefs(state);
    if bots.is_empty() {
        return;
    }
    let skills = list_installed_skills(state);
    if skills.is_empty() {
        return;
    }
    if bots.iter().any(|b| !b.skill_ids.is_empty()) {
        if let Some(obj) = prefs.as_object_mut() {
            obj.insert("skillsAssignedInit".into(), json!(true));
        }
        let _ = save_team_prefs_value(state, &prefs);
        return;
    }
    let _ = auto_assign_skills_by_role_sync(state);
}

// ==================== HTTP Handlers ====================

pub async fn skills_list_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let skills = list_installed_skills_json(&state);
    Json(json!({ "skills": skills }))
}

pub async fn skills_read_handler(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let id = q.get("id").map(|s| s.trim()).unwrap_or("");
    let file = q.get("file").map(|s| s.trim()).unwrap_or("");
    let skills = list_installed_skills(&state);
    let Some(sk) = find_skill_by_ref(&skills, id) else {
        return api_err(StatusCode::NOT_FOUND, format!("未找到技能: {id}")).into_response();
    };
    match read_skill_content(sk, file) {
        Ok((resolved, content)) => Json(json!({
            "skill": sk,
            "file": resolved,
            "content": content,
        }))
        .into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e).into_response(),
    }
}

pub async fn skills_install_handler(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let repo = body.get("repo").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if !repo.is_empty() {
        let data_root = state.cfg.data_root.clone();
        let res = tokio::task::spawn_blocking(move || install_skill_repo(&data_root, &repo))
            .await
            .unwrap_or_else(|e| Err(format!("安装任务异常: {e}")));
        return match res {
            Ok((pack, count)) => {
                invalidate_skills_cache();
                let st_lock = state.clone();
                let _ = tokio::task::spawn_blocking(move || rebuild_skills_lock(&st_lock)).await;
                let snap = build_roster_snapshot(&state);
                state.publish_sse("roster", snap.clone());
                Json(json!({
                    "pack": pack,
                    "installedCount": count,
                    "skills": snap["installedSkills"],
                }))
                .into_response()
            }
            Err(e) => api_err(StatusCode::BAD_REQUEST, e).into_response(),
        };
    }

    // 兼容手工写入本地自定义 Skill：{ id/name, content }
    let id = body
        .get("id")
        .or_else(|| body.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if id.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "请输入 GitHub 仓库或自定义 Skill 名称").into_response();
    }
    let clean = sanitize_pack_name(id);
    if clean.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "无效 Skill 名称").into_response();
    }
    let content = body
        .get("content")
        .and_then(|v| v.as_str())
        .unwrap_or("# Custom Skill\n");
    let skill_dir = managed_skills_root(&state.cfg.data_root).join("custom-skills").join(&clean);
    if let Err(e) = fs::create_dir_all(&skill_dir)
        .and_then(|_| fs::write(skill_dir.join("SKILL.md"), content))
    {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response();
    }
    invalidate_skills_cache();
    let st_lock = state.clone();
    let _ = tokio::task::spawn_blocking(move || rebuild_skills_lock(&st_lock)).await;
    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap.clone());
    Json(json!({
        "pack": "custom-skills",
        "installedCount": 1,
        "skills": snap["installedSkills"],
    }))
    .into_response()
}

pub async fn skills_toggle_handler(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let id = body.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
    if id.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "缺少技能 ID").into_response();
    }
    let mut prefs = load_team_prefs_value(&state);
    if let Some(enabled) = body.get("enabled").and_then(|v| v.as_bool()) {
        toggle_string_array(&mut prefs, "disabledSkillIds", id, !enabled);
    }
    if let Some(pinned) = body.get("pinned").and_then(|v| v.as_bool()) {
        toggle_string_array(&mut prefs, "pinnedSkillIds", id, pinned);
    }
    if let Err(e) = save_team_prefs_value(&state, &prefs) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response();
    }
    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap.clone());
    Json(json!({ "skills": snap["installedSkills"] })).into_response()
}

pub async fn skills_assign_handler(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let bot_id = body.get("botId").and_then(|v| v.as_str()).unwrap_or("").trim();
    if bot_id.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "缺少 botId").into_response();
    }

    let bots = load_bot_briefs(&state);
    let Some(bot) = bots.iter().find(|b| b.id == bot_id) else {
        return api_err(StatusCode::BAD_REQUEST, format!("未找到 Bot: {bot_id}")).into_response();
    };

    let next_ids: Vec<String> = if let (Some(skill_id), Some(assigned)) = (
        body.get("skillId").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()),
        body.get("assigned").and_then(|v| v.as_bool()),
    ) {
        let mut out = Vec::with_capacity(bot.skill_ids.len() + 1);
        let mut seen = false;
        for item in &bot.skill_ids {
            if item == skill_id {
                seen = true;
                if assigned {
                    out.push(item.clone());
                }
                continue;
            }
            out.push(item.clone());
        }
        if assigned && !seen {
            out.push(skill_id.to_string());
        }
        out
    } else {
        let mut cleaned = Vec::new();
        if let Some(arr) = body.get("skillIds").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    push_unique(&mut cleaned, s.to_string());
                }
            }
        }
        cleaned
    };

    if let Ok(conn) = state.db_lock() {
        let encoded = serde_json::to_string(&next_ids).unwrap_or_else(|_| "[]".into());
        if let Err(e) = conn.execute(
            "UPDATE researchbot_bots SET skill_ids_json = ?1, updated_at = ?2 WHERE id = ?3",
            params![encoded, now_iso(), bot_id],
        ) {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response();
        }
    }

    let mut prefs = load_team_prefs_value(&state);
    if !prefs.get("skillsAssignedInit").and_then(|v| v.as_bool()).unwrap_or(false) {
        if let Some(obj) = prefs.as_object_mut() {
            obj.insert("skillsAssignedInit".into(), json!(true));
        }
        let _ = save_team_prefs_value(&state, &prefs);
    }

    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap.clone());
    let updated_bot = snap["bots"]
        .as_array()
        .and_then(|arr| arr.iter().find(|b| b["id"].as_str() == Some(bot_id)))
        .cloned()
        .unwrap_or(Value::Null);
    Json(json!({ "bot": updated_bot, "snapshot": snap })).into_response()
}

pub async fn skills_auto_assign_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    match auto_assign_skills_by_role_sync(&state) {
        Ok(assignments) => {
            let snap = build_roster_snapshot(&state);
            state.publish_sse("roster", snap.clone());
            Json(json!({ "assignments": assignments, "snapshot": snap })).into_response()
        }
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

pub async fn skills_uninstall_handler(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let pack = body
        .get("pack")
        .or_else(|| body.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if let Err(e) = uninstall_skill_pack(&state.cfg.data_root, pack) {
        return api_err(StatusCode::BAD_REQUEST, e).into_response();
    }
    invalidate_skills_cache();
    let st_lock = state.clone();
    let _ = tokio::task::spawn_blocking(move || rebuild_skills_lock(&st_lock)).await;
    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap.clone());
    Json(json!({ "skills": snap["installedSkills"] })).into_response()
}

/// 按 agentskills.io 规范校验 SKILL.md 元数据，返回问题描述（空串表示合规）。
fn validate_skill_spec(name: &str, description: &str) -> String {
    let mut issues = Vec::new();
    let n = name.trim();
    let d = description.trim();
    if n.is_empty() {
        issues.push("缺少 name 字段");
    } else if n.chars().count() > 64 {
        issues.push("name 超过 64 字符上限");
    }
    if d.is_empty() {
        issues.push("缺少 description 字段");
    } else if d.chars().count() > 1024 {
        issues.push("description 超过 1024 字符上限");
    }
    issues.join("；")
}

pub fn skills_lock_path(data_root: &Path) -> PathBuf {
    data_root.join("app").join("researchbot").join("skills-lock.json")
}

fn compute_skill_dir_sha256(skill_dir: &Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let mut files: Vec<PathBuf> = WalkDir::new(skill_dir)
        .follow_links(false)
        .into_iter()
        .flatten()
        .filter(|e| e.file_type().is_file())
        .map(|e| e.into_path())
        .collect();
    files.sort();
    let mut hasher = Sha256::new();
    for path in files {
        let rel = path
            .strip_prefix(skill_dir)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        if rel.starts_with(".git/") || rel == ".source.json" {
            continue;
        }
        hasher.update(rel.as_bytes());
        hasher.update(b"\0");
        let bytes = fs::read(&path).map_err(|e| format!("读取技能文件失败 {rel}: {e}"))?;
        hasher.update(&bytes);
        hasher.update(b"\0");
    }
    Ok(hex::encode(hasher.finalize()))
}

pub fn rebuild_skills_lock(state: &AppState) -> Result<Value, String> {
    let skills = list_installed_skills(state);
    let mut entries = serde_json::Map::new();
    for sk in &skills {
        let p = Path::new(&sk.skill_path);
        let Some(dir) = p.parent() else { continue };
        let sha = compute_skill_dir_sha256(dir).unwrap_or_default();
        entries.insert(
            sk.id.clone(),
            json!({
                "name": sk.name,
                "pack": sk.pack,
                "source": sk.source,
                "sourceRepo": sk.source_repo,
                "sha256": sha,
                "problem": sk.problem,
            }),
        );
    }
    let lock_val = json!({
        "version": 1,
        "updatedAt": now_iso(),
        "skills": entries,
    });
    let lock_path = skills_lock_path(&state.cfg.data_root);
    if let Some(parent) = lock_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let encoded = serde_json::to_string_pretty(&lock_val).map_err(|e| e.to_string())?;
    fs::write(&lock_path, encoded).map_err(|e| format!("写入 skills-lock.json 失败: {e}"))?;
    Ok(lock_val)
}

pub fn verify_skills_lock(state: &AppState) -> Result<Value, String> {
    let lock_path = skills_lock_path(&state.cfg.data_root);
    if !lock_path.is_file() {
        let created = rebuild_skills_lock(state)?;
        return Ok(json!({
            "ok": true,
            "initialized": true,
            "mismatches": [],
            "missing": [],
            "untracked": [],
            "lock": created,
        }));
    }
    let raw = fs::read_to_string(&lock_path).map_err(|e| format!("读取 skills-lock.json 失败: {e}"))?;
    let lock: Value = serde_json::from_str(&raw).map_err(|e| format!("解析 skills-lock.json 失败: {e}"))?;
    let locked_map = lock.get("skills").and_then(|v| v.as_object()).cloned().unwrap_or_default();
    let skills = list_installed_skills(state);
    let mut current_ids = HashSet::new();
    let mut mismatches = Vec::new();
    let mut untracked = Vec::new();
    let mut spec_problems = Vec::new();

    for sk in &skills {
        current_ids.insert(sk.id.clone());
        if !sk.problem.is_empty() {
            spec_problems.push(json!({ "id": sk.id, "problem": sk.problem }));
        }
        let actual_sha = Path::new(&sk.skill_path)
            .parent()
            .and_then(|d| compute_skill_dir_sha256(d).ok())
            .unwrap_or_default();
        if let Some(entry) = locked_map.get(&sk.id) {
            let expected_sha = entry.get("sha256").and_then(|v| v.as_str()).unwrap_or("");
            if expected_sha != actual_sha {
                mismatches.push(json!({
                    "id": sk.id,
                    "expectedSha256": expected_sha,
                    "actualSha256": actual_sha,
                }));
            }
        } else {
            untracked.push(sk.id.clone());
        }
    }
    let missing: Vec<String> = locked_map
        .keys()
        .filter(|k| !current_ids.contains(*k))
        .cloned()
        .collect();
    let ok = mismatches.is_empty() && missing.is_empty() && untracked.is_empty();
    Ok(json!({
        "ok": ok,
        "checkedCount": skills.len(),
        "mismatches": mismatches,
        "missing": missing,
        "untracked": untracked,
        "specProblems": spec_problems,
    }))
}

pub async fn skills_lock_get_handler(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let refresh = q
        .get("refresh")
        .map(|s| {
            let v = s.trim();
            v == "1" || v.eq_ignore_ascii_case("true")
        })
        .unwrap_or(false);
    let res = tokio::task::spawn_blocking(move || {
        if !refresh {
            let lock_path = skills_lock_path(&state.cfg.data_root);
            if lock_path.is_file() {
                if let Ok(raw) = fs::read_to_string(&lock_path) {
                    if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
                        return Ok(parsed);
                    }
                }
            }
        }
        rebuild_skills_lock(&state)
    })
    .await
    .unwrap_or_else(|e| Err(format!("lock task failed: {e}")));
    match res {
        Ok(lock) => Json(lock).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

pub async fn skills_lock_verify_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let res = tokio::task::spawn_blocking(move || verify_skills_lock(&state))
        .await
        .unwrap_or_else(|e| Err(format!("verify task failed: {e}")));
    match res {
        Ok(report) => Json(report).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

/// 确保指定的科研角色 Bot 在 `researchbot_bots` 表中已初始化，并按用户实际勾选返回成员 ID 列表（不强制塞入未勾选角色）。
pub(crate) fn ensure_selected_research_bots(
    state: &AppState,
    requested: &[String],
    require_chief: bool,
) -> Vec<String> {
    let now = now_iso();
    let existing_bots = load_bot_briefs(state);
    let chief_id = existing_bots
        .iter()
        .find(|b| b.id.eq_ignore_ascii_case("chief") || b.is_main)
        .map(|b| b.id.clone())
        .unwrap_or_else(|| "chief".to_string());

    let specs = [
        ("scout", "Scout", "文献侦察", "owl", "cyan", "文献侦察（Scout）：专注 ReadX 本地书库与核心代表作检索，提炼 SOTA 与失效边界，登记真实引用白名单；方案评审打回修订轮不重复补搜文献。"),
        ("architect", "Architect", "方案架构", "star", "violet", "方案架构（Architect）：提出正交单一机制创新点（拒绝 A+B 缝合），并撰写包含四章十三节（立项定位与科学假设、数据与预处理规范、核心方法与模型设计、实验设计与验证计划）的顶会级实验方案白皮书 plan/experiment_plan.md。"),
        ("engineer", "Engineer", "代码工程", "octopus", "green", "代码工程（Engineer）：通读 plan/experiment_plan.md 后第一步必须调用 update_experiment_plan 创建分步实验计划进度卡，每完成一步立即更新状态（in_progress -> completed），严禁触碰冻结评测区。"),
        ("runner", "Runner", "算力管家（零 Token）", "sprout", "magenta", "算力管家（Runner）：零 Token 命令执行器，直接运行训练/评测命令、处理 OOM 降级并提取实测性能指标。"),
        ("critic", "Critic", "对抗审稿", "bear", "orange", "对抗审稿（Critic）：聚焦致命方法硬伤、数据泄露与证据链；同一阶段最多打回 2 次，第 2 次修订后必须收敛放行，严禁无休止要求重查文献补缺口。"),
        ("writer", "Writer", "论文执笔", "acorn", "blue", "论文执笔（Writer）：基于已核验引用白名单与实测结果撰写 manuscript/manuscript.md 与模块化 LaTeX 稿件，完成后调用 verify_manuscript_grounding 双闸门核验。"),
    ];

    let mut out = Vec::new();
    if require_chief {
        push_unique(&mut out, chief_id.clone());
    }
    let default_parts = json!([{ "id": "part_1", "title": "初始会话", "createdAt": now }]).to_string();

    if existing_bots.is_empty() {
        if let Ok(conn) = state.db_lock() {
            let _ = conn.execute(
                "INSERT OR IGNORE INTO researchbot_bots(
                    id, name, role, shape, color, avatar_image, is_main, engine, model_ref, effort,
                    instructions, permission_preset, work_dir, extra_dirs_json, private_mode, section_id,
                    pinned, pin_order, hidden, current_part_id, parts_json, created_at, updated_at,
                    presence_status, skill_ids_json
                ) VALUES('chief','Chief','总管统筹','whale','deepseek','',1,'builtin','','medium','科研总管（Chief）：仅在本群已进群成员范围内拆解统筹与委派（未入群 Bot 严禁委派），严守评审最多打回 2 次硬上限。','full','','[]',0,'',1,0,0,'part_1',?1,?2,?2,'online','[]')",
                params![default_parts, now],
            );
        }
    }

    let mut created_any = false;
    for req in requested {
        let r_trim = req.trim();
        if r_trim.is_empty() {
            continue;
        }
        if r_trim.eq_ignore_ascii_case("chief") || r_trim.eq_ignore_ascii_case(&chief_id) {
            push_unique(&mut out, chief_id.clone());
            continue;
        }
        if let Some(found) = existing_bots
            .iter()
            .find(|b| b.id.eq_ignore_ascii_case(r_trim) || b.name.eq_ignore_ascii_case(r_trim))
        {
            push_unique(&mut out, found.id.clone());
            continue;
        }
        if let Some(&(id, name, role, shape, color, instr)) = specs
            .iter()
            .find(|(id, name, ..)| r_trim.eq_ignore_ascii_case(id) || r_trim.eq_ignore_ascii_case(name))
        {
            if let Ok(conn) = state.db_lock() {
                let _ = conn.execute(
                    "INSERT OR IGNORE INTO researchbot_bots(
                        id, name, role, shape, color, avatar_image, is_main, engine, model_ref, effort,
                        instructions, permission_preset, work_dir, extra_dirs_json, private_mode, section_id,
                        pinned, pin_order, hidden, current_part_id, parts_json, created_at, updated_at,
                        presence_status, skill_ids_json
                    ) VALUES(?1,?2,?3,?4,?5,'',0,'builtin','','medium',?6,'full','','[]',0,'',0,0,0,'part_1',?7,?8,?8,'online','[]')",
                    params![id, name, role, shape, color, instr, default_parts, now],
                );
                created_any = true;
            }
            push_unique(&mut out, id.to_string());
        } else {
            push_unique(&mut out, r_trim.to_string());
        }
    }

    if created_any && !list_installed_skills(state).is_empty() {
        let _ = auto_assign_skills_by_role_sync(state);
    }
    out
}

/// 一键初始化 7 人科研团队（Chief/Scout/Architect/Engineer/Runner/Critic/Writer）并自动分配科研 Skill。
pub async fn seed_research_team_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let now = now_iso();
    let full_roles: Vec<String> = ["chief", "scout", "architect", "engineer", "runner", "critic", "writer"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    let member_ids = ensure_selected_research_bots(&state, &full_roles, true);
    let chief_id = member_ids.first().cloned().unwrap_or_else(|| "chief".to_string());
    let default_parts = json!([{ "id": "part_1", "title": "初始会话", "createdAt": now }]).to_string();

    let grp_name = "科研课题群";
    let existing_groups = load_groups(&state);
    let notice = "7-Bot 全自动对话式科研团队：Chief 总管、Scout 文献、Architect 方案、Engineer 写码、Runner 零 Token 算力、Critic 对抗审稿、Writer 论文执笔。";

    let group_id = if let Some(g) = existing_groups.iter().find(|g| g["name"].as_str() == Some(grp_name)) {
        let gid = g["id"].as_str().unwrap_or("").to_string();
        let mut members: Vec<String> = g["members"]
            .as_array()
            .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
            .unwrap_or_default();
        for mid in &member_ids {
            push_unique(&mut members, mid.clone());
        }
        let stage = g["pipelineStage"].as_str().filter(|s| !s.is_empty()).unwrap_or("topic_scoping");
        let pilot = g["autoPilot"].as_str().filter(|s| !s.is_empty()).unwrap_or("full_auto");
        if let Ok(conn) = state.db_lock() {
            let _ = conn.execute(
                "UPDATE researchbot_groups SET members_json = ?1, notice = ?2, pipeline_stage = ?3, auto_pilot = ?4, updated_at = ?5 WHERE id = ?6",
                params![json!(members).to_string(), notice, stage, pilot, now, gid],
            );
        }
        gid
    } else {
        let gid = format!("grp_{}", &Uuid::new_v4().simple().to_string()[..12]);
        let work_dir = state
            .cfg
            .data_root
            .join("app")
            .join("researchbot")
            .join("workspaces")
            .join(&gid);
        let _ = fs::create_dir_all(&work_dir);
        let frozen = json!(["eval/", "tests/", "datasets/", "data/"]).to_string();
        if let Ok(conn) = state.db_lock() {
            let _ = conn.execute(
                "INSERT INTO researchbot_groups(
                    id, name, named, notice, mode, admin_bot_id, members_json, permission_preset,
                    work_dir, extra_dirs_json, section_id, pinned, pin_order, todos_json, tasks_json,
                    goal_json, current_part_id, parts_json, created_at, updated_at,
                    topic_goal, seed_papers_json, repo_path, frozen_paths_json, train_cmd, eval_cmd,
                    pipeline_stage, auto_pilot, compute_node_id, remote_repo_path, path_mode,
                    remote_data_mount, assigned_gpu_ids, compute_tier, goal_stage, pipeline_meta_json
                ) VALUES(?1,?2,1,?3,'admin',?4,?5,'full',?6,'[]','',1,0,'[]','[]','','part_1',?7,?8,?8,'','[]','',?9,'','','topic_scoping','full_auto','local','','local_only','','','','manuscript_draft','')",
                params![gid, grp_name, notice, chief_id, json!(member_ids).to_string(), work_dir.display().to_string(), default_parts, now, frozen],
            );
            let _ = conn.execute(
                "INSERT INTO researchbot_messages(id, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name, content, status, created_at)
                 VALUES(?1, 'group', ?2, 'part_1', 'system', 'system', '系统', ?3, 'done', ?4)",
                params![
                    format!("sys_{}", &Uuid::new_v4().simple().to_string()[..12]),
                    gid,
                    "7 人科研小队已就位（Chief、Scout、Architect、Engineer、Runner、Critic、Writer）。直接丢一句你想研究的方向就行——想只脑暴创新点、只出方案，还是跑完整实验写初稿都可以。",
                    now,
                ],
            );
        }
        gid
    };

    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap.clone());
    let group_val = snap["groups"]
        .as_array()
        .and_then(|arr| arr.iter().find(|g| g["id"].as_str() == Some(group_id.as_str())))
        .cloned()
        .unwrap_or(Value::Null);
    Json(json!({ "group": group_val, "snapshot": snap })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_skill_markdown_handles_bom_multiline_and_fallback() {
        let raw = "\u{feff}---\r\nname: \"nature-figure\"\r\ndescription: >-\r\n  Create publication-ready\r\n  Nature figures.\r\n---\r\n\r\n# Heading\r\nBody content here.";
        let (name, desc, body) = parse_skill_markdown(raw, "fallback");
        assert_eq!(name, "nature-figure");
        assert_eq!(desc, "Create publication-ready Nature figures.");
        assert!(body.starts_with("# Heading"));

        let no_fm = "# Title\n\nFirst real paragraph.\nSecond line.";
        let (n2, d2, _) = parse_skill_markdown(no_fm, "my-skill");
        assert_eq!(n2, "my-skill");
        assert_eq!(d2, "First real paragraph.");
    }

    #[test]
    fn resolve_skill_repo_target_normalizes_presets_and_urls() {
        let (pack, slug, url) = resolve_skill_repo_target("nature-skills").unwrap();
        assert_eq!(pack, "nature-skills");
        assert_eq!(slug, "Yuan1z0825/nature-skills");
        assert_eq!(url, "https://github.com/Yuan1z0825/nature-skills.git");

        let (p2, s2, _) = resolve_skill_repo_target("https://github.com/mikubaka88/CCFA-Skills/tree/main").unwrap();
        assert_eq!(p2, "ccfa-skills");
        assert_eq!(s2, "mikubaka88/CCFA-Skills");

        assert!(resolve_skill_repo_target("not a repo").is_err());
    }

    #[test]
    fn scan_read_and_role_assignment_work_end_to_end() {
        let root = std::env::temp_dir().join(format!("readx-skill-test-{}", Uuid::new_v4()));
        let managed = root.join("app").join("researchbot").join("skills");
        let s1 = managed.join("nature-skills").join("nature-academic-search");
        let s2 = managed.join("ccfa-skills").join("ccf-paper-reviewer");
        fs::create_dir_all(s1.join("references")).unwrap();
        fs::create_dir_all(s2.join("scripts")).unwrap();
        fs::write(
            managed.join("nature-skills").join(".source.json"),
            r#"{"repo":"Yuan1z0825/nature-skills"}"#,
        )
        .unwrap();
        fs::write(
            s1.join("SKILL.md"),
            "---\nname: nature-academic-search\ndescription: Search PubMed and OpenAlex.\n---\n# Guide\nUse API.",
        )
        .unwrap();
        fs::write(s1.join("references").join("api.md"), "Ref content").unwrap();
        fs::write(s1.join("references").join("SKILL.md"), "Should NOT be scanned as top skill").unwrap();
        fs::write(
            s2.join("SKILL.md"),
            "---\nname: ccf-paper-reviewer\ndescription: Adversarial peer review.\n---\nReview steps.",
        )
        .unwrap();
        fs::write(s2.join("scripts").join("check.py"), "print('ok')").unwrap();

        let specs = vec![SkillRootSpec {
            dir: managed,
            source: "managed",
            pack_hint: String::new(),
            removable: true,
        }];
        let mut disabled = HashSet::new();
        let mut pinned = HashSet::new();
        pinned.insert("nature-skills/nature-academic-search".to_string());
        disabled.insert("ccfa-skills/ccf-paper-reviewer".to_string());

        let skills = scan_installed_skills_with_roots(&specs, &disabled, &pinned);
        assert_eq!(skills.len(), 2);
        assert_eq!(skills[0].id, "nature-skills/nature-academic-search");
        assert_eq!(skills[0].source_repo, "Yuan1z0825/nature-skills");
        assert!(skills[0].has_references);
        assert!(skills[0].pinned);
        assert!(skills[0].enabled);
        assert_eq!(skills[1].id, "ccfa-skills/ccf-paper-reviewer");
        assert!(skills[1].has_scripts);
        assert!(!skills[1].enabled);

        // Safe read + path traversal rejection
        let (f, c) = read_skill_content(&skills[0], "references/api.md").unwrap();
        assert_eq!(f, "references/api.md");
        assert_eq!(c, "Ref content");
        assert!(read_skill_content(&skills[0], "../../secret.txt").is_err());

        // Role assignment gives literature skill to both scout and scholar
        let bots = vec![
            BotBrief { id: "chief".into(), name: "Chief".into(), role: "总管".into(), instructions: "".into(), is_main: true, skill_ids: vec![] },
            BotBrief { id: "scout".into(), name: "Scout".into(), role: "文献侦察".into(), instructions: "".into(), is_main: false, skill_ids: vec![] },
            BotBrief { id: "scholar".into(), name: "Scholar".into(), role: "文献精读".into(), instructions: "".into(), is_main: false, skill_ids: vec![] },
            BotBrief { id: "critic".into(), name: "Critic".into(), role: "对抗审稿".into(), instructions: "".into(), is_main: false, skill_ids: vec![] },
        ];
        let assigned = build_role_skill_assignments(&bots, &skills);
        assert!(assigned["scout"].contains(&"nature-skills/nature-academic-search".to_string()));
        assert!(assigned["scholar"].contains(&"nature-skills/nature-academic-search".to_string()));
        assert!(assigned["critic"].contains(&"ccfa-skills/ccf-paper-reviewer".to_string()));

        // SkillsForBot respects pinned + disabled
        let chief_skills = skills_for_bot(&[], &skills);
        assert_eq!(chief_skills.len(), 1);
        assert_eq!(chief_skills[0].id, "nature-skills/nature-academic-search");

        let _ = fs::remove_dir_all(&root);
    }
}
