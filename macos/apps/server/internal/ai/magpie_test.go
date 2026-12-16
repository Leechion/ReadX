package ai

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestMagpieProviderConfigAndRequests(t *testing.T) {
	var gotAuth string
	var gotModel string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"workbuddy/deepseek-v4.1-flash","display_name":"DeepSeek V4.1 Flash","magpie_label":"DeepSeek V4.1 Flash · WorkBuddy","owned_by":"workbuddy","reasoning":true,"reasoning_levels":["none","low","high","max"],"supported_reasoning_levels":[{"effort":"none"},{"effort":"low"},{"effort":"high"},{"effort":"max"}]},{"id":"qoder-cn/qmodel_latest","display_name":"Qwen4-Max","reasoning":true,"supported_reasoning_levels":[{"effort":"low"},{"effort":"high"},{"effort":"xhigh"}]}]}`))
		case "/v1/chat/completions":
			gotAuth = r.Header.Get("Authorization")
			var body struct {
				Model string `json:"model"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			gotModel = body.Model
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"OK"}}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	base := srv.URL + "/v1"
	cfg := Config{Provider: MagpieProvider, BaseURL: base, Model: "workbuddy/deepseek-v4.1-flash"}
	if !cfg.Ready() {
		t.Fatalf("expected Magpie config to be ready without API key")
	}
	endpoint, err := cfg.Endpoint()
	if err != nil || endpoint != base+"/chat/completions" {
		t.Fatalf("unexpected endpoint %q err=%v", endpoint, err)
	}
	models, err := MagpieModels(context.Background(), base, "")
	if err != nil || len(models) != 2 || models[0].ID != "workbuddy/deepseek-v4.1-flash" {
		t.Fatalf("unexpected Magpie models %+v err=%v", models, err)
	}
	if got := strings.Join(models[0].ReasoningLevels, ","); got != "none,low,high,max" {
		t.Fatalf("expected per-model reasoning levels from Magpie, got %q", got)
	}
	if got := strings.Join(models[1].ReasoningLevels, ","); got != "low,high,xhigh" {
		t.Fatalf("expected supported_reasoning_levels fallback, got %q", got)
	}
	answer, err := NewClient(cfg).Generate(context.Background(), "sys", "ping", 0)
	if err != nil || !strings.Contains(answer, "OK") {
		t.Fatalf("expected Magpie generation OK, got %q err=%v", answer, err)
	}
	if gotModel != "workbuddy/deepseek-v4.1-flash" {
		t.Fatalf("expected model id forwarded, got %q", gotModel)
	}
	if gotAuth != "" {
		t.Fatalf("expected no Authorization header for keyless Magpie, got %q", gotAuth)
	}

	// 留空地址时回落本机默认网关地址，并带默认模型
	def := Config{Provider: MagpieProvider}
	if !def.Ready() || def.PublicBaseURL() != MagpieDefaultBaseURL || def.ModelName() != MagpieDefaultModel {
		t.Fatalf("unexpected Magpie defaults: ready=%v base=%q model=%q", def.Ready(), def.PublicBaseURL(), def.ModelName())
	}
	if ep, err := def.Endpoint(); err != nil || ep != MagpieDefaultBaseURL+"/chat/completions" {
		t.Fatalf("unexpected default endpoint %q err=%v", ep, err)
	}
}
