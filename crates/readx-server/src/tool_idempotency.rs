//! 工具调用幂等键（借鉴 OpenBot `tool-call-idempotency.ts`）。
//! 生成 `threadId:turnId:callId`（超长时退化为 `SHA256([threadId, callId]):turnId:tool-call`），
//! 并持久化记录副作用工具的执行结果，防止崩溃重启或重试时重复执行。

use crate::state::now_iso;
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};

const MAX_KEY_LEN: usize = 128;

pub fn ensure_idempotency_table(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS researchbot_tool_idempotency (
            idem_key TEXT PRIMARY KEY,
            tool_name TEXT NOT NULL,
            ok INTEGER NOT NULL DEFAULT 1,
            output_preview TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_rb_tool_idem_created ON researchbot_tool_idempotency(created_at);",
    )
    .map_err(|e| format!("初始化工具幂等表失败: {e}"))
}

pub fn tool_call_idempotency_key(thread_id: &str, turn_id: &str, call_id: &str) -> String {
    let raw = format!("{thread_id}:{turn_id}:{call_id}");
    if raw.len() <= MAX_KEY_LEN {
        return raw;
    }
    let payload = serde_json::json!([thread_id, call_id]).to_string();
    let mut hasher = Sha256::new();
    hasher.update(payload.as_bytes());
    let digest = hex::encode(hasher.finalize());
    format!("{digest}:{turn_id}:tool-call")
}

pub fn lookup_idempotent_result(conn: &Connection, key: &str) -> Option<(bool, String)> {
    let _ = ensure_idempotency_table(conn);
    conn.query_row(
        "SELECT ok, output_preview FROM researchbot_tool_idempotency WHERE idem_key = ?1",
        params![key],
        |r| Ok((r.get::<_, i64>(0)? != 0, r.get::<_, String>(1)?)),
    )
    .optional()
    .ok()
    .flatten()
}

pub fn store_idempotent_result(conn: &Connection, key: &str, tool_name: &str, ok: bool, output: &str) {
    let _ = ensure_idempotency_table(conn);
    let preview: String = output.chars().take(1200).collect();
    let _ = conn.execute(
        "INSERT OR IGNORE INTO researchbot_tool_idempotency(idem_key, tool_name, ok, output_preview, created_at)
         VALUES(?1, ?2, ?3, ?4, ?5)",
        params![key, tool_name, if ok { 1 } else { 0 }, preview, now_iso()],
    );
}

pub fn is_side_effect_tool(tool_name: &str) -> bool {
    matches!(tool_name, "write_file" | "delegate_work" | "exec_agent_data" | "import_local_papers")
}

pub fn prune_old_idempotency_keys(conn: &Connection, keep_days: i64) -> usize {
    let _ = ensure_idempotency_table(conn);
    let cutoff = (chrono::Utc::now() - chrono::Duration::days(keep_days.max(1))).to_rfc3339();
    conn.execute(
        "DELETE FROM researchbot_tool_idempotency WHERE created_at < ?1",
        params![cutoff],
    )
    .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_stable_short_and_hashed_keys() {
        let short = tool_call_idempotency_key("bot:chief", "turn-1", "call-9");
        assert_eq!(short, "bot:chief:turn-1:call-9");

        let long_thread = "t".repeat(140);
        let hashed = tool_call_idempotency_key(&long_thread, "turn-2", "call-1");
        assert!(hashed.ends_with(":turn-2:tool-call"));
        assert_eq!(hashed.len(), 64 + 1 + 6 + 1 + 9);
    }

    #[test]
    fn sqlite_roundtrip_prevents_duplicate_execution() {
        let conn = Connection::open_in_memory().unwrap();
        let k = tool_call_idempotency_key("grp:1", "t1", "c1");
        assert!(lookup_idempotent_result(&conn, &k).is_none());
        store_idempotent_result(&conn, &k, "write_file", true, "wrote 12 bytes");
        assert_eq!(
            lookup_idempotent_result(&conn, &k),
            Some((true, "wrote 12 bytes".into()))
        );
    }
}
