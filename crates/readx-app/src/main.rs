#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bridges;
mod macos_native;
mod updater;
mod win32_native;

use anyhow::{Context, Result};
use bridges::build_window_init_script;
use readx_server::state::ServerConfig;
use readx_server::{generate_bearer_token, resolve_data_root, resolve_static_dir, start_server};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::Ordering;
use std::sync::mpsc;
use tao::dpi::{LogicalPosition, LogicalSize, PhysicalPosition, PhysicalSize};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::window::{Icon, ResizeDirection, Window, WindowBuilder};
use win32_native::{
    apply_window_appearance, capture_screen_png_base64, enumerate_monitors, get_cursor_pos,
    read_clipboard_text, register_capture_protocol, register_document_associations,
    set_click_through, show_window_no_activate, start_hooks_into_proxy, start_tray_into_proxy,
    DisplayRect, GlobalHookEvent, TrayAction, LAUNCHER_ENABLED, LAUNCHER_VISIBLE, PET_ENABLED,
};
use wry::{WebContext, WebView, WebViewBuilder};

const APP_ICON_PNG: &[u8] = include_bytes!("../../../web/apps/web/public/icon-256.png");
const DEFAULT_STABLE_PORT: u16 = 18765;
const PET_BASE_W: f64 = 192.0;
const PET_BASE_H: f64 = 208.0;

#[derive(Debug)]
enum UserEvent {
    EvalMain(String),
    IpcMessage {
        role: String,
        body: String,
    },
    Hook(GlobalHookEvent),
    PersonalNotification(Value),
    WakeMain(Value),
    HideIslandAlert(u64),
    ClipboardResearchLink(Value),
    SnipCaptured(String),
    QuitApp,
}

fn try_wake_existing_instance(instance_path: &Path, open_paths: &[String]) -> bool {
    let Ok(raw) = std::fs::read_to_string(instance_path) else {
        return false;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    let Some(port) = val.get("port").and_then(|v| v.as_u64()).map(|p| p as u16) else {
        return false;
    };
    let token = val.get("token").and_then(|v| v.as_str()).unwrap_or("");
    if port == 0 || token.is_empty() {
        return false;
    }
    let addr = std::net::SocketAddr::from((std::net::Ipv4Addr::LOCALHOST, port));
    let Ok(mut stream) = std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(600)) else {
        return false;
    };
    let rw_timeout = if open_paths.is_empty() { 800 } else { 3500 };
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_millis(rw_timeout)));
    let _ = stream.set_write_timeout(Some(std::time::Duration::from_millis(rw_timeout)));
    let body = if open_paths.is_empty() {
        String::from("{}")
    } else {
        json!({ "openPaths": open_paths }).to_string()
    };
    let req = format!(
        "POST /v1/desktop/wake HTTP/1.1\r\nHost: localhost:{port}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut resp = String::new();
    let _ = stream.read_to_string(&mut resp);
    resp.starts_with("HTTP/1.1 200") || resp.starts_with("HTTP/1.0 200")
}

fn send_native_os_notification(title: &str, body: &str) {
    let clean_title: String = title
        .chars()
        .filter(|c| !c.is_control())
        .take(80)
        .collect();
    let clean_body: String = body
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(200)
        .collect();
    if clean_title.is_empty() && clean_body.is_empty() {
        return;
    }

    std::thread::spawn(move || {
        #[cfg(target_os = "macos")]
        {
            let _ = Command::new("osascript")
                .arg("-e")
                .arg("on run argv")
                .arg("-e")
                .arg("display notification (item 2 of argv) with title (item 1 of argv) sound name \"Glass\"")
                .arg("-e")
                .arg("end run")
                .arg("--")
                .arg(&clean_title)
                .arg(&clean_body)
                .output();
        }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            let ps_script = r#"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$n = New-Object System.Windows.Forms.NotifyIcon
$n.Icon = [System.Drawing.SystemIcons]::Information
$n.BalloonTipTitle = $env:READX_NOTIF_TITLE
$n.BalloonTipText = $env:READX_NOTIF_BODY
$n.Visible = $true
$n.ShowBalloonTip(6000)
Start-Sleep -Milliseconds 6500
$n.Dispose()
"#;
            let _ = Command::new("powershell.exe")
                .creation_flags(CREATE_NO_WINDOW)
                .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps_script])
                .env("READX_NOTIF_TITLE", &clean_title)
                .env("READX_NOTIF_BODY", &clean_body)
                .output();
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            let _ = Command::new("notify-send")
                .arg(&clean_title)
                .arg(&clean_body)
                .output();
        }
    });
}

struct CliArgs {
    data_root: Option<PathBuf>,
    static_dir: Option<PathBuf>,
    port: Option<u16>,
    token: Option<String>,
    server_only: bool,
    devtools: bool,
    open_paths: Vec<String>,
}

fn parse_cli_args() -> CliArgs {
    let mut args = CliArgs {
        data_root: None,
        static_dir: None,
        port: None,
        token: None,
        server_only: false,
        devtools: cfg!(debug_assertions),
        open_paths: Vec::new(),
    };
    let raw: Vec<String> = std::env::args().skip(1).collect();
    let mut i = 0;
    while i < raw.len() {
        match raw[i].as_str() {
            "--data-root" if i + 1 < raw.len() => {
                args.data_root = Some(PathBuf::from(&raw[i + 1]));
                i += 2;
            }
            "--static" if i + 1 < raw.len() => {
                args.static_dir = Some(PathBuf::from(&raw[i + 1]));
                i += 2;
            }
            "--port" if i + 1 < raw.len() => {
                args.port = raw[i + 1].parse::<u16>().ok();
                i += 2;
            }
            "--token" if i + 1 < raw.len() => {
                args.token = Some(raw[i + 1].clone());
                i += 2;
            }
            "--server-only" => {
                args.server_only = true;
                i += 1;
            }
            "--devtools" => {
                args.devtools = true;
                i += 1;
            }
            other => {
                let trimmed = other.trim();
                // 忽略 macOS Finder 启动时可能传入的 -psn_* 参数，仅收集文件与 URI
                if !trimmed.is_empty()
                    && !trimmed.starts_with('-')
                    && !trimmed.starts_with("readx-capture:")
                {
                    args.open_paths.push(String::from(trimmed));
                }
                i += 1;
            }
        }
    }
    args
}

fn load_window_icon() -> Option<Icon> {
    let img = image::load_from_memory(APP_ICON_PNG).ok()?.into_rgba8();
    let (w, h) = img.dimensions();
    Icon::from_rgba(img.into_raw(), w, h).ok()
}

fn open_external_url(url: &str) {
    let trimmed = url.trim();
    if !(trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.starts_with("mailto:"))
        || trimmed.chars().any(|c| c.is_control())
    {
        return;
    }
    #[cfg(target_os = "windows")]
    {
        use windows::core::PCWSTR;
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
        let op: Vec<u16> = "open\0".encode_utf16().collect();
        let target: Vec<u16> = trimmed.encode_utf16().chain(std::iter::once(0)).collect();
        unsafe {
            ShellExecuteW(
                None,
                PCWSTR(op.as_ptr()),
                PCWSTR(target.as_ptr()),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            );
        }
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(trimmed).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(trimmed).spawn();
    }
}

fn app_local_dir(data_root: &Path) -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .map(|d| PathBuf::from(d).join("ReadX-Rust"))
        .unwrap_or_else(|| data_root.join("app").join("data").join("readx-rust"))
}

fn default_pet_settings() -> Value {
    json!({
        "enabled": false,
        "skin": "kuro",
        "clickThrough": false,
        "scale": 1.0,
        "opacity": 1.0,
        "accessory": "bowtie",
        "soundEnabled": true,
        "showKeymap": true,
        "waterReminderMin": 0,
        "x": null,
        "y": null,
        "peekEdge": "none",
    })
}

fn load_json_file(path: &Path, fallback: Value) -> Value {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(fallback)
}

fn save_json_file(path: &Path, val: &Value) {
    if let Some(p) = path.parent() {
        let _ = std::fs::create_dir_all(p);
    }
    let _ = std::fs::write(path, serde_json::to_string_pretty(val).unwrap_or_default());
}

fn emit_js(channel: &str, payload: &Value) -> String {
    let ch = serde_json::to_string(channel).unwrap_or_else(|_| "\"\"".into());
    let pl = serde_json::to_string(payload).unwrap_or_else(|_| "null".into());
    format!("window.__READX_RUST_EMIT__ && window.__READX_RUST_EMIT__({ch}, {pl});")
}

fn resolve_js(id: &str, val: &Value) -> String {
    let id_js = serde_json::to_string(id).unwrap_or_else(|_| "\"\"".into());
    let val_js = serde_json::to_string(val).unwrap_or_else(|_| "null".into());
    format!("window.__READX_RUST_IPC_RESOLVE__ && window.__READX_RUST_IPC_RESOLVE__({id_js}, {val_js});")
}

fn nearest_monitor(px: i32, py: i32, rects: &[DisplayRect]) -> DisplayRect {
    rects
        .iter()
        .copied()
        .min_by_key(|r| {
            let nx = px.clamp(r.x, r.x + r.width);
            let ny = py.clamp(r.y, r.y + r.height);
            let dx = (px - nx) as i64;
            let dy = (py - ny) as i64;
            dx * dx + dy * dy
        })
        .unwrap_or(DisplayRect { x: 0, y: 0, width: 1920, height: 1040 })
}

fn pet_dims(settings: &Value) -> (i32, i32) {
    let scale = settings.get("scale").and_then(|v| v.as_f64()).unwrap_or(1.0).clamp(0.55, 1.4);
    ((PET_BASE_W * scale).round() as i32, (PET_BASE_H * scale).round() as i32)
}

fn clamp_pet_pos(x: i32, y: i32, w: i32, h: i32) -> (i32, i32, &'static str) {
    let rects = enumerate_monitors();
    let (cx, cy) = get_cursor_pos();
    let area = nearest_monitor(cx, cy, &rects);
    let side_margin = (w as f64 * 0.24).round() as i32;
    let min_x = area.x - side_margin;
    let max_x = (area.x + area.width - w + side_margin).max(min_x);
    let min_y = area.y - (h as f64 * 0.14).round() as i32;
    let max_y = (area.y + area.height - (h as f64 * 0.56).round() as i32).max(min_y);
    let nx = x.clamp(min_x, max_x);
    let ny = y.clamp(min_y, max_y);
    let peek = if nx <= area.x - (w as f64 * 0.12).round() as i32 {
        "left"
    } else if nx + w >= area.x + area.width + (w as f64 * 0.12).round() as i32 {
        "right"
    } else {
        "none"
    };
    (nx, ny, peek)
}

fn get_hwnd(win: &Window) -> isize {
    #[cfg(windows)]
    {
        use tao::platform::windows::WindowExtWindows;
        win.hwnd()
    }
    #[cfg(not(windows))]
    {
        let _ = win;
        0
    }
}

