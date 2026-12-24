//! openSkydive — Verbatim Computer Use Engine Integration for ReadX
//!
//! Drives the verbatim `ThinkFlowLab/openSkydive` v0.3.1 Python bridge (`openskydive_bridge`,
//! powered by `openjiuwen-computeruse`) via verbatim `openskydive_core` Rust primitives:
//! - `openskydive_core::backend::{AgentBackend, Invocation, ProcessBackend, PRIVATE_APP}`
//! - `openskydive_core::tracker::TaskTracker`
//! - `openskydive_core::esc_esc::EscEsc`
//!
//! Also hosts ReadX's persistent local SenseVoiceSmall / whisper:small INT8 ONNX STT worker.

use crate::routes::ai::load_cfg;
use crate::state::{api_err, now_iso, AppState};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use openskydive_core::backend::{AgentBackend, Invocation, ProcessBackend, PRIVATE_APP};
use openskydive_core::esc_esc::EscEsc;
use openskydive_core::tracker::TaskTracker;
use readx_ai::{is_config_ready, MAGPIE_DEFAULT_BASE_URL, MAGPIE_DEFAULT_MODEL, WORKBUDDY_ENDPOINT};
use readx_core::models::AiProviderConfig;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path as StdPath, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const SKYDIVE_ENGINE: &str = "openSkydive 0.3.1 (openJiuwen CUA)";
const SKYDIVE_VERSION: &str = "0.3.1";
const SKYDIVE_PROTOCOL: &str = "openskydive-jsonl-v1";
const MAX_NOTE_APPS: usize = 10;
const MAX_NOTES_PER_APP: usize = 5;
const MAX_HISTORY_ITEMS: usize = 60;
const MAX_STEPS_PER_SESSION: usize = 160;
const MAX_GUIDES_PER_SESSION: usize = 60;

