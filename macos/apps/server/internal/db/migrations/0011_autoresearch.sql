-- AutoResearch 本地优先科研流水线：运行态、23 阶段产物、MetaClaw 经验库、Co-Pilot 审批门。

CREATE TABLE IF NOT EXISTS autoresearch_runs (
    id                 TEXT PRIMARY KEY,
    parent_run_id      TEXT NOT NULL DEFAULT '',
    fork_stage         TEXT NOT NULL DEFAULT '',
    title              TEXT NOT NULL,
    topic              TEXT NOT NULL,
    domain             TEXT NOT NULL DEFAULT '',
    venue              TEXT NOT NULL DEFAULT 'NeurIPS',
    mode               TEXT NOT NULL DEFAULT 'co-pilot',       -- full-auto | co-pilot | step-by-step
    backend            TEXT NOT NULL DEFAULT 'auto',           -- auto | claude | codex | gemini | kimi | http-api
    sandbox_mode       TEXT NOT NULL DEFAULT 'local-venv',     -- local-venv | docker | ssh-remote | simulated
    status             TEXT NOT NULL DEFAULT 'idle',           -- idle | running | paused | waiting_gate | completed | failed | cancelled
    current_stage      TEXT NOT NULL DEFAULT 'S01',
    iteration          INTEGER NOT NULL DEFAULT 1,
    max_heal_rounds    INTEGER NOT NULL DEFAULT 6,
    max_iterations     INTEGER NOT NULL DEFAULT 3,
    budget_usd         REAL NOT NULL DEFAULT 5.0,
    spent_usd          REAL NOT NULL DEFAULT 0.0,
    hardware_json      TEXT NOT NULL DEFAULT '{}',
    config_json        TEXT NOT NULL DEFAULT '{}',
    metrics_json       TEXT NOT NULL DEFAULT '{}',
    latex_project_id   TEXT NOT NULL DEFAULT '',
    canvas_board_id    TEXT NOT NULL DEFAULT '',
    error_message      TEXT NOT NULL DEFAULT '',
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_autoresearch_runs_updated
    ON autoresearch_runs(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_autoresearch_runs_parent
    ON autoresearch_runs(parent_run_id);

CREATE TABLE IF NOT EXISTS autoresearch_stages (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id             TEXT NOT NULL REFERENCES autoresearch_runs(id) ON DELETE CASCADE,
    stage              TEXT NOT NULL,                          -- S01 .. S23
    iteration          INTEGER NOT NULL DEFAULT 1,
    status             TEXT NOT NULL DEFAULT 'pending',        -- pending | running | waiting_gate | completed | failed | skipped
    summary            TEXT NOT NULL DEFAULT '',
    input_json         TEXT NOT NULL DEFAULT '{}',
    output_json        TEXT NOT NULL DEFAULT '{}',
    artifact_dir       TEXT NOT NULL DEFAULT '',
    error_message      TEXT NOT NULL DEFAULT '',
    started_at         TEXT NOT NULL DEFAULT '',
    finished_at        TEXT NOT NULL DEFAULT '',
    UNIQUE(run_id, stage, iteration)
);

CREATE INDEX IF NOT EXISTS idx_autoresearch_stages_run
    ON autoresearch_stages(run_id, iteration, stage);

CREATE TABLE IF NOT EXISTS autoresearch_lessons (
    id                 TEXT PRIMARY KEY,
    source_run_id      TEXT NOT NULL DEFAULT '',
    source_kind        TEXT NOT NULL DEFAULT 'manual',         -- self_heal | refine | pivot | alhf_gate | review | manual
    stage              TEXT NOT NULL DEFAULT '',               -- S01..S23 或空串表示全局
    domain             TEXT NOT NULL DEFAULT '',
    hardware_tier      TEXT NOT NULL DEFAULT '',               -- cuda-high | cuda-mid | apple-mps | cpu-only | ssh-remote | ''
    title              TEXT NOT NULL,
    symptom            TEXT NOT NULL DEFAULT '',
    action             TEXT NOT NULL,
    tags_json          TEXT NOT NULL DEFAULT '[]',
    weight             REAL NOT NULL DEFAULT 1.0,
    hit_count          INTEGER NOT NULL DEFAULT 0,
    skill_path         TEXT NOT NULL DEFAULT '',
    enabled            INTEGER NOT NULL DEFAULT 1,
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_autoresearch_lessons_lookup
    ON autoresearch_lessons(enabled, stage, domain, hardware_tier);

CREATE TABLE IF NOT EXISTS autoresearch_gates (
    id                 TEXT PRIMARY KEY,
    run_id             TEXT NOT NULL REFERENCES autoresearch_runs(id) ON DELETE CASCADE,
    stage              TEXT NOT NULL,
    iteration          INTEGER NOT NULL DEFAULT 1,
    gate_kind          TEXT NOT NULL DEFAULT 'copilot',        -- copilot | smart_pause | pivot | step
    title              TEXT NOT NULL,
    prompt             TEXT NOT NULL DEFAULT '',
    payload_json       TEXT NOT NULL DEFAULT '{}',
    status             TEXT NOT NULL DEFAULT 'pending',        -- pending | approved | edited | rejected
    decision           TEXT NOT NULL DEFAULT '',               -- approve | edit | reject | refine | pivot | continue
    feedback           TEXT NOT NULL DEFAULT '',
    edited_json        TEXT NOT NULL DEFAULT '',
    created_at         TEXT NOT NULL,
    resolved_at        TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_autoresearch_gates_run
    ON autoresearch_gates(run_id, status, created_at DESC);
