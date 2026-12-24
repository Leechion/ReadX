use crate::routes::documents::serve_file_with_range;
use crate::state::{api_err, now_iso, AppState};
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use readx_core::models::sha256_hex;
use readx_core::resolve_safe_in_dir;
use readx_latex::{LatexProjectInfo, LatexWorkspace};
use regex::Regex;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use uuid::Uuid;
use walkdir::WalkDir;

fn proj_dir(state: &AppState, id: &str) -> Result<PathBuf, String> {
    if id.is_empty() || id.contains('/') || id.contains('\\') || id == "." || id == ".." {
        return Err("项目编号非法".into());
    }
    Ok(state.cfg.latex_projects_dir().join(id))
}

fn src_dir(state: &AppState, id: &str) -> Result<PathBuf, String> {
    Ok(proj_dir(state, id)?.join("src"))
}

fn row_to_project(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": r.get::<_, String>(0)?,
        "title": r.get::<_, String>(1)?,
        "mainFile": r.get::<_, String>(2)?,
        "engine": r.get::<_, String>(3)?,
        "autoCompile": r.get::<_, i64>(4)? != 0,
        "createdAt": r.get::<_, String>(5)?,
        "updatedAt": r.get::<_, String>(6)?,
        "lastBuildId": r.get::<_, String>(7)?,
        "lastSuccessBuildId": r.get::<_, String>(8)?,
        "aiAutoFix": r.get::<_, i64>(9).unwrap_or(0) != 0,
    }))
}

fn node_kind_for_path(rel: &str, is_dir: bool) -> &'static str {
    if is_dir {
        return "dir";
    }
    let low = rel.to_lowercase();
    if low.ends_with(".tex") || low.ends_with(".sty") || low.ends_with(".cls") {
        "tex"
    } else if low.ends_with(".bib") || low.ends_with(".bst") {
        "bib"
    } else if low.ends_with(".png") || low.ends_with(".jpg") || low.ends_with(".jpeg") || low.ends_with(".pdf") || low.ends_with(".svg") || low.ends_with(".eps") {
        "image"
    } else if low.ends_with(".txt") || low.ends_with(".md") || low.ends_with(".json") || low.ends_with(".csv") {
        "text"
    } else {
        "other"
    }
}

pub async fn list_projects(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let mut projects = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT id, title, main_file, engine, auto_compile, created_at, updated_at, last_build_id, last_success_build_id, ai_auto_fix
         FROM latex_projects ORDER BY updated_at DESC",
    ) {
        if let Ok(rows) = stmt.query_map([], row_to_project) {
            for p in rows.flatten() {
                projects.push(p);
            }
        }
    }
    let total = projects.len();
    Json(json!({ "projects": projects, "total": total })).into_response()
}

pub async fn create_project(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let title = body.get("title").and_then(|v| v.as_str()).unwrap_or("未命名 LaTeX 项目").trim().to_string();
    let engine = body.get("engine").and_then(|v| v.as_str()).unwrap_or("pdflatex").trim().to_string();
    let main_file = body.get("mainFile").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()).unwrap_or("main.tex").to_string();
    let id = Uuid::new_v4().to_string();
    let now = now_iso();

    let Ok(sdir) = src_dir(&state, &id) else {
        return api_err(StatusCode::BAD_REQUEST, "非法项目 ID").into_response();
    };
    let _ = std::fs::create_dir_all(&sdir);
    let main_path = sdir.join(&main_file);
    if let Some(parent) = main_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let starter = format!(
        "\\documentclass[11pt,a4paper]{{article}}\n\\usepackage[utf8]{{inputenc}}\n\\usepackage{{amsmath,amssymb}}\n\\title{{{title}}}\n\\author{{ReadX}}\n\\date{{\\today}}\n\\begin{{document}}\n\\maketitle\n\n\\section{{Introduction}}\nWrite your manuscript here.\n\n\\end{{document}}\n"
    );
    let _ = std::fs::write(&main_path, starter);

    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "INSERT INTO latex_projects(id, title, main_file, engine, auto_compile, created_at, updated_at, last_build_id, last_success_build_id, ai_auto_fix)
             VALUES(?1, ?2, ?3, ?4, 0, ?5, ?5, '', '', 0)",
            params![id, title, main_file, engine, now],
        );
    }
    (
        StatusCode::CREATED,
        Json(json!({
            "id": id,
            "title": title,
            "mainFile": main_file,
            "engine": engine,
            "autoCompile": false,
            "aiAutoFix": false,
            "createdAt": now,
            "updatedAt": now,
            "lastBuildId": "",
            "lastSuccessBuildId": "",
        })),
    )
        .into_response()
}

