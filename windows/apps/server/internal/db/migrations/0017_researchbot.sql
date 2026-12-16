-- 0017: Full DS-Bot Backend Schema (Bots, Groups, Sections, Messages, Coordination DB, Memories, Schedules, Secrets, Providers, Usage, Prefs)

CREATE TABLE IF NOT EXISTS researchbot_bots (
    id                TEXT PRIMARY KEY,
    name              TEXT NOT NULL,
    role              TEXT NOT NULL DEFAULT '',
    shape             TEXT NOT NULL DEFAULT 'whale',
    color             TEXT NOT NULL DEFAULT 'deepseek',
    avatar_image      TEXT NOT NULL DEFAULT '',
    is_main           INTEGER NOT NULL DEFAULT 0,
    engine            TEXT NOT NULL DEFAULT '',
    model_ref         TEXT NOT NULL DEFAULT '',
    effort            TEXT NOT NULL DEFAULT 'medium',
    instructions      TEXT NOT NULL DEFAULT '',
    permission_preset TEXT NOT NULL DEFAULT 'workspace',
    work_dir          TEXT NOT NULL DEFAULT '',
    extra_dirs_json   TEXT NOT NULL DEFAULT '[]',
    private_mode      INTEGER NOT NULL DEFAULT 0,
    section_id        TEXT NOT NULL DEFAULT '',
    pinned            INTEGER NOT NULL DEFAULT 0,
    pin_order         INTEGER NOT NULL DEFAULT 0,
    hidden            INTEGER NOT NULL DEFAULT 0,
    current_part_id   TEXT NOT NULL DEFAULT 'part_1',
    parts_json        TEXT NOT NULL DEFAULT '[]',
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS researchbot_groups (
    id                TEXT PRIMARY KEY,
    name              TEXT NOT NULL,
    named             INTEGER NOT NULL DEFAULT 1,
    notice            TEXT NOT NULL DEFAULT '',
    avatar_image      TEXT NOT NULL DEFAULT '',
    mode              TEXT NOT NULL DEFAULT 'admin' CHECK (mode IN ('admin', 'everyone')),
    admin_bot_id      TEXT NOT NULL DEFAULT '',
    members_json      TEXT NOT NULL DEFAULT '[]',
    permission_preset TEXT NOT NULL DEFAULT 'workspace',
    work_dir          TEXT NOT NULL DEFAULT '',
    extra_dirs_json   TEXT NOT NULL DEFAULT '[]',
    section_id        TEXT NOT NULL DEFAULT '',
    pinned            INTEGER NOT NULL DEFAULT 0,
    pin_order         INTEGER NOT NULL DEFAULT 0,
    hidden            INTEGER NOT NULL DEFAULT 0,
    goal_json         TEXT NOT NULL DEFAULT 'null',
    past_goals_json   TEXT NOT NULL DEFAULT '[]',
    todos_json        TEXT NOT NULL DEFAULT '[]',
    tasks_json        TEXT NOT NULL DEFAULT '[]',
    current_part_id   TEXT NOT NULL DEFAULT 'part_1',
    parts_json        TEXT NOT NULL DEFAULT '[]',
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS researchbot_sections (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    color      TEXT NOT NULL DEFAULT 'gray',
    collapsed  INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS researchbot_messages (
    id              TEXT PRIMARY KEY,
    seq             INTEGER NOT NULL DEFAULT 0,
    chat_kind       TEXT NOT NULL CHECK (chat_kind IN ('bot', 'group', 'side')),
    chat_id         TEXT NOT NULL,
    part_id         TEXT NOT NULL DEFAULT 'part_1',
    sender_kind     TEXT NOT NULL CHECK (sender_kind IN ('user', 'bot', 'system')),
    sender_id       TEXT NOT NULL DEFAULT '',
    sender_name     TEXT NOT NULL DEFAULT '',
    recipient_id    TEXT NOT NULL DEFAULT '',
    work_id         TEXT NOT NULL DEFAULT '',
    reply_to_msg_id TEXT NOT NULL DEFAULT '',
    thinking        TEXT NOT NULL DEFAULT '',
    content         TEXT NOT NULL DEFAULT '',
    tool_calls_json TEXT NOT NULL DEFAULT '[]',
    widgets_json    TEXT NOT NULL DEFAULT '[]',
    attachments_json TEXT NOT NULL DEFAULT '[]',
    reactions_json  TEXT NOT NULL DEFAULT '[]',
    usage_json      TEXT NOT NULL DEFAULT 'null',
    status          TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('streaming', 'done', 'error', 'stopped')),
    duration_ms     INTEGER NOT NULL DEFAULT 0,
    created_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_researchbot_messages_chat ON researchbot_messages(chat_kind, chat_id, part_id, seq, created_at);
CREATE INDEX IF NOT EXISTS idx_researchbot_messages_work ON researchbot_messages(work_id) WHERE work_id <> '';

CREATE TABLE IF NOT EXISTS researchbot_works (
    work_id            TEXT PRIMARY KEY,
    work_ref           TEXT NOT NULL DEFAULT '',
    bot_id             TEXT NOT NULL,
    room_id            TEXT NOT NULL DEFAULT '',
    parent_work_id     TEXT NOT NULL DEFAULT '',
    caller_bot_id      TEXT NOT NULL DEFAULT '',
    kind               TEXT NOT NULL CHECK (kind IN ('user', 'delegated', 'group_request', 'goal', 'schedule')),
    deliver_to         TEXT NOT NULL DEFAULT 'caller' CHECK (deliver_to IN ('caller', 'user')),
    goal               TEXT NOT NULL DEFAULT '',
    status             TEXT NOT NULL CHECK (status IN ('queued', 'working', 'waiting', 'paused', 'done', 'failed', 'stopped')),
    stagnation_key     TEXT NOT NULL DEFAULT '',
    stagnation_count   INTEGER NOT NULL DEFAULT 0,
    pause_reason       TEXT NOT NULL DEFAULT '',
    result_summary     TEXT NOT NULL DEFAULT '',
    error_message      TEXT NOT NULL DEFAULT '',
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL,
    finished_at        TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_researchbot_works_status ON researchbot_works(status, bot_id);

CREATE TABLE IF NOT EXISTS researchbot_calls (
    call_id        TEXT PRIMARY KEY,
    parent_work_id TEXT NOT NULL,
    child_work_id  TEXT NOT NULL,
    caller_bot_id  TEXT NOT NULL,
    callee_bot_id  TEXT NOT NULL,
    room_id        TEXT NOT NULL DEFAULT '',
    goal           TEXT NOT NULL DEFAULT '',
    status         TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'waiting_answer', 'done', 'failed', 'stopped')),
    question       TEXT NOT NULL DEFAULT '',
    answer         TEXT NOT NULL DEFAULT '',
    result_summary TEXT NOT NULL DEFAULT '',
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    settled_at     TEXT NOT NULL DEFAULT ''
);

CREATE TRIGGER IF NOT EXISTS trg_researchbot_calls_single_settlement
BEFORE UPDATE ON researchbot_calls
WHEN OLD.status IN ('done', 'failed', 'stopped') AND NEW.status <> OLD.status
BEGIN
    SELECT RAISE(ABORT, 'researchbot_calls already settled');
END;

CREATE TABLE IF NOT EXISTS researchbot_waits (
    wait_id      TEXT PRIMARY KEY,
    work_id      TEXT NOT NULL,
    blocker_kind TEXT NOT NULL CHECK (blocker_kind IN ('call', 'ask_user', 'approval', 'stagnation', 'secret')),
    blocker_id   TEXT NOT NULL,
    bot_id       TEXT NOT NULL DEFAULT '',
    room_id      TEXT NOT NULL DEFAULT '',
    reason       TEXT NOT NULL DEFAULT '',
    status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dropped')),
    created_at   TEXT NOT NULL,
    resolved_at  TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_researchbot_waits_open ON researchbot_waits(status, work_id);

CREATE TABLE IF NOT EXISTS researchbot_inbox (
    id               TEXT PRIMARY KEY,
    recipient_bot_id TEXT NOT NULL,
    sender_bot_id    TEXT NOT NULL DEFAULT '',
    sender_name      TEXT NOT NULL DEFAULT '',
    room_id          TEXT NOT NULL DEFAULT '',
    kind             TEXT NOT NULL DEFAULT 'note',
    body             TEXT NOT NULL,
    read_at          TEXT NOT NULL DEFAULT '',
    created_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_researchbot_inbox_unread ON researchbot_inbox(recipient_bot_id, read_at) WHERE read_at = '';

CREATE TABLE IF NOT EXISTS researchbot_memories (
    id         TEXT PRIMARY KEY,
    scope      TEXT NOT NULL CHECK (scope IN ('team', 'group', 'bot')),
    owner_id   TEXT NOT NULL DEFAULT '',
    content    TEXT NOT NULL,
    kind       TEXT NOT NULL DEFAULT 'note',
    enabled    INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_researchbot_memories_owner ON researchbot_memories(scope, owner_id, enabled);

CREATE TABLE IF NOT EXISTS researchbot_memory_snapshots (
    id         TEXT PRIMARY KEY,
    scope      TEXT NOT NULL CHECK (scope IN ('team', 'group', 'bot')),
    owner_id   TEXT NOT NULL DEFAULT '',
    markdown   TEXT NOT NULL,
    note       TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS researchbot_schedules (
    id          TEXT PRIMARY KEY,
    target_kind TEXT NOT NULL CHECK (target_kind IN ('bot', 'group')),
    target_id   TEXT NOT NULL,
    title       TEXT NOT NULL,
    prompt      TEXT NOT NULL,
    rrule       TEXT NOT NULL DEFAULT '',
    interval_sec INTEGER NOT NULL DEFAULT 3600,
    next_run_at TEXT NOT NULL DEFAULT '',
    last_run_at TEXT NOT NULL DEFAULT '',
    last_status TEXT NOT NULL DEFAULT '',
    active      INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS researchbot_secrets (
    name       TEXT PRIMARY KEY,
    masked     TEXT NOT NULL,
    value      TEXT NOT NULL,
    delivery   TEXT NOT NULL DEFAULT 'env' CHECK (delivery IN ('env', 'file')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS researchbot_providers (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('openai', 'deepseek', 'anthropic', 'gemini', 'ollama', 'custom')),
    base_url    TEXT NOT NULL DEFAULT '',
    api_key     TEXT NOT NULL DEFAULT '',
    models_json TEXT NOT NULL DEFAULT '[]',
    enabled     INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS researchbot_usage (
    id                TEXT PRIMARY KEY,
    bot_id            TEXT NOT NULL DEFAULT '',
    room_id           TEXT NOT NULL DEFAULT '',
    provider          TEXT NOT NULL DEFAULT '',
    model             TEXT NOT NULL DEFAULT '',
    input_tokens      INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens     INTEGER NOT NULL DEFAULT 0,
    calls             INTEGER NOT NULL DEFAULT 1,
    created_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_researchbot_usage_time ON researchbot_usage(created_at DESC, bot_id);

CREATE TABLE IF NOT EXISTS researchbot_prefs (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
