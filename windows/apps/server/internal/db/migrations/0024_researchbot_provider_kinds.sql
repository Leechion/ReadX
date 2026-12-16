-- 0024_researchbot_provider_kinds.sql: 移除 researchbot_providers.kind 的旧枚举 CHECK 约束，支持 workbuddy / magpie / codex 等渠道协议

CREATE TABLE IF NOT EXISTS researchbot_providers_new (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    kind        TEXT NOT NULL DEFAULT 'openai',
    base_url    TEXT NOT NULL DEFAULT '',
    api_key     TEXT NOT NULL DEFAULT '',
    models_json TEXT NOT NULL DEFAULT '[]',
    enabled     INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);

INSERT INTO researchbot_providers_new (id, name, kind, base_url, api_key, models_json, enabled, created_at, updated_at)
SELECT id, name, kind, base_url, api_key, models_json, enabled, created_at, updated_at
FROM researchbot_providers;

DROP TABLE researchbot_providers;
ALTER TABLE researchbot_providers_new RENAME TO researchbot_providers;
