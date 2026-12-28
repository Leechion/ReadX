//! 研究工作台 · 实验日志（Experiment Logs）后端路由与多服务器 SSH 增量同步引擎
//!
//! - SQLite 持久化表 `workbench_experiment_logs`
//! - 本地配图资产目录 `<data_root>/app/data/experiment-logs/assets/`
//! - 支持手工新建/编辑/上传图片，以及基于用户已配置 SSH 算力节点（`researchbot_compute_nodes`）
//!   动态增量扫描远端实验目录与拉取配图

use crate::routes::researchbot_ext::{default_local_ssh_key, expand_tilde_path, hide_console, resolve_ssh_node};
use crate::state::{api_err, now_iso, AppState};
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine;
use readx_core::resolve_safe_in_dir;
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path as StdPath, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use uuid::Uuid;

pub fn assets_dir(state: &AppState) -> PathBuf {
    state
        .cfg
        .data_root
        .join("app")
        .join("data")
        .join("experiment-logs")
        .join("assets")
}

fn ensure_assets_dir(state: &AppState) -> Result<PathBuf, String> {
    let dir = assets_dir(state);
    fs::create_dir_all(&dir).map_err(|e| format!("创建实验配图目录失败: {e}"))?;
    Ok(dir)
}

fn sanitize_slug(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if (ch == '-' || ch == '_' || ch.is_whitespace() || ch == '/' || ch == '.')
            && !prev_dash
            && !out.is_empty()
        {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        format!("exp-{}", &Uuid::new_v4().simple().to_string()[..8])
    } else {
        trimmed
    }
}

