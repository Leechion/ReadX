//! GitHub `trycua/cua` (`cua-driver-rs`) 原生桌面 Computer Use 驱动集成
//!
//! 特点：
//! - 纯 Rust 嵌入式调用官方单文件二进制 `cua-driver(.exe)`（MIT 开源，零 Python 依赖）；
//! - 通过 `cua-driver serve --embedded --socket <readx-pipe>` 运行后台无焦点操控引擎（UIA 无障碍树 + 截图 + 独立虚拟光标 + 浏览器 CDP）；
//! - 深度接入「灵枢」与 ReadX 科研工作流：一键捕获后台浏览器 / IDE / Zotero / 实验监控 / 论文写作窗口上下文，并支持无焦点后台协同操作。

use crate::http_client::safe_redirect_http_client;
use crate::state::AppState;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const CUA_RELEASES_API: &str = "https://api.github.com/repos/trycua/cua/releases?per_page=40";
const CUA_DOWNLOAD_MAX_BYTES: usize = 96 * 1024 * 1024; // 96 MB hard cap
const CUA_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const CUA_DOCTOR_TIMEOUT: Duration = Duration::from_secs(15);
const CUA_READY_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const CUA_CALL_TIMEOUT: Duration = Duration::from_secs(45);

/// 带超时控制的子进程执行 helper，避免 cua-driver 卡住时永久阻塞 spawn_blocking 线程。
fn run_cua_command_with_timeout(
    cmd: &mut Command,
    stdin_payload: Option<&[u8]>,
    timeout: Duration,
    label: &str,
) -> Result<Output, String> {
    if stdin_payload.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 cua-driver `{label}` 失败: {e}"))?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let out_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut p) = stdout_pipe {
            let _ = p.read_to_end(&mut buf);
        }
        buf
    });
    let err_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut p) = stderr_pipe {
            let _ = p.read_to_end(&mut buf);
        }
        buf
    });

    if let Some(payload) = stdin_payload {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(payload);
        }
    }

    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if started.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = out_handle.join();
                    let _ = err_handle.join();
                    return Err(format!(
                        "cua-driver `{label}` 执行超时（>{}s，已自动终止进程）",
                        timeout.as_secs()
                    ));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = out_handle.join();
                let _ = err_handle.join();
                return Err(format!("等待 cua-driver `{label}` 执行结果失败: {e}"));
            }
        }
    };

    let stdout = out_handle.join().unwrap_or_default();
    let stderr = err_handle.join().unwrap_or_default();
    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

/// 受控开放给 Agent 调用的 `cua-driver` 工具白名单
const ALLOWED_CUA_TOOLS: &[&str] = &[
    "list_apps",
    "list_windows",
    "get_window_state",
    "get_desktop_state",
    "launch_app",
    "bring_to_front",
    "set_window_frame",
    "click",
    "drag",
    "scroll",
    "type_text",
    "set_value",
    "press_key",
    "invoke_menu",
    "run_steps",
    "verify_state",
    "browser_prepare",
    "get_browser_state",
    "browser_cdp",
    "clipboard_read",
    "clipboard_write",
    "check_permissions",
    "health_report",
    "get_guide",
    "parse_visual_regions",
    "kill_app",
];

/// 高危/破坏性 Cua 工具，必须显式传入 `confirm: true`
const DESTRUCTIVE_CUA_TOOLS: &[&str] = &["kill_app"];

struct EmbeddedDaemonState {
    child: Option<Child>,
    socket: String,
    bin_path: Option<PathBuf>,
    started_at: Option<String>,
}

static DAEMON: OnceLock<Mutex<EmbeddedDaemonState>> = OnceLock::new();

fn daemon_state() -> &'static Mutex<EmbeddedDaemonState> {
    DAEMON.get_or_init(|| {
        Mutex::new(EmbeddedDaemonState {
            child: None,
            socket: default_socket_endpoint(),
            bin_path: None,
            started_at: None,
        })
    })
}

pub fn default_socket_endpoint() -> String {
    if let Ok(v) = std::env::var("READX_CUA_SOCKET") {
        let t = v.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    #[cfg(target_os = "windows")]
    {
        r"\\.\pipe\readx-cua-driver".to_string()
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::env::temp_dir()
            .join("readx-cua-driver.sock")
            .to_string_lossy()
            .to_string()
    }
}

fn binary_filename() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "cua-driver.exe"
    }
    #[cfg(not(target_os = "windows"))]
    {
        "cua-driver"
    }
}

/// 按优先级定位本机 `cua-driver` 二进制文件
pub fn locate_cua_driver_binary(data_root: &Path) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    let bin_name = binary_filename();

    if let Ok(env_bin) = std::env::var("READX_CUA_DRIVER_BIN") {
        let trimmed = env_bin.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed));
        }
    }

    // 1. ReadX 数据目录内一键安装位置
    candidates.push(data_root.join("runtime").join("cua-driver").join(bin_name));

    // 2. 可执行文件同级 resources/cua-driver
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            candidates.push(exe_dir.join("resources").join("cua-driver").join(bin_name));
            candidates.push(exe_dir.join(bin_name));
        }
    }

    // 3. 当前工作目录 resources/cua-driver
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("resources").join("cua-driver").join(bin_name));
    }

    // 4. 官方 install.ps1 / install.sh 默认安装目录
    #[cfg(target_os = "windows")]
    {
        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            candidates.push(
                PathBuf::from(&local_app)
                    .join("Programs")
                    .join("Cua")
                    .join("cua-driver")
                    .join("bin")
                    .join(bin_name),
            );
            candidates.push(
                PathBuf::from(&local_app)
                    .join("ReadX-Rust")
                    .join("resources")
                    .join("cua-driver")
                    .join(bin_name),
            );
        }
        if let Ok(home) = std::env::var("USERPROFILE") {
            candidates.push(
                PathBuf::from(&home)
                    .join(".cua-driver")
                    .join("packages")
                    .join("current")
                    .join(bin_name),
            );
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(home) = std::env::var("HOME") {
            candidates.push(
                PathBuf::from(&home)
                    .join(".local")
                    .join("bin")
                    .join(bin_name),
            );
            candidates.push(
                PathBuf::from(&home)
                    .join(".cua-driver")
                    .join("packages")
                    .join("current")
                    .join(bin_name),
            );
        }
        candidates.push(PathBuf::from("/usr/local/bin").join(bin_name));
        candidates.push(PathBuf::from("/opt/homebrew/bin").join(bin_name));
    }

    for path in candidates {
        if path.is_file() {
            return Some(path);
        }
    }

    // 5. 回退 PATH 查找
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let p = dir.join(bin_name);
            if p.is_file() {
                return Some(p);
            }
        }
    }

    None
}

