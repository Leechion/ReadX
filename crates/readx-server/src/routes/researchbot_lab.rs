//! ReadX Lab 高级多智能体科研编排引擎（纯 Rust）
//!
//! 完整对齐原版 Go `internal/autoresearch` + `internal/researchbot/{pipeline,coordination,runtime}`：
//! 1. Git Worktree 隔离分支 + Frozen Zone 只读锁定与 SHA-256 完整性校验；
//! 2. 零 Token 实验执行器（CUDA/MPS OOM 自动折半 batch_size / 翻倍 grad_accum 重试 + JSON/KV 指标提取 + 图片产物收集）；
//! 3. 不可变实验账本确定性汇总（自动剔除冻结区篡改/Critic 否决/失败/sanity 分支 + Δ 对比 + LaTeX booktabs 三线表）；
//! 4. 防幻觉双闸门核验（引用白名单 + 实测数值对齐）与手稿交付包巡检；
//! 5. 科研流水线 8 阶段状态机、创新点提案卡/里程碑伴航闸门与交互式 Widget 回答路由；
//! 6. `works`/`calls`/`waits` 委派等待队列、BFS 死锁环检测、3 步停滞自动暂停与单棒多智能体接力编排。

use crate::routes::researchbot::{build_roster_snapshot, group_work_dir, load_bots};
use crate::routes::researchbot_ext::{hide_console, probe_local_hardware};
use crate::state::{api_err, now_iso, AppState};
use readx_core::resolve_safe_in_dir;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Path as StdPath, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Instant;
use uuid::Uuid;

pub const DEFAULT_FROZEN_PATHS: &[&str] = &[
    "eval.py",
    "evaluate.py",
    "test.py",
    "data/",
    "datasets/",
    "benchmark/",
    "metrics.py",
];

pub const PIPELINE_STAGE_ORDER: &[&str] = &[
    "topic_scoping",
    "literature_survey",
    "hypothesis_ideation",
    "experiment_plan",
    "experiment_exec",
    "result_synthesis",
    "manuscript_draft",
    "completed",
];

pub const MAX_GROUP_RELAY_HOPS: usize = 16;
pub const MAX_REVIEW_REJECTIONS: i64 = 2;

// ============================================================================
// 1. Git Worktree 隔离分支与 Frozen Zone SHA-256 守卫
// ============================================================================

pub fn sanitize_branch_name(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '/' | '.') {
            out.push(ch);
        } else if ch.is_whitespace() {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches(|c| c == '/' || c == '.' || c == '-').to_string();
    if trimmed.is_empty() || trimmed.contains("..") {
        "exp-branch".to_string()
    } else {
        trimmed
    }
}

pub fn is_path_frozen(rel_path: &str, frozen_paths: &[String]) -> bool {
    let norm = rel_path.replace('\\', "/").trim_start_matches("./").to_lowercase();
    let effective: Vec<String> = if frozen_paths.is_empty() {
        DEFAULT_FROZEN_PATHS.iter().map(|s| s.to_string()).collect()
    } else {
        frozen_paths.to_vec()
    };
    effective.iter().any(|fp| {
        let f = fp.replace('\\', "/").trim_start_matches("./").to_lowercase();
        if f.is_empty() {
            return false;
        }
        if f.ends_with('/') {
            norm.starts_with(&f) || norm == f.trim_end_matches('/')
        } else {
            norm == f || norm.starts_with(&format!("{f}/"))
        }
    })
}

pub fn is_git_repo(dir: &StdPath) -> bool {
    hide_console(&mut Command::new("git"))
        .args(["-C", &dir.to_string_lossy(), "rev-parse", "--is-inside-work-tree"])
        .output()
        .is_ok_and(|o| o.status.success() && String::from_utf8_lossy(&o.stdout).trim() == "true")
}

pub fn group_worktree_base_dir(state: &AppState, group_id: &str) -> PathBuf {
    state
        .cfg
        .data_root
        .join("app")
        .join("data")
        .join("v2")
        .join("researchbot-worktrees")
        .join(group_id)
}

pub fn protect_frozen_zone(worktree_path: &StdPath, frozen_paths: &[String]) {
    let effective: Vec<String> = if frozen_paths.is_empty() {
        DEFAULT_FROZEN_PATHS.iter().map(|s| s.to_string()).collect()
    } else {
        frozen_paths.to_vec()
    };
    for fp in effective {
        let rel = fp.replace('\\', "/").trim_start_matches("./").to_string();
        if rel.is_empty() || rel.starts_with("..") {
            continue;
        }
        let full = worktree_path.join(&rel);
        let Ok(meta) = std::fs::metadata(&full) else { continue };
        if !meta.is_dir() {
            let mut perms = meta.permissions();
            perms.set_readonly(true);
            let _ = std::fs::set_permissions(&full, perms);
            continue;
        }
        for entry in walkdir::WalkDir::new(&full).into_iter().flatten() {
            if entry.file_type().is_file() {
                if let Ok(m) = entry.metadata() {
                    let mut p = m.permissions();
                    p.set_readonly(true);
                    let _ = std::fs::set_permissions(entry.path(), p);
                }
            }
        }
    }
}

pub fn compute_frozen_zone_sha256(worktree_path: &StdPath, frozen_paths: &[String]) -> (String, Vec<String>) {
    let effective: Vec<String> = if frozen_paths.is_empty() {
        DEFAULT_FROZEN_PATHS.iter().map(|s| s.to_string()).collect()
    } else {
        frozen_paths.to_vec()
    };
    let mut files = BTreeSet::new();
    for fp in effective {
        let rel = fp.replace('\\', "/").trim_start_matches("./").trim_end_matches('/').to_string();
        if rel.is_empty() || rel.starts_with("..") {
            continue;
        }
        let full = worktree_path.join(&rel);
        let Ok(meta) = std::fs::metadata(&full) else { continue };
        if !meta.is_dir() {
            files.insert(rel);
            continue;
        }
        for entry in walkdir::WalkDir::new(&full).into_iter().flatten() {
            if entry.file_type().is_file() {
                if let Ok(r) = entry.path().strip_prefix(worktree_path) {
                    files.insert(r.to_string_lossy().replace('\\', "/"));
                }
            }
        }
    }
    if files.is_empty() {
        return (String::new(), Vec::new());
    }
    let mut hasher = Sha256::new();
    let list: Vec<String> = files.into_iter().collect();
    for rel in &list {
        hasher.update(rel.as_bytes());
        hasher.update([0u8]);
        if let Ok(bytes) = std::fs::read(worktree_path.join(rel)) {
            hasher.update(&bytes);
        }
        hasher.update([0u8]);
    }
    (hex::encode(hasher.finalize()), list)
}

pub fn verify_worktree_frozen_intact(
    repo_path: &StdPath,
    worktree_path: &StdPath,
    frozen_paths: &[String],
) -> (bool, String, Vec<String>) {
    let (wt_hash, wt_files) = compute_frozen_zone_sha256(worktree_path, frozen_paths);
    if repo_path.as_os_str().is_empty() || repo_path == worktree_path {
        return (true, wt_hash, wt_files);
    }
    let (base_hash, _) = compute_frozen_zone_sha256(repo_path, frozen_paths);
    if base_hash.is_empty() && wt_hash.is_empty() {
        return (true, String::new(), wt_files);
    }
    (base_hash == wt_hash, wt_hash, wt_files)
}

fn copy_dir_shallow(src: &StdPath, dst: &StdPath) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in walkdir::WalkDir::new(src).max_depth(5).into_iter().flatten() {
        let Ok(rel) = entry.path().strip_prefix(src) else { continue };
        if rel.as_os_str().is_empty() {
            continue;
        }
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if rel_str.starts_with(".git")
            || rel_str.contains("/.git/")
            || rel_str.starts_with("node_modules")
            || rel_str.starts_with("target")
            || rel_str.starts_with(".venv")
            || rel_str.starts_with("__pycache__")
        {
            continue;
        }
        let target = dst.join(rel);
        if entry.file_type().is_dir() {
            let _ = std::fs::create_dir_all(&target);
        } else if entry.file_type().is_file() {
            if let Some(p) = target.parent() {
                let _ = std::fs::create_dir_all(p);
            }
            let _ = std::fs::copy(entry.path(), &target);
        }
    }
    Ok(())
}

pub fn ensure_worktree(
    repo_path: &StdPath,
    worktree_base_dir: &StdPath,
    branch_name: &str,
    frozen_paths: &[String],
) -> anyhow::Result<(PathBuf, bool)> {
    if !repo_path.is_dir() {
        return Err(anyhow::anyhow!("代码仓目录不存在: {}", repo_path.display()));
    }
    let safe_branch = sanitize_branch_name(branch_name);
    std::fs::create_dir_all(worktree_base_dir)?;
    let target_dir = worktree_base_dir.join(safe_branch.replace('/', "_"));

    if is_git_repo(repo_path) {
        if target_dir.join(".git").exists() {
            protect_frozen_zone(&target_dir, frozen_paths);
            return Ok((target_dir, true));
        }
        let branch_exists = hide_console(&mut Command::new("git"))
            .args([
                "-C",
                &repo_path.to_string_lossy(),
                "show-ref",
                "--verify",
                "--quiet",
                &format!("refs/heads/{safe_branch}"),
            ])
            .status()
            .is_ok_and(|s| s.success());
        let mut cmd = Command::new("git");
        hide_console(&mut cmd);
        cmd.args(["-C", &repo_path.to_string_lossy(), "worktree", "add"]);
        if branch_exists {
            cmd.args([&target_dir.to_string_lossy().to_string(), &safe_branch]);
        } else {
            cmd.args(["-b", &safe_branch, &target_dir.to_string_lossy().to_string()]);
        }
        let out = cmd.output()?;
        if !out.status.success() {
            return Err(anyhow::anyhow!(
                "创建 git worktree 失败: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        protect_frozen_zone(&target_dir, frozen_paths);
        return Ok((target_dir, true));
    }

    if !target_dir.exists() {
        copy_dir_shallow(repo_path, &target_dir)?;
    }
    protect_frozen_zone(&target_dir, frozen_paths);
    Ok((target_dir, false))
}

#[derive(Debug, Clone)]
pub struct WorktreeEntry {
    pub name: String,
    pub path: PathBuf,
    pub head: String,
    pub is_main: bool,
    pub dirty: bool,
    pub changed_files: usize,
}

pub fn list_worktrees(repo_path: &StdPath, worktree_base_dir: &StdPath) -> Vec<WorktreeEntry> {
    if !repo_path.is_dir() {
        return Vec::new();
    }
    if !is_git_repo(repo_path) {
        let mut out = vec![WorktreeEntry {
            name: "main".into(),
            path: repo_path.to_path_buf(),
            head: String::new(),
            is_main: true,
            dirty: false,
            changed_files: 0,
        }];
        if let Ok(rd) = std::fs::read_dir(worktree_base_dir) {
            for e in rd.flatten() {
                if e.path().is_dir() {
                    out.push(WorktreeEntry {
                        name: e.file_name().to_string_lossy().to_string(),
                        path: e.path(),
                        head: String::new(),
                        is_main: false,
                        dirty: false,
                        changed_files: 0,
                    });
                }
            }
        }
        return out;
    }

    let mut out = Vec::new();
    let Ok(output) = hide_console(&mut Command::new("git"))
        .args(["-C", &repo_path.to_string_lossy(), "worktree", "list", "--porcelain"])
        .output()
    else {
        return out;
    };
    if !output.status.success() {
        return out;
    }
    let mut cur_path = String::new();
    let mut cur_head = String::new();
    let mut cur_branch = String::new();
    let mut idx = 0usize;
    let push_cur = |out: &mut Vec<WorktreeEntry>, path: &str, head: &str, branch: &str, idx: usize| {
        if path.is_empty() {
            return;
        }
        let pb = PathBuf::from(path);
        let st = readx_lab::inspect_git_diff_stats(&pb);
        let name = if !branch.is_empty() {
            branch.to_string()
        } else if idx == 0 {
            "main".to_string()
        } else {
            pb.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "detached".into())
        };
        out.push(WorktreeEntry {
            name,
            path: pb,
            head: head.chars().take(8).collect(),
            is_main: idx == 0,
            dirty: !st.files.is_empty(),
            changed_files: st.files.len(),
        });
    };
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        if let Some(p) = line.strip_prefix("worktree ") {
            if !cur_path.is_empty() {
                push_cur(&mut out, &cur_path, &cur_head, &cur_branch, idx);
                idx += 1;
            }
            cur_path = p.trim().to_string();
            cur_head.clear();
            cur_branch.clear();
        } else if let Some(h) = line.strip_prefix("HEAD ") {
            cur_head = h.trim().to_string();
        } else if let Some(b) = line.strip_prefix("branch ") {
            cur_branch = b.trim().trim_start_matches("refs/heads/").to_string();
        }
    }
    if !cur_path.is_empty() {
        push_cur(&mut out, &cur_path, &cur_head, &cur_branch, idx);
    }
    out
}

pub fn load_group_row(conn: &Connection, group_id: &str) -> Option<GroupRow> {
    conn.query_row(
        "SELECT id, name, work_dir, repo_path, frozen_paths_json, train_cmd, eval_cmd, goal_stage,
                pipeline_stage, auto_pilot, pipeline_meta_json, topic_goal, members_json,
                current_part_id, compute_node_id, path_mode, mode
         FROM researchbot_groups WHERE id = ?1",
        params![group_id],
        |r| {
            let frozen_raw: String = r.get::<_, Option<String>>(4)?.unwrap_or_else(|| "[]".into());
            let meta_raw: String = r.get::<_, Option<String>>(10)?.unwrap_or_else(|| "{}".into());
            let members_raw: String = r.get::<_, Option<String>>(12)?.unwrap_or_else(|| "[]".into());
            Ok(GroupRow {
                id: r.get(0)?,
                name: r.get(1)?,
                work_dir: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                repo_path: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
                frozen_paths: serde_json::from_str(&frozen_raw).unwrap_or_default(),
                train_cmd: r.get::<_, Option<String>>(5)?.unwrap_or_default(),
                eval_cmd: r.get::<_, Option<String>>(6)?.unwrap_or_default(),
                goal_stage: r.get::<_, Option<String>>(7)?.unwrap_or_default(),
                pipeline_stage: r.get::<_, Option<String>>(8)?.unwrap_or_else(|| "topic_scoping".into()),
                auto_pilot: r.get::<_, Option<String>>(9)?.unwrap_or_else(|| "full_auto".into()),
                pipeline_meta: serde_json::from_str(&meta_raw).unwrap_or_else(|_| json!({})),
                topic_goal: r.get::<_, Option<String>>(11)?.unwrap_or_default(),
                members: serde_json::from_str(&members_raw).unwrap_or_default(),
                current_part_id: r.get::<_, Option<String>>(13)?.unwrap_or_else(|| "part_1".into()),
                compute_node_id: r.get::<_, Option<String>>(14)?.unwrap_or_else(|| "local".into()),
                path_mode: r.get::<_, Option<String>>(15)?.unwrap_or_default(),
                mode: r.get::<_, Option<String>>(16)?.unwrap_or_default(),
            })
        },
    )
    .optional()
    .ok()
    .flatten()
}

#[derive(Debug, Clone)]
pub struct GroupRow {
    pub id: String,
    pub name: String,
    pub work_dir: String,
    pub repo_path: String,
    pub frozen_paths: Vec<String>,
    pub train_cmd: String,
    pub eval_cmd: String,
    pub goal_stage: String,
    pub pipeline_stage: String,
    pub auto_pilot: String,
    pub pipeline_meta: Value,
    pub topic_goal: String,
    pub members: Vec<String>,
    pub current_part_id: String,
    pub compute_node_id: String,
    pub path_mode: String,
    pub mode: String,
}

impl GroupRow {
    pub fn effective_workspace(&self, state: &AppState) -> PathBuf {
        let wd = self.work_dir.trim();
        let rp = self.repo_path.trim();
        if !wd.is_empty() && StdPath::new(wd).is_dir() {
            return PathBuf::from(wd);
        }
        if !rp.is_empty() && StdPath::new(rp).is_dir() {
            return PathBuf::from(rp);
        }
        group_work_dir(state, &self.id)
    }

    pub fn is_research_group(&self) -> bool {
        self.mode == "research"
            || !self.topic_goal.trim().is_empty()
            || !self.goal_stage.trim().is_empty()
            || self.members.iter().any(|m| {
                matches!(
                    m.to_ascii_lowercase().as_str(),
                    "scout" | "architect" | "engineer" | "runner" | "critic" | "writer"
                )
            })
            || self.members.len() >= 3
    }
}

pub fn save_group_pipeline_fields(conn: &Connection, g: &GroupRow) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE researchbot_groups
         SET repo_path = ?1, frozen_paths_json = ?2, train_cmd = ?3, eval_cmd = ?4,
             goal_stage = ?5, pipeline_stage = ?6, auto_pilot = ?7, pipeline_meta_json = ?8, updated_at = ?9
         WHERE id = ?10",
        params![
            g.repo_path,
            serde_json::to_string(&g.frozen_paths).unwrap_or_else(|_| "[]".into()),
            g.train_cmd,
            g.eval_cmd,
            g.goal_stage,
            g.pipeline_stage,
            g.auto_pilot,
            serde_json::to_string(&g.pipeline_meta).unwrap_or_else(|_| "{}".into()),
            now_iso(),
            g.id
        ],
    )?;
    Ok(())
}

/// GET /v1/researchbot/groups/{id}/worktrees — 含 Frozen Zone SHA-256 完整性核验
pub async fn group_worktrees_v2(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let Some(g) = state.db_lock().ok().and_then(|c| load_group_row(&c, &id)) else {
        return api_err(StatusCode::NOT_FOUND, "未找到群聊").into_response();
    };
    let repo_str = if !g.repo_path.trim().is_empty() {
        g.repo_path.trim().to_string()
    } else {
        g.work_dir.trim().to_string()
    };
    if repo_str.is_empty() {
        return Json(json!({
            "groupId": g.id,
            "repoPath": "",
            "branches": [],
            "worktrees": [],
            "message": "未配置本地代码仓路径"
        }))
        .into_response();
    }
    let base_dir = group_worktree_base_dir(&state, &g.id);
    let group_id = g.id.clone();
    let frozen_paths = g.frozen_paths.clone();
    let payload = tokio::task::spawn_blocking(move || {
        let repo_path = PathBuf::from(&repo_str);
        if !repo_path.is_dir() {
            return json!({
                "groupId": group_id,
                "repoPath": "",
                "branches": [],
                "worktrees": [],
                "message": "未配置本地代码仓路径"
            });
        }
        let list = list_worktrees(&repo_path, &base_dir);
        let (base_hash, _) = compute_frozen_zone_sha256(&repo_path, &frozen_paths);
        let mut branches = Vec::with_capacity(list.len());
        let mut wt_json = Vec::with_capacity(list.len());
        for wt in &list {
            let (intact, sha) = if repo_path.as_os_str().is_empty() || repo_path == wt.path {
                (true, base_hash.clone())
            } else {
                let (wt_hash, _) = compute_frozen_zone_sha256(&wt.path, &frozen_paths);
                if base_hash.is_empty() && wt_hash.is_empty() {
                    (true, String::new())
                } else {
                    (base_hash == wt_hash, wt_hash)
                }
            };
            let obj = json!({
                "branch": wt.name,
                "name": wt.name,
                "path": wt.path.display().to_string(),
                "head": wt.head,
                "isMain": wt.is_main,
                "dirty": wt.dirty,
                "changedFiles": wt.changed_files,
                "frozenIntact": intact,
                "frozenSha256": sha,
            });
            branches.push(obj.clone());
            wt_json.push(obj);
        }
        json!({
            "groupId": group_id,
            "repoPath": repo_str,
            "branches": branches,
            "worktrees": wt_json,
        })
    })
    .await
    .unwrap_or_else(|e| json!({ "groupId": id, "error": e.to_string(), "branches": [], "worktrees": [] }));
    Json(payload).into_response()
}

/// GET /v1/researchbot/groups/{id}/diff?branch=&file= — 完整分支 Diff + 冻结区哈希核验
pub async fn group_diff_v2(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let Some(g) = state.db_lock().ok().and_then(|c| load_group_row(&c, &id)) else {
        return api_err(StatusCode::NOT_FOUND, "未找到群聊").into_response();
    };
    let repo_path = g.effective_workspace(&state);
    let base_dir = group_worktree_base_dir(&state, &g.id);
    let req_branch = q.get("branch").map(|s| s.trim().to_string()).unwrap_or_default();
    let req_file = q.get("file").map(|s| s.trim().to_string()).unwrap_or_default();
    let group_id = g.id.clone();
    let frozen_paths = g.frozen_paths.clone();

    let payload = tokio::task::spawn_blocking(move || {
        let list = list_worktrees(&repo_path, &base_dir);
        let (target_path, target_name) = if !req_branch.is_empty() {
            list.iter()
                .find(|w| w.name == req_branch)
                .map(|w| (w.path.clone(), w.name.clone()))
                .unwrap_or_else(|| (repo_path.clone(), req_branch.clone()))
        } else if let Some(last) = list.last() {
            (last.path.clone(), last.name.clone())
        } else {
            (repo_path.clone(), "main".to_string())
        };

        let inspect = readx_lab::inspect_git_diff_stats(&target_path);
        let (intact, sha, frozen_files) = verify_worktree_frozen_intact(&repo_path, &target_path, &frozen_paths);

        let mut total_add = 0usize;
        let mut total_del = 0usize;
        let mut mutable_files = Vec::new();
        let mut changes = Vec::new();
        for f in &inspect.files {
            total_add += f.added;
            total_del += f.deleted;
            let frz = is_path_frozen(&f.path, &frozen_paths);
            if !frz {
                mutable_files.push(f.path.clone());
            }
            changes.push(json!({
                "path": f.path,
                "status": f.status,
                "additions": f.added,
                "deletions": f.deleted,
                "frozen": frz,
            }));
        }

        let diff_text = if inspect.is_repo {
            let mut args = vec!["-C".to_string(), target_path.to_string_lossy().to_string(), "diff".into()];
            if !req_file.is_empty() {
                args.push("--".into());
                args.push(req_file.clone());
            }
            hide_console(&mut Command::new("git"))
                .args(&args)
                .output()
                .ok()
                .map(|o| String::from_utf8_lossy(&o.stdout).chars().take(64_000).collect::<String>())
                .unwrap_or_default()
        } else {
            String::new()
        };

        let active_file = if !req_file.is_empty() {
            req_file
        } else {
            inspect.files.first().map(|f| f.path.clone()).unwrap_or_default()
        };
        let active_content = if !active_file.is_empty() {
            resolve_safe_in_dir(&target_path, &active_file)
                .ok()
                .and_then(|p| std::fs::read_to_string(p).ok())
                .map(|s| s.chars().take(64_000).collect::<String>())
                .unwrap_or_default()
        } else {
            String::new()
        };
        let summary = format!("{} 个变更文件（+{} / -{}）", changes.len(), total_add, total_del);

        json!({
            "groupId": group_id,
            "repoPath": repo_path.display().to_string(),
            "branch": target_name,
            "worktreePath": target_path.display().to_string(),
            "isGit": inspect.is_repo,
            "isGitRepo": inspect.is_repo,
            "totalAdditions": total_add,
            "totalDeletions": total_del,
            "frozenIntact": intact,
            "frozenSha256": sha,
            "frozenFiles": if frozen_files.is_empty() { frozen_paths } else { frozen_files },
            "mutableFiles": mutable_files,
            "changes": changes,
            "files": changes,
            "diffText": diff_text,
            "patch": diff_text,
            "activeFileName": active_file,
            "activeFileContent": active_content,
            "summary": summary,
        })
    })
    .await
    .unwrap_or_else(|e| json!({ "groupId": id, "error": e.to_string() }));

    Json(payload).into_response()
}

// ============================================================================
// 2. 零 Token 实验执行器（OOM 自动降级重试 + 指标提取 + 不可变实验账本）
// ============================================================================

