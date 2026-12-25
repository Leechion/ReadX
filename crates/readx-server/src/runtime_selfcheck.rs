//! 启动前环境自检与自动安装引擎（跨 Windows / macOS / Linux）。
//!
//! 每次 ReadX 启动时调用 `/v1/runtime/selfcheck` 检查翻译与排版所需的全部运行时：
//!   1. 文献书库目录与旧版 Go / Electron `library/` 路径映射
//!   2. 内置翻译与排版引擎资源（`resources/vendor/leepdf`、`rendering-engine`、`render-translated-pdf.cjs`、中文字体）
//!   3. Node.js 运行时（>= 22.8）
//!   4. Node 排版渲染依赖（`fontkit`、`mathjax-full`、`pdf-lib`）—— 缺失时自动安装到 `<data_root>/runtime/node_modules`
//!   5. Python 翻译管线环境（`Pillow`、`PyMuPDF`、`pikepdf`、`requests`、`urllib3`）—— 缺失时自动通过 `uv` 或系统 Python 建虚拟环境并安装到 `<data_root>/runtime/python`
//!   6. Typst 备用排版器（可选，不阻塞就绪判定）

use crate::lee_pipeline::{
    invalidate_probe_cache as invalidate_python_probe_cache, probe_lee_runtime,
    resolve_lee_backend_root, resolve_resources_root,
};
use crate::rpr_engine::{RprEngine, RprProbe};
use crate::state::{now_iso, AppState, ServerConfig};
use anyhow::{anyhow, bail, Result};
use axum::extract::State;
use axum::response::IntoResponse;
use axum::Json;
use serde::Serialize;
use serde_json::json;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const FONTKIT_VER: &str = "2.0.4";
const MATHJAX_VER: &str = "3.2.1";
const PDFLIB_VER: &str = "1.17.1";
const NPM_MIRROR: &str = "https://registry.npmmirror.com";
const PYPI_MIRROR: &str = "https://pypi.tuna.tsinghua.edu.cn/simple";
const MAX_LOG_LINES: usize = 120;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfCheckItem {
    pub id: String,
    pub label: String,
    pub required: bool,
    /// `ok` | `missing` | `installing` | `error` | `optional_missing`
    pub status: String,
    pub detail: String,
    pub path: String,
    pub can_auto_install: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfCheckSnapshot {
    /// `idle` | `checking` | `installing` | `ready` | `error`
    pub phase: String,
    pub ready: bool,
    pub auto_installable: bool,
    pub progress: u8,
    pub current_step: String,
    pub checked_at: String,
    pub data_root: String,
    pub library_dir: String,
    pub mapped_legacy_libraries: Vec<String>,
    pub items: Vec<SelfCheckItem>,
    pub logs: Vec<String>,
    pub error: String,
}

impl Default for SelfCheckSnapshot {
    fn default() -> Self {
        Self {
            phase: "idle".to_string(),
            ready: false,
            auto_installable: false,
            progress: 0,
            current_step: String::new(),
            checked_at: now_iso(),
            data_root: String::new(),
            library_dir: String::new(),
            mapped_legacy_libraries: Vec::new(),
            items: Vec::new(),
            logs: Vec::new(),
            error: String::new(),
        }
    }
}

fn state_store() -> &'static Mutex<SelfCheckSnapshot> {
    static STORE: OnceLock<Mutex<SelfCheckSnapshot>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(SelfCheckSnapshot::default()))
}

fn installing_flag() -> &'static AtomicBool {
    static FLAG: OnceLock<AtomicBool> = OnceLock::new();
    FLAG.get_or_init(|| AtomicBool::new(false))
}

struct InstallGuard;

impl Drop for InstallGuard {
    fn drop(&mut self) {
        installing_flag().store(false, Ordering::SeqCst);
    }
}

fn push_log(line: impl AsRef<str>) {
    let trimmed = line.as_ref().trim();
    if trimmed.is_empty() {
        return;
    }
    let ts = chrono::Local::now().format("%H:%M:%S");
    let formatted = format!("[{ts}] {trimmed}");
    if let Ok(mut guard) = state_store().lock() {
        guard.logs.push(formatted);
        if guard.logs.len() > MAX_LOG_LINES {
            let overflow = guard.logs.len() - MAX_LOG_LINES;
            guard.logs.drain(0..overflow);
        }
    }
}

fn update_snapshot<F: FnOnce(&mut SelfCheckSnapshot)>(f: F) {
    if let Ok(mut guard) = state_store().lock() {
        f(&mut guard);
    }
}

fn set_item_status(id: &str, status: &str, detail: Option<&str>) {
    update_snapshot(|snap| {
        if let Some(item) = snap.items.iter_mut().find(|i| i.id == id) {
            item.status = status.to_string();
            if let Some(d) = detail {
                item.detail = d.to_string();
            }
        }
    });
}

fn current_snapshot() -> SelfCheckSnapshot {
    state_store()
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default()
}

