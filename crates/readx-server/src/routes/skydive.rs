//! ReadX Skydive + Computer Use — 完整原生 Computer Use 桌面控制引擎
//!
//! 核心能力：
//! 1. 双协议原生 Computer Use Tool Calling：
//!    - Anthropic 官方 `computer-use-2025-01-24` Beta（`computer_20250124` + `bash_20250124` + `desktop_helper`）
//!    - OpenAI / Gemini / Qwen / DeepSeek / Magpie / WorkBuddy 多模态 Function Calling（`computer` + `bash`）
//! 2. 精准视觉定位（SoM + AX）：
//!    - Set-of-Mark（SoM）轻量坐标网格与像素刻度标注（仅叠加在送给视觉模型的帧上，显著提高点击精度）
//!    - macOS 无障碍控件树（AX UI Tree）实时提取前台窗口可交互按钮/输入框，支持按 `element_id` 100% 命中控件中心
//! 3. 完整 Computer Use 工具集：
//!    - 鼠标：`left_click` / `double_click` / `triple_click` / `right_click` / `middle_click` / `mouse_move` / `left_click_drag` / `cursor_position`
//!    - 滚轮：4 方向 `scroll`（`up` / `down` / `left` / `right`）
//!    - 键盘：`type`（原生 Unicode，不污染剪贴板）+ `submit`、`key`（同时兼容 X11 如 `Return`/`Super_L+l` 与 `cmd+l`）
//!    - 系统：`open_app`、`open_url`、`click_element`、`clipboard_read`、`clipboard_write`、`bash`（带 15s 超时与高危安全门禁）
//! 4. 进程内原生 OS 引擎：macOS CoreGraphics + ApplicationServices FFI（零子进程延迟）；Windows Win32 user32 / PowerShell

use crate::routes::ai::load_cfg;
use crate::state::{api_err, now_iso, AppState};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use base64::Engine as _;
use image::{ImageFormat, Rgba};
use readx_ai::{is_config_ready, ToolCallRequest};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Cursor;
#[cfg(windows)]
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;
use uuid::Uuid;

const HISTORY_KEY: &str = "skydive.history.v1";
const MAX_HISTORY_ITEMS: usize = 50;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiElementInfo {
    pub id: usize,
    pub role: String,
    pub title: String,
    /// 归一化坐标 [0, 1]
    pub x: f64,
    pub y: f64,
    /// 对应截图上的像素坐标
    pub img_x: u32,
    pub img_y: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveStep {
    pub id: String,
    /// click | left_click | double_click | triple_click | right_click | middle_click | drag | left_click_drag
    /// move | mouse_move | type | press | key | scroll | open_app | open_url | click_element
    /// bash | clipboard_read | clipboard_write | cursor_position | screenshot | wait | say
    pub action: String,
    #[serde(default)]
    pub tool_name: Option<String>, // computer | bash | desktop_helper
    #[serde(default)]
    pub x: Option<f64>, // 归一化 [0, 1]
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default)]
    pub to_x: Option<f64>,
    #[serde(default)]
    pub to_y: Option<f64>,
    #[serde(default)]
    pub element_id: Option<usize>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub command: Option<String>, // bash 命令
    #[serde(default)]
    pub submit: Option<bool>,
    #[serde(default)]
    pub keys: Option<String>,
    #[serde(default)]
    pub delta: Option<i32>,
    #[serde(default)]
    pub scroll_direction: Option<String>, // up | down | left | right
    #[serde(default)]
    pub app: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub ms: Option<u64>,
    #[serde(default)]
    pub reason: String,
    #[serde(default = "default_low")]
    pub risk: String,
    #[serde(default)]
    pub needs_confirm: bool,
    #[serde(default)]
    pub source: String,
}

fn default_low() -> String {
    "low".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydivePlanRequest {
    pub goal: String,
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default)]
    pub screenshot_base64: Option<String>,
    #[serde(default)]
    pub screen_width: Option<u32>,
    #[serde(default)]
    pub screen_height: Option<u32>,
    #[serde(default)]
    pub use_demo: bool,
    #[serde(default)]
    pub capture_ms: Option<u64>,
    #[serde(default)]
    pub history: Vec<Value>,
}

fn default_mode() -> String {
    "drive".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveExecuteRequest {
    #[serde(default = "default_mode")]
    pub mode: String,
    pub step: SkydiveStep,
    #[serde(default)]
    pub confirmed: bool,
    #[serde(default)]
    pub screen_width: Option<u32>,
    #[serde(default)]
    pub screen_height: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveSessionStartRequest {
    pub goal: String,
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default = "default_max_steps")]
    pub max_steps: usize,
    #[serde(default)]
    pub use_demo: bool,
    #[serde(default)]
    pub step_aside: bool,
    /// 是否启用 Computer Use Bash 终端工具（默认开启，危险命令强制门禁确认）
    #[serde(default = "default_true")]
    pub enable_bash: bool,
    /// 是否在送给视觉模型的截图中叠加 Set-of-Mark 像素坐标网格与 AX 控件编号（默认开启）
    #[serde(default = "default_true")]
    pub use_grid: bool,
    /// 可选：仅本次 Computer Use 覆盖指定视觉模型名（留空则跟随全局 AI 设置）
    #[serde(default)]
    pub model_override: Option<String>,
}

