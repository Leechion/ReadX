package httpapi

import (
	"bytes"
	"context"
	"crypto/sha1"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"

	"cbctv2/server/internal/ai"
	"cbctv2/server/internal/autoresearch"
	"cbctv2/server/internal/researchbot"
	"cbctv2/server/internal/latex"
	"cbctv2/server/internal/legacy"
)

func (s *Server) researchbotEngine() *researchbot.Engine {
	s.researchbotOnce.Do(func() {
		hooks := researchbot.ExternalHooks{
			ResolveDefaultAI: func() (string, string, string, string, string, bool) {
				cfg, err := s.aiConfig()
				if err != nil || !cfg.Ready() {
					return "", "", "", "", "", false
				}
				return cfg.ProviderName(), cfg.BaseURL, cfg.ModelName(), cfg.APIKey, cfg.ReasoningEffort, true
			},
			ListReadXProviders: func(ctx context.Context) []researchbot.ProviderRecord {
				return s.listReadXSyncedProviders(ctx)
			},
			ResolveAIClient: func(kind, baseURL, model, apiKey, effort string) (ai.Config, error) {
				baseCfg, _ := ai.LoadConfig(legacy.NewPaths(s.cfg.DataRoot).ConfigFile())
				return baseCfg.WithChannel(kind, baseURL, model, apiKey, effort), nil
			},
			SearchPapers: func(ctx context.Context, query string, limit int) []map[string]any {
				cards := s.searchLabPapers(ctx, query, "", limit)
				out := make([]map[string]any, 0, len(cards))
				for _, c := range cards {
					out = append(out, map[string]any{
						"key":     c.ID,
						"title":   c.Title,
						"authors": c.Authors,
						"year":    c.Year,
						"venue":   c.Venue,
						"doi":     c.DOI,
						"url":     c.URL,
						"summary": c.Summary,
						"method":  c.Method,
						"source":  c.Source,
					})
				}
				return out
			},
			ReadPaper: func(ctx context.Context, key string, page int, query string) (string, error) {
				var docID, title, authors, venue, doi, rawJSON string
				var year sql.NullInt64
				err := s.handle.QueryRowContext(ctx, `SELECT id, title, authors, year, venue, doi, raw_json FROM documents WHERE key = ? OR id = ? LIMIT 1`, key, key).
					Scan(&docID, &title, &authors, &year, &venue, &doi, &rawJSON)
				if err != nil {
					return "", fmt.Errorf("未找到论文: %s", key)
				}
				var sb strings.Builder
				sb.WriteString(fmt.Sprintf("Title: %s\nAuthors: %s\n", title, authors))
				if year.Valid && year.Int64 > 0 {
					sb.WriteString(fmt.Sprintf("Year: %d\n", year.Int64))
				}
				if venue != "" {
					sb.WriteString("Venue: " + venue + "\n")
				}
				if doi != "" {
					sb.WriteString("DOI: " + doi + "\n")
				}
				var rawMeta map[string]any
				if json.Unmarshal([]byte(rawJSON), &rawMeta) == nil {
					if abs, ok := rawMeta["abstract"].(string); ok && strings.TrimSpace(abs) != "" {
						sb.WriteString("Abstract: " + strings.TrimSpace(abs) + "\n")
					}
				}
				// Include the user's own highlights and notes from ReadX reader (valuable pain points & observations).
				if annRows, aErr := s.handle.QueryContext(ctx, `SELECT page, kind, quote, note, tags FROM annotations WHERE document_id = ? ORDER BY page ASC LIMIT 25`, docID); aErr == nil {
					defer annRows.Close()
					var annLines []string
					for annRows.Next() {
						var ap int
						var kind, quote, note, tags string
						if annRows.Scan(&ap, &kind, &quote, &note, &tags) == nil {
							q := strings.TrimSpace(quote)
							n := strings.TrimSpace(note)
							if q == "" && n == "" {
								continue
							}
							line := fmt.Sprintf("- [P.%d]", ap)
							if q != "" {
								if len([]rune(q)) > 260 {
									q = string([]rune(q)[:260]) + "…"
								}
								line += " 高亮：" + q
							}
							if n != "" {
								line += " | 批注：" + n
							}
							if t := strings.TrimSpace(tags); t != "" && t != "[]" {
								line += " (" + t + ")"
							}
							annLines = append(annLines, line)
						}
					}
					if len(annLines) > 0 {
						sb.WriteString("\n[User Highlights & Pain-Point Notes in ReadX]\n")
						sb.WriteString(strings.Join(annLines, "\n") + "\n")
					}
				}
				rows, qErr := s.handle.QueryContext(ctx, `SELECT page, text FROM document_pages WHERE document_id = ? ORDER BY page ASC`, docID)
				if qErr == nil {
					defer rows.Close()
					written := 0
					qLower := strings.ToLower(strings.TrimSpace(query))
					for rows.Next() {
						var p int
						var txt string
						if rows.Scan(&p, &txt) == nil {
							if page > 0 && p != page {
								continue
							}
							if qLower != "" && !strings.Contains(strings.ToLower(txt), qLower) {
								continue
							}
							if len(txt) > 1600 {
								txt = txt[:1600] + "..."
							}
							sb.WriteString(fmt.Sprintf("\n[Page %d]\n%s\n", p, txt))
							written++
							if written >= 6 {
								break
							}
						}
					}
				}
				return sb.String(), nil
			},
			SaveResearchIdea: func(ctx context.Context, input researchbot.ResearchIdeaSaveInput) (map[string]any, error) {
				status := strings.TrimSpace(input.Status)
				if _, ok := IdeaStatuses[status]; !ok {
					status = "Idea"
				}
				now := nowStamp()
				evidences := make([]IdeaEvidence, 0, len(input.Evidence))
				for idx, ev := range input.Evidence {
					origin := strings.TrimSpace(ev.Origin)
					if !EvidenceOrigins[origin] || origin == "论文原文" {
						origin = "研究建议"
					}
					excerpt := strings.TrimSpace(ev.Excerpt)
					if excerpt == "" {
						continue
					}
					evidences = append(evidences, IdeaEvidence{
						ID:         fmt.Sprintf("ev-%d-%d", time.Now().UnixNano(), idx),
						PaperKey:   strings.TrimSpace(ev.PaperKey),
						PaperTitle: strings.TrimSpace(ev.PaperTitle),
						Origin:     origin,
						Excerpt:    excerpt,
					})
				}
				idea := ResearchIdea{
					ID:          newIdeaID(),
					Question:    strings.TrimSpace(input.Question),
					Observation: strings.TrimSpace(input.Observation),
					Hypothesis:  strings.TrimSpace(input.Hypothesis),
					Method:      strings.TrimSpace(input.Method),
					Experiment:  strings.TrimSpace(input.Experiment),
					Status:      status,
					Evidence:    evidences,
					CreatedAt:   now,
					UpdatedAt:   now,
				}
				if err := s.mutateIdeas(ctx, func(ideas []ResearchIdea) ([]ResearchIdea, error) {
					return append(ideas, idea), nil
				}); err != nil {
					return nil, err
				}
				return map[string]any{
					"id":       idea.ID,
					"question": idea.Question,
					"status":   idea.Status,
				}, nil
			},
			ListResearchIdeas: func(ctx context.Context) ([]map[string]any, error) {
				ideas, err := s.loadIdeas(ctx)
				if err != nil {
					return nil, err
				}
				out := make([]map[string]any, 0, len(ideas))
				for _, item := range ideas {
					out = append(out, map[string]any{
						"id":          item.ID,
						"question":    item.Question,
						"observation": item.Observation,
						"hypothesis":  item.Hypothesis,
						"method":      item.Method,
						"experiment":  item.Experiment,
						"status":      item.Status,
					})
				}
				return out, nil
			},
		}
		eng, err := researchbot.NewEngine(s.handle, s.cfg.DataRoot, hooks)
		if err != nil {
			panic("init researchbot engine: " + err.Error())
		}
		eng.StartScheduler(context.Background())
		s.researchbot = eng
	})
	return s.researchbot
}

func (s *Server) handleResearchBotState(w http.ResponseWriter, r *http.Request) {
	snap, err := s.researchbotEngine().Snapshot(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleResearchBotEvents(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	afterSeq := int64(0)
	if raw := strings.TrimSpace(r.URL.Query().Get("after")); raw != "" {
		if v, err := strconv.ParseInt(raw, 10, 64); err == nil {
			afterSeq = v
		}
	} else if raw := strings.TrimSpace(r.Header.Get("Last-Event-ID")); raw != "" {
		if v, err := strconv.ParseInt(raw, 10, 64); err == nil {
			afterSeq = v
		}
	}
	clientBoot := strings.TrimSpace(r.URL.Query().Get("boot"))

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}

	ch, backlog, unsub := eng.Bus().Subscribe(afterSeq, clientBoot)
	defer unsub()

	sendFrame := func(ev researchbot.SSEEvent) {
		data, err := json.Marshal(ev)
		if err != nil {
			return
		}
		_, _ = fmt.Fprintf(w, "id: %d\nevent: %s\ndata: %s\n\n", ev.Seq, ev.Type, string(data))
		flusher.Flush()
	}

	for _, ev := range backlog {
		sendFrame(ev)
	}

	keepalive := time.NewTicker(20 * time.Second)
	defer keepalive.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-keepalive.C:
			_, _ = w.Write([]byte(": keepalive\n\n"))
			flusher.Flush()
		case ev, open := <-ch:
			if !open {
				return
			}
			sendFrame(ev)
		}
	}
}