pub fn is_oom_output(text: &str) -> bool {
    let low = text.to_lowercase();
    low.contains("cuda out of memory")
        || low.contains("outofmemoryerror")
        || low.contains("cudnn_status_alloc_failed")
        || low.contains("mps backend out of memory")
        || low.contains("tried to allocate") && low.contains("gpu")
        || low.contains("hip out of memory")
}

pub fn downgrade_batch_in_command(command: &str) -> (String, bool) {
    let batch_re = Regex::new(r"(--batch[-_]size(?:=|\s+))(\d+)").unwrap();
    let accum_re = Regex::new(r"(--grad[-_]accum(?:[-_]steps)?(?:=|\s+))(\d+)").unwrap();
    let mut changed = false;

    let next = batch_re
        .replace_all(command, |caps: &regex::Captures| {
            let prefix = &caps[1];
            if let Ok(n) = caps[2].parse::<usize>() {
                if n > 1 {
                    changed = true;
                    return format!("{prefix}{}", (n / 2).max(1));
                }
            }
            caps[0].to_string()
        })
        .to_string();

    let next2 = accum_re
        .replace_all(&next, |caps: &regex::Captures| {
            let prefix = &caps[1];
            if let Ok(n) = caps[2].parse::<usize>() {
                if n >= 1 {
                    changed = true;
                    return format!("{prefix}{}", n * 2);
                }
            }
            caps[0].to_string()
        })
        .to_string();

    (next2, changed)
}

pub fn extract_metrics_from_output(text: &str) -> BTreeMap<String, f64> {
    let mut metrics = BTreeMap::new();
    let kv_re = Regex::new(
        r"(?i)\b(psnr|ssim|rmse|mae|nrmse|loss|val_loss|train_loss|acc|accuracy|top1|top5|f1|f1_score|auc|auroc|dice|iou|miou|fid|lpips|bleu|rouge|perplexity|ppl|map|ap50|precision|recall|throughput|latency_ms)\s*[:=]\s*([-+]?\d+(?:\.\d+)?)",
    )
    .unwrap();

    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.starts_with('{') && trimmed.ends_with('}') {
            if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(trimmed) {
                for (k, v) in map {
                    if let Some(num) = v.as_f64() {
                        if num.is_finite() {
                            metrics.insert(k.to_lowercase(), num);
                        }
                    }
                }
            }
        }
        for caps in kv_re.captures_iter(trimmed) {
            if let Ok(val) = caps[2].parse::<f64>() {
                if val.is_finite() {
                    metrics.insert(caps[1].to_lowercase(), val);
                }
            }
        }
    }
    metrics
}

fn tail_lines(text: &str, max_lines: usize, max_chars: usize) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let start = lines.len().saturating_sub(max_lines);
    let joined = lines[start..].join("\n");
    if joined.chars().count() > max_chars {
        joined.chars().rev().take(max_chars).collect::<String>().chars().rev().collect()
    } else {
        joined
    }
}

pub fn run_experiment_and_record(
    state: &AppState,
    group_id: &str,
    branch: &str,
    role_tag: &str,
    command: &str,
    repo_path: &StdPath,
    work_dir: &StdPath,
    frozen_paths: &[String],
    max_retries: usize,
) -> anyhow::Result<Value> {
    if !work_dir.is_dir() {
        return Err(anyhow::anyhow!("实验运行目录不存在: {}", work_dir.display()));
    }
    let cmd_trimmed = command.trim();
    if cmd_trimmed.is_empty() {
        return Err(anyhow::anyhow!("未配置训练或评测命令，严禁编造假实验结果"));
    }

    let hw = probe_local_hardware();
    let hw_label = hw
        .get("gpuModel")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|g| format!("{} ({g})", hw["accelerator"].as_str().unwrap_or("cpu")))
        .unwrap_or_else(|| hw["accelerator"].as_str().unwrap_or("cpu").to_string());

    let started_sys = std::time::SystemTime::now();
    let started = Instant::now();
    let mut cur_cmd = cmd_trimmed.to_string();
    let mut oom_count = 0usize;
    let mut batch_scale = 1usize;
    let mut stdout_str = String::new();
    let mut stderr_str = String::new();
    let mut exit_code = -1i64;

    let timeout_secs: u64 = std::env::var("READX_LAB_CMD_TIMEOUT_SECS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(600)
        .clamp(10, 7200);
    const MAX_CAPTURE_BYTES: usize = 2 * 1024 * 1024;

    let retries = max_retries.clamp(1, 4);
    for attempt in 0..=retries {
        let mut c = if cfg!(windows) {
            let mut cmd = Command::new("cmd");
            cmd.args(["/C", &cur_cmd]);
            cmd
        } else {
            let mut cmd = Command::new("sh");
            cmd.args(["-lc", &cur_cmd]);
            cmd
        };
        hide_console(&mut c);
        c.current_dir(work_dir)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        if batch_scale > 1 {
            c.env("READX_OOM_RETRY", attempt.to_string());
            c.env("GRAD_ACCUM_STEPS", batch_scale.to_string());
        }
        match c.spawn() {
            Ok(mut child) => {
                let out_handle = child.stdout.take().map(|mut r| {
                    std::thread::spawn(move || {
                        use std::io::Read;
                        let mut buf = Vec::new();
                        let mut chunk = [0u8; 8192];
                        while let Ok(n) = r.read(&mut chunk) {
                            if n == 0 {
                                break;
                            }
                            if buf.len() < MAX_CAPTURE_BYTES {
                                let take = (MAX_CAPTURE_BYTES - buf.len()).min(n);
                                buf.extend_from_slice(&chunk[..take]);
                            }
                        }
                        buf
                    })
                });
                let err_handle = child.stderr.take().map(|mut r| {
                    std::thread::spawn(move || {
                        use std::io::Read;
                        let mut buf = Vec::new();
                        let mut chunk = [0u8; 8192];
                        while let Ok(n) = r.read(&mut chunk) {
                            if n == 0 {
                                break;
                            }
                            if buf.len() < MAX_CAPTURE_BYTES {
                                let take = (MAX_CAPTURE_BYTES - buf.len()).min(n);
                                buf.extend_from_slice(&chunk[..take]);
                            }
                        }
                        buf
                    })
                });

                let attempt_start = Instant::now();
                let mut timed_out = false;
                let status = loop {
                    match child.try_wait() {
                        Ok(Some(st)) => break Some(st),
                        Ok(None) => {
                            if attempt_start.elapsed() >= std::time::Duration::from_secs(timeout_secs) {
                                timed_out = true;
                                let _ = child.kill();
                                let _ = child.wait();
                                break None;
                            }
                            std::thread::sleep(std::time::Duration::from_millis(80));
                        }
                        Err(_) => break None,
                    }
                };

                let out_bytes = out_handle.and_then(|h| h.join().ok()).unwrap_or_default();
                let err_bytes = err_handle.and_then(|h| h.join().ok()).unwrap_or_default();
                stdout_str = String::from_utf8_lossy(&out_bytes).to_string();
                stderr_str = String::from_utf8_lossy(&err_bytes).to_string();
                if timed_out {
                    if !stderr_str.is_empty() {
                        stderr_str.push('\n');
                    }
                    stderr_str.push_str(&format!("实验命令执行超时（>{timeout_secs}s），已强制终止"));
                    exit_code = 124;
                    break;
                }
                exit_code = status.and_then(|s| s.code()).unwrap_or(1) as i64;
                if exit_code == 0 {
                    break;
                }
                let combined = format!("{stdout_str}\n{stderr_str}");
                if is_oom_output(&combined) && attempt < retries {
                    oom_count += 1;
                    batch_scale *= 2;
                    let (next_cmd, changed) = downgrade_batch_in_command(&cur_cmd);
                    if changed {
                        cur_cmd = next_cmd;
                    }
                    continue;
                }
                break;
            }
            Err(e) => {
                stderr_str = e.to_string();
                exit_code = 1;
                break;
            }
        }
    }

    let elapsed_sec = (started.elapsed().as_secs_f64() * 100.0).round() / 100.0;
    let metrics = extract_metrics_from_output(&format!("{stdout_str}\n{stderr_str}"));
    let (frozen_intact, frozen_sha, _) = verify_worktree_frozen_intact(repo_path, work_dir, frozen_paths);

    // 收集本次新生成的图片产物
    let mut artifacts = Vec::new();
    let cutoff = started_sys.checked_sub(std::time::Duration::from_secs(2)).unwrap_or(started_sys);
    for entry in walkdir::WalkDir::new(work_dir).max_depth(4).into_iter().flatten() {
        if !entry.file_type().is_file() {
            continue;
        }
        let ext = entry.path().extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
        if !matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "svg") {
            continue;
        }
        if entry.metadata().ok().and_then(|m| m.modified().ok()).is_some_and(|t| t >= cutoff) {
            if let Ok(rel) = entry.path().strip_prefix(work_dir) {
                artifacts.push(rel.to_string_lossy().replace('\\', "/"));
                if artifacts.len() >= 6 {
                    break;
                }
            }
        }
    }

    let commit_sha = hide_console(&mut Command::new("git"))
        .args(["-C", &work_dir.to_string_lossy(), "rev-parse", "--short", "HEAD"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();

    let run_id = format!("run_{}", &Uuid::new_v4().simple().to_string()[..12]);
    let success = exit_code == 0;
    let stdout_tail = tail_lines(&stdout_str, 40, 4000);
    let stderr_tail = tail_lines(&stderr_str, 40, 4000);
    let created_at = now_iso();
    let clean_role = if role_tag.trim().is_empty() { "proposed" } else { role_tag.trim() };

    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "INSERT INTO researchbot_experiment_runs (
                id, group_id, branch, role_tag, commit_sha, command, final_command, work_dir,
                hardware_label, exit_code, success, oom_downgrades, runtime_sec,
                frozen_intact, frozen_sha256, metrics_json, artifacts_json,
                stdout_tail, stderr_tail, review_status, review_note, created_at
             ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,'pending','',?20)",
            params![
                run_id,
                group_id,
                branch,
                clean_role,
                commit_sha,
                cmd_trimmed,
                cur_cmd,
                work_dir.display().to_string(),
                hw_label,
                exit_code,
                if success { 1i64 } else { 0i64 },
                oom_count as i64,
                elapsed_sec,
                if frozen_intact { 1i64 } else { 0i64 },
                frozen_sha,
                serde_json::to_string(&metrics).unwrap_or_else(|_| "{}".into()),
                serde_json::to_string(&artifacts).unwrap_or_else(|_| "[]".into()),
                stdout_tail,
                stderr_tail,
                created_at
            ],
        );
    }

    Ok(json!({
        "id": run_id,
        "groupId": group_id,
        "branch": branch,
        "roleTag": clean_role,
        "commitSha": commit_sha,
        "command": cmd_trimmed,
        "finalCommand": cur_cmd,
        "workDir": work_dir.display().to_string(),
        "hardwareLabel": hw_label,
        "exitCode": exit_code,
        "success": success,
        "oomDowngrades": oom_count,
        "runtimeSec": elapsed_sec,
        "frozenIntact": frozen_intact,
        "frozenSha256": frozen_sha,
        "metrics": metrics,
        "artifacts": artifacts,
        "stdoutTail": stdout_tail,
        "stderrTail": stderr_tail,
        "reviewStatus": "pending",
        "createdAt": created_at,
    }))
}

// ============================================================================
// 3. 确定性实验账本汇总 + Booktabs LaTeX 三线表 + Critic 审核/一票否决
// ============================================================================

#[derive(Debug, Clone)]
pub struct ExperimentRunRow {
    pub id: String,
    pub group_id: String,
    pub branch: String,
    pub role_tag: String,
    pub commit_sha: String,
    pub command: String,
    pub final_command: String,
    pub work_dir: String,
    pub hardware_label: String,
    pub exit_code: i64,
    pub success: bool,
    pub oom_downgrades: i64,
    pub runtime_sec: f64,
    pub frozen_intact: bool,
    pub frozen_sha256: String,
    pub metrics: BTreeMap<String, f64>,
    pub artifacts: Vec<String>,
    pub stdout_tail: String,
    pub stderr_tail: String,
    pub review_status: String,
    pub review_note: String,
    pub created_at: String,
}

impl ExperimentRunRow {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "groupId": self.group_id,
            "branch": self.branch,
            "roleTag": self.role_tag,
            "commitSha": self.commit_sha,
            "command": self.command,
            "finalCommand": self.final_command,
            "workDir": self.work_dir,
            "hardwareLabel": self.hardware_label,
            "exitCode": self.exit_code,
            "success": self.success,
            "oomDowngrades": self.oom_downgrades,
            "runtimeSec": self.runtime_sec,
            "frozenIntact": self.frozen_intact,
            "frozenSha256": self.frozen_sha256,
            "metrics": self.metrics,
            "artifacts": self.artifacts,
            "stdoutTail": self.stdout_tail,
            "stderrTail": self.stderr_tail,
            "reviewStatus": self.review_status,
            "reviewNote": self.review_note,
            "createdAt": self.created_at,
        })
    }
}

pub fn list_experiment_runs(conn: &Connection, group_id: &str) -> Vec<ExperimentRunRow> {
    let Ok(mut stmt) = conn.prepare(
        "SELECT id, group_id, branch, role_tag, commit_sha, command, final_command, work_dir,
                hardware_label, exit_code, success, oom_downgrades, runtime_sec,
                frozen_intact, frozen_sha256, metrics_json, artifacts_json,
                stdout_tail, stderr_tail, review_status, review_note, created_at
         FROM researchbot_experiment_runs
         WHERE group_id = ?1
         ORDER BY created_at DESC",
    ) else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map(params![group_id], |r| {
        let m_raw: String = r.get::<_, Option<String>>(15)?.unwrap_or_else(|| "{}".into());
        let a_raw: String = r.get::<_, Option<String>>(16)?.unwrap_or_else(|| "[]".into());
        Ok(ExperimentRunRow {
            id: r.get(0)?,
            group_id: r.get(1)?,
            branch: r.get(2)?,
            role_tag: r.get::<_, Option<String>>(3)?.unwrap_or_else(|| "proposed".into()),
            commit_sha: r.get::<_, Option<String>>(4)?.unwrap_or_default(),
            command: r.get::<_, Option<String>>(5)?.unwrap_or_default(),
            final_command: r.get::<_, Option<String>>(6)?.unwrap_or_default(),
            work_dir: r.get::<_, Option<String>>(7)?.unwrap_or_default(),
            hardware_label: r.get::<_, Option<String>>(8)?.unwrap_or_default(),
            exit_code: r.get::<_, Option<i64>>(9)?.unwrap_or(0),
            success: r.get::<_, Option<i64>>(10)?.unwrap_or(0) != 0,
            oom_downgrades: r.get::<_, Option<i64>>(11)?.unwrap_or(0),
            runtime_sec: r.get::<_, Option<f64>>(12)?.unwrap_or(0.0),
            frozen_intact: r.get::<_, Option<i64>>(13)?.unwrap_or(1) != 0,
            frozen_sha256: r.get::<_, Option<String>>(14)?.unwrap_or_default(),
            metrics: serde_json::from_str(&m_raw).unwrap_or_default(),
            artifacts: serde_json::from_str(&a_raw).unwrap_or_default(),
            stdout_tail: r.get::<_, Option<String>>(17)?.unwrap_or_default(),
            stderr_tail: r.get::<_, Option<String>>(18)?.unwrap_or_default(),
            review_status: r.get::<_, Option<String>>(19)?.unwrap_or_else(|| "pending".into()),
            review_note: r.get::<_, Option<String>>(20)?.unwrap_or_default(),
            created_at: r.get::<_, Option<String>>(21)?.unwrap_or_default(),
        })
    }) else {
        return Vec::new();
    };
    rows.flatten().collect()
}

pub fn exclude_reason_for_run(r: &ExperimentRunRow) -> (bool, String) {
    if !r.frozen_intact {
        return (true, "Frozen Zone 完整性异常".into());
    }
    if r.review_status == "vetoed" {
        return (
            true,
            if r.review_note.is_empty() {
                "Critic 一票否决".into()
            } else {
                format!("Critic 否决: {}", r.review_note)
            },
        );
    }
    if r.exit_code != 0 || !r.success {
        return (true, format!("运行失败 (exit={})", r.exit_code));
    }
    if r.role_tag == "sanity" {
        return (true, "Sanity 自检分支不计入主表".into());
    }
    (false, String::new())
}

pub fn build_booktabs_latex_table(metric_keys: &[String], rows: &[Value], base_branch: &str) -> String {
    let valid: Vec<&Value> = rows
        .iter()
        .filter(|r| !r["excluded"].as_bool().unwrap_or(false))
        .collect();
    if valid.is_empty() {
        return "% [PENDING REAL RUN] 尚未产生有效实测实验记录，严禁编造指标数字。\n\
\\begin{table}[t]\n\\centering\n\\caption{Quantitative comparison (Pending Real Experiment Run).}\n\
\\begin{tabular}{lc}\n\\toprule\nMethod & Metrics \\\\\n\\midrule\nBaseline & [PENDING REAL RUN] \\\\\nProposed & [PENDING REAL RUN] \\\\\n\\bottomrule\n\\end{tabular}\n\\end{table}\n"
            .to_string();
    }
    let mut sb = String::new();
    sb.push_str("\\begin{table}[t]\n\\centering\n\\caption{Quantitative comparison across verified experimental branches.}\n");
    sb.push_str(&format!("\\begin{{tabular}}{{l{}}}\n\\toprule\n", "c".repeat(metric_keys.len())));
    sb.push_str("Branch");
    for k in metric_keys {
        sb.push_str(&format!(" & {}", k.to_uppercase().replace('_', "\\_")));
    }
    sb.push_str(" \\\\\n\\midrule\n");
    for r in valid {
        let br = r["branch"].as_str().unwrap_or("");
        sb.push_str(&br.replace('_', "\\_"));
        for k in metric_keys {
            if let Some(v) = r["metrics"].get(k).and_then(|x| x.as_f64()) {
                if br != base_branch {
                    if let Some(d) = r["deltas"].get(k).and_then(|x| x.as_f64()) {
                        let sign = if d >= 0.0 { "+" } else { "" };
                        sb.push_str(&format!(" & {v:.4} ({sign}{d:.4})"));
                        continue;
                    }
                }
                sb.push_str(&format!(" & {v:.4}"));
            } else {
                sb.push_str(" & --");
            }
        }
        sb.push_str(" \\\\\n");
    }
    sb.push_str("\\bottomrule\n\\end{tabular}\n\\end{table}\n");
    sb
}

fn build_experiment_aggregation(group_id: &str, runs: &[ExperimentRunRow]) -> (Value, String, Value) {
    // 每个分支仅保留最新一次实测，再按时间正序排列
    let mut latest_by_branch: HashMap<String, &ExperimentRunRow> = HashMap::new();
    let mut branch_order: Vec<String> = Vec::new();
    for r in runs {
        if !latest_by_branch.contains_key(&r.branch) {
            branch_order.push(r.branch.clone());
            latest_by_branch.insert(r.branch.clone(), r);
        }
    }
    branch_order.reverse();

    let mut metric_set = BTreeSet::new();
    let mut baseline: Option<&ExperimentRunRow> = None;
    let mut agg_rows: Vec<Value> = Vec::with_capacity(branch_order.len());

    for br in &branch_order {
        let r = latest_by_branch[br];
        let (excluded, reason) = exclude_reason_for_run(r);
        if !excluded {
            for k in r.metrics.keys() {
                metric_set.insert(k.clone());
            }
            if r.role_tag == "baseline" && baseline.is_none() {
                baseline = Some(r);
            }
        }
        agg_rows.push(json!({
            "runId": r.id,
            "branch": r.branch,
            "roleTag": r.role_tag,
            "metrics": r.metrics,
            "deltas": {},
            "oomDowngrades": r.oom_downgrades,
            "runtimeSec": r.runtime_sec,
            "frozenIntact": r.frozen_intact,
            "frozenSha256": r.frozen_sha256,
            "reviewStatus": r.review_status,
            "reviewNote": r.review_note,
            "artifacts": r.artifacts,
            "excluded": excluded,
            "excludeReason": reason,
        }));
    }

    if baseline.is_none() {
        for row in &agg_rows {
            if !row["excluded"].as_bool().unwrap_or(false) {
                if let Some(br) = row["branch"].as_str() {
                    baseline = latest_by_branch.get(br).copied();
                    break;
                }
            }
        }
    }

    let metric_keys: Vec<String> = metric_set.into_iter().collect();
    let base_branch = baseline.map(|b| b.branch.clone()).unwrap_or_default();
    let mut valid_count = 0usize;
    let mut excluded_count = 0usize;

    for row in &mut agg_rows {
        if row["excluded"].as_bool().unwrap_or(false) {
            excluded_count += 1;
            continue;
        }
        valid_count += 1;
        if let Some(base) = baseline {
            let br = row["branch"].as_str().unwrap_or("");
            if br != base.branch {
                let mut deltas = serde_json::Map::new();
                for k in &metric_keys {
                    if let (Some(v), Some(&bv)) = (row["metrics"].get(k).and_then(|x| x.as_f64()), base.metrics.get(k)) {
                        let d = ((v - bv) * 10000.0).round() / 10000.0;
                        deltas.insert(k.clone(), json!(d));
                    }
                }
                row["deltas"] = Value::Object(deltas);
            }
        }
    }

    let latex_table = build_booktabs_latex_table(&metric_keys, &agg_rows, &base_branch);
    let agg = json!({
        "groupId": group_id,
        "baselineBranch": base_branch,
        "metricKeys": metric_keys,
        "validCount": valid_count,
        "excludedCount": excluded_count,
        "rows": agg_rows,
        "latexTable": latex_table,
        "generatedAt": now_iso(),
    });

    let mut cols: Vec<String> = vec!["分支".into(), "角色".into()];
    cols.extend(metric_keys.iter().cloned());
    cols.push("冻结区".into());
    cols.push("审稿状态".into());

    let mut table_rows: Vec<Vec<String>> = Vec::new();
    for row in agg["rows"].as_array().into_iter().flatten() {
        let br = row["branch"].as_str().unwrap_or("");
        let mut cells = vec![br.to_string(), row["roleTag"].as_str().unwrap_or("").to_string()];
        for k in &metric_keys {
            if let Some(val) = row["metrics"].get(k).and_then(|x| x.as_f64()) {
                let mut s = format!("{val:.4}");
                if br != base_branch {
                    if let Some(d) = row["deltas"].get(k).and_then(|x| x.as_f64()) {
                        let sign = if d >= 0.0 { "+" } else { "" };
                        s.push_str(&format!(" ({sign}{d:.4})"));
                    }
                }
                cells.push(s);
            } else {
                cells.push("—".into());
            }
        }
        cells.push(if row["frozenIntact"].as_bool().unwrap_or(true) {
            "SHA-256 完整".into()
        } else {
            "冻结区异常(已剔除)".into()
        });
        cells.push(if row["excluded"].as_bool().unwrap_or(false) {
            format!("已剔除: {}", row["excludeReason"].as_str().unwrap_or(""))
        } else {
            row["reviewStatus"].as_str().unwrap_or("pending").to_string()
        });
        table_rows.push(cells);
    }

    let widget = json!({
        "id": format!("agg_{}", &Uuid::new_v4().simple().to_string()[..10]),
        "kind": "deepview",
        "viewType": "table",
        "title": format!("确定性实验账本汇总（有效 {} / 剔除 {}）", valid_count, excluded_count),
        "columns": cols,
        "rows": table_rows,
        "rawJson": serde_json::to_string(&agg).unwrap_or_else(|_| "{}".into()),
        "status": "done",
    });

    (agg, latex_table, widget)
}

