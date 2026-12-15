package acp

import (
	"path/filepath"
	"strings"
)

// PermissionBridge 将 ACP Agent 的文件写入与命令执行请求桥接到 ReadX 的沙箱安全边界：
// 仅允许在当前 Run 的工作目录内读写，且拦截高危系统命令。
type PermissionBridge struct {
	WorkspaceRoot string
	AllowNetwork  bool
	ApprovalHook  func(operation, target string) bool
}

var blockedCommandTokens = []string{
	"rm -rf /",
	"rm -rf ~",
	"mkfs",
	"dd if=",
	"shutdown",
	"reboot",
	"curl | sh",
	"wget | sh",
	":(){:|:&};:",
	"chmod -R 777 /",
	"chown -R",
}

// Evaluate 裁决一次 ACP 权限请求是否放行。
func (b *PermissionBridge) Evaluate(operation, targetPath, command string) (bool, string) {
	op := strings.ToLower(strings.TrimSpace(operation))
	switch op {
	case "read", "write", "edit", "delete":
		if targetPath == "" {
			return false, "缺少目标文件路径"
		}
		if !b.IsPathInsideWorkspace(targetPath) {
			return false, "禁止访问实验工作区外路径: " + targetPath
		}
		if op == "delete" && b.ApprovalHook != nil {
			if !b.ApprovalHook(op, targetPath) {
				return false, "删除操作未获用户确认"
			}
		}
		return true, "工作区内安全操作已放行"

	case "exec", "shell", "command":
		lower := strings.ToLower(strings.TrimSpace(command))
		for _, tok := range blockedCommandTokens {
			if strings.Contains(lower, tok) {
				return false, "命中高危命令黑名单: " + tok
			}
		}
		if !b.AllowNetwork && (strings.Contains(lower, "curl ") || strings.Contains(lower, "wget ") || strings.Contains(lower, "ssh ")) {
			if b.ApprovalHook == nil || !b.ApprovalHook(op, command) {
				return false, "沙箱默认禁止网络命令，需 Co-Pilot 确认"
			}
		}
		return true, "命令通过安全预检"

	default:
		if b.ApprovalHook != nil && b.ApprovalHook(op, targetPath+" "+command) {
			return true, "由人工审批放行"
		}
		return false, "未知权限操作: " + operation
	}
}

// IsPathInsideWorkspace 检查路径是否严格位于 WorkspaceRoot 之内（防路径穿越）。
func (b *PermissionBridge) IsPathInsideWorkspace(targetPath string) bool {
	if strings.TrimSpace(b.WorkspaceRoot) == "" || strings.TrimSpace(targetPath) == "" {
		return false
	}
	rootAbs, err := filepath.Abs(b.WorkspaceRoot)
	if err != nil {
		return false
	}
	var targetAbs string
	if filepath.IsAbs(targetPath) {
		targetAbs, err = filepath.Abs(targetPath)
	} else {
		targetAbs, err = filepath.Abs(filepath.Join(rootAbs, targetPath))
	}
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(rootAbs, targetAbs)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}