// ============================================================================
// Public DTOs (camelCase JSON Contract for ReadX Frontend & Companion HUD)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveAppEntry {
    pub name: String,
    pub pid: u32,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveStepItem {
    pub n: u32,
    pub title: String,
    pub dry: bool,
    pub at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveGuideMark {
    pub n: u32,
    pub total: u32,
    pub title: String,
    pub shape: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveConfirmRequest {
    pub id: String,
    pub question: String,
    pub allow: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screen_text: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub whole: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveSessionSnapshot {
    pub id: String,
    pub goal: String,
    pub mode: String,      // "act" | "background" | "dry" | "guide"
    pub wire_mode: String, // "act" | "dry" | "guide"
    pub background: bool,
    pub private_app: Option<String>,
    pub use_demo: bool,
    pub confirmations_enabled: bool,
    pub active: bool,
    pub phase: String, // "starting" | "thinking" | "working" | "guiding" | "confirm" | "paused" | "done" | "failed" | "stopped"
    pub companion_state: String, // "idle" | "thinking" | "working" | "paused" | "done" | "error"
    pub message: String,
    pub step_count: u32,
    pub steps: Vec<SkydiveStepItem>,
    pub guides: Vec<SkydiveGuideMark>,
    pub pending_confirm: Option<SkydiveConfirmRequest>,
    pub resumable: bool,
    pub task_model: Option<String>,
    pub is_live_brain: bool,
    pub steer_state: Option<String>,
    pub summary: Option<String>,
    pub error: Option<String>,
    pub detail: Option<String>,
    pub warning: Option<String>,
    pub started_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveHistoryItem {
    pub id: String,
    pub goal: String,
    pub mode: String,
    pub private_app: Option<String>,
    pub status: String, // "done" | "failed" | "stopped"
    pub step_count: u32,
    pub summary: Option<String>,
    pub error: Option<String>,
    pub task_model: Option<String>,
    pub started_at: String,
    pub finished_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveStatusResponse {
    pub engine: String,
    pub version: String,
    pub protocol: String,
    pub platform: String,
    pub ready: bool,
    pub bridge_ready: bool,
    pub bridge_alive: bool,
    pub ai_ready: bool,
    pub active_model: String,
    pub active_provider: String,
    pub modes: Vec<String>,
    pub default_mode: String,
    pub stt_model: String,
    pub stt_ready: bool,
    pub screen_stream_ready: bool,
    pub running_apps: Vec<SkydiveAppEntry>,
    pub app_notes_count: usize,
    pub history_count: usize,
    pub checks: Vec<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveNoteEntry {
    pub app: String,
    pub notes: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveDoctorQuery {
    pub ping: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveStartRequest {
    pub goal: String,
    pub mode: Option<String>,
    pub private_app: Option<String>,
    pub use_demo: Option<bool>,
    pub confirmations_enabled: Option<bool>,
    pub language: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveActiveQuery {
    pub since_rev: Option<u64>,
    pub lite: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveFollowUpRequest {
    pub text: String,
    pub steer: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveConfirmBody {
    pub id: Option<String>,
    pub approve: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveAddNoteRequest {
    pub app: String,
    pub note: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveDeleteNoteRequest {
    pub app: String,
    pub index: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveOpenSettingsRequest {
    pub target: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveSttStatusResponse {
    pub engine: String,
    pub model: String,
    pub installed: bool,
    pub ready: bool,
    pub loaded: bool,
    pub loading: bool,
    pub load_ms: Option<u64>,
    pub model_dir: Option<String>,
    pub python_path: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveSttRequest {
    pub pcm_base64: String,
    pub sample_rate: Option<u32>,
    pub language: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveSttResponse {
    pub ok: bool,
    pub text: String,
    pub model: String,
    pub elapsed_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

// ============================================================================
// Bridge & Runtime Path Resolution
// ============================================================================

#[derive(Debug, Clone)]
struct ResolvedBridgePaths {
    bridge_dir: Option<PathBuf>,
    python_exe: Option<PathBuf>,
    screen_stream_exe: Option<PathBuf>,
}

fn is_valid_bridge_dir(dir: &StdPath) -> bool {
    dir.is_dir()
        && dir
            .join("openskydive_bridge")
            .join("__main__.py")
            .is_file()
}

fn resolve_bridge_paths() -> ResolvedBridgePaths {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()));
    let cwd = std::env::current_dir().ok();
    let workspace_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..");

    // 1. Bridge directory (contains `openskydive_bridge/__main__.py`)
    let mut bridge_candidates: Vec<PathBuf> = Vec::new();
    if let Ok(env_dir) = std::env::var("READX_OPENSKYDIVE_BRIDGE") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            bridge_candidates.push(PathBuf::from(trimmed));
        }
    }
    if let Some(ref ed) = exe_dir {
        bridge_candidates.push(ed.join("resources").join("openskydive").join("bridge"));
    }
    if let Some(ref c) = cwd {
        bridge_candidates.push(c.join("vendor").join("openskydive").join("bridge"));
    }
    bridge_candidates.push(
        workspace_root
            .join("vendor")
            .join("openskydive")
            .join("bridge"),
    );
    #[cfg(windows)]
    {
        bridge_candidates.push(PathBuf::from(r"E:\CODE\openSkydive\bridge"));
    }
    let bridge_dir = bridge_candidates
        .into_iter()
        .find(|p| is_valid_bridge_dir(p));

    // 2. Python executable (with openjiuwen-computeruse + openskydive-bridge deps)
    let mut py_candidates: Vec<PathBuf> = Vec::new();
    if let Ok(env_py) = std::env::var("READX_OPENSKYDIVE_PYTHON") {
        let trimmed = env_py.trim();
        if !trimmed.is_empty() {
            py_candidates.push(PathBuf::from(trimmed));
        }
    }
    if let Some(ref bd) = bridge_dir {
        if cfg!(windows) {
            py_candidates.push(bd.join(".venv").join("Scripts").join("python.exe"));
        } else {
            py_candidates.push(bd.join(".venv").join("bin").join("python"));
        }
    }
    #[cfg(windows)]
    {
        py_candidates.push(PathBuf::from(
            r"E:\CODE\openSkydive\bridge\.venv\Scripts\python.exe",
        ));
    }
    if let Some(ref ed) = exe_dir {
        let rt = ed
            .join("resources")
            .join("openskydive")
            .join("bridge")
            .join("runtime");
        if cfg!(windows) {
            py_candidates.push(rt.join("python.exe"));
        } else {
            py_candidates.push(rt.join("bin").join("python3"));
        }
    }
    if let Some(ref bd) = bridge_dir {
        if cfg!(windows) {
            py_candidates.push(bd.join("runtime").join("python.exe"));
        } else {
            py_candidates.push(bd.join("runtime").join("bin").join("python3"));
        }
    }
    let python_exe = py_candidates.into_iter().find(|p| p.is_file());

    // 3. Native screen-stream helper (`openskydive-screen-stream.exe` on Windows)
    let mut stream_candidates: Vec<PathBuf> = Vec::new();
    if let Ok(env_stream) = std::env::var("OPENSKYDIVE_SCREEN_STREAM") {
        let trimmed = env_stream.trim();
        if !trimmed.is_empty() {
            stream_candidates.push(PathBuf::from(trimmed));
        }
    }
    if let Some(ref ed) = exe_dir {
        stream_candidates.push(
            ed.join("resources")
                .join("openskydive")
                .join("openskydive-screen-stream.exe"),
        );
    }
    if let Some(ref c) = cwd {
        stream_candidates.push(
            c.join("vendor")
                .join("openskydive")
                .join("build")
                .join("native")
                .join("screen-stream-win")
                .join("openskydive-screen-stream.exe"),
        );
    }
    stream_candidates.push(
        workspace_root
            .join("vendor")
            .join("openskydive")
            .join("build")
            .join("native")
            .join("screen-stream-win")
            .join("openskydive-screen-stream.exe"),
    );
    #[cfg(windows)]
    {
        stream_candidates.push(PathBuf::from(
            r"E:\CODE\openSkydive\build\native\screen-stream-win\openskydive-screen-stream.exe",
        ));
    }
    let screen_stream_exe = stream_candidates.into_iter().find(|p| p.is_file());

    ResolvedBridgePaths {
        bridge_dir,
        python_exe,
        screen_stream_exe,
    }
}

// ============================================================================
// ReadX AI Provider Config -> openSkydive Bridge Environment Mapping
// ============================================================================

fn normalize_custom_base_url(provider: &str, raw_base: &str) -> String {
    let trimmed = raw_base.trim().trim_end_matches('/');
    if provider == "magpie" {
        if trimmed.is_empty() {
            return MAGPIE_DEFAULT_BASE_URL.to_string();
        }
        if trimmed.ends_with("/v1") {
            return trimmed.to_string();
        }
        return format!("{trimmed}/v1");
    }
    if provider == "workbuddy" && trimmed.is_empty() {
        return WORKBUDDY_ENDPOINT.to_string();
    }
    trimmed.to_string()
}

fn build_bridge_env(
    cfg: &AiProviderConfig,
    bridge_dir: &StdPath,
    python_exe: &StdPath,
    screen_stream_exe: Option<&StdPath>,
) -> Vec<(String, String)> {
    let provider = cfg.provider.trim().to_lowercase();
    let base_url = cfg.base_url.trim();
    let api_key = cfg.api_key.trim();
    let model = cfg.model.trim();

    let mut env: Vec<(String, String)> = Vec::new();
    let mut set_env = |k: &str, v: String| {
        env.push((k.to_string(), v));
    };

    let mapped_provider;
    let mut mapped_model = model.to_string();

    let is_official = |needle: &str| base_url.is_empty() || base_url.contains(needle);

    match provider.as_str() {
        "anthropic" if is_official("api.anthropic.com") => {
            mapped_provider = "anthropic".into();
            if !api_key.is_empty() {
                set_env("ANTHROPIC_API_KEY", api_key.to_string());
            }
        }
        "openai" if is_official("api.openai.com") => {
            mapped_provider = "openai".into();
            if !api_key.is_empty() {
                set_env("OPENAI_API_KEY", api_key.to_string());
            }
        }
        "openrouter" if is_official("openrouter.ai") => {
            mapped_provider = "openrouter".into();
            if !api_key.is_empty() {
                set_env("OPENROUTER_API_KEY", api_key.to_string());
            }
        }
        "google" | "gemini" if is_official("generativelanguage.googleapis.com") => {
            mapped_provider = "google".into();
            if !api_key.is_empty() {
                set_env("GEMINI_API_KEY", api_key.to_string());
            }
        }
        "deepseek" if is_official("api.deepseek.com") => {
            mapped_provider = "deepseek".into();
            if !api_key.is_empty() {
                set_env("DEEPSEEK_API_KEY", api_key.to_string());
            }
        }
        "ollama"
            if base_url.is_empty()
                || base_url.contains("localhost:11434")
                || base_url.contains("127.0.0.1:11434") =>
        {
            mapped_provider = "ollama".into();
        }
        "lmstudio"
            if base_url.is_empty()
                || base_url.contains("localhost:1234")
                || base_url.contains("127.0.0.1:1234") =>
        {
            mapped_provider = "lmstudio".into();
        }
        _ => {
            mapped_provider = "custom".into();
            let resolved_base = normalize_custom_base_url(&provider, base_url);
            if !resolved_base.is_empty() {
                set_env("OPENSKYDIVE_API_BASE", resolved_base.clone());
            }
            if mapped_model.is_empty() && provider == "magpie" {
                mapped_model = MAGPIE_DEFAULT_MODEL.to_string();
            }
            if !api_key.is_empty() {
                set_env("OPENSKYDIVE_API_KEY", api_key.to_string());
            } else if provider == "magpie"
                || resolved_base.contains("127.0.0.1")
                || resolved_base.contains("localhost")
            {
                set_env("OPENSKYDIVE_API_KEY", "not-needed".to_string());
            }
        }
    }

    set_env("OPENSKYDIVE_PROVIDER", mapped_provider);
    if !mapped_model.is_empty() {
        set_env("OPENSKYDIVE_MODEL", mapped_model);
    }

    // Core openSkydive runtime flags + verbatim bridge import priority
    set_env("OPENSKYDIVE_PAUSE_ON_INPUT", "1".into());
    set_env("OPENSKYDIVE_BAR", "1".into());
    set_env("PYTHONIOENCODING", "utf-8".into());
    set_env("PYTHONUTF8", "1".into());
    set_env("PYTHONPATH", bridge_dir.display().to_string());
    if let Some(stream_exe) = screen_stream_exe {
        set_env("OPENSKYDIVE_SCREEN_STREAM", stream_exe.display().to_string());
    }
    // Always prefer a dedicated writable temp folder inside the bridge venv (e.g. E:\CODE\openSkydive\bridge\.venv\tmp)
    // so Python `tempfile.gettempdir()` & Windows asyncio/MCP pipes never hit AppData\Local\Temp ACL/sandbox quirks!
    let probe_writable = |dir: &StdPath| -> bool {
        if std::fs::create_dir_all(dir).is_err() {
            return false;
        }
        let probe = dir.join(format!(
            ".readx-skydive-probe-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let ok = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&probe)
            .is_ok();
        let _ = std::fs::remove_file(&probe);
        ok
    };
    let mut tmp_candidates: Vec<PathBuf> = Vec::new();
    if let Some(venv_root) = python_exe.parent().and_then(|p| p.parent()) {
        tmp_candidates.push(venv_root.join("tmp"));
    }
    tmp_candidates.push(bridge_dir.join(".tmp"));
    tmp_candidates.push(std::env::temp_dir());
    if let Some(chosen) = tmp_candidates.into_iter().find(|d| probe_writable(d)) {
        let s = chosen.display().to_string();
        set_env("TEMP", s.clone());
        set_env("TMP", s.clone());
        set_env("TMPDIR", s);
    }

    env
}

#[derive(Debug, Clone)]
struct BridgeLaunchOptions {
    private_app: Option<String>,
    use_demo: bool,
    confirmations_enabled: bool,
}

fn normalize_invocation_python(inv: &mut Invocation, resolved_python: &StdPath) {
    // When `bridge_dir` is `vendor/openskydive/bridge` (which has no local `.venv/`),
    // `openskydive_core::backend::python()` falls back to `runtime/` with `["-B", "-s", "-E"]`.
    // `-E` causes Python to ignore `PYTHONPATH`! Strip `-E` (and `-s` for venv interpreters)
    // whenever we point `program` at a `.venv` Python so `PYTHONPATH=<bridge_dir>` is respected.
    let is_bundled_runtime = resolved_python
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .map(|s| s.eq_ignore_ascii_case("runtime"))
        .unwrap_or(false)
        || resolved_python
            .parent()
            .and_then(|p| p.parent())
            .and_then(|p| p.file_name())
            .and_then(|n| n.to_str())
            .map(|s| s.eq_ignore_ascii_case("runtime"))
            .unwrap_or(false);

    inv.program = resolved_python.to_path_buf();
    if !is_bundled_runtime {
        inv.args.retain(|a| a != "-B" && a != "-s" && a != "-E");
    } else {
        // Keep `-B` and `-s`, remove `-E` so `PYTHONPATH=<bridge_dir>` still takes precedence.
        inv.args.retain(|a| a != "-E");
    }
}

fn build_bridge_invocation(
    cfg: &AiProviderConfig,
    opts: &BridgeLaunchOptions,
) -> Result<(Invocation, String), String> {
    let paths = resolve_bridge_paths();
    let bridge_dir = paths
        .bridge_dir
        .ok_or_else(|| "未找到 openSkydive bridge 源码目录 (vendor/openskydive/bridge)".to_string())?;
    let python_exe = paths
        .python_exe
        .ok_or_else(|| "未找到 openSkydive Python 运行时 (.venv/Scripts/python.exe)".to_string())?;

    let mut inv = Invocation::bridge(&bridge_dir, opts.use_demo, cfg!(windows));
    normalize_invocation_python(&mut inv, &python_exe);

    if let Some(ref app) = opts.private_app {
        let trimmed = app.trim();
        if !trimmed.is_empty() {
            inv.args.push(PRIVATE_APP.to_string());
            inv.args.push(trimmed.to_string());
        }
    }
    if !opts.confirmations_enabled {
        inv.args.push("--no-confirm".to_string());
    }

    inv.env = build_bridge_env(cfg, &bridge_dir, &python_exe, paths.screen_stream_exe.as_deref());

    let mut hasher = Sha256::new();
    hasher.update(inv.program.to_string_lossy().as_bytes());
    hasher.update(b"\0");
    hasher.update(inv.cwd.to_string_lossy().as_bytes());
    hasher.update(b"\0");
    for arg in &inv.args {
        hasher.update(arg.as_bytes());
        hasher.update(b"\0");
    }
    for (k, v) in &inv.env {
        hasher.update(k.as_bytes());
        hasher.update(b"=");
        hasher.update(v.as_bytes());
        hasher.update(b"\0");
    }
    let sig = hex::encode(hasher.finalize());

    Ok((inv, sig))
}

fn build_doctor_invocation(cfg: &AiProviderConfig, ping: bool) -> Result<(Invocation, ResolvedBridgePaths), String> {
    let paths = resolve_bridge_paths();
    let bridge_dir = paths
        .bridge_dir
        .clone()
        .ok_or_else(|| "未找到 openSkydive bridge 源码目录".to_string())?;
    let python_exe = paths
        .python_exe
        .clone()
        .ok_or_else(|| "未找到 openSkydive Python 运行时".to_string())?;

    let mut inv = Invocation::doctor(&bridge_dir, ping, cfg!(windows));
    normalize_invocation_python(&mut inv, &python_exe);
    inv.env = build_bridge_env(cfg, &bridge_dir, &python_exe, paths.screen_stream_exe.as_deref());
    Ok((inv, paths))
}

// ============================================================================
// Persistent Bridge Manager + Protocol Event Pump + Global Esc×2 KillSwitch
// ============================================================================

struct LiveBridge {
    backend: ProcessBackend,
    config_sig: String,
    alive: Arc<AtomicBool>,
}

struct SnapshotState {
    snapshot: Option<SkydiveSessionSnapshot>,
    rev: u64,
}

struct BridgeManager {
    live: Mutex<Option<LiveBridge>>,
    tracker: Mutex<TaskTracker>,
    snapshot: Mutex<SnapshotState>,
    data_root: Mutex<Option<PathBuf>>,
    keys_held: AtomicBool,
    esc_monitor_running: AtomicBool,
}

static MANAGER: OnceLock<BridgeManager> = OnceLock::new();

fn manager() -> &'static BridgeManager {
    MANAGER.get_or_init(|| BridgeManager {
        live: Mutex::new(None),
        tracker: Mutex::new(TaskTracker::default()),
        snapshot: Mutex::new(SnapshotState {
            snapshot: None,
            rev: 0,
        }),
        data_root: Mutex::new(None),
        keys_held: AtomicBool::new(false),
        esc_monitor_running: AtomicBool::new(false),
    })
}

fn set_manager_data_root(root: &StdPath) {
    if let Ok(mut guard) = manager().data_root.lock() {
        *guard = Some(root.to_path_buf());
    }
}

fn is_bridge_alive() -> bool {
    manager()
        .live
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|b| b.alive.load(Ordering::SeqCst)))
        .unwrap_or(false)
}

fn send_raw_to_bridge(line: &str) -> Result<(), String> {
    let mut live_guard = manager()
        .live
        .lock()
        .map_err(|_| "Bridge 状态锁异常".to_string())?;
    let bridge = live_guard
        .as_mut()
        .ok_or_else(|| "openSkydive Bridge 尚未启动".to_string())?;
    if !bridge.alive.load(Ordering::SeqCst) {
        return Err("openSkydive Bridge 进程已退出".to_string());
    }
    bridge
        .backend
        .send(line)
        .map_err(|e| format!("向 openSkydive Bridge 发送指令失败: {e}"))
}

fn send_tracked_command(line: &str) -> Result<(), String> {
    {
        let mut tracker = manager()
            .tracker
            .lock()
            .map_err(|_| "TaskTracker 锁异常".to_string())?;
        tracker.sent(line);
    }
    send_raw_to_bridge(line)
}

fn ensure_bridge_running(
    cfg: &AiProviderConfig,
    opts: &BridgeLaunchOptions,
) -> Result<(), String> {
    let (inv, sig) = build_bridge_invocation(cfg, opts)?;

    let mut live_guard = manager()
        .live
        .lock()
        .map_err(|_| "Bridge 状态锁异常".to_string())?;

    if let Some(ref existing) = *live_guard {
        if existing.alive.load(Ordering::SeqCst) && existing.config_sig == sig {
            return Ok(());
        }
    }

    // Drop any previous bridge cleanly (calls kill_tree in ProcessBackend::drop)
    let _ = live_guard.take();
    manager().keys_held.store(false, Ordering::SeqCst);

    {
        if let Ok(mut tracker) = manager().tracker.lock() {
            tracker.bridge_starts();
        }
    }

    let alive = Arc::new(AtomicBool::new(true));
    let alive_on_exit = Arc::clone(&alive);

    let backend = ProcessBackend::spawn(
        &inv,
        move |line| {
            handle_bridge_stdout_line(line);
        },
        move || {
            alive_on_exit.store(false, Ordering::SeqCst);
            manager().keys_held.store(false, Ordering::SeqCst);
            let failed_line = manager()
                .tracker
                .lock()
                .ok()
                .and_then(|mut t| t.bridge_ended());
            if let Some(line) = failed_line {
                if let Ok(val) = serde_json::from_str::<Value>(&line) {
                    apply_event_to_snapshot(&val);
                }
            }
        },
    )
    .map_err(|e| format!("启动 openSkydive Bridge 失败: {e}"))?;

    *live_guard = Some(LiveBridge {
        backend,
        config_sig: sig,
        alive,
    });
    Ok(())
}

fn handle_bridge_stdout_line(line: String) {
    let accepted = manager()
        .tracker
        .lock()
        .map(|mut t| t.received(&line))
        .unwrap_or(true);
    if !accepted {
        return;
    }

    let Ok(val) = serde_json::from_str::<Value>(&line) else {
        return;
    };
    if val.get("dir").and_then(Value::as_str) != Some("event") {
        return;
    }

    let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");
    let task = val
        .get("task")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    // Immediate protocol handshakes (must never wait on UI polling)
    match ev_type {
        "keys" => {
            let active = val.get("active").and_then(Value::as_bool).unwrap_or(false);
            manager().keys_held.store(active, Ordering::SeqCst);
            if active && !task.is_empty() {
                let reply = json!({
                    "dir": "command",
                    "type": "keys_ready",
                    "task": task,
                })
                .to_string();
                let _ = send_raw_to_bridge(&reply);
            }
            return;
        }
        "pointer" => {
            let active = val.get("active").and_then(Value::as_bool).unwrap_or(false);
            if active && !task.is_empty() {
                let reply = json!({
                    "dir": "command",
                    "type": "pointer_ready",
                    "task": task,
                })
                .to_string();
                let _ = send_raw_to_bridge(&reply);
            }
            return;
        }
        "hands" => {
            let state = val.get("state").and_then(Value::as_str).unwrap_or("");
            if state == "busy" && !task.is_empty() {
                let agreement = val
                    .get("agreement")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let reply = json!({
                    "dir": "command",
                    "type": "hands_ready",
                    "task": task,
                    "agreement": agreement,
                    "ok": true,
                })
                .to_string();
                let _ = send_raw_to_bridge(&reply);
            }
            return;
        }
        _ => {}
    }

    apply_event_to_snapshot(&val);
}

fn apply_event_to_snapshot(val: &Value) {
    let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");
    let ev_task = val.get("task").and_then(Value::as_str);

    let history_to_save: Option<SkydiveHistoryItem> = {
        let mut st = manager()
            .snapshot
            .lock()
            .unwrap_or_else(|e| e.into_inner());

        let Some(snap) = st.snapshot.as_mut() else {
            return;
        };

        // Ignore events for an older task ID if present (except helper_ended which has no task)
        if let Some(t) = ev_task {
            if !t.is_empty() && t != snap.id {
                return;
            }
        }

        let now = now_iso();
        let mut changed = true;
        let mut finished_item: Option<SkydiveHistoryItem> = None;

        match ev_type {
            "thinking" => {
                snap.active = true;
                snap.phase = "thinking".into();
                snap.companion_state = "thinking".into();
                snap.pending_confirm = None;
                snap.message = "openSkydive 思考规划中…".into();
            }
            "task_model" => {
                if let Some(m) = val.get("model").and_then(Value::as_str) {
                    snap.task_model = Some(m.to_string());
                }
                if let Some(b) = val.get("brain").and_then(Value::as_bool) {
                    snap.is_live_brain = b;
                }
            }
            "step" => {
                let n = val.get("n").and_then(Value::as_u64).unwrap_or(snap.step_count as u64 + 1) as u32;
                let title = val
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("执行步骤")
                    .to_string();
                let dry = val.get("dry").and_then(Value::as_bool).unwrap_or(false);
                snap.steps.push(SkydiveStepItem {
                    n,
                    title: title.clone(),
                    dry,
                    at: now.clone(),
                });
                if snap.steps.len() > MAX_STEPS_PER_SESSION {
                    let drop_n = snap.steps.len() - MAX_STEPS_PER_SESSION;
                    snap.steps.drain(0..drop_n);
                }
                snap.active = true;
                snap.phase = "working".into();
                snap.companion_state = "working".into();
                snap.pending_confirm = None;
                snap.step_count = n;
                snap.message = title;
            }
            "guide" => {
                let n = val.get("n").and_then(Value::as_u64).unwrap_or(snap.guides.len() as u64 + 1) as u32;
                let total = val.get("total").and_then(Value::as_u64).unwrap_or(0) as u32;
                let title = val
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let shape = val
                    .get("shape")
                    .and_then(Value::as_str)
                    .unwrap_or("none")
                    .to_string();
                let x = val.get("x").and_then(Value::as_f64).unwrap_or(0.0);
                let y = val.get("y").and_then(Value::as_f64).unwrap_or(0.0);
                let w = val.get("w").and_then(Value::as_f64).unwrap_or(0.0);
                let h = val.get("h").and_then(Value::as_f64).unwrap_or(0.0);
                let label = val
                    .get("label")
                    .and_then(Value::as_str)
                    .unwrap_or(&title)
                    .to_string();

                snap.guides.push(SkydiveGuideMark {
                    n,
                    total,
                    title: title.clone(),
                    shape,
                    x,
                    y,
                    w,
                    h,
                    label,
                });
                if snap.guides.len() > MAX_GUIDES_PER_SESSION {
                    let drop_n = snap.guides.len() - MAX_GUIDES_PER_SESSION;
                    snap.guides.drain(0..drop_n);
                }
                snap.active = true;
                snap.phase = "guiding".into();
                snap.companion_state = "working".into();
                snap.message = title;
            }
            "confirm" => {
                let id = val
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("c1")
                    .to_string();
                let question = val
                    .get("question")
                    .and_then(Value::as_str)
                    .unwrap_or("确认执行此操作？")
                    .to_string();
                let allow = val
                    .get("allow")
                    .and_then(Value::as_str)
                    .unwrap_or("Allow")
                    .to_string();
                let preview = val
                    .get("preview")
                    .and_then(Value::as_str)
                    .map(|s| s.to_string());
                let screen_text = val
                    .get("screen_text")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().map(|s| s.to_string()))
                            .collect::<Vec<_>>()
                    });
                let target = val
                    .get("target")
                    .and_then(Value::as_str)
                    .map(|s| s.to_string());
                let whole = val.get("whole").and_then(Value::as_bool);

                snap.pending_confirm = Some(SkydiveConfirmRequest {
                    id,
                    question: question.clone(),
                    allow,
                    preview,
                    screen_text,
                    target,
                    whole,
                });
                snap.active = true;
                snap.phase = "confirm".into();
                snap.companion_state = "paused".into();
                snap.message = question;
            }
            "paused" => {
                let reason = val
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("已暂停")
                    .to_string();
                let resumable = val.get("resumable").and_then(Value::as_bool).unwrap_or(true);
                snap.phase = "paused".into();
                snap.companion_state = "paused".into();
                snap.resumable = resumable;
                snap.message = reason;
            }
            "resumed" => {
                snap.active = true;
                snap.phase = "working".into();
                snap.companion_state = "working".into();
                snap.pending_confirm = None;
                snap.resumable = false;
                snap.message = "已继续执行".into();
            }
            "steer" => {
                let state = val
                    .get("state")
                    .and_then(Value::as_str)
                    .unwrap_or("taken")
                    .to_string();
                if state == "taken" {
                    snap.guides.clear();
                    snap.pending_confirm = None;
                }
                snap.steer_state = Some(state);
            }
            "done" => {
                let summary = val
                    .get("summary")
                    .and_then(Value::as_str)
                    .unwrap_or("任务已完成")
                    .to_string();
                let steps = val
                    .get("steps")
                    .and_then(Value::as_u64)
                    .map(|v| v as u32)
                    .unwrap_or(snap.step_count);
                snap.active = false;
                snap.phase = "done".into();
                snap.companion_state = "done".into();
                snap.pending_confirm = None;
                snap.resumable = false;
                snap.step_count = steps;
                snap.summary = Some(summary.clone());
                snap.message = summary;
                finished_item = Some(SkydiveHistoryItem {
                    id: snap.id.clone(),
                    goal: snap.goal.clone(),
                    mode: snap.mode.clone(),
                    private_app: snap.private_app.clone(),
                    status: "done".into(),
                    step_count: snap.step_count,
                    summary: snap.summary.clone(),
                    error: None,
                    task_model: snap.task_model.clone(),
                    started_at: snap.started_at.clone(),
                    finished_at: now.clone(),
                });
            }
            "failed" => {
                let reason = val
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("任务执行失败")
                    .to_string();
                let detail = val
                    .get("detail")
                    .and_then(Value::as_str)
                    .map(|s| s.to_string());
                snap.active = false;
                snap.phase = "failed".into();
                snap.companion_state = "error".into();
                snap.pending_confirm = None;
                snap.resumable = false;
                snap.error = Some(reason.clone());
                snap.detail = detail;
                snap.message = reason;
                finished_item = Some(SkydiveHistoryItem {
                    id: snap.id.clone(),
                    goal: snap.goal.clone(),
                    mode: snap.mode.clone(),
                    private_app: snap.private_app.clone(),
                    status: "failed".into(),
                    step_count: snap.step_count,
                    summary: snap.summary.clone(),
                    error: snap.error.clone(),
                    task_model: snap.task_model.clone(),
                    started_at: snap.started_at.clone(),
                    finished_at: now.clone(),
                });
            }
            "stopped" => {
                snap.active = false;
                snap.phase = "stopped".into();
                snap.companion_state = "paused".into();
                snap.pending_confirm = None;
                snap.resumable = false;
                snap.message = "任务已停止".into();
                finished_item = Some(SkydiveHistoryItem {
                    id: snap.id.clone(),
                    goal: snap.goal.clone(),
                    mode: snap.mode.clone(),
                    private_app: snap.private_app.clone(),
                    status: "stopped".into(),
                    step_count: snap.step_count,
                    summary: snap.summary.clone(),
                    error: None,
                    task_model: snap.task_model.clone(),
                    started_at: snap.started_at.clone(),
                    finished_at: now.clone(),
                });
            }
            "helper_ended" => {
                let reason = val
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("辅助进程已结束")
                    .to_string();
                snap.warning = Some(reason);
            }
            _ => {
                changed = false;
            }
        }

        if changed {
            snap.updated_at = now;
            st.rev = st.rev.wrapping_add(1);
        }
        finished_item
    };

    if let Some(item) = history_to_save {
        if let Ok(guard) = manager().data_root.lock() {
            if let Some(ref root) = *guard {
                append_history_for_root(root, item);
            }
        }
    }
}

fn active_task_id() -> Option<String> {
    manager()
        .snapshot
        .lock()
        .ok()
        .and_then(|st| {
            st.snapshot
                .as_ref()
                .filter(|s| s.active)
                .map(|s| s.id.clone())
        })
}

fn start_esc_esc_monitor() {
    #[cfg(windows)]
    {
        if manager()
            .esc_monitor_running
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        std::thread::spawn(|| {
            use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_ESCAPE};
            let mut esc = EscEsc::default();
            let mut was_down = false;

            loop {
                let Some(task_id) = active_task_id() else {
                    break;
                };

                // While bridge holds keys for its own keystrokes, ignore synthetic Esc presses.
                if manager().keys_held.load(Ordering::SeqCst) {
                    was_down = false;
                    esc.reset();
                    std::thread::sleep(Duration::from_millis(25));
                    continue;
                }

                let is_down =
                    unsafe { ((GetAsyncKeyState(VK_ESCAPE.0 as i32) as u16) & 0x8000) != 0 };
                if is_down && !was_down && esc.press(Instant::now()) {
                    let stop_cmd = json!({
                        "dir": "command",
                        "type": "stop",
                        "task": task_id,
                    })
                    .to_string();
                    let _ = send_raw_to_bridge(&stop_cmd);
                    if let Ok(mut st) = manager().snapshot.lock() {
                        if let Some(ref mut snap) = st.snapshot {
                            if snap.active && snap.id == task_id {
                                snap.message = "已通过双击 Esc 触发紧急停止…".into();
                                snap.updated_at = now_iso();
                                st.rev = st.rev.wrapping_add(1);
                            }
                        }
                    }
                    esc.reset();
                }
                was_down = is_down;
                std::thread::sleep(Duration::from_millis(25));
            }

            manager().esc_monitor_running.store(false, Ordering::SeqCst);
        });
    }
    #[cfg(not(windows))]
    {
        let _ = EscEsc::default();
    }
}

// ============================================================================
// Fast Cached Win32 Visible Window Enumeration (3s TTL)
// ============================================================================

static APPS_CACHE: OnceLock<Mutex<Option<(Instant, Vec<SkydiveAppEntry>)>>> = OnceLock::new();
const APPS_CACHE_TTL: Duration = Duration::from_secs(3);

fn list_running_apps_cached() -> Vec<SkydiveAppEntry> {
    let cache = APPS_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some((ts, ref apps)) = *guard {
            if ts.elapsed() < APPS_CACHE_TTL {
                return apps.clone();
            }
        }
    }
    let fresh = enumerate_visible_apps();
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((Instant::now(), fresh.clone()));
    }
    fresh
}

#[cfg(windows)]
fn enumerate_visible_apps() -> Vec<SkydiveAppEntry> {
    use windows::core::{BOOL, PWSTR};
    use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM};
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowLongW, GetWindowTextLengthW, GetWindowTextW,
        GetWindowThreadProcessId, IsWindowVisible, GWL_EXSTYLE, WS_EX_TOOLWINDOW,
    };

    fn process_name_for_pid(pid: u32) -> Option<String> {
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
            let mut buf = [0u16; 512];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                PWSTR(buf.as_mut_ptr()),
                &mut len,
            )
            .is_ok();
            let _ = CloseHandle(handle);
            if !ok || len == 0 {
                return None;
            }
            let full = String::from_utf16_lossy(&buf[..len as usize]);
            let stem = StdPath::new(&full)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .trim();
            if stem.is_empty() {
                None
            } else {
                Some(stem.to_string())
            }
        }
    }

    struct Collector {
        seen_names: HashSet<String>,
        entries: Vec<SkydiveAppEntry>,
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let collector = &mut *(lparam.0 as *mut Collector);
        if !IsWindowVisible(hwnd).as_bool() {
            return BOOL(1);
        }
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if (ex_style & WS_EX_TOOLWINDOW.0) != 0 {
            return BOOL(1);
        }
        let title_len = GetWindowTextLengthW(hwnd);
        if title_len <= 0 {
            return BOOL(1);
        }
        let mut title_buf = vec![0u16; (title_len as usize) + 1];
        let copied = GetWindowTextW(hwnd, &mut title_buf);
        if copied <= 0 {
            return BOOL(1);
        }
        let title = String::from_utf16_lossy(&title_buf[..copied as usize])
            .trim()
            .to_string();
        if title.is_empty()
            || title == "Program Manager"
            || title == "Windows Input Experience"
            || title == "Settings"
        {
            return BOOL(1);
        }

        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == 0 {
            return BOOL(1);
        }

        let name = process_name_for_pid(pid).unwrap_or_else(|| title.clone());
        let key = name.to_lowercase();
        if key == "textinputhost" || key == "shellexperiencehost" || key == "searchhost" {
            return BOOL(1);
        }
        if collector.seen_names.insert(key) {
            collector.entries.push(SkydiveAppEntry { name, pid, title });
        }
        BOOL(1)
    }

    let mut collector = Collector {
        seen_names: HashSet::new(),
        entries: Vec::new(),
    };
    unsafe {
        let _ = EnumWindows(
            Some(enum_proc),
            LPARAM((&mut collector as *mut Collector) as isize),
        );
    }
    collector
        .entries
        .sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    collector.entries
}

#[cfg(not(windows))]
fn enumerate_visible_apps() -> Vec<SkydiveAppEntry> {
    Vec::new()
}

// ============================================================================
// Persistence: Per-App Notes & Run History (Memory-Cached Write-Through)
// ============================================================================

fn plain_note(text: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"(?i)`{3,}|~{3,}|<\|[^|<>]*\|>|</?\s*(?:system|user|assistant|developer|instructions?|tool)\b[^>]*>|\[/?INST\]|<<\s*/?\s*SYS\s*>>|^[#>\s]+|[-=_*]{3,}")
            .expect("plain_note regex")
    });
    let mut out = text.split_whitespace().collect::<Vec<_>>().join(" ");
    for _ in 0..8 {
        let cleaned = re
            .replace_all(&out, " ")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if cleaned == out {
            break;
        }
        out = cleaned;
    }
    out.chars().take(240).collect()
}

