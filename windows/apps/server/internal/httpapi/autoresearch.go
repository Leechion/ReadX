package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"cbctv2/server/internal/acp"
	"cbctv2/server/internal/ai"
	"cbctv2/server/internal/appstate"
	"cbctv2/server/internal/autoresearch"
	"cbctv2/server/internal/latex"
	"cbctv2/server/internal/sseio"
)

func (s *Server) autoResearchEngine() *autoresearch.LabEngine {
	s.autoResearchOnce.Do(func() {
		hooks := autoresearch.Hooks{
			AIGenerator: func() (acp.TextGenerator, string) {
				cfg, err := s.aiConfig()
				if err != nil {
					return nil, "尚未配置 AI 接口"
				}
				client := ai.NewClient(cfg)
				detail := fmt.Sprintf("ReadX AI (%s / %s)", cfg.ProviderName(), cfg.ModelName())
				return func(ctx context.Context, system, user string, temperature float64) (string, error) {
					return client.Generate(ctx, system, user, temperature)
				}, detail
			},
			BotAIGenerator: func(route autoresearch.BotRouteConfig) (acp.TextGenerator, string) {
				cfg, err := s.aiConfig()
				if err != nil {
					if strings.TrimSpace(route.APIKey) == "" {
						return nil, "尚未配置 AI 接口"
					}
					cfg = ai.Config{}
				}
				if route.Model != "" || (route.Provider != "" && route.Provider != "default") || strings.TrimSpace(route.APIKey) != "" || strings.TrimSpace(route.BaseURL) != "" {
					provider := cfg.ProviderName()
					if route.Provider != "" && route.Provider != "default" && route.Provider != "acp-cli" {
						provider = route.Provider
					}
					baseURL := cfg.BaseURL
					if strings.TrimSpace(route.BaseURL) != "" {
						baseURL = strings.TrimSpace(route.BaseURL)
					}
					model := cfg.ModelName()
					if strings.TrimSpace(route.Model) != "" {
						model = strings.TrimSpace(route.Model)
					}
					apiKey := cfg.APIKey
					if strings.TrimSpace(route.APIKey) != "" {
						apiKey = strings.TrimSpace(route.APIKey)
					}
					cfg = cfg.WithChannel(provider, baseURL, model, apiKey, cfg.ReasoningEffort)
				}
				client := ai.NewClient(cfg)
				detail := fmt.Sprintf("%s / %s", cfg.ProviderName(), cfg.ModelName())
				return func(ctx context.Context, system, user string, temperature float64) (string, error) {
					return client.Generate(ctx, system, user, temperature)
				}, detail
			},
			CreateLatexProject: func(ctx context.Context, title, mainTex, bibTex string) (string, error) {
				svc := s.latexService()
				proj, err := svc.Create(ctx, title, latex.EnginePDFLaTeX, "main.tex")
				if err != nil {
					return "", err
				}
				if _, err := svc.WriteFile(ctx, proj.ID, "main.tex", []byte(mainTex), ""); err != nil {
					return proj.ID, err
				}
				if strings.TrimSpace(bibTex) != "" {
					_, _ = svc.WriteFile(ctx, proj.ID, "references.bib", []byte(bibTex), "")
				}
				return proj.ID, nil
			},
			SyncIdeaCanvas: func(ctx context.Context, proj autoresearch.LabProject, branches []autoresearch.LabBranch) (string, error) {
				return s.syncLabBranchesToIdeaCanvas(ctx, proj, branches)
			},
			SearchPapers: func(ctx context.Context, topic, domain string, limit int) []autoresearch.PaperCard {
				return s.searchLabPapers(ctx, topic, domain, limit)
			},
			LookupLibraryDocs: func(ctx context.Context, keys []string) []autoresearch.PaperCard {
				return s.lookupLabLibraryDocs(ctx, keys)
			},
		}
		s.autoResearch = autoresearch.NewLabEngine(s.handle, s.cfg.DataRoot, hooks)
	})
	return s.autoResearch
}

