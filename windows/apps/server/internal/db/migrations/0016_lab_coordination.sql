-- 0016: 复刻 DS-Bot 协调总账与三态消息协议（作用域隔离、Call & Return 委派树、等待图、入箱与停滞守卫）。

ALTER TABLE lab_messages ADD COLUMN scope TEXT NOT NULL DEFAULT 'room';
ALTER TABLE lab_messages ADD COLUMN dispatch_mode TEXT NOT NULL DEFAULT 'visible';
ALTER TABLE lab_messages ADD COLUMN work_id TEXT NOT NULL DEFAULT '';
ALTER TABLE lab_messages ADD COLUMN tool_calls_json TEXT NOT NULL DEFAULT '[]';

CREATE INDEX IF NOT EXISTS idx_lab_messages_scope ON lab_messages(project_id, scope, created_at ASC);

CREATE TABLE IF NOT EXISTS lab_works (
    work_id            TEXT PRIMARY KEY,
    work_ref           TEXT NOT NULL DEFAULT '',
    project_id         TEXT NOT NULL REFERENCES lab_projects(id) ON DELETE CASCADE,
    bot_role           TEXT NOT NULL,
    kind               TEXT NOT NULL CHECK (kind IN ('room_work', 'dm', 'task')),
    logical_address    TEXT NOT NULL,
    status             TEXT NOT NULL CHECK (status IN ('queued', 'running', 'waiting', 'paused', 'needs_verification', 'done', 'failed', 'stopped')),
    parent_work_id     TEXT NOT NULL DEFAULT '',
    root_work_id       TEXT NOT NULL DEFAULT '',
    branch_id          TEXT NOT NULL DEFAULT '',
    title              TEXT NOT NULL DEFAULT '',
    revision           INTEGER NOT NULL DEFAULT 1,
    progress_signature TEXT NOT NULL DEFAULT '',
    stagnation_key     TEXT NOT NULL DEFAULT '',
    stagnation_count   INTEGER NOT NULL DEFAULT 0,
    pause_reason       TEXT NOT NULL DEFAULT '',
    result_summary     TEXT NOT NULL DEFAULT '',
    error_message      TEXT NOT NULL DEFAULT '',
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL,
    finished_at        TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_lab_works_project_status ON lab_works(project_id, status);
CREATE INDEX IF NOT EXISTS idx_lab_works_bot_status ON lab_works(project_id, bot_role, status);

CREATE TABLE IF NOT EXISTS lab_calls (
    call_id         TEXT PRIMARY KEY,
    project_id      TEXT NOT NULL REFERENCES lab_projects(id) ON DELETE CASCADE,
    parent_work_id  TEXT NOT NULL,
    child_work_id   TEXT NOT NULL,
    caller_role     TEXT NOT NULL,
    callee_role     TEXT NOT NULL,
    return_address  TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'failed', 'stopped')),
    result_summary  TEXT NOT NULL DEFAULT '',
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    settled_at      TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_lab_calls_project_status ON lab_calls(project_id, status);
CREATE INDEX IF NOT EXISTS idx_lab_calls_parent ON lab_calls(parent_work_id, status);

CREATE TRIGGER IF NOT EXISTS trg_lab_calls_single_settlement
BEFORE UPDATE ON lab_calls
WHEN OLD.status <> 'open' AND NEW.status <> OLD.status
BEGIN
    SELECT RAISE(ABORT, 'lab_calls already settled');
END;

CREATE TABLE IF NOT EXISTS lab_inbox (
    id             TEXT PRIMARY KEY,
    project_id     TEXT NOT NULL REFERENCES lab_projects(id) ON DELETE CASCADE,
    work_id        TEXT NOT NULL DEFAULT '',
    seq            INTEGER NOT NULL,
    dedup_key      TEXT NOT NULL DEFAULT '',
    kind           TEXT NOT NULL CHECK (kind IN ('request', 'revise', 'ask', 'answer', 'result', 'note')),
    sender_role    TEXT NOT NULL,
    recipient_role TEXT NOT NULL,
    call_id        TEXT NOT NULL DEFAULT '',
    wait_id        TEXT NOT NULL DEFAULT '',
    body           TEXT NOT NULL,
    read_at        TEXT NOT NULL DEFAULT '',
    created_at     TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_lab_inbox_dedup ON lab_inbox(project_id, dedup_key) WHERE dedup_key <> '';
CREATE INDEX IF NOT EXISTS idx_lab_inbox_unread ON lab_inbox(project_id, recipient_role, read_at) WHERE read_at = '';

CREATE TABLE IF NOT EXISTS lab_waits (
    wait_id        TEXT PRIMARY KEY,
    project_id     TEXT NOT NULL REFERENCES lab_projects(id) ON DELETE CASCADE,
    work_id        TEXT NOT NULL,
    kind           TEXT NOT NULL CHECK (kind IN ('call', 'ask', 'approval', 'user_question')),
    target_id      TEXT NOT NULL,
    target_work_id TEXT NOT NULL DEFAULT '',
    status         TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'cancelled')),
    resolution     TEXT NOT NULL DEFAULT '',
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    resolved_at    TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_lab_waits_project_status ON lab_waits(project_id, status);
CREATE INDEX IF NOT EXISTS idx_lab_waits_work_status ON lab_waits(work_id, status);

CREATE TABLE IF NOT EXISTS lab_project_runtime (
    project_id    TEXT PRIMARY KEY REFERENCES lab_projects(id) ON DELETE CASCADE,
    redebate_used INTEGER NOT NULL DEFAULT 0,
    updated_at    TEXT NOT NULL
);
