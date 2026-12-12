package httpapi

import (
	"net/http"
	"testing"
)

func TestIdeaCanvasGetAndPut(t *testing.T) {
	bundle := newS6Server(t)

	res := get(t, bundle.frontend, "/v1/idea-canvas", bundle.token)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("默认读取画布应 200，实际 %d", res.StatusCode)
	}
	initial := decode(t, res)
	if initial["version"] != float64(1) {
		t.Fatalf("默认 version 应为 1: %v", initial)
	}

	payload := `{
		"version": 1,
		"activeBoardId": "board-main",
		"boards": [{
			"id": "board-main",
			"name": "主研究画布",
			"description": "CBCT 稀疏视角重建线索",
			"color": "sage",
			"updatedAt": "2026-12-12T10:00:00Z",
			"nodes": [
				{"id": "reg-1", "kind": "status_region", "x": 40, "y": 40, "width": 500, "height": 340, "status": "Idea", "gridColumns": 2},
				{"id": "note-1", "kind": "note", "x": 600, "y": 40, "width": 220, "height": 140, "content": "Compare dual-domain loss"}
			],
			"edges": [
				{"id": "e-1", "source": "reg-1", "target": "note-1", "label": "推导"}
			]
		}]
	}`
	res, saved := post(t, bundle, http.MethodPut, "/v1/idea-canvas", payload)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("保存画布应 200，实际 %d %v", res.StatusCode, saved)
	}
	if saved["activeBoardId"] != "board-main" {
		t.Fatalf("保存结果异常: %v", saved)
	}

	badRes, _ := post(t, bundle, http.MethodPut, "/v1/idea-canvas", `{
		"version": 1,
		"activeBoardId": "b1",
		"boards": [{"id": "b1", "name": "Bad", "nodes": [{"id": "n1", "kind": "unknown"}], "edges": []}]
	}`)
	if badRes.StatusCode != http.StatusBadRequest {
		t.Fatalf("非法节点 kind 应 400，实际 %d", badRes.StatusCode)
	}
}