/// 执行一次完整的环境探针评估（纯只读 + 创建缺失的 `library/` 目录）。
pub fn evaluate_selfcheck(cfg: &ServerConfig, preserve_logs: Vec<String>) -> SelfCheckSnapshot {
    let lib_dir = cfg.library_dir();
    let _ = fs::create_dir_all(&lib_dir);
    let legacy_libs: Vec<String> = cfg
        .legacy_library_dirs()
        .into_iter()
        .map(|p| p.display().to_string())
        .collect();

    let lib_detail = if legacy_libs.is_empty() {
        format!("当前书库目录已就绪（{}）", lib_dir.display())
    } else {
        format!(
            "已自动映射 {} 个旧版 Go 书库目录，原文献与译文 PDF 可直接打开",
            legacy_libs.len()
        )
    };
    let lib_item = SelfCheckItem {
        id: "library_mapping".to_string(),
        label: "文献书库与旧版目录映射".to_string(),
        required: true,
        status: "ok".to_string(),
        detail: lib_detail,
        path: lib_dir.display().to_string(),
        can_auto_install: false,
    };

    // 2. 内置资源目录（leepdf backend + rendering-engine + 字体 + 脚本）
    let res_root = resolve_resources_root(&cfg.data_root);
    let backend_ok = resolve_lee_backend_root(&cfg.data_root).is_ok();
    let rpr: RprProbe = RprEngine::probe(&cfg.data_root);
    let lee = probe_lee_runtime(&cfg.data_root);

    let engine_files_ok = backend_ok
        && res_root.as_ref().is_some_and(|r| {
            r.join("rendering-engine")
                .join("engine")
                .join("src")
                .join("lee")
                .join("run.js")
                .is_file()
                && r.join("fonts")
                    .join("SourceHanSerifSC-Regular.otf")
                    .is_file()
                && r.join("scripts")
                    .join("render-translated-pdf.cjs")
                    .is_file()
        });
    let resources_item = SelfCheckItem {
        id: "resources".to_string(),
        label: "翻译与排版内置资源".to_string(),
        required: true,
        status: if engine_files_ok {
            "ok".to_string()
        } else {
            "missing".to_string()
        },
        detail: if engine_files_ok {
            "LeePDF 管线、RPR 渲染引擎、思源宋体字体与桥接脚本完整".to_string()
        } else if !backend_ok {
            "缺少 resources/vendor/leepdf/backend 翻译管线资源，请重新安装 ReadX".to_string()
        } else {
            "缺少 rendering-engine、字体或渲染脚本，请重新安装 ReadX".to_string()
        },
        path: res_root
            .as_ref()
            .map(|p| p.display().to_string())
            .unwrap_or_default(),
        can_auto_install: false,
    };

    // 3. Node.js >= 22.8
    let (node_ok, node_path, node_detail) = probe_node_runtime();
    let node_item = SelfCheckItem {
        id: "node_runtime".to_string(),
        label: "Node.js 运行时 (>= 22.8)".to_string(),
        required: true,
        status: if node_ok {
            "ok".to_string()
        } else {
            "missing".to_string()
        },
        detail: node_detail,
        path: node_path,
        can_auto_install: !node_ok && can_auto_install_system_packages(),
    };

    // 4. RPR Node 排版依赖（fontkit / mathjax-full / pdf-lib）
    let rpr_deps_ok = rpr.ready()
        || (!rpr.node_modules_dir.is_empty() && has_all_rpr_deps(Path::new(&rpr.node_modules_dir)))
        || has_all_rpr_deps(&cfg.runtime_dir().join("node_modules"));
    let rpr_deps_path = if !rpr.node_modules_dir.is_empty() {
        rpr.node_modules_dir.clone()
    } else if has_all_rpr_deps(&cfg.runtime_dir().join("node_modules")) {
        cfg.runtime_dir().join("node_modules").display().to_string()
    } else {
        String::new()
    };
    let rpr_deps_item = SelfCheckItem {
        id: "rpr_node_deps".to_string(),
        label: "排版渲染包 (mathjax-full / fontkit / pdf-lib)".to_string(),
        required: true,
        status: if rpr_deps_ok {
            "ok".to_string()
        } else {
            "missing".to_string()
        },
        detail: if rpr_deps_ok {
            "fontkit、mathjax-full 与 pdf-lib 已就绪".to_string()
        } else if !rpr.error.is_empty() {
            rpr.error.clone()
        } else {
            "缺少 mathjax-full / fontkit / pdf-lib，将自动安装至本地运行环境".to_string()
        },
        path: rpr_deps_path,
        can_auto_install: !rpr_deps_ok,
    };

    // 5. Python 翻译管线环境
    let py_item = SelfCheckItem {
        id: "python_runtime".to_string(),
        label: "Python 翻译环境 (PyMuPDF / pikepdf / Pillow)".to_string(),
        required: true,
        status: if lee.python_ready {
            "ok".to_string()
        } else {
            "missing".to_string()
        },
        detail: if lee.python_ready {
            format!("Python 及全部翻译依赖已就绪（{}）", lee.python)
        } else if !lee.python_error.is_empty() {
            lee.python_error.clone()
        } else {
            "未检测到可用的 Python 翻译环境，将自动创建隔离虚拟环境并安装依赖".to_string()
        },
        path: lee.python.clone(),
        can_auto_install: !lee.python_ready,
    };

    // 6. Typst（可选回退）
    let typst_ok = !lee.typst.is_empty();
    let typst_item = SelfCheckItem {
        id: "typst".to_string(),
        label: "Typst 备用排版器（可选）".to_string(),
        required: false,
        status: if typst_ok {
            "ok".to_string()
        } else {
            "optional_missing".to_string()
        },
        detail: if typst_ok {
            format!("已检测到 Typst（{}）", lee.typst)
        } else {
            "主渲染已使用内置 RPR（Node + MathJax），无需安装 Typst".to_string()
        },
        path: lee.typst.clone(),
        can_auto_install: false,
    };

    let items = vec![
        lib_item,
        resources_item,
        node_item,
        rpr_deps_item,
        py_item,
        typst_item,
    ];
    let ready = items
        .iter()
        .filter(|i| i.required)
        .all(|i| i.status == "ok");
    let auto_installable = items
        .iter()
        .any(|i| i.required && i.status != "ok" && i.can_auto_install);

    let progress = {
        let req_total = items.iter().filter(|i| i.required).count().max(1);
        let req_ok = items
            .iter()
            .filter(|i| i.required && i.status == "ok")
            .count();
        ((req_ok * 100) / req_total) as u8
    };

    let current_step = if ready {
        "所有翻译与排版环境已就绪".to_string()
    } else if auto_installable {
        "检测到缺失依赖，可自动安装补齐".to_string()
    } else {
        "检测到缺少关键运行环境，请查看下方提示".to_string()
    };

    SelfCheckSnapshot {
        phase: if ready { "ready" } else { "idle" }.to_string(),
        ready,
        auto_installable,
        progress,
        current_step,
        checked_at: now_iso(),
        data_root: cfg.data_root.display().to_string(),
        library_dir: lib_dir.display().to_string(),
        mapped_legacy_libraries: legacy_libs,
        items,
        logs: preserve_logs,
        error: String::new(),
    }
}