fn default_max_steps() -> usize {
    15
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveConfirmRequest {
    pub approve: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenSettingsRequest {
    #[serde(default)]
    pub pane: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLogEntry {
    pub id: String,
    pub turn: usize,
    pub step: SkydiveStep,
    pub status: String, // running | done | skipped | failed | simulated | waiting_confirm
    pub detail: String,
    #[serde(default)]
    pub output: Option<String>, // bash stdout/stderr 或剪贴板读取内容
    pub dispatch_ms: u64,
    pub at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveSessionSnapshot {
    pub id: String,
    pub goal: String,
    pub mode: String,
    pub protocol: String, // anthropic-computer-use-2025-01-24 | openai-computer-use-tools | instant | demo
    pub enable_bash: bool,
    pub use_grid: bool,
    pub phase: String,
    pub active: bool,
    pub turn: usize,
    pub max_steps: usize,
    pub front_app: String,
    pub ax_elements_count: usize,
    pub thought: String,
    pub message: String,
    pub error: Option<String>,
    pub warning: Option<String>,
    pub pending_confirm: Option<SkydiveStep>,
    pub current_step: Option<SkydiveStep>,
    pub logs: Vec<SessionLogEntry>,
    pub screen_width: u32,
    pub screen_height: u32,
    pub last_screenshot_base64: Option<String>,
    pub started_at: String,
    pub updated_at: String,
    pub capture_ms: u64,
    pub infer_ms: u64,
    pub dispatch_ms: u64,
}

struct SessionRuntime {
    snapshot: Mutex<SkydiveSessionSnapshot>,
    cancel: Arc<AtomicBool>,
    confirm_tx: Mutex<Option<oneshot::Sender<bool>>>,
}

struct SessionStore {
    active_id: Option<String>,
    sessions: HashMap<String, Arc<SessionRuntime>>,
}

fn session_store() -> &'static Mutex<SessionStore> {
    static STORE: OnceLock<Mutex<SessionStore>> = OnceLock::new();
    STORE.get_or_init(|| {
        Mutex::new(SessionStore {
            active_id: None,
            sessions: HashMap::new(),
        })
    })
}

fn normalize_mode(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "dry-run" | "dryrun" => "dry-run",
        "guide" => "guide",
        "confirm" => "confirm",
        _ => "drive",
    }
}

fn normalize_action_name(raw: &str) -> String {
    match raw.trim().to_lowercase().as_str() {
        "left_click" => "click".to_string(),
        "mouse_move" => "move".to_string(),
        "left_click_drag" => "drag".to_string(),
        "key" => "press".to_string(),
        other => other.to_string(),
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn hide_console(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd
}

fn sanitize_app_name(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .trim()
        .trim_matches(|c| c == '"' || c == '\'' || c == '「' || c == '」' || c == '《' || c == '》')
        .chars()
        .filter(|c| c.is_alphanumeric() || *c == ' ' || *c == '-' || *c == '_' || *c == '.')
        .collect();
    let trimmed = cleaned.trim().to_string();
    if trimmed.is_empty() || trimmed.len() > 64 {
        None
    } else {
        Some(trimmed)
    }
}

fn sanitize_url(raw: &str) -> Option<String> {
    let t = raw.trim().trim_matches(|c| c == '"' || c == '\'' || c == '<' || c == '>');
    if t.is_empty() || t.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    if t.starts_with("https://") || t.starts_with("http://") {
        Some(t.to_string())
    } else if t.contains('.') && !t.contains('/') && t.len() < 128 {
        Some(format!("https://{t}"))
    } else {
        None
    }
}

fn is_bash_command_high_risk(cmd: &str) -> bool {
    let low = cmd.to_lowercase();
    const DANGEROUS_BASH: &[&str] = &[
        "rm ", "rm\t", "rmdir", "unlink ", "sudo ", "su ", "chmod ", "chown ",
        "mkfs", "dd ", "diskutil erase", "shutdown", "reboot", "halt", "killall",
        "pkill", "launchctl", "defaults write", "security ", "keychain",
        "curl ", "wget ", "| sh", "| bash", "| zsh", "eval ", "osascript",
        "git push", "git reset --hard", "npm publish", "format ", "del /",
        "remove-item", "stop-computer", "> /etc", "> /system", "> ~/.ssh",
    ];
    DANGEROUS_BASH.iter().any(|kw| low.contains(kw))
}

/// 强制风险门禁：删除、发送、付款、凭据、系统危险指令与高危 bash 命令一律标为 `high` 并要求人工确认。
pub fn apply_safety_gate(step: &mut SkydiveStep, mode: &str) {
    step.action = normalize_action_name(&step.action);
    step.x = step.x.map(|v| if v.is_finite() { v.clamp(0.0, 1.0) } else { 0.5 });
    step.y = step.y.map(|v| if v.is_finite() { v.clamp(0.0, 1.0) } else { 0.5 });
    step.to_x = step.to_x.map(|v| if v.is_finite() { v.clamp(0.0, 1.0) } else { 0.5 });
    step.to_y = step.to_y.map(|v| if v.is_finite() { v.clamp(0.0, 1.0) } else { 0.5 });

    let combined = format!(
        "{} {} {} {} {} {} {}",
        step.action,
        step.text.as_deref().unwrap_or(""),
        step.command.as_deref().unwrap_or(""),
        step.keys.as_deref().unwrap_or(""),
        step.app.as_deref().unwrap_or(""),
        step.url.as_deref().unwrap_or(""),
        step.reason
    )
    .to_lowercase();

    const HIGH_RISK_KEYWORDS: &[&str] = &[
        "rm -rf", "sudo ", "format ", "del /", "shutdown", "reboot", "delete", "remove permanently",
        "purchase", "checkout", "payment", "pay ", "transfer", "password", "passwd", "secret",
        "api key", "api_key", "credit card", "send email", "send message", "publish", "unsubscribe",
        "删除", "清空", "卸载", "格式化", "付款", "支付", "转账", "密码", "密钥", "发送邮件", "发布", "关机", "重启", "购买",
    ];
    let bash_high = step.action == "bash"
        && step
            .command
            .as_deref()
            .is_some_and(is_bash_command_high_risk);

    let is_high = bash_high
        || HIGH_RISK_KEYWORDS.iter().any(|kw| combined.contains(kw))
        || step.keys.as_deref().is_some_and(|k| {
            let kl = k.to_lowercase();
            (kl.contains("backspace") && (kl.contains("cmd") || kl.contains("super")))
                || (kl.contains("delete") && (kl.contains("shift") || kl.contains("cmd") || kl.contains("super")))
        });

    let is_medium = matches!(
        step.action.as_str(),
        "click" | "double_click" | "triple_click" | "right_click" | "middle_click"
        | "drag" | "type" | "press" | "open_app" | "open_url" | "click_element"
        | "bash" | "clipboard_write"
    );

    if is_high {
        step.risk = "high".to_string();
        step.needs_confirm = true;
    } else if is_medium {
        if step.risk != "high" {
            step.risk = "medium".to_string();
        }
        step.needs_confirm = mode == "confirm";
    } else {
        step.risk = "low".to_string();
        step.needs_confirm = false;
    }
}

/// Freefall 风格即时指令语法解析器（毫秒级、零模型调用）。
pub fn parse_instant_command(goal: &str) -> Option<SkydiveStep> {
    let raw = goal.trim();
    if raw.is_empty() {
        return None;
    }
    let low = raw.to_lowercase();
    let mk = |action: &str, reason: &str| SkydiveStep {
        id: format!("step-{}", &Uuid::new_v4().simple().to_string()[..8]),
        action: action.to_string(),
        tool_name: Some("computer".to_string()),
        x: None,
        y: None,
        to_x: None,
        to_y: None,
        element_id: None,
        text: None,
        command: None,
        submit: None,
        keys: None,
        delta: None,
        scroll_direction: None,
        app: None,
        url: None,
        ms: None,
        reason: reason.to_string(),
        risk: "low".to_string(),
        needs_confirm: false,
        source: "instant".to_string(),
    };

    if matches!(low.as_str(), "scroll down" | "down" | "向下滚" | "向下滚动" | "往下滚" | "往下翻" | "下一页" | "翻页") {
        let mut s = mk("scroll", "即时指令：向下滚动屏幕");
        s.delta = Some(6);
        s.scroll_direction = Some("down".into());
        return Some(s);
    }
    if matches!(low.as_str(), "scroll up" | "up" | "向上滚" | "向上滚动" | "往上滚" | "往上翻" | "上一页") {
        let mut s = mk("scroll", "即时指令：向上滚动屏幕");
        s.delta = Some(-6);
        s.scroll_direction = Some("up".into());
        return Some(s);
    }
    if matches!(low.as_str(), "next tab" | "下一个标签页" | "切换标签页") {
        let mut s = mk("press", "即时指令：切换至下一个标签页");
        s.keys = Some(if cfg!(target_os = "macos") { "cmd+shift+]" } else { "ctrl+tab" }.to_string());
        return Some(s);
    }
    if matches!(low.as_str(), "prev tab" | "previous tab" | "上一个标签页") {
        let mut s = mk("press", "即时指令：切换至上一个标签页");
        s.keys = Some(if cfg!(target_os = "macos") { "cmd+shift+[" } else { "ctrl+shift+tab" }.to_string());
        return Some(s);
    }
    if matches!(low.as_str(), "zoom in" | "放大") {
        let mut s = mk("press", "即时指令：放大视图");
        s.keys = Some(if cfg!(target_os = "macos") { "cmd+=" } else { "ctrl+=" }.to_string());
        return Some(s);
    }
    if matches!(low.as_str(), "zoom out" | "缩小") {
        let mut s = mk("press", "即时指令：缩小视图");
        s.keys = Some(if cfg!(target_os = "macos") { "cmd+-" } else { "ctrl+-" }.to_string());
        return Some(s);
    }
    if matches!(low.as_str(), "go back" | "back" | "返回" | "后退") {
        let mut s = mk("press", "即时指令：返回上一页");
        s.keys = Some(if cfg!(target_os = "macos") { "cmd+[" } else { "alt+left" }.to_string());
        return Some(s);
    }
    for prefix in ["open ", "launch ", "visit ", "打开 ", "打开", "启动 ", "启动", "访问 "] {
        if let Some(rest) = raw.strip_prefix(prefix).or_else(|| {
            if low.starts_with(prefix) && raw.is_char_boundary(prefix.len()) {
                Some(&raw[prefix.len()..])
            } else {
                None
            }
        }) {
            let trimmed = rest.trim();
            if trimmed.is_empty()
                || trimmed.contains('，')
                || trimmed.contains(',')
                || trimmed.contains("并")
                || trimmed.contains("然后")
                || trimmed.contains("搜索")
            {
                continue;
            }
            if trimmed.starts_with("http://")
                || trimmed.starts_with("https://")
                || trimmed.contains(".com")
                || trimmed.contains(".org")
                || trimmed.contains(".cn")
                || trimmed.contains(".dev")
            {
                if let Some(url) = sanitize_url(trimmed) {
                    let mut s = mk("open_url", &format!("即时指令：打开网址 {url}"));
                    s.url = Some(url);
                    return Some(s);
                }
            }
            if trimmed.len() <= 32 && !trimmed.contains(' ') {
                if let Some(app) = sanitize_app_name(trimmed) {
                    let mut s = mk("open_app", &format!("即时指令：打开应用 {app}"));
                    s.app = Some(app);
                    return Some(s);
                }
            }
        }
    }
    for prefix in ["press ", "按 ", "按下 ", "快捷键 "] {
        if raw.is_char_boundary(prefix.len()) && low.starts_with(prefix) {
            let keys = raw[prefix.len()..].trim();
            if !keys.is_empty() && keys.len() <= 24 {
                let mut s = mk("press", &format!("即时指令：按下快捷键 {keys}"));
                s.keys = Some(keys.to_string());
                return Some(s);
            }
        }
    }
    for prefix in ["type ", "输入 ", "打字 "] {
        if raw.is_char_boundary(prefix.len()) && low.starts_with(prefix) {
            let text = raw[prefix.len()..].trim();
            if !text.is_empty() {
                let mut s = mk("type", &format!("即时指令：输入文本（{} 字符）", text.chars().count()));
                s.text = Some(text.to_string());
                return Some(s);
            }
        }
    }
    for prefix in ["bash ", "运行命令 ", "终端 "] {
        if raw.is_char_boundary(prefix.len()) && low.starts_with(prefix) {
            let cmd = raw[prefix.len()..].trim();
            if !cmd.is_empty() {
                let mut s = mk("bash", &format!("执行终端命令：{cmd}"));
                s.tool_name = Some("bash".to_string());
                s.command = Some(cmd.to_string());
                return Some(s);
            }
        }
    }
    None
}

fn demo_plan(goal: &str) -> (String, String, Vec<SkydiveStep>) {
    let thought = format!(
        "离线演示模式（不调用外部模型）：根据指令「{}」模拟生成 Computer Use 步骤。",
        goal.trim()
    );
    let message = "已生成离线演示规划（未发送屏幕截图）。取消勾选「离线演示」即可由 Computer Use 真正接管电脑执行。".to_string();
    let steps = vec![
        SkydiveStep {
            id: format!("step-{}", &Uuid::new_v4().simple().to_string()[..8]),
            action: "move".to_string(),
            tool_name: Some("computer".to_string()),
            x: Some(0.5),
            y: Some(0.14),
            to_x: None,
            to_y: None,
            element_id: None,
            text: None,
            command: None,
            submit: None,
            keys: None,
            delta: None,
            scroll_direction: None,
            app: None,
            url: None,
            ms: None,
            reason: "将指针移向窗口顶部搜索栏".to_string(),
            risk: "low".to_string(),
            needs_confirm: false,
            source: "demo".to_string(),
        },
        SkydiveStep {
            id: format!("step-{}", &Uuid::new_v4().simple().to_string()[..8]),
            action: "click".to_string(),
            tool_name: Some("computer".to_string()),
            x: Some(0.5),
            y: Some(0.14),
            to_x: None,
            to_y: None,
            element_id: None,
            text: None,
            command: None,
            submit: None,
            keys: None,
            delta: None,
            scroll_direction: None,
            app: None,
            url: None,
            ms: None,
            reason: "点击激活输入框准备输入".to_string(),
            risk: "medium".to_string(),
            needs_confirm: false,
            source: "demo".to_string(),
        },
        SkydiveStep {
            id: format!("step-{}", &Uuid::new_v4().simple().to_string()[..8]),
            action: "type".to_string(),
            tool_name: Some("computer".to_string()),
            x: Some(0.5),
            y: Some(0.14),
            to_x: None,
            to_y: None,
            element_id: None,
            text: Some(goal.trim().to_string()),
            command: None,
            submit: Some(true),
            keys: None,
            delta: None,
            scroll_direction: None,
            app: None,
            url: None,
            ms: None,
            reason: "示例输入指令文本".to_string(),
            risk: "medium".to_string(),
            needs_confirm: false,
            source: "demo".to_string(),
        },
    ];
    (thought, message, steps)
}

fn extract_json_object(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        return Some(v);
    }
    if let Some(start) = trimmed.find("```") {
        let after = &trimmed[start + 3..];
        let body = after.trim_start_matches("json").trim_start_matches("JSON").trim();
        if let Some(end) = body.find("```") {
            if let Ok(v) = serde_json::from_str::<Value>(body[..end].trim()) {
                return Some(v);
            }
        }
    }
    let first = trimmed.find('{')?;
    let last = trimmed.rfind('}')?;
    if last > first {
        serde_json::from_str::<Value>(&trimmed[first..=last]).ok()
    } else {
        None
    }
}

pub fn parse_plan_response(raw: &str) -> (String, String, bool, Vec<SkydiveStep>) {
    let Some(val) = extract_json_object(raw) else {
        return (
            "模型返回文本答复。".to_string(),
            raw.trim().chars().take(600).collect(),
            true,
            vec![],
        );
    };
    let thought = val.get("thought").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let message = val.get("message").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let done = val.get("done").and_then(|v| v.as_bool()).unwrap_or(false);
    let mut steps = Vec::new();
    if let Some(arr) = val.get("steps").and_then(|v| v.as_array()) {
        for item in arr.iter().take(4) {
            let action = item.get("action").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase();
            if action.is_empty() {
                continue;
            }
            steps.push(SkydiveStep {
                id: format!("step-{}", &Uuid::new_v4().simple().to_string()[..8]),
                action: normalize_action_name(&action),
                tool_name: Some(if action == "bash" { "bash" } else { "computer" }.to_string()),
                x: item.get("x").and_then(|v| v.as_f64()),
                y: item.get("y").and_then(|v| v.as_f64()),
                to_x: item.get("toX").or_else(|| item.get("to_x")).and_then(|v| v.as_f64()),
                to_y: item.get("toY").or_else(|| item.get("to_y")).and_then(|v| v.as_f64()),
                element_id: item.get("elementId").or_else(|| item.get("element_id")).and_then(|v| v.as_u64()).map(|n| n as usize),
                text: item.get("text").and_then(|v| v.as_str()).map(|s| s.to_string()),
                command: item.get("command").and_then(|v| v.as_str()).map(|s| s.to_string()),
                submit: item.get("submit").and_then(|v| v.as_bool()),
                keys: item.get("keys").and_then(|v| v.as_str()).map(|s| s.to_string()),
                delta: item.get("delta").and_then(|v| v.as_i64()).map(|n| n as i32),
                scroll_direction: item.get("scrollDirection").or_else(|| item.get("scroll_direction")).and_then(|v| v.as_str()).map(|s| s.to_string()),
                app: item.get("app").and_then(|v| v.as_str()).map(|s| s.to_string()),
                url: item.get("url").and_then(|v| v.as_str()).map(|s| s.to_string()),
                ms: item.get("ms").and_then(|v| v.as_u64()),
                reason: item.get("reason").and_then(|v| v.as_str()).unwrap_or("执行视觉规划操作").trim().to_string(),
                risk: item.get("risk").and_then(|v| v.as_str()).unwrap_or("low").to_lowercase(),
                needs_confirm: false,
                source: "model".to_string(),
            });
        }
    }
    (thought, message, done, steps)
}

/// 把 Anthropic / OpenAI 原生 Computer Use ToolCall 转换为标准 `SkydiveStep`（自动把像素坐标 [x, y] 换算为归一化坐标）。
pub fn tool_calls_to_steps(
    calls: &[ToolCallRequest],
    img_w: u32,
    img_h: u32,
    elements: &[UiElementInfo],
) -> (Vec<SkydiveStep>, bool, Option<String>) {
    let mut steps = Vec::new();
    let mut done = false;
    let mut done_msg: Option<String> = None;

    let norm_coord = |v: Option<&Value>| -> (Option<f64>, Option<f64>) {
        let Some(arr) = v.and_then(|x| x.as_array()) else {
            return (None, None);
        };
        if arr.len() < 2 {
            return (None, None);
        }
        let raw_x = arr[0].as_f64();
        let raw_y = arr[1].as_f64();
        match (raw_x, raw_y) {
            (Some(px), Some(py)) => {
                // 兼容像素坐标 [0..img_w] 与归一化 [0..1]
                let nx = if px > 1.0 && img_w > 0 { px / img_w as f64 } else { px };
                let ny = if py > 1.0 && img_h > 0 { py / img_h as f64 } else { py };
                (Some(nx.clamp(0.0, 1.0)), Some(ny.clamp(0.0, 1.0)))
            }
            _ => (None, None),
        }
    };

    for call in calls.iter().take(4) {
        let args: Value = serde_json::from_str(&call.arguments).unwrap_or_else(|_| json!({}));
        let name = call.name.trim().to_lowercase();

        if name == "bash" {
            let cmd = args.get("command").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
            if cmd.is_empty() {
                continue;
            }
            let reason = args
                .get("reason")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.trim().to_string())
                .unwrap_or_else(|| format!("执行终端命令：{cmd}"));
            steps.push(SkydiveStep {
                id: format!("step-{}", &Uuid::new_v4().simple().to_string()[..8]),
                action: "bash".to_string(),
                tool_name: Some("bash".to_string()),
                x: None,
                y: None,
                to_x: None,
                to_y: None,
                element_id: None,
                text: None,
                command: Some(cmd),
                submit: None,
                keys: None,
                delta: None,
                scroll_direction: None,
                app: None,
                url: None,
                ms: None,
                reason,
                risk: args.get("risk").and_then(|v| v.as_str()).unwrap_or("medium").to_lowercase(),
                needs_confirm: false,
                source: "computer-use".to_string(),
            });
            continue;
        }

        let raw_action = args.get("action").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase();
        if raw_action == "done" {
            done = true;
            if let Some(m) = args.get("message").or_else(|| args.get("reason")).and_then(|v| v.as_str()) {
                if !m.trim().is_empty() {
                    done_msg = Some(m.trim().to_string());
                }
            }
            continue;
        }
        if raw_action.is_empty() {
            continue;
        }

        let action = normalize_action_name(&raw_action);
        let (mut nx, mut ny) = norm_coord(args.get("coordinate"));
        let (start_x, start_y) = norm_coord(args.get("start_coordinate"));
        let (mut to_x, mut to_y) = (None, None);
        if action == "drag" {
            if start_x.is_some() && start_y.is_some() {
                to_x = nx;
                to_y = ny;
                nx = start_x;
                ny = start_y;
            }
        }

        let elem_id = args
            .get("element_id")
            .or_else(|| args.get("elementId"))
            .and_then(|v| v.as_u64())
            .map(|n| n as usize);
        let mut elem_label = String::new();
        if let Some(eid) = elem_id {
            if let Some(el) = elements.iter().find(|e| e.id == eid) {
                nx = Some(el.x);
                ny = Some(el.y);
                elem_label = format!("#{} {}「{}」", el.id, el.role, el.title);
            }
        }

        let text = args.get("text").and_then(|v| v.as_str()).map(|s| s.to_string());
        let keys = if action == "press" {
            args.get("keys")
                .or_else(|| args.get("text"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
        } else {
            args.get("keys").and_then(|v| v.as_str()).map(|s| s.to_string())
        };
        let scroll_dir = args
            .get("scroll_direction")
            .or_else(|| args.get("scrollDirection"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_lowercase());
        let scroll_amt = args
            .get("scroll_amount")
            .or_else(|| args.get("delta"))
            .and_then(|v| v.as_i64())
            .map(|n| n as i32);
        let delta = match scroll_dir.as_deref() {
            Some("up") => Some(-scroll_amt.unwrap_or(5).abs()),
            Some("down") => Some(scroll_amt.unwrap_or(5).abs()),
            Some("left") => Some(-scroll_amt.unwrap_or(5).abs()),
            Some("right") => Some(scroll_amt.unwrap_or(5).abs()),
            _ => scroll_amt,
        };
        let ms = args
            .get("duration")
            .and_then(|v| v.as_f64())
            .map(|sec| (sec * 1000.0).round() as u64)
            .or_else(|| args.get("ms").and_then(|v| v.as_u64()));

        let default_reason = match action.as_str() {
            "click" => format!("点击位置 {}", if !elem_label.is_empty() { elem_label.clone() } else { format!("({:.0}%, {:.0}%)", nx.unwrap_or(0.5) * 100.0, ny.unwrap_or(0.5) * 100.0) }),
            "click_element" => format!("点击无障碍控件 {}", if !elem_label.is_empty() { elem_label.clone() } else { format!("#{}", elem_id.unwrap_or(0)) }),
            "double_click" => "双击目标位置".to_string(),
            "triple_click" => "三击选中整行/整段".to_string(),
            "right_click" => "右键打开上下文菜单".to_string(),
            "middle_click" => "中键点击目标位置".to_string(),
            "drag" => "拖拽目标元素".to_string(),
            "move" => "移动光标到目标位置".to_string(),
            "scroll" => format!("向 {} 滚动屏幕", scroll_dir.as_deref().unwrap_or("down")),
            "type" => format!("输入文本：{}", text.as_deref().unwrap_or("").chars().take(24).collect::<String>()),
            "press" => format!("按下快捷键 {}", keys.as_deref().unwrap_or("")),
            "open_app" => format!("打开应用 {}", args.get("app").and_then(|v| v.as_str()).unwrap_or("")),
            "open_url" => format!("打开网址 {}", args.get("url").and_then(|v| v.as_str()).unwrap_or("")),
            "clipboard_read" => "读取系统剪贴板内容".to_string(),
            "clipboard_write" => "写入文本到系统剪贴板".to_string(),
            "cursor_position" => "查询当前鼠标坐标".to_string(),
            "screenshot" => "重新截取桌面画面观察".to_string(),
            "wait" => "等待界面加载稳定".to_string(),
            _ => format!("执行 {action}"),
        };
        let reason = args
            .get("reason")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.trim().to_string())
            .unwrap_or(default_reason);

        steps.push(SkydiveStep {
            id: format!("step-{}", &Uuid::new_v4().simple().to_string()[..8]),
            action,
            tool_name: Some(name),
            x: nx,
            y: ny,
            to_x,
            to_y,
            element_id: elem_id,
            text,
            command: None,
            submit: args.get("submit").and_then(|v| v.as_bool()),
            keys,
            delta,
            scroll_direction: scroll_dir,
            app: args.get("app").and_then(|v| v.as_str()).map(|s| s.to_string()),
            url: args.get("url").and_then(|v| v.as_str()).map(|s| s.to_string()),
            ms,
            reason,
            risk: args.get("risk").and_then(|v| v.as_str()).unwrap_or("low").to_lowercase(),
            needs_confirm: false,
            source: "computer-use".to_string(),
        });
    }

    (steps, done, done_msg)
}

// ============================================================================
// Set-of-Mark (SoM) 轻量像素坐标网格叠加（使用 image crate 原生内存绘制）
// ============================================================================
fn annotate_screenshot_with_som(png_bytes: &[u8], elements: &[UiElementInfo]) -> (Vec<u8>, u32, u32) {
    let Ok(dyn_img) = image::load_from_memory_with_format(png_bytes, ImageFormat::Png) else {
        return (png_bytes.to_vec(), 1280, 800);
    };
    let mut img = dyn_img.to_rgba8();
    let (w, h) = img.dimensions();

    let blend = |img: &mut image::RgbaImage, x: u32, y: u32, color: Rgba<u8>, alpha: f32| {
        if x >= w || y >= h {
            return;
        }
        let p = img.get_pixel_mut(x, y);
        let inv = 1.0 - alpha;
        p[0] = (p[0] as f32 * inv + color[0] as f32 * alpha).round() as u8;
        p[1] = (p[1] as f32 * inv + color[1] as f32 * alpha).round() as u8;
        p[2] = (p[2] as f32 * inv + color[2] as f32 * alpha).round() as u8;
    };

    // 1. 每 10% 绘制极浅坐标网格线 + 边缘刻度标尺
    let grid_color = Rgba([0, 180, 255, 255]);
    for i in 1..10 {
        let gx = (w * i) / 10;
        for y in (0..h).step_by(2) {
            blend(&mut img, gx, y, grid_color, 0.20);
        }
        for tick_y in 0..10.min(h) {
            blend(&mut img, gx, tick_y, Rgba([255, 80, 60, 255]), 0.85);
        }
        let gy = (h * i) / 10;
        for x in (0..w).step_by(2) {
            blend(&mut img, x, gy, grid_color, 0.20);
        }
        for tick_x in 0..10.min(w) {
            blend(&mut img, tick_x, gy, Rgba([255, 80, 60, 255]), 0.85);
        }
    }

    // 2. 在检测到的 AX 控件中心绘制小红点标记
    let dot_color = Rgba([239, 68, 68, 255]);
    let ring_color = Rgba([255, 255, 255, 255]);
    for el in elements {
        let cx = el.img_x.min(w.saturating_sub(1));
        let cy = el.img_y.min(h.saturating_sub(1));
        for dy in -4i32..=4 {
            for dx in -4i32..=4 {
                let d2 = dx * dx + dy * dy;
                if d2 <= 16 {
                    let px = (cx as i32 + dx).clamp(0, w as i32 - 1) as u32;
                    let py = (cy as i32 + dy).clamp(0, h as i32 - 1) as u32;
                    if d2 <= 9 {
                        blend(&mut img, px, py, dot_color, 0.9);
                    } else {
                        blend(&mut img, px, py, ring_color, 0.9);
                    }
                }
            }
        }
    }

    let mut out = Cursor::new(Vec::new());
    if img.write_to(&mut out, ImageFormat::Png).is_ok() {
        (out.into_inner(), w, h)
    } else {
        (png_bytes.to_vec(), w, h)
    }
}

fn png_dimensions(png_bytes: &[u8]) -> (u32, u32) {
    if let Ok(img) = image::load_from_memory_with_format(png_bytes, ImageFormat::Png) {
        (img.width(), img.height())
    } else {
        (1280, 800)
    }
}

// ============================================================================
// macOS 原生进程内 CoreGraphics / ApplicationServices FFI 操控引擎
// ============================================================================
#[cfg(target_os = "macos")]
mod mac_native {
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;

    #[repr(C)]
    #[derive(Copy, Clone, Debug)]
    pub struct CGPoint {
        pub x: f64,
        pub y: f64,
    }

    const K_CG_HID_EVENT_TAP: u32 = 0;
    const K_CG_EVENT_LEFT_MOUSE_DOWN: u32 = 1;
    const K_CG_EVENT_LEFT_MOUSE_UP: u32 = 2;
    const K_CG_EVENT_RIGHT_MOUSE_DOWN: u32 = 3;
    const K_CG_EVENT_RIGHT_MOUSE_UP: u32 = 4;
    const K_CG_EVENT_MOUSE_MOVED: u32 = 5;
    const K_CG_EVENT_LEFT_MOUSE_DRAGGED: u32 = 6;
    const K_CG_EVENT_OTHER_MOUSE_DOWN: u32 = 25;
    const K_CG_EVENT_OTHER_MOUSE_UP: u32 = 26;
    const K_CG_MOUSE_BUTTON_LEFT: u32 = 0;
    const K_CG_MOUSE_BUTTON_RIGHT: u32 = 1;
    const K_CG_MOUSE_BUTTON_CENTER: u32 = 2;
    const K_CG_MOUSE_EVENT_CLICK_STATE: u32 = 1;
    const K_CG_SCROLL_EVENT_UNIT_LINE: u32 = 1;

    const K_CG_EVENT_FLAG_MASK_SHIFT: u64 = 0x0002_0000;
    const K_CG_EVENT_FLAG_MASK_CONTROL: u64 = 0x0004_0000;
    const K_CG_EVENT_FLAG_MASK_ALTERNATE: u64 = 0x0008_0000;
    const K_CG_EVENT_FLAG_MASK_COMMAND: u64 = 0x0010_0000;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGMainDisplayID() -> u32;
        fn CGDisplayPixelsWide(display: u32) -> usize;
        fn CGDisplayPixelsHigh(display: u32) -> usize;
        fn CGEventCreate(source: *const c_void) -> *mut c_void;
        fn CGEventGetLocation(event: *const c_void) -> CGPoint;
        fn CGEventCreateMouseEvent(
            source: *const c_void,
            mouse_type: u32,
            pos: CGPoint,
            mouse_button: u32,
        ) -> *mut c_void;
        fn CGEventCreateKeyboardEvent(
            source: *const c_void,
            virtual_key: u16,
            key_down: bool,
        ) -> *mut c_void;
        fn CGEventKeyboardSetUnicodeString(
            event: *mut c_void,
            string_length: usize,
            unicode_string: *const u16,
        );
        fn CGEventSetFlags(event: *mut c_void, flags: u64);
        fn CGEventSetIntegerValueField(event: *mut c_void, field: u32, value: i64);
        fn CGEventCreateScrollWheelEvent2(
            source: *const c_void,
            units: u32,
            wheel_count: u32,
            wheel1: i32,
            wheel2: i32,
            wheel3: i32,
        ) -> *mut c_void;
        fn CGEventPost(tap: u32, event: *mut c_void);
    }

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> bool;
        fn AXIsProcessTrustedWithOptions(options: *const c_void) -> bool;
        static kAXTrustedCheckOptionPrompt: *const c_void;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *const c_void);
        fn CFDictionaryCreate(
            allocator: *const c_void,
            keys: *const *const c_void,
            values: *const *const c_void,
            num_values: isize,
            key_callbacks: *const c_void,
            value_callbacks: *const c_void,
        ) -> *mut c_void;
        static kCFBooleanTrue: *const c_void;
        static kCFTypeDictionaryKeyCallBacks: c_void;
        static kCFTypeDictionaryValueCallBacks: c_void;
    }

    pub fn is_accessibility_trusted() -> bool {
        unsafe { AXIsProcessTrusted() }
    }

    pub fn prompt_accessibility_trust() -> bool {
        unsafe {
            let keys = [kAXTrustedCheckOptionPrompt];
            let values = [kCFBooleanTrue];
            let dict = CFDictionaryCreate(
                std::ptr::null(),
                keys.as_ptr(),
                values.as_ptr(),
                1,
                &kCFTypeDictionaryKeyCallBacks as *const c_void,
                &kCFTypeDictionaryValueCallBacks as *const c_void,
            );
            let trusted = AXIsProcessTrustedWithOptions(dict);
            if !dict.is_null() {
                CFRelease(dict);
            }
            trusted
        }
    }

    pub fn main_display_logical_size() -> (u32, u32) {
        unsafe {
            let id = CGMainDisplayID();
            let w = CGDisplayPixelsWide(id) as u32;
            let h = CGDisplayPixelsHigh(id) as u32;
            if w > 0 && h > 0 { (w, h) } else { (1440, 900) }
        }
    }

    pub fn get_cursor_pos() -> CGPoint {
        unsafe {
            let ev = CGEventCreate(std::ptr::null());
            if ev.is_null() {
                return CGPoint { x: 0.0, y: 0.0 };
            }
            let pt = CGEventGetLocation(ev);
            CFRelease(ev);
            pt
        }
    }

    fn post_mouse(ev_type: u32, pos: CGPoint, button: u32, click_state: Option<i64>) -> Result<(), String> {
        unsafe {
            let ev = CGEventCreateMouseEvent(std::ptr::null(), ev_type, pos, button);
            if ev.is_null() {
                return Err("创建 CGEvent 鼠标事件失败（请检查辅助功能权限）".to_string());
            }
            if let Some(cs) = click_state {
                CGEventSetIntegerValueField(ev, K_CG_MOUSE_EVENT_CLICK_STATE, cs);
            }
            CGEventPost(K_CG_HID_EVENT_TAP, ev);
            CFRelease(ev);
            Ok(())
        }
    }

    pub fn smooth_move_to(tx: f64, ty: f64, cancel: Option<&AtomicBool>) -> Result<(), String> {
        let start = get_cursor_pos();
        let dx = tx - start.x;
        let dy = ty - start.y;
        let dist = (dx * dx + dy * dy).sqrt();
        let steps = if dist < 24.0 { 2 } else { 12 };
        let mut expected = start;

        for i in 1..=steps {
            if let Some(c) = cancel {
                if c.load(Ordering::Relaxed) {
                    return Err("已取消执行".to_string());
                }
            }
            if i > 2 {
                let actual = get_cursor_pos();
                let drift = ((actual.x - expected.x).powi(2) + (actual.y - expected.y).powi(2)).sqrt();
                let moved_from_start = ((actual.x - start.x).powi(2) + (actual.y - start.y).powi(2)).sqrt();
                if moved_from_start > 20.0 && drift > 140.0 {
                    return Err("HUMAN_TAKEOVER: 检测到你手动移动了鼠标，Skydive 已自动暂停让权".to_string());
                }
            }
            let t = i as f64 / steps as f64;
            let ease = 1.0 - (1.0 - t).powi(3);
            let pt = CGPoint { x: start.x + dx * ease, y: start.y + dy * ease };
            post_mouse(K_CG_EVENT_MOUSE_MOVED, pt, K_CG_MOUSE_BUTTON_LEFT, None)?;
            expected = pt;
            std::thread::sleep(Duration::from_millis(10));
        }
        Ok(())
    }

    pub fn click_at(x: f64, y: f64, clicks: i64, button_kind: &str, cancel: Option<&AtomicBool>) -> Result<(), String> {
        smooth_move_to(x, y, cancel)?;
        std::thread::sleep(Duration::from_millis(25));
        let pt = CGPoint { x, y };
        match button_kind {
            "right" => {
                post_mouse(K_CG_EVENT_RIGHT_MOUSE_DOWN, pt, K_CG_MOUSE_BUTTON_RIGHT, Some(1))?;
                std::thread::sleep(Duration::from_millis(20));
                post_mouse(K_CG_EVENT_RIGHT_MOUSE_UP, pt, K_CG_MOUSE_BUTTON_RIGHT, Some(1))?;
            }
            "middle" => {
                post_mouse(K_CG_EVENT_OTHER_MOUSE_DOWN, pt, K_CG_MOUSE_BUTTON_CENTER, Some(1))?;
                std::thread::sleep(Duration::from_millis(20));
                post_mouse(K_CG_EVENT_OTHER_MOUSE_UP, pt, K_CG_MOUSE_BUTTON_CENTER, Some(1))?;
            }
            _ => {
                for c in 1..=clicks {
                    post_mouse(K_CG_EVENT_LEFT_MOUSE_DOWN, pt, K_CG_MOUSE_BUTTON_LEFT, Some(c))?;
                    std::thread::sleep(Duration::from_millis(18));
                    post_mouse(K_CG_EVENT_LEFT_MOUSE_UP, pt, K_CG_MOUSE_BUTTON_LEFT, Some(c))?;
                    if c < clicks {
                        std::thread::sleep(Duration::from_millis(35));
                    }
                }
            }
        }
        Ok(())
    }

    pub fn drag(x1: f64, y1: f64, x2: f64, y2: f64, cancel: Option<&AtomicBool>) -> Result<(), String> {
        smooth_move_to(x1, y1, cancel)?;
        std::thread::sleep(Duration::from_millis(30));
        post_mouse(K_CG_EVENT_LEFT_MOUSE_DOWN, CGPoint { x: x1, y: y1 }, K_CG_MOUSE_BUTTON_LEFT, Some(1))?;
        let steps = 14;
        for i in 1..=steps {
            if let Some(c) = cancel {
                if c.load(Ordering::Relaxed) {
                    let _ = post_mouse(K_CG_EVENT_LEFT_MOUSE_UP, CGPoint { x: x1, y: y1 }, K_CG_MOUSE_BUTTON_LEFT, Some(1));
                    return Err("已取消执行".to_string());
                }
            }
            let t = i as f64 / steps as f64;
            let pt = CGPoint { x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t };
            post_mouse(K_CG_EVENT_LEFT_MOUSE_DRAGGED, pt, K_CG_MOUSE_BUTTON_LEFT, None)?;
            std::thread::sleep(Duration::from_millis(12));
        }
        post_mouse(K_CG_EVENT_LEFT_MOUSE_UP, CGPoint { x: x2, y: y2 }, K_CG_MOUSE_BUTTON_LEFT, Some(1))?;
        Ok(())
    }

    /// 4 方向滚动（支持 up / down / left / right）
    pub fn scroll_4way(direction: &str, amount: i32) -> Result<(), String> {
        let mag = amount.abs().clamp(1, 20);
        let (v_total, h_total) = match direction {
            "up" => (mag, 0),
            "left" => (0, mag),
            "right" => (0, -mag),
            _ => (-mag, 0), // down
        };
        let ticks = mag.clamp(1, 10);
        let v_step = if v_total == 0 { 0 } else { (v_total.abs() / ticks).max(1) * v_total.signum() };
        let h_step = if h_total == 0 { 0 } else { (h_total.abs() / ticks).max(1) * h_total.signum() };
        let wheel_count = if h_step != 0 { 2 } else { 1 };
        for _ in 0..ticks {
            unsafe {
                let ev = CGEventCreateScrollWheelEvent2(
                    std::ptr::null(),
                    K_CG_SCROLL_EVENT_UNIT_LINE,
                    wheel_count,
                    v_step,
                    h_step,
                    0,
                );
                if ev.is_null() {
                    return Err("创建滚动事件失败".to_string());
                }
                CGEventPost(K_CG_HID_EVENT_TAP, ev);
                CFRelease(ev);
            }
            std::thread::sleep(Duration::from_millis(16));
        }
        Ok(())
    }

    /// 同时兼容 macOS 键名与 Anthropic Computer Use 的 X11 键名（如 Return / BackSpace / Super_L / Page_Down）。
    fn mac_keycode(key: &str) -> Option<u16> {
        Some(match key {
            "a" => 0, "s" => 1, "d" => 2, "f" => 3, "h" => 4, "g" => 5, "z" => 6, "x" => 7,
            "c" => 8, "v" => 9, "b" => 11, "q" => 12, "w" => 13, "e" => 14, "r" => 15,
            "y" => 16, "t" => 17, "1" => 18, "2" => 19, "3" => 20, "4" => 21, "6" => 22,
            "5" => 23, "=" | "equal" | "plus" => 24, "9" => 25, "7" => 26, "-" | "minus" => 27,
            "8" => 28, "0" => 29, "]" | "bracketright" => 30, "o" => 31, "u" => 32,
            "[" | "bracketleft" => 33, "i" => 34, "p" => 35,
            "enter" | "return" | "kp_enter" => 36,
            "l" => 37, "j" => 38, "'" | "apostrophe" => 39, "k" => 40,
            ";" | "semicolon" => 41, "\\" | "backslash" => 42, "," | "comma" => 43,
            "/" | "slash" => 44, "n" => 45, "m" => 46, "." | "period" => 47,
            "tab" | "iso_left_tab" => 48, "space" | " " => 49, "`" | "grave" => 50,
            "backspace" | "delete" => 51,
            "esc" | "escape" => 53,
            "f5" => 96, "f6" => 97, "f7" => 98, "f3" => 99, "f8" => 100, "f9" => 101,
            "f11" => 103, "f10" => 109, "f12" => 111,
            "home" => 115, "pageup" | "page_up" | "prior" => 116, "forwarddelete" => 117, "f4" => 118,
            "end" => 119, "f2" => 120, "pagedown" | "page_down" | "next" => 121, "f1" => 122,
            "left" => 123, "right" => 124, "down" => 125, "up" => 126,
            _ => return None,
        })
    }

    pub fn press_hotkey(keys: &str) -> Result<(), String> {
        let mut flags: u64 = 0;
        let mut main_key = String::new();
        for raw_part in keys.split('+') {
            let p = raw_part.trim().to_ascii_lowercase();
            match p.as_str() {
                "cmd" | "command" | "meta" | "meta_l" | "meta_r" | "super" | "super_l" | "super_r" => {
                    flags |= K_CG_EVENT_FLAG_MASK_COMMAND;
                }
                "ctrl" | "control" | "control_l" | "control_r" => {
                    flags |= K_CG_EVENT_FLAG_MASK_CONTROL;
                }
                "alt" | "alt_l" | "alt_r" | "opt" | "option" => {
                    flags |= K_CG_EVENT_FLAG_MASK_ALTERNATE;
                }
                "shift" | "shift_l" | "shift_r" => {
                    flags |= K_CG_EVENT_FLAG_MASK_SHIFT;
                }
                other => main_key = other.to_string(),
            }
        }
        let code = mac_keycode(&main_key).ok_or_else(|| format!("无法识别的按键：{keys}"))?;
        unsafe {
            let down = CGEventCreateKeyboardEvent(std::ptr::null(), code, true);
            let up = CGEventCreateKeyboardEvent(std::ptr::null(), code, false);
            if down.is_null() || up.is_null() {
                if !down.is_null() { CFRelease(down); }
                if !up.is_null() { CFRelease(up); }
                return Err("创建键盘事件失败（请检查辅助功能权限）".to_string());
            }
            if flags != 0 {
                CGEventSetFlags(down, flags);
                CGEventSetFlags(up, flags);
            }
            CGEventPost(K_CG_HID_EVENT_TAP, down);
            std::thread::sleep(Duration::from_millis(18));
            CGEventPost(K_CG_HID_EVENT_TAP, up);
            CFRelease(down);
            CFRelease(up);
        }
        Ok(())
    }

    pub fn type_unicode_text(text: &str) -> Result<(), String> {
        let utf16: Vec<u16> = text.encode_utf16().collect();
        for chunk in utf16.chunks(16) {
            unsafe {
                let down = CGEventCreateKeyboardEvent(std::ptr::null(), 0, true);
                let up = CGEventCreateKeyboardEvent(std::ptr::null(), 0, false);
                if down.is_null() || up.is_null() {
                    if !down.is_null() { CFRelease(down); }
                    if !up.is_null() { CFRelease(up); }
                    return Err("创建文本输入事件失败".to_string());
                }
                CGEventKeyboardSetUnicodeString(down, chunk.len(), chunk.as_ptr());
                CGEventKeyboardSetUnicodeString(up, chunk.len(), chunk.as_ptr());
                CGEventPost(K_CG_HID_EVENT_TAP, down);
                CGEventPost(K_CG_HID_EVENT_TAP, up);
                CFRelease(down);
                CFRelease(up);
            }
            std::thread::sleep(Duration::from_millis(12));
        }
        Ok(())
    }
}

fn run_with_timeout(cmd: &mut Command, timeout_ms: u64) -> Result<(bool, String), String> {
    let mut child = cmd
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("启动命令失败: {e}"))?;
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                let out = child.wait_with_output().map_err(|e| format!("读取命令输出失败: {e}"))?;
                let mut combined = String::from_utf8_lossy(&out.stdout).to_string();
                let err_txt = String::from_utf8_lossy(&out.stderr);
                if !err_txt.trim().is_empty() {
                    if !combined.is_empty() {
                        combined.push('\n');
                    }
                    combined.push_str(err_txt.trim());
                }
                let clipped: String = combined.trim().chars().take(3200).collect();
                return Ok((out.status.success(), clipped));
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("命令执行超过 {}ms 已超时中止", timeout_ms));
                }
                std::thread::sleep(Duration::from_millis(30));
            }
            Err(e) => return Err(format!("等待命令失败: {e}")),
        }
    }
}

