//! 自动记忆复盘与 Skill 自我进化闭环（借鉴 OpenBot `memory-review.ts` 与 `skill-learning.ts`）。
//!
//! 特性：
//! - 维护持久化游标表 `researchbot_memory_review_cursors`：每 20 轮或空闲 15 分钟（≥3 轮未复盘）触发；
//! - 使用无工具纯文本 LLM 调用从新增对话中提炼可复用记忆与 Skill 创建/修订草案；
//! - `revision_keeps_skill` 防退化门禁：拒绝删减 >25%（或 ≥200 字符）或丢失 >10 个非 ASCII 字符的修订，
//!   防止模型把已有中文 Skill 截断或改空；
//! - 写入 `<data_root>/app/researchbot/skills/learned/<slug>/SKILL.md` 后自动刷新 `skills-lock.json`。

use crate::state::{api_err, now_iso, AppState};
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use uuid::Uuid;

pub const MEMORY_REVIEW_INTERVAL_TURNS: i64 = 20;
pub const MEMORY_REVIEW_IDLE_SECS: i64 = 15 * 60;
pub const MEMORY_REVIEW_IDLE_MIN_TURNS: i64 = 3;
const LEARNED_DESC_MAX_CHARS: usize = 500;
const LEARNED_INST_MAX_CHARS: usize = 12_000;
const LESSON_ROOM_CHARS: usize = 2_000;
const DROPPED_SHARE: f64 = 0.25;
const DROPPED_CHARS_FLOOR: usize = 200;
const DROPPED_NON_ASCII_FLOOR: usize = 10;

pub fn ensure_memory_review_tables(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS researchbot_memory_review_cursors (
            session_key TEXT PRIMARY KEY,
            bot_id TEXT NOT NULL DEFAULT '',
            last_msg_seq INTEGER NOT NULL DEFAULT 0,
            turns_since_review INTEGER NOT NULL DEFAULT 0,
            last_turn_at TEXT NOT NULL DEFAULT '',
            last_reviewed_at TEXT NOT NULL DEFAULT ''
        );",
    )
    .map_err(|e| format!("初始化记忆复盘游标表失败: {e}"))
}

fn non_ascii_letter_count(text: &str) -> usize {
    text.chars().filter(|c| c.is_alphabetic() && !c.is_ascii()).count()
}

fn keeps_threshold(before: usize, after: usize, floor: usize) -> bool {
    if after >= before {
        return true;
    }
    let dropped = before - after;
    let allowed = ((before as f64) * DROPPED_SHARE).max(floor as f64).round() as usize;
    dropped <= allowed
}

pub fn writer_can_revise(current_instructions: &str) -> bool {
    current_instructions.trim().chars().count() <= LEARNED_INST_MAX_CHARS - LESSON_ROOM_CHARS
}

/// 防退化校验：确保修订版没有大比例删除现有内容或丢失非 ASCII（如中文）字符。
pub fn revision_keeps_skill(current_instructions: &str, revised_instructions: &str) -> bool {
    let before = current_instructions.trim();
    let after = revised_instructions.trim();
    if after.is_empty() {
        return false;
    }
    keeps_threshold(before.chars().count(), after.chars().count(), DROPPED_CHARS_FLOOR)
        && keeps_threshold(
            non_ascii_letter_count(before),
            non_ascii_letter_count(after),
            DROPPED_NON_ASCII_FLOOR,
        )
}

fn safe_skill_slug(name: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in name.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if (ch == '-' || ch == '_' || ch.is_whitespace()) && !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        format!("learned-{}", &Uuid::new_v4().simple().to_string()[..8])
    } else {
        trimmed.chars().take(48).collect()
    }
}