fn sanitize_asset_filename(raw: &str) -> String {
    let base = StdPath::new(raw)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("figure.png");
    let mut out = String::new();
    for ch in base.chars() {
        if ch.is_ascii_alphanumeric() || ch == '.' || ch == '_' || ch == '-' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    let clean = out.trim_matches('.').to_string();
    if clean.is_empty() {
        format!("fig-{}.png", &Uuid::new_v4().simple().to_string()[..8])
    } else {
        clean
    }
}

fn parse_json_array(raw: &str) -> Value {
    serde_json::from_str::<Value>(raw)
        .ok()
        .filter(|v| v.is_array())
        .unwrap_or_else(|| json!([]))
}

pub fn row_to_experiment(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let tags_raw: String = row.get(10)?;
    let metrics_raw: String = row.get(11)?;
    let tables_raw: String = row.get(12)?;
    let figures_raw: String = row.get(13)?;
    let pinned: i64 = row.get(16)?;
    Ok(json!({
        "id": row.get::<_, String>(0)?,
        "slug": row.get::<_, String>(1)?,
        "project": row.get::<_, String>(2)?,
        "title": row.get::<_, String>(3)?,
        "category": row.get::<_, String>(4)?,
        "status": row.get::<_, String>(5)?,
        "date": row.get::<_, String>(6)?,
        "serverHost": row.get::<_, String>(7)?,
        "remotePath": row.get::<_, String>(8)?,
        "summary": row.get::<_, String>(9)?,
        "tags": parse_json_array(&tags_raw),
        "metrics": parse_json_array(&metrics_raw),
        "tables": parse_json_array(&tables_raw),
        "figures": parse_json_array(&figures_raw),
        "bodyMd": row.get::<_, String>(14)?,
        "source": row.get::<_, String>(15)?,
        "pinned": pinned != 0,
        "createdAt": row.get::<_, String>(17)?,
        "updatedAt": row.get::<_, String>(18)?,
    }))
}

fn matches_server_filter(host: &str, filter: &str) -> bool {
    let f = filter.trim().to_lowercase();
    if f.is_empty() || f == "all" {
        return true;
    }
    let h = host.trim().to_lowercase();
    if h == f {
        return true;
    }
    if (f == "59" || f == "amax" || f.contains("59")) && h.ends_with(".59") {
        return true;
    }
    if (f == "24" || f == "3090" || f.contains("24")) && h.ends_with(".24") {
        return true;
    }
    h.contains(&f)
}

#[derive(Debug, Deserialize, Default)]
pub struct ListQuery {
    pub project: Option<String>,
    pub status: Option<String>,
    pub server: Option<String>,
    pub q: Option<String>,
}

pub fn list_experiments_internal(state: &AppState, query: &ListQuery) -> Result<Value, String> {
    let conn = state.db_lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare(
            "SELECT id, slug, project, title, category, status, experiment_date, server_host, remote_path,
                    summary, tags_json, metrics_json, tables_json, figures_json, body_md, source, pinned,
                    created_at, updated_at
             FROM workbench_experiment_logs
             ORDER BY pinned DESC, experiment_date DESC, updated_at DESC",
        )
        .map_err(|e| format!("读取实验日志失败: {e}"))?;

    let rows = stmt
        .query_map([], row_to_experiment)
        .map_err(|e| format!("查询实验日志失败: {e}"))?;

    let proj_filter = query.project.as_deref().map(str::trim).unwrap_or("");
    let status_filter = query.status.as_deref().map(str::trim).unwrap_or("");
    let server_filter = query.server.as_deref().map(str::trim).unwrap_or("");
    let q_lower = query.q.as_deref().map(|s| s.trim().to_lowercase()).unwrap_or_default();

    let mut all_items: Vec<Value> = Vec::new();
    for item in rows.flatten() {
        all_items.push(item);
    }

    let mut projects_set: Vec<String> = Vec::new();
    let mut seen_proj: HashSet<String> = HashSet::new();
    let mut server_counts: BTreeMap<String, usize> = BTreeMap::new();

    for item in &all_items {
        if let Some(p) = item["project"].as_str() {
            let pt = p.trim();
            if !pt.is_empty() && seen_proj.insert(pt.to_string()) {
                projects_set.push(pt.to_string());
            }
        }
        let sh = item["serverHost"].as_str().unwrap_or("").trim();
        if !sh.is_empty() {
            *server_counts.entry(sh.to_string()).or_insert(0) += 1;
        }
    }

    let filtered: Vec<Value> = all_items
        .into_iter()
        .filter(|item| {
            if !server_filter.is_empty() && server_filter != "all" {
                let sh = item["serverHost"].as_str().unwrap_or("");
                if !matches_server_filter(sh, server_filter) {
                    return false;
                }
            }
            if !proj_filter.is_empty() && proj_filter != "all" {
                if item["project"].as_str().unwrap_or("") != proj_filter {
                    return false;
                }
            }
            if !status_filter.is_empty() && status_filter != "all" {
                if item["status"].as_str().unwrap_or("") != status_filter {
                    return false;
                }
            }
            if !q_lower.is_empty() {
                let hay = format!(
                    "{} {} {} {} {} {} {}",
                    item["title"].as_str().unwrap_or(""),
                    item["project"].as_str().unwrap_or(""),
                    item["category"].as_str().unwrap_or(""),
                    item["summary"].as_str().unwrap_or(""),
                    item["serverHost"].as_str().unwrap_or(""),
                    item["remotePath"].as_str().unwrap_or(""),
                    item["tags"],
                )
                .to_lowercase();
                if !hay.contains(&q_lower) {
                    return false;
                }
            }
            true
        })
        .collect();

    let mut total_figures = 0usize;
    let mut completed_count = 0usize;
    let mut running_count = 0usize;
    for item in &filtered {
        if let Some(arr) = item["figures"].as_array() {
            total_figures += arr.len();
        }
        match item["status"].as_str().unwrap_or("") {
            "completed" => completed_count += 1,
            "running" => running_count += 1,
            _ => {}
        }
    }

    let servers: Vec<Value> = server_counts
        .into_iter()
        .map(|(host, count)| json!({ "host": host, "count": count }))
        .collect();

    Ok(json!({
        "ok": true,
        "experiments": filtered,
        "stats": {
            "total": filtered.len(),
            "completed": completed_count,
            "running": running_count,
            "figures": total_figures,
            "projects": projects_set,
            "servers": servers,
        }
    }))
}

pub async fn experiment_logs_list(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ListQuery>,
) -> impl IntoResponse {
    match list_experiments_internal(&state, &query) {
        Ok(val) => Json(val).into_response(),
        Err(msg) => api_err(StatusCode::INTERNAL_SERVER_ERROR, msg).into_response(),
    }
}

pub async fn experiment_logs_get(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let found: Option<Value> = conn
        .query_row(
            "SELECT id, slug, project, title, category, status, experiment_date, server_host, remote_path,
                    summary, tags_json, metrics_json, tables_json, figures_json, body_md, source, pinned,
                    created_at, updated_at
             FROM workbench_experiment_logs
             WHERE id = ?1 OR slug = ?1",
            params![id],
            row_to_experiment,
        )
        .optional()
        .unwrap_or(None);

    match found {
        Some(exp) => Json(json!({ "ok": true, "experiment": exp })).into_response(),
        None => api_err(StatusCode::NOT_FOUND, "未找到该实验日志").into_response(),
    }
}

pub fn upsert_experiment_internal(state: &AppState, body: &Value) -> Result<Value, String> {
    let req_id = body
        .get("id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let req_slug = body
        .get("slug")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(sanitize_slug);
    let req_title = body
        .get("title")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let req_project = body
        .get("project")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let req_server = body
        .get("serverHost")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let conn = state.db_lock().map_err(|e| e.to_string())?;

    // 先按 id 或显式/派生 slug 查找已有记录，确保增量更新时无损保留原有 figures/tables/metrics/tags
    let candidate_slug = req_slug.clone().or_else(|| {
        req_title.map(|t| {
            sanitize_slug(&format!(
                "{}-{}-{}",
                req_server.unwrap_or("local"),
                req_project.unwrap_or("未分组"),
                t
            ))
        })
    });

    let existing: Option<Value> = if let Some(eid) = req_id {
        conn.query_row(
            "SELECT id, slug, project, title, category, status, experiment_date, server_host, remote_path,
                    summary, tags_json, metrics_json, tables_json, figures_json, body_md, source, pinned,
                    created_at, updated_at
             FROM workbench_experiment_logs WHERE id = ?1 OR slug = ?1 LIMIT 1",
            params![eid],
            row_to_experiment,
        )
        .optional()
        .unwrap_or(None)
    } else if let Some(ref cslug) = candidate_slug {
        conn.query_row(
            "SELECT id, slug, project, title, category, status, experiment_date, server_host, remote_path,
                    summary, tags_json, metrics_json, tables_json, figures_json, body_md, source, pinned,
                    created_at, updated_at
             FROM workbench_experiment_logs WHERE slug = ?1 LIMIT 1",
            params![cslug],
            row_to_experiment,
        )
        .optional()
        .unwrap_or(None)
    } else {
        None
    };

    let now = now_iso();
    let final_slug: String;

    if let Some(cur) = existing {
        let real_id = cur["id"].as_str().unwrap_or("").to_string();
        final_slug = req_slug
            .unwrap_or_else(|| cur["slug"].as_str().unwrap_or("").to_string());
        let title = req_title
            .unwrap_or_else(|| cur["title"].as_str().unwrap_or(""))
            .trim()
            .to_string();
        if title.is_empty() {
            return Err("实验标题不能为空".into());
        }
        let project = req_project
            .unwrap_or_else(|| cur["project"].as_str().unwrap_or("未分组"))
            .to_string();
        let server_host = req_server
            .unwrap_or_else(|| cur["serverHost"].as_str().unwrap_or(""))
            .to_string();
        let category = body
            .get("category")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| cur["category"].as_str().unwrap_or("核心实验"))
            .to_string();
        let status = body
            .get("status")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| matches!(*s, "running" | "planned" | "archived" | "failed" | "completed"))
            .unwrap_or_else(|| cur["status"].as_str().unwrap_or("completed"))
            .to_string();
        let date = body
            .get("date")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| cur["date"].as_str().unwrap_or(""))
            .to_string();
        let remote_path = body
            .get("remotePath")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| cur["remotePath"].as_str().unwrap_or(""))
            .to_string();
        let summary = body
            .get("summary")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| cur["summary"].as_str().unwrap_or(""))
            .to_string();
        let body_md = body
            .get("bodyMd")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| cur["bodyMd"].as_str().unwrap_or(""))
            .to_string();
        let source = body
            .get("source")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| cur["source"].as_str().unwrap_or("manual"))
            .to_string();
        let pinned_bool = body
            .get("pinned")
            .and_then(|v| v.as_bool())
            .unwrap_or_else(|| cur["pinned"].as_bool().unwrap_or(false));
        let pinned: i64 = if pinned_bool { 1 } else { 0 };
        let tags_json = serde_json::to_string(
            body.get("tags").filter(|v| v.is_array()).unwrap_or(&cur["tags"]),
        )
        .unwrap_or_else(|_| "[]".into());
        let metrics_json = serde_json::to_string(
            body.get("metrics").filter(|v| v.is_array()).unwrap_or(&cur["metrics"]),
        )
        .unwrap_or_else(|_| "[]".into());
        let tables_json = serde_json::to_string(
            body.get("tables").filter(|v| v.is_array()).unwrap_or(&cur["tables"]),
        )
        .unwrap_or_else(|_| "[]".into());
        let figures_json = serde_json::to_string(
            body.get("figures").filter(|v| v.is_array()).unwrap_or(&cur["figures"]),
        )
        .unwrap_or_else(|_| "[]".into());

        conn.execute(
            "UPDATE workbench_experiment_logs
             SET slug=?2, project=?3, title=?4, category=?5, status=?6, experiment_date=?7,
                 server_host=?8, remote_path=?9, summary=?10, tags_json=?11, metrics_json=?12,
                 tables_json=?13, figures_json=?14, body_md=?15, source=?16, pinned=?17, updated_at=?18
             WHERE id = ?1",
            params![
                real_id, final_slug, project, title, category, status, date, server_host,
                remote_path, summary, tags_json, metrics_json, tables_json, figures_json, body_md,
                source, pinned, now
            ],
        )
        .map_err(|e| format!("更新实验日志失败: {e}"))?;
    } else {
        let title = req_title.unwrap_or("");
        if title.is_empty() {
            return Err("实验标题不能为空".into());
        }
        let id = req_id
            .map(str::to_string)
            .unwrap_or_else(|| format!("exp-{}", Uuid::new_v4().simple()));
        let project = req_project.unwrap_or("未分组");
        let server_host = req_server.unwrap_or("");
        final_slug = candidate_slug
            .unwrap_or_else(|| sanitize_slug(&format!("{server_host}-{project}-{title}")));
        let category = body
            .get("category")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("核心实验");
        let status = match body.get("status").and_then(|v| v.as_str()).unwrap_or("completed") {
            "running" | "planned" | "archived" | "failed" | "completed" => {
                body.get("status").and_then(|v| v.as_str()).unwrap_or("completed")
            }
            _ => "completed",
        };
        let date = body
            .get("date")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| chrono::Local::now().format("%Y-%m-%d").to_string());
        let remote_path = body
            .get("remotePath")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        let summary = body.get("summary").and_then(|v| v.as_str()).unwrap_or("");
        let tags_json =
            serde_json::to_string(body.get("tags").filter(|v| v.is_array()).unwrap_or(&json!([])))
                .unwrap_or_else(|_| "[]".into());
        let metrics_json = serde_json::to_string(
            body.get("metrics").filter(|v| v.is_array()).unwrap_or(&json!([])),
        )
        .unwrap_or_else(|_| "[]".into());
        let tables_json = serde_json::to_string(
            body.get("tables").filter(|v| v.is_array()).unwrap_or(&json!([])),
        )
        .unwrap_or_else(|_| "[]".into());
        let figures_json = serde_json::to_string(
            body.get("figures").filter(|v| v.is_array()).unwrap_or(&json!([])),
        )
        .unwrap_or_else(|_| "[]".into());
        let body_md = body.get("bodyMd").and_then(|v| v.as_str()).unwrap_or("");
        let source = body
            .get("source")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("manual");
        let pinned: i64 = if body.get("pinned").and_then(|v| v.as_bool()).unwrap_or(false) {
            1
        } else {
            0
        };

        conn.execute(
            "INSERT INTO workbench_experiment_logs(
                id, slug, project, title, category, status, experiment_date, server_host, remote_path,
                summary, tags_json, metrics_json, tables_json, figures_json, body_md, source, pinned,
                created_at, updated_at
             ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?18)",
            params![
                id, final_slug, project, title, category, status, date, server_host, remote_path,
                summary, tags_json, metrics_json, tables_json, figures_json, body_md, source,
                pinned, now
            ],
        )
        .map_err(|e| format!("保存实验日志失败: {e}"))?;
    }

    let saved = conn
        .query_row(
            "SELECT id, slug, project, title, category, status, experiment_date, server_host, remote_path,
                    summary, tags_json, metrics_json, tables_json, figures_json, body_md, source, pinned,
                    created_at, updated_at
             FROM workbench_experiment_logs WHERE slug = ?1",
            params![final_slug],
            row_to_experiment,
        )
        .map_err(|e| format!("读取已保存日志失败: {e}"))?;
    drop(conn);
    state.publish_sse("experiment_logs.updated", json!({ "slug": final_slug }));
    Ok(saved)
}