pub fn aggregate_experiment_results(state: &AppState, group_id: &str) -> anyhow::Result<(Value, Value)> {
    let (g, runs) = {
        let conn = state.db_lock()?;
        let g = load_group_row(&conn, group_id)
            .ok_or_else(|| anyhow::anyhow!("未找到科研课题群: {group_id}"))?;
        let runs = list_experiment_runs(&conn, group_id);
        (g, runs)
    };

    let (agg, latex_table, widget) = build_experiment_aggregation(group_id, &runs);

    // 确定性落盘账本与三线表
    let ws_root = g.effective_workspace(state);
    let _ = std::fs::create_dir_all(ws_root.join("results"));
    let _ = std::fs::create_dir_all(ws_root.join("manuscript").join("tables"));
    let _ = std::fs::write(
        ws_root.join("results").join("results_ledger.json"),
        serde_json::to_string_pretty(&agg).unwrap_or_else(|_| "{}".into()),
    );
    let _ = std::fs::write(ws_root.join("results").join("comparison_tables.tex"), &latex_table);
    let _ = std::fs::write(
        ws_root.join("manuscript").join("tables").join("comparison_tables.tex"),
        &latex_table,
    );

    Ok((agg, widget))
}

pub fn review_experiment_run(
    state: &AppState,
    group_id: &str,
    branch_or_id: &str,
    status: &str,
    note: &str,
) -> anyhow::Result<usize> {
    let clean_st = match status {
        "approved" | "vetoed" | "pending" => status,
        _ => "vetoed",
    };
    let conn = state.db_lock()?;
    let n = conn.execute(
        "UPDATE researchbot_experiment_runs SET review_status = ?1, review_note = ?2
         WHERE group_id = ?3 AND (branch = ?4 OR id = ?4)",
        params![clean_st, note.trim(), group_id, branch_or_id.trim()],
    )?;
    Ok(n)
}

fn escape_latex_caption(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str(r"\textbackslash{}"),
            '{' => out.push_str(r"\{"),
            '}' => out.push_str(r"\}"),
            '%' => out.push_str(r"\%"),
            '#' => out.push_str(r"\#"),
            '&' => out.push_str(r"\&"),
            '_' => out.push_str(r"\_"),
            '$' => out.push_str(r"\$"),
            '^' => out.push_str(r"\textasciicircum{}"),
            '~' => out.push_str(r"\textasciitilde{}"),
            '\r' | '\n' => out.push(' '),
            other => out.push(other),
        }
    }
    out
}

fn sanitize_latex_label(s: &str) -> String {
    let cleaned: String = s
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '-' | '_' | '.' | '/'))
        .collect();
    if cleaned.is_empty() {
        "tab:ablation".to_string()
    } else {
        cleaned
    }
}

fn replace_latex_cmd_arg(src: &str, cmd: &str, new_arg: &str) -> Option<String> {
    let start = src.find(cmd)?;
    let after_cmd = start + cmd.len();
    let bytes = src.as_bytes();
    let mut i = after_cmd;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if bytes.get(i) != Some(&b'{') {
        return None;
    }
    let mut depth = 0i32;
    let mut end = None;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' {
            i += 2;
            continue;
        }
        if b == b'{' {
            depth += 1;
        } else if b == b'}' {
            depth -= 1;
            if depth == 0 {
                end = Some(i + 1);
                break;
            }
        }
        i += 1;
    }
    let end_pos = end?;
    Some(format!("{}{cmd}{{{new_arg}}}{}", &src[..start], &src[end_pos..]))
}

fn apply_table_caption_and_label(
    raw_table: &str,
    custom_caption: Option<&str>,
    default_caption: &str,
    label: &str,
    custom_label: bool,
) -> String {
    if !raw_table.contains("\\begin{table}") {
        let cap = custom_caption.unwrap_or(default_caption);
        return format!(
            "% Auto-generated by ReadX Lab Experiment Leaderboard\n\\begin{{table}}[t]\n\\centering\n\\caption{{{cap}}}\n\\label{{{label}}}\n{raw_table}\n\\end{{table}}\n"
        );
    }

    let mut out = raw_table.to_string();
    if let Some(cap) = custom_caption {
        if let Some(replaced) = replace_latex_cmd_arg(&out, "\\caption", cap) {
            out = replaced;
        } else if let Some(pos) = out.find("\\centering") {
            let line_end = out[pos..].find('\n').map(|o| pos + o + 1).unwrap_or(out.len());
            out.insert_str(line_end, &format!("\\caption{{{cap}}}\n"));
        }
    }

    if out.contains("\\label{") {
        if custom_label {
            if let Some(replaced) = replace_latex_cmd_arg(&out, "\\label", label) {
                out = replaced;
            }
        }
    } else if let Some(cap_pos) = out.find("\\caption{") {
        let line_end = out[cap_pos..].find('\n').map(|o| cap_pos + o + 1).unwrap_or(out.len());
        out.insert_str(line_end, &format!("\\label{{{label}}}\n"));
    } else if let Some(cen_pos) = out.find("\\centering") {
        let line_end = out[cen_pos..].find('\n').map(|o| cen_pos + o + 1).unwrap_or(out.len());
        out.insert_str(line_end, &format!("\\label{{{label}}}\n"));
    }

    out
}

/// POST /v1/researchbot/groups/{id}/experiments/push-latex — 将最优消融实验 booktabs 三线表一键写入指定 LaTeX Studio 工程
pub async fn experiments_push_latex_v2(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let project_id = body
        .get("projectId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if project_id.is_empty()
        || project_id.contains('/')
        || project_id.contains('\\')
        || project_id.contains("..")
        || project_id.contains(':')
        || project_id.starts_with('.')
    {
        return api_err(StatusCode::BAD_REQUEST, "请提供有效的目标 LaTeX 工程 ID").into_response();
    }
    let file_path = body
        .get("filePath")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("tables/ablation.tex")
        .trim_start_matches('/')
        .to_string();
    let src_dir = state.cfg.latex_projects_dir().join(&project_id).join("src");
    let dest = match crate::routes::latex_citations::safe_join_rel(&src_dir, &file_path) {
        Ok(p) if p.starts_with(&src_dir) => p,
        Ok(_) => return api_err(StatusCode::BAD_REQUEST, "非法的目标相对路径").into_response(),
        Err(e) => return api_err(StatusCode::BAD_REQUEST, e).into_response(),
    };
    let custom_caption = body
        .get("caption")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(escape_latex_caption);
    let raw_label = body
        .get("label")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let custom_label = raw_label.is_some();
    let label = sanitize_latex_label(raw_label.unwrap_or("tab:ablation"));

    let (group_exists, proj_exists, runs) = match state.db_lock() {
        Ok(conn) => {
            let g_ok = load_group_row(&conn, &id).is_some();
            let p_ok: bool = conn
                .query_row(
                    "SELECT COUNT(*) > 0 FROM latex_projects WHERE id = ?1",
                    params![project_id],
                    |r| r.get(0),
                )
                .unwrap_or(false);
            let runs = list_experiment_runs(&conn, &id);
            (g_ok, p_ok, runs)
        }
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    if !group_exists {
        return api_err(StatusCode::NOT_FOUND, "未找到指定的课题群").into_response();
    }
    if !proj_exists {
        return api_err(StatusCode::NOT_FOUND, "未找到指定的 LaTeX Studio 工程").into_response();
    }
    let (agg, raw_table, _) = build_experiment_aggregation(&id, &runs);
    if agg["validCount"].as_u64().unwrap_or(0) == 0 {
        return api_err(StatusCode::BAD_REQUEST, "当前课题群尚无有效的实测实验记录可导出").into_response();
    }
    let wrapped = apply_table_caption_and_label(
        &raw_table,
        custom_caption.as_deref(),
        "Ablation and Baseline Comparison Results",
        &label,
        custom_label,
    );

    let dest_bg = dest.clone();
    let wrapped_bg = wrapped.clone();
    match tokio::task::spawn_blocking(move || {
        if let Some(parent) = dest_bg.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&dest_bg, &wrapped_bg)
    })
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(e)) => {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("写入 LaTeX 文件失败: {e}"))
                .into_response();
        }
        Err(e) => {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("写入 LaTeX 文件失败: {e}"))
                .into_response();
        }
    }
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "UPDATE latex_projects SET updated_at = ?1 WHERE id = ?2",
            params![now_iso(), project_id],
        );
    }
    Json(json!({
        "ok": true,
        "projectId": project_id,
        "filePath": file_path,
        "validCount": agg["validCount"],
        "latexTable": wrapped,
    }))
    .into_response()
}

/// POST /v1/researchbot/groups/{id}/dispatch-paper — 从阅读器一键派发论文/公式/批注/仓库到 ReadX Lab 课题群并唤醒对应成员
pub async fn dispatch_paper_to_group_v2(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let doc_key = body
        .get("docKey")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let title = body
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if doc_key.is_empty() && title.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "缺少论文 docKey 或标题").into_response();
    }
    let authors = body.get("authors").cloned().unwrap_or_else(|| json!([]));
    let year = body.get("year").and_then(|v| v.as_i64());
    let venue = body.get("venue").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let doi = body.get("doi").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let page = body.get("page").and_then(|v| v.as_i64());
    let excerpt = body.get("excerpt").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let formula_latex = body.get("formulaLatex").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let annotation_text = body.get("annotationText").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let repo_url = body.get("repoUrl").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let custom_note = body.get("customNote").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let task_kind = body
        .get("taskKind")
        .and_then(|v| v.as_str())
        .unwrap_or("reproduce")
        .trim()
        .to_string();
    let target_role = body
        .get("targetRole")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| match task_kind.as_str() {
            "reproduce" => "engineer".into(),
            "baseline_compare" => "scout".into(),
            _ => "chief".into(),
        });

    let now = now_iso();
    let (group_id, group_name, part_id, members): (String, String, String, Vec<String>) = if id == "new" {
        let new_id = format!("grp_{}", &Uuid::new_v4().simple().to_string()[..12]);
        let gname = body
            .get("groupName")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                let short: String = title.chars().take(24).collect();
                if short.is_empty() { "论文复现与对比课题".into() } else { format!("复现 · {short}") }
            });
        let default_members = vec![
            "chief".to_string(),
            "scout".to_string(),
            "architect".to_string(),
            "engineer".to_string(),
            "runner".to_string(),
            "critic".to_string(),
            "writer".to_string(),
        ];
        let seed_entry = json!({
            "key": doc_key,
            "title": title,
            "authors": authors,
            "year": year,
            "venue": venue,
            "doi": doi,
            "repoUrl": repo_url,
            "addedAt": now,
        });
        let seeds_json = serde_json::to_string(&json!([seed_entry])).unwrap_or_else(|_| "[]".into());
        let members_json = serde_json::to_string(&default_members).unwrap_or_else(|_| "[]".into());
        let parts_json = serde_json::to_string(&json!([{ "id": "part_1", "title": "默认段落", "createdAt": now }]))
            .unwrap_or_else(|_| "[]".into());
        let pipe_meta = if repo_url.is_empty() {
            "{}".to_string()
        } else {
            json!({ "repoUrl": repo_url }).to_string()
        };
        let Ok(conn) = state.db_lock() else {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, "数据库锁定失败").into_response();
        };
        if let Err(e) = conn.execute(
            "INSERT INTO researchbot_groups(
                    id, name, named, notice, avatar_image, mode, admin_bot_id, members_json,
                    permission_preset, work_dir, extra_dirs_json, section_id, pinned, pin_order, hidden,
                    goal_json, past_goals_json, todos_json, tasks_json, current_part_id, parts_json,
                    created_at, updated_at, repo_path, frozen_paths_json, train_cmd, eval_cmd,
                    goal_stage, pipeline_stage, auto_pilot, pipeline_meta_json, topic_goal, topic_locked,
                    seed_papers_json, compute_node_id, assigned_gpu_ids, compute_tier, path_mode,
                    remote_repo_path, remote_data_mount, frozen_baseline_sha256
                ) VALUES (
                    ?1, ?2, 1, '', '', 'admin', 'chief', ?3,
                    'workspace', '', '[]', '', 0, 0, 0,
                    'null', '[]', '[]', '[]', 'part_1', ?4,
                    ?5, ?5, '', '[]', '', '',
                    'full', 'topic_scoping', 'full_auto', ?6, ?7, 0,
                    ?8, 'local', '', '', '', '', '', ''
                )",
            params![new_id, gname, members_json, parts_json, now, pipe_meta, title, seeds_json],
        ) {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("创建课题群失败: {e}")).into_response();
        }
        (new_id, gname, "part_1".into(), default_members)
    } else {
        let Ok(conn) = state.db_lock() else {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, "数据库锁定失败").into_response();
        };
        let Some(g) = load_group_row(&conn, &id) else {
            return api_err(StatusCode::NOT_FOUND, "未找到指定的课题群").into_response();
        };
        let mut seeds: Vec<Value> = conn
            .query_row(
                "SELECT COALESCE(seed_papers_json, '[]') FROM researchbot_groups WHERE id = ?1",
                params![id],
                |r| r.get::<_, String>(0),
            )
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();
        let already = !doc_key.is_empty()
            && seeds.iter().any(|s| s["key"].as_str() == Some(doc_key.as_str()));
        if !already {
            seeds.push(json!({
                "key": doc_key,
                "title": title,
                "authors": authors,
                "year": year,
                "venue": venue,
                "doi": doi,
                "repoUrl": repo_url,
                "addedAt": now,
            }));
        }
        let seeds_json = serde_json::to_string(&seeds).unwrap_or_else(|_| "[]".into());
        let mut meta = g.pipeline_meta.clone();
        if !repo_url.is_empty() {
            if !meta.is_object() {
                meta = json!({});
            }
            meta["repoUrl"] = json!(repo_url);
        }
        let meta_json = serde_json::to_string(&meta).unwrap_or_else(|_| "{}".into());
        let _ = conn.execute(
            "UPDATE researchbot_groups SET seed_papers_json = ?1, pipeline_meta_json = ?2, updated_at = ?3 WHERE id = ?4",
            params![seeds_json, meta_json, now, id],
        );
        (g.id, g.name, g.current_part_id, g.members)
    };

    // 校验目标角色是否属于该群成员，不存在则回退到 chief 或首位成员
    let target_role = if members.iter().any(|m| m == &target_role) {
        target_role
    } else if members.iter().any(|m| m == "chief") {
        "chief".to_string()
    } else {
        members.first().cloned().unwrap_or(target_role)
    };

    // 取消旧接力轮次并组装结构化派发指令写入群聊
    let _ = state.cancel_group_runs(&group_id, &members);
    let epoch = state.current_group_epoch(&group_id);

    let task_title = match task_kind.as_str() {
        "reproduce" => "论文复现任务",
        "baseline_compare" => "基线方法对比任务",
        _ => "论文深度拆解与立项任务",
    };
    let mut lines = vec![format!(
        "@{target_role} 【来自阅读器 · {task_title}】《{}》",
        if title.is_empty() { &doc_key } else { &title }
    )];
    if !doc_key.is_empty() {
        lines.push(format!("- 书库 Key：`{doc_key}`（可用 `readx_read_paper` 读取全文）"));
    }
    if let Some(p) = page {
        lines.push(format!("- 来源页码：第 {p} 页"));
    }
    if !repo_url.is_empty() {
        lines.push(format!("- 关联代码仓库：{repo_url}"));
    }
    if !formula_latex.is_empty() {
        lines.push(format!("- 重点公式：\n$$\n{formula_latex}\n$$"));
    }
    if !excerpt.is_empty() {
        lines.push(format!("- 选中原文：> {}", excerpt.chars().take(600).collect::<String>()));
    }
    if !annotation_text.is_empty() {
        lines.push(format!("- 批注笔记：{annotation_text}"));
    }
    if !custom_note.is_empty() {
        lines.push(format!("- 补充要求：{custom_note}"));
    }
    let dispatch_text = lines.join("\n");

    let msg_id = format!("msg_{}", &Uuid::new_v4().simple().to_string()[..16]);
    let seq: i64 = {
        let Ok(conn) = state.db_lock() else {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, "数据库锁定失败").into_response();
        };
        let next_seq: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(seq), 0) + 1 FROM researchbot_messages WHERE chat_kind='group' AND chat_id=?1",
                params![group_id],
                |r| r.get(0),
            )
            .unwrap_or(1);
        if let Err(e) = conn.execute(
            "INSERT INTO researchbot_messages(id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name, recipient_id, work_id, reply_to_msg_id, thinking, content, tool_calls_json, widgets_json, attachments_json, reactions_json, usage_json, status, duration_ms, created_at)
             VALUES(?1,?2,'group',?3,?4,'user','user','用户','','','', '', ?5, '[]', '[]', '[]', '[]', 'null', 'done', 0, ?6)",
            params![msg_id, next_seq, group_id, part_id, dispatch_text, now],
        ) {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("写入派发消息失败: {e}"))
                .into_response();
        }
        next_seq
    };
    state.publish_sse(
        "message",
        json!({
            "id": msg_id, "seq": seq, "chatKind": "group", "chatId": group_id, "partId": part_id,
            "senderKind": "user", "senderId": "user", "senderName": "用户",
            "thinking": "", "content": dispatch_text, "toolCalls": [], "widgets": [],
            "attachments": [], "reactions": [], "usage": null, "status": "done",
            "durationMs": 0, "createdAt": now,
        }),
    );
    state.publish_sse("roster", build_roster_snapshot(&state));

    spawn_group_research_relay_with_epoch(
        state.clone(),
        group_id.clone(),
        part_id.clone(),
        dispatch_text,
        Some(target_role.clone()),
        epoch,
    );

    Json(json!({
        "ok": true,
        "groupId": group_id,
        "groupName": group_name,
        "partId": part_id,
        "targetRole": target_role,
        "messageId": msg_id,
    }))
    .into_response()
}

/// GET /v1/researchbot/groups/{id}/runs — 返回实测记录 + 确定性实验账本汇总
pub async fn group_runs_v2(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let (has_group, raw_runs) = state
        .db_lock()
        .ok()
        .map(|c| {
            let exists = load_group_row(&c, &id).is_some();
            let rows = list_experiment_runs(&c, &id);
            (exists, rows)
        })
        .unwrap_or((false, Vec::new()));
    let agg = if has_group {
        Some(build_experiment_aggregation(&id, &raw_runs).0)
    } else {
        None
    };
    let runs: Vec<Value> = raw_runs.into_iter().map(|r| r.to_json()).collect();
    Json(json!({
        "groupId": id,
        "runs": runs,
        "aggregation": agg,
    }))
}

// ============================================================================
// 4. 引用白名单登记 + 防幻觉双闸门核验 + 手稿交付包巡检
// ============================================================================

pub fn register_verified_citation(state: &AppState, group_id: &str, args: &Value) -> anyhow::Result<String> {
    let cite_key = args.get("citeKey").or_else(|| args.get("key")).and_then(|v| v.as_str()).unwrap_or("").trim();
    if cite_key.is_empty() {
        return Err(anyhow::anyhow!("citeKey 不能为空"));
    }
    let title = args.get("title").and_then(|v| v.as_str()).unwrap_or(cite_key).trim();
    let authors = args.get("authors").and_then(|v| v.as_str()).unwrap_or("").trim();
    let year = args.get("year").and_then(|v| v.as_i64()).unwrap_or(0);
    let venue = args.get("venue").and_then(|v| v.as_str()).unwrap_or("").trim();
    let doi = args.get("doi").and_then(|v| v.as_str()).unwrap_or("").trim();
    let arxiv_id = args.get("arxivId").and_then(|v| v.as_str()).unwrap_or("").trim();
    let doc_key = args.get("docKey").and_then(|v| v.as_str()).unwrap_or("").trim();
    let bibtex = args
        .get("bibtex")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| {
            format!(
                "@article{{{cite_key},\n  title = {{{title}}},\n  author = {{{authors}}},\n  year = {{{year}}},\n  journal = {{{venue}}}\n}}\n"
            )
        });

    let ws_root = {
        let conn = state.db_lock()?;
        let cid = format!("cit_{}", &Uuid::new_v4().simple().to_string()[..12]);
        conn.execute(
            "INSERT INTO researchbot_verified_citations (
                id, group_id, cite_key, doc_key, title, authors, year, venue, doi, arxiv_id, bibtex, created_at
             ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)
             ON CONFLICT(group_id, cite_key) DO UPDATE SET
                doc_key=excluded.doc_key, title=excluded.title, authors=excluded.authors,
                year=excluded.year, venue=excluded.venue, doi=excluded.doi,
                arxiv_id=excluded.arxiv_id, bibtex=excluded.bibtex",
            params![cid, group_id, cite_key, doc_key, title, authors, year, venue, doi, arxiv_id, bibtex, now_iso()],
        )?;
        load_group_row(&conn, group_id).map(|g| g.effective_workspace(state))
    };

    if let Some(ws) = ws_root {
        let bib_path = ws.join("survey").join("references.bib");
        let _ = std::fs::create_dir_all(ws.join("survey"));
        let existing = std::fs::read_to_string(&bib_path).unwrap_or_default();
        if !existing.contains(&format!("{{{cite_key},")) {
            let next = if existing.trim().is_empty() {
                bibtex
            } else {
                format!("{}\n\n{}", existing.trim_end(), bibtex)
            };
            let _ = std::fs::write(&bib_path, next);
        }
    }
    Ok(format!("已登记核验引用 `{cite_key}`（{title}）并同步至 survey/references.bib"))
}

pub fn list_verified_citations(conn: &Connection, group_id: &str) -> Vec<Value> {
    let Ok(mut stmt) = conn.prepare(
        "SELECT id, group_id, cite_key, doc_key, title, authors, year, venue, doi, arxiv_id, bibtex, created_at
         FROM researchbot_verified_citations WHERE group_id = ?1 ORDER BY created_at ASC",
    ) else {
        return Vec::new();
    };
    stmt.query_map(params![group_id], |r| {
        Ok(json!({
            "id": r.get::<_, String>(0)?,
            "groupId": r.get::<_, String>(1)?,
            "citeKey": r.get::<_, String>(2)?,
            "docKey": r.get::<_, Option<String>>(3)?.unwrap_or_default(),
            "title": r.get::<_, Option<String>>(4)?.unwrap_or_default(),
            "authors": r.get::<_, Option<String>>(5)?.unwrap_or_default(),
            "year": r.get::<_, Option<i64>>(6)?.unwrap_or(0),
            "venue": r.get::<_, Option<String>>(7)?.unwrap_or_default(),
            "doi": r.get::<_, Option<String>>(8)?.unwrap_or_default(),
            "arxivId": r.get::<_, Option<String>>(9)?.unwrap_or_default(),
            "bibtex": r.get::<_, Option<String>>(10)?.unwrap_or_default(),
            "createdAt": r.get::<_, Option<String>>(11)?.unwrap_or_default(),
        }))
    })
    .ok()
    .map(|it| it.flatten().collect())
    .unwrap_or_default()
}

