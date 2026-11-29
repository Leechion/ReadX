package httpapi

import (
	"archive/zip"
	"bytes"
	"context"
	"net/http"
	"strings"
	"testing"

	"cbctv2/server/internal/latex"
)

func TestExtractConferenceBriefSanitizesAndExtractsLinks(t *testing.T) {
	raw := []byte(`<!doctype html>
<html>
<head>
  <title>ICML 2027 Call For Papers</title>
  <meta name="description" content="Official Call for Papers and Author Instructions for ICML 2027 in Rio de Janeiro." />
  <script>console.log("ignore script text should never appear in highlights");</script>
</head>
<body>
  <h1>ICML 2027 Author Guidelines & Submission Deadlines</h1>
  <p>Papers must not exceed 8 pages excluding references and impact statement.</p>
  <a href="/Conferences/2027/styles/icml2027.zip">Download ICML 2027 LaTeX Template</a>
  <a href="javascript:alert(1)">Unsafe JS Link</a>
  <a href="https://openreview.net/group?id=ICML.cc/2027/Conference">OpenReview Portal</a>
</body>
</html>`)

	brief := extractConferenceBrief(raw, "https://icml.cc/Conferences/2027/CallForPapers")
	if brief.Title != "ICML 2027 Call For Papers" {
		t.Fatalf("unexpected title: %q", brief.Title)
	}
	if !strings.Contains(brief.Description, "Rio de Janeiro") {
		t.Fatalf("unexpected description: %q", brief.Description)
	}
	if len(brief.Highlights) < 2 {
		t.Fatalf("expected highlights extracted, got %v", brief.Highlights)
	}
	for _, h := range brief.Highlights {
		if strings.Contains(h, "ignore script") {
			t.Fatalf("script content leaked into highlights: %q", h)
		}
	}
	if len(brief.Links) != 2 {
		t.Fatalf("expected 2 safe relevant links, got %+v", brief.Links)
	}
	if brief.Links[0].URL != "https://icml.cc/Conferences/2027/styles/icml2027.zip" {
		t.Fatalf("relative url not resolved cleanly: %q", brief.Links[0].URL)
	}
}

func TestImportRemoteZipToProjectAutoDetectsMainTex(t *testing.T) {
	bundle := newLatexBundle(t)
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	f1, _ := zw.Create("acl-style-files-master/acl_latex.tex")
	_, _ = f1.Write([]byte(`\documentclass[11pt]{article}\usepackage{acl}\begin{document}Hello\end{document}`))
	f2, _ := zw.Create("acl-style-files-master/acl.sty")
	_, _ = f2.Write([]byte(`% mock acl sty`))
	_ = zw.Close()

	srv := &Server{handle: bundle.handle, cfg: bundle.cfg}
	project, report, err := srv.importRemoteZipToProject(context.Background(), "ACL 2027 草稿", latex.EnginePDFLaTeX, "", buf.Bytes())
	if err != nil {
		t.Fatalf("importRemoteZipToProject failed: %v", err)
	}
	if project.MainFile != "acl_latex.tex" || report.MainFile != "acl_latex.tex" {
		t.Fatalf("expected auto-detected acl_latex.tex mainFile, got project=%q report=%q", project.MainFile, report.MainFile)
	}
	if report.Files != 2 {
		t.Fatalf("expected 2 files imported, got %d", report.Files)
	}
}

func TestConferenceEndpointsRejectInvalidAndLoopbackURLs(t *testing.T) {
	bundle := newLatexBundle(t)

	res, _ := post(t, bundle, http.MethodPost, "/v1/latex/projects/import-url", `{"title":"x","url":""}`)
	if res.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty url, got %d", res.StatusCode)
	}

	res, _ = post(t, bundle, http.MethodPost, "/v1/latex/projects/import-url", `{"title":"x","url":"http://127.0.0.1:9999/t.zip"}`)
	if res.StatusCode != http.StatusBadGateway {
		t.Fatalf("expected SSRF loopback rejection 502, got %d", res.StatusCode)
	}

	res, _ = post(t, bundle, http.MethodGet, "/v1/research/conference-template", "")
	if res.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for missing template url, got %d", res.StatusCode)
	}

	res, _ = post(t, bundle, http.MethodGet, "/v1/research/conference-brief?url=ftp://example.com", "")
	if res.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for non-http scheme, got %d", res.StatusCode)
	}
}
