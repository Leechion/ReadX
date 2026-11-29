package httpapi

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
)

// GlossaryTerm corresponds to a row in glossary_terms and translate.Term.
type GlossaryTerm struct {
	Source    string `json:"source"`
	Target    string `json:"target"`
	Level     string `json:"level"`
	MatchMode string `json:"matchMode"`
	Context   string `json:"context"`
	Note      string `json:"note"`
	UpdatedAt string `json:"updatedAt"`
}

func validateGlossaryTerm(term *GlossaryTerm) error {
	term.Source = strings.TrimSpace(term.Source)
	term.Target = strings.TrimSpace(term.Target)
	term.Context = strings.TrimSpace(term.Context)
	term.Note = strings.TrimSpace(term.Note)
	if term.Source == "" {
		return errors.New("术语原文不能为空")
	}
	if term.Target == "" {
		return errors.New("术语译文/保留词不能为空")
	}
	if len([]rune(term.Source)) > 200 || len([]rune(term.Target)) > 200 {
		return errors.New("术语原文与译文长度不能超过 200 个字符")
	}
	if len([]rune(term.Context)) > 200 || len([]rune(term.Note)) > 500 {
		return errors.New("上下文与备注过长")
	}
	switch strings.ToLower(strings.TrimSpace(term.Level)) {
	case "", "preferred":
		term.Level = "preferred"
	case "canonical", "preserve":
		term.Level = strings.ToLower(strings.TrimSpace(term.Level))
	default:
		return fmt.Errorf("无效的术语级别：%s", term.Level)
	}
	switch strings.ToLower(strings.TrimSpace(term.MatchMode)) {
	case "", "exact":
		term.MatchMode = "exact"
	case "case_insensitive", "regex":
		term.MatchMode = strings.ToLower(strings.TrimSpace(term.MatchMode))
	default:
		return fmt.Errorf("无效的匹配模式：%s", term.MatchMode)
	}
	if term.MatchMode == "regex" {
		if _, err := regexp.Compile(term.Source); err != nil {
			return fmt.Errorf("正则表达式无效：%w", err)
		}
	}
	return nil
}

func (s *Server) handleGlossary(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		s.handleGlossaryList(w, r)
	case http.MethodPut:
		s.handleGlossaryUpsert(w, r)
	case http.MethodDelete:
		s.handleGlossaryDelete(w, r)
	default:
		writeError(w, http.StatusMethodNotAllowed, "只允许 GET / PUT / DELETE")
	}
}

