package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"cbctv2/server/internal/ai"
	"cbctv2/server/internal/harness"
	"cbctv2/server/internal/latex"
	"cbctv2/server/internal/sseio"
)

type harnessChatRequest struct {
	SessionID     string   `json:"sessionId"`
	Key           string   `json:"key"`
	PaperKey      string   `json:"paperKey"`
	ProjectID     string   `json:"projectId"`
	WorkspaceDir  string   `json:"workspaceDir"`
	FilePath      string   `json:"filePath"`
	Source        string   `json:"source"`
	ReferenceKeys []string `json:"referenceKeys"`
	Mode          string   `json:"mode"`
	AgentMode     string   `json:"agentMode"`
	Question      string   `json:"question"`
	Regenerate    bool     `json:"regenerate"`
	Scope         string   `json:"scope"`
	History       []struct {
		Role string `json:"role"`
		Text string `json:"text"`
	} `json:"history"`
}

type harnessApproveRequest struct {
	ApprovalID string `json:"approvalId"`
	Approved   bool   `json:"approved"`
	Scope      string `json:"scope"` // "once" | "session"
	Reason     string `json:"reason"`
}

type harnessUndoRequest struct {
	ProjectID    string `json:"projectId"`
	WorkspaceDir string `json:"workspaceDir"`
}

func (s *Server) harness() *harness.Engine {
	s.harnessOnce.Do(func() {
		s.harnessEngine = harness.NewEngineWithStore(s.appStateStore)
	})
	return s.harnessEngine
}

func (s *Server) resolveHarnessWorkspace(ctx context.Context, projectIDRaw, workspaceDirRaw string) (root string, label string, err error) {
	if trimmedID := strings.TrimSpace(projectIDRaw); trimmedID != "" {
		projectID, keyErr := safeKey(trimmedID, "LaTeX 项目标识")
		if keyErr != nil {
			return "", "", keyErr
		}
		service := s.latexService()
		project, getErr := service.Get(ctx, projectID)
		if getErr != nil {
			return "", "", getErr
		}
		srcDir, dirErr := service.SrcDir(projectID)
		if dirErr != nil {
			return "", "", dirErr
		}
		resolved, resErr := harness.ResolveWorkspaceRoot(srcDir)
		if resErr != nil {
			return "", "", resErr
		}
		title := strings.TrimSpace(project.Title)
		if title == "" {
			title = projectID
		}
		return resolved, title, nil
	}
	resolved, resErr := harness.ResolveWorkspaceRoot(workspaceDirRaw)
	if resErr != nil {
		return "", "", resErr
	}
	return resolved, "", nil
}

// handleHarnessChat runs the unbounded ReAct workspace tool loop over SSE.
func (s *Server) handleHarnessChat(w http.ResponseWriter, r *http.Request) {
	var body harnessChatRequest
	r.Body = http.MaxBytesReader(w, r.Body, 4<<20)
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "Harness 请求格式无效")
		return
	}
	question := strings.TrimSpace(body.Question)
	if question == "" {
		writeError(w, http.StatusBadRequest, "question 不能为空")
		return
	}

	root, label, err := s.resolveHarnessWorkspace(r.Context(), body.ProjectID, body.WorkspaceDir)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	var config ai.Config
	if strings.TrimSpace(body.ProjectID) != "" {
		config, err = s.latexAIConfig()
	} else {
		config, err = s.workflowAIConfig(WorkflowQA)
	}
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	if !config.Ready() {
		writeError(w, http.StatusServiceUnavailable, "还没配置 AI 助教的 API Key：请在 AI 设置中完成配置。")
		return
	}

	// Optional active paper context so user can cross-reference reading notes while editing code/LaTeX.
	paperContext := ""
	included, total, unit := 0, 0, "工作区文件"
	docKeyRaw := strings.TrimSpace(body.PaperKey)
	if docKeyRaw == "" {
		candidate := strings.TrimSpace(body.Key)
		if candidate != "" && !strings.HasPrefix(candidate, "harness:") && !strings.HasPrefix(candidate, "latex:") {
			docKeyRaw = candidate
		}
	}
	if docKeyRaw != "" {
		docKey, keyErr := safeKey(docKeyRaw, "论文键")
		if keyErr != nil {
			writeError(w, http.StatusBadRequest, keyErr.Error())
			return
		}
		var ctxErr error
		paperContext, included, total, unit, ctxErr = s.chatContext(r.Context(), docKey, question, body.Scope, "")
		if ctxErr != nil {
			if errors.Is(ctxErr, sql.ErrNoRows) {
				writeError(w, http.StatusNotFound, "没有这篇文档")
			} else {
				writeError(w, http.StatusInternalServerError, ctxErr.Error())
			}
			return
		}
	}

	var extraSections []string
	if projectID := strings.TrimSpace(body.ProjectID); projectID != "" {
		if ctxBlock := s.buildLatexHarnessContext(r.Context(), projectID, body.FilePath, body.Source, body.ReferenceKeys, question); ctxBlock != "" {
			extraSections = append(extraSections, ctxBlock)
		}
	}
	if paperContext != "" {
		extraSections = append(extraSections, paperContext)
	}
	combinedContext := strings.Join(extraSections, "\n\n")

	rawMode := strings.TrimSpace(body.Mode)
	if rawMode == "" {
		rawMode = body.AgentMode
	}
	mode := harness.NormalizeMode(rawMode)

	history := make([]ai.Message, 0, len(body.History))
	for _, turn := range body.History {
		if strings.TrimSpace(turn.Text) == "" {
			continue
		}
		history = append(history, ai.Message{Role: turn.Role, Content: turn.Text})
	}

	sessionID := strings.TrimSpace(body.SessionID)
	if sessionID == "" {
		sessionID = harness.NewSessionID()
	}

	out := sseio.Begin(w)
	meta := map[string]any{
		"sessionId":       sessionID,
		"provider":        config.ProviderName(),
		"model":           config.ModelName(),
		"reasoningEffort": config.ReasoningEffort,
		"workspaceRoot":   root,
		"workspaceLabel":  label,
	}
	if included > 0 {
		meta["included"] = included
		meta["total"] = total
		meta["scope"] = body.Scope
		meta["unit"] = unit
	}
	out.Send(map[string]any{"meta": meta})

	_, personaLabel, _ := detectAgentPersona(question)
	if personaLabel != "" && personaLabel != "智能体工作流" {
		out.Send(map[string]any{"agentRole": personaLabel})
	}

	s.harness().Run(r.Context(), ai.NewClient(config), config, harness.ChatRequest{
		SessionID:      sessionID,
		ProjectID:      strings.TrimSpace(body.ProjectID),
		PaperKey:       docKeyRaw,
		WorkspaceRoot:  root,
		WorkspaceLabel: label,
		Mode:           mode,
		Question:       question,
		Regenerate:     body.Regenerate,
		History:        history,
		PaperContext:   combinedContext,
	}, out.Send)
}