pub async fn experiment_logs_create(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    match upsert_experiment_internal(&state, &body) {
        Ok(saved) => Json(json!({ "ok": true, "experiment": saved })).into_response(),
        Err(msg) => {
            let code = if msg.contains("不能为空") {
                StatusCode::BAD_REQUEST
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            api_err(code, msg).into_response()
        }
    }
}

pub async fn experiment_logs_update(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let existing: Option<Value> = conn
        .query_row(
            "SELECT id, slug, project, title, category, status, experiment_date, server_host, remote_path,
                    summary, tags_json, metrics_json, tables_json, figures_json, body_md, source, pinned,
                    created_at, updated_at
             FROM workbench_experiment_logs WHERE id = ?1 OR slug = ?1",
            params![id],
            row_to_experiment,
        )
        .optional()
        .unwrap_or(None);

    let Some(cur) = existing else {
        return api_err(StatusCode::NOT_FOUND, "未找到要更新的实验日志").into_response();
    };
    let real_id = cur["id"].as_str().unwrap_or(&id).to_string();

    let project = body.get("project").and_then(|v| v.as_str()).unwrap_or(cur["project"].as_str().unwrap_or("")).trim().to_string();
    let title = body.get("title").and_then(|v| v.as_str()).unwrap_or(cur["title"].as_str().unwrap_or("")).trim().to_string();
    if title.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "实验标题不能为空").into_response();
    }
    let category = body.get("category").and_then(|v| v.as_str()).unwrap_or(cur["category"].as_str().unwrap_or("核心实验")).trim().to_string();
    let status = body.get("status").and_then(|v| v.as_str()).unwrap_or(cur["status"].as_str().unwrap_or("completed")).trim().to_string();
    let date = body.get("date").and_then(|v| v.as_str()).unwrap_or(cur["date"].as_str().unwrap_or("")).trim().to_string();
    let server_host = body.get("serverHost").and_then(|v| v.as_str()).unwrap_or(cur["serverHost"].as_str().unwrap_or("")).trim().to_string();
    let remote_path = body.get("remotePath").and_then(|v| v.as_str()).unwrap_or(cur["remotePath"].as_str().unwrap_or("")).trim().to_string();
    let summary = body.get("summary").and_then(|v| v.as_str()).unwrap_or(cur["summary"].as_str().unwrap_or("")).to_string();
    let body_md = body.get("bodyMd").and_then(|v| v.as_str()).unwrap_or(cur["bodyMd"].as_str().unwrap_or("")).to_string();
    let pinned: i64 = if body.get("pinned").and_then(|v| v.as_bool()).unwrap_or(cur["pinned"].as_bool().unwrap_or(false)) {
        1
    } else {
        0
    };
    let tags_json = serde_json::to_string(body.get("tags").filter(|v| v.is_array()).unwrap_or(&cur["tags"])).unwrap_or_else(|_| "[]".into());
    let metrics_json = serde_json::to_string(body.get("metrics").filter(|v| v.is_array()).unwrap_or(&cur["metrics"])).unwrap_or_else(|_| "[]".into());
    let tables_json = serde_json::to_string(body.get("tables").filter(|v| v.is_array()).unwrap_or(&cur["tables"])).unwrap_or_else(|_| "[]".into());
    let figures_json = serde_json::to_string(body.get("figures").filter(|v| v.is_array()).unwrap_or(&cur["figures"])).unwrap_or_else(|_| "[]".into());
    let now = now_iso();

    if let Err(e) = conn.execute(
        "UPDATE workbench_experiment_logs
         SET project=?2, title=?3, category=?4, status=?5, experiment_date=?6, server_host=?7,
             remote_path=?8, summary=?9, tags_json=?10, metrics_json=?11, tables_json=?12,
             figures_json=?13, body_md=?14, pinned=?15, updated_at=?16
         WHERE id = ?1",
        params![
            real_id, project, title, category, status, date, server_host, remote_path,
            summary, tags_json, metrics_json, tables_json, figures_json, body_md, pinned, now
        ],
    ) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("更新实验日志失败: {e}")).into_response();
    }

    let updated = conn
        .query_row(
            "SELECT id, slug, project, title, category, status, experiment_date, server_host, remote_path,
                    summary, tags_json, metrics_json, tables_json, figures_json, body_md, source, pinned,
                    created_at, updated_at
             FROM workbench_experiment_logs WHERE id = ?1",
            params![real_id],
            row_to_experiment,
        )
        .ok();
    drop(conn);
    state.publish_sse("experiment_logs.updated", json!({ "id": real_id }));
    Json(json!({ "ok": true, "experiment": updated })).into_response()
}