fn configure_hidden(cmd: &mut Command) {
    cmd.env("CUA_TELEMETRY", "0");
    cmd.env("CUA_DRIVER_NO_TELEMETRY", "1");
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

/// 解析 `cua-driver` 输出中的 JSON（自动剥离可能存在的前置提示/遥测横幅行）
pub fn parse_cua_json_stdout(raw: &str) -> Result<Value, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(json!({}));
    }
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        return Ok(v);
    }
    // 查找第一个 `{` 或 `[` 开始的有效 JSON 载荷
    for (idx, ch) in trimmed.char_indices() {
        if ch == '{' || ch == '[' {
            if let Ok(v) = serde_json::from_str::<Value>(&trimmed[idx..]) {
                return Ok(v);
            }
        }
    }
    Err(format!(
        "无法解析 cua-driver 输出为 JSON: {}",
        trimmed.chars().take(280).collect::<String>()
    ))
}

/// 读取已安装 `cua-driver` 的版本号
pub fn probe_version(bin: &Path) -> Option<String> {
    let mut cmd = Command::new(bin);
    configure_hidden(&mut cmd);
    cmd.arg("--version");
    let out = run_cua_command_with_timeout(&mut cmd, None, CUA_PROBE_TIMEOUT, "--version").ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

/// 运行 `cua-driver doctor --json`
pub fn run_doctor(data_root: &Path) -> Value {
    let Some(bin) = locate_cua_driver_binary(data_root) else {
        return json!({
            "ok": false,
            "installed": false,
            "message": "尚未安装 Cua Driver（trycua/cua），可点击一键安装或运行 install 动作自动下载。",
            "repo": "https://github.com/trycua/cua",
        });
    };
    let mut cmd = Command::new(&bin);
    configure_hidden(&mut cmd);
    cmd.args(["doctor", "--json"]);
    match run_cua_command_with_timeout(&mut cmd, None, CUA_DOCTOR_TIMEOUT, "doctor") {
        Ok(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            let stderr = String::from_utf8_lossy(&out.stderr);
            match parse_cua_json_stdout(&stdout) {
                Ok(mut v) => {
                    if let Some(obj) = v.as_object_mut() {
                        obj.insert("installed".into(), json!(true));
                        obj.insert("binaryPath".into(), json!(bin.to_string_lossy()));
                        obj.insert("socket".into(), json!(default_socket_endpoint()));
                        obj.insert("daemonRunning".into(), json!(is_daemon_running()));
                    }
                    v
                }
                Err(e) => json!({
                    "ok": out.status.success(),
                    "installed": true,
                    "binaryPath": bin.to_string_lossy(),
                    "error": e,
                    "stderr": stderr.trim(),
                }),
            }
        }
        Err(e) => json!({
            "ok": false,
            "installed": true,
            "binaryPath": bin.to_string_lossy(),
            "error": format!("执行 cua-driver doctor 失败: {e}"),
        }),
    }
}

pub fn is_daemon_running() -> bool {
    let Ok(mut guard) = daemon_state().lock() else {
        return false;
    };
    if let Some(ref mut child) = guard.child {
        match child.try_wait() {
            Ok(None) => return true,
            Ok(Some(_)) | Err(_) => {
                guard.child = None;
                guard.started_at = None;
            }
        }
    }
    false
}

/// 查询当前 Cua Driver 状态（不阻塞启动 daemon）
pub fn get_status(data_root: &Path) -> Value {
    let bin = locate_cua_driver_binary(data_root);
    let version = bin.as_deref().and_then(probe_version);
    let running = is_daemon_running();
    let started_at = daemon_state()
        .lock()
        .ok()
        .and_then(|g| g.started_at.clone());
    json!({
        "engine": "cua-driver (trycua/cua)",
        "repo": "https://github.com/trycua/cua",
        "installed": bin.is_some(),
        "binaryPath": bin.as_ref().map(|p| p.to_string_lossy().to_string()),
        "version": version,
        "daemonRunning": running,
        "startedAt": started_at,
        "socket": default_socket_endpoint(),
        "platform": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
    })
}

/// 停止嵌入式 `cua-driver serve --embedded` 守护进程
pub fn stop_embedded_daemon() -> Value {
    let Ok(mut guard) = daemon_state().lock() else {
        return json!({ "ok": false, "message": "守护进程锁不可用" });
    };
    if let Some(mut child) = guard.child.take() {
        let _ = child.kill();
        let _ = child.wait();
        guard.started_at = None;
        json!({ "ok": true, "stopped": true, "message": "已停止 Cua Driver 嵌入式后台服务" })
    } else {
        json!({ "ok": true, "stopped": false, "message": "Cua Driver 后台服务未在运行" })
    }
}

/// 确保嵌入式 `cua-driver` 后台守护进程已就绪（无焦点、专属命名管道、关闭遥测）
pub fn ensure_embedded_daemon(data_root: &Path) -> Result<(PathBuf, String), String> {
    let bin = locate_cua_driver_binary(data_root).ok_or_else(|| {
        "尚未安装 Cua Driver（github.com/trycua/cua）。请先调用 install 一键下载，或在灵枢界面点击「安装 Cua Driver」。"
            .to_string()
    })?;
    let socket = default_socket_endpoint();

    let need_spawn = {
        let mut guard = daemon_state()
            .lock()
            .map_err(|_| "获取 Cua Driver 守护进程锁失败".to_string())?;
        if let Some(ref mut child) = guard.child {
            match child.try_wait() {
                Ok(None) => false,
                _ => {
                    guard.child = None;
                    guard.started_at = None;
                    true
                }
            }
        } else {
            true
        }
    };

    if need_spawn {
        // 先清理旧 Unix socket 文件（如存在）
        #[cfg(not(target_os = "windows"))]
        {
            let _ = std::fs::remove_file(&socket);
        }

        let mut cmd = Command::new(&bin);
        configure_hidden(&mut cmd);
        cmd.args(["serve", "--embedded", "--socket", &socket, "--no-overlay"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        let child = cmd
            .spawn()
            .map_err(|e| format!("启动 cua-driver 嵌入式守护进程失败: {e}"))?;

        {
            let mut guard = daemon_state()
                .lock()
                .map_err(|_| "锁定 Cua Driver 状态失败".to_string())?;
            guard.child = Some(child);
            guard.socket = socket.clone();
            guard.bin_path = Some(bin.clone());
            guard.started_at = Some(chrono::Utc::now().to_rfc3339());
        }

        // 轮询等待命名管道/套接字就绪（最多 5 秒）
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut ready = false;
        while Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(160));
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            let probe_timeout = remaining.min(CUA_READY_PROBE_TIMEOUT);
            let mut probe = Command::new(&bin);
            configure_hidden(&mut probe);
            probe.args(["call", "check_permissions", "{}", "--socket", &socket]);
            if let Ok(out) = run_cua_command_with_timeout(
                &mut probe,
                None,
                probe_timeout,
                "check_permissions",
            ) {
                if out.status.success() {
                    ready = true;
                    break;
                }
            }
        }
        if !ready {
            // 即使 check_permissions 未返回 0，若进程仍活着也允许后续 call 再试一次；若已退出则报错
            if !is_daemon_running() {
                return Err("cua-driver 嵌入式后台进程启动后异常退出，请运行 doctor 排查。".into());
            }
        }
    }

    Ok((bin, socket))
}

/// 底层受控调用 `cua-driver call <tool> --socket <pipe>`（通过 stdin 传入 JSON，彻底规避参数转义）
pub fn call_cua_tool(
    data_root: &Path,
    tool_name: &str,
    arguments: &Value,
    screenshot_out: Option<&Path>,
) -> Result<Value, String> {
    let tool = tool_name.trim();
    if !ALLOWED_CUA_TOOLS.contains(&tool) {
        return Err(format!(
            "不支持或未开放的 Cua Driver 工具 `{tool}`。可用工具：{}",
            ALLOWED_CUA_TOOLS.join(", ")
        ));
    }

    let (bin, socket) = ensure_embedded_daemon(data_root)?;

    let mut cmd = Command::new(&bin);
    configure_hidden(&mut cmd);
    cmd.args(["call", tool, "--socket", &socket]);
    if let Some(shot_path) = screenshot_out {
        if let Some(parent) = shot_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        cmd.arg("--screenshot-out-file").arg(shot_path);
    }
    let payload = if arguments.is_object() {
        serde_json::to_string(arguments).unwrap_or_else(|_| "{}".into())
    } else {
        "{}".to_string()
    };

    let out = run_cua_command_with_timeout(
        &mut cmd,
        Some(payload.as_bytes()),
        CUA_CALL_TIMEOUT,
        tool,
    )?;

    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();

    if !out.status.success() {
        let detail = if !stderr.trim().is_empty() {
            stderr.trim().to_string()
        } else {
            stdout.trim().to_string()
        };
        return Err(format!(
            "cua-driver `{tool}` 返回失败 ({:?}): {}",
            out.status.code(),
            detail.chars().take(600).collect::<String>()
        ));
    }

    match parse_cua_json_stdout(&stdout) {
        Ok(val) => Ok(val),
        Err(_) => Ok(json!({ "text": stdout.trim() })),
    }
}

/// 判断一个桌面窗口所属的科研工作流分类（用于科研场景自动聚焦与过滤）
pub fn classify_research_window(app_name: &str, title: &str) -> Option<&'static str> {
    let app = app_name.to_ascii_lowercase();
    let ttl = title.to_ascii_lowercase();

    // 排除 ReadX 自身及系统空壳窗口
    if app.contains("readx") || ttl == "readx" || ttl.starts_with("readx ") {
        return None;
    }
    if ttl.trim().is_empty() {
        return None;
    }

    // 1. 实验监控 / 数据可视化 / 科学计算
    if ttl.contains("tensorboard")
        || ttl.contains("wandb")
        || ttl.contains("weights & biases")
        || ttl.contains("mlflow")
        || ttl.contains("jupyter")
        || ttl.contains("colab")
        || app.contains("matlab")
        || app.contains("origin")
        || app.contains("rstudio")
        || app.contains("spss")
        || app.contains("graphpad")
        || app.contains("excel")
    {
        return Some("experiment");
    }

    // 2. 文献管理与阅读器
    if app.contains("zotero")
        || app.contains("mendeley")
        || app.contains("endnote")
        || app.contains("cajviewer")
        || app.contains("acrobat")
        || app.contains("foxit")
        || app.contains("sumatrapdf")
        || ttl.contains("arxiv")
        || ttl.contains("openreview")
        || ttl.contains("google scholar")
        || ttl.contains("ieee xplore")
        || ttl.contains("acm digital")
        || ttl.contains("pubmed")
        || ttl.contains("springer")
        || ttl.contains("sciencedirect")
        || ttl.contains("semantic scholar")
    {
        return Some("paper");
    }

    // 3. 论文写作 / 笔记 / LaTeX
    if ttl.contains("overleaf")
        || app.contains("winword")
        || app.contains("wps")
        || app.contains("obsidian")
        || app.contains("notion")
        || app.contains("typora")
        || app.contains("texstudio")
        || app.contains("texworks")
        || app.contains("powerpnt")
    {
        return Some("writing");
    }

    // 4. 代码开发与调试 IDE
    if app.contains("code.exe")
        || app.contains("cursor")
        || app.contains("pycharm")
        || app.contains("clion")
        || app.contains("idea")
        || app.contains("windsurf")
        || app.contains("antigravity")
        || app.contains("devenv")
    {
        return Some("ide");
    }

    // 5. 终端 / SSH 算力控制台
    if app.contains("windowsterminal")
        || app.contains("powershell")
        || app.contains("pwsh")
        || app.contains("cmd.exe")
        || app.contains("mobaxterm")
        || app.contains("xshell")
        || app.contains("tabby")
        || app.contains("iterm")
        || app.contains("wezterm")
        || app.contains("alacritty")
    {
        return Some("terminal");
    }

    // 6. 浏览器（常驻 GitHub / 审稿系统 / 论文网页 / 投稿表单）
    if app.contains("chrome")
        || app.contains("msedge")
        || app.contains("firefox")
        || app.contains("brave")
        || app.contains("arc")
        || app.contains("safari")
        || app.contains("opera")
    {
        return Some("browser");
    }

    None
}