fn has_all_rpr_deps(nm: &Path) -> bool {
    nm.join("fontkit").is_dir()
        && nm.join("pdf-lib").is_dir()
        && nm.join("mathjax-full").join("js").join("mathjax.js").is_file()
}

fn can_auto_install_system_packages() -> bool {
    #[cfg(windows)]
    {
        find_executable("winget").is_some()
    }
    #[cfg(target_os = "macos")]
    {
        find_brew().is_some()
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        false
    }
}

fn probe_node_runtime() -> (bool, String, String) {
    let mut candidates: Vec<String> = Vec::new();
    for key in ["CBCT_NODE_BIN", "READX_NODE_BIN", "NODE_BIN"] {
        if let Ok(val) = std::env::var(key) {
            let t = val.trim();
            if !t.is_empty() {
                candidates.push(t.to_string());
            }
        }
    }
    #[cfg(windows)]
    {
        if let Ok(pf) = std::env::var("ProgramFiles") {
            candidates.push(PathBuf::from(pf).join("nodejs").join("node.exe").display().to_string());
        }
        candidates.push(r"C:\Program Files\nodejs\node.exe".to_string());
        candidates.push(r"C:\Program Files (x86)\nodejs\node.exe".to_string());
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            candidates.push(
                PathBuf::from(local)
                    .join("Programs")
                    .join("nodejs")
                    .join("node.exe")
                    .display()
                    .to_string(),
            );
        }
    }
    #[cfg(not(windows))]
    {
        candidates.push("/opt/homebrew/bin/node".to_string());
        candidates.push("/usr/local/bin/node".to_string());
        if let Ok(home) = std::env::var("HOME") {
            let h = PathBuf::from(&home);
            candidates.push(h.join(".volta").join("bin").join("node").display().to_string());
            candidates.push(h.join(".fnm").join("current").join("bin").join("node").display().to_string());
            if let Ok(rd) = fs::read_dir(h.join(".nvm").join("versions").join("node")) {
                let mut bins: Vec<PathBuf> = rd
                    .flatten()
                    .map(|e| e.path().join("bin").join("node"))
                    .filter(|p| p.is_file())
                    .collect();
                bins.sort();
                bins.reverse();
                candidates.extend(bins.into_iter().map(|p| p.display().to_string()));
            }
        }
    }
    candidates.push("node".to_string());

    let mut oldest_found: Option<(String, u32, u32)> = None;
    for bin in candidates {
        if (bin.contains('/') || bin.contains('\\')) && !Path::new(&bin).is_file() {
            continue;
        }
        if let Some((maj, min)) = read_node_version(&bin) {
            if maj > 22 || (maj == 22 && min >= 8) {
                return (true, bin, format!("Node.js v{maj}.{min} 已就绪"));
            }
            if oldest_found.is_none() {
                oldest_found = Some((bin, maj, min));
            }
        }
    }
    if let Some((bin, maj, min)) = oldest_found {
        (
            false,
            bin,
            format!("当前 Node.js v{maj}.{min} 版本过低（排版引擎需要 >= 22.8）"),
        )
    } else {
        (
            false,
            String::new(),
            "未检测到 Node.js（排版引擎需要 Node.js >= 22.8）".to_string(),
        )
    }
}

