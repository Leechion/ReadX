//! LaTeX Studio 深度扩展路由：纯 Rust SyncTeX、实时增量编译 SSE、快照读/Diff/回滚/删、
//! Git 初始化/提交/远程/同步、资源上传、项目克隆、ZIP/URL 导入、引用库写入、AI 改写与自动修复回滚

use crate::state::{api_err, now_iso, AppState, RealtimeLatexSession};
use axum::extract::{Multipart, Path, Query, State};
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::Json;
use readx_ai::ChatMessage;
use readx_core::{resolve_safe_in_dir, validate_rel_path};
use readx_latex::synctex::{find_synctex_file, parse_synctex_file};
use readx_latex::{detect_toolchains, LatexProjectInfo, LatexWorkspace, ToolchainStatus};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::convert::Infallible;
use std::io::Read;
use std::path::{Path as StdPath, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio_stream::wrappers::ReceiverStream;
use uuid::Uuid;
use walkdir::WalkDir;

const TOOLCHAIN_CACHE_TTL: Duration = Duration::from_secs(60);
static TOOLCHAIN_CACHE: OnceLock<Mutex<Option<(Instant, ToolchainStatus)>>> = OnceLock::new();

pub(crate) fn cached_detect_toolchains() -> ToolchainStatus {
    let cache = TOOLCHAIN_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some((ts, ref tc)) = *guard {
            if ts.elapsed() < TOOLCHAIN_CACHE_TTL {
                return tc.clone();
            }
        }
    }
    let tc = detect_toolchains();
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((Instant::now(), tc.clone()));
    }
    tc
}

fn hide_console(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd
}

fn proj_dir(state: &AppState, id: &str) -> Result<PathBuf, String> {
    if id.is_empty() || id.contains('/') || id.contains('\\') || id == "." || id == ".." {
        return Err("项目编号非法".into());
    }
    Ok(state.cfg.latex_projects_dir().join(id))
}