func (s *Server) handleResearchBotBots(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	if r.Method == http.MethodGet {
		bots, err := eng.Store().ListBots(r.Context())
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"bots": bots})
		return
	}
	var body struct {
		Name             string   `json:"name"`
		Role             string   `json:"role"`
		Shape            string   `json:"shape"`
		Color            string   `json:"color"`
		AvatarImage      string   `json:"avatarImage"`
		IsMain           bool     `json:"isMain"`
		Engine           string   `json:"engine"`
		ModelRef         string   `json:"modelRef"`
		Effort           string   `json:"effort"`
		PresenceStatus   string   `json:"presenceStatus"`
		Instructions     string   `json:"instructions"`
		PermissionPreset string   `json:"permissionPreset"`
		WorkDir          string   `json:"workDir"`
		ExtraDirs        []string `json:"extraDirs"`
		PrivateMode      bool     `json:"privateMode"`
		SectionID        string   `json:"sectionId"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求体")
		return
	}
	if strings.TrimSpace(body.Name) == "" {
		writeError(w, http.StatusBadRequest, "Bot 名称不能为空")
		return
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	id := "bot_" + strconv.FormatInt(time.Now().UnixNano(), 36)
	permPreset := researchbot.NormalizePermissionPreset(body.PermissionPreset)
	if permPreset == "" {
		if prefs, err := eng.Store().GetPrefs(r.Context()); err == nil {
			permPreset = researchbot.NormalizePermissionPreset(prefs.DefaultPermission)
		}
	}
	bot := researchbot.Bot{
		ID:               id,
		Name:             strings.TrimSpace(body.Name),
		Role:             strings.TrimSpace(body.Role),
		Shape:            body.Shape,
		Color:            body.Color,
		AvatarImage:      body.AvatarImage,
		IsMain:           body.IsMain,
		Engine:           body.Engine,
		ModelRef:         body.ModelRef,
		Effort:           body.Effort,
		PresenceStatus:   researchbot.NormalizePresenceStatus(body.PresenceStatus),
		Instructions:     body.Instructions,
		PermissionPreset: permPreset,
		WorkDir:          body.WorkDir,
		ExtraDirs:        body.ExtraDirs,
		PrivateMode:      body.PrivateMode,
		SectionID:        body.SectionID,
		CurrentPartID:    "part_1",
		Parts:            []researchbot.ChatPart{{ID: "part_1", Title: "初始会话", CreatedAt: now}},
		CreatedAt:        now,
		UpdatedAt:        now,
	}
	if err := eng.Store().SaveBot(r.Context(), bot); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap, Timestamp: now})
	writeJSON(w, http.StatusCreated, map[string]any{"bot": bot})
}

func (s *Server) handleResearchBotBotItem(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	id := r.PathValue("id")
	bot, err := eng.Store().GetBot(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if bot == nil {
		writeError(w, http.StatusNotFound, "未找到该 Bot")
		return
	}
	if r.Method == http.MethodDelete {
		if err := eng.Store().DeleteBot(r.Context(), bot.ID); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		snap, _ := eng.Snapshot(r.Context())
		eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	var patch map[string]any
	if err := json.NewDecoder(r.Body).Decode(&patch); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求体")
		return
	}
	if v, ok := patch["name"].(string); ok && strings.TrimSpace(v) != "" {
		bot.Name = strings.TrimSpace(v)
	}
	if v, ok := patch["role"].(string); ok {
		bot.Role = strings.TrimSpace(v)
	}
	if v, ok := patch["shape"].(string); ok && v != "" {
		bot.Shape = v
	}
	if v, ok := patch["color"].(string); ok && v != "" {
		bot.Color = v
	}
	if v, ok := patch["avatarImage"].(string); ok {
		bot.AvatarImage = v
	}
	if v, ok := patch["isMain"].(bool); ok {
		bot.IsMain = v
	}
	if v, ok := patch["engine"].(string); ok {
		bot.Engine = v
	}
	if v, ok := patch["modelRef"].(string); ok {
		bot.ModelRef = v
	}
	if v, ok := patch["effort"].(string); ok && v != "" {
		bot.Effort = v
	}
	if v, ok := patch["instructions"].(string); ok {
		bot.Instructions = v
	}
	if v, ok := patch["permissionPreset"].(string); ok && v != "" {
		if norm := researchbot.NormalizePermissionPreset(v); norm != "" {
			bot.PermissionPreset = norm
		}
	}
	if v, ok := patch["workDir"].(string); ok {
		bot.WorkDir = v
	}
	if arr, ok := patch["extraDirs"].([]any); ok {
		var dirs []string
		for _, item := range arr {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				dirs = append(dirs, strings.TrimSpace(s))
			}
		}
		bot.ExtraDirs = dirs
	}
	if arr, ok := patch["skillIds"].([]any); ok {
		skillIDs := make([]string, 0, len(arr))
		for _, item := range arr {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				skillIDs = append(skillIDs, strings.TrimSpace(s))
			}
		}
		bot.SkillIDs = skillIDs
	}
	if v, ok := patch["privateMode"].(bool); ok {
		bot.PrivateMode = v
	}
	if v, ok := patch["sectionId"].(string); ok {
		bot.SectionID = v
	}
	if v, ok := patch["pinned"].(bool); ok {
		bot.Pinned = v
	}
	if v, ok := patch["pinOrder"].(float64); ok {
		bot.PinOrder = int(v)
	}
	prevPresence := bot.PresenceStatus
	if v, ok := patch["presenceStatus"].(string); ok && v != "" {
		bot.PresenceStatus = researchbot.NormalizePresenceStatus(v)
	}
	if v, ok := patch["hidden"].(bool); ok {
		bot.Hidden = v
	}
	if err := eng.Store().SaveBot(r.Context(), *bot); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	eng.OnBotPresenceChanged(r.Context(), *bot, prevPresence)
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"bot": bot})
}

func (s *Server) handleResearchBotStopBot(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	q := r.URL.Query()
	chatKind := researchbot.ChatKind(strings.TrimSpace(q.Get("chatKind")))
	chatID := strings.TrimSpace(q.Get("chatId"))
	partID := strings.TrimSpace(q.Get("partId"))
	runID := strings.TrimSpace(q.Get("runId"))
	if r.Body != nil {
		var body struct {
			ChatKind researchbot.ChatKind `json:"chatKind"`
			ChatID   string         `json:"chatId"`
			PartID   string         `json:"partId"`
			RunID    string         `json:"runId"`
		}
		if json.NewDecoder(r.Body).Decode(&body) == nil {
			if chatKind == "" {
				chatKind = body.ChatKind
			}
			if chatID == "" {
				chatID = strings.TrimSpace(body.ChatID)
			}
			if partID == "" {
				partID = strings.TrimSpace(body.PartID)
			}
			if runID == "" {
				runID = strings.TrimSpace(body.RunID)
			}
		}
	}
	stopped := s.researchbotEngine().StopBotScoped(r.Context(), id, chatKind, chatID, partID, runID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "stopped": stopped})
}

func (s *Server) handleResearchBotComputeNodes(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	if r.Method == http.MethodGet {
		nodes, err := eng.Store().ListComputeNodes(r.Context())
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"nodes": nodes})
		return
	}
	var body researchbot.ComputeNodeSaveInput
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效的服务器配置参数")
		return
	}
	node, err := eng.Store().SaveComputeNode(r.Context(), body)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"node": node})
}

func (s *Server) handleResearchBotComputeNodeDelete(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	id := r.PathValue("id")
	if err := eng.Store().DeleteComputeNode(r.Context(), id); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleResearchBotComputeNodeProbe(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	id := r.PathValue("id")
	node, err := eng.ProbeComputeNode(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"node": node})
}

func (s *Server) handleResearchBotGroupPreflight(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	var req researchbot.GroupPreflightRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "无效的预检请求参数")
		return
	}
	res := eng.PreflightGroupInception(r.Context(), req)
	writeJSON(w, http.StatusOK, res)
}

func deriveTopicGroupName(topicGoal string) string {
	s := strings.TrimSpace(topicGoal)
	if s == "" {
		return "新建科研课题群"
	}
	if idx := strings.IndexAny(s, "\n。！？!?"); idx > 0 {
		s = strings.TrimSpace(s[:idx])
	}
	runes := []rune(s)
	if len(runes) > 22 {
		s = string(runes[:22]) + "…"
	}
	return "课题：" + s
}

func (s *Server) handleResearchBotGroups(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	var body struct {
		Name                 string   `json:"name"`
		Notice               string   `json:"notice"`
		Mode                 string   `json:"mode"`
		AdminBotID           string   `json:"adminBotId"`
		Members              []string `json:"members"`
		WorkDir              string   `json:"workDir"`
		SectionID            string   `json:"sectionId"`
		TopicGoal            string   `json:"topicGoal"`
		SeedPapers           []string `json:"seedPapers"`
		SeedIdeaID           string   `json:"seedIdeaId"`
		SeedIdeaContext      string   `json:"seedIdeaContext"`
		ComputeNodeID        string   `json:"computeNodeId"`
		AssignedGPUIDs       string   `json:"assignedGpuIds"`
		ComputeTier          string   `json:"computeTier"`
		PathMode             string   `json:"pathMode"`
		RepoPath             string   `json:"repoPath"`
		RemoteRepoPath       string   `json:"remoteRepoPath"`
		RemoteDataMount      string   `json:"remoteDataMount"`
		FrozenPaths          []string `json:"frozenPaths"`
		FrozenBaselineSHA256 string   `json:"frozenBaselineSha256"`
		TrainCmd             string   `json:"trainCmd"`
		EvalCmd              string   `json:"evalCmd"`
		GoalStage            string   `json:"goalStage"`
		AutoPilot            string   `json:"autoPilot"`
		EnsureResearchTeam   bool     `json:"ensureResearchTeam"`
		AutoStart            bool     `json:"autoStart"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求体")
		return
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	id := "grp_" + strconv.FormatInt(time.Now().UnixNano(), 36)
	topicGoal := strings.TrimSpace(body.TopicGoal)
	name := strings.TrimSpace(body.Name)
	named := name != ""
	if !named {
		if topicGoal != "" {
			name = deriveTopicGroupName(topicGoal)
			named = true
		} else {
			name = "新建群聊"
		}
	}
	var seededTeam []string
	if body.EnsureResearchTeam {
		if len(body.Members) > 0 {
			seededTeam = eng.EnsureResearchTeamBots(r.Context())
		} else {
			seededTeam = eng.EnsureResearchTeamBotsForGoal(r.Context(), body.GoalStage)
		}
	}
	var members []string
	seenMember := map[string]bool{}
	for _, raw := range body.Members {
		m := strings.TrimSpace(raw)
		if m != "" && !seenMember[m] {
			seenMember[m] = true
			members = append(members, m)
		}
	}
	if len(members) == 0 && len(seededTeam) > 0 {
		for _, m := range seededTeam {
			if m != "" && !seenMember[m] {
				seenMember[m] = true
				members = append(members, m)
			}
		}
	}
	if len(members) == 0 {
		members = []string{"chief"}
		seenMember["chief"] = true
	}
	adminID := strings.TrimSpace(body.AdminBotID)
	if adminID == "" {
		adminID = members[0]
	} else if !seenMember[adminID] {
		if (topicGoal != "" || strings.TrimSpace(body.GoalStage) != "") && adminID == "chief" {
			members = append([]string{"chief"}, members...)
			seenMember["chief"] = true
		} else {
			adminID = members[0]
		}
	}
	mode := body.Mode
	if mode != "everyone" {
		mode = "admin"
	}
	if strings.TrimSpace(body.WorkDir) != "" && strings.TrimSpace(body.RepoPath) == "" {
		body.RepoPath = body.WorkDir
	}
	repoPath := strings.TrimSpace(body.RepoPath)
	if repoPath != "" {
		repoPath = filepath.Clean(repoPath)
	}
	workDir := strings.TrimSpace(body.WorkDir)
	if workDir == "" && repoPath != "" {
		workDir = repoPath
	}
	if workDir == "" {
		workDir = researchbot.DefaultWorkspaceDir(s.cfg.DataRoot, id)
	} else {
		workDir = filepath.Clean(workDir)
	}
	_ = os.MkdirAll(workDir, 0o755)
	if repoPath == "" {
		repoPath = workDir
	}
	if repoPath != "" {
		_ = autoresearch.EnsureGitRepo(r.Context(), repoPath)
	}
	computeNodeID := strings.TrimSpace(body.ComputeNodeID)
	if computeNodeID == "" {
		computeNodeID = "local"
	}
	pathMode := strings.TrimSpace(body.PathMode)
	if pathMode == "" {
		if strings.TrimSpace(body.RemoteRepoPath) != "" && computeNodeID != "local" {
			pathMode = "remote_direct"
		} else if repoPath != "" {
			pathMode = "local_only"
		} else {
			pathMode = "none"
		}
	}
	frozenPaths := body.FrozenPaths
	g := researchbot.Group{
		ID:                   id,
		Name:                 name,
		Named:                named,
		Notice:               body.Notice,
		Mode:                 mode,
		AdminBotID:           adminID,
		Members:              members,
		PermissionPreset:     "full",
		WorkDir:              workDir,
		SectionID:            body.SectionID,
		TopicGoal:            topicGoal,
		TopicLocked:          topicGoal != "",
		SeedPapers:           body.SeedPapers,
		ComputeNodeID:        computeNodeID,
		AssignedGPUIDs:       strings.TrimSpace(body.AssignedGPUIDs),
		ComputeTier:          strings.TrimSpace(body.ComputeTier),
		PathMode:             pathMode,
		RepoPath:             repoPath,
		RemoteRepoPath:       strings.TrimSpace(body.RemoteRepoPath),
		RemoteDataMount:      strings.TrimSpace(body.RemoteDataMount),
		FrozenPaths:          frozenPaths,
		FrozenBaselineSHA256: strings.TrimSpace(body.FrozenBaselineSHA256),
		TrainCmd:             strings.TrimSpace(body.TrainCmd),
		EvalCmd:              strings.TrimSpace(body.EvalCmd),
		GoalStage:            strings.TrimSpace(body.GoalStage),
		AutoPilot:            strings.TrimSpace(body.AutoPilot),
		Todos:                []researchbot.GroupTodo{},
		Tasks:                []researchbot.GroupTask{},
		CurrentPartID:        "part_1",
		Parts:                []researchbot.ChatPart{{ID: "part_1", Title: "初始会话", CreatedAt: now}},
		CreatedAt:            now,
		UpdatedAt:            now,
	}
	if g.IsResearchGroup() {
		if len(g.FrozenPaths) == 0 {
			g.FrozenPaths = append([]string(nil), autoresearch.DefaultFrozenPaths...)
		}
		if g.PipelineStage == "" {
			g.PipelineStage = "topic_scoping"
		}
		if g.GoalStage == "" {
			g.GoalStage = "manuscript_draft"
		} else {
			g.GoalStage = researchbot.NormalizeGoalStage(g.GoalStage)
		}
		if g.AutoPilot == "" {
			g.AutoPilot = "full_auto"
		}
		hwTier := g.ComputeTier
		hwSummary := ""
		if node, _ := eng.Store().GetComputeNode(r.Context(), g.ComputeNodeID); node != nil {
			hwSummary = node.Name
			if g.AssignedGPUIDs != "" {
				hwSummary += " (GPU " + g.AssignedGPUIDs + ")"
			}
			if hwTier == "" && node.LastHardware != nil {
				hwTier = node.LastHardware.Tier
			}
		}
		if hwTier == "" {
			hw := autoresearch.ProbeHardware(r.Context())
			hwTier = hw.Tier
			if hwSummary == "" {
				hwSummary = hw.Accelerator
			}
		}
		g.ComputeTier = hwTier
		track := "track_b_protocol"
		if g.PathMode != "none" && (g.RepoPath != "" || g.RemoteRepoPath != "") {
			track = "track_a_code"
		}
		g.PipelineMeta = &researchbot.ResearchPipelineMeta{
			TopicTitle:      g.TopicGoal,
			Track:           track,
			HardwareTier:    hwTier,
			HardwareSummary: hwSummary,
			MaxPivots:       2,
			SeedIdeaID:      strings.TrimSpace(body.SeedIdeaID),
			SeedIdeaContext: strings.TrimSpace(body.SeedIdeaContext),
		}
		if g.Notice == "" {
			g.Notice = fmt.Sprintf("课题：%s · 算力：%s · 目标：%s", g.TopicGoal, hwSummary, researchbot.GoalStageHumanLabel(g.GoalStage))
		}
	}
	if err := eng.Store().SaveGroup(r.Context(), g); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if g.TopicLocked && g.TopicGoal != "" {
		pathDesc := "暂不绑定代码仓（先调研与构思方案）"
		switch g.PathMode {
		case "local_only":
			pathDesc = "本机代码仓 · " + g.RepoPath
		case "remote_direct":
			pathDesc = "远端代码仓 · " + g.RemoteRepoPath
		case "local_sync_remote":
			pathDesc = fmt.Sprintf("本机改码 (%s) → 远端跑卡 (%s)", g.RepoPath, g.RemoteRepoPath)
		}
		computeDesc := g.ComputeNodeID
		if g.PipelineMeta != nil && g.PipelineMeta.HardwareSummary != "" {
			computeDesc = g.PipelineMeta.HardwareSummary
		}
		sysMsg := researchbot.Message{
			ID:         "sys_" + strconv.FormatInt(time.Now().UnixNano(), 36),
			ChatKind:   researchbot.ChatKindGroup,
			ChatID:     g.ID,
			PartID:     g.CurrentPartID,
			SenderKind: "system",
			SenderName: "课题已就绪",
			Content:    fmt.Sprintf("课题环境已备好，直接开干\n• 课题：%s\n• 目标：%s\n• 算力：%s\n• 代码：%s", g.TopicGoal, researchbot.GoalStageHumanLabel(g.GoalStage), computeDesc, pathDesc),
			Status:     "done",
			CreatedAt:  now,
		}
		_ = eng.Store().InsertMessage(r.Context(), &sysMsg)
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})

	// If requested, automatically kick off the locked topic inside the newly created group.
	if body.AutoStart && g.TopicLocked && g.TopicGoal != "" {
		kickoff := fmt.Sprintf("我们开始推进这个课题：%s\n本次目标做到：%s。", g.TopicGoal, researchbot.GoalStageHumanLabel(g.GoalStage))
		if len(g.SeedPapers) > 0 {
			kickoff += "\n这几篇种子论文重点精读一下：" + strings.Join(g.SeedPapers, ", ")
		}
		if g.PipelineMeta != nil && g.PipelineMeta.SeedIdeaContext != "" {
			kickoff += "\n我在灵感画布里已经有了一些初步想法，供大家参考：\n" + g.PipelineMeta.SeedIdeaContext
		}
		go func(groupID, text string) {
			_, _ = eng.SendUserMessage(context.Background(), researchbot.ChatKindGroup, groupID, text, "", nil)
		}(g.ID, kickoff)
	}

	writeJSON(w, http.StatusCreated, map[string]any{"group": g})
}