pub async fn get_project(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let row = conn
        .query_row(
            "SELECT id, title, main_file, engine, auto_compile, created_at, updated_at, last_build_id, last_success_build_id, ai_auto_fix
             FROM latex_projects WHERE id = ?1",
            params![id],
            row_to_project,
        )
        .optional();
    match row {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => api_err(StatusCode::NOT_FOUND, "项目不存在").into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

pub async fn patch_project(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let now = now_iso();
    if let Ok(conn) = state.db_lock() {
        if let Some(t) = body.get("title").and_then(|v| v.as_str()) {
            let _ = conn.execute("UPDATE latex_projects SET title=?1, updated_at=?2 WHERE id=?3", params![t, now, id]);
        }
        if let Some(m) = body.get("mainFile").and_then(|v| v.as_str()) {
            let _ = conn.execute("UPDATE latex_projects SET main_file=?1, updated_at=?2 WHERE id=?3", params![m, now, id]);
        }
        if let Some(e) = body.get("engine").and_then(|v| v.as_str()) {
            let _ = conn.execute("UPDATE latex_projects SET engine=?1, updated_at=?2 WHERE id=?3", params![e, now, id]);
        }
        if let Some(a) = body.get("autoCompile").and_then(|v| v.as_bool()) {
            let _ = conn.execute("UPDATE latex_projects SET auto_compile=?1, updated_at=?2 WHERE id=?3", params![if a { 1 } else { 0 }, now, id]);
        }
        if let Some(f) = body.get("aiAutoFix").and_then(|v| v.as_bool()) {
            let _ = conn.execute("UPDATE latex_projects SET ai_auto_fix=?1, updated_at=?2 WHERE id=?3", params![if f { 1 } else { 0 }, now, id]);
        }
    }
    get_project(State(state), Path(id)).await
}

pub async fn delete_project(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute("DELETE FROM latex_projects WHERE id = ?1", params![id]);
    }
    if let Ok(dir) = proj_dir(&state, &id) {
        let _ = std::fs::remove_dir_all(dir);
    }
    Json(json!({ "deleted": true }))
}

pub async fn get_tree(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let sdir = match src_dir(&state, &id) {
        Ok(d) => d,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, e).into_response(),
    };
    let nodes = tokio::task::spawn_blocking(move || {
        let mut nodes = Vec::new();
        if sdir.is_dir() {
            for entry in WalkDir::new(&sdir).min_depth(1).into_iter().flatten() {
                let Ok(rel_path) = entry.path().strip_prefix(&sdir) else { continue };
                let rel = rel_path.to_string_lossy().replace('\\', "/");
                if rel.starts_with(".git") {
                    continue;
                }
                let is_dir = entry.file_type().is_dir();
                let meta = entry.metadata().ok();
                let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
                let mtime = meta
                    .and_then(|m| m.modified().ok())
                    .map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339())
                    .unwrap_or_default();
                let name = entry.file_name().to_string_lossy().to_string();
                nodes.push(json!({
                    "path": rel,
                    "name": name,
                    "kind": node_kind_for_path(&rel, is_dir),
                    "size": size,
                    "modifiedAt": mtime,
                }));
            }
        }
        nodes.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
        nodes
    })
    .await
    .unwrap_or_default();
    let total = nodes.len();
    Json(json!({ "nodes": nodes, "total": total })).into_response()
}