pub fn inspect_manuscript_bundle(state: &AppState, group_id: &str, selected_file: &str) -> anyhow::Result<Value> {
    let (g, citations, runs) = {
        let conn = state.db_lock()?;
        let g = load_group_row(&conn, group_id)
            .ok_or_else(|| anyhow::anyhow!("未找到科研课题群: {group_id}"))?;
        let cits = list_verified_citations(&conn, group_id);
        let runs = list_experiment_runs(&conn, group_id);
        (g, cits, runs)
    };
    let ws_root = g.effective_workspace(state);
    let ms_dir = ws_root.join("manuscript");
    let mut files = Vec::new();
    let mut latex_ready = false;

    if ms_dir.is_dir() {
        for entry in walkdir::WalkDir::new(&ms_dir).into_iter().flatten() {
            if !entry.file_type().is_file() {
                continue;
            }
            let Ok(rel) = entry.path().strip_prefix(&ms_dir) else { continue };
            let rel_slash = rel.to_string_lossy().replace('\\', "/");
            let name = entry.file_name().to_string_lossy().to_string();
            let ext = entry.path().extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
            let kind = match ext.as_str() {
                "md" => "markdown",
                "tex" => {
                    if name == "main.tex" {
                        latex_ready = true;
                    }
                    if rel_slash.starts_with("tables/") { "table" } else { "latex" }
                }
                "bib" => "bibtex",
                _ => "other",
            };
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            files.push(json!({
                "path": rel_slash,
                "name": name,
                "kind": kind,
                "sizeBytes": size,
                "updatedAt": now_iso(),
            }));
        }
    }

    files.sort_by(|a, b| {
        let prio = |p: &str| match p {
            "manuscript.md" => 0,
            "main.tex" => 1,
            "references.bib" => 2,
            _ => 3,
        };
        let pa = a["path"].as_str().unwrap_or("");
        let pb = b["path"].as_str().unwrap_or("");
        prio(pa).cmp(&prio(pb)).then_with(|| pa.cmp(pb))
    });

    let active_file = if !selected_file.trim().is_empty() {
        selected_file.trim().to_string()
    } else {
        files.first().and_then(|f| f["path"].as_str()).unwrap_or("").to_string()
    };
    let active_content = if !active_file.is_empty() {
        resolve_safe_in_dir(&ms_dir, &active_file)
            .ok()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .map(|s| s.chars().take(256_000).collect::<String>())
            .unwrap_or_default()
    } else {
        String::new()
    };

    let has_real_runs = runs.iter().any(|r| !exclude_reason_for_run(r).0);
    let title = g.pipeline_meta.get("topicTitle").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or(&g.name);
    let track = g.pipeline_meta.get("track").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or("track_b_protocol");

    Ok(json!({
        "groupId": group_id,
        "title": title,
        "track": track,
        "files": files,
        "activeFile": active_file,
        "activeContent": active_content,
        "citations": citations,
        "groundingPassed": g.pipeline_meta.get("groundingPassed").and_then(|v| v.as_bool()).unwrap_or(false),
        "groundingErrors": g.pipeline_meta.get("groundingErrors").cloned().unwrap_or_else(|| json!([])),
        "latexReady": latex_ready,
        "latexProjectId": g.pipeline_meta.get("latexProjectId").and_then(|v| v.as_str()).unwrap_or(""),
        "hasRealRuns": has_real_runs,
    }))
}

pub fn verify_manuscript_grounding(state: &AppState, group_id: &str) -> anyhow::Result<(bool, Vec<String>, Option<Value>)> {
    let (mut g, citations, runs) = {
        let conn = state.db_lock()?;
        let g = load_group_row(&conn, group_id)
            .ok_or_else(|| anyhow::anyhow!("未找到科研课题群: {group_id}"))?;
        let cits = list_verified_citations(&conn, group_id);
        let runs = list_experiment_runs(&conn, group_id);
        (g, cits, runs)
    };

    let ws_root = g.effective_workspace(state);
    let ms_dir = ws_root.join("manuscript");
    let mut allowed_keys = HashSet::new();
    for c in &citations {
        if let Some(k) = c["citeKey"].as_str() {
            if !k.trim().is_empty() {
                allowed_keys.insert(k.trim().to_string());
            }
        }
    }
    let bib_re = Regex::new(r"@[a-zA-Z]+\{([^,\s]+),").unwrap();
    if let Ok(bib_raw) = std::fs::read_to_string(ws_root.join("survey").join("references.bib")) {
        for cap in bib_re.captures_iter(&bib_raw) {
            allowed_keys.insert(cap[1].trim().to_string());
        }
    }

    let mut allowed_nums = HashSet::new();
    let mut has_valid_runs = false;
    for r in &runs {
        if !exclude_reason_for_run(r).0 {
            has_valid_runs = true;
            for &v in r.metrics.values() {
                allowed_nums.insert(format!("{v:.2}"));
                allowed_nums.insert(format!("{v:.3}"));
                allowed_nums.insert(format!("{v:.4}"));
                let trimmed = format!("{v:.4}").trim_end_matches('0').trim_end_matches('.').to_string();
                allowed_nums.insert(trimmed);
            }
        }
    }

    let tex_cite_re = Regex::new(r"\\cite[a-zA-Z]*\{([^}]+)\}").unwrap();
    let md_cite_re = Regex::new(r"\[@([A-Za-z0-9_:\-]+)\]").unwrap();
    let metric_re = Regex::new(r"(?i)\b(?:psnr|ssim|rmse|mae|dice|iou|f1|auc|accuracy|fid|lpips)\s*(?:=|is|of|:)\s*(\d+\.\d+)\b").unwrap();

    let mut issues = Vec::new();
    let mut found_files = 0usize;
    if ms_dir.is_dir() {
        for entry in walkdir::WalkDir::new(&ms_dir).into_iter().flatten() {
            if !entry.file_type().is_file() {
                continue;
            }
            let ext = entry.path().extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
            if ext != "md" && ext != "tex" {
                continue;
            }
            found_files += 1;
            let Ok(content) = std::fs::read_to_string(entry.path()) else { continue };
            let rel = entry.path().strip_prefix(&ms_dir).unwrap_or(entry.path()).to_string_lossy().replace('\\', "/");

            for cap in tex_cite_re.captures_iter(&content) {
                for key in cap[1].split(',') {
                    let k = key.trim();
                    if !k.is_empty() && !allowed_keys.contains(k) {
                        issues.push(format!("[幽灵引用拦截] {rel} 出现未登记引用 \\cite{{{k}}}"));
                    }
                }
            }
            for cap in md_cite_re.captures_iter(&content) {
                let k = cap[1].trim();
                if !k.is_empty() && !allowed_keys.contains(k) {
                    issues.push(format!("[幽灵引用拦截] {rel} 出现未登记引用 [@{k}]"));
                }
            }
            for cap in metric_re.captures_iter(&content) {
                let num = cap[1].trim();
                if !has_valid_runs {
                    issues.push(format!(
                        "[防假数字拦截] {rel} 在无真实实验记录（轨道 B）下出现具体指标值 {}，请替换为 [PENDING REAL RUN]",
                        &cap[0]
                    ));
                } else if !allowed_nums.contains(num) {
                    issues.push(format!(
                        "[数值对齐告警] {rel} 中的指标 {} 未在不可变实验账本 results_ledger.json 中找到实测值",
                        &cap[0]
                    ));
                }
            }
        }
    }

    if found_files == 0 {
        issues.push("manuscript/ 目录下尚未生成任何 .md 或 .tex 初稿文件".into());
    }
    let passed = issues.is_empty();
    if !g.pipeline_meta.is_object() {
        g.pipeline_meta = json!({});
    }
    g.pipeline_meta["groundingPassed"] = json!(passed);
    g.pipeline_meta["groundingCheckedAt"] = json!(now_iso());
    g.pipeline_meta["groundingErrors"] = json!(issues);
    g.pipeline_meta["verifiedCitations"] = json!(allowed_keys.len());
    if passed {
        g.pipeline_meta["manuscriptReady"] = json!(true);
    }
    if let Ok(conn) = state.db_lock() {
        let _ = save_group_pipeline_fields(&conn, &g);
    }
    state.publish_sse("roster", build_roster_snapshot(state));

    let widget = if passed {
        let bundle = inspect_manuscript_bundle(state, group_id, "").unwrap_or_else(|_| json!({}));
        Some(json!({
            "id": format!("ms_{}", &Uuid::new_v4().simple().to_string()[..10]),
            "kind": "manuscript_delivery",
            "title": format!("{} · 论文初稿交付包", g.pipeline_meta["topicTitle"].as_str().filter(|s| !s.is_empty()).unwrap_or(&g.name)),
            "prompt": format!("已通过引用白名单（{} 篇）与实验数值双闸门核验，可直接预览或一键导入 ReadX LaTeX Studio。", allowed_keys.len()),
            "rawJson": serde_json::to_string(&bundle).unwrap_or_else(|_| "{}".into()),
            "status": "done",
        }))
    } else {
        None
    };

    Ok((passed, issues, widget))
}

/// GET /v1/researchbot/groups/{id}/manuscript?file=
pub async fn group_manuscript_v2(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let selected = q.get("file").cloned().unwrap_or_default();
    let res = tokio::task::spawn_blocking(move || inspect_manuscript_bundle(&state, &id, &selected))
        .await
        .unwrap_or_else(|e| Err(anyhow::anyhow!("manuscript task failed: {e}")));
    match res {
        Ok(bundle) => Json(bundle).into_response(),
        Err(e) => api_err(StatusCode::NOT_FOUND, e.to_string()).into_response(),
    }
}

// ============================================================================
// 5. 科研流水线 8 阶段状态机 + 创新点提案 + 里程碑伴航闸门 + Widget 应答
// ============================================================================

pub fn normalize_goal_stage(raw: &str) -> &'static str {
    match raw.trim().to_lowercase().as_str() {
        "ideation" | "idea" | "ideas" | "hypothesis_ideation" => "ideation",
        "survey" | "survey_and_plan" | "plan" | "experiment_plan" => "survey_and_plan",
        "experiment_only" | "full" | "full_experiment" | "code" | "code_and_sanity" | "result_synthesis" => "experiment_only",
        _ => "manuscript_draft",
    }
}

pub fn goal_stage_label(stage: &str) -> &'static str {
    match normalize_goal_stage(stage) {
        "ideation" => "构思并筛选创新点（含查重与审稿预审）",
        "survey_and_plan" => "文献调研 + 创新点 + 实验方案",
        "experiment_only" => "跑通实验并汇总对比结果",
        _ => "全流程直到论文初稿",
    }
}

pub fn pipeline_stage_label(stage: &str) -> &'static str {
    match stage {
        "topic_scoping" => "确立选题",
        "literature_survey" => "文献深挖",
        "hypothesis_ideation" => "创新点构思与查重",
        "experiment_plan" => "实验与探针方案",
        "experiment_exec" => "代码实现与实测",
        "result_synthesis" => "实验结果汇总",
        "manuscript_draft" => "论文初稿与打磨",
        "completed" => "已完成",
        _ => "科研推进中",
    }
}

pub fn pipeline_stage_index(stage: &str) -> usize {
    PIPELINE_STAGE_ORDER.iter().position(|&s| s == stage).unwrap_or(0)
}

pub fn detect_goal_stage_intent(text: &str) -> (Option<&'static str>, bool) {
    let low = text.trim().to_lowercase();
    if low.is_empty() {
        return (None, false);
    }
    let want_gate = ["让我选", "我来选", "等我确认", "让我拍板", "先给我看", "给我几个选", "先帮我想几个"]
        .iter()
        .any(|s| low.contains(s));
    if ["先别写代码", "不要写代码", "不用写代码", "先别写论文", "不要写论文", "只要创新点", "只构思创新点"]
        .iter()
        .any(|s| low.contains(s))
    {
        if low.contains("实验方案") || low.contains("实验设计") {
            return (Some("survey_and_plan"), want_gate);
        }
        return (Some("ideation"), want_gate);
    }
    let has_ideation = ["想个创新点", "想几个创新点", "找创新点", "构思创新点", "想个 idea", "头脑风暴"]
        .iter()
        .any(|s| low.contains(s));
    let has_full = ["写初稿", "论文初稿", "写论文", "跑实验", "改代码", "三线表", "manuscript"]
        .iter()
        .any(|s| low.contains(s));
    if has_ideation && !has_full {
        if low.contains("实验方案") || low.contains("实验矩阵") {
            return (Some("survey_and_plan"), want_gate);
        }
        return (Some("ideation"), true);
    }
    (None, want_gate)
}

pub fn infer_repo_commands(repo_path: &StdPath) -> (String, String, bool) {
    if !repo_path.is_dir() {
        return (String::new(), String::new(), false);
    }
    let mut train = String::new();
    let mut eval = String::new();
    for cand in ["train.py", "scripts/train.py", "main.py"] {
        if repo_path.join(cand).is_file() {
            train = format!("python {cand}");
            break;
        }
    }
    for cand in ["eval.py", "evaluate.py", "test.py", "scripts/eval.py"] {
        if repo_path.join(cand).is_file() {
            eval = format!("python {cand}");
            break;
        }
    }
    let ok = !train.is_empty() || !eval.is_empty();
    (train, eval, ok)
}

pub fn insert_system_group_message(
    state: &AppState,
    group_id: &str,
    part_id: &str,
    sender_name: &str,
    content: &str,
    widgets: &[Value],
) -> Value {
    let msg_id = format!("sys_{}", &Uuid::new_v4().simple().to_string()[..14]);
    let ts = now_iso();
    let part = if part_id.is_empty() { "part_1" } else { part_id };
    let w_json = serde_json::to_string(widgets).unwrap_or_else(|_| "[]".into());
    let seq: i64 = state
        .db_lock()
        .ok()
        .and_then(|c| {
            c.query_row(
                "SELECT COALESCE(MAX(seq), 0) + 1 FROM researchbot_messages WHERE chat_kind='group' AND chat_id=?1",
                params![group_id],
                |r| r.get(0),
            )
            .ok()
        })
        .unwrap_or(1);
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "INSERT INTO researchbot_messages(id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name, recipient_id, work_id, reply_to_msg_id, thinking, content, tool_calls_json, widgets_json, attachments_json, reactions_json, usage_json, status, duration_ms, created_at)
             VALUES(?1,?2,'group',?3,?4,'system','system',?5,'','','','',?6,'[]',?7,'[]','[]','null','done',0,?8)",
            params![msg_id, seq, group_id, part, sender_name, content, w_json, ts],
        );
    }
    let msg = json!({
        "id": msg_id,
        "seq": seq,
        "chatKind": "group",
        "chatId": group_id,
        "partId": part,
        "senderKind": "system",
        "senderId": "system",
        "senderName": sender_name,
        "thinking": "",
        "content": content,
        "toolCalls": [],
        "widgets": widgets,
        "attachments": [],
        "reactions": [],
        "usage": null,
        "status": "done",
        "durationMs": 0,
        "createdAt": ts,
    });
    state.publish_sse("message", msg.clone());
    msg
}

pub fn configure_research_pipeline(state: &AppState, group_id: &str, cfg: &Value) -> anyhow::Result<(String, Value)> {
    let mut g = {
        let conn = state.db_lock()?;
        load_group_row(&conn, group_id).ok_or_else(|| anyhow::anyhow!("未找到科研课题群: {group_id}"))?
    };
    if !g.pipeline_meta.is_object() {
        g.pipeline_meta = json!({});
    }
    if let Some(t) = cfg.get("topicTitle").or_else(|| cfg.get("title")).and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
        g.pipeline_meta["topicTitle"] = json!(t.trim());
    }
    if let Some(rp) = cfg.get("repoPath").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
        g.repo_path = rp.trim().to_string();
    }
    if let Some(tc) = cfg.get("trainCmd").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
        g.train_cmd = tc.trim().to_string();
    }
    if let Some(ec) = cfg.get("evalCmd").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
        g.eval_cmd = ec.trim().to_string();
    }
    if let Some(ap) = cfg.get("autoPilot").and_then(|v| v.as_str()) {
        if ap == "full_auto" || ap == "milestone_gate" {
            g.auto_pilot = ap.to_string();
        }
    }
    if let Some(gs) = cfg.get("goalStage").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
        g.goal_stage = normalize_goal_stage(gs).to_string();
    }
    if let Some(pc) = cfg.get("probeCmd").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
        g.pipeline_meta["probeCmd"] = json!(pc.trim());
    }
    if let Some(arr) = cfg.get("frozenPaths").and_then(|v| v.as_array()) {
        let fp: Vec<String> = arr.iter().filter_map(|x| x.as_str().map(str::to_string)).collect();
        if !fp.is_empty() {
            g.frozen_paths = fp;
        }
    } else if g.frozen_paths.is_empty() {
        g.frozen_paths = DEFAULT_FROZEN_PATHS.iter().map(|s| s.to_string()).collect();
    }

    let mut inferred = false;
    if !g.repo_path.trim().is_empty() && g.train_cmd.trim().is_empty() && g.eval_cmd.trim().is_empty() {
        let (tc, ec, ok) = infer_repo_commands(StdPath::new(&g.repo_path));
        if ok {
            g.train_cmd = tc;
            g.eval_cmd = ec;
            inferred = true;
        }
    }
    let hw = probe_local_hardware();
    let hw_summary = hw["gpuModel"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(|gpu| format!("{} ({gpu})", hw["accelerator"].as_str().unwrap_or("cpu")))
        .unwrap_or_else(|| format!("cpu ({} cores)", hw["cpuCores"].as_u64().unwrap_or(4)));

    g.pipeline_meta["inferredCommands"] = json!(inferred);
    g.pipeline_meta["hardwareSummary"] = json!(hw_summary);
    g.pipeline_meta["track"] = json!(if g.repo_path.trim().is_empty() { "track_b_protocol" } else { "track_a_code" });
    if g.pipeline_stage.trim().is_empty() {
        g.pipeline_stage = "topic_scoping".into();
    }

    let ws_root = g.effective_workspace(state);
    for sub in ["plan", "survey", "results", "manuscript/sections", "manuscript/tables"] {
        let _ = std::fs::create_dir_all(ws_root.join(sub));
    }

    if let Ok(conn) = state.db_lock() {
        save_group_pipeline_fields(&conn, &g)?;
    }
    state.publish_sse("roster", build_roster_snapshot(state));

    let summary = format!(
        "课题配置已对齐（{} · 目标：{} · 算力：{}）。",
        if g.repo_path.trim().is_empty() { "轨道 B 预注册方案" } else { "轨道 A 真实代码实测" },
        goal_stage_label(&g.goal_stage),
        hw_summary
    );
    let card = json!({
        "id": format!("cfg_{}", &Uuid::new_v4().simple().to_string()[..10]),
        "kind": "config_receipt",
        "title": "课题配置与硬件环境已对齐",
        "prompt": summary,
        "rawJson": serde_json::to_string(&g.pipeline_meta).unwrap_or_else(|_| "{}".into()),
        "status": "done",
    });
    Ok((summary, card))
}

pub fn advance_pipeline_stage(
    state: Arc<AppState>,
    group_id: &str,
    next_stage: &str,
    summary_note: &str,
    force: bool,
) -> anyhow::Result<(String, Vec<Value>, bool)> {
    let mut g = {
        let conn = state.db_lock()?;
        load_group_row(&conn, group_id).ok_or_else(|| anyhow::anyhow!("未找到科研课题群: {group_id}"))?
    };
    if !g.pipeline_meta.is_object() {
        g.pipeline_meta = json!({});
    }
    let target = if !next_stage.trim().is_empty() {
        next_stage.trim().to_string()
    } else {
        let cur = pipeline_stage_index(&g.pipeline_stage);
        PIPELINE_STAGE_ORDER.get(cur + 1).copied().unwrap_or("completed").to_string()
    };

    let is_milestone = target == "literature_survey" || target == "experiment_exec";
    if !force && g.auto_pilot == "milestone_gate" && is_milestone {
        let desc = if summary_note.trim().is_empty() {
            "请确认本阶段成果并批准推进至下一阶段".to_string()
        } else {
            summary_note.trim().to_string()
        };
        g.pipeline_meta["pendingMilestone"] = json!(target);
        g.pipeline_meta["pendingMilestoneDesc"] = json!(desc);
        if let Ok(conn) = state.db_lock() {
            let _ = save_group_pipeline_fields(&conn, &g);
        }
        state.publish_sse("roster", build_roster_snapshot(&state));
        let card = json!({
            "id": format!("milestone_{}", &Uuid::new_v4().simple().to_string()[..10]),
            "kind": "milestone_gate",
            "title": format!("里程碑伴航确认 · 即将进入 {}", pipeline_stage_label(&target)),
            "prompt": desc,
            "rawJson": serde_json::to_string(&json!({
                "fromStage": g.pipeline_stage,
                "nextStage": target,
                "nextLabel": pipeline_stage_label(&target),
                "summary": desc,
            })).unwrap_or_else(|_| "{}".into()),
            "status": "pending",
            "options": [
                { "id": "confirm_advance", "label": "确认推进至下一阶段" },
                { "id": "revise", "label": "我想微调一下" }
            ],
        });
        insert_system_group_message(&state, &g.id, &g.current_part_id, "里程碑伴航", &desc, std::slice::from_ref(&card));
        return Ok((format!("已暂停等待确认进入「{}」。", pipeline_stage_label(&target)), vec![card], true));
    }

    g.pipeline_stage = target.clone();
    g.pipeline_meta["pendingMilestone"] = json!("");
    g.pipeline_meta["pendingMilestoneDesc"] = json!("");
    g.pipeline_meta["lastStageNote"] = json!(summary_note.trim());
    if target == "completed" {
        g.pipeline_meta["manuscriptReady"] = json!(true);
    }
    if let Ok(conn) = state.db_lock() {
        save_group_pipeline_fields(&conn, &g)?;
    }
    state.publish_sse("roster", build_roster_snapshot(&state));
    state.publish_sse("group.pipeline", json!({ "groupId": g.id, "stage": target, "autoPilot": g.auto_pilot }));

    let note_suffix = if summary_note.trim().is_empty() {
        String::new()
    } else {
        format!(" · {}", summary_note.trim())
    };
    insert_system_group_message(
        &state,
        &g.id,
        &g.current_part_id,
        "进度更新",
        &format!("进入「{}」{}", pipeline_stage_label(&target), note_suffix),
        &[],
    );

    if force && target != "completed" {
        let prompt = format!(
            "已确认进入「{}」阶段，请按科研流水线继续推进。{}",
            pipeline_stage_label(&target),
            summary_note.trim()
        );
        spawn_group_research_relay(state, g.id.clone(), g.current_part_id.clone(), prompt, None);
    }

    Ok((format!("已切到「{}」。", pipeline_stage_label(&target)), Vec::new(), false))
}

pub fn build_idea_pitch_card(g: &GroupRow) -> Value {
    let candidates = g.pipeline_meta.get("candidateIdeas").cloned().unwrap_or_else(|| json!([]));
    let selected = g.pipeline_meta.get("selectedIdeaId").and_then(|v| v.as_str()).unwrap_or("");
    let opts: Vec<Value> = candidates
        .as_array()
        .into_iter()
        .flatten()
        .map(|c| {
            let cid = c["id"].as_str().unwrap_or("idea-1");
            let title = c["title"].as_str().unwrap_or(cid);
            json!({ "id": format!("select:{cid}:"), "label": format!("选定：{title}") })
        })
        .collect();
    json!({
        "id": format!("idea_pitch_{}", &Uuid::new_v4().simple().to_string()[..10]),
        "kind": "idea_pitch",
        "title": "候选创新点评审提案卡",
        "prompt": "请选择一个核心创新点作为本次科研课题的主攻方向：",
        "options": opts,
        "rawJson": serde_json::to_string(&json!({
            "groupId": g.id,
            "selectedIdeaId": selected,
            "candidates": candidates,
        })).unwrap_or_else(|_| "{}".into()),
        "status": if selected.is_empty() { "pending" } else { "answered" },
    })
}

