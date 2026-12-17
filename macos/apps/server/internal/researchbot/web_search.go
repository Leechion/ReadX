package researchbot

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

type AcademicPaperHit struct {
	Title     string `json:"title"`
	Authors   string `json:"authors,omitempty"`
	Year      int    `json:"year,omitempty"`
	Venue     string `json:"venue,omitempty"`
	DOI       string `json:"doi,omitempty"`
	ArxivID   string `json:"arxivId,omitempty"`
	URL       string `json:"url,omitempty"`
	PDFURL    string `json:"pdfUrl,omitempty"`
	Citations int    `json:"citations,omitempty"`
	Abstract  string `json:"abstract,omitempty"`
	Source    string `json:"source"`
}

type WebSearchHit struct {
	Title   string `json:"title"`
	URL     string `json:"url"`
	Snippet string `json:"snippet,omitempty"`
	Source  string `json:"source"`
}

var (
	researchbotWebHTTPClient = &http.Client{
		Timeout: 20 * time.Second,
		Transport: &http.Transport{
			Proxy: http.ProxyFromEnvironment,
		},
	}
	htmlScriptRe = regexp.MustCompile(`(?is)<(script|style|noscript|svg)[^>]*>.*?</(script|style|noscript|svg)>`)
	htmlTagRe    = regexp.MustCompile(`(?s)<[^>]+>`)
	multiSpaceRe = regexp.MustCompile(`[ \t\r\f\v]+`)
	multiNLRe    = regexp.MustCompile(`\n{3,}`)
	ddgLinkRe    = regexp.MustCompile(`(?is)<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>(.*?)</a>`)
	ddgSnipRe    = regexp.MustCompile(`(?is)<(?:a|div)[^>]+class="[^"]*result__snippet[^"]*"[^>]*>(.*?)</(?:a|div)>`)
)

func clipText(s string, maxRunes int) string {
	s = strings.TrimSpace(multiSpaceRe.ReplaceAllString(strings.ReplaceAll(s, "\n", " "), " "))
	r := []rune(s)
	if len(r) > maxRunes {
		return string(r[:maxRunes]) + "…"
	}
	return s
}

func stripHTMLText(raw string) string {
	clean := htmlScriptRe.ReplaceAllString(raw, " ")
	clean = strings.ReplaceAll(clean, "<br>", "\n")
	clean = strings.ReplaceAll(clean, "<br/>", "\n")
	clean = strings.ReplaceAll(clean, "</p>", "\n")
	clean = strings.ReplaceAll(clean, "</div>", "\n")
	clean = strings.ReplaceAll(clean, "</li>", "\n")
	clean = htmlTagRe.ReplaceAllString(clean, " ")
	clean = html.UnescapeString(clean)
	lines := strings.Split(clean, "\n")
	out := make([]string, 0, len(lines))
	for _, line := range lines {
		t := strings.TrimSpace(multiSpaceRe.ReplaceAllString(line, " "))
		if t != "" {
			out = append(out, t)
		}
	}
	return multiNLRe.ReplaceAllString(strings.Join(out, "\n"), "\n\n")
}

// SearchAcademicPapers queries arXiv, OpenAlex, and Crossref in parallel (zero API key required).
func SearchAcademicPapers(ctx context.Context, query, source string, limit, yearFrom int) ([]AcademicPaperHit, []string) {
	query = strings.TrimSpace(query)
	if query == "" {
		return nil, []string{"query 不能为空"}
	}
	if limit <= 0 {
		limit = 8
	}
	if limit > 20 {
		limit = 20
	}
	src := strings.ToLower(strings.TrimSpace(source))
	if src == "" {
		src = "all"
	}

	var mu sync.Mutex
	var hits []AcademicPaperHit
	var errs []string
	var wg sync.WaitGroup

	run := func(name string, fn func() ([]AcademicPaperHit, error)) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			res, err := fn()
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				errs = append(errs, fmt.Sprintf("%s: %v", name, err))
				return
			}
			hits = append(hits, res...)
		}()
	}

	perSrc := limit
	if src == "all" {
		perSrc = max(5, (limit+1)/2)
	}
	if src == "all" || src == "arxiv" {
		run("arXiv", func() ([]AcademicPaperHit, error) { return searchArxiv(ctx, query, perSrc, yearFrom) })
	}
	if src == "all" || src == "openalex" {
		run("OpenAlex", func() ([]AcademicPaperHit, error) { return searchOpenAlex(ctx, query, perSrc, yearFrom) })
	}
	if src == "all" || src == "crossref" {
		run("Crossref", func() ([]AcademicPaperHit, error) { return searchCrossref(ctx, query, perSrc, yearFrom) })
	}
	wg.Wait()

	// Deduplicate by normalized DOI or title
	seen := map[string]bool{}
	deduped := make([]AcademicPaperHit, 0, len(hits))
	for _, h := range hits {
		key := strings.ToLower(strings.TrimSpace(h.DOI))
		if key == "" {
			key = strings.ToLower(strings.TrimSpace(h.Title))
		}
		if key == "" || seen[key] {
			continue
		}
		seen[key] = true
		deduped = append(deduped, h)
		if len(deduped) >= limit {
			break
		}
	}
	return deduped, errs
}