fn execute_bash_tool(command: &str) -> Result<(String, String), String> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Err("命令不能为空".to_string());
    }
    #[cfg(unix)]
    let res = run_with_timeout(Command::new("/bin/zsh").args(["-lc", trimmed]), 15_000)?;
    #[cfg(windows)]
    let res = run_with_timeout(
        hide_console(&mut Command::new("powershell.exe"))
            .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", trimmed]),
        15_000,
    )?;
    let (ok, output) = res;
    if ok {
        let summary = if output.is_empty() {
            format!("命令执行成功（无输出）：{trimmed}")
        } else {
            format!("命令执行成功（返回 {} 字符）", output.chars().count())
        };
        Ok((summary, output))
    } else {
        Err(if output.is_empty() {
            format!("命令执行失败：{trimmed}")
        } else {
            format!("命令执行失败：{output}")
        })
    }
}

fn read_clipboard_text() -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        let (ok, out) = run_with_timeout(&mut Command::new("pbpaste"), 2000)?;
        if ok { Ok(out) } else { Err("读取剪贴板失败".into()) }
    }
    #[cfg(windows)]
    {
        let (ok, out) = run_with_timeout(
            hide_console(&mut Command::new("powershell.exe"))
                .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", "Get-Clipboard"]),
            2000,
        )?;
        if ok { Ok(out) } else { Err("读取剪贴板失败".into()) }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Err("当前平台暂不支持剪贴板读取".into())
    }
}