pub async fn experiment_logs_delete(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let n = conn
        .execute(
            "DELETE FROM workbench_experiment_logs WHERE id = ?1 OR slug = ?1",
            params![id],
        )
        .unwrap_or(0);
    drop(conn);
    state.publish_sse("experiment_logs.updated", json!({ "deleted": id }));
    Json(json!({ "ok": true, "deleted": n })).into_response()
}

pub async fn experiment_logs_asset_get(
    State(state): State<Arc<AppState>>,
    Path(file): Path<String>,
) -> Response {
    let dir = assets_dir(&state);
    let Ok(path) = resolve_safe_in_dir(&dir, &file) else {
        return api_err(StatusCode::BAD_REQUEST, "非法配图文件名").into_response();
    };
    if !path.is_file() {
        return api_err(StatusCode::NOT_FOUND, "实验配图不存在").into_response();
    }
    let Ok(bytes) = fs::read(&path) else {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, "读取实验配图失败").into_response();
    };
    let mime = match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("webp") => "image/webp",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("svg") => "image/svg+xml; charset=utf-8",
        _ => "application/octet-stream",
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, HeaderValue::from_static(mime))
        .header(header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=86400"))
        .body(Body::from(bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

pub async fn experiment_logs_asset_upload(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let data_url = body
        .get("dataUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if data_url.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "缺少图片内容").into_response();
    }
    let raw_name = body
        .get("fileName")
        .and_then(|v| v.as_str())
        .unwrap_or("figure.png");
    let caption = body
        .get("caption")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(raw_name);
    let category = body
        .get("category")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("实验配图");

    let (ext_hint, b64_part) = if let Some(idx) = data_url.find(";base64,") {
        let header_part = &data_url[..idx];
        let ext = if header_part.contains("webp") {
            "webp"
        } else if header_part.contains("jpeg") || header_part.contains("jpg") {
            "jpg"
        } else if header_part.contains("svg") {
            "svg"
        } else {
            "png"
        };
        (ext, &data_url[idx + 8..])
    } else {
        ("png", data_url)
    };

    let bytes = match base64::engine::general_purpose::STANDARD.decode(b64_part.trim()) {
        Ok(b) if !b.is_empty() && b.len() <= 20 * 1024 * 1024 => b,
        Ok(_) => return api_err(StatusCode::BAD_REQUEST, "图片大小超出限制（最大 20MB）").into_response(),
        Err(e) => return api_err(StatusCode::BAD_REQUEST, format!("图片编码无效: {e}")).into_response(),
    };

    let dir = match ensure_assets_dir(&state) {
        Ok(d) => d,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    };
    let clean_base = sanitize_asset_filename(raw_name);
    let stem = StdPath::new(&clean_base)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("fig");
    let ext = StdPath::new(&clean_base)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or(ext_hint);
    let stored_name = format!(
        "upload_{}_{}.{}",
        &Uuid::new_v4().simple().to_string()[..8],
        stem,
        str::to_ascii_lowercase(ext)
    );
    if let Err(e) = fs::write(dir.join(&stored_name), &bytes) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("写入配图失败: {e}")).into_response();
    }

    let fig_entry = json!({
        "id": format!("fig-{}", &Uuid::new_v4().simple().to_string()[..8]),
        "file": stored_name,
        "caption": caption,
        "category": category,
    });

    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let cur_figs: Option<(String, String)> = conn
        .query_row(
            "SELECT id, figures_json FROM workbench_experiment_logs WHERE id = ?1 OR slug = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .unwrap_or(None);

    let Some((real_id, figs_raw)) = cur_figs else {
        return api_err(StatusCode::NOT_FOUND, "未找到对应实验日志").into_response();
    };
    let mut arr = parse_json_array(&figs_raw).as_array().cloned().unwrap_or_default();
    arr.push(fig_entry.clone());
    let next_raw = serde_json::to_string(&arr).unwrap_or_else(|_| "[]".into());
    let now = now_iso();
    let _ = conn.execute(
        "UPDATE workbench_experiment_logs SET figures_json = ?2, updated_at = ?3 WHERE id = ?1",
        params![real_id, next_raw, now],
    );
    drop(conn);
    state.publish_sse("experiment_logs.updated", json!({ "id": real_id }));
    Json(json!({ "ok": true, "figure": fig_entry })).into_response()
}

#[derive(Debug, Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SyncSshRequest {
    /// 可选快捷目标："all" | "59" | "24" | 节点名 | IP
    pub target: Option<String>,
    pub host: Option<String>,
    pub user: Option<String>,
    pub port: Option<u16>,
    pub remote_dir: Option<String>,
    pub remote_dirs: Option<Vec<String>>,
    pub key_path: Option<String>,
}

#[derive(Debug, Clone)]
struct SyncServerPlan {
    name: String,
    host: String,
    user: String,
    port: u16,
    proxy_jump: String,
    dirs: Vec<String>,
    key_path: Option<String>,
    password: Option<String>,
}

fn dirs_for_node(node_roots: &[String]) -> Vec<String> {
    if !node_roots.is_empty() {
        node_roots.to_vec()
    } else {
        vec!["~".into()]
    }
}

fn resolve_sync_plans(state: &AppState, req: &SyncSshRequest) -> Vec<SyncServerPlan> {
    let explicit_key = req
        .key_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(expand_tilde_path)
        .or_else(default_local_ssh_key);

    let explicit_dirs: Option<Vec<String>> = req
        .remote_dirs
        .clone()
        .filter(|v| !v.is_empty())
        .or_else(|| {
            req.remote_dir
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| vec![s.to_string()])
        });

    let node_to_plan = |node: crate::routes::researchbot_ext::SshNodeConfig| -> SyncServerPlan {
        let user = req
            .user
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| node.ssh_user.trim().to_string());
        let port = req.port.unwrap_or(node.port.max(1) as u16);
        let kp = if node.auth_kind != "secret_password" && !node.auth_ref.trim().is_empty() {
            Some(expand_tilde_path(&node.auth_ref))
        } else if node.auth_kind != "secret_password" {
            explicit_key.clone()
        } else {
            None
        };
        let dirs = explicit_dirs
            .clone()
            .unwrap_or_else(|| dirs_for_node(&node.experiment_roots));
        SyncServerPlan {
            name: node.name,
            host: node.host,
            user,
            port,
            proxy_jump: node.proxy_jump,
            dirs,
            key_path: kp,
            password: node.ssh_password,
        }
    };

    if let Some(h) = req.host.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if !h.eq_ignore_ascii_case("all") {
            if let Some(node) = resolve_ssh_node(state, h) {
                return vec![node_to_plan(node)];
            }
            let dirs = explicit_dirs.unwrap_or_else(|| vec!["~".into()]);
            return vec![SyncServerPlan {
                name: h.to_string(),
                host: h.to_string(),
                user: req.user.as_deref().unwrap_or("").trim().to_string(),
                port: req.port.unwrap_or(22).max(1),
                proxy_jump: String::new(),
                dirs,
                key_path: explicit_key,
                password: None,
            }];
        }
    }

    let target = req
        .target
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("all");

    if target.eq_ignore_ascii_case("all") || target.eq_ignore_ascii_case("both") {
        return crate::routes::researchbot_ext::list_all_ssh_nodes(state)
            .into_iter()
            .map(node_to_plan)
            .collect();
    }

    if let Some(node) = resolve_ssh_node(state, target) {
        return vec![node_to_plan(node)];
    }
    Vec::new()
}