func searchArxiv(ctx context.Context, query string, limit, yearFrom int) ([]AcademicPaperHit, error) {
	u := fmt.Sprintf("https://export.arxiv.org/api/query?search_query=all:%s&start=0&max_results=%d&sortBy=relevance&sortOrder=descending",
		url.QueryEscape(query), limit)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "ReadX-Lab-Scout/1.0")
	resp, err := researchbotWebHTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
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
			DOI string `xml:"doi"`
		} `xml:"entry"`
	}
	if err := xml.Unmarshal(body, &feed); err != nil {
		return nil, err
	}
	var out []AcademicPaperHit
	for _, e := range feed.Entries {
		year := 0
		if len(e.Published) >= 4 {
			_, _ = fmt.Sscanf(e.Published[:4], "%d", &year)
		}
		if yearFrom > 0 && year > 0 && year < yearFrom {
			continue
		}
		names := make([]string, 0, len(e.Authors))
		for i, a := range e.Authors {
			if i >= 6 {
				names = append(names, "et al.")
				break
			}
			if n := strings.TrimSpace(a.Name); n != "" {
				names = append(names, n)
			}
		}
		arxivID := strings.TrimSpace(e.ID)
		if idx := strings.LastIndex(arxivID, "/abs/"); idx >= 0 {
			arxivID = arxivID[idx+5:]
		}
		pdfURL := ""
		if arxivID != "" {
			pdfURL = "https://arxiv.org/pdf/" + arxivID + ".pdf"
		}
		out = append(out, AcademicPaperHit{
			Title:    clipText(e.Title, 220),
			Authors:  strings.Join(names, ", "),
			Year:     year,
			Venue:    "arXiv",
			DOI:      strings.TrimSpace(e.DOI),
			ArxivID:  arxivID,
			URL:      strings.TrimSpace(e.ID),
			PDFURL:   pdfURL,
			Abstract: clipText(e.Summary, 1600),
			Source:   "arxiv",
		})
	}
	return out, nil
}