pub async fn get_index(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    static RE_BIB: OnceLock<Regex> = OnceLock::new();
    static RE_LABEL: OnceLock<Regex> = OnceLock::new();
    static RE_CITE: OnceLock<Regex> = OnceLock::new();
    static RE_REF: OnceLock<Regex> = OnceLock::new();

    let sdir = match src_dir(&state, &id) {
        Ok(d) => d,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, e).into_response(),
    };
    let payload = tokio::task::spawn_blocking(move || {
        let re_bib = RE_BIB.get_or_init(|| Regex::new(r"@\w+\s*\{\s*([^,\s\}]+)").unwrap());
        let re_label = RE_LABEL.get_or_init(|| Regex::new(r"\\label\{([^}]+)\}").unwrap());
        let re_cite = RE_CITE
            .get_or_init(|| Regex::new(r"\\cite[a-zA-Z]*\s*(?:\[[^\]]*\])*\s*\{([^}]+)\}").unwrap());
        let re_ref = RE_REF.get_or_init(|| {
            Regex::new(r"\\(?:ref|eqref|autoref|cref|Cref|pageref)\{([^}]+)\}").unwrap()
        });

        let mut citations = HashSet::new();
        let mut labels = HashSet::new();
        let mut used_citations = HashSet::new();
        let mut used_labels = HashSet::new();
        let mut scanned = 0usize;

        if sdir.is_dir() {
            for entry in WalkDir::new(&sdir).into_iter().flatten() {
                if !entry.file_type().is_file() {
                    continue;
                }
                let ext = entry
                    .path()
                    .extension()
                    .and_then(|e| e.to_str())
                    .unwrap_or("")
                    .to_lowercase();
                if ext != "tex" && ext != "bib" {
                    continue;
                }
                let Ok(txt) = std::fs::read_to_string(entry.path()) else { continue };
                scanned += 1;
                if ext == "bib" {
                    for cap in re_bib.captures_iter(&txt) {
                        citations.insert(cap[1].trim().to_string());
                    }
                } else {
                    for cap in re_label.captures_iter(&txt) {
                        labels.insert(cap[1].trim().to_string());
                    }
                    for cap in re_cite.captures_iter(&txt) {
                        for k in cap[1].split(',') {
                            let k = k.trim();
                            if !k.is_empty() {
                                used_citations.insert(k.to_string());
                            }
                        }
                    }
                    for cap in re_ref.captures_iter(&txt) {
                        used_labels.insert(cap[1].trim().to_string());
                    }
                }
            }
        }
        let missing_citations: Vec<String> = used_citations.difference(&citations).cloned().collect();
        let missing_labels: Vec<String> = used_labels.difference(&labels).cloned().collect();
        json!({
            "citations": citations.into_iter().collect::<Vec<_>>(),
            "labels": labels.into_iter().collect::<Vec<_>>(),
            "usedCitations": used_citations.into_iter().collect::<Vec<_>>(),
            "usedLabels": used_labels.into_iter().collect::<Vec<_>>(),
            "missingCitations": missing_citations,
            "missingLabels": missing_labels,
            "scannedFiles": scanned,
        })
    })
    .await
    .unwrap_or_else(|_| {
        json!({
            "citations": [],
            "labels": [],
            "usedCitations": [],
            "usedLabels": [],
            "missingCitations": [],
            "missingLabels": [],
            "scannedFiles": 0,
        })
    });
    Json(payload).into_response()
}

pub async fn get_file(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let rel = q.get("path").cloned().unwrap_or_default();
    let sdir = match src_dir(&state, &id) {
        Ok(d) => d,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, e).into_response(),
    };
    let target = match resolve_safe_in_dir(&sdir, &rel) {
        Ok(p) => p,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };
    let content = match std::fs::read_to_string(&target) {
        Ok(c) => c,
        Err(_) => return api_err(StatusCode::NOT_FOUND, "文件不存在或不是文本文件").into_response(),
    };
    let revision = sha256_hex(&content);
    let size = content.len();
    Json(json!({
        "path": rel,
        "kind": node_kind_for_path(&rel, false),
        "content": content,
        "revision": revision,
        "size": size,
    }))
    .into_response()
}

pub async fn put_file(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let rel = q
        .get("path")
        .cloned()
        .or_else(|| body.get("path").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .unwrap_or_default();
    let content = body.get("content").and_then(|v| v.as_str()).unwrap_or("");
    let sdir = match src_dir(&state, &id) {
        Ok(d) => d,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, e).into_response(),
    };
    let target = match resolve_safe_in_dir(&sdir, &rel) {
        Ok(p) => p,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };
    if let Some(parent) = target.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Err(e) = std::fs::write(&target, content) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response();
    }
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute("UPDATE latex_projects SET updated_at=?1 WHERE id=?2", params![now_iso(), id]);
    }
    Json(json!({ "revision": sha256_hex(content) })).into_response()
}

pub async fn delete_file(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let rel = q.get("path").cloned().unwrap_or_default();
    let sdir = match src_dir(&state, &id) {
        Ok(d) => d,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, e).into_response(),
    };
    let target = match resolve_safe_in_dir(&sdir, &rel) {
        Ok(p) => p,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };
    if target.is_dir() {
        let _ = std::fs::remove_dir_all(&target);
    } else {
        let _ = std::fs::remove_file(&target);
    }
    Json(json!({ "deleted": true })).into_response()
}

