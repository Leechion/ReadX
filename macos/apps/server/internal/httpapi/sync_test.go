package httpapi

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"cbctv2/server/internal/syncmerge"
)

// Exercise the sync HTTP API against real migrations on two independent
// databases: existing document IDs must survive an upsert by the partial key
// index, while new books, JSON locators, positions, text and files round-trip.
func TestSyncLibraryRoundTripWithExistingDocument(t *testing.T) {
	newDevice := func() *httptestServerBundle {
		frontend, handle, cfg := newTestServer(t, nil)
		return &httptestServerBundle{frontend: frontend, handle: handle, cfg: cfg, token: cfg.Token}
	}
	first, second := newDevice(), newDevice()
	shared := t.TempDir()
	exec := func(handle *sql.DB, query string, args ...any) {
		t.Helper()
		if _, err := handle.Exec(query, args...); err != nil {
			t.Fatal(err)
		}
	}
	readString := func(handle *sql.DB, query string, args ...any) string {
		t.Helper()
		var value string
		if err := handle.QueryRow(query, args...).Scan(&value); err != nil {
			t.Fatal(err)
		}
		return value
	}
	syncDevice := func(device *httptestServerBundle) {
		t.Helper()
		response, payload := post(t, device, http.MethodPost, "/v1/sync", `{}`)
		if response.StatusCode != http.StatusOK || payload["synced"] != true {
			t.Fatalf("sync returned %d: %v", response.StatusCode, payload)
		}
	}
	for _, device := range []*httptestServerBundle{first, second} {
		body, err := json.Marshal(map[string]string{"provider": "folder", "folderPath": shared})
		if err != nil {
			t.Fatal(err)
		}
		response, payload := post(t, device, http.MethodPut, "/v1/sync/settings", string(body))
		if response.StatusCode != http.StatusOK {
			t.Fatalf("save sync settings returned %d: %v", response.StatusCode, payload)
		}
	}

	pdf := []byte("%PDF-1.7\nsync regression fixture\n%%EOF\n")
	pdfPath := filepath.Join(first.cfg.DataRoot, "original.pdf")
	if err := os.WriteFile(pdfPath, pdf, 0o600); err != nil {
		t.Fatal(err)
	}
	exec(first.handle, `INSERT INTO documents(id,key,title,status,format,pdf_path) VALUES('first-local-id','sync-paper','Original title','reading','pdf',?)`, pdfPath)
	exec(first.handle, `INSERT INTO documents(id,key,title,format) VALUES('first-epub-id','sync-book','An EPUB','epub')`)
	exec(first.handle, `INSERT INTO document_pages(document_id,page,text) VALUES('first-local-id',1,'Page text')`)
	exec(first.handle, `INSERT INTO document_sections(document_id,ordinal,href,title,blocks_json,text) VALUES('first-epub-id',1,'chapter.xhtml','Chapter','[]','Chapter text')`)
	locator := `{"kind":"pdf","page":1,"rects":[{"x":0.1,"y":0.2,"width":0.3,"height":0.04}]}`
	position := `{"kind":"pdf","page":3}`
	exec(first.handle, `INSERT INTO annotations(id,document_id,page,kind,note,locator_json) VALUES('sync-note','first-local-id',1,'highlight','Original note',?)`, locator)
	exec(first.handle, `INSERT INTO reading_locations(document_id,location_json,updated_at) VALUES('first-local-id',?,'2026-10-27T10:00:00Z')`, position)
	// The receiving device already has this key with a different local ID.
	exec(second.handle, `INSERT INTO documents(id,key,title,status) VALUES('second-local-id','sync-paper','Original title','reading')`)
	// Empty keys are deliberately outside the unique index and outside sync.
	exec(second.handle, `INSERT INTO documents(id,key,title) VALUES('unkeyed-a','','Local A'),('unkeyed-b','','Local B')`)

	syncDevice(first)
	syncDevice(second)
	if got := readString(second.handle, `SELECT id FROM documents WHERE key='sync-paper'`); got != "second-local-id" {
		t.Fatalf("existing document ID changed: %q", got)
	}
	for query, want := range map[string]string{
		`SELECT title FROM documents WHERE key='sync-paper'`:                              "Original title",
		`SELECT note FROM annotations WHERE id='sync-note'`:                               "Original note",
		`SELECT locator_json FROM annotations WHERE id='sync-note'`:                       locator,
		`SELECT location_json FROM reading_locations WHERE document_id='second-local-id'`: position,
		`SELECT text FROM document_pages WHERE document_id='second-local-id' AND page=1`:  "Page text",
		`SELECT text FROM document_sections WHERE document_id='sync-book' AND ordinal=1`:  "Chapter text",
	} {
		if got := readString(second.handle, query); got != want {
			t.Fatalf("%s: got %q, want %q", query, got, want)
		}
	}
	receivedPath := readString(second.handle, `SELECT pdf_path FROM documents WHERE key='sync-paper'`)
	receivedPDF, err := os.ReadFile(receivedPath)
	if err != nil || string(receivedPDF) != string(pdf) {
		t.Fatalf("synchronized PDF differs: %v", err)
	}

	// Send edits back, then repeat sync to check that upserts remain idempotent.
	exec(second.handle, `UPDATE documents SET title='Edited title' WHERE key='sync-paper'`)
	exec(second.handle, `UPDATE annotations SET note='Edited note' WHERE id='sync-note'`)
	exec(second.handle, `UPDATE reading_locations SET location_json='{"kind":"pdf","page":5}',updated_at='2026-10-27T11:00:00Z' WHERE document_id='second-local-id'`)
	syncDevice(second)
	syncDevice(first)
	syncDevice(first)
	if got := readString(first.handle, `SELECT title FROM documents WHERE key='sync-paper'`); got != "Edited title" {
		t.Fatalf("document edit did not return: %q", got)
	}
	if got := readString(first.handle, `SELECT note FROM annotations WHERE id='sync-note'`); got != "Edited note" {
		t.Fatalf("note edit did not return: %q", got)
	}
	if got := readString(first.handle, `SELECT location_json FROM reading_locations WHERE document_id='first-local-id'`); got != `{"kind":"pdf","page":5}` {
		t.Fatalf("reading position edit did not return: %q", got)
	}
	var count int
	if err := second.handle.QueryRow(`SELECT count(*) FROM documents WHERE key<>''`).Scan(&count); err != nil || count != 2 {
		t.Fatalf("repeated sync duplicated documents: count=%d, err=%v", count, err)
	}
}

