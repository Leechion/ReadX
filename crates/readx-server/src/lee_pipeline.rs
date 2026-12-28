//! 原版 Go `lee_import.go` / `lee_background.go` / `lee_progress.go` / `lee_runtime.go` /
//! `ocr/lee_adapter.go` / `translation_store.go` / `translated_pdf.go` 的完整 Rust 1:1 实现。
//!
//! 完整流程与 Go 版保持逐环节一致：
//!   1. `provider-case`（Python LeePDF pipeline）：PaddleOCR / MinerU 识别 + `document.v1.json` 归一化
//!   2. `project_normalized_document`：投影为完整 `ocr-layout:<key>` 与 `document_pages`
//!   3. `translate-only`（Python LeePDF pipeline）：领域语境 / 续接判定 / 术语保护 / 批量译文 /
//!      MathJax 校验 / 质检修复 / 逐页断点 checkpoint，支持通过本地 loopback `LeeAiCompatBridge`
//!      透明接入 WorkBuddy 等特殊认证提供商
//!   4. 并发逐页排版池（2–4 worker）：每页译文落盘即用 `RprEngine`（Node `render-translated-pdf.cjs`
//!      + `lee-pdf-rendering` + `Source Han Serif SC` + `fontkit` + `MathJax` + `pdf-lib`）渲染
//!      `rendered/pages/page-00001.pdf`，供阅读器实时预览
//!   5. 整本合并（`RprEngine::assemble_pages`），缺页或合并异常时降级 Python `render-only`
//!      （`rpr_fit` + `pikepdf_text_strip` + `Typst`），最终原子落盘 `<library>/<docKey>-translated.pdf`。

use crate::cjk_pdf::{OverlayBlock, OverlayPage};
use crate::routes::meta::{active_ocr_profile, OcrProfile};
use crate::rpr_engine::{RprEngine, RprProbe};
use crate::state::{now_iso, AppState};
use anyhow::{anyhow, bail, Context, Result};
use axum::extract::State as AxumState;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use readx_ai::{AiClient, ChatMessage};
use readx_core::models::{sha256_hex, AiProviderConfig};
use regex::Regex;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command as StdCommand, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command as TokioCommand;
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

// ============================================================================
// 1. 数据目录与运行时探测（对齐 Go lee_runtime.go / lee_import.go）
// ============================================================================

pub fn lee_data_dir(data_root: &Path) -> PathBuf {
    data_root.join("app").join("data")
}

pub fn lee_job_root(data_root: &Path, job_key: &str) -> PathBuf {
    lee_data_dir(data_root)
        .join("lee")
        .join("jobs")
        .join(job_key)
}

pub fn translation_cache_dir(data_root: &Path) -> PathBuf {
    data_root
        .join("app")
        .join("data")
        .join("v2")
        .join("cache")
}

pub fn lee_rendered_page_path(page_render_dir: &Path, page_number: usize) -> PathBuf {
    page_render_dir.join(format!("page-{page_number:05}.pdf"))
}

pub fn lee_translated_page_path(translated_dir: &Path, page_idx: usize) -> PathBuf {
    translated_dir.join(format!("page-{:03}.json", page_idx + 1))
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LeeRuntimeStatus {
    pub ready: bool,
    pub resources_root: String,
    pub python: String,
    pub python_error: String,
    pub python_ready: bool,
    pub python_probe: String,
    pub site_packages: String,
    pub backend_root: String,
    pub typst: String,
    pub typst_error: String,
    pub rendering_engine: String,
    pub fonts: String,
    pub render_script: String,
    pub node_modules: String,
    pub node_bin: String,
    pub render_ready: bool,
    pub render_error: String,
}

fn env_nonempty(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn candidate_resource_roots(data_root: &Path) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(p) = env_nonempty("READX_RESOURCES_DIR") {
        roots.push(PathBuf::from(p));
    }
    if let Some(p) = env_nonempty("CBCT_APP_RESOURCES_DIR") {
        roots.push(PathBuf::from(p));
    }
    if let Some(ws) = env_nonempty("READX_WORKSPACE_DIR") {
        let w = PathBuf::from(ws);
        roots.push(w.join("resources"));
        roots.push(w.join("windows").join("resources"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            roots.push(dir.join("resources"));
            if let Some(p1) = dir.parent() {
                roots.push(p1.join("Resources").join("resources"));
                roots.push(p1.join("resources"));
                if let Some(p2) = p1.parent() {
                    roots.push(p2.join("resources"));
                }
            }
        }
    }
    if !data_root.as_os_str().is_empty() {
        roots.push(data_root.join("resources"));
        roots.push(data_root.join("windows").join("resources"));
        if let Some(parent) = data_root.parent() {
            roots.push(parent.join("resources"));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        roots.push(cwd.join("resources"));
        roots.push(cwd.join("windows").join("resources"));
    }
    roots
}

pub fn resolve_resources_root(data_root: &Path) -> Option<PathBuf> {
    candidate_resource_roots(data_root).into_iter().find(|dir| {
        dir.join("vendor")
            .join("leepdf")
            .join("backend")
            .join("pipeline")
            .join("leepdf_pipeline")
            .join("entrypoints")
            .join("console.py")
            .is_file()
            || dir
                .join("rendering-engine")
                .join("engine")
                .join("src")
                .join("lee")
                .join("run.js")
                .is_file()
    })
}

pub fn resolve_lee_backend_root(data_root: &Path) -> Result<PathBuf> {
    let mut candidates = Vec::new();
    for res in candidate_resource_roots(data_root) {
        candidates.push(res.join("vendor").join("leepdf").join("backend"));
        if let Some(parent) = res.parent() {
            candidates.push(parent.join("vendor").join("leepdf").join("backend"));
        }
    }
    if let Some(ws) = env_nonempty("READX_WORKSPACE_DIR") {
        candidates.push(PathBuf::from(ws).join("vendor").join("leepdf").join("backend"));
    }
    if !data_root.as_os_str().is_empty() {
        candidates.push(
            data_root
                .join("windows")
                .join("vendor")
                .join("leepdf")
                .join("backend"),
        );
        candidates.push(data_root.join("vendor").join("leepdf").join("backend"));
    }
    candidates
        .into_iter()
        .find(|dir| {
            dir.join("pipeline")
                .join("leepdf_pipeline")
                .join("entrypoints")
                .join("console.py")
                .is_file()
        })
        .ok_or_else(|| {
            anyhow!(
                "READX_TRANSLATE_PACK_MISSING: 没有找到随 ReadX 提供的 LeePDF pipeline（vendor/leepdf/backend），请安装翻译排版引擎包"
            )
        })
}

pub fn resolve_lee_typst(data_root: &Path) -> Result<PathBuf> {
    if let Some(configured) = env_nonempty("TYPST_BIN") {
        let p = PathBuf::from(&configured);
        if p.is_file() {
            return Ok(p);
        }
        bail!("TYPST_BIN 指向的 typst 不存在: {configured}");
    }
    let bin_name = if cfg!(windows) { "typst.exe" } else { "typst" };
    // 1. ReadX 自管运行环境 `<data_root>/runtime/typst`（启动自检自动安装位置）
    if !data_root.as_os_str().is_empty() {
        let managed = data_root.join("runtime").join("typst").join(bin_name);
        if managed.is_file() {
            return Ok(managed);
        }
    }
    // 2. 安装包 / 资源目录内嵌 `resources/typst/typst(.exe)`
    for res in candidate_resource_roots(data_root) {
        let candidate = res.join("typst").join(bin_name);
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    // 3. 系统 PATH
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(bin_name);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }
    // 4. 常见用户 / 包管理器安装目录
    #[cfg(windows)]
    {
        if let Some(local) = env_nonempty("LOCALAPPDATA") {
            let local_p = PathBuf::from(&local);
            for candidate in [
                local_p.join("Microsoft").join("WinGet").join("Links").join(bin_name),
                local_p.join("Programs").join("typst").join(bin_name),
            ] {
                if candidate.is_file() {
                    return Ok(candidate);
                }
            }
        }
        if let Some(profile) = env_nonempty("USERPROFILE") {
            let p = PathBuf::from(&profile);
            for candidate in [
                p.join(".cargo").join("bin").join(bin_name),
                p.join(".local").join("bin").join(bin_name),
            ] {
                if candidate.is_file() {
                    return Ok(candidate);
                }
            }
        }
    }
    #[cfg(not(windows))]
    {
        for abs in ["/opt/homebrew/bin/typst", "/usr/local/bin/typst"] {
            let p = PathBuf::from(abs);
            if p.is_file() {
                return Ok(p);
            }
        }
        if let Some(home) = env_nonempty("HOME") {
            let h = PathBuf::from(home);
            for sub in [".cargo/bin/typst", ".local/bin/typst"] {
                let p = h.join(sub);
                if p.is_file() {
                    return Ok(p);
                }
            }
        }
    }
    bail!("未找到 typst（请安装 Typst 排版引擎，或设置 TYPST_BIN）")
}

fn resources_site_packages(resources_root: &Path) -> Option<PathBuf> {
    let candidate = if cfg!(windows) {
        resources_root.join("python").join("Lib").join("site-packages")
    } else {
        resources_root
            .join("python")
            .join("lib")
            .join("python3.12")
            .join("site-packages")
    };
    if candidate.is_dir() {
        Some(candidate)
    } else {
        None
    }
}

/// 对齐 Go `venvBasePython`：读取 `pyvenv.cfg` 中的 `home = ...`，返回基础解释器与 `site-packages`。
/// Windows 下避免直接执行低完整性目录里的 venv python 导致 `%TEMP%` 写入失败或 DLL 缺失。
fn venv_base_python(venv_root: &Path) -> (Option<PathBuf>, Option<PathBuf>) {
    let site = if cfg!(windows) {
        venv_root.join("Lib").join("site-packages")
    } else {
        venv_root.join("lib").join("python3.12").join("site-packages")
    };
    let site_opt = if site.is_dir() { Some(site) } else { None };
    let cfg_path = venv_root.join("pyvenv.cfg");
    let Ok(raw) = fs::read_to_string(&cfg_path) else {
        return (None, site_opt);
    };
    let mut home = String::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("home") {
            if let Some((_, rhs)) = trimmed.split_once('=') {
                home = rhs.trim().to_string();
                break;
            }
        }
    }
    if home.is_empty() {
        return (None, site_opt);
    }
    let bin = if cfg!(windows) { "python.exe" } else { "python3" };
    let base = PathBuf::from(&home).join(bin);
    if base.is_file() {
        (Some(base), site_opt)
    } else {
        (None, site_opt)
    }
}

fn probe_cache() -> &'static Mutex<HashMap<(String, String), bool>> {
    static CACHE: OnceLock<Mutex<HashMap<(String, String), bool>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn invalidate_probe_cache() {
    if let Ok(mut map) = probe_cache().lock() {
        map.clear();
    }
}

pub fn probe_lee_python(python: &str, site_packages: &str) -> (bool, String) {
    if python.trim().is_empty() {
        return (false, "未找到 Python 解释器".to_string());
    }
    let cache_key = (python.to_string(), site_packages.to_string());
    if let Ok(map) = probe_cache().lock() {
        if let Some(&ok) = map.get(&cache_key) {
            return if ok {
                (true, String::new())
            } else {
                (
                    false,
                    "管线依赖导入失败（PyMuPDF/pikepdf/Pillow 不可用，翻译引擎包未安装或损坏）"
                        .to_string(),
                )
            };
        }
    }
    let mut cmd = StdCommand::new(python);
    cmd.args([
        "-c",
        "import PIL, fitz, pikepdf, requests, urllib3; print('ok')",
    ])
    .env("PYTHONUTF8", "1")
    .stdin(Stdio::null());
    if !site_packages.trim().is_empty() {
        cmd.env("PYTHONPATH", site_packages);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let ok = match cmd.output() {
        Ok(out) => out.status.success() && String::from_utf8_lossy(&out.stdout).trim() == "ok",
        Err(_) => false,
    };
    if let Ok(mut map) = probe_cache().lock() {
        map.insert(cache_key, ok);
    }
    if ok {
        (true, String::new())
    } else {
        (
            false,
            "管线依赖导入失败（PyMuPDF/pikepdf/Pillow 不可用，翻译引擎包未安装或损坏）"
                .to_string(),
        )
    }
}

/// 返回 `(python_bin, site_packages)`，行为与 Go `leePipelinePython` 一致，
/// 且每个候选都用 `probe_lee_python` 实测依赖导入，绝不选中缺失 DLL 的解释器。
pub fn resolve_lee_python(data_root: &Path) -> Result<(String, String)> {
    let mut res_site_packages = String::new();
    let res_roots = candidate_resource_roots(data_root);
    for res in &res_roots {
        if let Some(site) = resources_site_packages(res) {
            res_site_packages = site.display().to_string();
            break;
        }
    }

    let mut candidates: Vec<(String, String)> = Vec::new();

    // 1. 显式环境变量 READX_PYTHON
    if let Some(configured) = env_nonempty("READX_PYTHON") {
        let p = PathBuf::from(&configured);
        if cfg!(windows) {
            if let Some(venv_root) = p.parent().and_then(|d| d.parent()) {
                let (base, site) = venv_base_python(venv_root);
                if let Some(b) = base {
                    let s = if !res_site_packages.is_empty() {
                        res_site_packages.clone()
                    } else {
                        site.map(|x| x.display().to_string()).unwrap_or_default()
                    };
                    candidates.push((b.display().to_string(), s));
                }
            }
        }
        candidates.push((configured, res_site_packages.clone()));
    }

    // 1.5 ReadX 自管运行环境 `<data_root>/runtime/python`（启动自检自动安装落盘位置）
    if !data_root.as_os_str().is_empty() {
        let managed_venv = data_root.join("runtime").join("python");
        if managed_venv.is_dir() {
            let direct = if cfg!(windows) {
                managed_venv.join("Scripts").join("python.exe")
            } else {
                managed_venv.join("bin").join("python3")
            };
            if direct.is_file() {
                candidates.push((direct.display().to_string(), String::new()));
            }
            let (base, site) = venv_base_python(&managed_venv);
            if let Some(base_py) = base {
                candidates.push((
                    base_py.display().to_string(),
                    site.map(|x| x.display().to_string()).unwrap_or_default(),
                ));
            }
        }
    }

    // 2. 资源目录内嵌 python/pyvenv.cfg 或 .lee-runtime
    for res in &res_roots {
        let py_dir = res.join("python");
        let (base, site) = venv_base_python(&py_dir);
        if let Some(b) = base {
            let s = site
                .map(|x| x.display().to_string())
                .unwrap_or_else(|| res_site_packages.clone());
            candidates.push((b.display().to_string(), s));
        }
        let bundled = if cfg!(windows) {
            py_dir.join("python.exe")
        } else {
            py_dir.join("bin").join("python3")
        };
        if bundled.is_file() {
            let s = resources_site_packages(res)
                .map(|x| x.display().to_string())
                .unwrap_or_else(|| res_site_packages.clone());
            candidates.push((bundled.display().to_string(), s));
        }
        if let Some(parent) = res.parent() {
            let venv_root = parent.join(".lee-runtime");
            if venv_root.is_dir() {
                let (b, s) = venv_base_python(&venv_root);
                if let Some(base_py) = b {
                    candidates.push((
                        base_py.display().to_string(),
                        s.map(|x| x.display().to_string()).unwrap_or_default(),
                    ));
                }
                let direct = if cfg!(windows) {
                    venv_root.join("Scripts").join("python.exe")
                } else {
                    venv_root.join("bin").join("python3")
                };
                if direct.is_file() {
                    candidates.push((direct.display().to_string(), String::new()));
                }
            }
        }
    }

    // 3. Windows `py -3.12` / `py -3.11` 与 PATH 中的 python/python3（挂上 resources site-packages）
    #[cfg(windows)]
    {
        for ver in ["-3.12", "-3.11"] {
            let mut cmd = StdCommand::new("py");
            cmd.args([ver, "-c", "import sys; print(sys.executable)"])
                .stdin(Stdio::null());
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x0800_0000);
            }
            if let Ok(out) = cmd.output() {
                if out.status.success() {
                    let resolved = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !resolved.is_empty() && Path::new(&resolved).is_file() {
                        if !res_site_packages.is_empty() {
                            candidates.push((resolved.clone(), res_site_packages.clone()));
                        }
                        candidates.push((resolved, String::new()));
                    }
                }
            }
        }
    }
    for name in ["python", "python3"] {
        if !res_site_packages.is_empty() {
            candidates.push((name.to_string(), res_site_packages.clone()));
        }
        candidates.push((name.to_string(), String::new()));
    }
    #[cfg(not(windows))]
    {
        for abs_py in [
            "/opt/homebrew/bin/python3.12",
            "/opt/homebrew/bin/python3.11",
            "/usr/local/bin/python3.12",
            "/usr/local/bin/python3.11",
            "/opt/homebrew/bin/python3",
            "/usr/local/bin/python3",
        ] {
            if Path::new(abs_py).is_file() {
                if !res_site_packages.is_empty() {
                    candidates.push((abs_py.to_string(), res_site_packages.clone()));
                }
                candidates.push((abs_py.to_string(), String::new()));
            }
        }
    }

    let mut seen = HashSet::new();
    for (py, site) in candidates {
        if !seen.insert((py.clone(), site.clone())) {
            continue;
        }
        let (ok, _) = probe_lee_python(&py, &site);
        if ok {
            return Ok((py, site));
        }
    }

    bail!(
        "READX_TRANSLATE_PACK_MISSING: 未找到翻译排版引擎（需要 Python 3.11/3.12 及 PyMuPDF/pikepdf/Pillow）。请安装翻译排版引擎包，或设置 READX_PYTHON"
    )
}

pub fn probe_lee_runtime(data_root: &Path) -> LeeRuntimeStatus {
    let mut st = LeeRuntimeStatus::default();
    if let Some(root) = resolve_resources_root(data_root) {
        st.resources_root = root.display().to_string();
    }
    match resolve_lee_python(data_root) {
        Ok((py, site)) => {
            st.python = py.clone();
            st.site_packages = site.clone();
            let (ok, probe_err) = probe_lee_python(&py, &site);
            st.python_ready = ok;
            st.python_probe = probe_err;
        }
        Err(e) => {
            st.python_error = e.to_string();
        }
    }
    if let Ok(backend) = resolve_lee_backend_root(data_root) {
        st.backend_root = backend.display().to_string();
    } else if st.python_error.is_empty() {
        st.python_ready = false;
        st.python_error = "未找到 LeePDF pipeline 入口（console.py）".to_string();
    }
    match resolve_lee_typst(data_root) {
        Ok(p) => st.typst = p.display().to_string(),
        Err(e) => st.typst_error = e.to_string(),
    }
    let rpr: RprProbe = RprEngine::probe(data_root);
    st.render_ready = rpr.ready();
    st.render_error = rpr.error.clone();
    st.rendering_engine = rpr.engine_dir.clone();
    st.fonts = rpr.font_dir.clone();
    st.render_script = rpr.script.clone();
    st.node_modules = rpr.node_modules_dir.clone();
    st.node_bin = rpr.node_bin.clone();
    // 主排版引擎使用 Typst（不再依赖 mathjax-full / Node.js）。
    st.ready = st.python_ready && !st.backend_root.is_empty() && !st.typst.is_empty();
    st
}

// ============================================================================
// 2. 本地 OpenAI 兼容桥（对齐 Go `newLeeAICompatBridge`）
//    使 Python LeePDF pipeline 可以无缝调用 WorkBuddy / CLI 等特殊鉴权模型
// ============================================================================

pub struct LeeAiCompatBridge {
    pub base_url: String,
    pub token: String,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

impl Drop for LeeAiCompatBridge {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

#[derive(Clone)]
struct BridgeState {
    ai_client: AiClient,
    cfg: AiProviderConfig,
    token: String,
}

#[derive(Deserialize)]
struct BridgeMessage {
    role: String,
    #[serde(default)]
    content: Value,
}

#[derive(Deserialize)]
struct BridgeChatRequest {
    #[serde(default)]
    messages: Vec<BridgeMessage>,
    #[serde(default)]
    temperature: Option<f32>,
    #[serde(default)]
    stream: bool,
    #[serde(default)]
    response_format: Option<Value>,
}

fn value_to_text(v: &Value) -> String {
    if let Some(s) = v.as_str() {
        return s.to_string();
    }
    if let Some(arr) = v.as_array() {
        let mut out = String::new();
        for item in arr {
            if let Some(t) = item.get("text").and_then(|x| x.as_str()) {
                out.push_str(t);
            }
        }
        return out;
    }
    String::new()
}

async fn bridge_chat_completions(
    AxumState(st): AxumState<Arc<BridgeState>>,
    headers: HeaderMap,
    Json(req): Json<BridgeChatRequest>,
) -> Response {
    let expected = format!("Bearer {}", st.token);
    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if auth != expected {
        return (StatusCode::UNAUTHORIZED, "unauthorized").into_response();
    }

    let mut msgs = Vec::with_capacity(req.messages.len());
    let mut sys_buf = String::new();
    let mut user_buf = String::new();
    for m in &req.messages {
        let content = value_to_text(&m.content);
        match m.role.as_str() {
            "system" | "developer" => {
                if !content.is_empty() {
                    if !sys_buf.is_empty() {
                        sys_buf.push_str("\n\n");
                    }
                    sys_buf.push_str(&content);
                }
            }
            "user" => {
                if !content.is_empty() {
                    if !user_buf.is_empty() {
                        user_buf.push_str("\n\n");
                    }
                    user_buf.push_str(&content);
                }
            }
            other => {
                if !content.is_empty() {
                    if !user_buf.is_empty() {
                        user_buf.push_str("\n\n");
                    }
                    user_buf.push_str(&format!("[{other}]\n{content}"));
                }
            }
        }
    }
    if !sys_buf.is_empty() {
        msgs.push(ChatMessage {
            role: "system".to_string(),
            content: sys_buf,
        });
    }
    if !user_buf.is_empty() {
        msgs.push(ChatMessage {
            role: "user".to_string(),
            content: user_buf,
        });
    }
    if msgs.is_empty() {
        return (StatusCode::BAD_REQUEST, "empty messages").into_response();
    }

    let rf = req
        .response_format
        .filter(|v| !v.is_null());

    match tokio::time::timeout(
        Duration::from_secs(600),
        st.ai_client
            .chat_with_options(&st.cfg, &msgs, req.temperature, rf),
    )
    .await
    {
        Ok(Ok(reply)) => {
            if req.stream {
                let mut sse = String::new();
                let bytes = reply.content.as_bytes();
                let mut start = 0usize;
                while start < bytes.len() {
                    let mut end = (start + 256).min(bytes.len());
                    while end < bytes.len() && end > start && (bytes[end] & 0xC0) == 0x80 {
                        end -= 1;
                    }
                    if end == start {
                        end = (start + 1).min(bytes.len());
                        while end < bytes.len() && (bytes[end] & 0xC0) == 0x80 {
                            end += 1;
                        }
                    }
                    let slice = std::str::from_utf8(&bytes[start..end]).unwrap_or("");
                    let chunk = json!({
                        "choices": [{"delta": {"content": slice}}]
                    });
                    sse.push_str(&format!("data: {chunk}\n\n"));
                    start = end;
                }
                sse.push_str("data: [DONE]\n\n");
                let mut resp = Response::new(axum::body::Body::from(sse));
                resp.headers_mut().insert(
                    header::CONTENT_TYPE,
                    header::HeaderValue::from_static("text/event-stream; charset=utf-8"),
                );
                resp.headers_mut().insert(
                    header::CACHE_CONTROL,
                    header::HeaderValue::from_static("no-cache"),
                );
                resp
            } else {
                Json(json!({
                    "choices": [{
                        "message": {
                            "role": "assistant",
                            "content": reply.content,
                        },
                        "finish_reason": "stop",
                    }]
                }))
                .into_response()
            }
        }
        Ok(Err(e)) => (StatusCode::BAD_GATEWAY, e.to_string()).into_response(),
        Err(_) => (StatusCode::GATEWAY_TIMEOUT, "AI request timeout").into_response(),
    }
}

pub async fn start_lee_ai_compat_bridge(
    ai_client: AiClient,
    cfg: AiProviderConfig,
) -> Result<LeeAiCompatBridge> {
    let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .context("绑定 Lee AI 兼容桥端口失败")?;
    let addr = listener.local_addr()?;
    let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let st = Arc::new(BridgeState {
        ai_client,
        cfg,
        token: token.clone(),
    });
    let app = Router::new()
        .route("/v1/chat/completions", post(bridge_chat_completions))
        .with_state(st);
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = shutdown_rx.await;
            })
            .await;
    });
    Ok(LeeAiCompatBridge {
        base_url: format!("http://{addr}/v1"),
        token,
        shutdown_tx: Some(shutdown_tx),
    })
}