func (s *Server) handleResearchBotGroupItem(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	id := r.PathValue("id")
	g, err := eng.Store().GetGroup(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if g == nil {
		writeError(w, http.StatusNotFound, "未找到该群聊")
		return
	}
	if r.Method == http.MethodDelete {
		if err := eng.Store().DeleteGroup(r.Context(), g.ID); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		snap, _ := eng.Snapshot(r.Context())
		eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	var patch map[string]any
	if err := json.NewDecoder(r.Body).Decode(&patch); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求体")
		return
	}
	if v, ok := patch["name"].(string); ok {
		g.Name = strings.TrimSpace(v)
		g.Named = g.Name != ""
		if !g.Named {
			g.Name = "未命名群聊"
		}
	}
	if v, ok := patch["notice"].(string); ok {
		g.Notice = v
	}
	if v, ok := patch["mode"].(string); ok && (v == "admin" || v == "everyone") {
		g.Mode = v
	}
	if v, ok := patch["adminBotId"].(string); ok && v != "" {
		g.AdminBotID = v
	}
	if v, ok := patch["permissionPreset"].(string); ok && v != "" {
		if norm := researchbot.NormalizePermissionPreset(v); norm != "" {
			g.PermissionPreset = norm
		}
	}
	if v, ok := patch["workDir"].(string); ok {
		cleaned := strings.TrimSpace(v)
		if cleaned != "" {
			cleaned = filepath.Clean(cleaned)
			_ = os.MkdirAll(cleaned, 0o755)
		}
		g.WorkDir = cleaned
	}
	if v, ok := patch["sectionId"].(string); ok {
		g.SectionID = v
	}
	if v, ok := patch["pinned"].(bool); ok {
		g.Pinned = v
	}
	if v, ok := patch["pinOrder"].(float64); ok {
		g.PinOrder = int(v)
	}
	if arr, ok := patch["members"].([]any); ok {
		var ms []string
		seen := map[string]bool{}
		for _, item := range arr {
			if s, ok := item.(string); ok {
				trimmed := strings.TrimSpace(s)
				if trimmed != "" && !seen[trimmed] {
					seen[trimmed] = true
					ms = append(ms, trimmed)
				}
			}
		}
		if len(ms) == 0 {
			fallback := strings.TrimSpace(g.AdminBotID)
			if fallback == "" {
				fallback = "chief"
			}
			ms = []string{fallback}
			seen[fallback] = true
		}
		g.Members = ms
		if g.AdminBotID == "" || !seen[strings.TrimSpace(g.AdminBotID)] {
			if seen["chief"] {
				g.AdminBotID = "chief"
			} else {
				g.AdminBotID = ms[0]
			}
		}
	}
	if v, ok := patch["repoPath"].(string); ok {
		cleaned := strings.TrimSpace(v)
		if cleaned != "" {
			cleaned = filepath.Clean(cleaned)
			defDir := filepath.Clean(researchbot.DefaultWorkspaceDir(s.cfg.DataRoot, g.ID))
			if strings.TrimSpace(g.WorkDir) == "" || strings.EqualFold(filepath.Clean(g.WorkDir), defDir) {
				g.WorkDir = cleaned
			}
		}
		g.RepoPath = cleaned
	}
	if arr, ok := patch["frozenPaths"].([]any); ok {
		var fp []string
		for _, item := range arr {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				fp = append(fp, strings.TrimSpace(s))
			}
		}
		g.FrozenPaths = fp
	}
	if v, ok := patch["trainCmd"].(string); ok {
		g.TrainCmd = strings.TrimSpace(v)
	}
	if v, ok := patch["evalCmd"].(string); ok {
		g.EvalCmd = strings.TrimSpace(v)
	}
	if v, ok := patch["goalStage"].(string); ok {
		g.GoalStage = strings.TrimSpace(v)
	}
	if v, ok := patch["pipelineStage"].(string); ok && strings.TrimSpace(v) != "" {
		g.PipelineStage = strings.TrimSpace(v)
	}
	if v, ok := patch["autoPilot"].(string); ok && (v == "full_auto" || v == "milestone_gate") {
		g.AutoPilot = v
	}
	if err := eng.Store().SaveGroup(r.Context(), *g); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"group": g})
}

