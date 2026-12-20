//! 后台预压缩（65% 阈值）与 Prompt Cache 到期前自动压缩（90% TTL，≥100k token，TTL≥1h）。
//! 借鉴 OpenBot `background-compaction.ts` 与 `cache-expiry-compaction.ts`。

use crate::state::{api_err, now_iso, AppState};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const BACKGROUND_COMPACTION_SHARE: f64 = 0.65;
pub const DEFAULT_COMPACT_AT_TOKENS: usize = 96_000;
pub const CACHE_EXPIRY_FIRE_SHARE: f64 = 0.90;
pub const CACHE_EXPIRY_MIN_TOKENS: usize = 100_000;
pub const CACHE_EXPIRY_MIN_TTL_MS: u64 = 60 * 60_000;
pub const CACHE_EXPIRY_LATE_LIMIT_MS: u64 = 60_000;

#[derive(Debug, Clone)]
pub struct PreparedCompaction {
    pub session_key: String,
    pub covered_seq: i64,
    pub used_tokens: usize,
    pub summary: String,
    pub phase: String, // "preparing" | "ready" | "adopted"
    pub created_at: String,
}

#[derive(Debug, Clone)]
struct ArmedExpiry {
    bot_id: String,
    due_at: Instant,
    ttl_ms: u64,
}

fn armed_expiries() -> &'static Mutex<HashMap<String, ArmedExpiry>> {
    static MAP: OnceLock<Mutex<HashMap<String, ArmedExpiry>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn ensure_compaction_tables(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS researchbot_compactions (
            session_key TEXT PRIMARY KEY,
            covered_seq INTEGER NOT NULL DEFAULT 0,
            used_tokens INTEGER NOT NULL DEFAULT 0,
            summary TEXT NOT NULL DEFAULT '',
            phase TEXT NOT NULL DEFAULT 'ready',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );",
    )
    .map_err(|e| format!("初始化压缩状态表失败: {e}"))
}

/// 粗略按字符数估算中英混排 token（中文约 1.2 字符/token，英文约 4 字符/token，取稳健折算）。
pub fn estimate_text_tokens(text: &str) -> usize {
    let mut ascii = 0usize;
    let mut non_ascii = 0usize;
    for ch in text.chars() {
        if ch.is_ascii() {
            ascii += 1;
        } else {
            non_ascii += 1;
        }
    }
    (ascii + 3) / 4 + (non_ascii * 5 + 5) / 6
}

pub fn estimate_session_tokens(conn: &Connection, chat_kind: &str, chat_id: &str, part_id: &str) -> (usize, i64, usize) {
    let mut total = 0usize;
    let mut max_seq = 0i64;
    let mut count = 0usize;
    if let Ok(mut stmt) = conn.prepare(
        "SELECT seq, content, thinking, tool_calls_json
         FROM researchbot_messages
         WHERE chat_kind=?1 AND chat_id=?2 AND part_id=?3
         ORDER BY seq ASC",
    ) {
        if let Ok(rows) = stmt.query_map(params![chat_kind, chat_id, part_id], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        }) {
            for row in rows.flatten() {
                max_seq = max_seq.max(row.0);
                total += estimate_text_tokens(&row.1)
                    + estimate_text_tokens(&row.2)
                    + estimate_text_tokens(&row.3) / 2;
                count += 1;
            }
        }
    }
    (total, max_seq, count)
}

pub fn should_prepare_background(used_tokens: usize, compact_at_tokens: usize) -> bool {
    let threshold = ((compact_at_tokens as f64) * BACKGROUND_COMPACTION_SHARE).round() as usize;
    used_tokens >= threshold && used_tokens < compact_at_tokens
}

pub fn should_fire_cache_expiry(used_tokens: usize, ttl_ms: u64, late_ms: u64) -> bool {
    ttl_ms >= CACHE_EXPIRY_MIN_TTL_MS
        && used_tokens >= CACHE_EXPIRY_MIN_TOKENS
        && late_ms <= CACHE_EXPIRY_LATE_LIMIT_MS
}

pub fn cache_expiry_delay_ms(ttl_ms: u64) -> u64 {
    ((ttl_ms as f64) * CACHE_EXPIRY_FIRE_SHARE).round() as u64
}

pub fn get_prepared_compaction(conn: &Connection, session_key: &str) -> Option<PreparedCompaction> {
    let _ = ensure_compaction_tables(conn);
    conn.query_row(
        "SELECT session_key, covered_seq, used_tokens, summary, phase, created_at
         FROM researchbot_compactions WHERE session_key = ?1",
        params![session_key],
        |r| {
            Ok(PreparedCompaction {
                session_key: r.get(0)?,
                covered_seq: r.get(1)?,
                used_tokens: r.get::<_, i64>(2)?.max(0) as usize,
                summary: r.get(3)?,
                phase: r.get(4)?,
                created_at: r.get(5)?,
            })
        },
    )
    .optional()
    .ok()
    .flatten()
}