const REMOTE_SYNC_PY: &str = r#"
import os, json, sys
from datetime import datetime

raw_roots = sys.argv[1:] if len(sys.argv) > 1 else ['~']
roots = [os.path.expanduser(r) for r in raw_roots]
skip = {
    'Desktop','Documents','Downloads','Music','Pictures','Public','Templates','Videos',
    'llama.cpp','models','venv_totalseg','wheels','__pycache__','barche',
    'envs','mimiconda3','miniconda3','anaconda3','npm_cache','vscode-server','hf_download_tmp',
    'tmp','software','astra_src','venvs','bin','Cline','.cache','.local','snap',
    'cbct_lowdose65_outputs','lit_equiv','lit_restore_20261102'
}
items = []
for root in roots:
    if not os.path.isdir(root):
        continue
    for name in sorted(os.listdir(root)):
        if name.startswith('.') or name in skip:
            continue
        p = os.path.join(root, name)
        if not os.path.isdir(p):
            continue
        try:
            mt = datetime.fromtimestamp(os.path.getmtime(p)).strftime('%Y-%m-%d')
        except OSError:
            mt = ''
        readme_text = ''
        for cand in ['README.md', 'readme.md', 'README_C2RV_TTT.md', 'final_report/SUMMARY.md', 'PHASE0_PHASE1_HANDOFF.md', 'MaskCBCT_实验方案白皮书.md', 'NEED/README.md']:
            fp = os.path.join(p, cand)
            if os.path.isfile(fp):
                try:
                    with open(fp, 'r', encoding='utf-8', errors='replace') as fh:
                        readme_text = fh.read(3000)
                    break
                except OSError:
                    pass
        imgs = []
        status_snaps = []
        visited_dirs = 0
        for r, ds, fs in os.walk(p):
            visited_dirs += 1
            if visited_dirs > 48:
                ds[:] = []
                break
            ds[:] = [d for d in ds if not d.startswith('.') and d not in {'data','dataset','datasets','raw','checkpoints','ckpt','weights','venv','.venv','node_modules','__pycache__','wandb','projections','volumes','envs','third_party','cache','tmp','logs_raw'}]
            rel_r = os.path.relpath(r, p)
            depth = 0 if rel_r == '.' else rel_r.count(os.sep) + 1
            if depth >= 3:
                ds[:] = []
            elif depth == 2:
                ds[:] = [d for d in ds if any(k in d.lower() for k in ('fig','plot','report','doc','eval','summary','visual','paper'))][:12]
            elif len(ds) > 24:
                prio = [d for d in ds if any(k in d.lower() for k in ('fig','plot','report','doc','eval','summary','visual','paper','result','output'))]
                rest = [d for d in ds if d not in prio]
                ds[:] = (prio + rest)[:24]
            checked_imgs = 0
            for fn in fs[:400]:
                fl = fn.lower()
                if fl == 'status.json':
                    full = os.path.join(r, fn)
                    rel = os.path.relpath(full, p)
                    try:
                        with open(full, 'r', encoding='utf-8', errors='replace') as fh:
                            status_snaps.append({'path': rel, 'data': json.load(fh)})
                    except Exception:
                        pass
                elif checked_imgs < 24 and len(imgs) < 48 and fl.endswith(('.png', '.jpg', '.jpeg', '.webp', '.svg')):
                    checked_imgs += 1
                    full = os.path.join(r, fn)
                    rel = os.path.relpath(full, p)
                    try:
                        sz = os.path.getsize(full)
                        if 4000 <= sz <= 12000000:
                            imgs.append({'path': rel, 'size': sz, 'mtime': os.path.getmtime(full)})
                    except OSError:
                        pass
        imgs.sort(key=lambda x: x['mtime'], reverse=True)
        items.append({
            'name': name,
            'remotePath': p,
            'date': mt,
            'readme': readme_text,
            'statusSnaps': status_snaps[:6],
            'topImages': [x['path'] for x in imgs[:4]],
            'imageCount': len(imgs),
        })