fn sqlite_online_copy(src_path: &Path, dst_path: &Path) -> Result<()> {
    if let Some(parent) = dst_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let src = rusqlite::Connection::open_with_flags(
        src_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?;
    src.execute_batch("PRAGMA busy_timeout = 5000;")?;
    let mut dst = rusqlite::Connection::open(dst_path)?;
    dst.execute_batch("PRAGMA busy_timeout = 5000;")?;
    let backup = rusqlite::backup::Backup::new(&src, &mut dst)?;
    backup.run_to_completion(128, std::time::Duration::from_millis(10), None)?;
    drop(backup);
    let _ = dst.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    Ok(())
}

fn create_full_backup_zip(data_root: &Path, dest: &Path, browser_state: &str) -> Result<()> {
    let file = std::fs::File::create(dest)?;
    let mut zw = zip::ZipWriter::new(file);
    let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let db = data_root.join("app").join("data").join("v2").join("reader.db");
    if db.is_file() {
        let snap = std::env::temp_dir().join(format!("readx-backup-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&snap);
        sqlite_online_copy(&db, &snap)?;
        let bytes = std::fs::read(&snap);
        let _ = std::fs::remove_file(&snap);
        zw.start_file("reader.db", opts)?;
        zw.write_all(&bytes?)?;
    }
    let cfg = data_root.join("app").join("config.json");
    if cfg.is_file() {
        zw.start_file("config.json", opts)?;
        zw.write_all(&std::fs::read(&cfg)?)?;
    }
    zw.start_file("browser-state.json", opts)?;
    zw.write_all(browser_state.as_bytes())?;
    zw.finish()?;
    Ok(())
}

fn restore_full_backup_zip(data_root: &Path, src: &Path, pending_state_file: &Path) -> Result<()> {
    let file = std::fs::File::open(src)?;
    let mut ar = zip::ZipArchive::new(file)?;
    if let Ok(mut e) = ar.by_name("browser-state.json") {
        let mut s = String::new();
        e.read_to_string(&mut s)?;
        if !s.is_empty() {
            if let Some(p) = pending_state_file.parent() {
                std::fs::create_dir_all(p)?;
            }
            std::fs::write(pending_state_file, s)?;
        }
    }
    if let Ok(mut e) = ar.by_name("config.json") {
        let mut buf = Vec::new();
        e.read_to_end(&mut buf)?;
        let cfg = data_root.join("app").join("config.json");
        if let Some(p) = cfg.parent() {
            std::fs::create_dir_all(p)?;
        }
        std::fs::write(&cfg, &buf)?;
    }
    if let Ok(mut e) = ar.by_name("reader.db") {
        let mut buf = Vec::new();
        e.read_to_end(&mut buf)?;
        if buf.len() < 16 || &buf[..16] != b"SQLite format 3\0" {
            anyhow::bail!("备份中的 reader.db 不是有效的 SQLite 数据库");
        }
        let db = data_root.join("app").join("data").join("v2").join("reader.db");
        let stage = std::env::temp_dir().join(format!("readx-restore-{}.db", std::process::id()));
        std::fs::write(&stage, &buf)?;
        if db.is_file() {
            let bak = db.with_extension("db.pre-restore.bak");
            let _ = sqlite_online_copy(&db, &bak);
        }
        let res = sqlite_online_copy(&stage, &db);
        let _ = std::fs::remove_file(&stage);
        res?;
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn dpapi_protect(plain: &[u8]) -> Result<Vec<u8>> {
    use windows::Win32::Foundation::LocalFree;
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: plain.len() as u32,
        pbData: plain.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        CryptProtectData(&input, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut output)?;
        let slice = std::slice::from_raw_parts(output.pbData, output.cbData as usize);
        let out = slice.to_vec();
        let _ = LocalFree(Some(windows::Win32::Foundation::HLOCAL(output.pbData as _)));
        Ok(out)
    }
}

#[cfg(target_os = "windows")]
fn dpapi_unprotect(cipher: &[u8]) -> Result<Vec<u8>> {
    use windows::Win32::Foundation::LocalFree;
    use windows::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: cipher.len() as u32,
        pbData: cipher.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        CryptUnprotectData(&input, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut output)?;
        let slice = std::slice::from_raw_parts(output.pbData, output.cbData as usize);
        let out = slice.to_vec();
        let _ = LocalFree(Some(windows::Win32::Foundation::HLOCAL(output.pbData as _)));
        Ok(out)
    }
}

fn nutstore_secret_path(data_root: &Path) -> PathBuf {
    app_local_dir(data_root).join("nutstore.dpapi")
}

fn load_nutstore_password(data_root: &Path) -> String {
    let path = nutstore_secret_path(data_root);
    let Ok(bytes) = std::fs::read(&path) else {
        return String::new();
    };
    #[cfg(target_os = "windows")]
    {
        dpapi_unprotect(&bytes)
            .ok()
            .and_then(|v| String::from_utf8(v).ok())
            .unwrap_or_default()
    }
    #[cfg(not(target_os = "windows"))]
    {
        String::from_utf8(bytes).unwrap_or_default()
    }
}

fn save_nutstore_password(data_root: &Path, password: &str) -> Result<()> {
    let path = nutstore_secret_path(data_root);
    if password.is_empty() {
        let _ = std::fs::remove_file(&path);
        return Ok(());
    }
    if let Some(p) = path.parent() {
        std::fs::create_dir_all(p)?;
    }
    #[cfg(target_os = "windows")]
    {
        let cipher = dpapi_protect(password.as_bytes())?;
        std::fs::write(&path, cipher)?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::fs::write(&path, password.as_bytes())?;
    }
    Ok(())
}

struct LauncherOverlay {
    window: tao::window::Window,
    webview: WebView,
    ready: bool,
}

struct PetOverlay {
    window: tao::window::Window,
    webview: WebView,
}

struct IslandOverlay {
    window: tao::window::Window,
    webview: WebView,
    ready: bool,
    visible: bool,
}

struct SkydiveHudOverlay {
    window: tao::window::Window,
    webview: WebView,
    ready: bool,
    visible: bool,
    pending_handoff_voice: bool,
    logical_w: f64,
    logical_h: f64,
}

struct DockOverlay {
    window: tao::window::Window,
    webview: WebView,
    ready: bool,
    visible: bool,
    expanded: bool,
    pinned: bool,
    logical_w: f64,
    logical_h: f64,
    y_offset: i32,
}

fn dock_max_logical_offset(win: &tao::window::Window, logical_h: f64) -> i32 {
    let scale = win.scale_factor().max(1.0);
    let mon_logical_h = win
        .current_monitor()
        .or_else(|| win.primary_monitor())
        .map(|m| m.size().height as f64 / scale)
        .unwrap_or(1080.0);
    ((mon_logical_h - logical_h) / 2.0 - 24.0).max(160.0).round() as i32
}

fn position_dock_right_edge(win: &tao::window::Window, logical_w: f64, logical_h: f64, y_offset: i32) {
    win.set_inner_size(LogicalSize::new(logical_w, logical_h));
    let scale = win.scale_factor().max(1.0);
    let (mon_x, mon_y, mon_w, mon_h) = if let Some(mon) = win.current_monitor().or_else(|| win.primary_monitor()) {
        let pos = mon.position();
        let size = mon.size();
        (pos.x, pos.y, size.width as i32, size.height as i32)
    } else {
        let rects = enumerate_monitors();
        let area = rects.first().copied().unwrap_or(DisplayRect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        });
        (area.x, area.y, area.width, area.height)
    };
    let phys_w = (logical_w * scale).round() as i32;
    let phys_h = (logical_h * scale).round() as i32;
    let phys_y_offset = (y_offset as f64 * scale).round() as i32;
    let x = mon_x + mon_w - phys_w;
    let center_y = mon_y + (mon_h - phys_h) / 2;
    let min_y = mon_y + (12.0 * scale).round() as i32;
    let max_y = (mon_y + mon_h - phys_h - (40.0 * scale).round() as i32).max(min_y);
    let y = (center_y + phys_y_offset).clamp(min_y, max_y);
    win.set_outer_position(PhysicalPosition::new(x, y));
}

fn spawn_dock_overlay(
    target: &tao::event_loop::EventLoopWindowTarget<UserEvent>,
    web_context: &mut WebContext,
    base_url: &str,
    token: &str,
    proxy: tao::event_loop::EventLoopProxy<UserEvent>,
    y_offset: i32,
) -> Result<DockOverlay> {
    let init_w = 88.0;
    let init_h = 216.0;
    let mut builder = WindowBuilder::new()
        .with_title("ReadX · 灵枢侧边小窗")
        .with_inner_size(LogicalSize::new(init_w, init_h))
        .with_decorations(false)
        .with_transparent(true)
        .with_resizable(false)
        .with_always_on_top(true)
        .with_visible(false);
    #[cfg(windows)]
    {
        use tao::platform::windows::WindowBuilderExtWindows;
        builder = builder
            .with_skip_taskbar(true)
            .with_undecorated_shadow(false);
    }
    let window = builder
        .build(target)
        .context("failed to build lingshu dock window")?;
    position_dock_right_edge(&window, init_w, init_h, y_offset);
    let dock_url = format!("{base_url}?readxWindow=dock");
    let webview = WebViewBuilder::with_web_context(web_context)
        .with_url(&dock_url)
        .with_transparent(true)
        .with_initialization_script(&build_window_init_script(token, "dock"))
        .with_ipc_handler(move |req: wry::http::Request<String>| {
            let _ = proxy.send_event(UserEvent::IpcMessage {
                role: "dock".to_string(),
                body: req.body().to_string(),
            });
        })
        .build(&window)
        .context("failed to build lingshu dock WebView2")?;
    Ok(DockOverlay {
        window,
        webview,
        ready: false,
        visible: false,
        expanded: false,
        pinned: false,
        logical_w: init_w,
        logical_h: init_h,
        y_offset,
    })
}

fn position_island_top_center(win: &tao::window::Window, logical_w: f64, logical_h: f64) {
    if macos_native::position_notch_island_window(win, logical_w, logical_h) {
        return;
    }
    win.set_inner_size(LogicalSize::new(logical_w, logical_h));
    let scale = win.scale_factor().max(1.0);
    let (mon_x, mon_y, mon_w) = if let Some(mon) = win.current_monitor().or_else(|| win.primary_monitor()) {
        let pos = mon.position();
        let size = mon.size();
        (pos.x, pos.y, size.width as i32)
    } else {
        let rects = enumerate_monitors();
        let area = rects.first().copied().unwrap_or(DisplayRect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        });
        (area.x, area.y, area.width)
    };
    let phys_w = (logical_w * scale).round() as i32;
    let x = mon_x + (mon_w - phys_w) / 2;
    let y = mon_y;
    win.set_outer_position(PhysicalPosition::new(x, y));
}

fn island_metrics_payload() -> Value {
    let m = macos_native::detect_notch();
    json!({
        "hasNotch": m.has_notch,
        "notchWidth": m.notch_width,
        "notchHeight": m.notch_height,
    })
}

fn spawn_island_overlay(
    target: &tao::event_loop::EventLoopWindowTarget<UserEvent>,
    web_context: &mut WebContext,
    base_url: &str,
    token: &str,
    proxy: tao::event_loop::EventLoopProxy<UserEvent>,
) -> Result<IslandOverlay> {
    let notch = macos_native::detect_notch();
    let init_w = if notch.has_notch {
        notch.notch_width + 96.0
    } else {
        320.0
    };
    let init_h = if notch.has_notch {
        notch.notch_height
    } else {
        36.0
    };
    let mut builder = WindowBuilder::new()
        .with_title("ReadX · Dynamic Island")
        .with_inner_size(LogicalSize::new(init_w, init_h))
        .with_decorations(false)
        .with_transparent(true)
        .with_resizable(false)
        .with_always_on_top(true)
        .with_visible(false);
    #[cfg(windows)]
    {
        use tao::platform::windows::WindowBuilderExtWindows;
        builder = builder
            .with_skip_taskbar(true)
            .with_undecorated_shadow(false);
    }
    let window = builder
        .build(target)
        .context("failed to build dynamic island window")?;
    position_island_top_center(&window, init_w, init_h);
    let island_url = format!("{base_url}?readxWindow=island");
    let webview = WebViewBuilder::with_web_context(web_context)
        .with_url(&island_url)
        .with_transparent(true)
        .with_initialization_script(&build_window_init_script(token, "island"))
        .with_ipc_handler(move |req: wry::http::Request<String>| {
            let _ = proxy.send_event(UserEvent::IpcMessage {
                role: "island".to_string(),
                body: req.body().to_string(),
            });
        })
        .build(&window)
        .context("failed to build dynamic island WebView2")?;
    Ok(IslandOverlay {
        window,
        webview,
        ready: false,
        visible: false,
    })
}

fn skydive_hud_visibility_js(visible: bool, handoff_voice: bool) -> String {
    format!(
        "window.dispatchEvent(new CustomEvent('readx:skydive-hud-visibility', {{ detail: {{ visible: {visible}, handoffVoice: {handoff_voice} }} }}));"
    )
}

fn position_skydive_hud_top_center(win: &tao::window::Window, logical_w: f64, logical_h: f64) {
    if macos_native::position_skydive_hud_window(win, logical_w, logical_h) {
        return;
    }
    win.set_inner_size(LogicalSize::new(logical_w, logical_h));
    let scale = win.scale_factor().max(1.0);
    let (mon_x, mon_y, mon_w) = if let Some(mon) = win.current_monitor().or_else(|| win.primary_monitor()) {
        let pos = mon.position();
        let size = mon.size();
        (pos.x, pos.y, size.width as i32)
    } else {
        let rects = enumerate_monitors();
        let area = rects.first().copied().unwrap_or(DisplayRect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        });
        (area.x, area.y, area.width)
    };
    let phys_w = (logical_w * scale).round() as i32;
    let x = mon_x + (mon_w - phys_w) / 2;
    let y = mon_y + (12.0 * scale).round() as i32;
    win.set_outer_position(PhysicalPosition::new(x, y));
}

fn spawn_skydive_hud_overlay(
    target: &tao::event_loop::EventLoopWindowTarget<UserEvent>,
    web_context: &mut WebContext,
    base_url: &str,
    token: &str,
    proxy: tao::event_loop::EventLoopProxy<UserEvent>,
) -> Result<SkydiveHudOverlay> {
    let init_w = 580.0;
    let init_h = 104.0;
    let mut builder = WindowBuilder::new()
        .with_title("ReadX · openSkydive HUD")
        .with_inner_size(LogicalSize::new(init_w, init_h))
        .with_decorations(false)
        .with_transparent(true)
        .with_resizable(false)
        .with_always_on_top(true)
        .with_content_protection(true)
        .with_visible(false);
    #[cfg(windows)]
    {
        use tao::platform::windows::WindowBuilderExtWindows;
        builder = builder
            .with_skip_taskbar(true)
            .with_undecorated_shadow(false);
    }
    let window = builder
        .build(target)
        .context("failed to build skydive hud window")?;
    window.set_content_protection(true);
    position_skydive_hud_top_center(&window, init_w, init_h);
    let hud_url = format!("{base_url}?readxWindow=skydive-hud");
    let webview = WebViewBuilder::with_web_context(web_context)
        .with_url(&hud_url)
        .with_transparent(true)
        .with_initialization_script(&build_window_init_script(token, "skydive-hud"))
        .with_ipc_handler(move |req: wry::http::Request<String>| {
            let _ = proxy.send_event(UserEvent::IpcMessage {
                role: "skydive-hud".to_string(),
                body: req.body().to_string(),
            });
        })
        .build(&window)
        .context("failed to build skydive hud webview")?;
    Ok(SkydiveHudOverlay {
        window,
        webview,
        ready: false,
        visible: false,
        pending_handoff_voice: false,
        logical_w: init_w,
        logical_h: init_h,
    })
}

