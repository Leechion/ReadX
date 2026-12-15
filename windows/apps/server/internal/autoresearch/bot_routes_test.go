package autoresearch

import (
	"encoding/json"
	"os"
	"testing"
	"time"
)

func TestMergeBotRouteInputsAPIKey(t *testing.T) {
	existing := map[string]BotRouteConfig{
		string(RoleCritic):    {APIKey: "sk-critic-old"},
		string(RoleArchitect): {APIKey: "sk-arch-old"},
		string(RoleChief):     {APIKey: "sk-chief-old"},
	}
	merged := mergeBotRouteInputs(existing, map[string]BotRouteConfig{
		string(RoleCritic):    {Backend: "http-api"},
		string(RoleArchitect): {Backend: "http-api", ClearAPIKey: true},
		string(RoleChief):     {Backend: "http-api", APIKey: legacyClearAPIKeySentinel},
		string(RoleEngineer):  {Backend: "http-api", APIKey: "  sk-eng-new "},
	})
	cases := map[BotRole]string{
		RoleCritic:    "sk-critic-old",
		RoleArchitect: "",
		RoleChief:     "",
		RoleEngineer:  "sk-eng-new",
	}
	for role, want := range cases {
		got := merged[string(role)]
		if got.APIKey != want {
			t.Errorf("%s: APIKey=%q want %q", role, got.APIKey, want)
		}
		if got.ClearAPIKey {
			t.Errorf("%s: clearApiKey 不应落盘", role)
		}
	}
}

func TestBotRoutesCacheInvalidation(t *testing.T) {
	e := &LabEngine{dataRoot: t.TempDir()}
	if _, err := e.SaveBotRoutes(map[string]BotRouteConfig{string(RoleCritic): {Backend: "http-api", APIKey: "sk-one"}}); err != nil {
		t.Fatal(err)
	}
	if got := e.loadBotRoutesRaw()[string(RoleCritic)].APIKey; got != "sk-one" {
		t.Fatalf("首次读取 APIKey=%q", got)
	}
	// 调用方修改返回值不应污染缓存
	m := e.loadBotRoutesRaw()
	m[string(RoleCritic)] = BotRouteConfig{APIKey: "poison"}
	if got := e.loadBotRoutesRaw()[string(RoleCritic)].APIKey; got != "sk-one" {
		t.Fatalf("缓存被污染: %q", got)
	}
	// 外部手工编辑文件后应自动失效
	p := e.botConfigFilePath()
	b, _ := json.Marshal(map[string]BotRouteConfig{string(RoleCritic): {Backend: "http-api", APIKey: "sk-two-edited"}})
	if err := os.WriteFile(p, b, 0o600); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(p, future, future)
	if got := e.loadBotRoutesRaw()[string(RoleCritic)].APIKey; got != "sk-two-edited" {
		t.Fatalf("文件变更后未失效: %q", got)
	}
}
