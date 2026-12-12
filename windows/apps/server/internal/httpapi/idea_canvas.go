package httpapi

import (
	"fmt"
	"net/http"
	"strings"

	"cbctv2/server/internal/appstate"
)

const (
	ideaCanvasStateKey  = "idea_canvas"
	maxCanvasBoards     = 48
	maxCanvasNodesBoard = 500
	maxCanvasEdgesBoard = 800
	maxCanvasTitle      = 200
	maxCanvasDesc       = 600
	maxCanvasContent    = 16000
)

var validCanvasNodeKinds = map[string]bool{
	"status_region": true,
	"custom_region": true,
	"idea":          true,
	"note":          true,
	"paper":         true,
}

// IdeaCanvasState persists multi-board spatial layout for ResearchIdeas.
type IdeaCanvasState struct {
	Version       int               `json:"version"`
	ActiveBoardID string            `json:"activeBoardId"`
	Boards        []IdeaCanvasBoard `json:"boards"`
}

// IdeaCanvasBoard represents one spatial board with nodes, edges, and theme accent.
type IdeaCanvasBoard struct {
	ID          string           `json:"id"`
	Name        string           `json:"name"`
	Description string           `json:"description,omitempty"`
	Color       string           `json:"color,omitempty"`
	UpdatedAt   string           `json:"updatedAt"`
	Nodes       []IdeaCanvasNode `json:"nodes"`
	Edges       []IdeaCanvasEdge `json:"edges"`
}

// IdeaCanvasNode represents a region, pinned idea, sticky note, or paper card on a board.
type IdeaCanvasNode struct {
	ID          string   `json:"id"`
	Kind        string   `json:"kind"`
	X           float64  `json:"x"`
	Y           float64  `json:"y"`
	Width       float64  `json:"width"`
	Height      float64  `json:"height"`
	Color       string   `json:"color,omitempty"`
	Title       string   `json:"title,omitempty"`
	Collapsed   bool     `json:"collapsed,omitempty"`
	GridColumns int      `json:"gridColumns,omitempty"`
	GridRows    int      `json:"gridRows,omitempty"`
	Status      string   `json:"status,omitempty"`
	MemberIDs   []string `json:"memberIds,omitempty"`
	IdeaID      string   `json:"ideaId,omitempty"`
	Content     string   `json:"content,omitempty"`
	PaperKey    string   `json:"paperKey,omitempty"`
}

// IdeaCanvasEdge represents an optional directional link between canvas nodes.
type IdeaCanvasEdge struct {
	ID           string `json:"id"`
	Source       string `json:"source"`
	Target       string `json:"target"`
	SourceHandle string `json:"sourceHandle,omitempty"`
	TargetHandle string `json:"targetHandle,omitempty"`
	Label        string `json:"label,omitempty"`
	Kind         string `json:"kind,omitempty"`
}

func defaultIdeaCanvasState() IdeaCanvasState {
	return IdeaCanvasState{
		Version: 1,
		Boards:  []IdeaCanvasBoard{},
	}
}

