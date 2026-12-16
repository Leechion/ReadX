-- 0021_researchbot_autoresearch_pipeline.sql: ReadX Lab 7-Bot 全自动五阶段科研流水线、不可变实验账本与真实引用白名单
ALTER TABLE researchbot_groups ADD COLUMN pipeline_stage TEXT NOT NULL DEFAULT 'topic_scoping';
ALTER TABLE researchbot_groups ADD COLUMN auto_pilot TEXT NOT NULL DEFAULT 'full_auto';
ALTER TABLE researchbot_groups ADD COLUMN pipeline_meta_json TEXT NOT NULL DEFAULT '{}';

CREATE TABLE IF NOT EXISTS researchbot_experiment_runs (
    id              TEXT PRIMARY KEY,
    group_id        TEXT NOT NULL,
    branch          TEXT NOT NULL,
    role_tag        TEXT NOT NULL DEFAULT 'proposed',
    commit_sha      TEXT NOT NULL DEFAULT '',
    command         TEXT NOT NULL,
    final_command   TEXT NOT NULL DEFAULT '',
    work_dir        TEXT NOT NULL DEFAULT '',
    hardware_label  TEXT NOT NULL DEFAULT '',
    exit_code       INTEGER NOT NULL DEFAULT -1,
    success         INTEGER NOT NULL DEFAULT 0,
    oom_downgrades  INTEGER NOT NULL DEFAULT 0,
    runtime_sec     REAL NOT NULL DEFAULT 0,
    frozen_intact   INTEGER NOT NULL DEFAULT 1,
    frozen_sha256   TEXT NOT NULL DEFAULT '',
    metrics_json    TEXT NOT NULL DEFAULT '{}',
    artifacts_json  TEXT NOT NULL DEFAULT '[]',
    stdout_tail     TEXT NOT NULL DEFAULT '',
    stderr_tail     TEXT NOT NULL DEFAULT '',
    review_status   TEXT NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending', 'approved', 'vetoed')),
    review_note     TEXT NOT NULL DEFAULT '',
    created_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_researchbot_exp_runs_group ON researchbot_experiment_runs(group_id, created_at DESC);

-- 不可变实验账本触发器：严禁篡改已落库的实测指标、退出码、冻结区状态与命令，仅允许 Critic 更新审稿结论
CREATE TRIGGER IF NOT EXISTS trg_researchbot_exp_runs_immutable
BEFORE UPDATE ON researchbot_experiment_runs
WHEN NEW.metrics_json <> OLD.metrics_json
  OR NEW.exit_code <> OLD.exit_code
  OR NEW.success <> OLD.success
  OR NEW.frozen_intact <> OLD.frozen_intact
  OR NEW.frozen_sha256 <> OLD.frozen_sha256
  OR NEW.command <> OLD.command
  OR NEW.branch <> OLD.branch
BEGIN
    SELECT RAISE(ABORT, 'researchbot_experiment_runs immutable scientific record cannot be tampered');
END;

CREATE TABLE IF NOT EXISTS researchbot_verified_citations (
    id          TEXT PRIMARY KEY,
    group_id    TEXT NOT NULL,
    cite_key    TEXT NOT NULL,
    doc_key     TEXT NOT NULL DEFAULT '',
    title       TEXT NOT NULL,
    authors     TEXT NOT NULL DEFAULT '',
    year        INTEGER NOT NULL DEFAULT 0,
    venue       TEXT NOT NULL DEFAULT '',
    doi         TEXT NOT NULL DEFAULT '',
    arxiv_id    TEXT NOT NULL DEFAULT '',
    bibtex      TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL,
    UNIQUE(group_id, cite_key)
);

CREATE INDEX IF NOT EXISTS idx_researchbot_citations_group ON researchbot_verified_citations(group_id, created_at ASC);
