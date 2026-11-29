package httpapi

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"strconv"
	"strings"
	"time"

	"cbctv2/server/internal/latex"
	"cbctv2/server/internal/legacy"
)

const (
	maxConferenceTemplateBytes = 32 << 20
	maxConferenceBriefBytes    = 2 << 20
)

type conferenceBriefLink struct {
	Label string `json:"label"`
	URL   string `json:"url"`
}

type conferenceBriefResponse struct {
	Title       string                `json:"title"`
	Description string                `json:"description"`
	Highlights  []string              `json:"highlights"`
	Links       []conferenceBriefLink `json:"links"`
	FinalURL    string                `json:"finalUrl"`
	FetchedAt   string                `json:"fetchedAt"`
}

var (
	stripScriptStyleRe = regexp.MustCompile(`(?is)<(?:script|style|noscript|svg)[^>]*>.*?</(?:script|style|noscript|svg)>`)
	htmlTagStripRe     = regexp.MustCompile(`(?s)<[^>]+>`)
	whitespaceCollapse = regexp.MustCompile(`\s+`)
	titleTagRe         = regexp.MustCompile(`(?is)<title[^>]*>(.*?)</title>`)
	metaDescRe         = regexp.MustCompile(`(?is)<meta[^>]+(?:name|property)=["'](?:description|og:description)["'][^>]*>`)
	metaContentRe      = regexp.MustCompile(`(?is)\bcontent=["']([^"']*)["']`)
	blockTextRe        = regexp.MustCompile(`(?is)<(?:h1|h2|h3|p|li)[^>]*>(.*?)</(?:h1|h2|h3|p|li)>`)
	anchorRe           = regexp.MustCompile(`(?is)<a[^>]+href=["']([^"'#][^"']*)["'][^>]*>(.*?)</a>`)
	linkKeywordRe      = regexp.MustCompile(`(?i)\.(?:zip|tar\.gz|tgz)\b|cfp|call|author|template|style|submit|submission|guide|date|track|arr|openreview|kit|paper`)
)

func fetchVerifiedRemoteZip(ctx context.Context, rawURL string) ([]byte, string, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return nil, "", fmt.Errorf("请提供官方模板 ZIP 链接")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return nil, "", fmt.Errorf("模板链接无效: %w", err)
	}
	if err := validateRemoteURL(parsed); err != nil {
		return nil, "", err
	}
	raw, finalURL, err := fetchPublic(ctx, trimmed, maxConferenceTemplateBytes)
	if err != nil {
		return nil, "", err
	}
	if _, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw))); err != nil {
		return nil, "", fmt.Errorf("远程链接返回的不是有效的 ZIP 压缩包")
	}
	return raw, finalURL, nil
}

func (s *Server) importRemoteZipToProject(
	ctx context.Context,
	title string,
	engine latex.Engine,
	mainFile string,
	archive []byte,
) (*latex.Project, *latex.ImportReport, error) {
	service := s.latexService()
	project, err := service.Create(ctx, title, engine, mainFile)
	if err != nil {
		return nil, nil, err
	}
	report, err := service.ImportZip(ctx, project.ID, bytes.NewReader(archive), int64(len(archive)))
	if err != nil {
		_ = service.Delete(ctx, project.ID)
		return nil, nil, err
	}
	updated, getErr := service.Get(ctx, project.ID)
	if getErr == nil && updated != nil {
		project = updated
	}
	return project, report, nil
}

// handleLatexImportURL 从官方模板 ZIP URL 下载并直接导入为新的 LaTeX Studio 项目。
func (s *Server) handleLatexImportURL(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "只允许 POST")
		return
	}
	var body struct {
		Title    string `json:"title"`
		Engine   string `json:"engine"`
		URL      string `json:"url"`
		MainFile string `json:"mainFile"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		return
	}
	rawURL := strings.TrimSpace(body.URL)
	if rawURL == "" {
		writeError(w, http.StatusBadRequest, "缺少模板 ZIP 地址")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()

	archive, finalURL, err := fetchVerifiedRemoteZip(ctx, rawURL)
	if err != nil {
		writeError(w, http.StatusBadGateway, "获取官方模板失败: "+err.Error())
		return
	}

	title := strings.TrimSpace(body.Title)
	if title == "" {
		if parsed, parseErr := url.Parse(finalURL); parseErr == nil {
			base := strings.TrimSuffix(path.Base(parsed.Path), path.Ext(parsed.Path))
			if base != "" && base != "." && base != "/" {
				title = base
			}
		}
	}
	if title == "" {
		title = "会议官方模板"
	}

	project, report, err := s.importRemoteZipToProject(
		r.Context(),
		title,
		latex.Engine(strings.TrimSpace(body.Engine)),
		strings.TrimSpace(body.MainFile),
		archive,
	)
	if err != nil {
		writeLatexError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"project":   project,
		"report":    report,
		"sourceUrl": finalURL,
	})
}

// handleConferenceTemplateDownload 代理下载官方 LaTeX 模板 ZIP，绕过跨域限制并保证标准文件名与 ZIP 校验。
func (s *Server) handleConferenceTemplateDownload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "只允许 GET")
		return
	}
	rawURL := strings.TrimSpace(r.URL.Query().Get("url"))
	if rawURL == "" {
		writeError(w, http.StatusBadRequest, "缺少模板 URL")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()

	archive, _, err := fetchVerifiedRemoteZip(ctx, rawURL)
	if err != nil {
		writeError(w, http.StatusBadGateway, "下载官方模板失败: "+err.Error())
		return
	}

	stem := legacy.SafeFileStem(strings.TrimSuffix(strings.TrimSpace(r.URL.Query().Get("filename")), ".zip"))
	if strings.TrimSpace(stem) == "" {
		stem = "conference-latex-template"
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s.zip"`, stem))
	w.Header().Set("Content-Length", strconv.Itoa(len(archive)))
	_, _ = io.Copy(w, bytes.NewReader(archive))
}