fn write_clipboard_text(text: &str) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        let mut pb = Command::new("pbcopy")
            .stdin(std::process::Stdio::piped())
            .spawn()
            .map_err(|e| format!("写入剪贴板失败: {e}"))?;
        if let Some(mut stdin) = pb.stdin.take() {
            use std::io::Write;
            let _ = stdin.write_all(text.as_bytes());
        }
        let _ = pb.wait();
        Ok(format!("已写入 {} 个字符到剪贴板", text.chars().count()))
    }
    #[cfg(windows)]
    {
        let out = hide_console(&mut Command::new("powershell.exe"))
            .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-STA", "-Command", "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::SetText($env:READX_CB_TXT)"])
            .env("READX_CB_TXT", text)
            .output()
            .map_err(|e| format!("写入剪贴板失败: {e}"))?;
        if out.status.success() {
            Ok(format!("已写入 {} 个字符到剪贴板", text.chars().count()))
        } else {
            Err("写入剪贴板失败".into())
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = text;
        Err("当前平台暂不支持剪贴板写入".into())
    }
}

fn check_accessibility_permission() -> (bool, String) {
    #[cfg(target_os = "macos")]
    {
        if mac_native::is_accessibility_trusted() {
            (true, "已授权辅助功能（CoreGraphics FFI + AX 控件树就绪）".to_string())
        } else {
            (
                false,
                "尚未开启辅助功能权限：请在「系统设置 → 隐私与安全性 → 辅助功能」勾选 ReadX 后重试".to_string(),
            )
        }
    }
    #[cfg(windows)]
    {
        (true, "Windows 原生桌面操控就绪".to_string())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        (false, "Linux 预览环境暂仅支持 dry-run / guide 模式".to_string())
    }
}

fn check_screen_size() -> (u32, u32) {
    #[cfg(target_os = "macos")]
    {
        mac_native::main_display_logical_size()
    }
    #[cfg(windows)]
    {
        if let Ok((true, s)) = run_with_timeout(
            hide_console(&mut Command::new("powershell.exe")).args([
                "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command",
                "Add-Type -AssemblyName System.Windows.Forms; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; Write-Output \"$($b.Width) $($b.Height)\"",
            ]),
            2500,
        ) {
            let nums: Vec<u32> = s.split_whitespace().filter_map(|t| t.parse::<u32>().ok()).collect();
            if nums.len() >= 2 && nums[0] > 0 && nums[1] > 0 {
                return (nums[0], nums[1]);
            }
        }
        (1920, 1080)
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        (1440, 900)
    }
}

fn current_cursor_xy() -> (f64, f64) {
    #[cfg(target_os = "macos")]
    {
        let p = mac_native::get_cursor_pos();
        (p.x, p.y)
    }
    #[cfg(not(target_os = "macos"))]
    {
        (0.0, 0.0)
    }
}

/// 读取当前前台激活应用名称与窗口标题（带 900ms 硬超时保护，绝不阻塞）。
fn read_frontmost_context() -> String {
    #[cfg(target_os = "macos")]
    {
        if !mac_native::is_accessibility_trusted() {
            return "macOS 桌面".to_string();
        }
        let script = r#"
tell application "System Events"
  set frontApp to first application process whose frontmost is true
  set appName to name of frontApp
  set winTitle to ""
  try
    if (count of windows of frontApp) > 0 then
      set winTitle to name of front window of frontApp
    end if
  end try
  return appName & " | " & winTitle
end tell
"#;
        if let Ok((true, s)) = run_with_timeout(Command::new("osascript").args(["-e", script]), 900) {
            if !s.is_empty() {
                return s;
            }
        }
        "macOS 桌面".to_string()
    }
    #[cfg(windows)]
    {
        let script = r#"
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class FgWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int max);
}
"@
$h = [FgWin]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 256
[FgWin]::GetWindowText($h, $sb, 256) | Out-Null
Write-Output $sb.ToString()
"#;
        if let Ok((true, s)) = run_with_timeout(
            hide_console(&mut Command::new("powershell.exe"))
                .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script]),
            1200,
        ) {
            if !s.is_empty() {
                return s;
            }
        }
        "Windows 桌面".to_string()
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        "Desktop".to_string()
    }
}

