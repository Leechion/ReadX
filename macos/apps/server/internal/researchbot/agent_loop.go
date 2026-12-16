package researchbot

import (
	"context"
	"fmt"
	"strings"
	"time"

	"cbctv2/server/internal/ai"
)

const maxAgentLoopSteps = 8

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
				baseURL = "http://127.0.0.1:11434/v1"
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
				if w.BotID == bot.ID && w.RoomID != "" && (w.Status == "working" || w.Status == "queued" || w.Status == "paused") {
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
		parts = append(parts, fmt.Sprintf("### Active Workspace\nPrimary workspace root: %s (permission: %s)\nAll list_files/read_file/write_file/patch_file/mkdir/rename_file/delete_file calls operate inside this workspace.", roots[0], bot.PermissionPreset))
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
	sysPrompt := BuildSystemPromptWithSkills(bot, room, botSkills)
	memTail := e.buildMemoryTail(turnCtx, chatKind, bot, room)

	// Build conversation history inside the current part (prefix stays clean).
	historyRows, _ := e.store.ListMessages(turnCtx, chatKind, chatID, partID, 24)
	llmMsgs := []ai.Message{
		{Role: "system", Content: sysPrompt},
	}
	for _, h := range historyRows {
		if h.SenderKind == "system" || strings.TrimSpace(h.Content) == "" {
			continue
		}
		if h.SenderKind == "user" {
			llmMsgs = append(llmMsgs, ai.Message{Role: "user", Content: h.Content})
		} else {
			prefix := ""
			if chatKind == ChatKindGroup && h.SenderName != "" && h.SenderID != bot.ID {
				prefix = "[" + h.SenderName + "] "
			}
			role := "assistant"
			if chatKind == ChatKindGroup && h.SenderID != bot.ID {
				role = "user"
			}
			llmMsgs = append(llmMsgs, ai.Message{Role: role, Content: prefix + h.Content})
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
	llmMsgs = append(llmMsgs, ai.Message{Role: "user", Content: turnPrompt, Images: turnImages})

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

	for step := 0; step < maxAgentLoopSteps; step++ {
		if turnCtx.Err() != nil {
			msg.Status = "stopped"
			msg.Content = finalReply
			msg.DurationMs = time.Since(started).Milliseconds()
			_ = e.store.UpdateMessage(context.Background(), &msg)
			e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(chatKind), ChatID: chatID, PartID: partID, SessionKey: sessionKey, RunID: runID, BotID: bot.ID, MessageID: msg.ID, Payload: msg})
			return finalReply, turnCtx.Err()
		}

		// Estimate static cached system prefix tokens vs dynamic tail.
		totalInTok += approxTokens(turnPrompt) + 120
		totalCacheTok += approxTokens(sysPrompt)

		var streamBuf strings.Builder
		suppressStream := false
		rawOut, prv, mdl, err := e.callBotLLM(turnCtx, bot, llmMsgs, func(delta string) {
			streamBuf.WriteString(delta)
			cur := strings.TrimSpace(streamBuf.String())
			// Suppress raw tool-JSON streaming until we know it's natural prose
			if strings.HasPrefix(cur, "{") || strings.HasPrefix(cur, "```json\n{") {
				suppressStream = true
				return
			}
			if !suppressStream {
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
			}
		})
		lastProvider, lastModel = prv, mdl
		if err != nil {
			msg.Status = "error"
			msg.Content = "调用模型失败：" + err.Error()
			msg.DurationMs = time.Since(started).Milliseconds()
			_ = e.store.UpdateMessage(context.Background(), &msg)
			e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(chatKind), ChatID: chatID, PartID: partID, SessionKey: sessionKey, RunID: runID, BotID: bot.ID, MessageID: msg.ID, Payload: msg})
			return "", err
		}
		totalOutTok += approxTokens(rawOut)

		if toolName, args, isTool := parseToolJSON(rawOut); isTool {
			if work != nil {
				stageKey := ""
				if room != nil {
					stageKey = room.PipelineStage
				}
				progressKey := stageKey + "|" + asString(args, "branch") + "|" + toolName + ":" + asString(args, "path") + asString(args, "to") + asString(args, "stage")
				stagnated, _ := e.coord.RecordProgress(turnCtx, work.WorkID, progressKey)
				if stagnated {
					msg.Status = "done"
					msg.Content = "检测到连续重复无进展操作，任务已暂停，等待你的确认后再继续。"
					msg.DurationMs = time.Since(started).Milliseconds()
					_ = e.store.UpdateMessage(turnCtx, &msg)
					e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(chatKind), ChatID: chatID, PartID: partID, SessionKey: sessionKey, RunID: runID, BotID: bot.ID, MessageID: msg.ID, Payload: msg})
					e.publishRoster(turnCtx)
					return msg.Content, nil
				}
			}

			label := toolHumanLabel(toolName, args)
			if updatedAct, ok := e.runs.UpdateActivity(runID, BotRuntimeActivity{State: "work", Doing: label, Since: nowISO(), RoomID: roomID, WorkID: workID}); ok {
				e.publishActivity(updatedAct)
			}
			thinkingLines = append(thinkingLines, "调用工具："+label)
			tc := ToolCallTrace{
				ID:     newID("tc"),
				Tool:   toolName,
				Label:  label,
				Args:   marshalJSON(args, "{}"),
				Status: "running",
			}
			msg.ToolCalls = append(msg.ToolCalls, tc)
			msg.Thinking = strings.Join(thinkingLines, "\n")
			_ = e.store.UpdateMessage(turnCtx, &msg)
			e.bus.Publish(SSEEvent{Type: "tool_call", ChatKind: string(chatKind), ChatID: chatID, PartID: partID, SessionKey: sessionKey, RunID: runID, BotID: bot.ID, MessageID: msg.ID, Payload: msg})

			t0 := time.Now()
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
				msg.Widgets = append(msg.Widgets, widgets...)
			}
			_ = e.store.UpdateMessage(turnCtx, &msg)
			e.bus.Publish(SSEEvent{Type: "tool_call", ChatKind: string(chatKind), ChatID: chatID, PartID: partID, SessionKey: sessionKey, RunID: runID, BotID: bot.ID, MessageID: msg.ID, Payload: msg})

			if stopTurn {
				finalReply = toolOut
				break
			}
			llmMsgs = append(llmMsgs,
				ai.Message{Role: "assistant", Content: rawOut},
				ai.Message{Role: "user", Content: fmt.Sprintf("[Tool %s Result]\n%s", toolName, toolOut)},
			)
			continue
		}

		finalReply = strings.TrimSpace(rawOut)
		break
	}

	if finalReply == "" && len(msg.ToolCalls) > 0 {
		finalReply = "已完成操作。"
	}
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
	_ = e.store.UpdateMessage(turnCtx, &msg)
	_ = e.store.RecordUsage(turnCtx, bot.ID, roomID, lastProvider, lastModel, totalInTok, totalCacheTok, totalOutTok, 1)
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