/// 列出桌面窗口并按科研工作流相关度标注与排序
pub fn list_desktop_windows_annotated(data_root: &Path) -> Result<Value, String> {
    let raw = call_cua_tool(data_root, "list_windows", &json!({}), None)?;
    let arr = raw
        .get("windows")
        .and_then(|v| v.as_array())
        .or_else(|| raw.get("_legacy_windows").and_then(|v| v.as_array()))
        .cloned()
        .unwrap_or_default();

    let mut windows: Vec<Value> = Vec::new();
    let mut research_windows: Vec<Value> = Vec::new();

    for w in arr {
        let pid = w.get("pid").and_then(|v| v.as_u64()).unwrap_or(0);
        let wid = w.get("window_id").and_then(|v| v.as_u64()).unwrap_or(0);
        let app_name = w
            .get("app_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let title = w
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let minimized = w.get("minimized").and_then(|v| v.as_bool()).unwrap_or(false);
        let is_on_screen = w
            .get("is_on_screen")
            .and_then(|v| v.as_bool())
            .unwrap_or(!minimized);

        if pid == 0 || wid == 0 || title.is_empty() {
            continue;
        }
        // 跳过 ReadX 自身窗口以免循环捕获
        if app_name.to_ascii_lowercase().contains("readx") {
            continue;
        }

        let research_category = classify_research_window(&app_name, &title);
        let item = json!({
            "pid": pid,
            "windowId": wid,
            "appName": app_name,
            "title": title,
            "minimized": minimized,
            "isOnScreen": is_on_screen,
            "bounds": w.get("bounds").cloned().unwrap_or(Value::Null),
            "researchCategory": research_category,
            "isResearchRelevant": research_category.is_some(),
        });
        if research_category.is_some() {
            research_windows.push(item.clone());
        }
        windows.push(item);
    }

    Ok(json!({
        "ok": true,
        "totalCount": windows.len(),
        "researchCount": research_windows.len(),
        "researchWindows": research_windows,
        "windows": windows,
    }))
}

pub fn captures_dir(data_root: &Path) -> PathBuf {
    data_root.join("cua-captures")
}

/// 清理超过 40 张的历史捕获截图，控制磁盘占用
fn prune_old_captures(dir: &Path) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(PathBuf, std::time::SystemTime)> = rd
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            if p.extension().and_then(|s| s.to_str()) != Some("png") {
                return None;
            }
            let mtime = e.metadata().ok()?.modified().ok()?;
            Some((p, mtime))
        })
        .collect();
    if files.len() <= 40 {
        return;
    }
    files.sort_by_key(|(_, t)| *t);
    for (old, _) in files.iter().take(files.len().saturating_sub(40)) {
        let _ = std::fs::remove_file(old);
    }
}

