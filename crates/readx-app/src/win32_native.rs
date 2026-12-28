//! 纯 Rust Win32 原生桌面集成层（零 Electron / 零 Node uiohook 依赖）
//!
//! 提供：
//! - 全局底层键盘/鼠标钩子（WH_KEYBOARD_LL / WH_MOUSE_LL）：支持按住 Alt 呼出轮盘、实时光标/滚轮追踪，以及桌宠实时键盘打字联动
//! - 窗口鼠标穿透（WS_EX_TRANSPARENT | WS_EX_LAYERED）与不抢焦点置顶弹出（SW_SHOWNOACTIVATE）
//! - 多显示器工作区枚举、原生 UTF-16 剪贴板读取、`readx-capture://` 协议注册

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use tao::event_loop::EventLoopProxy;

#[derive(Debug, Clone, Copy)]
pub struct DisplayRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone)]
pub enum GlobalHookEvent {
    AltHoldShow,
    AltRelease { x: i32, y: i32 },
    AltCancel,
    PointerMove { x: i32, y: i32 },
    MouseDown { x: i32, y: i32 },
    Wheel { delta: i32 },
    KeyPulse {
        vk: u32,
        key_id: String,
        label: String,
        hand: &'static str,
        row: i32,
        col: i32,
    },
    KeyRelease {
        vk: u32,
        key_id: String,
    },
    AltState {
        held: bool,
    },
    /// Feature #4: 全局快捷键 Alt+Shift+S 截屏问灵枢
    GlobalSnipHotkey,
    /// Feature #6: 全局快捷键 Alt+Shift+K 唤出跨源混合 Spotlight 搜索
    GlobalSpotlightHotkey,
}

pub enum TrayAction {
    ShowMain,
    OpenLab,
    Quit,
}

#[derive(Debug, Clone)]
pub struct TrayHandle {
    #[cfg(windows)]
    hwnd: isize,
}

impl TrayHandle {
    pub fn remove(&self) {
        #[cfg(windows)]
        {
            win_impl::remove_tray_window(self.hwnd);
        }
    }
}

pub static LAUNCHER_VISIBLE: AtomicBool = AtomicBool::new(false);
pub static LAUNCHER_ENABLED: AtomicBool = AtomicBool::new(true);
pub static PET_ENABLED: AtomicBool = AtomicBool::new(true);

pub fn register_capture_protocol(exe_path: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        let cmd_val = format!("\"{}\" \"%1\"", exe_path.display());
        let steps: &[&[&str]] = &[
            &["add", r"HKCU\Software\Classes\readx-capture", "/ve", "/d", "URL:ReadX Capture Protocol", "/f"],
            &["add", r"HKCU\Software\Classes\readx-capture", "/v", "URL Protocol", "/d", "", "/f"],
            &["add", r"HKCU\Software\Classes\readx-capture\shell\open\command", "/ve", "/d", &cmd_val, "/f"],
        ];
        for args in steps {
            let ok = Command::new("reg")
                .creation_flags(0x08000000)
                .args(*args)
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);
            if !ok {
                return false;
            }
        }
        true
    }
    #[cfg(not(windows))]
    {
        let _ = exe_path;
        false
    }
}