fn notes_path(data_root: &StdPath) -> PathBuf {
    data_root.join("skydive-app-notes.json")
}

fn history_path(data_root: &StdPath) -> PathBuf {
    data_root.join("skydive-history.json")
}

static APP_NOTES_CACHE: OnceLock<Mutex<Option<(PathBuf, BTreeMap<String, Vec<String>>)>>> =
    OnceLock::new();
static HISTORY_CACHE: OnceLock<Mutex<Option<(PathBuf, Vec<SkydiveHistoryItem>)>>> = OnceLock::new();

fn load_app_notes_from_root(data_root: &StdPath) -> BTreeMap<String, Vec<String>> {
    let p = notes_path(data_root);
    let cache = APP_NOTES_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some((ref cached_path, ref map)) = *guard {
            if cached_path == &p {
                return map.clone();
            }
        }
    }
    let loaded: BTreeMap<String, Vec<String>> = std::fs::read_to_string(&p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((p, loaded.clone()));
    }
    loaded
}

fn save_app_notes_for_root(
    data_root: &StdPath,
    map: &BTreeMap<String, Vec<String>>,
) -> Result<(), String> {
    let p = notes_path(data_root);
    if let Some(parent) = p.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let body = serde_json::to_string_pretty(map).map_err(|e| e.to_string())?;
    std::fs::write(&p, body).map_err(|e| e.to_string())?;
    if let Ok(mut guard) = APP_NOTES_CACHE.get_or_init(|| Mutex::new(None)).lock() {
        *guard = Some((p, map.clone()));
    }
    Ok(())
}