/// 科研桌面上下文一键捕获（灵枢 & ReadX Lab 科研工作流核心入口）：
/// - 若未指定 pid/windowId，自动挑选当前最相关的科研窗口（实验监控 > 文献/审稿网页 > 论文写作 > IDE > 终端 > 浏览器）；
/// - 通过 `cua-driver` 无焦点读取 UIA 控件树文本与元素编号，并可选保存高清截图；
/// - 返回结构化上下文 + 推荐后续动作，直接喂给灵枢/课题群分析或继续后台操控。
pub fn capture_research_context(
    data_root: &Path,
    pid: Option<u64>,
    window_id: Option<u64>,
    query: Option<&str>,
    include_screenshot: bool,
    max_elements: Option<u64>,
) -> Result<Value, String> {
    let listed = list_desktop_windows_annotated(data_root)?;
    let all_windows = listed
        .get("windows")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let target = if let (Some(p), Some(w)) = (pid, window_id) {
        all_windows
            .iter()
            .find(|item| {
                item.get("pid").and_then(|v| v.as_u64()) == Some(p)
                    && item.get("windowId").and_then(|v| v.as_u64()) == Some(w)
            })
            .cloned()
            .unwrap_or_else(|| json!({ "pid": p, "windowId": w, "appName": "", "title": "" }))
    } else if let Some(p) = pid {
        all_windows
            .iter()
            .find(|item| item.get("pid").and_then(|v| v.as_u64()) == Some(p))
            .cloned()
            .ok_or_else(|| format!("未找到 pid={p} 对应的桌面窗口"))?
    } else {
        // 自动优先选择在屏的科研窗口，再退回任意科研窗口，再退回首个在屏窗口
        let research = listed
            .get("researchWindows")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let priority = |cat: &str| match cat {
            "experiment" => 0,
            "paper" => 1,
            "writing" => 2,
            "ide" => 3,
            "terminal" => 4,
            "browser" => 5,
            _ => 6,
        };
        let mut ranked = research;
        ranked.sort_by_key(|item| {
            let on_screen = item
                .get("isOnScreen")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let cat = item
                .get("researchCategory")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            (!on_screen, priority(cat))
        });
        ranked
            .into_iter()
            .next()
            .or_else(|| {
                all_windows
                    .iter()
                    .find(|w| w.get("isOnScreen").and_then(|v| v.as_bool()).unwrap_or(false))
                    .cloned()
            })
            .or_else(|| all_windows.into_iter().next())
            .ok_or_else(|| "当前桌面没有可捕获的外部窗口".to_string())?
    };

    let target_pid = target.get("pid").and_then(|v| v.as_u64()).unwrap_or(0);
    let target_wid = target.get("windowId").and_then(|v| v.as_u64()).unwrap_or(0);
    if target_pid == 0 || target_wid == 0 {
        return Err("目标窗口缺少有效的 pid 或 windowId".into());
    }

    let mut req = json!({
        "pid": target_pid,
        "window_id": target_wid,
        "include_accessibility_tree": true,
        "include_screenshot": include_screenshot,
        "max_elements": max_elements.unwrap_or(220).clamp(20, 1500),
    });
    if let Some(q) = query.map(str::trim).filter(|s| !s.is_empty()) {
        req["query"] = json!(q);
    }
    if include_screenshot {
        req["max_image_dimension"] = json!(1440);
    }

    let cap_dir = captures_dir(data_root);
    let _ = std::fs::create_dir_all(&cap_dir);
    let cap_name = format!(
        "cua-{}-{}.png",
        chrono::Utc::now().timestamp_millis(),
        target_wid
    );
    let cap_path = cap_dir.join(&cap_name);
    let shot_arg = if include_screenshot {
        Some(cap_path.as_path())
    } else {
        None
    };

    let state_val = call_cua_tool(data_root, "get_window_state", &req, shot_arg)?;
    let has_shot = include_screenshot && cap_path.is_file();
    if has_shot {
        prune_old_captures(&cap_dir);
    }

    // 提取紧凑的无障碍树摘要（避免单次工具返回塞爆上下文）
    let tree_text = extract_tree_excerpt(&state_val, 14_000);
    let snapshot_id = state_val
        .get("snapshot_id")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let capture_id = state_val
        .get("capture_id")
        .and_then(|v| v.as_str())
        .map(str::to_string);

    let app_name = target
        .get("appName")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let title = target
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let category = target
        .get("researchCategory")
        .and_then(|v| v.as_str())
        .map(str::to_string);

    Ok(json!({
        "ok": true,
        "engine": "cua-driver",
        "window": {
            "pid": target_pid,
            "windowId": target_wid,
            "appName": app_name,
            "title": title,
            "researchCategory": category,
        },
        "snapshotId": snapshot_id,
        "captureId": capture_id,
        "screenshotUrl": if has_shot { Some(format!("/v1/cua/captures/{cap_name}")) } else { None },
        "screenshotPath": if has_shot { Some(cap_path.to_string_lossy().to_string()) } else { None },
        "treeExcerpt": tree_text,
        "tip": "如需在后台无焦点点击或输入，请使用 treeExcerpt 中 [N] 对应的 `<snapshotId>:N` 作为 `element_token` 调用 cua_driver(action='act', tool='click'|'type_text'|'set_value'|'run_steps')。"
    }))
}

