//! macOS 原生能力：
//! 1. 注册标准顶部菜单栏（ReadX 应用菜单 + Edit 菜单），修复 WKWebView 下 Cmd+C / V / X / A / Z 失效。
//! 2. 读取真实 MacBook 刘海（Notch）几何尺寸（auxiliaryTopLeftArea / auxiliaryTopRightArea），
//!    并将灵动岛窗口抬升至 NSStatusWindowLevel + 3（菜单栏之上），像 boring.notch / NotchDrop 一样
//!    无缝贴合屏幕顶部硬件刘海左右两侧。

#[derive(Debug, Clone, Copy, Default)]
pub struct NotchMetrics {
    pub has_notch: bool,
    pub notch_width: f64,
    pub notch_height: f64,
}

#[cfg(target_os = "macos")]
mod imp {
    use super::NotchMetrics;
    use objc2::rc::Retained;
    use objc2::{sel, MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{
        NSApplication, NSColor, NSEventModifierFlags, NSMenu, NSMenuItem, NSScreen,
        NSStatusWindowLevel, NSWindow, NSWindowCollectionBehavior,
    };
    use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};
    use tao::platform::macos::WindowExtMacOS;

    fn make_item(
        mtm: MainThreadMarker,
        title: &str,
        action: objc2::runtime::Sel,
        key: &str,
        mods: NSEventModifierFlags,
    ) -> Retained<NSMenuItem> {
        let ns_title = NSString::from_str(title);
        let ns_key = NSString::from_str(key);
        let item = unsafe {
            NSMenuItem::initWithTitle_action_keyEquivalent(
                NSMenuItem::alloc(mtm),
                &ns_title,
                Some(action),
                &ns_key,
            )
        };
        item.setKeyEquivalentModifierMask(mods);
        item
    }

    pub fn install_macos_menu_bar() {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let app = NSApplication::sharedApplication(mtm);
        let main_menu = NSMenu::initWithTitle(NSMenu::alloc(mtm), &NSString::from_str(""));

        // 1. ReadX 应用菜单
        let app_menu_item = NSMenuItem::new(mtm);
        let app_menu = NSMenu::initWithTitle(NSMenu::alloc(mtm), &NSString::from_str("ReadX"));
        let cmd = NSEventModifierFlags::Command;
        let cmd_opt = NSEventModifierFlags::Command | NSEventModifierFlags::Option;
        let cmd_shift = NSEventModifierFlags::Command | NSEventModifierFlags::Shift;

        app_menu.addItem(&make_item(mtm, "隐藏 ReadX", sel!(hide:), "h", cmd));
        app_menu.addItem(&make_item(
            mtm,
            "隐藏其他",
            sel!(hideOtherApplications:),
            "h",
            cmd_opt,
        ));
        app_menu.addItem(&make_item(
            mtm,
            "全部显示",
            sel!(unhideAllApplications:),
            "",
            NSEventModifierFlags::empty(),
        ));
        app_menu.addItem(&NSMenuItem::separatorItem(mtm));
        app_menu.addItem(&make_item(mtm, "退出 ReadX", sel!(terminate:), "q", cmd));
        app_menu_item.setSubmenu(Some(&app_menu));
        main_menu.addItem(&app_menu_item);

        // 2. 编辑菜单（修复 macOS WKWebView 下 Cmd+C / Cmd+V / Cmd+X / Cmd+A / Cmd+Z）
        let edit_menu_item = NSMenuItem::new(mtm);
        let edit_menu = NSMenu::initWithTitle(NSMenu::alloc(mtm), &NSString::from_str("编辑"));
        edit_menu.addItem(&make_item(mtm, "撤销", sel!(undo:), "z", cmd));
        edit_menu.addItem(&make_item(mtm, "重做", sel!(redo:), "Z", cmd_shift));
        edit_menu.addItem(&NSMenuItem::separatorItem(mtm));
        edit_menu.addItem(&make_item(mtm, "剪切", sel!(cut:), "x", cmd));
        edit_menu.addItem(&make_item(mtm, "拷贝", sel!(copy:), "c", cmd));
        edit_menu.addItem(&make_item(mtm, "粘贴", sel!(paste:), "v", cmd));
        edit_menu.addItem(&make_item(mtm, "全选", sel!(selectAll:), "a", cmd));
        edit_menu_item.setSubmenu(Some(&edit_menu));
        main_menu.addItem(&edit_menu_item);

        app.setMainMenu(Some(&main_menu));
    }

