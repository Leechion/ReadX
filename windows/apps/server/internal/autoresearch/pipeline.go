package autoresearch

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"cbctv2/server/internal/acp"
)

const (
	MaxDebateRounds = 2 // Architect ↔ Critic 硬上限 2 轮
	MaxHealRounds   = 3 // Engineer ↔ Sanity Gate 硬上限 3 次
)

// Hooks 将 LabEngine 与 ReadX 现有服务解耦连接（避免循环依赖）。
type Hooks struct {
	AIGenerator        func() (acp.TextGenerator, string)
	BotAIGenerator     func(route BotRouteConfig) (acp.TextGenerator, string)
	CreateLatexProject func(ctx context.Context, title, mainTex, bibTex string) (string, error)
	SyncIdeaCanvas     func(ctx context.Context, proj LabProject, branches []LabBranch) (string, error)
	SearchPapers       func(ctx context.Context, topic, domain string, limit int) []PaperCard
	LookupLibraryDocs  func(ctx context.Context, keys []string) []PaperCard
}

// LabEngine 是 6-Bot 受控科研引擎（含 DS-Bot SQLite 协调总账）。
type LabEngine struct {
	db           *sql.DB
	dataRoot     string
	hooks        Hooks
	bus          *EnvelopeBus
	coord        *CoordinationStore
	memories     *BotMemoryStore
	runner       *RunnerScheduler
	allowNetwork bool

	mu         sync.Mutex
	activeRuns map[string]activeRun

	// bot_routes.json 进程内缓存（按 mtime+size 失效）
	routesMu      sync.Mutex
	routesCache   map[string]BotRouteConfig
	routesModNano int64
	routesSize    int64
}

// activeRun 记录一次后台流水线运行的取消句柄与唯一令牌，
// 防止暂停后立即恢复时旧 goroutine 的收尾误删新运行的登记。
type activeRun struct {
	cancel context.CancelFunc
	token  string
}

func NewLabEngine(db *sql.DB, dataRoot string, hooks Hooks) *LabEngine {
	bus := NewEnvelopeBus(db)
	e := &LabEngine{
		db:           db,
		dataRoot:     dataRoot,
		hooks:        hooks,
		bus:          bus,
		coord:        NewCoordinationStore(db, bus),
		memories:     NewBotMemoryStore(db, dataRoot),
		runner:       NewRunnerScheduler(db, dataRoot),
		allowNetwork: true,
		activeRuns:   make(map[string]activeRun),
	}
	e.RecoverInterruptedProjects()
	return e
}

var stageDisplayNames = map[LabStage]string{
	StageIntake:  "立项访谈",
	StageKickoff: "调研与派单",
	StageDebate:  "对抗与审批",
	StageSanity:  "沙箱落地与自检",
	StageRun:     "实测与账本锁死",
	StageReport:  "交叉验收与战报",
}

func stageDisplayName(stage LabStage) string {
	if name, ok := stageDisplayNames[stage]; ok {
		return name
	}
	return string(stage)
}

// RecoverInterruptedProjects 复刻 DS-Bot 的重启恢复语义（resume.js）：流水线
// goroutine 只存在于进程内存，服务重启后残留 running 的课题永远卡死——这里
// 把它们转为可见的暂停态并发布中断说明；waiting_approval 的审批卡片持久存
// 在于 lab_messages，补发一条恢复说明。对齐「每个暂停都可见」原则。
func (e *LabEngine) RecoverInterruptedProjects() {
	ctx := context.Background()
	if e.coord != nil {
		e.coord.RecoverStaleWorks(ctx)
	}
	projects, err := e.ListProjects(ctx)
	if err != nil {
		return
	}
	for _, proj := range projects {
		switch proj.Status {
		case ProjectRunning:
			proj.Status = ProjectPaused
			proj.ErrorMessage = "服务重启导致流水线中断：安全停在「" + stageDisplayName(proj.Stage) + "」阶段"
			proj.UpdatedAt = nowISO()
			if err := e.updateProject(ctx, proj); err != nil {
				continue
			}
			_, _ = e.bus.Publish(ctx, BotEnvelope{
				ProjectID: proj.ID,
				Sender:    RoleChief,
				Kind:      "system",
				Summary: TruncateSummary(fmt.Sprintf(
					"检测到服务重启，流水线已中断并安全暂停在「%s」阶段。已完成的阶段与账本记录不受影响；检查现场后点「继续」即可从断点恢复。",
					stageDisplayName(proj.Stage))),
			})
			e.bus.Broadcast(LabEvent{Type: "project_status", ProjectID: proj.ID, Stage: proj.Stage, Payload: proj})
		case ProjectWaitingApproval:
			_, _ = e.bus.Publish(ctx, BotEnvelope{
				ProjectID: proj.ID,
				Sender:    RoleChief,
				Kind:      "system",
				Summary:   TruncateSummary("服务重启后恢复：待审批的方案卡片仍然有效（持久化于频道记录），请继续处理。"),
			})
		}
	}
}