pub fn save_prepared_compaction(
    conn: &Connection,
    session_key: &str,
    covered_seq: i64,
    used_tokens: usize,
    summary: &str,
    phase: &str,
) -> Result<(), String> {
    ensure_compaction_tables(conn)?;
    let now = now_iso();
    conn.execute(
        "INSERT INTO researchbot_compactions(session_key, covered_seq, used_tokens, summary, phase, created_at, updated_at)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?6)
         ON CONFLICT(session_key) DO UPDATE SET
           covered_seq = excluded.covered_seq,
           used_tokens = excluded.used_tokens,
           summary = excluded.summary,
           phase = excluded.phase,
           updated_at = excluded.updated_at",
        params![session_key, covered_seq, used_tokens as i64, summary, phase, now],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// 生成会话摘要并持久化（无工具单轮调用）。
pub async fn run_compaction_for_session(
    state: Arc<AppState>,
    bot_id: &str,
    chat_kind: &str,
    chat_id: &str,
    part_id: &str,
    session_key: &str,
    reason: &str,
) -> Result<Value, String> {
    let (transcript, max_seq, used_tokens, msg_count) = {
        let conn = state.db_lock().map_err(|e| e.to_string())?;
        let _ = ensure_compaction_tables(&conn);
        let (tokens, seq, cnt) = estimate_session_tokens(&conn, chat_kind, chat_id, part_id);
        let mut lines = Vec::new();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT sender_kind, sender_name, content
             FROM researchbot_messages
             WHERE chat_kind=?1 AND chat_id=?2 AND part_id=?3
             ORDER BY seq DESC LIMIT 80",
        ) {
            if let Ok(rows) = stmt.query_map(params![chat_kind, chat_id, part_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            }) {
                let mut collected: Vec<String> = rows
                    .flatten()
                    .map(|(kind, name, content)| {
                        let who = if kind == "user" { "用户" } else if name.is_empty() { "助手" } else { &name };
                        let clip: String = content.chars().take(600).collect();
                        format!("{who}: {clip}")
                    })
                    .collect();
                collected.reverse();
                lines = collected;
            }
        }
        (lines.join("\n"), seq, tokens, cnt)
    };

    if transcript.trim().is_empty() {
        return Err("当前会话暂无可压缩消息".into());
    }

    let cfg = crate::routes::researchbot::resolve_bot_ai_config_for(&state, Some(bot_id));
    if !readx_ai::is_config_ready(&cfg) {
        return Err("未配置可用模型，跳过后台压缩".into());
    }

    let msgs = vec![
        readx_ai::ChatMessage {
            role: "system".into(),
            content: "你是 ReadX 会话压缩器。请把下面对话浓缩为供后续模型继续执行的简洁中文工作摘要，必须保留：1) 当前目标与约束 2) 已确认事实、路径、关键数值与决策 3) 未完成事项与阻塞点。不要编造，不要输出开场白。".into(),
        },
        readx_ai::ChatMessage {
            role: "user".into(),
            content: readx_ai::truncate_context_chars(&transcript, 18_000),
        },
    ];
    let resp = state
        .ai_client
        .chat(&cfg, &msgs)
        .await
        .map_err(|e| format!("压缩模型调用失败: {e}"))?;

    let summary = resp.content.trim().to_string();
    if let Ok(conn) = state.db_lock() {
        let _ = save_prepared_compaction(&conn, session_key, max_seq, used_tokens, &summary, "ready");
    }
    let payload = json!({
        "sessionKey": session_key,
        "coveredSeq": max_seq,
        "usedTokens": used_tokens,
        "messageCount": msg_count,
        "summaryChars": summary.chars().count(),
        "reason": reason,
        "phase": "ready",
        "updatedAt": now_iso(),
    });
    state.publish_sse("compaction.ready", payload.clone());
    Ok(payload)
}

/// 在每轮对话结束后观察上下文水位：达 65% 启动后台预压缩；达 ≥100k 且缓存 TTL≥1h 时武装 90% TTL 到期压缩。
pub fn observe_after_turn(
    state: Arc<AppState>,
    bot_id: String,
    chat_kind: String,
    chat_id: String,
    part_id: String,
    session_key: String,
    cache_ttl_ms: Option<u64>,
) {
    let (used_tokens, max_seq) = {
        let Ok(conn) = state.db_lock() else { return };
        let (tok, seq, _) = estimate_session_tokens(&conn, &chat_kind, &chat_id, &part_id);
        let existing = get_prepared_compaction(&conn, &session_key);
        if let Some(prep) = existing {
            if prep.phase == "ready" && prep.covered_seq >= max_seq_floor(seq) {
                return;
            }
        }
        (tok, seq)
    };

    if should_prepare_background(used_tokens, DEFAULT_COMPACT_AT_TOKENS) {
        let st = state.clone();
        let bid = bot_id.clone();
        let ck = chat_kind.clone();
        let cid = chat_id.clone();
        let pid = part_id.clone();
        let sk = session_key.clone();
        tokio::spawn(async move {
            let _ = run_compaction_for_session(st, &bid, &ck, &cid, &pid, &sk, "background_65pct").await;
        });
    }

    if let Some(ttl_ms) = cache_ttl_ms {
        if ttl_ms >= CACHE_EXPIRY_MIN_TTL_MS && used_tokens >= CACHE_EXPIRY_MIN_TOKENS {
            let delay_ms = cache_expiry_delay_ms(ttl_ms);
            let due_at = Instant::now() + Duration::from_millis(delay_ms);
            if let Ok(mut map) = armed_expiries().lock() {
                map.insert(
                    session_key.clone(),
                    ArmedExpiry {
                        bot_id: bot_id.clone(),
                        due_at,
                        ttl_ms,
                    },
                );
            }
            let st = state;
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                let still_armed = armed_expiries()
                    .lock()
                    .ok()
                    .and_then(|mut m| {
                        let entry = m.get(&session_key)?;
                        if entry.due_at == due_at {
                            m.remove(&session_key)
                        } else {
                            None
                        }
                    });
                let Some(entry) = still_armed else { return };
                let late_ms = Instant::now().saturating_duration_since(entry.due_at).as_millis() as u64;
                let current_tokens = st
                    .db_lock()
                    .ok()
                    .map(|c| estimate_session_tokens(&c, &chat_kind, &chat_id, &part_id).0)
                    .unwrap_or(0);
                if should_fire_cache_expiry(current_tokens, entry.ttl_ms, late_ms) {
                    let _ = run_compaction_for_session(
                        st,
                        &entry.bot_id,
                        &chat_kind,
                        &chat_id,
                        &part_id,
                        &session_key,
                        "cache_expiry_90pct",
                    )
                    .await;
                }
            });
        }
    } else if let Ok(mut map) = armed_expiries().lock() {
        let _ = max_seq;
        map.remove(&session_key);
    }
}