pub fn record_turn_for_review(conn: &Connection, session_key: &str, bot_id: &str) -> (i64, bool) {
    let _ = ensure_memory_review_tables(conn);
    let now = now_iso();
    let _ = conn.execute(
        "INSERT INTO researchbot_memory_review_cursors(session_key, bot_id, last_msg_seq, turns_since_review, last_turn_at, last_reviewed_at)
         VALUES(?1, ?2, 0, 1, ?3, '')
         ON CONFLICT(session_key) DO UPDATE SET
           bot_id = excluded.bot_id,
           turns_since_review = researchbot_memory_review_cursors.turns_since_review + 1,
           last_turn_at = excluded.last_turn_at",
        params![session_key, bot_id, now],
    );
    let turns: i64 = conn
        .query_row(
            "SELECT turns_since_review FROM researchbot_memory_review_cursors WHERE session_key = ?1",
            params![session_key],
            |r| r.get(0),
        )
        .unwrap_or(0);
    (turns, turns >= MEMORY_REVIEW_INTERVAL_TURNS)
}

fn extract_json_object(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        return Some(v);
    }
    let start = trimmed.find('{')?;
    let end = trimmed.rfind('}')?;
    if end <= start {
        return None;
    }
    serde_json::from_str::<Value>(&trimmed[start..=end]).ok()
}