fn load_history_from_root(data_root: &StdPath) -> Vec<SkydiveHistoryItem> {
    let p = history_path(data_root);
    let cache = HISTORY_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some((ref cached_path, ref items)) = *guard {
            if cached_path == &p {
                return items.clone();
            }
        }
    }
    let loaded: Vec<SkydiveHistoryItem> = std::fs::read_to_string(&p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((p, loaded.clone()));
    }
    loaded
}

fn append_history_for_root(data_root: &StdPath, item: SkydiveHistoryItem) {
    let mut items = load_history_from_root(data_root);
    items.retain(|existing| existing.id != item.id);
    items.insert(0, item);
    if items.len() > MAX_HISTORY_ITEMS {
        items.truncate(MAX_HISTORY_ITEMS);
    }
    let p = history_path(data_root);
    if let Some(parent) = p.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(body) = serde_json::to_string_pretty(&items) {
        let _ = std::fs::write(&p, body);
    }
    if let Ok(mut guard) = HISTORY_CACHE.get_or_init(|| Mutex::new(None)).lock() {
        *guard = Some((p, items));
    }
}

// ============================================================================
// Local Ultra-Fast SenseVoiceSmall / whisper:small INT8 ONNX STT Worker
// ============================================================================

const SENSEVOICE_MODEL_NAME: &str = "sense-voice-small";
const SENSEVOICE_MODEL_DIR_NAME: &str = "sense-voice-small";
const WHISPER_MODEL_NAME: &str = "whisper:small";
const WHISPER_MODEL_DIR_NAME: &str = "whisper-small-quantized";
const WHISPER_WORKER_SCRIPT_NAME: &str = "freefall_whisper_worker.py";

