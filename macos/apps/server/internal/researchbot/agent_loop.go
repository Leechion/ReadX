package researchbot

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"cbctv2/server/internal/ai"
)

const maxAgentLoopSteps = 99

type LLMCaller func(ctx context.Context, bot Bot, messages []ai.Message, onDelta func(string)) (reply string, providerName string, modelName string, err error)

// resolveBotAIConfig resolves the complete ai.Config for a Bot turn, preserving WorkBuddy/CLI sidecar credentials.
func (e *Engine) resolveBotAIConfig(ctx context.Context, bot Bot) (ai.Config, error) {
	prefs, _ := e.store.GetPrefs(ctx)
	ref := strings.TrimSpace(bot.ModelRef)
	if ref == "" {
		ref = strings.TrimSpace(prefs.DefaultBotModel)
	}

	effectiveEffort := bot.Effort
	if bot.PresenceStatus == "focus" && bot.ForcedEffort == "" {
		effectiveEffort = "high"
	}
	if bot.ForcedEffort != "" {
		effectiveEffort = bot.ForcedEffort
	}

	var cfg ai.Config
	if strings.HasPrefix(ref, "cli/") {
		cliName := strings.TrimPrefix(ref, "cli/")
		if idx := strings.IndexByte(cliName, '/'); idx >= 0 {
			cliName = cliName[:idx]
		}
		if e.hooks.ResolveAIClient != nil {
			if resolved, rErr := e.hooks.ResolveAIClient(cliName, "", cliName, "", effectiveEffort); rErr == nil {
				return resolved, nil
			}
		}
		return ai.Config{
			Provider:        cliName,
			Model:           cliName,
			ReasoningEffort: effectiveEffort,
		}, nil
	} else if idx := strings.IndexByte(ref, '/'); idx > 0 && !strings.HasPrefix(ref, "readx-default/") {
		prvID := ref[:idx]
		modelID := ref[idx+1:]
		records, _ := e.store.ListProviders(ctx)
		if e.hooks.ListReadXProviders != nil {
			records = append(records, e.hooks.ListReadXProviders(ctx)...)
		}
		var matched *ProviderRecord
		for i := range records {
			if records[i].ID == prvID {
				matched = &records[i]
				break
			}
		}
		if matched == nil {
			return ai.Config{}, fmt.Errorf("未找到模型服务商: %s", prvID)
		}
		if !matched.Enabled {
			return ai.Config{}, fmt.Errorf("服务商 %s 已被禁用", matched.Name)
		}
		noKeyNeeded := matched.Kind == "ollama" || matched.Kind == "workbuddy" || matched.Kind == "codex" || matched.Kind == "claude" || matched.Kind == "kimi" || matched.Kind == "magpie"
		if !noKeyNeeded && strings.TrimSpace(matched.APIKey) == "" {
			return ai.Config{}, fmt.Errorf("服务商 %s 尚未配置 API Key", matched.Name)
		}
		baseURL := matched.BaseURL
		if baseURL == "" {
			switch matched.Kind {
			case "deepseek":
				baseURL = "https://api.deepseek.com/v1"
			case "openai":
				baseURL = "https://api.openai.com/v1"
			case "anthropic":
				baseURL = "https://api.anthropic.com/v1"
			case "gemini":
				baseURL = "https://generativelanguage.googleapis.com/v1beta/openai"
			case "ollama":
				baseURL = "http://" + "127.0.0" + ".1:11434/v1"
			case "magpie":
				baseURL = ai.MagpieDefaultBaseURL
			}
		}
		if e.hooks.ResolveAIClient != nil {
			resolved, rErr := e.hooks.ResolveAIClient(matched.Kind, baseURL, modelID, matched.APIKey, effectiveEffort)
			if rErr == nil {
				cfg = resolved
			}
		}
		if cfg.Provider == "" {
			cfg = ai.Config{
				Provider:        matched.Kind,
				BaseURL:         baseURL,
				Model:           modelID,
				APIKey:          matched.APIKey,
				ReasoningEffort: effectiveEffort,
			}
		}
		return cfg, nil
	}

	if e.hooks.ResolveDefaultAI == nil {
		return ai.Config{}, fmt.Errorf("尚未配置默认模型，请在「设置 → 模型」中添加服务商或配置 app/config.json")
	}
	p, b, m, k, eff, ready := e.hooks.ResolveDefaultAI()
	if !ready {
		return ai.Config{}, fmt.Errorf("尚未配置模型 API Key，请在「设置 → 模型」添加服务商")
	}
	if strings.HasPrefix(ref, "readx-default/") {
		m = strings.TrimPrefix(ref, "readx-default/")
	}
	if effectiveEffort != "" {
		eff = effectiveEffort
	}
	if e.hooks.ResolveAIClient != nil {
		if resolved, rErr := e.hooks.ResolveAIClient(p, b, m, k, eff); rErr == nil {
			return resolved, nil
		}
	}
	return ai.Config{
		Provider:        p,
		BaseURL:         b,
		Model:           m,
		APIKey:          k,
		ReasoningEffort: eff,
	}, nil
}

