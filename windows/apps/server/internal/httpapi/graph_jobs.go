package httpapi

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"

	"cbctv2/server/internal/tasks"
)

func (s *Server) graphJobRegistry() *tasks.Registry {
	s.graphJobsOnce.Do(func() {
		s.graphJobs = tasks.New(tasks.Options{
			Kind: "graph-extract", MaxActive: 1, Capacity: 16,
			TTL: 30 * time.Minute, Timeout: 6 * time.Hour,
		}, nil)
	})
	return s.graphJobs
}

// handleGraphBatchJob starts a scoped extraction queue or reads/cancels its snapshot.
func (s *Server) handleGraphBatchJob(w http.ResponseWriter, r *http.Request) {
	registry := s.graphJobRegistry()
	switch r.Method {
	case http.MethodPost:
		var body struct {
			Category string   `json:"category"`
			Keys     []string `json:"keys"`
			Force    bool     `json:"force"`
		}
		if err := decodeJSON(w, r, &body); err != nil {
			return
		}
		keys := make([]string, 0, len(body.Keys))
		seen := map[string]bool{}
		for _, raw := range body.Keys {
			key, err := safeKey(strings.TrimSpace(raw), "论文键")
			if err != nil {
				writeError(w, http.StatusBadRequest, err.Error())
				return
			}
			if !seen[key] {
				seen[key] = true
				keys = append(keys, key)
			}
		}
		if len(keys) > 200 {
			writeError(w, http.StatusBadRequest, "一次最多处理 200 篇论文")
			return
		}
		allowed, _, status, err := s.graphDocumentScope(r.Context(), body.Category, strings.Join(keys, ","))
		if err != nil {
			writeError(w, status, err.Error())
			return
		}
		graph, err := s.loadGraph(r.Context())
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		pending := make([]string, 0, len(allowed))
		for key := range allowed {
			_, extracted := graph.Docs[key]
			if body.Force || !extracted {
				pending = append(pending, key)
			}
		}
		sort.Strings(pending)
		if len(pending) == 0 {
			writeError(w, http.StatusConflict, "所选范围内没有待抽取论文")
			return
		}
		snapshot, err := registry.Submit("", func(ctx context.Context, report func(int, string)) error {
			failures := []string{}
			completed := 0
			for index, key := range pending {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				_, _, _, _, extractErr := s.extractGraphDocument(ctx, key, body.Force)
				completed++
				if extractErr != nil {
					failures = append(failures, key+": "+extractErr.Error())
				}
				percent := (completed * 100) / len(pending)
				message := fmt.Sprintf("已处理 %d/%d 篇", completed, len(pending))
				if index == len(pending)-1 && len(failures) == 0 {
					message = fmt.Sprintf("已完成 %d 篇论文的图谱抽取", completed)
				}
				report(percent, message)
			}
			if len(failures) > 0 {
				if len(failures) > 4 {
					failures = append(failures[:4], fmt.Sprintf("另有 %d 篇失败", len(failures)-4))
				}
				return errors.New(strings.Join(failures, "；"))
			}
			return nil
		})
		if err != nil {
			writeError(w, http.StatusTooManyRequests, err.Error())
			return
		}
		writeJSON(w, http.StatusAccepted, snapshot)
	case http.MethodGet, http.MethodDelete:
		id, err := safeKey(strings.TrimSpace(r.PathValue("id")), "任务 id")
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		if r.Method == http.MethodDelete {
			if !registry.Cancel(id) {
				writeError(w, http.StatusConflict, "任务已经不在运行中")
				return
			}
		}
		snapshot, found := registry.Get(id)
		if !found {
			writeError(w, http.StatusNotFound, "没有这个图谱抽取任务")
			return
		}
		writeJSON(w, http.StatusOK, snapshot)
	default:
		writeError(w, http.StatusMethodNotAllowed, "不支持的任务操作")
	}
}