pub fn submit_innovation_ideas(state: &AppState, group_id: &str, ideas_val: &Value) -> anyhow::Result<(String, Value)> {
    let mut g = {
        let conn = state.db_lock()?;
        load_group_row(&conn, group_id).ok_or_else(|| anyhow::anyhow!("未找到科研课题群: {group_id}"))?
    };
    if !g.pipeline_meta.is_object() {
        g.pipeline_meta = json!({});
    }
    let incoming = ideas_val.get("ideas").or_else(|| ideas_val.get("candidates")).and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let mut existing = g.pipeline_meta.get("candidateIdeas").and_then(|v| v.as_array()).cloned().unwrap_or_default();

    for (idx, item) in incoming.into_iter().enumerate() {
        let cid = item.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(str::to_string)
            .unwrap_or_else(|| format!("idea-{}", idx + 1));
        if let Some(pos) = existing.iter().position(|e| e["id"].as_str() == Some(cid.as_str())) {
            if let (Some(dst), Some(src)) = (existing[pos].as_object_mut(), item.as_object()) {
                for (k, v) in src {
                    dst.insert(k.clone(), v.clone());
                }
            }
        } else {
            let mut obj = item.clone();
            if let Some(m) = obj.as_object_mut() {
                m.entry("id".to_string()).or_insert_with(|| json!(cid));
            }
            existing.push(obj);
        }
    }
    g.pipeline_meta["candidateIdeas"] = json!(existing);
    if let Ok(conn) = state.db_lock() {
        save_group_pipeline_fields(&conn, &g)?;
    }
    // 同步落盘 plan/innovation_candidates.md
    let ws = g.effective_workspace(state);
    let _ = std::fs::create_dir_all(ws.join("plan"));
    let mut md = String::from("# 候选创新点清单\n\n");
    for c in &existing {
        let id = c["id"].as_str().unwrap_or("");
        let title = c["title"].as_str().unwrap_or("未命名创新点");
        let mech = c.get("coreMechanism").or_else(|| c.get("summary")).and_then(|v| v.as_str()).unwrap_or("");
        let score = c.get("score").or_else(|| c.get("totalScore")).and_then(|v| v.as_f64()).unwrap_or(0.0);
        md.push_str(&format!("## [{id}] {title}（评分：{score:.1}）\n{mech}\n\n"));
    }
    let _ = std::fs::write(ws.join("plan").join("innovation_candidates.md"), md);
    state.publish_sse("roster", build_roster_snapshot(state));
    let card = build_idea_pitch_card(&g);
    Ok((format!("已登记/更新 {} 个候选创新点并同步至 plan/innovation_candidates.md", existing.len()), card))
}

pub fn select_innovation_idea(
    state: Arc<AppState>,
    group_id: &str,
    idea_id: &str,
    next_goal_stage: &str,
    note: &str,
    dispatch_next: bool,
) -> anyhow::Result<String> {
    let mut g = {
        let conn = state.db_lock()?;
        load_group_row(&conn, group_id).ok_or_else(|| anyhow::anyhow!("未找到科研课题群: {group_id}"))?
    };
    if !g.pipeline_meta.is_object() {
        g.pipeline_meta = json!({});
    }
    let candidates = g.pipeline_meta.get("candidateIdeas").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let chosen = candidates
        .iter()
        .find(|c| c["id"].as_str().is_some_and(|s| s.eq_ignore_ascii_case(idea_id.trim())))
        .or_else(|| candidates.first())
        .cloned();
    let (sel_id, sel_title, sel_desc) = match chosen {
        Some(c) => (
            c["id"].as_str().unwrap_or(idea_id).to_string(),
            c["title"].as_str().unwrap_or(idea_id).to_string(),
            c.get("coreMechanism").or_else(|| c.get("summary")).and_then(|v| v.as_str()).unwrap_or("").to_string(),
        ),
        None => (idea_id.to_string(), idea_id.to_string(), note.to_string()),
    };

    g.pipeline_meta["selectedIdeaId"] = json!(sel_id);
    g.pipeline_meta["selectedIdeaTitle"] = json!(sel_title);
    g.pipeline_meta["ideationPhase"] = json!("selected");
    if !next_goal_stage.trim().is_empty() {
        g.goal_stage = normalize_goal_stage(next_goal_stage).to_string();
    }
    g.pipeline_stage = "experiment_plan".into();
    if let Ok(conn) = state.db_lock() {
        save_group_pipeline_fields(&conn, &g)?;
    }

    let ws = g.effective_workspace(&state);
    let _ = std::fs::create_dir_all(ws.join("plan"));
    let _ = std::fs::write(
        ws.join("plan").join("selected_idea.md"),
        format!("# 已拍板主攻创新点：{sel_title}\n\n- ID: `{sel_id}`\n- 核心机制：{sel_desc}\n- 备注：{note}\n"),
    );
    state.publish_sse("roster", build_roster_snapshot(&state));
    let summary = format!("已拍板创新点「{sel_title}」（{sel_id}），进入实验方案白皮书阶段。");
    insert_system_group_message(&state, &g.id, &g.current_part_id, "创新点已拍板", &summary, &[]);

    if dispatch_next {
        let prompt = format!("用户已拍板创新点「{sel_title}」（详见 plan/selected_idea.md），请 @Architect 立即撰写完整的实验方案白皮书 plan/experiment_plan.md。{note}");
        spawn_group_research_relay(state, g.id.clone(), g.current_part_id.clone(), prompt, Some("architect".into()));
    }
    Ok(summary)
}

/// POST /v1/researchbot/groups/{id}/pipeline — 全量对齐 Go 9 种科研流水线动作
pub async fn group_pipeline_v2(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let action = body.get("action").and_then(|v| v.as_str()).unwrap_or("");
    match action {
        "set_autopilot" => {
            let ap = body.get("autoPilot").and_then(|v| v.as_str()).unwrap_or("full_auto");
            if ap != "full_auto" && ap != "milestone_gate" {
                return api_err(StatusCode::BAD_REQUEST, "autoPilot 必须为 full_auto 或 milestone_gate").into_response();
            }
            if let Ok(conn) = state.db_lock() {
                let _ = conn.execute(
                    "UPDATE researchbot_groups SET auto_pilot = ?1, updated_at = ?2 WHERE id = ?3",
                    params![ap, now_iso(), id],
                );
            }
            let snap = build_roster_snapshot(&state);
            state.publish_sse("roster", snap.clone());
            Json(json!({ "ok": true, "autoPilot": ap, "snapshot": snap })).into_response()
        }
        "confirm_milestone" | "advance_stage" => {
            let force = action == "confirm_milestone";
            let stage = body.get("stage").or_else(|| body.get("pipelineStage")).and_then(|v| v.as_str()).unwrap_or("");
            let summary = body.get("summary").and_then(|v| v.as_str()).unwrap_or("");
            match advance_pipeline_stage(state.clone(), &id, stage, summary, force) {
                Ok((msg, widgets, paused)) => Json(json!({
                    "ok": true,
                    "message": msg,
                    "widgets": widgets,
                    "paused": paused,
                    "snapshot": build_roster_snapshot(&state),
                }))
                .into_response(),
                Err(e) => api_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
            }
        }
        "configure" => {
            let cfg = body.get("config").unwrap_or(&body);
            match configure_research_pipeline(&state, &id, cfg) {
                Ok((msg, card)) => Json(json!({
                    "ok": true,
                    "message": msg,
                    "card": card,
                    "snapshot": build_roster_snapshot(&state),
                }))
                .into_response(),
                Err(e) => api_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
            }
        }
        "post_intake_form" => {
            let card = json!({
                "id": format!("research_intake_{}", &Uuid::new_v4().simple().to_string()[..8]),
                "kind": "question",
                "viewType": "form",
                "title": "科研课题启动配置表",
                "prompt": "填写课题目标、本地代码仓路径（可选）及阶段边界，提交后将自动对齐硬件并拉起多智能体科研流水线。",
                "options": [
                    { "id": "ideation", "label": "仅构思并筛选创新点" },
                    { "id": "survey_and_plan", "label": "文献调研 + 实验方案" },
                    { "id": "experiment_only", "label": "代码实现 + 实测对比" },
                    { "id": "manuscript_draft", "label": "全流程直到论文初稿" }
                ],
                "status": "pending",
            });
            let part_id = crate::routes::researchbot::resolve_chat_part_id(&state, "group", &id, None);
            let msg = insert_system_group_message(&state, &id, &part_id, "课题立项", "请确认本次科研课题范围与配置：", &[card]);
            Json(json!({ "ok": true, "message": msg })).into_response()
        }
        "verify_grounding" => match verify_manuscript_grounding(&state, &id) {
            Ok((passed, issues, widget)) => Json(json!({
                "passed": passed,
                "issues": issues,
                "widget": widget,
                "snapshot": build_roster_snapshot(&state),
            }))
            .into_response(),
            Err(e) => api_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
        },
        "aggregate" => match aggregate_experiment_results(&state, &id) {
            Ok((agg, widget)) => Json(json!({ "aggregation": agg, "widget": widget })).into_response(),
            Err(e) => api_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
        },
        "select_idea" => {
            let idea_id = body.get("ideaId").and_then(|v| v.as_str()).unwrap_or("");
            let next_goal = body.get("nextGoalStage").and_then(|v| v.as_str()).unwrap_or("");
            let note = body.get("note").and_then(|v| v.as_str()).unwrap_or("");
            match select_innovation_idea(state.clone(), &id, idea_id, next_goal, note, true) {
                Ok(msg) => Json(json!({ "ok": true, "message": msg, "snapshot": build_roster_snapshot(&state) })).into_response(),
                Err(e) => api_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
            }
        }
        "save_idea_to_canvas" => {
            let idea = body.get("idea").cloned().unwrap_or_else(|| json!({}));
            let idea_id = body.get("ideaId").and_then(|v| v.as_str()).unwrap_or("");
            let title = idea.get("title").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or(idea_id);
            let content = idea.get("content").or_else(|| idea.get("summary")).and_then(|v| v.as_str()).unwrap_or("");
            let new_id = format!("idea_{}", &Uuid::new_v4().simple().to_string()[..12]);
            let now = now_iso();
            if let Ok(conn) = state.db_lock() {
                let _ = conn.execute(
                    "INSERT OR IGNORE INTO ideas(id, title, content, tags_json, created_at, updated_at) VALUES(?1,?2,?3,'[\"ReadX Lab\"]',?4,?4)",
                    params![new_id, title, content, now],
                );
            }
            Json(json!({ "saved": { "id": new_id, "title": title, "content": content } })).into_response()
        }
        "" => {
            // 兼容旧版直接传 { stage, autoPilot }
            let stage = body.get("stage").or_else(|| body.get("pipelineStage")).and_then(|v| v.as_str()).unwrap_or("literature_survey");
            let ap = body.get("autoPilot").and_then(|v| v.as_str()).unwrap_or("full_auto");
            if let Ok(conn) = state.db_lock() {
                let _ = conn.execute(
                    "UPDATE researchbot_groups SET pipeline_stage = ?1, auto_pilot = ?2, updated_at = ?3 WHERE id = ?4",
                    params![stage, ap, now_iso(), id],
                );
            }
            let snap = build_roster_snapshot(&state);
            state.publish_sse("group.pipeline", json!({ "groupId": id, "stage": stage, "autoPilot": ap }));
            Json(json!({ "ok": true, "stage": stage, "snapshot": snap })).into_response()
        }
        other => api_err(StatusCode::BAD_REQUEST, format!("不支持的流水线操作: {other}")).into_response(),
    }
}

/// POST /v1/researchbot/messages/{id}/widgets/{widgetId} — 真实处理卡片交互（提案选择/里程碑确认/密钥/立项表单）
pub async fn answer_widget(
    State(state): State<Arc<AppState>>,
    Path((msg_id, widget_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let answer = body.get("answer").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let row = state.db_lock().ok().and_then(|conn| {
        conn.query_row(
            "SELECT chat_kind, chat_id, part_id, widgets_json FROM researchbot_messages WHERE id = ?1",
            params![msg_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?)),
        )
        .optional()
        .ok()
        .flatten()
    });
    let Some((chat_kind, chat_id, part_id, widgets_raw)) = row else {
        return api_err(StatusCode::NOT_FOUND, "未找到对应消息").into_response();
    };
    let mut widgets: Vec<Value> = serde_json::from_str(&widgets_raw).unwrap_or_default();
    let Some(w_idx) = widgets.iter().position(|w| w["id"].as_str() == Some(widget_id.as_str())) else {
        return api_err(StatusCode::NOT_FOUND, "未找到对应交互卡片").into_response();
    };

    let w_kind = widgets[w_idx]["kind"].as_str().unwrap_or("").to_string();
    let w_raw = widgets[w_idx]["rawJson"].as_str().unwrap_or("{}").to_string();
    widgets[w_idx]["status"] = json!("answered");
    widgets[w_idx]["answer"] = json!(answer);
    widgets[w_idx]["answeredAt"] = json!(now_iso());

    if w_kind == "secret" {
        if let Some(name) = widgets[w_idx]["secretName"].as_str().filter(|s| !s.is_empty()) {
            let delivery = widgets[w_idx]["delivery"].as_str().unwrap_or("env");
            let masked = if answer.len() <= 6 { "••••••".into() } else { format!("{}•••{}", &answer[..3], &answer[answer.len()-2..]) };
            if let Ok(conn) = state.db_lock() {
                let _ = conn.execute(
                    "INSERT INTO researchbot_secrets(name, value_enc, masked, delivery, created_at, updated_at)
                     VALUES(?1,?2,?3,?4,?5,?5)
                     ON CONFLICT(name) DO UPDATE SET value_enc=excluded.value_enc, masked=excluded.masked, updated_at=excluded.updated_at",
                    params![name, answer, masked, delivery, now_iso()],
                );
            }
            widgets[w_idx]["answer"] = json!(format!("已安全保存密钥 ${name}"));
        }
    } else if chat_kind == "group" && w_kind == "idea_pitch" {
        let mut sel_id = answer.clone();
        let mut next_goal = String::new();
        let mut note = String::new();
        if answer.starts_with('{') {
            if let Ok(v) = serde_json::from_str::<Value>(&answer) {
                sel_id = v["ideaId"].as_str().unwrap_or("").to_string();
                next_goal = v["nextGoalStage"].as_str().unwrap_or("").to_string();
                note = v["note"].as_str().unwrap_or("").to_string();
            }
        } else if let Some(rest) = answer.strip_prefix("select:") {
            let mut parts = rest.splitn(2, ':');
            sel_id = parts.next().unwrap_or("").trim().to_string();
            next_goal = parts.next().unwrap_or("").trim().to_string();
        }
        if !sel_id.is_empty() {
            if let Ok(summary) = select_innovation_idea(state.clone(), &chat_id, &sel_id, &next_goal, &note, true) {
                widgets[w_idx]["answer"] = json!(summary);
            }
        }
    } else if chat_kind == "group" && w_kind == "milestone_gate" {
        if answer.contains("确认") || answer.eq_ignore_ascii_case("confirm_advance") {
            let meta: Value = serde_json::from_str(&w_raw).unwrap_or_else(|_| json!({}));
            let next_stage = meta["nextStage"].as_str().unwrap_or("");
            let summary = meta["summary"].as_str().unwrap_or("");
            widgets[w_idx]["answer"] = json!(format!("已确认，推进至 {}", pipeline_stage_label(next_stage)));
            let _ = advance_pipeline_stage(state.clone(), &chat_id, next_stage, summary, true);
        }
    } else if chat_kind == "group" && (widget_id.starts_with("research_intake") || widgets[w_idx]["viewType"] == "form") {
        if let Ok(cfg) = serde_json::from_str::<Value>(&answer) {
            let _ = configure_research_pipeline(&state, &chat_id, &cfg);
        } else {
            let _ = configure_research_pipeline(&state, &chat_id, &json!({ "goalStage": answer }));
        }
        spawn_group_research_relay(state.clone(), chat_id.clone(), part_id.clone(), format!("课题配置已提交（{answer}），请 @Chief 启动科研流水线。"), Some("chief".into()));
    }

    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "UPDATE researchbot_messages SET widgets_json = ?1 WHERE id = ?2",
            params![serde_json::to_string(&widgets).unwrap_or_else(|_| "[]".into()), msg_id],
        );
    }
    state.publish_sse("roster", build_roster_snapshot(&state));
    Json(json!({ "ok": true, "widgets": widgets })).into_response()
}

// ============================================================================
// 6. 协同调度存储（works / calls / waits + BFS 死锁环检测 + 3 步停滞自动暂停）
// ============================================================================

/// BFS 环路检测：检查 caller -> callee 委派是否会与现有 open calls 形成等待死锁环。
pub fn detect_wait_cycle_in_edges(edges: &[(String, String)], caller: &str, callee: &str) -> bool {
    if caller.is_empty() || callee.is_empty() {
        return false;
    }
    if caller == callee {
        return true;
    }
    let mut adj: HashMap<&str, Vec<&str>> = HashMap::new();
    for (u, v) in edges {
        adj.entry(u.as_str()).or_default().push(v.as_str());
    }
    let mut visited = HashSet::new();
    let mut queue = VecDeque::new();
    visited.insert(callee);
    queue.push_back(callee);
    while let Some(cur) = queue.pop_front() {
        if let Some(neighbors) = adj.get(cur) {
            for &nxt in neighbors {
                if nxt == caller {
                    return true;
                }
                if visited.insert(nxt) {
                    queue.push_back(nxt);
                }
            }
        }
    }
    false
}

pub fn detect_wait_cycle(conn: &Connection, caller_bot_id: &str, callee_bot_id: &str) -> bool {
    let edges: Vec<(String, String)> = conn
        .prepare("SELECT caller_bot_id, callee_bot_id FROM researchbot_calls WHERE status IN ('open', 'waiting_answer')")
        .ok()
        .and_then(|mut s| {
            s.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .ok()
                .map(|rows| rows.flatten().collect())
        })
        .unwrap_or_default();
    detect_wait_cycle_in_edges(&edges, caller_bot_id, callee_bot_id)
}

fn next_work_ref(conn: &Connection) -> String {
    let cnt: i64 = conn
        .query_row("SELECT COUNT(1) FROM researchbot_works", [], |r| r.get(0))
        .unwrap_or(0);
    format!("W{}", cnt + 1)
}

pub fn create_work_record(
    conn: &Connection,
    bot_id: &str,
    room_id: &str,
    kind: &str,
    deliver_to: &str,
    goal: &str,
) -> anyhow::Result<(String, String)> {
    let work_id = format!("wrk_{}", &Uuid::new_v4().simple().to_string()[..12]);
    let work_ref = next_work_ref(conn);
    let now = now_iso();
    let deliver = if deliver_to == "user" { "user" } else { "caller" };
    conn.execute(
        "INSERT INTO researchbot_works (
            work_id, work_ref, bot_id, room_id, parent_work_id, caller_bot_id, kind, deliver_to, goal, status, created_at, updated_at
         ) VALUES (?1,?2,?3,?4,'','',?5,?6,?7,'working',?8,?8)",
        params![work_id, work_ref, bot_id, room_id, kind, deliver, goal.trim(), now],
    )?;
    Ok((work_id, work_ref))
}

pub fn create_delegated_work_record(
    conn: &Connection,
    parent_work_id: &str,
    caller_bot_id: &str,
    callee_bot_id: &str,
    room_id: &str,
    goal: &str,
) -> anyhow::Result<(String, String, String)> {
    if detect_wait_cycle(conn, caller_bot_id, callee_bot_id) {
        return Err(anyhow::anyhow!(
            "检测到委派等待死锁环：{caller_bot_id} 不能再委派给正在等待你的 {callee_bot_id}"
        ));
    }
    let child_work_id = format!("wrk_{}", &Uuid::new_v4().simple().to_string()[..12]);
    let child_ref = next_work_ref(conn);
    let call_id = format!("call_{}", &Uuid::new_v4().simple().to_string()[..12]);
    let wait_id = format!("wait_{}", &Uuid::new_v4().simple().to_string()[..12]);
    let now = now_iso();

    conn.execute(
        "INSERT INTO researchbot_works (
            work_id, work_ref, bot_id, room_id, parent_work_id, caller_bot_id, kind, deliver_to, goal, status, created_at, updated_at
         ) VALUES (?1,?2,?3,?4,?5,?6,'delegated','caller',?7,'working',?8,?8)",
        params![child_work_id, child_ref, callee_bot_id, room_id, parent_work_id, caller_bot_id, goal.trim(), now],
    )?;
    conn.execute(
        "INSERT INTO researchbot_calls (
            call_id, parent_work_id, child_work_id, caller_bot_id, callee_bot_id, room_id, goal, status, created_at, updated_at
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,'open',?8,?8)",
        params![call_id, parent_work_id, child_work_id, caller_bot_id, callee_bot_id, room_id, goal.trim(), now],
    )?;
    if !parent_work_id.is_empty() {
        conn.execute(
            "INSERT INTO researchbot_waits (wait_id, work_id, blocker_kind, blocker_id, bot_id, room_id, reason, status, created_at)
             VALUES (?1,?2,'call',?3,?4,?5,?6,'open',?7)",
            params![wait_id, parent_work_id, call_id, caller_bot_id, room_id, format!("等待 {callee_bot_id} 完成 #{child_ref}"), now],
        )?;
    }
    Ok((child_work_id, child_ref, call_id))
}

pub fn settle_work_record(
    conn: &Connection,
    work_id: &str,
    status: &str,
    summary: &str,
    err_msg: &str,
) -> (String, i64) {
    let clean = match status {
        "done" | "failed" | "stopped" => status,
        _ => "done",
    };
    let now = now_iso();
    let _ = conn.execute(
        "UPDATE researchbot_works SET status=?1, result_summary=?2, error_message=?3, updated_at=?4, finished_at=?4 WHERE work_id=?5",
        params![clean, summary, err_msg, now, work_id],
    );
    let call_row: Option<(String, String)> = conn
        .query_row(
            "SELECT call_id, parent_work_id FROM researchbot_calls WHERE child_work_id=?1 AND status IN ('open','waiting_answer') LIMIT 1",
            params![work_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .ok()
        .flatten();
    let mut parent_id = String::new();
    let mut remaining = 0i64;
    if let Some((cid, pid)) = call_row {
        let res_txt = if !summary.is_empty() { summary } else { err_msg };
        let _ = conn.execute(
            "UPDATE researchbot_calls SET status=?1, result_summary=?2, updated_at=?3, settled_at=?3 WHERE call_id=?4",
            params![clean, res_txt, now, cid],
        );
        let _ = conn.execute(
            "UPDATE researchbot_waits SET status='resolved', resolved_at=?1 WHERE blocker_kind='call' AND blocker_id=?2 AND status='open'",
            params![now, cid],
        );
        parent_id = pid;
        remaining = conn
            .query_row(
                "SELECT COUNT(1) FROM researchbot_calls WHERE parent_work_id=?1 AND status IN ('open','waiting_answer')",
                params![parent_id],
                |r| r.get(0),
            )
            .unwrap_or(0);
    }
    let _ = conn.execute(
        "UPDATE researchbot_waits SET status='resolved', resolved_at=?1 WHERE work_id=?2 AND status='open'",
        params![now, work_id],
    );
    (parent_id, remaining)
}

/// 连续 3 步无新进展（相同 tool+args 签名）时自动暂停任务防死循环烧 Token。
pub fn record_work_progress(conn: &Connection, work_id: &str, key: &str) -> bool {
    let row: Option<(String, i64)> = conn
        .query_row(
            "SELECT COALESCE(stagnation_key, ''), COALESCE(stagnation_count, 0) FROM researchbot_works WHERE work_id = ?1",
            params![work_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .ok()
        .flatten();
    let Some((prev_key, prev_cnt)) = row else {
        return false;
    };
    let (next_key, next_cnt) = if !key.is_empty() && key == prev_key {
        (prev_key, prev_cnt + 1)
    } else {
        (key.to_string(), 1)
    };
    let now = now_iso();
    if next_cnt >= 3 {
        let reason = format!("检测到连续 3 步无新进展（{next_key}），已自动暂停等待用户决策");
        let _ = conn.execute(
            "UPDATE researchbot_works SET stagnation_key=?1, stagnation_count=?2, status='paused', pause_reason=?3, updated_at=?4 WHERE work_id=?5",
            params![next_key, next_cnt, reason, now, work_id],
        );
        return true;
    }
    let _ = conn.execute(
        "UPDATE researchbot_works SET stagnation_key=?1, stagnation_count=?2, updated_at=?3 WHERE work_id=?4",
        params![next_key, next_cnt, now, work_id],
    );
    false
}

/// POST /v1/researchbot/works — 创建并实际异步派发后台智能体任务（严格校验课题群参群成员权限）
pub async fn works_create_v2(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let bot_id = body.get("botId").and_then(|v| v.as_str()).unwrap_or("chief").to_string();
    let room_id = body.get("roomId").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let goal = body.get("goal").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let deliver_to = body.get("deliverTo").and_then(|v| v.as_str()).unwrap_or("user").to_string();
    if goal.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "任务目标不能为空").into_response();
    }
    if !room_id.is_empty() {
        if let Some(g) = state.db_lock().ok().and_then(|c| load_group_row(&c, &room_id)) {
            if !g.members.is_empty() && !g.members.iter().any(|m| m.eq_ignore_ascii_case(&bot_id)) {
                return api_err(
                    StatusCode::FORBIDDEN,
                    format!("智能体 `{bot_id}` 未加入当前课题群（本群成员：{}），无权派发任务", g.members.join(", ")),
                )
                .into_response();
            }
        }
    }
    let Ok((work_id, work_ref)) = state
        .db_lock()
        .and_then(|c| create_work_record(&c, &bot_id, &room_id, "manual", &deliver_to, &goal))
    else {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, "创建任务失败").into_response();
    };
    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap.clone());

    // 异步执行目标智能体回合，完成后自动 settle work + 推送结果消息
    let st_bg = state.clone();
    let wid_bg = work_id.clone();
    let bid_bg = bot_id.clone();
    let rid_bg = room_id.clone();
    let goal_bg = goal.clone();
    tokio::spawn(async move {
        let bots = load_bots(&st_bg);
        let bot = bots.iter().find(|b| b["id"].as_str() == Some(bid_bg.as_str())).or_else(|| bots.first());
        let bot_name = bot.and_then(|b| b["name"].as_str()).unwrap_or("Agent").to_string();
        let instr = bot.and_then(|b| b["instructions"].as_str()).unwrap_or("你是 ReadX Lab 科研智能体。").to_string();
        let cfg = crate::routes::researchbot::resolve_bot_ai_config_for(&st_bg, Some(&bid_bg));
        let (wd, frozen, cnode) = if !rid_bg.is_empty() {
            st_bg.db_lock().ok().and_then(|c| load_group_row(&c, &rid_bg))
                .map(|g| (g.effective_workspace(&st_bg), g.frozen_paths, if g.compute_node_id == "local" { None } else { Some(g.compute_node_id) }))
                .unwrap_or_else(|| (st_bg.cfg.data_root.clone(), vec![], None))
        } else {
            (st_bg.cfg.data_root.clone(), vec![], None)
        };
        let chat_kind = if rid_bg.is_empty() { "bot" } else { "group" }.to_string();
        let chat_id = if rid_bg.is_empty() { bid_bg.clone() } else { rid_bg.clone() };
        let part_id = crate::routes::researchbot::resolve_chat_part_id(&st_bg, &chat_kind, &chat_id, None);
        let (content, _thinking, _traces, _) = crate::routes::researchbot_ext::run_autonomous_bot_turn_with_work(
            st_bg.clone(),
            cfg,
            bid_bg.clone(),
            bot_name.clone(),
            instr,
            chat_kind.clone(),
            chat_id.clone(),
            part_id.clone(),
            goal_bg,
            wd,
            frozen,
            cnode,
            Some(wid_bg.clone()),
        )
        .await;
        let failed = content.starts_with("模型调用失败：");
        if let Ok(conn) = st_bg.db_lock() {
            settle_work_record(
                &conn,
                &wid_bg,
                if failed { "failed" } else { "done" },
                &content.chars().take(240).collect::<String>(),
                if failed { &content } else { "" },
            );
        }
        if !rid_bg.is_empty() {
            insert_system_group_message(&st_bg, &rid_bg, &part_id, &bot_name, &content, &[]);
        }
        st_bg.publish_sse("roster", build_roster_snapshot(&st_bg));
    });

    Json(json!({
        "work": {
            "workId": work_id,
            "workRef": work_ref,
            "botId": bot_id,
            "roomId": room_id,
            "goal": goal,
            "status": "working",
            "createdAt": now_iso(),
        },
        "snapshot": snap,
    }))
    .into_response()
}