    pub fn detect_notch() -> NotchMetrics {
        let Some(mtm) = MainThreadMarker::new() else {
            return NotchMetrics::default();
        };
        let Some(screen) = NSScreen::mainScreen(mtm) else {
            return NotchMetrics::default();
        };
        let left = screen.auxiliaryTopLeftArea();
        let right = screen.auxiliaryTopRightArea();
        if left.size.width > 0.0 && right.size.width > 0.0 {
            let left_max_x = left.origin.x + left.size.width;
            let notch_w = (right.origin.x - left_max_x).max(0.0);
            let notch_h = left.size.height.max(right.size.height).max(0.0);
            if notch_w > 40.0 && notch_h > 16.0 {
                return NotchMetrics {
                    has_notch: true,
                    notch_width: notch_w,
                    notch_height: notch_h,
                };
            }
        }
        NotchMetrics::default()
    }

    /// 将灵动岛 NSWindow 提升到菜单栏/刘海之上（参照 boring.notch / NotchDrop 模式），
    /// 并以屏幕顶部边缘 y = 0（AppKit 坐标系 origin.y + size.height）正中对齐物理刘海。
    pub fn position_notch_island_window(win: &tao::window::Window, logical_w: f64, logical_h: f64) -> bool {
        let Some(mtm) = MainThreadMarker::new() else {
            return false;
        };
        let ptr = win.ns_window() as *mut NSWindow;
        if ptr.is_null() {
            return false;
        }
        let Some(screen) = NSScreen::mainScreen(mtm) else {
            return false;
        };
        let frame = screen.frame();
        let x = frame.origin.x + (frame.size.width - logical_w) / 2.0;
        let y = frame.origin.y + frame.size.height - logical_h;

        unsafe {
            let ns_win = &*ptr;
            // 高于 NSMainMenuWindowLevel(24) 和 NSStatusWindowLevel(25)，允许覆盖顶部刘海区域
            ns_win.setLevel(NSStatusWindowLevel + 3);
            ns_win.setCollectionBehavior(
                NSWindowCollectionBehavior::CanJoinAllSpaces
                    | NSWindowCollectionBehavior::Stationary
                    | NSWindowCollectionBehavior::FullScreenAuxiliary
                    | NSWindowCollectionBehavior::IgnoresCycle,
            );
            ns_win.setOpaque(false);
            ns_win.setBackgroundColor(Some(&NSColor::clearColor()));
            ns_win.setHasShadow(false);
            ns_win.setFrame_display(
                NSRect::new(NSPoint::new(x, y), NSSize::new(logical_w, logical_h)),
                true,
            );
        }
        true
    }

    /// 将 openSkydive 桌面悬浮伴侣控制条固定在屏幕正上方中央，跨桌面空间置顶且透明圆角。
    pub fn position_skydive_hud_window(win: &tao::window::Window, logical_w: f64, logical_h: f64) -> bool {
        let Some(mtm) = MainThreadMarker::new() else {
            return false;
        };
        let ptr = win.ns_window() as *mut NSWindow;
        if ptr.is_null() {
            return false;
        }
        let Some(screen) = NSScreen::mainScreen(mtm) else {
            return false;
        };
        let visible = screen.visibleFrame();
        let x = visible.origin.x + (visible.size.width - logical_w) / 2.0;
        let y = visible.origin.y + visible.size.height - logical_h - 10.0;

        unsafe {
            let ns_win = &*ptr;
            ns_win.setLevel(NSStatusWindowLevel + 1);
            ns_win.setCollectionBehavior(
                NSWindowCollectionBehavior::CanJoinAllSpaces
                    | NSWindowCollectionBehavior::FullScreenAuxiliary
                    | NSWindowCollectionBehavior::IgnoresCycle,
            );
            ns_win.setOpaque(false);
            ns_win.setBackgroundColor(Some(&NSColor::clearColor()));
            ns_win.setHasShadow(false);
            ns_win.setFrame_display(
                NSRect::new(NSPoint::new(x, y), NSSize::new(logical_w, logical_h)),
                true,
            );
        }
        true
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use super::NotchMetrics;
    pub fn install_macos_menu_bar() {}
    pub fn detect_notch() -> NotchMetrics {
        NotchMetrics::default()
    }
    pub fn position_notch_island_window(_win: &tao::window::Window, _logical_w: f64, _logical_h: f64) -> bool {
        false
    }
    pub fn position_skydive_hud_window(_win: &tao::window::Window, _logical_w: f64, _logical_h: f64) -> bool {
        false
    }
}

pub use imp::{detect_notch, install_macos_menu_bar, position_notch_island_window, position_skydive_hud_window};