func searchOpenAlex(ctx context.Context, query string, limit, yearFrom int) ([]AcademicPaperHit, error) {
	u := fmt.Sprintf("https://api.openalex.org/works?search=%s&per-page=%d", url.QueryEscape(query), limit)
	if yearFrom > 0 {
		u += fmt.Sprintf("&filter=publication_year:>=%d", yearFrom)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "ReadX-Lab-Scout/1.0 (mailto:research@readx.local)")
	resp, err := researchbotWebHTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	var decoded struct {
		Results []struct {
			Title                 string           `json:"title"`
			PublicationYear       int              `json:"publication_year"`
			DOI                   string           `json:"doi"`
			CitedByCount          int              `json:"cited_by_count"`
			AbstractInvertedIndex map[string][]int `json:"abstract_inverted_index"`
			PrimaryLocation       struct {
				LandingPageURL string `json:"landing_page_url"`
				PDFURL         string `json:"pdf_url"`
				Source         struct {
					DisplayName string `json:"display_name"`
				} `json:"source"`
			} `json:"primary_location"`
			Authorships []struct {
				Author struct {
					DisplayName string `json:"display_name"`
				} `json:"author"`
			} `json:"authorships"`
		} `json:"results"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 2<<20)).Decode(&decoded); err != nil {
		return nil, err
	}
	var out []AcademicPaperHit
	for _, item := range decoded.Results {
		if strings.TrimSpace(item.Title) == "" {
			continue
		}
		names := make([]string, 0, len(item.Authorships))
		for i, a := range item.Authorships {
			if i >= 6 {
				names = append(names, "et al.")
				break
			}
			if n := strings.TrimSpace(a.Author.DisplayName); n != "" {
				names = append(names, n)
			}
		}
		doi := strings.TrimPrefix(strings.TrimSpace(item.DOI), "https://doi.org/")
		pageURL := strings.TrimSpace(item.PrimaryLocation.LandingPageURL)
		if pageURL == "" && doi != "" {
			pageURL = "https://doi.org/" + doi
		}
		out = append(out, AcademicPaperHit{
			Title:     clipText(item.Title, 220),
			Authors:   strings.Join(names, ", "),
			Year:      item.PublicationYear,
			Venue:     strings.TrimSpace(item.PrimaryLocation.Source.DisplayName),
			DOI:       doi,
			URL:       pageURL,
			PDFURL:    strings.TrimSpace(item.PrimaryLocation.PDFURL),
			Citations: item.CitedByCount,
			Abstract:  reconstructOpenAlexAbstract(item.AbstractInvertedIndex, 1600),
			Source:    "openalex",
		})
	}
	return out, nil
}

func reconstructOpenAlexAbstract(inv map[string][]int, maxRunes int) string {
	if len(inv) == 0 {
		return ""
	}
	maxPos := -1
	for _, positions := range inv {
		for _, pos := range positions {
			if pos > maxPos && pos < 2000 {
				maxPos = pos
			}
		}
	}
	if maxPos < 0 {
		return ""
	}
	words := make([]string, maxPos+1)
	for w, positions := range inv {
		for _, pos := range positions {
			if pos >= 0 && pos <= maxPos {
				words[pos] = w
			}
		}
	}
	compact := make([]string, 0, len(words))
	for _, w := range words {
		if w != "" {
			compact = append(compact, w)
		}
	}
	return clipText(strings.Join(compact, " "), maxRunes)
}

func searchCrossref(ctx context.Context, query string, limit, yearFrom int) ([]AcademicPaperHit, error) {
	u := fmt.Sprintf("https://api.crossref.org/works?query=%s&rows=%d", url.QueryEscape(query), limit)
	if yearFrom > 0 {
		u += fmt.Sprintf("&filter=from-pub-date:%d-01-01", yearFrom)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "ReadX-Lab-Scout/1.0")
	resp, err := researchbotWebHTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	var decoded struct {
		Message struct {
			Items []struct {
				Title          []string `json:"title"`
				DOI            string   `json:"DOI"`
				URL            string   `json:"URL"`
				ContainerTitle []string `json:"container-title"`
				Abstract       string   `json:"abstract"`
				ReferencedBy   int      `json:"is-referenced-by-count"`
				PublishedPrint struct {
					DateParts [][]int `json:"date-parts"`
				} `json:"published-print"`
				PublishedOnline struct {
					DateParts [][]int `json:"date-parts"`
				} `json:"published-online"`
				Author []struct {
					Given  string `json:"given"`
					Family string `json:"family"`
				} `json:"author"`
			} `json:"items"`
		} `json:"message"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 2<<20)).Decode(&decoded); err != nil {
		return nil, err
	}
	var out []AcademicPaperHit
	for _, it := range decoded.Message.Items {
		if len(it.Title) == 0 || strings.TrimSpace(it.Title[0]) == "" {
			continue
		}
		year := 0
		if len(it.PublishedPrint.DateParts) > 0 && len(it.PublishedPrint.DateParts[0]) > 0 {
			year = it.PublishedPrint.DateParts[0][0]
		} else if len(it.PublishedOnline.DateParts) > 0 && len(it.PublishedOnline.DateParts[0]) > 0 {
			year = it.PublishedOnline.DateParts[0][0]
		}
		names := make([]string, 0, len(it.Author))
		for i, a := range it.Author {
			if i >= 6 {
				names = append(names, "et al.")
				break
			}
			full := strings.TrimSpace(a.Given + " " + a.Family)
			if full != "" {
				names = append(names, full)
			}
		}
		venue := ""
		if len(it.ContainerTitle) > 0 {
			venue = strings.TrimSpace(it.ContainerTitle[0])
		}
		out = append(out, AcademicPaperHit{
			Title:     clipText(it.Title[0], 220),
			Authors:   strings.Join(names, ", "),
			Year:      year,
			Venue:     venue,
			DOI:       strings.TrimSpace(it.DOI),
			URL:       strings.TrimSpace(it.URL),
			Citations: it.ReferencedBy,
			Abstract:  clipText(stripHTMLText(it.Abstract), 1600),
			Source:    "crossref",
		})
	}
	return out, nil
}

