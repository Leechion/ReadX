package autoresearch

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"cbctv2/server/internal/acp"
)

const maxBotToolSteps = 6

type botToolRequest struct {
	Tool       string `json:"tool"`
	Path       string `json:"path,omitempty"`
	StartLine  int    `json:"startLine,omitempty"`
	EndLine    int    `json:"endLine,omitempty"`
	Pattern    string `json:"pattern,omitempty"`
	Target     string `json:"target,omitempty"`
	Replace    string `json:"replacement,omitempty"`
	Content    string `json:"content,omitempty"`
	To         string `json:"to,omitempty"`
	Goal       string `json:"goal,omitempty"`
	Note       string `json:"note,omitempty"`
	FinalReply string `json:"final,omitempty"`
}

// buildBotContextTail 把 Bot 私域 MEMORY.md、启用记忆与未读 lab_inbox 注记挂在上下文尾部（不改静态 system prompt，保护前缀缓存）。
func (e *LabEngine) buildBotContextTail(ctx context.Context, proj LabProject, role BotRole) string {
	var b strings.Builder
	bundle := e.memories.GetBundle(ctx, role)
	{
		md := strings.TrimSpace(bundle.Markdown)
		if md != "" && !strings.Contains(md, "（暂无记录") {
			b.WriteString("\n\n[Bot 私域记忆 MEMORY.md]\n")
			b.WriteString(truncateRunes(md, 1400))
		}
		activeEntries := 0
		for _, entry := range bundle.Entries {
			if !entry.Enabled {
				continue
			}
			if entry.ProjectID != "" && entry.ProjectID != proj.ID {
				continue
			}
			if activeEntries == 0 {
				b.WriteString("\n\n[启用的课题指导与经验条款]\n")
			}
			b.WriteString(fmt.Sprintf("- (%s) %s: %s\n", entry.Kind, entry.Title, truncateRunes(entry.Content, 240)))
			activeEntries++
			if activeEntries >= 6 {
				break
			}
		}
	}
	if e.coord != nil {
		unread := e.coord.ConsumeUnreadInbox(ctx, proj.ID, role)
		if len(unread) > 0 {
			b.WriteString("\n\n[待处理的团队入箱消息 / 静默注记]\n")
			for _, item := range unread {
				b.WriteString(fmt.Sprintf("- [%s] 来自 @%s: %s\n", item.Kind, item.SenderRole, truncateRunes(item.Body, 240)))
			}
		}
	}
	return b.String()
}

// buildWorkspaceHint 构建工作区与可控工具说明（供需要读/改真实代码的回合使用）。
func buildToolProtocolHint(role BotRole, workDir string, proj LabProject) string {
	if strings.TrimSpace(workDir) == "" {
		return ""
	}
	var tools []string
	tools = append(tools,
		`{"tool":"list_files"} — 列出当前工作区文件`,
		`{"tool":"read_file","path":"相对路径","startLine":1,"endLine":120} — 读取源码指定行区间`,
		`{"tool":"search_code","pattern":"关键字或正则"} — 在工作区中搜索代码`,
		`{"tool":"delegate_work","to":"scout|architect|engineer|critic","goal":"明确子任务"} — 显式委派并等待回传`,
		`{"tool":"note_bot","to":"角色","note":"静默备注"} — 发送零唤醒注记`,
	)
	if role == RoleEngineer {
		tools = append(tools,
			fmt.Sprintf(`{"tool":"patch_file","path":"可变区路径","target":"精确原文","replacement":"替换内容"} — 局部补丁修改（可变区：%v，严禁触碰冻结区：%v）`, proj.MutablePaths, proj.FrozenPaths),
			`{"tool":"write_file","path":"可变区路径","content":"完整内容"} — 写入可变区文件`,
		)
	}
	return "\n\n[可用受控工具协议]\n如你需要先查看仓库真实代码或协调同伴后再回答，可每次只输出单个工具 JSON；工具结果会原样返回给你；无需调用工具或收集完证据后请直接输出最终结果。\n" + strings.Join(tools, "\n")
}

func extractToolCall(raw string) (botToolRequest, bool) {
	trimmed := strings.TrimSpace(stripCodeFence(raw))
	if !strings.HasPrefix(trimmed, "{") || !strings.HasSuffix(trimmed, "}") {
		return botToolRequest{}, false
	}
	var req botToolRequest
	if err := json.Unmarshal([]byte(trimmed), &req); err != nil {
		return botToolRequest{}, false
	}
	req.Tool = strings.ToLower(strings.TrimSpace(req.Tool))
	if req.Tool == "" {
		return botToolRequest{}, false
	}
	return req, true
}