func (e *LabEngine) SetAllowNetwork(allow bool) { e.allowNetwork = allow }
func (e *LabEngine) Bus() *EnvelopeBus          { return e.bus }
func (e *LabEngine) Coord() *CoordinationStore  { return e.coord }
func (e *LabEngine) Memories() *BotMemoryStore  { return e.memories }

func (e *LabEngine) ProjectDir(projectID string) string {
	return filepath.Join(e.dataRoot, "autoresearch", projectID)
}

func (e *LabEngine) Backends() []acp.BackendInfo {
	var gen acp.TextGenerator
	var detail string
	if e.hooks.AIGenerator != nil {
		gen, detail = e.hooks.AIGenerator()
	}
	return acp.Discover(gen, detail).List()
}

// CreateProject 创建新的 6-Bot 科研课题并停在立项访谈（intake）阶段；
// 不创建伪造工作区、不自动跳过确认生成实验分支。
func (e *LabEngine) CreateProject(ctx context.Context, req CreateProjectRequest) (LabProject, error) {
	goal := strings.TrimSpace(req.Goal)
	if goal == "" {
		return LabProject{}, errors.New("研究目标不能为空")
	}
	title := strings.TrimSpace(req.Title)
	if title == "" {
		title = truncateRunes(goal, 48)
	}
	mutable, frozen := NormalizeZonePaths(req.MutablePaths, req.FrozenPaths)
	routes := e.LoadBotRoutes()
	for k, v := range req.BotRoutes {
		if k == string(RoleRunner) {
			continue
		}
		v.Role = BotRole(k)
		routes[k] = v
	}
	projID := newID("proj")
	_ = os.MkdirAll(e.ProjectDir(projID), 0o755)

	now := nowISO()
	proj := LabProject{
		ID:           projID,
		Title:        title,
		Goal:         goal,
		Domain:       strings.TrimSpace(req.Domain),
		RepoPath:     strings.TrimSpace(req.RepoPath),
		MutablePaths: mutable,
		FrozenPaths:  frozen,
		SeedDocKeys:  req.SeedDocKeys,
		BotRoutes:    routes,
		Stage:        StageIntake,
		Status:       ProjectWaitingIntake,
		Hardware:     ProbeHardware(ctx),
		CreatedAt:    now,
		UpdatedAt:    now,
	}
	proj.Intake = newInitialIntake(proj, req)
	if err := e.insertProject(ctx, proj); err != nil {
		return LabProject{}, err
	}

	// 插入基线主分支 main（真实工作区待立项确认且仓库校验通过后再创建）
	mainBr := LabBranch{
		ID:        newID("br"),
		ProjectID: proj.ID,
		Name:      "main",
		Title:     "基线对照（Baseline）",
		Proposal: HypothesisProposal{
			ID:           "H0",
			Title:        "基线对照",
			Motivation:   "提供未修改仓库代码的真实基线指标，用于同层级对照。",
			Mechanism:    "直接运行本地仓库基线代码与配置的训练/评测命令",
			ExpectedGain: "基线基准",
		},
		Status:    BranchApproved,
		CreatedAt: now,
		UpdatedAt: now,
	}
	_ = e.insertBranch(ctx, mainBr)

	e.publishIntakeQuestions(ctx, proj)
	e.bus.Broadcast(LabEvent{Type: "project_status", ProjectID: proj.ID, Stage: proj.Stage, Payload: proj})
	return proj, nil
}

// StartProject 启动或恢复后台 5 阶段受控执行。
func (e *LabEngine) StartProject(ctx context.Context, projectID string) error {
	proj, err := e.GetProject(ctx, projectID)
	if err != nil {
		return err
	}
	if proj.Stage == StageIntake && !proj.Intake.Confirmed {
		return errors.New("请先完成立项访谈并明确确认《立项确认简报》后再启动调研")
	}
	e.mu.Lock()
	if _, running := e.activeRuns[projectID]; running {
		e.mu.Unlock()
		return nil
	}
	runCtx, cancel := context.WithCancel(context.Background())
	runToken := newID("pipe")
	e.activeRuns[projectID] = activeRun{cancel: cancel, token: runToken}
	e.mu.Unlock()

	proj.Status = ProjectRunning
	proj.ErrorMessage = ""
	proj.UpdatedAt = nowISO()
	if err := e.updateProject(ctx, proj); err != nil {
		cancel()
		e.clearActive(projectID, runToken)
		return err
	}
	e.bus.Broadcast(LabEvent{Type: "project_status", ProjectID: projectID, Stage: proj.Stage, Payload: proj})

	go e.runPipeline(runCtx, projectID, runToken)
	return nil
}

