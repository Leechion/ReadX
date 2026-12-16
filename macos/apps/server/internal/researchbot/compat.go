package researchbot

import (
	"log"
	"os"
	"path/filepath"
)

// legacyDataSubdirs 是旧版放在 app/dsbot/ 下的数据子目录。
// 新版代码统一从 app/researchbot/ 读写，这里在启动时把旧目录整体搬过来。
var legacyDataSubdirs = []string{
	"skills", "memory", "workspaces", "attachments", "artifacts", "secrets.key",
}

// MigrateLegacyDataDir 把 <dataRoot>/app/dsbot/* 搬到 <dataRoot>/app/researchbot/*。
// 幂等：目标已存在同名项则跳过该项（不覆盖新数据）；源不存在则整体跳过。
// 失败只记日志不阻断启动——旧数据保留原位，人工可再处理。
func MigrateLegacyDataDir(dataRoot string) {
	if dataRoot == "" {
		return
	}
	oldRoot := filepath.Join(dataRoot, "app", "dsbot")
	newRoot := filepath.Join(dataRoot, "app", "researchbot")
	fi, err := os.Stat(oldRoot)
	if err != nil || !fi.IsDir() {
		return
	}
	if err := os.MkdirAll(newRoot, 0o755); err != nil {
		log.Printf("researchbot 数据迁移：创建目标目录失败: %v", err)
		return
	}
	for _, name := range legacyDataSubdirs {
		src := filepath.Join(oldRoot, name)
		dst := filepath.Join(newRoot, name)
		if _, err := os.Stat(src); err != nil {
			continue
		}
		if _, err := os.Stat(dst); err == nil {
			// 目标已存在：保留新数据，不动旧项
			continue
		}
		if err := os.Rename(src, dst); err != nil {
			log.Printf("researchbot 数据迁移：%s → %s 失败: %v", src, dst, err)
		}
	}
	// 旧目录若已空则删除，保留非空的其他内容
	if entries, err := os.ReadDir(oldRoot); err == nil && len(entries) == 0 {
		_ = os.Remove(oldRoot)
	}
}