// RunBotToolLoop 复刻 DS-Bot 的受控多轮 Agent 工具循环：
// 1) 注入 Bot 私域 MEMORY.md 与 lab_inbox（不破坏静态 system prompt 前缀）；
// 2) 若模型直接返回终稿/JSON 产物，首轮零开销直出（兼容单轮模型与测试）；
// 3) 若模型返回工具 JSON，按 AssertBotCan + PermissionBridge + AssertMutablePath 物理校验并实时广播 tool_call 轨迹。
func (e *LabEngine) RunBotToolLoop(
	ctx context.Context,
	proj LabProject,
	role BotRole,
	stage LabStage,
	scope string,
	workID string,
	workDir string,
	system string,
	userPrompt string,
	temp float64,
	enableTools bool,
) (finalText string, tokensUsed int, traces []LabToolCallTrace, err error) {
	if role == RoleRunner {
		return "算力管家已收到指令（零 Token 模式）：将严格按照实验账本顺序执行。", 0, nil, nil
	}

	streamID := newID("stm")
	e.bus.BroadcastStream(proj.ID, LabStreamChunk{
		StreamID: streamID,
		Scope:    firstNonEmpty(scope, MessageScopeRoom),
		Role:     role,
		WorkID:   workID,
		Phase:    "start",
	})

	contextTail := e.buildBotContextTail(ctx, proj, role)
	protocolHint := ""
	if enableTools && strings.TrimSpace(workDir) != "" {
		protocolHint = buildToolProtocolHint(role, workDir, proj)
	}

	convo := userPrompt + contextTail + protocolHint
	bridge := &acp.PermissionBridge{
		WorkspaceRoot: workDir,
		AllowNetwork:  e.allowNetwork,
	}

	defer func() {
		if err != nil {
			e.bus.BroadcastStream(proj.ID, LabStreamChunk{
				StreamID: streamID,
				Scope:    firstNonEmpty(scope, MessageScopeRoom),
				Role:     role,
				WorkID:   workID,
				Phase:    "end",
			})
		}
	}()

	for step := 1; step <= maxBotToolSteps; step++ {
		if ctx.Err() != nil {
			return "", tokensUsed, traces, ctx.Err()
		}
		raw, tok, llmErr := e.llmCallStrict(ctx, proj, role, stage, system, convo, temp)
		tokensUsed += tok
		if llmErr != nil {
			return "", tokensUsed, traces, llmErr
		}

		toolReq, isTool := extractToolCall(raw)
		if !enableTools || !isTool || step == maxBotToolSteps {
			finalText = strings.TrimSpace(raw)
			if isTool && strings.TrimSpace(toolReq.FinalReply) != "" {
				finalText = strings.TrimSpace(toolReq.FinalReply)
			}
			e.bus.BroadcastStream(proj.ID, LabStreamChunk{
				StreamID:  streamID,
				Scope:     firstNonEmpty(scope, MessageScopeRoom),
				Role:      role,
				WorkID:    workID,
				Phase:     "end",
				Delta:     finalText,
				FinalText: finalText,
			})
			return finalText, tokensUsed, traces, nil
		}

		trace, obs := e.executeBotTool(ctx, proj, role, stage, scope, workID, workDir, bridge, toolReq)
		traces = append(traces, trace)
		e.bus.BroadcastStream(proj.ID, LabStreamChunk{
			StreamID: streamID,
			Scope:    firstNonEmpty(scope, MessageScopeRoom),
			Role:     role,
			WorkID:   workID,
			Phase:    "tool",
			ToolCall: &trace,
		})

		if e.coord != nil && workID != "" && trace.Status == "error" {
			paused, _ := e.coord.RecordProgressAndCheckStagnation(ctx, workID, step, workDir, trace.Tool, trace.OutputTail)
			if paused {
				return "", tokensUsed, traces, &FailLoudError{
					Stage:    stage,
					Role:     role,
					Title:    "工具调用连续无进展已自动暂停",
					Reason:   fmt.Sprintf("%s 连续执行失败且状态未发生变化（%s）", trace.Tool, truncateRunes(trace.OutputTail, 140)),
					Guidance: "请检查仓库路径、可写区规则或点击「继续」恢复执行。",
				}
			}
		}

		convo += fmt.Sprintf("\n\n[Tool %s (%s) -> %s]\n%s\n请继续完成任务；如已获取足够信息，请直接给出最终答复。",
			trace.Tool, trace.Target, trace.Status, truncateRunes(obs, 2200))
	}

	return finalText, tokensUsed, traces, nil
}

