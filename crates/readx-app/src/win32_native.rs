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

#[cfg(windows)]
mod win_impl {
    use super::*;
    use std::sync::Mutex;
    use std::time::{Duration, Instant};
    use windows::core::BOOL;
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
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
                        if st.alt_down_since.is_some() {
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
}

#[cfg(not(windows))]
mod win_impl {
    use super::*;
    pub fn get_cursor_pos() -> (i32, i32) { (640, 400) }
    pub fn enumerate_monitors() -> Vec<DisplayRect> { vec![DisplayRect { x: 0, y: 0, width: 1920, height: 1040 }] }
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
}

pub use win_impl::{
    enumerate_monitors, get_cursor_pos, read_clipboard_text, set_click_through,
    show_window_no_activate, start_global_hooks,
};

pub fn start_hooks_into_proxy<T: Send + 'static>(
    proxy: EventLoopProxy<T>,
    map: impl Fn(GlobalHookEvent) -> T + Send + Sync + 'static,
) {
    start_global_hooks(move |ev| {
        let _ = proxy.send_event(map(ev));
    });
}
