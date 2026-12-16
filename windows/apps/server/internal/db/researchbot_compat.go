package db

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
)

// legacyResearchBotTables 是 v1 DSBot 时代的表名。迁移文件 0017~0024 已改为
// researchbot_*，但已经执行过这些版本的老库里表仍叫 dsbot_*。Migrate 按版本号
// 跳过，不会重建表，因此这里在打开数据库后做一次幂等重命名，保住历史数据。
var legacyResearchBotTables = []string{
	"dsbot_bots", "dsbot_groups", "dsbot_sections", "dsbot_messages", "dsbot_works",
	"dsbot_calls", "dsbot_waits", "dsbot_inbox", "dsbot_memories", "dsbot_memory_snapshots",
	"dsbot_schedules", "dsbot_secrets", "dsbot_providers", "dsbot_usage", "dsbot_prefs",
	"dsbot_compute_nodes", "dsbot_experiment_runs", "dsbot_verified_citations",
}

func tableExists(ctx context.Context, q interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}, name string) (bool, error) {
	var n int
	err := q.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?`, name).Scan(&n)
	return n > 0, err
}

// RenameLegacyResearchBotTables 把老库的 dsbot_* 表重命名为 researchbot_*。
// 幂等：新表已存在或旧表不存在都跳过；只重命名字段/索引/触发器随表自动跟随。
func RenameLegacyResearchBotTables(ctx context.Context, handle *sql.DB) error {
	for _, old := range legacyResearchBotTables {
		newName := "researchbot_" + strings.TrimPrefix(old, "dsbot_")
		oldExists, err := tableExists(ctx, handle, old)
		if err != nil {
			return fmt.Errorf("检查表 %s 失败: %w", old, err)
		}
		if !oldExists {
			continue
		}
		newExists, err := tableExists(ctx, handle, newName)
		if err != nil {
			return fmt.Errorf("检查表 %s 失败: %w", newName, err)
		}
		if newExists {
			// 两个表都在：说明数据已迁移过，保留新表，删除遗留空旧表前先确认新表有数据，
			// 避免误删。这里保守处理：不动任何表，交由人工核查。
			continue
		}
		if _, err := handle.ExecContext(ctx,
			fmt.Sprintf(`ALTER TABLE "%s" RENAME TO "%s"`, old, newName)); err != nil {
			return fmt.Errorf("重命名表 %s → %s 失败: %w", old, newName, err)
		}
	}
	return nil
}
