//! 启动前环境自检与自动安装引擎（Typst 主排版架构，跨 Windows / macOS / Linux）。
//!
//! 每次 ReadX 启动时调用 `/v1/runtime/selfcheck` 检查翻译与排版所需的全部运行时：
//!   1. 文献书库目录与旧版 Go / Electron `library/` 路径映射
//!   2. 内置翻译与排版资源（`resources/vendor/leepdf/backend` 与中文字体 `SourceHanSerifSC-Regular.otf`）
//!   3. Typst 主排版引擎 —— 缺失时自动下载官方二进制到 `<data_root>/runtime/typst/`（或通过 winget / brew 安装）
//!   4. Python 翻译管线环境（`Pillow`、`PyMuPDF`、`pikepdf`、`requests`、`urllib3`）—— 缺失时自动通过 `uv` 或系统 Python 建虚拟环境并安装到 `<data_root>/runtime/python`

use crate::lee_pipeline::{
    invalidate_probe_cache as invalidate_python_probe_cache, probe_lee_runtime,
    resolve_lee_backend_root, resolve_lee_typst, resolve_resources_root,
};
use crate::state::{now_iso, AppState, ServerConfig};
use anyhow::{anyhow, bail, Result};
use axum::extract::State;
use axum::response::IntoResponse;
use axum::Json;
use serde::Serialize;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const TYPST_VERSION: &str = "v0.15.1";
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

/// 执行一次完整的环境探针评估（Typst 主排版架构）。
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

    // 2. 内置资源目录（leepdf backend + 思源宋体字体）
    let res_root = resolve_resources_root(&cfg.data_root);
    let backend_ok = resolve_lee_backend_root(&cfg.data_root).is_ok();
    let fonts_ok = res_root.as_ref().is_some_and(|r| {
        r.join("fonts")
            .join("SourceHanSerifSC-Regular.otf")
            .is_file()
    });
    let resources_ok = backend_ok && fonts_ok;
    let resources_item = SelfCheckItem {
        id: "resources".to_string(),
        label: "翻译与排版内置资源".to_string(),
        required: true,
        status: if resources_ok {
            "ok".to_string()
        } else {
            "missing".to_string()
        },
        detail: if resources_ok {
            "LeePDF 翻译管线与思源宋体（Source Han Serif SC）完整".to_string()
        } else if !backend_ok {
            "缺少 resources/vendor/leepdf/backend 翻译管线资源，请重新安装 ReadX".to_string()
        } else {
            "缺少思源宋体字体（resources/fonts/SourceHanSerifSC-Regular.otf），请重新安装 ReadX"
                .to_string()
        },
        path: res_root
            .as_ref()
            .map(|p| p.display().to_string())
            .unwrap_or_default(),
        can_auto_install: false,
    };

    // 3. Typst 主排版引擎
    let lee = probe_lee_runtime(&cfg.data_root);
    let typst_ok = !lee.typst.is_empty();
    let typst_ver = if typst_ok {
        read_typst_version(&lee.typst).unwrap_or_else(|| "已就绪".to_string())
    } else {
        String::new()
    };
    let typst_item = SelfCheckItem {
        id: "typst".to_string(),
        label: "Typst 排版引擎".to_string(),
        required: true,
        status: if typst_ok {
            "ok".to_string()
        } else {
            "missing".to_string()
        },
        detail: if typst_ok {
            format!("Typst 排版引擎已就绪（{typst_ver}）")
        } else {
            "未检测到 Typst，将自动下载安装官方二进制至本地运行环境".to_string()
        },
        path: lee.typst.clone(),
        can_auto_install: !typst_ok,
    };

    // 4. Python 翻译管线环境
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

    let items = vec![lib_item, resources_item, typst_item, py_item];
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
        "Typst 排版与 Python 翻译环境均已就绪".to_string()
    } else if auto_installable {
        "检测到缺失依赖，将自动安装补齐".to_string()
    } else {
        "检测到缺少关键内置资源，请查看下方提示".to_string()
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

fn read_typst_version(program: &str) -> Option<String> {
    let mut cmd = Command::new(program);
    cmd.arg("--version").stdin(Stdio::null());
    hide_window(&mut cmd);
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text.lines().next().unwrap_or(&text).trim().to_string())
    }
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