pub fn load_translation_ai_cfg(state: &AppState) -> AiProviderConfig {
    crate::routes::ai::load_cfg_for_workflow(state, "translation")
}

fn provider_needs_compat_bridge(cfg: &AiProviderConfig) -> bool {
    matches!(
        cfg.provider.trim().to_lowercase().as_str(),
        "workbuddy" | "codex" | "claude" | "claude-code" | "kimi" | "gemini-cli" | "opencode"
    )
}

async fn resolve_lee_ai_connection(
    state: &AppState,
    cfg: &AiProviderConfig,
) -> Result<(String, String, String, Option<LeeAiCompatBridge>)> {
    if provider_needs_compat_bridge(cfg) {
        let bridge = start_lee_ai_compat_bridge(state.ai_client.clone(), cfg.clone()).await?;
        let url = bridge.base_url.clone();
        let key = bridge.token.clone();
        return Ok((url, key, "openai".to_string(), Some(bridge)));
    }
    let base_url = readx_core::public_base_url(cfg);
    if base_url.is_empty() {
        bail!("AI 助手设置中缺少模型服务地址");
    }
    let mut api_key = cfg.api_key.trim().to_string();
    if cfg.provider.trim().eq_ignore_ascii_case("magpie") && api_key.is_empty() {
        api_key = "magpie-local".to_string();
    }
    let protocol = if cfg.provider.trim().eq_ignore_ascii_case("anthropic") {
        "anthropic".to_string()
    } else {
        "openai".to_string()
    };
    Ok((base_url, api_key, protocol, None))
}

// ============================================================================
// 3. `document.v1.json` 投影 + `keepOriginalOCRText` + `translationCacheHash`
//    完整对齐 Go `ocr/lee_adapter.go` / `translated_pdf.go` / `translated_page.go` / `translation_store.go`
// ============================================================================

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutBlock {
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub source_order: i64,
    #[serde(default)]
    pub has_source_order: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub provider_block_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub raw_group_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub raw_global_group_id: String,
    #[serde(default)]
    pub raw_block_order: i64,
    #[serde(default)]
    pub has_raw_block_order: bool,
    #[serde(default)]
    pub text: String,
    #[serde(rename = "box", default)]
    pub box_rect: [f64; 4],
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub layout_role: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub semantic_role: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub structure_role: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub policy_reason: String,
    #[serde(default)]
    pub not_translatable: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub segments: Vec<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub lines: Vec<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub line_texts: Vec<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub column_layout_mode: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub column_index_guess: String,
    #[serde(default)]
    pub cross_column_merge_suspected: bool,
    #[serde(default)]
    pub reading_order_unreliable: bool,
    #[serde(default)]
    pub structure_unreliable: bool,
    #[serde(default)]
    pub text_missing_but_bbox_present: bool,
    #[serde(default)]
    pub peer_block_absorbed_text: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub suspected_peer_block_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub layout_mode: String,
    #[serde(default)]
    pub layout_split_x: f64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub layout_zone: String,
    #[serde(default)]
    pub layout_zone_rank: i64,
    #[serde(default)]
    pub layout_zone_size: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub boundary_role: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub continuation_group: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub continuation_signature: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub continuation_decision: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub continuation_previous: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub continuation_next: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub provider_continuation_role: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub provider_continuation_scope: String,
    #[serde(default)]
    pub provider_continuation_order: i64,
    #[serde(default)]
    pub provider_continuation_score: f64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub provider_continuation_skip: String,
    #[serde(default, alias = "retainMetadata", skip_serializing_if = "Option::is_none")]
    pub lee_metadata: Option<Value>,
    #[serde(default, alias = "retainContent", skip_serializing_if = "Option::is_none")]
    pub lee_content: Option<Value>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutPage {
    pub page: usize, // 1-based
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub blocks: Vec<LayoutBlock>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct LayoutDoc {
    #[serde(default)]
    pub pages: Vec<LayoutPage>,
}

fn lee_block_kind(block_type: &str, sub_type: &str, raw_label: &str) -> String {
    let sub = sub_type.trim().to_lowercase();
    match sub.as_str() {
        "image_footnote" | "table_footnote" => return "vision_footnote".to_string(),
        "body" | "heading" | "title" | "abstract" | "figure_caption" | "table_caption"
        | "reference_entry" | "formula_number" | "footnote" | "metadata" => return sub,
        "table_of_contents" => return "toc".to_string(),
        _ => {}
    }
    let from_label = crate::ocr::kind_for_label(raw_label);
    if !from_label.is_empty() && from_label != "body" {
        return from_label.to_string();
    }
    match block_type.trim().to_lowercase().as_str() {
        "text" => "body".to_string(),
        "formula" | "display_formula" | "equation" => "formula".to_string(),
        "table" => "table".to_string(),
        "image" | "figure" => "image".to_string(),
        "code" => "code".to_string(),
        _ => from_label.to_string(),
    }
}

fn parse_box_from_val(v: Option<&Value>) -> Option<[f64; 4]> {
    let arr = v?.as_array()?;
    if arr.len() < 4 {
        return None;
    }
    let b = [
        arr[0].as_f64()?,
        arr[1].as_f64()?,
        arr[2].as_f64()?,
        arr[3].as_f64()?,
    ];
    if b.iter().all(|x| x.is_finite()) && b[2] > b[0] && b[3] > b[1] {
        Some(b)
    } else {
        None
    }
}

fn project_lee_segments(raw: Option<&Value>) -> Vec<Value> {
    let Some(arr) = raw.and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for s in arr {
        let mut obj = serde_json::Map::new();
        if let Some(t) = s.get("type").and_then(|v| v.as_str()) {
            obj.insert("type".into(), json!(t));
        }
        if let Some(rt) = s.get("raw_type").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
            obj.insert("rawType".into(), json!(rt));
        }
        if let Some(txt) = s.get("text").and_then(|v| v.as_str()) {
            obj.insert("text".into(), json!(txt));
        }
        if let Some(b) = parse_box_from_val(s.get("bbox")) {
            obj.insert("box".into(), json!(b));
        }
        if let Some(p) = s.get("bbox_precision").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
            obj.insert("boxPrecision".into(), json!(p));
        }
        if let Some(sc) = s.get("score").and_then(|v| v.as_f64()) {
            obj.insert("score".into(), json!(sc));
        }
        out.push(Value::Object(obj));
    }
    out
}

fn project_lee_lines(raw: Option<&Value>) -> Vec<Value> {
    let Some(arr) = raw.and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for l in arr {
        let mut obj = serde_json::Map::new();
        if let Some(b) = parse_box_from_val(l.get("bbox")) {
            obj.insert("box".into(), json!(b));
        }
        if let Some(p) = l.get("bbox_precision").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
            obj.insert("bboxPrecision".into(), json!(p));
        }
        let spans = project_lee_segments(l.get("spans"));
        if !spans.is_empty() {
            obj.insert("spans".into(), Value::Array(spans));
        }
        out.push(Value::Object(obj));
    }
    out
}

fn extract_lee_line_texts(block: &Value) -> Vec<String> {
    if let Some(arr) = block
        .get("content")
        .and_then(|c| c.get("line_texts"))
        .and_then(|v| v.as_array())
    {
        let out: Vec<String> = arr
            .iter()
            .filter_map(|v| v.as_str().map(str::trim))
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect();
        if !out.is_empty() {
            return out;
        }
    }
    let mut out = Vec::new();
    if let Some(lines) = block.get("lines").and_then(|v| v.as_array()) {
        for l in lines {
            if let Some(spans) = l.get("spans").and_then(|v| v.as_array()) {
                let joined: String = spans
                    .iter()
                    .filter_map(|s| s.get("text").and_then(|v| v.as_str()))
                    .collect::<Vec<_>>()
                    .join("");
                let trimmed = joined.trim();
                if !trimmed.is_empty() {
                    out.push(trimmed.to_string());
                }
            }
        }
    }
    out
}

