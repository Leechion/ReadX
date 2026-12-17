package httpapi

import (
	"context"
	"encoding/xml"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"cbctv2/server/internal/autoresearch"
)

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
		summary := strings.Join(strings.Fields(entry.Summary), " ")
		if r := []rune(summary); len(r) > 1600 {
			summary = string(r[:1600]) + "…"
		}
		hits = append(hits, scholarHit{
			paperCandidate: paperCandidate{Title: title, Authors: authors, Venue: "arXiv", Year: year, URL: link, Summary: summary},
			Source:         "arxiv",
			SourceID:       link,
		})
	}
	return hits, nil
}

// searchLabPapers 供 ReadX Lab（researchbot）检索 OpenAlex / Crossref / arXiv 真实文献。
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
			Summary: h.Summary,
		})
	}
	return out
}

func (s *Server) handleAutoResearchHardware(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"hardware": autoresearch.ProbeHardware(r.Context()),
	})
}