pub async fn run_memory_review_session(
    state: Arc<AppState>,
    bot_id: &str,
    chat_kind: &str,
    chat_id: &str,
    part_id: &str,
    session_key: &str,
) -> Result<Value, String> {
    let (last_seq, new_max_seq, transcript) = {
        let conn = state.db_lock().map_err(|e| e.to_string())?;
        let _ = ensure_memory_review_tables(&conn);
        let prev_seq: i64 = conn
            .query_row(
                "SELECT last_msg_seq FROM researchbot_memory_review_cursors WHERE session_key = ?1",
                params![session_key],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten()
            .unwrap_or(0);
        let mut lines = Vec::new();
        let mut max_seq = prev_seq;
        if let Ok(mut stmt) = conn.prepare(
            "SELECT seq, sender_kind, sender_name, content
             FROM researchbot_messages
             WHERE chat_kind=?1 AND chat_id=?2 AND part_id=?3 AND seq > ?4
             ORDER BY seq ASC LIMIT 120",
        ) {
            if let Ok(rows) = stmt.query_map(params![chat_kind, chat_id, part_id, prev_seq], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            }) {
                for row in rows.flatten() {
                    max_seq = max_seq.max(row.0);
                    let who = if row.1 == "user" { "用户" } else if row.2.is_empty() { "助手" } else { &row.2 };
                    let clip: String = row.3.chars().take(600).collect();
                    if !clip.trim().is_empty() {
                        lines.push(format!("{who}: {clip}"));
                    }
                }
            }
        }
        (prev_seq, max_seq, lines.join("\n"))
    };

    if transcript.trim().is_empty() {
        return Ok(json!({ "ok": true, "savedMemories": 0, "savedSkills": 0, "skipped": "no_new_messages" }));
    }

    let cfg = crate::routes::researchbot::resolve_bot_ai_config_for(&state, Some(bot_id));
    if !readx_ai::is_config_ready(&cfg) {
        return Err("未配置可用 AI 模型，无法执行记忆复盘".into());
    }

    let sys = "你是 ReadX 记忆与技能审查器。请只基于对话数据提炼可长期复用的经验，不要编造，不要包含密钥/隐私/日期/临时报错号。只输出一个 JSON 对象：{\"memories\":[\"...\"],\"skills\":[{\"name\":\"short-slug\",\"description\":\"一句说明何时使用\",\"instructions\":\"Markdown 操作步骤与避坑规则\"}]}。若无值得沉淀的新内容，返回空数组。";
    let msgs = vec![
        readx_ai::ChatMessage { role: "system".into(), content: sys.into() },
        readx_ai::ChatMessage { role: "user".into(), content: readx_ai::truncate_context_chars(&transcript, 16_000) },
    ];
    let resp = state
        .ai_client
        .chat(&cfg, &msgs)
        .await
        .map_err(|e| format!("记忆复盘模型调用失败: {e}"))?;
    let parsed = extract_json_object(&resp.content)
        .ok_or_else(|| "记忆复盘未返回有效 JSON 对象".to_string())?;

    let mut saved_memories = 0usize;
    let mut saved_skills = 0usize;
    let mut rejected_skills: Vec<String> = Vec::new();
    let now = now_iso();

    if let Some(mems) = parsed.get("memories").and_then(|v| v.as_array()) {
        if let Ok(conn) = state.db_lock() {
            for m in mems.iter().filter_map(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()).take(5) {
                let id = format!("mem-rev-{}", &Uuid::new_v4().simple().to_string()[..12]);
                if conn
                    .execute(
                        "INSERT INTO researchbot_memories(id, scope, owner_id, content, kind, enabled, created_at, updated_at)
                         VALUES(?1, 'bot', ?2, ?3, 'auto_review', 1, ?4, ?4)",
                        params![id, bot_id, m, now],
                    )
                    .is_ok()
                {
                    saved_memories += 1;
                }
            }
        }
    }

    if let Some(skills) = parsed.get("skills").and_then(|v| v.as_array()) {
        let learned_root: PathBuf = state
            .cfg
            .data_root
            .join("app")
            .join("researchbot")
            .join("skills")
            .join("learned");
        for sk in skills.iter().take(2) {
            let Some(name_raw) = sk.get("name").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            let desc: String = sk
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .chars()
                .take(LEARNED_DESC_MAX_CHARS)
                .collect();
            let inst: String = sk
                .get("instructions")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .chars()
                .take(LEARNED_INST_MAX_CHARS)
                .collect();
            if desc.is_empty() || inst.is_empty() {
                continue;
            }
            let slug = safe_skill_slug(name_raw);
            let dir = learned_root.join(&slug);
            let md_path = dir.join("SKILL.md");

            if md_path.exists() {
                let existing_raw = fs::read_to_string(&md_path).unwrap_or_default();
                let body = existing_raw
                    .strip_prefix("---")
                    .and_then(|rest| rest.split_once("\n---").map(|(_, b)| b.trim()))
                    .unwrap_or(existing_raw.trim());
                if !writer_can_revise(body) || !revision_keeps_skill(body, &inst) {
                    rejected_skills.push(slug);
                    continue;
                }
            }
            if fs::create_dir_all(&dir).is_ok() {
                let skill_md = format!("---\nname: {slug}\ndescription: {desc}\n---\n\n{inst}\n");
                if fs::write(&md_path, skill_md).is_ok() {
                    saved_skills += 1;
                }
            }
        }
        if saved_skills > 0 {
            let _ = crate::routes::researchbot_skills::rebuild_skills_lock(&state);
        }
    }

    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "INSERT INTO researchbot_memory_review_cursors(session_key, bot_id, last_msg_seq, turns_since_review, last_turn_at, last_reviewed_at)
             VALUES(?1, ?2, ?3, 0, ?4, ?4)
             ON CONFLICT(session_key) DO UPDATE SET
               last_msg_seq = excluded.last_msg_seq,
               turns_since_review = 0,
               last_reviewed_at = excluded.last_reviewed_at",
            params![session_key, bot_id, new_max_seq, now],
        );
    }

    let result = json!({
        "ok": true,
        "sessionKey": session_key,
        "previousSeq": last_seq,
        "reviewedUpToSeq": new_max_seq,
        "savedMemories": saved_memories,
        "savedSkills": saved_skills,
        "rejectedSkills": rejected_skills,
        "reviewedAt": now,
    });
    if saved_memories > 0 || saved_skills > 0 {
        state.publish_sse("memory.reviewed", result.clone());
    }
    Ok(result)
}