#[derive(Clone)]
struct WhisperResolvedPaths {
    model_name: String,
    model_dir: Option<PathBuf>,
    worker_script: Option<PathBuf>,
    python_exe: Option<PathBuf>,
}

static WHISPER_PATHS_CACHE: OnceLock<Mutex<Option<(Instant, PathBuf, WhisperResolvedPaths)>>> =
    OnceLock::new();
const WHISPER_PATHS_CACHE_TTL: Duration = Duration::from_secs(30);

impl WhisperResolvedPaths {
    fn is_installed(&self) -> bool {
        self.model_dir.is_some() && self.worker_script.is_some() && self.python_exe.is_some()
    }
}

fn is_valid_sensevoice_model_dir(dir: &StdPath) -> bool {
    dir.is_dir()
        && dir.join("model.int8.onnx").is_file()
        && dir.join("tokens.txt").is_file()
}

fn is_valid_whisper_model_dir(dir: &StdPath) -> bool {
    dir.is_dir()
        && dir.join("encoder_model_quantized.onnx").is_file()
        && dir.join("decoder_model_merged_quantized.onnx").is_file()
        && dir.join("config.json").is_file()
}

fn resolve_whisper_paths(data_root: &StdPath) -> WhisperResolvedPaths {
    let cache = WHISPER_PATHS_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some((ts, ref cached_root, ref paths)) = *guard {
            if cached_root == data_root && ts.elapsed() < WHISPER_PATHS_CACHE_TTL {
                return paths.clone();
            }
        }
    }
    let fresh = resolve_whisper_paths_uncached(data_root);
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((Instant::now(), data_root.to_path_buf(), fresh.clone()));
    }
    fresh
}

fn resolve_whisper_paths_uncached(data_root: &StdPath) -> WhisperResolvedPaths {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()));
    let cwd = std::env::current_dir().ok();
    let workspace_res = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("resources");

    let collect_dirs = |folder_name: &str| -> Vec<PathBuf> {
        let mut out = Vec::new();
        if let Some(ref ed) = exe_dir {
            out.push(ed.join("resources").join(folder_name));
        }
        out.push(data_root.join("models").join(folder_name));
        if let Some(ref c) = cwd {
            out.push(c.join("resources").join(folder_name));
        }
        out.push(workspace_res.join(folder_name));
        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            out.push(
                PathBuf::from(local_app)
                    .join("ReadX-Rust")
                    .join("resources")
                    .join(folder_name),
            );
        }
        out
    };

    // 1. Model directory: prefer SenseVoiceSmall INT8 (~75ms, SOTA Chinese), fallback to whisper:small
    let mut model_dir: Option<PathBuf> = None;
    let mut model_name = SENSEVOICE_MODEL_NAME.to_string();
    if let Ok(env_dir) =
        std::env::var("READX_STT_MODEL_DIR").or_else(|_| std::env::var("READX_WHISPER_MODEL_DIR"))
    {
        let p = PathBuf::from(env_dir.trim());
        if is_valid_sensevoice_model_dir(&p) {
            model_dir = Some(p);
            model_name = SENSEVOICE_MODEL_NAME.to_string();
        } else if is_valid_whisper_model_dir(&p) {
            model_dir = Some(p);
            model_name = WHISPER_MODEL_NAME.to_string();
        }
    }
    if model_dir.is_none() {
        if let Some(sv) = collect_dirs(SENSEVOICE_MODEL_DIR_NAME)
            .into_iter()
            .find(|p| is_valid_sensevoice_model_dir(p))
        {
            model_dir = Some(sv);
            model_name = SENSEVOICE_MODEL_NAME.to_string();
        } else if let Some(wh) = collect_dirs(WHISPER_MODEL_DIR_NAME)
            .into_iter()
            .find(|p| is_valid_whisper_model_dir(p))
        {
            model_dir = Some(wh);
            model_name = WHISPER_MODEL_NAME.to_string();
        }
    }

    // 2. Worker script (`freefall_whisper_worker.py`)
    let mut script_candidates: Vec<PathBuf> = Vec::new();
    if let Ok(env_script) = std::env::var("READX_WHISPER_WORKER") {
        let p = PathBuf::from(env_script.trim());
        if !p.as_os_str().is_empty() {
            script_candidates.push(p);
        }
    }
    if let Some(ref ed) = exe_dir {
        script_candidates.push(ed.join("resources").join(WHISPER_WORKER_SCRIPT_NAME));
    }
    if let Some(ref c) = cwd {
        script_candidates.push(c.join("resources").join(WHISPER_WORKER_SCRIPT_NAME));
    }
    script_candidates.push(workspace_res.join(WHISPER_WORKER_SCRIPT_NAME));
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        script_candidates.push(
            PathBuf::from(local_app)
                .join("ReadX-Rust")
                .join("resources")
                .join(WHISPER_WORKER_SCRIPT_NAME),
        );
    }
    let worker_script = script_candidates.into_iter().find(|p| p.is_file());

    // 3. Python executable with sherpa-onnx / onnx-asr
    let mut py_candidates: Vec<PathBuf> = Vec::new();
    if let Ok(env_py) = std::env::var("READX_WHISPER_PYTHON") {
        let p = PathBuf::from(env_py.trim());
        if !p.as_os_str().is_empty() {
            py_candidates.push(p);
        }
    }
    if let Some(ref ed) = exe_dir {
        py_candidates.push(
            ed.join("resources")
                .join("whisper-venv")
                .join("Scripts")
                .join("python.exe"),
        );
        py_candidates.push(
            ed.join("resources")
                .join("whisper-venv")
                .join("bin")
                .join("python"),
        );
    }
    #[cfg(windows)]
    {
        py_candidates.push(PathBuf::from(
            r"E:\CODE\openSkydive\bridge\.venv\Scripts\python.exe",
        ));
        py_candidates.push(PathBuf::from(r"E:\CODE\freefall\.venv\Scripts\python.exe"));
    }
    if let Ok(env_py) = std::env::var("READX_OPENSKYDIVE_PYTHON") {
        let p = PathBuf::from(env_py.trim());
        if !p.as_os_str().is_empty() {
            py_candidates.push(p);
        }
    }
    if let Some(ref c) = cwd {
        py_candidates.push(
            c.join("resources")
                .join("whisper-venv")
                .join("Scripts")
                .join("python.exe"),
        );
        py_candidates.push(c.join(".venv").join("Scripts").join("python.exe"));
    }
    py_candidates.push(
        workspace_res
            .join("whisper-venv")
            .join("Scripts")
            .join("python.exe"),
    );
    let python_exe = py_candidates.into_iter().find(|p| p.is_file());

    WhisperResolvedPaths {
        model_name,
        model_dir,
        worker_script,
        python_exe,
    }
}

struct WhisperWorkerProcess {
    child: std::process::Child,
    stdin: std::process::ChildStdin,
    stdout: std::io::BufReader<std::process::ChildStdout>,
    load_ms: u64,
}

struct WhisperWorkerRuntime {
    proc: Option<WhisperWorkerProcess>,
    last_error: Option<String>,
    load_ms: Option<u64>,
}

static WHISPER_RUNTIME: OnceLock<Mutex<WhisperWorkerRuntime>> = OnceLock::new();
static WHISPER_WARMING: AtomicBool = AtomicBool::new(false);

fn whisper_runtime() -> &'static Mutex<WhisperWorkerRuntime> {
    WHISPER_RUNTIME.get_or_init(|| {
        Mutex::new(WhisperWorkerRuntime {
            proc: None,
            last_error: None,
            load_ms: None,
        })
    })
}

fn spawn_whisper_worker_process(
    paths: &WhisperResolvedPaths,
) -> Result<WhisperWorkerProcess, String> {
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};

    let python = paths
        .python_exe
        .as_ref()
        .ok_or_else(|| "未找到带 sherpa-onnx / onnx-asr 的 Python 环境".to_string())?;
    let script = paths
        .worker_script
        .as_ref()
        .ok_or_else(|| "未找到 freefall_whisper_worker.py".to_string())?;
    let model_dir = paths
        .model_dir
        .as_ref()
        .ok_or_else(|| "未找到本地语音识别模型目录".to_string())?;

    let mut cmd = Command::new(python);
    cmd.arg("-u")
        .arg(script)
        .arg("--model-dir")
        .arg(model_dir)
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUTF8", "1")
        .env("ORT_LOG_SEVERITY_LEVEL", "3")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动本地语音识别 Worker 失败: {e}"))?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "STT Worker 缺少 stdin".to_string())?;
    let stdout_raw = child
        .stdout
        .take()
        .ok_or_else(|| "STT Worker 缺少 stdout".to_string())?;
    let mut stdout = BufReader::new(stdout_raw);

    let mut line = String::new();
    let n = stdout
        .read_line(&mut line)
        .map_err(|e| format!("读取 STT Worker 启动响应失败: {e}"))?;
    if n == 0 {
        let _ = child.kill();
        let _ = child.wait();
        return Err("STT Worker 启动后异常退出".to_string());
    }
    let val: Value = serde_json::from_str(line.trim())
        .map_err(|e| format!("解析 STT Worker 启动消息失败: {e} ({line})"))?;
    if !val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
        let _ = child.kill();
        let _ = child.wait();
        let err = val
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("模型加载失败")
            .to_string();
        return Err(err);
    }
    let load_ms = val.get("loadMs").and_then(|v| v.as_u64()).unwrap_or(0);
    Ok(WhisperWorkerProcess {
        child,
        stdin,
        stdout,
        load_ms,
    })
}