func (e *Engine) callBotLLM(ctx context.Context, bot Bot, messages []ai.Message, onDelta func(string)) (string, string, string, error) {
	if e.testLLM != nil {
		return e.testLLM(ctx, bot, messages, onDelta)
	}
	cfg, err := e.resolveBotAIConfig(ctx, bot)
	if err != nil {
		return "", "", "", err
	}
	client := ai.NewClient(cfg)
	out, err := client.StreamWithTimeout(ctx, messages, 0.35, onDelta, 180*time.Second)
	return out, cfg.ProviderName(), cfg.ModelName(), err
}

func toolMessagesToPlain(msgs []ai.ToolMessage) []ai.Message {
	out := make([]ai.Message, 0, len(msgs))
	for _, m := range msgs {
		switch m.Role {
		case "assistant":
			content := m.Content
			if content == "" && len(m.ToolCalls) > 0 {
				var parts []string
				for _, tc := range m.ToolCalls {
					args := strings.TrimSpace(tc.Arguments)
					if args == "" {
						args = "{}"
					}
					parts = append(parts, fmt.Sprintf(`{"tool":%q,"args":%s}`, tc.Name, args))
				}
				content = strings.Join(parts, "\n")
			}
			out = append(out, ai.Message{Role: "assistant", Content: content})
		case "tool":
			out = append(out, ai.Message{
				Role:    "user",
				Content: fmt.Sprintf("[Tool %s Result]\n%s", m.ToolName, m.Content),
			})
		default:
			out = append(out, ai.Message{
				Role:    m.Role,
				Content: m.Content,
				Images:  m.Images,
			})
		}
	}
	return out
}

func isTransientToolCallTextError(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "tool call, written as text") ||
		strings.Contains(msg, "written as text, was cut short") ||
		strings.Contains(msg, "written as text, can't be read")
}

func isToolsUnsupportedError(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	hasToolWord := strings.Contains(msg, "tools") || strings.Contains(msg, "tool_choice") || strings.Contains(msg, "function calling")
	if !hasToolWord {
		return false
	}
	return strings.Contains(msg, "unsupported") ||
		strings.Contains(msg, "not supported") ||
		strings.Contains(msg, "unknown field") ||
		strings.Contains(msg, "unrecognized") ||
		strings.Contains(msg, "additional properties") ||
		strings.Contains(msg, "invalid parameter")
}

func decodeToolArgs(raw string) map[string]any {
	args := map[string]any{}
	if strings.TrimSpace(raw) != "" {
		_ = json.Unmarshal([]byte(raw), &args)
	}
	return args
}