func (e *LabEngine) clearActive(projectID, token string) {
	e.mu.Lock()
	if cur, ok := e.activeRuns[projectID]; ok && cur.token == token {
		delete(e.activeRuns, projectID)
	}
	e.mu.Unlock()
}

func (e *LabEngine) cancelActive(projectID string) {
	e.mu.Lock()
	cur, ok := e.activeRuns[projectID]
	delete(e.activeRuns, projectID)
	e.mu.Unlock()
	if ok && cur.cancel != nil {
		cur.cancel()
	}
}

// ControlProject 提供项目级控制面：start | pause | resume | cancel。
func (e *LabEngine) ControlProject(ctx context.Context, projectID, action string) (ProjectDetail, error) {
	proj, err := e.GetProject(ctx, projectID)
	if err != nil {
		return ProjectDetail{}, err
	}
	switch strings.ToLower(strings.TrimSpace(action)) {
	case "start", "resume":
		if proj.Stage == StageIntake && !proj.Intake.Confirmed {
			return ProjectDetail{}, errors.New("请先完成立项访谈并确认立项，再启动调研")
		}
		if proj.Status == ProjectWaitingApproval {
			return ProjectDetail{}, errors.New("当前课题正在等待审批，请先在审批卡中确认")
		}
		if proj.Status == ProjectCompleted {
			return ProjectDetail{}, errors.New("当前课题已完成，无需重复启动")
		}
		if err := e.StartProject(ctx, projectID); err != nil {
			return ProjectDetail{}, err
		}
	case "pause":
		if proj.Status != ProjectRunning {
			return ProjectDetail{}, errors.New("当前课题未在运行，无法暂停")
		}
		e.cancelActive(projectID)
		proj.Status = ProjectPaused
		proj.UpdatedAt = nowISO()
		if err := e.updateProject(ctx, proj); err != nil {
			return ProjectDetail{}, err
		}
		e.bus.Broadcast(LabEvent{Type: "project_status", ProjectID: projectID, Stage: proj.Stage, Payload: proj})
	case "cancel":
		if proj.Status == ProjectCompleted || proj.Status == ProjectCancelled {
			return e.GetProjectDetail(ctx, projectID)
		}
		e.cancelActive(projectID)
		proj.Status = ProjectCancelled
		proj.UpdatedAt = nowISO()
		if err := e.updateProject(ctx, proj); err != nil {
			return ProjectDetail{}, err
		}
		e.bus.Broadcast(LabEvent{Type: "project_status", ProjectID: projectID, Stage: proj.Stage, Payload: proj})
	default:
		return ProjectDetail{}, fmt.Errorf("未知项目控制动作: %s", action)
	}
	return e.GetProjectDetail(ctx, projectID)
}

