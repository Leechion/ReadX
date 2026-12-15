-- 0012_bot_lab.sql: ReadX 6-Bot 科研协同工作台（保留 0011 旧表以兼容历史库）

CREATE TABLE IF NOT EXISTS lab_projects (
    id                 TEXT PRIMARY KEY,
    title              TEXT NOT NULL,
    goal               TEXT NOT NULL,
    domain             TEXT NOT NULL DEFAULT '',
    repo_path          TEXT NOT NULL DEFAULT '',
    mutable_paths_json TEXT NOT NULL DEFAULT '[]',
    frozen_paths_json  TEXT NOT NULL DEFAULT '[]',
    frozen_sha256      TEXT NOT NULL DEFAULT '',
    seed_doc_keys_json TEXT NOT NULL DEFAULT '[]',
    bot_routes_json    TEXT NOT NULL DEFAULT '{}',
    stage              TEXT NOT NULL DEFAULT 'kickoff',
    status             TEXT NOT NULL DEFAULT 'idle',
    budget_usd         REAL NOT NULL DEFAULT 10.0,
    spent_usd          REAL NOT NULL DEFAULT 0.0,
    gpu_budget_min     REAL NOT NULL DEFAULT 60.0,
    gpu_used_min       REAL NOT NULL DEFAULT 0.0,
    hardware_json      TEXT NOT NULL DEFAULT '{}',
    winner_branch_id   TEXT NOT NULL DEFAULT '',
    report_markdown    TEXT NOT NULL DEFAULT '',
    latex_project_id   TEXT NOT NULL DEFAULT '',
    canvas_board_id    TEXT NOT NULL DEFAULT '',
    error_message      TEXT NOT NULL DEFAULT '',
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lab_branches (
    id               TEXT PRIMARY KEY,
    project_id       TEXT NOT NULL REFERENCES lab_projects(id) ON DELETE CASCADE,
    parent_branch_id TEXT NOT NULL DEFAULT '',
    name             TEXT NOT NULL,
    title            TEXT NOT NULL,
    proposal_json    TEXT NOT NULL DEFAULT '{}',
    worktree_path    TEXT NOT NULL DEFAULT '',
    git_branch       TEXT NOT NULL DEFAULT '',
    status           TEXT NOT NULL DEFAULT 'proposed',
    debate_rounds    INTEGER NOT NULL DEFAULT 0,
    heal_rounds      INTEGER NOT NULL DEFAULT 0,
    token_used       INTEGER NOT NULL DEFAULT 0,
    gpu_minutes_used REAL NOT NULL DEFAULT 0.0,
    budget_usd       REAL NOT NULL DEFAULT 3.0,
    spent_usd        REAL NOT NULL DEFAULT 0.0,
    critic_verdict   TEXT NOT NULL DEFAULT '',
    critic_notes     TEXT NOT NULL DEFAULT '',
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lab_runs (
    run_id              TEXT PRIMARY KEY,
    project_id          TEXT NOT NULL REFERENCES lab_projects(id) ON DELETE CASCADE,
    branch_id           TEXT NOT NULL REFERENCES lab_branches(id) ON DELETE CASCADE,
    tier                TEXT NOT NULL DEFAULT 'proxy',
    status              TEXT NOT NULL DEFAULT 'completed',
    hyperparams_json    TEXT NOT NULL DEFAULT '{}',
    metrics_json        TEXT NOT NULL DEFAULT '{}',
    primary_metric_name TEXT NOT NULL DEFAULT '',
    primary_metric_val  REAL NOT NULL DEFAULT 0.0,
    baseline_val        REAL NOT NULL DEFAULT 0.0,
    delta               REAL NOT NULL DEFAULT 0.0,
    artifact_images_json TEXT NOT NULL DEFAULT '[]',
    oom_downgrades      INTEGER NOT NULL DEFAULT 0,
    early_stop_reason   TEXT NOT NULL DEFAULT '',
    metrics_sha256      TEXT NOT NULL DEFAULT '',
    frozen_sha256       TEXT NOT NULL DEFAULT '',
    runtime_sec         REAL NOT NULL DEFAULT 0.0,
    stdout_tail         TEXT NOT NULL DEFAULT '',
    stderr_tail         TEXT NOT NULL DEFAULT '',
    created_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lab_messages (
    id                  TEXT PRIMARY KEY,
    project_id          TEXT NOT NULL REFERENCES lab_projects(id) ON DELETE CASCADE,
    thread_id           TEXT NOT NULL DEFAULT '',
    sender              TEXT NOT NULL,
    recipient           TEXT NOT NULL DEFAULT 'all',
    kind                TEXT NOT NULL,
    branch_id           TEXT NOT NULL DEFAULT '',
    run_id              TEXT NOT NULL DEFAULT '',
    artifact_paths_json TEXT NOT NULL DEFAULT '[]',
    summary             TEXT NOT NULL,
    payload_json        TEXT NOT NULL DEFAULT '{}',
    approval_status     TEXT NOT NULL DEFAULT '',
    created_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lab_bot_memories (
    id             TEXT PRIMARY KEY,
    project_id     TEXT NOT NULL DEFAULT '',
    bot_role       TEXT NOT NULL,
    branch_id      TEXT NOT NULL DEFAULT '',
    kind           TEXT NOT NULL DEFAULT 'memory',
    title          TEXT NOT NULL,
    content        TEXT NOT NULL,
    memory_md_path TEXT NOT NULL DEFAULT '',
    enabled        INTEGER NOT NULL DEFAULT 1,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_lab_branches_project ON lab_branches(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_lab_runs_project ON lab_runs(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_lab_runs_branch ON lab_runs(branch_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_lab_messages_project ON lab_messages(project_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_lab_messages_thread ON lab_messages(project_id, thread_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_lab_memories_role ON lab_bot_memories(bot_role, updated_at DESC);