func (e *Engine) callBotTurnLLM(
	ctx context.Context,
	bot Bot,
	useNativeTools bool,
	messages []ai.ToolMessage,
	specs []ai.ToolSpec,
	onDelta func(string),
) (ai.ToolTurnResult, string, string, error) {
	if e.testLLM != nil {
		out, prv, mdl, err := e.testLLM(ctx, bot, toolMessagesToPlain(messages), onDelta)
		return ai.ToolTurnResult{Content: out}, prv, mdl, err
	}
	cfg, err := e.resolveBotAIConfig(ctx, bot)
	if err != nil {
		return ai.ToolTurnResult{}, "", "", err
	}
	client := ai.NewClient(cfg)
	if useNativeTools && !cfg.IsCLI() && len(specs) > 0 {
		res, callErr := client.StreamWithTools(ctx, messages, specs, 0.35, 180*time.Second, onDelta)
		if callErr != nil && isTransientToolCallTextError(callErr) && res.Content == "" {
			retryMsgs := append(append([]ai.ToolMessage(nil), messages...), ai.ToolMessage{
				Role:    "user",
				Content: "请勿在正文里输出 XML 或半截文本工具调用，请直接通过已声明的函数工具（function tool_calls）发起调用，或直接回复自然语言正文。",
			})
			res, callErr = client.StreamWithTools(ctx, retryMsgs, specs, 0.35, 180*time.Second, onDelta)
		}
		if callErr != nil && isToolsUnsupportedError(callErr) {
			out, fallbackErr := client.StreamWithTimeout(ctx, toolMessagesToPlain(messages), 0.35, onDelta, 180*time.Second)
			return ai.ToolTurnResult{Content: out}, cfg.ProviderName(), cfg.ModelName(), fallbackErr
		}
		return res, cfg.ProviderName(), cfg.ModelName(), callErr
	}

	plain := toolMessagesToPlain(messages)
	out, callErr := client.StreamWithTimeout(ctx, plain, 0.35, onDelta, 180*time.Second)
	if callErr != nil && isTransientToolCallTextError(callErr) && out == "" {
		retryPlain := append(append([]ai.Message(nil), plain...), ai.Message{
			Role:    "user",
			Content: "请勿使用 <tool_call> 等 XML 标签，如需调用工具请仅输出单行完整 JSON {\"tool\":\"...\",\"args\":{...}}，否则直接用自然语言回答。",
		})
		out, callErr = client.StreamWithTimeout(ctx, retryPlain, 0.35, onDelta, 180*time.Second)
	}
	return ai.ToolTurnResult{Content: out}, cfg.ProviderName(), cfg.ModelName(), callErr
}

func (e *Engine) buildMemoryTail(ctx context.Context, chatKind ChatKind, bot Bot, room *Group) string {
	var parts []string
	if mems, err := e.store.ListMemories(ctx, "team", ""); err == nil {
		var lines []string
		for _, m := range mems {
			if m.Enabled {
				lines = append(lines, "- "+m.Content)
			}
		}
		if len(lines) > 0 {
			parts = append(parts, "### Team Shared Memory\n"+strings.Join(lines, "\n"))
		}
	}
	// 上下文严格隔离：群聊/工单轨只读团队与群记忆；1v1 私聊轨只读团队与 Bot 个人记忆，绝不混入群正文，
	// 仅在私聊附一行只读后台活跃工单状态摘要以便用户随口追问进度。
	if (chatKind == ChatKindGroup || chatKind == ChatKindWork) && room != nil {
		if mems, err := e.store.ListMemories(ctx, "group", room.ID); err == nil {
			var lines []string
			for _, m := range mems {
				if m.Enabled {
					lines = append(lines, "- "+m.Content)
				}
			}
			if len(lines) > 0 {
				parts = append(parts, "### Group Memory\n"+strings.Join(lines, "\n"))
			}
		}
	}
	if chatKind == ChatKindBot || chatKind == ChatKindSide {
		if mems, err := e.store.ListMemories(ctx, "bot", bot.ID); err == nil {
			var lines []string
			for _, m := range mems {
				if m.Enabled {
					lines = append(lines, "- "+m.Content)
				}
			}
			if len(lines) > 0 {
				parts = append(parts, "### Your Memory\n"+strings.Join(lines, "\n"))
			}
		}
		if works, err := e.coord.ListWorks(ctx); err == nil {
			var activeLines []string
			for _, w := range works {
				if w.BotID == bot.ID && w.RoomID != "" && (room == nil || w.RoomID == room.ID) && (w.Status == "working" || w.Status == "queued" || w.Status == "paused") {
					goalSnippet := firstLineClip(w.Goal, 80)
					activeLines = append(activeLines, fmt.Sprintf("- #%s [%s]: %s", w.WorkRef, w.Status, goalSnippet))
				}
			}
			if len(activeLines) > 0 {
				parts = append(parts, "### Background Active Works (Read-Only Status)\n"+strings.Join(activeLines, "\n"))
			}
		}
	}
	if notes, err := e.coord.ConsumeUnreadInbox(ctx, bot.ID); err == nil && len(notes) > 0 {
		parts = append(parts, "### Unread Private Notes (from teammates, FYI)\n"+strings.Join(notes, "\n"))
	}
	if bot.PresenceStatus == "focus" {
		parts = append(parts, "### Focus Mode Active\n当前已启用 Focus 深度专注模式（ReasoningEffort=high）。请给出经过严谨核查、条理分明的深度回答，不要敷衍跳过细节。")
	}
	roots := botWorkspaceRoots(e, bot, room)
	if len(roots) > 0 {
		parts = append(parts, fmt.Sprintf("### Active Workspace\nPrimary workspace root: %s (permission: %s)\nAll list_files/read_file/write_file/patch_file/mkdir/rename_file/delete_file calls operate inside this workspace.", roots[0], permissionPresetPromptSummary(bot.PermissionPreset)))
	}
	if len(parts) == 0 {
		return ""
	}
	return "\n\n" + strings.Join(parts, "\n\n")
}