// HandleApproval 处理主频道的「立项审批卡」决策。
func (e *LabEngine) HandleApproval(ctx context.Context, projectID, approvalMsgID string, req ApprovalRequest) (ProjectDetail, error) {
	proj, err := e.GetProject(ctx, projectID)
	if err != nil {
		return ProjectDetail{}, err
	}
	decision := strings.ToLower(strings.TrimSpace(req.Decision))
	if decision == "" {
		decision = "approve"
	}

	if decision == "reject" {
		_ = e.bus.UpdateApprovalStatus(ctx, projectID, approvalMsgID, "rejected")
		rejectNote := firstNonEmpty(req.Note, "请重新调整假说提案")
		_, _ = e.bus.Publish(ctx, BotEnvelope{
			ProjectID: projectID,
			Sender:    RoleHuman,
			Recipient: RoleChief,
			Kind:      "steer",
			Summary:   "驳回本次立项审批：" + rejectNote,
		})
		// 复刻 DS-Bot 的持久化 rework limit（coordination.sqlite）：
		// 驳回后自动触发一轮再辩论（Architect 结合驳回意见修订提案）；次数持久化防重启清零。
		used := 0
		if e.coord != nil {
			used = e.coord.GetRedebateUsed(ctx, projectID)
		}
		const maxAutoRedebates = 2
		if used >= maxAutoRedebates {
			proj.Status = ProjectPaused
			proj.ErrorMessage = fmt.Sprintf("自动再辩论次数已用尽（%d/%d）。%s", used, maxAutoRedebates, rejectNote)
			proj.UpdatedAt = nowISO()
			_ = e.updateProject(ctx, proj)
			_, _ = e.bus.Publish(ctx, BotEnvelope{
				ProjectID: projectID,
				Sender:    RoleChief,
				Kind:      "system",
				Summary:   TruncateSummary(fmt.Sprintf("自动再辩论已用尽（%d/%d 轮）。请调整课题思路后手动点「继续」重新进入辩论。", used, maxAutoRedebates)),
			})
			return e.GetProjectDetail(ctx, projectID)
		}
		if e.coord != nil {
			e.coord.IncrementRedebateUsed(ctx, projectID)
		}

		// 重置分支辩论状态：驳回意见写入 CriticNotes，作为下一轮评审的历史输入。
		branches, _ := e.listBranches(ctx, projectID)
		for i := range branches {
			b := branches[i]
			if b.Name == "main" || b.Status == BranchPruned || b.Status == BranchVetoed {
				continue
			}
			b.DebateRounds = 0
			b.CriticNotes = "用户驳回意见：" + rejectNote
			b.Status = BranchDebating
			b.UpdatedAt = nowISO()
			_ = e.updateBranch(ctx, b)
			e.bus.Broadcast(LabEvent{Type: "branch_update", ProjectID: projectID, Payload: b})
		}
		proj.Stage = StageDebate
		proj.Status = ProjectIdle
		proj.UpdatedAt = nowISO()
		_ = e.updateProject(ctx, proj)
		_, _ = e.bus.Publish(ctx, BotEnvelope{
			ProjectID: projectID,
			Sender:    RoleChief,
			Kind:      "system",
			Summary:   TruncateSummary(fmt.Sprintf("已驳回方案（%s）。自动触发第 %d/%d 轮再辩论：Critic 将结合驳回意见重新质询，Architect 修订提案后再次提交审批。", rejectNote, used+1, maxAutoRedebates)),
		})
		if err := e.StartProject(ctx, projectID); err != nil {
			return ProjectDetail{}, err
		}
		return e.GetProjectDetail(ctx, projectID)
	}

	// 仅放行人明确勾选的分支；默认不自动全选，未勾选的候选分支标记 pruned
	approvedSet := map[string]bool{}
	for _, id := range req.ApprovedBranchIDs {
		if strings.TrimSpace(id) != "" {
			approvedSet[id] = true
		}
	}
	if len(approvedSet) == 0 {
		return ProjectDetail{}, errors.New("请至少勾选一个要批准推进的实验分支")
	}
	branches, _ := e.listBranches(ctx, projectID)
	approvedCount := 0
	for i := range branches {
		b := branches[i]
		if b.Name == "main" {
			continue
		}
		if approvedSet[b.ID] {
			b.Status = BranchApproved
			approvedCount++
		} else if b.Status == BranchDebating || b.Status == BranchProposed || b.Status == BranchApproved || b.Status == BranchBudgetPaused {
			b.Status = BranchPruned
			b.CriticNotes = firstNonEmpty(b.CriticNotes, "立项审批阶段未勾选放行")
		}
		b.UpdatedAt = nowISO()
		_ = e.updateBranch(ctx, b)
	}
	if approvedCount == 0 {
		return ProjectDetail{}, errors.New("没有找到已勾选的有效实验分支")
	}

	_ = e.bus.UpdateApprovalStatus(ctx, projectID, approvalMsgID, "approved")
	_, _ = e.bus.Publish(ctx, BotEnvelope{
		ProjectID: projectID,
		Sender:    RoleHuman,
		Recipient: RoleChief,
		Kind:      "steer",
		Summary:   fmt.Sprintf("已放行 %d 个实验分支进入沙箱落地与烧卡阶段。%s", approvedCount, strings.TrimSpace(req.Note)),
	})

	if proj.Stage == StageDebate {
		proj.Stage = StageSanity
	}
	proj.Status = ProjectIdle
	proj.UpdatedAt = nowISO()
	_ = e.updateProject(ctx, proj)

	if err := e.StartProject(ctx, projectID); err != nil {
		return ProjectDetail{}, err
	}
	return e.GetProjectDetail(ctx, projectID)
}

