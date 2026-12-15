-- 0019: DS-Bot per-bot assigned skill IDs
ALTER TABLE dsbot_bots ADD COLUMN skill_ids_json TEXT NOT NULL DEFAULT '[]';
