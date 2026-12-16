-- 0020_dsbot_research_config.sql: ReadX Lab 科研课题群配置字段（代码仓、只读评测区、训练/评测命令、目标阶段）
ALTER TABLE dsbot_groups ADD COLUMN repo_path TEXT NOT NULL DEFAULT '';
ALTER TABLE dsbot_groups ADD COLUMN frozen_paths_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE dsbot_groups ADD COLUMN train_cmd TEXT NOT NULL DEFAULT '';
ALTER TABLE dsbot_groups ADD COLUMN eval_cmd TEXT NOT NULL DEFAULT '';
ALTER TABLE dsbot_groups ADD COLUMN goal_stage TEXT NOT NULL DEFAULT '';