// SearchWeb performs general web search via DuckDuckGo HTML + GitHub repos (when relevant).
func SearchWeb(ctx context.Context, query string, limit int) ([]WebSearchHit, []string) {
	query = strings.TrimSpace(query)
	if query == "" {
		return nil, []string{"query 不能为空"}
	}
	if limit <= 0 {
		limit = 8
	}
	if limit > 15 {
		limit = 15
	}
	var hits []WebSearchHit
	var errs []string

	ddgHits, ddgErr := searchDuckDuckGoHTML(ctx, query, limit)
	if ddgErr != nil {
		errs = append(errs, "DuckDuckGo: "+ddgErr.Error())
	} else {
		hits = append(hits, ddgHits...)
	}

	if len(hits) < limit {
		ghHits, ghErr := searchGitHubRepos(ctx, query, min(4, limit-len(hits)))
		if ghErr == nil {
			hits = append(hits, ghHits...)
		}
	}
	if len(hits) > limit {
		hits = hits[:limit]
	}
	return hits, errs
}

func searchDuckDuckGoHTML(ctx context.Context, query string, limit int) ([]WebSearchHit, error) {
	u := "https://html.duckduckgo.com/html/?q=" + url.QueryEscape(query)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36")
	req.Header.Set("Accept-Language", "en-US,en;q=0.9,zh-CN;q=0.8")
	resp, err := researchbotWebHTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	rawBytes, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	page := string(rawBytes)
	links := ddgLinkRe.FindAllStringSubmatch(page, limit)
	snips := ddgSnipRe.FindAllStringSubmatch(page, limit)
	out := make([]WebSearchHit, 0, len(links))
	for i, m := range links {
		href := html.UnescapeString(strings.TrimSpace(m[1]))
		if parsed, err := url.Parse(href); err == nil {
			if uddg := parsed.Query().Get("uddg"); uddg != "" {
				href = uddg
			}
		}
		if strings.HasPrefix(href, "//") {
			href = "https:" + href
		}
		title := clipText(stripHTMLText(m[2]), 180)
		snippet := ""
		if i < len(snips) {
			snippet = clipText(stripHTMLText(snips[i][1]), 320)
		}
		if title == "" || href == "" {
			continue
		}
		out = append(out, WebSearchHit{
			Title:   title,
			URL:     href,
			Snippet: snippet,
			Source:  "duckduckgo",
		})
	}
	return out, nil
}