fn extract_tree_excerpt(state_val: &Value, max_chars: usize) -> String {
    let raw = state_val
        .get("accessibility_tree")
        .and_then(|v| v.as_str())
        .or_else(|| state_val.get("tree").and_then(|v| v.as_str()))
        .or_else(|| state_val.get("markdown").and_then(|v| v.as_str()))
        .map(str::to_string)
        .unwrap_or_else(|| {
            // 剔除内嵌 base64 图片字段后再序列化，防止几十 KB base64 撑爆上下文
            let mut cleaned = state_val.clone();
            if let Some(obj) = cleaned.as_object_mut() {
                obj.remove("screenshot");
                obj.remove("screenshot_base64");
                obj.remove("image");
                obj.remove("images");
            }
            serde_json::to_string_pretty(&cleaned).unwrap_or_default()
        });
    if raw.chars().count() <= max_chars {
        raw
    } else {
        let mut s: String = raw.chars().take(max_chars).collect();
        s.push_str("\n…[已截断，可传 query 参数精准筛选控件]");
        s
    }
}

fn cua_install_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn parse_sha256_hex(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let candidate = trimmed
        .strip_prefix("sha256:")
        .or_else(|| trimmed.strip_prefix("SHA256:"))
        .unwrap_or(trimmed)
        .split_whitespace()
        .next()
        .unwrap_or("");
    if candidate.len() == 64 && candidate.chars().all(|c| c.is_ascii_hexdigit()) {
        Some(candidate.to_ascii_lowercase())
    } else {
        None
    }
}