// HandleMention 处理主控台（room）或各 Bot 独立私聊频道（dm:<role>）的人类消息与斜杠命令。
func (e *LabEngine) HandleMention(ctx context.Context, projectID string, req MentionRequest) (BotEnvelope, BotEnvelope, error) {
	text := strings.TrimSpace(req.Text)
	if text == "" {
		return BotEnvelope{}, BotEnvelope{}, errors.New("消息内容不能为空")
	}
	proj, err := e.GetProject(ctx, projectID)
	if err != nil {
		return BotEnvelope{}, BotEnvelope{}, err
	}
	scope := strings.TrimSpace(req.Scope)
	if scope == "" {
		scope = MessageScopeRoom
	}
	target := ParseMentionTarget(text, req.Target)
	if strings.HasPrefix(scope, "dm:") {
		dmRole := BotRole(strings.TrimPrefix(scope, "dm:"))
		if dmRole != "" && dmRole != RoleAll && dmRole != RoleHuman {
			target = dmRole
		}
	}

	// /new-part：复刻 DS-Bot，在 Bot 独立私聊频道中开启全新对话段落，保留 MEMORY.md 与课题账本
	if strings.EqualFold(text, "/new-part") || strings.EqualFold(text, "/new") {
		if !strings.HasPrefix(scope, "dm:") {
			return BotEnvelope{}, BotEnvelope{}, errors.New("/new-part 仅在单个 Bot 的私聊频道中使用")
		}
		if err := e.bus.ClearScopeMessages(ctx, projectID, scope); err != nil {
			return BotEnvelope{}, BotEnvelope{}, err
		}
		sysEnv, err := e.bus.Publish(ctx, BotEnvelope{
			ProjectID:    projectID,
			Scope:        scope,
			DispatchMode: DispatchVisible,
			Sender:       target,
			Recipient:    RoleHuman,
			Kind:         "system",
			Summary:      "已开启新的对话段落（保留本 Bot 私域记忆 MEMORY.md 与科研账本）。",
		})
		return sysEnv, sysEnv, err
	}

	// /note：复刻 DS-Bot note_bot —— 零唤醒静默投递入箱，绝不触发模型调用
	if strings.HasPrefix(strings.ToLower(text), "/note ") {
		noteBody := strings.TrimSpace(text[len("/note "):])
		if noteBody == "" {
			return BotEnvelope{}, BotEnvelope{}, errors.New("注记内容不能为空")
		}
		humanEnv, err := e.bus.Publish(ctx, BotEnvelope{
			ProjectID:    projectID,
			Scope:        scope,
			DispatchMode: DispatchVisible,
			Sender:       RoleHuman,
			Recipient:    target,
			Kind:         "steer",
			Summary:      text,
		})
		if err != nil {
			return BotEnvelope{}, BotEnvelope{}, err
		}
		if e.coord != nil {
			_, _ = e.coord.EnqueueNote(ctx, projectID, RoleHuman, target, noteBody, "")
		}
		reply, err := e.bus.Publish(ctx, BotEnvelope{
			ProjectID:    projectID,
			Scope:        scope,
			DispatchMode: DispatchVisible,
			Sender:       target,
			Recipient:    RoleHuman,
			Kind:         "system",
			Summary:      fmt.Sprintf("已静默存入 @%s 待处理注记箱（0 模型唤醒），将在下次任务执行时自动带入上下文。", target),
		})
		return humanEnv, reply, err
	}

	if scope == MessageScopeRoom && (proj.Stage == StageIntake || proj.Status == ProjectWaitingConfig) {
		humanEnv, err := e.bus.Publish(ctx, BotEnvelope{
			ProjectID:    projectID,
			Scope:        MessageScopeRoom,
			DispatchMode: DispatchInvite,
			Sender:       RoleHuman,
			Recipient:    RoleChief,
			Kind:         "steer",
			Summary:      text,
		})
		if err != nil {
			return BotEnvelope{}, BotEnvelope{}, err
		}
		if _, err := e.SubmitIntakeDialogue(ctx, projectID, text); err != nil {
			return humanEnv, BotEnvelope{}, err
		}
		reply, err := e.bus.Publish(ctx, BotEnvelope{
			ProjectID:    projectID,
			Scope:        MessageScopeRoom,
			DispatchMode: DispatchVisible,
			Sender:       RoleChief,
			Recipient:    RoleHuman,
			Kind:         "brief",
			Summary:      "已记录你的补充并更新《立项确认简报》，请在立项访谈面板核对；确认无误后点击「确认立项并启动调研」。",
		})
		return humanEnv, reply, err
	}

	// 读取私聊/群聊历史片段，保证单 Bot 私聊真正多轮独立上下文
	historyLines := []string{}
	if hist, err := e.bus.ListMessagesByScope(ctx, projectID, scope); err == nil {
		start := len(hist) - 8
		if start < 0 {
			start = 0
		}
		for _, m := range hist[start:] {
			historyLines = append(historyLines, fmt.Sprintf("[%s -> %s] %s", m.Sender, m.Recipient, m.Summary))
		}
	}

	humanEnv, err := e.bus.Publish(ctx, BotEnvelope{
		ProjectID:    projectID,
		Scope:        scope,
		DispatchMode: DispatchInvite,
		Sender:       RoleHuman,
		Recipient:    target,
		Kind:         "steer",
		Summary:      text,
	})
	if err != nil {
		return BotEnvelope{}, BotEnvelope{}, err
	}

	// 将人类指导同步记入目标 Bot 的私域记忆 MEMORY.md
	_, _ = e.memories.AppendLesson(ctx, BotMemoryEntry{
		ProjectID: projectID,
		BotRole:   target,
		Kind:      "memory",
		Title:     "研究者实时指令",
		Content:   text,
	})

	// 若指令明确要求暂停或停止某分支，立即响应
	low := strings.ToLower(text)
	if strings.Contains(text, "停") || strings.Contains(low, "stop") || strings.Contains(low, "pause") {
		branches, _ := e.listBranches(ctx, projectID)
		for _, b := range branches {
			if b.Name != "main" && (strings.Contains(low, strings.ToLower(b.Name)) || strings.Contains(text, b.Title)) {
				b.Status = BranchPruned
				b.CriticNotes = "研究者通过 @" + string(target) + " 实时中止"
				b.UpdatedAt = nowISO()
				_ = e.updateBranch(ctx, b)
				e.bus.Broadcast(LabEvent{Type: "branch_update", ProjectID: projectID, Payload: b})
			}
		}
	}

	branches, _ := e.listBranches(ctx, projectID)
	workDir := resolveProjectWorkDir(proj, branches)
	var workID string
	if e.coord != nil {
		kind := "room_work"
		addr := fmt.Sprintf("room:%s:%s", projectID, target)
		if strings.HasPrefix(scope, "dm:") {
			kind = "dm"
			addr = fmt.Sprintf("dm:%s:%s", projectID, target)
		}
		if w, wErr := e.coord.CreateWork(ctx, LabWork{
			ProjectID:      projectID,
			BotRole:        target,
			Kind:           kind,
			LogicalAddress: addr,
			Status:         "running",
			Title:          TruncateSummary(text),
		}); wErr == nil {
			workID = w.WorkID
		}
	}

	e.bus.SetBotStatus(projectID, target, true, "处理研究者指示", 0)
	defer e.bus.SetBotStatus(projectID, target, false, "待命", 0)

	replyText := ""
	var toolTraces []LabToolCallTrace
	if target == RoleRunner {
		replyText = "算力管家已收到指令（零 Token 模式）：已同步到本地实验队列，将按真实执行顺序调度。"
	} else {
		spec := BotPermission(target)
		sys := fmt.Sprintf("你是 ReadX 虚拟课题组的 %s。请用不超过 220 字的简洁中文直接回复研究者的对话（严守权限：%s；当前阶段：%s）。", spec.DisplayName, spec.ForbiddenZone, stageDisplayName(proj.Stage))
		prompt := fmt.Sprintf("课题：%s（目标：%s）\n近期对话上下文：\n%s\n\n研究者最新消息：%s",
			proj.Title, proj.Goal, firstNonEmpty(strings.Join(historyLines, "\n"), "（新对话）"), text)
		llmResp, _, traces, llmErr := e.RunBotToolLoop(ctx, proj, target, proj.Stage, scope, workID, workDir, sys, prompt, 0.3, workDir != "")
		toolTraces = traces
		if llmErr != nil {
			if e.coord != nil && workID != "" {
				e.coord.FinishWork(ctx, projectID, workID, "failed", "", llmErr.Error())
			}
			var fl *FailLoudError
			if errors.As(llmErr, &fl) {
				e.failProjectWithCard(ctx, &proj, ProjectPaused, fl.Title, fl.Reason, fl.Guidance, nil)
			}
			return humanEnv, BotEnvelope{}, llmErr
		}
		replyText = llmResp
	}

	if e.coord != nil && workID != "" {
		e.coord.FinishWork(ctx, projectID, workID, "done", replyText, "")
	}

	botReply, err := e.bus.Publish(ctx, BotEnvelope{
		ProjectID:    projectID,
		Scope:        scope,
		DispatchMode: DispatchVisible,
		WorkID:       workID,
		Sender:       target,
		Recipient:    RoleHuman,
		Kind:         "brief",
		ToolCalls:    toolTraces,
		Summary:      replyText,
	})
	return humanEnv, botReply, err
}