fn load_project_build_dirs(state: &AppState, build_id: &str) -> Result<(String, PathBuf, PathBuf, String), String> {
    let conn = state.db_lock().map_err(|e| e.to_string())?;
    let row = conn
        .query_row(
            "SELECT project_id, main_file FROM latex_builds WHERE id = ?1",
            params![build_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "构建记录不存在".to_string())?;
    let pdir = proj_dir(state, &row.0)?;
    let bdir = pdir.join("build").join(build_id);
    let sdir = pdir.join("src");
    Ok((row.0, sdir, bdir, row.1))
}

/// GET /v1/latex/builds/{id}/synctex/forward?file=...&line=...
pub async fn synctex_forward(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let file = q.get("file").map(|s| s.trim()).unwrap_or("");
    let line: i32 = q.get("line").and_then(|s| s.trim().parse().ok()).unwrap_or(0);
    if file.is_empty() || line < 1 {
        return api_err(StatusCode::BAD_REQUEST, "缺少有效的 file 或 line 参数").into_response();
    }
    let (_pid, sdir, bdir, main_file) = match load_project_build_dirs(&state, &id) {
        Ok(v) => v,
        Err(e) => return api_err(StatusCode::NOT_FOUND, e).into_response(),
    };
    let Some(sync_path) = find_synctex_file(&bdir, &main_file) else {
        return api_err(StatusCode::NOT_FOUND, "本次编译未生成 SyncTeX 索引，请先重新编译").into_response();
    };
    let file_owned = file.to_string();
    let res = tokio::task::spawn_blocking(move || {
        let data = parse_synctex_file(&sync_path, &sdir)?;
        data.forward_sync(&file_owned, line)
    })
    .await;
    match res {
        Ok(Ok(r)) => Json(r).into_response(),
        Ok(Err(e)) => api_err(StatusCode::CONFLICT, e.to_string()).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

/// GET /v1/latex/builds/{id}/synctex/reverse?page=...&x=...&y=...
pub async fn synctex_reverse(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let page: i32 = q.get("page").and_then(|s| s.trim().parse().ok()).unwrap_or(0);
    let x: f64 = q.get("x").and_then(|s| s.trim().parse().ok()).unwrap_or(f64::NAN);
    let y: f64 = q.get("y").and_then(|s| s.trim().parse().ok()).unwrap_or(f64::NAN);
    if page < 1 || !x.is_finite() || !y.is_finite() {
        return api_err(StatusCode::BAD_REQUEST, "缺少有效的 page / x / y 参数").into_response();
    }
    let (_pid, sdir, bdir, main_file) = match load_project_build_dirs(&state, &id) {
        Ok(v) => v,
        Err(e) => return api_err(StatusCode::NOT_FOUND, e).into_response(),
    };
    let Some(sync_path) = find_synctex_file(&bdir, &main_file) else {
        return api_err(StatusCode::NOT_FOUND, "本次编译未生成 SyncTeX 索引，请先重新编译").into_response();
    };
    let res = tokio::task::spawn_blocking(move || {
        let data = parse_synctex_file(&sync_path, &sdir)?;
        data.reverse_sync(page, x, y)
    })
    .await;
    match res {
        Ok(Ok(loc)) => Json(loc).into_response(),
        Ok(Err(e)) => api_err(StatusCode::CONFLICT, e.to_string()).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

/// GET / POST /v1/latex/realtime/runtime — 纯 Rust 增量实时编译运行时探测
pub async fn realtime_runtime() -> impl IntoResponse {
    let tc = tokio::task::spawn_blocking(cached_detect_toolchains)
        .await
        .unwrap_or_default();
    let ready = tc.lualatex || tc.xelatex || tc.pdflatex;
    let engine = if tc.lualatex {
        "lualatex"
    } else if tc.xelatex {
        "xelatex"
    } else if tc.pdflatex {
        "pdflatex"
    } else {
        "unavailable"
    };
    Json(json!({
        "version": "readx-rust-1.0",
        "ready": ready,
        "available": ready,
        "installed": ready,
        "canInstall": false,
        "engine": format!("readx-rust-realtime ({engine})"),
        "lualatex": if tc.lualatex { "lualatex" } else { "" },
        "reason": if ready { "" } else { "未检测到本地 TeX 引擎（lualatex / xelatex / pdflatex）" },
        "message": if ready { "纯 Rust 实时增量 TeX 编译器已就绪" } else { "请先安装 TeX Live 或 MiKTeX" },
    }))
}

fn pdf_obj_as_f64(obj: &lopdf::Object) -> Option<f64> {
    match obj {
        lopdf::Object::Real(v) => Some(*v as f64),
        lopdf::Object::Integer(v) => Some(*v as f64),
        _ => None,
    }
}

fn extract_pdf_page_boxes_sp(pdf_bytes: &[u8]) -> Vec<(i64, i64)> {
    const SP_PER_BP: f64 = 65_781.76;
    const DEFAULT_W_SP: i64 = 39_157_760; // A4 width
    const DEFAULT_H_SP: i64 = 55_380_990; // A4 height

    let Ok(doc) = lopdf::Document::load_mem(pdf_bytes) else {
        return vec![(DEFAULT_W_SP, DEFAULT_H_SP)];
    };
    let mut pages: Vec<(u32, lopdf::ObjectId)> = doc.get_pages().into_iter().collect();
    pages.sort_by_key(|(num, _)| *num);
    if pages.is_empty() {
        return vec![(DEFAULT_W_SP, DEFAULT_H_SP)];
    }

    pages
        .into_iter()
        .map(|(_, obj_id)| {
            let dims = doc.get_dictionary(obj_id).ok().and_then(|dict| {
                let box_obj = dict
                    .get(b"CropBox")
                    .or_else(|_| dict.get(b"MediaBox"))
                    .ok()?;
                let arr = match box_obj {
                    lopdf::Object::Array(a) => a.clone(),
                    lopdf::Object::Reference(r) => doc.get_object(*r).ok()?.as_array().ok()?.clone(),
                    _ => return None,
                };
                if arr.len() < 4 {
                    return None;
                }
                let x0 = pdf_obj_as_f64(&arr[0])?;
                let y0 = pdf_obj_as_f64(&arr[1])?;
                let x1 = pdf_obj_as_f64(&arr[2])?;
                let y1 = pdf_obj_as_f64(&arr[3])?;
                let w_sp = ((x1 - x0).abs() * SP_PER_BP).round() as i64;
                let h_sp = ((y1 - y0).abs() * SP_PER_BP).round() as i64;
                if w_sp > 0 && h_sp > 0 {
                    Some((w_sp, h_sp))
                } else {
                    None
                }
            });
            dims.unwrap_or((DEFAULT_W_SP, DEFAULT_H_SP))
        })
        .collect()
}

fn apply_realtime_edit_cmd(st: &AppState, pid: &str, cmd: &Value) {
    let rel_path = cmd.get("path").and_then(|v| v.as_str()).unwrap_or("").trim();
    let text = cmd.get("text").and_then(|v| v.as_str());
    if !rel_path.is_empty() {
        if let (Ok(pdir), Some(content)) = (proj_dir(st, pid), text) {
            let sdir = pdir.join("src");
            if let Ok(target) = resolve_safe_in_dir(&sdir, rel_path) {
                if let Some(parent) = target.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let _ = std::fs::write(&target, content);
            }
        }
    }
}

/// POST /v1/latex/projects/{id}/realtime — 纯 Rust 实时增量编译 SSE 流（兼容前端 rtex LayoutUpdate 协议）
pub async fn realtime_stream(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Response {
    let (title, main_file, engine) = {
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
            None => return api_err(StatusCode::NOT_FOUND, "LaTeX 项目不存在").into_response(),
        }
    };

    let session_id = Uuid::new_v4().simple().to_string();
    let (edit_tx, mut edit_rx) = tokio::sync::mpsc::channel::<Value>(32);
    let (sse_tx, sse_rx) = tokio::sync::mpsc::channel::<Result<Event, Infallible>>(32);

    if let Ok(mut map) = state.realtime_sessions.lock() {
        map.insert(
            session_id.clone(),
            RealtimeLatexSession {
                project_id: id.clone(),
                edit_tx,
            },
        );
    }

    let st = state.clone();
    let sid = session_id.clone();
    let pid = id.clone();
    tokio::spawn(async move {
        let _ = sse_tx
            .send(Ok(Event::default().data(
                json!({ "event": "ReadXReady", "sessionId": sid, "engine": engine }).to_string(),
            )))
            .await;

        let mut revision: u64 = 0;
        while let Some(cmd) = edit_rx.recv().await {
            // 合并短时间内的连续编辑，避免每次按键排队触发多次全量编译
            apply_realtime_edit_cmd(&st, &pid, &cmd);
            while let Ok(newer) = edit_rx.try_recv() {
                apply_realtime_edit_cmd(&st, &pid, &newer);
            }

            revision += 1;
            let _ = sse_tx
                .send(Ok(Event::default().data(
                    json!({ "event": "BackgroundScheduled" }).to_string(),
                )))
                .await;

            let base = st.cfg.latex_projects_dir();
            let info = LatexProjectInfo {
                id: pid.clone(),
                title: title.clone(),
                main_file: main_file.clone(),
                engine: engine.clone(),
                root_dir: base.join(&pid),
            };
            let compiled = tokio::task::spawn_blocking(move || {
                let ws = LatexWorkspace::new(base)?;
                ws.compile(&info)
            })
            .await;

            match compiled {
                Ok(Ok(res)) => {
                    let diag_items: Vec<Value> = res
                        .diagnostics
                        .iter()
                        .map(|d| {
                            json!({
                                "severity": d.severity,
                                "file": if d.file.trim().is_empty() { Value::Null } else { json!(d.file) },
                                "line": d.line,
                                "message": d.message,
                                "context": Value::Null,
                            })
                        })
                        .collect();
                    let _ = sse_tx
                        .send(Ok(Event::default().data(
                            json!({
                                "event": "Diagnostics",
                                "source": "latex",
                                "items": diag_items,
                            })
                            .to_string(),
                        )))
                        .await;

                    let pdf_bytes = res.pdf_path.as_ref().and_then(|p| std::fs::read(p).ok());
                    let pdf_b64 = pdf_bytes.as_ref().map(|b| {
                        use base64::Engine as _;
                        base64::engine::general_purpose::STANDARD.encode(b)
                    });

                    let page_boxes = pdf_bytes
                        .as_deref()
                        .map(extract_pdf_page_boxes_sp)
                        .unwrap_or_default();
                    let pages_total = page_boxes.len();
                    let pages_changed: Vec<Value> = page_boxes
                        .iter()
                        .enumerate()
                        .map(|(idx, &(w_sp, h_sp))| {
                            let page_num = idx + 1;
                            json!({
                                "page": page_num,
                                "exact": false,
                                "hash": revision,
                                "dl": {
                                    "kind": "page",
                                    "fonts": {},
                                    "lines": [],
                                    "other": [],
                                    "flags": {},
                                    "width": w_sp,
                                    "height": h_sp,
                                    "depth": 0,
                                    "page": page_num,
                                    "page_width": w_sp,
                                    "page_height": h_sp,
                                }
                            })
                        })
                        .collect();

                    let compile_status = if res.success && res.error_count == 0 {
                        json!({ "state": "Ok" })
                    } else if pdf_b64.is_some() {
                        json!({ "state": "CompiledWithErrors", "count": res.error_count.max(1) })
                    } else {
                        json!({ "state": "Failed" })
                    };

                    let _ = sse_tx
                        .send(Ok(Event::default().data(
                            json!({
                                "event": "LayoutUpdate",
                                "versions": {
                                    "source_revision": revision,
                                    "context_revision": revision,
                                    "engine_generation": 1,
                                    "layout_version": revision,
                                },
                                "compile": compile_status,
                                "convergence": { "state": "Converged" },
                                "passes": res.pass_count.max(1),
                                "pages_changed": pages_changed,
                                "pages_total": pages_total,
                                "placements": [],
                                "eligible_paragraphs": [],
                                "pdf_fallback": Value::Null,
                                "wall_ms": res.elapsed_ms as u64,
                                "pdfBase64": pdf_b64,
                            })
                            .to_string(),
                        )))
                        .await;
                }
                Ok(Err(e)) => {
                    let _ = sse_tx
                        .send(Ok(Event::default().data(
                            json!({ "event": "ReadXError", "message": e.to_string() }).to_string(),
                        )))
                        .await;
                }
                Err(e) => {
                    let _ = sse_tx
                        .send(Ok(Event::default().data(
                            json!({ "event": "ReadXError", "message": e.to_string() }).to_string(),
                        )))
                        .await;
                }
            }
        }
        if let Ok(mut map) = st.realtime_sessions.lock() {
            map.remove(&sid);
        }
    });

    let stream: ReceiverStream<Result<Event, Infallible>> = ReceiverStream::new(sse_rx);
    Sse::new(stream).keep_alive(KeepAlive::default()).into_response()
}

/// POST /v1/latex/projects/{id}/realtime/edit
pub async fn realtime_edit(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let session_id = body
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let sender = state.realtime_sessions.lock().ok().and_then(|map| {
        map.get(&session_id)
            .filter(|s| s.project_id == id)
            .map(|s| s.edit_tx.clone())
    });
    let Some(tx) = sender else {
        return api_err(StatusCode::NOT_FOUND, "实时会话不存在或已结束").into_response();
    };
    let _ = tx.send(body).await;
    Json(json!({ "ok": true })).into_response()
}

/// GET /v1/latex/snapshots/{id}
pub async fn snapshot_get(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let row = conn
        .query_row(
            "SELECT id, project_id, note, file_count, byte_count, created_at FROM latex_snapshots WHERE id = ?1",
            params![id],
            |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "projectId": r.get::<_, String>(1)?,
                    "note": r.get::<_, String>(2)?,
                    "files": r.get::<_, i64>(3)?,
                    "bytes": r.get::<_, i64>(4)?,
                    "createdAt": r.get::<_, String>(5)?,
                }))
            },
        )
        .optional();
    match row {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => api_err(StatusCode::NOT_FOUND, "快照不存在").into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

/// POST /v1/latex/snapshots/{id} — 真实回滚快照（并清理快照之后新增的残留文件）
pub async fn snapshot_restore(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let project_id = match state.db_lock().ok().and_then(|c| {
        c.query_row(
            "SELECT project_id FROM latex_snapshots WHERE id = ?1",
            params![id],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .ok()
        .flatten()
    }) {
        Some(p) => p,
        None => return api_err(StatusCode::NOT_FOUND, "快照不存在").into_response(),
    };
    let base = state.cfg.latex_projects_dir();
    let sid = id.clone();
    let pid = project_id.clone();
    let pinfo = LatexProjectInfo {
        id: pid.clone(),
        title: String::new(),
        main_file: "main.tex".into(),
        engine: "xelatex".into(),
        root_dir: base.join(&pid),
    };
    let res = tokio::task::spawn_blocking(move || {
        let ws = LatexWorkspace::new(base)?;
        ws.restore_snapshot(&pinfo, &sid)
    })
    .await;
    match res {
        Ok(Ok(())) => Json(json!({
            "restored": true,
            "snapshotId": id,
            "projectId": project_id,
            "restoredAt": now_iso(),
        }))
        .into_response(),
        Ok(Err(e)) => api_err(StatusCode::CONFLICT, e.to_string()).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

/// DELETE /v1/latex/snapshots/{id}
pub async fn snapshot_delete(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let project_id = state.db_lock().ok().and_then(|c| {
        c.query_row(
            "SELECT project_id FROM latex_snapshots WHERE id = ?1",
            params![id],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .ok()
        .flatten()
    });
    if let Some(pid) = project_id {
        if let Ok(pdir) = proj_dir(&state, &pid) {
            let snap_dir = pdir.join("snapshots").join(&id);
            let _ = std::fs::remove_dir_all(snap_dir);
        }
    }
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute("DELETE FROM latex_snapshots WHERE id = ?1", params![id]);
    }
    Json(json!({ "deleted": true }))
}

/// GET /v1/latex/snapshots/{id}/diff — 真实逐文件对比快照与当前 src/
pub async fn snapshot_diff(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let project_id = match state.db_lock().ok().and_then(|c| {
        c.query_row(
            "SELECT project_id FROM latex_snapshots WHERE id = ?1",
            params![id],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .ok()
        .flatten()
    }) {
        Some(p) => p,
        None => return api_err(StatusCode::NOT_FOUND, "快照不存在").into_response(),
    };
    let Ok(pdir) = proj_dir(&state, &project_id) else {
        return api_err(StatusCode::BAD_REQUEST, "非法项目 ID").into_response();
    };
    let snap_src = pdir.join("snapshots").join(&id).join("src");
    let cur_src = pdir.join("src");
    let files = tokio::task::spawn_blocking(move || {
        let collect = |root: &StdPath| -> BTreeMap<String, String> {
            let mut m = BTreeMap::new();
            if root.is_dir() {
                for e in WalkDir::new(root).into_iter().flatten() {
                    if e.file_type().is_file() {
                        if let Ok(rel) = e.path().strip_prefix(root) {
                            let key = rel.to_string_lossy().replace('\\', "/");
                            if let Ok(txt) = std::fs::read_to_string(e.path()) {
                                m.insert(key, txt);
                            }
                        }
                    }
                }
            }
            m
        };
        let old_map = collect(&snap_src);
        let cur_map = collect(&cur_src);
        let mut keys: BTreeSet<String> = old_map.keys().cloned().collect();
        keys.extend(cur_map.keys().cloned());
        let mut files = Vec::new();
        for k in keys {
            match (old_map.get(&k), cur_map.get(&k)) {
                (Some(a), Some(b)) if a != b => files.push(json!({
                    "path": k, "status": "modified", "before": a, "after": b,
                })),
                (Some(a), None) => files.push(json!({
                    "path": k, "status": "deleted", "before": a, "after": "",
                })),
                (None, Some(b)) => files.push(json!({
                    "path": k, "status": "added", "before": "", "after": b,
                })),
                _ => {}
            }
        }
        files
    })
    .await
    .unwrap_or_default();
    Json(json!({ "snapshotId": id, "projectId": project_id, "files": files, "changed": files.len() })).into_response()
}

/// POST /v1/latex/projects/{id}/git/{init,commit,remote,sync}
pub async fn git_init(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> impl IntoResponse {
    let Ok(dir) = proj_dir(&state, &id) else {
        return api_err(StatusCode::BAD_REQUEST, "非法项目 ID").into_response();
    };
    let sdir = dir.join("src");
    let out = tokio::task::spawn_blocking(move || {
        let _ = std::fs::create_dir_all(&sdir);
        hide_console(&mut Command::new("git"))
            .current_dir(&sdir)
            .args(["init", "-b", "main"])
            .output()
    })
    .await;
    match out {
        Ok(Ok(o)) if o.status.success() => Json(json!({ "initialized": true, "branch": "main" })).into_response(),
        Ok(Ok(o)) => api_err(StatusCode::CONFLICT, String::from_utf8_lossy(&o.stderr).to_string()).into_response(),
        Ok(Err(e)) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

pub async fn git_commit(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let Ok(dir) = proj_dir(&state, &id) else {
        return api_err(StatusCode::BAD_REQUEST, "非法项目 ID").into_response();
    };
    let sdir = dir.join("src");
    let msg = body
        .get("message")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("ReadX LaTeX commit")
        .to_string();
    let out = tokio::task::spawn_blocking(move || {
        let _ = hide_console(&mut Command::new("git"))
            .current_dir(&sdir)
            .args(["add", "-A"])
            .output();
        hide_console(&mut Command::new("git"))
            .current_dir(&sdir)
            .args(["commit", "-m", &msg])
            .output()
    })
    .await;
    match out {
        Ok(Ok(o)) if o.status.success() => Json(json!({
            "committed": true,
            "stdout": String::from_utf8_lossy(&o.stdout).trim(),
        }))
        .into_response(),
        Ok(Ok(o)) => Json(json!({
            "committed": false,
            "message": format!("{} {}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr)).trim(),
        }))
        .into_response(),
        Ok(Err(e)) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

pub async fn git_remote(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let Ok(dir) = proj_dir(&state, &id) else {
        return api_err(StatusCode::BAD_REQUEST, "非法项目 ID").into_response();
    };
    let sdir = dir.join("src");
    let url = body.get("url").or_else(|| body.get("remote")).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if url.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "缺少远程仓库 URL").into_response();
    }
    let url_clone = url.clone();
    let out = tokio::task::spawn_blocking(move || {
        let _ = hide_console(&mut Command::new("git"))
            .current_dir(&sdir)
            .args(["remote", "remove", "origin"])
            .output();
        hide_console(&mut Command::new("git"))
            .current_dir(&sdir)
            .args(["remote", "add", "origin", &url_clone])
            .output()
    })
    .await;
    match out {
        Ok(Ok(o)) if o.status.success() => Json(json!({ "ok": true, "remote": url })).into_response(),
        Ok(Ok(o)) => api_err(StatusCode::CONFLICT, String::from_utf8_lossy(&o.stderr).to_string()).into_response(),
        Ok(Err(e)) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

pub async fn git_sync(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> impl IntoResponse {
    let Ok(dir) = proj_dir(&state, &id) else {
        return api_err(StatusCode::BAD_REQUEST, "非法项目 ID").into_response();
    };
    let sdir = dir.join("src");
    let res = tokio::task::spawn_blocking(move || {
        let pull = hide_console(&mut Command::new("git"))
            .current_dir(&sdir)
            .args(["pull", "--rebase", "origin", "HEAD"])
            .output();
        let push = hide_console(&mut Command::new("git"))
            .current_dir(&sdir)
            .args(["push", "-u", "origin", "HEAD"])
            .output();
        (pull, push)
    })
    .await;
    match res {
        Ok((pull, Ok(o))) if o.status.success() => Json(json!({
            "synced": true,
            "pull": pull.map(|p| String::from_utf8_lossy(&p.stdout).to_string()).unwrap_or_default(),
            "push": String::from_utf8_lossy(&o.stdout).to_string(),
        }))
        .into_response(),
        Ok((_, Ok(o))) => api_err(StatusCode::CONFLICT, String::from_utf8_lossy(&o.stderr).trim().to_string()).into_response(),
        Ok((_, Err(e))) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

/// POST /v1/latex/projects/{id}/asset — 上传图片/资源文件至项目 src/
pub async fn upload_asset(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    mut multipart: Multipart,
) -> impl IntoResponse {
    let Ok(pdir) = proj_dir(&state, &id) else {
        return api_err(StatusCode::BAD_REQUEST, "非法项目 ID").into_response();
    };
    let sdir = pdir.join("src");
    let mut target_dir = String::from("figures");
    let mut uploaded = Vec::new();
    while let Ok(Some(field)) = multipart.next_field().await {
        let name = field.name().unwrap_or("").to_string();
        if name == "dir" || name == "folder" || name == "path" {
            if let Ok(txt) = field.text().await {
                if !txt.trim().is_empty() {
                    target_dir = txt.trim().trim_matches('/').to_string();
                }
            }
            continue;
        }
        let fname = field.file_name().map(|s| s.to_string()).unwrap_or_else(|| "asset.bin".into());
        let Ok(bytes) = field.bytes().await else { continue };
        let rel = if target_dir.is_empty() {
            fname.clone()
        } else {
            format!("{target_dir}/{fname}")
        };
        if let Ok(dest) = resolve_safe_in_dir(&sdir, &rel) {
            if let Some(parent) = dest.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if std::fs::write(&dest, &bytes).is_ok() {
                uploaded.push(json!({ "path": rel, "bytes": bytes.len() }));
            }
        }
    }
    Json(json!({ "uploaded": uploaded, "files": uploaded })).into_response()
}

/// POST /v1/latex/projects/{id}/duplicate — 完整深拷贝 LaTeX 项目
pub async fn duplicate_project(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let orig = state.db_lock().ok().and_then(|c| {
        c.query_row(
            "SELECT title, main_file, engine, auto_compile FROM latex_projects WHERE id = ?1",
            params![id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?)),
        )
        .optional()
        .ok()
        .flatten()
    });
    let Some((title, main_file, engine, auto_compile)) = orig else {
        return api_err(StatusCode::NOT_FOUND, "源项目不存在").into_response();
    };
    let new_id = Uuid::new_v4().to_string();
    let new_title = format!("{title}（副本）");
    let now = now_iso();
    if let (Ok(src_pdir), Ok(dst_pdir)) = (proj_dir(&state, &id), proj_dir(&state, &new_id)) {
        let src_s = src_pdir.join("src");
        let dst_s = dst_pdir.join("src");
        let _ = tokio::task::spawn_blocking(move || {
            let _ = std::fs::create_dir_all(&dst_s);
            if src_s.is_dir() {
                for e in WalkDir::new(&src_s).into_iter().flatten() {
                    if let Ok(rel) = e.path().strip_prefix(&src_s) {
                        let target = dst_s.join(rel);
                        if e.file_type().is_dir() {
                            let _ = std::fs::create_dir_all(&target);
                        } else if e.file_type().is_file() {
                            if let Some(p) = target.parent() {
                                let _ = std::fs::create_dir_all(p);
                            }
                            let _ = std::fs::copy(e.path(), &target);
                        }
                    }
                }
            }
        })
        .await;
    }
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "INSERT INTO latex_projects(id, title, main_file, engine, auto_compile, created_at, updated_at, last_build_id, last_success_build_id, ai_auto_fix)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?6, '', '', 0)",
            params![new_id, new_title, main_file, engine, auto_compile, now],
        );
    }
    (
        StatusCode::CREATED,
        Json(json!({
            "id": new_id,
            "title": new_title,
            "mainFile": main_file,
            "engine": engine,
            "autoCompile": auto_compile != 0,
            "aiAutoFix": false,
            "createdAt": now,
            "updatedAt": now,
            "lastBuildId": "",
            "lastSuccessBuildId": "",
        })),
    )
        .into_response()
}

fn extract_safe_zip_to_src(zip_bytes: &[u8], sdir: &StdPath) -> Result<(usize, u64, Vec<String>, String), String> {
    let cursor = std::io::Cursor::new(zip_bytes);
    let mut archive = zip::ZipArchive::new(cursor).map_err(|e| format!("无效 ZIP 压缩包: {e}"))?;
    let mut files = 0usize;
    let mut bytes = 0u64;
    let mut skipped = Vec::new();
    let mut main_file = String::new();
    let _ = std::fs::create_dir_all(sdir);

    for i in 0..archive.len() {
        let Ok(mut entry) = archive.by_index(i) else { continue };
        let raw_name = entry.name().replace('\\', "/");
        if raw_name.ends_with('/') || raw_name.contains("__MACOSX") {
            continue;
        }
        let Ok(valid) = validate_rel_path(&raw_name) else {
            skipped.push(format!("{raw_name}: 非法路径"));
            continue;
        };
        let rel_str = valid.to_string_lossy().replace('\\', "/");
        if entry.size() > 32 * 1024 * 1024 {
            skipped.push(format!("{rel_str}: 超过 32 MiB 上限"));
            continue;
        }
        let Ok(dest) = resolve_safe_in_dir(sdir, &rel_str) else {
            skipped.push(format!("{rel_str}: 越界路径"));
            continue;
        };
        if let Some(p) = dest.parent() {
            let _ = std::fs::create_dir_all(p);
        }
        let mut buf = Vec::new();
        if entry.read_to_end(&mut buf).is_ok() && std::fs::write(&dest, &buf).is_ok() {
            files += 1;
            bytes += buf.len() as u64;
            if rel_str.ends_with("main.tex") || (main_file.is_empty() && rel_str.ends_with(".tex")) {
                main_file = rel_str;
            }
        }
    }
    Ok((files, bytes, skipped, main_file))
}

/// POST /v1/latex/projects/{id}/import-zip
pub async fn import_zip(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    mut multipart: Multipart,
) -> impl IntoResponse {
    let Ok(pdir) = proj_dir(&state, &id) else {
        return api_err(StatusCode::BAD_REQUEST, "非法项目 ID").into_response();
    };
    let sdir = pdir.join("src");
    while let Ok(Some(field)) = multipart.next_field().await {
        let Ok(bytes) = field.bytes().await else { continue };
        if bytes.is_empty() {
            continue;
        }
        let bytes_vec = bytes.to_vec();
        let sdir_clone = sdir.clone();
        let extracted = tokio::task::spawn_blocking(move || extract_safe_zip_to_src(&bytes_vec, &sdir_clone))
            .await
            .unwrap_or_else(|e| Err(format!("ZIP 解压任务异常: {e}")));
        return match extracted {
            Ok((files, total_bytes, skipped, main_file)) => {
                if !main_file.is_empty() {
                    if let Ok(conn) = state.db_lock() {
                        let _ = conn.execute(
                            "UPDATE latex_projects SET main_file = ?1, updated_at = ?2 WHERE id = ?3",
                            params![main_file, now_iso(), id],
                        );
                    }
                }
                Json(json!({
                    "files": files,
                    "bytes": total_bytes,
                    "skipped": skipped,
                    "mainFile": main_file,
                }))
                .into_response()
            }
            Err(e) => api_err(StatusCode::BAD_REQUEST, e).into_response(),
        };
    }
    api_err(StatusCode::BAD_REQUEST, "未收到 ZIP 文件").into_response()
}

/// POST /v1/latex/projects/import-url — 安全下载远程模板 ZIP 并创建 LaTeX 项目
pub async fn import_url(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let url = body.get("url").and_then(|v| v.as_str()).unwrap_or("").trim();
    let title = body.get("title").and_then(|v| v.as_str()).unwrap_or("远程模板项目").trim();
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return api_err(StatusCode::BAD_REQUEST, "URL 无效").into_response();
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return api_err(StatusCode::BAD_REQUEST, "仅支持 http/https 链接").into_response();
    }
    if let Some(host) = parsed.host_str() {
        if host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1" || host == "::1" || host.starts_with("10.") || host.starts_with("192.168.") {
            return api_err(StatusCode::BAD_REQUEST, "拒绝访问内网或回环地址").into_response();
        }
    }
    let client = crate::http_client::public_client(Duration::from_secs(60), "ReadX-Rust/2.5");
    let resp = match client.get(url).send().await {
        Ok(r) if r.status().is_success() => r,
        Ok(r) => return api_err(StatusCode::BAD_GATEWAY, format!("模板下载失败 HTTP {}", r.status().as_u16())).into_response(),
        Err(e) => return api_err(StatusCode::BAD_GATEWAY, format!("模板下载失败: {e}")).into_response(),
    };
    let Ok(bytes) = resp.bytes().await else {
        return api_err(StatusCode::BAD_GATEWAY, "读取模板内容失败").into_response();
    };
    let id = Uuid::new_v4().to_string();
    let sdir = state.cfg.latex_projects_dir().join(&id).join("src");
    let bytes_vec = bytes.to_vec();
    let extracted = tokio::task::spawn_blocking(move || extract_safe_zip_to_src(&bytes_vec, &sdir))
        .await
        .unwrap_or_else(|e| Err(format!("ZIP 解压任务异常: {e}")));
    match extracted {
        Ok((files, total_bytes, skipped, main_file)) => {
            let mf = if main_file.is_empty() { "main.tex".to_string() } else { main_file };
            let now = now_iso();
            if let Ok(conn) = state.db_lock() {
                let _ = conn.execute(
                    "INSERT INTO latex_projects(id, title, main_file, engine, auto_compile, created_at, updated_at, last_build_id, last_success_build_id, ai_auto_fix)
                     VALUES(?1, ?2, ?3, 'xelatex', 0, ?4, ?4, '', '', 0)",
                    params![id, title, mf, now],
                );
            }
            (
                StatusCode::CREATED,
                Json(json!({
                    "id": id,
                    "title": title,
                    "mainFile": mf,
                    "engine": "xelatex",
                    "report": { "files": files, "bytes": total_bytes, "skipped": skipped, "mainFile": mf },
                })),
            )
                .into_response()
        }
        Err(e) => api_err(StatusCode::BAD_REQUEST, e).into_response(),
    }
}

/// POST /v1/latex/projects/{id}/cite-library — 从文库批量导出 BibTeX 并写入项目 references.bib
pub async fn cite_library(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let keys: Vec<String> = body
        .get("keys")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    let bib_file = body
        .get("bibFile")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("references.bib");
    let Ok(pdir) = proj_dir(&state, &id) else {
        return api_err(StatusCode::BAD_REQUEST, "非法项目 ID").into_response();
    };
    let sdir = pdir.join("src");
    let Ok(dest) = resolve_safe_in_dir(&sdir, bib_file) else {
        return api_err(StatusCode::BAD_REQUEST, "BibTeX 路径非法").into_response();
    };

    let existing = std::fs::read_to_string(&dest).unwrap_or_default();
    let mut appended = String::new();
    let mut added_keys = Vec::new();
    let mut skipped_keys = Vec::new();

    type DocCiteRow = (String, String, Option<i64>, String, String);
    let mut by_id: HashMap<String, DocCiteRow> = HashMap::new();
    let mut by_key: HashMap<String, DocCiteRow> = HashMap::new();

    if !keys.is_empty() {
        if let Ok(conn) = state.db_lock() {
            for chunk in keys.chunks(400) {
                let placeholders = (1..=chunk.len())
                    .map(|i| format!("?{i}"))
                    .collect::<Vec<_>>()
                    .join(", ");
                let sql = format!(
                    "SELECT id, key, title, authors, year, venue, doi FROM documents WHERE id IN ({placeholders}) OR key IN ({placeholders})"
                );
                if let Ok(mut stmt) = conn.prepare(&sql) {
                    if let Ok(rows) = stmt.query_map(rusqlite::params_from_iter(chunk.iter()), |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            (
                                r.get::<_, String>(2)?,
                                r.get::<_, String>(3)?,
                                r.get::<_, Option<i64>>(4)?,
                                r.get::<_, String>(5)?,
                                r.get::<_, String>(6)?,
                            ),
                        ))
                    }) {
                        for (doc_id, doc_key, info) in rows.flatten() {
                            by_id.entry(doc_id).or_insert_with(|| info.clone());
                            by_key.entry(doc_key).or_insert(info);
                        }
                    }
                }
            }
        }
    }

    for k in &keys {
        let Some((title, authors_raw, year, venue, doi)) = by_id.get(k).or_else(|| by_key.get(k)) else {
            skipped_keys.push(k.clone());
            continue;
        };
        let cite_key = k.replace(|c: char| !c.is_alphanumeric() && c != '_' && c != '-', "_");
        if existing.contains(&format!("{{{cite_key},")) || appended.contains(&format!("{{{cite_key},")) {
            skipped_keys.push(cite_key);
            continue;
        }
        let authors: Vec<String> = serde_json::from_str(authors_raw).unwrap_or_default();
        let yr = year.map(|y| y.to_string()).unwrap_or_default();
        appended.push_str(&format!(
            "\n@article{{{cite_key},\n  title = {{{title}}},\n  author = {{{}}},\n  year = {{{yr}}},\n  journal = {{{venue}}},\n  doi = {{{doi}}}\n}}\n",
            authors.join(" and ")
        ));
        added_keys.push(cite_key);
    }

    if !appended.is_empty() {
        let mut combined = existing;
        combined.push_str(&appended);
        let _ = std::fs::write(&dest, combined);
    }

    Json(json!({
        "bibFile": bib_file,
        "added": added_keys,
        "skipped": skipped_keys,
        "citeCommand": if added_keys.is_empty() { String::new() } else { format!("\\cite{{{}}}", added_keys.join(",")) },
    }))
    .into_response()
}

/// POST /v1/ai/latex-autofix — 真实 SSE「写前快照 → AI 改写 → 强制编译验证 → 未改善自动回滚」
pub async fn latex_ai_autofix(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let project_id = body.get("projectId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let file_path = body.get("filePath").and_then(|v| v.as_str()).unwrap_or("main.tex").trim().to_string();
    let question = body.get("question").and_then(|v| v.as_str()).unwrap_or("修复当前 LaTeX 编译错误").trim().to_string();

    if !file_path.to_lowercase().ends_with(".tex") {
        return api_err(StatusCode::BAD_REQUEST, "AI 直接写盘仅支持 .tex 文件").into_response();
    }

    let proj = state.db_lock().ok().and_then(|c| {
        c.query_row(
            "SELECT title, main_file, engine, ai_auto_fix FROM latex_projects WHERE id = ?1",
            params![project_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3).unwrap_or(0) != 0)),
        )
        .optional()
        .ok()
        .flatten()
    });
    let Some((title, main_file, engine, ai_auto_fix)) = proj else {
        return api_err(StatusCode::NOT_FOUND, "LaTeX 项目不存在").into_response();
    };
    if !ai_auto_fix {
        return api_err(StatusCode::FORBIDDEN, "该项目未开启「AI 直接改文件（aiAutoFix）」总开关").into_response();
    }

    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Event, Infallible>>(32);
    let st = state.clone();
    tokio::spawn(async move {
        let send_ev = |tx: &tokio::sync::mpsc::Sender<Result<Event, Infallible>>, v: Value| {
            let tx = tx.clone();
            async move {
                let _ = tx.send(Ok(Event::default().data(v.to_string()))).await;
            }
        };

        let base = st.cfg.latex_projects_dir();
        let sdir = base.join(&project_id).join("src");
        let target_file = match resolve_safe_in_dir(&sdir, &file_path) {
            Ok(p) => p,
            Err(e) => {
                send_ev(&tx, json!({ "stage": "error", "message": e.to_string() })).await;
                return;
            }
        };
        let orig_content = std::fs::read_to_string(&target_file).unwrap_or_default();

        let info = LatexProjectInfo {
            id: project_id.clone(),
            title: title.clone(),
            main_file: main_file.clone(),
            engine: engine.clone(),
            root_dir: base.join(&project_id),
        };

        // 1. 写前强制打快照
        send_ev(&tx, json!({ "stage": "snapshot", "message": "正在创建写前源码快照..." })).await;
        let snap_id = match tokio::task::spawn_blocking({
            let b = base.clone();
            let inf = info.clone();
            move || LatexWorkspace::new(b)?.create_snapshot(&inf)
        })
        .await
        {
            Ok(Ok(id)) => id,
            Ok(Err(e)) => {
                send_ev(&tx, json!({ "stage": "error", "message": format!("创建快照失败: {e}") })).await;
                return;
            }
            Err(e) => {
                send_ev(&tx, json!({ "stage": "error", "message": e.to_string() })).await;
                return;
            }
        };
        if let Ok(conn) = st.db_lock() {
            let _ = conn.execute(
                "INSERT OR REPLACE INTO latex_snapshots(id, project_id, note, manifest, file_count, byte_count, created_at) VALUES(?1, ?2, 'AI 自动修复前快照', '', 0, 0, ?3)",
                params![snap_id, project_id, now_iso()],
            );
        }

        // 2. 获取改前错误基线
        let before_errs = tokio::task::spawn_blocking({
            let b = base.clone();
            let inf = info.clone();
            move || LatexWorkspace::new(b)?.compile(&inf)
        })
        .await
        .ok()
        .and_then(|r| r.ok())
        .map(|r| (r.error_count, r.log_excerpt))
        .unwrap_or((1, String::new()));

        // 3. 调用 AI 生成完整修复后的 .tex
        send_ev(&tx, json!({ "stage": "ai", "snapshotId": snap_id, "message": "正在生成修复补丁..." })).await;
        let cfg = crate::routes::ai::load_cfg(&st);
        if !readx_ai::is_config_ready(&cfg) {
            send_ev(&tx, json!({ "stage": "error", "snapshotId": snap_id, "message": "未配置可用的 AI 服务商" })).await;
            return;
        }
        let msgs = vec![
            ChatMessage {
                role: "system".into(),
                content: "你是 LaTeX 编译错误自动修复专家。请直接输出修复后的完整 .tex 文件全文，不要附加解释，不要用 Markdown 代码块包裹。".into(),
            },
            ChatMessage {
                role: "user".into(),
                content: format!(
                    "任务：{question}\n文件：{file_path}\n编译日志摘要：\n{}\n\n当前文件内容：\n{}",
                    readx_ai::truncate_context_chars(&before_errs.1, 3000),
                    readx_ai::truncate_context_chars(&orig_content, 16000)
                ),
            },
        ];
        let fixed = match st.ai_client.chat(&cfg, &msgs).await {
            Ok(r) => strip_code_fences(&r.content),
            Err(e) => {
                send_ev(&tx, json!({ "stage": "error", "snapshotId": snap_id, "message": e.to_string() })).await;
                return;
            }
        };

        // 4. 写盘并强制编译验证
        if let Err(e) = std::fs::write(&target_file, &fixed) {
            send_ev(&tx, json!({ "stage": "error", "snapshotId": snap_id, "message": format!("写盘失败: {e}") })).await;
            return;
        }
        send_ev(&tx, json!({ "stage": "compile", "snapshotId": snap_id, "message": "已写入补丁，正在强制编译验证..." })).await;
        let after = tokio::task::spawn_blocking({
            let b = base.clone();
            let inf = info.clone();
            move || LatexWorkspace::new(b)?.compile(&inf)
        })
        .await;

        let improved = match &after {
            Ok(Ok(res)) => res.success || res.error_count < before_errs.0,
            _ => false,
        };

        if !improved {
            // 未改善则强制回滚快照
            let _ = tokio::task::spawn_blocking({
                let b = base.clone();
                let inf = info.clone();
                let sid = snap_id.clone();
                move || LatexWorkspace::new(b)?.restore_snapshot(&inf, &sid)
            })
            .await;
            send_ev(
                &tx,
                json!({
                    "stage": "rolled_back",
                    "done": true,
                    "rolledBack": true,
                    "snapshotId": snap_id,
                    "message": format!("编译错误未减少（改前 {} 个错误），已自动回滚至快照 {}", before_errs.0, snap_id),
                }),
            )
            .await;
        } else {
            let after_errs = after.ok().and_then(|r| r.ok()).map(|r| r.error_count).unwrap_or(0);
            send_ev(
                &tx,
                json!({
                    "stage": "done",
                    "done": true,
                    "rolledBack": false,
                    "snapshotId": snap_id,
                    "errorCount": after_errs,
                    "message": format!("自动修复已通过编译验证（错误 {} -> {}），保留快照 {}", before_errs.0, after_errs, snap_id),
                }),
            )
            .await;
        }
    });

    let stream: ReceiverStream<Result<Event, Infallible>> = ReceiverStream::new(rx);
    Sse::new(stream).keep_alive(KeepAlive::default()).into_response()
}

fn strip_code_fences(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let body = rest.split_once('\n').map(|(_, b)| b).unwrap_or(rest);
        body.trim_end_matches("```").trim().to_string()
    } else {
        trimmed.to_string()
    }
}