/// POST /v1/researchbot/works/{workId}/action — resume / cancel / drop_wait
pub async fn works_action_v2(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let action = body.get("action").and_then(|v| v.as_str()).unwrap_or("");
    let now = now_iso();
    if let Ok(conn) = state.db_lock() {
        match action {
            "resume" => {
                let _ = conn.execute(
                    "UPDATE researchbot_works SET status='working', stagnation_count=0, pause_reason='', updated_at=?1 WHERE work_id=?2",
                    params![now, work_id],
                );
            }
            "cancel" | "stop" => {
                settle_work_record(&conn, &work_id, "stopped", "", "用户手动取消");
            }
            "drop_wait" => {
                let wid = body.get("waitId").and_then(|v| v.as_str()).unwrap_or("");
                let _ = conn.execute(
                    "UPDATE researchbot_waits SET status='dropped', resolved_at=?1 WHERE wait_id=?2",
                    params![now, wid],
                );
            }
            _ => {}
        }
    }
    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap.clone());
    Json(snap).into_response()
}

// ============================================================================
// 7. 单棒多智能体动态接力状态机（按需编组自适应 + 评审最多打回 2 次防死循环）
// ============================================================================

pub fn canonical_research_role(bot_id: &str, bot_name: &str, is_main: bool) -> &'static str {
    let s = format!("{} {}", bot_id, bot_name).to_lowercase();
    if s.contains("scout") || s.contains("文献") || s.contains("侦察") {
        "scout"
    } else if s.contains("architect") || s.contains("架构") || s.contains("方案") {
        "architect"
    } else if s.contains("engineer") || s.contains("工程") || s.contains("coder") {
        "engineer"
    } else if s.contains("runner") || s.contains("实验") || s.contains("评测") {
        "runner"
    } else if s.contains("critic") || s.contains("审稿") || s.contains("毒舌") || s.contains("评委") {
        "critic"
    } else if s.contains("writer") || s.contains("撰稿") || s.contains("论文") {
        "writer"
    } else if is_main || s.contains("chief") || s.contains("总管") {
        "chief"
    } else {
        "chief"
    }
}

pub fn is_critic_approved(reply: &str) -> bool {
    let up = reply.to_uppercase();
    if up.contains("[REVISE]") || up.contains("[REVISE_PLAN]") {
        return false;
    }
    if up.contains("[APPROVE]") {
        return true;
    }
    if ["退回修改", "需要修改", "请重写", "不通过", "暂不通过", "打回修改"].iter().any(|s| reply.contains(s)) {
        return false;
    }
    ["评审通过", "审查通过", "审稿通过", "可以交付", "同意接收", "可以定稿", "方案通过"].iter().any(|s| reply.contains(s))
}

pub fn is_critic_plan_rejected(reply: &str) -> bool {
    let up = reply.to_uppercase();
    if up.contains("[APPROVE]") {
        return false;
    }
    up.contains("[REVISE_PLAN]")
        || up.contains("[REVISE]")
        || ["退回修改", "打回修改", "方案不通过", "暂不通过", "需要修改方案", "请重写方案"]
            .iter()
            .any(|s| reply.contains(s))
}

pub fn is_critic_rethink_ideas(reply: &str) -> bool {
    let up = reply.to_uppercase();
    if up.contains("[IDEA_READY]") || up.contains("[APPROVE]") {
        return false;
    }
    up.contains("[RETHINK_IDEAS]")
        || ["全部撞车", "全军覆没", "三个方案都不行", "重新构思", "全部淘汰"].iter().any(|s| reply.contains(s))
}

pub fn is_critic_fix_bug(reply: &str) -> bool {
    reply.to_uppercase().contains("[FIX_BUG]")
}

pub fn is_critic_pivot_idea(reply: &str) -> bool {
    let up = reply.to_uppercase();
    up.contains("[PIVOT_IDEA]")
        || ["假说被证伪", "假设不成立", "建议切换备选方案", "启用备选方案"].iter().any(|s| reply.contains(s))
}

#[derive(Debug, Clone, Default)]
pub struct ChainDecision {
    pub next_role: Option<&'static str>,
    pub next_stage: Option<&'static str>,
    pub ideation_phase: Option<&'static str>,
    pub inc_idea_round: bool,
    pub inc_plan_reject: bool,
    pub inc_draft_reject: bool,
    pub reset_plan_reject: bool,
    pub trigger_pivot: bool,
    pub emit_pitch_card: bool,
    pub mark_completed: bool,
    pub task_hint: &'static str,
}

/// 兼容默认满编 7 角色的单步状态机包装（供既有调用与单测直接复用）。
#[allow(clippy::too_many_arguments)]
pub fn next_research_chain_step(
    stage: &str,
    goal_stage: &str,
    auto_pilot: &str,
    ideation_round: i64,
    pivot_count: i64,
    has_track_a: bool,
    speaker_role: &str,
    reply_text: &str,
    hop: usize,
) -> ChainDecision {
    next_research_chain_step_for_members(
        stage,
        goal_stage,
        auto_pilot,
        ideation_round,
        0,
        0,
        pivot_count,
        has_track_a,
        &[],
        speaker_role,
        reply_text,
        hop,
    )
}

/// 按当前课题群实际入群角色（`available_roles` 为空表示全员可用）动态路由接力链，
/// 并强制执行 `MAX_REVIEW_REJECTIONS = 2`（评审不通过最多打回 2 次）及修订轮跳过 Scout 查文献规则。
#[allow(clippy::too_many_arguments)]
pub fn next_research_chain_step_for_members(
    stage: &str,
    goal_stage: &str,
    auto_pilot: &str,
    ideation_round: i64,
    plan_review_rejects: i64,
    draft_review_rejects: i64,
    pivot_count: i64,
    has_track_a: bool,
    available_roles: &[&str],
    speaker_role: &str,
    reply_text: &str,
    hop: usize,
) -> ChainDecision {
    let st = if stage.trim().is_empty() { "topic_scoping" } else { stage.trim() };
    let goal = normalize_goal_stage(goal_stage);
    let has_role = |r: &str| available_roles.is_empty() || available_roles.iter().any(|x| *x == r);
    let pick_first = |cands: &[&'static str]| -> Option<&'static str> {
        cands.iter().copied().find(|r| has_role(r))
    };

    const WHITEPAPER_HINT: &str = "请围绕选定主攻方向撰写顶会级实验方案白皮书 plan/experiment_plan.md，必须完整覆盖四章十三节：一、立项定位与科学假设（核心贡献、核心痛点、可证伪科学假设）；二、数据与预处理规范（数据集与划分、预处理与归一化、评价指标体系）；三、核心方法与模型设计（总体数据流、子模块与张量维度契约、损失函数与训练日程）；四、实验设计与验证计划（SOTA 横向对比、渐进消融矩阵、机制与复杂度诊断、供 Engineer 逐步执行的工程实施步骤）。";
    const ENGINEER_PLAN_HINT: &str = "请先通读 plan/experiment_plan.md，第一步必须先调用 update_experiment_plan 列出 4–7 个分步实验计划进度卡（将第 1 步设为 in_progress），随后调用 ensure_worktree 建立隔离实验分支（严禁碰冻结评测区），每完成一步立即调用 update_experiment_plan 标记 completed 并推进下一步，全部完成后交棒。";

    match speaker_role {
        "chief" => match st {
            "topic_scoping" => {
                if has_role("scout") {
                    ChainDecision {
                        next_role: Some("scout"),
                        next_stage: Some("literature_survey"),
                        task_hint: "请优先检索已绑定的参考文献与近两年核心代表作，重点梳理失效边界与消融掉点，将结论写入 survey/literature_review.md 并调用 register_verified_citation 登记引用，完成后汇报 @Chief。",
                        ..Default::default()
                    }
                } else if has_role("architect") {
                    ChainDecision {
                        next_role: Some("architect"),
                        next_stage: Some("hypothesis_ideation"),
                        ideation_phase: Some("candidates"),
                        task_hint: "本群未配置 Scout，请直接结合本地文献库与课题痛点提出 3 个正交单一机制创新点（拒绝 A+B 缝合），调用 propose_innovation_ideas 登记并写入 plan/innovation_candidates.md。",
                        ..Default::default()
                    }
                } else if has_role("engineer") && goal != "ideation" && goal != "survey_and_plan" {
                    ChainDecision {
                        next_role: Some("engineer"),
                        next_stage: Some("experiment_exec"),
                        task_hint: ENGINEER_PLAN_HINT,
                        ..Default::default()
                    }
                } else if has_role("writer") && goal == "manuscript_draft" {
                    ChainDecision {
                        next_role: Some("writer"),
                        next_stage: Some("manuscript_draft"),
                        task_hint: "请在 manuscript/manuscript.md 撰写论文初稿并调用 verify_manuscript_grounding 核验。",
                        ..Default::default()
                    }
                } else {
                    ChainDecision::default()
                }
            }
            "literature_survey" => {
                if has_role("architect") {
                    ChainDecision {
                        next_role: Some("architect"),
                        next_stage: Some("hypothesis_ideation"),
                        ideation_phase: Some("candidates"),
                        task_hint: "结合文献痛点与当前硬件条件，沿 3 个正交维度提出 3 个单一机制创新点（拒绝 A+B 缝合怪），调用 propose_innovation_ideas 登记并写入 plan/innovation_candidates.md。",
                        ..Default::default()
                    }
                } else if has_role("engineer") && goal != "ideation" && goal != "survey_and_plan" {
                    ChainDecision {
                        next_role: Some("engineer"),
                        next_stage: Some("experiment_exec"),
                        task_hint: ENGINEER_PLAN_HINT,
                        ..Default::default()
                    }
                } else {
                    ChainDecision::default()
                }
            }
            "hypothesis_ideation" => {
                if goal == "ideation" || auto_pilot == "milestone_gate" {
                    ChainDecision { emit_pitch_card: true, ..Default::default() }
                } else if has_role("architect") {
                    ChainDecision {
                        next_role: Some("architect"),
                        next_stage: Some("experiment_plan"),
                        ideation_phase: Some("selected"),
                        reset_plan_reject: true,
                        emit_pitch_card: true,
                        task_hint: WHITEPAPER_HINT,
                        ..Default::default()
                    }
                } else if has_role("engineer") {
                    ChainDecision {
                        next_role: Some("engineer"),
                        next_stage: Some("experiment_exec"),
                        emit_pitch_card: true,
                        task_hint: ENGINEER_PLAN_HINT,
                        ..Default::default()
                    }
                } else {
                    ChainDecision { emit_pitch_card: true, ..Default::default() }
                }
            }
            "experiment_plan" => {
                if has_role("architect") {
                    ChainDecision {
                        next_role: Some("architect"),
                        next_stage: Some("experiment_plan"),
                        task_hint: WHITEPAPER_HINT,
                        ..Default::default()
                    }
                } else if goal == "survey_and_plan" {
                    ChainDecision { next_stage: Some("completed"), mark_completed: true, ..Default::default() }
                } else if has_role("engineer") {
                    ChainDecision {
                        next_role: Some("engineer"),
                        next_stage: Some("experiment_exec"),
                        task_hint: ENGINEER_PLAN_HINT,
                        ..Default::default()
                    }
                } else {
                    ChainDecision::default()
                }
            }
            "result_synthesis" => {
                if goal == "experiment_only" || goal == "survey_and_plan" || !has_role("writer") {
                    ChainDecision { next_stage: Some("completed"), mark_completed: true, ..Default::default() }
                } else {
                    ChainDecision {
                        next_role: Some("writer"),
                        next_stage: Some("manuscript_draft"),
                        task_hint: "实测与对比结果已就绪，请在 manuscript/manuscript.md 撰写完整论文初稿并调用 verify_manuscript_grounding 核验引用与数值，随后交棒审稿。",
                        ..Default::default()
                    }
                }
            }
            "manuscript_draft" => ChainDecision { next_stage: Some("completed"), mark_completed: true, ..Default::default() },
            _ => ChainDecision::default(),
        },
        "scout" => {
            if st == "hypothesis_ideation" {
                if has_role("critic") {
                    ChainDecision {
                        next_role: Some("critic"),
                        next_stage: Some("hypothesis_ideation"),
                        ideation_phase: Some("critic_review"),
                        task_hint: "请以严苛顶会审稿人视角对照 plan/innovation_candidates.md 与查重结果逐个打分：存活则带 [IDEA_READY] 放行，全撞车/缝合且未达 2 次打回上限则带 [RETHINK_IDEAS] 打回 @Architect。",
                        ..Default::default()
                    }
                } else {
                    ChainDecision {
                        next_role: pick_first(&["chief"]),
                        next_stage: Some("hypothesis_ideation"),
                        ideation_phase: Some("pitch_ready"),
                        emit_pitch_card: true,
                        task_hint: "查重已完成，请汇总存活候选方案并向用户展示提案卡。",
                        ..Default::default()
                    }
                }
            } else {
                ChainDecision {
                    next_role: pick_first(&["chief", "architect"]),
                    next_stage: Some("literature_survey"),
                    task_hint: "请提炼调研出的核心痛点与失效边界，推进下一步创新点构思。",
                    ..Default::default()
                }
            }
        }
        "architect" => {
            if st == "hypothesis_ideation" {
                // 关键修复：仅在首轮（ideation_round == 0）且本群有 Scout 时执行一次撞车反查；
                // 打回修订轮（ideation_round >= 1）严禁重调 Scout 补文献缺口，直接交回 Critic 复审！
                if ideation_round == 0 && has_role("scout") {
                    ChainDecision {
                        next_role: Some("scout"),
                        next_stage: Some("hypothesis_ideation"),
                        ideation_phase: Some("novelty_check"),
                        task_hint: "请对 3 个候选创新点做一次性机制撞车反查，登记最接近的竞品引用并将查重结论写入 survey/novelty_check.md，然后交棒预审。",
                        ..Default::default()
                    }
                } else if has_role("critic") {
                    ChainDecision {
                        next_role: Some("critic"),
                        next_stage: Some("hypothesis_ideation"),
                        ideation_phase: Some("critic_review"),
                        task_hint: "Architect 已完成修订轮候选方案（本轮按规跳过重复文献检索），请直接核查致命硬伤并裁决（存活带 [IDEA_READY]；已达 2 次打回上限则必须放行）。",
                        ..Default::default()
                    }
                } else {
                    ChainDecision {
                        next_role: pick_first(&["chief"]),
                        next_stage: Some("hypothesis_ideation"),
                        ideation_phase: Some("pitch_ready"),
                        emit_pitch_card: true,
                        task_hint: "候选创新点已就绪，请汇总并向用户展示提案卡。",
                        ..Default::default()
                    }
                }
            } else if has_role("critic") {
                ChainDecision {
                    next_role: Some("critic"),
                    next_stage: Some("experiment_plan"),
                    task_hint: "请审查 plan/experiment_plan.md 四章十三节实验方案白皮书：若无致命硬伤或已达最多 2 次打回上限，必须输出 [APPROVE] 放行；确有致命漏洞且未满 2 次打回时输出 [REVISE_PLAN] 指出具体修改点（严禁要求重查文献补缺口）。",
                    ..Default::default()
                }
            } else if goal == "survey_and_plan" {
                ChainDecision {
                    next_role: pick_first(&["chief"]),
                    next_stage: Some("result_synthesis"),
                    task_hint: "本次目标止步于四章十三节实验方案白皮书，请向用户做收口交付总结。",
                    ..Default::default()
                }
            } else if has_role("engineer") {
                ChainDecision {
                    next_role: Some("engineer"),
                    next_stage: Some("experiment_exec"),
                    reset_plan_reject: true,
                    task_hint: ENGINEER_PLAN_HINT,
                    ..Default::default()
                }
            } else if has_role("writer") {
                ChainDecision {
                    next_role: Some("writer"),
                    next_stage: Some("manuscript_draft"),
                    task_hint: "请结合文献与四章十三节实验方案撰写 manuscript/manuscript.md（未实测指标用 [PENDING REAL RUN] 占位），执行 verify_manuscript_grounding 后交棒。",
                    ..Default::default()
                }
            } else {
                ChainDecision {
                    next_role: pick_first(&["chief"]),
                    next_stage: Some("result_synthesis"),
                    task_hint: "实验方案白皮书已完成，请向用户汇报收口。",
                    ..Default::default()
                }
            }
        }
        "engineer" => {
            if has_track_a && has_role("runner") {
                ChainDecision {
                    next_role: Some("runner"),
                    next_stage: Some("experiment_exec"),
                    task_hint: "请调用 run_experiment 零 Token 执行真实探针/训练评测命令，提取实测指标后交棒审查。",
                    ..Default::default()
                }
            } else if has_track_a && has_role("critic") {
                ChainDecision {
                    next_role: Some("critic"),
                    next_stage: Some("experiment_exec"),
                    task_hint: "请调用 git_diff 核查代码改动有无数据泄露或冻结区违规并给出审查结论。",
                    ..Default::default()
                }
            } else if goal == "experiment_only" || !has_role("writer") {
                ChainDecision {
                    next_role: pick_first(&["chief"]),
                    next_stage: Some("result_synthesis"),
                    task_hint: "工程实现与分步实验计划已完成，请汇总实测结论向用户汇报。",
                    ..Default::default()
                }
            } else {
                ChainDecision {
                    next_role: Some("writer"),
                    next_stage: Some("manuscript_draft"),
                    task_hint: "请结合文献、方案与工程实测结果撰写 manuscript/manuscript.md（未实测指标用 [PENDING REAL RUN] 占位），执行 verify_manuscript_grounding 后交棒。",
                    ..Default::default()
                }
            }
        }
        "runner" => {
            if has_role("critic") {
                ChainDecision {
                    next_role: Some("critic"),
                    next_stage: Some("experiment_exec"),
                    task_hint: "请调用 git_diff 核查代码改动有无泄露或 Bug 并评估实测指标：通过带 [EXP_PASS]；发现 Bug 需先 veto_branch 并带 [FIX_BUG]；假设被证伪带 [PIVOT_IDEA]。",
                    ..Default::default()
                }
            } else {
                ChainDecision {
                    next_role: pick_first(&["chief", "writer"]),
                    next_stage: Some("result_synthesis"),
                    task_hint: "实测运行已完成，请汇总实测指标并推进后续交付。",
                    ..Default::default()
                }
            }
        }
        "writer" => {
            if has_role("critic") {
                ChainDecision {
                    next_role: Some("critic"),
                    next_stage: Some("manuscript_draft"),
                    task_hint: "请对照文献白名单与方案严格审稿：未满 2 次打回上限且确有硬伤时带 [REVISE] 交 @Writer；可交付或已满 2 次打回上限必须带 [APPROVE] 交 @Chief 收官。",
                    ..Default::default()
                }
            } else {
                ChainDecision {
                    next_role: pick_first(&["chief"]),
                    next_stage: Some("manuscript_draft"),
                    task_hint: "初稿已撰写并完成防幻觉核验，请给用户做收官交付汇报。",
                    ..Default::default()
                }
            }
        }
        "critic" => {
            if st == "hypothesis_ideation" {
                if is_critic_rethink_ideas(reply_text)
                    && ideation_round < MAX_REVIEW_REJECTIONS
                    && has_role("architect")
                {
                    ChainDecision {
                        next_role: Some("architect"),
                        next_stage: Some("hypothesis_ideation"),
                        ideation_phase: Some("candidates"),
                        inc_idea_round: true,
                        task_hint: "候选方案被 Critic 打回修订（最多打回 2 次）：严禁重调 Scout 补查文献！请直接基于现有文献痛点换切口更新 3 个正交单一机制创新点并直接交回 @Critic 复审。",
                        ..Default::default()
                    }
                } else {
                    ChainDecision {
                        next_role: pick_first(&["chief"]),
                        next_stage: Some("hypothesis_ideation"),
                        ideation_phase: Some("pitch_ready"),
                        emit_pitch_card: true,
                        task_hint: "候选创新点评审已收敛（或已达最多 2 次打回上限强制放行），请汇总存活方案并向用户展示提案卡。",
                        ..Default::default()
                    }
                }
            } else if st == "experiment_plan" {
                if is_critic_plan_rejected(reply_text)
                    && plan_review_rejects < MAX_REVIEW_REJECTIONS
                    && has_role("architect")
                {
                    ChainDecision {
                        next_role: Some("architect"),
                        next_stage: Some("experiment_plan"),
                        inc_plan_reject: true,
                        task_hint: "实验方案被 Critic 打回修订（最多打回 2 次）：严禁重调 Scout 查文献补缺口！请直接针对 Critic 指出的致命问题就地修订 plan/experiment_plan.md 并直接交回 @Critic 复核。",
                        ..Default::default()
                    }
                } else if goal == "survey_and_plan" {
                    ChainDecision {
                        next_role: pick_first(&["chief"]),
                        next_stage: Some("result_synthesis"),
                        reset_plan_reject: true,
                        task_hint: "四章十三节实验方案白皮书已评审收敛（或已达 2 次打回上限自动放行），请向用户做收口交付总结。",
                        ..Default::default()
                    }
                } else if has_role("engineer") {
                    ChainDecision {
                        next_role: Some("engineer"),
                        next_stage: Some("experiment_exec"),
                        reset_plan_reject: true,
                        task_hint: ENGINEER_PLAN_HINT,
                        ..Default::default()
                    }
                } else if has_role("writer") {
                    ChainDecision {
                        next_role: Some("writer"),
                        next_stage: Some("manuscript_draft"),
                        reset_plan_reject: true,
                        task_hint: "实验方案已定稿，请撰写 manuscript/manuscript.md（未实测指标用 [PENDING REAL RUN] 占位）并调用 verify_manuscript_grounding 核验。",
                        ..Default::default()
                    }
                } else {
                    ChainDecision {
                        next_role: pick_first(&["chief"]),
                        next_stage: Some("result_synthesis"),
                        reset_plan_reject: true,
                        task_hint: "实验方案已定稿，请向用户汇报收口。",
                        ..Default::default()
                    }
                }
            } else if st == "experiment_exec" {
                if is_critic_fix_bug(reply_text) && hop + 4 < MAX_GROUP_RELAY_HOPS && has_role("engineer") {
                    ChainDecision {
                        next_role: Some("engineer"),
                        next_stage: Some("experiment_exec"),
                        task_hint: "Critic 指出代码实现问题，请在隔离分支修复 Bug、更新 update_experiment_plan 进度卡并自检后再次交棒。",
                        ..Default::default()
                    }
                } else if is_critic_pivot_idea(reply_text)
                    && pivot_count < MAX_REVIEW_REJECTIONS
                    && has_role("architect")
                {
                    ChainDecision {
                        next_role: Some("architect"),
                        next_stage: Some("experiment_plan"),
                        trigger_pivot: true,
                        reset_plan_reject: true,
                        task_hint: "当前假设已被实测证伪，已自动切换至备选创新点，请就地更新 plan/experiment_plan.md 实验白皮书（不重查文献）。",
                        ..Default::default()
                    }
                } else {
                    ChainDecision {
                        next_role: pick_first(&["chief"]),
                        next_stage: Some("result_synthesis"),
                        task_hint: "实验审查已收敛，请汇总实测指标对比结论向用户汇报。",
                        ..Default::default()
                    }
                }
            } else if is_critic_approved(reply_text)
                || draft_review_rejects >= MAX_REVIEW_REJECTIONS
                || hop + 2 >= MAX_GROUP_RELAY_HOPS
                || !has_role("writer")
            {
                ChainDecision {
                    next_role: pick_first(&["chief"]),
                    next_stage: Some("manuscript_draft"),
                    task_hint: "论文初稿评审已放行（或已达最多 2 次打回上限强制收敛），请给用户做完整收官交付汇报。",
                    ..Default::default()
                }
            } else {
                ChainDecision {
                    next_role: Some("writer"),
                    next_stage: Some("manuscript_draft"),
                    inc_draft_reject: true,
                    task_hint: "请按 Critic 意见逐条修订 manuscript/manuscript.md（严禁重新检索无关文献拖慢进度），再跑 verify_manuscript_grounding 后交回 @Critic 复审。",
                    ..Default::default()
                }
            }
        }
        _ => ChainDecision::default(),
    }
}

fn find_group_bot_by_role<'a>(bots: &'a [Value], members: &[String], role: &str) -> Option<&'a Value> {
    let in_group = |b: &Value| {
        members.is_empty() || b["id"].as_str().is_some_and(|id| members.iter().any(|m| m == id))
    };
    bots.iter().find(|b| {
        in_group(b)
            && canonical_research_role(
                b["id"].as_str().unwrap_or(""),
                b["name"].as_str().unwrap_or(""),
                b["isMain"].as_bool().unwrap_or(false),
            ) == role
    })
}