// HandleCoordinationAction 处理 DS-Bot 风格的协调控制指令（恢复停滞工作 / 放弃等待 / 取消工作）。
func (e *LabEngine) HandleCoordinationAction(ctx context.Context, projectID string, req CoordinationActionRequest) (ProjectDetail, error) {
	if e.coord == nil {
		return e.GetProjectDetail(ctx, projectID)
	}
	switch strings.ToLower(strings.TrimSpace(req.Action)) {
	case "resume":
		if err := e.coord.ResumePausedWork(ctx, projectID, req.WorkID); err != nil {
			return ProjectDetail{}, err
		}
		proj, err := e.GetProject(ctx, projectID)
		if err == nil && (proj.Status == ProjectPaused || proj.Status == ProjectFailed) {
			_ = e.StartProject(ctx, projectID)
		}
	case "cancel":
		e.coord.FinishWork(ctx, projectID, req.WorkID, "stopped", firstNonEmpty(req.Note, "研究者主动停止"), "")
	case "drop_wait":
		if err := e.coord.DropWait(ctx, projectID, req.WaitID, req.Note); err != nil {
			return ProjectDetail{}, err
		}
	case "clear_scope":
		if err := e.bus.ClearScopeMessages(ctx, projectID, req.Scope); err != nil {
			return ProjectDetail{}, err
		}
	default:
		return ProjectDetail{}, errors.New("不支持的协调动作: " + req.Action)
	}
	return e.GetProjectDetail(ctx, projectID)
}