func (s *Server) handleGlossaryList(w http.ResponseWriter, r *http.Request) {
	q := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("q")))
	level := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("level")))
	rows, err := s.handle.QueryContext(r.Context(), `SELECT source, target, level, match_mode, context, note, updated_at FROM glossary_terms ORDER BY updated_at DESC, source COLLATE NOCASE`)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "读取术语库失败: "+err.Error())
		return
	}
	defer rows.Close()
	terms := make([]GlossaryTerm, 0)
	for rows.Next() {
		var term GlossaryTerm
		if err := rows.Scan(&term.Source, &term.Target, &term.Level, &term.MatchMode, &term.Context, &term.Note, &term.UpdatedAt); err != nil {
			writeError(w, http.StatusInternalServerError, "解析术语条目失败: "+err.Error())
			return
		}
		if level != "" && term.Level != level {
			continue
		}
		if q != "" && !strings.Contains(strings.ToLower(term.Source+" "+term.Target+" "+term.Context+" "+term.Note), q) {
			continue
		}
		terms = append(terms, term)
	}
	if err := rows.Err(); err != nil {
		writeError(w, http.StatusInternalServerError, "读取术语库失败: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"terms": terms, "total": len(terms)})
}

func (s *Server) handleGlossaryUpsert(w http.ResponseWriter, r *http.Request) {
	var term GlossaryTerm
	if err := decodeJSON(w, r, &term); err != nil {
		return
	}
	if err := validateGlossaryTerm(&term); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	term.UpdatedAt = nowStamp()
	if _, err := s.handle.ExecContext(r.Context(), `INSERT INTO glossary_terms(source, target, level, match_mode, context, note, updated_at)
		VALUES(?,?,?,?,?,?,?)
		ON CONFLICT(source) DO UPDATE SET
			source=excluded.source,
			target=excluded.target,
			level=excluded.level,
			match_mode=excluded.match_mode,
			context=excluded.context,
			note=excluded.note,
			updated_at=excluded.updated_at`,
		term.Source, term.Target, term.Level, term.MatchMode, term.Context, term.Note, term.UpdatedAt); err != nil {
		writeError(w, http.StatusInternalServerError, "保存术语失败: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, term)
}

func (s *Server) handleGlossaryDelete(w http.ResponseWriter, r *http.Request) {
	source := strings.TrimSpace(r.URL.Query().Get("source"))
	if source == "" && r.ContentLength != 0 {
		var body struct {
			Source string `json:"source"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeError(w, http.StatusBadRequest, "请求体不是有效 JSON")
			return
		}
		source = strings.TrimSpace(body.Source)
	}
	if source == "" {
		writeError(w, http.StatusBadRequest, "请指定要删除的术语原文 source")
		return
	}
	result, err := s.handle.ExecContext(r.Context(), `DELETE FROM glossary_terms WHERE source = ?`, source)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "删除术语失败: "+err.Error())
		return
	}
	affected, err := result.RowsAffected()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "检查删除结果失败: "+err.Error())
		return
	}
	if affected == 0 {
		writeError(w, http.StatusNotFound, "术语不存在")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true, "source": source})
}

func (s *Server) handleGlossaryImport(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Terms   []GlossaryTerm `json:"terms"`
		Replace bool           `json:"replace"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		return
	}
	if len(body.Terms) == 0 {
		writeError(w, http.StatusBadRequest, "terms 不能为空")
		return
	}
	if len(body.Terms) > 2000 {
		writeError(w, http.StatusBadRequest, "单次最多导入 2000 条术语")
		return
	}
	now := nowStamp()
	for idx := range body.Terms {
		if err := validateGlossaryTerm(&body.Terms[idx]); err != nil {
			writeError(w, http.StatusBadRequest, fmt.Sprintf("第 %d 条术语无效：%v", idx+1, err))
			return
		}
		body.Terms[idx].UpdatedAt = now
	}
	tx, err := s.handle.BeginTx(r.Context(), nil)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "开启事务失败: "+err.Error())
		return
	}
	defer func() { _ = tx.Rollback() }()
	if body.Replace {
		if _, err := tx.ExecContext(r.Context(), `DELETE FROM glossary_terms`); err != nil && !errors.Is(err, sql.ErrNoRows) {
			writeError(w, http.StatusInternalServerError, "清空旧术语失败: "+err.Error())
			return
		}
	}
	stmt, err := tx.PrepareContext(r.Context(), `INSERT INTO glossary_terms(source, target, level, match_mode, context, note, updated_at)
		VALUES(?,?,?,?,?,?,?)
		ON CONFLICT(source) DO UPDATE SET
			source=excluded.source,
			target=excluded.target,
			level=excluded.level,
			match_mode=excluded.match_mode,
			context=excluded.context,
			note=excluded.note,
			updated_at=excluded.updated_at`)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "准备写入术语失败: "+err.Error())
		return
	}
	defer stmt.Close()
	for _, term := range body.Terms {
		if _, err := stmt.ExecContext(r.Context(), term.Source, term.Target, term.Level, term.MatchMode, term.Context, term.Note, term.UpdatedAt); err != nil {
			writeError(w, http.StatusInternalServerError, "导入术语失败: "+err.Error())
			return
		}
	}
	if err := tx.Commit(); err != nil {
		writeError(w, http.StatusInternalServerError, "提交术语导入失败: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"imported": len(body.Terms), "replace": body.Replace})
}
