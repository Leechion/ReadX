//! HTTP 路由：GitHub `trycua/cua` (`cua-driver`) 原生桌面操控与科研桌面感知接口

use crate::cua_driver;
use crate::state::AppState;
use axum::extract::{Path as AxumPath, State};
use axum::http::{header, StatusCode};
use axum::response::IntoResponse;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

/// GET /v1/cua/status
pub async fn cua_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let root = state.cfg.data_root.clone();
    let res = tokio::task::spawn_blocking(move || cua_driver::get_status(&root))
        .await
        .unwrap_or_else(|e| json!({ "ok": false, "error": e.to_string() }));
    Json(res)
}

/// GET /v1/cua/doctor
pub async fn cua_doctor(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let root = state.cfg.data_root.clone();
    let res = tokio::task::spawn_blocking(move || cua_driver::run_doctor(&root))
        .await
        .unwrap_or_else(|e| json!({ "ok": false, "error": e.to_string() }));
    Json(res)
}

/// POST /v1/cua/install — 一键从 GitHub `trycua/cua` 下载安装 `cua-driver`
pub async fn cua_install(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let root = state.cfg.data_root.clone();
    match cua_driver::install_cua_driver_from_github(&root).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "ok": false, "error": e })),
        ),
    }
}

/// POST /v1/cua/stop — 停止嵌入式 Cua Driver 守护进程
pub async fn cua_stop() -> impl IntoResponse {
    let res = tokio::task::spawn_blocking(cua_driver::stop_embedded_daemon)
        .await
        .unwrap_or_else(|e| json!({ "ok": false, "error": e.to_string() }));
    Json(res)
}

/// GET /v1/cua/windows — 获取桌面窗口列表（含科研窗口分类标注）
pub async fn cua_windows(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let root = state.cfg.data_root.clone();
    let res = tokio::task::spawn_blocking(move || cua_driver::list_desktop_windows_annotated(&root))
        .await
        .unwrap_or_else(|e| Err(e.to_string()));
    match res {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "ok": false, "error": e })),
        ),
    }
}

/// GET /v1/cua/apps — 获取桌面应用列表
pub async fn cua_apps(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let root = state.cfg.data_root.clone();
    let res = tokio::task::spawn_blocking(move || {
        cua_driver::call_cua_tool(&root, "list_apps", &json!({}), None)
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));
    match res {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "ok": false, "error": e })),
        ),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureResearchBody {
    pub pid: Option<u64>,
    pub window_id: Option<u64>,
    pub query: Option<String>,
    pub include_screenshot: Option<bool>,
    pub max_elements: Option<u64>,
}

/// POST /v1/cua/capture-research — 一键捕获桌面科研窗口上下文（UIA 无障碍文本 + 截图）
pub async fn cua_capture_research(
    State(state): State<Arc<AppState>>,
    Json(body): Json<CaptureResearchBody>,
) -> impl IntoResponse {
    let root = state.cfg.data_root.clone();
    let res = tokio::task::spawn_blocking(move || {
        cua_driver::capture_research_context(
            &root,
            body.pid,
            body.window_id,
            body.query.as_deref(),
            body.include_screenshot.unwrap_or(true),
            body.max_elements,
        )
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));
    match res {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": e })),
        ),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CuaCallBody {
    pub tool: String,
    #[serde(default)]
    pub params: Value,
    #[serde(default)]
    pub confirm: bool,
}

/// POST /v1/cua/call — 受控调用任意白名单 Cua Driver 工具
pub async fn cua_call(
    State(state): State<Arc<AppState>>,
    Json(body): Json<CuaCallBody>,
) -> impl IntoResponse {
    let state_cloned = state.clone();
    let args = json!({
        "action": "act",
        "tool": body.tool,
        "params": body.params,
        "confirm": body.confirm,
    });
    let (ok, output) =
        tokio::task::spawn_blocking(move || cua_driver::execute_cua_agent_tool(&state_cloned, &args))
            .await
            .unwrap_or_else(|e| (false, e.to_string()));

    if ok {
        let parsed = serde_json::from_str::<Value>(&output).unwrap_or_else(|_| json!({ "output": output }));
        (StatusCode::OK, Json(parsed))
    } else {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": output })),
        )
    }
}

/// GET /v1/cua/captures/{name} — 读取已保存的科研窗口捕获截图
pub async fn cua_capture_image(
    State(state): State<Arc<AppState>>,
    AxumPath(name): AxumPath<String>,
) -> impl IntoResponse {
    if name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || !name.ends_with(".png")
    {
        return (StatusCode::BAD_REQUEST, "invalid capture name").into_response();
    }
    let path = cua_driver::captures_dir(&state.cfg.data_root).join(&name);
    match tokio::fs::read(&path).await {
        Ok(bytes) => ([(header::CONTENT_TYPE, "image/png")], bytes).into_response(),
        Err(_) => (StatusCode::NOT_FOUND, "capture not found").into_response(),
    }
}
