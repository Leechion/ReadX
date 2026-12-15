package autoresearch

import (
	"context"
	"testing"
)

func TestPublishDerivesThreadScope(t *testing.T) {
	eng, _ := newLabEngine(t, mockLabHooks())
	ctx := context.Background()
	bus := eng.Bus()
	proj, err := eng.CreateProject(ctx, CreateProjectRequest{Goal: "作用域派生测试"})
	if err != nil {
		t.Fatal(err)
	}
	pid := proj.ID
	baseRoom, err := bus.ListMessagesByScope(ctx, pid, MessageScopeRoom)
	if err != nil {
		t.Fatal(err)
	}

	roomEnv, err := bus.Publish(ctx, BotEnvelope{ProjectID: pid, Sender: RoleChief, Kind: "brief", Summary: "room msg"})
	if err != nil {
		t.Fatal(err)
	}
	if roomEnv.Scope != MessageScopeRoom {
		t.Fatalf("无 ThreadID 应派生为 room，got %q", roomEnv.Scope)
	}
	thrEnv, err := bus.Publish(ctx, BotEnvelope{ProjectID: pid, ThreadID: "t1", Sender: RoleCritic, Kind: "critique", Summary: "thread msg"})
	if err != nil {
		t.Fatal(err)
	}
	if thrEnv.Scope != MessageScopeThreadPrefix+"t1" {
		t.Fatalf("带 ThreadID 应派生为 thread:t1，got %q", thrEnv.Scope)
	}
	if _, err := bus.Publish(ctx, BotEnvelope{ProjectID: pid, Scope: "dm:engineer", Sender: RoleHuman, Kind: "chat", Summary: "dm msg"}); err != nil {
		t.Fatal(err)
	}

	threadOnly, err := bus.ListMessagesByScope(ctx, pid, "thread:t1")
	if err != nil || len(threadOnly) != 1 || threadOnly[0].Summary != "thread msg" {
		t.Fatalf("按线程过滤应只命中子线程消息: %+v %v", threadOnly, err)
	}
	room, err := bus.ListMessagesByScope(ctx, pid, MessageScopeRoom)
	if err != nil || len(room)-len(baseRoom) != 2 {
		t.Fatalf("主频道应并入子线程且排除私聊，新增 %d 条 %v", len(room)-len(baseRoom), err)
	}
	dm, err := bus.ListMessagesByScope(ctx, pid, "dm:engineer")
	if err != nil || len(dm) != 1 {
		t.Fatalf("私聊隔离失效，got %d %v", len(dm), err)
	}
}
