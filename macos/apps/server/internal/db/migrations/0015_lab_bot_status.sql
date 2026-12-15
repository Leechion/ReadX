-- 0015: lab_bot_status —— Bot 实时状态持久化。
-- 复刻 DS-Bot 的重启恢复语义：bot 工作状态不再只存内存（进程重启即丢），
-- 而是随 SetBotStatus 落库；服务重启后 SnapshotBotStatuses 从表恢复，
-- 卡在异常活动的 bot 以「已中断」可见呈现，而不是静默回到「待命」。
CREATE TABLE IF NOT EXISTS lab_bot_status (
  project_id TEXT NOT NULL,
  role       TEXT NOT NULL,
  active     INTEGER NOT NULL DEFAULT 0,
  activity   TEXT NOT NULL DEFAULT '',
  gpu_util   INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, role)
);
