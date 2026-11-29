package httpapi

import (
	"net/http"
	"testing"
)

func TestGlossaryCRUDAndImport(t *testing.T) {
	frontend, handle, cfg := newTestServer(t, nil)
	bundle := &httptestServerBundle{frontend: frontend, handle: handle, cfg: cfg, token: cfg.Token}

	// Empty list initially.
	resp, payload := post(t, bundle, http.MethodGet, "/v1/glossary", "")
	if resp.StatusCode != http.StatusOK || payload["total"] != float64(0) {
		t.Fatalf("expected empty glossary, got %d %+v", resp.StatusCode, payload)
	}

	// Invalid regex rejected with 400.
	resp, _ = post(t, bundle, http.MethodPut, "/v1/glossary", `{"source":"[unclosed","target":"坏","level":"canonical","matchMode":"regex"}`)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid regex, got %d", resp.StatusCode)
	}

	// Upsert valid term.
	resp, payload = post(t, bundle, http.MethodPut, "/v1/glossary", `{"source":"CBCT","target":"CBCT","level":"preserve","matchMode":"exact","context":"dental","note":"Keep acronym"}`)
	if resp.StatusCode != http.StatusOK || payload["source"] != "CBCT" {
		t.Fatalf("upsert failed: %d %+v", resp.StatusCode, payload)
	}

	// Bulk import.
	resp, payload = post(t, bundle, http.MethodPost, "/v1/glossary/import", `{"terms":[{"source":"FDK","target":"Feldkamp-Davis-Kress 算法","level":"canonical","matchMode":"case_insensitive"},{"source":"DVH","target":"剂量体积直方图","level":"preferred"}]}`)
	if resp.StatusCode != http.StatusOK || payload["imported"] != float64(2) {
		t.Fatalf("import failed: %d %+v", resp.StatusCode, payload)
	}

	// Filter by level & query.
	resp, payload = post(t, bundle, http.MethodGet, "/v1/glossary?level=canonical&q=fdk", "")
	if resp.StatusCode != http.StatusOK || payload["total"] != float64(1) {
		t.Fatalf("filtered list failed: %d %+v", resp.StatusCode, payload)
	}

	// Delete term.
	resp, payload = post(t, bundle, http.MethodDelete, "/v1/glossary?source=DVH", "")
	if resp.StatusCode != http.StatusOK || payload["deleted"] != true {
		t.Fatalf("delete failed: %d %+v", resp.StatusCode, payload)
	}

	// Verify count is now 2.
	resp, payload = post(t, bundle, http.MethodGet, "/v1/glossary", "")
	if resp.StatusCode != http.StatusOK || payload["total"] != float64(2) {
		t.Fatalf("expected 2 remaining terms, got %d %+v", resp.StatusCode, payload)
	}
}
