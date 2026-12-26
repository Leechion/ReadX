//! 统一注意力队列（Attention Queue）与旁路快问（SideQuestion）。
//! 借鉴 OpenBot `attention-queue.ts` 与 `side-question.ts`。

use crate::state::{api_err, AppState};
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use rusqlite::params;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;

pub const ATTENTION_ITEM_LIMIT: usize = 40;
pub const ATTENTION_SUMMARY_CHARS: usize = 160;
pub const SIDE_QUESTION_MAX_MESSAGES: usize = 60;
pub const SIDE_QUESTION_MAX_CHARS: usize = 60_000;

fn clip_chars(s: &str, max_chars: usize) -> String {
    let trimmed = s.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// 聚合所有 Bot 与群聊中待用户处理的审批卡 / ask_user 问题 / 打开的等待项 / 最近异常回合。
pub fn build_attention_queue(state: &AppState) -> Value {
    let mut items: Vec<Value> = Vec::new();
    let mut bot_names: HashMap<String, String> = HashMap::new();
    let mut group_names: HashMap<String, String> = HashMap::new();

    if let Ok(conn) = state.db_lock() {
        if let Ok(mut stmt) = conn.prepare("SELECT id, name FROM researchbot_bots") {
            if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                for (id, name) in rows.flatten() {
                    bot_names.insert(id, name);
                }
            }
        }
        if let Ok(mut stmt) = conn.prepare("SELECT id, name FROM researchbot_groups") {
            if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                for (id, name) in rows.flatten() {
                    group_names.insert(id, name);
                }
            }
        }

        // 1. 待处理的互动卡片（approval / ask_user / plan 等 pending 状态）
        if let Ok(mut stmt) = conn.prepare(
            "SELECT id, chat_kind, chat_id, part_id, sender_id, sender_name, widgets_json, created_at
             FROM researchbot_messages
             WHERE widgets_json != '[]' AND widgets_json != ''
             ORDER BY created_at DESC LIMIT 120",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                ))
            }) {
                for (msg_id, chat_kind, chat_id, part_id, sender_id, sender_name, widgets_raw, created_at) in rows.flatten() {
                    let Ok(widgets) = serde_json::from_str::<Vec<Value>>(&widgets_raw) else { continue };
                    for w in widgets {
                        let status = w.get("status").and_then(|v| v.as_str()).unwrap_or("");
                        if !matches!(status, "pending" | "open" | "awaiting_user") {
                            continue;
                        }
                        let kind = w.get("kind").and_then(|v| v.as_str()).unwrap_or("prompt");
                        let priority = if kind == "approval" { 100 } else if kind == "ask_user" { 90 } else { 70 };
                        let title = w
                            .get("title")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or(if kind == "approval" { "等待审批操作" } else { "等待你回复" });
                        let summary = w
                            .get("description")
                            .or_else(|| w.get("prompt"))
                            .or_else(|| w.get("question"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let chat_label = if chat_kind == "group" {
                            group_names.get(&chat_id).cloned().unwrap_or_else(|| chat_id.clone())
                        } else {
                            bot_names.get(&chat_id).cloned().unwrap_or_else(|| sender_name.clone())
                        };
                        items.push(json!({
                            "id": format!("w:{}:{}", msg_id, w.get("id").and_then(|v| v.as_str()).unwrap_or("")),
                            "kind": kind,
                            "priority": priority,
                            "ownerOnly": kind == "approval",
                            "messageId": msg_id,
                            "widgetId": w.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                            "chatKind": chat_kind,
                            "chatId": chat_id,
                            "partId": part_id,
                            "chatLabel": chat_label,
                            "senderId": sender_id,
                            "senderName": if sender_name.is_empty() { bot_names.get(&sender_id).cloned().unwrap_or_default() } else { sender_name.clone() },
                            "title": clip_chars(title, 80),
                            "summary": clip_chars(summary, ATTENTION_SUMMARY_CHARS),
                            "createdAt": created_at,
                        }));
                    }
                }
            }
        }

        // 2. 打开的阻塞等待（researchbot_waits）
        if let Ok(mut stmt) = conn.prepare(
            "SELECT wait_id, work_id, blocker_kind, blocker_id, bot_id, room_id, reason, created_at
             FROM researchbot_waits
             WHERE status = 'open'
             ORDER BY created_at DESC LIMIT 30",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                ))
            }) {
                for (wait_id, work_id, blocker_kind, _blocker_id, bot_id, room_id, reason, created_at) in rows.flatten() {
                    let is_user = blocker_kind == "user" || blocker_kind == "approval";
                    let chat_kind = if room_id.is_empty() { "bot" } else { "group" };
                    let chat_id = if room_id.is_empty() { bot_id.clone() } else { room_id.clone() };
                    let chat_label = if chat_kind == "group" {
                        group_names.get(&chat_id).cloned().unwrap_or_else(|| chat_id.clone())
                    } else {
                        bot_names.get(&chat_id).cloned().unwrap_or_else(|| chat_id.clone())
                    };
                    items.push(json!({
                        "id": format!("wait:{wait_id}"),
                        "kind": if is_user { "approval" } else { "wait" },
                        "priority": if is_user { 85 } else { 55 },
                        "ownerOnly": is_user,
                        "waitId": wait_id,
                        "workId": work_id,
                        "chatKind": chat_kind,
                        "chatId": chat_id,
                        "partId": "",
                        "chatLabel": chat_label,
                        "senderId": bot_id,
                        "senderName": bot_names.get(&bot_id).cloned().unwrap_or_else(|| bot_id.clone()),
                        "title": if is_user { "任务等待人工确认" } else { "任务等待依赖项" },
                        "summary": clip_chars(&reason, ATTENTION_SUMMARY_CHARS),
                        "createdAt": created_at,
                    }));
                }
            }
        }

        // 3. 近期异常回合（最近 10 条 error 消息）
        if let Ok(mut stmt) = conn.prepare(
            "SELECT id, chat_kind, chat_id, part_id, sender_id, sender_name, content, created_at
             FROM researchbot_messages
             WHERE status = 'error'
             ORDER BY created_at DESC LIMIT 8",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                ))
            }) {
                for (msg_id, chat_kind, chat_id, part_id, sender_id, sender_name, content, created_at) in rows.flatten() {
                    let chat_label = if chat_kind == "group" {
                        group_names.get(&chat_id).cloned().unwrap_or_else(|| chat_id.clone())
                    } else {
                        bot_names.get(&chat_id).cloned().unwrap_or_else(|| sender_name.clone())
                    };
                    items.push(json!({
                        "id": format!("err:{msg_id}"),
                        "kind": "error",
                        "priority": 65,
                        "ownerOnly": false,
                        "messageId": msg_id,
                        "chatKind": chat_kind,
                        "chatId": chat_id,
                        "partId": part_id,
                        "chatLabel": chat_label,
                        "senderId": sender_id,
                        "senderName": if sender_name.is_empty() { bot_names.get(&sender_id).cloned().unwrap_or_default() } else { sender_name },
                        "title": "执行出错",
                        "summary": clip_chars(&content, ATTENTION_SUMMARY_CHARS),
                        "createdAt": created_at,
                    }));
                }
            }
        }
    }

    items.sort_by(|a, b| {
        let pa = a.get("priority").and_then(|v| v.as_i64()).unwrap_or(0);
        let pb = b.get("priority").and_then(|v| v.as_i64()).unwrap_or(0);
        pb.cmp(&pa).then_with(|| {
            let ta = a.get("createdAt").and_then(|v| v.as_str()).unwrap_or("");
            let tb = b.get("createdAt").and_then(|v| v.as_str()).unwrap_or("");
            tb.cmp(ta)
        })
    });
    items.truncate(ATTENTION_ITEM_LIMIT);

    let pending_count = items
        .iter()
        .filter(|i| matches!(i.get("kind").and_then(|v| v.as_str()), Some("approval" | "ask_user")))
        .count();

    json!({
        "count": items.len(),
        "pendingApprovalCount": pending_count,
        "items": items,
    })
}