fn finalize_engineer_plan_widgets(widgets: &mut [Value]) {
    for w in widgets.iter_mut() {
        if w["kind"].as_str() != Some("execution_plan") {
            continue;
        }
        let mut changed = false;
        if let Some(arr) = w.get_mut("steps").and_then(|v| v.as_array_mut()) {
            for st in arr.iter_mut() {
                if st["status"].as_str() == Some("in_progress") {
                    st["status"] = json!("completed");
                    changed = true;
                }
            }
        }
        if let Some(raw_str) = w.get("rawJson").and_then(|v| v.as_str()).map(String::from) {
            if let Ok(mut parsed) = serde_json::from_str::<Value>(&raw_str) {
                if let Some(arr) = parsed.get_mut("steps").and_then(|v| v.as_array_mut()) {
                    for st in arr.iter_mut() {
                        if st["status"].as_str() == Some("in_progress") {
                            st["status"] = json!("completed");
                            changed = true;
                        }
                    }
                }
                if changed {
                    w["rawJson"] = json!(serde_json::to_string(&parsed).unwrap_or(raw_str));
                }
            }
        }
        if changed {
            w["status"] = json!("done");
        }
    }
}

/// 生成成员收到派活后在群聊里的自然简短应答（如“收到，我这就去…”）。
pub fn build_group_ack_message(bot_role: &str, goal: &str) -> String {
    let cleaned = goal
        .lines()
        .map(str::trim)
        .find(|line| {
            !line.is_empty()
                && !line.starts_with('[')
                && !line.starts_with("前序结论")
                && !line.starts_with("你的本轮接力任务")
        })
        .or_else(|| {
            goal.split("你的本轮接力任务：")
                .nth(1)
                .and_then(|s| s.lines().map(str::trim).find(|l| !l.is_empty()))
        })
        .unwrap_or("")
        .trim();
    let short_goal: String = cleaned.chars().take(48).collect();
    let suffix = if short_goal.is_empty() {
        String::new()
    } else if cleaned.chars().count() > 48 {
        format!("：{short_goal}…")
    } else {
        format!("：{short_goal}")
    };
    match bot_role {
        "scout" => format!("收到，我这就去查文献、摸清相关方法脉络{suffix}"),
        "architect" => format!("收到，我来梳理方法设计与实验方案{suffix}"),
        "engineer" => format!("收到，我开始落代码、搭环境并推进实现{suffix}"),
        "runner" => format!("收到，我这就去安排跑实验并核验指标{suffix}"),
        "critic" => format!("收到，我来把关审稿、查漏洞和核验假设{suffix}"),
        "writer" => format!("收到，我来整理成稿与图表表述{suffix}"),
        "chief" => format!("收到，我来统筹安排推进{suffix}"),
        _ => format!("收到，马上开始处理{suffix}"),
    }
}

/// 以指定群成员身份向群聊写入一条干净消息（仅正文与卡片，不携带思考/工具明细）并广播 SSE。
#[allow(clippy::too_many_arguments)]
pub fn insert_group_bot_message(
    state: &AppState,
    group_id: &str,
    part_id: &str,
    bot_id: &str,
    bot_name: &str,
    work_id: &str,
    content: &str,
    widgets: &[Value],
) -> Option<String> {
    let text = content.trim();
    if text.is_empty() && widgets.is_empty() {
        return None;
    }
    let msg_id = format!("msg_{}", &Uuid::new_v4().simple().to_string()[..16]);
    let ts = now_iso();
    let widgets_json = serde_json::to_string(widgets).unwrap_or_else(|_| "[]".into());
    let seq: i64 = state
        .db_lock()
        .ok()
        .and_then(|c| {
            c.query_row(
                "SELECT COALESCE(MAX(seq), 0) + 1 FROM researchbot_messages WHERE chat_kind='group' AND chat_id=?1",
                params![group_id],
                |r| r.get(0),
            )
            .ok()
        })
        .unwrap_or(1);
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "INSERT INTO researchbot_messages(id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name, recipient_id, work_id, reply_to_msg_id, thinking, content, tool_calls_json, widgets_json, attachments_json, reactions_json, usage_json, status, duration_ms, created_at)
             VALUES(?1,?2,'group',?3,?4,'bot',?5,?6,'',?7,'','',?8,'[]',?9,'[]','[]','null','done',0,?10)",
            params![msg_id, seq, group_id, part_id, bot_id, bot_name, work_id, text, widgets_json, ts],
        );
    }
    state.publish_sse(
        "message",
        json!({
            "id": msg_id,
            "seq": seq,
            "chatKind": "group",
            "chatId": group_id,
            "partId": part_id,
            "senderKind": "bot",
            "senderId": bot_id,
            "senderName": bot_name,
            "workId": work_id,
            "thinking": "",
            "content": text,
            "toolCalls": [],
            "timeline": [],
            "widgets": widgets,
            "attachments": [],
            "reactions": [],
            "usage": null,
            "status": "done",
            "durationMs": 0,
            "createdAt": ts,
        }),
    );
    Some(msg_id)
}

/// 当 Chief（或群内成员）通过 `delegate_work` 派活时：
/// 1) 立即以被委派成员身份在群里回复“收到，马上开始…”；
/// 2) 异步在该成员的群内专属侧边工作流频道（`bot:{group_id}::{bot_id}`）中实时执行全部思考与工具调用；
/// 3) 干完后仅将最终结果同步发回群聊。
pub fn spawn_delegated_group_worker(
    state: Arc<AppState>,
    group_id: String,
    caller_bot_id: String,
    callee_bot_id: String,
    work_id: String,
    goal: String,
) {
    let bots = load_bots(&state);
    let Some(callee_bot) = bots
        .iter()
        .find(|b| b["id"].as_str() == Some(callee_bot_id.as_str()))
        .cloned()
    else {
        return;
    };
    let callee_name = callee_bot["name"]
        .as_str()
        .unwrap_or(&callee_bot_id)
        .to_string();
    let callee_is_main = callee_bot["isMain"].as_bool().unwrap_or(false);
    let callee_role = canonical_research_role(&callee_bot_id, &callee_name, callee_is_main);
    let base_instr = callee_bot["instructions"]
        .as_str()
        .unwrap_or("你是 ReadX Lab 科研智能体。")
        .to_string();
    let caller_name = bots
        .iter()
        .find(|b| b["id"].as_str() == Some(caller_bot_id.as_str()))
        .and_then(|b| b["name"].as_str())
        .unwrap_or(&caller_bot_id)
        .to_string();

    let group_part_id =
        crate::routes::researchbot::resolve_chat_part_id(&state, "group", &group_id, None);
    let expected_epoch = state.current_group_epoch(&group_id);

    // 1. 立即在群里回复“收到”
    let ack_text = build_group_ack_message(callee_role, &goal);
    insert_group_bot_message(
        &state,
        &group_id,
        &group_part_id,
        &callee_bot_id,
        &callee_name,
        &work_id,
        &ack_text,
        &[],
    );

    // 2. 在该成员的侧边工作流频道（bot:{group_id}::{bot_id}）拉起真实执行
    let handle = match tokio::runtime::Handle::try_current() {
        Ok(h) => h,
        Err(_) => return,
    };
    handle.spawn(async move {
        if state.current_group_epoch(&group_id) != expected_epoch {
            return;
        }
        let Some(g) = state
            .db_lock()
            .ok()
            .and_then(|c| load_group_row(&c, &group_id))
        else {
            return;
        };
        let all_bots = load_bots(&state);
        let active_members_desc: String = all_bots
            .iter()
            .filter(|b| {
                g.members.is_empty()
                    || b["id"]
                        .as_str()
                        .is_some_and(|id| g.members.iter().any(|m| m == id))
            })
            .map(|b| {
                let id = b["id"].as_str().unwrap_or("");
                let nm = b["name"].as_str().unwrap_or(id);
                let rl = canonical_research_role(id, nm, b["isMain"].as_bool().unwrap_or(false));
                format!("{nm}({rl})")
            })
            .collect::<Vec<_>>()
            .join(", ");
        let sys_prompt = crate::lab_prompt::build_lab_relay_context_block_with_meta(
            &base_instr,
            pipeline_stage_label(&g.pipeline_stage),
            goal_stage_label(&g.goal_stage),
            &g.auto_pilot,
            callee_role,
            &active_members_desc,
            0,
        );

        let scoped_chat_id = format!("{group_id}::{callee_bot_id}");
        let scoped_part_id = crate::routes::researchbot::resolve_chat_part_id(
            &state,
            "bot",
            &scoped_chat_id,
            None,
        );

        // 附带最近几条群聊上下文，保证子成员理解完整背景
        let recent_group_ctx: String = state
            .db_lock()
            .ok()
            .and_then(|conn| {
                let mut stmt = conn
                    .prepare(
                        "SELECT sender_name, content FROM (
                            SELECT seq, created_at, sender_name, content
                            FROM researchbot_messages
                            WHERE chat_kind='group' AND chat_id=?1 AND part_id=?2
                              AND status='done' AND content != '' AND sender_kind IN ('user','bot')
                            ORDER BY seq DESC, created_at DESC LIMIT 6
                         ) ORDER BY seq ASC, created_at ASC",
                    )
                    .ok()?;
                let rows: Vec<String> = stmt
                    .query_map(params![group_id, group_part_id], |r| {
                        let sn: String = r.get(0)?;
                        let ct: String = r.get(1)?;
                        Ok(format!("- {sn}: {}", ct.chars().take(420).collect::<String>()))
                    })
                    .ok()?
                    .flatten()
                    .collect();
                if rows.is_empty() {
                    None
                } else {
                    Some(rows.join("\n"))
                }
            })
            .unwrap_or_default();

        let worker_prompt = if recent_group_ctx.is_empty() {
            format!("[来自 @{caller_name} 的群内派活]\n任务目标：{goal}\n\n请直接执行并将清晰、可核验的最终结果汇报回群里。")
        } else {
            format!(
                "[来自 @{caller_name} 的群内派活]\n任务目标：{goal}\n\n最近群聊上下文参考：\n{recent_group_ctx}\n\n请直接执行并将清晰、可核验的最终结果汇报回群里。"
            )
        };

        // 在侧边工作流频道写入实时 streaming 气泡
        let scoped_msg_id = format!("msg_{}", &Uuid::new_v4().simple().to_string()[..16]);
        let scoped_ts = now_iso();
        let scoped_seq: i64 = state
            .db_lock()
            .ok()
            .and_then(|c| {
                c.query_row(
                    "SELECT COALESCE(MAX(seq), 0) + 1 FROM researchbot_messages WHERE chat_kind='bot' AND chat_id=?1",
                    params![scoped_chat_id],
                    |r| r.get(0),
                )
                .ok()
            })
            .unwrap_or(1);
        if let Ok(conn) = state.db_lock() {
            let _ = conn.execute(
                "INSERT INTO researchbot_messages(id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name, recipient_id, work_id, reply_to_msg_id, thinking, content, tool_calls_json, widgets_json, attachments_json, reactions_json, usage_json, status, duration_ms, created_at)
                 VALUES(?1,?2,'bot',?3,?4,'bot',?5,?6,'',?7,'','','','[]','[]','[]','[]','null','streaming',0,?8)",
                params![
                    scoped_msg_id,
                    scoped_seq,
                    scoped_chat_id,
                    scoped_part_id,
                    callee_bot_id,
                    callee_name,
                    work_id,
                    scoped_ts
                ],
            );
        }
        state.publish_sse(
            "message",
            json!({
                "id": scoped_msg_id,
                "seq": scoped_seq,
                "chatKind": "bot",
                "chatId": scoped_chat_id,
                "partId": scoped_part_id,
                "senderKind": "bot",
                "senderId": callee_bot_id,
                "senderName": callee_name,
                "workId": work_id,
                "thinking": "",
                "content": "",
                "toolCalls": [],
                "timeline": [],
                "widgets": [],
                "attachments": [],
                "reactions": [],
                "usage": null,
                "status": "streaming",
                "durationMs": 0,
                "createdAt": scoped_ts,
            }),
        );

        let wd = g.effective_workspace(&state);
        let cnode = if g.compute_node_id.is_empty() || g.compute_node_id == "local" {
            None
        } else {
            Some(g.compute_node_id.clone())
        };
        let cfg = crate::routes::researchbot::resolve_bot_ai_config_for(&state, Some(&callee_bot_id));
        let live_tgt = Some(crate::routes::researchbot_ext::LiveMessageTarget {
            id: scoped_msg_id.clone(),
            seq: scoped_seq,
            created_at: scoped_ts.clone(),
        });

        let out = crate::routes::researchbot_ext::run_autonomous_bot_turn_live(
            state.clone(),
            cfg,
            callee_bot_id.clone(),
            callee_name.clone(),
            sys_prompt,
            "bot".into(),
            scoped_chat_id.clone(),
            scoped_part_id.clone(),
            worker_prompt,
            wd,
            g.frozen_paths.clone(),
            cnode,
            Some(work_id.clone()),
            live_tgt,
        )
        .await;

        let epoch_changed = state.current_group_epoch(&group_id) != expected_epoch;
        let stopped_or_err = epoch_changed
            || out.content.starts_with("模型调用失败：")
            || out.content.starts_with("已按用户指令停止");
        let status = if out.content.starts_with("模型调用失败：") {
            "error"
        } else {
            "done"
        };

        let mut merged_widgets: Vec<Value> = state
            .db_lock()
            .ok()
            .and_then(|conn| {
                conn.query_row(
                    "SELECT widgets_json FROM researchbot_messages WHERE id = ?1",
                    params![scoped_msg_id],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .ok()
                .flatten()
            })
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();
        if callee_role == "engineer" && !stopped_or_err {
            finalize_engineer_plan_widgets(&mut merged_widgets);
        }

        // 完整工作流明细落盘并 SSE 推送至侧边工作流频道
        if let Ok(conn) = state.db_lock() {
            let _ = conn.execute(
                "UPDATE researchbot_messages SET thinking=?1, content=?2, tool_calls_json=?3, widgets_json=?4, status=?5, duration_ms=?6 WHERE id=?7",
                params![
                    out.thinking,
                    out.content,
                    serde_json::to_string(&out.traces).unwrap_or_else(|_| "[]".into()),
                    serde_json::to_string(&merged_widgets).unwrap_or_else(|_| "[]".into()),
                    status,
                    out.elapsed_ms as i64,
                    scoped_msg_id
                ],
            );
            crate::state::save_message_timeline(&conn, &scoped_msg_id, &out.timeline);
            settle_work_record(
                &conn,
                &work_id,
                if stopped_or_err { "stopped" } else { "done" },
                &out.content.chars().take(240).collect::<String>(),
                if stopped_or_err { &out.content } else { "" },
            );
        }
        state.publish_sse(
            "message",
            json!({
                "id": scoped_msg_id,
                "seq": scoped_seq,
                "chatKind": "bot",
                "chatId": scoped_chat_id,
                "partId": scoped_part_id,
                "senderKind": "bot",
                "senderId": callee_bot_id,
                "senderName": callee_name,
                "workId": work_id,
                "thinking": out.thinking,
                "content": out.content,
                "toolCalls": out.traces,
                "timeline": out.timeline,
                "widgets": merged_widgets,
                "attachments": [],
                "reactions": [],
                "usage": null,
                "status": status,
                "durationMs": out.elapsed_ms as i64,
                "createdAt": scoped_ts,
            }),
        );

        // 3. 仅将最终成果发回群聊（若未被打断）
        if !epoch_changed && !out.content.starts_with("已按用户指令停止") {
            insert_group_bot_message(
                &state,
                &group_id,
                &group_part_id,
                &callee_bot_id,
                &callee_name,
                &work_id,
                &out.content,
                &merged_widgets,
            );
        }
        state.publish_sse("roster", build_roster_snapshot(&state));
    });
}

pub fn spawn_group_research_relay(
    state: Arc<AppState>,
    group_id: String,
    part_id: String,
    initial_prompt: String,
    start_role_override: Option<String>,
) {
    let epoch = state.current_group_epoch(&group_id);
    spawn_group_research_relay_with_epoch(
        state,
        group_id,
        part_id,
        initial_prompt,
        start_role_override,
        epoch,
    );
}

