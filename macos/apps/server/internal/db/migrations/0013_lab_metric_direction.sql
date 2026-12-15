-- 0013_lab_metric_direction.sql
-- 1) 为不可变实验账本补充主指标方向：1 = 越高越好（默认，兼容历史数据），0 = 越低越好（MSE/RMSE/Loss/LPIPS/FID 等）。
ALTER TABLE lab_runs ADD COLUMN higher_is_better INTEGER NOT NULL DEFAULT 1;

-- 2) 为 lab_branches 补充 (project_id, name) 唯一约束。
--    历史库若已存在重名分支，先把较新的重名记录追加 rowid 后缀，避免建索引失败。
UPDATE lab_branches
SET name = name || '-' || rowid
WHERE rowid IN (
    SELECT b.rowid
    FROM lab_branches b
    WHERE EXISTS (
        SELECT 1
        FROM lab_branches b2
        WHERE b2.project_id = b.project_id
          AND b2.name = b.name
          AND b2.rowid < b.rowid
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_lab_branches_project_name
    ON lab_branches(project_id, name);