fn ensure_whisper_warm(data_root: PathBuf) {
    let paths = resolve_whisper_paths(&data_root);
    if !paths.is_installed() {
        return;
    }
    {
        let rt = whisper_runtime().lock().unwrap_or_else(|e| e.into_inner());
        if rt.proc.is_some() {
            return;
        }
    }
    if WHISPER_WARMING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    tokio::task::spawn_blocking(move || {
        let mut rt = whisper_runtime().lock().unwrap_or_else(|e| e.into_inner());
        if rt.proc.is_none() {
            match spawn_whisper_worker_process(&paths) {
                Ok(proc_handle) => {
                    rt.load_ms = Some(proc_handle.load_ms);
                    rt.last_error = None;
                    rt.proc = Some(proc_handle);
                }
                Err(e) => {
                    rt.last_error = Some(e);
                }
            }
        }
        WHISPER_WARMING.store(false, Ordering::SeqCst);
    });
}

fn whisper_transcribe_blocking(
    data_root: &StdPath,
    pcm_base64: &str,
    sample_rate: u32,
    language: Option<&str>,
) -> Result<(String, u64), String> {
    use std::io::{BufRead, Write};

    let paths = resolve_whisper_paths(data_root);
    if !paths.is_installed() {
        return Err("本地语音识别模型或 Python 运行时未就绪".to_string());
    }

    let mut rt = whisper_runtime().lock().unwrap_or_else(|e| e.into_inner());
    let needs_spawn = match rt.proc.as_mut() {
        Some(p) => !matches!(p.child.try_wait(), Ok(None)),
        None => true,
    };
    if needs_spawn {
        if let Some(mut old) = rt.proc.take() {
            let _ = old.child.kill();
            let _ = old.child.wait();
        }
        match spawn_whisper_worker_process(&paths) {
            Ok(proc_handle) => {
                rt.load_ms = Some(proc_handle.load_ms);
                rt.last_error = None;
                rt.proc = Some(proc_handle);
            }
            Err(e) => {
                rt.last_error = Some(e.clone());
                return Err(e);
            }
        }
    }

    let proc_handle = rt
        .proc
        .as_mut()
        .ok_or_else(|| "STT Worker 未启动".to_string())?;
    let payload = json!({
        "op": "transcribe",
        "pcmBase64": pcm_base64,
        "sampleRate": sample_rate,
        "language": language.unwrap_or("zh"),
    });
    let mut line_out = payload.to_string();
    line_out.push('\n');

    if let Err(e) = proc_handle
        .stdin
        .write_all(line_out.as_bytes())
        .and_then(|_| proc_handle.stdin.flush())
    {
        if let Some(mut dead) = rt.proc.take() {
            let _ = dead.child.kill();
            let _ = dead.child.wait();
        }
        let msg = format!("写入 STT Worker 失败: {e}");
        rt.last_error = Some(msg.clone());
        return Err(msg);
    }

    let mut resp_line = String::new();
    match proc_handle.stdout.read_line(&mut resp_line) {
        Ok(0) => {
            if let Some(mut dead) = rt.proc.take() {
                let _ = dead.child.kill();
                let _ = dead.child.wait();
            }
            let msg = "STT Worker 意外断开".to_string();
            rt.last_error = Some(msg.clone());
            return Err(msg);
        }
        Err(e) => {
            if let Some(mut dead) = rt.proc.take() {
                let _ = dead.child.kill();
                let _ = dead.child.wait();
            }
            let msg = format!("读取 STT 识别结果失败: {e}");
            rt.last_error = Some(msg.clone());
            return Err(msg);
        }
        Ok(_) => {}
    }

    let val: Value = serde_json::from_str(resp_line.trim())
        .map_err(|e| format!("解析 STT 识别结果失败: {e}"))?;
    let elapsed_ms = val.get("elapsedMs").and_then(|v| v.as_u64()).unwrap_or(0);
    if !val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
        let err = val
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("语音识别失败")
            .to_string();
        rt.last_error = Some(err.clone());
        return Err(err);
    }
    rt.last_error = None;
    let text = val
        .get("text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    Ok((text, elapsed_ms))
}

// ============================================================================
// Helpers
// ============================================================================

fn current_platform_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

fn normalize_mode(raw: Option<&str>) -> (String, String, bool) {
    match raw.unwrap_or("act").trim().to_lowercase().as_str() {
        "background" => ("background".into(), "act".into(), true),
        "dry" | "dry-run" => ("dry".into(), "dry".into(), false),
        "guide" => ("guide".into(), "guide".into(), false),
        _ => ("act".into(), "act".into(), false),
    }
}

fn open_system_uri(uri: &str) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("cmd")
            .args(["/C", "start", "", uri])
            .creation_flags(0x0800_0000)
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(uri).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = std::process::Command::new("xdg-open").arg(uri).spawn();
    }
}

fn run_doctor_blocking(cfg: &AiProviderConfig, ping: bool) -> Value {
    let (inv, paths) = match build_doctor_invocation(cfg, ping) {
        Ok(pair) => pair,
        Err(e) => {
            return json!({
                "ok": false,
                "error": e,
                "bridgeReady": false,
            });
        }
    };

    let mut cmd = std::process::Command::new(&inv.program);
    cmd.args(&inv.args)
        .current_dir(&inv.cwd)
        .envs(inv.env.iter().cloned())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }

    match cmd.output() {
        Ok(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            let parsed_line = stdout
                .lines()
                .rev()
                .find(|l| l.trim().starts_with('{'))
                .and_then(|l| serde_json::from_str::<Value>(l.trim()).ok());
            if let Some(probe) = parsed_line {
                let runtime_ok = probe.get("runtime").map(|v| v.is_null()).unwrap_or(false);
                let model_ok = probe.get("model").map(|v| v.is_null()).unwrap_or(false);
                let ping_ok = probe
                    .get("ping")
                    .and_then(|p| {
                        if p.is_null() {
                            Some(true)
                        } else {
                            p.get("ok").and_then(Value::as_bool)
                        }
                    })
                    .unwrap_or(true);
                json!({
                    "ok": out.status.success() && runtime_ok && model_ok && ping_ok,
                    "probe": probe,
                    "bridgeDir": paths.bridge_dir.map(|p| p.display().to_string()),
                    "pythonPath": paths.python_exe.map(|p| p.display().to_string()),
                    "screenStreamPath": paths.screen_stream_exe.map(|p| p.display().to_string()),
                    "stderr": if stderr.is_empty() { Value::Null } else { json!(stderr) },
                })
            } else {
                json!({
                    "ok": false,
                    "error": if !stderr.is_empty() { stderr } else if !stdout.is_empty() { stdout } else { "doctor 未返回 JSON 报告".into() },
                    "exitCode": out.status.code(),
                    "bridgeDir": paths.bridge_dir.map(|p| p.display().to_string()),
                    "pythonPath": paths.python_exe.map(|p| p.display().to_string()),
                })
            }
        }
        Err(e) => json!({
            "ok": false,
            "error": format!("执行 openSkydive doctor 失败: {e}"),
        }),
    }
}

// ============================================================================
// Axum HTTP Handlers (`/v1/skydive/...`)
// ============================================================================

pub async fn skydive_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    set_manager_data_root(&state.cfg.data_root);
    let cfg = load_cfg(&state);
    let ai_ready = is_config_ready(&cfg);
    let bridge_paths = resolve_bridge_paths();
    let bridge_ready = bridge_paths.bridge_dir.is_some() && bridge_paths.python_exe.is_some();
    let bridge_alive = is_bridge_alive();
    let screen_stream_ready = bridge_paths.screen_stream_exe.is_some();

    let stt_paths = resolve_whisper_paths(&state.cfg.data_root);
    let stt_ready = stt_paths.is_installed();
    if stt_ready {
        ensure_whisper_warm(state.cfg.data_root.clone());
    }

    let running_apps = tokio::task::spawn_blocking(list_running_apps_cached)
        .await
        .unwrap_or_default();
    let app_notes_count = load_app_notes_from_root(&state.cfg.data_root)
        .values()
        .map(Vec::len)
        .sum();
    let history_count = load_history_from_root(&state.cfg.data_root).len();

    let checks = vec![
        json!({
            "id": "bridge",
            "label": "openSkydive Bridge 源码",
            "ok": bridge_paths.bridge_dir.is_some(),
            "detail": bridge_paths.bridge_dir.as_ref().map(|p| p.display().to_string()).unwrap_or_else(|| "未找到 vendor/openskydive/bridge".into()),
        }),
        json!({
            "id": "python",
            "label": "openJiuwen Python 运行时",
            "ok": bridge_paths.python_exe.is_some(),
            "detail": bridge_paths.python_exe.as_ref().map(|p| p.display().to_string()).unwrap_or_else(|| "未找到 .venv Python".into()),
        }),
        json!({
            "id": "screenStream",
            "label": "Screen Stream 硬件加速采集",
            "ok": screen_stream_ready,
            "detail": bridge_paths.screen_stream_exe.as_ref().map(|p| p.display().to_string()).unwrap_or_else(|| "可选：未检测到原生采集器".into()),
        }),
        json!({
            "id": "ai",
            "label": "AI 模型通道",
            "ok": ai_ready,
            "detail": format!("{} / {}", cfg.provider, cfg.model),
        }),
        json!({
            "id": "stt",
            "label": "本地离线语音识别 (SenseVoice)",
            "ok": stt_ready,
            "detail": if stt_ready { stt_paths.model_name.clone() } else { "未就绪，将回退浏览器识别".into() },
        }),
    ];

    Json(SkydiveStatusResponse {
        engine: SKYDIVE_ENGINE.into(),
        version: SKYDIVE_VERSION.into(),
        protocol: SKYDIVE_PROTOCOL.into(),
        platform: current_platform_name().into(),
        ready: bridge_ready && ai_ready,
        bridge_ready,
        bridge_alive,
        ai_ready,
        active_model: if cfg.model.trim().is_empty() && cfg.provider.eq_ignore_ascii_case("magpie") {
            MAGPIE_DEFAULT_MODEL.into()
        } else {
            cfg.model.clone()
        },
        active_provider: cfg.provider.clone(),
        modes: vec![
            "act".into(),
            "background".into(),
            "dry".into(),
            "guide".into(),
        ],
        default_mode: "act".into(),
        stt_model: stt_paths.model_name,
        stt_ready,
        screen_stream_ready,
        running_apps,
        app_notes_count,
        history_count,
        checks,
    })
}

pub async fn skydive_doctor(
    State(state): State<Arc<AppState>>,
    Query(q): Query<SkydiveDoctorQuery>,
) -> impl IntoResponse {
    set_manager_data_root(&state.cfg.data_root);
    let cfg = load_cfg(&state);
    let ping = q.ping.unwrap_or(false);
    let report = tokio::task::spawn_blocking(move || run_doctor_blocking(&cfg, ping))
        .await
        .unwrap_or_else(|e| json!({ "ok": false, "error": format!("doctor 任务异常: {e}") }));
    Json(report)
}

