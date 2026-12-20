//! 启动崩溃恢复与周期性留存裁剪（借鉴 OpenBot `boot-recovery.ts`）。
//! - 启动时回收上次异常退出遗留的 `streaming` 消息、`working` 任务与 `running` 定时任务；
//! - 每 6 小时定期裁剪过期幂等键（保留 14 天）与旧 `researchbot_memory_snapshots`（每 scope 保留 100 条）。

use crate::state::{now_iso, AppState};
use axum::extract::State;
use axum::response::IntoResponse;
use axum::Json;
use rusqlite::params;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

fn last_report() -> &'static Mutex<Value> {
    static CELL: OnceLock<Mutex<Value>> = OnceLock::new();
    CELL.get_or_init(|| Mutex::new(json!({ "ran": false })))
}

pub fn run_boot_recovery(state: &AppState) -> Value {
    let now = now_iso();
    let mut recovered_messages = 0usize;
    let mut recovered_works = 0usize;
    let mut recovered_schedules = 0usize;

    if let Ok(conn) = state.db_lock() {
        let _ = crate::compaction::ensure_compaction_tables(&conn);
        let _ = crate::memory_review::ensure_memory_review_tables(&conn);
        let _ = crate::tool_idempotency::ensure_idempotency_table(&conn);
        let _ = crate::channel_coord::ensure_coordination_tables(&conn);
        let _ = crate::check_script::is_valid_check_script_name; // keep linkage explicit

        // 幂等补充 researchbot_schedules.check_script 列（兼容旧库）
        let has_col: bool = conn
            .prepare("PRAGMA table_info(researchbot_schedules)")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| r.get::<_, String>(1))
                    .ok()
                    .map(|it| it.flatten().any(|name| name == "check_script"))
            })
            .unwrap_or(false);
        if !has_col {
            let _ = conn.execute(
                "ALTER TABLE researchbot_schedules ADD COLUMN check_script TEXT NOT NULL DEFAULT ''",
                [],
            );
        }

        recovered_messages = conn
            .execute(
                "UPDATE researchbot_messages
                 SET status = 'stopped',
                     content = CASE WHEN trim(content) = '' THEN '（上次进程退出时回答未完成，已自动恢复）' ELSE content END
                 WHERE status = 'streaming'",
                [],
            )
            .unwrap_or(0);

        recovered_works = conn
            .execute(
                "UPDATE researchbot_works
                 SET status = 'paused',
                     pause_reason = '进程重启，已从上次状态暂停等待恢复',
                     updated_at = ?1
                 WHERE status = 'working'",
                params![now],
            )
            .unwrap_or(0);

        recovered_schedules = conn
            .execute(
                "UPDATE researchbot_schedules
                 SET last_status = 'interrupted', updated_at = ?1
                 WHERE last_status = 'running'",
                params![now],
            )
            .unwrap_or(0);
    }

    let report = json!({
        "ran": true,
        "at": now,
        "recoveredMessages": recovered_messages,
        "recoveredWorks": recovered_works,
        "recoveredSchedules": recovered_schedules,
    });
    if let Ok(mut guard) = last_report().lock() {
        *guard = report.clone();
    }
    report
}

pub fn spawn_retention_pruner(state: Arc<AppState>) {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(6 * 3600));
        // Skip immediate tick so boot stays instant
        ticker.tick().await;
        loop {
            ticker.tick().await;
            if let Ok(conn) = state.db_lock() {
                let pruned_idem = crate::tool_idempotency::prune_old_idempotency_keys(&conn, 14);
                let pruned_snaps = conn
                    .execute(
                        "DELETE FROM researchbot_memory_snapshots
                         WHERE id NOT IN (
                           SELECT id FROM researchbot_memory_snapshots ORDER BY created_at DESC LIMIT 200
                         )",
                        [],
                    )
                    .unwrap_or(0);
                if pruned_idem > 0 || pruned_snaps > 0 {
                    state.publish_sse(
                        "retention.pruned",
                        json!({
                            "prunedIdempotencyKeys": pruned_idem,
                            "prunedMemorySnapshots": pruned_snaps,
                            "at": now_iso(),
                        }),
                    );
                }
            }
        }
    });
}

pub async fn recovery_status_get(State(_state): State<Arc<AppState>>) -> impl IntoResponse {
    let report = last_report().lock().map(|g| g.clone()).unwrap_or_else(|_| json!({ "ran": false }));
    Json(report)
}