/// 提取 macOS 前台窗口的真实可交互无障碍控件树（按钮、输入框、标签页等），供 Computer Use 精准点击。
fn read_accessibility_elements(sw: u32, sh: u32, img_w: u32, img_h: u32) -> Vec<UiElementInfo> {
    #[cfg(target_os = "macos")]
    {
        if !mac_native::is_accessibility_trusted() || sw == 0 || sh == 0 {
            return vec![];
        }
        let script = r#"
tell application "System Events"
  set frontApp to first application process whose frontmost is true
  if (count of windows of frontApp) = 0 then return ""
  set w to front window of frontApp
  set outLines to {}
  set elems to {}
  try
    set elems to (UI elements of w) & (buttons of w) & (text fields of w)
  end try
  try
    repeat with tb in (toolbars of w)
      set elems to elems & (UI elements of tb)
    end repeat
  end try
  set n to 0
  repeat with el in elems
    if n >= 30 then exit repeat
    try
      set r to role of el
      if r is in {"AXButton", "AXTextField", "AXTextArea", "AXSearchField", "AXPopUpButton", "AXCheckBox", "AXRadioButton", "AXMenuButton", "AXLink"} then
        set t to ""
        try
          set t to title of el
        end try
        if t is "" then
          try
            set t to description of el
          end try
        end if
        if t is "" then
          try
            set t to value of el as text
          end try
        end if
        set p to position of el
        set sz to size of el
        set cx to (item 1 of p) + ((item 1 of sz) / 2)
        set cy to (item 2 of p) + ((item 2 of sz) / 2)
        if cx > 0 and cy > 0 and (item 1 of sz) > 6 and (item 2 of sz) > 6 then
          set n to n + 1
          set end of outLines to (r & "\t" & t & "\t" & (round cx) & "\t" & (round cy))
        end if
      end if
    end try
  end repeat
  set AppleScript's text item delimiters to linefeed
  return outLines as text
end tell
"#;
        let Ok((true, out)) = run_with_timeout(Command::new("osascript").args(["-e", script]), 900) else {
            return vec![];
        };
        let mut res = Vec::new();
        for line in out.lines() {
            let parts: Vec<&str> = line.split('\t').collect();
            if parts.len() < 4 {
                continue;
            }
            let role = parts[0].trim().trim_start_matches("AX").to_string();
            let title: String = parts[1].trim().chars().take(40).collect();
            let Ok(cx) = parts[2].trim().parse::<f64>() else { continue; };
            let Ok(cy) = parts[3].trim().parse::<f64>() else { continue; };
            let nx = (cx / sw as f64).clamp(0.0, 1.0);
            let ny = (cy / sh as f64).clamp(0.0, 1.0);
            let id = res.len() + 1;
            res.push(UiElementInfo {
                id,
                role,
                title,
                x: nx,
                y: ny,
                img_x: (nx * img_w as f64).round() as u32,
                img_y: (ny * img_h as f64).round() as u32,
            });
        }
        res
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (sw, sh, img_w, img_h);
        vec![]
    }
}

fn capture_screen_png_bytes() -> Result<(Vec<u8>, u32, u32), String> {
    let (lw, lh) = check_screen_size();
    #[cfg(target_os = "macos")]
    {
        let tmp = std::env::temp_dir().join(format!("readx-skydive-{}.png", Uuid::new_v4().simple()));
        let status = Command::new("screencapture")
            .args(["-x", "-t", "png"])
            .arg(&tmp)
            .output()
            .map_err(|e| format!("调用 screencapture 失败: {e}"))?;
        if !status.status.success() || !tmp.is_file() {
            let err = String::from_utf8_lossy(&status.stderr).trim().to_string();
            let _ = std::fs::remove_file(&tmp);
            return Err(if err.is_empty() {
                "截屏失败：请在「系统设置 → 隐私与安全性 → 屏幕录制」中允许 ReadX".to_string()
            } else {
                format!("截屏失败：{err}（请检查屏幕录制权限）")
            });
        }
        let _ = Command::new("sips").args(["-Z", "1280"]).arg(&tmp).output();
        let bytes = std::fs::read(&tmp).map_err(|e| format!("读取截图失败: {e}"))?;
        let _ = std::fs::remove_file(&tmp);
        if bytes.is_empty() {
            return Err("截图文件为空，请确认已开启屏幕录制权限".to_string());
        }
        return Ok((bytes, lw, lh));
    }
    #[cfg(windows)]
    {
        let tmp: PathBuf = std::env::temp_dir().join(format!("readx-skydive-{}.png", Uuid::new_v4().simple()));
        let script = r#"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
$g.Dispose()
$maxW = 1280
if ($bmp.Width -gt $maxW) {
  $newH = [int][Math]::Round($bmp.Height * ($maxW / $bmp.Width))
  $scaled = New-Object System.Drawing.Bitmap $bmp, $maxW, $newH
  $bmp.Dispose()
  $bmp = $scaled
}
$bmp.Save($env:READX_SKYDIVE_OUT, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
"#;
        let out = hide_console(&mut Command::new("powershell.exe"))
            .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script])
            .env("READX_SKYDIVE_OUT", tmp.to_string_lossy().as_ref())
            .output()
            .map_err(|e| format!("Windows 截屏失败: {e}"))?;
        if !out.status.success() || !tmp.is_file() {
            let _ = std::fs::remove_file(&tmp);
            return Err("Windows 截屏失败，请重试".to_string());
        }
        let bytes = std::fs::read(&tmp).map_err(|e| format!("读取截图失败: {e}"))?;
        let _ = std::fs::remove_file(&tmp);
        return Ok((bytes, lw, lh));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Err("当前平台暂不支持原生截屏".to_string())
    }
}

fn append_history(state: &AppState, entry: Value) {
    let mut list = state
        .load_app_state_value(HISTORY_KEY)
        .ok()
        .flatten()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    list.insert(0, entry);
    if list.len() > MAX_HISTORY_ITEMS {
        list.truncate(MAX_HISTORY_ITEMS);
    }
    let _ = state.save_app_state_value(HISTORY_KEY, &Value::Array(list));
}

/// 返回 (简短结果说明, 可选详细输出如 bash stdout / 剪贴板内容)
fn execute_native_step(
    step: &SkydiveStep,
    sw: u32,
    sh: u32,
    cancel: Option<&AtomicBool>,
) -> Result<(String, Option<String>), String> {
    // 跨平台工具优先处理（不依赖平台鼠标注入）
    match step.action.as_str() {
        "bash" => {
            let cmd = step.command.as_deref().or(step.text.as_deref()).unwrap_or("");
            let (msg, out) = execute_bash_tool(cmd)?;
            return Ok((msg, if out.is_empty() { None } else { Some(out) }));
        }
        "clipboard_read" => {
            let txt = read_clipboard_text()?;
            return Ok((
                format!("已读取剪贴板（{} 字符）", txt.chars().count()),
                Some(txt),
            ));
        }
        "clipboard_write" => {
            let msg = write_clipboard_text(step.text.as_deref().unwrap_or(""))?;
            return Ok((msg, None));
        }
        "cursor_position" => {
            let (cx, cy) = current_cursor_xy();
            let detail = format!("当前鼠标坐标：({:.0}, {:.0})", cx, cy);
            return Ok((detail.clone(), Some(detail)));
        }
        "screenshot" => {
            return Ok(("已请求重新截屏观察".to_string(), None));
        }
        "wait" => {
            let ms = step.ms.unwrap_or(700).clamp(150, 5000);
            std::thread::sleep(Duration::from_millis(ms));
            return Ok((format!("已等待 {ms}ms"), None));
        }
        "say" => {
            return Ok((step.text.clone().unwrap_or_else(|| step.reason.clone()), None));
        }
        _ => {}
    }

    #[cfg(target_os = "macos")]
    {
        let px = (step.x.unwrap_or(0.5) * sw as f64).clamp(1.0, (sw.saturating_sub(2)) as f64);
        let py = (step.y.unwrap_or(0.5) * sh as f64).clamp(1.0, (sh.saturating_sub(2)) as f64);
        let needs_ax = matches!(
            step.action.as_str(),
            "move" | "click" | "click_element" | "double_click" | "triple_click"
            | "right_click" | "middle_click" | "drag" | "scroll" | "type" | "press"
        );
        if needs_ax && !mac_native::is_accessibility_trusted() {
            return Err("尚未授权 macOS「辅助功能」权限，系统已阻止键鼠控制。请点右上角「需开辅助功能 → 去授权」，在系统设置中勾选 ReadX 后立即生效。".to_string());
        }
        let msg = match step.action.as_str() {
            "open_app" => {
                let app = step
                    .app
                    .as_deref()
                    .and_then(sanitize_app_name)
                    .ok_or_else(|| "缺少合法的应用名称".to_string())?;
                let out = Command::new("open")
                    .args(["-a", &app])
                    .output()
                    .map_err(|e| format!("启动应用失败: {e}"))?;
                if !out.status.success() {
                    return Err(format!("无法打开应用「{app}」：{}", String::from_utf8_lossy(&out.stderr).trim()));
                }
                std::thread::sleep(Duration::from_millis(450));
                format!("已打开并前置应用 {app}")
            }
            "open_url" => {
                let url = step
                    .url
                    .as_deref()
                    .or(step.text.as_deref())
                    .and_then(sanitize_url)
                    .ok_or_else(|| "缺少合法的 http(s) 网址".to_string())?;
                let out = Command::new("open")
                    .arg(&url)
                    .output()
                    .map_err(|e| format!("打开网址失败: {e}"))?;
                if !out.status.success() {
                    return Err(format!("打开网址失败：{}", String::from_utf8_lossy(&out.stderr).trim()));
                }
                std::thread::sleep(Duration::from_millis(500));
                format!("已在默认浏览器打开 {url}")
            }
            "move" => {
                mac_native::smooth_move_to(px, py, cancel)?;
                format!("已移动鼠标到 ({:.0}, {:.0})", px, py)
            }
            "click" | "click_element" => {
                mac_native::click_at(px, py, 1, "left", cancel)?;
                format!("已在 ({:.0}, {:.0}) 执行左键单击", px, py)
            }
            "double_click" => {
                mac_native::click_at(px, py, 2, "left", cancel)?;
                format!("已在 ({:.0}, {:.0}) 执行双击", px, py)
            }
            "triple_click" => {
                mac_native::click_at(px, py, 3, "left", cancel)?;
                format!("已在 ({:.0}, {:.0}) 执行三击", px, py)
            }
            "right_click" => {
                mac_native::click_at(px, py, 1, "right", cancel)?;
                format!("已在 ({:.0}, {:.0}) 执行右键点击", px, py)
            }
            "middle_click" => {
                mac_native::click_at(px, py, 1, "middle", cancel)?;
                format!("已在 ({:.0}, {:.0}) 执行中键点击", px, py)
            }
            "drag" => {
                let tx = (step.to_x.unwrap_or(step.x.unwrap_or(0.5)) * sw as f64).clamp(1.0, (sw.saturating_sub(2)) as f64);
                let ty = (step.to_y.unwrap_or(step.y.unwrap_or(0.5)) * sh as f64).clamp(1.0, (sh.saturating_sub(2)) as f64);
                mac_native::drag(px, py, tx, ty, cancel)?;
                format!("已从 ({:.0}, {:.0}) 拖拽至 ({:.0}, {:.0})", px, py, tx, ty)
            }
            "scroll" => {
                if step.x.is_some() && step.y.is_some() {
                    mac_native::smooth_move_to(px, py, cancel)?;
                }
                let dir = step.scroll_direction.as_deref().unwrap_or_else(|| {
                    if step.delta.unwrap_or(6) < 0 { "up" } else { "down" }
                });
                let amt = step.delta.unwrap_or(6).abs();
                mac_native::scroll_4way(dir, amt)?;
                format!("已向 {dir} 滚动 {amt} 格")
            }
            "type" => {
                let text = step.text.as_deref().unwrap_or("");
                if step.x.is_some() && step.y.is_some() {
                    mac_native::click_at(px, py, 1, "left", cancel)?;
                    std::thread::sleep(Duration::from_millis(120));
                }
                if !text.is_empty() {
                    if text.contains('\n') || text.chars().count() > 80 {
                        let _ = write_clipboard_text(text)?;
                        mac_native::press_hotkey("cmd+v")?;
                    } else {
                        mac_native::type_unicode_text(text)?;
                    }
                }
                if step.submit == Some(true) {
                    std::thread::sleep(Duration::from_millis(80));
                    mac_native::press_hotkey("enter")?;
                }
                format!(
                    "已输入 {} 个字符{}",
                    text.chars().count(),
                    if step.submit == Some(true) { "并按回车" } else { "" }
                )
            }
            "press" => {
                let keys = step.keys.as_deref().unwrap_or("").trim();
                if keys.is_empty() {
                    return Err("缺少快捷键定义".to_string());
                }
                mac_native::press_hotkey(keys)?;
                format!("已按下快捷键 {keys}")
            }
            other => return Err(format!("暂不支持的动作类型：{other}")),
        };
        Ok((msg, None))
    }

    #[cfg(windows)]
    {
        let px = (step.x.unwrap_or(0.5) * sw as f64).round() as i32;
        let py = (step.y.unwrap_or(0.5) * sh as f64).round() as i32;
        let msg = match step.action.as_str() {
            "open_app" => {
                let app = step.app.as_deref().and_then(sanitize_app_name).ok_or_else(|| "缺少合法的应用名称".to_string())?;
                let out = hide_console(&mut Command::new("powershell.exe"))
                    .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", "Start-Process $env:READX_SKYDIVE_APP"])
                    .env("READX_SKYDIVE_APP", &app)
                    .output()
                    .map_err(|e| format!("启动应用失败: {e}"))?;
                if !out.status.success() { return Err(format!("无法打开应用「{app}」")); }
                std::thread::sleep(Duration::from_millis(450));
                format!("已打开应用 {app}")
            }
            "open_url" => {
                let url = step.url.as_deref().or(step.text.as_deref()).and_then(sanitize_url).ok_or_else(|| "缺少合法的 http(s) 网址".to_string())?;
                let out = hide_console(&mut Command::new("powershell.exe"))
                    .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", "Start-Process $env:READX_SKYDIVE_URL"])
                    .env("READX_SKYDIVE_URL", &url)
                    .output()
                    .map_err(|e| format!("打开网址失败: {e}"))?;
                if !out.status.success() { return Err(format!("无法打开网址 {url}")); }
                format!("已打开网址 {url}")
            }
            "move" | "click" | "click_element" | "double_click" | "triple_click" | "right_click" | "middle_click" | "drag" | "scroll" => {
                let action = step.action.as_str();
                let tx = (step.to_x.unwrap_or(step.x.unwrap_or(0.5)) * sw as f64).round() as i32;
                let ty = (step.to_y.unwrap_or(step.y.unwrap_or(0.5)) * sh as f64).round() as i32;
                let wheel = -step.delta.unwrap_or(6) * 120;
                let script = format!(
                    r#"
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class SkydiveWin {{
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, int d, IntPtr e);
}}
"@
[SkydiveWin]::SetCursorPos({px}, {py}) | Out-Null
switch ("{action}") {{
  "click" {{ [SkydiveWin]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero); [SkydiveWin]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero) }}
  "click_element" {{ [SkydiveWin]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero); [SkydiveWin]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero) }}
  "double_click" {{ [SkydiveWin]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero); [SkydiveWin]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero); Start-Sleep -Milliseconds 60; [SkydiveWin]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero); [SkydiveWin]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero) }}
  "triple_click" {{ for($i=0;$i -lt 3;$i++){{ [SkydiveWin]::mouse_event(0x0002,0,0,0,[IntPtr]::Zero); [SkydiveWin]::mouse_event(0x0004,0,0,0,[IntPtr]::Zero); Start-Sleep -Milliseconds 50 }} }}
  "right_click" {{ [SkydiveWin]::mouse_event(0x0008, 0, 0, 0, [IntPtr]::Zero); [SkydiveWin]::mouse_event(0x0010, 0, 0, 0, [IntPtr]::Zero) }}
  "middle_click" {{ [SkydiveWin]::mouse_event(0x0020, 0, 0, 0, [IntPtr]::Zero); [SkydiveWin]::mouse_event(0x0040, 0, 0, 0, [IntPtr]::Zero) }}
  "drag" {{ [SkydiveWin]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero); Start-Sleep -Milliseconds 50; [SkydiveWin]::SetCursorPos({tx}, {ty}) | Out-Null; Start-Sleep -Milliseconds 50; [SkydiveWin]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero) }}
  "scroll" {{ [SkydiveWin]::mouse_event(0x0800, 0, 0, {wheel}, [IntPtr]::Zero) }}
}}
"#
                );
                let out = hide_console(&mut Command::new("powershell.exe"))
                    .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &script])
                    .output()
                    .map_err(|e| format!("Windows 输入执行失败: {e}"))?;
                if !out.status.success() {
                    return Err(format!("Windows 输入执行失败：{}", String::from_utf8_lossy(&out.stderr).trim()));
                }
                format!("已在 ({px}, {py}) 执行 {action}")
            }
            "type" => {
                let text = step.text.as_deref().unwrap_or("");
                let submit = if step.submit == Some(true) { "[System.Windows.Forms.SendKeys]::SendWait('{ENTER}')" } else { "" };
                let script = format!(
                    "Add-Type -AssemblyName System.Windows.Forms\n[System.Windows.Forms.Clipboard]::SetText($env:READX_SKYDIVE_TEXT)\n[System.Windows.Forms.SendKeys]::SendWait('^v')\nStart-Sleep -Milliseconds 80\n{submit}"
                );
                let out = hide_console(&mut Command::new("powershell.exe"))
                    .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-STA", "-Command", &script])
                    .env("READX_SKYDIVE_TEXT", text)
                    .output()
                    .map_err(|e| format!("Windows 文本输入失败: {e}"))?;
                if !out.status.success() { return Err("Windows 文本输入失败".to_string()); }
                format!("已输入 {} 个字符", text.chars().count())
            }
            "press" => {
                let keys = step.keys.as_deref().unwrap_or("").trim();
                if keys.is_empty() { return Err("缺少快捷键定义".to_string()); }
                let mut send_keys = String::new();
                for p in keys.split('+').map(|x| x.trim().to_ascii_lowercase()) {
                    match p.as_str() {
                        "ctrl" | "control" | "control_l" | "cmd" | "command" | "super_l" => send_keys.push('^'),
                        "alt" | "alt_l" | "opt" | "option" => send_keys.push('%'),
                        "shift" | "shift_l" => send_keys.push('+'),
                        "enter" | "return" => send_keys.push_str("{ENTER}"),
                        "esc" | "escape" => send_keys.push_str("{ESC}"),
                        "tab" => send_keys.push_str("{TAB}"),
                        "space" => send_keys.push(' '),
                        "backspace" => send_keys.push_str("{BS}"),
                        "delete" => send_keys.push_str("{DEL}"),
                        "left" => send_keys.push_str("{LEFT}"),
                        "right" => send_keys.push_str("{RIGHT}"),
                        "up" => send_keys.push_str("{UP}"),
                        "down" => send_keys.push_str("{DOWN}"),
                        "pageup" | "page_up" => send_keys.push_str("{PGUP}"),
                        "pagedown" | "page_down" => send_keys.push_str("{PGDN}"),
                        other => send_keys.push_str(other),
                    }
                }
                let out = hide_console(&mut Command::new("powershell.exe"))
                    .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait($env:READX_SKYDIVE_KEYS)"])
                    .env("READX_SKYDIVE_KEYS", &send_keys)
                    .output()
                    .map_err(|e| format!("按键执行失败: {e}"))?;
                if !out.status.success() { return Err("按键执行失败".to_string()); }
                format!("已按下 {keys}")
            }
            other => return Err(format!("暂不支持的动作类型：{other}")),
        };
        Ok((msg, None))
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = (sw, sh, cancel);
        Err("Linux 预览环境暂不支持直接注入键鼠，请使用 bash 或 dry-run 模式".to_string())
    }
}