fn spawn_launcher_overlay(
    target: &tao::event_loop::EventLoopWindowTarget<UserEvent>,
    web_context: &mut WebContext,
    base_url: &str,
    token: &str,
    proxy: tao::event_loop::EventLoopProxy<UserEvent>,
) -> Result<LauncherOverlay> {
    let mut launcher_builder = WindowBuilder::new()
        .with_title("ReadX · 快速轮盘")
        .with_inner_size(LogicalSize::new(720.0, 720.0))
        .with_decorations(false)
        .with_transparent(true)
        .with_resizable(false)
        .with_always_on_top(true)
        .with_visible(false);
    #[cfg(windows)]
    {
        use tao::platform::windows::WindowBuilderExtWindows;
        launcher_builder = launcher_builder
            .with_skip_taskbar(true)
            .with_undecorated_shadow(false);
    }
    let window = launcher_builder
        .build(target)
        .context("failed to build lazy launcher window")?;
    let launcher_url = format!("{base_url}?readxWindow=launcher");
    let webview = WebViewBuilder::with_web_context(web_context)
        .with_url(&launcher_url)
        .with_transparent(true)
        .with_initialization_script(&build_window_init_script(token, "launcher"))
        .with_ipc_handler(move |req: wry::http::Request<String>| {
            let _ = proxy.send_event(UserEvent::IpcMessage {
                role: "launcher".to_string(),
                body: req.body().to_string(),
            });
        })
        .build(&window)
        .context("failed to build lazy launcher WebView2")?;
    Ok(LauncherOverlay {
        window,
        webview,
        ready: false,
    })
}

fn spawn_pet_overlay(
    target: &tao::event_loop::EventLoopWindowTarget<UserEvent>,
    web_context: &mut WebContext,
    base_url: &str,
    token: &str,
    proxy: tao::event_loop::EventLoopProxy<UserEvent>,
    pet_settings: &Value,
    pet_pos: (i32, i32),
) -> Result<PetOverlay> {
    let (pw, ph) = pet_dims(pet_settings);
    let mut pet_builder = WindowBuilder::new()
        .with_title("ReadX · 桌面宠物")
        .with_inner_size(PhysicalSize::new(pw as u32, ph as u32))
        .with_decorations(false)
        .with_transparent(true)
        .with_resizable(false)
        .with_always_on_top(true)
        .with_visible(true);
    #[cfg(windows)]
    {
        use tao::platform::windows::WindowBuilderExtWindows;
        pet_builder = pet_builder
            .with_skip_taskbar(true)
            .with_undecorated_shadow(false);
    }
    let window = pet_builder
        .build(target)
        .context("failed to build lazy pet window")?;
    window.set_outer_position(PhysicalPosition::new(pet_pos.0, pet_pos.1));
    let click_through = pet_settings
        .get("clickThrough")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    set_click_through(get_hwnd(&window), click_through);

    let pet_url = format!("{base_url}?readxWindow=pet");
    let webview = WebViewBuilder::with_web_context(web_context)
        .with_url(&pet_url)
        .with_transparent(true)
        .with_initialization_script(&build_window_init_script(token, "pet"))
        .with_ipc_handler(move |req: wry::http::Request<String>| {
            let _ = proxy.send_event(UserEvent::IpcMessage {
                role: "pet".to_string(),
                body: req.body().to_string(),
            });
        })
        .build(&window)
        .context("failed to build lazy pet WebView2")?;
    Ok(PetOverlay { window, webview })
}

fn show_launcher_at(
    launcher: &LauncherOverlay,
    main_webview: &WebView,
    launcher_catalog: &Value,
    cx: i32,
    cy: i32,
) -> (i32, i32, i32, i32) {
    let area = nearest_monitor(cx, cy, &enumerate_monitors());
    let size = 720.min(area.width).min(area.height);
    let wx = (cx - size / 2).clamp(area.x, (area.x + area.width - size).max(area.x));
    let wy = (cy - size / 2).clamp(area.y, (area.y + area.height - size).max(area.y));
    launcher.window.set_inner_size(LogicalSize::new(size as f64, size as f64));
    launcher.window.set_outer_position(LogicalPosition::new(wx as f64, wy as f64));
    LAUNCHER_VISIBLE.store(true, Ordering::Relaxed);
    show_window_no_activate(get_hwnd(&launcher.window));
    let _ = main_webview.evaluate_script(&emit_js("launcher:request-catalog", &Value::Null));
    let _ = launcher.webview.evaluate_script(&emit_js(
        "launcher:event",
        &json!({ "type": "show", "catalog": launcher_catalog, "x": cx - wx, "y": cy - wy }),
    ));
    (wx, wy, size, size)
}