print(json.dumps({'ok': True, 'roots': roots, 'projects': items}, ensure_ascii=False))
"#;

fn is_safe_ssh_token(raw: &str) -> bool {
    let s = raw.trim();
    if s.is_empty() || s.starts_with('-') || s.len() > 256 {
        return false;
    }
    s.chars().all(|c| {
        c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ':' | '@' | '[' | ']' | ',')
    })
}

pub async fn sync_ssh_internal(state: &AppState, req: SyncSshRequest) -> Result<Value, String> {
    let plans = resolve_sync_plans(state, &req);
    if plans.is_empty() {
        return Err("尚未配置任何远程 SSH 服务器，请先在「服务器管理」中添加节点或从本机 ~/.ssh/config 一键导入".into());
    }

    let assets_root = ensure_assets_dir(state)?;
    let mut total_scanned = 0usize;
    let mut total_created = 0usize;
    let mut total_updated = 0usize;
    let mut total_images = 0usize;
    let mut synced_hosts: Vec<String> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    let now = now_iso();

    for plan in plans {
        if !is_safe_ssh_token(&plan.host)
            || (!plan.user.trim().is_empty() && !is_safe_ssh_token(&plan.user))
            || (!plan.proxy_jump.trim().is_empty() && !is_safe_ssh_token(&plan.proxy_jump))
        {
            errors.push(format!("拒绝包含非法字符或选项前缀的 SSH 节点参数: {}", plan.host));
            continue;
        }

        let host_c = plan.host.clone();
        let user_c = plan.user.clone();
        let port = plan.port;
        let jump_c = plan.proxy_jump.clone();
        let dirs_c = plan.dirs.clone();
        let key_c = plan.key_path.clone();
        let pass_c = plan.password.clone();

        let scan_res = tokio::task::spawn_blocking(move || -> Result<Value, String> {
            let mut cmd = Command::new("ssh");
            hide_console(&mut cmd);
            cmd.args([
                "-o", "ConnectTimeout=10",
                "-o", "StrictHostKeyChecking=accept-new",
                "-o", "RemoteCommand=none",
                "-o", "RequestTTY=no",
                "-n",
                "-p", &port.to_string(),
            ]);
            if !jump_c.trim().is_empty() {
                cmd.args(["-J", jump_c.trim()]);
            }
            let _askpass = crate::routes::researchbot_ext::prepare_ssh_auth(
                &mut cmd,
                pass_c.as_deref(),
                key_c.as_deref(),
            );
            let target_spec = if user_c.trim().is_empty() {
                host_c.trim().to_string()
            } else {
                format!("{}@{}", user_c.trim(), host_c.trim())
            };
            let b64_script = base64::engine::general_purpose::STANDARD.encode(REMOTE_SYNC_PY.as_bytes());
            let quoted_dirs: Vec<String> = dirs_c
                .iter()
                .map(|d| format!("'{}'", d.replace('\'', "'\"'\"'")))
                .collect();
            let remote_py = format!(
                "PYTHONIOENCODING=utf-8 python3 -c 'import base64; exec(base64.b64decode(\"{b64_script}\").decode(\"utf-8\"))' {}",
                quoted_dirs.join(" ")
            );
            cmd.arg("--")
                .arg(&target_spec)
                .arg(&remote_py)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());

            let started = std::time::Instant::now();
            let mut child = cmd
                .spawn()
                .map_err(|e| format!("启动 ssh ({host_c}) 失败: {e}"))?;
            let stdout_pipe = child.stdout.take();
            let stderr_pipe = child.stderr.take();
            let out_handle = std::thread::spawn(move || {
                use std::io::Read;
                let mut buf = Vec::new();
                if let Some(mut p) = stdout_pipe {
                    let _ = p.read_to_end(&mut buf);
                }
                buf
            });
            let err_handle = std::thread::spawn(move || {
                use std::io::Read;
                let mut buf = Vec::new();
                if let Some(mut p) = stderr_pipe {
                    let _ = p.read_to_end(&mut buf);
                }
                buf
            });
            let status = loop {
                match child.try_wait() {
                    Ok(Some(st)) => break st,
                    Ok(None) => {
                        if started.elapsed() >= std::time::Duration::from_secs(45) {
                            let _ = child.kill();
                            let _ = child.wait();
                            return Err(format!("{host_c} SSH 扫描超时（>45s）"));
                        }
                        std::thread::sleep(std::time::Duration::from_millis(40));
                    }
                    Err(e) => {
                        let _ = child.kill();
                        return Err(format!("等待 {host_c} 扫描结果失败: {e}"));
                    }
                }
            };
            let out_bytes = out_handle.join().unwrap_or_default();
            let err_bytes = err_handle.join().unwrap_or_default();
            if !status.success() {
                let err = String::from_utf8_lossy(&err_bytes).trim().to_string();
                return Err(format!("{host_c} SSH 扫描失败: {err}"));
            }
            let stdout = String::from_utf8_lossy(&out_bytes);
            serde_json::from_str::<Value>(stdout.trim())
                .map_err(|e| format!("解析 {host_c} 扫描结果失败: {e}"))
        })
        .await
        .map_err(|e| format!("同步线程异常: {e}"))?;

        let scanned = match scan_res {
            Ok(v) => v,
            Err(e) => {
                errors.push(e);
                continue;
            }
        };

        synced_hosts.push(format!("{} ({})", plan.name, plan.host));
        let projects = scanned["projects"].as_array().cloned().unwrap_or_default();
        total_scanned += projects.len();

        let mut fetch_queue: Vec<(String, String)> = Vec::new();
        {
            let conn = state.db_lock().map_err(|e| e.to_string())?;
            let host_tag = plan.host.split('.').next_back().unwrap_or("srv");

            for proj in &projects {
                let name = proj["name"].as_str().unwrap_or("").trim();
                if name.is_empty() {
                    continue;
                }
                let rpath = proj["remotePath"].as_str().unwrap_or("").trim();
                let date = proj["date"].as_str().unwrap_or("").trim();
                let readme = proj["readme"].as_str().unwrap_or("");
                let snaps = proj["statusSnaps"].as_array().cloned().unwrap_or_default();
                let is_running = snaps.iter().any(|s| {
                    s["data"]["state"]
                        .as_str()
                        .is_some_and(|st| st.eq_ignore_ascii_case("running"))
                });

                let existing: Option<(String, String, String)> = conn
                    .query_row(
                        "SELECT id, status, experiment_date FROM workbench_experiment_logs
                         WHERE server_host = ?1 AND (
                             remote_path = ?2
                             OR remote_path LIKE ?3
                             OR lower(project) = lower(?4)
                             OR instr(body_md, ?2) > 0
                             OR instr(summary, ?2) > 0
                         )
                         LIMIT 1",
                        params![plan.host, rpath, format!("{rpath}%"), name],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()
                    .unwrap_or(None);

                if let Some((eid, cur_status, cur_date)) = existing {
                    let next_date = if !date.is_empty() && date > cur_date.as_str() {
                        date.to_string()
                    } else {
                        cur_date
                    };
                    let next_status = if is_running && cur_status != "completed" {
                        "running".to_string()
                    } else {
                        cur_status
                    };
                    if let Ok(changed) = conn.execute(
                        "UPDATE workbench_experiment_logs SET experiment_date=?2, status=?3, updated_at=?4 WHERE id=?1",
                        params![eid, next_date, next_status, now],
                    ) {
                        if changed > 0 {
                            total_updated += 1;
                        }
                    }
                } else {
                    let id = format!("exp-{}", Uuid::new_v4().simple());
                    let slug = sanitize_slug(&format!("srv{host_tag}-{name}"));
                    let first_summary = readme
                        .lines()
                        .map(str::trim)
                        .find(|l| !l.is_empty() && !l.starts_with('#') && !l.starts_with('>') && !l.starts_with('<'))
                        .unwrap_or("从远端服务器自动发现的新实验目录。")
                        .chars()
                        .take(220)
                        .collect::<String>();
                    let status = if is_running { "running" } else { "completed" };
                    let body_md = if readme.trim().is_empty() {
                        format!("## 目录概览\n\n- 服务器：`{}`\n- 远端路径：`{rpath}`\n- 最近更新：`{date}`\n", plan.host)
                    } else {
                        readme.to_string()
                    };
                    let mut figs: Vec<Value> = Vec::new();
                    let mut pending_fetches: Vec<(String, String)> = Vec::new();
                    if let Some(top_imgs) = proj["topImages"].as_array() {
                        for rel_v in top_imgs.iter().take(2) {
                            if let Some(rel) = rel_v.as_str() {
                                if fetch_queue.len() + pending_fetches.len() < 8 {
                                    let local_name = sanitize_asset_filename(&format!(
                                        "sync{}_{}_{}",
                                        host_tag,
                                        sanitize_slug(name),
                                        StdPath::new(rel).file_name().and_then(|s| s.to_str()).unwrap_or("img.png")
                                    ));
                                    pending_fetches.push((format!("{rpath}/{rel}"), local_name.clone()));
                                    figs.push(json!({
                                        "id": format!("fig-{}", &Uuid::new_v4().simple().to_string()[..8]),
                                        "file": local_name,
                                        "caption": rel,
                                        "category": "远端同步",
                                        "remotePath": format!("{rpath}/{rel}"),
                                    }));
                                }
                            }
                        }
                    }
                    let figs_json = serde_json::to_string(&figs).unwrap_or_else(|_| "[]".into());
                    let inserted = conn
                        .execute(
                            "INSERT INTO workbench_experiment_logs(
                                id, slug, project, title, category, status, experiment_date, server_host, remote_path,
                                summary, tags_json, metrics_json, tables_json, figures_json, body_md, source, pinned,
                                created_at, updated_at
                             ) VALUES(?1,?2,?3,?4,'远端同步',?5,?6,?7,?8,?9,'[]','[]','[]',?10,?11,?12,0,?13,?13)
                             ON CONFLICT(slug) DO NOTHING",
                            params![
                                id, slug, name, name, status, date, plan.host, rpath, first_summary,
                                figs_json, body_md, format!("ssh_{host_tag}"), now
                            ],
                        )
                        .unwrap_or(0);
                    if inserted > 0 {
                        total_created += 1;
                        fetch_queue.extend(pending_fetches);
                    }
                }
            }
        }

        if !fetch_queue.is_empty() {
            let host_f = plan.host.clone();
            let user_f = plan.user.clone();
            let jump_f = plan.proxy_jump.clone();
            let key_f = plan.key_path.clone();
            let pass_f = plan.password.clone();
            let assets_f = assets_root.clone();
            let fetched = tokio::task::spawn_blocking(move || -> usize {
                let mut ok_n = 0usize;
                for (remote_file, local_name) in fetch_queue {
                    if remote_file.contains('\0') || remote_file.contains('\n') || remote_file.contains('\r') {
                        continue;
                    }
                    let dst = assets_f.join(&local_name);
                    if dst.is_file() {
                        ok_n += 1;
                        continue;
                    }
                    let mut scp = Command::new("scp");
                    hide_console(&mut scp);
                    scp.args([
                        "-o", "ConnectTimeout=10",
                        "-o", "StrictHostKeyChecking=accept-new",
                        "-o", "RemoteCommand=none",
                        "-o", "RequestTTY=no",
                        "-P", &port.to_string(),
                    ]);
                    if !jump_f.trim().is_empty() {
                        scp.args(["-J", jump_f.trim()]);
                    }
                    let _askpass = crate::routes::researchbot_ext::prepare_ssh_auth(
                        &mut scp,
                        pass_f.as_deref(),
                        key_f.as_deref(),
                    );
                    let remote_spec = if user_f.trim().is_empty() {
                        format!("{}:{remote_file}", host_f.trim())
                    } else {
                        format!("{}@{}:{remote_file}", user_f.trim(), host_f.trim())
                    };
                    scp.arg("--")
                        .arg(remote_spec)
                        .arg(&dst)
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null());
                    if let Ok(mut child) = scp.spawn() {
                        let started = std::time::Instant::now();
                        let finished_ok = loop {
                            match child.try_wait() {
                                Ok(Some(st)) => break st.success(),
                                Ok(None) => {
                                    if started.elapsed() >= std::time::Duration::from_secs(25) {
                                        let _ = child.kill();
                                        let _ = child.wait();
                                        let _ = fs::remove_file(&dst);
                                        break false;
                                    }
                                    std::thread::sleep(std::time::Duration::from_millis(40));
                                }
                                Err(_) => {
                                    let _ = child.kill();
                                    let _ = child.wait();
                                    break false;
                                }
                            }
                        };
                        if finished_ok && dst.is_file() {
                            ok_n += 1;
                        }
                    }
                }
                ok_n
            })
            .await
            .unwrap_or(0);
            total_images += fetched;
        }
    }

    if synced_hosts.is_empty() && !errors.is_empty() {
        return Err(errors.join("；"));
    }

    state.publish_sse("experiment_logs.updated", json!({ "syncedAt": now }));
    Ok(json!({
        "ok": true,
        "host": synced_hosts.join(" + "),
        "remoteDir": synced_hosts.join(" | "),
        "scannedProjects": total_scanned,
        "created": total_created,
        "updated": total_updated,
        "syncedImages": total_images,
        "warnings": errors,
        "syncedAt": now,
    }))
}