func (s *Server) lookupLabLibraryDocs(ctx context.Context, keys []string) []autoresearch.PaperCard {
	out := make([]autoresearch.PaperCard, 0, len(keys))
	for _, k := range keys {
		k = strings.TrimSpace(k)
		if k == "" {
			continue
		}
		var title, venue, doi, urlStr, authorsJSON string
		var year sql.NullInt64
		err := s.handle.QueryRowContext(ctx,
			`SELECT title, authors, year, venue, doi, url FROM documents WHERE key=? OR id=? LIMIT 1`, k, k).
			Scan(&title, &authorsJSON, &year, &venue, &doi, &urlStr)
		if err != nil {
			continue
		}
		var authors []string
		_ = json.Unmarshal([]byte(authorsJSON), &authors)
		y := 0
		if year.Valid {
			y = int(year.Int64)
		}
		out = append(out, autoresearch.PaperCard{
			ID:         "LIB-" + k,
			Title:      normalizePaperTitle(title),
			Authors:    authors,
			Year:       y,
			Venue:      venue,
			DOI:        doi,
			URL:        urlStr,
			Source:     "readx-library",
			Method:     "来自 ReadX 本地精读书库",
			Limitation: "作为本课题基线或对照参考",
		})
	}
	return out
}

// searchArxiv 真实查询 arXiv Atom API（export.arxiv.org/api/query），不返回任何虚构文献。
func (s *Server) searchArxiv(ctx context.Context, q string, limit int) ([]scholarHit, error) {
	q = strings.TrimSpace(q)
	if q == "" {
		return nil, nil
	}
	if limit <= 0 || limit > 20 {
		limit = 8
	}
	getter := s.scholarFetch
	if getter == nil {
		getter = fetchPublic
	}
	endpoint := "https://export.arxiv.org/api/query?search_query=all:" + url.QueryEscape(q) + "&start=0&max_results=" + strconv.Itoa(limit)
	raw, _, err := getter(ctx, endpoint, 4<<20)
	if err != nil {
		return nil, err
	}
	var feed struct {
		Entries []struct {
			ID        string `xml:"id"`
			Title     string `xml:"title"`
			Summary   string `xml:"summary"`
			Published string `xml:"published"`
			Authors   []struct {
				Name string `xml:"name"`
			} `xml:"author"`
		} `xml:"entry"`
	}
	if err := xml.Unmarshal(raw, &feed); err != nil {
		return nil, err
	}
	hits := make([]scholarHit, 0, len(feed.Entries))
	for _, entry := range feed.Entries {
		title := strings.Join(strings.Fields(entry.Title), " ")
		if title == "" {
			continue
		}
		year := 0
		if len(entry.Published) >= 4 {
			if y, convErr := strconv.Atoi(entry.Published[:4]); convErr == nil {
				year = y
			}
		}
		authors := make([]string, 0, len(entry.Authors))
		for _, a := range entry.Authors {
			if strings.TrimSpace(a.Name) != "" {
				authors = append(authors, strings.TrimSpace(a.Name))
			}
		}
		link := strings.TrimSpace(entry.ID)
		hits = append(hits, scholarHit{
			paperCandidate: paperCandidate{Title: title, Authors: authors, Venue: "arXiv", Year: year, URL: link},
			Source:         "arxiv",
			SourceID:       link,
		})
	}
	return hits, nil
}

func (s *Server) searchLabPapers(ctx context.Context, topic, domain string, limit int) []autoresearch.PaperCard {
	q := strings.TrimSpace(topic)
	if q == "" {
		q = strings.TrimSpace(domain)
	}
	if q == "" {
		return nil
	}
	if limit <= 0 {
		limit = 8
	}
	searchCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()

	var (
		wg  sync.WaitGroup
		mu  sync.Mutex
		all []scholarHit
	)
	for _, src := range []string{"openalex", "crossref"} {
		wg.Add(1)
		go func(source string) {
			defer wg.Done()
			hits, _, err := s.searchScholar(searchCtx, source, q, 1)
			if err != nil || len(hits) == 0 {
				return
			}
			mu.Lock()
			all = append(all, hits...)
			mu.Unlock()
		}(src)
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		hits, err := s.searchArxiv(searchCtx, q, limit)
		if err != nil || len(hits) == 0 {
			return
		}
		mu.Lock()
		all = append(all, hits...)
		mu.Unlock()
	}()
	wg.Wait()

	deduped := dedupeScholar(all)
	if len(deduped) > limit {
		deduped = deduped[:limit]
	}
	out := make([]autoresearch.PaperCard, 0, len(deduped))
	for i, h := range deduped {
		out = append(out, autoresearch.PaperCard{
			ID:      fmt.Sprintf("EXT-%d", i+1),
			Title:   h.Title,
			Authors: h.Authors,
			Year:    h.Year,
			Venue:   h.Venue,
			DOI:     h.DOI,
			URL:     h.URL,
			Source:  h.Source,
		})
	}
	return out
}