func searchGitHubRepos(ctx context.Context, query string, limit int) ([]WebSearchHit, error) {
	if limit <= 0 {
		return nil, nil
	}
	u := fmt.Sprintf("https://api.github.com/search/repositories?q=%s&sort=stars&order=desc&per_page=%d", url.QueryEscape(query), limit)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "ReadX-Lab-Scout/1.0")
	req.Header.Set("Accept", "application/vnd.github+json")
	resp, err := researchbotWebHTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	var decoded struct {
		Items []struct {
			FullName    string `json:"full_name"`
			HTMLURL     string `json:"html_url"`
			Description string `json:"description"`
			Stars       int    `json:"stargazers_count"`
			Language    string `json:"language"`
		} `json:"items"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 512<<10)).Decode(&decoded); err != nil {
		return nil, err
	}
	out := make([]WebSearchHit, 0, len(decoded.Items))
	for _, repo := range decoded.Items {
		out = append(out, WebSearchHit{
			Title:   fmt.Sprintf("%s (★%d · %s)", repo.FullName, repo.Stars, emptyOr(repo.Language, "Code")),
			URL:     repo.HTMLURL,
			Snippet: clipText(repo.Description, 280),
			Source:  "github",
		})
	}
	return out, nil
}

// FetchWebPage downloads a public http(s) URL and returns stripped readable text (SSRF-guarded).
func FetchWebPage(ctx context.Context, rawURL string, maxChars int) (string, error) {
	rawURL = strings.TrimSpace(rawURL)
	parsed, err := url.Parse(rawURL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return "", fmt.Errorf("仅支持合法的 http/https 网址: %s", rawURL)
	}
	host := parsed.Hostname()
	if strings.EqualFold(host, "localhost") || strings.HasSuffix(strings.ToLower(host), ".local") {
		return "", fmt.Errorf("出于安全限制禁止访问本机地址: %s", host)
	}
	if ip := net.ParseIP(host); ip != nil && (ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast()) {
		return "", fmt.Errorf("出于安全限制禁止访问内网 IP: %s", host)
	}
	if maxChars <= 0 {
		maxChars = 12000
	}
	if maxChars > 30000 {
		maxChars = 30000
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) ReadX-Lab-Scout/1.0")
	resp, err := researchbotWebHTTPClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		return "", fmt.Errorf("网页返回 HTTP %d", resp.StatusCode)
	}
	rawBytes, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if err != nil {
		return "", err
	}
	ct := strings.ToLower(resp.Header.Get("Content-Type"))
	text := string(rawBytes)
	if strings.Contains(ct, "html") || strings.Contains(strings.ToLower(text[:min(512, len(text))]), "<html") {
		text = stripHTMLText(text)
	}
	text = strings.TrimSpace(text)
	lowerURL := strings.ToLower(rawURL)
	if (strings.Contains(lowerURL, "arxiv.org/html/") || strings.Contains(lowerURL, "ar5iv.labs.arxiv.org/html/")) && len([]rune(text)) > maxChars {
		if focused := extractArxivFocusedSections(text, maxChars); focused != "" {
			return focused, nil
		}
	}
	runes := []rune(text)
	if len(runes) > maxChars {
		return string(runes[:maxChars]) + "\n... (truncated)", nil
	}
	return string(runes), nil
}

var arxivSectionHeadingRe = regexp.MustCompile(`(?im)^(?:\d+(?:\.\d+)*\.?\s+)?(abstract|introduction|ablation(?:\s+stud(?:y|ies))?|limitations?(?:\s+and\s+future\s+work)?|discussion(?:\s+and\s+limitations?)?|conclusions?(?:\s+and\s+future\s+work)?|broader\s+impact|future\s+work|failure\s+cases?)\s*$`)

// extractArxivFocusedSections extracts Abstract/Intro plus Ablation/Limitations/Discussion/Conclusion
// from long arXiv HTML full-texts so Scout sees failure modes and weaknesses instead of truncated intros.
func extractArxivFocusedSections(text string, maxChars int) string {
	locs := arxivSectionHeadingRe.FindAllStringSubmatchIndex(text, -1)
	if len(locs) == 0 {
		return ""
	}
	var sections []struct {
		name string
		body string
	}
	for i, loc := range locs {
		heading := strings.ToLower(strings.TrimSpace(text[loc[2]:loc[3]]))
		start := loc[0]
		end := len(text)
		if i+1 < len(locs) {
			end = locs[i+1][0]
		}
		// Clip overly huge blocks (e.g. if references follow conclusion without matching heading)
		body := strings.TrimSpace(text[start:end])
		if refIdx := strings.Index(strings.ToLower(body), "\nreferences\n"); refIdx > 200 {
			body = strings.TrimSpace(body[:refIdx])
		}
		sections = append(sections, struct {
			name string
			body string
		}{name: heading, body: body})
	}

	var out strings.Builder
	remaining := maxChars
	appendBlock := func(label, body string, budget int) {
		if remaining <= 200 || body == "" {
			return
		}
		if budget > remaining {
			budget = remaining
		}
		runes := []rune(body)
		if len(runes) > budget {
			body = string(runes[:budget]) + "\n…(section clipped)"
		}
		if out.Len() > 0 {
			out.WriteString("\n\n---\n\n")
		}
		out.WriteString(body)
		remaining -= len([]rune(body)) + 8
	}

	// Priority 1: Abstract + Limitations / Discussion / Failure cases / Ablation / Conclusion
	priorityOrder := []func(string) bool{
		func(n string) bool { return strings.Contains(n, "abstract") },
		func(n string) bool { return strings.Contains(n, "limitation") || strings.Contains(n, "failure") },
		func(n string) bool { return strings.Contains(n, "ablation") },
		func(n string) bool { return strings.Contains(n, "discussion") },
		func(n string) bool { return strings.Contains(n, "conclusion") || strings.Contains(n, "future") },
		func(n string) bool { return strings.Contains(n, "introduction") },
	}
	used := make([]bool, len(sections))
	for pIdx, match := range priorityOrder {
		budget := 3200
		if pIdx == 0 {
			budget = 2200
		} else if pIdx == 5 {
			budget = 2400
		}
		for i, s := range sections {
			if !used[i] && match(s.name) {
				used[i] = true
				appendBlock(s.name, s.body, budget)
			}
		}
	}
	return strings.TrimSpace(out.String())
}