/// 在当前用户级注册表（`HKCU\Software\Classes`，无需管理员 UAC）注册 ReadX 作为 `.md` / `.markdown` / `.pdf` / `.epub` 的系统「打开方式」与编辑器。
pub fn register_document_associations(exe_path: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        let exe_str = exe_path.display().to_string();
        let cmd_val = format!("\"{exe_str}\" \"%1\"");
        let icon_val = format!("\"{exe_str}\",0");
        let exe_name = exe_path
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("readx.exe");
        let app_key = format!(r"HKCU\Software\Classes\Applications\{exe_name}");
        let app_open_cmd = format!(r"{app_key}\shell\open\command");
        let app_types = format!(r"{app_key}\SupportedTypes");

        let steps: Vec<Vec<String>> = vec![
            vec!["add".into(), app_key.clone(), "/v".into(), "FriendlyAppName".into(), "/d".into(), "ReadX 文档阅读与编辑器".into(), "/f".into()],
            vec!["add".into(), app_open_cmd, "/ve".into(), "/d".into(), cmd_val.clone(), "/f".into()],
            vec!["add".into(), app_types.clone(), "/v".into(), ".md".into(), "/d".into(), "".into(), "/f".into()],
            vec!["add".into(), app_types.clone(), "/v".into(), ".markdown".into(), "/d".into(), "".into(), "/f".into()],
            vec!["add".into(), app_types.clone(), "/v".into(), ".pdf".into(), "/d".into(), "".into(), "/f".into()],
            vec!["add".into(), app_types, "/v".into(), ".epub".into(), "/d".into(), "".into(), "/f".into()],
            // ReadX.Markdown ProgID
            vec!["add".into(), r"HKCU\Software\Classes\ReadX.Markdown".into(), "/ve".into(), "/d".into(), "Markdown 文档 (ReadX)".into(), "/f".into()],
            vec!["add".into(), r"HKCU\Software\Classes\ReadX.Markdown\DefaultIcon".into(), "/ve".into(), "/d".into(), icon_val.clone(), "/f".into()],
            vec!["add".into(), r"HKCU\Software\Classes\ReadX.Markdown\shell\open\command".into(), "/ve".into(), "/d".into(), cmd_val.clone(), "/f".into()],
            // ReadX.PDF ProgID
            vec!["add".into(), r"HKCU\Software\Classes\ReadX.PDF".into(), "/ve".into(), "/d".into(), "PDF 文档 (ReadX)".into(), "/f".into()],
            vec!["add".into(), r"HKCU\Software\Classes\ReadX.PDF\DefaultIcon".into(), "/ve".into(), "/d".into(), icon_val, "/f".into()],
            vec!["add".into(), r"HKCU\Software\Classes\ReadX.PDF\shell\open\command".into(), "/ve".into(), "/d".into(), cmd_val, "/f".into()],
            // OpenWithProgids（保留用户原有默认程序，同时让右键「打开方式」与系统默认应用列表直接出现 ReadX）
            vec!["add".into(), r"HKCU\Software\Classes\.md\OpenWithProgids".into(), "/v".into(), "ReadX.Markdown".into(), "/t".into(), "REG_NONE".into(), "/f".into()],
            vec!["add".into(), r"HKCU\Software\Classes\.markdown\OpenWithProgids".into(), "/v".into(), "ReadX.Markdown".into(), "/t".into(), "REG_NONE".into(), "/f".into()],
            vec!["add".into(), r"HKCU\Software\Classes\.pdf\OpenWithProgids".into(), "/v".into(), "ReadX.PDF".into(), "/t".into(), "REG_NONE".into(), "/f".into()],
        ];

        let mut all_ok = true;
        for args in &steps {
            let ok = Command::new("reg")
                .creation_flags(0x08000000)
                .args(args)
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);
            if !ok {
                all_ok = false;
            }
        }
        all_ok
    }
    #[cfg(not(windows))]
    {
        let _ = exe_path;
        false
    }
}