func TestApplySyncLibraryMetaPreservesUnmergedAndNewerLocalEntries(t *testing.T) {
	_, handle, _ := newTestServer(t, nil)
	localMeta := map[string]DocumentMeta{
		"local-only": {Key: "local-only", Favorite: true, Tags: []string{"ct"}, Updated: "2026-11-29T10:00:00Z"},
		"shared-doc": {Key: "shared-doc", Favorite: true, Tags: []string{"local-tag"}, Updated: "2026-11-29T11:00:00Z"},
	}
	rawMeta, _ := json.Marshal(localMeta)
	if _, err := handle.Exec(`INSERT INTO app_state(key,value_json,updated_at) VALUES('documents.meta',?, '2026-11-29T11:00:00Z') ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json`, string(rawMeta)); err != nil {
		t.Fatal(err)
	}
	localCats, _ := json.Marshal([]Category{{ID: "shelf-local", Name: "LocalShelf", Color: "sky", Order: 2}})
	if _, err := handle.Exec(`INSERT INTO app_state(key,value_json,updated_at) VALUES('library.categories',?, '2026-11-29T11:00:00Z') ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json`, string(localCats)); err != nil {
		t.Fatal(err)
	}

	remoteMeta, _ := json.Marshal(DocumentMeta{Key: "shared-doc", Tags: []string{"remote-tag"}, Updated: "2026-11-29T09:00:00Z"})
	remoteCat, _ := json.Marshal(Category{Name: "RemoteShelf", Color: "amber", Order: 1})
	merged := map[string][]syncmerge.Version{
		"meta/shared-doc":      {{Value: remoteMeta}},
		"category/RemoteShelf": {{Value: remoteCat}},
	}
	tx, err := handle.Begin()
	if err != nil {
		t.Fatal(err)
	}
	if err := applySyncLibraryMeta(t.Context(), tx, merged); err != nil {
		_ = tx.Rollback()
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}

	var gotMetaRaw string
	if err := handle.QueryRow(`SELECT value_json FROM app_state WHERE key='documents.meta'`).Scan(&gotMetaRaw); err != nil {
		t.Fatal(err)
	}
	var gotMeta map[string]DocumentMeta
	if err := json.Unmarshal([]byte(gotMetaRaw), &gotMeta); err != nil {
		t.Fatal(err)
	}
	if !gotMeta["local-only"].Favorite {
		t.Fatalf("expected local-only meta preserved, got %+v", gotMeta)
	}
	if !gotMeta["shared-doc"].Favorite || len(gotMeta["shared-doc"].Tags) != 2 {
		t.Fatalf("expected merged tags and favorite preserved, got %+v", gotMeta["shared-doc"])
	}

	var gotCatsRaw string
	if err := handle.QueryRow(`SELECT value_json FROM app_state WHERE key='library.categories'`).Scan(&gotCatsRaw); err != nil {
		t.Fatal(err)
	}
	var gotCats []Category
	if err := json.Unmarshal([]byte(gotCatsRaw), &gotCats); err != nil {
		t.Fatal(err)
	}
	if len(gotCats) != 2 {
		t.Fatalf("expected both local and remote categories preserved, got %+v", gotCats)
	}
}