func (s *Server) handleResearchBotGroupTodos(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	id := r.PathValue("id")
	g, err := eng.Store().GetGroup(r.Context(), id)
	if err != nil || g == nil {
		writeError(w, http.StatusNotFound, "未找到群聊")
		return
	}
	var body struct {
		Action string `json:"action"` // add | toggle | remove
		TodoID string `json:"todoId"`
		Text   string `json:"text"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	switch body.Action {
	case "add":
		if strings.TrimSpace(body.Text) != "" {
			g.Todos = append(g.Todos, researchbot.GroupTodo{
				ID: "todo_" + strconv.FormatInt(time.Now().UnixNano(), 36), Text: strings.TrimSpace(body.Text), CreatedBy: "用户", CreatedAt: now,
			})
		}
	case "toggle":
		for i := range g.Todos {
			if g.Todos[i].ID == body.TodoID {
				g.Todos[i].Done = !g.Todos[i].Done
			}
		}
	case "remove":
		var next []researchbot.GroupTodo
		for _, td := range g.Todos {
			if td.ID != body.TodoID {
				next = append(next, td)
			}
		}
		g.Todos = next
	}
	_ = eng.Store().SaveGroup(r.Context(), *g)
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"group": g})
}

func (s *Server) handleResearchBotGroupGoal(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	id := r.PathValue("id")
	g, err := eng.Store().GetGroup(r.Context(), id)
	if err != nil || g == nil {
		writeError(w, http.StatusNotFound, "未找到群聊")
		return
	}
	var body struct {
		Action     string `json:"action"` // start | pause | resume | complete | cancel
		Title      string `json:"title"`
		Objective  string `json:"objective"`
		Acceptance string `json:"acceptance"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	switch body.Action {
	case "start":
		g.Goal = &researchbot.Goal{
			ID: "goal_" + strconv.FormatInt(time.Now().UnixNano(), 36), Revision: 1, Status: "running",
			Title: strings.TrimSpace(body.Title), Objective: strings.TrimSpace(body.Objective),
			Acceptance: strings.TrimSpace(body.Acceptance), Current: 0, CreatedAt: now, UpdatedAt: now,
		}
	case "pause":
		if g.Goal != nil {
			g.Goal.Status = "paused"
			g.Goal.Revision++
			g.Goal.UpdatedAt = now
		}
	case "resume":
		if g.Goal != nil {
			g.Goal.Status = "running"
			g.Goal.Revision++
			g.Goal.UpdatedAt = now
		}
	case "complete", "cancel":
		if g.Goal != nil {
			g.Goal.Status = map[string]string{"complete": "completed", "cancel": "cancelled"}[body.Action]
			g.Goal.Revision++
			g.Goal.UpdatedAt = now
			g.PastGoals = append(g.PastGoals, *g.Goal)
			g.Goal = nil
		}
	}
	_ = eng.Store().SaveGroup(r.Context(), *g)
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"group": g})
}

func (s *Server) handleResearchBotSections(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	var body researchbot.Section
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	if err := eng.Store().SaveSection(r.Context(), body); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"sections": snap.Sections})
}

func (s *Server) handleResearchBotSectionDelete(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	id := r.PathValue("id")
	if err := eng.Store().DeleteSection(r.Context(), id); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleResearchBotMessages(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	if r.Method == http.MethodGet {
		q := r.URL.Query()
		ck := researchbot.ChatKind(q.Get("chatKind"))
		cid := q.Get("chatId")
		pid := q.Get("partId")
		limit, _ := strconv.Atoi(q.Get("limit"))
		msgs, err := eng.Store().ListMessages(r.Context(), ck, cid, pid, limit)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"messages": msgs})
		return
	}
	var body struct {
		ChatKind         researchbot.ChatKind            `json:"chatKind"`
		ChatID           string                    `json:"chatId"`
		Text             string                    `json:"text"`
		ReplyToMsgID     string                    `json:"replyToMsgId"`
		Attachments      []researchbot.MessageAttachment `json:"attachments"`
		Model            string                    `json:"model"`
		Effort           string                    `json:"effort"`
		PermissionPreset string                    `json:"permissionPreset"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求体")
		return
	}
	msg, err := eng.SendUserMessageWithOptions(r.Context(), body.ChatKind, body.ChatID, body.Text, body.ReplyToMsgID, body.Attachments, researchbot.TurnOptions{
		Model:            body.Model,
		Effort:           body.Effort,
		PermissionPreset: body.PermissionPreset,
	})
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"message": msg})
}

func (s *Server) handleResearchBotSearchMessages(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	msgs, err := s.researchbotEngine().Store().SearchMessages(r.Context(), q.Get("q"), researchbot.ChatKind(q.Get("chatKind")), q.Get("chatId"), 50)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"messages": msgs})
}

func (s *Server) handleResearchBotReaction(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Emoji string `json:"emoji"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	msg, err := s.researchbotEngine().ToggleReaction(r.Context(), r.PathValue("id"), body.Emoji)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"message": msg})
}

func (s *Server) handleResearchBotAnswerWidget(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Answer string `json:"answer"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	if err := s.researchbotEngine().AnswerWidget(r.Context(), r.PathValue("id"), r.PathValue("widgetId"), body.Answer); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleResearchBotNewPart(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ChatKind researchbot.ChatKind `json:"chatKind"`
		ChatID   string         `json:"chatId"`
		Title    string         `json:"title"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	msg, err := s.researchbotEngine().SendUserMessage(r.Context(), body.ChatKind, body.ChatID, "/new-part", "", nil)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"message": msg})
}

func (s *Server) handleResearchBotCreateWork(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	var body struct {
		BotID     string `json:"botId"`
		RoomID    string `json:"roomId"`
		Goal      string `json:"goal"`
		DeliverTo string `json:"deliverTo"` // user | silent
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	work, err := eng.DispatchManualWork(r.Context(), body.BotID, body.RoomID, body.Goal, body.DeliverTo)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{"work": work, "snapshot": snap})
}

func (s *Server) handleResearchBotWorkAction(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	id := r.PathValue("workId")
	var body struct {
		Action string `json:"action"` // resume | cancel | drop_wait
		WaitID string `json:"waitId"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	switch body.Action {
	case "resume":
		if err := eng.Coord().ResumeWork(r.Context(), id); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
	case "cancel":
		eng.StopBotScoped(r.Context(), "", researchbot.ChatKindWork, id, "main", "")
		_, _, _ = eng.Coord().SettleWork(r.Context(), id, "stopped", "", "用户手动取消")
	case "drop_wait":
		_ = eng.Coord().DropWait(r.Context(), body.WaitID)
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleResearchBotProviders(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	if r.Method == http.MethodGet {
		list, err := eng.ListAllProviders(r.Context())
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"providers": list})
		return
	}
	var body struct {
		ID      string                `json:"id"`
		Name    string                `json:"name"`
		Kind    string                `json:"kind"`
		BaseURL string                `json:"baseUrl"`
		APIKey  string                `json:"apiKey"`
		Models  []researchbot.ProviderModel `json:"models"`
		Enabled *bool                 `json:"enabled"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	enabled := true
	if body.Enabled != nil {
		enabled = *body.Enabled
	}
	rec, err := eng.Store().SaveProvider(r.Context(), researchbot.Provider{
		ID:      body.ID,
		Name:    body.Name,
		Kind:    body.Kind,
		BaseURL: body.BaseURL,
		Models:  body.Models,
		Enabled: enabled,
	}, body.APIKey)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"provider": rec.Provider})
}