fn max_seq_floor(seq: i64) -> i64 {
    seq.saturating_sub(2)
}

pub fn cancel_cache_expiry(session_key: &str) {
    if let Ok(mut map) = armed_expiries().lock() {
        map.remove(session_key);
    }
}

pub async fn compaction_status_get(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let ck = q.get("chatKind").map(String::as_str).unwrap_or("bot");
    let cid = q.get("chatId").map(String::as_str).unwrap_or("chief");
    let pid = q.get("partId").map(String::as_str).unwrap_or("main");
    let session_key = q
        .get("sessionKey")
        .cloned()
        .unwrap_or_else(|| format!("{ck}:{cid}:{pid}"));
    let (used_tokens, max_seq, msg_count, prepared) = state
        .db_lock()
        .ok()
        .map(|c| {
            let (t, s, n) = estimate_session_tokens(&c, ck, cid, pid);
            let prep = get_prepared_compaction(&c, &session_key);
            (t, s, n, prep)
        })
        .unwrap_or((0, 0, 0, None));
    let armed_count = armed_expiries().lock().map(|m| m.len()).unwrap_or(0);
    Json(json!({
        "sessionKey": session_key,
        "usedTokens": used_tokens,
        "compactAtTokens": DEFAULT_COMPACT_AT_TOKENS,
        "backgroundShare": BACKGROUND_COMPACTION_SHARE,
        "prepareAtTokens": ((DEFAULT_COMPACT_AT_TOKENS as f64) * BACKGROUND_COMPACTION_SHARE).round() as usize,
        "cacheExpiryMinTokens": CACHE_EXPIRY_MIN_TOKENS,
        "cacheExpiryFireShare": CACHE_EXPIRY_FIRE_SHARE,
        "messageCount": msg_count,
        "latestSeq": max_seq,
        "armedExpiryCount": armed_count,
        "prepared": prepared.map(|p| json!({
            "coveredSeq": p.covered_seq,
            "usedTokens": p.used_tokens,
            "phase": p.phase,
            "summary": p.summary,
            "createdAt": p.created_at,
        })),
    }))
}

pub async fn compaction_trigger_post(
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
    match run_compaction_for_session(state, bot_id, ck, cid, pid, &session_key, "manual").await {
        Ok(res) => Json(json!({ "ok": true, "compaction": res })).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn background_and_cache_expiry_thresholds_match_spec() {
        assert!(!should_prepare_background(62_399, 96_000));
        assert!(should_prepare_background(62_400, 96_000));
        assert!(!should_prepare_background(96_000, 96_000));

        assert_eq!(cache_expiry_delay_ms(3_600_000), 3_240_000);
        assert!(should_fire_cache_expiry(100_000, 3_600_000, 1_000));
        assert!(!should_fire_cache_expiry(99_999, 3_600_000, 1_000));
        assert!(!should_fire_cache_expiry(150_000, 300_000, 0));
        assert!(!should_fire_cache_expiry(150_000, 3_600_000, 61_000));
    }

    #[test]
    fn token_estimate_handles_mixed_cjk_and_ascii() {
        let est = estimate_text_tokens("你好世界 hello world");
        assert!(est >= 4 && est <= 20);
    }
}