fn auto_install_typst(cfg: &ServerConfig) -> Result<()> {
    let typst_dir = cfg.runtime_dir().join("typst");
    fs::create_dir_all(&typst_dir)?;

    #[cfg(windows)]
    {
        let target_exe = typst_dir.join("typst.exe");
        let arch = if cfg!(target_arch = "aarch64") {
            "aarch64-pc-windows-msvc"
        } else {
            "x86_64-pc-windows-msvc"
        };
        let url = format!(
            "https://github.com/typst/typst/releases/download/{TYPST_VERSION}/typst-{arch}.zip"
        );
        let ps_script = format!(
            "$ErrorActionPreference='Stop'; \
             $zip=Join-Path $env:TEMP ('readx-typst-' + [guid]::NewGuid().ToString('N') + '.zip'); \
             $ext=Join-Path $env:TEMP ('readx-typst-' + [guid]::NewGuid().ToString('N')); \
             Invoke-WebRequest -Uri '{url}' -OutFile $zip; \
             Expand-Archive -Path $zip -DestinationPath $ext -Force; \
             $bin=Get-ChildItem -Path $ext -Recurse -Filter 'typst.exe' | Select-Object -First 1; \
             if (-not $bin) {{ throw 'typst.exe not found in archive' }}; \
             Copy-Item $bin.FullName '{}' -Force; \
             Remove-Item $zip,$ext -Recurse -Force -ErrorAction SilentlyContinue",
            target_exe.display().to_string().replace('\'', "''")
        );
        let mut dl_cmd = Command::new("powershell");
        dl_cmd.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps_script]);
        if run_logged_command(dl_cmd, "下载官方 Typst 二进制", 240).is_ok() && target_exe.is_file() {
            return Ok(());
        }
        if let Some(winget) = find_executable("winget") {
            let mut wg = Command::new(winget);
            wg.args([
                "install",
                "--id",
                "Typst.Typst",
                "--exact",
                "--silent",
                "--accept-package-agreements",
                "--accept-source-agreements",
            ]);
            run_logged_command(wg, "winget 安装 Typst", 300)?;
            return Ok(());
        }
        bail!("自动下载 Typst 失败，请检查网络连接或手动安装 Typst（https://github.com/typst/typst/releases）");
    }

    #[cfg(target_os = "macos")]
    {
        let target_bin = typst_dir.join("typst");
        let arch = if cfg!(target_arch = "aarch64") {
            "aarch64-apple-darwin"
        } else {
            "x86_64-apple-darwin"
        };
        let url = format!(
            "https://github.com/typst/typst/releases/download/{TYPST_VERSION}/typst-{arch}.tar.xz"
        );
        let sh_script = format!(
            "set -euo pipefail; \
             TMP=$(mktemp -d); trap 'rm -rf \"$TMP\"' EXIT; \
             curl -fL --connect-timeout 20 --max-time 240 '{url}' -o \"$TMP/typst.tar.xz\"; \
             tar -xJf \"$TMP/typst.tar.xz\" -C \"$TMP\"; \
             BIN=$(find \"$TMP\" -name typst -type f | head -n 1); \
             cp -f \"$BIN\" '{}'; chmod +x '{}'",
            target_bin.display(),
            target_bin.display()
        );
        let mut dl_cmd = Command::new("/bin/bash");
        dl_cmd.args(["-lc", &sh_script]);
        if run_logged_command(dl_cmd, "下载官方 Typst 二进制", 240).is_ok() && target_bin.is_file() {
            return Ok(());
        }
        if let Some(brew) = find_brew() {
            let mut bcmd = Command::new(brew);
            bcmd.args(["install", "typst"]);
            run_logged_command(bcmd, "Homebrew 安装 Typst", 300)?;
            return Ok(());
        }
        bail!("自动安装 Typst 失败，请检查网络或执行 brew install typst 后点击重试");
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        bail!("请先安装 Typst 后点击重新检测")
    }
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

/// 在后台线程中自动补齐缺失的 Typst 与 Python 翻译运行环境。
pub fn start_auto_repair(cfg: ServerConfig) -> SelfCheckSnapshot {
    if installing_flag()
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return current_snapshot();
    }

    let initial = evaluate_selfcheck(&cfg, Vec::new());
    if initial.ready {
        installing_flag().store(false, Ordering::SeqCst);
        update_snapshot(|s| *s = initial.clone());
        return initial;
    }

    update_snapshot(|s| {
        *s = initial.clone();
        s.phase = "installing".to_string();
        s.current_step = "正在自动安装缺失的 Typst 与 Python 翻译依赖…".to_string();
        s.error.clear();
    });
    push_log("启动自检检测到缺失运行环境，开始自动安装补齐…");

    std::thread::spawn(move || {
        let _guard = InstallGuard;
        let mut errors: Vec<String> = Vec::new();

        // 1. Typst 主排版引擎
        if resolve_lee_typst(&cfg.data_root).is_err() {
            set_item_status("typst", "installing", Some("正在下载并安装 Typst 排版引擎…"));
            update_snapshot(|s| {
                s.current_step = "正在自动安装 Typst 排版引擎…".to_string();
                s.progress = 42;
            });
            match auto_install_typst(&cfg) {
                Ok(()) => match resolve_lee_typst(&cfg.data_root) {
                    Ok(bin) => {
                        let ver = read_typst_version(&bin.display().to_string())
                            .unwrap_or_else(|| "已就绪".to_string());
                        set_item_status(
                            "typst",
                            "ok",
                            Some(&format!("Typst 排版引擎已自动安装就绪（{ver}）")),
                        );
                        push_log(format!("Typst 安装成功：{}", bin.display()));
                    }
                    Err(e) => {
                        let msg = format!("Typst 安装后仍未能定位可执行文件：{e}");
                        set_item_status("typst", "error", Some(&msg));
                        errors.push(msg);
                    }
                },
                Err(e) => {
                    let msg = e.to_string();
                    set_item_status("typst", "error", Some(&msg));
                    push_log(format!("Typst 自动安装失败：{msg}"));
                    errors.push(msg);
                }
            }
        }

        // 2. Python 翻译管线环境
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

        // 3. 最终全量复检
        invalidate_python_probe_cache();
        let logs = current_snapshot().logs;
        let mut final_snap = evaluate_selfcheck(&cfg, logs);
        if final_snap.ready {
            final_snap.phase = "ready".to_string();
            final_snap.progress = 100;
            final_snap.current_step = "自检完成，Typst 排版与 Python 翻译环境均已就绪".to_string();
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
    fn evaluate_selfcheck_returns_typst_first_items() {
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
            vec!["library_mapping", "resources", "typst", "python_runtime"]
        );
        assert!(tmp.join("library").is_dir());
        let _ = fs::remove_dir_all(&tmp);
    }
}