pub fn spawn_memory_review_idle_watcher(state: Arc<AppState>) {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(120));
        loop {
            ticker.tick().await;
            let now = chrono::Utc::now();
            let due: Vec<(String, String)> = state
                .db_lock()
                .ok()
                .and_then(|conn| {
                    let _ = ensure_memory_review_tables(&conn);
                    let mut stmt = conn
                        .prepare(
                            "SELECT session_key, bot_id, turns_since_review, last_turn_at
                             FROM researchbot_memory_review_cursors
                             WHERE turns_since_review >= ?1",
                        )
                        .ok()?;
                    let rows = stmt
                        .query_map(params![MEMORY_REVIEW_IDLE_MIN_TURNS], |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(3)?,
                            ))
                        })
                        .ok()?;
                    let mut out = Vec::new();
                    for (sk, bid, last_at) in rows.flatten() {
                        if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(&last_at) {
                            if (now - dt.with_timezone(&chrono::Utc)).num_seconds() >= MEMORY_REVIEW_IDLE_SECS {
                                out.push((sk, bid));
                            }
                        }
                    }
                    Some(out)
                })
                .unwrap_or_default();

            for (sk, bid) in due {
                let parts: Vec<&str> = sk.splitn(3, ':').collect();
                if parts.len() == 3 {
                    let _ = run_memory_review_session(state.clone(), &bid, parts[0], parts[1], parts[2], &sk).await;
                }
            }
        }
    });
}

pub async fn memory_review_status_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let cursors: Vec<Value> = state
        .db_lock()
        .ok()
        .map(|conn| {
            let _ = ensure_memory_review_tables(&conn);
            conn.prepare(
                "SELECT session_key, bot_id, last_msg_seq, turns_since_review, last_turn_at, last_reviewed_at
                 FROM researchbot_memory_review_cursors ORDER BY last_turn_at DESC LIMIT 50",
            )
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(json!({
                        "sessionKey": r.get::<_, String>(0)?,
                        "botId": r.get::<_, String>(1)?,
                        "lastMsgSeq": r.get::<_, i64>(2)?,
                        "turnsSinceReview": r.get::<_, i64>(3)?,
                        "lastTurnAt": r.get::<_, String>(4)?,
                        "lastReviewedAt": r.get::<_, String>(5)?,
                    }))
                })
                .ok()
                .map(|it| it.flatten().collect())
            })
            .unwrap_or_default()
        })
        .unwrap_or_default();
    Json(json!({
        "intervalTurns": MEMORY_REVIEW_INTERVAL_TURNS,
        "idleSeconds": MEMORY_REVIEW_IDLE_SECS,
        "idleMinTurns": MEMORY_REVIEW_IDLE_MIN_TURNS,
        "cursors": cursors,
    }))
}

pub async fn memory_review_run_post(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let ck = body.get("chatKind").and_then(|v| v.as_str()).unwrap_or("bot");
    let cid = body.get("chatId").and_then(|v| v.as_str()).unwrap_or("chief");
    let pid = body.get("partId").and_then(|v| v.as_str()).unwrap_or("main");
    let bot_id = body.get("botId").and_then(|v| v.as_str()).unwrap_or(cid);
    let session_key = body
        .get("sessionKey")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| format!("{ck}:{cid}:{pid}"));
    match run_memory_review_session(state, bot_id, ck, cid, pid, &session_key).await {
        Ok(res) => Json(res).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn anti_regression_blocks_excessive_shrink_and_cjk_loss() {
        let base = "这是 ReadX 科研工作流技能的完整步骤说明，包含数据预处理、模型训练、指标汇总与 LaTeX 制表规范。";
        assert!(revision_keeps_skill(base, &format!("{base}\n追加一条新的检查规则。")));
        assert!(!revision_keeps_skill(base, "short english only"));

        let long_before = "A".repeat(1000);
        let kept_800 = "A".repeat(800);
        let dropped_300 = "A".repeat(700);
        assert!(revision_keeps_skill(&long_before, &kept_800));
        assert!(!revision_keeps_skill(&long_before, &dropped_300));
    }

    #[test]
    fn slug_sanitizes_and_limits() {
        assert_eq!(safe_skill_slug("CBCT Render Fix!"), "cbct-render-fix");
        assert!(safe_skill_slug("!!!").starts_with("learned-"));
    }
}