func (s *Server) syncLabBranchesToIdeaCanvas(ctx context.Context, proj autoresearch.LabProject, branches []autoresearch.LabBranch) (string, error) {
	state, exists, err := appstate.Load[IdeaCanvasState](ctx, s.appStateStore, ideaCanvasStateKey)
	if err != nil && exists {
		return "", err
	}
	if !exists {
		state = defaultIdeaCanvasState()
	}
	boardID := "lab-board-" + proj.ID
	nodes := []IdeaCanvasNode{
		{
			ID:      "lab-root-" + proj.ID,
			Kind:    "note",
			X:       80,
			Y:       80,
			Width:   280,
			Height:  140,
			Color:   "amber",
			Title:   "课题目标 · " + proj.Title,
			Content: fmt.Sprintf("%s\n\n算力：%s", proj.Goal, proj.Hardware.Accelerator),
		},
	}
	edges := []IdeaCanvasEdge{}
	for idx, b := range branches {
		if b.Name == "main" {
			continue
		}
		nodeID := "lab-br-" + b.ID
		color := "blue"
		if b.Status == autoresearch.BranchWinner {
			color = "emerald"
		} else if b.Status == autoresearch.BranchPruned || b.Status == autoresearch.BranchVetoed {
			color = "rose"
		}
		nodes = append(nodes, IdeaCanvasNode{
			ID:      nodeID,
			Kind:    "note",
			X:       430,
			Y:       40 + float64(idx)*180,
			Width:   320,
			Height:  155,
			Color:   color,
			Title:   fmt.Sprintf("%s · %s", b.Name, b.Title),
			Content: fmt.Sprintf("机理：%s\n预期：%s\n副作用：%s", b.Proposal.Mechanism, b.Proposal.ExpectedGain, b.Proposal.SideEffects),
		})
		edges = append(edges, IdeaCanvasEdge{
			ID:     fmt.Sprintf("lab-edge-%s-%d", proj.ID, idx),
			Source: "lab-root-" + proj.ID,
			Target: nodeID,
			Label:  string(b.Status),
		})
	}
	board := IdeaCanvasBoard{
		ID:          boardID,
		Name:        "6-Bot Lab · " + proj.Title,
		Description: "由方案架构（Architect）同步的假说 DAG 树与分支状态",
		UpdatedAt:   nowStamp(),
		Nodes:       nodes,
		Edges:       edges,
	}
	replaced := false
	for i := range state.Boards {
		if state.Boards[i].ID == boardID {
			state.Boards[i] = board
			replaced = true
			break
		}
	}
	if !replaced {
		state.Boards = append([]IdeaCanvasBoard{board}, state.Boards...)
	}
	if state.ActiveBoardID == "" {
		state.ActiveBoardID = boardID
	}
	if err := appstate.Save(ctx, s.appStateStore, ideaCanvasStateKey, state); err != nil {
		return "", err
	}
	return boardID, nil
}

// ---- HTTP Handlers ----

func (s *Server) handleAutoResearchHardware(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"hardware":  autoresearch.ProbeHardware(r.Context()),
		"stageMeta": autoresearch.AllStages,
	})
}

func (s *Server) handleAutoResearchBackends(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"backends": s.autoResearchEngine().Backends(),
	})
}

