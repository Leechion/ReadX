#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bridges;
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
use tao::window::{Icon, Window, WindowBuilder};
use win32_native::{
    enumerate_monitors, get_cursor_pos, read_clipboard_text, register_capture_protocol,
    set_click_through, show_window_no_activate, start_hooks_into_proxy, DisplayRect,
    GlobalHookEvent, LAUNCHER_ENABLED, LAUNCHER_VISIBLE, PET_ENABLED,
};
use wry::{WebContext, WebView, WebViewBuilder};

const CHIEF_AVATAR_PNG: &[u8] = include_bytes!("../../../assets/readx-chief.png");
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
}

struct CliArgs {
    data_root: Option<PathBuf>,
    static_dir: Option<PathBuf>,
    port: Option<u16>,
    token: Option<String>,
    server_only: bool,
    devtools: bool,
}

fn parse_cli_args() -> CliArgs {
    let mut args = CliArgs {
        data_root: None,
        static_dir: None,
        port: None,
        token: None,
        server_only: false,
        devtools: cfg!(debug_assertions),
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
            _ => {
                i += 1;
            }
        }
    }
    args
}

fn load_window_icon() -> Option<Icon> {
    let img = image::load_from_memory(CHIEF_AVATAR_PNG).ok()?.into_rgba8();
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

fn position_island_top_center(win: &tao::window::Window, logical_w: f64, logical_h: f64) {
    let rects = enumerate_monitors();
    let area = rects.first().copied().unwrap_or(DisplayRect {
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
    });
    let scale = win.scale_factor().max(1.0);
    let phys_w = (logical_w * scale).round() as i32;
    let x = area.x + (area.width - phys_w) / 2;
    let y = area.y;
    win.set_inner_size(LogicalSize::new(logical_w, logical_h));
    win.set_outer_position(PhysicalPosition::new(x, y));
}

fn spawn_island_overlay(
    target: &tao::event_loop::EventLoopWindowTarget<UserEvent>,
    web_context: &mut WebContext,
    base_url: &str,
    token: &str,
    proxy: tao::event_loop::EventLoopProxy<UserEvent>,
) -> Result<IslandOverlay> {
    let init_w = 340.0;
    let init_h = 48.0;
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
    let token = cli.token.unwrap_or_else(generate_bearer_token);
    let preferred_port = cli.port.unwrap_or(if cli.server_only { 0 } else { DEFAULT_STABLE_PORT });

    let cfg = ServerConfig {
        host: "127.0.0.1".to_string(),
        port: preferred_port,
        data_root: data_root.clone(),
        static_dir: static_dir.clone(),
        token: token.clone(),
    };

    let (ready_tx, ready_rx) = mpsc::channel::<Result<std::net::SocketAddr>>();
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
                Ok((addr, _state, handle)) => {
                    let _ = ready_tx.send(Ok(addr));
                    let _ = handle.await;
                }
                Err(err) => {
                    let _ = ready_tx.send(Err(err));
                }
            }
        });
    });

    let addr = ready_rx
        .recv()
        .context("backend server thread exited before ready")??;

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

    let base_url = format!("http://127.0.0.1:{}/", addr.port());
    let local_dir = app_local_dir(&data_root);
    let _ = std::fs::create_dir_all(&local_dir);
    let launcher_cfg_path = local_dir.join("launcher-settings.json");
    let pet_cfg_path = local_dir.join("pet-settings.json");
    let pending_browser_state_path = local_dir.join("pending-browser-state.json");
    let diag_log_path = local_dir.join("webview.log");
    let _ = std::fs::write(&diag_log_path, format!("BOOT url={base_url}\n"));

    let launcher_init_enabled = load_json_file(&launcher_cfg_path, json!({ "enabled": true }))
        .get("enabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    LAUNCHER_ENABLED.store(launcher_init_enabled, Ordering::Relaxed);

    let mut pet_settings = load_json_file(&pet_cfg_path, default_pet_settings());
    let pet_init_enabled = pet_settings.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
    PET_ENABLED.store(pet_init_enabled, Ordering::Relaxed);

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    // 1. 主窗口（启动阶段仅构建主窗 1 个 WebView2，轮盘与桌宠改为按需懒加载，省约 175 MB 内存）
    let mut main_builder = WindowBuilder::new()
        .with_title("ReadX")
        .with_inner_size(LogicalSize::new(1440.0, 900.0))
        .with_min_inner_size(LogicalSize::new(1024.0, 660.0));
    if let Some(icon) = load_window_icon() {
        main_builder = main_builder.with_window_icon(Some(icon));
    }
    let main_window = main_builder.build(&event_loop).context("failed to build main window")?;

    let webview_dir = local_dir.join("webview2");
    let _ = std::fs::create_dir_all(&webview_dir);
    let mut web_context = WebContext::new(Some(webview_dir));

    let main_proxy = proxy.clone();
    let app_origin_prefix = base_url.clone();
    let main_webview: WebView = WebViewBuilder::with_web_context(&mut web_context)
        .with_url(&base_url)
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
    let mut latest_island_state: Option<Value> = None;

    // 启动全局底层 Win32 键盘/鼠标钩子（支持 Alt 长按呼出轮盘 + 桌宠键盘打字联动）
    start_hooks_into_proxy(proxy.clone(), UserEvent::Hook);

    let main_id = main_window.id();
    let mut launcher_catalog = json!({ "current": "library", "groups": [] });
    let mut launcher_origin = (0i32, 0i32);
    let mut launcher_bounds = (0i32, 0i32, 720i32, 720i32);

    let mut pet_drag_offset: Option<(i32, i32)> = None;
    let mut latest_pet_app_state: Option<Value> = None;
    let mut prepared_backup_path: Option<(String, PathBuf)> = None;

    event_loop.run(move |event, window_target, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent { window_id, event: WindowEvent::CloseRequested, .. } => {
                if window_id == main_id {
                    *control_flow = ControlFlow::Exit;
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
                    pet = None; // 关闭桌宠立即释放 WebView2 进程
                    let _ = main_webview.evaluate_script(&emit_js("pet:settings-changed", &pet_settings));
                } else if island.as_ref().is_some_and(|i| i.window.id() == window_id) {
                    if let Some(ref mut i) = island {
                        i.visible = false;
                        i.window.set_visible(false);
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
            }
            Event::UserEvent(UserEvent::EvalMain(js)) => {
                let _ = main_webview.evaluate_script(&js);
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
            },
            Event::UserEvent(UserEvent::IpcMessage { role, body }) => {
                let Ok(parsed) = serde_json::from_str::<Value>(&body) else { return };
                let id = parsed.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let kind = parsed.get("type").and_then(|v| v.as_str()).unwrap_or("");
                let payload = parsed.get("payload").cloned().unwrap_or(Value::Null);
                let reply_to = |role: &str, id: &str, val: &Value, launcher: &Option<LauncherOverlay>, pet: &Option<PetOverlay>| {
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
                        reply_to(&role, &id, &json!(pw), &launcher, &pet);
                    }
                    "sync:set-nutstore-password" => {
                        let pw = payload.as_str().unwrap_or("");
                        let ok = save_nutstore_password(&data_root, pw).is_ok();
                        reply_to(&role, &id, &json!(ok), &launcher, &pet);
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
                        reply_to(&role, &id, &json!(LAUNCHER_ENABLED.load(Ordering::Relaxed)), &launcher, &pet);
                    }
                    "launcher:set-enabled" => {
                        let en = payload.as_bool().unwrap_or(true);
                        LAUNCHER_ENABLED.store(en, Ordering::Relaxed);
                        save_json_file(&launcher_cfg_path, &json!({ "enabled": en }));
                        if !en {
                            LAUNCHER_VISIBLE.store(false, Ordering::Relaxed);
                            launcher_pending_show = None;
                            launcher = None; // 关闭轮盘即释放 WebView2 进程
                        }
                        reply_to(&role, &id, &json!(en), &launcher, &pet);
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
                        reply_to(&role, &id, &pet_settings, &launcher, &pet);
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
                            // 禁用桌宠时直接销毁 WebView2，释放约 105 MB 内存
                            pet = None;
                        }
                        save_json_file(&pet_cfg_path, &pet_settings);
                        let _ = main_webview.evaluate_script(&emit_js("pet:settings-changed", &pet_settings));
                        reply_to(&role, &id, &pet_settings, &launcher, &pet);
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
                        reply_to(&role, &id, &json!({ "x": nx, "y": ny, "peekEdge": peek }), &launcher, &pet);
                    }
                    "pet:begin-drag" => {
                        let (cx, cy) = get_cursor_pos();
                        pet_drag_offset = Some((cx - pet_pos.0, cy - pet_pos.1));
                        reply_to(&role, &id, &json!({ "x": pet_pos.0, "y": pet_pos.1 }), &launcher, &pet);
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
                            reply_to(&role, &id, &json!({ "x": nx, "y": ny, "peekEdge": peek }), &launcher, &pet);
                        } else {
                            reply_to(&role, &id, &json!({ "x": pet_pos.0, "y": pet_pos.1 }), &launcher, &pet);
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
                        reply_to(&role, &id, &json!({ "x": nx, "y": ny, "peekEdge": peek }), &launcher, &pet);
                    }
                    "pet:set-interactive" => {
                        let interactive = payload.as_bool().unwrap_or(true);
                        let force_through = pet_settings.get("clickThrough").and_then(|v| v.as_bool()).unwrap_or(false);
                        if let Some(ref p) = pet {
                            set_click_through(get_hwnd(&p.window), force_through || !interactive);
                        }
                    }
                    "pet:read-clipboard" => {
                        reply_to(&role, &id, &json!(read_clipboard_text()), &launcher, &pet);
                    }
                    "pet:navigate-main" => {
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
                            reply_to(&role, &id, &json!(true), &launcher, &pet);
                        } else {
                            prepared_backup_path = None;
                            reply_to(&role, &id, &json!(false), &launcher, &pet);
                        }
                    }
                    "backup:cancel" => {
                        prepared_backup_path = None;
                        reply_to(&role, &id, &json!(true), &launcher, &pet);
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
                        reply_to(&role, &id, &json!(ok), &launcher, &pet);
                    }
                    "backup:browser-state" => {
                        let s = std::fs::read_to_string(&pending_browser_state_path).ok();
                        reply_to(&role, &id, &json!(s), &launcher, &pet);
                    }
                    "backup:acknowledge" => {
                        let _ = std::fs::remove_file(&pending_browser_state_path);
                        reply_to(&role, &id, &json!(true), &launcher, &pet);
                    }
                    // ---- OS-Level Top-of-Screen Dynamic Island IPC ----
                    "island:ready" => {
                        if let Some(ref mut isl) = island {
                            isl.ready = true;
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
                                        position_island_top_center(&isl.window, 340.0, 48.0);
                                        isl.window.set_always_on_top(true);
                                    }
                                }
                            }
                        }
                    }
                    "island:resize" => {
                        let w = payload.get("width").and_then(|v| v.as_f64()).unwrap_or(340.0).clamp(180.0, 520.0);
                        let h = payload.get("height").and_then(|v| v.as_f64()).unwrap_or(48.0).clamp(36.0, 320.0);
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
                    "island:focus-main" => {
                        main_window.set_minimized(false);
                        main_window.set_focus();
                        let _ = main_webview.evaluate_script(&emit_js(
                            "island:command",
                            &json!({ "type": "focus", "action": payload }),
                        ));
                    }
                    // ---- Capture Protocol Registration ----
                    "capture:enable" => {
                        let ok = std::env::current_exe()
                            .map(|exe| register_capture_protocol(&exe))
                            .unwrap_or(false);
                        reply_to(&role, &id, &json!(ok), &launcher, &pet);
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    });
}