fn read_node_version(program: &str) -> Option<(u32, u32)> {
    let mut cmd = Command::new(program);
    cmd.arg("--version").stdin(Stdio::null());
    hide_window(&mut cmd);
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let trimmed = text.trim().trim_start_matches('v');
    let mut parts = trimmed.split('.');
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u32>().unwrap_or(0);
    Some((major, minor))
}

fn hide_window(cmd: &mut Command) {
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

fn find_executable(name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let direct = dir.join(name);
        if direct.is_file() {
            return Some(direct);
        }
        #[cfg(windows)]
        {
            for ext in [".exe", ".cmd", ".bat"] {
                let with_ext = dir.join(format!("{name}{ext}"));
                if with_ext.is_file() {
                    return Some(with_ext);
                }
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn find_brew() -> Option<PathBuf> {
    for p in ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"] {
        let pb = PathBuf::from(p);
        if pb.is_file() {
            return Some(pb);
        }
    }
    find_executable("brew")
}

fn find_npm_bin(node_bin: &str) -> Option<PathBuf> {
    let npm_name = if cfg!(windows) { "npm.cmd" } else { "npm" };
    if !node_bin.is_empty() && (node_bin.contains('/') || node_bin.contains('\\')) {
        if let Some(parent) = Path::new(node_bin).parent() {
            let beside = parent.join(npm_name);
            if beside.is_file() {
                return Some(beside);
            }
        }
    }
    #[cfg(windows)]
    {
        for p in [
            r"C:\Program Files\nodejs\npm.cmd",
            r"C:\Program Files (x86)\nodejs\npm.cmd",
        ] {
            if Path::new(p).is_file() {
                return Some(PathBuf::from(p));
            }
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            let p = PathBuf::from(local).join("Programs").join("nodejs").join("npm.cmd");
            if p.is_file() {
                return Some(p);
            }
        }
    }
    #[cfg(not(windows))]
    {
        for p in ["/opt/homebrew/bin/npm", "/usr/local/bin/npm"] {
            if Path::new(p).is_file() {
                return Some(PathBuf::from(p));
            }
        }
    }
    find_executable(if cfg!(windows) { "npm.cmd" } else { "npm" })
        .or_else(|| find_executable("npm"))
}

fn find_uv_bin() -> Option<PathBuf> {
    let bin = if cfg!(windows) { "uv.exe" } else { "uv" };
    if let Some(found) = find_executable("uv") {
        return Some(found);
    }
    let mut extra = Vec::new();
    #[cfg(windows)]
    {
        if let Ok(profile) = std::env::var("USERPROFILE") {
            let p = PathBuf::from(profile);
            extra.push(p.join(".local").join("bin").join(bin));
            extra.push(p.join(".cargo").join("bin").join(bin));
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            extra.push(PathBuf::from(local).join("Programs").join("uv").join(bin));
        }
    }
    #[cfg(not(windows))]
    {
        extra.push(PathBuf::from("/opt/homebrew/bin/uv"));
        extra.push(PathBuf::from("/usr/local/bin/uv"));
        if let Ok(home) = std::env::var("HOME") {
            let h = PathBuf::from(home);
            extra.push(h.join(".local").join("bin").join(bin));
            extra.push(h.join(".cargo").join("bin").join(bin));
        }
    }
    extra.into_iter().find(|p| p.is_file())
}

fn probe_python_version(program: &str) -> Option<(u32, u32)> {
    let mut cmd = Command::new(program);
    cmd.args([
        "-c",
        "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')",
    ])
    .stdin(Stdio::null());
    hide_window(&mut cmd);
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let (a, b) = text.trim().split_once('.')?;
    Some((a.parse().ok()?, b.parse().ok()?))
}

fn find_system_python() -> Option<(String, u32, u32)> {
    let mut candidates: Vec<String> = Vec::new();
    #[cfg(windows)]
    {
        for flag in ["-3.12", "-3.11", "-3.13", "-3"] {
            let mut cmd = Command::new("py");
            cmd.args([flag, "-c", "import sys; print(sys.executable)"])
                .stdin(Stdio::null());
            hide_window(&mut cmd);
            if let Ok(out) = cmd.output() {
                if out.status.success() {
                    let exe = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !exe.is_empty() && Path::new(&exe).is_file() {
                        candidates.push(exe);
                    }
                }
            }
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            for dir in ["Python312", "Python311", "Python313", "Python310"] {
                let p = PathBuf::from(&local)
                    .join("Programs")
                    .join("Python")
                    .join(dir)
                    .join("python.exe");
                if p.is_file() {
                    candidates.push(p.display().to_string());
                }
            }
        }
        candidates.push("python".to_string());
        candidates.push("python3".to_string());
    }
    #[cfg(not(windows))]
    {
        for abs in [
            "/opt/homebrew/bin/python3.12",
            "/opt/homebrew/bin/python3.11",
            "/usr/local/bin/python3.12",
            "/usr/local/bin/python3.11",
            "/opt/homebrew/bin/python3",
            "/usr/local/bin/python3",
        ] {
            if Path::new(abs).is_file() {
                candidates.push(abs.to_string());
            }
        }
        candidates.push("python3.12".to_string());
        candidates.push("python3.11".to_string());
        candidates.push("python3".to_string());
        candidates.push("python".to_string());
    }

    let mut fallback: Option<(String, u32, u32)> = None;
    for bin in candidates {
        if let Some((maj, min)) = probe_python_version(&bin) {
            if maj == 3 && (min == 12 || min == 11) {
                return Some((bin, maj, min));
            }
            if maj == 3 && min >= 10 && fallback.is_none() {
                fallback = Some((bin, maj, min));
            }
        }
    }
    fallback
}

/// 运行带实时日志流与超时控制的外部安装命令。
fn run_logged_command(mut cmd: Command, label: &str, timeout_secs: u64) -> Result<()> {
    push_log(format!("执行：{label}"));
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_window(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| anyhow!("无法启动 {label}: {e}"))?;

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let last_err = Arc::new(Mutex::new(String::new()));

    let t_out = stdout.map(|s| {
        std::thread::spawn(move || {
            let reader = BufReader::new(s);
            for line in reader.lines().map_while(Result::ok) {
                let t = line.trim();
                if !t.is_empty() {
                    push_log(t);
                }
            }
        })
    });
    let err_slot = last_err.clone();
    let t_err = stderr.map(|s| {
        std::thread::spawn(move || {
            let reader = BufReader::new(s);
            for line in reader.lines().map_while(Result::ok) {
                let t = line.trim();
                if !t.is_empty() {
                    push_log(t);
                    if let Ok(mut g) = err_slot.lock() {
                        *g = t.chars().take(240).collect();
                    }
                }
            }
        })
    });

    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    let status = loop {
        match child.try_wait()? {
            Some(st) => break st,
            None => {
                if Instant::now() > deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    bail!("{label} 执行超时（>{timeout_secs}s）");
                }
                std::thread::sleep(Duration::from_millis(120));
            }
        }
    };
    if let Some(t) = t_out {
        let _ = t.join();
    }
    if let Some(t) = t_err {
        let _ = t.join();
    }

    if !status.success() {
        let detail = last_err.lock().map(|g| g.clone()).unwrap_or_default();
        if detail.is_empty() {
            bail!("{label} 失败（退出码 {:?}）", status.code());
        }
        bail!("{label} 失败：{detail}");
    }
    Ok(())
}

fn auto_install_node() -> Result<()> {
    #[cfg(windows)]
    {
        let Some(winget) = find_executable("winget") else {
            bail!("未找到 winget，请手动安装 Node.js >= 22.8（https://nodejs.org）后重试");
        };
        let mut cmd = Command::new(winget);
        cmd.args([
            "install",
            "--id",
            "OpenJS.NodeJS.LTS",
            "--exact",
            "--silent",
            "--accept-package-agreements",
            "--accept-source-agreements",
        ]);
        run_logged_command(cmd, "winget 安装 Node.js LTS", 360)?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        let Some(brew) = find_brew() else {
            bail!("未找到 Homebrew，请手动安装 Node.js >= 22.8（https://nodejs.org）后重试");
        };
        let mut cmd = Command::new(brew);
        cmd.args(["install", "node"]);
        run_logged_command(cmd, "Homebrew 安装 Node.js", 360)?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        bail!("请先安装 Node.js >= 22.8 后点击重新检测")
    }
}

fn auto_install_rpr_node_deps(cfg: &ServerConfig, node_bin: &str) -> Result<()> {
    let runtime_dir = cfg.runtime_dir();
    fs::create_dir_all(&runtime_dir)?;
    let pkg_json = json!({
        "name": "readx-rpr-runtime",
        "private": true,
        "dependencies": {
            "fontkit": FONTKIT_VER,
            "mathjax-full": MATHJAX_VER,
            "pdf-lib": PDFLIB_VER,
        }
    });
    fs::write(
        runtime_dir.join("package.json"),
        serde_json::to_vec_pretty(&pkg_json)?,
    )?;

    let Some(npm) = find_npm_bin(node_bin) else {
        bail!("已找到 Node.js 但未找到 npm，请确认 Node.js 安装完整");
    };

    let build_npm_cmd = |registry: Option<&str>| {
        let mut cmd = Command::new(&npm);
        cmd.current_dir(&runtime_dir).args([
            "install",
            "--omit=dev",
            "--no-audit",
            "--no-fund",
            "--prefer-offline",
        ]);
        if let Some(reg) = registry {
            cmd.arg(format!("--registry={reg}"));
        }
        // 确保 node 所在目录在 PATH 首位
        if let Some(node_parent) = Path::new(node_bin).parent() {
            if !node_parent.as_os_str().is_empty() {
                let cur_path = std::env::var_os("PATH").unwrap_or_default();
                let mut paths = vec![node_parent.to_path_buf()];
                paths.extend(std::env::split_paths(&cur_path));
                if let Ok(joined) = std::env::join_paths(paths) {
                    cmd.env("PATH", joined);
                }
            }
        }
        cmd
    };

    if let Err(first_err) = run_logged_command(
        build_npm_cmd(None),
        "npm 安装 fontkit / mathjax-full / pdf-lib",
        300,
    ) {
        push_log(format!("默认源安装失败（{first_err}），自动切换 npmmirror 国内镜像重试…"));
        run_logged_command(
            build_npm_cmd(Some(NPM_MIRROR)),
            "npmmirror 镜像安装 fontkit / mathjax-full / pdf-lib",
            300,
        )?;
    }

    let nm = runtime_dir.join("node_modules");
    if !has_all_rpr_deps(&nm) {
        bail!("npm 安装结束但 {} 下仍缺少必要模块", nm.display());
    }
    // 顺手裁剪 mathjax-full 浏览器端目录，节省 ~31MB 磁盘空间
    for prune in ["es5", "ts", "components"] {
        let p = nm.join("mathjax-full").join(prune);
        if p.is_dir() {
            let _ = fs::remove_dir_all(&p);
        }
    }
    Ok(())
}

fn auto_install_python_runtime(cfg: &ServerConfig) -> Result<()> {
    let runtime_dir = cfg.runtime_dir();
    fs::create_dir_all(&runtime_dir)?;
    let venv_dir = runtime_dir.join("python");
    let venv_python = if cfg!(windows) {
        venv_dir.join("Scripts").join("python.exe")
    } else {
        venv_dir.join("bin").join("python3")
    };

    // 如果连 uv 和系统 Python 都没有，先尝试自动安装 uv（uv 可独立下载 Python 3.12）
    if find_uv_bin().is_none() && find_system_python().is_none() {
        #[cfg(windows)]
        if let Some(winget) = find_executable("winget") {
            let mut cmd = Command::new(&winget);
            cmd.args([
                "install",
                "--id",
                "astral-sh.uv",
                "--exact",
                "--silent",
                "--accept-package-agreements",
                "--accept-source-agreements",
            ]);
            let _ = run_logged_command(cmd, "winget 安装 uv（Python 环境管理器）", 300);
            if find_uv_bin().is_none() {
                let mut py_cmd = Command::new(&winget);
                py_cmd.args([
                    "install",
                    "--id",
                    "Python.Python.3.12",
                    "--exact",
                    "--silent",
                    "--accept-package-agreements",
                    "--accept-source-agreements",
                ]);
                let _ = run_logged_command(py_cmd, "winget 安装 Python 3.12", 360);
            }
        }
        #[cfg(target_os = "macos")]
        if let Some(brew) = find_brew() {
            let mut cmd = Command::new(&brew);
            cmd.args(["install", "uv"]);
            let _ = run_logged_command(cmd, "Homebrew 安装 uv", 300);
        }
    }

    let pinned_pkgs = [
        "Pillow==10.4.0",
        "PyMuPDF==1.26.5",
        "pikepdf==10.13.0.post1",
        "requests==2.32.5",
        "urllib3==2.5.0",
    ];
    let flexible_pkgs = [
        "Pillow>=10.4.0",
        "PyMuPDF>=1.25.0",
        "pikepdf>=9.0.0",
        "requests>=2.32.0",
        "urllib3>=2.2.0",
    ];

    // 策略 1：优先使用 uv（速度快且自带独立 Python 3.12 下载能力）
    if let Some(uv) = find_uv_bin() {
        let mut venv_cmd = Command::new(&uv);
        venv_cmd.args(["venv", "--allow-existing", "--python", "3.12"]);
        venv_cmd.arg(&venv_dir);
        if run_logged_command(venv_cmd, "uv 创建 Python 3.12 隔离运行环境", 300).is_ok()
            && venv_python.is_file()
        {
            let run_uv_pip = |index_url: Option<&str>| {
                let mut cmd = Command::new(&uv);
                cmd.args(["pip", "install", "--python"]);
                cmd.arg(&venv_python);
                if let Some(idx) = index_url {
                    cmd.args(["--index-url", idx]);
                }
                cmd.args(pinned_pkgs);
                cmd
            };
            if let Err(first_err) = run_logged_command(
                run_uv_pip(None),
                "uv pip 安装 PyMuPDF / pikepdf / Pillow / requests",
                360,
            ) {
                push_log(format!(
                    "默认 PyPI 安装失败（{first_err}），自动切换清华镜像重试…"
                ));
                run_logged_command(
                    run_uv_pip(Some(PYPI_MIRROR)),
                    "清华 PyPI 镜像安装 Python 翻译依赖",
                    360,
                )?;
            }
            return Ok(());
        }
    }

    // 策略 2：回退到本机 Python 3.10–3.13 + venv + pip
    let Some((sys_py, _maj, min)) = find_system_python() else {
        bail!("未检测到 Python 3.11/3.12 或 uv，请安装 Python 3.12（https://www.python.org）后点击重试");
    };

    if !venv_python.is_file() {
        let mut venv_cmd = Command::new(&sys_py);
        venv_cmd.args(["-m", "venv"]).arg(&venv_dir);
        run_logged_command(
            venv_cmd,
            &format!("使用 {sys_py} 创建本地 Python 虚拟环境"),
            180,
        )?;
    }
    if !venv_python.is_file() {
        bail!("虚拟环境创建后未找到解释器：{}", venv_python.display());
    }

    let pkgs: &[&str] = if min == 11 || min == 12 {
        &pinned_pkgs
    } else {
        &flexible_pkgs
    };
    let build_pip = |index_url: Option<&str>| {
        let mut cmd = Command::new(&venv_python);
        cmd.args([
            "-m",
            "pip",
            "install",
            "--prefer-binary",
            "--disable-pip-version-check",
        ]);
        if let Some(idx) = index_url {
            cmd.args(["-i", idx]);
        }
        cmd.args(pkgs);
        cmd
    };

    if let Err(first_err) = run_logged_command(
        build_pip(None),
        "pip 安装 PyMuPDF / pikepdf / Pillow / requests",
        420,
    ) {
        push_log(format!(
            "默认 PyPI 安装失败（{first_err}），自动切换清华镜像重试…"
        ));
        run_logged_command(
            build_pip(Some(PYPI_MIRROR)),
            "清华 PyPI 镜像安装 Python 翻译依赖",
            420,
        )?;
    }

    Ok(())
}

/// 在后台线程中自动补齐所有缺失的可安装项。
pub fn start_auto_repair(cfg: ServerConfig) -> SelfCheckSnapshot {
    if installing_flag()
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return current_snapshot();
    }

    // 先做一次即时快照，避免前端轮询读到空列表
    let initial = evaluate_selfcheck(&cfg, Vec::new());
    if initial.ready {
        installing_flag().store(false, Ordering::SeqCst);
        update_snapshot(|s| *s = initial.clone());
        return initial;
    }

    update_snapshot(|s| {
        *s = initial.clone();
        s.phase = "installing".to_string();
        s.current_step = "正在自动安装缺失的翻译与排版依赖…".to_string();
        s.error.clear();
    });
    push_log("启动自检检测到缺失运行环境，开始自动安装补齐…");

    std::thread::spawn(move || {
        let _guard = InstallGuard;
        let mut errors: Vec<String> = Vec::new();

        // 1. Node.js 运行时
        let (mut node_ok, mut node_bin, _) = probe_node_runtime();
        if !node_ok {
            set_item_status("node_runtime", "installing", Some("正在自动安装 Node.js LTS…"));
            update_snapshot(|s| {
                s.current_step = "正在自动安装 Node.js (>= 22.8)…".to_string();
                s.progress = 20;
            });
            match auto_install_node() {
                Ok(()) => {
                    RprEngine::invalidate_probe_cache();
                    let (ok2, bin2, detail2) = probe_node_runtime();
                    node_ok = ok2;
                    node_bin = bin2;
                    if node_ok {
                        set_item_status("node_runtime", "ok", Some(&detail2));
                        push_log("Node.js 安装成功");
                    } else {
                        let msg = "Node.js 已安装但当前进程尚未识别，请重启 ReadX 后再试".to_string();
                        set_item_status("node_runtime", "error", Some(&msg));
                        errors.push(msg);
                    }
                }
                Err(e) => {
                    let msg = e.to_string();
                    set_item_status("node_runtime", "error", Some(&msg));
                    push_log(format!("Node.js 自动安装失败：{msg}"));
                    errors.push(msg);
                }
            }
        }

        // 2. RPR Node 渲染包（fontkit / mathjax-full / pdf-lib）
        RprEngine::invalidate_probe_cache();
        let rpr_now = RprEngine::probe(&cfg.data_root);
        let rpr_deps_ok = rpr_now.ready()
            || (!rpr_now.node_modules_dir.is_empty()
                && has_all_rpr_deps(Path::new(&rpr_now.node_modules_dir)))
            || has_all_rpr_deps(&cfg.runtime_dir().join("node_modules"));
        if !rpr_deps_ok {
            if !node_ok {
                let msg = "缺少 Node.js (>= 22.8)，无法自动安装 mathjax-full / fontkit / pdf-lib".to_string();
                set_item_status("rpr_node_deps", "error", Some(&msg));
                errors.push(msg);
            } else {
                set_item_status(
                    "rpr_node_deps",
                    "installing",
                    Some("正在安装 fontkit / mathjax-full / pdf-lib…"),
                );
                update_snapshot(|s| {
                    s.current_step = "正在自动安装排版渲染包 (mathjax-full / fontkit / pdf-lib)…".to_string();
                    s.progress = 50;
                });
                match auto_install_rpr_node_deps(&cfg, &node_bin) {
                    Ok(()) => {
                        RprEngine::invalidate_probe_cache();
                        set_item_status(
                            "rpr_node_deps",
                            "ok",
                            Some("fontkit、mathjax-full 与 pdf-lib 已自动安装就绪"),
                        );
                        push_log("Node 排版渲染依赖安装完成");
                    }
                    Err(e) => {
                        let msg = e.to_string();
                        set_item_status("rpr_node_deps", "error", Some(&msg));
                        push_log(format!("排版渲染包安装失败：{msg}"));
                        errors.push(msg);
                    }
                }
            }
        }

        // 3. Python 翻译管线环境
        invalidate_python_probe_cache();
        let lee_now = probe_lee_runtime(&cfg.data_root);
        if !lee_now.python_ready {
            set_item_status(
                "python_runtime",
                "installing",
                Some("正在创建隔离 Python 环境并安装 PyMuPDF / pikepdf / Pillow…"),
            );
            update_snapshot(|s| {
                s.current_step = "正在自动配置 Python 翻译管线环境…".to_string();
                s.progress = 78;
            });
            match auto_install_python_runtime(&cfg) {
                Ok(()) => {
                    invalidate_python_probe_cache();
                    let verified = probe_lee_runtime(&cfg.data_root);
                    if verified.python_ready {
                        set_item_status(
                            "python_runtime",
                            "ok",
                            Some(&format!("Python 翻译环境已自动安装就绪（{}）", verified.python)),
                        );
                        push_log("Python 翻译管线环境安装完成并验证通过");
                    } else {
                        let msg = format!(
                            "Python 依赖安装完成但导入探针未通过：{}",
                            verified.python_error
                        );
                        set_item_status("python_runtime", "error", Some(&msg));
                        push_log(&msg);
                        errors.push(msg);
                    }
                }
                Err(e) => {
                    let msg = e.to_string();
                    set_item_status("python_runtime", "error", Some(&msg));
                    push_log(format!("Python 环境自动安装失败：{msg}"));
                    errors.push(msg);
                }
            }
        }

        // 4. 最终全量复检
        RprEngine::invalidate_probe_cache();
        invalidate_python_probe_cache();
        let logs = current_snapshot().logs;
        let mut final_snap = evaluate_selfcheck(&cfg, logs);
        if final_snap.ready {
            final_snap.phase = "ready".to_string();
            final_snap.progress = 100;
            final_snap.current_step = "自检完成，所有翻译与排版环境均已就绪".to_string();
            final_snap.error.clear();
            push_log("自检全部通过，可以开始使用 ReadX！");
            final_snap.logs = current_snapshot().logs;
        } else {
            final_snap.phase = "error".to_string();
            final_snap.error = if !errors.is_empty() {
                errors.join("；")
            } else {
                "部分必选运行环境仍未就绪，请检查日志详情".to_string()
            };
            final_snap.current_step = "自动安装未能修复全部依赖".to_string();
        }
        update_snapshot(|s| *s = final_snap);
    });

    current_snapshot()
}

// ============================================================================
// Axum HTTP Handlers
// ============================================================================

/// GET /v1/runtime/selfcheck
pub async fn selfcheck_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    if installing_flag().load(Ordering::SeqCst) {
        return Json(current_snapshot());
    }
    let cfg = state.cfg.clone();
    let prev_logs = current_snapshot().logs;
    let snap = tokio::task::spawn_blocking(move || evaluate_selfcheck(&cfg, prev_logs))
        .await
        .unwrap_or_default();
    update_snapshot(|s| *s = snap.clone());
    Json(snap)
}