fn main() -> Result<()> {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .try_init();

    let cli = parse_cli_args();
    let data_root = resolve_data_root(cli.data_root.as_deref());
    let static_dir = resolve_static_dir(cli.static_dir.as_deref());
    let local_dir = app_local_dir(&data_root);
    let _ = std::fs::create_dir_all(&local_dir);
    let instance_path = local_dir.join("instance.json");

    if !cli.server_only
        && cli.port.is_none()
        && try_wake_existing_instance(&instance_path, &cli.open_paths)
    {
        return Ok(());
    }

    // 在 Windows 下静默写入当前用户级 .md / .markdown / .pdf / .epub「打开方式」关联（无需管理员权限）
    #[cfg(windows)]
    {
        std::thread::spawn(|| {
            if let Ok(exe) = std::env::current_exe() {
                let _ = register_document_associations(&exe);
            }
        });
    }

    let token = cli.token.unwrap_or_else(generate_bearer_token);
    let preferred_port = cli.port.unwrap_or(if cli.server_only { 0 } else { DEFAULT_STABLE_PORT });

    let cfg = ServerConfig {
        host: std::net::Ipv4Addr::LOCALHOST.to_string(),
        port: preferred_port,
        data_root: data_root.clone(),
        static_dir: static_dir.clone(),
        token: token.clone(),
    };

    let (ready_tx, ready_rx) = mpsc::channel::<
        Result<(
            std::net::SocketAddr,
            std::sync::Arc<readx_server::state::AppState>,
        )>,
    >();
    let server_cfg = cfg.clone();

    std::thread::spawn(move || {
        let rt = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
            Ok(rt) => rt,
            Err(err) => {
                let _ = ready_tx.send(Err(anyhow::anyhow!("failed to start tokio runtime: {err}")));
                return;
            }
        };
        rt.block_on(async move {
            let started = match start_server(server_cfg.clone(), preferred_port).await {
                Ok(ok) => Ok(ok),
                Err(_) if preferred_port != 0 => start_server(server_cfg, 0).await,
                Err(err) => Err(err),
            };
            match started {
                Ok((addr, state, handle)) => {
                    let _ = ready_tx.send(Ok((addr, state)));
                    let _ = handle.await;
                }
                Err(err) => {
                    let _ = ready_tx.send(Err(err));
                }
            }
        });
    });

    let (addr, server_state) = ready_rx
        .recv()
        .context("backend server thread exited before ready")??;

    save_json_file(
        &instance_path,
        &json!({
            "port": addr.port(),
            "token": token,
        }),
    );

    if cli.server_only {
        println!(
            "CBCT_V2_READY {}",
            serde_json::json!({
                "port": addr.port(),
                "token": token,
                "dataRoot": data_root.display().to_string(),
                "staticDir": static_dir.as_ref().map(|p| p.display().to_string()).unwrap_or_default(),
            })
        );
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
        rt.block_on(async {
            let _ = tokio::signal::ctrl_c().await;
        });
        return Ok(());
    }

    // 若通过系统「打开方式」或命令行参数冷启动并携带了 .md / .pdf 路径，预打开文档并通过 ?openDoc= 直达阅读/编辑器
    let initial_open_doc_id: Option<String> = if !cli.open_paths.is_empty() {
        let st_open = server_state.clone();
        let paths_open = cli.open_paths.clone();
        let cwd_opt = std::env::current_dir().ok();
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .ok()
            .and_then(|rt| {
                rt.block_on(readx_server::routes::documents::open_local_documents_internal(
                    st_open,
                    &paths_open,
                    cwd_opt.as_deref(),
                ))
                .ok()
            })
            .and_then(|v| {
                v.get("primaryId")
                    .and_then(|x| x.as_str())
                    .filter(|s| !s.is_empty())
                    .map(String::from)
            })
    } else {
        None
    };

    let base_url = format!("http://{}:{}/", std::net::Ipv4Addr::LOCALHOST, addr.port());
    let main_entry_url = match initial_open_doc_id {
        Some(ref did) => format!("{base_url}?openDoc={did}"),
        None => base_url.clone(),
    };
    let launcher_cfg_path = local_dir.join("launcher-settings.json");
    let pet_cfg_path = local_dir.join("pet-settings.json");
    let desktop_cfg_path = local_dir.join("desktop-settings.json");
    let pending_browser_state_path = local_dir.join("pending-browser-state.json");
    let diag_log_path = local_dir.join("webview.log");
    let _ = std::fs::write(&diag_log_path, format!("BOOT url={main_entry_url}\n"));

    let launcher_init_enabled = load_json_file(&launcher_cfg_path, json!({ "enabled": true }))
        .get("enabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    LAUNCHER_ENABLED.store(launcher_init_enabled, Ordering::Relaxed);

    let mut pet_settings = load_json_file(&pet_cfg_path, default_pet_settings());
    let pet_init_enabled = pet_settings.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
    PET_ENABLED.store(pet_init_enabled, Ordering::Relaxed);

    let mut desktop_settings = load_json_file(
        &desktop_cfg_path,
        json!({ "closeToBackground": true }),
    );
    if desktop_settings.get("closeToBackground").is_none() {
        desktop_settings["closeToBackground"] = json!(true);
    }

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    macos_native::install_macos_menu_bar();
    let proxy = event_loop.create_proxy();

    // 订阅后端 SSE 总线：转发「灵枢」后台提醒、重开唤醒与彻底退出指令
    {
        let sse_proxy = proxy.clone();
        let mut sse_rx = server_state.sse_tx.subscribe();
        std::thread::spawn(move || {
            let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() else {
                return;
            };
            rt.block_on(async move {
                loop {
                    match sse_rx.recv().await {
                        Ok(msg) => match msg.kind.as_str() {
                            "personal.notification" => {
                                let _ = sse_proxy.send_event(UserEvent::PersonalNotification(msg.payload));
                            }
                            "desktop.wake" => {
                                let _ = sse_proxy.send_event(UserEvent::WakeMain(msg.payload));
                            }
                            "desktop.quit" => {
                                let _ = sse_proxy.send_event(UserEvent::QuitApp);
                                break;
                            }
                            _ => {}
                        },
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            });
        });
    }

    // 1. 主窗口（启动阶段仅构建主窗 1 个 WebView2，轮盘与桌宠改为按需懒加载，省约 175 MB 内存）
    let mut main_builder = WindowBuilder::new()
        .with_title("ReadX")
        .with_inner_size(LogicalSize::new(1440.0, 900.0))
        .with_min_inner_size(LogicalSize::new(1024.0, 660.0));
    #[cfg(windows)]
    {
        use tao::platform::windows::WindowBuilderExtWindows;
        main_builder = main_builder
            .with_decorations(false)
            .with_undecorated_shadow(true);
    }
    if let Some(icon) = load_window_icon() {
        main_builder = main_builder.with_window_icon(Some(icon));
    }
    let main_window = main_builder.build(&event_loop).context("failed to build main window")?;
    #[cfg(windows)]
    apply_window_appearance(get_hwnd(&main_window), false);
    let mut main_was_maximized = main_window.is_maximized();

    let webview_dir = local_dir.join("webview2");
    let _ = std::fs::create_dir_all(&webview_dir);
    let mut web_context = WebContext::new(Some(webview_dir));

    let main_proxy = proxy.clone();
    let app_origin_prefix = base_url.clone();
    let main_webview: WebView = WebViewBuilder::with_web_context(&mut web_context)
        .with_url(&main_entry_url)
        .with_initialization_script(&build_window_init_script(&token, "main"))
        .with_devtools(cli.devtools)
        .with_ipc_handler(move |req: wry::http::Request<String>| {
            let _ = main_proxy.send_event(UserEvent::IpcMessage {
                role: "main".to_string(),
                body: req.body().to_string(),
            });
        })
        .with_new_window_req_handler(move |target_url| {
            if target_url.starts_with(&app_origin_prefix) {
                true
            } else {
                open_external_url(&target_url);
                false
            }
        })
        .build(&main_window)
        .context("failed to build main WebView2")?;

    let (pw, ph) = pet_dims(&pet_settings);
    let mut pet_pos: (i32, i32) = {
        let rects = enumerate_monitors();
        let area = rects[0];
        let x = pet_settings.get("x").and_then(|v| v.as_i64()).map(|v| v as i32).unwrap_or(area.x + area.width - pw - 28);
        let y = pet_settings.get("y").and_then(|v| v.as_i64()).map(|v| v as i32).unwrap_or(area.y + area.height - ph - 28);
        (x, y)
    };

    // 2. Alt 轮盘默认不预建，首次长按 Alt 时才懒加载；桌宠仅当配置已开启时创建
    let mut launcher: Option<LauncherOverlay> = None;
    let mut launcher_pending_show: Option<(i32, i32)> = None;
    let mut pet: Option<PetOverlay> = if pet_init_enabled {
        spawn_pet_overlay(&event_loop, &mut web_context, &base_url, &token, proxy.clone(), &pet_settings, pet_pos).ok()
    } else {
        None
    };
    let mut island: Option<IslandOverlay> = None;
    let mut skydive_hud: Option<SkydiveHudOverlay> = None;
    let mut latest_island_state: Option<Value> = None;
    let mut island_alert_gen: u64 = 0;
    let dock_init_enabled = desktop_settings
        .get("dockEnabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let dock_init_y_offset = desktop_settings
        .get("dockYOffset")
        .and_then(|v| v.as_i64())
        .unwrap_or(0) as i32;
    let mut dock: Option<DockOverlay> = if dock_init_enabled {
        spawn_dock_overlay(
            &event_loop,
            &mut web_context,
            &base_url,
            &token,
            proxy.clone(),
            dock_init_y_offset,
        )
        .ok()
    } else {
        None
    };
    let mut dock_theme: String = "light".to_string();
    let mut dock_drag_start: Option<(f64, i32)> = None;
    let mut pending_dock_open: Option<Value> = None;
    let mut bg_close_hint_shown = false;

    // 启动全局底层 Win32 键盘/鼠标钩子（支持 Alt 长按呼出轮盘 + 桌宠键盘打字联动 + Alt+Shift+S 截屏 + Alt+Shift+K Spotlight）
    start_hooks_into_proxy(proxy.clone(), UserEvent::Hook);

    // Feature #5: 后台剪贴板科研链接感知线程（arXiv / OpenReview / DOI / GitHub -> 顶栏灵动岛一键入库/收藏）
    {
        let clip_proxy = proxy.clone();
        std::thread::spawn(move || {
            let mut last_seen = read_clipboard_text();
            loop {
                std::thread::sleep(std::time::Duration::from_millis(950));
                let cur = read_clipboard_text();
                let trimmed = cur.trim();
                if trimmed.is_empty() || trimmed == last_seen.trim() {
                    continue;
                }
                last_seen = cur;
                if let Some(link) =
                    readx_server::routes::research_workflows::detect_research_link(last_seen.trim())
                {
                    if let Ok(val) = serde_json::to_value(&link) {
                        let _ = clip_proxy.send_event(UserEvent::ClipboardResearchLink(val));
                    }
                }
            }
        });
    }

    // 启动 Windows 系统托盘图标（关闭到后台时在「隐藏的图标」区域显示，点击唤回 / 右键退出）
    let tray_handle = start_tray_into_proxy(proxy.clone(), |action| match action {
        TrayAction::ShowMain => UserEvent::WakeMain(json!({})),
        TrayAction::OpenLab => UserEvent::WakeMain(json!({ "screen": "lab" })),
        TrayAction::Quit => UserEvent::QuitApp,
    });

    let main_id = main_window.id();
    let mut launcher_catalog = json!({ "current": "library", "groups": [] });
    let mut launcher_origin = (0i32, 0i32);
    let mut launcher_bounds = (0i32, 0i32, 720i32, 720i32);

    let mut pet_drag_offset: Option<(i32, i32)> = None;
    let mut latest_pet_app_state: Option<Value> = None;
    let mut prepared_backup_path: Option<(String, PathBuf)> = None;
    let updater_state = std::sync::Arc::new(updater::UpdaterState::default());

    // 启动后台自动更新巡检线程：启动后 15 秒首检，随后每 2 小时自动静默检查一次；
    // 检测到新版本后自动向主窗口推送 `upd:status`（弹出更新公告）并发送系统通知。
    {
        let auto_updater_state = updater_state.clone();
        let auto_updater_proxy = proxy.clone();
        std::thread::spawn(move || {
            let interval = updater::auto_check_interval();
            let mut last_notified_version = String::new();
            std::thread::sleep(std::time::Duration::from_secs(
                updater::AUTO_CHECK_INITIAL_DELAY_SECS,
            ));
            let rt = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(rt) => rt,
                Err(_) => return,
            };
            loop {
                if let Some(res) = rt.block_on(updater::check_for_updates_silent(&auto_updater_state)) {
                    let state_str = res.get("state").and_then(|v| v.as_str()).unwrap_or("");
                    if state_str == "available" || state_str == "current" {
                        let _ = auto_updater_proxy
                            .send_event(UserEvent::EvalMain(emit_js("upd:status", &res)));
                    }
                    if state_str == "available" {
                        let ver = res
                            .get("version")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        if !ver.is_empty() && ver != last_notified_version {
                            last_notified_version = ver.clone();
                            send_native_os_notification(
                                &format!("ReadX 发现新版本 v{ver}"),
                                "已自动检测到新版本，打开 ReadX 查看更新公告并一键升级。",
                            );
                        }
                    }
                }
                std::thread::sleep(interval);
            }
        });
    }

    event_loop.run(move |event, window_target, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent { window_id, event: WindowEvent::CloseRequested, .. } => {
                if window_id == main_id {
                    let keep_bg = desktop_settings
                        .get("closeToBackground")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(true);
                    if keep_bg {
                        main_window.set_visible(false);
                        if !bg_close_hint_shown {
                            bg_close_hint_shown = true;
                            send_native_os_notification(
                                "ReadX 已转入后台常驻",
                                "点击系统托盘（隐藏的图标）中的 ReadX 图标、重开应用或点击灵动岛可随时唤回窗口；右键托盘图标可退出。",
                            );
                        }
                    } else {
                        tray_handle.remove();
                        let _ = std::fs::remove_file(&instance_path);
                        *control_flow = ControlFlow::Exit;
                    }
                } else if launcher.as_ref().is_some_and(|l| l.window.id() == window_id) {
                    LAUNCHER_VISIBLE.store(false, Ordering::Relaxed);
                    launcher_pending_show = None;
                    if let Some(ref l) = launcher {
                        l.window.set_visible(false);
                    }
                } else if pet.as_ref().is_some_and(|p| p.window.id() == window_id) {
                    pet_settings["enabled"] = json!(false);
                    PET_ENABLED.store(false, Ordering::Relaxed);
                    save_json_file(&pet_cfg_path, &pet_settings);
                    pet = None;
                    let _ = main_webview.evaluate_script(&emit_js("pet:settings-changed", &pet_settings));
                } else if island.as_ref().is_some_and(|i| i.window.id() == window_id) {
                    if let Some(ref mut i) = island {
                        i.visible = false;
                        i.window.set_visible(false);
                    }
                } else if dock.as_ref().is_some_and(|d| d.window.id() == window_id) {
                    if let Some(ref mut d) = dock {
                        d.visible = false;
                        d.expanded = false;
                        d.window.set_visible(false);
                    }
                    desktop_settings["dockEnabled"] = json!(false);
                    save_json_file(&desktop_cfg_path, &desktop_settings);
                    let _ = main_webview.evaluate_script(&emit_js("dock:settings-changed", &json!({ "enabled": false })));
                } else if skydive_hud.as_ref().is_some_and(|h| h.window.id() == window_id) {
                    if let Some(ref mut hud) = skydive_hud {
                        hud.visible = false;
                        hud.pending_handoff_voice = false;
                        hud.window.set_visible(false);
                        let _ = hud
                            .webview
                            .evaluate_script(&skydive_hud_visibility_js(false, false));
                    }
                }
            }
            Event::WindowEvent { window_id, event: WindowEvent::Resized(_), .. } => {
                if window_id == main_id {
                    let is_max = main_window.is_maximized();
                    if is_max != main_was_maximized {
                        main_was_maximized = is_max;
                        let _ = main_webview.evaluate_script(&emit_js(
                            "win:maximized-changed",
                            &json!({ "maximized": is_max }),
                        ));
                    }
                }
            }
            Event::WindowEvent { window_id, event: WindowEvent::Focused(false), .. } => {
                if let Some(ref l) = launcher {
                    if window_id == l.window.id() && LAUNCHER_VISIBLE.load(Ordering::Relaxed) {
                        LAUNCHER_VISIBLE.store(false, Ordering::Relaxed);
                        let _ = l.webview.evaluate_script(&emit_js("launcher:event", &json!({ "type": "hide" })));
                        l.window.set_visible(false);
                    }
                }
                if let Some(ref d) = dock {
                    if window_id == d.window.id() && d.visible && d.expanded && !d.pinned && dock_drag_start.is_none() {
                        let _ = d.webview.evaluate_script(&emit_js("dock:command", &json!({ "type": "collapse" })));
                    }
                }
            }
            Event::UserEvent(UserEvent::EvalMain(js)) => {
                let _ = main_webview.evaluate_script(&js);
            }
            Event::UserEvent(UserEvent::WakeMain(nav)) => {
                main_window.set_visible(true);
                main_window.set_minimized(false);
                main_window.set_focus();
                let has_nav_target = nav
                    .get("screen")
                    .and_then(|v| v.as_str())
                    .is_some_and(|s| !s.is_empty())
                    || nav
                        .get("openDocumentId")
                        .and_then(|v| v.as_str())
                        .is_some_and(|s| !s.is_empty())
                    || nav
                        .get("openDocumentKey")
                        .and_then(|v| v.as_str())
                        .is_some_and(|s| !s.is_empty());
                if has_nav_target {
                    let _ = main_webview.evaluate_script(&emit_js("app:navigate", &nav));
                }
            }
            Event::UserEvent(UserEvent::QuitApp) => {
                tray_handle.remove();
                let _ = std::fs::remove_file(&instance_path);
                *control_flow = ControlFlow::Exit;
            }
            #[cfg(target_os = "macos")]
            Event::Reopen { .. } => {
                main_window.set_visible(true);
                main_window.set_minimized(false);
                main_window.set_focus();
            }
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            Event::Opened { urls } => {
                let raw_urls: Vec<String> = urls
                    .iter()
                    .map(|u| String::from(u.as_str()))
                    .filter(|s| !s.is_empty() && !s.starts_with("readx-capture:"))
                    .collect();
                if !raw_urls.is_empty() {
                    let st_mac = server_state.clone();
                    let p_mac = proxy.clone();
                    std::thread::spawn(move || {
                        if let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() {
                            if let Ok(opened) = rt.block_on(
                                readx_server::routes::documents::open_local_documents_internal(
                                    st_mac,
                                    &raw_urls,
                                    None,
                                ),
                            ) {
                                let pid = opened
                                    .get("primaryId")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let pkey = opened
                                    .get("primaryKey")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let _ = p_mac.send_event(UserEvent::WakeMain(json!({
                                    "screen": "reader",
                                    "openDocumentId": pid,
                                    "openDocumentKey": pkey,
                                })));
                            }
                        }
                    });
                }
            }
            Event::UserEvent(UserEvent::PersonalNotification(notif)) => {
                let title = notif
                    .get("title")
                    .and_then(|v| v.as_str())
                    .unwrap_or("灵枢提醒");
                let body = notif
                    .get("body")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let target_screen = notif
                    .get("targetScreen")
                    .and_then(|v| v.as_str())
                    .unwrap_or("lab");
                let allow_os_notif = notif
                    .get("desktopNotifications")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                if allow_os_notif {
                    send_native_os_notification(title, body);
                }

                // 若当前灵动岛未处于科研执行态，则在屏幕顶部弹出灵动岛提醒胶囊（即使主窗口已隐藏）
                let currently_working = latest_island_state
                    .as_ref()
                    .and_then(|s| s.get("working"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if !currently_working {
                    island_alert_gen = island_alert_gen.wrapping_add(1);
                    let cur_gen = island_alert_gen;
                    let alert_payload = json!({
                        "visible": true,
                        "working": false,
                        "done": false,
                        "alert": true,
                        "alertTitle": title,
                        "alertBody": body,
                        "targetScreen": target_screen,
                        "chatId": "butler",
                        "primaryBotName": "灵枢",
                        "summary": format!("{title} · 点击查看"),
                        "count": 1,
                        "tasks": [],
                    });
                    latest_island_state = Some(alert_payload.clone());
                    if island.is_none() {
                        if let Ok(created) = spawn_island_overlay(
                            window_target,
                            &mut web_context,
                            &base_url,
                            &token,
                            proxy.clone(),
                        ) {
                            island = Some(created);
                        }
                    }
                    if let Some(ref mut isl) = island {
                        if isl.ready {
                            let _ = isl.webview.evaluate_script(&emit_js("island:state", &alert_payload));
                            isl.visible = true;
                            let notch = macos_native::detect_notch();
                            let (aw, ah) = if notch.has_notch {
                                (notch.notch_width + 96.0, notch.notch_height)
                            } else {
                                (360.0, 36.0)
                            };
                            position_island_top_center(&isl.window, aw, ah);
                            isl.window.set_visible(true);
                            isl.window.set_always_on_top(true);
                        }
                    }
                    let timer_proxy = proxy.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_secs(10));
                        let _ = timer_proxy.send_event(UserEvent::HideIslandAlert(cur_gen));
                    });
                }
            }
            Event::UserEvent(UserEvent::ClipboardResearchLink(link)) => {
                let currently_working = latest_island_state
                    .as_ref()
                    .and_then(|s| s.get("working"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if !currently_working {
                    island_alert_gen = island_alert_gen.wrapping_add(1);
                    let cur_gen = island_alert_gen;
                    let kind = link.get("kind").and_then(|v| v.as_str()).unwrap_or("paper");
                    let label = link.get("label").and_then(|v| v.as_str()).unwrap_or("科研链接");
                    let kind_label = match kind {
                        "github" => "GitHub 仓库",
                        "arxiv" => "arXiv 论文",
                        "openreview" => "OpenReview 论文",
                        "doi" => "DOI 文献",
                        _ => "PDF 论文",
                    };
                    let summary = if kind == "github" {
                        format!("检测到 {label} · 点击收藏仓库")
                    } else {
                        format!("检测到 {label} · 一键入库翻译")
                    };
                    let capture_payload = json!({
                        "visible": true,
                        "working": false,
                        "done": false,
                        "alert": true,
                        "alertTitle": format!("剪贴板检测到{kind_label}"),
                        "alertBody": label,
                        "quickCapture": link,
                        "primaryBotName": "灵枢",
                        "summary": summary,
                        "count": 1,
                        "tasks": [],
                    });
                    latest_island_state = Some(capture_payload.clone());
                    if island.is_none() {
                        if let Ok(created) = spawn_island_overlay(
                            window_target,
                            &mut web_context,
                            &base_url,
                            &token,
                            proxy.clone(),
                        ) {
                            island = Some(created);
                        }
                    }
                    if let Some(ref mut isl) = island {
                        if isl.ready {
                            let _ = isl.webview.evaluate_script(&emit_js("island:state", &capture_payload));
                            isl.visible = true;
                            position_island_top_center(&isl.window, 430.0, 148.0);
                            isl.window.set_visible(true);
                            isl.window.set_always_on_top(true);
                        }
                    }
                    let timer_proxy = proxy.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_secs(14));
                        let _ = timer_proxy.send_event(UserEvent::HideIslandAlert(cur_gen));
                    });
                }
            }
            Event::UserEvent(UserEvent::SnipCaptured(b64)) => {
                if dock.is_none() {
                    let y_off = desktop_settings
                        .get("dockYOffset")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0) as i32;
                    if let Ok(created) = spawn_dock_overlay(
                        window_target,
                        &mut web_context,
                        &base_url,
                        &token,
                        proxy.clone(),
                        y_off,
                    ) {
                        dock = Some(created);
                    }
                }
                let snip_payload = json!({
                    "imageBase64": b64,
                    "source": "global-hotkey",
                });
                if let Some(ref mut d) = dock {
                    if d.ready {
                        d.visible = true;
                        d.expanded = true;
                        position_dock_right_edge(&d.window, 460.0, 620.0, d.y_offset);
                        d.window.set_visible(true);
                        d.window.set_always_on_top(true);
                        d.window.set_focus();
                        let _ = d.webview.evaluate_script(&emit_js("dock:snip", &snip_payload));
                    } else {
                        pending_dock_open = Some(json!({ "type": "snip", "imageBase64": snip_payload["imageBase64"] }));
                    }
                }
            }
            Event::UserEvent(UserEvent::HideIslandAlert(gen_id)) => {
                if gen_id == island_alert_gen {
                    let is_alert = latest_island_state
                        .as_ref()
                        .and_then(|s| s.get("alert"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    if is_alert {
                        if let Some(ref mut isl) = island {
                            isl.visible = false;
                            isl.window.set_visible(false);
                        }
                        latest_island_state = Some(json!({ "visible": false, "working": false, "done": false, "tasks": [] }));
                    }
                }
            }
            Event::UserEvent(UserEvent::Hook(hook_ev)) => match hook_ev {
                GlobalHookEvent::AltHoldShow => {
                    if !LAUNCHER_ENABLED.load(Ordering::Relaxed) {
                        return;
                    }
                    let (cx, cy) = get_cursor_pos();
                    launcher_origin = (cx, cy);
                    if launcher.is_none() {
                        match spawn_launcher_overlay(window_target, &mut web_context, &base_url, &token, proxy.clone()) {
                            Ok(ov) => {
                                launcher = Some(ov);
                                launcher_pending_show = Some((cx, cy));
                                let _ = main_webview.evaluate_script(&emit_js("launcher:request-catalog", &Value::Null));
                            }
                            Err(err) => {
                                if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&diag_log_path) {
                                    let _ = writeln!(f, "[app] lazy launcher init failed: {err}");
                                }
                            }
                        }
                        return;
                    }
                    if let Some(ref l) = launcher {
                        if !l.ready {
                            launcher_pending_show = Some((cx, cy));
                            return;
                        }
                        launcher_pending_show = None;
                        launcher_bounds = show_launcher_at(l, &main_webview, &launcher_catalog, cx, cy);
                    }
                }
                GlobalHookEvent::PointerMove { x, y } => {
                    if LAUNCHER_VISIBLE.load(Ordering::Relaxed) {
                        if let Some(ref l) = launcher {
                            let (wx, wy, _, _) = launcher_bounds;
                            let _ = l.webview.evaluate_script(&emit_js(
                                "launcher:event",
                                &json!({ "type": "pointer", "x": x - wx, "y": y - wy }),
                            ));
                        }
                    }
                }
                GlobalHookEvent::AltRelease { x, y } => {
                    launcher_pending_show = None;
                    if LAUNCHER_VISIBLE.load(Ordering::Relaxed) {
                        if let Some(ref l) = launcher {
                            let dist = (((x - launcher_origin.0) as f64).hypot((y - launcher_origin.1) as f64)) as i32;
                            if dist < 8 {
                                LAUNCHER_VISIBLE.store(false, Ordering::Relaxed);
                                let _ = l.webview.evaluate_script(&emit_js("launcher:event", &json!({ "type": "hide" })));
                                l.window.set_visible(false);
                            } else {
                                let (wx, wy, _, _) = launcher_bounds;
                                let _ = l.webview.evaluate_script(&emit_js(
                                    "launcher:event",
                                    &json!({ "type": "release", "x": x - wx, "y": y - wy }),
                                ));
                            }
                        }
                    }
                }
                GlobalHookEvent::AltCancel => {
                    launcher_pending_show = None;
                    if LAUNCHER_VISIBLE.load(Ordering::Relaxed) {
                        LAUNCHER_VISIBLE.store(false, Ordering::Relaxed);
                        if let Some(ref l) = launcher {
                            let _ = l.webview.evaluate_script(&emit_js("launcher:event", &json!({ "type": "hide" })));
                            l.window.set_visible(false);
                        }
                    }
                }
                GlobalHookEvent::MouseDown { x, y } => {
                    if LAUNCHER_VISIBLE.load(Ordering::Relaxed) {
                        let (wx, wy, ww, wh) = launcher_bounds;
                        if x < wx || y < wy || x > wx + ww || y > wy + wh {
                            LAUNCHER_VISIBLE.store(false, Ordering::Relaxed);
                            if let Some(ref l) = launcher {
                                let _ = l.webview.evaluate_script(&emit_js("launcher:event", &json!({ "type": "hide" })));
                                l.window.set_visible(false);
                            }
                        }
                    }
                }
                GlobalHookEvent::Wheel { delta } => {
                    if LAUNCHER_VISIBLE.load(Ordering::Relaxed) {
                        if let Some(ref l) = launcher {
                            let _ = l.webview.evaluate_script(&emit_js(
                                "launcher:event",
                                &json!({ "type": "wheel", "delta": delta }),
                            ));
                        }
                    }
                }
                GlobalHookEvent::KeyPulse { vk, key_id, label, hand, row, col } => {
                    if PET_ENABLED.load(Ordering::Relaxed) {
                        if let Some(ref p) = pet {
                            let _ = p.webview.evaluate_script(&emit_js(
                                "pet:host-event",
                                &json!({ "type": "keyPulse", "code": vk, "keyId": key_id, "label": label, "hand": hand, "row": row, "col": col }),
                            ));
                        }
                    }
                }
                GlobalHookEvent::KeyRelease { vk, key_id } => {
                    if PET_ENABLED.load(Ordering::Relaxed) {
                        if let Some(ref p) = pet {
                            let _ = p.webview.evaluate_script(&emit_js(
                                "pet:host-event",
                                &json!({ "type": "keyRelease", "code": vk, "keyId": key_id }),
                            ));
                        }
                    }
                }
                GlobalHookEvent::AltState { held } => {
                    if PET_ENABLED.load(Ordering::Relaxed) {
                        if let Some(ref p) = pet {
                            let _ = p.webview.evaluate_script(&emit_js(
                                "pet:host-event",
                                &json!({ "type": "alt", "held": held }),
                            ));
                        }
                    }
                }
                GlobalHookEvent::GlobalSnipHotkey => {
                    let snip_proxy = proxy.clone();
                    std::thread::spawn(move || {
                        if let Some(b64) = capture_screen_png_base64() {
                            let _ = snip_proxy.send_event(UserEvent::SnipCaptured(b64));
                        }
                    });
                }
                GlobalHookEvent::GlobalSpotlightHotkey => {
                    main_window.set_visible(true);
                    main_window.set_minimized(false);
                    main_window.set_focus();
                    let _ = main_webview.evaluate_script(&emit_js("app:spotlight", &json!({ "open": true })));
                }
            },
            Event::UserEvent(UserEvent::IpcMessage { role, body }) => {
                let Ok(parsed) = serde_json::from_str::<Value>(&body) else { return };
                let id = parsed.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let kind = parsed.get("type").and_then(|v| v.as_str()).unwrap_or("");
                let payload = parsed.get("payload").cloned().unwrap_or(Value::Null);
                let reply_to = |role: &str, id: &str, val: &Value, launcher: &Option<LauncherOverlay>, pet: &Option<PetOverlay>, dock: &Option<DockOverlay>| {
                    if id.is_empty() {
                        return;
                    }
                    let js = resolve_js(id, val);
                    match role {
                        "launcher" => {
                            if let Some(ref l) = launcher {
                                let _ = l.webview.evaluate_script(&js);
                            }
                        }
                        "pet" => {
                            if let Some(ref p) = pet {
                                let _ = p.webview.evaluate_script(&js);
                            }
                        }
                        "dock" => {
                            if let Some(ref d) = dock {
                                let _ = d.webview.evaluate_script(&js);
                            }
                        }
                        _ => {
                            let _ = main_webview.evaluate_script(&js);
                        }
                    }
                };

                match kind {
                    "diag:log" => {
                        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&diag_log_path) {
                            let _ = writeln!(f, "[{role}] {payload}");
                        }
                    }
                    // ---- Desktop Background / Quit IPC ----
                    "app:get-settings" => {
                        reply_to(&role, &id, &desktop_settings, &launcher, &pet, &dock);
                    }
                    "app:update-settings" => {
                        if let Some(obj) = payload.as_object() {
                            for (k, v) in obj {
                                desktop_settings[k] = v.clone();
                            }
                        }
                        save_json_file(&desktop_cfg_path, &desktop_settings);
                        let _ = main_webview.evaluate_script(&emit_js("app:settings-changed", &desktop_settings));
                        reply_to(&role, &id, &desktop_settings, &launcher, &pet, &dock);
                    }
                    "app:hide-to-background" => {
                        main_window.set_visible(false);
                    }
                    "app:capture-screen" | "dock:capture-screen" => {
                        let b64 = capture_screen_png_base64();
                        reply_to(&role, &id, &json!({ "imageBase64": b64 }), &launcher, &pet, &dock);
                    }
                    "app:quit" => {
                        let _ = std::fs::remove_file(&instance_path);
                        *control_flow = ControlFlow::Exit;
                    }
                    // ---- Integrated Custom Titlebar / Frameless Window IPC ----
                    "win:minimize" => {
                        main_window.set_minimized(true);
                    }
                    "win:toggle-maximize" => {
                        let next = !main_window.is_maximized();
                        main_window.set_maximized(next);
                        main_was_maximized = next;
                        let _ = main_webview.evaluate_script(&emit_js(
                            "win:maximized-changed",
                            &json!({ "maximized": next }),
                        ));
                        reply_to(&role, &id, &json!({ "maximized": next }), &launcher, &pet, &dock);
                    }
                    "win:is-maximized" => {
                        reply_to(
                            &role,
                            &id,
                            &json!({ "maximized": main_window.is_maximized() }),
                            &launcher,
                            &pet,
                            &dock,
                        );
                    }
                    "win:start-drag" => {
                        if !main_window.is_maximized() {
                            let _ = main_window.drag_window();
                        }
                    }
                    "win:drag-resize" => {
                        if !main_window.is_maximized() {
                            let dir = match payload.as_str().unwrap_or("") {
                                "North" => Some(ResizeDirection::North),
                                "South" => Some(ResizeDirection::South),
                                "East" => Some(ResizeDirection::East),
                                "West" => Some(ResizeDirection::West),
                                "NorthWest" => Some(ResizeDirection::NorthWest),
                                "NorthEast" => Some(ResizeDirection::NorthEast),
                                "SouthWest" => Some(ResizeDirection::SouthWest),
                                "SouthEast" => Some(ResizeDirection::SouthEast),
                                _ => None,
                            };
                            if let Some(d) = dir {
                                let _ = main_window.drag_resize_window(d);
                            }
                        }
                    }
                    "win:close" => {
                        let keep_bg = desktop_settings
                            .get("closeToBackground")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(true);
                        if keep_bg {
                            main_window.set_visible(false);
                            if !bg_close_hint_shown {
                                bg_close_hint_shown = true;
                                send_native_os_notification(
                                    "ReadX 已转入后台常驻",
                                    "点击系统托盘（隐藏的图标）中的 ReadX 图标、重开应用或点击灵动岛可随时唤回窗口；右键托盘图标可退出。",
                                );
                            }
                        } else {
                            tray_handle.remove();
                            let _ = std::fs::remove_file(&instance_path);
                            *control_flow = ControlFlow::Exit;
                        }
                    }
                    "win:set-theme" => {
                        let is_dark = payload.as_str().unwrap_or("light") == "dark";
                        apply_window_appearance(get_hwnd(&main_window), is_dark);
                    }
                    // ---- Sync folder picker & DPAPI credentials ----
                    "sync:choose-folder" => {
                        let p = proxy.clone();
                        std::thread::spawn(move || {
                            let chosen = rfd::FileDialog::new().pick_folder().map(|d| d.display().to_string());
                            let _ = p.send_event(UserEvent::EvalMain(resolve_js(&id, &json!(chosen))));
                        });
                    }
                    "sync:get-nutstore-password" => {
                        let pw = load_nutstore_password(&data_root);
                        reply_to(&role, &id, &json!(pw), &launcher, &pet, &dock);
                    }
                    "sync:set-nutstore-password" => {
                        let pw = payload.as_str().unwrap_or("");
                        let ok = save_nutstore_password(&data_root, pw).is_ok();
                        reply_to(&role, &id, &json!(ok), &launcher, &pet, &dock);
                    }
                    // ---- Launcher IPC ----
                    "launcher:ready" => {
                        if let Some(ref mut l) = launcher {
                            l.ready = true;
                            let _ = main_webview.evaluate_script(&emit_js("launcher:request-catalog", &Value::Null));
                            if let Some((px, py)) = launcher_pending_show.take() {
                                if LAUNCHER_ENABLED.load(Ordering::Relaxed) {
                                    launcher_bounds = show_launcher_at(l, &main_webview, &launcher_catalog, px, py);
                                }
                            }
                        }
                    }
                    "launcher:catalog" => {
                        launcher_catalog = payload;
                        if LAUNCHER_VISIBLE.load(Ordering::Relaxed) {
                            if let Some(ref l) = launcher {
                                let _ = l.webview.evaluate_script(&emit_js(
                                    "launcher:event",
                                    &json!({ "type": "catalog", "catalog": launcher_catalog }),
                                ));
                            }
                        }
                    }
                    "launcher:activate" => {
                        LAUNCHER_VISIBLE.store(false, Ordering::Relaxed);
                        launcher_pending_show = None;
                        if let Some(ref l) = launcher {
                            let _ = l.webview.evaluate_script(&emit_js("launcher:event", &json!({ "type": "hide" })));
                            l.window.set_visible(false);
                        }
                        main_window.set_visible(true);
                        main_window.set_minimized(false);
                        main_window.set_focus();
                        let _ = main_webview.evaluate_script(&emit_js("launcher:navigate", &payload));
                    }
                    "launcher:dismiss" => {
                        LAUNCHER_VISIBLE.store(false, Ordering::Relaxed);
                        launcher_pending_show = None;
                        if let Some(ref l) = launcher {
                            let _ = l.webview.evaluate_script(&emit_js("launcher:event", &json!({ "type": "hide" })));
                            l.window.set_visible(false);
                        }
                    }
                    "launcher:get-enabled" => {
                        reply_to(&role, &id, &json!(LAUNCHER_ENABLED.load(Ordering::Relaxed)), &launcher, &pet, &dock);
                    }
                    "launcher:set-enabled" => {
                        let en = payload.as_bool().unwrap_or(true);
                        LAUNCHER_ENABLED.store(en, Ordering::Relaxed);
                        save_json_file(&launcher_cfg_path, &json!({ "enabled": en }));
                        if !en {
                            LAUNCHER_VISIBLE.store(false, Ordering::Relaxed);
                            launcher_pending_show = None;
                            launcher = None;
                        }
                        reply_to(&role, &id, &json!(en), &launcher, &pet, &dock);
                    }
                    // ---- Desktop Pet IPC ----
                    "pet:ready" => {
                        if let Some(ref p) = pet {
                            let _ = p.webview.evaluate_script(&emit_js(
                                "pet:host-event",
                                &json!({ "type": "settings", "settings": pet_settings }),
                            ));
                            if let Some(ref app_st) = latest_pet_app_state {
                                let _ = p.webview.evaluate_script(&emit_js(
                                    "pet:host-event",
                                    &json!({ "type": "appState", "state": app_st }),
                                ));
                            }
                        }
                    }
                    "pet:get-settings" => {
                        reply_to(&role, &id, &pet_settings, &launcher, &pet, &dock);
                    }
                    "pet:update-settings" => {
                        if let Some(obj) = payload.as_object() {
                            for (k, v) in obj {
                                pet_settings[k] = v.clone();
                            }
                        }
                        let en = pet_settings.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
                        let click_through = pet_settings.get("clickThrough").and_then(|v| v.as_bool()).unwrap_or(false);
                        PET_ENABLED.store(en, Ordering::Relaxed);
                        let (nw, nh) = pet_dims(&pet_settings);
                        if en {
                            if pet.is_none() {
                                if let Ok(ov) = spawn_pet_overlay(
                                    window_target,
                                    &mut web_context,
                                    &base_url,
                                    &token,
                                    proxy.clone(),
                                    &pet_settings,
                                    pet_pos,
                                ) {
                                    pet = Some(ov);
                                }
                            }
                            if let Some(ref p) = pet {
                                p.window.set_inner_size(PhysicalSize::new(nw as u32, nh as u32));
                                set_click_through(get_hwnd(&p.window), click_through);
                                p.window.set_visible(true);
                                let _ = p.webview.evaluate_script(&emit_js(
                                    "pet:host-event",
                                    &json!({ "type": "settings", "settings": pet_settings }),
                                ));
                            }
                        } else {
                            pet = None;
                        }
                        save_json_file(&pet_cfg_path, &pet_settings);
                        let _ = main_webview.evaluate_script(&emit_js("pet:settings-changed", &pet_settings));
                        reply_to(&role, &id, &pet_settings, &launcher, &pet, &dock);
                    }
                    "pet:move-to" => {
                        let x = payload.get("x").and_then(|v| v.as_i64()).unwrap_or(pet_pos.0 as i64) as i32;
                        let y = payload.get("y").and_then(|v| v.as_i64()).unwrap_or(pet_pos.1 as i64) as i32;
                        let (w, h) = pet_dims(&pet_settings);
                        let (nx, ny, peek) = clamp_pet_pos(x, y, w, h);
                        pet_pos = (nx, ny);
                        if let Some(ref p) = pet {
                            p.window.set_outer_position(PhysicalPosition::new(nx, ny));
                        }
                        pet_settings["x"] = json!(nx);
                        pet_settings["y"] = json!(ny);
                        pet_settings["peekEdge"] = json!(peek);
                        reply_to(&role, &id, &json!({ "x": nx, "y": ny, "peekEdge": peek }), &launcher, &pet, &dock);
                    }
                    "pet:begin-drag" => {
                        let (cx, cy) = get_cursor_pos();
                        pet_drag_offset = Some((cx - pet_pos.0, cy - pet_pos.1));
                        reply_to(&role, &id, &json!({ "x": pet_pos.0, "y": pet_pos.1 }), &launcher, &pet, &dock);
                    }
                    "pet:step-drag" => {
                        if let Some((ox, oy)) = pet_drag_offset {
                            let (cx, cy) = get_cursor_pos();
                            let (w, h) = pet_dims(&pet_settings);
                            let (nx, ny, peek) = clamp_pet_pos(cx - ox, cy - oy, w, h);
                            pet_pos = (nx, ny);
                            if let Some(ref p) = pet {
                                p.window.set_outer_position(PhysicalPosition::new(nx, ny));
                            }
                            reply_to(&role, &id, &json!({ "x": nx, "y": ny, "peekEdge": peek }), &launcher, &pet, &dock);
                        } else {
                            reply_to(&role, &id, &json!({ "x": pet_pos.0, "y": pet_pos.1 }), &launcher, &pet, &dock);
                        }
                    }
                    "pet:end-drag" => {
                        pet_drag_offset = None;
                        let (w, h) = pet_dims(&pet_settings);
                        let (nx, ny, peek) = clamp_pet_pos(pet_pos.0, pet_pos.1, w, h);
                        pet_pos = (nx, ny);
                        pet_settings["x"] = json!(nx);
                        pet_settings["y"] = json!(ny);
                        pet_settings["peekEdge"] = json!(peek);
                        save_json_file(&pet_cfg_path, &pet_settings);
                        if let Some(ref p) = pet {
                            let _ = p.webview.evaluate_script(&emit_js(
                                "pet:host-event",
                                &json!({ "type": "dragEnded", "x": nx, "y": ny, "peekEdge": peek }),
                            ));
                        }
                        reply_to(&role, &id, &json!({ "x": nx, "y": ny, "peekEdge": peek }), &launcher, &pet, &dock);
                    }
                    "pet:set-interactive" => {
                        let interactive = payload.as_bool().unwrap_or(true);
                        let force_through = pet_settings.get("clickThrough").and_then(|v| v.as_bool()).unwrap_or(false);
                        if let Some(ref p) = pet {
                            set_click_through(get_hwnd(&p.window), force_through || !interactive);
                        }
                    }
                    "pet:read-clipboard" => {
                        reply_to(&role, &id, &json!(read_clipboard_text()), &launcher, &pet, &dock);
                    }
                    "pet:navigate-main" => {
                        main_window.set_visible(true);
                        main_window.set_minimized(false);
                        main_window.set_focus();
                        let _ = main_webview.evaluate_script(&emit_js("pet:navigate-main", &payload));
                    }
                    "pet:library-updated" => {
                        let _ = main_webview.evaluate_script(&emit_js("pet:library-updated", &Value::Null));
                    }
                    "pet:publish-app-state" => {
                        latest_pet_app_state = Some(payload.clone());
                        if let Some(ref p) = pet {
                            let _ = p.webview.evaluate_script(&emit_js(
                                "pet:host-event",
                                &json!({ "type": "appState", "state": payload }),
                            ));
                        }
                    }
                    // ---- Full ZIP Backup / Restore IPC ----
                    "backup:prepare" => {
                        let action = payload.get("action").and_then(|v| v.as_str()).unwrap_or("create").to_string();
                        let chosen = if action == "restore" {
                            rfd::FileDialog::new().add_filter("ReadX Backup ZIP", &["zip"]).pick_file()
                        } else {
                            rfd::FileDialog::new()
                                .set_file_name("readx-backup.zip")
                                .add_filter("ReadX Backup ZIP", &["zip"])
                                .save_file()
                        };
                        if let Some(path) = chosen {
                            prepared_backup_path = Some((action, path));
                            reply_to(&role, &id, &json!(true), &launcher, &pet, &dock);
                        } else {
                            prepared_backup_path = None;
                            reply_to(&role, &id, &json!(false), &launcher, &pet, &dock);
                        }
                    }
                    "backup:cancel" => {
                        prepared_backup_path = None;
                        reply_to(&role, &id, &json!(true), &launcher, &pet, &dock);
                    }
                    "backup:run" => {
                        let action = payload.get("action").and_then(|v| v.as_str()).unwrap_or("create");
                        let browser_state = payload.get("browserState").and_then(|v| v.as_str()).unwrap_or("");
                        let ok = if let Some((prep_act, path)) = prepared_backup_path.take() {
                            if prep_act == action {
                                if action == "restore" {
                                    restore_full_backup_zip(&data_root, &path, &pending_browser_state_path).is_ok()
                                } else {
                                    create_full_backup_zip(&data_root, &path, browser_state).is_ok()
                                }
                            } else {
                                false
                            }
                        } else {
                            false
                        };
                        reply_to(&role, &id, &json!(ok), &launcher, &pet, &dock);
                    }
                    "backup:browser-state" => {
                        let s = std::fs::read_to_string(&pending_browser_state_path).ok();
                        reply_to(&role, &id, &json!(s), &launcher, &pet, &dock);
                    }
                    "backup:acknowledge" => {
                        let _ = std::fs::remove_file(&pending_browser_state_path);
                        reply_to(&role, &id, &json!(true), &launcher, &pet, &dock);
                    }
                    // ---- OS-Level Floating openSkydive Companion HUD IPC ----
                    "skydive:ready" => {
                        if let Some(ref mut hud) = skydive_hud {
                            hud.ready = true;
                            if hud.visible {
                                position_skydive_hud_top_center(&hud.window, hud.logical_w, hud.logical_h);
                                hud.window.set_visible(true);
                                hud.window.set_always_on_top(true);
                                let handoff = hud.pending_handoff_voice;
                                hud.pending_handoff_voice = false;
                                let _ = hud
                                    .webview
                                    .evaluate_script(&skydive_hud_visibility_js(true, handoff));
                            } else {
                                hud.pending_handoff_voice = false;
                                let _ = hud
                                    .webview
                                    .evaluate_script(&skydive_hud_visibility_js(false, false));
                            }
                        }
                    }
                    "skydive:open-hud" => {
                        let skydive_enabled = std::env::var("READX_ENABLE_SKYDIVE")
                            .ok()
                            .is_some_and(|v| matches!(v.trim(), "1" | "true" | "TRUE" | "yes"));
                        if !skydive_enabled {
                            return;
                        }
                        let handoff_voice = payload
                            .get("handoffVoice")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        if payload.get("minimizeMain").and_then(|v| v.as_bool()) == Some(true) {
                            main_window.set_minimized(true);
                        }
                        if skydive_hud.is_none() {
                            if let Ok(created) = spawn_skydive_hud_overlay(
                                window_target,
                                &mut web_context,
                                &base_url,
                                &token,
                                proxy.clone(),
                            ) {
                                skydive_hud = Some(created);
                            }
                        }
                        if let Some(ref mut hud) = skydive_hud {
                            hud.visible = true;
                            position_skydive_hud_top_center(&hud.window, hud.logical_w, hud.logical_h);
                            hud.window.set_visible(true);
                            hud.window.set_always_on_top(true);
                            if payload.get("focusHud").and_then(|v| v.as_bool()) != Some(false) {
                                hud.window.set_focus();
                            }
                            if hud.ready {
                                hud.pending_handoff_voice = false;
                                let _ = hud.webview.evaluate_script(
                                    &skydive_hud_visibility_js(true, handoff_voice),
                                );
                            } else {
                                hud.pending_handoff_voice = handoff_voice;
                            }
                        }
                    }
                    "skydive:close-hud" => {
                        if let Some(ref mut hud) = skydive_hud {
                            hud.visible = false;
                            hud.pending_handoff_voice = false;
                            hud.window.set_visible(false);
                            let _ = hud
                                .webview
                                .evaluate_script(&skydive_hud_visibility_js(false, false));
                        }
                    }
                    "skydive:resize-hud" => {
                        let w = payload.get("width").and_then(|v| v.as_f64()).unwrap_or(580.0).clamp(380.0, 760.0);
                        let h = payload.get("height").and_then(|v| v.as_f64()).unwrap_or(104.0).clamp(72.0, 280.0);
                        if let Some(ref mut hud) = skydive_hud {
                            hud.logical_w = w;
                            hud.logical_h = h;
                            position_skydive_hud_top_center(&hud.window, w, h);
                        }
                    }
                    "skydive:minimize-main" => {
                        main_window.set_minimized(true);
                    }
                    "skydive:focus-main" => {
                        if payload.get("closeHud").and_then(|v| v.as_bool()) == Some(true) {
                            if let Some(ref mut hud) = skydive_hud {
                                hud.visible = false;
                                hud.pending_handoff_voice = false;
                                hud.window.set_visible(false);
                                let _ = hud
                                    .webview
                                    .evaluate_script(&skydive_hud_visibility_js(false, false));
                            }
                        }
                        main_window.set_visible(true);
                        main_window.set_minimized(false);
                        main_window.set_focus();
                        let _ = main_webview.evaluate_script(&emit_js(
                            "app:navigate",
                            &json!({ "screen": "skydive" }),
                        ));
                    }
                    // ---- OS-Level Top-of-Screen Dynamic Island IPC ----
                    "island:ready" => {
                        if let Some(ref mut isl) = island {
                            isl.ready = true;
                            let _ = isl.webview.evaluate_script(&emit_js("island:metrics", &island_metrics_payload()));
                            if let Some(ref st) = latest_island_state {
                                let _ = isl.webview.evaluate_script(&emit_js("island:state", st));
                                let show = st.get("visible").and_then(|v| v.as_bool()).unwrap_or(false);
                                isl.visible = show;
                                isl.window.set_visible(show);
                                if show {
                                    isl.window.set_always_on_top(true);
                                }
                            }
                        }
                    }
                    "island:publish" => {
                        let show = payload.get("visible").and_then(|v| v.as_bool()).unwrap_or(false);
                        // 若当前正在展示灵枢后台提醒且主窗口发来 idle 隐藏脉冲，不要立刻冲掉后台提醒胶囊
                        let cur_is_alert = latest_island_state
                            .as_ref()
                            .and_then(|s| s.get("alert"))
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let incoming_working = payload.get("working").and_then(|v| v.as_bool()).unwrap_or(false);
                        if cur_is_alert && !show && !incoming_working {
                            return;
                        }
                        latest_island_state = Some(payload.clone());
                        if show && island.is_none() {
                            if let Ok(created) = spawn_island_overlay(
                                window_target,
                                &mut web_context,
                                &base_url,
                                &token,
                                proxy.clone(),
                            ) {
                                island = Some(created);
                            }
                        }
                        if let Some(ref mut isl) = island {
                            if isl.ready {
                                let _ = isl.webview.evaluate_script(&emit_js("island:state", &payload));
                                if show != isl.visible {
                                    isl.visible = show;
                                    isl.window.set_visible(show);
                                    if show {
                                        let notch = macos_native::detect_notch();
                                        let (dw, dh) = if notch.has_notch {
                                            (notch.notch_width + 96.0, notch.notch_height)
                                        } else {
                                            (320.0, 36.0)
                                        };
                                        position_island_top_center(&isl.window, dw, dh);
                                        isl.window.set_always_on_top(true);
                                    }
                                }
                            }
                        }
                    }
                    "island:resize" => {
                        let w = payload.get("width").and_then(|v| v.as_f64()).unwrap_or(340.0).clamp(180.0, 560.0);
                        let h = payload.get("height").and_then(|v| v.as_f64()).unwrap_or(48.0).clamp(28.0, 340.0);
                        if let Some(ref isl) = island {
                            position_island_top_center(&isl.window, w, h);
                        }
                    }
                    "island:stop" => {
                        let _ = main_webview.evaluate_script(&emit_js(
                            "island:command",
                            &json!({ "type": "stop", "scope": payload }),
                        ));
                    }
                    "island:dismiss" => {
                        if let Some(ref mut isl) = island {
                            isl.visible = false;
                            isl.window.set_visible(false);
                        }
                        latest_island_state = Some(json!({ "visible": false, "working": false, "done": false, "tasks": [] }));
                    }
                    "island:smart-capture" => {
                        if let Some(ref mut isl) = island {
                            isl.visible = false;
                            isl.window.set_visible(false);
                        }
                        latest_island_state = Some(json!({ "visible": false, "working": false, "done": false, "tasks": [] }));
                        main_window.set_visible(true);
                        main_window.set_minimized(false);
                        main_window.set_focus();
                        let _ = main_webview.evaluate_script(&emit_js(
                            "island:command",
                            &json!({ "type": "smart-capture", "payload": payload }),
                        ));
                    }
                    "island:focus-main" => {
                        main_window.set_visible(true);
                        main_window.set_minimized(false);
                        main_window.set_focus();
                        if payload.get("dismissAlert").and_then(|v| v.as_bool()) == Some(true) {
                            if let Some(ref mut isl) = island {
                                isl.visible = false;
                                isl.window.set_visible(false);
                            }
                            latest_island_state = Some(json!({ "visible": false, "working": false, "done": false, "tasks": [] }));
                        }
                        let _ = main_webview.evaluate_script(&emit_js(
                            "island:command",
                            &json!({ "type": "focus", "action": payload }),
                        ));
                    }
                    // ---- OS-Level Right-Edge Lingshu Quick-Chat Dock IPC ----
                    "dock:ready" => {
                        let show = desktop_settings
                            .get("dockEnabled")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(true);
                        let saved_seats = desktop_settings.get("dockSeats").cloned();
                        if let Some(ref mut d) = dock {
                            d.ready = true;
                            let _ = d.webview.evaluate_script(&emit_js("dock:theme", &json!(dock_theme)));
                            if let Some(ref seats) = saved_seats {
                                if seats.is_array() {
                                    let _ = d.webview.evaluate_script(&emit_js("dock:seats", seats));
                                }
                            }
                            d.visible = show;
                            position_dock_right_edge(&d.window, d.logical_w, d.logical_h, d.y_offset);
                            d.window.set_visible(show);
                            if show {
                                d.window.set_always_on_top(true);
                            }
                            if let Some(open_cmd) = pending_dock_open.take() {
                                d.visible = true;
                                d.window.set_visible(true);
                                d.window.set_always_on_top(true);
                                d.window.set_focus();
                                let _ = d.webview.evaluate_script(&emit_js("dock:command", &open_cmd));
                            }
                        }
                    }
                    "dock:resize" => {
                        let w = payload.get("width").and_then(|v| v.as_f64()).unwrap_or(88.0).clamp(72.0, 560.0);
                        let h = payload.get("height").and_then(|v| v.as_f64()).unwrap_or(216.0).clamp(140.0, 760.0);
                        let exp = payload.get("expanded").and_then(|v| v.as_bool());
                        if let Some(ref mut d) = dock {
                            d.logical_w = w;
                            d.logical_h = h;
                            if let Some(e) = exp {
                                d.expanded = e;
                            }
                            position_dock_right_edge(&d.window, w, h, d.y_offset);
                            if d.visible {
                                d.window.set_always_on_top(true);
                            }
                        }
                    }
                    "dock:set-expanded" => {
                        if let Some(ref mut d) = dock {
                            d.expanded = payload.as_bool().unwrap_or(false);
                        }
                    }
                    "dock:set-pinned" => {
                        if let Some(ref mut d) = dock {
                            d.pinned = payload.as_bool().unwrap_or(false);
                        }
                    }
                    "dock:set-seats" => {
                        let mut clean: Vec<String> = Vec::new();
                        if let Some(arr) = payload.as_array() {
                            for item in arr {
                                if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                                    if !clean.iter().any(|x| x == s) {
                                        clean.push(s.to_string());
                                    }
                                }
                            }
                        }
                        if clean.is_empty() {
                            clean.push("butler".to_string());
                        }
                        let seats_val = json!(clean);
                        desktop_settings["dockSeats"] = seats_val.clone();
                        save_json_file(&desktop_cfg_path, &desktop_settings);
                        if let Some(ref d) = dock {
                            if d.ready {
                                let _ = d.webview.evaluate_script(&emit_js("dock:seats", &seats_val));
                            }
                        }
                        let _ = main_webview.evaluate_script(&emit_js("dock:seats", &seats_val));
                        reply_to(&role, &id, &json!({ "seats": seats_val }), &launcher, &pet, &dock);
                    }
                    "dock:get-settings" => {
                        let enabled = desktop_settings
                            .get("dockEnabled")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(true);
                        let y_off = desktop_settings
                            .get("dockYOffset")
                            .and_then(|v| v.as_i64())
                            .unwrap_or(0);
                        let seats = desktop_settings
                            .get("dockSeats")
                            .filter(|v| v.is_array())
                            .cloned()
                            .unwrap_or_else(|| json!(["butler"]));
                        reply_to(&role, &id, &json!({ "enabled": enabled, "yOffset": y_off, "theme": dock_theme, "seats": seats }), &launcher, &pet, &dock);
                    }
                    "dock:set-visible" => {
                        let show = payload.as_bool().unwrap_or(true);
                        desktop_settings["dockEnabled"] = json!(show);
                        save_json_file(&desktop_cfg_path, &desktop_settings);
                        if show && dock.is_none() {
                            let y_off = desktop_settings
                                .get("dockYOffset")
                                .and_then(|v| v.as_i64())
                                .unwrap_or(0) as i32;
                            if let Ok(created) = spawn_dock_overlay(
                                window_target,
                                &mut web_context,
                                &base_url,
                                &token,
                                proxy.clone(),
                                y_off,
                            ) {
                                dock = Some(created);
                            }
                        }
                        if let Some(ref mut d) = dock {
                            if d.ready {
                                d.visible = show;
                                if show {
                                    position_dock_right_edge(&d.window, d.logical_w, d.logical_h, d.y_offset);
                                    d.window.set_visible(true);
                                    d.window.set_always_on_top(true);
                                } else {
                                    d.expanded = false;
                                    d.window.set_visible(false);
                                }
                            }
                        }
                        let st = json!({ "enabled": show });
                        let _ = main_webview.evaluate_script(&emit_js("dock:settings-changed", &st));
                        reply_to(&role, &id, &st, &launcher, &pet, &dock);
                    }
                    "dock:open-chat" => {
                        let bot_id = payload
                            .get("botId")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("butler")
                            .to_string();
                        let draft = payload
                            .get("draft")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let auto_send = payload
                            .get("autoSend")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);

                        let mut seats_vec: Vec<String> = desktop_settings
                            .get("dockSeats")
                            .and_then(|v| v.as_array())
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(|x| x.as_str().map(str::trim).filter(|s| !s.is_empty()).map(String::from))
                                    .collect()
                            })
                            .unwrap_or_else(|| vec!["butler".to_string()]);
                        if !seats_vec.iter().any(|x| x == &bot_id) {
                            seats_vec.insert(0, bot_id.clone());
                        }
                        let seats_val = json!(seats_vec);
                        desktop_settings["dockEnabled"] = json!(true);
                        desktop_settings["dockSeats"] = seats_val.clone();
                        save_json_file(&desktop_cfg_path, &desktop_settings);

                        if dock.is_none() {
                            let y_off = desktop_settings
                                .get("dockYOffset")
                                .and_then(|v| v.as_i64())
                                .unwrap_or(0) as i32;
                            if let Ok(created) = spawn_dock_overlay(
                                window_target,
                                &mut web_context,
                                &base_url,
                                &token,
                                proxy.clone(),
                                y_off,
                            ) {
                                dock = Some(created);
                            }
                        }

                        let cmd = json!({
                            "type": "open-chat",
                            "botId": bot_id,
                            "draft": draft,
                            "autoSend": auto_send,
                        });
                        if let Some(ref mut d) = dock {
                            if d.ready {
                                d.visible = true;
                                position_dock_right_edge(&d.window, d.logical_w, d.logical_h, d.y_offset);
                                d.window.set_visible(true);
                                d.window.set_always_on_top(true);
                                d.window.set_focus();
                                let _ = d.webview.evaluate_script(&emit_js("dock:seats", &seats_val));
                                let _ = d.webview.evaluate_script(&emit_js("dock:command", &cmd));
                            } else {
                                pending_dock_open = Some(cmd);
                            }
                        }
                        let _ = main_webview.evaluate_script(&emit_js("dock:seats", &seats_val));
                        let _ = main_webview.evaluate_script(&emit_js("dock:settings-changed", &json!({ "enabled": true })));
                        reply_to(&role, &id, &json!({ "ok": true, "botId": bot_id }), &launcher, &pet, &dock);
                    }
                    "dock:set-theme" => {
                        let t = payload.as_str().unwrap_or("light");
                        let norm = if t == "dark" { "dark" } else { "light" };
                        dock_theme = norm.to_string();
                        if let Some(ref d) = dock {
                            if d.ready {
                                let _ = d.webview.evaluate_script(&emit_js("dock:theme", &json!(norm)));
                            }
                        }
                    }
                    "dock:focus-main" => {
                        main_window.set_visible(true);
                        main_window.set_minimized(false);
                        main_window.set_focus();
                        let _ = main_webview.evaluate_script(&emit_js("app:navigate", &payload));
                    }
                    "dock:begin-drag-y" => {
                        let scale = dock.as_ref().map(|d| d.window.scale_factor().max(1.0)).unwrap_or(1.0);
                        let cur_y = payload
                            .get("screenY")
                            .and_then(|v| v.as_f64())
                            .filter(|v| v.is_finite())
                            .unwrap_or_else(|| get_cursor_pos().1 as f64 / scale);
                        let cur_off = dock.as_ref().map(|d| d.y_offset).unwrap_or(0);
                        dock_drag_start = Some((cur_y, cur_off));
                        reply_to(&role, &id, &json!({ "yOffset": cur_off }), &launcher, &pet, &dock);
                    }
                    "dock:step-drag-y" => {
                        if let Some((start_cy, start_off)) = dock_drag_start {
                            let scale = dock.as_ref().map(|d| d.window.scale_factor().max(1.0)).unwrap_or(1.0);
                            let cur_y = payload
                                .get("screenY")
                                .and_then(|v| v.as_f64())
                                .filter(|v| v.is_finite())
                                .unwrap_or_else(|| get_cursor_pos().1 as f64 / scale);
                            let max_off = dock
                                .as_ref()
                                .map(|d| dock_max_logical_offset(&d.window, d.logical_h))
                                .unwrap_or(460);
                            let delta = (cur_y - start_cy).round() as i32;
                            let next_off = (start_off + delta).clamp(-max_off, max_off);
                            if let Some(ref mut d) = dock {
                                d.y_offset = next_off;
                                position_dock_right_edge(&d.window, d.logical_w, d.logical_h, next_off);
                            }
                            reply_to(&role, &id, &json!({ "yOffset": next_off }), &launcher, &pet, &dock);
                        } else {
                            let cur_off = dock.as_ref().map(|d| d.y_offset).unwrap_or(0);
                            reply_to(&role, &id, &json!({ "yOffset": cur_off }), &launcher, &pet, &dock);
                        }
                    }
                    "dock:end-drag-y" => {
                        dock_drag_start = None;
                        let final_off = dock.as_ref().map(|d| d.y_offset).unwrap_or(0);
                        desktop_settings["dockYOffset"] = json!(final_off);
                        save_json_file(&desktop_cfg_path, &desktop_settings);
                        reply_to(&role, &id, &json!({ "yOffset": final_off }), &launcher, &pet, &dock);
                    }
                    // ---- Real GitHub Releases Auto-Updater IPC ----
                    "upd:get-status" => {
                        reply_to(&role, &id, &updater_state.get_status(), &launcher, &pet, &dock);
                    }
                    "upd:check" => {
                        let st = updater_state.clone();
                        let p = proxy.clone();
                        std::thread::spawn(move || {
                            let res = tokio::runtime::Builder::new_current_thread()
                                .enable_all()
                                .build()
                                .ok()
                                .map(|rt| rt.block_on(updater::check_for_updates(&st)))
                                .unwrap_or_else(|| json!({
                                    "state": "error",
                                    "currentVersion": updater::current_version(),
                                    "operation": "check",
                                    "message": "启动更新检查线程失败",
                                }));
                            let _ = p.send_event(UserEvent::EvalMain(emit_js("upd:status", &res)));
                            if !id.is_empty() {
                                let _ = p.send_event(UserEvent::EvalMain(resolve_js(&id, &res)));
                            }
                        });
                    }
                    "upd:download" => {
                        let st = updater_state.clone();
                        let p = proxy.clone();
                        std::thread::spawn(move || {
                            let p_prog = p.clone();
                            let res = tokio::runtime::Builder::new_current_thread()
                                .enable_all()
                                .build()
                                .ok()
                                .map(|rt| {
                                    rt.block_on(updater::download_update(&st, |prog| {
                                        let _ = p_prog.send_event(UserEvent::EvalMain(emit_js("upd:status", &prog)));
                                    }))
                                })
                                .unwrap_or_else(|| json!({
                                    "state": "error",
                                    "currentVersion": updater::current_version(),
                                    "operation": "download",
                                    "message": "启动更新下载线程失败",
                                }));
                            let _ = p.send_event(UserEvent::EvalMain(emit_js("upd:status", &res)));
                            if !id.is_empty() {
                                let _ = p.send_event(UserEvent::EvalMain(resolve_js(&id, &res)));
                            }
                        });
                    }
                    "upd:install" => {
                        match updater::launch_installer(&updater_state) {
                            Ok(res) => {
                                let _ = main_webview.evaluate_script(&emit_js("upd:status", &res));
                                reply_to(&role, &id, &res, &launcher, &pet, &dock);
                                let _ = proxy.send_event(UserEvent::QuitApp);
                            }
                            Err(e) => {
                                let mut err_st = updater_state.get_status();
                                err_st["state"] = json!("error");
                                err_st["operation"] = json!("install");
                                err_st["message"] = json!(e);
                                let _ = main_webview.evaluate_script(&emit_js("upd:status", &err_st));
                                reply_to(&role, &id, &err_st, &launcher, &pet, &dock);
                            }
                        }
                    }
                    // ---- Capture Protocol Registration ----
                    "capture:enable" => {
                        let ok = std::env::current_exe()
                            .map(|exe| register_capture_protocol(&exe))
                            .unwrap_or(false);
                        reply_to(&role, &id, &json!(ok), &launcher, &pet, &dock);
                    }
                    // ---- Local Markdown / PDF Document Open, Save-As & OS Association IPC ----
                    "file:open-dialog" => {
                        let multiple = payload
                            .get("multiple")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(true);
                        let filter_mode = payload
                            .get("filter")
                            .and_then(|v| v.as_str())
                            .unwrap_or("all")
                            .to_string();
                        let p = proxy.clone();
                        std::thread::spawn(move || {
                            let mut dlg = rfd::FileDialog::new();
                            match filter_mode.as_str() {
                                "md" => {
                                    dlg = dlg
                                        .add_filter("Markdown 文档 (*.md, *.markdown)", &["md", "markdown", "mdown", "mkd", "txt"])
                                        .add_filter("所有支持文档", &["md", "markdown", "pdf", "epub", "txt"]);
                                }
                                "pdf" => {
                                    dlg = dlg
                                        .add_filter("PDF 文档 (*.pdf)", &["pdf"])
                                        .add_filter("所有支持文档", &["pdf", "md", "markdown", "epub", "txt"]);
                                }
                                _ => {
                                    dlg = dlg
                                        .add_filter("ReadX 文档 (*.md, *.pdf, *.epub)", &["md", "markdown", "pdf", "epub", "txt"])
                                        .add_filter("Markdown 文档 (*.md)", &["md", "markdown", "mdown", "mkd", "txt"])
                                        .add_filter("PDF 文档 (*.pdf)", &["pdf"]);
                                }
                            }
                            let selected: Option<Vec<String>> = if multiple {
                                dlg.pick_files()
                                    .map(|list| list.into_iter().map(|fp| fp.display().to_string()).collect())
                            } else {
                                dlg.pick_file().map(|fp| vec![fp.display().to_string()])
                            };
                            let _ = p.send_event(UserEvent::EvalMain(resolve_js(&id, &json!(selected))));
                        });
                    }
                    "file:save-dialog" => {
                        let default_name = payload
                            .get("defaultName")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("document.md")
                            .to_string();
                        let fmt = payload
                            .get("format")
                            .and_then(|v| v.as_str())
                            .unwrap_or("md")
                            .to_string();
                        let initial_dir = payload
                            .get("directory")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(PathBuf::from);
                        let p = proxy.clone();
                        std::thread::spawn(move || {
                            let mut dlg = rfd::FileDialog::new().set_file_name(&default_name);
                            if let Some(dir) = initial_dir {
                                if dir.is_dir() {
                                    dlg = dlg.set_directory(&dir);
                                } else if let Some(parent) = dir.parent() {
                                    if parent.is_dir() {
                                        dlg = dlg.set_directory(parent);
                                    }
                                }
                            }
                            dlg = match fmt.as_str() {
                                "pdf" => dlg.add_filter("PDF 文档 (*.pdf)", &["pdf"]),
                                "txt" => dlg.add_filter("纯文本文档 (*.txt)", &["txt"]),
                                _ => dlg.add_filter("Markdown 文档 (*.md)", &["md", "markdown"]),
                            };
                            let chosen = dlg.save_file().map(|fp| fp.display().to_string());
                            let _ = p.send_event(UserEvent::EvalMain(resolve_js(&id, &json!(chosen))));
                        });
                    }
                    "file:register-associations" => {
                        let p = proxy.clone();
                        std::thread::spawn(move || {
                            let platform = std::env::consts::OS;
                            let (ok, message) = if cfg!(windows) {
                                let registered = std::env::current_exe()
                                    .map(|exe| register_document_associations(&exe))
                                    .unwrap_or(false);
                                if registered {
                                    (true, "已将 ReadX 注册为 .md 与 .pdf 的系统打开方式，现在可在文件右键「打开方式」中直接选择 ReadX。")
                                } else {
                                    (false, "写入系统文件关联未成功，请检查当前账户权限后重试。")
                                }
                            } else if cfg!(target_os = "macos") {
                                (true, "macOS 应用包已声明 Markdown 与 PDF 编辑支持，可在 Finder 文件「显示简介 -> 打开方式」中选择 ReadX。")
                            } else {
                                (true, "可通过命令行 `readx 文件路径.md` 或桌面环境「打开方式」使用 ReadX 打开 Markdown 与 PDF 文档。")
                            };
                            let res = json!({
                                "ok": ok,
                                "platform": platform,
                                "message": message,
                            });
                            let _ = p.send_event(UserEvent::EvalMain(resolve_js(&id, &res)));
                        });
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    });
}