func (s *Server) buildLatexHarnessContext(ctx context.Context, projectID, activePathRaw, unsavedSource string, refKeys []string, question string) string {
	service := s.latexService()
	var parts []string
	_, personaLabel, personaPrompt := detectAgentPersona(question)
	if personaPrompt != "" {
		parts = append(parts, fmt.Sprintf("专家角色（%s）：%s", personaLabel, personaPrompt))
	}

	activePath := strings.TrimSpace(activePathRaw)
	if norm, err := latex.NormalizeRelative(activePath); err == nil {
		activePath = norm
	}
	if activePath != "" {
		parts = append(parts, "当前编辑器打开文件："+activePath)
		if unsavedSource != "" {
			if disk, err := service.ReadFile(ctx, projectID, activePath); err == nil && disk.Content != unsavedSource {
				parts = append(parts, "<unsaved-editor-buffer path=\""+activePath+"\">\n"+unsavedSource+"\n</unsaved-editor-buffer>")
			}
		}
	}

	if proj, err := service.Get(ctx, projectID); err == nil && proj.LastBuildID != "" {
		if build, bErr := service.Build(ctx, proj.LastBuildID); bErr == nil && build != nil && len(build.Diagnostics) > 0 {
			if rawDiag, jErr := json.Marshal(build.Diagnostics); jErr == nil {
				parts = append(parts, "<latex-build-diagnostics>\n"+string(rawDiag)+"\n</latex-build-diagnostics>")
			}
		}
	}

	if refContext, refCount, err := s.loadLibraryReferenceContext(ctx, projectID, refKeys); err == nil && refCount > 0 && refContext != "" {
		parts = append(parts, refContext)
	}
	return strings.Join(parts, "\n\n")
}

// handleHarnessApprove resolves a pending Ask-mode file write or command execution.
func (s *Server) handleHarnessApprove(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "只允许 POST")
		return
	}
	var body harnessApproveRequest
	if decodeJSON(w, r, &body) != nil {
		return
	}
	id := strings.TrimSpace(body.ApprovalID)
	if id == "" {
		writeError(w, http.StatusBadRequest, "缺少 approvalId")
		return
	}
	scope := strings.TrimSpace(body.Scope)
	if scope != "session" {
		scope = "once"
	}
	req, err := s.harness().Broker.Resolve(id, body.Approved, scope, body.Reason)
	if err != nil {
		writeError(w, http.StatusConflict, err.Error())
		return
	}
	if body.Approved && scope == "session" && req.SessionID != "" && s.harness().Sessions != nil {
		_ = s.harness().Sessions.GrantAlwaysAllow(r.Context(), req.SessionID, req.Category)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         true,
		"approvalId": id,
		"approved":   body.Approved,
		"scope":      scope,
		"alwaysAllow": s.harness().Broker.SessionGrantsSnapshot(req.SessionID),
	})
}

// handleHarnessUndo rolls back the latest Harness edit/write on the bound workspace.
func (s *Server) handleHarnessUndo(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "只允许 POST")
		return
	}
	var body harnessUndoRequest
	if decodeJSON(w, r, &body) != nil {
		return
	}
	root, _, err := s.resolveHarnessWorkspace(r.Context(), body.ProjectID, body.WorkspaceDir)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	res, err := s.harness().Undo.UndoLast(root)
	if err != nil {
		writeError(w, http.StatusConflict, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleHarnessSessions(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "只允许 GET")
		return
	}
	list, err := s.harness().Sessions.List(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"sessions": list})
}

func (s *Server) handleHarnessSession(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("sessionId"))
	if id == "" {
		writeError(w, http.StatusBadRequest, "缺少 sessionId")
		return
	}
	switch r.Method {
	case http.MethodGet:
		rec, ok, err := s.harness().Sessions.Load(r.Context(), id)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		if !ok {
			writeJSON(w, http.StatusOK, map[string]any{"exists": false, "sessionId": id})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"exists": true, "session": rec})
	case http.MethodDelete:
		if err := s.harness().Sessions.Delete(r.Context(), id); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"deleted": true, "sessionId": id})
	default:
		writeError(w, http.StatusMethodNotAllowed, "只允许 GET 或 DELETE")
	}
}
