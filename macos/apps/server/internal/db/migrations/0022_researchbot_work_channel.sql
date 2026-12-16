-- 0022_researchbot_work_channel.sql: 扩展 researchbot_messages.chat_kind 支持独立后台工单轨道 'work'，实现私聊/群聊/工单三轨物理隔离
PRAGMA foreign_keys = OFF;

CREATE TABLE researchbot_messages_v2 (
    id               TEXT PRIMARY KEY,
    seq              INTEGER NOT NULL DEFAULT 0,
    chat_kind        TEXT NOT NULL CHECK (chat_kind IN ('bot', 'group', 'side', 'work')),
    chat_id          TEXT NOT NULL,
    part_id          TEXT NOT NULL DEFAULT 'part_1',
    sender_kind      TEXT NOT NULL CHECK (sender_kind IN ('user', 'bot', 'system')),
    sender_id        TEXT NOT NULL DEFAULT '',
    sender_name      TEXT NOT NULL DEFAULT '',
    recipient_id     TEXT NOT NULL DEFAULT '',
    work_id          TEXT NOT NULL DEFAULT '',
    reply_to_msg_id  TEXT NOT NULL DEFAULT '',
    thinking         TEXT NOT NULL DEFAULT '',
    content          TEXT NOT NULL DEFAULT '',
    tool_calls_json  TEXT NOT NULL DEFAULT '[]',
    widgets_json     TEXT NOT NULL DEFAULT '[]',
    attachments_json TEXT NOT NULL DEFAULT '[]',
    reactions_json   TEXT NOT NULL DEFAULT '[]',
    usage_json       TEXT NOT NULL DEFAULT 'null',
    status           TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('streaming', 'done', 'error', 'stopped')),
    duration_ms      INTEGER NOT NULL DEFAULT 0,
    created_at       TEXT NOT NULL
);

INSERT INTO researchbot_messages_v2 (
    id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name,
    recipient_id, work_id, reply_to_msg_id, thinking, content, tool_calls_json,
    widgets_json, attachments_json, reactions_json, usage_json, status, duration_ms, created_at
)
SELECT
    id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name,
    recipient_id, work_id, reply_to_msg_id, thinking, content, tool_calls_json,
    widgets_json, attachments_json, reactions_json, usage_json, status, duration_ms, created_at
FROM researchbot_messages;

DROP TABLE researchbot_messages;
ALTER TABLE researchbot_messages_v2 RENAME TO researchbot_messages;

CREATE INDEX IF NOT EXISTS idx_researchbot_messages_chat ON researchbot_messages(chat_kind, chat_id, part_id, seq, created_at);
CREATE INDEX IF NOT EXISTS idx_researchbot_messages_work ON researchbot_messages(work_id) WHERE work_id <> '';

PRAGMA foreign_keys = ON;