func (s *Server) handleResearchBotProviderDelete(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	if err := eng.Store().DeleteProvider(r.Context(), r.PathValue("id")); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleResearchBotProviderTest(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	var body struct {
		ProviderID string `json:"providerId"`
		Kind       string `json:"kind"`
		BaseURL    string `json:"baseUrl"`
		APIKey     string `json:"apiKey"`
		Model      string `json:"model"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	key := strings.TrimSpace(body.APIKey)
	kind := strings.TrimSpace(body.Kind)
	baseURL := strings.TrimSpace(body.BaseURL)
	if key == "" && strings.TrimSpace(body.ProviderID) != "" {
		if recs, err := eng.Store().ListProviders(r.Context()); err == nil {
			for _, rec := range recs {
				if rec.ID == body.ProviderID {
					key = rec.APIKey
					if kind == "" {
						kind = rec.Kind
					}
					if baseURL == "" {
						baseURL = rec.BaseURL
					}
					break
				}
			}
		}
		if key == "" {
			for _, rec := range s.listReadXSyncedProviders(r.Context()) {
				if rec.ID == body.ProviderID {
					key = rec.APIKey
					if kind == "" {
						kind = rec.Kind
					}
					if baseURL == "" {
						baseURL = rec.BaseURL
					}
					break
				}
			}
		}
	}
	if key == "" && (kind == "openai" || kind == "anthropic") && baseURL != "" {
		key = s.savedConnectionKey(kind, baseURL)
	}
	baseCfg, _ := ai.LoadConfig(legacy.NewPaths(s.cfg.DataRoot).ConfigFile())
	cfg := baseCfg.WithChannel(kind, baseURL, body.Model, key, "")
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	reply, err := ai.NewClient(cfg).Generate(ctx, "You are a connectivity probe.", "Reply OK", 0)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": redactKey(err.Error(), key)})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "reply": reply})
}

func researchbotCacheChannelKey(kind, baseURL string) string {
	return strings.ToLower(strings.TrimSpace(kind)) + "|" + strings.TrimRight(strings.TrimSpace(baseURL), "/")
}

func researchbotMaskKey(v string) string {
	v = strings.TrimSpace(v)
	if v == "" {
		return ""
	}
	if len(v) <= 8 {
		return "****"
	}
	return v[:4] + "…" + v[len(v)-4:]
}

func readXChannelDisplayName(kind, baseURL string) string {
	norm := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	lower := strings.ToLower(norm)
	if kind == ai.MagpieProvider {
		return "Magpie 本机网关"
	}
	switch {
	case strings.Contains(lower, "api.deepseek.com"):
		return "DeepSeek (ReadX)"
	case strings.Contains(lower, "api.moonshot.cn"):
		return "Kimi (ReadX)"
	case strings.Contains(lower, "dashscope.aliyuncs.com"):
		return "通义千问 (ReadX)"
	case strings.Contains(lower, "open.bigmodel.cn"):
		return "智谱 GLM (ReadX)"
	case strings.Contains(lower, "api.siliconflow.cn"):
		return "硅基流动 (ReadX)"
	case strings.Contains(lower, "ark.cn-beijing.volces.com"):
		return "火山方舟 (ReadX)"
	case strings.Contains(lower, "qianfan.baidubce.com"):
		return "百度千帆 (ReadX)"
	case strings.Contains(lower, "tokenhub.tencentmaas.com"):
		return "腾讯 TokenHub (ReadX)"
	case strings.Contains(lower, "hunyuan.cloud.tencent.com"):
		return "腾讯混元 (ReadX)"
	case strings.Contains(lower, "api.openai.com"):
		return "OpenAI (ReadX)"
	case strings.Contains(lower, "generativelanguage.googleapis.com"):
		return "Google Gemini (ReadX)"
	case strings.Contains(lower, "api.x.ai"):
		return "xAI / Grok (ReadX)"
	case strings.Contains(lower, "api.groq.com"):
		return "Groq (ReadX)"
	case strings.Contains(lower, "api.mistral.ai"):
		return "Mistral AI (ReadX)"
	case strings.Contains(lower, "api.deepinfra.com"):
		return "DeepInfra (ReadX)"
	case strings.Contains(lower, "api.anthropic.com"):
		return "Anthropic (ReadX)"
	case strings.Contains(lower, "openrouter.ai"):
		return "OpenRouter (ReadX)"
	case strings.Contains(lower, "127.0.0.1:11434") || strings.Contains(lower, "localhost:11434"):
		return "本机 Ollama (ReadX)"
	case strings.Contains(lower, "127.0.0.1:1234") || strings.Contains(lower, "localhost:1234"):
		return "本机 LM Studio (ReadX)"
	}
	if u, err := url.Parse(norm); err == nil && u.Host != "" {
		return u.Host + " (ReadX)"
	}
	if kind != "" {
		return kind + " (ReadX)"
	}
	return "ReadX 渠道"
}

func toProviderModels(names []string) []researchbot.ProviderModel {
	seen := map[string]bool{}
	out := make([]researchbot.ProviderModel, 0, len(names))
	for _, n := range names {
		n = strings.TrimSpace(n)
		if n == "" || seen[n] {
			continue
		}
		seen[n] = true
		out = append(out, researchbot.ProviderModel{
			ID:      n,
			Name:    n,
			Efforts: []string{"low", "medium", "high"},
		})
	}
	return out
}

// magpieProviderModels 把 Magpie 的真实模型元数据（展示名、上下文、是否免费/推理）
// 转成 DS-Bot 服务商模型条目，界面直接展示模型名称而不是网关内部代号。
func magpieProviderModels(items []ai.MagpieModel) []researchbot.ProviderModel {
	seen := map[string]bool{}
	out := make([]researchbot.ProviderModel, 0, len(items))
	for _, item := range items {
		id := strings.TrimSpace(item.ID)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		name := strings.TrimSpace(item.DisplayName)
		if name == "" {
			name = id
		}
		efforts := append([]string(nil), item.ReasoningLevels...)
		if len(efforts) == 0 {
			efforts = []string{"low", "medium", "high"}
		}
		out = append(out, researchbot.ProviderModel{
			ID:              id,
			Name:            name,
			Efforts:         efforts,
			ContextLength:   item.ContextLength,
			MaxOutputTokens: item.MaxOutputTokens,
			Free:            item.Free,
			Reasoning:       item.Reasoning,
			OwnedBy:         item.OwnedBy,
		})
	}
	return out
}

func mergeProviderModels(primary []researchbot.ProviderModel, extraNames []string) []researchbot.ProviderModel {
	out := append([]researchbot.ProviderModel(nil), primary...)
	seen := map[string]bool{}
	for _, m := range out {
		seen[m.ID] = true
	}
	for _, m := range toProviderModels(extraNames) {
		if !seen[m.ID] {
			seen[m.ID] = true
			out = append(out, m)
		}
	}
	return out
}

type liveProviderModelDetails struct {
	Names   []string
	Models  []researchbot.ProviderModel
	Catalog []ai.MagpieModelInfo
}

func (s *Server) getCachedProviderModels(kind, baseURL string) ([]string, bool) {
	s.researchbotModelsMu.Lock()
	defer s.researchbotModelsMu.Unlock()
	if s.researchbotModelsCache == nil {
		return nil, false
	}
	list, ok := s.researchbotModelsCache[researchbotCacheChannelKey(kind, baseURL)]
	return append([]string(nil), list...), ok
}

func (s *Server) setCachedProviderModels(kind, baseURL string, models []string) {
	s.researchbotModelsMu.Lock()
	defer s.researchbotModelsMu.Unlock()
	if s.researchbotModelsCache == nil {
		s.researchbotModelsCache = map[string][]string{}
	}
	s.researchbotModelsCache[researchbotCacheChannelKey(kind, baseURL)] = append([]string(nil), models...)
}

func (s *Server) listReadXSyncedProviders(ctx context.Context) []researchbot.ProviderRecord {
	cfg, cfgErr := s.aiConfig()
	wfMap, raw, _ := s.readWorkflowMap()

	wfModelsFor := func(kind, baseURL string) []string {
		targetKey := researchbotCacheChannelKey(kind, baseURL)
		var out []string
		for _, wf := range wfMap {
			if wf.Model == "" {
				continue
			}
			if researchbotCacheChannelKey(wf.Provider, wf.BaseURL) == targetKey {
				out = append(out, wf.Model)
			}
		}
		return out
	}

	out := make([]researchbot.ProviderRecord, 0, 4)
	defaultKey := ""
	if cfgErr == nil && cfg.Ready() {
		defaultKey = researchbotCacheChannelKey(cfg.ProviderName(), cfg.PublicBaseURL())
		modelNames := []string{cfg.ModelName()}
		var richModels []researchbot.ProviderModel
		if cfg.ProviderName() == ai.MagpieProvider {
			// Magpie 的模型目录带真实展示名、上下文长度与供应商分组：每次都读取最新目录，
			// 而不是只缓存代号，避免 DS-Bot 界面退回显示 workbuddy/... 之类内部 id。
			mCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
			if items, err := ai.MagpieModels(mCtx, cfg.PublicBaseURL(), cfg.APIKey); err == nil && len(items) > 0 {
				ids := make([]string, 0, len(items))
				for _, item := range items {
					ids = append(ids, item.ID)
				}
				s.setCachedProviderModels(ai.MagpieProvider, cfg.PublicBaseURL(), ids)
				richModels = magpieProviderModels(items)
			}
			cancel()
		} else if cached, ok := s.getCachedProviderModels(cfg.ProviderName(), cfg.PublicBaseURL()); ok {
			modelNames = append(modelNames, cached...)
		} else if cfg.ProviderName() == "workbuddy" {
			wbCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
			if wbModels, err := ai.WorkBuddyModels(wbCtx, s.workBuddyAuthPath()); err == nil && len(wbModels) > 0 {
				s.setCachedProviderModels("workbuddy", "", wbModels)
				modelNames = append(modelNames, wbModels...)
			}
			cancel()
		}
		wfModels := wfModelsFor(cfg.ProviderName(), cfg.PublicBaseURL())
		if len(richModels) > 0 {
			richModels = mergeProviderModels(richModels, append([]string{cfg.ModelName()}, wfModels...))
		} else {
			modelNames = append(modelNames, wfModels...)
			richModels = toProviderModels(modelNames)
		}
		out = append(out, researchbot.ProviderRecord{
			Provider: researchbot.Provider{
				ID:           "readx-default",
				Name:         "ReadX 全局 AI (" + cfg.ProviderName() + ")",
				Kind:         cfg.ProviderName(),
				BaseURL:      cfg.PublicBaseURL(),
				HasKey:       true,
				APIKeyMasked: researchbotMaskKey(cfg.APIKey),
				Enabled:      true,
				ReadOnly:     true,
				Models:       richModels,
				DefaultModel: cfg.ModelName(),
			},
			APIKey: cfg.APIKey,
		})
	}

	// Saved HTTP channels from ReadX app/config.json `connections`
	connections, _ := raw["connections"].(map[string]any)
	type chanEntry struct {
		dest    string
		kind    string
		baseURL string
		key     string
	}
	var chans []chanEntry
	for dest, v := range connections {
		parts := strings.SplitN(dest, "|", 2)
		if len(parts) != 2 {
			continue
		}
		kind := strings.TrimSpace(parts[0])
		baseURL := strings.TrimRight(strings.TrimSpace(parts[1]), "/")
		if (kind != "openai" && kind != "anthropic") || baseURL == "" {
			continue
		}
		key, _ := v.(string)
		key = strings.TrimSpace(key)
		isLocal := strings.Contains(baseURL, "127.0.0.1") || strings.Contains(baseURL, "localhost")
		if (key == "" || strings.Contains(key, ai.PlaceholderMarker)) && !isLocal {
			continue
		}
		chans = append(chans, chanEntry{dest: dest, kind: kind, baseURL: baseURL, key: key})
	}
	sort.Slice(chans, func(i, j int) bool { return chans[i].dest < chans[j].dest })

	for _, ch := range chans {
		chKey := researchbotCacheChannelKey(ch.kind, ch.baseURL)
		if defaultKey != "" && chKey == defaultKey {
			continue
		}
		var modelNames []string
		if cached, ok := s.getCachedProviderModels(ch.kind, ch.baseURL); ok {
			modelNames = append(modelNames, cached...)
		}
		modelNames = append(modelNames, wfModelsFor(ch.kind, ch.baseURL)...)
		if rawProv, _ := raw["provider"].(string); rawProv == ch.kind {
			if rawBase, _ := raw["baseURL"].(string); strings.TrimRight(strings.TrimSpace(rawBase), "/") == ch.baseURL {
				if rawModel, _ := raw["model"].(string); strings.TrimSpace(rawModel) != "" {
					modelNames = append(modelNames, rawModel)
				}
			}
		}
		sum := sha1.Sum([]byte(chKey))
		id := "readx-ch-" + hex.EncodeToString(sum[:4])
		out = append(out, researchbot.ProviderRecord{
			Provider: researchbot.Provider{
				ID:           id,
				Name:         readXChannelDisplayName(ch.kind, ch.baseURL),
				Kind:         ch.kind,
				BaseURL:      ch.baseURL,
				HasKey:       ch.key != "",
				APIKeyMasked: researchbotMaskKey(ch.key),
				Enabled:      true,
				ReadOnly:     true,
				Models:       toProviderModels(modelNames),
			},
			APIKey: ch.key,
		})
	}

	// Include WorkBuddy Domestic if logged in even when global provider is switched elsewhere
	if cfgErr != nil || cfg.ProviderName() != "workbuddy" {
		if wbStatus := s.workBuddyStatus(); wbStatus["authenticated"] == true {
			var wbModels []string
			if cached, ok := s.getCachedProviderModels("workbuddy", ""); ok {
				wbModels = cached
			} else {
				wbModels = wfModelsFor("workbuddy", "")
			}
			out = append(out, researchbot.ProviderRecord{
				Provider: researchbot.Provider{
					ID:       "readx-wb",
					Name:     "WorkBuddy 国内版 (ReadX)",
					Kind:     "workbuddy",
					HasKey:   true,
					Enabled:  true,
					ReadOnly: true,
					Models:   toProviderModels(wbModels),
				},
			})
		}
	}

	return out
}

func (s *Server) fetchLiveProviderModelDetails(ctx context.Context, kind, baseURL, apiKey string, refresh bool) (liveProviderModelDetails, error) {
	kind = strings.TrimSpace(kind)
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if kind == ai.MagpieProvider {
		mCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
		defer cancel()
		items, err := ai.MagpieModels(mCtx, base, apiKey)
		if err != nil {
			return liveProviderModelDetails{}, err
		}
		names := make([]string, 0, len(items))
		for _, item := range items {
			names = append(names, item.ID)
		}
		s.setCachedProviderModels(ai.MagpieProvider, base, names)
		return liveProviderModelDetails{Names: names, Models: magpieProviderModels(items), Catalog: ai.MagpieModelInfos(items)}, nil
	}
	names, err := s.fetchLiveProviderModels(ctx, kind, baseURL, apiKey, refresh)
	if err != nil {
		return liveProviderModelDetails{}, err
	}
	return liveProviderModelDetails{Names: names, Models: toProviderModels(names)}, nil
}

func (s *Server) fetchLiveProviderModels(ctx context.Context, kind, baseURL, apiKey string, refresh bool) ([]string, error) {
	kind = strings.TrimSpace(kind)
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if kind == ai.MagpieProvider {
		details, err := s.fetchLiveProviderModelDetails(ctx, kind, baseURL, apiKey, refresh)
		if err != nil {
			return nil, err
		}
		return details.Names, nil
	}
	if kind == "workbuddy" {
		models, err := ai.WorkBuddyModels(ctx, s.workBuddyAuthPath())
		if err != nil {
			return nil, err
		}
		s.setCachedProviderModels("workbuddy", "", models)
		return models, nil
	}
	if kind == "codex" {
		cfg, _ := s.aiConfig()
		models, err := cfg.CodexModels(ctx, refresh)
		if err != nil {
			return nil, err
		}
		names := make([]string, 0, len(models))
		for _, m := range models {
			if m.Model != "" {
				names = append(names, m.Model)
			}
		}
		s.setCachedProviderModels("codex", "", names)
		return names, nil
	}
	if base == "" {
		switch kind {
		case "deepseek":
			base = "https://api.deepseek.com/v1"
		case "openai":
			base = "https://api.openai.com/v1"
		case "anthropic":
			base = "https://api.anthropic.com/v1"
		case "gemini":
			base = "https://generativelanguage.googleapis.com/v1beta/openai"
		case "ollama":
			base = "http://127.0.0.1:11434/v1"
		default:
			return nil, fmt.Errorf("请先填写 Base URL")
		}
	}
	endpoint := base
	if !strings.HasSuffix(endpoint, "/models") {
		endpoint += "/models"
	}
	parsed, err := url.Parse(endpoint)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" || parsed.User != nil {
		return nil, fmt.Errorf("API 地址无效，请填写完整的 http/https 地址")
	}
	reqKind := kind
	if reqKind != "anthropic" {
		reqKind = "openai"
	}
	key := strings.TrimSpace(apiKey)
	if key == "" {
		key = s.savedConnectionKey(reqKind, base)
	}
	if key == "" && kind != "ollama" && !strings.Contains(base, "127.0.0.1") && !strings.Contains(base, "localhost") {
		return nil, fmt.Errorf("请先填写 API Key")
	}
	mCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	response, err := doAIModelGet(mCtx, parsed.String(), reqKind, key)
	if err != nil {
		if errors.Is(err, errInvalidModelURL) {
			return nil, fmt.Errorf("API 地址无效")
		}
		return nil, fmt.Errorf("获取模型列表失败：%s", redactKey(err.Error(), key))
	}
	defer response.Body.Close()
	detail, _ := io.ReadAll(io.LimitReader(response.Body, 8<<20))
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("接口返回 %d，无法读取模型列表", response.StatusCode)
	}
	names := modelNamesFromJSON(detail)
	if catalog := modelNamesFromJSON(s.fetchModelCatalog(mCtx, base, reqKind, key)); len(catalog) > 0 {
		names = append(names, catalog...)
	}
	seen := map[string]bool{}
	models := make([]string, 0, len(names))
	for _, n := range names {
		n = strings.TrimSpace(n)
		if n == "" || seen[n] {
			continue
		}
		seen[n] = true
		models = append(models, n)
	}
	sort.Strings(models)
	if len(models) > 500 {
		models = models[:500]
	}
	s.setCachedProviderModels(kind, base, models)
	return models, nil
}

func (s *Server) handleResearchBotProvidersModels(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	var body struct {
		ProviderID string `json:"providerId"`
		Kind       string `json:"kind"`
		BaseURL    string `json:"baseUrl"`
		APIKey     string `json:"apiKey"`
		Refresh    bool   `json:"refresh"`
		SaveModels bool   `json:"saveModels"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	key := strings.TrimSpace(body.APIKey)
	kind := strings.TrimSpace(body.Kind)
	baseURL := strings.TrimSpace(body.BaseURL)
	var writableRec *researchbot.ProviderRecord
	if body.ProviderID != "" {
		if recs, err := eng.Store().ListProviders(r.Context()); err == nil {
			for i := range recs {
				if recs[i].ID == body.ProviderID {
					writableRec = &recs[i]
					if key == "" {
						key = recs[i].APIKey
					}
					if kind == "" {
						kind = recs[i].Kind
					}
					if baseURL == "" {
						baseURL = recs[i].BaseURL
					}
					break
				}
			}
		}
		if key == "" {
			for _, rec := range s.listReadXSyncedProviders(r.Context()) {
				if rec.ID == body.ProviderID {
					key = rec.APIKey
					if kind == "" {
						kind = rec.Kind
					}
					if baseURL == "" {
						baseURL = rec.BaseURL
					}
					break
				}
			}
		}
	}
	details, err := s.fetchLiveProviderModelDetails(r.Context(), kind, baseURL, key, body.Refresh)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if writableRec != nil && body.SaveModels && len(details.Models) > 0 {
		writableRec.Provider.Models = details.Models
		_, _ = eng.Store().SaveProvider(r.Context(), writableRec.Provider, key)
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
	payload := map[string]any{"models": details.Names, "snapshot": snap}
	if len(details.Catalog) > 0 {
		payload["modelCatalog"] = details.Catalog
	}
	writeJSON(w, http.StatusOK, payload)
}

func (s *Server) handleResearchBotProvidersSyncGlobal(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	bridged := s.listReadXSyncedProviders(r.Context())
	existing, _ := eng.Store().ListProviders(r.Context())
	existingByKey := map[string]researchbot.ProviderRecord{}
	for _, rec := range existing {
		k := researchbotCacheChannelKey(rec.Kind, rec.BaseURL)
		existingByKey[k] = rec
	}

	synced := 0
	for _, bp := range bridged {
		if bp.ID == "readx-default" {
			// Refresh active channel's live model catalog too
			mCtx, cancel := context.WithTimeout(r.Context(), 6*time.Second)
			_, _ = s.fetchLiveProviderModels(mCtx, bp.Kind, bp.BaseURL, bp.APIKey, true)
			cancel()
			continue
		}
		k := researchbotCacheChannelKey(bp.Kind, bp.BaseURL)
		mCtx, cancel := context.WithTimeout(r.Context(), 6*time.Second)
		liveDetails, _ := s.fetchLiveProviderModelDetails(mCtx, bp.Kind, bp.BaseURL, bp.APIKey, true)
		cancel()
		models := bp.Models
		if len(liveDetails.Models) > 0 {
			models = liveDetails.Models
		}
		if prev, ok := existingByKey[k]; ok {
			prev.Provider.Models = models
			_, _ = eng.Store().SaveProvider(r.Context(), prev.Provider, bp.APIKey)
			synced++
			continue
		}
		newPrv := bp.Provider
		newPrv.ID = ""
		newPrv.ReadOnly = false
		newPrv.Enabled = true
		newPrv.Models = models
		if _, err := eng.Store().SaveProvider(r.Context(), newPrv, bp.APIKey); err == nil {
			synced++
		}
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"syncedCount": synced, "snapshot": snap})
}

func (s *Server) handleResearchBotMemories(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	if r.Method == http.MethodGet {
		q := r.URL.Query()
		scope := q.Get("scope")
		if scope == "" {
			scope = "bot"
		}
		ownerID := q.Get("ownerId")
		entries, err := eng.Store().ListMemories(r.Context(), scope, ownerID)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		snaps, _ := eng.Store().ListMemorySnapshots(r.Context(), scope, ownerID)
		var md strings.Builder
		for _, e := range entries {
			if e.Enabled {
				md.WriteString("- " + e.Content + "\n")
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"entries": entries, "markdown": md.String(), "snapshots": snaps})
		return
	}
	var body struct {
		Scope    string `json:"scope"`
		OwnerID  string `json:"ownerId"`
		Markdown string `json:"markdown"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	if err := eng.Store().SaveMemoryMarkdown(r.Context(), body.Scope, body.OwnerID, body.Markdown); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	eng.Bus().Publish(researchbot.SSEEvent{Type: "memory_updated", BotID: body.OwnerID, ChatID: body.OwnerID})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleResearchBotMemoryEntry(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Enabled *bool `json:"enabled"`
		Delete  bool  `json:"delete"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	if err := s.researchbotEngine().Store().ToggleOrDeleteMemory(r.Context(), r.PathValue("id"), body.Enabled, body.Delete); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleResearchBotMemoryRestore(w http.ResponseWriter, r *http.Request) {
	if err := s.researchbotEngine().Store().RestoreMemorySnapshot(r.Context(), r.PathValue("id")); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleResearchBotSchedules(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	var sc researchbot.Schedule
	if err := json.NewDecoder(r.Body).Decode(&sc); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	saved, err := eng.Store().SaveSchedule(r.Context(), sc)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"schedule": saved})
}

func (s *Server) handleResearchBotScheduleDelete(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	_ = eng.Store().DeleteSchedule(r.Context(), r.PathValue("id"))
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleResearchBotSecrets(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	var body struct {
		Name     string `json:"name"`
		Value    string `json:"value"`
		Delivery string `json:"delivery"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	if err := eng.Store().SaveSecret(r.Context(), body.Name, body.Value, body.Delivery); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleResearchBotSecretDelete(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	_ = eng.Store().DeleteSecret(r.Context(), r.PathValue("name"))
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleResearchBotUsage(w http.ResponseWriter, r *http.Request) {
	days, _ := strconv.Atoi(r.URL.Query().Get("days"))
	if days <= 0 {
		days = 7
	}
	summary, err := s.researchbotEngine().Store().GetUsageSummary(r.Context(), days)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, summary)
}

func (s *Server) handleResearchBotPrefs(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	var prefs researchbot.TeamPrefs
	if err := json.NewDecoder(r.Body).Decode(&prefs); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	if err := eng.Store().SavePrefs(r.Context(), prefs); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"prefs": prefs})
}

func (s *Server) resolveResearchBotWorkspaceRoot(ctx context.Context, ownerID string) (string, error) {
	eng := s.researchbotEngine()
	ownerID = strings.TrimSpace(ownerID)
	if ownerID == "" {
		return "", fmt.Errorf("缺少 ownerId")
	}
	if b, _ := eng.Store().GetBot(ctx, ownerID); b != nil {
		if strings.TrimSpace(b.WorkDir) != "" {
			clean := filepath.Clean(b.WorkDir)
			_ = os.MkdirAll(clean, 0o755)
			return clean, nil
		}
		if groups, err := eng.Store().ListGroups(ctx); err == nil {
			for _, g := range groups {
				if g.Hidden {
					continue
				}
				isMember := g.AdminBotID == b.ID
				for _, mid := range g.Members {
					if mid == b.ID {
						isMember = true
						break
					}
				}
				if !isMember {
					continue
				}
				if rp := strings.TrimSpace(g.RepoPath); rp != "" {
					clean := filepath.Clean(rp)
					_ = os.MkdirAll(clean, 0o755)
					return clean, nil
				}
				defDir := filepath.Clean(researchbot.DefaultWorkspaceDir(s.cfg.DataRoot, g.ID))
				if wd := strings.TrimSpace(g.WorkDir); wd != "" && !strings.EqualFold(filepath.Clean(wd), defDir) {
					clean := filepath.Clean(wd)
					_ = os.MkdirAll(clean, 0o755)
					return clean, nil
				}
			}
		}
		def := researchbot.DefaultWorkspaceDir(s.cfg.DataRoot, b.ID)
		_ = os.MkdirAll(def, 0o755)
		return def, nil
	}
	if g, _ := eng.Store().GetGroup(ctx, ownerID); g != nil {
		defDir := filepath.Clean(researchbot.DefaultWorkspaceDir(s.cfg.DataRoot, g.ID))
		if wd := strings.TrimSpace(g.WorkDir); wd != "" && !strings.EqualFold(filepath.Clean(wd), defDir) {
			clean := filepath.Clean(wd)
			_ = os.MkdirAll(clean, 0o755)
			return clean, nil
		}
		if rp := strings.TrimSpace(g.RepoPath); rp != "" {
			clean := filepath.Clean(rp)
			_ = os.MkdirAll(clean, 0o755)
			return clean, nil
		}
		if wd := strings.TrimSpace(g.WorkDir); wd != "" {
			clean := filepath.Clean(wd)
			_ = os.MkdirAll(clean, 0o755)
			return clean, nil
		}
		_ = os.MkdirAll(defDir, 0o755)
		return defDir, nil
	}
	def := researchbot.DefaultWorkspaceDir(s.cfg.DataRoot, ownerID)
	_ = os.MkdirAll(def, 0o755)
	return def, nil
}

func resolveSafeWorkspaceTarget(root, rel string) (string, error) {
	cleanRoot := filepath.Clean(root)
	trimmed := strings.TrimSpace(rel)
	target := cleanRoot
	if trimmed != "" && trimmed != "." {
		target = filepath.Clean(filepath.Join(cleanRoot, filepath.FromSlash(trimmed)))
	}
	rPath, err := filepath.Rel(cleanRoot, target)
	if err != nil || rPath == ".." || strings.HasPrefix(rPath, ".."+string(os.PathSeparator)) {
		return "", fmt.Errorf("路径越界")
	}
	return target, nil
}

func (s *Server) handleResearchBotFiles(w http.ResponseWriter, r *http.Request) {
	ownerID := strings.TrimSpace(r.URL.Query().Get("ownerId"))
	if ownerID == "" {
		ownerID = strings.TrimSpace(r.URL.Query().Get("botId"))
	}
	rel := strings.TrimSpace(r.URL.Query().Get("path"))
	root, err := s.resolveResearchBotWorkspaceRoot(r.Context(), ownerID)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	target, err := resolveSafeWorkspaceTarget(root, rel)
	if err != nil {
		writeError(w, http.StatusForbidden, err.Error())
		return
	}
	if strings.HasSuffix(r.URL.Path, "/read") {
		info, statErr := os.Stat(target)
		if statErr != nil || info.IsDir() {
			writeError(w, http.StatusNotFound, "文件不存在或为目录")
			return
		}
		raw, err := os.ReadFile(target)
		if err != nil {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"path": filepath.ToSlash(rel), "content": string(raw)})
		return
	}
	entries, err := os.ReadDir(target)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"root": root, "path": filepath.ToSlash(rel), "files": []any{}})
		return
	}
	type wsFileEntry struct {
		Name    string `json:"name"`
		RelPath string `json:"relPath"`
		IsDir   bool   `json:"isDir"`
		Size    int64  `json:"size"`
	}
	out := make([]wsFileEntry, 0, len(entries))
	cleanRoot := filepath.Clean(root)
	for _, ent := range entries {
		info, _ := ent.Info()
		size := int64(0)
		if info != nil {
			size = info.Size()
		}
		fullChild := filepath.Join(target, ent.Name())
		childRel, _ := filepath.Rel(cleanRoot, fullChild)
		out = append(out, wsFileEntry{
			Name:    ent.Name(),
			RelPath: filepath.ToSlash(childRel),
			IsDir:   ent.IsDir(),
			Size:    size,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].IsDir != out[j].IsDir {
			return out[i].IsDir
		}
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	curRel, _ := filepath.Rel(cleanRoot, target)
	if curRel == "." {
		curRel = ""
	}
	writeJSON(w, http.StatusOK, map[string]any{"root": root, "path": filepath.ToSlash(curRel), "files": out})
}

func (s *Server) handleResearchBotFilesWrite(w http.ResponseWriter, r *http.Request) {
	var body struct {
		OwnerID string `json:"ownerId"`
		Path    string `json:"path"`
		Content string `json:"content"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	rel := strings.TrimSpace(body.Path)
	if rel == "" || rel == "." {
		writeError(w, http.StatusBadRequest, "请输入文件路径")
		return
	}
	root, err := s.resolveResearchBotWorkspaceRoot(r.Context(), body.OwnerID)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	target, err := resolveSafeWorkspaceTarget(root, rel)
	if err != nil {
		writeError(w, http.StatusForbidden, err.Error())
		return
	}
	if strings.EqualFold(filepath.Clean(target), filepath.Clean(root)) {
		writeError(w, http.StatusBadRequest, "无效文件路径")
		return
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if err := os.WriteFile(target, []byte(body.Content), 0o644); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "path": filepath.ToSlash(rel)})
}

func (s *Server) handleResearchBotFilesMkdir(w http.ResponseWriter, r *http.Request) {
	var body struct {
		OwnerID string `json:"ownerId"`
		Path    string `json:"path"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	rel := strings.TrimSpace(body.Path)
	if rel == "" || rel == "." {
		writeError(w, http.StatusBadRequest, "请输入目录名称")
		return
	}
	root, err := s.resolveResearchBotWorkspaceRoot(r.Context(), body.OwnerID)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	target, err := resolveSafeWorkspaceTarget(root, rel)
	if err != nil {
		writeError(w, http.StatusForbidden, err.Error())
		return
	}
	if err := os.MkdirAll(target, 0o755); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "path": filepath.ToSlash(rel)})
}

func (s *Server) handleResearchBotFilesRename(w http.ResponseWriter, r *http.Request) {
	var body struct {
		OwnerID string `json:"ownerId"`
		From    string `json:"from"`
		To      string `json:"to"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	root, err := s.resolveResearchBotWorkspaceRoot(r.Context(), body.OwnerID)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	src, err := resolveSafeWorkspaceTarget(root, body.From)
	if err != nil {
		writeError(w, http.StatusForbidden, err.Error())
		return
	}
	dst, err := resolveSafeWorkspaceTarget(root, body.To)
	if err != nil {
		writeError(w, http.StatusForbidden, err.Error())
		return
	}
	if strings.EqualFold(filepath.Clean(src), filepath.Clean(root)) || strings.EqualFold(filepath.Clean(dst), filepath.Clean(root)) {
		writeError(w, http.StatusBadRequest, "拒绝操作工作区根目录")
		return
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if err := os.Rename(src, dst); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleResearchBotFilesDelete(w http.ResponseWriter, r *http.Request) {
	var body struct {
		OwnerID string `json:"ownerId"`
		Path    string `json:"path"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	rel := strings.TrimSpace(body.Path)
	if rel == "" || rel == "." {
		writeError(w, http.StatusBadRequest, "禁止删除工作区根目录")
		return
	}
	root, err := s.resolveResearchBotWorkspaceRoot(r.Context(), body.OwnerID)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	target, err := resolveSafeWorkspaceTarget(root, rel)
	if err != nil {
		writeError(w, http.StatusForbidden, err.Error())
		return
	}
	if strings.EqualFold(filepath.Clean(target), filepath.Clean(root)) {
		writeError(w, http.StatusBadRequest, "禁止删除工作区根目录")
		return
	}
	if err := os.RemoveAll(target); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleResearchBotSeedResearchTeam(w http.ResponseWriter, r *http.Request) {
	g, err := s.researchbotEngine().SeedResearchTeam(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap, _ := s.researchbotEngine().Snapshot(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{"group": g, "snapshot": snap})
}

func (s *Server) handleResearchBotGroupWorktrees(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	g, err := eng.Store().GetGroup(r.Context(), r.PathValue("id"))
	if err != nil || g == nil {
		writeError(w, http.StatusNotFound, "未找到群聊")
		return
	}
	if strings.TrimSpace(g.RepoPath) == "" {
		writeJSON(w, http.StatusOK, map[string]any{
			"groupId":   g.ID,
			"repoPath":  "",
			"branches":  []any{},
			"worktrees": []autoresearch.WorktreeBranch{},
			"message":   "未配置本地代码仓路径",
		})
		return
	}
	list, err := autoresearch.ListWorktrees(r.Context(), g.RepoPath, eng.GroupWorktreeBaseDir(g.ID))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	branches := make([]map[string]any, 0, len(list))
	for _, wt := range list {
		intact, sha, _ := autoresearch.VerifyWorktreeFrozenIntact(g.RepoPath, wt.Path, g.FrozenPaths)
		branches = append(branches, map[string]any{
			"branch":       wt.Name,
			"name":         wt.Name,
			"path":         wt.Path,
			"head":         wt.Head,
			"isMain":       wt.IsMain,
			"dirty":        wt.Dirty,
			"changedFiles": wt.ChangedFiles,
			"frozenIntact": intact,
			"frozenSha256": sha,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"groupId":   g.ID,
		"repoPath":  g.RepoPath,
		"branches":  branches,
		"worktrees": list,
	})
}

func (s *Server) handleResearchBotGroupDiff(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	g, err := eng.Store().GetGroup(r.Context(), r.PathValue("id"))
	if err != nil || g == nil {
		writeError(w, http.StatusNotFound, "未找到群聊")
		return
	}
	if strings.TrimSpace(g.RepoPath) == "" {
		writeError(w, http.StatusBadRequest, "当前群未配置本地代码仓路径")
		return
	}
	branchName := strings.TrimSpace(r.URL.Query().Get("branch"))
	filePath := strings.TrimSpace(r.URL.Query().Get("file"))
	list, err := autoresearch.ListWorktrees(r.Context(), g.RepoPath, eng.GroupWorktreeBaseDir(g.ID))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	targetPath := g.RepoPath
	targetName := "main"
	if branchName != "" {
		for _, wt := range list {
			if wt.Name == branchName {
				targetPath = wt.Path
				targetName = wt.Name
				break
			}
		}
	} else if len(list) > 0 {
		targetPath = list[len(list)-1].Path
		targetName = list[len(list)-1].Name
	}
	diff := autoresearch.ComputeBranchDiff(r.Context(), g.RepoPath, targetPath, targetName, "", g.FrozenPaths, filePath)
	intact, sha, frozenFiles := autoresearch.VerifyWorktreeFrozenIntact(g.RepoPath, targetPath, g.FrozenPaths)
	mutableFiles := make([]string, 0, len(diff.Files))
	changes := make([]map[string]any, 0, len(diff.Files))
	totalAdditions := 0
	totalDeletions := 0
	for _, f := range diff.Files {
		totalAdditions += f.Additions
		totalDeletions += f.Deletions
		if !f.Frozen {
			mutableFiles = append(mutableFiles, f.Path)
		}
		changes = append(changes, map[string]any{
			"path":      f.Path,
			"status":    f.Status,
			"additions": f.Additions,
			"deletions": f.Deletions,
			"frozen":    f.Frozen,
		})
	}
	if frozenFiles == nil {
		frozenFiles = append([]string(nil), g.FrozenPaths...)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"groupId":           g.ID,
		"repoPath":          g.RepoPath,
		"branch":            diff.BranchName,
		"worktreePath":      diff.WorktreePath,
		"isGit":             diff.IsGit,
		"totalAdditions":    totalAdditions,
		"totalDeletions":    totalDeletions,
		"frozenIntact":      intact,
		"frozenSha256":      sha,
		"frozenFiles":       frozenFiles,
		"mutableFiles":      mutableFiles,
		"changes":           changes,
		"diffText":          diff.DiffText,
		"activeFileName":    diff.SelectedFile,
		"activeFileContent": diff.FileContent,
		"summary":           diff.Summary,
	})
}

func (s *Server) handleResearchBotGroupTerminal(w http.ResponseWriter, r *http.Request) {
	groupID := strings.TrimSpace(r.PathValue("id"))
	root, err := s.resolveResearchBotWorkspaceRoot(r.Context(), groupID)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	var req struct {
		Command string `json:"command"`
		Cwd     string `json:"cwd"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "请求体格式错误")
		return
	}
	command := strings.TrimSpace(req.Command)
	if command == "" {
		writeError(w, http.StatusBadRequest, "命令不能为空")
		return
	}
	workDir := root
	if reqCwd := strings.TrimSpace(req.Cwd); reqCwd != "" {
		if filepath.IsAbs(reqCwd) {
			if info, statErr := os.Stat(reqCwd); statErr == nil && info.IsDir() {
				cleanRoot := filepath.Clean(root)
				cleanTarget := filepath.Clean(reqCwd)
				rel, relErr := filepath.Rel(cleanRoot, cleanTarget)
				if relErr == nil && !strings.HasPrefix(rel, "..") {
					workDir = cleanTarget
				}
			}
		} else if target, relErr := resolveSafeWorkspaceTarget(root, reqCwd); relErr == nil {
			if info, statErr := os.Stat(target); statErr == nil && info.IsDir() {
				workDir = target
			}
		}
	}
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	var cmd *exec.Cmd
	if runtime.GOOS == "windows" {
		cmd = exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command)
	} else {
		cmd = exec.CommandContext(ctx, "sh", "-c", command)
	}
	cmd.Dir = workDir
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	start := time.Now()
	runErr := cmd.Run()
	durationMs := time.Since(start).Milliseconds()
	exitCode := 0
	if runErr != nil {
		if exitErr, ok := runErr.(*exec.ExitError); ok {
			exitCode = exitErr.ExitCode()
		} else if ctx.Err() == context.DeadlineExceeded {
			exitCode = 124
			if stderr.Len() == 0 {
				stderr.WriteString("命令执行超时（30s）")
			}
		} else {
			writeError(w, http.StatusInternalServerError, runErr.Error())
			return
		}
	}
	const maxOut = 128 << 10
	outStr := stdout.String()
	if len(outStr) > maxOut {
		outStr = outStr[:maxOut] + "\n... (truncated)"
	}
	errStr := stderr.String()
	if len(errStr) > maxOut {
		errStr = errStr[:maxOut] + "\n... (truncated)"
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"stdout":     outStr,
		"stderr":     errStr,
		"exitCode":   exitCode,
		"cwd":        workDir,
		"durationMs": durationMs,
	})
}

func (s *Server) handleResearchBotGroupArtifact(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	g, err := eng.Store().GetGroup(r.Context(), r.PathValue("id"))
	if err != nil || g == nil {
		writeError(w, http.StatusNotFound, "未找到群聊")
		return
	}
	rel := strings.TrimSpace(r.URL.Query().Get("path"))
	if rel == "" {
		writeError(w, http.StatusBadRequest, "缺少 path 参数")
		return
	}
	root := eng.GroupArtifactDir(g.ID)
	target, err := resolveSafeWorkspaceTarget(root, rel)
	if err != nil {
		writeError(w, http.StatusForbidden, err.Error())
		return
	}
	info, statErr := os.Stat(target)
	if statErr != nil || info.IsDir() {
		writeError(w, http.StatusNotFound, "结果文件不存在")
		return
	}
	http.ServeFile(w, r, target)
}

func (s *Server) handleResearchBotSkillsList(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	writeJSON(w, http.StatusOK, map[string]any{"skills": eng.ListInstalledSkills(r.Context())})
}

func (s *Server) handleResearchBotSkillsRead(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	file := strings.TrimSpace(r.URL.Query().Get("file"))
	skills := eng.ListInstalledSkills(r.Context())
	sk, ok := researchbot.FindSkillByRef(skills, id)
	if !ok {
		writeError(w, http.StatusNotFound, "未找到技能: "+id)
		return
	}
	resolved, content, err := researchbot.ReadSkillContent(sk, file)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"skill":   sk,
		"file":    resolved,
		"content": content,
	})
}

func (s *Server) handleResearchBotSkillsInstall(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	var body struct {
		Repo string `json:"repo"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 120*time.Second)
	defer cancel()
	pack, count, err := researchbot.InstallSkillRepo(ctx, eng.DataRoot(), body.Repo)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{
		"pack":           pack,
		"installedCount": count,
		"skills":         snap.InstalledSkills,
	})
}

func (s *Server) handleResearchBotSkillsToggle(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	var body struct {
		ID      string `json:"id"`
		Enabled *bool  `json:"enabled"`
		Pinned  *bool  `json:"pinned"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	if err := eng.SetSkillState(r.Context(), body.ID, body.Enabled, body.Pinned); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"skills": eng.ListInstalledSkills(r.Context())})
}

func (s *Server) handleResearchBotSkillsAssign(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	var body struct {
		BotID    string   `json:"botId"`
		SkillID  string   `json:"skillId"`
		Assigned *bool    `json:"assigned"`
		SkillIDs []string `json:"skillIds"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	var updated *researchbot.Bot
	var err error
	if body.SkillID != "" && body.Assigned != nil {
		updated, err = eng.ToggleSkillForBot(r.Context(), body.BotID, body.SkillID, *body.Assigned)
	} else {
		updated, err = eng.AssignBotSkills(r.Context(), body.BotID, body.SkillIDs)
	}
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{"bot": updated, "snapshot": snap})
}

func (s *Server) handleResearchBotSkillsAutoAssign(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	assignments, err := eng.AutoAssignSkillsByRole(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{"assignments": assignments, "snapshot": snap})
}

func (s *Server) handleResearchBotSkillsUninstall(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	var body struct {
		Pack string `json:"pack"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	if err := researchbot.UninstallSkillPack(eng.DataRoot(), body.Pack); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"skills": snap.InstalledSkills})
}