pub async fn get_asset(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    let rel = q.get("path").cloned().unwrap_or_default();
    let Ok(sdir) = src_dir(&state, &id) else {
        return api_err(StatusCode::BAD_REQUEST, "非法项目 ID").into_response();
    };
    let Ok(target) = resolve_safe_in_dir(&sdir, &rel) else {
        return api_err(StatusCode::BAD_REQUEST, "非法路径").into_response();
    };
    let mime = mime_guess::from_path(&target).first_or_octet_stream().to_string();
    serve_file_with_range(&target, &mime, &headers)
}

pub async fn file_ops(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let sdir = match src_dir(&state, &id) {
        Ok(d) => d,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, e).into_response(),
    };
    let op = body.get("op").and_then(|v| v.as_str()).unwrap_or("");
    let to = body.get("to").and_then(|v| v.as_str()).unwrap_or("");
    let from = body.get("from").and_then(|v| v.as_str()).unwrap_or("");
    let Ok(to_path) = resolve_safe_in_dir(&sdir, to) else {
        return api_err(StatusCode::BAD_REQUEST, "目标路径非法").into_response();
    };
    match op {
        "new-dir" => {
            let _ = std::fs::create_dir_all(&to_path);
        }
        "new-file" => {
            if let Some(p) = to_path.parent() {
                let _ = std::fs::create_dir_all(p);
            }
            let _ = std::fs::write(&to_path, "");
        }
        "rename" | "move" => {
            if let Ok(from_path) = resolve_safe_in_dir(&sdir, from) {
                if let Some(p) = to_path.parent() {
                    let _ = std::fs::create_dir_all(p);
                }
                let _ = std::fs::rename(from_path, to_path);
            }
        }
        "copy" => {
            if let Ok(from_path) = resolve_safe_in_dir(&sdir, from) {
                if let Some(p) = to_path.parent() {
                    let _ = std::fs::create_dir_all(p);
                }
                let _ = std::fs::copy(from_path, to_path);
            }
        }
        _ => {}
    }
    Json(json!({ "ok": true })).into_response()
}

pub async fn toolchains() -> impl IntoResponse {
    let tc = tokio::task::spawn_blocking(crate::routes::latex_ext::cached_detect_toolchains)
        .await
        .unwrap_or_default();
    let entry = |name: &str, ok: bool| {
        json!({
            "name": name,
            "path": if ok { name } else { "" },
            "version": if ok { "detected" } else { "" },
            "usable": ok,
            "reason": if ok { "" } else { "未在 PATH 中找到该命令" },
        })
    };
    let preferred = if tc.xelatex {
        "xelatex"
    } else if tc.lualatex {
        "lualatex"
    } else if tc.pdflatex {
        "pdflatex"
    } else {
        ""
    };
    let strategy = if preferred.is_empty() {
        "unavailable"
    } else {
        "builtin-multipass"
    };
    Json(json!({
        "engines": [
            entry("pdflatex", tc.pdflatex),
            entry("xelatex", tc.xelatex),
            entry("lualatex", tc.lualatex),
        ],
        "auxTools": [
            entry("bibtex", tc.bibtex),
            entry("biber", tc.biber),
        ],
        "preferred": preferred,
        "strategy": strategy,
        "hints": [],
    }))
}

fn resolve_build_artifact(state: &AppState, project_id: &str, raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let direct = PathBuf::from(trimmed);
    if direct.is_file() {
        return Some(direct);
    }
    if let Ok(pdir) = proj_dir(state, project_id) {
        let joined = pdir.join(trimmed);
        if joined.is_file() {
            return Some(joined);
        }
    }
    None
}

struct RawBuildRow {
    id: String,
    project_id: String,
    revision: String,
    status: String,
    reason: String,
    engine: String,
    main_file: String,
    started_at: String,
    finished_at: String,
    exit_code: i64,
    error_count: i64,
    warning_count: i64,
    log_path: String,
    pdf_path: String,
    message: String,
    diag_raw: String,
}