func (s *Server) handleLabBotsConfig(w http.ResponseWriter, r *http.Request) {
	eng := s.autoResearchEngine()
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, eng.GetBotConfigState())
	case http.MethodPut:
		var body struct {
			Routes    map[string]autoresearch.BotRouteConfig `json:"routes"`
			ProjectID string                                 `json:"projectId"`
		}
		if err := decodeJSON(w, r, &body); err != nil {
			return
		}
		state, err := eng.SaveBotRoutes(body.Routes)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "保存 Bot 模型路由失败: "+err.Error())
			return
		}
		if projectID := strings.TrimSpace(body.ProjectID); projectID != "" {
			if err := eng.UpdateProjectBotRoutes(r.Context(), projectID, state.Routes); err != nil {
				status := http.StatusInternalServerError
				if errors.Is(err, sql.ErrNoRows) {
					status = http.StatusNotFound
				}
				writeError(w, status, "同步课题 Bot 路由失败: "+err.Error())
				return
			}
		}
		writeJSON(w, http.StatusOK, state)
	default:
		writeError(w, http.StatusMethodNotAllowed, "不支持的请求方法")
	}
}

func (s *Server) handleLabBotMemory(w http.ResponseWriter, r *http.Request) {
	role := autoresearch.BotRole(strings.TrimSpace(r.PathValue("role")))
	eng := s.autoResearchEngine()
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, eng.Memories().GetBundle(r.Context(), role))
	case http.MethodPut:
		var body struct {
			Markdown string `json:"markdown"`
		}
		if err := decodeJSON(w, r, &body); err != nil {
			return
		}
		if _, err := eng.Memories().WriteMarkdown(role, body.Markdown); err != nil {
			writeError(w, http.StatusInternalServerError, "保存 MEMORY.md 失败: "+err.Error())
			return
		}
		writeJSON(w, http.StatusOK, eng.Memories().GetBundle(r.Context(), role))
	default:
		writeError(w, http.StatusMethodNotAllowed, "不支持的请求方法")
	}
}