const COMPUTER_USE_SYSTEM_PROMPT: &str = r#"你是 ReadX Skydive Computer Use Agent —— 具备原生 Computer Use 工具能力的自主桌面控制系统。
你可以直接调用 `computer` 工具操作鼠标、键盘、滚动、打开应用/网址、点击无障碍控件、读写剪贴板，以及调用 `bash` 工具执行终端命令。

核心准则：
1. 你看到的截图尺寸就是 `coordinate: [x, y]` 的像素坐标系（图中叠加了 10% 间距浅蓝色网格和红点控件标记，方便精准读取像素坐标）。
2. 若提示中给出了【无障碍控件列表】且目标按钮在列表中，优先传 `element_id`（命中控件几何中心，100% 精准）；否则根据截图网格精确给出像素 `coordinate: [x, y]`。
3. 每次优先调用 1 个（最多 2 个连续确定）工具；凡是打开应用、打开网址、提交搜索、执行 bash 命令后，停止本轮等待下一轮全新截图和命令输出。
4. 能用 `open_app` / `open_url` / `bash` 一步高可靠完成的任务，优先直接用它们，不要绕弯子盲点。
5. 当从最新截图或工具输出确认用户目标已全部完成时，直接用中文简明回复结果（不再调用工具，或调用 `action: "done"`）。
6. 任何删除、格式化、发送消息/邮件、付款、密码、高危终端命令务必如实标记 `risk: "high"`，系统会自动弹窗请用户确认。
"#;

async fn plan_computer_use_turn(
    state: &AppState,
    goal: &str,
    mode: &str,
    front_app: &str,
    img_w: u32,
    img_h: u32,
    turn: usize,
    max_steps: usize,
    annotated_png: Option<&[u8]>,
    elements: &[UiElementInfo],
    history_lines: &[String],
    enable_bash: bool,
    model_override: Option<&str>,
) -> Result<(String, String, bool, Vec<SkydiveStep>, Option<String>, String), String> {
    let mut cfg = load_cfg(state);
    if let Some(m) = model_override.map(str::trim).filter(|s| !s.is_empty()) {
        cfg.model = m.to_string();
    }
    if !is_config_ready(&cfg) {
        return Err("尚未配置 AI 模型 API，请先在「设置 → AI 模型」中配置模型（推荐支持视觉与工具调用的模型，如 Claude / Gemini / GPT-4o / Qwen-VL）".to_string());
    }

    let protocol = if cfg.provider.eq_ignore_ascii_case("anthropic") || cfg.base_url.to_lowercase().contains("anthropic") {
        "anthropic-computer-use-2025-01-24".to_string()
    } else {
        "openai-computer-use-tools".to_string()
    };

    let platform = if cfg!(target_os = "macos") { "macOS" } else if cfg!(windows) { "Windows" } else { "Linux" };
    let (cx, cy) = current_cursor_xy();
    let hist = if history_lines.is_empty() {
        "暂无（第 1 轮）".to_string()
    } else {
        history_lines.iter().rev().take(12).rev().cloned().collect::<Vec<_>>().join("\n")
    };
    let elem_block = if elements.is_empty() {
        "无（请直接按图像像素坐标操作）".to_string()
    } else {
        elements
            .iter()
            .map(|e| format!("#{} {} \"{}\" @({}, {})", e.id, e.role, e.title, e.img_x, e.img_y))
            .collect::<Vec<_>>()
            .join("\n")
    };

    let user_text = format!(
        "操作系统：{platform}\n控制模式：{mode}\n轮次：第 {turn}/{max_steps} 轮\n截图坐标系：{img_w}x{img_h} 像素\n当前光标逻辑坐标：({cx:.0}, {cy:.0})\n当前前台应用与窗口：{front_app}\n\n【前台窗口无障碍控件树】\n{elem_block}\n\n【已执行步骤与工具输出】\n{hist}\n\n【用户目标】\n{goal}\n\n请调用 computer 或 bash 工具推进任务；若目标已完成，请直接总结回复。"
    );

    let mut warning: Option<String> = None;
    let turn_res = match state
        .ai_client
        .computer_use_turn(
            &cfg,
            COMPUTER_USE_SYSTEM_PROMPT,
            &user_text,
            annotated_png,
            img_w,
            img_h,
            enable_bash,
        )
        .await
    {
        Ok(r) => r,
        Err(err) => {
            let err_str = err.to_string();
            let looks_img_unsupported = annotated_png.is_some()
                && (err_str.contains("400")
                    || err_str.contains("image")
                    || err_str.contains("vision")
                    || err_str.contains("multimodal")
                    || err_str.contains("not support"));
            if !looks_img_unsupported {
                return Err(format!("Computer Use 模型调用失败：{err_str}"));
            }
            warning = Some(format!(
                "当前模型（{}）不支持图片视觉输入，已自动降级为无视觉 Computer Use 模式（可继续使用 bash、打开应用/网址、无障碍控件点击与快捷键；如需看图点击请在顶部指定视觉模型）。",
                cfg.model
            ));
            state
                .ai_client
                .computer_use_turn(
                    &cfg,
                    COMPUTER_USE_SYSTEM_PROMPT,
                    &user_text,
                    None,
                    img_w,
                    img_h,
                    enable_bash,
                )
                .await
                .map_err(|e| format!("Computer Use 降级调用失败：{e}"))?
        }
    };

    if !turn_res.tool_calls.is_empty() {
        let (mut steps, done, done_msg) = tool_calls_to_steps(&turn_res.tool_calls, img_w, img_h, elements);
        for s in &mut steps {
            apply_safety_gate(s, mode);
        }
        let thought = if !turn_res.reasoning.is_empty() {
            turn_res.reasoning
        } else if !turn_res.content.is_empty() {
            turn_res.content.clone()
        } else {
            format!("Computer Use 第 {turn} 轮调用了 {} 个工具动作。", steps.len())
        };
        let message = done_msg
            .or_else(|| if !turn_res.content.is_empty() { Some(turn_res.content) } else { None })
            .unwrap_or_else(|| {
                steps.first().map(|s| s.reason.clone()).unwrap_or_else(|| "任务已完成".to_string())
            });
        return Ok((thought, message, done, steps, warning, protocol));
    }

    // 若模型未发 tool_calls，尝试解析 JSON 计划或作为最终文本完成回复
    if turn_res.content.contains("\"steps\"") {
        let (thought, message, done, mut steps) = parse_plan_response(&turn_res.content);
        for s in &mut steps {
            apply_safety_gate(s, mode);
        }
        return Ok((thought, message, done, steps, warning, protocol));
    }

    let final_msg = if !turn_res.content.trim().is_empty() {
        turn_res.content.trim().to_string()
    } else {
        "Computer Use 任务已完成。".to_string()
    };
    Ok((turn_res.reasoning, final_msg, true, vec![], warning, protocol))
}