pub async fn attention_queue_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(build_attention_queue(&state))
}

/// 旁路快问（SideQuestion）：基于当前会话最近 60 条 / 60k 字符快照做只读快问，
/// 不写入主历史、不破坏 Prefix Cache、不打断正在运行的任务。
pub async fn side_question_post(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let question = body
        .get("question")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if question.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "请输入快问内容").into_response();
    }
    let chat_kind = body.get("chatKind").and_then(|v| v.as_str()).unwrap_or("bot");
    let chat_id = body.get("chatId").and_then(|v| v.as_str()).unwrap_or("chief");
    let part_id = body.get("partId").and_then(|v| v.as_str()).unwrap_or("main");
    let bot_id = body.get("botId").and_then(|v| v.as_str()).unwrap_or(chat_id);
    let quoted_text = body
        .get("quotedText")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");

    let transcript = {
        let Ok(conn) = state.db_lock() else {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, "数据库锁异常").into_response();
        };
        let mut collected: Vec<String> = Vec::new();
        let mut used_chars = 0usize;
        if let Ok(mut stmt) = conn.prepare(
            "SELECT sender_kind, sender_name, content
             FROM researchbot_messages
             WHERE chat_kind=?1 AND chat_id=?2 AND part_id=?3 AND content != ''
             ORDER BY seq DESC LIMIT ?4",
        ) {
            if let Ok(rows) = stmt.query_map(
                params![chat_kind, chat_id, part_id, SIDE_QUESTION_MAX_MESSAGES as i64],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)),
            ) {
                for (kind, name, content) in rows.flatten() {
                    if used_chars >= SIDE_QUESTION_MAX_CHARS {
                        break;
                    }
                    let who = if kind == "user" {
                        "User".to_string()
                    } else if name.is_empty() {
                        "Assistant".to_string()
                    } else {
                        name
                    };
                    let line = format!("{who}: {}", clip_chars(&content, 2000));
                    let len = line.chars().count();
                    if used_chars + len > SIDE_QUESTION_MAX_CHARS {
                        break;
                    }
                    used_chars += len;
                    collected.push(line);
                }
            }
        }
        collected.reverse();
        collected.join("\n\n")
    };

    let earlier_turns: Vec<String> = body
        .get("earlier")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .take(12)
                .filter_map(|t| {
                    let q = t.get("question")?.as_str()?.trim();
                    let a = t.get("answer")?.as_str()?.trim();
                    if q.is_empty() && a.is_empty() {
                        None
                    } else {
                        Some(format!("Q: {q}\nA: {a}"))
                    }
                })
                .collect()
        })
        .unwrap_or_default();

    let cfg = crate::routes::researchbot::resolve_bot_ai_config_for(&state, Some(bot_id));
    if !readx_ai::is_config_ready(&cfg) {
        return api_err(StatusCode::CONFLICT, "未配置可用 AI 模型，请先在设置中配置渠道").into_response();
    }

    let mut prompt = format!("<conversation_snapshot>\n{transcript}\n</conversation_snapshot>\n");
    if !earlier_turns.is_empty() {
        prompt.push_str("\n<earlier_side_questions>\n");
        prompt.push_str(&earlier_turns.join("\n---\n"));
        prompt.push_str("\n</earlier_side_questions>\n");
    }
    if !quoted_text.is_empty() {
        prompt.push_str("\n<quoted_excerpt>\n");
        prompt.push_str(&clip_chars(quoted_text, 2000));
        prompt.push_str("\n</quoted_excerpt>\n");
    }
    prompt.push_str(&format!("\n<side_question>\n{question}\n</side_question>"));

    let msgs = vec![
        readx_ai::ChatMessage {
            role: "system".into(),
            content: "你是 ReadX Lab 的只读旁路快问助手。请基于主对话快照直接、简洁地回答用户的旁路问题，不要假设你会修改文件或执行工具，回答不会写入主对话历史。".into(),
        },
        readx_ai::ChatMessage {
            role: "user".into(),
            content: prompt,
        },
    ];
    match state.ai_client.chat(&cfg, &msgs).await {
        Ok(resp) => Json(json!({
            "ok": true,
            "answer": resp.content,
            "elapsedMs": resp.elapsed_ms,
            "snapshotChars": transcript.chars().count(),
            "persisted": false,
        }))
        .into_response(),
        Err(e) => api_err(StatusCode::BAD_GATEWAY, format!("旁路快问失败: {e}")).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clip_chars_handles_cjk_safely() {
        assert_eq!(clip_chars("一二三四五六", 4), "一二三…");
        assert_eq!(clip_chars("短文本", 10), "短文本");
    }
}