// HandleBranchAction 允许人类手动剪枝或恢复挂起的分支。
func (e *LabEngine) HandleBranchAction(ctx context.Context, projectID, branchID, action string) (LabBranch, error) {
	br, err := e.getBranch(ctx, projectID, branchID)
	if err != nil {
		return LabBranch{}, err
	}
	switch strings.ToLower(strings.TrimSpace(action)) {
	case "prune", "stop":
		br.Status = BranchPruned
		br.CriticNotes = firstNonEmpty(br.CriticNotes, "研究者手动停止该分支")
	case "approve_budget", "resume":
		br.Status = BranchApproved
	default:
		return br, fmt.Errorf("未知分支动作: %s", action)
	}
	br.UpdatedAt = nowISO()
	if err := e.updateBranch(ctx, br); err != nil {
		return br, err
	}
	e.bus.Broadcast(LabEvent{Type: "branch_update", ProjectID: projectID, Payload: br})
	return br, nil
}

// ExportLatexToStudio 直接从 SQLite lab_runs 生成 LaTeX 对比表并一键创建 LaTeX Studio 项目。
func (e *LabEngine) ExportLatexToStudio(ctx context.Context, projectID string) (string, string, error) {
	proj, err := e.GetProject(ctx, projectID)
	if err != nil {
		return "", "", err
	}
	runs, err := ListProjectRuns(ctx, e.db, projectID)
	if err != nil {
		return "", "", err
	}
	latexTable := RenderLatexTable(proj, runs)
	if e.hooks.CreateLatexProject == nil {
		return "", latexTable, nil
	}
	doc := RenderLatexDocument(proj, runs)
	latexProjID, err := e.hooks.CreateLatexProject(ctx, "Lab Ledger · "+proj.Title, doc, "")
	if err != nil {
		return "", latexTable, err
	}
	proj.LatexProjectID = latexProjID
	proj.UpdatedAt = nowISO()
	_ = e.updateProject(ctx, proj)
	return latexProjID, latexTable, nil
}

// ---- 5 阶段受控流水线核心循环 ----

