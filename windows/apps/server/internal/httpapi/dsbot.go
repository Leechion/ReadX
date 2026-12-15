package httpapi

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"cbctv2/server/internal/ai"
	"cbctv2/server/internal/dsbot"
	"cbctv2/server/internal/legacy"
)

func (s *Server) dsbotEngine() *dsbot.Engine {
	s.dsbotOnce.Do(func() {
		hooks := dsbot.ExternalHooks{
			ResolveDefaultAI: func() (string, string, string, string, string, bool) {
				cfg, err := s.aiConfig()
				if err != nil || !cfg.Ready() {
					return "", "", "", "", "", false
				}
				return cfg.ProviderName(), cfg.BaseURL, cfg.ModelName(), cfg.APIKey, cfg.ReasoningEffort, true
			},
			ListReadXProviders: func(ctx context.Context) []dsbot.ProviderRecord {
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
						"method":  c.Method,
						"source":  c.Source,
					})
				}
				return out
			},
			ReadPaper: func(ctx context.Context, key string, page int, query string) (string, error) {
				var title, authors, abstract string
				err := s.handle.QueryRowContext(ctx, `SELECT title, authors, abstract FROM documents WHERE doc_key = ? OR id = ? LIMIT 1`, key, key).
					Scan(&title, &authors, &abstract)
				if err != nil {
					return "", fmt.Errorf("未找到论文: %s", key)
				}
				var sb strings.Builder
				sb.WriteString(fmt.Sprintf("Title: %s\nAuthors: %s\n", title, authors))
				if abstract != "" {
					sb.WriteString("Abstract: " + abstract + "\n")
				}
				rows, qErr := s.handle.QueryContext(ctx, `SELECT page_num, text FROM document_pages WHERE doc_key = ? ORDER BY page_num ASC LIMIT 6`, key)
				if qErr == nil {
					defer rows.Close()
					for rows.Next() {
						var p int
						var txt string
						if rows.Scan(&p, &txt) == nil {
							if page > 0 && p != page {
								continue
							}
							if len(txt) > 1600 {
								txt = txt[:1600] + "..."
							}
							sb.WriteString(fmt.Sprintf("\n[Page %d]\n%s\n", p, txt))
						}
					}
				}
				return sb.String(), nil
			},
		}
		eng, err := dsbot.NewEngine(s.handle, s.cfg.DataRoot, hooks)
		if err != nil {
			panic("init dsbot engine: " + err.Error())
		}
		eng.StartScheduler(context.Background())
		s.dsbot = eng
	})
	return s.dsbot
}

func (s *Server) handleDSBotState(w http.ResponseWriter, r *http.Request) {
	snap, err := s.dsbotEngine().Snapshot(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleDSBotEvents(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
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

	sendFrame := func(ev dsbot.SSEEvent) {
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

func (s *Server) handleDSBotBots(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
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
	bot := dsbot.Bot{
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
		PresenceStatus:   dsbot.NormalizePresenceStatus(body.PresenceStatus),
		Instructions:     body.Instructions,
		PermissionPreset: body.PermissionPreset,
		WorkDir:          body.WorkDir,
		ExtraDirs:        body.ExtraDirs,
		PrivateMode:      body.PrivateMode,
		SectionID:        body.SectionID,
		CurrentPartID:    "part_1",
		Parts:            []dsbot.ChatPart{{ID: "part_1", Title: "初始会话", CreatedAt: now}},
		CreatedAt:        now,
		UpdatedAt:        now,
	}
	if err := eng.Store().SaveBot(r.Context(), bot); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap, Timestamp: now})
	writeJSON(w, http.StatusCreated, map[string]any{"bot": bot})
}

func (s *Server) handleDSBotBotItem(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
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
		eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap})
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
		bot.PermissionPreset = v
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
		bot.PresenceStatus = dsbot.NormalizePresenceStatus(v)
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
	eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"bot": bot})
}