impl RawBuildRow {
    fn from_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: r.get(0)?,
            project_id: r.get(1)?,
            revision: r.get(2)?,
            status: r.get(3)?,
            reason: r.get(4)?,
            engine: r.get(5)?,
            main_file: r.get(6)?,
            started_at: r.get(7)?,
            finished_at: r.get(8)?,
            exit_code: r.get(9)?,
            error_count: r.get(10)?,
            warning_count: r.get(11)?,
            log_path: r.get(12)?,
            pdf_path: r.get(13)?,
            message: r.get(14)?,
            diag_raw: r.get::<_, Option<String>>(15)?.unwrap_or_else(|| "[]".into()),
        })
    }

    fn into_json(self, state: &AppState) -> Value {
        let diagnostics: Value = serde_json::from_str(&self.diag_raw).unwrap_or_else(|_| json!([]));
        let has_pdf = resolve_build_artifact(state, &self.project_id, &self.pdf_path).is_some();
        let has_log = resolve_build_artifact(state, &self.project_id, &self.log_path).is_some();
        json!({
            "id": self.id,
            "projectId": self.project_id,
            "revision": self.revision,
            "status": self.status,
            "reason": self.reason,
            "engine": self.engine,
            "mainFile": self.main_file,
            "startedAt": self.started_at,
            "finishedAt": self.finished_at,
            "exitCode": self.exit_code,
            "errorCount": self.error_count,
            "warningCount": self.warning_count,
            "pages": 0,
            "message": self.message,
            "diagnostics": diagnostics,
            "hasPdf": has_pdf,
            "hasLog": has_log,
            "stale": false,
            "missingCitations": [],
            "missingReferences": [],
        })
    }
}

pub async fn list_builds(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let raw_rows: Vec<RawBuildRow> = {
        let conn = match state.db_lock() {
            Ok(c) => c,
            Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        let mut collected = Vec::new();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT id, project_id, revision, status, reason, engine, main_file, started_at, finished_at, exit_code, error_count, warning_count, log_path, pdf_path, message, diagnostics
             FROM latex_builds WHERE project_id = ?1 ORDER BY started_at DESC LIMIT 30",
        ) {
            if let Ok(rows) = stmt.query_map(params![id], RawBuildRow::from_row) {
                collected.extend(rows.flatten());
            }
        }
        collected
    };
    let builds: Vec<Value> = raw_rows.into_iter().map(|r| r.into_json(&state)).collect();
    let total = builds.len();
    Json(json!({ "builds": builds, "total": total })).into_response()
}

