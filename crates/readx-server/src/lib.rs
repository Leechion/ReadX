#![recursion_limit = "256"]

pub mod acp_driver;
pub mod agent_data;
pub mod agent_tools;
pub mod attention_side;
pub mod auth;
pub mod automation;
pub mod boot_recovery;
pub mod channel_coord;
pub mod check_script;
pub mod cjk_pdf;
pub mod compaction;
pub mod conference_deadlines;
pub mod crypto;
pub mod cua_driver;
pub mod finish_check;
pub mod http_client;
pub mod lab_prompt;
pub mod lee_pipeline;
pub mod mail;
pub mod memory_review;
pub mod ocr;
pub mod office_preview;
pub mod pdf_editor;
pub mod personal_agent;
pub mod readx_actions;
pub mod themes;
pub mod tool_idempotency;
pub mod router;
pub mod routes;
pub mod rpr_engine;
pub mod runtime_selfcheck;
pub mod search_index;
pub mod state;
pub mod xlsx_engine;

use crate::auth::{require_bearer, security_headers_and_cors};
use crate::routes::{automation_ecosystem, meta, researchbot_ext, researchbot_skills};
use crate::state::{AppState, ServerConfig};
use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::{Json, Router};
use flate2::write::GzEncoder;
use flate2::Compression;
use serde_json::json;
use std::io::Write as _;
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;
use tokio::net::TcpListener;

pub use state::{generate_bearer_token, resolve_data_root, resolve_static_dir};

pub fn build_router(state: Arc<AppState>) -> Router {
    let api_v1 = crate::router::build_api_v1_router()
        .fallback(api_not_found)
        .layer(middleware::from_fn_with_state(
            state.clone(),
            require_bearer,
        ));

    Router::new()
        .route("/healthz", get(meta::healthz))
        .route(
            "/v1/calendar/subscribe.ics",
            get(automation_ecosystem::calendar_subscribe_ics),
        )
        .nest("/v1", api_v1)
        .fallback(any(serve_static))
        .layer(DefaultBodyLimit::max(256 * 1024 * 1024))
        .layer(middleware::from_fn(gzip_response_middleware))
        .layer(middleware::from_fn(security_headers_and_cors))
        .with_state(state)
}

fn is_compressible_content_type(ct: &str) -> bool {
    let media = ct.split(';').next().unwrap_or("").trim();
    if media.eq_ignore_ascii_case("text/event-stream") {
        return false;
    }
    media.starts_with("text/")
        || media.eq_ignore_ascii_case("application/json")
        || media.eq_ignore_ascii_case("application/javascript")
        || media.eq_ignore_ascii_case("application/wasm")
        || media.eq_ignore_ascii_case("image/svg+xml")
        || media.eq_ignore_ascii_case("application/xml")
}

async fn gzip_response_middleware(req: Request<Body>, next: middleware::Next) -> Response {
    let accepts_gzip = req.method() != Method::HEAD
        && req
            .headers()
            .get(header::ACCEPT_ENCODING)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_ascii_lowercase().contains("gzip"))
            .unwrap_or(false);

    let resp = next.run(req).await;
    if !accepts_gzip || resp.status() != StatusCode::OK {
        return resp;
    }
    if resp.headers().contains_key(header::CONTENT_ENCODING)
        || resp.headers().contains_key(header::CONTENT_RANGE)
    {
        return resp;
    }
    let compressible = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(is_compressible_content_type)
        .unwrap_or(false);
    if !compressible {
        return resp;
    }
    if let Some(len) = resp
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<usize>().ok())
    {
        if len < 1024 || len > 64 * 1024 * 1024 {
            return resp;
        }
    }

    let (mut parts, body) = resp.into_parts();
    let Ok(raw) = axum::body::to_bytes(body, 64 * 1024 * 1024).await else {
        return (StatusCode::INTERNAL_SERVER_ERROR, "failed to buffer response").into_response();
    };
    if raw.len() < 1024 {
        return Response::from_parts(parts, Body::from(raw));
    }

    let mut encoder = GzEncoder::new(Vec::with_capacity(raw.len() / 3), Compression::fast());
    if encoder.write_all(&raw).is_ok() {
        if let Ok(compressed) = encoder.finish() {
            if compressed.len() < raw.len() {
                parts
                    .headers
                    .insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
                parts
                    .headers
                    .insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
                if let Ok(val) = HeaderValue::from_str(&compressed.len().to_string()) {
                    parts.headers.insert(header::CONTENT_LENGTH, val);
                }
                return Response::from_parts(parts, Body::from(compressed));
            }
        }
    }
    Response::from_parts(parts, Body::from(raw))
}

async fn api_not_found() -> impl IntoResponse {
    (StatusCode::NOT_FOUND, Json(json!({ "error": "未知接口路径" })))
}

fn content_type_for_path(path: &Path) -> String {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") | Some("htm") => "text/html; charset=utf-8".into(),
        Some("js") | Some("mjs") => "application/javascript; charset=utf-8".into(),
        Some("css") => "text/css; charset=utf-8".into(),
        Some("json") | Some("map") => "application/json; charset=utf-8".into(),
        Some("svg") => "image/svg+xml".into(),
        Some("wasm") => "application/wasm".into(),
        Some("png") => "image/png".into(),
        Some("jpg") | Some("jpeg") => "image/jpeg".into(),
        Some("webp") => "image/webp".into(),
        Some("gif") => "image/gif".into(),
        Some("ico") => "image/x-icon".into(),
        Some("woff2") => "font/woff2".into(),
        Some("woff") => "font/woff".into(),
        Some("ttf") => "font/ttf".into(),
        Some("pdf") => "application/pdf".into(),
        _ => mime_guess::from_path(path)
            .first_or_octet_stream()
            .as_ref()
            .to_string(),
    }
}