func (s *Server) handleDSBotStopBot(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	s.dsbotEngine().StopBot(r.Context(), id)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleDSBotGroups(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
	var body struct {
		Name       string   `json:"name"`
		Notice     string   `json:"notice"`
		Mode       string   `json:"mode"`
		AdminBotID string   `json:"adminBotId"`
		Members    []string `json:"members"`
		WorkDir    string   `json:"workDir"`
		SectionID  string   `json:"sectionId"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求体")
		return
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	id := "grp_" + strconv.FormatInt(time.Now().UnixNano(), 36)
	name := strings.TrimSpace(body.Name)
	named := name != ""
	if !named {
		name = "新建群聊"
	}
	members := body.Members
	if len(members) == 0 {
		members = []string{"chief"}
	}
	adminID := body.AdminBotID
	if adminID == "" {
		adminID = members[0]
	}
	mode := body.Mode
	if mode != "everyone" {
		mode = "admin"
	}
	workDir := strings.TrimSpace(body.WorkDir)
	if workDir == "" {
		workDir = dsbot.DefaultWorkspaceDir(s.cfg.DataRoot, id)
	} else {
		workDir = filepath.Clean(workDir)
	}
	_ = os.MkdirAll(workDir, 0o755)
	g := dsbot.Group{
		ID:               id,
		Name:             name,
		Named:            named,
		Notice:           body.Notice,
		Mode:             mode,
		AdminBotID:       adminID,
		Members:          members,
		PermissionPreset: "workspace",
		WorkDir:          workDir,
		SectionID:        body.SectionID,
		Todos:            []dsbot.GroupTodo{},
		Tasks:            []dsbot.GroupTask{},
		CurrentPartID:    "part_1",
		Parts:            []dsbot.ChatPart{{ID: "part_1", Title: "初始会话", CreatedAt: now}},
		CreatedAt:        now,
		UpdatedAt:        now,
	}
	if err := eng.Store().SaveGroup(r.Context(), g); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusCreated, map[string]any{"group": g})
}

func (s *Server) handleDSBotGroupItem(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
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
		eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap})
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
		g.PermissionPreset = v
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
		for _, item := range arr {
			if s, ok := item.(string); ok && s != "" {
				ms = append(ms, s)
			}
		}
		g.Members = ms
	}
	if err := eng.Store().SaveGroup(r.Context(), *g); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"group": g})
}

func (s *Server) handleDSBotGroupTodos(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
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
			g.Todos = append(g.Todos, dsbot.GroupTodo{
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
		var next []dsbot.GroupTodo
		for _, td := range g.Todos {
			if td.ID != body.TodoID {
				next = append(next, td)
			}
		}
		g.Todos = next
	}
	_ = eng.Store().SaveGroup(r.Context(), *g)
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"group": g})
}

func (s *Server) handleDSBotGroupGoal(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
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
		g.Goal = &dsbot.Goal{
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
	eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"group": g})
}

func (s *Server) handleDSBotSections(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
	var body dsbot.Section
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	if err := eng.Store().SaveSection(r.Context(), body); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"sections": snap.Sections})
}

func (s *Server) handleDSBotSectionDelete(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
	id := r.PathValue("id")
	if err := eng.Store().DeleteSection(r.Context(), id); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleDSBotMessages(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
	if r.Method == http.MethodGet {
		q := r.URL.Query()
		ck := dsbot.ChatKind(q.Get("chatKind"))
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
		ChatKind         dsbot.ChatKind            `json:"chatKind"`
		ChatID           string                    `json:"chatId"`
		Text             string                    `json:"text"`
		ReplyToMsgID     string                    `json:"replyToMsgId"`
		Attachments      []dsbot.MessageAttachment `json:"attachments"`
		Model            string                    `json:"model"`
		Effort           string                    `json:"effort"`
		PermissionPreset string                    `json:"permissionPreset"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求体")
		return
	}
	msg, err := eng.SendUserMessageWithOptions(r.Context(), body.ChatKind, body.ChatID, body.Text, body.ReplyToMsgID, body.Attachments, dsbot.TurnOptions{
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

func (s *Server) handleDSBotSearchMessages(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	msgs, err := s.dsbotEngine().Store().SearchMessages(r.Context(), q.Get("q"), dsbot.ChatKind(q.Get("chatKind")), q.Get("chatId"), 50)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"messages": msgs})
}

func (s *Server) handleDSBotReaction(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Emoji string `json:"emoji"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	msg, err := s.dsbotEngine().ToggleReaction(r.Context(), r.PathValue("id"), body.Emoji)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"message": msg})
}

func (s *Server) handleDSBotAnswerWidget(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Answer string `json:"answer"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	if err := s.dsbotEngine().AnswerWidget(r.Context(), r.PathValue("id"), r.PathValue("widgetId"), body.Answer); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleDSBotNewPart(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ChatKind dsbot.ChatKind `json:"chatKind"`
		ChatID   string         `json:"chatId"`
		Title    string         `json:"title"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	msg, err := s.dsbotEngine().SendUserMessage(r.Context(), body.ChatKind, body.ChatID, "/new-part", "", nil)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"message": msg})
}

func (s *Server) handleDSBotWorkAction(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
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
		_, _, _ = eng.Coord().SettleWork(r.Context(), id, "stopped", "", "用户手动取消")
	case "drop_wait":
		_ = eng.Coord().DropWait(r.Context(), body.WaitID)
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleDSBotProviders(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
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
		Models  []dsbot.ProviderModel `json:"models"`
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
	rec, err := eng.Store().SaveProvider(r.Context(), dsbot.Provider{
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
	eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"provider": rec.Provider})
}

func (s *Server) handleDSBotProviderDelete(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
	if err := eng.Store().DeleteProvider(r.Context(), r.PathValue("id")); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleDSBotProviderTest(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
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

func dsbotCacheChannelKey(kind, baseURL string) string {
	return strings.ToLower(strings.TrimSpace(kind)) + "|" + strings.TrimRight(strings.TrimSpace(baseURL), "/")
}

func dsbotMaskKey(v string) string {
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

func toProviderModels(names []string) []dsbot.ProviderModel {
	seen := map[string]bool{}
	out := make([]dsbot.ProviderModel, 0, len(names))
	for _, n := range names {
		n = strings.TrimSpace(n)
		if n == "" || seen[n] {
			continue
		}
		seen[n] = true
		out = append(out, dsbot.ProviderModel{
			ID:      n,
			Name:    n,
			Efforts: []string{"low", "medium", "high"},
		})
	}
	return out
}

func (s *Server) getCachedProviderModels(kind, baseURL string) ([]string, bool) {
	s.dsbotModelsMu.Lock()
	defer s.dsbotModelsMu.Unlock()
	if s.dsbotModelsCache == nil {
		return nil, false
	}
	list, ok := s.dsbotModelsCache[dsbotCacheChannelKey(kind, baseURL)]
	return append([]string(nil), list...), ok
}

func (s *Server) setCachedProviderModels(kind, baseURL string, models []string) {
	s.dsbotModelsMu.Lock()
	defer s.dsbotModelsMu.Unlock()
	if s.dsbotModelsCache == nil {
		s.dsbotModelsCache = map[string][]string{}
	}
	s.dsbotModelsCache[dsbotCacheChannelKey(kind, baseURL)] = append([]string(nil), models...)
}

func (s *Server) listReadXSyncedProviders(ctx context.Context) []dsbot.ProviderRecord {
	cfg, cfgErr := s.aiConfig()
	wfMap, raw, _ := s.readWorkflowMap()

	wfModelsFor := func(kind, baseURL string) []string {
		targetKey := dsbotCacheChannelKey(kind, baseURL)
		var out []string
		for _, wf := range wfMap {
			if wf.Model == "" {
				continue
			}
			if dsbotCacheChannelKey(wf.Provider, wf.BaseURL) == targetKey {
				out = append(out, wf.Model)
			}
		}
		return out
	}

	out := make([]dsbot.ProviderRecord, 0, 4)
	defaultKey := ""
	if cfgErr == nil && cfg.Ready() {
		defaultKey = dsbotCacheChannelKey(cfg.ProviderName(), cfg.PublicBaseURL())
		modelNames := []string{cfg.ModelName()}
		if cached, ok := s.getCachedProviderModels(cfg.ProviderName(), cfg.PublicBaseURL()); ok {
			modelNames = append(modelNames, cached...)
		} else if cfg.ProviderName() == "workbuddy" {
			wbCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
			if wbModels, err := ai.WorkBuddyModels(wbCtx, s.workBuddyAuthPath()); err == nil && len(wbModels) > 0 {
				s.setCachedProviderModels("workbuddy", "", wbModels)
				modelNames = append(modelNames, wbModels...)
			}
			cancel()
		}
		modelNames = append(modelNames, wfModelsFor(cfg.ProviderName(), cfg.PublicBaseURL())...)
		out = append(out, dsbot.ProviderRecord{
			Provider: dsbot.Provider{
				ID:           "readx-default",
				Name:         "ReadX 全局 AI (" + cfg.ProviderName() + ")",
				Kind:         cfg.ProviderName(),
				BaseURL:      cfg.PublicBaseURL(),
				HasKey:       true,
				APIKeyMasked: dsbotMaskKey(cfg.APIKey),
				Enabled:      true,
				ReadOnly:     true,
				Models:       toProviderModels(modelNames),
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
		chKey := dsbotCacheChannelKey(ch.kind, ch.baseURL)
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
		out = append(out, dsbot.ProviderRecord{
			Provider: dsbot.Provider{
				ID:           id,
				Name:         readXChannelDisplayName(ch.kind, ch.baseURL),
				Kind:         ch.kind,
				BaseURL:      ch.baseURL,
				HasKey:       ch.key != "",
				APIKeyMasked: dsbotMaskKey(ch.key),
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
			out = append(out, dsbot.ProviderRecord{
				Provider: dsbot.Provider{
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

func (s *Server) fetchLiveProviderModels(ctx context.Context, kind, baseURL, apiKey string, refresh bool) ([]string, error) {
	kind = strings.TrimSpace(kind)
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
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

func (s *Server) handleDSBotProvidersModels(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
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
	var writableRec *dsbot.ProviderRecord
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
	models, err := s.fetchLiveProviderModels(r.Context(), kind, baseURL, key, body.Refresh)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if writableRec != nil && (body.SaveModels || len(models) > 0) {
		writableRec.Provider.Models = toProviderModels(models)
		_, _ = eng.Store().SaveProvider(r.Context(), writableRec.Provider, key)
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"models": models, "snapshot": snap})
}

func (s *Server) handleDSBotProvidersSyncGlobal(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
	bridged := s.listReadXSyncedProviders(r.Context())
	existing, _ := eng.Store().ListProviders(r.Context())
	existingByKey := map[string]dsbot.ProviderRecord{}
	for _, rec := range existing {
		k := dsbotCacheChannelKey(rec.Kind, rec.BaseURL)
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
		k := dsbotCacheChannelKey(bp.Kind, bp.BaseURL)
		mCtx, cancel := context.WithTimeout(r.Context(), 6*time.Second)
		liveModels, _ := s.fetchLiveProviderModels(mCtx, bp.Kind, bp.BaseURL, bp.APIKey, true)
		cancel()
		models := bp.Models
		if len(liveModels) > 0 {
			models = toProviderModels(liveModels)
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
	eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"syncedCount": synced, "snapshot": snap})
}

func (s *Server) handleDSBotMemories(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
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
	eng.Bus().Publish(dsbot.SSEEvent{Type: "memory_updated", BotID: body.OwnerID, ChatID: body.OwnerID})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleDSBotMemoryEntry(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Enabled *bool `json:"enabled"`
		Delete  bool  `json:"delete"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	if err := s.dsbotEngine().Store().ToggleOrDeleteMemory(r.Context(), r.PathValue("id"), body.Enabled, body.Delete); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleDSBotMemoryRestore(w http.ResponseWriter, r *http.Request) {
	if err := s.dsbotEngine().Store().RestoreMemorySnapshot(r.Context(), r.PathValue("id")); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleDSBotSchedules(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
	var sc dsbot.Schedule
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
	eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"schedule": saved})
}

func (s *Server) handleDSBotScheduleDelete(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
	_ = eng.Store().DeleteSchedule(r.Context(), r.PathValue("id"))
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleDSBotSecrets(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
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
	eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleDSBotSecretDelete(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
	_ = eng.Store().DeleteSecret(r.Context(), r.PathValue("name"))
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleDSBotUsage(w http.ResponseWriter, r *http.Request) {
	days, _ := strconv.Atoi(r.URL.Query().Get("days"))
	if days <= 0 {
		days = 7
	}
	summary, err := s.dsbotEngine().Store().GetUsageSummary(r.Context(), days)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, summary)
}

func (s *Server) handleDSBotPrefs(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
	var prefs dsbot.TeamPrefs
	if err := json.NewDecoder(r.Body).Decode(&prefs); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	if err := eng.Store().SavePrefs(r.Context(), prefs); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"prefs": prefs})
}

func (s *Server) resolveDSBotWorkspaceRoot(ctx context.Context, ownerID string) (string, error) {
	eng := s.dsbotEngine()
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
		def := dsbot.DefaultWorkspaceDir(s.cfg.DataRoot, b.ID)
		_ = os.MkdirAll(def, 0o755)
		return def, nil
	}
	if g, _ := eng.Store().GetGroup(ctx, ownerID); g != nil {
		if strings.TrimSpace(g.WorkDir) != "" {
			clean := filepath.Clean(g.WorkDir)
			_ = os.MkdirAll(clean, 0o755)
			return clean, nil
		}
		def := dsbot.DefaultWorkspaceDir(s.cfg.DataRoot, g.ID)
		_ = os.MkdirAll(def, 0o755)
		return def, nil
	}
	def := dsbot.DefaultWorkspaceDir(s.cfg.DataRoot, ownerID)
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

func (s *Server) handleDSBotFiles(w http.ResponseWriter, r *http.Request) {
	ownerID := strings.TrimSpace(r.URL.Query().Get("ownerId"))
	if ownerID == "" {
		ownerID = strings.TrimSpace(r.URL.Query().Get("botId"))
	}
	rel := strings.TrimSpace(r.URL.Query().Get("path"))
	root, err := s.resolveDSBotWorkspaceRoot(r.Context(), ownerID)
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

func (s *Server) handleDSBotFilesWrite(w http.ResponseWriter, r *http.Request) {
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
	root, err := s.resolveDSBotWorkspaceRoot(r.Context(), body.OwnerID)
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

func (s *Server) handleDSBotFilesMkdir(w http.ResponseWriter, r *http.Request) {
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
	root, err := s.resolveDSBotWorkspaceRoot(r.Context(), body.OwnerID)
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

func (s *Server) handleDSBotFilesRename(w http.ResponseWriter, r *http.Request) {
	var body struct {
		OwnerID string `json:"ownerId"`
		From    string `json:"from"`
		To      string `json:"to"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	root, err := s.resolveDSBotWorkspaceRoot(r.Context(), body.OwnerID)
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

func (s *Server) handleDSBotFilesDelete(w http.ResponseWriter, r *http.Request) {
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
	root, err := s.resolveDSBotWorkspaceRoot(r.Context(), body.OwnerID)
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

func (s *Server) handleDSBotSeedResearchTeam(w http.ResponseWriter, r *http.Request) {
	g, err := s.dsbotEngine().SeedResearchTeam(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap, _ := s.dsbotEngine().Snapshot(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{"group": g, "snapshot": snap})
}

func (s *Server) handleDSBotSkillsList(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
	writeJSON(w, http.StatusOK, map[string]any{"skills": eng.ListInstalledSkills(r.Context())})
}

func (s *Server) handleDSBotSkillsRead(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	file := strings.TrimSpace(r.URL.Query().Get("file"))
	skills := eng.ListInstalledSkills(r.Context())
	sk, ok := dsbot.FindSkillByRef(skills, id)
	if !ok {
		writeError(w, http.StatusNotFound, "未找到技能: "+id)
		return
	}
	resolved, content, err := dsbot.ReadSkillContent(sk, file)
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

func (s *Server) handleDSBotSkillsInstall(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
	var body struct {
		Repo string `json:"repo"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 120*time.Second)
	defer cancel()
	pack, count, err := dsbot.InstallSkillRepo(ctx, eng.DataRoot(), body.Repo)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{
		"pack":           pack,
		"installedCount": count,
		"skills":         snap.InstalledSkills,
	})
}

func (s *Server) handleDSBotSkillsToggle(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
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

func (s *Server) handleDSBotSkillsAssign(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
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
	var updated *dsbot.Bot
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

func (s *Server) handleDSBotSkillsAutoAssign(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
	assignments, err := eng.AutoAssignSkillsByRole(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{"assignments": assignments, "snapshot": snap})
}

func (s *Server) handleDSBotSkillsUninstall(w http.ResponseWriter, r *http.Request) {
	eng := s.dsbotEngine()
	var body struct {
		Pack string `json:"pack"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "无效参数")
		return
	}
	if err := dsbot.UninstallSkillPack(eng.DataRoot(), body.Pack); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	snap, _ := eng.Snapshot(r.Context())
	eng.Bus().Publish(dsbot.SSEEvent{Type: "roster", Payload: snap})
	writeJSON(w, http.StatusOK, map[string]any{"skills": snap.InstalledSkills})
}