pub async fn start_build(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> impl IntoResponse {
    let (title, main_file, default_engine) = {
        let Ok(conn) = state.db_lock() else {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, "DB 锁失败").into_response();
        };
        let row = conn
            .query_row(
                "SELECT title, main_file, engine FROM latex_projects WHERE id = ?1",
                params![id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)),
            )
            .optional()
            .ok()
            .flatten();
        match row {
            Some(v) => v,
            None => return api_err(StatusCode::NOT_FOUND, "项目不存在").into_response(),
        }
    };
    let engine = body
        .and_then(|Json(v)| v.get("engine").and_then(|e| e.as_str()).map(|s| s.to_string()))
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(default_engine);
    let root = state.cfg.latex_projects_dir();
    let proj_info = LatexProjectInfo {
        id: id.clone(),
        title,
        main_file: main_file.clone(),
        engine: engine.clone(),
        root_dir: root.join(&id),
    };
    let started_at = now_iso();
    let compiled = tokio::task::spawn_blocking(move || {
        LatexWorkspace::new(root).and_then(|ws| ws.compile(&proj_info))
    })
    .await;

    match compiled {
        Ok(Ok(res)) => {
            let finished_at = now_iso();
            let status = if res.success { "succeeded" } else { "failed" };
            let diags: Vec<Value> = res
                .diagnostics
                .iter()
                .map(|d| {
                    json!({
                        "severity": d.severity,
                        "file": d.file,
                        "line": d.line,
                        "message": d.message,
                    })
                })
                .collect();
            let err_cnt = res.diagnostics.iter().filter(|d| d.severity == "error").count() as i64;
            let warn_cnt = res.diagnostics.iter().filter(|d| d.severity == "warning").count() as i64;
            let pdf_str = res.pdf_path.as_ref().map(|p| p.display().to_string()).unwrap_or_default();
            let log_dir = state
                .cfg
                .latex_projects_dir()
                .join(&id)
                .join("build")
                .join(&res.build_id);
            let _ = std::fs::create_dir_all(&log_dir);
            let log_path = log_dir.join("build.log");
            let _ = std::fs::write(&log_path, &res.log_excerpt);
            let build_msg = if res.success {
                format!("编译成功（{} 趟，{} ms）", res.pass_count, res.elapsed_ms)
            } else {
                format!("编译失败（退出码 {}，{} 个错误）", res.exit_code, err_cnt)
            };

            if let Ok(conn) = state.db_lock() {
                let _ = conn.execute(
                    "INSERT OR REPLACE INTO latex_builds(id, project_id, revision, status, reason, engine, main_file, started_at, finished_at, exit_code, error_count, warning_count, log_path, pdf_path, message, diagnostics)
                     VALUES(?1, ?2, '', ?3, '', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
                    params![
                        res.build_id,
                        id,
                        status,
                        res.engine_used,
                        main_file,
                        started_at,
                        finished_at,
                        res.exit_code,
                        err_cnt,
                        warn_cnt,
                        log_path.display().to_string(),
                        pdf_str,
                        build_msg,
                        serde_json::to_string(&diags).unwrap_or_else(|_| "[]".into()),
                    ],
                );
                if res.success {
                    let _ = conn.execute(
                        "UPDATE latex_projects SET last_build_id=?1, last_success_build_id=?1, updated_at=?2 WHERE id=?3",
                        params![res.build_id, finished_at, id],
                    );
                } else {
                    let _ = conn.execute(
                        "UPDATE latex_projects SET last_build_id=?1, updated_at=?2 WHERE id=?3",
                        params![res.build_id, finished_at, id],
                    );
                }
            }

            (
                StatusCode::ACCEPTED,
                Json(json!({
                    "id": res.build_id,
                    "projectId": id,
                    "revision": "",
                    "status": status,
                    "engine": res.engine_used,
                    "mainFile": main_file,
                    "startedAt": started_at,
                    "finishedAt": finished_at,
                    "exitCode": res.exit_code,
                    "errorCount": err_cnt,
                    "warningCount": warn_cnt,
                    "pages": 0,
                    "message": build_msg,
                    "diagnostics": diags,
                    "hasPdf": res.pdf_path.as_ref().map(|p| p.is_file()).unwrap_or(false),
                    "hasLog": true,
                    "stale": false,
                    "missingCitations": [],
                    "missingReferences": [],
                })),
            )
                .into_response()
        }
        Ok(Err(e)) => api_err(StatusCode::CONFLICT, e.to_string()).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

pub async fn get_build(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let row = {
        let conn = match state.db_lock() {
            Ok(c) => c,
            Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        conn.query_row(
            "SELECT id, project_id, revision, status, reason, engine, main_file, started_at, finished_at, exit_code, error_count, warning_count, log_path, pdf_path, message, diagnostics
             FROM latex_builds WHERE id = ?1",
            params![id],
            RawBuildRow::from_row,
        )
        .optional()
    };
    match row {
        Ok(Some(raw)) => Json(raw.into_json(&state)).into_response(),
        Ok(None) => api_err(StatusCode::NOT_FOUND, "构建记录不存在").into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

pub async fn build_action(
    State(state): State<Arc<AppState>>,
    Path((id, action)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let (project_id, log_path, pdf_path) = {
        let Ok(conn) = state.db_lock() else {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, "DB 锁失败").into_response();
        };
        let row = conn
            .query_row(
                "SELECT project_id, log_path, pdf_path FROM latex_builds WHERE id = ?1",
                params![id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)),
            )
            .optional()
            .ok()
            .flatten();
        match row {
            Some(v) => v,
            None => return api_err(StatusCode::NOT_FOUND, "构建记录不存在").into_response(),
        }
    };
    match action.as_str() {
        "pdf" => {
            let Some(resolved) = resolve_build_artifact(&state, &project_id, &pdf_path) else {
                return api_err(StatusCode::NOT_FOUND, "该次编译没有生成 PDF").into_response();
            };
            serve_file_with_range(&resolved, "application/pdf", &headers)
        }
        "log" => {
            let txt = resolve_build_artifact(&state, &project_id, &log_path)
                .and_then(|p| std::fs::read_to_string(p).ok())
                .unwrap_or_default();
            Json(json!({ "log": txt })).into_response()
        }
        "cancel" => Json(json!({ "cancelled": true })).into_response(),
        _ => api_err(StatusCode::NOT_FOUND, "未知构建操作").into_response(),
    }
}

pub async fn list_snapshots(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let mut snaps = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT id, project_id, note, manifest, file_count, byte_count, created_at
         FROM latex_snapshots WHERE project_id = ?1 ORDER BY created_at DESC",
    ) {
        if let Ok(rows) = stmt.query_map(params![id], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "projectId": r.get::<_, String>(1)?,
                "note": r.get::<_, String>(2)?,
                "manifest": r.get::<_, String>(3)?,
                "fileCount": r.get::<_, i64>(4)?,
                "byteCount": r.get::<_, i64>(5)?,
                "createdAt": r.get::<_, String>(6)?,
            }))
        }) {
            for s in rows.flatten() {
                snaps.push(s);
            }
        }
    }
    let total = snaps.len();
    Json(json!({ "snapshots": snaps, "total": total })).into_response()
}