/// 一键从 GitHub `trycua/cua` 最新 `cua-driver-rs-v*` Release 下载安装 `cua-driver` 预编译二进制（带并发互斥锁、SHA-256 摘要校验与原子替换）
pub async fn install_cua_driver_from_github(data_root: &Path) -> Result<Value, String> {
    let _install_guard = cua_install_lock().lock().await;
    let ua = format!("ReadX-Cua-Installer/{}", crate::state::APP_VERSION);
    let client = safe_redirect_http_client(60, &ua);

    let rels: Vec<Value> = client
        .get(CUA_RELEASES_API)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .header("User-Agent", &ua)
        .send()
        .await
        .map_err(|e| format!("查询 GitHub trycua/cua Release 失败: {e}"))?
        .error_for_status()
        .map_err(|e| format!("GitHub Release 接口返回异常: {e}"))?
        .json()
        .await
        .map_err(|e| format!("解析 Release 列表失败: {e}"))?;

    let target_os = match std::env::consts::OS {
        "windows" => "windows",
        "macos" => "darwin",
        "linux" => "linux",
        other => return Err(format!("暂不支持的操作系统: {other}")),
    };
    let target_arch = match std::env::consts::ARCH {
        "x86_64" => "x86_64",
        "aarch64" => "arm64",
        other => return Err(format!("暂不支持的 CPU 架构: {other}")),
    };
    let ext = if target_os == "windows" { ".zip" } else { ".tar.gz" };

    // 优先匹配稳定版 `cua-driver-rs-v*`，找不到再回退 nightly
    let mut picked: Option<(String, String, String, Option<String>, Option<String>)> = None;
    for prefer_stable in [true, false] {
        for rel in &rels {
            let tag = rel.get("tag_name").and_then(|v| v.as_str()).unwrap_or("");
            let is_driver = if prefer_stable {
                tag.starts_with("cua-driver-rs-v")
            } else {
                tag.contains("cua-driver-rs-v")
            };
            if !is_driver {
                continue;
            }
            let Some(assets) = rel.get("assets").and_then(|v| v.as_array()) else {
                continue;
            };
            let suffix = format!("-{target_os}-{target_arch}{ext}");
            if let Some(asset) = assets.iter().find(|a| {
                let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
                name.starts_with("cua-driver-rs-")
                    && name.ends_with(&suffix)
                    && !name.contains("-cli")
                    && !name.contains("-binary")
            }) {
                let name = asset["name"].as_str().unwrap_or("").to_string();
                let url = asset["browser_download_url"].as_str().unwrap_or("").to_string();
                let inline_digest = asset
                    .get("digest")
                    .and_then(|v| v.as_str())
                    .and_then(parse_sha256_hex);
                let checksum_url = assets
                    .iter()
                    .find_map(|a| {
                        let an = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
                        if an == format!("{name}.sha256")
                            || an.eq_ignore_ascii_case("sha256sums.txt")
                            || an.eq_ignore_ascii_case("checksums.txt")
                        {
                            a.get("browser_download_url")
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.is_empty())
                                .map(str::to_string)
                        } else {
                            None
                        }
                    });
                if !url.is_empty() {
                    picked = Some((tag.to_string(), name, url, inline_digest, checksum_url));
                    break;
                }
            }
        }
        if picked.is_some() {
            break;
        }
    }

    let (tag, asset_name, download_url, mut expected_sha256, checksum_url) = picked.ok_or_else(
        || format!("未在 trycua/cua Release 找到适配 {target_os}-{target_arch} 的 cua-driver 压缩包"),
    )?;

    crate::http_client::is_safe_public_url(&download_url)
        .map_err(|e| format!("拒绝不安全的下载地址: {e}"))?;

    if expected_sha256.is_none() {
        if let Some(ref cs_url) = checksum_url {
            if crate::http_client::is_safe_public_url(cs_url).is_ok() {
                if let Ok(cs_resp) = client
                    .get(cs_url)
                    .header("User-Agent", &ua)
                    .send()
                    .await
                {
                    if cs_resp.status().is_success() {
                        if let Ok(cs_text) = cs_resp.text().await {
                            for line in cs_text.lines().take(200) {
                                if line.contains(&asset_name) || cs_url.ends_with(".sha256") {
                                    if let Some(hex_digest) = parse_sha256_hex(line) {
                                        expected_sha256 = Some(hex_digest);
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let expected_sha256 = expected_sha256.ok_or_else(|| {
        format!("GitHub Release 资产 `{asset_name}` 缺少 SHA-256 摘要，出于供应链安全已拒绝安装")
    })?;

    let mut resp = client
        .get(&download_url)
        .header("User-Agent", &ua)
        .send()
        .await
        .map_err(|e| format!("下载 {asset_name} 失败: {e}"))?
        .error_for_status()
        .map_err(|e| format!("下载 {asset_name} HTTP 异常: {e}"))?;

    let mut bytes: Vec<u8> = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("读取下载流失败: {e}"))?
    {
        if bytes.len() + chunk.len() > CUA_DOWNLOAD_MAX_BYTES {
            return Err("下载包超过安全体积上限 (96 MB)".into());
        }
        bytes.extend_from_slice(&chunk);
    }

    use sha2::{Digest, Sha256};
    let actual_sha256 = hex::encode(Sha256::digest(&bytes));
    if !crate::auth::constant_time_eq(actual_sha256.as_bytes(), expected_sha256.as_bytes()) {
        return Err(format!(
            "安装包 SHA-256 校验不匹配（期望 {expected_sha256}，实际 {actual_sha256}），已拒绝安装"
        ));
    }

    let dest_dir = data_root.join("runtime").join("cua-driver");
    std::fs::create_dir_all(&dest_dir).map_err(|e| format!("创建安装目录失败: {e}"))?;
    let dest_bin = dest_dir.join(binary_filename());
    let staging_dir = dest_dir.join(format!(".staging-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&staging_dir).map_err(|e| format!("创建临时解压目录失败: {e}"))?;

    let staged_bin = staging_dir.join(binary_filename());
    let extract_res: Result<(), String> = (|| {
        #[cfg(target_os = "windows")]
        {
            let cursor = std::io::Cursor::new(&bytes);
            let mut archive =
                zip::ZipArchive::new(cursor).map_err(|e| format!("解压 ZIP 失败: {e}"))?;
            let mut found = false;
            for i in 0..archive.len() {
                let entry = archive
                    .by_index(i)
                    .map_err(|e| format!("读取 ZIP 条目失败: {e}"))?;
                let entry_name = entry.name().replace('\\', "/");
                if entry_name.ends_with("/cua-driver.exe") || entry_name == "cua-driver.exe" {
                    let mut out_file = std::fs::File::create(&staged_bin)
                        .map_err(|e| format!("写入临时 cua-driver.exe 失败: {e}"))?;
                    use std::io::Read as _;
                    let mut limited = entry.take((CUA_DOWNLOAD_MAX_BYTES as u64).saturating_add(1));
                    let copied = std::io::copy(&mut limited, &mut out_file)
                        .map_err(|e| format!("解压写入 cua-driver.exe 失败: {e}"))?;
                    if copied > CUA_DOWNLOAD_MAX_BYTES as u64 {
                        return Err("解压二进制体积超出安全上限".into());
                    }
                    found = true;
                    break;
                }
            }
            if !found {
                return Err("压缩包内未找到 cua-driver.exe".into());
            }
        }

        #[cfg(not(target_os = "windows"))]
        {
            let tmp_tar = staging_dir.join("cua-driver-download.tar.gz");
            std::fs::write(&tmp_tar, &bytes).map_err(|e| format!("写入临时压缩包失败: {e}"))?;
            let status = Command::new("tar")
                .args(["--no-same-owner", "-xzf"])
                .arg(&tmp_tar)
                .arg("-C")
                .arg(&staging_dir)
                .status()
                .map_err(|e| format!("执行 tar 解压失败: {e}"))?;
            let _ = std::fs::remove_file(&tmp_tar);
            if !status.success() {
                return Err("tar 解压 cua-driver 压缩包失败".into());
            }
            if !staged_bin.is_file() {
                if let Ok(rd) = std::fs::read_dir(&staging_dir) {
                    for ent in rd.flatten() {
                        let p = ent.path();
                        let meta_ok = std::fs::symlink_metadata(&p)
                            .map(|m| m.is_dir() && !m.file_type().is_symlink())
                            .unwrap_or(false);
                        if !meta_ok {
                            continue;
                        }
                        let sub = p.join("cua-driver");
                        let sub_is_reg = std::fs::symlink_metadata(&sub)
                            .map(|m| m.is_file() && !m.file_type().is_symlink())
                            .unwrap_or(false);
                        if sub_is_reg {
                            std::fs::copy(&sub, &staged_bin)
                                .map_err(|e| format!("整理 cua-driver 二进制失败: {e}"))?;
                            break;
                        }
                    }
                }
            }
            if !staged_bin.is_file() {
                return Err("压缩包内未找到 cua-driver 可执行文件".into());
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Ok(meta) = std::fs::metadata(&staged_bin) {
                    let mut perms = meta.permissions();
                    perms.set_mode(0o755);
                    let _ = std::fs::set_permissions(&staged_bin, perms);
                }
            }
        }
        Ok(())
    })();

    if let Err(err) = extract_res {
        let _ = std::fs::remove_dir_all(&staging_dir);
        return Err(err);
    }

    // 先停掉旧进程，避免 Windows 覆盖占用，再原子替换至目标位置
    let _ = stop_embedded_daemon();
    if std::fs::rename(&staged_bin, &dest_bin).is_err() {
        if let Err(e) = std::fs::copy(&staged_bin, &dest_bin) {
            let _ = std::fs::remove_dir_all(&staging_dir);
            return Err(format!("安装覆盖 cua-driver 失败: {e}"));
        }
    }
    let _ = std::fs::remove_dir_all(&staging_dir);

    let version = probe_version(&dest_bin);
    Ok(json!({
        "ok": true,
        "tag": tag,
        "asset": asset_name,
        "sha256": actual_sha256,
        "binaryPath": dest_bin.to_string_lossy(),
        "version": version,
        "message": format!("已通过 SHA-256 校验并安装 {}", version.as_deref().unwrap_or("cua-driver")),
    }))
}

/// 统一 Agent 工具执行入口（供灵枢 `butler` 与 ReadX Lab 智能体调用 `cua_driver`）
pub fn execute_cua_agent_tool(state: &AppState, args: &Value) -> (bool, String) {
    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("status")
        .trim()
        .to_ascii_lowercase();

    let data_root = &state.cfg.data_root;

    let res: Result<Value, String> = match action.as_str() {
        "status" => Ok(get_status(data_root)),
        "doctor" => Ok(run_doctor(data_root)),
        "stop" | "stop_daemon" => Ok(stop_embedded_daemon()),
        "install" => {
            let root = data_root.clone();
            block_on_safe(async move { install_cua_driver_from_github(&root).await })
        }
        "list_apps" | "apps" => call_cua_tool(data_root, "list_apps", &json!({}), None),
        "list_windows" | "windows" | "list_research_windows" => {
            list_desktop_windows_annotated(data_root)
        }
        "research_capture" | "capture_research" => {
            let pid = args.get("pid").and_then(|v| v.as_u64());
            let wid = args
                .get("windowId")
                .or_else(|| args.get("window_id"))
                .and_then(|v| v.as_u64());
            let query = args.get("query").and_then(|v| v.as_str());
            let include_screenshot = args
                .get("includeScreenshot")
                .or_else(|| args.get("include_screenshot"))
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let max_elements = args
                .get("maxElements")
                .or_else(|| args.get("max_elements"))
                .and_then(|v| v.as_u64());
            capture_research_context(data_root, pid, wid, query, include_screenshot, max_elements)
        }
        "inspect_window" | "get_window_state" => {
            let pid = args.get("pid").and_then(|v| v.as_u64());
            let wid = args
                .get("windowId")
                .or_else(|| args.get("window_id"))
                .and_then(|v| v.as_u64());
            let query = args.get("query").and_then(|v| v.as_str());
            let include_screenshot = args
                .get("includeScreenshot")
                .or_else(|| args.get("include_screenshot"))
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let max_elements = args
                .get("maxElements")
                .or_else(|| args.get("max_elements"))
                .and_then(|v| v.as_u64());
            capture_research_context(data_root, pid, wid, query, include_screenshot, max_elements)
        }
        "inspect_desktop" | "get_desktop_state" => {
            let cap_dir = captures_dir(data_root);
            let _ = std::fs::create_dir_all(&cap_dir);
            let cap_name = format!("cua-desktop-{}.png", chrono::Utc::now().timestamp_millis());
            let cap_path = cap_dir.join(&cap_name);
            let params = json!({
                "max_image_dimension": args.get("maxImageDimension").and_then(|v| v.as_u64()).unwrap_or(1440)
            });
            call_cua_tool(data_root, "get_desktop_state", &params, Some(&cap_path)).map(|v| {
                let has_shot = cap_path.is_file();
                if has_shot {
                    prune_old_captures(&cap_dir);
                }
                json!({
                    "ok": true,
                    "screenshotUrl": if has_shot { Some(format!("/v1/cua/captures/{cap_name}")) } else { None },
                    "screenshotPath": if has_shot { Some(cap_path.to_string_lossy().to_string()) } else { None },
                    "state": extract_tree_excerpt(&v, 8_000),
                })
            })
        }
        "act" | "call" => {
            let tool = args
                .get("tool")
                .or_else(|| args.get("toolName"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if tool.is_empty() {
                Err("action='act' 时必须提供 `tool`（例如 click / type_text / set_value / press_key / scroll / launch_app / run_steps / browser_prepare / get_browser_state / browser_cdp / verify_state / clipboard_read / clipboard_write）".into())
            } else if DESTRUCTIVE_CUA_TOOLS.contains(&tool)
                && !args.get("confirm").and_then(|v| v.as_bool()).unwrap_or(false)
            {
                Err(format!(
                    "高危操作 `{tool}` 需先向用户说明影响并获得明确同意，再传 confirm: true。"
                ))
            } else {
                let params = args
                    .get("params")
                    .or_else(|| args.get("arguments"))
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                call_cua_tool(data_root, tool, &params, None)
            }
        }
        other => {
            // 兼容直接把 Cua 工具名写在 action 里（如 action="click" / action="launch_app"）
            if ALLOWED_CUA_TOOLS.contains(&other) {
                if DESTRUCTIVE_CUA_TOOLS.contains(&other)
                    && !args.get("confirm").and_then(|v| v.as_bool()).unwrap_or(false)
                {
                    Err(format!(
                        "高危操作 `{other}` 需先向用户确认，再传 confirm: true。"
                    ))
                } else {
                    let params = args
                        .get("params")
                        .or_else(|| args.get("arguments"))
                        .cloned()
                        .unwrap_or_else(|| json!({}));
                    call_cua_tool(data_root, other, &params, None)
                }
            } else {
                Err(format!(
                    "未知的 cua_driver action: `{other}`。支持 status / doctor / install / stop / list_apps / list_windows / research_capture / inspect_window / inspect_desktop / act。"
                ))
            }
        }
    };

    match res {
        Ok(val) => (
            true,
            serde_json::to_string_pretty(&val).unwrap_or_else(|_| "{}".into()),
        ),
        Err(err) => (false, err),
    }
}

fn block_on_safe<F, T>(fut: F) -> Result<T, String>
where
    F: std::future::Future<Output = Result<T, String>> + Send + 'static,
    T: Send + 'static,
{
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        match handle.runtime_flavor() {
            tokio::runtime::RuntimeFlavor::MultiThread => {
                tokio::task::block_in_place(|| handle.block_on(fut))
            }
            _ => std::thread::spawn(move || {
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .map_err(|e| format!("创建异步运行时失败: {e}"))?;
                rt.block_on(fut)
            })
            .join()
            .map_err(|_| "Cua 异步执行线程异常退出".to_string())?,
        }
    } else {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| format!("创建异步运行时失败: {e}"))?;
        rt.block_on(fut)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cua_json_with_leading_telemetry_banner() {
        let raw = "Cua Driver sends content-free product telemetry by default.\n{\"ok\":true,\"windows\":[]}";
        let v = parse_cua_json_stdout(raw).expect("should strip banner");
        assert_eq!(v["ok"], json!(true));
    }

    #[test]
    fn classifies_research_windows_and_excludes_readx() {
        assert_eq!(
            classify_research_window("chrome.exe", "OpenReview - NeurIPS 2026 Submission"),
            Some("paper")
        );
        assert_eq!(
            classify_research_window("msedge.exe", "Weights & Biases - cbct-ablation"),
            Some("experiment")
        );
        assert_eq!(
            classify_research_window("Zotero.exe", "Zotero"),
            Some("paper")
        );
        assert_eq!(
            classify_research_window("Code.exe", "train.py - Visual Studio Code"),
            Some("ide")
        );
        assert_eq!(
            classify_research_window("ReadX.exe", "ReadX"),
            None
        );
    }

    #[test]
    fn blocks_unconfirmed_destructive_cua_tool() {
        let dir = std::env::temp_dir().join(format!("readx-cua-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = crate::state::ServerConfig {
            host: crate::state::LOOPBACK_IPV4.into(),
            port: 0,
            data_root: dir.clone(),
            static_dir: None,
            token: "test".into(),
        };
        let state = crate::state::AppState::open(cfg).unwrap();
        let (ok, msg) = execute_cua_agent_tool(
            &state,
            &json!({ "action": "act", "tool": "kill_app", "params": { "pid": 99999 } }),
        );
        assert!(!ok);
        assert!(msg.contains("confirm: true"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
