-- 0019: DS-Bot per-bot assigned skill IDs
ALTER TABLE researchbot_bots ADD COLUMN skill_ids_json TEXT NOT NULL DEFAULT '[]';