async fn run_autonomous_session(
    state: Arc<AppState>,
    runtime: Arc<SessionRuntime>,
    goal: String,
    mode: &'static str,
    max_steps: usize,
    use_demo: bool,
    step_aside: bool,
    enable_bash: bool,
    use_grid: bool,
    model_override: Option<String>,
) {
    let update = |f: &dyn Fn(&mut SkydiveSessionSnapshot)| {
        if let Ok(mut snap) = runtime.snapshot.lock() {
            f(&mut snap);
            snap.updated_at = now_iso();
        }
    };

    if step_aside && matches!(mode, "drive" | "confirm") {
        tokio::time::sleep(Duration::from_millis(500)).await;
    }

    let mut history_lines: Vec<String> = Vec::new();
    let mut final_steps: Vec<SkydiveStep> = Vec::new();
    let session_started = Instant::now();

    for turn in 1..=max_steps {
        if runtime.cancel.load(Ordering::Relaxed) {
            update(&|s| {
                s.phase = "stopped".into();
                s.active = false;
                s.current_step = None;
                s.pending_confirm = None;
                s.message = "已手动停止当前 Computer Use 任务".into();
            });
            break;
        }

        // 第 1 轮优先命中本地即时指令（含 `bash ...` / `打开 ...` / `向下滚动`）
        if turn == 1 {
            if let Some(mut instant) = parse_instant_command(&goal) {
                if instant.action == "bash" && !enable_bash {
                    // 用户关闭了 bash 工具则交给正常规划
                } else {
                    apply_safety_gate(&mut instant, mode);
                    update(&|s| {
                        s.turn = 1;
                        s.protocol = "instant".into();
                        s.phase = "acting".into();
                        s.thought = "命中本地即时指令语法，直接接管执行。".into();
                        s.message = instant.reason.clone();
                        s.current_step = Some(instant.clone());
                    });
                    let (ok, detail, output, dispatch_ms, status_str) =
                        execute_step_in_session(&runtime, mode, &instant, 1440, 900).await;
                    final_steps.push(instant.clone());
                    update(&|s| {
                        s.dispatch_ms = dispatch_ms;
                        s.current_step = None;
                        s.pending_confirm = None;
                        s.logs.push(SessionLogEntry {
                            id: instant.id.clone(),
                            turn: 1,
                            step: instant.clone(),
                            status: status_str.clone(),
                            detail: detail.clone(),
                            output: output.clone(),
                            dispatch_ms,
                            at: now_iso(),
                        });
                        s.phase = if runtime.cancel.load(Ordering::Relaxed) {
                            "stopped".into()
                        } else if ok {
                            "completed".into()
                        } else {
                            "failed".into()
                        };
                        s.active = false;
                        s.message = detail.clone();
                        if !ok && !runtime.cancel.load(Ordering::Relaxed) {
                            s.error = Some(detail.clone());
                        }
                    });
                    break;
                }
            }
        }

        // Observe：实时截屏 + 前台窗口 + macOS AX 控件树 + SoM 坐标网格
        update(&|s| {
            s.turn = turn;
            s.phase = "observing".into();
            s.current_step = None;
            s.message = format!("第 {turn} 轮：正在截屏并读取窗口控件树…");
        });

        let front_app = tokio::task::spawn_blocking(read_frontmost_context)
            .await
            .unwrap_or_else(|_| "桌面".to_string());

        let (model_png_opt, sw, sh, img_w, img_h, elements, capture_ms) = if use_demo {
            let (w, h) = check_screen_size();
            (None, w, h, 1280, 800, vec![], 0)
        } else {
            let t0 = Instant::now();
            match tokio::task::spawn_blocking(capture_screen_png_bytes).await {
                Ok(Ok((raw_bytes, w, h))) => {
                    let clean_b64 = base64::engine::general_purpose::STANDARD.encode(&raw_bytes);
                    let (iw, ih) = png_dimensions(&raw_bytes);
                    let elems = tokio::task::spawn_blocking(move || read_accessibility_elements(w, h, iw, ih))
                        .await
                        .unwrap_or_default();
                    let elems_for_som = elems.clone();
                    let (send_bytes, final_iw, final_ih) = if use_grid {
                        let raw_for_som = raw_bytes.clone();
                        tokio::task::spawn_blocking(move || annotate_screenshot_with_som(&raw_for_som, &elems_for_som))
                            .await
                            .unwrap_or((raw_bytes, iw, ih))
                    } else {
                        (raw_bytes, iw, ih)
                    };
                    let ms = t0.elapsed().as_millis() as u64;
                    let elem_cnt = elems.len();
                    update(&|s| {
                        s.screen_width = w;
                        s.screen_height = h;
                        s.capture_ms = ms;
                        s.front_app = front_app.clone();
                        s.ax_elements_count = elem_cnt;
                        s.last_screenshot_base64 = Some(clean_b64.clone());
                    });
                    (Some(send_bytes), w, h, final_iw, final_ih, elems, ms)
                }
                Ok(Err(err)) => {
                    update(&|s| {
                        s.phase = "failed".into();
                        s.active = false;
                        s.error = Some(err.clone());
                        s.message = err.clone();
                    });
                    break;
                }
                Err(err) => {
                    update(&|s| {
                        s.phase = "failed".into();
                        s.active = false;
                        s.error = Some(err.to_string());
                    });
                    break;
                }
            }
        };

        if runtime.cancel.load(Ordering::Relaxed) {
            update(&|s| {
                s.phase = "stopped".into();
                s.active = false;
                s.message = "已停止".into();
            });
            break;
        }

        // Think / Computer Use Tool Calling
        update(&|s| {
            s.phase = "thinking".into();
            s.front_app = front_app.clone();
            s.message = format!(
                "第 {turn} 轮：Computer Use 分析「{front_app}」（{} 个控件）…",
                elements.len()
            );
        });

        let t_infer = Instant::now();
        let plan_result = if use_demo {
            let (thought, message, mut steps) = demo_plan(&goal);
            for s in &mut steps {
                apply_safety_gate(s, mode);
            }
            Ok((thought, message, true, steps, None, "demo".to_string()))
        } else {
            plan_computer_use_turn(
                &state,
                &goal,
                mode,
                &front_app,
                img_w,
                img_h,
                turn,
                max_steps,
                model_png_opt.as_deref(),
                &elements,
                &history_lines,
                enable_bash,
                model_override.as_deref(),
            )
            .await
        };
        let infer_ms = t_infer.elapsed().as_millis() as u64;

        let (thought, message, done, steps, warn, proto) = match plan_result {
            Ok(v) => v,
            Err(err) => {
                update(&|s| {
                    s.infer_ms = infer_ms;
                    s.phase = "failed".into();
                    s.active = false;
                    s.error = Some(err.clone());
                    s.message = err.clone();
                });
                break;
            }
        };

        update(&|s| {
            s.protocol = proto.clone();
            s.capture_ms = capture_ms;
            s.infer_ms = infer_ms;
            s.thought = thought.clone();
            if !message.is_empty() {
                s.message = message.clone();
            }
            if let Some(ref w) = warn {
                s.warning = Some(w.clone());
            }
        });

        if steps.is_empty() {
            update(&|s| {
                s.phase = "completed".into();
                s.active = false;
                if s.message.is_empty() {
                    s.message = "Computer Use 任务已完成".into();
                }
            });
            break;
        }

        // Act：执行本轮工具动作
        let mut aborted_or_failed = false;
        for step in steps {
            if runtime.cancel.load(Ordering::Relaxed) {
                aborted_or_failed = true;
                update(&|s| {
                    s.phase = "stopped".into();
                    s.active = false;
                    s.current_step = None;
                    s.pending_confirm = None;
                    s.message = "已手动急停".into();
                });
                break;
            }

            update(&|s| {
                s.phase = "acting".into();
                s.current_step = Some(step.clone());
                s.message = format!("正在执行：{}", step.reason);
            });

            let (ok, detail, output, dispatch_ms, status_str) =
                execute_step_in_session(&runtime, mode, &step, sw, sh).await;
            final_steps.push(step.clone());
            let out_snip = output
                .as_deref()
                .map(|o| format!(" | 输出: {}", o.chars().take(400).collect::<String>()))
                .unwrap_or_default();
            history_lines.push(format!(
                "[第{turn}轮] {} ({}) -> {} : {}{}",
                step.action, step.reason, status_str, detail, out_snip
            ));

            update(&|s| {
                s.dispatch_ms = dispatch_ms;
                s.pending_confirm = None;
                s.logs.push(SessionLogEntry {
                    id: step.id.clone(),
                    turn,
                    step: step.clone(),
                    status: status_str.clone(),
                    detail: detail.clone(),
                    output: output.clone(),
                    dispatch_ms,
                    at: now_iso(),
                });
            });

            if detail.starts_with("HUMAN_TAKEOVER:") {
                aborted_or_failed = true;
                let clean = detail.trim_start_matches("HUMAN_TAKEOVER:").trim().to_string();
                update(&|s| {
                    s.phase = "stopped".into();
                    s.active = false;
                    s.current_step = None;
                    s.message = clean.clone();
                    s.warning = Some(clean.clone());
                });
                break;
            }

            if !ok && status_str == "failed" {
                aborted_or_failed = true;
                update(&|s| {
                    s.phase = "failed".into();
                    s.active = false;
                    s.current_step = None;
                    s.error = Some(detail.clone());
                    s.message = detail.clone();
                });
                break;
            }

            tokio::time::sleep(Duration::from_millis(220)).await;
        }

        if aborted_or_failed {
            break;
        }

        if done || use_demo || matches!(mode, "dry-run" | "guide") {
            update(&|s| {
                s.phase = "completed".into();
                s.active = false;
                s.current_step = None;
                if s.message.is_empty() {
                    s.message = "已完成所有操作步骤".into();
                }
            });
            break;
        }

        if turn == max_steps {
            update(&|s| {
                s.phase = "completed".into();
                s.active = false;
                s.current_step = None;
                s.message = format!("已达到单次最大步数上限（{max_steps} 轮），请检查桌面结果或继续追问。");
            });
            break;
        }

        tokio::time::sleep(Duration::from_millis(650)).await;
    }

    if let Ok(snap) = runtime.snapshot.lock() {
        let record = json!({
            "id": snap.id,
            "at": snap.started_at,
            "goal": snap.goal,
            "mode": snap.mode,
            "source": snap.protocol,
            "thought": snap.thought,
            "message": snap.message,
            "steps": final_steps,
            "timings": {
                "captureMs": snap.capture_ms,
                "inferMs": snap.infer_ms,
                "totalMs": session_started.elapsed().as_millis() as u64,
            },
        });
        append_history(&state, record);
    }
}

async fn execute_step_in_session(
    runtime: &Arc<SessionRuntime>,
    mode: &str,
    step: &SkydiveStep,
    sw: u32,
    sh: u32,
) -> (bool, String, Option<String>, u64, String) {
    let started = Instant::now();
    if matches!(mode, "dry-run" | "guide") {
        return (
            true,
            format!("{}（{} 模式下未实际操作电脑）", step.reason, mode),
            None,
            started.elapsed().as_millis() as u64,
            "simulated".to_string(),
        );
    }

    let must_confirm = mode == "confirm" || step.risk == "high";
    if must_confirm {
        let (tx, rx) = oneshot::channel::<bool>();
        if let Ok(mut slot) = runtime.confirm_tx.lock() {
            *slot = Some(tx);
        }
        if let Ok(mut snap) = runtime.snapshot.lock() {
            snap.phase = "awaiting_confirm".into();
            snap.pending_confirm = Some(step.clone());
            snap.message = if step.risk == "high" {
                format!("高风险拦截：{}（请确认是否允许执行）", step.reason)
            } else {
                format!("等待确认：{}", step.reason)
            };
            snap.updated_at = now_iso();
        }
        let approved = rx.await.unwrap_or(false);
        if let Ok(mut snap) = runtime.snapshot.lock() {
            snap.pending_confirm = None;
            snap.updated_at = now_iso();
        }
        if runtime.cancel.load(Ordering::Relaxed) {
            return (false, "已取消".to_string(), None, started.elapsed().as_millis() as u64, "skipped".to_string());
        }
        if !approved {
            return (true, "用户已跳过该操作".to_string(), None, started.elapsed().as_millis() as u64, "skipped".to_string());
        }
    }

    let step_owned = step.clone();
    let cancel_flag = runtime.cancel.clone();
    let exec_res = tokio::task::spawn_blocking(move || {
        execute_native_step(&step_owned, sw, sh, Some(&cancel_flag))
    })
    .await;
    let dispatch_ms = started.elapsed().as_millis() as u64;
    match exec_res {
        Ok(Ok((msg, output))) => (true, msg, output, dispatch_ms, "done".to_string()),
        Ok(Err(err)) => (false, err, None, dispatch_ms, "failed".to_string()),
        Err(err) => (false, err.to_string(), None, dispatch_ms, "failed".to_string()),
    }
}

// ============================================================================
// HTTP API Endpoints
// ============================================================================

/// GET /v1/skydive/status
pub async fn skydive_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let cfg = load_cfg(&state);
    let model_ready = is_config_ready(&cfg);
    let (acc_ok, acc_msg) = tokio::task::spawn_blocking(check_accessibility_permission)
        .await
        .unwrap_or((false, "检测失败".to_string()));
    let (sw, sh) = tokio::task::spawn_blocking(check_screen_size)
        .await
        .unwrap_or((1440, 900));
    let (cx, cy) = tokio::task::spawn_blocking(current_cursor_xy)
        .await
        .unwrap_or((0.0, 0.0));
    let front_app = if acc_ok {
        tokio::task::spawn_blocking(read_frontmost_context)
            .await
            .unwrap_or_default()
    } else {
        String::new()
    };
    let platform = if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(windows) {
        "windows"
    } else {
        "linux"
    };
    let protocol = if cfg.provider.eq_ignore_ascii_case("anthropic") || cfg.base_url.to_lowercase().contains("anthropic") {
        "anthropic-computer-use-2025-01-24"
    } else {
        "openai-computer-use-tools"
    };
    Json(json!({
        "platform": platform,
        "defaultMode": "drive",
        "computerUseProtocol": protocol,
        "capabilities": ["computer-use-tools", "som-grid", "ax-tree", "bash", "clipboard", "coregraphics-ffi"],
        "screenWidth": sw,
        "screenHeight": sh,
        "cursorPosition": [cx.round() as i32, cy.round() as i32],
        "frontApp": front_app,
        "accessibilityOk": acc_ok,
        "accessibilityMessage": acc_msg,
        "modelReady": model_ready,
        "provider": cfg.provider,
        "model": cfg.model,
        "nativeEngine": if cfg!(target_os = "macos") { "CoreGraphics FFI" } else if cfg!(windows) { "Win32 user32" } else { "preview" },
        "instantCommands": [
            "打开 Safari", "打开 Calculator", "打开 https://github.com",
            "bash ls -la ~/Desktop", "向下滚动", "按 cmd+t"
        ]
    }))
}

/// POST /v1/skydive/sessions/start — 启动完整 Computer Use 自主桌面控制闭环
pub async fn skydive_session_start(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SkydiveSessionStartRequest>,
) -> impl IntoResponse {
    let goal = req.goal.trim().to_string();
    if goal.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "请输入指令或使用语音说话").into_response();
    }
    let mode = normalize_mode(&req.mode);
    let max_steps = req.max_steps.clamp(1, 30);

    if let Ok(store) = session_store().lock() {
        if let Some(ref prev_id) = store.active_id {
            if let Some(prev) = store.sessions.get(prev_id) {
                prev.cancel.store(true, Ordering::Relaxed);
                if let Some(tx) = prev.confirm_tx.lock().ok().and_then(|mut g| g.take()) {
                    let _ = tx.send(false);
                }
            }
        }
    }

    let cfg = load_cfg(&state);
    let protocol = if cfg.provider.eq_ignore_ascii_case("anthropic") || cfg.base_url.to_lowercase().contains("anthropic") {
        "anthropic-computer-use-2025-01-24".to_string()
    } else {
        "openai-computer-use-tools".to_string()
    };

    let (sw, sh) = check_screen_size();
    let id = format!("sky-{}", &Uuid::new_v4().simple().to_string()[..10]);
    let now = now_iso();
    let snap = SkydiveSessionSnapshot {
        id: id.clone(),
        goal: goal.clone(),
        mode: mode.to_string(),
        protocol,
        enable_bash: req.enable_bash,
        use_grid: req.use_grid,
        phase: "starting".into(),
        active: true,
        turn: 0,
        max_steps,
        front_app: String::new(),
        ax_elements_count: 0,
        thought: String::new(),
        message: "正在启动 Computer Use 桌面控制引擎…".into(),
        error: None,
        warning: None,
        pending_confirm: None,
        current_step: None,
        logs: vec![],
        screen_width: sw,
        screen_height: sh,
        last_screenshot_base64: None,
        started_at: now.clone(),
        updated_at: now,
        capture_ms: 0,
        infer_ms: 0,
        dispatch_ms: 0,
    };

    let runtime = Arc::new(SessionRuntime {
        snapshot: Mutex::new(snap.clone()),
        cancel: Arc::new(AtomicBool::new(false)),
        confirm_tx: Mutex::new(None),
    });

    if let Ok(mut store) = session_store().lock() {
        store.active_id = Some(id.clone());
        store.sessions.insert(id.clone(), runtime.clone());
        if store.sessions.len() > 20 {
            let keep = id.clone();
            store.sessions.retain(|k, _| k == &keep);
        }
    }

    tokio::spawn(run_autonomous_session(
        state,
        runtime,
        goal,
        mode,
        max_steps,
        req.use_demo,
        req.step_aside,
        req.enable_bash,
        req.use_grid,
        req.model_override,
    ));

    Json(snap).into_response()
}