func (e *LabEngine) runPipeline(ctx context.Context, projectID, runToken string) {
	defer e.clearActive(projectID, runToken)

	for {
		if ctx.Err() != nil {
			return
		}
		proj, err := e.GetProject(ctx, projectID)
		if err != nil || proj.Status != ProjectRunning {
			return
		}

		var pauseForApproval bool
		var stageErr error
		targetStop := strings.ToLower(strings.TrimSpace(proj.Intake.TargetStopStage))
		if targetStop == "" {
			targetStop = "report"
		}

		switch proj.Stage {
		case StageIntake:
			// 立项访谈阶段不会在后台流水线中执行，必须由用户确认简报后进入 kickoff。
			return
		case StageKickoff:
			stageErr = e.stageKickoff(ctx, &proj)
			if stageErr == nil {
				if targetStop == "kickoff" {
					if preErr := e.requireExperimentPrerequisites(proj); preErr != nil {
						stageErr = preErr
					} else {
						e.completeAtTargetStop(ctx, &proj, StageKickoff)
						return
					}
				} else {
					proj.Stage = StageDebate
				}
			}
		case StageDebate:
			pauseForApproval, stageErr = e.stageDebate(ctx, &proj)
			if stageErr == nil && !pauseForApproval {
				if targetStop == "debate" {
					e.completeAtTargetStop(ctx, &proj, StageDebate)
					return
				}
				proj.Stage = StageSanity
			}
		case StageSanity:
			stageErr = e.stageSanity(ctx, &proj)
			if stageErr == nil {
				if targetStop == "sanity" {
					e.completeAtTargetStop(ctx, &proj, StageSanity)
					return
				}
				proj.Stage = StageRun
			}
		case StageRun:
			pauseForApproval, stageErr = e.stageRun(ctx, &proj)
			if stageErr == nil && !pauseForApproval {
				if targetStop == "run" {
					e.completeAtTargetStop(ctx, &proj, StageRun)
					return
				}
				proj.Stage = StageReport
			}
		case StageReport:
			stageErr = e.stageReport(ctx, &proj)
			if stageErr == nil {
				proj.Status = ProjectCompleted
				proj.ErrorMessage = ""
				proj.UpdatedAt = nowISO()
				_ = e.updateProject(ctx, proj)
				e.bus.Broadcast(LabEvent{Type: "project_status", ProjectID: projectID, Stage: proj.Stage, Payload: proj})
				return
			}
		default:
			proj.Status = ProjectCompleted
			_ = e.updateProject(ctx, proj)
			return
		}

		// 暂停/取消会取消 ctx 并已写回目标状态；此时旧流水线直接退出，不得把状态改写成 failed。
		if ctx.Err() != nil {
			return
		}

		if stageErr != nil {
			var fl *FailLoudError
			if errors.As(stageErr, &fl) {
				e.failProjectWithCard(ctx, &proj, ProjectPaused, fl.Title, fl.Reason, fl.Guidance, nil)
				return
			}
			var pe *PrerequisiteError
			if errors.As(stageErr, &pe) {
				e.failProjectWithCard(ctx, &proj, ProjectWaitingConfig, pe.Message, "缺少："+strings.Join(pe.Missing, "、"), pe.Guidance, pe.Missing)
				return
			}
			proj.Status = ProjectFailed
			proj.ErrorMessage = stageErr.Error()
			proj.UpdatedAt = nowISO()
			_ = e.updateProject(ctx, proj)
			payload, _ := json.Marshal(map[string]any{"error": true, "title": "阶段执行异常", "reason": stageErr.Error(), "guidance": "请根据错误信息修正输入或环境后点击「继续」重试。"})
			_, _ = e.bus.Publish(ctx, BotEnvelope{
				ProjectID: projectID,
				Sender:    RoleChief,
				Recipient: RoleHuman,
				Kind:      "system",
				Summary:   "阶段执行异常：" + stageErr.Error(),
				Payload:   payload,
			})
			e.bus.Broadcast(LabEvent{Type: "project_status", ProjectID: projectID, Stage: proj.Stage, Payload: proj})
			return
		}

		if pauseForApproval {
			proj.Status = ProjectWaitingApproval
			proj.UpdatedAt = nowISO()
			_ = e.updateProject(ctx, proj)
			e.bus.Broadcast(LabEvent{Type: "project_status", ProjectID: projectID, Stage: proj.Stage, Payload: proj})
			return
		}

		proj.UpdatedAt = nowISO()
		_ = e.updateProject(ctx, proj)
		e.bus.Broadcast(LabEvent{Type: "project_status", ProjectID: projectID, Stage: proj.Stage, Payload: proj})
	}
}

// completeAtTargetStop 在达到用户在立项访谈中选择的目标止步阶段后结束流水线。
func (e *LabEngine) completeAtTargetStop(ctx context.Context, proj *LabProject, stage LabStage) {
	proj.Status = ProjectCompleted
	proj.ErrorMessage = ""
	proj.UpdatedAt = nowISO()
	_ = e.updateProject(ctx, *proj)
	payload, _ := json.Marshal(map[string]any{"stoppedAt": string(stage), "targetStopStage": proj.Intake.TargetStopStage})
	_, _ = e.bus.Publish(ctx, BotEnvelope{
		ProjectID: proj.ID,
		Sender:    RoleChief,
		Recipient: RoleHuman,
		Kind:      "system",
		Summary:   fmt.Sprintf("已到达目标止步阶段（%s），流水线按立项设定停止。", stage),
		Payload:   payload,
	})
	e.bus.Broadcast(LabEvent{Type: "project_status", ProjectID: proj.ID, Stage: stage, Payload: *proj})
}