#[cfg(windows)]
mod win_impl {
    use super::*;
    use std::sync::Mutex;
    use std::time::{Duration, Instant};
    use windows::core::BOOL;
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_USE_IMMERSIVE_DARK_MODE,
        DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
    };
    use windows::Win32::Graphics::Gdi::{EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO};
    use windows::Win32::System::DataExchange::{CloseClipboard, GetClipboardData, OpenClipboard};
    use windows::Win32::System::Memory::{GlobalLock, GlobalUnlock};
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_CONTROL, VK_LCONTROL, VK_LMENU, VK_LSHIFT, VK_LWIN, VK_MENU, VK_RCONTROL, VK_RMENU, VK_RSHIFT, VK_RWIN, VK_SHIFT};
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, DispatchMessageW, GetCursorPos, GetMessageW, GetWindowLongPtrW,
        SetWindowLongPtrW, SetWindowPos, SetWindowsHookExW, ShowWindow, TranslateMessage,
        GWL_EXSTYLE, HHOOK, HWND_TOPMOST, KBDLLHOOKSTRUCT, MSG, MSLLHOOKSTRUCT, SWP_NOACTIVATE,
        SWP_NOMOVE, SWP_NOSIZE, SW_SHOWNOACTIVATE, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN,
        WM_KEYUP, WM_LBUTTONDOWN, WM_MOUSEWHEEL, WM_MOUSEMOVE, WM_RBUTTONDOWN, WM_SYSKEYDOWN,
        WM_SYSKEYUP, WS_EX_LAYERED, WS_EX_TRANSPARENT,
    };

    const CF_UNICODETEXT: u32 = 13;

    pub fn get_cursor_pos() -> (i32, i32) {
        let mut pt = POINT::default();
        unsafe {
            let _ = GetCursorPos(&mut pt);
        }
        (pt.x, pt.y)
    }

    pub fn enumerate_monitors() -> Vec<DisplayRect> {
        unsafe extern "system" fn cb(
            hmon: HMONITOR,
            _hdc: HDC,
            _rc: *mut RECT,
            lparam: LPARAM,
        ) -> BOOL {
            let list = &mut *(lparam.0 as *mut Vec<DisplayRect>);
            let mut info = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if GetMonitorInfoW(hmon, &mut info).as_bool() {
                let r = info.rcWork;
                list.push(DisplayRect {
                    x: r.left,
                    y: r.top,
                    width: r.right - r.left,
                    height: r.bottom - r.top,
                });
            }
            BOOL(1)
        }
        let mut rects: Vec<DisplayRect> = Vec::new();
        unsafe {
            let _ = EnumDisplayMonitors(
                None,
                None,
                Some(cb),
                LPARAM(&mut rects as *mut Vec<DisplayRect> as isize),
            );
        }
        if rects.is_empty() {
            rects.push(DisplayRect { x: 0, y: 0, width: 1920, height: 1040 });
        }
        rects
    }

    /// 为无边框主窗口启用 Windows 11 原生圆角、深浅色边框及沉浸式暗色模式。
    /// 在不支持 DWM 新属性的 Windows 10 上会自动忽略并返回，无副作用。
    pub fn apply_window_appearance(hwnd_raw: isize, dark: bool) {
        if hwnd_raw == 0 {
            return;
        }
        unsafe {
            let hwnd = HWND(hwnd_raw as *mut _);
            let corner_pref = DWMWCP_ROUND;
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                &corner_pref as *const _ as *const _,
                std::mem::size_of_val(&corner_pref) as u32,
            );
            let dark_flag: i32 = if dark { 1 } else { 0 };
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_USE_IMMERSIVE_DARK_MODE,
                &dark_flag as *const _ as *const _,
                std::mem::size_of_val(&dark_flag) as u32,
            );
            // COLORREF 为 0x00BBGGRR：浅色 #E2E5E9 / 深色 #27272A
            let border = if dark {
                COLORREF(0x002A2727)
            } else {
                COLORREF(0x00E9E5E2)
            };
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_BORDER_COLOR,
                &border as *const _ as *const _,
                std::mem::size_of_val(&border) as u32,
            );
        }
    }

    pub fn set_click_through(hwnd_raw: isize, enabled: bool) {
        let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);
        unsafe {
            let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let next = if enabled {
                style | (WS_EX_LAYERED.0 as isize) | (WS_EX_TRANSPARENT.0 as isize)
            } else {
                style & !(WS_EX_TRANSPARENT.0 as isize)
            };
            let _ = SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next);
        }
    }

    pub fn show_window_no_activate(hwnd_raw: isize) {
        let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);
        unsafe {
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            let _ = SetWindowPos(
                hwnd,
                Some(HWND_TOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
        }
    }

    pub fn read_clipboard_text() -> String {
        unsafe {
            if OpenClipboard(None).is_err() {
                return String::new();
            }
            let result = (|| {
                let handle = GetClipboardData(CF_UNICODETEXT).ok()?;
                let ptr = GlobalLock(windows::Win32::Foundation::HGLOBAL(handle.0)) as *const u16;
                if ptr.is_null() {
                    return None;
                }
                let mut len = 0usize;
                while *ptr.add(len) != 0 && len < 65536 {
                    len += 1;
                }
                let slice = std::slice::from_raw_parts(ptr, len);
                let text = String::from_utf16_lossy(slice);
                let _ = GlobalUnlock(windows::Win32::Foundation::HGLOBAL(handle.0));
                Some(text)
            })();
            let _ = CloseClipboard();
            result.unwrap_or_default()
        }
    }

    struct HookState {
        emit: Box<dyn Fn(GlobalHookEvent) + Send + Sync>,
        alt_down_since: Option<Instant>,
        alt_shown: bool,
        alt_cancelled: bool,
        last_move: Instant,
    }

    static HOOK_STATE: OnceLock<Mutex<HookState>> = OnceLock::new();

    fn vk_to_pet_key(vk: u32) -> (String, String, &'static str, i32, i32) {
        match vk {
            0x41..=0x5A => {
                let ch = (vk as u8) as char;
                let left = matches!(ch, 'Q' | 'W' | 'E' | 'R' | 'T' | 'A' | 'S' | 'D' | 'F' | 'G' | 'Z' | 'X' | 'C' | 'V' | 'B');
                let row = match ch {
                    'Q' | 'W' | 'E' | 'R' | 'T' | 'Y' | 'U' | 'I' | 'O' | 'P' => 1,
                    'A' | 'S' | 'D' | 'F' | 'G' | 'H' | 'J' | 'K' | 'L' => 2,
                    _ => 3,
                };
                (format!("Key{ch}"), ch.to_string(), if left { "left" } else { "right" }, row, (vk - 0x41) as i32 % 10)
            }
            0x30..=0x39 => {
                let d = (vk as u8) as char;
                let left = matches!(d, '1' | '2' | '3' | '4' | '5');
                (format!("Digit{d}"), d.to_string(), if left { "left" } else { "right" }, 0, (vk - 0x30) as i32)
            }
            0x20 => ("Space".into(), "Space".into(), "right", 4, 4),
            0x0D => ("Enter".into(), "Enter".into(), "right", 2, 10),
            0x08 => ("Backspace".into(), "Back".into(), "right", 0, 11),
            0x09 => ("Tab".into(), "Tab".into(), "left", 1, 0),
            0x1B => ("Escape".into(), "Esc".into(), "left", 0, 0),
            _ => (format!("VK_{vk}"), "·".into(), if vk % 2 == 0 { "left" } else { "right" }, 2, 5),
        }
    }

    fn is_other_modifier_down() -> bool {
        unsafe {
            let down = |vk: u16| (GetAsyncKeyState(vk as i32) as u16 & 0x8000) != 0;
            down(VK_CONTROL.0)
                || down(VK_LCONTROL.0)
                || down(VK_RCONTROL.0)
                || down(VK_SHIFT.0)
                || down(VK_LSHIFT.0)
                || down(VK_RSHIFT.0)
                || down(VK_LWIN.0)
                || down(VK_RWIN.0)
        }
    }

    unsafe extern "system" fn kb_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 {
            let kb = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
            let vk = kb.vkCode;
            let msg = wparam.0 as u32;
            let is_down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
            let is_up = msg == WM_KEYUP || msg == WM_SYSKEYUP;
            let is_alt = vk == VK_MENU.0 as u32 || vk == VK_LMENU.0 as u32 || vk == VK_RMENU.0 as u32;

            if let Some(lock) = HOOK_STATE.get() {
                if let Ok(mut st) = lock.try_lock() {
                    if is_alt {
                        if is_down {
                            if st.alt_down_since.is_none() {
                                st.alt_down_since = Some(Instant::now());
                                st.alt_shown = false;
                                st.alt_cancelled = is_other_modifier_down();
                                if PET_ENABLED.load(Ordering::Relaxed) {
                                    (st.emit)(GlobalHookEvent::AltState { held: true });
                                }
                            }
                        } else if is_up {
                            let was_shown = st.alt_shown;
                            st.alt_down_since = None;
                            st.alt_shown = false;
                            st.alt_cancelled = false;
                            if PET_ENABLED.load(Ordering::Relaxed) {
                                (st.emit)(GlobalHookEvent::AltState { held: false });
                            }
                            if was_shown {
                                let (x, y) = get_cursor_pos();
                                (st.emit)(GlobalHookEvent::AltRelease { x, y });
                            }
                        }
                    } else if is_down {
                        // 检查全局组合热键：Alt+Shift+S（截屏问灵枢）/ Alt+Shift+K（全局 Spotlight）
                        let alt_down = st.alt_down_since.is_some()
                            || (GetAsyncKeyState(VK_MENU.0 as i32) as u16 & 0x8000) != 0;
                        let shift_down = (GetAsyncKeyState(VK_SHIFT.0 as i32) as u16 & 0x8000) != 0;
                        if alt_down && shift_down && (vk == 0x53 || vk == 0x4B) {
                            st.alt_cancelled = true;
                            if st.alt_shown {
                                st.alt_shown = false;
                                (st.emit)(GlobalHookEvent::AltCancel);
                            }
                            if vk == 0x53 {
                                (st.emit)(GlobalHookEvent::GlobalSnipHotkey);
                            } else {
                                (st.emit)(GlobalHookEvent::GlobalSpotlightHotkey);
                            }
                        } else if st.alt_down_since.is_some() {
                            st.alt_cancelled = true;
                            if st.alt_shown {
                                st.alt_shown = false;
                                (st.emit)(GlobalHookEvent::AltCancel);
                            }
                        }
                        if PET_ENABLED.load(Ordering::Relaxed) {
                            let (key_id, label, hand, row, col) = vk_to_pet_key(vk);
                            (st.emit)(GlobalHookEvent::KeyPulse { vk, key_id, label, hand, row, col });
                        }
                    } else if is_up && PET_ENABLED.load(Ordering::Relaxed) {
                        let (key_id, _, _, _, _) = vk_to_pet_key(vk);
                        (st.emit)(GlobalHookEvent::KeyRelease { vk, key_id });
                    }
                }
            }
        }
        CallNextHookEx(Some(HHOOK::default()), code, wparam, lparam)
    }

    unsafe extern "system" fn mouse_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 && LAUNCHER_VISIBLE.load(Ordering::Relaxed) {
            let ms = &*(lparam.0 as *const MSLLHOOKSTRUCT);
            let msg = wparam.0 as u32;
            if let Some(lock) = HOOK_STATE.get() {
                if let Ok(mut st) = lock.try_lock() {
                    match msg {
                        WM_MOUSEMOVE => {
                            if st.last_move.elapsed() >= Duration::from_millis(16) {
                                st.last_move = Instant::now();
                                (st.emit)(GlobalHookEvent::PointerMove { x: ms.pt.x, y: ms.pt.y });
                            }
                        }
                        WM_LBUTTONDOWN | WM_RBUTTONDOWN => {
                            (st.emit)(GlobalHookEvent::MouseDown { x: ms.pt.x, y: ms.pt.y });
                        }
                        WM_MOUSEWHEEL => {
                            let raw = ((ms.mouseData >> 16) & 0xFFFF) as i16;
                            let delta = if raw > 0 { -1 } else { 1 };
                            (st.emit)(GlobalHookEvent::Wheel { delta });
                        }
                        _ => {}
                    }
                }
            }
        }
        CallNextHookEx(Some(HHOOK::default()), code, wparam, lparam)
    }

    pub fn start_global_hooks<F>(emit: F)
    where
        F: Fn(GlobalHookEvent) + Send + Sync + 'static,
    {
        let _ = HOOK_STATE.set(Mutex::new(HookState {
            emit: Box::new(emit),
            alt_down_since: None,
            alt_shown: false,
            alt_cancelled: false,
            last_move: Instant::now(),
        }));

        // Alt 长按 240ms 检测器线程
        std::thread::spawn(|| loop {
            std::thread::sleep(Duration::from_millis(35));
            if !LAUNCHER_ENABLED.load(Ordering::Relaxed) {
                continue;
            }
            if let Some(lock) = HOOK_STATE.get() {
                if let Ok(mut st) = lock.lock() {
                    if let Some(since) = st.alt_down_since {
                        if !st.alt_shown && !st.alt_cancelled && since.elapsed() >= Duration::from_millis(240) {
                            if !is_other_modifier_down() {
                                st.alt_shown = true;
                                (st.emit)(GlobalHookEvent::AltHoldShow);
                            } else {
                                st.alt_cancelled = true;
                            }
                        }
                    }
                }
            }
        });

        // Win32 底层全局键盘/鼠标钩子消息泵线程
        std::thread::spawn(|| unsafe {
            let _kb = SetWindowsHookExW(WH_KEYBOARD_LL, Some(kb_hook), None, 0);
            let _ms = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook), None, 0);
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        });
    }

    const WM_TRAY_CALLBACK: u32 = windows::Win32::UI::WindowsAndMessaging::WM_USER + 0x52;
    const TRAY_ICON_ID: u32 = 1;
    const MENU_ID_SHOW: usize = 1001;
    const MENU_ID_LAB: usize = 1002;
    const MENU_ID_QUIT: usize = 1003;

    struct TrayState {
        emit: Box<dyn Fn(TrayAction) + Send + Sync>,
        taskbar_created_msg: u32,
        hwnd_raw: isize,
        hicon_raw: isize,
        added: bool,
    }

    static TRAY_STATE: OnceLock<Mutex<TrayState>> = OnceLock::new();

    fn copy_utf16_fixed<const N: usize>(dst: &mut [u16; N], text: &str) {
        dst.fill(0);
        for (i, unit) in text.encode_utf16().take(N.saturating_sub(1)).enumerate() {
            dst[i] = unit;
        }
    }

    fn build_tray_nid(hwnd_raw: isize, hicon_raw: isize) -> windows::Win32::UI::Shell::NOTIFYICONDATAW {
        use windows::Win32::UI::Shell::{NOTIFYICONDATAW, NIF_ICON, NIF_MESSAGE, NIF_TIP};
        use windows::Win32::UI::WindowsAndMessaging::HICON;
        let mut nid = NOTIFYICONDATAW {
            cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32,
            hWnd: HWND(hwnd_raw as *mut core::ffi::c_void),
            uID: TRAY_ICON_ID,
            uFlags: NIF_MESSAGE | NIF_ICON | NIF_TIP,
            uCallbackMessage: WM_TRAY_CALLBACK,
            hIcon: HICON(hicon_raw as *mut core::ffi::c_void),
            ..Default::default()
        };
        copy_utf16_fixed(&mut nid.szTip, "ReadX - 后台运行中（点击唤回）");
        nid
    }

    unsafe fn add_tray_icon(st: &mut TrayState) {
        use windows::Win32::UI::Shell::{Shell_NotifyIconW, NIM_ADD, NIM_MODIFY};
        let nid = build_tray_nid(st.hwnd_raw, st.hicon_raw);
        if st.added {
            let ok = Shell_NotifyIconW(NIM_MODIFY, &nid).as_bool();
            if !ok {
                st.added = Shell_NotifyIconW(NIM_ADD, &nid).as_bool();
            }
        } else {
            st.added = Shell_NotifyIconW(NIM_ADD, &nid).as_bool();
        }
    }

    unsafe fn delete_tray_icon(st: &mut TrayState) {
        use windows::Win32::UI::Shell::{Shell_NotifyIconW, NIM_DELETE};
        if st.added {
            let nid = build_tray_nid(st.hwnd_raw, st.hicon_raw);
            let _ = Shell_NotifyIconW(NIM_DELETE, &nid);
            st.added = false;
        }
    }

    unsafe fn show_tray_context_menu(hwnd: HWND) {
        use windows::core::w;
        use windows::Win32::UI::WindowsAndMessaging::{
            AppendMenuW, CreatePopupMenu, DestroyMenu, GetCursorPos, PostMessageW,
            SetForegroundWindow, TrackPopupMenu, MF_SEPARATOR, MF_STRING, TPM_BOTTOMALIGN,
            TPM_LEFTALIGN, TPM_RIGHTBUTTON, WM_NULL,
        };
        let Ok(menu) = CreatePopupMenu() else {
            return;
        };
        let _ = AppendMenuW(menu, MF_STRING, MENU_ID_SHOW, w!("显示 ReadX"));
        let _ = AppendMenuW(menu, MF_STRING, MENU_ID_LAB, w!("打开 ReadX Lab"));
        let _ = AppendMenuW(menu, MF_SEPARATOR, 0, windows::core::PCWSTR::null());
        let _ = AppendMenuW(menu, MF_STRING, MENU_ID_QUIT, w!("退出 ReadX"));

        let mut pt = POINT::default();
        let _ = GetCursorPos(&mut pt);
        let _ = SetForegroundWindow(hwnd);
        let _ = TrackPopupMenu(
            menu,
            TPM_LEFTALIGN | TPM_BOTTOMALIGN | TPM_RIGHTBUTTON,
            pt.x,
            pt.y,
            Some(0),
            hwnd,
            None,
        );
        let _ = PostMessageW(Some(hwnd), WM_NULL, WPARAM(0), LPARAM(0));
        let _ = DestroyMenu(menu);
    }

    unsafe extern "system" fn tray_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        use windows::Win32::UI::WindowsAndMessaging::{
            DefWindowProcW, DestroyWindow, PostQuitMessage, WM_CLOSE, WM_COMMAND, WM_CONTEXTMENU,
            WM_DESTROY, WM_LBUTTONDBLCLK, WM_LBUTTONUP, WM_RBUTTONUP,
        };

        let taskbar_msg = TRAY_STATE
            .get()
            .and_then(|lock| lock.lock().ok().map(|st| st.taskbar_created_msg))
            .unwrap_or(0);

        if taskbar_msg != 0 && msg == taskbar_msg {
            if let Some(lock) = TRAY_STATE.get() {
                if let Ok(mut st) = lock.lock() {
                    st.added = false;
                    add_tray_icon(&mut st);
                }
            }
            return LRESULT(0);
        }

        match msg {
            WM_TRAY_CALLBACK => {
                let mouse_msg = (lparam.0 & 0xffff) as u32;
                match mouse_msg {
                    WM_LBUTTONUP | WM_LBUTTONDBLCLK => {
                        if let Some(lock) = TRAY_STATE.get() {
                            if let Ok(st) = lock.lock() {
                                (st.emit)(TrayAction::ShowMain);
                            }
                        }
                    }
                    WM_RBUTTONUP | WM_CONTEXTMENU => {
                        show_tray_context_menu(hwnd);
                    }
                    _ => {}
                }
                LRESULT(0)
            }
            WM_COMMAND => {
                let id = wparam.0 & 0xffff;
                let action = match id {
                    MENU_ID_SHOW => Some(TrayAction::ShowMain),
                    MENU_ID_LAB => Some(TrayAction::OpenLab),
                    MENU_ID_QUIT => Some(TrayAction::Quit),
                    _ => None,
                };
                if let Some(act) = action {
                    if let Some(lock) = TRAY_STATE.get() {
                        if let Ok(st) = lock.lock() {
                            (st.emit)(act);
                        }
                    }
                }
                LRESULT(0)
            }
            WM_CLOSE => {
                if let Some(lock) = TRAY_STATE.get() {
                    if let Ok(mut st) = lock.lock() {
                        delete_tray_icon(&mut st);
                    }
                }
                let _ = DestroyWindow(hwnd);
                LRESULT(0)
            }
            WM_DESTROY => {
                if let Some(lock) = TRAY_STATE.get() {
                    if let Ok(mut st) = lock.lock() {
                        delete_tray_icon(&mut st);
                    }
                }
                PostQuitMessage(0);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    pub fn remove_tray_window(hwnd_raw: isize) {
        if hwnd_raw == 0 {
            return;
        }
        use windows::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_CLOSE};
        if let Some(lock) = TRAY_STATE.get() {
            if let Ok(mut st) = lock.lock() {
                unsafe {
                    delete_tray_icon(&mut st);
                }
            }
        }
        let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);
        unsafe {
            let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
        }
    }

    pub fn start_system_tray<F>(emit: F) -> TrayHandle
    where
        F: Fn(TrayAction) + Send + Sync + 'static,
    {
        use windows::core::{w, PCWSTR};
        use windows::Win32::Foundation::HINSTANCE;
        use windows::Win32::System::LibraryLoader::GetModuleHandleW;
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, LoadIconW, LoadImageW, RegisterClassW, RegisterWindowMessageW,
            HICON, IDI_APPLICATION, IMAGE_ICON, LR_DEFAULTSIZE, WINDOW_STYLE, WNDCLASSW,
            WS_EX_TOOLWINDOW,
        };

        let (tx, rx) = std::sync::mpsc::channel::<isize>();
        std::thread::spawn(move || unsafe {
            let hmod = match GetModuleHandleW(None) {
                Ok(m) => m,
                Err(_) => {
                    let _ = tx.send(0);
                    return;
                }
            };
            let hinst = HINSTANCE(hmod.0);
            let class_name = w!("ReadXTrayMessageWindow");
            let wc = WNDCLASSW {
                lpfnWndProc: Some(tray_wnd_proc),
                hInstance: hinst,
                lpszClassName: class_name,
                ..Default::default()
            };
            let _ = RegisterClassW(&wc);

            // Use a hidden top-level tool window (not HWND_MESSAGE) so it receives TaskbarCreated broadcasts.
            let Ok(hwnd) = CreateWindowExW(
                WS_EX_TOOLWINDOW,
                class_name,
                w!("ReadXTray"),
                WINDOW_STYLE(0),
                0,
                0,
                0,
                0,
                None,
                None,
                Some(hinst),
                None,
            ) else {
                let _ = tx.send(0);
                return;
            };

            let hicon = LoadImageW(
                Some(hinst),
                PCWSTR(1usize as *const u16),
                IMAGE_ICON,
                0,
                0,
                LR_DEFAULTSIZE,
            )
            .ok()
            .map(|h| HICON(h.0))
            .or_else(|| LoadIconW(None, IDI_APPLICATION).ok())
            .unwrap_or_default();

            let taskbar_created_msg = RegisterWindowMessageW(w!("TaskbarCreated"));
            let _ = TRAY_STATE.set(Mutex::new(TrayState {
                emit: Box::new(emit),
                taskbar_created_msg,
                hwnd_raw: hwnd.0 as isize,
                hicon_raw: hicon.0 as isize,
                added: false,
            }));

            if let Some(lock) = TRAY_STATE.get() {
                if let Ok(mut st) = lock.lock() {
                    add_tray_icon(&mut st);
                }
            }

            let _ = tx.send(hwnd.0 as isize);

            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        });

        let hwnd = rx.recv_timeout(Duration::from_secs(2)).unwrap_or(0);
        TrayHandle { hwnd }
    }

    /// Feature #4: 纯 Win32 GDI 屏幕截取并编码为 PNG Base64（<40ms，无需外部截图工具）
    pub fn capture_screen_png_base64() -> Option<String> {
        use base64::Engine as _;
        use image::ImageEncoder;
        use windows::Win32::Graphics::Gdi::{
            BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
            GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
            DIB_RGB_COLORS, SRCCOPY,
        };
        use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};

        unsafe {
            let w = GetSystemMetrics(SM_CXSCREEN);
            let h = GetSystemMetrics(SM_CYSCREEN);
            if w <= 0 || h <= 0 {
                return None;
            }
            let screen_dc = GetDC(None);
            if screen_dc.is_invalid() {
                return None;
            }
            let mem_dc = CreateCompatibleDC(Some(screen_dc));
            let bmp = CreateCompatibleBitmap(screen_dc, w, h);
            let old = SelectObject(mem_dc, bmp.into());
            let ok = BitBlt(mem_dc, 0, 0, w, h, Some(screen_dc), 0, 0, SRCCOPY).is_ok();

            let mut bgra = vec![0u8; (w as usize) * (h as usize) * 4];
            if ok {
                let mut bi = BITMAPINFO::default();
                bi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
                bi.bmiHeader.biWidth = w;
                bi.bmiHeader.biHeight = -h; // top-down
                bi.bmiHeader.biPlanes = 1;
                bi.bmiHeader.biBitCount = 32;
                bi.bmiHeader.biCompression = BI_RGB.0;
                let _ = GetDIBits(
                    mem_dc,
                    bmp,
                    0,
                    h as u32,
                    Some(bgra.as_mut_ptr() as *mut core::ffi::c_void),
                    &mut bi,
                    DIB_RGB_COLORS,
                );
            }
            let _ = SelectObject(mem_dc, old);
            let _ = DeleteObject(bmp.into());
            let _ = DeleteDC(mem_dc);
            let _ = ReleaseDC(None, screen_dc);
            if !ok {
                return None;
            }

            // BGRA -> RGBA，超大高分屏 2x 轻度降采样保证传输速度
            let (out_w, out_h, rgba) = if w > 1920 {
                let nw = (w / 2) as usize;
                let nh = (h / 2) as usize;
                let mut out = vec![0u8; nw * nh * 4];
                for y in 0..nh {
                    for x in 0..nw {
                        let src_i = ((y * 2) * (w as usize) + (x * 2)) * 4;
                        let dst_i = (y * nw + x) * 4;
                        out[dst_i] = bgra[src_i + 2];
                        out[dst_i + 1] = bgra[src_i + 1];
                        out[dst_i + 2] = bgra[src_i];
                        out[dst_i + 3] = 255;
                    }
                }
                (nw as u32, nh as u32, out)
            } else {
                for px in bgra.chunks_exact_mut(4) {
                    px.swap(0, 2);
                    px[3] = 255;
                }
                (w as u32, h as u32, bgra)
            };

            let mut png_bytes = Vec::new();
            let encoder = image::codecs::png::PngEncoder::new(&mut png_bytes);
            encoder
                .write_image(&rgba, out_w, out_h, image::ExtendedColorType::Rgba8)
                .ok()?;
            Some(base64::engine::general_purpose::STANDARD.encode(png_bytes))
        }
    }
}