/// GET /v1/skydive/sessions/active
pub async fn skydive_session_active() -> impl IntoResponse {
    if let Ok(store) = session_store().lock() {
        if let Some(ref id) = store.active_id {
            if let Some(rt) = store.sessions.get(id) {
                if let Ok(snap) = rt.snapshot.lock() {
                    return Json(json!({ "session": &*snap })).into_response();
                }
            }
        }
    }
    Json(json!({ "session": Value::Null })).into_response()
}

/// POST /v1/skydive/sessions/{id}/confirm
pub async fn skydive_session_confirm(
    Path(id): Path<String>,
    Json(req): Json<SkydiveConfirmRequest>,
) -> impl IntoResponse {
    let rt = session_store()
        .lock()
        .ok()
        .and_then(|s| s.sessions.get(&id).cloned());
    let Some(rt) = rt else {
        return api_err(StatusCode::NOT_FOUND, "未找到对应的 Skydive 会话").into_response();
    };
    if let Some(tx) = rt.confirm_tx.lock().ok().and_then(|mut g| g.take()) {
        let _ = tx.send(req.approve);
    }
    Json(json!({ "ok": true, "approved": req.approve })).into_response()
}

/// POST /v1/skydive/sessions/{id}/stop
pub async fn skydive_session_stop(Path(id): Path<String>) -> impl IntoResponse {
    let rt = session_store().lock().ok().and_then(|s| {
        if id == "active" {
            s.active_id.as_ref().and_then(|aid| s.sessions.get(aid).cloned())
        } else {
            s.sessions.get(&id).cloned()
        }
    });
    if let Some(rt) = rt {
        rt.cancel.store(true, Ordering::Relaxed);
        if let Some(tx) = rt.confirm_tx.lock().ok().and_then(|mut g| g.take()) {
            let _ = tx.send(false);
        }
        if let Ok(mut snap) = rt.snapshot.lock() {
            snap.active = false;
            snap.phase = "stopped".into();
            snap.pending_confirm = None;
            snap.current_step = None;
            snap.message = "已触发急停".into();
            snap.updated_at = now_iso();
        }
    }
    Json(json!({ "ok": true })).into_response()
}

/// POST /v1/skydive/capture
pub async fn skydive_capture() -> impl IntoResponse {
    let started = Instant::now();
    let res = tokio::task::spawn_blocking(capture_screen_png_bytes).await;
    match res {
        Ok(Ok((bytes, w, h))) => {
            let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
            Json(json!({
                "imageBase64": b64,
                "screenWidth": w,
                "screenHeight": h,
                "captureMs": started.elapsed().as_millis() as u64,
                "bytes": bytes.len(),
            }))
            .into_response()
        }
        Ok(Err(err)) => api_err(StatusCode::BAD_REQUEST, err).into_response(),
        Err(err) => api_err(StatusCode::INTERNAL_SERVER_ERROR, err.to_string()).into_response(),
    }
}

/// POST /v1/skydive/plan（兼容单轮规划接口）
pub async fn skydive_plan(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SkydivePlanRequest>,
) -> impl IntoResponse {
    let started = Instant::now();
    let goal = req.goal.trim();
    if goal.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "请输入指令或使用语音说话").into_response();
    }
    let mode = normalize_mode(&req.mode);
    let capture_ms = req.capture_ms.unwrap_or(0);

    if let Some(mut instant) = parse_instant_command(goal) {
        apply_safety_gate(&mut instant, mode);
        let infer_ms = started.elapsed().as_millis() as u64;
        let record = json!({
            "id": format!("run-{}", &Uuid::new_v4().simple().to_string()[..10]),
            "at": now_iso(),
            "goal": goal,
            "mode": mode,
            "source": "instant",
            "thought": "命中本地即时指令语法，无需调用云端模型。",
            "message": instant.reason,
            "steps": [&instant],
            "timings": { "captureMs": capture_ms, "inferMs": infer_ms, "totalMs": capture_ms + infer_ms },
        });
        append_history(&state, record.clone());
        return Json(json!({
            "id": record["id"],
            "mode": mode,
            "source": "instant",
            "thought": record["thought"],
            "message": record["message"],
            "done": true,
            "steps": [instant],
            "timings": record["timings"],
        }))
        .into_response();
    }

    let cfg = load_cfg(&state);
    if req.use_demo || !is_config_ready(&cfg) {
        let (thought, message, mut steps) = demo_plan(goal);
        for s in &mut steps {
            apply_safety_gate(s, mode);
        }
        let infer_ms = started.elapsed().as_millis() as u64;
        let source = if req.use_demo { "demo" } else { "demo-fallback" };
        let record = json!({
            "id": format!("run-{}", &Uuid::new_v4().simple().to_string()[..10]),
            "at": now_iso(),
            "goal": goal,
            "mode": mode,
            "source": source,
            "thought": thought,
            "message": message,
            "steps": steps,
            "timings": { "captureMs": capture_ms, "inferMs": infer_ms, "totalMs": capture_ms + infer_ms },
        });
        append_history(&state, record.clone());
        return Json(json!({
            "id": record["id"],
            "mode": mode,
            "source": source,
            "thought": thought,
            "message": message,
            "done": true,
            "steps": steps,
            "timings": record["timings"],
        }))
        .into_response();
    }

    let png_bytes = match req.screenshot_base64.as_deref() {
        Some(b64) if !b64.trim().is_empty() => {
            let cleaned = b64.split_once(',').map(|(_, r)| r).unwrap_or(b64);
            match base64::engine::general_purpose::STANDARD.decode(cleaned.trim()) {
                Ok(b) => b,
                Err(_) => return api_err(StatusCode::BAD_REQUEST, "截图 Base64 格式无效").into_response(),
            }
        }
        _ => match tokio::task::spawn_blocking(capture_screen_png_bytes).await {
            Ok(Ok((b, _, _))) => b,
            Ok(Err(err)) => return api_err(StatusCode::BAD_REQUEST, err).into_response(),
            Err(err) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, err.to_string()).into_response(),
        },
    };
    let (iw, ih) = png_dimensions(&png_bytes);
    let front_app = tokio::task::spawn_blocking(read_frontmost_context).await.unwrap_or_default();

    match plan_computer_use_turn(&state, goal, mode, &front_app, iw, ih, 1, 1, Some(&png_bytes), &[], &[], true, None).await {
        Ok((thought, message, done, steps, warn, proto)) => {
            let infer_ms = started.elapsed().as_millis() as u64;
            let record = json!({
                "id": format!("run-{}", &Uuid::new_v4().simple().to_string()[..10]),
                "at": now_iso(),
                "goal": goal,
                "mode": mode,
                "source": proto,
                "model": cfg.model,
                "thought": thought,
                "message": message,
                "steps": steps,
                "timings": { "captureMs": capture_ms, "inferMs": infer_ms, "totalMs": capture_ms + infer_ms },
            });
            append_history(&state, record.clone());
            Json(json!({
                "id": record["id"],
                "mode": mode,
                "source": proto,
                "model": cfg.model,
                "thought": thought,
                "message": message,
                "warning": warn,
                "done": done,
                "steps": steps,
                "timings": record["timings"],
            }))
            .into_response()
        }
        Err(err) => api_err(StatusCode::BAD_GATEWAY, err).into_response(),
    }
}

/// POST /v1/skydive/execute
pub async fn skydive_execute(Json(req): Json<SkydiveExecuteRequest>) -> impl IntoResponse {
    let started = Instant::now();
    let mode = normalize_mode(&req.mode);
    let mut step = req.step;
    apply_safety_gate(&mut step, mode);

    if matches!(mode, "dry-run" | "guide") {
        return Json(json!({
            "executed": false,
            "simulated": true,
            "mode": mode,
            "stepId": step.id,
            "message": format!("{}（{} 模式下未实际操作电脑）", step.reason, mode),
            "dispatchMs": started.elapsed().as_millis() as u64,
        }))
        .into_response();
    }

    if step.risk == "high" && !req.confirmed {
        return (
            StatusCode::CONFLICT,
            Json(json!({
                "executed": false,
                "needsConfirm": true,
                "stepId": step.id,
                "error": "检测到高风险动作（可能涉及删除、发送、付款、凭据或危险终端命令），请确认后再执行。",
            })),
        )
            .into_response();
    }

    let sw = req.screen_width.unwrap_or(1440);
    let sh = req.screen_height.unwrap_or(900);
    let exec_res = tokio::task::spawn_blocking(move || execute_native_step(&step, sw, sh, None)).await;
    let dispatch_ms = started.elapsed().as_millis() as u64;
    match exec_res {
        Ok(Ok((msg, output))) => Json(json!({
            "executed": true,
            "simulated": false,
            "mode": mode,
            "message": msg,
            "output": output,
            "dispatchMs": dispatch_ms,
        }))
        .into_response(),
        Ok(Err(err)) => api_err(StatusCode::BAD_REQUEST, err).into_response(),
        Err(err) => api_err(StatusCode::INTERNAL_SERVER_ERROR, err.to_string()).into_response(),
    }
}

/// GET /v1/skydive/history
pub async fn skydive_history_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let list = state
        .load_app_state_value(HISTORY_KEY)
        .ok()
        .flatten()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    Json(json!({ "runs": list }))
}

/// DELETE /v1/skydive/history
pub async fn skydive_history_clear(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let _ = state.save_app_state_value(HISTORY_KEY, &json!([]));
    Json(json!({ "ok": true }))
}

/// POST /v1/skydive/open-settings
pub async fn skydive_open_settings(Json(req): Json<OpenSettingsRequest>) -> impl IntoResponse {
    #[cfg(target_os = "macos")]
    {
        if req.pane != "screen" && req.pane != "microphone" {
            let _ = tokio::task::spawn_blocking(mac_native::prompt_accessibility_trust).await;
        }
        let url = match req.pane.as_str() {
            "screen" => "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
            "microphone" => "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
            _ => "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
        };
        let _ = Command::new("open").arg(url).spawn();
        return Json(json!({ "ok": true, "opened": url })).into_response();
    }
    #[cfg(windows)]
    {
        let uri = match req.pane.as_str() {
            "microphone" => "ms-settings:privacy-microphone",
            _ => "ms-settings:privacy",
        };
        let _ = hide_console(&mut Command::new("cmd"))
            .args(["/C", "start", "", uri])
            .spawn();
        return Json(json!({ "ok": true, "opened": uri })).into_response();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = req;
        Json(json!({ "ok": false })).into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instant_grammar_handles_zh_en_and_bash() {
        let s1 = parse_instant_command("向下滚动").expect("scroll down zh");
        assert_eq!(s1.action, "scroll");
        assert_eq!(s1.delta, Some(6));

        let s2 = parse_instant_command("打开 https://github.com").expect("open url");
        assert_eq!(s2.action, "open_url");

        let s3 = parse_instant_command("bash ls -la ~/Desktop").expect("bash cmd");
        assert_eq!(s3.action, "bash");
        assert_eq!(s3.command.as_deref(), Some("ls -la ~/Desktop"));
    }

    #[test]
    fn safety_gate_flags_dangerous_bash_and_high_risk_gui() {
        let mut b1 = SkydiveStep {
            id: "b1".into(),
            action: "bash".into(),
            tool_name: Some("bash".into()),
            x: None, y: None, to_x: None, to_y: None, element_id: None,
            text: None,
            command: Some("rm -rf ~/Desktop/test".into()),
            submit: None, keys: None, delta: None, scroll_direction: None,
            app: None, url: None, ms: None,
            reason: "清理目录".into(),
            risk: "low".into(),
            needs_confirm: false,
            source: "computer-use".into(),
        };
        apply_safety_gate(&mut b1, "drive");
        assert_eq!(b1.risk, "high");
        assert!(b1.needs_confirm);

        let mut b2 = b1.clone();
        b2.command = Some("ls -la ~/Desktop".into());
        b2.reason = "查看桌面文件".into();
        b2.risk = "low".into();
        apply_safety_gate(&mut b2, "drive");
        assert_eq!(b2.risk, "medium");
        assert!(!b2.needs_confirm);
    }

    #[test]
    fn computer_use_tool_calls_convert_pixels_and_elements() {
        let elems = vec![UiElementInfo {
            id: 2,
            role: "Button".into(),
            title: "Search".into(),
            x: 0.75,
            y: 0.25,
            img_x: 960,
            img_y: 200,
        }];
        let calls = vec![
            ToolCallRequest {
                id: "c1".into(),
                name: "computer".into(),
                arguments: r#"{"action":"left_click","coordinate":[640,400]}"#.into(),
            },
            ToolCallRequest {
                id: "c2".into(),
                name: "desktop_helper".into(),
                arguments: r#"{"action":"click_element","element_id":2}"#.into(),
            },
            ToolCallRequest {
                id: "c3".into(),
                name: "bash".into(),
                arguments: r#"{"command":"date","reason":"查看时间"}"#.into(),
            },
        ];
        let (steps, done, _) = tool_calls_to_steps(&calls, 1280, 800, &elems);
        assert!(!done);
        assert_eq!(steps.len(), 3);
        assert_eq!(steps[0].action, "click");
        assert!((steps[0].x.unwrap() - 0.5).abs() < 1e-6);
        assert!((steps[0].y.unwrap() - 0.5).abs() < 1e-6);
        assert_eq!(steps[1].action, "click_element");
        assert!((steps[1].x.unwrap() - 0.75).abs() < 1e-6);
        assert_eq!(steps[2].action, "bash");
        assert_eq!(steps[2].command.as_deref(), Some("date"));
    }
}
