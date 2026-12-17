-- 0025_drop_legacy_lab_tables.sql: 清理已由 researchbot_* 全面替代的 14 张无引用历史表（保留 internal/metaclaw 使用的 autoresearch_lessons）。
-- 按外键依赖从子表到父表依次删除，确保 PRAGMA foreign_keys = ON 下幂等执行。

DROP TRIGGER IF EXISTS trg_lab_calls_single_settlement;

DROP TABLE IF EXISTS lab_runs;
DROP TABLE IF EXISTS lab_branches;
DROP TABLE IF EXISTS lab_messages;
DROP TABLE IF EXISTS lab_works;
DROP TABLE IF EXISTS lab_calls;
DROP TABLE IF EXISTS lab_inbox;
DROP TABLE IF EXISTS lab_waits;
DROP TABLE IF EXISTS lab_project_runtime;
DROP TABLE IF EXISTS lab_bot_memories;
DROP TABLE IF EXISTS lab_bot_status;
DROP TABLE IF EXISTS lab_projects;

DROP TABLE IF EXISTS autoresearch_stages;
DROP TABLE IF EXISTS autoresearch_gates;
DROP TABLE IF EXISTS autoresearch_runs;