/// 投影 `ocr/normalized/document.v1.json` 为与 Go `ocr.ProjectNormalizedDocument` + `layoutDoc` 完全一致的结构。
pub fn project_normalized_document(data: &[u8]) -> Result<LayoutDoc> {
    let val: Value =
        serde_json::from_slice(data).context("解析 LeePDF document.v1 失败")?;
    let pages_arr = val
        .get("pages")
        .and_then(|v| v.as_array())
        .filter(|a| !a.is_empty())
        .ok_or_else(|| anyhow!("LeePDF document.v1 没有页面"))?;

    let mut pages = Vec::with_capacity(pages_arr.len());
    for (page_idx, pg) in pages_arr.iter().enumerate() {
        let width = pg.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let height = pg.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0);
        if width <= 0.0 || height <= 0.0 {
            bail!("LeePDF document.v1 第 {} 页缺少有效尺寸", page_idx + 1);
        }
        let p_index = pg
            .get("page_index")
            .and_then(|v| v.as_u64())
            .map(|x| x as usize)
            .unwrap_or(page_idx);
        let page_col_mode = pg
            .get("metadata")
            .and_then(|m| m.get("column_layout_mode"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        let mut blocks = Vec::new();
        if let Some(raw_blocks) = pg.get("blocks").and_then(|v| v.as_array()) {
            for sb in raw_blocks {
                let Some(box_rect) = parse_box_from_val(sb.get("bbox")) else {
                    continue;
                };
                let src_map = sb.get("source");
                let meta_map = sb.get("metadata");
                let policy_map = sb.get("policy");
                let cont_map = sb.get("continuation_hint");

                let raw_label = src_map
                    .and_then(|m| m.get("raw_type"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let b_type = sb.get("type").and_then(|v| v.as_str()).unwrap_or("");
                let sub_type = sb.get("sub_type").and_then(|v| v.as_str()).unwrap_or("");
                let kind = lee_block_kind(b_type, sub_type, raw_label);

                let translatable = policy_map
                    .and_then(|m| m.get("translate"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let blk_col_mode = meta_map
                    .and_then(|m| m.get("column_layout_mode"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| page_col_mode.clone());
                let raw_block_order = meta_map
                    .and_then(|m| m.get("raw_block_order"))
                    .and_then(|v| v.as_i64());

                blocks.push(LayoutBlock {
                    kind,
                    source_order: sb.get("order").and_then(|v| v.as_i64()).unwrap_or(0),
                    has_source_order: true,
                    provider_block_id: src_map
                        .and_then(|m| m.get("raw_block_id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    raw_group_id: meta_map
                        .and_then(|m| m.get("raw_group_id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    raw_global_group_id: meta_map
                        .and_then(|m| m.get("raw_global_group_id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    raw_block_order: raw_block_order.unwrap_or(0),
                    has_raw_block_order: raw_block_order.is_some(),
                    text: sb
                        .get("text")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string(),
                    box_rect,
                    layout_role: sb
                        .get("layout_role")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    semantic_role: sb
                        .get("semantic_role")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    structure_role: sb
                        .get("structure_role")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    policy_reason: policy_map
                        .and_then(|m| m.get("translate_reason"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    not_translatable: !translatable,
                    segments: project_lee_segments(sb.get("segments")),
                    lines: project_lee_lines(sb.get("lines")),
                    line_texts: extract_lee_line_texts(sb),
                    column_layout_mode: blk_col_mode,
                    column_index_guess: meta_map
                        .and_then(|m| m.get("column_index_guess"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    cross_column_merge_suspected: meta_map
                        .and_then(|m| m.get("cross_column_merge_suspected"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                    reading_order_unreliable: meta_map
                        .and_then(|m| m.get("reading_order_unreliable"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                    structure_unreliable: meta_map
                        .and_then(|m| m.get("structure_unreliable"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                    text_missing_but_bbox_present: meta_map
                        .and_then(|m| m.get("text_missing_but_bbox_present"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                    peer_block_absorbed_text: meta_map
                        .and_then(|m| m.get("peer_block_absorbed_text"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                    suspected_peer_block_id: meta_map
                        .and_then(|m| m.get("body_repair_peer_block_id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    layout_mode: String::new(),
                    layout_split_x: 0.0,
                    layout_zone: String::new(),
                    layout_zone_rank: 0,
                    layout_zone_size: 0,
                    boundary_role: String::new(),
                    continuation_group: cont_map
                        .and_then(|m| m.get("group_id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    continuation_signature: String::new(),
                    continuation_decision: String::new(),
                    continuation_previous: String::new(),
                    continuation_next: String::new(),
                    provider_continuation_role: cont_map
                        .and_then(|m| m.get("role"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    provider_continuation_scope: cont_map
                        .and_then(|m| m.get("scope"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    provider_continuation_order: cont_map
                        .and_then(|m| m.get("reading_order"))
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0),
                    provider_continuation_score: cont_map
                        .and_then(|m| m.get("confidence"))
                        .and_then(|v| v.as_f64())
                        .unwrap_or(0.0),
                    provider_continuation_skip: String::new(),
                    lee_metadata: meta_map.cloned(),
                    lee_content: sb.get("content").cloned(),
                });
            }
        }
        pages.push(LayoutPage {
            page: p_index + 1,
            width,
            height,
            blocks,
        });
    }
    Ok(LayoutDoc { pages })
}

pub fn load_layout_doc(state: &AppState, doc_key: &str) -> Option<LayoutDoc> {
    let val = state
        .load_app_state_value(&format!("ocr-layout:{doc_key}"))
        .ok()
        .flatten()?;
    if val.get("engine").and_then(|e| e.as_str()) == Some("readx-rust-box-overlay") {
        return None;
    }
    let doc: LayoutDoc = serde_json::from_value(val).ok()?;
    if doc.pages.is_empty() {
        None
    } else {
        Some(doc)
    }
}

pub fn role_for_kind(kind: &str) -> &'static str {
    match kind {
        "title" => "title",
        "heading" => "heading",
        "abstract" => "abstract",
        "toc" => "table_of_contents",
        "figure_caption" | "table_caption" | "vision_footnote" => "caption",
        _ => "body",
    }
}

/// 完全对齐 Go `translated_pdf.go:keepOriginalOCRText`。
pub fn keep_original_ocr_text(
    text: &str,
    page_index: usize,
    y: f64,
    page_height: f64,
    isolated: bool,
) -> bool {
    static RE_AFFIL: OnceLock<Regex> = OnceLock::new();
    static RE_AUTHOR_PAIR: OnceLock<Regex> = OnceLock::new();
    static RE_REF: OnceLock<Regex> = OnceLock::new();
    static RE_URL: OnceLock<Regex> = OnceLock::new();
    static RE_EMAIL: OnceLock<Regex> = OnceLock::new();
    static RE_COPYRIGHT: OnceLock<Regex> = OnceLock::new();
    static RE_STANDALONE: OnceLock<Regex> = OnceLock::new();
    static RE_ENUM: OnceLock<Regex> = OnceLock::new();
    static RE_SUP: OnceLock<Regex> = OnceLock::new();
    static RE_NAME: OnceLock<Regex> = OnceLock::new();
    static RE_CONTRIB: OnceLock<Regex> = OnceLock::new();
    static RE_HEX: OnceLock<Regex> = OnceLock::new();
    static RE_WORD: OnceLock<Regex> = OnceLock::new();

    let trimmed = text.trim();
    if trimmed.is_empty() {
        return true;
    }

    let compact = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.is_empty() {
        return true;
    }
    let stripped = compact.trim_matches(|c: char| {
        matches!(
            c,
            '(' | ')' | '[' | ']' | '<' | '>' | '"' | '\'' | '“' | '”' | '‘' | '’' | ',' | ';'
        )
    });
    let re_url = RE_URL.get_or_init(|| Regex::new(r"(?i)^(?:https?://|www\.)\S+$").unwrap());
    let re_email = RE_EMAIL
        .get_or_init(|| Regex::new(r"(?i)^[A-Z0-9._%+\-]+@[A-Z0-9.\-]+\.[A-Z]{2,}$").unwrap());
    if re_url.is_match(stripped) || re_email.is_match(stripped) {
        return true;
    }

    if isolated {
        let re_standalone = RE_STANDALONE.get_or_init(|| {
            Regex::new(r"^(?:[0-9]+\.?|\([0-9]+(?:\.[0-9]+)*[a-z]?\)|\[[0-9]+\]|\([A-Za-z]\)|\((?:i{1,3}|iv|vi{0,3}|ix|x)\))$").unwrap()
        });
        if re_standalone.is_match(&compact) {
            return true;
        }
        // looksLikeOCRProtocolHexDump
        let tokens: Vec<&str> = compact.split_whitespace().collect();
        if tokens.len() >= 24 {
            let re_hex = RE_HEX.get_or_init(|| Regex::new(r"^[0-9A-Fa-f]{2}$").unwrap());
            let hex_cnt = tokens.iter().filter(|t| re_hex.is_match(t)).count();
            let ratio = hex_cnt as f64 / tokens.len() as f64;
            if (hex_cnt >= 32 && ratio >= 0.55) || (hex_cnt >= 128 && ratio >= 0.35) {
                return true;
            }
        }
        // looksLikeOCRSpecialLongList
        let char_len = compact.chars().count();
        if char_len >= 900 && tokens.len() >= 130 {
            let w_cnt = tokens.len() as f64;
            let comma_density = compact.matches(',').count() as f64 / w_cnt;
            let re_enum =
                RE_ENUM.get_or_init(|| Regex::new(r"(?:^|\s)(?:\d{1,3}|[A-Z])[.)]\s+").unwrap());
            let re_sup =
                RE_SUP.get_or_init(|| Regex::new(r"\$\s*\^\s*\{?[\d,\-\s]+\}?\s*\$").unwrap());
            let re_name = RE_NAME.get_or_init(|| Regex::new(r"\b[A-Z][a-zA-Z'\-]{2,}\b").unwrap());
            let re_contrib = RE_CONTRIB.get_or_init(|| {
                Regex::new(r"(?i)\b(data contributors?|contributors?|authors?|affiliations?|corresponding authors?|acknowledgements?)\b").unwrap()
            });
            let numbered_density = re_enum.find_iter(&compact).count() as f64 / w_cnt;
            let sup_density = re_sup.find_iter(&compact).count() as f64 / w_cnt;
            let name_density = re_name.find_iter(&compact).count() as f64 / w_cnt;
            let head300: String = compact.chars().take(300).collect();
            if re_contrib.is_match(&head300) && (comma_density >= 0.12 || sup_density >= 0.08) {
                return true;
            }
            if numbered_density >= 0.12
                || (numbered_density >= 0.06 && comma_density >= 0.04)
                || (sup_density >= 0.14 && comma_density >= 0.10)
                || (comma_density >= 0.28 && name_density >= 0.50)
            {
                return true;
            }
        }
    }

    // Copyright notice check
    let re_word = RE_WORD.get_or_init(|| Regex::new(r"[A-Za-z0-9]+").unwrap());
    let re_copy = RE_COPYRIGHT.get_or_init(|| {
        Regex::new(r"(?i)\b(copyright|trademarks?|all rights reserved|periodicals)\b").unwrap()
    });
    if compact.chars().count() <= 220
        && re_word.find_iter(&compact).count() <= 32
        && re_copy.is_match(&compact)
    {
        let lower = compact.to_lowercase();
        let has_notice = [
            "all rights reserved",
            "copyright",
            "trademark",
            "trademarks",
            "registered trademark",
            "registered and unregistered",
            "intellectual property rights",
            "key symbol",
            "periodicals",
        ]
        .iter()
        .any(|m| lower.contains(m));
        let has_disclaimer = [
            "redistribution of this document",
            "accepts no liability",
            "written permission",
            "this material is distributed",
            "advised to seek independent professional advice",
        ]
        .iter()
        .any(|m| lower.contains(m));
        if has_notice && !has_disclaimer {
            return true;
        }
    }

    if trimmed.contains('@') || trimmed.to_lowercase().contains("doi.org") {
        return true;
    }
    if page_index == 0 && page_height > 0.0 && y < page_height * 0.3 {
        let re_affil = RE_AFFIL.get_or_init(|| {
            Regex::new(r"(?i)\b(?:university|institute|department|laboratory|college|school of)\b")
                .unwrap()
        });
        if re_affil.is_match(trimmed) {
            return true;
        }
        let re_author =
            RE_AUTHOR_PAIR.get_or_init(|| Regex::new(r"\b[A-Z][a-z]+\s+[A-Z][a-z]+\b").unwrap());
        if re_author.find_iter(trimmed).count() >= 2 {
            return true;
        }
    }
    let re_ref = RE_REF.get_or_init(|| Regex::new(r"^\s*\[\d+\]").unwrap());
    if re_ref.is_match(trimmed) {
        return true;
    }
    let lower = trimmed.to_lowercase();
    lower.starts_with("received ")
        || lower.starts_with("accepted ")
        || lower.starts_with("published ")
        || lower.starts_with("doi:")
        || lower.starts_with("arxiv")
}

#[derive(Clone, Debug)]
pub struct PageTranslationItem {
    pub item_id: String,
    pub page_index: usize,
    pub source: String,
    pub role: String,
    pub line_texts: Vec<String>,
    pub formula_texts: Vec<String>,
    pub continuation: bool,
    pub continuation_group: String,
    pub continuation_signature: String,
    pub context_before: String,
    pub context_after: String,
    pub cross_column_merge_suspected: bool,
    pub reading_order_unreliable: bool,
    pub structure_unreliable: bool,
}

fn has_sentence_end(text: &str) -> bool {
    let trimmed = text.trim();
    let Some(last) = trimmed.chars().last() else {
        return true;
    };
    matches!(
        last,
        '.' | '!' | '?' | '。' | '！' | '？' | '；' | ';' | ':' | '：' | ')' | '）' | ']' | '】' | '”' | '’' | '"' | '\''
    )
}

fn formula_texts_from_segments(segments: &[Value]) -> Vec<String> {
    let mut out = Vec::new();
    for seg in segments {
        let t = seg.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if t == "formula" || t == "inline_formula" {
            let txt = seg.get("text").and_then(|v| v.as_str()).unwrap_or("");
            if !txt.trim().is_empty() {
                out.push(txt.to_string());
            }
        }
    }
    out
}

fn unreliable_block(b: &LayoutBlock) -> bool {
    b.cross_column_merge_suspected || b.reading_order_unreliable || b.structure_unreliable
}

fn last_translatable_text(page: &LayoutPage) -> Option<String> {
    for b in page.blocks.iter().rev() {
        if !b.not_translatable && !b.text.trim().is_empty() {
            return Some(b.text.clone());
        }
    }
    None
}

fn first_translatable_text(page: &LayoutPage) -> Option<String> {
    for b in &page.blocks {
        if !b.not_translatable && !b.text.trim().is_empty() {
            return Some(b.text.clone());
        }
    }
    None
}

/// 对齐 Go `translated_page.go:pageTranslationItems`。
pub fn page_translation_items(
    page: &LayoutPage,
    before: Option<&LayoutPage>,
    after: Option<&LayoutPage>,
) -> (Vec<PageTranslationItem>, Vec<usize>, Vec<usize>) {
    let page_index = page.page.saturating_sub(1);
    let mut owners = Vec::new();
    let mut kept = Vec::new();
    for (idx, b) in page.blocks.iter().enumerate() {
        if b.not_translatable
            || keep_original_ocr_text(
                &b.text,
                page_index,
                b.box_rect[1],
                page.height,
                b.continuation_group.is_empty(),
            )
        {
            kept.push(idx);
        } else {
            owners.push(idx);
        }
    }
    let mut items = Vec::with_capacity(owners.len());
    for (offset, &block_idx) in owners.iter().enumerate() {
        let b = &page.blocks[block_idx];
        let unreliable = unreliable_block(b);
        let mut item = PageTranslationItem {
            item_id: format!("p{}-b{}", page_index + 1, block_idx + 1),
            page_index,
            source: b.text.clone(),
            role: role_for_kind(&b.kind).to_string(),
            line_texts: b.line_texts.clone(),
            formula_texts: formula_texts_from_segments(&b.segments),
            continuation: !b.continuation_group.is_empty(),
            continuation_group: b.continuation_group.clone(),
            continuation_signature: b.continuation_signature.clone(),
            context_before: if b.continuation_group.is_empty() {
                String::new()
            } else {
                b.continuation_previous.clone()
            },
            context_after: if b.continuation_group.is_empty() {
                String::new()
            } else {
                b.continuation_next.clone()
            },
            cross_column_merge_suspected: b.cross_column_merge_suspected,
            reading_order_unreliable: b.reading_order_unreliable,
            structure_unreliable: b.structure_unreliable,
        };
        if offset > 0 {
            let prev = &page.blocks[owners[offset - 1]];
            if item.continuation_group.is_empty()
                && prev.continuation_group.is_empty()
                && !unreliable
                && !unreliable_block(prev)
            {
                if item.context_before.is_empty() {
                    item.context_before = prev.text.clone();
                }
                item.continuation = !has_sentence_end(&prev.text);
            }
        } else if let Some(prev_page) = before {
            if item.continuation_group.is_empty() && !unreliable {
                if let Some(txt) = last_translatable_text(prev_page) {
                    if item.context_before.is_empty() {
                        item.context_before = txt.clone();
                    }
                    item.continuation = !has_sentence_end(&txt);
                }
            }
        }
        if offset + 1 < owners.len() {
            let next = &page.blocks[owners[offset + 1]];
            if item.continuation_group.is_empty()
                && item.context_after.is_empty()
                && !unreliable
                && !unreliable_block(next)
            {
                item.context_after = next.text.clone();
            }
        } else if let Some(next_page) = after {
            if item.continuation_group.is_empty() && !unreliable {
                if let Some(txt) = first_translatable_text(next_page) {
                    item.context_after = txt;
                }
            }
        }
        items.push(item);
    }
    (items, owners, kept)
}

pub fn count_lee_translation_units(pages: &[LayoutPage]) -> usize {
    pages
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let before = i.checked_sub(1).and_then(|j| pages.get(j));
            let after = pages.get(i + 1);
            page_translation_items(p, before, after).0.len()
        })
        .sum()
}

pub fn para_hash_32(source: &str) -> String {
    let mut h = Sha256::new();
    h.update(source.trim().as_bytes());
    let digest = h.finalize();
    hex::encode(&digest[..16])
}

/// 逐字节对齐 Go `translation_store.go:translationCacheHash`（v11 指纹）。
pub fn translation_cache_hash(item: &PageTranslationItem, cfg: Option<&AiProviderConfig>) -> String {
    if cfg.is_none()
        && item.continuation_group.is_empty()
        && !item.continuation
        && item.line_texts.len() <= 1
        && item.formula_texts.is_empty()
        && !item.cross_column_merge_suspected
        && !item.reading_order_unreliable
        && !item.structure_unreliable
        && item.context_before.trim().is_empty()
        && item.context_after.trim().is_empty()
    {
        return para_hash_32(&item.source);
    }
    let (before, after) = if item.continuation || !has_sentence_end(&item.source) {
        (item.context_before.trim(), item.context_after.trim())
    } else {
        ("", "")
    };
    let formulas_json = serde_json::to_string(&item.formula_texts).unwrap_or_else(|_| "[]".into());
    let (provider, model, endpoint, reasoning) = match cfg {
        Some(c) => (
            c.provider.trim().to_string(),
            c.model.trim().to_string(),
            readx_core::public_base_url(c),
            c.reasoning_effort.trim().to_string(),
        ),
        None => (String::new(), String::new(), String::new(), String::new()),
    };
    let line_texts_joined = item.line_texts.join("\n");
    let flags = format!(
        "{}/{}/{}",
        item.cross_column_merge_suspected, item.reading_order_unreliable, item.structure_unreliable
    );
    let parts = [
        "readx-translation-v11",
        "leepdf-prompt-general-sci-direct-math-policy-v10-math-mode-formula-segments",
        provider.as_str(),
        model.as_str(),
        endpoint.as_str(),
        reasoning.as_str(),
        item.source.trim(),
        item.continuation_group.trim(),
        item.continuation_signature.trim(),
        item.role.trim(),
        "", // StyleHint
        "null", // Go json.Marshal(nil []Term) == "null"
        formulas_json.as_str(),
        "direct_typst",
        line_texts_joined.as_str(),
        flags.as_str(),
        before,
        after,
    ];
    let identity = parts.join("\0");
    let mut h = Sha256::new();
    h.update(identity.as_bytes());
    let digest = h.finalize();
    hex::encode(&digest[..16])
}

// ============================================================================
// 4. 任务状态机与进度解析（对齐 Go `import_jobs.go` & `lee_progress.go`）
// ============================================================================

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobStage {
    pub key: String,
    pub label: String,
    pub status: String,
    #[serde(default)]
    pub message: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub substage: String,
    #[serde(default)]
    pub completed: i64,
    #[serde(default)]
    pub total: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub unit: String,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub result_count: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub result_unit: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub started_at: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub finished_at: String,
}

fn is_zero_i64(v: &i64) -> bool {
    *v == 0
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRun {
    pub id: String,
    pub started_at: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub finished_at: String,
    pub status: String,
    #[serde(default)]
    pub pages: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub error: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobResumeInfo {
    pub available: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub job_key: String,
    #[serde(default)]
    pub completed_items: i64,
    #[serde(default)]
    pub total_items: i64,
    #[serde(default)]
    pub completed_pages: i64,
    #[serde(default)]
    pub total_pages: i64,
    #[serde(default)]
    pub rendered_pages: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub phase: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentJob {
    pub key: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub document_key: String,
    #[serde(default)]
    pub name: String,
    pub status: String,
    #[serde(default)]
    pub started_at: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub error: String,
    #[serde(default)]
    pub pages: i64,
    #[serde(default)]
    pub stages: Vec<JobStage>,
    #[serde(default)]
    pub runs: Vec<JobRun>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resumable: Option<JobResumeInfo>,
}

impl DocumentJob {
    pub fn new(key: &str, name: &str, pages: i64) -> Self {
        let stamp = now_iso();
        Self {
            key: key.to_string(),
            document_key: String::new(),
            name: name.to_string(),
            status: "running".to_string(),
            started_at: stamp.clone(),
            updated_at: stamp.clone(),
            error: String::new(),
            pages,
            stages: vec![
                JobStage {
                    key: "ocr".into(),
                    label: "OCR".into(),
                    status: "pending".into(),
                    unit: "页".into(),
                    ..Default::default()
                },
                JobStage {
                    key: "translate".into(),
                    label: "翻译".into(),
                    status: "pending".into(),
                    unit: "段".into(),
                    ..Default::default()
                },
                JobStage {
                    key: "render".into(),
                    label: "渲染".into(),
                    status: "pending".into(),
                    unit: "页".into(),
                    ..Default::default()
                },
                JobStage {
                    key: "memory".into(),
                    label: "论文记忆".into(),
                    status: "pending".into(),
                    unit: "份".into(),
                    ..Default::default()
                },
            ],
            runs: vec![JobRun {
                id: stamp.clone(),
                started_at: stamp,
                finished_at: String::new(),
                status: "running".into(),
                pages,
                error: String::new(),
            }],
            resumable: None,
        }
    }

    pub fn stage_mut(&mut self, key: &str) -> Option<&mut JobStage> {
        self.stages.iter_mut().find(|s| s.key == key)
    }

    pub fn stage(&self, key: &str) -> Option<&JobStage> {
        self.stages.iter().find(|s| s.key == key)
    }

    pub fn set_stage(&mut self, key: &str, status: &str, message: &str, completed: i64, total: i64) {
        let stamp = now_iso();
        if let Some(st) = self.stage_mut(key) {
            if !status.is_empty() {
                st.status = status.to_string();
                match status {
                    "running" => {
                        if st.started_at.is_empty() {
                            st.started_at = stamp.clone();
                        }
                    }
                    "done" | "failed" | "skipped" | "cancelled" | "interrupted" => {
                        if !st.started_at.is_empty() && st.finished_at.is_empty() {
                            st.finished_at = stamp.clone();
                        }
                    }
                    _ => {}
                }
            }
            if !message.is_empty() {
                st.message = message.to_string();
            }
            if total >= 0 {
                st.total = total;
            }
            if completed >= 0 {
                st.completed = completed;
            }
        }
        self.updated_at = stamp;
    }

    pub fn complete_lee_translation(&mut self, blocks: usize, cached: usize) {
        self.set_stage(
            "translate",
            "done",
            &format!("全文翻译完成，已生成 {blocks} 块译文，缓存 {cached} 段"),
            blocks as i64,
            blocks as i64,
        );
        if let Some(st) = self.stage_mut("translate") {
            st.unit = "块".into();
            st.substage.clear();
            st.result_count = cached as i64;
            st.result_unit = "段".into();
        }
    }

    pub fn stop_active_stages(&mut self, status: &str, message: &str) {
        let target = match status {
            "cancelled" | "interrupted" => status,
            "failed" => "interrupted",
            _ => return,
        };
        let keys: Vec<String> = self
            .stages
            .iter()
            .filter(|s| s.status == "running")
            .map(|s| s.key.clone())
            .collect();
        for k in keys {
            self.set_stage(&k, target, message, -1, -1);
        }
    }
}

fn job_update_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

pub fn load_document_job_raw(state: &AppState, job_key: &str) -> Option<DocumentJob> {
    let val = state
        .load_app_state_value(&format!("import-job:{job_key}"))
        .ok()
        .flatten()?;
    serde_json::from_value(val).ok()
}

pub fn save_document_job(state: &AppState, job: &DocumentJob) {
    if let Ok(val) = serde_json::to_value(job) {
        let _ = state.save_app_state_value(&format!("import-job:{}", job.key), &val);
    }
}

pub fn link_import_job_document(state: &AppState, job_key: &str, document_key: &str) {
    if job_key.trim().is_empty() || document_key.trim().is_empty() {
        return;
    }
    let _ = state.save_app_state_value(&format!("import-job-document:{document_key}"), &json!(job_key));
    update_import_job(state, job_key, |job| {
        job.document_key = document_key.to_string();
    });
}

/// 标准化文档/任务标题用于匹配历史遗留的 `retranslate-*` 孤儿任务（去除「（重新翻译）」等后缀）。
pub fn normalize_job_title_key(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    loop {
        let trimmed = s.trim_end();
        let next = if let Some(x) = trimmed.strip_suffix("（重新识别并翻译）") {
            x
        } else if let Some(x) = trimmed.strip_suffix("(重新识别并翻译)") {
            x
        } else if let Some(x) = trimmed.strip_suffix("（重新翻译）") {
            x
        } else if let Some(x) = trimmed.strip_suffix("(重新翻译)") {
            x
        } else if let Some(x) = trimmed.strip_suffix(".pdf") {
            x
        } else if let Some(x) = trimmed.strip_suffix(".PDF") {
            x
        } else {
            break;
        };
        s = next.trim_end().to_string();
    }
    s.chars()
        .filter(|c| !c.is_whitespace())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// 当某篇文档已入库且译文 PDF 排版完成时，清理该文档此前残留的非运行态失败/中断/取消任务。
pub fn prune_stale_jobs_for_document(state: &AppState, doc_key: &str, keep_job_key: &str) {
    if doc_key.trim().is_empty() {
        return;
    }
    let live_keys: std::collections::HashSet<String> = state
        .job_cancels
        .lock()
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();
    let Ok(conn) = state.db_lock() else {
        return;
    };
    let doc_titles: std::collections::HashSet<String> = conn
        .query_row(
            "SELECT title, COALESCE(translated_title, '') FROM documents WHERE key = ?1 OR id = ?1 LIMIT 1",
            params![doc_key],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .ok()
        .map(|(t, tt)| {
            [normalize_job_title_key(&t), normalize_job_title_key(&tt)]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();

    let rows: Vec<(String, String)> = conn
        .prepare("SELECT key, value_json FROM app_state WHERE key >= 'import-job:' AND key < 'import-job;'")
        .ok()
        .and_then(|mut stmt| {
            stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .ok()
                .map(|it| it.flatten().collect())
        })
        .unwrap_or_default();

    let mut to_delete = Vec::new();
    for (full_key, raw) in rows {
        let Some(jk) = full_key.strip_prefix("import-job:") else {
            continue;
        };
        if jk == keep_job_key || live_keys.contains(jk) {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let status = v.get("status").and_then(|x| x.as_str()).unwrap_or("");
        if status == "running" || status == "done" {
            continue;
        }
        let dkey = v
            .get("documentKey")
            .and_then(|x| x.as_str())
            .unwrap_or("");
        let name = v
            .get("name")
            .or_else(|| v.get("title"))
            .and_then(|x| x.as_str())
            .unwrap_or("");
        let name_norm = normalize_job_title_key(name);
        let matched = dkey == doc_key
            || jk == doc_key
            || (!name_norm.is_empty() && doc_titles.contains(&name_norm));
        if matched {
            to_delete.push(full_key);
        }
    }
    for k in to_delete {
        let _ = conn.execute("DELETE FROM app_state WHERE key = ?1", params![k]);
    }
}

pub fn resolve_job_key_for_document(state: &AppState, doc_key: &str) -> String {
    state
        .load_app_state_value(&format!("import-job-document:{doc_key}"))
        .ok()
        .flatten()
        .and_then(|v| v.as_str().map(str::to_string))
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| doc_key.to_string())
}

pub fn begin_import_job(state: &AppState, job_key: &str, name: &str, pages: i64) -> DocumentJob {
    let _g = job_update_lock().lock().unwrap_or_else(|e| e.into_inner());
    let prev = load_document_job_raw(state, job_key);
    let mut job = DocumentJob::new(job_key, name, pages);
    if let Some(p) = prev {
        let mut runs = p.runs;
        runs.extend(job.runs);
        if runs.len() > 10 {
            let start = runs.len() - 10;
            runs = runs[start..].to_vec();
        }
        job.runs = runs;
    }
    save_document_job(state, &job);
    job
}

pub fn update_import_job<F: FnOnce(&mut DocumentJob)>(state: &AppState, job_key: &str, f: F) {
    let _g = job_update_lock().lock().unwrap_or_else(|e| e.into_inner());
    let Some(mut job) = load_document_job_raw(state, job_key) else {
        return;
    };
    f(&mut job);
    job.updated_at = now_iso();
    save_document_job(state, &job);
}

pub fn job_stage(
    state: &AppState,
    job_key: &str,
    stage: &str,
    status: &str,
    message: &str,
    completed: i64,
    total: i64,
) {
    update_import_job(state, job_key, |job| {
        if job.status == "cancelled" && status != "cancelled" {
            return;
        }
        job.set_stage(stage, status, message, completed, total);
    });
}

pub fn finish_import_job(state: &AppState, job_key: &str, status: &str, message: &str) {
    update_import_job(state, job_key, |job| {
        if job.status == "cancelled" && status != "cancelled" {
            return;
        }
        job.status = status.to_string();
        job.stop_active_stages(status, message);
        if !message.is_empty() {
            job.error = message.to_string();
        }
        let stamp = now_iso();
        if let Some(last) = job.runs.last_mut() {
            last.status = status.to_string();
            last.finished_at = stamp;
            last.error = job.error.clone();
            last.pages = job.pages;
        }
    });
}

pub fn populate_job_resumable(data_root: &Path, job: &mut DocumentJob) {
    if job.key.is_empty()
        || job.key.contains('/')
        || job.key.contains('\\')
        || !matches!(job.status.as_str(), "failed" | "interrupted" | "cancelled")
    {
        job.resumable = None;
        return;
    }
    let root = lee_job_root(data_root, &job.key);
    if !root
        .join("ocr")
        .join("normalized")
        .join("document.v1.json")
        .is_file()
    {
        job.resumable = None;
        return;
    }
    let mut info = JobResumeInfo {
        available: true,
        job_key: job.key.clone(),
        total_pages: job.pages,
        ..Default::default()
    };
    let translated_dir = root.join("translated");
    let checkpoint_path = translated_dir.join("translation-checkpoint.v1.json");
    if let Ok(raw) = fs::read(&checkpoint_path) {
        if let Ok(v) = serde_json::from_slice::<Value>(&raw) {
            info.phase = v
                .get("phase")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            if let Some(p) = v.get("progress") {
                info.completed_items = p
                    .get("completed_item_count")
                    .and_then(|x| x.as_i64())
                    .unwrap_or(0);
                info.total_items = p.get("item_count").and_then(|x| x.as_i64()).unwrap_or(0);
                info.completed_pages = p
                    .get("completed_page_count")
                    .and_then(|x| x.as_i64())
                    .unwrap_or(0);
            }
            if info.total_pages <= 0 {
                if let Some(arr) = v.get("pages").and_then(|x| x.as_array()) {
                    info.total_pages = arr.len() as i64;
                }
            }
        }
    } else if let Ok(rd) = fs::read_dir(&translated_dir) {
        let cnt = rd
            .flatten()
            .filter(|e| {
                let n = e.file_name().to_string_lossy().to_string();
                e.path().is_file() && n.starts_with("page-") && n.ends_with(".json")
            })
            .count();
        info.completed_pages = cnt as i64;
    }
    if let Ok(rd) = fs::read_dir(root.join("rendered").join("pages")) {
        let cnt = rd
            .flatten()
            .filter(|e| {
                let n = e.file_name().to_string_lossy().to_string();
                e.path().is_file() && n.starts_with("page-") && n.ends_with(".pdf")
            })
            .count();
        info.rendered_pages = cnt as i64;
    }
    job.resumable = Some(info);
}

/// 读取并校准任务状态：
/// - 进程重启后不再活跃的 `running` 任务自动标为 `interrupted`；
/// - 填充磁盘断点 `resumable` 信息，使前端显示「从断点继续翻译」。
pub fn load_job_for_api(state: &AppState, job_key: &str) -> Option<DocumentJob> {
    let mut job = load_document_job_raw(state, job_key)?;
    let is_live = state
        .job_cancels
        .lock()
        .map(|m| m.contains_key(job_key))
        .unwrap_or(false);
    let mut changed = false;
    if job.status == "running" && !is_live {
        job.status = "interrupted".to_string();
        for st in &mut job.stages {
            if st.status == "running" {
                st.status = "interrupted".to_string();
                st.message = "应用重启时处理被中断，可从断点继续翻译".to_string();
            }
        }
        changed = true;
    }
    if changed {
        save_document_job(state, &job);
    }
    populate_job_resumable(&state.cfg.data_root, &mut job);
    Some(job)
}

/// 对齐 Go `lee_progress.go:leeProgressUnit`
pub fn lee_progress_unit(unit: &str, substage: &str) -> &'static str {
    match unit.trim() {
        "page" => return "页",
        "batch" => return "批",
        "step" => return "步",
        "segment" => return "段",
        "block" => return "块",
        _ => {}
    }
    match substage.trim() {
        "page_policies" | "continuation_review" | "garbled_repair" | "render_pages" => "页",
        "translation_batches" => "块",
        "translation_tail_retry" => "批",
        "translation_prepare" | "domain_inference" | "render_prepare" | "render_prewarm"
        | "render_compile" => "步",
        "agent_repair" | "final_untranslated_recovery" => "项",
        _ => "",
    }
}

#[derive(Debug, Deserialize)]
struct LeeStageObservation {
    #[serde(default)]
    schema: String,
    #[serde(default)]
    user_stage: String,
    #[serde(default)]
    substage: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    stage_detail: String,
    #[serde(default)]
    progress_unit: String,
    #[serde(default)]
    progress_current: Option<i64>,
    #[serde(default)]
    progress_total: Option<i64>,
}

fn apply_lee_observation(state: &AppState, job_key: &str, ev: &LeeStageObservation) {
    let stage_key = match ev.user_stage.as_str() {
        "ocr" => "ocr",
        "translation" => "translate",
        "render" => "render",
        _ => return,
    };
    update_import_job(state, job_key, |job| {
        if job.status != "running" {
            return;
        }
        for k in ["ocr", "translate", "render"] {
            if k != stage_key {
                if k == "ocr" {
                    let is_running = job.stage("ocr").is_some_and(|s| s.status == "running");
                    if is_running {
                        let total = job.stage("ocr").map(|s| s.total).unwrap_or(0);
                        job.set_stage("ocr", "done", "Lee 已完成OCR", total, total);
                    }
                }
                continue;
            }
            let terminal = job
                .stage(k)
                .is_some_and(|s| s.status == "done" || s.status == "skipped");
            if terminal {
                return;
            }
            let msg = if !ev.stage_detail.is_empty() {
                ev.stage_detail.as_str()
            } else {
                ev.message.as_str()
            };
            job.set_stage(k, "running", msg, -1, -1);
            let unit = lee_progress_unit(&ev.progress_unit, &ev.substage);
            let mut ocr_pages_total = None;
            if let Some(st) = job.stage_mut(k) {
                let new_sub = !ev.substage.is_empty() && st.substage != ev.substage;
                if new_sub {
                    st.completed = 0;
                    st.total = 0;
                    st.substage = ev.substage.clone();
                }
                if !unit.is_empty()
                    && (k != "ocr" || unit == "页")
                    && (ev.progress_current.is_some() || ev.progress_total.is_some())
                {
                    if st.unit != unit && !new_sub {
                        st.completed = 0;
                        st.total = 0;
                    }
                    st.unit = unit.to_string();
                    if let Some(cur) = ev.progress_current {
                        st.completed = cur.max(0);
                    }
                    if let Some(tot) = ev.progress_total {
                        st.total = tot.max(0);
                        if k == "ocr" && unit == "页" {
                            ocr_pages_total = Some(st.total);
                        }
                    }
                }
            }
            if let Some(p) = ocr_pages_total {
                job.pages = p;
            }
            return;
        }
    });
}

fn parse_structured_failure(line: &str) -> Option<String> {
    let payload = line.trim().strip_prefix("structured failure json:")?;
    let v: Value = serde_json::from_str(payload).ok()?;
    let code = v.get("failure_code").and_then(|x| x.as_str()).unwrap_or("");
    let mut summary = v
        .get("summary")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let detail = v
        .get("detail")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim();
    let suggestion = v
        .get("suggestion")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim();
    if code == "python_unhandled_exception" && !detail.is_empty() {
        summary = detail.chars().take(500).collect();
    }
    if summary.is_empty() {
        return None;
    }
    if !suggestion.is_empty() {
        if suggestion.contains(&summary) {
            return Some(suggestion.to_string());
        }
        return Some(format!("{summary}；{suggestion}"));
    }
    Some(summary)
}

fn parse_checkpoint_pages(line: &str) -> Option<Vec<usize>> {
    if !line.contains("\"pipeline_checkpoint\"") {
        return None;
    }
    let v: Value = serde_json::from_str(line).ok()?;
    if v.get("event_type").and_then(|x| x.as_str()) != Some("pipeline_checkpoint") {
        return None;
    }
    let arr = v
        .get("payload")
        .and_then(|p| p.get("committed_pages"))
        .and_then(|c| c.as_array())?;
    let pages: Vec<usize> = arr
        .iter()
        .filter_map(|p| p.get("page_index").and_then(|x| x.as_u64()).map(|n| n as usize))
        .collect();
    if pages.is_empty() {
        None
    } else {
        Some(pages)
    }
}

fn tail_text_file(path: &Path, limit: usize) -> String {
    let Ok(raw) = fs::read_to_string(path) else {
        return String::new();
    };
    let trimmed = raw.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() > limit {
        chars[chars.len() - limit..].iter().collect()
    } else {
        trimmed.to_string()
    }
}

// ============================================================================
// 5. Python 阶段子进程执行器（对齐 Go `runLeeStageCommandWithHooks`）
// ============================================================================

fn build_ocr_stage_options(ocr: &OcrProfile) -> (Value, &'static str) {
    let token_env = if ocr.provider == "mineru" {
        "LEE_MINERU_API_TOKEN"
    } else {
        "LEE_PADDLE_API_TOKEN"
    };
    let mut opts = json!({
        "provider": ocr.provider,
        "credential_ref": format!("env:{token_env}"),
        "language": "ch",
        "disable_formula": false,
        "disable_table": false,
        "is_ocr": true,
        "poll_interval": 5,
        "poll_timeout": 1800,
    });
    if let Some(obj) = opts.as_object_mut() {
        if ocr.provider == "mineru" {
            obj.insert("model_version".into(), json!(ocr.model));
        } else {
            obj.insert("paddle_api_url".into(), json!(ocr.base_url));
            obj.insert("paddle_model".into(), json!(ocr.model));
        }
    }
    (opts, token_env)
}

#[allow(clippy::too_many_arguments)]
async fn run_lee_stage_command(
    state: &Arc<AppState>,
    job_key: &str,
    command: &str,
    spec_path: &Path,
    api_key: &str,
    ocr_env: Option<(&str, &str, Option<&str>)>,
    unit_cache_dir: Option<&Path>,
    cancel_flag: &Arc<AtomicBool>,
    checkpoint_tx: Option<mpsc::Sender<Vec<usize>>>,
) -> Result<()> {
    let (py, site_packages) = resolve_lee_python(&state.cfg.data_root)?;
    let backend_root = resolve_lee_backend_root(&state.cfg.data_root)?;
    let rpr_probe = RprEngine::probe(&state.cfg.data_root);
    let typst_path = resolve_lee_typst(&state.cfg.data_root).ok();

    let mut py_paths = vec![
        backend_root.join("pipeline").display().to_string(),
        backend_root.join("translation").display().to_string(),
        backend_root.join("base").display().to_string(),
        backend_root.join("math").display().to_string(),
    ];
    if let Some(prior) = env_nonempty("PYTHONPATH") {
        py_paths.push(prior);
    }
    if !site_packages.is_empty() {
        py_paths.push(site_packages);
    }
    let sep = if cfg!(windows) { ";" } else { ":" };
    let pythonpath = py_paths.join(sep);

    let job_dir = spec_path
        .parent()
        .ok_or_else(|| anyhow!("无效的 spec 路径"))?;
    let log_path = job_dir.join("lee-import.log");
    let mut cmd = TokioCommand::new(&py);
    cmd.args([
        "-m",
        "leepdf_pipeline.entrypoints.console",
        command,
        "--spec",
    ])
    .arg(spec_path)
    .current_dir(job_dir)
    .env("PYTHONPATH", &pythonpath)
    .env("PYTHONUTF8", "1")
    .env("PYTHONIOENCODING", "utf-8")
    .env("READX_LEE_TRANSLATION_API_KEY", api_key)
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    if let Some((tok_key, tok_val, mineru_url)) = ocr_env {
        cmd.env(tok_key, tok_val);
        if let Some(u) = mineru_url {
            cmd.env("LEE_MINERU_API_URL", u);
        }
    }
    if let Some(uc) = unit_cache_dir {
        cmd.env("LEE_TRANSLATION_UNIT_CACHE_DIR", uc);
    }
    if !rpr_probe.engine_dir.is_empty() {
        cmd.env("LEE_RPR_ENGINE_DIR", &rpr_probe.engine_dir);
    }
    if !rpr_probe.font_dir.is_empty() {
        cmd.env("LEE_PDF_FONTS_DIR", &rpr_probe.font_dir);
    }
    if !rpr_probe.node_modules_dir.is_empty() {
        cmd.env("LEE_RPR_NODE_MODULES_DIR", &rpr_probe.node_modules_dir);
    }
    if !rpr_probe.node_bin.is_empty() {
        cmd.env("LEEPDF_NODE_BIN", &rpr_probe.node_bin);
    }
    if let Some(typst) = typst_path {
        cmd.env("TYPST_BIN", typst);
        if std::env::var("LEE_RPR_ENGINE_OUTPUT")
            .map(|v| v.trim().is_empty())
            .unwrap_or(true)
        {
            cmd.env("LEE_RPR_ENGINE_OUTPUT", "typst");
        }
    }
    // 使用 Typst 主排版（direct_typst），关闭依赖 mathjax-full 的 Node 公式预检
    cmd.env("LEE_MATH_RENDER_CHECK", "0");
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }

    let mut child = cmd
        .spawn()
        .with_context(|| format!("启动 Lee {command} 阶段失败"))?;

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let log_file = Arc::new(Mutex::new(
        OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .with_context(|| format!("创建 Lee 日志失败: {}", log_path.display()))?,
    ));
    let failure_msg: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));

    let spawn_reader = |reader_opt: Option<Box<dyn tokio::io::AsyncRead + Unpin + Send>>| {
        let log_f = log_file.clone();
        let fail_m = failure_msg.clone();
        let st_c = state.clone();
        let jk = job_key.to_string();
        let cp_tx = checkpoint_tx.clone();
        tokio::spawn(async move {
            let Some(reader) = reader_opt else { return };
            let mut lines = BufReader::new(reader).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if let Ok(mut f) = log_f.lock() {
                    let _ = writeln!(f, "{line}");
                }
                let trimmed = line.trim();
                if let Some(fail_str) = parse_structured_failure(trimmed) {
                    if let Ok(mut fm) = fail_m.lock() {
                        *fm = fail_str;
                    }
                    continue;
                }
                if let Some(pages) = parse_checkpoint_pages(trimmed) {
                    if let Some(tx) = cp_tx.as_ref() {
                        let _ = tx.try_send(pages);
                    }
                    continue;
                }
                if trimmed.starts_with('{') {
                    if let Ok(ev) = serde_json::from_str::<LeeStageObservation>(trimmed) {
                        if ev.schema == "pipeline_stage_observation_v1" {
                            apply_lee_observation(&st_c, &jk, &ev);
                        }
                    }
                }
            }
        })
    };

    let h_out = spawn_reader(stdout.map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Unpin + Send>));
    let h_err = spawn_reader(stderr.map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Unpin + Send>));

    // 等待子进程退出或取消；取消时先写 `.cancel-requested` 给 Python 2.5s 落盘断点再强杀
    let mut cancel_notified_at: Option<tokio::time::Instant> = None;
    let status = loop {
        match child.try_wait()? {
            Some(status) => break status,
            None => {
                if cancel_flag.load(Ordering::Relaxed) {
                    match cancel_notified_at {
                        None => {
                            let _ = fs::write(job_dir.join(".cancel-requested"), b"cancelled\n");
                            cancel_notified_at = Some(tokio::time::Instant::now());
                        }
                        Some(ts) if ts.elapsed() >= Duration::from_millis(2500) => {
                            let _ = child.kill().await;
                            break child.wait().await?;
                        }
                        _ => {}
                    }
                }
                tokio::time::sleep(Duration::from_millis(120)).await;
            }
        }
    };

    let _ = h_out.await;
    let _ = h_err.await;

    if !status.success() {
        if cancel_flag.load(Ordering::Relaxed) {
            bail!("已取消");
        }
        let captured = failure_msg
            .lock()
            .map(|s| s.clone())
            .unwrap_or_default();
        let detail = if !captured.is_empty() {
            captured
        } else {
            let tail = tail_text_file(&log_path, 4000);
            if !tail.is_empty() {
                tail
            } else {
                format!("进程异常退出（退出码 {:?}）", status.code())
            }
        };
        bail!("Lee {command} 阶段失败: {detail}");
    }
    Ok(())
}

// ============================================================================
// 6. Stage 1：OCR + `document.v1.json` 归一化（对齐 Go `runLeePDFImport`）
// ============================================================================

pub async fn run_lee_pdf_import(
    state: &Arc<AppState>,
    job_key: &str,
    source_name: &str,
    pdf: &[u8],
    cancel_flag: &Arc<AtomicBool>,
    skip_metadata_note: bool,
) -> Result<LayoutDoc> {
    let ai_cfg = load_translation_ai_cfg(state);
    if !readx_ai::is_config_ready(&ai_cfg) {
        bail!("请先在 AI 助手设置中配置可用的模型");
    }
    let ocr = active_ocr_profile(state);
    if ocr.token.trim().is_empty() {
        let label = if ocr.provider == "mineru" {
            "MinerU"
        } else {
            "PaddleOCR"
        };
        bail!("请先在 AI 助手设置中配置 {label} 令牌");
    }
    if ocr.provider == "mineru" && pdf.len() > 200 * 1024 * 1024 {
        bail!("PDF 超过 MinerU 上传上限 200 MB");
    }
    if ocr.provider != "mineru" && pdf.len() > 50 * 1024 * 1024 {
        bail!("PDF 超过 PaddleOCR 上传上限 50 MB");
    }

    let job_root = lee_job_root(&state.cfg.data_root, job_key);
    for sub in [
        "source",
        "ocr",
        "translated",
        "rendered",
        "rendered/typst",
        "artifacts",
        "logs",
    ] {
        fs::create_dir_all(job_root.join(sub))
            .with_context(|| format!("创建 Lee 导入目录失败: {sub}"))?;
    }
    let clean_base = Path::new(source_name)
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| s.to_lowercase().ends_with(".pdf"))
        .unwrap_or("source.pdf");
    let source_path = job_root.join("source").join(clean_base);
    fs::write(&source_path, pdf).context("保存 Lee 输入 PDF 失败")?;

    let (base_url, api_key, protocol, _bridge) = resolve_lee_ai_connection(state, &ai_cfg).await?;
    let workers = readx_core::recommended_translation_workers(&state.cfg.data_root, &ai_cfg);
    let batch_size = if workers >= 8 { 1 } else { 4 };
    let (ocr_opts, token_env) = build_ocr_stage_options(&ocr);
    let lee_job_id = format!("readx-{}", &Uuid::new_v4().simple().to_string()[..24]);

    let spec = json!({
        "schema_version": "provider.stage.v1",
        "stage": "provider",
        "job": { "job_id": lee_job_id, "job_root": job_root.display().to_string(), "workflow": "ocr" },
        "source": { "file_path": source_path.display().to_string() },
        "ocr": ocr_opts,
        "translation": {
            "start_page": 0, "end_page": -1, "batch_size": batch_size, "workers": workers,
            "mode": "sci", "math_mode": "direct_typst", "skip_title_translation": false,
            "classify_batch_size": 12, "rule_profile_name": "general_sci",
            "context_mode": "needed", "glossary_mode": "matched", "memory_mode": "matched",
            "model": ai_cfg.model.trim(), "base_url": base_url,
            "provider": ai_cfg.provider.trim(),
            "credential_ref": "env:READX_LEE_TRANSLATION_API_KEY",
            "api_protocol": protocol, "thinking": ai_cfg.reasoning_effort.trim(),
            "resume_policy": "reuse_completed",
        },
        "render": {
            "render_mode": "auto", "engine": std::env::var("READX_RENDER_ENGINE").ok().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "typst".to_string()), "translated_pdf_name": "readx-translated.pdf",
            "font_unify_mode": "role_min", "source_cleanup_strategy": "pikepdf_text_strip",
        }
    });
    let spec_path = job_root.join("provider.stage.json");
    fs::write(&spec_path, serde_json::to_vec(&spec)?).context("写入 Lee pipeline 参数失败")?;

    job_stage(state, job_key, "ocr", "running", "Lee 正在识别并整理论文", 0, -1);
    job_stage(state, job_key, "translate", "pending", "等待 OCR 完成", 0, -1);

    let mineru_url = if ocr.provider == "mineru" {
        Some(ocr.base_url.as_str())
    } else {
        None
    };
    if let Err(e) = run_lee_stage_command(
        state,
        job_key,
        "provider-case",
        &spec_path,
        &api_key,
        Some((token_env, ocr.token.as_str(), mineru_url)),
        None,
        cancel_flag,
        None,
    )
    .await
    {
        if !cancel_flag.load(Ordering::Relaxed) {
            let msg = e.to_string();
            update_import_job(state, job_key, |job| {
                if job.status == "running" {
                    for st in &mut job.stages {
                        if st.status == "running" {
                            st.status = "failed".to_string();
                            st.message = msg.clone();
                        }
                    }
                }
            });
        }
        return Err(e);
    }

    let doc_v1_path = job_root.join("ocr").join("normalized").join("document.v1.json");
    let raw = fs::read(&doc_v1_path).context("Lee 未生成 document.v1.json")?;
    let layout_doc = project_normalized_document(&raw)?;
    let n_pages = layout_doc.pages.len() as i64;
    let units = count_lee_translation_units(&layout_doc.pages) as i64;
    if skip_metadata_note {
        job_stage(
            state,
            job_key,
            "ocr",
            "done",
            &format!("重新识别完成，共 {n_pages} 页"),
            n_pages,
            n_pages,
        );
        job_stage(
            state,
            job_key,
            "translate",
            "pending",
            "识别结果已更新，等待后台重新翻译",
            0,
            units,
        );
    } else {
        job_stage(
            state,
            job_key,
            "ocr",
            "done",
            "OCR 已完成，原文已可阅读",
            n_pages,
            n_pages,
        );
        job_stage(
            state,
            job_key,
            "translate",
            "pending",
            "已入库，阅读时后台逐页翻译",
            0,
            units,
        );
    }
    job_stage(
        state,
        job_key,
        "render",
        "pending",
        "等待全文翻译完成后排版",
        0,
        n_pages,
    );
    update_import_job(state, job_key, |job| {
        job.pages = n_pages;
    });
    Ok(layout_doc)
}

/// 将 OCR 投影结果持久化到 `document_pages` 和 `ocr-layout:<docKey>`（覆盖语义，对齐 Go `persistReimportedOCR`）。
pub fn persist_layout_and_pages(state: &AppState, doc_key: &str, layout: &LayoutDoc) -> Result<()> {
    let layout_val = serde_json::to_value(layout)?;
    let now = now_iso();
    let conn = state.db_lock()?;
    let tx = conn.unchecked_transaction()?;
    for pg in &layout.pages {
        let joined: String = pg
            .blocks
            .iter()
            .filter(|b| !b.not_translatable && !b.text.trim().is_empty())
            .map(|b| b.text.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        let h = sha256_hex(&joined);
        tx.execute(
            "INSERT INTO document_pages(document_id, page, text, hash, updated_at) VALUES(?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(document_id, page) DO UPDATE SET text = excluded.text, hash = excluded.hash, updated_at = excluded.updated_at",
            params![doc_key, pg.page as i64, joined, h, now],
        )?;
    }
    if !layout.pages.is_empty() {
        tx.execute(
            "DELETE FROM document_pages WHERE document_id = ?1 AND page > ?2",
            params![doc_key, layout.pages.len() as i64],
        )?;
    }
    let encoded = serde_json::to_string(&layout_val)?;
    tx.execute(
        "INSERT INTO app_state(key, value_json, updated_at) VALUES(?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        params![format!("ocr-layout:{doc_key}"), encoded, now],
    )?;
    tx.commit()?;
    Ok(())
}

// ============================================================================
// 7. 翻译产物加载、缓存匹配与单页 LeePDF 排版（对齐 Go `lee_background.go`）
// ============================================================================

#[derive(Clone, Debug)]
struct LeePageTranslation {
    page_index: usize,
    block_idx: Option<usize>,
    source: String,
    target: String,
}

fn normalize_ws_key(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 解析 `page-001.json` / `page-001-deepseek.json` / `page-001-workbuddy.json` 中的 1-based 页码，
/// 与 Go `lee_background.go:543` 的 `fmt.Sscanf(numStr, "%d", &pageNum)` 完全等价。
fn parse_lee_page_filename(name: &str) -> Option<usize> {
    let rest = name.strip_prefix("page-")?.strip_suffix(".json")?;
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse::<usize>().ok().filter(|&n| n > 0)
}

fn find_lee_translated_page_files(translated_dir: &Path, page_idx: usize) -> Vec<PathBuf> {
    let target_num = page_idx + 1;
    let mut matched = Vec::new();
    if let Ok(rd) = fs::read_dir(translated_dir) {
        for entry in rd.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if parse_lee_page_filename(&name) == Some(target_num) {
                matched.push(path);
            }
        }
    }
    matched.sort();
    matched
}

fn scan_changed_lee_pages(
    translated_dir: &Path,
    known_mtime: &mut HashMap<usize, SystemTime>,
) -> Vec<usize> {
    let Ok(rd) = fs::read_dir(translated_dir) else {
        return Vec::new();
    };
    let mut changed = Vec::new();
    for entry in rd.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if let Some(page_num) = parse_lee_page_filename(&name) {
            if let Ok(meta) = entry.metadata() {
                if let Ok(mtime) = meta.modified() {
                    let page_idx = page_num - 1;
                    if known_mtime.get(&page_idx) != Some(&mtime) {
                        known_mtime.insert(page_idx, mtime);
                        changed.push(page_idx);
                    }
                }
            }
        }
    }
    changed.sort_unstable();
    changed.dedup();
    changed
}

fn load_lee_translations_for_pages(
    translated_dir: &Path,
    page_indices: &[usize],
) -> Vec<LeePageTranslation> {
    let mut records = Vec::new();
    for &page_idx in page_indices {
        let files = find_lee_translated_page_files(translated_dir, page_idx);
        for path in files {
            let Ok(body) = fs::read(&path) else {
                continue;
            };
            let Ok(items) = serde_json::from_slice::<Vec<Value>>(&body) else {
                // 原子重命名落盘中的瞬时半写文件直接跳过
                continue;
            };
            for item in items {
                let p_idx = item
                    .get("page_idx")
                    .and_then(|v| v.as_u64())
                    .map(|x| x as usize)
                    .unwrap_or(page_idx);
                let block_idx = item
                    .get("block_idx")
                    .and_then(|v| v.as_u64())
                    .map(|x| x as usize);
                let src = item
                    .get("source_text")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let tgt = item
                    .get("translated_text")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                if !src.is_empty() && !tgt.is_empty() {
                    records.push(LeePageTranslation {
                        page_index: p_idx,
                        block_idx,
                        source: src.to_string(),
                        target: tgt.to_string(),
                    });
                }
            }
        }
    }
    records
}

fn load_all_lee_translations(translated_dir: &Path) -> Result<Vec<LeePageTranslation>> {
    let rd = fs::read_dir(translated_dir).context("读取 Lee 翻译产物目录失败")?;
    let mut page_indices = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if entry.path().is_file() {
            if let Some(p) = parse_lee_page_filename(&name) {
                page_indices.push(p - 1);
            }
        }
    }
    page_indices.sort_unstable();
    page_indices.dedup();
    let records = load_lee_translations_for_pages(translated_dir, &page_indices);
    if records.is_empty() {
        bail!("Lee 没有生成可用的段落译文");
    }
    Ok(records)
}

struct PersistSeg {
    hash: String,
    legacy_hash: String,
    source: String,
    target: String,
}

fn lee_output_segments_for_pages(
    pages: &[LayoutPage],
    translated: &[LeePageTranslation],
    cfg: &AiProviderConfig,
    dirty_pages: &[usize],
) -> (Vec<PersistSeg>, HashMap<usize, usize>) {
    let mut exact_queues: HashMap<(usize, String), std::collections::VecDeque<String>> =
        HashMap::new();
    let mut ws_queues: HashMap<(usize, String), std::collections::VecDeque<String>> =
        HashMap::new();
    let mut by_block_idx: HashMap<(usize, usize), String> = HashMap::new();
    for t in translated {
        if t.target.trim().is_empty() {
            continue;
        }
        exact_queues
            .entry((t.page_index, t.source.trim().to_string()))
            .or_default()
            .push_back(t.target.clone());
        ws_queues
            .entry((t.page_index, normalize_ws_key(&t.source)))
            .or_default()
            .push_back(t.target.clone());
        if let Some(b_idx) = t.block_idx {
            by_block_idx
                .entry((t.page_index, b_idx))
                .or_insert_with(|| t.target.clone());
        }
    }
    let mut segments = Vec::new();
    let mut counts = HashMap::new();
    for &p_idx in dirty_pages {
        let Some(page) = pages.get(p_idx) else {
            continue;
        };
        let before = p_idx.checked_sub(1).and_then(|j| pages.get(j));
        let after = pages.get(p_idx + 1);
        let (items, owners, _) = page_translation_items(page, before, after);
        let mut page_cnt = 0usize;
        for (item_idx, item) in items.iter().enumerate() {
            let Some(&blk_idx) = owners.get(item_idx) else {
                continue;
            };
            let Some(blk) = page.blocks.get(blk_idx) else {
                continue;
            };
            let exact_key = (p_idx, blk.text.trim().to_string());
            let ws_key = (p_idx, normalize_ws_key(&blk.text));
            let target = exact_queues
                .get_mut(&exact_key)
                .and_then(|q| q.pop_front())
                .or_else(|| {
                    by_block_idx
                        .get(&(p_idx, blk_idx))
                        .or_else(|| {
                            if blk.has_source_order && blk.source_order >= 0 {
                                by_block_idx.get(&(p_idx, blk.source_order as usize))
                            } else {
                                None
                            }
                        })
                        .cloned()
                })
                .or_else(|| ws_queues.get_mut(&ws_key).and_then(|q| q.pop_front()));
            let Some(target) = target else {
                continue;
            };
            segments.push(PersistSeg {
                hash: translation_cache_hash(item, Some(cfg)),
                legacy_hash: para_hash_32(&item.source),
                source: item.source.clone(),
                target,
            });
            page_cnt += 1;
        }
        counts.insert(p_idx, page_cnt);
    }
    (segments, counts)
}

fn persist_lee_segments(state: &AppState, doc_key: &str, segments: &[PersistSeg]) -> Result<()> {
    if segments.is_empty() {
        return Ok(());
    }
    let now = now_iso();
    let conn = state.db_lock()?;
    let tx = conn.unchecked_transaction()?;
    for seg in segments {
        if seg.source.trim().is_empty() || seg.target.trim().is_empty() {
            continue;
        }
        tx.execute(
            "INSERT INTO translations(document_id, para_hash, source, target, updated_at) VALUES(?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(document_id, para_hash) DO UPDATE SET source = excluded.source, target = excluded.target, updated_at = excluded.updated_at",
            params![doc_key, seg.hash, seg.source, seg.target, now],
        )?;
        // 同时写一份 legacy para_hash 便于旧路由/阅读器预览命中
        if seg.legacy_hash != seg.hash {
            tx.execute(
                "INSERT INTO translations(document_id, para_hash, source, target, updated_at) VALUES(?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(document_id, para_hash) DO UPDATE SET source = excluded.source, target = excluded.target, updated_at = excluded.updated_at",
                params![doc_key, seg.legacy_hash, seg.source, seg.target, now],
            )?;
        }
    }
    tx.commit()?;
    Ok(())
}

/// 仅从 SQLite 缓存读取本页各 item 译文（与 Go `translatePageItemsMode(..., cachedOnly=true)` 一致）：
/// 先查 `translationCacheHash`，未命中时按同文档精确 `trim(source)` 兜底。
pub fn lookup_cached_page_targets(
    state: &AppState,
    doc_key: &str,
    items: &[PageTranslationItem],
    cfg: Option<&AiProviderConfig>,
) -> Vec<String> {
    if items.is_empty() {
        return Vec::new();
    }
    let Ok(conn) = state.db_lock() else {
        return vec![String::new(); items.len()];
    };
    let mut by_hash: HashMap<String, String> = HashMap::new();
    let mut by_source: HashMap<String, String> = HashMap::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT para_hash, source, target FROM translations WHERE document_id = ?1 AND trim(target) <> ''",
    ) {
        if let Ok(rows) = stmt.query_map(params![doc_key], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        }) {
            for (h, src, tgt) in rows.flatten() {
                if tgt.trim().is_empty() {
                    continue;
                }
                by_hash.entry(h).or_insert_with(|| tgt.clone());
                let tr = src.trim().to_string();
                if !tr.is_empty() {
                    by_source.entry(tr).or_insert(tgt);
                }
            }
        }
    }
    items
        .iter()
        .map(|item| {
            let h = translation_cache_hash(item, cfg);
            if let Some(t) = by_hash.get(&h) {
                return t.clone();
            }
            let lh = para_hash_32(&item.source);
            if let Some(t) = by_hash.get(&lh) {
                return t.clone();
            }
            by_source
                .get(item.source.trim())
                .cloned()
                .unwrap_or_default()
        })
        .collect()
}

fn page_render_cache_path(
    cache_dir: &Path,
    doc_key: &str,
    source_sha256: &str,
    page_number: usize,
    blocks: &[OverlayBlock],
) -> PathBuf {
    let blocks_val: Vec<Value> = blocks
        .iter()
        .map(|b| {
            json!({
                "text": b.text,
                "box": b.box_rect,
                "role": b.role,
                "align": b.align,
            })
        })
        .collect();
    let sig = serde_json::to_vec(&json!({
        "renderVersion": 3,
        "documentKey": doc_key,
        "sourceSHA256": source_sha256,
        "page": page_number,
        "blocks": blocks_val,
    }))
    .unwrap_or_default();
    let mut h = Sha256::new();
    h.update(&sig);
    let hex_key = hex::encode(&h.finalize()[..16]);
    cache_dir.join(format!("page-{hex_key}.pdf"))
}

fn page_extract_cache_path(cache_dir: &Path, source_sha256: &str, page_number: usize) -> PathBuf {
    let mut h = Sha256::new();
    h.update(format!("extract:{page_number}:{source_sha256}").as_bytes());
    let hex_key = hex::encode(&h.finalize()[..16]);
    cache_dir.join(format!("page-{hex_key}.pdf"))
}

fn write_atomic_pdf(dest: &Path, data: &[u8]) -> Result<()> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = dest.with_extension(format!("pdf.{}.tmp", Uuid::new_v4().simple()));
    fs::write(&tmp, data)?;
    if fs::rename(&tmp, dest).is_err() {
        fs::copy(&tmp, dest)?;
        let _ = fs::remove_file(&tmp);
    }
    Ok(())
}

/// 使用原版 `RprEngine`（Node `render-translated-pdf.cjs` + `Source Han Serif SC` + `MathJax`）
/// 渲染单页译文 PDF，并落盘到 `<jobRoot>/rendered/pages/page-00001.pdf` 与缓存目录。
fn render_lee_single_page_sync(
    rpr: &RprEngine,
    cache_dir: &Path,
    doc_key: &str,
    source_pdf: &Path,
    source_sha256: &str,
    page_number: usize,
    page: &LayoutPage,
    owners: &[usize],
    targets: &[String],
    out_page_path: &Path,
) -> Result<()> {
    let mut blocks = Vec::new();
    for (idx, &blk_idx) in owners.iter().enumerate() {
        let Some(tgt) = targets.get(idx).map(|s| s.trim()).filter(|s| !s.is_empty()) else {
            continue;
        };
        let Some(blk) = page.blocks.get(blk_idx) else {
            continue;
        };
        let role = role_for_kind(&blk.kind).to_string();
        let align = if role == "body" && (blk.box_rect[2] - blk.box_rect[0]) > page.width * 0.25 {
            "justify".to_string()
        } else {
            "left".to_string()
        };
        let mut line_heights: Vec<f64> = blk
            .lines
            .iter()
            .filter_map(|l| parse_box_from_val(l.get("box").or_else(|| l.get("bbox"))))
            .map(|b| b[3] - b[1])
            .filter(|h| h.is_finite() && *h > 2.0)
            .collect();
        line_heights.sort_by(|a, b| a.total_cmp(b));
        let source_line_height = if line_heights.is_empty() {
            0.0
        } else {
            line_heights[line_heights.len() / 2]
        };
        let source_line_count = line_heights.len().max(blk.line_texts.len());
        blocks.push(OverlayBlock {
            box_rect: blk.box_rect,
            text: tgt.to_string(),
            role,
            cover_fill: [1.0, 1.0, 1.0],
            align,
            source_line_count,
            source_line_height,
            ..Default::default()
        });
    }

    fs::create_dir_all(cache_dir)?;
    if blocks.is_empty() {
        let cache_path = page_extract_cache_path(cache_dir, source_sha256, page_number);
        if !cache_path.is_file() {
            rpr.extract_page(source_pdf, page_number as u32, &cache_path)?;
        }
        let bytes = fs::read(&cache_path)?;
        write_atomic_pdf(out_page_path, &bytes)?;
        return Ok(());
    }

    let cache_path = page_render_cache_path(cache_dir, doc_key, source_sha256, page_number, &blocks);
    if !cache_path.is_file() {
        let owner_set: BTreeSet<usize> = owners.iter().copied().collect();
        let obstacles: Vec<[f64; 4]> = page
            .blocks
            .iter()
            .enumerate()
            .filter(|(idx, b)| {
                !owner_set.contains(idx)
                    && (b.not_translatable
                        || matches!(
                            b.kind.to_lowercase().as_str(),
                            "figure" | "image" | "table" | "formula" | "equation" | "display_formula"
                        ))
                    && b.box_rect[2] > b.box_rect[0]
                    && b.box_rect[3] > b.box_rect[1]
            })
            .map(|(_, b)| b.box_rect)
            .collect();
        let overlay = OverlayPage {
            page_num: page_number as u32,
            layout_width: page.width,
            layout_height: page.height,
            blocks,
            obstacles,
        };
        rpr.render_page(source_pdf, page_number as u32, &overlay, &cache_path)?;
    }
    let bytes = fs::read(&cache_path)?;
    write_atomic_pdf(out_page_path, &bytes)?;
    Ok(())
}

// ============================================================================
// 8. 回滚备份与原子采用（对齐 Go `retranslate.go` & `lee_import.go`）
// ============================================================================

#[derive(Serialize, Deserialize)]
struct RetranslateBackup {
    translations: Vec<RetranslateBackupEntry>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RetranslateBackupEntry {
    hash: String,
    source: String,
    target: String,
    updated_at: String,
}

pub fn backup_and_clear_translations(
    state: &AppState,
    doc_key: &str,
    backup_path: &Path,
) -> Result<()> {
    let conn = state.db_lock()?;
    let mut entries = Vec::new();
    {
        let mut stmt = conn.prepare(
            "SELECT para_hash, source, target, updated_at FROM translations WHERE document_id = ?1",
        )?;
        let rows = stmt.query_map(params![doc_key], |r| {
            Ok(RetranslateBackupEntry {
                hash: r.get(0)?,
                source: r.get(1)?,
                target: r.get(2)?,
                updated_at: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
            })
        })?;
        for row in rows.flatten() {
            entries.push(row);
        }
    }
    let backup = RetranslateBackup {
        translations: entries,
    };
    fs::write(backup_path, serde_json::to_vec(&backup)?)?;
    conn.execute("DELETE FROM translations WHERE document_id = ?1", params![doc_key])?;
    Ok(())
}

pub fn restore_retranslate_backup(state: &AppState, doc_key: &str, backup_path: &Path) {
    let Ok(raw) = fs::read(backup_path) else {
        return;
    };
    let Ok(backup) = serde_json::from_slice::<RetranslateBackup>(&raw) else {
        return;
    };
    let Ok(conn) = state.db_lock() else {
        return;
    };
    let Ok(tx) = conn.unchecked_transaction() else {
        return;
    };
    for e in &backup.translations {
        let _ = tx.execute(
            "INSERT INTO translations(document_id, para_hash, source, target, updated_at) VALUES(?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(document_id, para_hash) DO UPDATE SET source = excluded.source, target = excluded.target, updated_at = excluded.updated_at",
            params![doc_key, e.hash, e.source, e.target, e.updated_at],
        );
    }
    let _ = tx.commit();
}

pub fn restore_retranslate_pdf(state: &AppState, doc_key: &str, previous_pdf: &Path) {
    if !previous_pdf.is_file() {
        return;
    }
    let target = state
        .cfg
        .library_dir()
        .join(format!("{doc_key}-translated.pdf"));
    if fs::rename(previous_pdf, &target).is_err() {
        let _ = fs::copy(previous_pdf, &target);
        let _ = fs::remove_file(previous_pdf);
    }
}

pub fn adopt_lee_translated_pdf(
    state: &AppState,
    job_key: &str,
    doc_key: &str,
    source_pdf: &Path,
    pages: usize,
) -> Result<()> {
    let target = state
        .cfg
        .library_dir()
        .join(format!("{doc_key}-translated.pdf"));
    let data = fs::read(source_pdf)
        .with_context(|| format!("读取 Lee 译文 PDF 失败: {}", source_pdf.display()))?;
    write_atomic_pdf(&target, &data)?;
    update_import_job(state, job_key, |job| {
        if job.document_key.is_empty() {
            job.document_key = doc_key.to_string();
        }
        job.set_stage(
            "render",
            "done",
            &format!("Lee 已排版 {pages} 页译文"),
            pages as i64,
            pages as i64,
        );
        if let Some(st) = job.stage_mut("render") {
            st.unit = "页".into();
            st.substage.clear();
        }
    });
    prune_stale_jobs_for_document(state, doc_key, job_key);
    Ok(())
}

/// 查找这篇论文上一次识别留下的 `ocr/normalized/document.v1.json`（对齐 Go `resumableJobKey`）。
pub fn resumable_job_key(state: &AppState, doc_key: &str) -> Option<(String, Vec<u8>)> {
    let mut candidates = Vec::new();
    let linked = resolve_job_key_for_document(state, doc_key);
    if !linked.is_empty() {
        candidates.push(linked);
    }
    if !doc_key.is_empty() {
        candidates.push(doc_key.to_string());
    }
    let mut seen = BTreeSet::new();
    for cand in candidates {
        if !seen.insert(cand.clone()) || cand.contains('/') || cand.contains('\\') {
            continue;
        }
        let path = lee_job_root(&state.cfg.data_root, &cand)
            .join("ocr")
            .join("normalized")
            .join("document.v1.json");
        if let Ok(body) = fs::read(&path) {
            if !body.is_empty() {
                return Some((cand, body));
            }
        }
    }
    None
}

// ============================================================================
// 9. Stage 2 & 3：后台 `translate-only` + 并发逐页 `RprEngine` 排版 + `AssemblePages` + `render-only` 兜底
//    1:1 对齐 Go `lee_background.go:runLeeTranslationWithPolicy`
// ============================================================================

#[allow(clippy::too_many_arguments)]
pub async fn run_lee_translation_with_policy(
    state: Arc<AppState>,
    job_key: String,
    doc_key: String,
    source_name: String,
    pages: Vec<LayoutPage>,
    force_retranslate: bool,
    resume_policy: &str,
    cancel_flag: Arc<AtomicBool>,
) {
    let job_root = lee_job_root(&state.cfg.data_root, &job_key);
    let backup_path = job_root.join("retranslate-backup.json");
    let _ = fs::remove_file(job_root.join(".cancel-requested"));
    let mut persisted_segments = 0usize;

    let fail = |st: &AppState, persisted: usize, err_msg: String, cancelled: bool| {
        let (status, message) = if cancelled {
            ("cancelled", "已取消".to_string())
        } else {
            ("failed", err_msg)
        };
        let stage_key = if load_document_job_raw(st, &job_key)
            .and_then(|j| j.stage("translate").map(|s| s.status == "done"))
            .unwrap_or(false)
        {
            "render"
        } else {
            "translate"
        };
        job_stage(st, &job_key, stage_key, status, &message, -1, -1);
        if force_retranslate && persisted == 0 {
            restore_retranslate_backup(st, &doc_key, &backup_path);
            restore_retranslate_pdf(st, &doc_key, &job_root.join("previous-translated.pdf"));
        }
        finish_import_job(st, &job_key, status, &message);
        if let Ok(mut map) = st.job_cancels.lock() {
            map.remove(&job_key);
        }
    };

    let page_render_dir = job_root.join("rendered").join("pages");
    if force_retranslate {
        let _ = fs::remove_dir_all(&page_render_dir);
    }
    if let Err(e) = fs::create_dir_all(&page_render_dir) {
        fail(&state, 0, format!("创建逐页排版目录失败: {e}"), false);
        return;
    }

    let clean_base = Path::new(&source_name)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("source.pdf");
    let mut source_pdf = job_root.join("source").join(clean_base);
    if !source_pdf.is_file() {
        source_pdf = job_root.join("source").join("source.pdf");
    }
    if !source_pdf.is_file() {
        if let Some(lib_pdf) = state.find_pdf_file(&doc_key) {
            let _ = fs::create_dir_all(job_root.join("source"));
            let _ = fs::copy(&lib_pdf, &source_pdf);
        }
    }
    let source_bytes = match fs::read(&source_pdf) {
        Ok(b) if !b.is_empty() => b,
        Ok(_) => {
            fail(&state, 0, "原 PDF 文件为空".to_string(), false);
            return;
        }
        Err(e) => {
            fail(&state, 0, format!("读取逐页排版原文失败: {e}"), false);
            return;
        }
    };
    let source_sha256 = {
        let mut h = Sha256::new();
        h.update(&source_bytes);
        hex::encode(h.finalize())
    };

    let ai_cfg = load_translation_ai_cfg(&state);
    if !readx_ai::is_config_ready(&ai_cfg) {
        fail(
            &state,
            0,
            "AI 模型配置不可用，原文已入库，可从文库重新翻译".to_string(),
            false,
        );
        return;
    }
    let (base_url, api_key, protocol, _bridge) = match resolve_lee_ai_connection(&state, &ai_cfg).await
    {
        Ok(v) => v,
        Err(e) => {
            fail(&state, 0, e.to_string(), false);
            return;
        }
    };

    let source_json = job_root.join("ocr").join("normalized").join("document.v1.json");
    let translated_dir = job_root.join("translated");
    let _ = fs::create_dir_all(&translated_dir);
    let workers = readx_core::recommended_translation_workers(&state.cfg.data_root, &ai_cfg);
    let batch_size = if workers >= 8 { 1 } else { 4 };
    let policy = if resume_policy.trim().is_empty() {
        "reuse_completed"
    } else {
        resume_policy.trim()
    };

    let translation_spec = json!({
        "schema_version": "translate.stage.v1",
        "stage": "translate",
        "job": {
            "job_id": job_key,
            "job_root": job_root.display().to_string(),
            "workflow": "readx-library-background",
        },
        "inputs": {
            "source_json": source_json.display().to_string(),
            "source_pdf": source_pdf.display().to_string(),
        },
        "params": {
            "start_page": 0, "end_page": -1, "batch_size": batch_size, "workers": workers,
            "mode": "sci", "math_mode": "direct_typst", "skip_title_translation": false,
            "classify_batch_size": 12, "rule_profile_name": "general_sci",
            "context_mode": "needed", "glossary_mode": "matched", "memory_mode": "matched",
            "model": ai_cfg.model.trim(), "base_url": base_url,
            "provider": ai_cfg.provider.trim(),
            "credential_ref": "env:READX_LEE_TRANSLATION_API_KEY",
            "api_protocol": protocol, "thinking": ai_cfg.reasoning_effort.trim(),
            "resume_policy": policy,
        }
    });
    let spec_path = job_root.join("translate.stage.json");
    if let Err(e) = fs::write(&spec_path, serde_json::to_vec(&translation_spec).unwrap_or_default())
    {
        fail(&state, 0, format!("写入 Lee 翻译参数失败: {e}"), false);
        return;
    }

    let total_pages = pages.len();
    let translation_units = count_lee_translation_units(&pages);
    job_stage(
        &state,
        &job_key,
        "translate",
        "running",
        "正在后台逐页翻译；已完成页面会立即显示在阅读器",
        0,
        translation_units as i64,
    );

    // 预标断点续译中已排版好的单页 PDF
    let rendered_pages: Arc<Mutex<HashSet<usize>>> = Arc::new(Mutex::new(HashSet::new()));
    let queued_pages: Arc<Mutex<HashSet<usize>>> = Arc::new(Mutex::new(HashSet::new()));
    if !force_retranslate {
        let mut rset = rendered_pages.lock().unwrap_or_else(|e| e.into_inner());
        let mut qset = queued_pages.lock().unwrap_or_else(|e| e.into_inner());
        for p_num in 1..=total_pages {
            if lee_rendered_page_path(&page_render_dir, p_num).is_file() {
                rset.insert(p_num);
                qset.insert(p_num);
            }
        }
    }
    {
        let pre_cnt = rendered_pages.lock().unwrap_or_else(|e| e.into_inner()).len();
        if pre_cnt > 0 {
            job_stage(
                &state,
                &job_key,
                "render",
                "running",
                &format!("已复用 {pre_cnt} / {total_pages} 页排版结果，等待剩余页面翻译完成"),
                pre_cnt as i64,
                total_pages as i64,
            );
        } else {
            job_stage(
                &state,
                &job_key,
                "render",
                "running",
                "等待页面译文完成后逐页排版",
                0,
                total_pages as i64,
            );
        }
    }

    // 启动并发逐页 LeePDF 排版池（2..=4 workers）
    let rpr_engine = RprEngine::probe(&state.cfg.data_root).engine;
    let render_workers = (std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        / 2)
    .clamp(2, 4);
    let (render_tx, render_rx) = mpsc::channel::<usize>(total_pages.max(16));
    let render_rx = Arc::new(tokio::sync::Mutex::new(render_rx));
    let pages_arc = Arc::new(pages);
    let cache_dir = translation_cache_dir(&state.cfg.data_root);

    let mut worker_handles = Vec::with_capacity(render_workers);
    for _ in 0..render_workers {
        let rx_c = render_rx.clone();
        let st_c = state.clone();
        let jk_c = job_key.clone();
        let dk_c = doc_key.clone();
        let pgs_c = pages_arc.clone();
        let prd_c = page_render_dir.clone();
        let spdf_c = source_pdf.clone();
        let ssha_c = source_sha256.clone();
        let cdir_c = cache_dir.clone();
        let ai_c = ai_cfg.clone();
        let rpr_c = rpr_engine.clone();
        let rset_c = rendered_pages.clone();
        let qset_c = queued_pages.clone();
        let cancel_c = cancel_flag.clone();

        worker_handles.push(tokio::spawn(async move {
            loop {
                let page_num = {
                    let mut guard = rx_c.lock().await;
                    guard.recv().await
                };
                let Some(page_num) = page_num else {
                    break;
                };
                if cancel_c.load(Ordering::Relaxed) {
                    break;
                }
                let p_idx = page_num.saturating_sub(1);
                let Some(page) = pgs_c.get(p_idx) else {
                    continue;
                };
                let page_path = lee_rendered_page_path(&prd_c, page_num);
                if !force_retranslate && page_path.is_file() {
                    let cnt = {
                        let mut rs = rset_c.lock().unwrap_or_else(|e| e.into_inner());
                        rs.insert(page_num);
                        rs.len()
                    };
                    job_stage(
                        &st_c,
                        &jk_c,
                        "render",
                        "running",
                        &format!("已逐页排版 {cnt} / {total_pages} 页，完成页面可立即查看"),
                        cnt as i64,
                        total_pages as i64,
                    );
                    continue;
                }
                let Some(rpr) = rpr_c.clone() else {
                    qset_c.lock().unwrap_or_else(|e| e.into_inner()).remove(&page_num);
                    continue;
                };
                let before = p_idx.checked_sub(1).and_then(|j| pgs_c.get(j));
                let after = pgs_c.get(p_idx + 1);
                let (items, owners, _) = page_translation_items(page, before, after);
                let targets = lookup_cached_page_targets(&st_c, &dk_c, &items, Some(&ai_c));
                let page_owned = page.clone();
                let spdf_b = spdf_c.clone();
                let ssha_b = ssha_c.clone();
                let cdir_b = cdir_c.clone();
                let dk_b = dk_c.clone();
                let pp_b = page_path.clone();
                let res = tokio::task::spawn_blocking(move || {
                    render_lee_single_page_sync(
                        &rpr,
                        &cdir_b,
                        &dk_b,
                        &spdf_b,
                        &ssha_b,
                        page_num,
                        &page_owned,
                        &owners,
                        &targets,
                        &pp_b,
                    )
                })
                .await;
                match res {
                    Ok(Ok(())) => {
                        let cnt = {
                            let mut rs = rset_c.lock().unwrap_or_else(|e| e.into_inner());
                            rs.insert(page_num);
                            rs.len()
                        };
                        job_stage(
                            &st_c,
                            &jk_c,
                            "render",
                            "running",
                            &format!("已逐页排版 {cnt} / {total_pages} 页，完成页面可立即查看"),
                            cnt as i64,
                            total_pages as i64,
                        );
                    }
                    Ok(Err(e)) => {
                        if !cancel_c.load(Ordering::Relaxed) {
                            tracing::warn!(
                                target: "readx::lee",
                                "第 {page_num} 页后台逐页排版失败，将在收尾阶段重试: {e}"
                            );
                        }
                        qset_c.lock().unwrap_or_else(|e| e.into_inner()).remove(&page_num);
                    }
                    Err(e) => {
                        tracing::warn!(target: "readx::lee", "第 {page_num} 页排版线程异常: {e}");
                        qset_c.lock().unwrap_or_else(|e| e.into_inner()).remove(&page_num);
                    }
                }
            }
        }));
    }

    let enqueue_ready_pages = |candidate_pages: &[usize], tx: &mpsc::Sender<usize>| {
        for &p_idx in candidate_pages {
            let Some(page) = pages_arc.get(p_idx) else {
                continue;
            };
            let page_num = p_idx + 1;
            {
                let rs = rendered_pages.lock().unwrap_or_else(|e| e.into_inner());
                let qs = queued_pages.lock().unwrap_or_else(|e| e.into_inner());
                if rs.contains(&page_num) || qs.contains(&page_num) {
                    continue;
                }
            }
            let before = p_idx.checked_sub(1).and_then(|j| pages_arc.get(j));
            let after = pages_arc.get(p_idx + 1);
            let (items, _, _) = page_translation_items(page, before, after);
            let targets = lookup_cached_page_targets(&state, &doc_key, &items, Some(&ai_cfg));
            let ready = targets.len() == items.len() && targets.iter().all(|t| !t.trim().is_empty());
            if !ready {
                continue;
            }
            let should_send = {
                let rs = rendered_pages.lock().unwrap_or_else(|e| e.into_inner());
                let mut qs = queued_pages.lock().unwrap_or_else(|e| e.into_inner());
                if !rs.contains(&page_num) && !qs.contains(&page_num) {
                    qs.insert(page_num);
                    true
                } else {
                    false
                }
            };
            if should_send && tx.try_send(page_num).is_err() {
                queued_pages
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&page_num);
            }
        }
    };

    let (cp_tx, mut cp_rx) = mpsc::channel::<Vec<usize>>(64);
    let unit_cache_dir = if force_retranslate {
        Some(job_root.join("translation-unit-cache"))
    } else {
        None
    };

    let st_cmd = state.clone();
    let jk_cmd = job_key.clone();
    let sp_cmd = spec_path.clone();
    let ak_cmd = api_key.clone();
    let cf_cmd = cancel_flag.clone();
    let uc_cmd = unit_cache_dir.clone();
    let mut cmd_handle = tokio::spawn(async move {
        run_lee_stage_command(
            &st_cmd,
            &jk_cmd,
            "translate-only",
            &sp_cmd,
            &ak_cmd,
            None,
            uc_cmd.as_deref(),
            &cf_cmd,
            Some(cp_tx),
        )
        .await
    });

    let mut page_mtime: HashMap<usize, SystemTime> = HashMap::new();
    let mut cached_by_page: HashMap<usize, usize> = HashMap::new();
    let mut last_count: isize = -1;

    let mut sync_pages = |target_pages: Option<Vec<usize>>,
                          persisted_ref: &mut usize,
                          tx: &mpsc::Sender<usize>|
     -> Result<()> {
        let dirty: Vec<usize> = match target_pages {
            Some(mut list) if !list.is_empty() => {
                list.sort_unstable();
                list.dedup();
                for &p_idx in &list {
                    for p in find_lee_translated_page_files(&translated_dir, p_idx) {
                        if let Ok(m) = fs::metadata(&p).and_then(|md| md.modified()) {
                            page_mtime.insert(p_idx, m);
                        }
                    }
                }
                list
            }
            _ => scan_changed_lee_pages(&translated_dir, &mut page_mtime),
        };
        if dirty.is_empty() {
            return Ok(());
        }
        let translations = load_lee_translations_for_pages(&translated_dir, &dirty);
        if translations.is_empty() {
            return Ok(());
        }
        let (segments, counts) =
            lee_output_segments_for_pages(&pages_arc, &translations, &ai_cfg, &dirty);
        if !segments.is_empty() {
            persist_lee_segments(&state, &doc_key, &segments)?;
            for (p_idx, cnt) in counts {
                cached_by_page.insert(p_idx, cnt);
            }
            let total_cached: usize = cached_by_page.values().sum();
            *persisted_ref = total_cached;
            if total_cached as isize != last_count {
                update_import_job(&state, &job_key, |job| {
                    if let Some(st) = job.stage_mut("translate") {
                        st.message = format!("后台翻译中，已缓存 {total_cached} 段可阅读译文");
                        st.result_count = total_cached as i64;
                        st.result_unit = "段".into();
                    }
                });
                last_count = total_cached as isize;
            }
        }
        enqueue_ready_pages(&dirty, tx);
        Ok(())
    };

    let mut fallback_ticker = tokio::time::interval(Duration::from_secs(4));
    fallback_ticker.tick().await;

    let cmd_result = loop {
        tokio::select! {
            Some(committed) = cp_rx.recv() => {
                let mut merged = committed;
                while let Ok(more) = cp_rx.try_recv() {
                    merged.extend(more);
                }
                if let Err(e) = sync_pages(Some(merged), &mut persisted_segments, &render_tx) {
                    drop(render_tx);
                    for h in worker_handles { let _ = h.await; }
                    fail(&state, persisted_segments, e.to_string(), cancel_flag.load(Ordering::Relaxed));
                    return;
                }
            }
            _ = fallback_ticker.tick() => {
                if let Err(e) = sync_pages(None, &mut persisted_segments, &render_tx) {
                    drop(render_tx);
                    for h in worker_handles { let _ = h.await; }
                    fail(&state, persisted_segments, e.to_string(), cancel_flag.load(Ordering::Relaxed));
                    return;
                }
            }
            res = &mut cmd_handle => {
                break res;
            }
        }
    };

    // 翻译进程退出：若出错则尽力落盘已写出页面后再收尾
    match cmd_result {
        Ok(Ok(())) => {}
        Ok(Err(e)) => {
            let _ = sync_pages(None, &mut persisted_segments, &render_tx);
            drop(render_tx);
            for h in worker_handles {
                let _ = h.await;
            }
            fail(
                &state,
                persisted_segments,
                e.to_string(),
                cancel_flag.load(Ordering::Relaxed),
            );
            return;
        }
        Err(e) => {
            drop(render_tx);
            for h in worker_handles {
                let _ = h.await;
            }
            fail(&state, persisted_segments, format!("翻译任务异常: {e}"), false);
            return;
        }
    }

    // 加载全部翻译结果，写入 SQLite 并完成 translate 阶段
    let all_translations = match load_all_lee_translations(&translated_dir) {
        Ok(v) => v,
        Err(e) => {
            drop(render_tx);
            for h in worker_handles {
                let _ = h.await;
            }
            fail(&state, persisted_segments, e.to_string(), false);
            return;
        }
    };
    let all_page_indices: Vec<usize> = (0..total_pages).collect();
    let (all_segments, _) =
        lee_output_segments_for_pages(&pages_arc, &all_translations, &ai_cfg, &all_page_indices);
    if translation_units > 0 && all_segments.is_empty() {
        drop(render_tx);
        for h in worker_handles {
            let _ = h.await;
        }
        fail(
            &state,
            persisted_segments,
            "未生成可用译文，原文已保留，可重新翻译".to_string(),
            false,
        );
        return;
    }
    if let Err(e) = persist_lee_segments(&state, &doc_key, &all_segments) {
        drop(render_tx);
        for h in worker_handles {
            let _ = h.await;
        }
        fail(&state, persisted_segments, e.to_string(), false);
        return;
    }
    persisted_segments = all_segments.len();
    update_import_job(&state, &job_key, |job| {
        job.complete_lee_translation(all_translations.len(), all_segments.len());
    });

    // 翻译已完成：立刻关闭逐页实时预览池（已有预览页在终排完成前继续供阅读器实时预览），
    // 不再用简易单页叠加拼成终版，而是始终走与 Go 100% 一致的 Python `render-only`
    // （rpr_fit + font_unify_mode=role_min + pikepdf_text_strip + Typst + 粗体标题/障碍物避让）生成最终整本译文 PDF。
    drop(render_tx);
    for h in worker_handles {
        let _ = h.await;
    }

    let final_rendered = job_root.join("rendered").join("readx-translated.pdf");
    let mut rendered_cnt = rendered_pages.lock().unwrap_or_else(|e| e.into_inner()).len();

    job_stage(
        &state,
        &job_key,
        "render",
        "running",
        "全文翻译完成，正在执行完整版面精排与原文清理",
        rendered_cnt as i64,
        total_pages as i64,
    );

    let render_only_res = run_lee_render_stage(
        &state,
        &job_key,
        &ai_cfg,
        &api_key,
        &base_url,
        &source_pdf,
        &source_json,
        &translated_dir,
        &cancel_flag,
    )
    .await;

    let mut final_ready = render_only_res.is_ok() && final_rendered.is_file();
    let render_only_err = render_only_res.err();

    if !final_ready {
        if cancel_flag.load(Ordering::Relaxed) {
            fail(&state, persisted_segments, "已取消".to_string(), true);
            return;
        }
        if let Some(ref e) = render_only_err {
            tracing::warn!(
                target: "readx::lee",
                "Lee render-only 完整排版失败，尝试降级逐页 RPR 合并: {e}"
            );
        }
        // 降级兜底：补齐缺失单页并用 RprEngine::assemble_pages 拼装
        if let Some(rpr) = rpr_engine.as_ref() {
            let missing: Vec<usize> = (1..=total_pages)
                .filter(|&p| !lee_rendered_page_path(&page_render_dir, p).is_file())
                .collect();
            if !missing.is_empty() {
                job_stage(
                    &state,
                    &job_key,
                    "render",
                    "running",
                    &format!("正在补齐剩余 {} 页排版", missing.len()),
                    rendered_cnt as i64,
                    total_pages as i64,
                );
                for page_num in missing {
                    if cancel_flag.load(Ordering::Relaxed) {
                        fail(&state, persisted_segments, "已取消".to_string(), true);
                        return;
                    }
                    let p_idx = page_num - 1;
                    let page = &pages_arc[p_idx];
                    let before = p_idx.checked_sub(1).and_then(|j| pages_arc.get(j));
                    let after = pages_arc.get(p_idx + 1);
                    let (items, owners, _) = page_translation_items(page, before, after);
                    let targets = lookup_cached_page_targets(&state, &doc_key, &items, Some(&ai_cfg));
                    let page_path = lee_rendered_page_path(&page_render_dir, page_num);
                    let rpr_b = rpr.clone();
                    let cdir_b = cache_dir.clone();
                    let dk_b = doc_key.clone();
                    let spdf_b = source_pdf.clone();
                    let ssha_b = source_sha256.clone();
                    let pg_b = page.clone();
                    let pp_b = page_path.clone();
                    if let Ok(Ok(())) = tokio::task::spawn_blocking(move || {
                        render_lee_single_page_sync(
                            &rpr_b, &cdir_b, &dk_b, &spdf_b, &ssha_b, page_num, &pg_b, &owners,
                            &targets, &pp_b,
                        )
                    })
                    .await
                    {
                        let mut rp = rendered_pages.lock().unwrap_or_else(|e| e.into_inner());
                        rp.insert(page_num);
                        rendered_cnt = rp.len();
                    }
                }
            }
            if rendered_cnt == total_pages {
                let page_paths: Vec<Option<PathBuf>> = (1..=total_pages)
                    .map(|p| Some(lee_rendered_page_path(&page_render_dir, p)))
                    .collect();
                let rpr_b = rpr.clone();
                let spdf_b = source_pdf.clone();
                let out_b = final_rendered.clone();
                if let Ok(Ok(())) =
                    tokio::task::spawn_blocking(move || rpr_b.assemble_pages(&spdf_b, &page_paths, &out_b))
                        .await
                {
                    final_ready = final_rendered.is_file();
                }
            }
        }
    } else {
        // 完整 render-only 成功：清理翻译过程中的临时单页预览文件，确保所有读取都走精排成品
        let _ = fs::remove_dir_all(&page_render_dir);
    }

    if !final_ready {
        let msg = render_only_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "译文 PDF 排版未产出成品文件".to_string());
        fail(&state, persisted_segments, msg, cancel_flag.load(Ordering::Relaxed));
        return;
    }

    if let Err(e) = adopt_lee_translated_pdf(&state, &job_key, &doc_key, &final_rendered, total_pages)
    {
        fail(&state, persisted_segments, e.to_string(), false);
        return;
    }

    finish_import_job(&state, &job_key, "done", "");
    if force_retranslate {
        let _ = fs::remove_file(&backup_path);
        let _ = fs::remove_file(job_root.join("previous-translated.pdf"));
    }
    if let Ok(mut map) = state.job_cancels.lock() {
        map.remove(&job_key);
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_lee_render_stage(
    state: &Arc<AppState>,
    job_key: &str,
    ai_cfg: &AiProviderConfig,
    api_key: &str,
    base_url: &str,
    source_pdf: &Path,
    source_json: &Path,
    translated_dir: &Path,
    cancel_flag: &Arc<AtomicBool>,
) -> Result<()> {
    let job_root = lee_job_root(&state.cfg.data_root, job_key);
    let render_spec = json!({
        "schema_version": "render.stage.v1",
        "stage": "render",
        "job": {
            "job_id": job_key,
            "job_root": job_root.display().to_string(),
            "workflow": "readx-library-background",
        },
        "inputs": {
            "source_pdf": source_pdf.display().to_string(),
            "source_json": source_json.display().to_string(),
            "translations_dir": translated_dir.display().to_string(),
            "translation_manifest": translated_dir.join("translation-manifest.json").display().to_string(),
        },
        "params": {
            "start_page": 0, "end_page": -1, "render_mode": "auto", "compile_workers": 0,
            "translated_pdf_name": "readx-translated.pdf", "font_unify_mode": "role_min",
            "source_cleanup_strategy": "pikepdf_text_strip", "engine": std::env::var("READX_RENDER_ENGINE").ok().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "typst".to_string()),
            "model": ai_cfg.model.trim(), "base_url": base_url,
            "credential_ref": "env:READX_LEE_TRANSLATION_API_KEY",
            "api_protocol": "openai", "thinking": ai_cfg.reasoning_effort.trim(),
        }
    });
    let spec_path = job_root.join("render.stage.json");
    fs::write(&spec_path, serde_json::to_vec(&render_spec)?).context("写入 Lee render 参数失败")?;
    run_lee_stage_command(
        state,
        job_key,
        "render-only",
        &spec_path,
        api_key,
        None,
        None,
        cancel_flag,
        None,
    )
    .await
}

/// 取消指定文档/任务的运行中 Lee 流水线（对齐 Go `cancelImportJob`）。
pub fn cancel_lee_job(state: &AppState, key: &str) -> bool {
    let resolved = resolve_job_key_for_document(state, key);
    let mut keys_to_cancel = BTreeSet::new();
    keys_to_cancel.insert(key.to_string());
    if !resolved.is_empty() {
        keys_to_cancel.insert(resolved.clone());
    }

    let mut cancelled = false;
    if let Ok(map) = state.job_cancels.lock() {
        for k in &keys_to_cancel {
            if let Some(flag) = map.get(k) {
                flag.store(true, Ordering::Relaxed);
                cancelled = true;
            }
        }
    }
    for k in &keys_to_cancel {
        let root = lee_job_root(&state.cfg.data_root, k);
        if root.is_dir() {
            let _ = fs::write(root.join(".cancel-requested"), b"cancelled\n");
        }
        if let Some(job) = load_document_job_raw(state, k) {
            if job.status == "running" {
                finish_import_job(state, k, "cancelled", "已取消");
                cancelled = true;
            }
        }
    }
    cancelled
}

/// 查询某文档是否已存在后台逐页排版好的单页 PDF（`<jobRoot>/rendered/pages/page-00001.pdf`）。
pub fn find_lee_rendered_page(state: &AppState, doc_key: &str, page_number: usize) -> Option<PathBuf> {
    if page_number == 0 {
        return None;
    }
    let job_key = resolve_job_key_for_document(state, doc_key);
    for k in [job_key, doc_key.to_string()] {
        if k.is_empty() || k.contains('/') || k.contains('\\') {
            continue;
        }
        let dir = lee_job_root(&state.cfg.data_root, &k)
            .join("rendered")
            .join("pages");
        let path = lee_rendered_page_path(&dir, page_number);
        if path.is_file() {
            return Some(path);
        }
    }
    None
}

/// 利用文档已落盘的 Lee OCR (`document.v1.json`) 与翻译产物 (`translated/`) 直接本地重跑
/// Python `render-only`（`rpr_fit` + `font_unify_mode=role_min` + `pikepdf_text_strip` + `Typst`），
/// 无需消耗任何 AI Token，即可重新生成与 Go 版完全一致的出版级译文 PDF 并原子落库。
pub async fn rerender_lee_document(
    state: &Arc<AppState>,
    doc_key: &str,
) -> Result<Option<(PathBuf, usize)>> {
    let linked = resolve_job_key_for_document(state, doc_key);
    let mut candidates = Vec::new();
    if !linked.is_empty() {
        candidates.push(linked);
    }
    if !doc_key.is_empty() {
        candidates.push(doc_key.to_string());
    }
    let mut seen = BTreeSet::new();
    let mut matched_job: Option<(String, PathBuf, PathBuf, PathBuf, PathBuf)> = None;
    for cand in candidates {
        if !seen.insert(cand.clone()) || cand.contains('/') || cand.contains('\\') {
            continue;
        }
        let root = lee_job_root(&state.cfg.data_root, &cand);
        let source_json = root.join("ocr").join("normalized").join("document.v1.json");
        let translated_dir = root.join("translated");
        let manifest = translated_dir.join("translation-manifest.json");
        if !source_json.is_file() || !manifest.is_file() {
            continue;
        }
        let source_dir = root.join("source");
        let mut source_pdf = fs::read_dir(&source_dir)
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .find(|p| {
                p.is_file()
                    && p.extension()
                        .and_then(|s| s.to_str())
                        .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
            });
        if source_pdf.is_none() {
            if let Some(lib_pdf) = state.find_pdf_file(doc_key) {
                let dst = source_dir.join("source.pdf");
                let _ = fs::create_dir_all(&source_dir);
                if fs::copy(&lib_pdf, &dst).is_ok() {
                    source_pdf = Some(dst);
                }
            }
        }
        if let Some(spdf) = source_pdf {
            matched_job = Some((cand, root, spdf, source_json, translated_dir));
            break;
        }
    }

    let Some((job_key, job_root, source_pdf, source_json, translated_dir)) = matched_job else {
        return Ok(None);
    };

    let ai_cfg = load_translation_ai_cfg(state);
    let base_url = readx_core::public_base_url(&ai_cfg);
    let effective_base_url = if base_url.trim().is_empty() {
        crate::state::loopback_http_url(1, "/v1")
    } else {
        base_url
    };
    let effective_key = if ai_cfg.api_key.trim().is_empty() {
        "readx-local-render".to_string()
    } else {
        ai_cfg.api_key.clone()
    };
    let cancel_flag = Arc::new(AtomicBool::new(false));
    run_lee_render_stage(
        state,
        &job_key,
        &ai_cfg,
        &effective_key,
        &effective_base_url,
        &source_pdf,
        &source_json,
        &translated_dir,
        &cancel_flag,
    )
    .await?;

    let rendered = job_root.join("rendered").join("readx-translated.pdf");
    if !rendered.is_file() {
        bail!("render-only 未生成译文 PDF");
    }
    let page_count = load_layout_doc(state, doc_key)
        .map(|l| l.pages.len())
        .unwrap_or(0);
    let target = state
        .cfg
        .library_dir()
        .join(format!("{doc_key}-translated.pdf"));
    let data = fs::read(&rendered)?;
    write_atomic_pdf(&target, &data)?;
    let _ = fs::remove_dir_all(job_root.join("rendered").join("pages"));
    Ok(Some((target, page_count)))
}

// ============================================================================
// 10. 单元测试
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lee_progress_unit_matches_go_mapping() {
        assert_eq!(lee_progress_unit("page", ""), "页");
        assert_eq!(lee_progress_unit("batch", ""), "批");
        assert_eq!(lee_progress_unit("step", ""), "步");
        assert_eq!(lee_progress_unit("segment", ""), "段");
        assert_eq!(lee_progress_unit("block", ""), "块");
        assert_eq!(lee_progress_unit("", "translation_batches"), "块");
        assert_eq!(lee_progress_unit("", "agent_repair"), "项");
        assert_eq!(lee_progress_unit("", "render_pages"), "页");
        assert_eq!(lee_progress_unit("", "domain_inference"), "步");
    }

    #[test]
    fn keep_original_filters_urls_emails_refs_and_authors() {
        assert!(keep_original_ocr_text("https://arxiv.org/abs/2401.00001", 1, 500.0, 800.0, true));
        assert!(keep_original_ocr_text("alice@example.edu", 1, 500.0, 800.0, true));
        assert!(keep_original_ocr_text("[12] Vaswani et al. Attention is all you need.", 5, 500.0, 800.0, true));
        assert!(keep_original_ocr_text("Department of Computer Science, MIT", 0, 120.0, 800.0, true));
        assert!(keep_original_ocr_text("Alice Smith, Bob Jones", 0, 100.0, 800.0, true));
        assert!(keep_original_ocr_text("(1)", 2, 400.0, 800.0, true));
        assert!(!keep_original_ocr_text(
            "We introduce a novel multi-scale reconstruction framework for CBCT.",
            0,
            400.0,
            800.0,
            true
        ));
    }

    #[test]
    fn project_normalized_document_preserves_policy_and_geometry() {
        let sample = json!({
            "pages": [{
                "page_index": 0,
                "width": 595.28,
                "height": 841.89,
                "metadata": { "column_layout_mode": "double" },
                "blocks": [
                    {
                        "block_id": "p1-b1",
                        "order": 0,
                        "type": "text",
                        "sub_type": "title",
                        "bbox": [72.0, 60.0, 520.0, 110.0],
                        "text": "A New Method for Dental CBCT",
                        "policy": { "translate": true, "translate_reason": "translatable_title" },
                        "source": { "raw_type": "doc_title", "raw_block_id": "r0" },
                        "metadata": { "column_index_guess": "full" }
                    },
                    {
                        "block_id": "p1-b2",
                        "order": 1,
                        "type": "image",
                        "sub_type": "image",
                        "bbox": [72.0, 200.0, 280.0, 380.0],
                        "text": "",
                        "policy": { "translate": false, "translate_reason": "non_text" },
                        "source": { "raw_type": "image" },
                        "metadata": {}
                    }
                ]
            }]
        });
        let doc = project_normalized_document(&serde_json::to_vec(&sample).unwrap()).unwrap();
        assert_eq!(doc.pages.len(), 1);
        assert_eq!(doc.pages[0].page, 1);
        assert_eq!(doc.pages[0].blocks.len(), 2);
        assert_eq!(doc.pages[0].blocks[0].kind, "title");
        assert!(!doc.pages[0].blocks[0].not_translatable);
        assert_eq!(doc.pages[0].blocks[0].column_layout_mode, "double");
        assert!(doc.pages[0].blocks[1].not_translatable);
        assert_eq!(count_lee_translation_units(&doc.pages), 1);
    }

    #[test]
    fn translation_cache_hash_is_32_hex_and_stable() {
        let item = PageTranslationItem {
            item_id: "p1-b1".into(),
            page_index: 0,
            source: "Hello world.".into(),
            role: "body".into(),
            line_texts: vec![],
            formula_texts: vec![],
            continuation: false,
            continuation_group: String::new(),
            continuation_signature: String::new(),
            context_before: String::new(),
            context_after: String::new(),
            cross_column_merge_suspected: false,
            reading_order_unreliable: false,
            structure_unreliable: false,
        };
        let legacy = translation_cache_hash(&item, None);
        assert_eq!(legacy.len(), 32);
        assert_eq!(legacy, para_hash_32("Hello world."));
        let cfg = AiProviderConfig {
            provider: "deepseek".into(),
            model: "deepseek-chat".into(),
            ..Default::default()
        };
        let full = translation_cache_hash(&item, Some(&cfg));
        assert_eq!(full.len(), 32);
        assert_ne!(full, legacy);
    }

    #[test]
    fn structured_failure_and_checkpoint_parsing() {
        let f = parse_structured_failure(
            r#"structured failure json:{"failure_code":"ocr_auth","summary":"PaddleOCR 令牌无效","suggestion":"请检查 OCR 设置"}"#,
        )
        .unwrap();
        assert_eq!(f, "PaddleOCR 令牌无效；请检查 OCR 设置");
        let cp = parse_checkpoint_pages(
            r#"{"event_type":"pipeline_checkpoint","payload":{"committed_pages":[{"page_index":0},{"page_index":2}]}}"#,
        )
        .unwrap();
        assert_eq!(cp, vec![0, 2]);
        assert_eq!(parse_lee_page_filename("page-001.json"), Some(1));
        assert_eq!(parse_lee_page_filename("page-001-deepseek.json"), Some(1));
        assert_eq!(parse_lee_page_filename("page-012-workbuddy.json"), Some(12));
        assert_eq!(parse_lee_page_filename("domain-context.json"), None);
    }
}