/// 异步拉起科研课题群的多智能体单棒接力（支持 @Role 定向起跑、参群成员权限隔离、运行中 group_epoch 实时插话中断、最多 2 次评审打回收敛）。
pub fn spawn_group_research_relay_with_epoch(
    state: Arc<AppState>,
    group_id: String,
    part_id: String,
    initial_prompt: String,
    start_role_override: Option<String>,
    expected_epoch: u64,
) {
    tokio::spawn(async move {
        if state.current_group_epoch(&group_id) != expected_epoch {
            return;
        }
        let Some(mut g) = state.db_lock().ok().and_then(|c| load_group_row(&c, &group_id)) else {
            return;
        };
        // 自然语言意图对齐 goalStage / autoPilot
        let (detected_goal, want_gate) = detect_goal_stage_intent(&initial_prompt);
        if let Some(dg) = detected_goal {
            g.goal_stage = dg.to_string();
        }
        if want_gate {
            g.auto_pilot = "milestone_gate".to_string();
        }
        if detected_goal.is_some() || want_gate {
            if let Ok(conn) = state.db_lock() {
                let _ = save_group_pipeline_fields(&conn, &g);
            }
        }

        let bots = load_bots(&state);
        // 检测用户是否显式 @某个角色
        let mentioned_role = ["scout", "architect", "engineer", "runner", "critic", "writer", "chief"]
            .into_iter()
            .find(|r| initial_prompt.to_lowercase().contains(&format!("@{r}")));

        let mut cur_role = start_role_override
            .as_deref()
            .or(mentioned_role)
            .unwrap_or("chief")
            .to_string();

        // 若用户显式 @ 了未入群角色，绝不越权唤醒未入群 Bot，回落至本群总管并友好提示
        if !g.members.is_empty() && find_group_bot_by_role(&bots, &g.members, &cur_role).is_none() {
            if mentioned_role.is_some() {
                insert_system_group_message(
                    &state,
                    &group_id,
                    &part_id,
                    "权限提示",
                    &format!("`@{cur_role}` 未加入当前课题群，已交由本群已入群负责人统筹处理。"),
                    &[],
                );
            }
            cur_role = "chief".to_string();
        }

        let mut cur_prompt = initial_prompt;
        let is_multi_relay = g.is_research_group() && g.members.len() >= 2;
        let max_hops = if is_multi_relay { MAX_GROUP_RELAY_HOPS } else { 1 };

        for hop in 0..max_hops {
            if state.current_group_epoch(&group_id) != expected_epoch {
                break;
            }
            let Some(latest_g) = state.db_lock().ok().and_then(|c| load_group_row(&c, &group_id)) else {
                break;
            };
            g = latest_g;

            // 严格限制在 g.members 内部匹配发言 Bot，绝不回落到群外 Bot！
            let target_bot = find_group_bot_by_role(&bots, &g.members, &cur_role).or_else(|| {
                bots.iter().find(|b| {
                    g.members.is_empty()
                        || b["id"].as_str().is_some_and(|id| g.members.iter().any(|m| m == id))
                })
            });
            let Some(bot) = target_bot else { break };

            let available_roles: Vec<&'static str> = bots
                .iter()
                .filter(|b| {
                    g.members.is_empty()
                        || b["id"].as_str().is_some_and(|id| g.members.iter().any(|m| m == id))
                })
                .map(|b| {
                    canonical_research_role(
                        b["id"].as_str().unwrap_or(""),
                        b["name"].as_str().unwrap_or(""),
                        b["isMain"].as_bool().unwrap_or(false),
                    )
                })
                .collect();
            let active_members_desc: String = bots
                .iter()
                .filter(|b| {
                    g.members.is_empty()
                        || b["id"].as_str().is_some_and(|id| g.members.iter().any(|m| m == id))
                })
                .map(|b| {
                    let id = b["id"].as_str().unwrap_or("");
                    let nm = b["name"].as_str().unwrap_or(id);
                    let rl = canonical_research_role(id, nm, b["isMain"].as_bool().unwrap_or(false));
                    format!("{nm}({rl})")
                })
                .collect::<Vec<_>>()
                .join(", ");

            let bot_id = bot["id"].as_str().unwrap_or("chief").to_string();
            let bot_name = bot["name"].as_str().unwrap_or("Chief").to_string();
            let is_main = bot["isMain"].as_bool().unwrap_or(false);
            let speaker_role = canonical_research_role(&bot_id, &bot_name, is_main);
            let base_instr = bot["instructions"].as_str().unwrap_or("你是 ReadX Lab 科研智能体。");

            let stage_reject_count = match g.pipeline_stage.as_str() {
                "hypothesis_ideation" => g.pipeline_meta["ideationRound"].as_i64().unwrap_or(0),
                "experiment_plan" => g.pipeline_meta["planReviewRejects"].as_i64().unwrap_or(0),
                "manuscript_draft" => g.pipeline_meta["draftReviewRejects"].as_i64().unwrap_or(0),
                _ => 0,
            };
            let sys_prompt = crate::lab_prompt::build_lab_relay_context_block_with_meta(
                base_instr,
                pipeline_stage_label(&g.pipeline_stage),
                goal_stage_label(&g.goal_stage),
                &g.auto_pilot,
                speaker_role,
                &active_members_desc,
                stage_reject_count,
            );

            let work_id = state
                .db_lock()
                .ok()
                .and_then(|c| create_work_record(&c, &bot_id, &group_id, "relay", "user", &cur_prompt.chars().take(120).collect::<String>()).ok())
                .map(|(id, _)| id);

            let wd = g.effective_workspace(&state);
            let cnode = if g.compute_node_id.is_empty() || g.compute_node_id == "local" {
                None
            } else {
                Some(g.compute_node_id.clone())
            };
            let cfg = crate::routes::researchbot::resolve_bot_ai_config_for(&state, Some(&bot_id));

            // hop > 0（接棒成员被派活）时：先在群里回复“收到”，详细思考与工具执行落在侧边工作流频道（bot:{group_id}::{bot_id}），完成后仅把最终结果发回群聊
            let use_scoped_workflow = hop > 0;
            if use_scoped_workflow {
                let ack_text = build_group_ack_message(speaker_role, &cur_prompt);
                insert_group_bot_message(
                    &state,
                    &group_id,
                    &part_id,
                    &bot_id,
                    &bot_name,
                    work_id.as_deref().unwrap_or(""),
                    &ack_text,
                    &[],
                );
            }

            let exec_chat_kind = if use_scoped_workflow { "bot" } else { "group" }.to_string();
            let exec_chat_id = if use_scoped_workflow {
                format!("{group_id}::{bot_id}")
            } else {
                group_id.clone()
            };
            let exec_part_id = if use_scoped_workflow {
                crate::routes::researchbot::resolve_chat_part_id(&state, "bot", &exec_chat_id, None)
            } else {
                part_id.clone()
            };

            // 立即写入并 SSE 广播 streaming 占位气泡（hop=0 在群聊；hop>0 在该成员侧边工作流频道）
            let reply_id = format!("msg_{}", &Uuid::new_v4().simple().to_string()[..16]);
            let ts = now_iso();
            let seq: i64 = state
                .db_lock()
                .ok()
                .and_then(|c| {
                    c.query_row(
                        "SELECT COALESCE(MAX(seq), 0) + 1 FROM researchbot_messages WHERE chat_kind=?1 AND chat_id=?2",
                        params![exec_chat_kind, exec_chat_id],
                        |r| r.get(0),
                    )
                    .ok()
                })
                .unwrap_or(1);
            if let Ok(conn) = state.db_lock() {
                let _ = conn.execute(
                    "INSERT INTO researchbot_messages(id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name, recipient_id, work_id, reply_to_msg_id, thinking, content, tool_calls_json, widgets_json, attachments_json, reactions_json, usage_json, status, duration_ms, created_at)
                     VALUES(?1,?2,?3,?4,?5,'bot',?6,?7,'',?8,'','','','[]','[]','[]','[]','null','streaming',0,?9)",
                    params![
                        reply_id,
                        seq,
                        exec_chat_kind,
                        exec_chat_id,
                        exec_part_id,
                        bot_id,
                        bot_name,
                        work_id.as_deref().unwrap_or(""),
                        ts
                    ],
                );
            }
            state.publish_sse(
                "message",
                json!({
                    "id": reply_id, "seq": seq, "chatKind": exec_chat_kind, "chatId": exec_chat_id, "partId": exec_part_id,
                    "senderKind": "bot", "senderId": bot_id, "senderName": bot_name,
                    "workId": work_id.as_deref().unwrap_or(""),
                    "thinking": "", "content": "", "toolCalls": [], "timeline": [], "widgets": [],
                    "attachments": [], "reactions": [], "usage": null, "status": "streaming",
                    "durationMs": 0, "createdAt": ts,
                }),
            );

            let live_tgt = Some(crate::routes::researchbot_ext::LiveMessageTarget {
                id: reply_id.clone(),
                seq,
                created_at: ts.clone(),
            });
            // 若当前轮到 Runner 且配置了真实命令，先零 Token 自动执行实测再汇报
            let (content, thinking, traces, timeline, elapsed_u128, mut extra_widgets) = if speaker_role == "runner" && (!g.train_cmd.trim().is_empty() || !g.eval_cmd.trim().is_empty()) {
                let cmd = if !g.eval_cmd.trim().is_empty() { g.eval_cmd.clone() } else { g.train_cmd.clone() };
                let repo = if g.repo_path.trim().is_empty() { wd.clone() } else { PathBuf::from(&g.repo_path) };
                let st_c = state.clone();
                let gid_c = group_id.clone();
                let fr_c = g.frozen_paths.clone();
                let wd_c = wd.clone();
                let run_res = tokio::task::spawn_blocking(move || {
                    run_experiment_and_record(&st_c, &gid_c, "exp-main", "proposed", &cmd, &repo, &wd_c, &fr_c, 3)
                })
                .await
                .ok()
                .and_then(|r| r.ok());
                match run_res {
                    Some(res) => {
                        let summary = format!(
                            "【零 Token 实测完成】exit={} · 耗时 {}s · OOM 降级 {} 次 · 冻结区完整={}\n实测指标：`{}`",
                            res["exitCode"], res["runtimeSec"], res["oomDowngrades"], res["frozenIntact"], res["metrics"]
                        );
                        let trs = vec![json!({ "id": "runner_exec", "tool": "run_experiment", "status": if res["success"].as_bool().unwrap_or(false) { "ok" } else { "error" }, "summary": res["command"] })];
                        let tl = vec![
                            json!({ "id": "runner-tools", "kind": "tools", "traces": trs }),
                            json!({ "id": "runner-text", "kind": "text", "text": summary, "intermediate": false }),
                        ];
                        (summary, String::new(), trs, tl, (res["runtimeSec"].as_f64().unwrap_or(0.0) * 1000.0) as u128, Vec::new())
                    }
                    None => {
                        let out = crate::routes::researchbot_ext::run_autonomous_bot_turn_live(
                            state.clone(), cfg, bot_id.clone(), bot_name.clone(), sys_prompt,
                            exec_chat_kind.clone(), exec_chat_id.clone(), exec_part_id.clone(), cur_prompt.clone(),
                            wd, g.frozen_paths.clone(), cnode, work_id.clone(), live_tgt,
                        ).await;
                        (out.content, out.thinking, out.traces, out.timeline, out.elapsed_ms, Vec::new())
                    }
                }
            } else {
                let out = crate::routes::researchbot_ext::run_autonomous_bot_turn_live(
                    state.clone(), cfg, bot_id.clone(), bot_name.clone(), sys_prompt,
                    exec_chat_kind.clone(), exec_chat_id.clone(), exec_part_id.clone(), cur_prompt.clone(),
                    wd, g.frozen_paths.clone(), cnode, work_id.clone(), live_tgt,
                ).await;
                (out.content, out.thinking, out.traces, out.timeline, out.elapsed_ms, Vec::new())
            };

            let epoch_changed = state.current_group_epoch(&group_id) != expected_epoch;
            let stopped_or_err = epoch_changed
                || content.starts_with("模型调用失败：")
                || content.starts_with("已按用户指令停止");
            if let (Some(wid), Ok(conn)) = (work_id.as_deref(), state.db_lock()) {
                settle_work_record(
                    &conn,
                    wid,
                    if stopped_or_err { "stopped" } else { "done" },
                    &content.chars().take(200).collect::<String>(),
                    if stopped_or_err { &content } else { "" },
                );
            }

            // 读取本轮工具调用中已实时挂载到 reply_id 的卡片（如 execution_plan / experiment_spec）
            let mut merged_widgets: Vec<Value> = state
                .db_lock()
                .ok()
                .and_then(|conn| {
                    conn.query_row(
                        "SELECT widgets_json FROM researchbot_messages WHERE id = ?1",
                        params![reply_id],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()
                    .ok()
                    .flatten()
                })
                .and_then(|raw| serde_json::from_str(&raw).ok())
                .unwrap_or_default();

            if speaker_role == "engineer" && !stopped_or_err {
                finalize_engineer_plan_widgets(&mut merged_widgets);
            }

            // 决定下一步接力状态机转移（按本群实际已进群角色动态自适应 + 评审最多打回 2 次）
            let has_track_a = g.path_mode != "none"
                && g.pipeline_meta["track"].as_str() == Some("track_a_code")
                && (!g.train_cmd.trim().is_empty() || !g.eval_cmd.trim().is_empty());
            let decision = if is_multi_relay && !stopped_or_err {
                next_research_chain_step_for_members(
                    &g.pipeline_stage,
                    &g.goal_stage,
                    &g.auto_pilot,
                    g.pipeline_meta["ideationRound"].as_i64().unwrap_or(0),
                    g.pipeline_meta["planReviewRejects"].as_i64().unwrap_or(0),
                    g.pipeline_meta["draftReviewRejects"].as_i64().unwrap_or(0),
                    g.pipeline_meta["pivotCount"].as_i64().unwrap_or(0),
                    has_track_a,
                    &available_roles,
                    speaker_role,
                    &content,
                    hop,
                )
            } else {
                ChainDecision::default()
            };

            if decision.emit_pitch_card {
                if let Some(latest) = state.db_lock().ok().and_then(|c| load_group_row(&c, &group_id)) {
                    if latest.pipeline_meta["candidateIdeas"].as_array().is_some_and(|a| !a.is_empty()) {
                        extra_widgets.push(build_idea_pitch_card(&latest));
                    }
                }
            }
            for w in extra_widgets {
                let wk = w["kind"].as_str().unwrap_or("");
                if let Some(pos) = merged_widgets.iter().position(|x| x["kind"].as_str() == Some(wk)) {
                    merged_widgets[pos] = w;
                } else {
                    merged_widgets.push(w);
                }
            }

            // 更新落盘并 SSE 广播当前智能体工作流回复（hop=0 在群聊，hop>0 在该成员侧边工作流频道）
            let status = if content.starts_with("模型调用失败：") { "error" } else { "done" };
            if let Ok(conn) = state.db_lock() {
                let _ = conn.execute(
                    "UPDATE researchbot_messages SET thinking=?1, content=?2, tool_calls_json=?3, widgets_json=?4, status=?5, duration_ms=?6 WHERE id=?7",
                    params![
                        thinking, content,
                        serde_json::to_string(&traces).unwrap_or_else(|_| "[]".into()),
                        serde_json::to_string(&merged_widgets).unwrap_or_else(|_| "[]".into()),
                        status, elapsed_u128 as i64, reply_id
                    ],
                );
                crate::state::save_message_timeline(&conn, &reply_id, &timeline);
            }
            state.publish_sse(
                "message",
                json!({
                    "id": reply_id, "seq": seq, "chatKind": exec_chat_kind, "chatId": exec_chat_id, "partId": exec_part_id,
                    "senderKind": "bot", "senderId": bot_id, "senderName": bot_name,
                    "workId": work_id.as_deref().unwrap_or(""),
                    "thinking": thinking, "content": content, "toolCalls": traces, "timeline": timeline, "widgets": merged_widgets,
                    "attachments": [], "reactions": [], "usage": null, "status": status,
                    "durationMs": elapsed_u128 as i64, "createdAt": ts,
                }),
            );

            // 若本棒是在侧边工作流频道执行的，干完后将最终结果发回群聊
            if use_scoped_workflow && !epoch_changed && !content.starts_with("已按用户指令停止") {
                insert_group_bot_message(
                    &state,
                    &group_id,
                    &part_id,
                    &bot_id,
                    &bot_name,
                    work_id.as_deref().unwrap_or(""),
                    &content,
                    &merged_widgets,
                );
            }

            let delegated_in_turn = traces
                .iter()
                .any(|t| t["tool"].as_str() == Some("delegate_work") && t["status"].as_str() == Some("ok"));

            if stopped_or_err || state.current_group_epoch(&group_id) != expected_epoch {
                break;
            }

            // 更新阶段与元数据（如里程碑伴航触发则优雅刹车）
            if let Some(next_st) = decision.next_stage {
                if next_st != g.pipeline_stage {
                    if let Ok((_, _, paused)) = advance_pipeline_stage(state.clone(), &group_id, next_st, "", false) {
                        if paused {
                            break;
                        }
                    }
                }
            }
            if decision.ideation_phase.is_some()
                || decision.inc_idea_round
                || decision.inc_plan_reject
                || decision.inc_draft_reject
                || decision.reset_plan_reject
                || decision.trigger_pivot
                || decision.mark_completed
            {
                if let Ok(conn) = state.db_lock() {
                    if let Some(mut ug) = load_group_row(&conn, &group_id) {
                        if !ug.pipeline_meta.is_object() {
                            ug.pipeline_meta = json!({});
                        }
                        if let Some(ph) = decision.ideation_phase {
                            ug.pipeline_meta["ideationPhase"] = json!(ph);
                        }
                        if decision.inc_idea_round {
                            let cur = ug.pipeline_meta["ideationRound"].as_i64().unwrap_or(0);
                            ug.pipeline_meta["ideationRound"] = json!(cur + 1);
                        }
                        if decision.inc_plan_reject {
                            let cur = ug.pipeline_meta["planReviewRejects"].as_i64().unwrap_or(0);
                            ug.pipeline_meta["planReviewRejects"] = json!(cur + 1);
                        }
                        if decision.reset_plan_reject {
                            ug.pipeline_meta["planReviewRejects"] = json!(0);
                        }
                        if decision.inc_draft_reject {
                            let cur = ug.pipeline_meta["draftReviewRejects"].as_i64().unwrap_or(0);
                            ug.pipeline_meta["draftReviewRejects"] = json!(cur + 1);
                        }
                        if decision.trigger_pivot {
                            let cur = ug.pipeline_meta["pivotCount"].as_i64().unwrap_or(0);
                            ug.pipeline_meta["pivotCount"] = json!(cur + 1);
                        }
                        if decision.mark_completed {
                            ug.pipeline_stage = "completed".into();
                            ug.pipeline_meta["manuscriptReady"] = json!(true);
                        }
                        let _ = save_group_pipeline_fields(&conn, &ug);
                    }
                }
                state.publish_sse("roster", build_roster_snapshot(&state));
            }

            // 若本轮已通过 delegate_work 显式并发派活，各被委派成员已自动回复“收到”并在侧边并发执行，避免串行接力重复派发
            if delegated_in_turn {
                break;
            }

            let Some(next_role) = decision.next_role else {
                break;
            };
            if find_group_bot_by_role(&bots, &g.members, next_role).is_none() {
                break;
            }
            cur_role = next_role.to_string();
            cur_prompt = format!(
                "[接棒来自 @{bot_name}（{speaker_role}）]\n前序结论摘要：{}\n\n你的本轮接力任务：{}",
                content.chars().take(1200).collect::<String>(),
                decision.task_hint
            );
        }
        state.publish_sse("roster", build_roster_snapshot(&state));
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wait_cycle_bfs_detects_direct_and_indirect_cycles() {
        let edges = vec![
            ("chief".into(), "architect".into()),
            ("architect".into(), "engineer".into()),
        ];
        assert!(detect_wait_cycle_in_edges(&edges, "chief", "chief"));
        assert!(detect_wait_cycle_in_edges(&edges, "engineer", "chief")); // 3-hop cycle
        assert!(detect_wait_cycle_in_edges(&edges, "engineer", "architect")); // 2-hop cycle
        assert!(!detect_wait_cycle_in_edges(&edges, "chief", "scout")); // acyclic
        assert!(!detect_wait_cycle_in_edges(&edges, "architect", "critic")); // acyclic
    }

    #[test]
    fn oom_batch_downgrade_and_metric_extraction() {
        let (cmd, changed) = downgrade_batch_in_command("python train.py --batch_size 16 --grad_accum 2 --lr 1e-4");
        assert!(changed);
        assert!(cmd.contains("--batch_size 8"));
        assert!(cmd.contains("--grad_accum 4"));
        assert!(is_oom_output("RuntimeError: CUDA out of memory. Tried to allocate 2.00 GiB"));

        let out = "epoch=10 PSNR=34.52 SSIM: 0.9412\n{\"rmse\": 0.0185, \"dice\": 0.912}";
        let m = extract_metrics_from_output(out);
        assert!((m["psnr"] - 34.52).abs() < 1e-6);
        assert!((m["ssim"] - 0.9412).abs() < 1e-6);
        assert!((m["rmse"] - 0.0185).abs() < 1e-6);
        assert!((m["dice"] - 0.912).abs() < 1e-6);
    }

    #[test]
    fn research_chain_step_drives_ideation_pivot_and_approval() {
        // Critic rejects all ideas in round 0 -> bounce back to Architect (#1)
        let d1 = next_research_chain_step("hypothesis_ideation", "manuscript_draft", "full_auto", 0, 0, true, "critic", "方案撞车 [RETHINK_IDEAS]", 2);
        assert_eq!(d1.next_role, Some("architect"));
        assert!(d1.inc_idea_round);

        // Critic rejects again in round 1 -> bounce #2 allowed
        let d1_second = next_research_chain_step("hypothesis_ideation", "manuscript_draft", "full_auto", 1, 0, true, "critic", "仍撞车 [RETHINK_IDEAS]", 3);
        assert_eq!(d1_second.next_role, Some("architect"));
        assert!(d1_second.inc_idea_round);

        // Critic tries a 3rd rejection at round 2 -> FORCED CONVERGENCE to Chief!
        let d1_cap = next_research_chain_step("hypothesis_ideation", "manuscript_draft", "full_auto", 2, 0, true, "critic", "还想打回 [RETHINK_IDEAS]", 4);
        assert_eq!(d1_cap.next_role, Some("chief"));
        assert!(d1_cap.emit_pitch_card);

        // On revision round (ideation_round >= 1), Architect skips Scout and routes straight to Critic!
        let d_skip_scout = next_research_chain_step("hypothesis_ideation", "manuscript_draft", "full_auto", 1, 0, true, "architect", "已修正候选方案", 3);
        assert_eq!(d_skip_scout.next_role, Some("critic"));

        // Chief stops cleanly at hypothesis_ideation when goal=ideation
        let d2 = next_research_chain_step("hypothesis_ideation", "ideation", "full_auto", 0, 0, true, "chief", "提案就绪", 3);
        assert_eq!(d2.next_role, None);
        assert!(d2.emit_pitch_card);

        // Critic falsifies hypothesis in experiment_exec -> pivot to Architect
        let d3 = next_research_chain_step("experiment_exec", "manuscript_draft", "full_auto", 0, 0, true, "critic", "假说被证伪 [PIVOT_IDEA]", 5);
        assert_eq!(d3.next_role, Some("architect"));
        assert!(d3.trigger_pivot);

        // Critic approves manuscript -> Chief final delivery
        let d4 = next_research_chain_step("manuscript_draft", "manuscript_draft", "full_auto", 0, 0, true, "critic", "逻辑严谨 [APPROVE]", 8);
        assert_eq!(d4.next_role, Some("chief"));
    }

    #[test]
    fn experiment_plan_and_selective_members_obey_two_rejection_cap() {
        let all = ["chief", "scout", "architect", "engineer", "runner", "critic", "writer"];
        // Reject #1 and #2 bounce back to Architect (never Scout)
        let p1 = next_research_chain_step_for_members("experiment_plan", "experiment_only", "full_auto", 0, 0, 0, 0, true, &all, "critic", "缺消融 [REVISE_PLAN]", 2);
        assert_eq!(p1.next_role, Some("architect"));
        assert!(p1.inc_plan_reject);

        let p2 = next_research_chain_step_for_members("experiment_plan", "experiment_only", "full_auto", 0, 1, 0, 0, true, &all, "critic", "仍缺细节 [REVISE_PLAN]", 3);
        assert_eq!(p2.next_role, Some("architect"));
        assert!(p2.inc_plan_reject);

        // Attempt #3 at plan_review_rejects == 2 -> forced forward to Engineer!
        let p3 = next_research_chain_step_for_members("experiment_plan", "experiment_only", "full_auto", 0, 2, 0, 0, true, &all, "critic", "继续挑刺 [REVISE_PLAN]", 4);
        assert_eq!(p3.next_role, Some("engineer"));
        assert!(!p3.inc_plan_reject);

        // Selective 3-Bot squad ["chief", "architect", "engineer"] skips absent Scout/Critic/Runner cleanly
        let squad = ["chief", "architect", "engineer"];
        let s1 = next_research_chain_step_for_members("topic_scoping", "experiment_only", "full_auto", 0, 0, 0, 0, false, &squad, "chief", "启动", 0);
        assert_eq!(s1.next_role, Some("architect"));
        let s2 = next_research_chain_step_for_members("experiment_plan", "experiment_only", "full_auto", 0, 0, 0, 0, false, &squad, "architect", "方案完成", 1);
        assert_eq!(s2.next_role, Some("engineer"));
        let s3 = next_research_chain_step_for_members("experiment_exec", "experiment_only", "full_auto", 0, 0, 0, 0, false, &squad, "engineer", "代码完成", 2);
        assert_eq!(s3.next_role, Some("chief"));
    }

    #[test]
    fn booktabs_table_formats_deltas_and_skips_excluded() {
        let rows = vec![
            json!({ "branch": "baseline", "metrics": { "psnr": 32.1 }, "deltas": {}, "excluded": false }),
            json!({ "branch": "exp-3dgs", "metrics": { "psnr": 34.6 }, "deltas": { "psnr": 2.5 }, "excluded": false }),
            json!({ "branch": "bad-vetoed", "metrics": { "psnr": 99.0 }, "deltas": {}, "excluded": true }),
        ];
        let tex = build_booktabs_latex_table(&["psnr".into()], &rows, "baseline");
        assert!(tex.contains("\\toprule"));
        assert!(tex.contains("34.6000 (+2.5000)"));
        assert!(!tex.contains("bad-vetoed"));
    }

    #[test]
    fn apply_table_caption_and_label_overrides_existing_table_header() {
        let rows = vec![
            json!({ "branch": "baseline", "metrics": { "psnr": 32.1 }, "deltas": {}, "excluded": false }),
        ];
        let raw = build_booktabs_latex_table(&["psnr".into()], &rows, "baseline");
        let escaped_cap = escape_latex_caption("100% Gain & CBCT_v2 #1 {demo}");
        let safe_lbl = sanitize_latex_label("tab:cbct_v2!@#");
        let out = apply_table_caption_and_label(
            &raw,
            Some(&escaped_cap),
            "Default",
            &safe_lbl,
            true,
        );
        assert!(out.contains(r"\caption{100\% Gain \& CBCT\_v2 \#1 \{demo\}}"));
        assert!(out.contains(r"\label{tab:cbct_v2}"));
        assert!(!out.contains("Quantitative comparison across verified experimental branches."));
    }
}