// handleConferenceBrief 拉取并摘要化会议官网 / CFP 页面的实时资讯、公告要点与相关链接。
func (s *Server) handleConferenceBrief(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "只允许 GET")
		return
	}
	rawURL := strings.TrimSpace(r.URL.Query().Get("url"))
	if rawURL == "" {
		writeError(w, http.StatusBadRequest, "缺少会议网页 URL")
		return
	}
	parsed, err := url.Parse(rawURL)
	if err != nil {
		writeError(w, http.StatusBadRequest, "会议网页地址无效")
		return
	}
	if err := validateRemoteURL(parsed); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	body, finalURL, err := fetchPublic(ctx, rawURL, maxConferenceBriefBytes)
	if err != nil {
		writeError(w, http.StatusBadGateway, "拉取会议资讯失败: "+err.Error())
		return
	}

	brief := extractConferenceBrief(body, finalURL)
	brief.FetchedAt = time.Now().Format(time.RFC3339)
	writeJSON(w, http.StatusOK, brief)
}

func cleanHTMLInlineText(raw string) string {
	text := html.UnescapeString(htmlTagStripRe.ReplaceAllString(raw, " "))
	return strings.TrimSpace(whitespaceCollapse.ReplaceAllString(text, " "))
}

func extractConferenceBrief(rawHTML []byte, baseURL string) conferenceBriefResponse {
	cleaned := stripScriptStyleRe.ReplaceAllString(string(rawHTML), " ")
	resp := conferenceBriefResponse{
		Highlights: []string{},
		Links:      []conferenceBriefLink{},
		FinalURL:   baseURL,
	}

	if m := titleTagRe.FindStringSubmatch(cleaned); len(m) > 1 {
		resp.Title = cleanHTMLInlineText(m[1])
	}
	for _, tag := range metaDescRe.FindAllString(cleaned, 4) {
		if cm := metaContentRe.FindStringSubmatch(tag); len(cm) > 1 {
			desc := cleanHTMLInlineText(cm[1])
			if desc != "" {
				resp.Description = desc
				break
			}
		}
	}

	seenText := map[string]bool{}
	for _, match := range blockTextRe.FindAllStringSubmatch(cleaned, 120) {
		if len(match) < 2 {
			continue
		}
		line := cleanHTMLInlineText(match[1])
		runeCount := len([]rune(line))
		if runeCount < 16 || runeCount > 240 || seenText[line] {
			continue
		}
		seenText[line] = true
		resp.Highlights = append(resp.Highlights, line)
		if len(resp.Highlights) >= 12 {
			break
		}
	}

	baseParsed, _ := url.Parse(baseURL)
	seenLinks := map[string]bool{}
	for _, match := range anchorRe.FindAllStringSubmatch(cleaned, 180) {
		if len(match) < 3 {
			continue
		}
		href := strings.TrimSpace(html.UnescapeString(match[1]))
		label := cleanHTMLInlineText(match[2])
		if href == "" || label == "" {
			continue
		}
		parsed, err := url.Parse(href)
		if err != nil {
			continue
		}
		if baseParsed != nil {
			parsed = baseParsed.ResolveReference(parsed)
		}
		if parsed.Scheme != "http" && parsed.Scheme != "https" {
			continue
		}
		resolved := parsed.String()
		if seenLinks[resolved] {
			continue
		}
		if !linkKeywordRe.MatchString(resolved) && !linkKeywordRe.MatchString(label) {
			continue
		}
		seenLinks[resolved] = true
		resp.Links = append(resp.Links, conferenceBriefLink{
			Label: label,
			URL:   resolved,
		})
		if len(resp.Links) >= 10 {
			break
		}
	}
	return resp
}