func approxTokens(s string) int {
	n := len([]rune(s))
	if n == 0 {
		return 0
	}
	return max(1, (n*2)/3)
}

func (e *Engine) runBotTurn(ctx context.Context, chatKind ChatKind, chatID, partID string, bot Bot, room *Group, work *Work, userInput string) (string, error) {
	if partID == "" {
		if chatKind == ChatKindWork {
			partID = "main"
		} else {
			partID = "part_1"
		}
	}
	sessionKey := BuildSessionKey(chatKind, chatID, partID)
	workID := ""
	if work != nil {
		workID = work.WorkID
	}
	roomID := ""
	if room != nil {
		roomID = room.ID
	}

	turnCtx, cancel := context.WithCancel(ctx)
	initAct := BotRuntimeActivity{
		BotID:      bot.ID,
		ChatKind:   string(chatKind),
		ChatID:     chatID,
		PartID:     partID,
		SessionKey: sessionKey,
		State:      "work",
		Doing:      "思考中",
		Since:      nowISO(),
		RoomID:     roomID,
		WorkID:     workID,
	}
	runID, _ := e.runs.Register(bot.ID, chatKind, chatID, partID, workID, cancel, initAct)
	initAct.RunID = runID
	e.publishActivity(initAct)
	defer func() {
		cancel()
		if idleAct, ok := e.runs.Finish(runID); ok {
			e.publishActivity(idleAct)
		}
	}()

	// Runner（算力管家）强制零 Token：严禁调用大模型，直接执行真实本地命令并回传指标表格与结果图。
	if canonicalResearchRole(bot) == "runner" {
		return e.runZeroTokenRunnerTurn(turnCtx, chatKind, chatID, partID, runID, bot, room, work, userInput)
	}

	started := time.Now()

	installedSkills := e.ListInstalledSkills(turnCtx)
	botSkills := SkillsForBot(bot, installedSkills)
	useNativeTools := false
	var toolSpecs []ai.ToolSpec
	if e.testLLM == nil {
		if cfg, cfgErr := e.resolveBotAIConfig(turnCtx, bot); cfgErr == nil && !cfg.IsCLI() {
			useNativeTools = true
			toolSpecs = ResearchBotToolSpecs(bot, room)
		}
	}
	var sysPrompt string
	if useNativeTools {
		sysPrompt = BuildNativeSystemPromptWithSkills(bot, room, botSkills)
	} else {
		sysPrompt = BuildSystemPromptWithSkills(bot, room, botSkills)
	}
	memTail := e.buildMemoryTail(turnCtx, chatKind, bot, room)

	// Build conversation history inside the current part (prefix stays clean).
	historyRows, _ := e.store.ListMessages(turnCtx, chatKind, chatID, partID, 24)
	toolMsgs := []ai.ToolMessage{
		{Role: "system", Content: sysPrompt},
	}
	for _, h := range historyRows {
		if h.SenderKind == "system" || strings.TrimSpace(h.Content) == "" {
			continue
		}
		if h.SenderKind == "user" {
			toolMsgs = append(toolMsgs, ai.ToolMessage{Role: "user", Content: h.Content})
		} else {
			prefix := ""
			if chatKind == ChatKindGroup && h.SenderName != "" && h.SenderID != bot.ID {
				prefix = "[" + h.SenderName + "] "
			}
			role := "assistant"
			if chatKind == ChatKindGroup && h.SenderID != bot.ID {
				role = "user"
			}
			toolMsgs = append(toolMsgs, ai.ToolMessage{Role: role, Content: prefix + h.Content})
		}
	}
	turnPrompt := strings.TrimSpace(userInput)
	if memTail != "" {
		turnPrompt = turnPrompt + "\n" + memTail
	}
	var turnImages []ai.ImageInput
	for i := len(historyRows) - 1; i >= 0; i-- {
		if historyRows[i].SenderKind == "user" {
			turnImages = loadAttachmentImages(historyRows[i].Attachments)
			break
		}
	}
	toolMsgs = append(toolMsgs, ai.ToolMessage{Role: "user", Content: turnPrompt, Images: turnImages})

	// Create streaming placeholder message in DB + announce via SSE.
	msg := Message{
		ID:         newID("msg"),
		ChatKind:   chatKind,
		ChatID:     chatID,
		PartID:     partID,
		SenderKind: "bot",
		SenderID:   bot.ID,
		SenderName: bot.Name,
		WorkID: func() string {
			if work != nil {
				return work.WorkID
			}
			return ""
		}(),
		Content:   "",
		Status:    "streaming",
		CreatedAt: nowISO(),
	}
	if err := e.store.InsertMessage(turnCtx, &msg); err != nil {
		return "", err
	}
	e.bus.Publish(SSEEvent{
		Type:       "message",
		ChatKind:   string(chatKind),
		ChatID:     chatID,
		PartID:     partID,
		SessionKey: sessionKey,
		RunID:      runID,
		BotID:      bot.ID,
		MessageID:  msg.ID,
		Payload:    msg,
	})

	var totalInTok, totalCacheTok, totalOutTok int
	var lastProvider, lastModel string
	var thinkingLines []string
	var finalReply string

	settleStoppedTurn := func(content string) {
		msg.Widgets = e.FinalizeExecutionPlanOnTurnEnd(context.Background(), roomID, msg.Widgets, true)
		msg.Content = content
		msg.Thinking = strings.Join(thinkingLines, "\n")
		msg.Status = "stopped"
		msg.DurationMs = time.Since(started).Milliseconds()
		_ = e.store.UpdateMessage(context.Background(), &msg)
		e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(chatKind), ChatID: chatID, PartID: partID, SessionKey: sessionKey, RunID: runID, BotID: bot.ID, MessageID: msg.ID, Payload: msg})
		if chatKind != ChatKindGroup && room != nil && work != nil {
			e.SyncGroupLiveMirrorMessage(context.Background(), room, bot, work.WorkID, msg.Widgets, "", nil, "stopped")
		}
	}

	maxTurnSteps := maxAgentLoopStepsForBot(bot, room)
	maxExtLitCalls := maxExternalLiteratureCallsForTurn(bot, room)
	extLitCalls := 0

	for step := 0; step < maxTurnSteps; step++ {
		if turnCtx.Err() != nil {
			stoppedContent := finalReply
			if stoppedContent == "" {
				stoppedContent = "*(已中断)*"
			}
			settleStoppedTurn(stoppedContent)
			return finalReply, turnCtx.Err()
		}

		// Estimate static cached system prefix tokens vs dynamic tail.
		totalInTok += approxTokens(turnPrompt) + 120
		totalCacheTok += approxTokens(sysPrompt)

		var streamBuf strings.Builder
		var pendingDelta strings.Builder
		lastFlush := time.Now()
		flushDelta := func(force bool) {
			if pendingDelta.Len() == 0 {
				return
			}
			if !force && time.Since(lastFlush) < 55*time.Millisecond {
				return
			}
			chunk := pendingDelta.String()
			pendingDelta.Reset()
			lastFlush = time.Now()
			e.bus.Publish(SSEEvent{
				Type:       "stream_delta",
				ChatKind:   string(chatKind),
				ChatID:     chatID,
				PartID:     partID,
				SessionKey: sessionKey,
				RunID:      runID,
				BotID:      bot.ID,
				MessageID:  msg.ID,
				Payload: map[string]any{
					"delta":      chunk,
					"messageId":  msg.ID,
					"sessionKey": sessionKey,
					"chatKind":   string(chatKind),
					"chatId":     chatID,
					"partId":     partID,
					"runId":      runID,
					"botId":      bot.ID,
				},
			})
		}
		suppressStream := false
		res, prv, mdl, err := e.callBotTurnLLM(turnCtx, bot, useNativeTools, toolMsgs, toolSpecs, func(delta string) {
			streamBuf.WriteString(delta)
			cur := strings.TrimSpace(streamBuf.String())
			// Suppress raw tool-JSON/XML streaming until we know it's natural prose
			if strings.HasPrefix(cur, "{") || strings.HasPrefix(cur, "```json\n{") || strings.HasPrefix(cur, "<tool_call>") {
				suppressStream = true
				pendingDelta.Reset()
				return
			}
			if !suppressStream {
				pendingDelta.WriteString(delta)
				flushDelta(false)
			}
		})
		flushDelta(true)
		lastProvider, lastModel = prv, mdl
		if err != nil {
			if turnCtx.Err() != nil || strings.Contains(strings.ToLower(err.Error()), "context canceled") {
				partial := ""
				if !suppressStream {
					partial = strings.TrimSpace(streamBuf.String())
				}
				var stoppedContent string
				if partial != "" {
					stoppedContent = partial + "\n\n*(已中断)*"
				} else if finalReply != "" {
					stoppedContent = finalReply + "\n\n*(已中断)*"
				} else {
					stoppedContent = "*(已中断)*"
				}
				settleStoppedTurn(stoppedContent)
				return partial, turnCtx.Err()
			}
			msg.Status = "error"
			msg.Content = "调用模型失败：" + err.Error()
			msg.DurationMs = time.Since(started).Milliseconds()
			_ = e.store.UpdateMessage(context.Background(), &msg)
			e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(chatKind), ChatID: chatID, PartID: partID, SessionKey: sessionKey, RunID: runID, BotID: bot.ID, MessageID: msg.ID, Payload: msg})
			return "", err
		}
		rawOut := res.Content
		totalOutTok += approxTokens(rawOut)
		for _, tc := range res.ToolCalls {
			totalOutTok += approxTokens(tc.Name + tc.Arguments)
		}

		runSingleTool := func(toolName string, args map[string]any) (string, bool, bool, error) {
			if isExternalLiteratureTool(toolName) && maxExtLitCalls > 0 {
				if extLitCalls >= maxExtLitCalls {
					quotaNotice := fmt.Sprintf("【文献检索配额已满（%d/%d）】本轮外部文献检索已达高效上限，严禁继续拉取外部文献补缺口！请立即基于已获取的结果与本地 survey/ 笔记直接完成落盘总结。", extLitCalls, maxExtLitCalls)
					return quotaNotice, false, false, nil
				}
				extLitCalls++
			}
			if work != nil {
				stageKey := ""
				if room != nil {
					stageKey = room.PipelineStage
				}
				progressKey := stageKey + "|" + toolName + ":" + marshalJSON(args, "{}")
				stagnated, _ := e.coord.RecordProgress(turnCtx, work.WorkID, progressKey)
				if stagnated {
					msg.Status = "done"
					msg.Content = "检测到连续重复无进展操作，任务已暂停，等待你的确认后再继续。"
					msg.DurationMs = time.Since(started).Milliseconds()
					_ = e.store.UpdateMessage(turnCtx, &msg)
					e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(chatKind), ChatID: chatID, PartID: partID, SessionKey: sessionKey, RunID: runID, BotID: bot.ID, MessageID: msg.ID, Payload: msg})
					e.publishRoster(turnCtx)
					return msg.Content, false, true, nil
				}
			}

			label := toolHumanLabel(toolName, args)
			if updatedAct, ok := e.runs.UpdateActivity(runID, BotRuntimeActivity{State: "work", Doing: label, Since: nowISO(), RoomID: roomID, WorkID: workID}); ok {
				e.publishActivity(updatedAct)
			}
			thinkingLines = append(thinkingLines, "调用工具："+label)
			tcTrace := ToolCallTrace{
				ID:     newID("tc"),
				Tool:   toolName,
				Label:  label,
				Args:   marshalJSON(args, "{}"),
				Status: "running",
			}
			msg.ToolCalls = append(msg.ToolCalls, tcTrace)
			msg.Thinking = strings.Join(thinkingLines, "\n")
			_ = e.store.UpdateMessage(turnCtx, &msg)
			e.bus.Publish(SSEEvent{Type: "tool_call", ChatKind: string(chatKind), ChatID: chatID, PartID: partID, SessionKey: sessionKey, RunID: runID, BotID: bot.ID, MessageID: msg.ID, Payload: msg})

			t0 := time.Now()
			if aprCat := requiredApprovalCategory(bot.PermissionPreset, toolName); aprCat != "" && !e.hasSessionApprovalGrant(sessionKey, aprCat) {
				// Enforce 7-Bot role isolation before troubling the user with an approval prompt.
				if roleErr := assertResearchToolAllowed(&bot, room, toolName, args); roleErr != nil {
					idx := len(msg.ToolCalls) - 1
					msg.ToolCalls[idx].ElapsedMs = time.Since(t0).Milliseconds()
					msg.ToolCalls[idx].Status = "error"
					msg.ToolCalls[idx].Summary = roleErr.Error()
					_ = e.store.UpdateMessage(context.Background(), &msg)
					e.bus.Publish(SSEEvent{Type: "tool_call", ChatKind: string(chatKind), ChatID: chatID, PartID: partID, SessionKey: sessionKey, RunID: runID, BotID: bot.ID, MessageID: msg.ID, Payload: msg})
					return "TOOL ERROR: " + roleErr.Error(), false, false, roleErr
				}
				idx := len(msg.ToolCalls) - 1
				msg.ToolCalls[idx].Summary = "等待用户批准…"
				decision, aprErr := e.awaitToolApproval(turnCtx, chatKind, chatID, partID, sessionKey, runID, roomID, workID, &msg, bot, toolName, aprCat, label, args)
				if aprErr != nil {
					msg.ToolCalls[idx].ElapsedMs = time.Since(t0).Milliseconds()
					msg.ToolCalls[idx].Status = "error"
					msg.ToolCalls[idx].Summary = "已中断等待审批"
					_ = e.store.UpdateMessage(context.Background(), &msg)
					return "", false, false, aprErr
				}
				if decision == "reject" {
					rejErr := fmt.Errorf("用户拒绝了操作审批（%s），未执行该操作", label)
					msg.ToolCalls[idx].ElapsedMs = time.Since(t0).Milliseconds()
					msg.ToolCalls[idx].Status = "error"
					msg.ToolCalls[idx].Summary = rejErr.Error()
					_ = e.store.UpdateMessage(context.Background(), &msg)
					e.bus.Publish(SSEEvent{Type: "tool_call", ChatKind: string(chatKind), ChatID: chatID, PartID: partID, SessionKey: sessionKey, RunID: runID, BotID: bot.ID, MessageID: msg.ID, Payload: msg})
					return "TOOL ERROR: " + rejErr.Error() + "。请尊重用户决定，停止该操作或说明替代方案。", false, false, rejErr
				}
				t0 = time.Now()
			}
			toolOut, widgets, stopTurn, toolErr := e.executeTool(turnCtx, &bot, room, work, toolName, args)
			idx := len(msg.ToolCalls) - 1
			msg.ToolCalls[idx].ElapsedMs = time.Since(t0).Milliseconds()
			if toolErr != nil {
				msg.ToolCalls[idx].Status = "error"
				msg.ToolCalls[idx].Summary = toolErr.Error()
				toolOut = "TOOL ERROR: " + toolErr.Error()
			} else {
				msg.ToolCalls[idx].Status = "ok"
				msg.ToolCalls[idx].Summary = firstLineClip(toolOut, 140)
				msg.ToolCalls[idx].Detail = toolOut
			}
			if len(widgets) > 0 {
				msg.Widgets = UpsertMessageWidgets(msg.Widgets, widgets)
			}
			_ = e.store.UpdateMessage(context.Background(), &msg)
			e.bus.Publish(SSEEvent{Type: "tool_call", ChatKind: string(chatKind), ChatID: chatID, PartID: partID, SessionKey: sessionKey, RunID: runID, BotID: bot.ID, MessageID: msg.ID, Payload: msg})
			if chatKind != ChatKindGroup && room != nil && work != nil && len(widgets) > 0 {
				e.SyncGroupLiveMirrorMessage(context.Background(), room, bot, work.WorkID, msg.Widgets, "", nil, "streaming")
			}
			return toolOut, stopTurn, false, toolErr
		}

		if len(res.ToolCalls) > 0 {
			toolMsgs = append(toolMsgs, ai.ToolMessage{
				Role:      "assistant",
				Content:   rawOut,
				ToolCalls: res.ToolCalls,
			})
			stopLoop := false
			for _, tc := range res.ToolCalls {
				if turnCtx.Err() != nil {
					break
				}
				args := decodeToolArgs(tc.Arguments)
				toolOut, stopTurn, stagnated, toolErr := runSingleTool(tc.Name, args)
				if turnCtx.Err() != nil {
					break
				}
				if stagnated {
					return toolOut, nil
				}
				toolMsgs = append(toolMsgs, ai.ToolMessage{
					Role:       "tool",
					ToolCallID: tc.ID,
					ToolName:   tc.Name,
					Content:    toolOut,
					IsError:    toolErr != nil,
				})
				if stopTurn {
					finalReply = toolOut
					stopLoop = true
					break
				}
			}
			if turnCtx.Err() != nil {
				stoppedContent := "*(已中断)*"
				if finalReply != "" {
					stoppedContent = finalReply + "\n\n*(已中断)*"
				}
				settleStoppedTurn(stoppedContent)
				return finalReply, turnCtx.Err()
			}
			if stopLoop {
				break
			}
			continue
		}

		if toolName, args, isTool := parseToolJSON(rawOut); isTool {
			toolOut, stopTurn, stagnated, _ := runSingleTool(toolName, args)
			if turnCtx.Err() != nil {
				settleStoppedTurn("*(已中断)*")
				return "", turnCtx.Err()
			}
			if stagnated {
				return toolOut, nil
			}
			if stopTurn {
				finalReply = toolOut
				break
			}
			toolMsgs = append(toolMsgs,
				ai.ToolMessage{Role: "assistant", Content: rawOut},
				ai.ToolMessage{Role: "user", Content: fmt.Sprintf("[Tool %s Result]\n%s", toolName, toolOut)},
			)
			continue
		}

		finalReply = strings.TrimSpace(rawOut)
		break
	}

	if turnCtx.Err() != nil {
		stoppedContent := "*(已中断)*"
		if finalReply != "" {
			stoppedContent = finalReply + "\n\n*(已中断)*"
		}
		settleStoppedTurn(stoppedContent)
		return finalReply, turnCtx.Err()
	}

	if finalReply == "" && len(msg.ToolCalls) > 0 {
		// Step budget reached right after tool calls: force one final tool-free wrap-up turn
		// so the bot summarizes its completed deliverables and hands off with @Name instead of stopping silently.
		wrapPrompt := "刚刚的工具操作都跑完了。别再调工具了，直接用三四句大白话跟大家说一下你刚做完啥、文件放哪了、关键结论是什么，顺手交代下一位搭档（或 @Chief）接着干。"
		wrapMsgs := append(append([]ai.ToolMessage(nil), toolMsgs...), ai.ToolMessage{
			Role:    "user",
			Content: wrapPrompt,
		})
		if wrapRes, prv, mdl, wrapErr := e.callBotTurnLLM(turnCtx, bot, false, wrapMsgs, nil, func(delta string) {
			e.bus.Publish(SSEEvent{
				Type:       "stream_delta",
				ChatKind:   string(chatKind),
				ChatID:     chatID,
				PartID:     partID,
				SessionKey: sessionKey,
				RunID:      runID,
				BotID:      bot.ID,
				MessageID:  msg.ID,
				Payload: map[string]any{
					"delta":      delta,
					"messageId":  msg.ID,
					"sessionKey": sessionKey,
					"chatKind":   string(chatKind),
					"chatId":     chatID,
					"partId":     partID,
					"runId":      runID,
					"botId":      bot.ID,
				},
			})
		}); wrapErr == nil && strings.TrimSpace(wrapRes.Content) != "" {
			lastProvider, lastModel = prv, mdl
			finalReply = strings.TrimSpace(wrapRes.Content)
			totalOutTok += approxTokens(finalReply)
		} else {
			var doneItems []string
			for _, tc := range msg.ToolCalls {
				if tc.Label != "" {
					doneItems = append(doneItems, tc.Label)
				}
			}
			if len(doneItems) > 0 {
				finalReply = fmt.Sprintf("我这边把 %s 都处理好了，@Chief 可以接着往下推了。", strings.Join(doneItems, "、"))
			} else {
				finalReply = "我这边这一步搞定了，@Chief 可以接着往下推了。"
			}
		}
	}
	msg.Widgets = e.FinalizeExecutionPlanOnTurnEnd(context.Background(), roomID, msg.Widgets, false)
	msg.Content = finalReply
	msg.Thinking = strings.Join(thinkingLines, "\n")
	msg.Status = "done"
	msg.DurationMs = time.Since(started).Milliseconds()
	msg.Usage = &MessageUsage{
		Provider:        lastProvider,
		Model:           lastModel,
		InputTokens:     totalInTok,
		CacheReadTokens: totalCacheTok,
		OutputTokens:    totalOutTok,
	}
	_ = e.store.UpdateMessage(context.Background(), &msg)
	_ = e.store.RecordUsage(context.Background(), bot.ID, roomID, lastProvider, lastModel, totalInTok, totalCacheTok, totalOutTok, 1)
	e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(chatKind), ChatID: chatID, PartID: partID, SessionKey: sessionKey, RunID: runID, BotID: bot.ID, MessageID: msg.ID, Payload: msg})
	e.bus.Publish(SSEEvent{Type: "usage", BotID: bot.ID, SessionKey: sessionKey, RunID: runID, Payload: msg.Usage})
	return finalReply, nil
}

func firstLineClip(s string, maxLen int) string {
	s = strings.TrimSpace(s)
	if nl := strings.IndexByte(s, '\n'); nl >= 0 {
		s = s[:nl]
	}
	runes := []rune(s)
	if len(runes) > maxLen {
		return string(runes[:maxLen]) + "…"
	}
	return s
}
