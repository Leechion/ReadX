//! 本地脚本安全自动化 API（借鉴 OpenBot `automation-server.ts` / `docs/architecture/agents.md#local-scripts-api`）。
//!
//! 安全边界：
//! - 拒绝携带 `Origin` 头或非 loopback `Host` 的请求，防止恶意网页 CSRF；
//! - 按 Bot 显式 opt-in（`allowAutomation`），默认关闭；
//! - 每 Bot 每小时滑动窗口限流（默认 30 次/小时，可配置 `automationRunsPerHour`）；
//! - 自动化接口以 `actor="automation"` 身份运行，不可批准 owner-only 审批卡。

use crate::state::{api_err, now_iso, AppState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::Json;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use uuid::Uuid;

pub const DEFAULT_RUNS_PER_HOUR: usize = 30;
const WINDOW: Duration = Duration::from_secs(3600);

fn rate_buckets() -> &'static Mutex<HashMap<String, VecDeque<Instant>>> {
    static MAP: OnceLock<Mutex<HashMap<String, VecDeque<Instant>>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn is_loopback_host(host: &str) -> bool {
    let bare = host
        .trim()
        .strip_prefix('[')
        .and_then(|s| s.split(']').next())
        .unwrap_or_else(|| host.trim().split(':').next().unwrap_or(""));
    matches!(bare.to_ascii_lowercase().as_str(), "127.0.0.1" | "localhost" | "::1")
}

pub fn check_loopback_no_origin(headers: &HeaderMap) -> Result<(), String> {
    if headers.contains_key("origin") {
        return Err("拒绝来自浏览器网页 Origin 的本地自动化请求".into());
    }
    if let Some(host) = headers.get("host").and_then(|v| v.to_str().ok()) {
        if !is_loopback_host(host) {
            return Err(format!("拒绝非本机 Host ({host}) 的自动化请求"));
        }
    }
    Ok(())
}

pub fn check_and_record_rate_limit(bot_id: &str, max_per_hour: usize) -> Result<usize, usize> {
    let now = Instant::now();
    let Ok(mut map) = rate_buckets().lock() else {
        return Err(0);
    };
    let q = map.entry(bot_id.to_string()).or_default();
    while let Some(&front) = q.front() {
        if now.saturating_duration_since(front) >= WINDOW {
            q.pop_front();
        } else {
            break;
        }
    }
    if q.len() >= max_per_hour {
        return Err(q.len());
    }
    q.push_back(now);
    Ok(max_per_hour - q.len())
}

fn read_automation_prefs(state: &AppState) -> (HashMap<String, bool>, usize) {
    let mut allowed = HashMap::new();
    let mut limit = DEFAULT_RUNS_PER_HOUR;
    if let Ok(conn) = state.db_lock() {
        let raw: Option<String> = conn
            .query_row(
                "SELECT value_json FROM researchbot_prefs WHERE key = 'automation_prefs'",
                [],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten();
        if let Some(s) = raw {
            if let Ok(v) = serde_json::from_str::<Value>(&s) {
                if let Some(n) = v.get("runsPerHour").and_then(|x| x.as_u64()) {
                    limit = (n as usize).clamp(1, 300);
                }
                if let Some(obj) = v.get("allowedBots").and_then(|x| x.as_object()) {
                    for (k, val) in obj {
                        allowed.insert(k.clone(), val.as_bool().unwrap_or(false));
                    }
                }
            }
        }
    }
    (allowed, limit)
}

fn save_automation_prefs(state: &AppState, allowed: &HashMap<String, bool>, limit: usize) {
    if let Ok(conn) = state.db_lock() {
        let val = json!({
            "runsPerHour": limit,
            "allowedBots": allowed,
            "updatedAt": now_iso(),
        });
        let _ = conn.execute(
            "INSERT INTO researchbot_prefs(key, value_json, updated_at)
             VALUES('automation_prefs', ?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at",
            params![val.to_string(), now_iso()],
        );
    }
}

pub async fn automation_status_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let (allowed, limit) = read_automation_prefs(&state);
    Json(json!({
        "loopbackOnly": true,
        "blocksBrowserOrigin": true,
        "ownerOnlyApprovalsProtected": true,
        "runsPerHour": limit,
        "allowedBots": allowed,
    }))
}

pub async fn automation_bot_toggle_put(
    State(state): State<Arc<AppState>>,
    Path(bot_id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let (mut allowed, mut limit) = read_automation_prefs(&state);
    let enable = body
        .get("allowAutomation")
        .or_else(|| body.get("enabled"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    allowed.insert(bot_id.clone(), enable);
    if let Some(n) = body.get("runsPerHour").and_then(|v| v.as_u64()) {
        limit = (n as usize).clamp(1, 300);
    }
    save_automation_prefs(&state, &allowed, limit);
    Json(json!({ "ok": true, "botId": bot_id, "allowAutomation": enable, "runsPerHour": limit }))
}

pub async fn automation_attention_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Err(msg) = check_loopback_no_origin(&headers) {
        return api_err(StatusCode::FORBIDDEN, msg).into_response();
    }
    let mut queue = crate::attention_side::build_attention_queue(&state);
    if let Some(items) = queue.get_mut("items").and_then(|v| v.as_array_mut()) {
        for item in items {
            if item.get("ownerOnly").and_then(|v| v.as_bool()) == Some(true) {
                item["automationNote"] = json!("需要本人在 ReadX 桌面端确认，本地脚本不可代批");
            }
        }
    }
    Json(queue).into_response()
}

pub async fn automation_bot_message_post(
    State(state): State<Arc<AppState>>,
    Path(bot_id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    if let Err(msg) = check_loopback_no_origin(&headers) {
        return api_err(StatusCode::FORBIDDEN, msg).into_response();
    }
    let (allowed, limit) = read_automation_prefs(&state);
    if !allowed.get(&bot_id).copied().unwrap_or(false) {
        return api_err(
            StatusCode::FORBIDDEN,
            format!("智能体 `{bot_id}` 未开启 allowAutomation，请先在设置中启用"),
        )
        .into_response();
    }
    let remaining = match check_and_record_rate_limit(&bot_id, limit) {
        Ok(rem) => rem,
        Err(used) => {
            return api_err(
                StatusCode::TOO_MANY_REQUESTS,
                format!("超出每小时自动化限流 ({used}/{limit})"),
            )
            .into_response();
        }
    };
    let text = body.get("message").or_else(|| body.get("text")).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if text.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "需要提供 message 内容").into_response();
    }

    let cfg = crate::routes::researchbot::resolve_bot_ai_config_for(&state, Some(&bot_id));
    if !readx_ai::is_config_ready(&cfg) {
        return api_err(StatusCode::CONFLICT, "未配置可用 AI 模型").into_response();
    }

    let part_id = crate::routes::researchbot::resolve_chat_part_id(&state, "bot", &bot_id, None);
    let wd = state.cfg.data_root.clone();
    let msg_id = format!("msg_{}", &Uuid::new_v4().simple().to_string()[..16]);
    let st = state.clone();
    let bid = bot_id.clone();
    let mid = msg_id.clone();
    tokio::spawn(async move {
        let (reply, reasoning, traces, ms) = crate::routes::researchbot_ext::run_autonomous_bot_turn(
            st.clone(),
            cfg,
            bid.clone(),
            bid.clone(),
            "你正在响应本地自动化脚本触发的请求。禁止绕过人工审批执行危险操作。".into(),
            "bot".into(),
            bid.clone(),
            part_id.clone(),
            text,
            wd,
            vec![],
            None,
        )
        .await;
        let created = now_iso();
        if let Ok(conn) = st.db_lock() {
            let seq: i64 = conn
                .query_row(
                    "SELECT COALESCE(MAX(seq), 0) + 1 FROM researchbot_messages WHERE chat_kind='bot' AND chat_id=?1",
                    params![bid],
                    |r| r.get(0),
                )
                .unwrap_or(1);
            let _ = conn.execute(
                "INSERT INTO researchbot_messages(id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name, thinking, content, tool_calls_json, status, duration_ms, created_at)
                 VALUES(?1, ?2, 'bot', ?3, ?4, 'bot', ?3, ?3, ?5, ?6, ?7, 'done', ?8, ?9)",
                params![mid, seq, bid, part_id, reasoning, reply, serde_json::to_string(&traces).unwrap_or_else(|_| "[]".into()), ms as i64, created],
            );
        }
        st.publish_sse(
            "message",
            json!({
                "id": mid, "chatKind": "bot", "chatId": bid, "partId": part_id,
                "senderKind": "bot", "senderId": bid, "senderName": bid,
                "content": reply, "toolCalls": traces, "status": "done",
                "actor": "automation", "createdAt": created,
            }),
        );
    });

    Json(json!({
        "ok": true,
        "accepted": true,
        "messageId": msg_id,
        "botId": bot_id,
        "actor": "automation",
        "remainingThisHour": remaining,
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_and_origin_guard_works() {
        let mut h = HeaderMap::new();
        h.insert("host", "127.0.0.1:18765".parse().unwrap());
        assert!(check_loopback_no_origin(&h).is_ok());

        h.insert("origin", "https://evil.example".parse().unwrap());
        assert!(check_loopback_no_origin(&h).is_err());

        let mut h2 = HeaderMap::new();
        h2.insert("host", "evil.example:80".parse().unwrap());
        assert!(check_loopback_no_origin(&h2).is_err());
    }

    #[test]
    fn rate_limit_enforces_hourly_cap() {
        let id = format!("test-bot-{}", Uuid::new_v4().simple());
        assert_eq!(check_and_record_rate_limit(&id, 2), Ok(1));
        assert_eq!(check_and_record_rate_limit(&id, 2), Ok(0));
        assert_eq!(check_and_record_rate_limit(&id, 2), Err(2));
    }
}