func normalizeIdeaCanvasState(state *IdeaCanvasState) error {
	if state.Version <= 0 {
		state.Version = 1
	}
	if len(state.Boards) > maxCanvasBoards {
		return fmt.Errorf("画板数量上限 %d", maxCanvasBoards)
	}
	seenBoards := make(map[string]bool, len(state.Boards))
	if state.Boards == nil {
		state.Boards = []IdeaCanvasBoard{}
	}
	for bIdx := range state.Boards {
		board := &state.Boards[bIdx]
		board.ID = strings.TrimSpace(board.ID)
		if err := safekeyID(board.ID); err != nil {
			return fmt.Errorf("第 %d 个画板 id 非法: %w", bIdx+1, err)
		}
		if seenBoards[board.ID] {
			return fmt.Errorf("画板 id 重复: %s", board.ID)
		}
		seenBoards[board.ID] = true
		board.Name = strings.TrimSpace(board.Name)
		if board.Name == "" {
			board.Name = "未命名画板"
		}
		if len([]rune(board.Name)) > maxCanvasTitle {
			return fmt.Errorf("画板名称过长（上限 %d 字）", maxCanvasTitle)
		}
		if len([]rune(board.Description)) > maxCanvasDesc {
			return fmt.Errorf("画板描述过长（上限 %d 字）", maxCanvasDesc)
		}
		if len(board.Nodes) > maxCanvasNodesBoard {
			return fmt.Errorf("单个画板节点数量上限 %d", maxCanvasNodesBoard)
		}
		if len(board.Edges) > maxCanvasEdgesBoard {
			return fmt.Errorf("单个画板连线数量上限 %d", maxCanvasEdgesBoard)
		}
		if board.Nodes == nil {
			board.Nodes = []IdeaCanvasNode{}
		}
		if board.Edges == nil {
			board.Edges = []IdeaCanvasEdge{}
		}
		for nIdx := range board.Nodes {
			node := &board.Nodes[nIdx]
			node.ID = strings.TrimSpace(node.ID)
			if node.ID == "" {
				return fmt.Errorf("第 %d 个节点缺少 id", nIdx+1)
			}
			if !validCanvasNodeKinds[node.Kind] {
				return fmt.Errorf("节点 %s 的 kind 非法: %s", node.ID, node.Kind)
			}
			if node.Width <= 0 {
				node.Width = 236
			}
			if node.Height <= 0 {
				node.Height = 138
			}
			if node.GridColumns < 0 || node.GridColumns > 12 {
				node.GridColumns = 0
			}
			if node.GridRows < 0 || node.GridRows > 12 {
				node.GridRows = 0
			}
			if len([]rune(node.Title)) > maxCanvasTitle {
				return fmt.Errorf("节点 %s 标题过长", node.ID)
			}
			if len([]rune(node.Content)) > maxCanvasContent {
				return fmt.Errorf("节点 %s 正文过长（上限 %d 字）", node.ID, maxCanvasContent)
			}
			if node.Kind == "status_region" && node.Status != "" {
				if _, ok := IdeaStatuses[node.Status]; !ok {
					return fmt.Errorf("节点 %s 的 status 非法: %s", node.ID, node.Status)
				}
			}
		}
		for eIdx := range board.Edges {
			edge := &board.Edges[eIdx]
			edge.ID = strings.TrimSpace(edge.ID)
			edge.Source = strings.TrimSpace(edge.Source)
			edge.Target = strings.TrimSpace(edge.Target)
			if edge.ID == "" || edge.Source == "" || edge.Target == "" {
				return fmt.Errorf("第 %d 条连线缺少端点或 id", eIdx+1)
			}
			if len([]rune(edge.Label)) > maxCanvasTitle {
				return fmt.Errorf("连线 %s 标签过长", edge.ID)
			}
		}
		if board.UpdatedAt == "" {
			board.UpdatedAt = nowStamp()
		}
	}
	return nil
}

func (s *Server) handleIdeaCanvasGet(w http.ResponseWriter, r *http.Request) {
	state, exists, err := appstate.Load[IdeaCanvasState](r.Context(), s.appStateStore, ideaCanvasStateKey)
	if err != nil {
		if exists {
			writeError(w, http.StatusInternalServerError, "画布数据已损坏: "+err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "读取画布失败: "+err.Error())
		return
	}
	if !exists {
		writeJSON(w, http.StatusOK, defaultIdeaCanvasState())
		return
	}
	if state.Boards == nil {
		state.Boards = []IdeaCanvasBoard{}
	}
	writeJSON(w, http.StatusOK, state)
}

func (s *Server) handleIdeaCanvasPut(w http.ResponseWriter, r *http.Request) {
	var body IdeaCanvasState
	if err := decodeJSON(w, r, &body); err != nil {
		return
	}
	if err := normalizeIdeaCanvasState(&body); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := appstate.Save(r.Context(), s.appStateStore, ideaCanvasStateKey, body); err != nil {
		writeError(w, http.StatusInternalServerError, "保存画布失败: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, body)
}
