//! 多 Agent 频道协调层（借鉴 OpenBot `channel-service.ts`、`mailbox-store.ts` 与 `routine-quiet-runs.ts`）：
//! - **单任务所有者（Single Task Owner）**：每个课题群同一时间仅由一位 Owner 统筹，防止群聊多 Bot 抢答死循环；
//! - **幂等邮箱（Idempotent Mailbox）**：所有委派与队友消息按 `idempotency_key` 持久化去重，支持崩溃恢复；
//! - **安静回合（Quiet Turn）**：定时巡检或队友同步调用 `routine_no_update` 或仅输出 `[[no-update]]` / `[SILENT]` 时静默收尾，不产生未读噪音。

use crate::state::{api_err, now_iso, AppState};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use uuid::Uuid;

pub fn ensure_coordination_tables(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS researchbot_channel_owners (
            group_id TEXT PRIMARY KEY,
            owner_bot_id TEXT NOT NULL,
            task_title TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS researchbot_mailbox (
            id TEXT PRIMARY KEY,
            idempotency_key TEXT NOT NULL UNIQUE,
            group_id TEXT NOT NULL DEFAULT '',
            sender_bot_id TEXT NOT NULL,
            recipient_bot_id TEXT NOT NULL,
            task_owner_bot_id TEXT NOT NULL DEFAULT '',
            expects_reply INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL DEFAULT 'queued',
            payload_json TEXT NOT NULL DEFAULT '{}',
            created_at TEXT NOT NULL,
            delivered_at TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_rb_mailbox_group ON researchbot_mailbox(group_id, created_at DESC);",
    )
    .map_err(|e| format!("初始化多 Agent 协调表失败: {e}"))
}

/// 判断本轮回复是否属于安静回合（Quiet Turn）。
pub fn is_quiet_turn(reply: &str, traces: &[Value]) -> bool {
    let called_no_update = traces.iter().any(|t| {
        t.get("tool").and_then(|v| v.as_str()) == Some("routine_no_update")
            && t.get("status").and_then(|v| v.as_str()) == Some("ok")
    });
    if called_no_update {
        return true;
    }
    let trimmed = reply.trim();
    trimmed == "[[no-update]]" || trimmed == "[SILENT]"
}

pub fn get_channel_owner(conn: &Connection, group_id: &str) -> Option<(String, String, String)> {
    let _ = ensure_coordination_tables(conn);
    conn.query_row(
        "SELECT owner_bot_id, task_title, updated_at FROM researchbot_channel_owners WHERE group_id = ?1",
        params![group_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )
    .optional()
    .ok()
    .flatten()
}

pub fn set_channel_owner(
    conn: &Connection,
    group_id: &str,
    owner_bot_id: &str,
    task_title: &str,
) -> Result<(), String> {
    ensure_coordination_tables(conn)?;
    let now = now_iso();
    conn.execute(
        "INSERT INTO researchbot_channel_owners(group_id, owner_bot_id, task_title, updated_at)
         VALUES(?1, ?2, ?3, ?4)
         ON CONFLICT(group_id) DO UPDATE SET
           owner_bot_id = excluded.owner_bot_id,
           task_title = excluded.task_title,
           updated_at = excluded.updated_at",
        params![group_id, owner_bot_id, task_title, now],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// 幂等投递一条队友/委派消息到持久化邮箱；若 `idempotency_key` 已存在则返回 `(id, true /* duplicate */)`。
#[allow(clippy::too_many_arguments)]
pub fn enqueue_idempotent_mailbox(
    conn: &Connection,
    idempotency_key: &str,
    group_id: &str,
    sender_bot_id: &str,
    recipient_bot_id: &str,
    expects_reply: bool,
    payload: &Value,
) -> Result<(String, bool), String> {
    ensure_coordination_tables(conn)?;
    if let Some(existing_id) = conn
        .query_row(
            "SELECT id FROM researchbot_mailbox WHERE idempotency_key = ?1",
            params![idempotency_key],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
    {
        return Ok((existing_id, true));
    }
    let owner = get_channel_owner(conn, group_id)
        .map(|(o, _, _)| o)
        .unwrap_or_else(|| sender_bot_id.to_string());
    let id = format!("mbx_{}", &Uuid::new_v4().simple().to_string()[..12]);
    let now = now_iso();
    let payload_str = serde_json::to_string(payload).unwrap_or_else(|_| "{}".into());
    conn.execute(
        "INSERT INTO researchbot_mailbox(
            id, idempotency_key, group_id, sender_bot_id, recipient_bot_id,
            task_owner_bot_id, expects_reply, status, payload_json, created_at, delivered_at
         ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, 'delivered', ?8, ?9, ?9)",
        params![
            id,
            idempotency_key,
            group_id,
            sender_bot_id,
            recipient_bot_id,
            owner,
            if expects_reply { 1 } else { 0 },
            payload_str,
            now
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok((id, false))
}

// ==================== HTTP Routes ====================

pub async fn group_task_owner_get(
    State(state): State<Arc<AppState>>,
    Path(group_id): Path<String>,
) -> impl IntoResponse {
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    match get_channel_owner(&conn, &group_id) {
        Some((owner, title, updated_at)) => Json(json!({
            "groupId": group_id,
            "ownerBotId": owner,
            "taskTitle": title,
            "updatedAt": updated_at,
        }))
        .into_response(),
        None => Json(json!({
            "groupId": group_id,
            "ownerBotId": null,
            "taskTitle": "",
            "updatedAt": "",
        }))
        .into_response(),
    }
}

pub async fn group_task_owner_put(
    State(state): State<Arc<AppState>>,
    Path(group_id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let owner = body
        .get("ownerBotId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if owner.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "缺少 ownerBotId").into_response();
    }
    let task_title = body
        .get("taskTitle")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    if let Err(e) = set_channel_owner(&conn, &group_id, &owner, &task_title) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response();
    }
    Json(json!({
        "ok": true,
        "groupId": group_id,
        "ownerBotId": owner,
        "taskTitle": task_title,
        "updatedAt": now_iso(),
    }))
    .into_response()
}

pub async fn mailbox_list_get(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let _ = ensure_coordination_tables(&conn);
    let group_id = q.get("groupId").cloned().unwrap_or_default();
    let limit: i64 = q
        .get("limit")
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(50)
        .clamp(1, 200);
    let mut items = Vec::new();
    let sql = if group_id.is_empty() {
        "SELECT id, idempotency_key, group_id, sender_bot_id, recipient_bot_id, task_owner_bot_id, expects_reply, status, payload_json, created_at, delivered_at
         FROM researchbot_mailbox ORDER BY created_at DESC LIMIT ?1"
    } else {
        "SELECT id, idempotency_key, group_id, sender_bot_id, recipient_bot_id, task_owner_bot_id, expects_reply, status, payload_json, created_at, delivered_at
         FROM researchbot_mailbox WHERE group_id = ?2 ORDER BY created_at DESC LIMIT ?1"
    };
    if let Ok(mut stmt) = conn.prepare(sql) {
        let rows = if group_id.is_empty() {
            stmt.query_map(params![limit], map_mailbox_row)
        } else {
            stmt.query_map(params![limit, group_id], map_mailbox_row)
        };
        if let Ok(iter) = rows {
            items = iter.flatten().collect();
        }
    }
    Json(json!({ "items": items, "total": items.len() })).into_response()
}

fn map_mailbox_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let payload_raw: String = r.get(8)?;
    let payload: Value = serde_json::from_str(&payload_raw).unwrap_or_else(|_| json!({}));
    Ok(json!({
        "id": r.get::<_, String>(0)?,
        "idempotencyKey": r.get::<_, String>(1)?,
        "groupId": r.get::<_, String>(2)?,
        "senderBotId": r.get::<_, String>(3)?,
        "recipientBotId": r.get::<_, String>(4)?,
        "taskOwnerBotId": r.get::<_, String>(5)?,
        "expectsReply": r.get::<_, i64>(6)? != 0,
        "status": r.get::<_, String>(7)?,
        "payload": payload,
        "createdAt": r.get::<_, String>(9)?,
        "deliveredAt": r.get::<_, String>(10)?,
    }))
}