pub async fn skydive_apps() -> impl IntoResponse {
    let apps = tokio::task::spawn_blocking(list_running_apps_cached)
        .await
        .unwrap_or_default();
    Json(json!({ "apps": apps }))
}

pub async fn skydive_session_start(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SkydiveStartRequest>,
) -> impl IntoResponse {
    set_manager_data_root(&state.cfg.data_root);
    let goal = req.goal.trim().to_string();
    if goal.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "任务目标不能为空").into_response();
    }

    let (mode, wire_mode, is_bg) = normalize_mode(req.mode.as_deref());
    let private_app = req
        .private_app
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let use_demo = req.use_demo.unwrap_or(false);
    let confirmations_enabled = req.confirmations_enabled.unwrap_or(true);
    let language = req
        .language
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    let cfg = load_cfg(&state);
    if !use_demo && !is_config_ready(&cfg) {
        return api_err(
            StatusCode::BAD_REQUEST,
            "请先在 AI 设置中配置可用的模型通道，或开启 Demo 模式体验",
        )
        .into_response();
    }

    let launch_opts = BridgeLaunchOptions {
        private_app: private_app.clone(),
        use_demo,
        confirmations_enabled,
    };

    let cfg_clone = cfg.clone();
    let opts_clone = launch_opts.clone();
    let ensure_res = tokio::task::spawn_blocking(move || ensure_bridge_running(&cfg_clone, &opts_clone))
        .await
        .unwrap_or_else(|e| Err(format!("启动 Bridge 线程异常: {e}")));

    if let Err(e) = ensure_res {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response();
    }

    // If a previous task is still running on the same bridge, stop it first.
    if let Some(prev_id) = active_task_id() {
        let stop_prev = json!({
            "dir": "command",
            "type": "stop",
            "task": prev_id,
        })
        .to_string();
        let _ = send_raw_to_bridge(&stop_prev);
    }

    let task_id = format!("sd-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let now = now_iso();
    let snapshot = SkydiveSessionSnapshot {
        id: task_id.clone(),
        goal: goal.clone(),
        mode: mode.clone(),
        wire_mode: wire_mode.clone(),
        background: is_bg,
        private_app: private_app.clone(),
        use_demo,
        confirmations_enabled,
        active: true,
        phase: "starting".into(),
        companion_state: "thinking".into(),
        message: "正在启动 openSkydive 任务…".into(),
        step_count: 0,
        steps: Vec::new(),
        guides: Vec::new(),
        pending_confirm: None,
        resumable: false,
        task_model: if use_demo {
            Some("demo".into())
        } else if !cfg.model.trim().is_empty() {
            Some(format!("{}/{}", cfg.provider, cfg.model))
        } else {
            None
        },
        is_live_brain: false,
        steer_state: None,
        summary: None,
        error: None,
        detail: None,
        warning: None,
        started_at: now.clone(),
        updated_at: now,
    };

    {
        let mut st = manager()
            .snapshot
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        st.snapshot = Some(snapshot.clone());
        st.rev = st.rev.wrapping_add(1);
    }

    let notes_map = load_app_notes_from_root(&state.cfg.data_root);
    let mut start_cmd = json!({
        "dir": "command",
        "type": "start",
        "task": task_id,
        "text": goal,
        "mode": wire_mode,
        "background": is_bg,
        "ui": ["confirm_picture"],
        "notes": notes_map,
    });
    if let Some(lang) = language {
        start_cmd["language"] = json!(lang);
    }
    let start_line = start_cmd.to_string();

    if let Err(e) = send_tracked_command(&start_line) {
        if let Ok(mut st) = manager().snapshot.lock() {
            if let Some(ref mut snap) = st.snapshot {
                snap.active = false;
                snap.phase = "failed".into();
                snap.companion_state = "error".into();
                snap.error = Some(e.clone());
                snap.message = e.clone();
                snap.updated_at = now_iso();
                st.rev = st.rev.wrapping_add(1);
            }
        }
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response();
    }

    start_esc_esc_monitor();
    Json(snapshot).into_response()
}

pub async fn skydive_session_active(Query(q): Query<SkydiveActiveQuery>) -> impl IntoResponse {
    let st = manager()
        .snapshot
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let rev = st.rev;
    if q.since_rev == Some(rev) {
        return Json(json!({
            "unchanged": true,
            "rev": rev,
        }));
    }
    let mut session = st.snapshot.clone();
    if q.lite == Some(true) {
        if let Some(ref mut s) = session {
            if s.steps.len() > 24 {
                let start = s.steps.len() - 24;
                s.steps = s.steps[start..].to_vec();
            }
        }
    }
    Json(json!({
        "session": session,
        "rev": rev,
    }))
}

pub async fn skydive_session_follow_up(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(req): Json<SkydiveFollowUpRequest>,
) -> impl IntoResponse {
    set_manager_data_root(&state.cfg.data_root);
    let text = req.text.trim().to_string();
    if text.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "追问或纠偏内容不能为空").into_response();
    }

    let is_currently_active = manager()
        .snapshot
        .lock()
        .ok()
        .and_then(|st| st.snapshot.as_ref().map(|s| s.id == id && s.active))
        .unwrap_or(false);
    let steer = req.steer.unwrap_or(is_currently_active);

    let mut cmd = json!({
        "dir": "command",
        "type": "follow_up",
        "task": id,
        "text": text,
        "steer": steer,
    });
    if !steer {
        cmd["ui"] = json!(["confirm_picture"]);
        cmd["notes"] = json!(load_app_notes_from_root(&state.cfg.data_root));
    }
    let cmd_line = cmd.to_string();

    if let Err(e) = send_tracked_command(&cmd_line) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response();
    }

    let (rev, snapshot) = {
        let mut st = manager()
            .snapshot
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(ref mut snap) = st.snapshot {
            if snap.id == id {
                if !steer {
                    snap.active = true;
                    snap.phase = "thinking".into();
                    snap.companion_state = "thinking".into();
                    snap.pending_confirm = None;
                    snap.error = None;
                    snap.detail = None;
                    snap.message = format!("继续执行：{text}");
                } else {
                    snap.steer_state = Some("pending".into());
                    snap.message = format!("已发送纠偏指令：{text}");
                }
                snap.updated_at = now_iso();
                st.rev = st.rev.wrapping_add(1);
            }
        }
        (st.rev, st.snapshot.clone())
    };

    if !steer {
        start_esc_esc_monitor();
    }

    Json(json!({
        "ok": true,
        "rev": rev,
        "session": snapshot,
    }))
    .into_response()
}

pub async fn skydive_session_pause(Path(id): Path<String>) -> impl IntoResponse {
    let cmd = json!({
        "dir": "command",
        "type": "pause",
        "task": id,
    })
    .to_string();
    match send_raw_to_bridge(&cmd) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

pub async fn skydive_session_resume(Path(id): Path<String>) -> impl IntoResponse {
    let cmd = json!({
        "dir": "command",
        "type": "resume",
        "task": id,
    })
    .to_string();
    match send_raw_to_bridge(&cmd) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

pub async fn skydive_session_confirm(
    Path(id): Path<String>,
    Json(req): Json<SkydiveConfirmBody>,
) -> impl IntoResponse {
    let confirm_id = req.id.clone().or_else(|| {
        manager()
            .snapshot
            .lock()
            .ok()
            .and_then(|st| {
                st.snapshot
                    .as_ref()
                    .filter(|s| s.id == id)
                    .and_then(|s| s.pending_confirm.as_ref().map(|c| c.id.clone()))
            })
    });
    let Some(confirm_id) = confirm_id else {
        return api_err(StatusCode::BAD_REQUEST, "当前没有待确认的高危步骤").into_response();
    };

    let cmd = json!({
        "dir": "command",
        "type": "answer",
        "task": id,
        "id": confirm_id,
        "allow": req.approve,
    })
    .to_string();
    if let Err(e) = send_raw_to_bridge(&cmd) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response();
    }

    if let Ok(mut st) = manager().snapshot.lock() {
        if let Some(ref mut snap) = st.snapshot {
            if snap.id == id {
                snap.pending_confirm = None;
                snap.phase = "working".into();
                snap.companion_state = "working".into();
                snap.message = if req.approve {
                    "已批准，继续执行…".into()
                } else {
                    "已跳过该步骤，等待下一步…".into()
                };
                snap.updated_at = now_iso();
                st.rev = st.rev.wrapping_add(1);
            }
        }
    }

    Json(json!({ "ok": true })).into_response()
}

pub async fn skydive_session_stop(Path(id): Path<String>) -> impl IntoResponse {
    let cmd = json!({
        "dir": "command",
        "type": "stop",
        "task": id,
    })
    .to_string();
    let send_res = send_raw_to_bridge(&cmd);
    if send_res.is_err() {
        // Bridge might already have exited; ensure snapshot does not remain stuck active.
        if let Ok(mut st) = manager().snapshot.lock() {
            if let Some(ref mut snap) = st.snapshot {
                if snap.id == id && snap.active {
                    snap.active = false;
                    snap.phase = "stopped".into();
                    snap.companion_state = "paused".into();
                    snap.pending_confirm = None;
                    snap.message = "任务已停止".into();
                    snap.updated_at = now_iso();
                    st.rev = st.rev.wrapping_add(1);
                }
            }
        }
    }
    Json(json!({ "ok": true })).into_response()
}

pub async fn skydive_notes_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let map = load_app_notes_from_root(&state.cfg.data_root);
    let entries: Vec<SkydiveNoteEntry> = map
        .into_iter()
        .map(|(app, notes)| SkydiveNoteEntry { app, notes })
        .collect();
    Json(json!({ "notes": entries }))
}