pub async fn create_snapshot(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> impl IntoResponse {
    let note = body
        .and_then(|Json(v)| v.get("note").and_then(|n| n.as_str()).map(|s| s.to_string()))
        .unwrap_or_else(|| "手动快照".into());
    let root = state.cfg.latex_projects_dir();
    let proj_info = LatexProjectInfo {
        id: id.clone(),
        title: id.clone(),
        main_file: "main.tex".into(),
        engine: "pdflatex".into(),
        root_dir: root.join(&id),
    };
    let snap_res = tokio::task::spawn_blocking(move || {
        let ws = LatexWorkspace::new(root).map_err(|_| "初始化 LaTeX 工作区失败".to_string())?;
        ws.create_snapshot(&proj_info).map_err(|e| e.to_string())
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));
    match snap_res {
        Ok(snap_id) => {
            let now = now_iso();
            if let Ok(conn) = state.db_lock() {
                let _ = conn.execute(
                    "INSERT INTO latex_snapshots(id, project_id, note, manifest, file_count, byte_count, created_at)
                     VALUES(?1, ?2, ?3, '', 0, 0, ?4)",
                    params![snap_id, id, note, now],
                );
            }
            (
                StatusCode::CREATED,
                Json(json!({
                    "id": snap_id,
                    "projectId": id,
                    "note": note,
                    "manifest": "",
                    "fileCount": 0,
                    "byteCount": 0,
                    "createdAt": now,
                })),
            )
                .into_response()
        }
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

pub async fn git_status(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let Ok(dir) = proj_dir(&state, &id) else {
        return api_err(StatusCode::BAD_REQUEST, "非法项目 ID").into_response();
    };
    let (initialized, changed_files) = tokio::task::spawn_blocking(move || {
        let inspect = readx_lab::inspect_git_diff_stats(&dir);
        (inspect.is_repo, inspect.files.len())
    })
    .await
    .unwrap_or((false, 0));
    Json(json!({
        "initialized": initialized,
        "branch": "main",
        "dirty": changed_files > 0,
        "changedFiles": changed_files,
        "remote": "",
    }))
    .into_response()
}

pub async fn realtime_runtime() -> impl IntoResponse {
    Json(json!({
        "available": false,
        "installed": false,
        "engine": "unavailable",
        "message": "实时 TeX 引擎未启用，可使用「编译」按钮执行多趟本地 TeX 编译。",
    }))
}

pub async fn synctex_unavailable() -> impl IntoResponse {
    api_err(StatusCode::NOT_FOUND, "未找到 SyncTeX 定位数据")
}

pub async fn export_zip(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Response {
    let Ok(sdir) = src_dir(&state, &id) else {
        return api_err(StatusCode::BAD_REQUEST, "非法项目 ID").into_response();
    };
    let bytes = tokio::task::spawn_blocking(move || {
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut buf);
            let opts = zip::write::SimpleFileOptions::default();
            for entry in WalkDir::new(&sdir).into_iter().flatten() {
                if !entry.file_type().is_file() {
                    continue;
                }
                let Ok(rel) = entry.path().strip_prefix(&sdir) else { continue };
                let name = rel.to_string_lossy().replace('\\', "/");
                if let Ok(data) = std::fs::read(entry.path()) {
                    let _ = zw.start_file(name, opts);
                    let _ = std::io::Write::write_all(&mut zw, &data);
                }
            }
            let _ = zw.finish();
        }
        buf.into_inner()
    })
    .await
    .unwrap_or_default();
    let mut resp = Response::new(Body::from(bytes));
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/zip"),
    );
    resp
}