func (s *Server) handleLabBotMemoryEntry(w http.ResponseWriter, r *http.Request) {
	entryID := strings.TrimSpace(r.PathValue("entryId"))
	if entryID == "" {
		writeError(w, http.StatusBadRequest, "缺少记忆记录 id")
		return
	}
	if r.Method != http.MethodPatch {
		writeError(w, http.StatusMethodNotAllowed, "不支持的请求方法")
		return
	}
	var body struct {
		Enabled *bool  `json:"enabled"`
		Delete  bool   `json:"delete"`
		Action  string `json:"action"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		return
	}
	store := s.autoResearchEngine().Memories()
	if body.Delete || strings.EqualFold(strings.TrimSpace(body.Action), "delete") {
		if err := store.DeleteMemory(r.Context(), entryID); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				writeError(w, http.StatusNotFound, "未找到该条负结果记录")
				return
			}
			writeError(w, http.StatusInternalServerError, "删除负结果记录失败: "+err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "deleted": true, "entryId": entryID})
		return
	}
	if body.Enabled == nil {
		writeError(w, http.StatusBadRequest, "缺少 enabled 字段")
		return
	}
	if err := store.SetMemoryEnabled(r.Context(), entryID, *body.Enabled); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			writeError(w, http.StatusNotFound, "未找到该条负结果记录")
			return
		}
		writeError(w, http.StatusInternalServerError, "更新负结果记录失败: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "entryId": entryID, "enabled": *body.Enabled})
}

func (s *Server) handleLabProjectControl(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Action string `json:"action"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		return
	}
	detail, err := s.autoResearchEngine().ControlProject(r.Context(), id, body.Action)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, sql.ErrNoRows) {
			status = http.StatusNotFound
		}
		writeError(w, status, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleLabIntake(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var in autoresearch.IntakeSubmission
	if err := decodeJSON(w, r, &in); err != nil {
		return
	}
	detail, err := s.autoResearchEngine().SubmitIntake(r.Context(), id, in)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, sql.ErrNoRows) {
			status = http.StatusNotFound
		}
		writeError(w, status, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleLabIntakeConfirm(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	detail, err := s.autoResearchEngine().ConfirmIntake(r.Context(), id)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, sql.ErrNoRows) {
			status = http.StatusNotFound
		}
		writeError(w, status, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleLabBranchItem(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	branchID := strings.TrimSpace(r.PathValue("branchId"))
	eng := s.autoResearchEngine()
	switch r.Method {
	case http.MethodPatch:
		var patch autoresearch.BranchPatch
		if err := decodeJSON(w, r, &patch); err != nil {
			return
		}
		br, err := eng.UpdateBranchDetails(r.Context(), id, branchID, patch)
		if err != nil {
			status := http.StatusBadRequest
			if errors.Is(err, sql.ErrNoRows) {
				status = http.StatusNotFound
			}
			writeError(w, status, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"branch": br})
	case http.MethodDelete:
		if err := eng.DeleteBranch(r.Context(), id, branchID); err != nil {
			status := http.StatusBadRequest
			if errors.Is(err, sql.ErrNoRows) {
				status = http.StatusNotFound
			}
			writeError(w, status, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	default:
		writeError(w, http.StatusMethodNotAllowed, "不支持的请求方法")
	}
}

func (s *Server) handleLabProjects(w http.ResponseWriter, r *http.Request) {
	eng := s.autoResearchEngine()
	switch r.Method {
	case http.MethodGet:
		projects, err := eng.ListProjects(r.Context())
		if err != nil {
			writeError(w, http.StatusInternalServerError, "读取课题列表失败: "+err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"projects":  projects,
			"stageMeta": autoresearch.AllStages,
		})
	case http.MethodPost:
		var req autoresearch.CreateProjectRequest
		if err := decodeJSON(w, r, &req); err != nil {
			return
		}
		proj, err := eng.CreateProject(r.Context(), req)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSON(w, http.StatusCreated, map[string]any{"project": proj})
	default:
		writeError(w, http.StatusMethodNotAllowed, "不支持的请求方法")
	}
}

func (s *Server) handleLabProject(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	eng := s.autoResearchEngine()
	switch r.Method {
	case http.MethodGet:
		detail, err := eng.GetProjectDetail(r.Context(), id)
		if errors.Is(err, sql.ErrNoRows) {
			writeError(w, http.StatusNotFound, "未找到科研课题")
			return
		}
		if err != nil {
			writeError(w, http.StatusInternalServerError, "读取课题详情失败: "+err.Error())
			return
		}
		writeJSON(w, http.StatusOK, detail)
	case http.MethodDelete:
		if err := eng.DeleteProject(r.Context(), id); errors.Is(err, sql.ErrNoRows) {
			writeError(w, http.StatusNotFound, "未找到科研课题")
			return
		} else if err != nil {
			writeError(w, http.StatusInternalServerError, "删除课题失败: "+err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	default:
		writeError(w, http.StatusMethodNotAllowed, "不支持的请求方法")
	}
}

func (s *Server) handleLabEvents(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	eng := s.autoResearchEngine()
	if _, err := eng.GetProject(r.Context(), id); err != nil {
		writeError(w, http.StatusNotFound, "未找到科研课题")
		return
	}
	// 解析 DS-Bot 游标参数 (?after=<seq>&boot=<bootId> 或 Last-Event-ID: <boot>:<seq>)
	var afterSeq int64 = -1
	clientBoot := strings.TrimSpace(r.URL.Query().Get("boot"))
	rawCursor := strings.TrimSpace(r.URL.Query().Get("after"))
	if rawCursor == "" {
		rawCursor = strings.TrimSpace(r.Header.Get("Last-Event-ID"))
	}
	if rawCursor != "" {
		if idx := strings.LastIndex(rawCursor, ":"); idx > 0 {
			if clientBoot == "" {
				clientBoot = rawCursor[:idx]
			}
			rawCursor = rawCursor[idx+1:]
		}
		if n, err := strconv.ParseInt(rawCursor, 10, 64); err == nil && n >= 0 {
			afterSeq = n
		}
	}

	stream := sseio.Begin(w)
	bootID, currentSeq, resyncRequired, missed, events, unsub := eng.Bus().SubscribeWithCursor(id, afterSeq, clientBoot)
	defer unsub()

	stream.Send(autoresearch.LabEvent{
		Type:      "hello",
		Seq:       currentSeq,
		BootID:    bootID,
		ProjectID: id,
		Payload:   map[string]any{"resyncRequired": resyncRequired, "bootId": bootID, "seq": currentSeq},
	})
	stream.Send(autoresearch.LabEvent{
		Type:      "ready",
		Seq:       currentSeq,
		BootID:    bootID,
		ProjectID: id,
	})
	if resyncRequired {
		stream.Send(autoresearch.LabEvent{
			Type:      "resync_required",
			Seq:       currentSeq,
			BootID:    bootID,
			ProjectID: id,
		})
	} else {
		for _, m := range missed {
			stream.Send(m)
		}
	}
	if stream.Broken() {
		return
	}
	for {
		select {
		case <-r.Context().Done():
			return
		case ev, ok := <-events:
			if !ok {
				return
			}
			stream.Send(ev)
			if stream.Broken() {
				return
			}
		}
	}
}

func (s *Server) handleLabCoordination(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var req autoresearch.CoordinationActionRequest
	if err := decodeJSON(w, r, &req); err != nil {
		return
	}
	detail, err := s.autoResearchEngine().HandleCoordinationAction(r.Context(), id, req)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleLabBranches(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	detail, err := s.autoResearchEngine().GetProjectDetail(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusNotFound, "未找到科研课题")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"branches": detail.Branches})
}

func (s *Server) handleLabBranchAction(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	branchID := strings.TrimSpace(r.PathValue("branchId"))
	var body struct {
		Action string `json:"action"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		return
	}
	br, err := s.autoResearchEngine().HandleBranchAction(r.Context(), id, branchID, body.Action)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"branch": br})
}

func (s *Server) handleLabLedger(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	detail, err := s.autoResearchEngine().GetProjectDetail(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusNotFound, "未找到科研课题")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"runs":          detail.Runs,
		"latexTable":    detail.LatexTable,
		"markdownTable": detail.MarkdownTable,
	})
}

func (s *Server) handleLabExportLatex(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	latexID, latexTable, err := s.autoResearchEngine().ExportLatexToStudio(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "导出 LaTeX 表格失败: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"latexProjectId": latexID,
		"latexTable":     latexTable,
	})
}

func (s *Server) handleLabMessages(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	msgs, err := s.autoResearchEngine().Bus().ListMessages(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "读取消息流失败: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"messages": msgs})
}

func (s *Server) handleLabMention(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var req autoresearch.MentionRequest
	if err := decodeJSON(w, r, &req); err != nil {
		return
	}
	humanMsg, botReply, err := s.autoResearchEngine().HandleMention(r.Context(), id, req)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"message": humanMsg, "reply": botReply})
}

func (s *Server) handleLabApproval(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	approvalID := strings.TrimSpace(r.PathValue("approvalId"))
	var req autoresearch.ApprovalRequest
	if err := decodeJSON(w, r, &req); err != nil {
		return
	}
	detail, err := s.autoResearchEngine().HandleApproval(r.Context(), id, approvalID, req)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleLabArtifact(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	relPath := strings.TrimSpace(r.URL.Query().Get("path"))
	full, err := s.autoResearchEngine().ResolveArtifactPath(id, relPath)
	if err != nil {
		writeError(w, http.StatusNotFound, "文件不存在或路径非法")
		return
	}
	http.ServeFile(w, r, full)
}

func (s *Server) handleLabDiff(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	branchID := strings.TrimSpace(r.URL.Query().Get("branchId"))
	file := strings.TrimSpace(r.URL.Query().Get("file"))
	detail, err := s.autoResearchEngine().GetProjectDetail(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusNotFound, "未找到科研课题")
		return
	}
	var target *autoresearch.LabBranch
	for i := range detail.Branches {
		if detail.Branches[i].ID == branchID || (branchID == "" && detail.Branches[i].Name != "main") {
			target = &detail.Branches[i]
			break
		}
	}
	if target == nil && len(detail.Branches) > 0 {
		target = &detail.Branches[0]
	}
	if target == nil {
		writeError(w, http.StatusNotFound, "暂无可用分支")
		return
	}
	if file != "" {
		if _, err := autoresearch.ReadWorktreeFile(target.WorktreePath, file); err != nil {
			writeError(w, http.StatusNotFound, "文件不存在或路径非法: "+err.Error())
			return
		}
	}
	diff := autoresearch.ComputeBranchDiff(r.Context(), detail.Project, *target, file)
	writeJSON(w, http.StatusOK, diff)
}