func (e *LabEngine) executeBotTool(
	ctx context.Context,
	proj LabProject,
	role BotRole,
	stage LabStage,
	scope string,
	workID string,
	workDir string,
	bridge *acp.PermissionBridge,
	req botToolRequest,
) (LabToolCallTrace, string) {
	started := time.Now()
	trace := LabToolCallTrace{
		ID:         newID("tc"),
		Tool:       req.Tool,
		Target:     firstNonEmpty(req.Path, req.Pattern, req.To),
		Status:     "running",
		InputBrief: truncateRunes(firstNonEmpty(req.Goal, req.Note, req.Pattern, req.Path), 120),
	}
	finish := func(status, out string) (LabToolCallTrace, string) {
		trace.Status = status
		trace.OutputTail = truncateRunes(strings.TrimSpace(out), 320)
		trace.DurationMs = time.Since(started).Milliseconds()
		return trace, out
	}

	switch req.Tool {
	case "list_files":
		files := repoFileTree(workDir, 120)
		if len(files) == 0 {
			return finish("done", "(工作区暂无文件)")
		}
		return finish("done", strings.Join(files, "\n"))

	case "read_file":
		if ok, reason := bridge.Evaluate("read", req.Path, ""); !ok {
			return finish("blocked", reason)
		}
		content, err := ReadWorktreeFile(workDir, req.Path)
		if err != nil {
			return finish("error", err.Error())
		}
		lines := strings.Split(content, "\n")
		start := req.StartLine
		if start < 1 {
			start = 1
		}
		end := req.EndLine
		if end <= 0 || end < start {
			end = start + 119
		}
		if start > len(lines) {
			return finish("done", fmt.Sprintf("(文件共 %d 行，起始行 %d 超出范围)", len(lines), start))
		}
		if end > len(lines) {
			end = len(lines)
		}
		var numbered strings.Builder
		for i := start; i <= end; i++ {
			numbered.WriteString(fmt.Sprintf("%d: %s\n", i, lines[i-1]))
		}
		return finish("done", numbered.String())

	case "search_code":
		pat := strings.TrimSpace(req.Pattern)
		if pat == "" {
			return finish("error", "缺少搜索 pattern")
		}
		re, reErr := regexp.Compile("(?i)" + pat)
		files := repoFileTree(workDir, 150)
		var hits []string
		for _, rel := range files {
			content, err := ReadWorktreeFile(workDir, rel)
			if err != nil || len(content) > 200*1024 {
				continue
			}
			for idx, line := range strings.Split(content, "\n") {
				matched := false
				if reErr == nil {
					matched = re.MatchString(line)
				} else {
					matched = strings.Contains(strings.ToLower(line), strings.ToLower(pat))
				}
				if matched {
					hits = append(hits, fmt.Sprintf("%s:%d: %s", rel, idx+1, strings.TrimSpace(line)))
					if len(hits) >= 30 {
						break
					}
				}
			}
			if len(hits) >= 30 {
				break
			}
		}
		if len(hits) == 0 {
			return finish("done", "未命中匹配内容")
		}
		return finish("done", strings.Join(hits, "\n"))

	case "patch_file":
		if err := AssertBotCan(role, ActionWriteCode); err != nil {
			return finish("blocked", err.Error())
		}
		if ok, reason := bridge.Evaluate("edit", req.Path, ""); !ok {
			return finish("blocked", reason)
		}
		if err := AssertMutablePath(req.Path, proj.MutablePaths, proj.FrozenPaths); err != nil {
			return finish("blocked", err.Error())
		}
		orig, err := ReadWorktreeFile(workDir, req.Path)
		if err != nil {
			return finish("error", err.Error())
		}
		if req.Target == "" || !strings.Contains(orig, req.Target) {
			return finish("error", "未找到精确匹配的 target 原文片段")
		}
		updated := strings.Replace(orig, req.Target, req.Replace, 1)
		if err := WriteMutableFile(workDir, req.Path, updated, proj.MutablePaths, proj.FrozenPaths); err != nil {
			return finish("error", err.Error())
		}
		return finish("done", fmt.Sprintf("已更新 %s", req.Path))

	case "write_file":
		if err := AssertBotCan(role, ActionWriteCode); err != nil {
			return finish("blocked", err.Error())
		}
		if ok, reason := bridge.Evaluate("write", req.Path, ""); !ok {
			return finish("blocked", reason)
		}
		if err := WriteMutableFile(workDir, req.Path, req.Content, proj.MutablePaths, proj.FrozenPaths); err != nil {
			return finish("blocked", err.Error())
		}
		return finish("done", fmt.Sprintf("已写入 %s (%d bytes)", req.Path, len(req.Content)))

	case "note_bot":
		target := ParseMentionTarget("@"+req.To, "")
		if e.coord == nil {
			return finish("error", "协调总账未初始化")
		}
		if strings.TrimSpace(req.Note) == "" {
			return finish("error", "note 内容不能为空")
		}
		entry, err := e.coord.EnqueueNote(ctx, proj.ID, role, target, req.Note, "")
		if err != nil {
			return finish("error", err.Error())
		}
		return finish("done", fmt.Sprintf("已静默投递注记 #%d 给 @%s（零唤醒）", entry.Seq, target))

	case "delegate_work":
		if e.coord == nil {
			return finish("error", "协调总账未初始化")
		}
		callee := ParseMentionTarget("@"+req.To, "")
		if strings.TrimSpace(req.Goal) == "" {
			return finish("error", "委派目标 goal 不能为空")
		}
		child, call, _, err := e.coord.CreateDelegatedWork(ctx, proj.ID, workID, role, callee, "", req.Goal, req.Goal)
		if err != nil {
			return finish("blocked", err.Error())
		}
		_, _ = e.bus.Publish(ctx, BotEnvelope{
			ProjectID:    proj.ID,
			Scope:        firstNonEmpty(scope, MessageScopeRoom),
			DispatchMode: DispatchCall,
			WorkID:       child.WorkID,
			Sender:       role,
			Recipient:    callee,
			Kind:         "brief",
			Summary:      fmt.Sprintf("[#%s] 委派 @%s：%s", child.WorkRef, callee, req.Goal),
		})
		e.bus.SetBotStatus(proj.ID, callee, true, "执行委派："+truncateRunes(req.Goal, 48), 0)
		spec := BotPermission(callee)
		subSys := fmt.Sprintf("你是 ReadX 科研课题组的 %s（严守权限：%s）。请基于当前仓库上下文完成 @%s 委派的子任务，输出 <= 180 字结论。", spec.DisplayName, spec.ForbiddenZone, role)
		subOut, _, subTraces, subErr := e.RunBotToolLoop(ctx, proj, callee, stage, scope, child.WorkID, workDir, subSys, req.Goal, 0.25, callee != RoleRunner)
		e.bus.SetBotStatus(proj.ID, callee, false, "待命", 0)
		if subErr != nil {
			_ = e.coord.SettleDelegatedWork(ctx, call.CallID, child.WorkID, "failed", "", subErr.Error())
			return finish("error", subErr.Error())
		}
		_ = e.coord.SettleDelegatedWork(ctx, call.CallID, child.WorkID, "done", subOut, "")
		_, _ = e.bus.Publish(ctx, BotEnvelope{
			ProjectID:    proj.ID,
			Scope:        firstNonEmpty(scope, MessageScopeRoom),
			DispatchMode: DispatchVisible,
			WorkID:       child.WorkID,
			Sender:       callee,
			Recipient:    role,
			Kind:         "brief",
			ToolCalls:    subTraces,
			Summary:      fmt.Sprintf("[#%s] 交回 @%s：%s", child.WorkRef, role, subOut),
		})
		return finish("done", subOut)

	default:
		return finish("error", "未知工具: "+req.Tool)
	}
}

func resolveProjectWorkDir(proj LabProject, branches []LabBranch) string {
	for _, b := range branches {
		if strings.TrimSpace(b.WorktreePath) != "" {
			if _, err := os.Stat(b.WorktreePath); err == nil {
				return b.WorktreePath
			}
		}
	}
	if strings.TrimSpace(proj.RepoPath) != "" {
		if _, err := os.Stat(filepath.Clean(proj.RepoPath)); err == nil {
			return filepath.Clean(proj.RepoPath)
		}
	}
	return ""
}