func (s *Server) handleResearchBotGroupRuns(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	groupID := r.PathValue("id")
	g, err := eng.Store().GetGroup(r.Context(), groupID)
	if err != nil || g == nil {
		writeError(w, http.StatusNotFound, "未找到科研课题群")
		return
	}
	runs, err := eng.Store().ListExperimentRuns(r.Context(), g.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	agg, _, _ := eng.AggregateExperimentResults(r.Context(), g.ID)
	writeJSON(w, http.StatusOK, map[string]any{
		"groupId":     g.ID,
		"runs":        runs,
		"aggregation": agg,
	})
}

func (s *Server) handleResearchBotGroupManuscript(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	groupID := r.PathValue("id")
	selectedFile := strings.TrimSpace(r.URL.Query().Get("file"))
	bundle, err := eng.InspectManuscriptBundle(r.Context(), groupID, selectedFile)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, bundle)
}

func (s *Server) handleResearchBotGroupPipeline(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	groupID := r.PathValue("id")
	g, err := eng.Store().GetGroup(r.Context(), groupID)
	if err != nil || g == nil {
		writeError(w, http.StatusNotFound, "未找到科研课题群")
		return
	}
	var body struct {
		Action        string                            `json:"action"` // set_autopilot | advance_stage | confirm_milestone | configure | post_intake_form | verify_grounding | aggregate | select_idea | save_idea_to_canvas
		AutoPilot     string                            `json:"autoPilot"`
		Stage         string                            `json:"stage"`
		Summary       string                            `json:"summary"`
		Config        map[string]any                    `json:"config"`
		IdeaID        string                            `json:"ideaId"`
		NextGoalStage string                            `json:"nextGoalStage"`
		Note          string                            `json:"note"`
		Idea          *researchbot.ResearchIdeaSaveInput `json:"idea"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	switch body.Action {
	case "set_autopilot":
		if body.AutoPilot != "full_auto" && body.AutoPilot != "milestone_gate" {
			writeError(w, http.StatusBadRequest, "autoPilot 必须为 full_auto 或 milestone_gate")
			return
		}
		g.AutoPilot = body.AutoPilot
		if err := eng.Store().SaveGroup(r.Context(), *g); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		snap, _ := eng.Snapshot(r.Context())
		eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
		writeJSON(w, http.StatusOK, map[string]any{"group": g, "snapshot": snap})
	case "confirm_milestone", "advance_stage":
		force := body.Action == "confirm_milestone"
		target := body.Stage
		if target == "" && g.PipelineMeta != nil {
			target = g.PipelineMeta.PendingMilestone
		}
		msg, _, _, err := eng.AdvancePipelineStage(r.Context(), g.ID, target, body.Summary, force)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		snap, _ := eng.Snapshot(r.Context())
		writeJSON(w, http.StatusOK, map[string]any{"message": msg, "snapshot": snap})
	case "configure":
		args := body.Config
		if args == nil {
			args = map[string]any{}
		}
		msg, _, err := eng.ConfigureResearchPipeline(r.Context(), g.ID, args)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		snap, _ := eng.Snapshot(r.Context())
		writeJSON(w, http.StatusOK, map[string]any{"message": msg, "snapshot": snap})
	case "post_intake_form":
		msg := eng.PostResearchIntakeCard(r.Context(), *g)
		writeJSON(w, http.StatusOK, map[string]any{"message": msg})
	case "verify_grounding":
		passed, issues, _, err := eng.VerifyManuscriptGrounding(r.Context(), g.ID)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		snap, _ := eng.Snapshot(r.Context())
		writeJSON(w, http.StatusOK, map[string]any{"passed": passed, "issues": issues, "snapshot": snap})
	case "aggregate":
		agg, _, err := eng.AggregateExperimentResults(r.Context(), g.ID)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"aggregation": agg})
	case "select_idea":
		msg, err := eng.SelectInnovationIdea(r.Context(), g.ID, body.IdeaID, body.NextGoalStage, body.Note, true)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		snap, _ := eng.Snapshot(r.Context())
		writeJSON(w, http.StatusOK, map[string]any{"message": msg, "snapshot": snap})
	case "save_idea_to_canvas":
		saved, err := eng.SaveCandidateToIdeaCanvas(r.Context(), g.ID, body.IdeaID, body.Idea)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"saved": saved})
	default:
		writeError(w, http.StatusBadRequest, "不支持的流水线操作: "+body.Action)
	}
}

func (s *Server) handleResearchBotGroupManuscriptImportLatex(w http.ResponseWriter, r *http.Request) {
	eng := s.researchbotEngine()
	groupID := r.PathValue("id")
	g, err := eng.Store().GetGroup(r.Context(), groupID)
	if err != nil || g == nil {
		writeError(w, http.StatusNotFound, "未找到科研课题群")
		return
	}
	wsRoot := g.WorkDir
	if strings.TrimSpace(wsRoot) == "" {
		wsRoot = researchbot.DefaultWorkspaceDir(s.cfg.DataRoot, g.ID)
	}
	msDir := filepath.Join(wsRoot, "manuscript")
	st, err := os.Stat(msDir)
	if err != nil || !st.IsDir() {
		writeError(w, http.StatusBadRequest, "尚未生成 manuscript/ 初稿目录")
		return
	}
	title := g.Name + " 初稿"
	if g.PipelineMeta != nil && strings.TrimSpace(g.PipelineMeta.TopicTitle) != "" {
		title = g.PipelineMeta.TopicTitle
	}
	svc := s.latexService()
	proj, err := svc.Create(r.Context(), title, latex.Engine("xelatex"), "main.tex")
	if err != nil {
		writeLatexError(w, err)
		return
	}
	copied := 0
	_ = filepath.Walk(msDir, func(path string, info os.FileInfo, wErr error) error {
		if wErr != nil || info == nil || info.IsDir() {
			return nil
		}
		rel, rErr := filepath.Rel(msDir, path)
		if rErr != nil {
			return nil
		}
		relSlash := filepath.ToSlash(rel)
		raw, rErr := os.ReadFile(path)
		if rErr != nil {
			return nil
		}
		if _, wErr := svc.WriteFile(r.Context(), proj.ID, relSlash, raw, ""); wErr == nil {
			copied++
		}
		return nil
	})
	if g.PipelineMeta == nil {
		g.PipelineMeta = &researchbot.ResearchPipelineMeta{}
	}
	g.PipelineMeta.LatexProjectID = proj.ID
	_ = eng.Store().SaveGroup(r.Context(), *g)
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(researchbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusCreated, map[string]any{
		"project":     proj,
		"copiedFiles": copied,
		"snapshot":    snap,
	})
}
