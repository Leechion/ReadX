-- 0023_compute_and_inception.sql: 算力服务器资产池 + 建群即绑定三要素契约（研究课题 + 资源算力 + 项目路径）
CREATE TABLE IF NOT EXISTS researchbot_compute_nodes (
    id                 TEXT PRIMARY KEY,
    name               TEXT NOT NULL,
    kind               TEXT NOT NULL CHECK (kind IN ('local', 'remote_ssh')),
    host               TEXT NOT NULL DEFAULT '',
    port               INTEGER NOT NULL DEFAULT 22,
    ssh_user           TEXT NOT NULL DEFAULT '',
    proxy_jump         TEXT NOT NULL DEFAULT '',
    auth_kind          TEXT NOT NULL DEFAULT 'key_path',
    auth_ref           TEXT NOT NULL DEFAULT '',
    host_fingerprint   TEXT NOT NULL DEFAULT '',
    env_init_cmd       TEXT NOT NULL DEFAULT '',
    last_hardware_json TEXT NOT NULL DEFAULT '{}',
    last_probed_at     TEXT NOT NULL DEFAULT '',
    created_at         TEXT NOT NULL DEFAULT '',
    updated_at         TEXT NOT NULL DEFAULT ''
);

INSERT OR IGNORE INTO researchbot_compute_nodes (
    id, name, kind, host, port, ssh_user, proxy_jump, auth_kind, auth_ref, host_fingerprint, env_init_cmd, last_hardware_json, last_probed_at, created_at, updated_at
) VALUES (
    'local', '本机算力 (Local)', 'local', '', 0, '', '', 'local', '', '', '', '{}', '', '', ''
);

ALTER TABLE researchbot_groups ADD COLUMN topic_goal TEXT NOT NULL DEFAULT '';
ALTER TABLE researchbot_groups ADD COLUMN topic_locked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE researchbot_groups ADD COLUMN seed_papers_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE researchbot_groups ADD COLUMN compute_node_id TEXT NOT NULL DEFAULT 'local';
ALTER TABLE researchbot_groups ADD COLUMN assigned_gpu_ids TEXT NOT NULL DEFAULT '';
ALTER TABLE researchbot_groups ADD COLUMN compute_tier TEXT NOT NULL DEFAULT '';
ALTER TABLE researchbot_groups ADD COLUMN path_mode TEXT NOT NULL DEFAULT '';
ALTER TABLE researchbot_groups ADD COLUMN remote_repo_path TEXT NOT NULL DEFAULT '';
ALTER TABLE researchbot_groups ADD COLUMN remote_data_mount TEXT NOT NULL DEFAULT '';
ALTER TABLE researchbot_groups ADD COLUMN frozen_baseline_sha256 TEXT NOT NULL DEFAULT '';