/// POST /v1/runtime/selfcheck/recheck
pub async fn selfcheck_recheck(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    if installing_flag().load(Ordering::SeqCst) {
        return Json(current_snapshot());
    }
    RprEngine::invalidate_probe_cache();
    invalidate_python_probe_cache();
    let cfg = state.cfg.clone();
    let snap = tokio::task::spawn_blocking(move || evaluate_selfcheck(&cfg, Vec::new()))
        .await
        .unwrap_or_default();
    update_snapshot(|s| *s = snap.clone());
    Json(snap)
}

/// POST /v1/runtime/selfcheck/repair
pub async fn selfcheck_repair(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let cfg = state.cfg.clone();
    let snap = tokio::task::spawn_blocking(move || start_auto_repair(cfg))
        .await
        .unwrap_or_default();
    Json(snap)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn has_all_rpr_deps_requires_mathjax_js_entry() {
        let tmp = std::env::temp_dir().join(format!(
            "readx-selfcheck-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(tmp.join("fontkit")).unwrap();
        fs::create_dir_all(tmp.join("pdf-lib")).unwrap();
        fs::create_dir_all(tmp.join("mathjax-full")).unwrap();
        assert!(!has_all_rpr_deps(&tmp));

        fs::create_dir_all(tmp.join("mathjax-full").join("js")).unwrap();
        fs::write(tmp.join("mathjax-full").join("js").join("mathjax.js"), "").unwrap();
        assert!(has_all_rpr_deps(&tmp));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn evaluate_selfcheck_returns_expected_items() {
        let tmp = std::env::temp_dir().join(format!(
            "readx-selfcheck-eval-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let cfg = ServerConfig {
            host: "127.0.0.1".to_string(),
            port: 0,
            data_root: tmp.clone(),
            static_dir: None,
            token: "test".to_string(),
        };
        let snap = evaluate_selfcheck(&cfg, Vec::new());
        let ids: Vec<&str> = snap.items.iter().map(|i| i.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "library_mapping",
                "resources",
                "node_runtime",
                "rpr_node_deps",
                "python_runtime",
                "typst"
            ]
        );
        assert!(tmp.join("library").is_dir());
        let _ = fs::remove_dir_all(&tmp);
    }
}