#[cfg(not(windows))]
mod win_impl {
    use super::*;
    pub fn get_cursor_pos() -> (i32, i32) { (640, 400) }
    pub fn enumerate_monitors() -> Vec<DisplayRect> { vec![DisplayRect { x: 0, y: 0, width: 1920, height: 1040 }] }
    pub fn apply_window_appearance(_hwnd: isize, _dark: bool) {}
    pub fn set_click_through(_hwnd: isize, _enabled: bool) {}
    pub fn show_window_no_activate(_hwnd: isize) {}
    pub fn read_clipboard_text() -> String {
        #[cfg(target_os = "macos")]
        {
            if let Ok(out) = std::process::Command::new("pbpaste").output() {
                if out.status.success() {
                    return String::from_utf8_lossy(&out.stdout).into_owned();
                }
            }
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            if let Ok(out) = std::process::Command::new("wl-paste").arg("--no-newline").output() {
                if out.status.success() {
                    return String::from_utf8_lossy(&out.stdout).into_owned();
                }
            }
            if let Ok(out) = std::process::Command::new("xclip").args(["-selection", "clipboard", "-o"]).output() {
                if out.status.success() {
                    return String::from_utf8_lossy(&out.stdout).into_owned();
                }
            }
        }
        String::new()
    }
    pub fn start_global_hooks<F: Fn(GlobalHookEvent) + Send + Sync + 'static>(_emit: F) {}
    pub fn start_system_tray<F: Fn(TrayAction) + Send + Sync + 'static>(_emit: F) -> TrayHandle {
        TrayHandle {}
    }
    pub fn capture_screen_png_base64() -> Option<String> {
        None
    }
}

pub use win_impl::{
    apply_window_appearance, capture_screen_png_base64, enumerate_monitors, get_cursor_pos,
    read_clipboard_text, set_click_through, show_window_no_activate, start_global_hooks,
    start_system_tray,
};

pub fn start_tray_into_proxy<T: Send + 'static>(
    proxy: EventLoopProxy<T>,
    map: impl Fn(TrayAction) -> T + Send + Sync + 'static,
) -> TrayHandle {
    start_system_tray(move |act| {
        let _ = proxy.send_event(map(act));
    })
}

pub fn start_hooks_into_proxy<T: Send + 'static>(
    proxy: EventLoopProxy<T>,
    map: impl Fn(GlobalHookEvent) -> T + Send + Sync + 'static,
) {
    start_global_hooks(move |ev| {
        let _ = proxy.send_event(map(ev));
    });
}