pub async fn experiment_logs_sync_ssh(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SyncSshRequest>,
) -> impl IntoResponse {
    match sync_ssh_internal(&state, req).await {
        Ok(val) => Json(val).into_response(),
        Err(msg) => api_err(StatusCode::BAD_GATEWAY, msg).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::ServerConfig;

    #[tokio::test]
    async fn experiment_logs_crud_server_filter_and_asset_roundtrip() {
        let tmp = std::env::temp_dir().join(format!("readx-exp-log-{}", Uuid::new_v4().simple()));
        let cfg = ServerConfig {
            host: crate::state::LOOPBACK_IPV4.into(),
            port: 0,
            data_root: tmp.clone(),
            static_dir: None,
            token: "t".into(),
        };
        let state = AppState::open(cfg).expect("open state");

        let _ = experiment_logs_create(
            State(state.clone()),
            Json(json!({
                "project": "DemoNet",
                "title": "节点 A 基准测试",
                "serverHost": "10.0.0.10",
                "status": "completed",
                "date": "2026-12-23",
                "summary": "2D PSNR 50.48 dB",
                "metrics": [{"label": "2D PSNR", "value": "50.48", "unit": "dB", "highlight": true}],
                "bodyMd": "## 实验记录\n节点 A 测试"
            })),
        )
        .await;

        let _ = experiment_logs_create(
            State(state.clone()),
            Json(json!({
                "project": "TestTTT",
                "title": "节点 B 三维测试",
                "serverHost": "10.0.0.20",
                "status": "completed",
                "date": "2026-10-08",
                "summary": "3D PSNR 25.88 dB",
                "bodyMd": "## 实验记录\n节点 B 测试"
            })),
        )
        .await;

        let only_b = list_experiments_internal(
            &state,
            &ListQuery {
                server: Some("20".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(only_b["experiments"].as_array().unwrap().len(), 1);
        assert_eq!(only_b["experiments"][0]["project"], "TestTTT");
        assert_eq!(only_b["stats"]["servers"].as_array().unwrap().len(), 2);

        let exp_id = only_b["experiments"][0]["id"].as_str().unwrap().to_string();
        let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
        let up_resp = experiment_logs_asset_upload(
            State(state.clone()),
            Path(exp_id.clone()),
            Json(json!({
                "fileName": "demo.png",
                "dataUrl": format!("data:image/png;base64,{png_b64}"),
                "caption": "测试图"
            })),
        )
        .await
        .into_response();
        assert_eq!(up_resp.status(), StatusCode::OK);
        let up_bytes = axum::body::to_bytes(up_resp.into_body(), 1024 * 1024).await.unwrap();
        let up_v: Value = serde_json::from_slice(&up_bytes).unwrap();
        let file = up_v["figure"]["file"].as_str().unwrap().to_string();

        let get_asset = experiment_logs_asset_get(State(state.clone()), Path(file)).await;
        assert_eq!(get_asset.status(), StatusCode::OK);

        // 验证增量 upsert 仅传 id + summary 时不会清空已上传的配图与原有字段
        let merged = upsert_experiment_internal(
            &state,
            &json!({
                "id": exp_id,
                "summary": "更新后的结论摘要（保留配图）",
            }),
        )
        .expect("non-destructive upsert");
        assert_eq!(merged["summary"], "更新后的结论摘要（保留配图）");
        assert_eq!(merged["figures"].as_array().unwrap().len(), 1);
        assert_eq!(merged["project"], "TestTTT");

        let del_resp = experiment_logs_delete(State(state.clone()), Path(exp_id)).await.into_response();
        assert_eq!(del_resp.status(), StatusCode::OK);

        let _ = fs::remove_dir_all(&tmp);
    }
}
