-- 0014_lab_intake.sql: 立项访谈（intake）与真实执行命令配置
ALTER TABLE lab_projects ADD COLUMN intake_json TEXT NOT NULL DEFAULT '{}';