fn safe_join_static(root: &Path, uri_path: &str) -> Option<PathBuf> {
    let trimmed = uri_path.trim_start_matches('/');
    let mut out = root.to_path_buf();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(seg) => out.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    Some(out)
}

fn etag_matches(req_headers: &HeaderMap, etag: &str) -> bool {
    let Some(inm) = req_headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let trimmed = inm.trim();
    if trimmed == "*" {
        return true;
    }
    trimmed.split(',').any(|tag| tag.trim() == etag)
}

fn cache_control_for_static_path(path: &Path) -> &'static str {
    let is_index = path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.eq_ignore_ascii_case("index.html"))
        .unwrap_or(false);
    if is_index {
        return "no-cache";
    }
    let normalized = path.to_string_lossy().replace('\\', "/");
    if normalized.contains("/assets/") {
        return "public, max-age=31536000, immutable";
    }
    if normalized.contains("/fonts/")
        || normalized.contains("/logos/")
        || normalized.contains("/conference-logos/")
    {
        return "public, max-age=86400";
    }
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("wasm" | "svg" | "png" | "jpg" | "jpeg" | "webp" | "gif" | "ico" | "woff2" | "woff" | "ttf") => {
            "public, max-age=86400"
        }
        _ => "no-cache",
    }
}

async fn serve_static(State(state): State<Arc<AppState>>, req: Request<Body>) -> Response {
    let uri_path = req.uri().path();
    if uri_path.starts_with("/v1/") || uri_path == "/v1" {
        return api_not_found().await.into_response();
    }

    let Some(ref static_dir) = state.cfg.static_dir else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "前端静态资源目录未配置" })),
        )
            .into_response();
    };

    let candidate = if uri_path == "/" || uri_path.is_empty() {
        Some(static_dir.join("index.html"))
    } else {
        safe_join_static(static_dir, uri_path)
    };

    if let Some(path) = candidate {
        if tokio::fs::metadata(&path)
            .await
            .map(|m| m.is_file())
            .unwrap_or(false)
        {
            return read_static_file(&path, req.headers()).await;
        }
    }

    let last_seg = uri_path.rsplit('/').next().unwrap_or("");
    if last_seg.contains('.') && !last_seg.ends_with(".html") {
        return (StatusCode::NOT_FOUND, "Not Found").into_response();
    }

    let index_path = static_dir.join("index.html");
    if tokio::fs::metadata(&index_path)
        .await
        .map(|m| m.is_file())
        .unwrap_or(false)
    {
        return read_static_file(&index_path, req.headers()).await;
    }

    (StatusCode::NOT_FOUND, "index.html not found").into_response()
}

async fn read_static_file(path: &Path, req_headers: &HeaderMap) -> Response {
    let Ok(meta) = tokio::fs::metadata(path).await else {
        return (StatusCode::INTERNAL_SERVER_ERROR, "failed to read static asset").into_response();
    };
    let mtime_secs = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let etag = format!("W/\"{}-{}\"", meta.len(), mtime_secs);
    let cache_control = cache_control_for_static_path(path);

    if etag_matches(req_headers, &etag) {
        let mut resp = Response::new(Body::empty());
        *resp.status_mut() = StatusCode::NOT_MODIFIED;
        if let Ok(val) = HeaderValue::from_str(&etag) {
            resp.headers_mut().insert(header::ETAG, val);
        }
        resp.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static(cache_control));
        return resp;
    }

    match tokio::fs::read(path).await {
        Ok(bytes) => {
            let ct = content_type_for_path(path);
            let len = bytes.len();
            let mut resp = Response::new(Body::from(bytes));
            *resp.status_mut() = StatusCode::OK;
            if let Ok(val) = HeaderValue::from_str(&ct) {
                resp.headers_mut().insert(header::CONTENT_TYPE, val);
            }
            if let Ok(val) = HeaderValue::from_str(&etag) {
                resp.headers_mut().insert(header::ETAG, val);
            }
            if let Ok(val) = HeaderValue::from_str(&len.to_string()) {
                resp.headers_mut().insert(header::CONTENT_LENGTH, val);
            }
            resp.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static(cache_control));
            resp
        }
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "failed to read static asset").into_response(),
    }
}

/// 在本机回环地址 <port> 启动纯 Rust ReadX 后端服务与后台定时调度器。
pub async fn start_server(
    cfg: ServerConfig,
    port: u16,
) -> anyhow::Result<(SocketAddr, Arc<AppState>, tokio::task::JoinHandle<()>)> {
    let state = AppState::open(cfg)?;
    researchbot_skills::ensure_initial_bot_skill_assignments(&state);
    personal_agent::ensure_personal_agent_bot(&state);
    routes::researchbot_mcp::ensure_default_mcp_servers(state.clone());
    search_index::spawn_background_cjk_sync(state.clone());
    let _ = boot_recovery::run_boot_recovery(&state);
    boot_recovery::spawn_retention_pruner(state.clone());
    memory_review::spawn_memory_review_idle_watcher(state.clone());
    researchbot_ext::spawn_schedule_runner(state.clone());
    personal_agent::spawn_personal_agent_daemon(state.clone());
    let router = build_router(state.clone());
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await?;
    let addr = listener.local_addr()?;
    state
        .bound_port
        .store(addr.port(), std::sync::atomic::Ordering::Relaxed);
    let handle = tokio::spawn(async move {
        if let Err(err) = axum::serve(listener, router).await {
            tracing::error!("readx-server stopped with error: {err}");
        }
    });
    Ok((addr, state, handle))
}
