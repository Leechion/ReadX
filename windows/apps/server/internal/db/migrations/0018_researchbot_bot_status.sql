-- 0018: DS-Bot per-bot functional presence status (online | focus | dnd)
ALTER TABLE researchbot_bots ADD COLUMN presence_status TEXT NOT NULL DEFAULT 'online';