pub async fn skydive_notes_add(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SkydiveAddNoteRequest>,
) -> impl IntoResponse {
    let app = plain_note(&req.app);
    let note = plain_note(&req.note);
    if app.is_empty() || note.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "应用名和笔记内容不能为空").into_response();
    }
    let mut map = load_app_notes_from_root(&state.cfg.data_root);
    if !map.contains_key(&app) && map.len() >= MAX_NOTE_APPS {
        return api_err(
            StatusCode::BAD_REQUEST,
            format!("最多支持 {MAX_NOTE_APPS} 个应用的专属笔记"),
        )
        .into_response();
    }
    let list = map.entry(app).or_default();
    if list.len() >= MAX_NOTES_PER_APP {
        return api_err(
            StatusCode::BAD_REQUEST,
            format!("每个应用最多支持 {MAX_NOTES_PER_APP} 条笔记"),
        )
        .into_response();
    }
    if !list.contains(&note) {
        list.push(note);
    }
    match save_app_notes_for_root(&state.cfg.data_root, &map) {
        Ok(()) => {
            let entries: Vec<SkydiveNoteEntry> = map
                .into_iter()
                .map(|(app, notes)| SkydiveNoteEntry { app, notes })
                .collect();
            Json(json!({ "ok": true, "notes": entries })).into_response()
        }
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

pub async fn skydive_notes_delete(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SkydiveDeleteNoteRequest>,
) -> impl IntoResponse {
    let mut map = load_app_notes_from_root(&state.cfg.data_root);
    let app = req.app.trim().to_string();
    if app == "*" {
        map.clear();
    } else if let Some(idx) = req.index {
        if let Some(list) = map.get_mut(&app) {
            if idx < list.len() {
                list.remove(idx);
            }
            if list.is_empty() {
                map.remove(&app);
            }
        }
    } else {
        map.remove(&app);
    }
    match save_app_notes_for_root(&state.cfg.data_root, &map) {
        Ok(()) => {
            let entries: Vec<SkydiveNoteEntry> = map
                .into_iter()
                .map(|(app, notes)| SkydiveNoteEntry { app, notes })
                .collect();
            Json(json!({ "ok": true, "notes": entries })).into_response()
        }
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

pub async fn skydive_history_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(json!({ "history": load_history_from_root(&state.cfg.data_root) }))
}

pub async fn skydive_history_clear(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let p = history_path(&state.cfg.data_root);
    let _ = std::fs::remove_file(&p);
    if let Ok(mut guard) = HISTORY_CACHE.get_or_init(|| Mutex::new(None)).lock() {
        *guard = Some((p, Vec::new()));
    }
    Json(json!({ "ok": true }))
}

pub async fn skydive_open_settings(
    Json(req): Json<SkydiveOpenSettingsRequest>,
) -> impl IntoResponse {
    let target = req.target.as_deref().unwrap_or("privacy");
    #[cfg(windows)]
    {
        let uri = match target {
            "microphone" => "ms-settings:privacy-microphone",
            "accessibility" => "ms-settings:easeofaccess",
            _ => "ms-settings:privacy",
        };
        open_system_uri(uri);
    }
    #[cfg(target_os = "macos")]
    {
        let uri = match target {
            "screen" => "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
            "microphone" => "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
            _ => "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
        };
        open_system_uri(uri);
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = target;
    }
    Json(json!({ "ok": true }))
}

pub async fn skydive_stt_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let paths = resolve_whisper_paths(&state.cfg.data_root);
    let installed = paths.is_installed();
    if installed {
        ensure_whisper_warm(state.cfg.data_root.clone());
    }
    let (loaded, load_ms, err) = {
        let mut rt = whisper_runtime().lock().unwrap_or_else(|e| e.into_inner());
        let alive = match rt.proc.as_mut() {
            Some(p) => matches!(p.child.try_wait(), Ok(None)),
            None => false,
        };
        if !alive {
            rt.proc = None;
        }
        (alive, rt.load_ms, rt.last_error.clone())
    };
    let loading = WHISPER_WARMING.load(Ordering::SeqCst);

    Json(SkydiveSttStatusResponse {
        engine: if installed {
            "local-whisper".into()
        } else {
            "browser-fallback".into()
        },
        model: paths.model_name,
        installed,
        ready: installed,
        loaded,
        loading,
        load_ms,
        model_dir: paths.model_dir.map(|p| p.display().to_string()),
        python_path: paths.python_exe.map(|p| p.display().to_string()),
        error: err,
    })
}

pub async fn skydive_stt_transcribe(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SkydiveSttRequest>,
) -> impl IntoResponse {
    let model_name = resolve_whisper_paths(&state.cfg.data_root).model_name;
    let b64 = req.pcm_base64.trim().to_string();
    if b64.is_empty() {
        return (
            StatusCode::OK,
            Json(SkydiveSttResponse {
                ok: true,
                text: String::new(),
                model: model_name,
                elapsed_ms: 0,
                error: None,
            }),
        );
    }
    let sr = req.sample_rate.unwrap_or(16_000).clamp(8_000, 48_000);
    let lang = req.language.clone();
    let data_root = state.cfg.data_root.clone();

    let res = tokio::task::spawn_blocking(move || {
        whisper_transcribe_blocking(&data_root, &b64, sr, lang.as_deref())
    })
    .await;

    match res {
        Ok(Ok((text, elapsed_ms))) => (
            StatusCode::OK,
            Json(SkydiveSttResponse {
                ok: true,
                text,
                model: model_name,
                elapsed_ms,
                error: None,
            }),
        ),
        Ok(Err(e)) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(SkydiveSttResponse {
                ok: false,
                text: String::new(),
                model: model_name,
                elapsed_ms: 0,
                error: Some(e),
            }),
        ),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(SkydiveSttResponse {
                ok: false,
                text: String::new(),
                model: model_name,
                elapsed_ms: 0,
                error: Some(format!("STT 任务异常: {e}")),
            }),
        ),
    }
}

// ============================================================================
// Lingshu / Lab Agent Tool Entry Point (`skydive`)
// ============================================================================

pub async fn call_skydive_agent_tool(
    state: &AppState,
    action: &str,
    args: &Value,
) -> (bool, String) {
    set_manager_data_root(&state.cfg.data_root);
    match action {
        "status" => {
            let cfg = load_cfg(state);
            let paths = resolve_bridge_paths();
            let bridge_ready = paths.bridge_dir.is_some() && paths.python_exe.is_some();
            let active_snap = manager().snapshot.lock().ok().and_then(|s| s.snapshot.clone());
            let info = json!({
                "engine": SKYDIVE_ENGINE,
                "version": SKYDIVE_VERSION,
                "bridgeReady": bridge_ready,
                "bridgeAlive": is_bridge_alive(),
                "aiReady": is_config_ready(&cfg),
                "provider": cfg.provider,
                "model": cfg.model,
                "screenStreamReady": paths.screen_stream_exe.is_some(),
                "activeSession": active_snap,
            });
            (
                true,
                serde_json::to_string_pretty(&info).unwrap_or_default(),
            )
        }
        "apps" | "list_apps" => {
            let apps = tokio::task::spawn_blocking(list_running_apps_cached)
                .await
                .unwrap_or_default();
            let lines: Vec<String> = apps
                .iter()
                .map(|a| format!("- {} (pid={}, title={:?})", a.name, a.pid, a.title))
                .collect();
            (
                true,
                format!(
                    "当前可见桌面应用（共 {} 个）：\n{}",
                    apps.len(),
                    lines.join("\n")
                ),
            )
        }
        "start" => {
            let goal = args
                .get("goal")
                .or_else(|| args.get("text"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if goal.is_empty() {
                return (false, "请提供要执行的桌面任务目标 (goal)".into());
            }
            let (mode, wire_mode, is_bg) =
                normalize_mode(args.get("mode").and_then(Value::as_str));
            let private_app = args
                .get("privateApp")
                .or_else(|| args.get("app"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());
            let use_demo = args
                .get("useDemo")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let confirmations_enabled = args
                .get("confirmationsEnabled")
                .and_then(Value::as_bool)
                .unwrap_or(true);

            let cfg = load_cfg(state);
            if !use_demo && !is_config_ready(&cfg) {
                return (false, "AI 模型通道未就绪，请先在设置中配置".into());
            }
            let opts = BridgeLaunchOptions {
                private_app: private_app.clone(),
                use_demo,
                confirmations_enabled,
            };
            let cfg_clone = cfg.clone();
            let opts_clone = opts.clone();
            let res = tokio::task::spawn_blocking(move || ensure_bridge_running(&cfg_clone, &opts_clone))
                .await
                .unwrap_or_else(|e| Err(format!("启动 Bridge 异常: {e}")));
            if let Err(e) = res {
                return (false, e);
            }

            let task_id = format!("sd-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
            let now = now_iso();
            let snap = SkydiveSessionSnapshot {
                id: task_id.clone(),
                goal: goal.clone(),
                mode: mode.clone(),
                wire_mode: wire_mode.clone(),
                background: is_bg,
                private_app: private_app.clone(),
                use_demo,
                confirmations_enabled,
                active: true,
                phase: "starting".into(),
                companion_state: "thinking".into(),
                message: "正在启动 openSkydive 任务…".into(),
                step_count: 0,
                steps: Vec::new(),
                guides: Vec::new(),
                pending_confirm: None,
                resumable: false,
                task_model: Some(format!("{}/{}", cfg.provider, cfg.model)),
                is_live_brain: false,
                steer_state: None,
                summary: None,
                error: None,
                detail: None,
                warning: None,
                started_at: now.clone(),
                updated_at: now,
            };
            if let Ok(mut st) = manager().snapshot.lock() {
                st.snapshot = Some(snap);
                st.rev = st.rev.wrapping_add(1);
            }

            let notes_map = load_app_notes_from_root(&state.cfg.data_root);
            let cmd = json!({
                "dir": "command",
                "type": "start",
                "task": task_id,
                "text": goal,
                "mode": wire_mode,
                "background": is_bg,
                "ui": ["confirm_picture"],
                "notes": notes_map,
            })
            .to_string();
            match send_tracked_command(&cmd) {
                Ok(()) => {
                    start_esc_esc_monitor();
                    (
                        true,
                        format!("已启动 openSkydive 任务 `{task_id}` (mode={mode})，可在悬浮窗实时查看执行进度与高危确认。"),
                    )
                }
                Err(e) => (false, e),
            }
        }
        "stop" => {
            if let Some(task_id) = active_task_id() {
                let cmd = json!({
                    "dir": "command",
                    "type": "stop",
                    "task": task_id,
                })
                .to_string();
                let _ = send_raw_to_bridge(&cmd);
                (true, format!("已向 openSkydive 任务 `{task_id}` 发送停止指令"))
            } else {
                (true, "当前没有运行中的 openSkydive 任务".into())
            }
        }
        "doctor" => {
            let cfg = load_cfg(state);
            let ping = args.get("ping").and_then(Value::as_bool).unwrap_or(false);
            let report = tokio::task::spawn_blocking(move || run_doctor_blocking(&cfg, ping))
                .await
                .unwrap_or_else(|e| json!({ "ok": false, "error": format!("doctor 异常: {e}") }));
            let ok = report.get("ok").and_then(Value::as_bool).unwrap_or(false);
            (
                ok,
                serde_json::to_string_pretty(&report).unwrap_or_default(),
            )
        }
        "notes" => {
            let map = load_app_notes_from_root(&state.cfg.data_root);
            (
                true,
                serde_json::to_string_pretty(&map).unwrap_or_else(|_| "{}".into()),
            )
        }
        other => (
            false,
            format!("未知 skydive action `{other}`，支持 status / apps / start / stop / doctor / notes"),
        ),
    }
}
