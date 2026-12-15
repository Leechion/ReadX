package autoresearch

import (
	"encoding/json"
)

// BotRole 定义 6 个物理权限隔离的科研 Bot 与人类研究者角色。
type BotRole string

const (
	RoleChief     BotRole = "chief"
	RoleScout     BotRole = "scout"
	RoleArchitect BotRole = "architect"
	RoleEngineer  BotRole = "engineer"
	RoleRunner    BotRole = "runner"
	RoleCritic    BotRole = "critic"
	RoleHuman     BotRole = "human"
	RoleAll       BotRole = "all"
)

// LabStage 定义 5 阶段受控流水线。
type LabStage string

const (
	StageIntake  LabStage = "intake"
	StageKickoff LabStage = "kickoff"
	StageDebate  LabStage = "debate"
	StageSanity  LabStage = "sanity"
	StageRun     LabStage = "run"
	StageReport  LabStage = "report"
)

type LabStageMeta struct {
	ID          LabStage `json:"id"`
	Step        int      `json:"step"`
	Title       string   `json:"title"`
	ShortTitle  string   `json:"shortTitle"`
	Description string   `json:"description"`
}

var AllStages = []LabStageMeta{
	{ID: StageIntake, Step: 1, Title: "1. 立项访谈", ShortTitle: "1.访谈", Description: "Chief 提出结构化澄清问题，人类补充目标、真实仓库、训练/评测命令、基准文献、核心指标与止步阶段，并确认立项简报"},
	{ID: StageKickoff, Step: 2, Title: "2. 调研与派单", ShortTitle: "2.调研", Description: "确认立项后，Scout 真实检索 ReadX 本地书库与 arXiv/OpenAlex，Architect 结合真实文献与仓库文件树生成提案"},
	{ID: StageDebate, Step: 3, Title: "3. 闭门对抗与立项审批", ShortTitle: "3.对抗", Description: "Critic 与 Architect 真实多轮对抗审查，人类审阅分支动机、拟改文件、风险意见与预期开销后逐项勾选批准"},
	{ID: StageSanity, Step: 4, Title: "4. 沙箱落地与自检", ShortTitle: "4.自检", Description: "基于真实本地仓库创建分支隔离工作区，Engineer 改码并真实执行配置的训练命令通过 Sanity Gate（≤3 次自愈）"},
	{ID: StageRun, Step: 5, Title: "5. 实测与账本锁死", ShortTitle: "5.实测", Description: "Runner 执行真实训练/评测命令，记录真实指标、耗时与日志，直写不可变 SQLite 账本"},
	{ID: StageReport, Step: 6, Title: "6. 交叉验收与科研战报", ShortTitle: "6.战报", Description: "Critic 基于真实 Diff 与实测账本给出验收意见，Chief 输出带 [run:id] 溯源的战报与 LaTeX 表格"},
}

type ProjectStatus string

const (
	ProjectIdle            ProjectStatus = "idle"
	ProjectWaitingIntake   ProjectStatus = "waiting_intake"
	ProjectWaitingConfig   ProjectStatus = "waiting_config"
	ProjectRunning         ProjectStatus = "running"
	ProjectWaitingApproval ProjectStatus = "waiting_approval"
	ProjectPaused          ProjectStatus = "paused"
	ProjectCompleted       ProjectStatus = "completed"
	ProjectFailed          ProjectStatus = "failed"
	ProjectCancelled       ProjectStatus = "cancelled"
)

type BranchStatus string

const (
	BranchProposed     BranchStatus = "proposed"
	BranchDebating     BranchStatus = "debating"
	BranchApproved     BranchStatus = "approved"
	BranchSanityPass   BranchStatus = "sanity_pass"
	BranchProxyRun     BranchStatus = "proxy_run"
	BranchFullRun      BranchStatus = "full_run"
	BranchWinner       BranchStatus = "winner"
	BranchPruned       BranchStatus = "pruned"
	BranchBudgetPaused BranchStatus = "budget_paused"
	BranchVetoed       BranchStatus = "vetoed"
)

type RunTier string

const (
	TierSanity RunTier = "sanity"
	TierProxy  RunTier = "proxy"
	TierFull   RunTier = "full"
)

type RunStatus string

const (
	RunRunning      RunStatus = "running"
	RunCompleted    RunStatus = "completed"
	RunFailed       RunStatus = "failed"
	RunEarlyStopped RunStatus = "early_stopped"
)

// HardwareProfile 描述本机算力（CUDA / Apple MPS / CPU）与 Python/Docker 状态。
type HardwareProfile struct {
	Tier              string `json:"tier"`
	GPUName           string `json:"gpuName,omitempty"`
	VRAMGB            int    `json:"vramGb,omitempty"`
	CPUCores          int    `json:"cpuCores"`
	RAMGB             int    `json:"ramGb"`
	OS                string `json:"os"`
	Arch              string `json:"arch"`
	Accelerator       string `json:"accelerator"`
	PythonPath        string `json:"pythonPath,omitempty"`
	DockerAvailable   bool   `json:"dockerAvailable"`
	RecommendedScale  string `json:"recommendedScale"`
	MaxRecommendedMin int    `json:"maxRecommendedMin"`
	Notes             string `json:"notes,omitempty"`
}

// BotPermissionSpec 描述单个 Bot 的物理权限白名单与硬禁止区。
type BotPermissionSpec struct {
	Role           BotRole  `json:"role"`
	DisplayName    string   `json:"displayName"`
	ShortName      string   `json:"shortName"`
	Badge          string   `json:"badge"`
	Summary        string   `json:"summary"`
	AllowedTools   []string `json:"allowedTools"`
	ForbiddenZone  string   `json:"forbiddenZone"`
	CanWriteCode   bool     `json:"canWriteCode"`
	CanRunGPU      bool     `json:"canRunGpu"`
	CanWriteLedger bool     `json:"canWriteLedger"`
	CanVeto        bool     `json:"canVeto"`
	CanCallLLM     bool     `json:"canCallLlm"`
}

// BotRouteConfig 为每个 Bot 单独绑定模型/渠道或 ACP CLI。
type BotRouteConfig struct {
	Role         BotRole `json:"role"`
	Backend      string  `json:"backend"`               // "auto" | "http-api" | "claude" | "codex" | "gemini" | "kimi" | "none"
	Provider     string  `json:"provider,omitempty"`    // "openai" | "anthropic" | "google" | "deepseek" | ...
	Model        string  `json:"model,omitempty"`       // 模型名
	ModelFamily  string  `json:"modelFamily,omitempty"` // 模型家族，用于 Critic != Architect 校验
	BaseURL      string  `json:"baseUrl,omitempty"`
	APIKey       string  `json:"apiKey,omitempty"`       // 仅输入/服务端保存，下发配置时脱敏清空
	APIKeyMasked string  `json:"apiKeyMasked,omitempty"` // 前端展示用脱敏凭据
	ClearAPIKey  bool    `json:"clearApiKey,omitempty"`  // 仅输入：显式清空已保存的独立密钥，不落盘
}

type BotConfigState struct {
	Routes             map[string]BotRouteConfig `json:"routes"`
	Permissions        []BotPermissionSpec       `json:"permissions"`
	CrossFamilyOK      bool                      `json:"crossFamilyOk"`
	CrossFamilyWarning string                    `json:"crossFamilyWarning,omitempty"`
}

// HypothesisProposal 是 Architect 起草的结构化假说提案。
type HypothesisProposal struct {
	ID               string   `json:"id"`
	Title            string   `json:"title"`
	Motivation       string   `json:"motivation"`
	Mechanism        string   `json:"mechanism"`
	TargetModules    []string `json:"targetModules"`
	ExpectedGain     string   `json:"expectedGain"`
	SideEffects      string   `json:"sideEffects"`
	EstimatedGPUMin  float64  `json:"estimatedGpuMin"`
	NoveltyScore     float64  `json:"noveltyScore"`
	FeasibilityScore float64  `json:"feasibilityScore"`
	Citations        []string `json:"citations,omitempty"`
}

// PaperCard 是 Scout 整理的带引用方法卡。
type PaperCard struct {
	ID         string   `json:"id"`
	Title      string   `json:"title"`
	Authors    []string `json:"authors,omitempty"`
	Year       int      `json:"year,omitempty"`
	Venue      string   `json:"venue,omitempty"`
	DOI        string   `json:"doi,omitempty"`
	URL        string   `json:"url,omitempty"`
	Source     string   `json:"source,omitempty"`
	Method     string   `json:"method,omitempty"`
	Limitation string   `json:"limitation,omitempty"`
}

// LabProject 对应 lab_projects 表。
type LabProject struct {
	ID           string                    `json:"id"`
	Title        string                    `json:"title"`
	Goal         string                    `json:"goal"`
	Domain       string                    `json:"domain"`
	RepoPath     string                    `json:"repoPath"`
	MutablePaths []string                  `json:"mutablePaths"`
	FrozenPaths  []string                  `json:"frozenPaths"`
	FrozenSHA256 string                    `json:"frozenSha256"`
	SeedDocKeys  []string                  `json:"seedDocKeys"`
	BotRoutes    map[string]BotRouteConfig `json:"botRoutes"`
	Intake       LabIntake                 `json:"intake"`
	Stage        LabStage                  `json:"stage"`
	Status       ProjectStatus             `json:"status"`
	// 以下预算/算力时长字段仅用于兼容历史数据库列，不再展示或参与调度限制。
	BudgetUSD      float64         `json:"-"`
	SpentUSD       float64         `json:"-"`
	GPUBudgetMin   float64         `json:"-"`
	GPUUsedMin     float64         `json:"-"`
	Hardware       HardwareProfile `json:"hardware"`
	WinnerBranchID string          `json:"winnerBranchId,omitempty"`
	ReportMarkdown string          `json:"reportMarkdown,omitempty"`
	LatexProjectID string          `json:"latexProjectId,omitempty"`
	CanvasBoardID  string          `json:"canvasBoardId,omitempty"`
	ErrorMessage   string          `json:"errorMessage,omitempty"`
	CreatedAt      string          `json:"createdAt"`
	UpdatedAt      string          `json:"updatedAt"`
}

// LabBranch 对应 lab_branches 表。
type LabBranch struct {
	ID             string             `json:"id"`
	ProjectID      string             `json:"projectId"`
	ParentBranchID string             `json:"parentBranchId,omitempty"`
	Name           string             `json:"name"`
	Title          string             `json:"title"`
	Proposal       HypothesisProposal `json:"proposal"`
	WorktreePath   string             `json:"worktreePath,omitempty"`
	GitBranch      string             `json:"gitBranch,omitempty"`
	Status         BranchStatus       `json:"status"`
	DebateRounds   int                `json:"debateRounds"`
	HealRounds     int                `json:"healRounds"`
	TokenUsed      int                `json:"tokenUsed"`
	// 历史预算/耗时列，仅兼容旧库，不再展示或限制调度。
	GPUMinutesUsed float64 `json:"-"`
	BudgetUSD      float64 `json:"-"`
	SpentUSD       float64 `json:"-"`
	CriticVerdict  string  `json:"criticVerdict,omitempty"`
	CriticNotes    string  `json:"criticNotes,omitempty"`
	CreatedAt      string  `json:"createdAt"`
	UpdatedAt      string  `json:"updatedAt"`
}

// LabRun 对应 lab_runs 不可变实验账本。
type LabRun struct {
	RunID             string             `json:"runId"`
	ProjectID         string             `json:"projectId"`
	BranchID          string             `json:"branchId"`
	BranchName        string             `json:"branchName,omitempty"`
	Tier              RunTier            `json:"tier"`
	Status            RunStatus          `json:"status"`
	Hyperparams       map[string]any     `json:"hyperparams"`
	Metrics           map[string]float64 `json:"metrics"`
	PrimaryMetricName string             `json:"primaryMetricName"`
	PrimaryMetricVal  float64            `json:"primaryMetricVal"`
	BaselineVal       float64            `json:"baselineVal"`
	Delta             float64            `json:"delta"`
	HigherIsBetter    bool               `json:"higherIsBetter"`
	ArtifactImages    []string           `json:"artifactImages"`
	OOMDowngrades     int                `json:"oomDowngrades"`
	EarlyStopReason   string             `json:"earlyStopReason,omitempty"`
	MetricsSHA256     string             `json:"metricsSha256"`
	FrozenSHA256      string             `json:"frozenSha256"`
	RuntimeSec        float64            `json:"runtimeSec"`
	StdoutTail        string             `json:"stdoutTail,omitempty"`
	StderrTail        string             `json:"stderrTail,omitempty"`
	CreatedAt         string             `json:"createdAt"`
}

const (
	MessageScopeRoom = "room"

	DispatchVisible = "visible"
	DispatchInvite  = "invite"
	DispatchCall    = "call"
)

func DMScope(role BotRole) string {
	return "dm:" + string(role)
}

// LabToolCallTrace 记录单次 Agent 回合内执行的真实工具调用，对应 DS-Bot DeepViewRow。
type LabToolCallTrace struct {
	ID         string `json:"id"`
	Tool       string `json:"tool"`
	Target     string `json:"target,omitempty"`
	Status     string `json:"status"` // running|done|error|blocked
	InputBrief string `json:"inputBrief,omitempty"`
	OutputTail string `json:"outputTail,omitempty"`
	DurationMs int64  `json:"durationMs,omitempty"`
}

// LabWork 对应 lab_works 持久化协调工作单元（DS-Bot works 表）。
type LabWork struct {
	WorkID            string  `json:"workId"`
	WorkRef           string  `json:"workRef"`
	ProjectID         string  `json:"projectId"`
	BotRole           BotRole `json:"botRole"`
	Kind              string  `json:"kind"` // room_work|dm|task
	LogicalAddress    string  `json:"logicalAddress"`
	Status            string  `json:"status"` // queued|running|waiting|paused|needs_verification|done|failed|stopped
	ParentWorkID      string  `json:"parentWorkId,omitempty"`
	RootWorkID        string  `json:"rootWorkId,omitempty"`
	BranchID          string  `json:"branchId,omitempty"`
	Title             string  `json:"title"`
	Revision          int     `json:"revision"`
	ProgressSignature string  `json:"progressSignature,omitempty"`
	StagnationCount   int     `json:"stagnationCount"`
	PauseReason       string  `json:"pauseReason,omitempty"`
	ResultSummary     string  `json:"resultSummary,omitempty"`
	ErrorMessage      string  `json:"errorMessage,omitempty"`
	CreatedAt         string  `json:"createdAt"`
	UpdatedAt         string  `json:"updatedAt"`
	FinishedAt        string  `json:"finishedAt,omitempty"`
}

// LabCall 对应 lab_calls Bot 间 Call & Return 委派记录。
type LabCall struct {
	CallID        string  `json:"callId"`
	ProjectID     string  `json:"projectId"`
	ParentWorkID  string  `json:"parentWorkId"`
	ChildWorkID   string  `json:"childWorkId"`
	CallerRole    BotRole `json:"callerRole"`
	CalleeRole    BotRole `json:"calleeRole"`
	ReturnAddress string  `json:"returnAddress"`
	Status        string  `json:"status"` // open|done|failed|stopped
	ResultSummary string  `json:"resultSummary,omitempty"`
	CreatedAt     string  `json:"createdAt"`
	UpdatedAt     string  `json:"updatedAt"`
	SettledAt     string  `json:"settledAt,omitempty"`
}

// LabWait 对应 lab_waits 未决等待栅栏。
type LabWait struct {
	WaitID       string `json:"waitId"`
	ProjectID    string `json:"projectId"`
	WorkID       string `json:"workId"`
	Kind         string `json:"kind"` // call|ask|approval|user_question
	TargetID     string `json:"targetId"`
	TargetWorkID string `json:"targetWorkId,omitempty"`
	Status       string `json:"status"` // open|resolved|cancelled
	Resolution   string `json:"resolution,omitempty"`
	CreatedAt    string `json:"createdAt"`
	UpdatedAt    string `json:"updatedAt"`
	ResolvedAt   string `json:"resolvedAt,omitempty"`
}

// LabInboxEntry 对应 lab_inbox 静音注记/追问/结果投递队列。
type LabInboxEntry struct {
	ID            string  `json:"id"`
	ProjectID     string  `json:"projectId"`
	WorkID        string  `json:"workId,omitempty"`
	Seq           int     `json:"seq"`
	Kind          string  `json:"kind"` // request|revise|ask|answer|result|note
	SenderRole    BotRole `json:"senderRole"`
	RecipientRole BotRole `json:"recipientRole"`
	CallID        string  `json:"callId,omitempty"`
	WaitID        string  `json:"waitId,omitempty"`
	Body          string  `json:"body"`
	ReadAt        string  `json:"readAt,omitempty"`
	CreatedAt     string  `json:"createdAt"`
}

// LabCoordinationSnapshot 聚合课题的协调树、等待图与活跃堵塞摘要（驱动灵动岛与工作卡）。
type LabCoordinationSnapshot struct {
	Works          []LabWork       `json:"works"`
	Calls          []LabCall       `json:"calls"`
	Waits          []LabWait       `json:"waits"`
	UnreadInbox    []LabInboxEntry `json:"unreadInbox"`
	ActiveCount    int             `json:"activeCount"`
	WaitingCount   int             `json:"waitingCount"`
	PausedCount    int             `json:"pausedCount"`
	PendingWaits   int             `json:"pendingWaits"`
	BlockedSummary string          `json:"blockedSummary,omitempty"`
}

// BotEnvelope 是 Bot 间通信的唯一合法信封（Summary 强制截断 <= 300 字符）。
type BotEnvelope struct {
	ID             string             `json:"id"`
	ProjectID      string             `json:"projectId"`
	ThreadID       string             `json:"threadId,omitempty"`
	Scope          string             `json:"scope,omitempty"`        // room | dm:<role> | thread:<id>
	DispatchMode   string             `json:"dispatchMode,omitempty"` // visible | invite | call
	WorkID         string             `json:"workId,omitempty"`
	Sender         BotRole            `json:"sender"`
	Recipient      BotRole            `json:"recipient"`
	Kind           string             `json:"kind"` // intake|brief|proposal|critique|approval|sanity|metric|comparison|veto|report|steer|system
	BranchID       string             `json:"branchId,omitempty"`
	RunID          string             `json:"runId,omitempty"`
	ArtifactPaths  []string           `json:"artifactPaths,omitempty"`
	ToolCalls      []LabToolCallTrace `json:"toolCalls,omitempty"`
	Summary        string             `json:"summary"`
	Payload        json.RawMessage    `json:"payload,omitempty"`
	ApprovalStatus string             `json:"approvalStatus,omitempty"` // ""|pending|approved|rejected
	CreatedAt      string             `json:"createdAt"`
}

// BotMemoryEntry 对应 lab_bot_memories 表。
type BotMemoryEntry struct {
	ID           string  `json:"id"`
	ProjectID    string  `json:"projectId,omitempty"`
	BotRole      BotRole `json:"botRole"`
	BranchID     string  `json:"branchId,omitempty"`
	Kind         string  `json:"kind"` // memory|negative_result|pitfall|criterion
	Title        string  `json:"title"`
	Content      string  `json:"content"`
	MemoryMDPath string  `json:"memoryMdPath,omitempty"`
	Enabled      bool    `json:"enabled"`
	CreatedAt    string  `json:"createdAt"`
	UpdatedAt    string  `json:"updatedAt"`
}

type BotMemoryBundle struct {
	Role            BotRole          `json:"role"`
	MemoryMDPath    string           `json:"memoryMdPath"`
	Markdown        string           `json:"markdown"`
	Entries         []BotMemoryEntry `json:"entries"`
	NegativeResults []BotMemoryEntry `json:"negativeResults"`
}

type BotStatus struct {
	Role       BotRole `json:"role"`
	Active     bool    `json:"active"`
	Activity   string  `json:"activity"`
	GPUUtilPct int     `json:"gpuUtilPct,omitempty"`
	UpdatedAt  string  `json:"updatedAt,omitempty"`
}

type LabEvent struct {
	Type      string   `json:"type"` // hello|ready|resync_required|message|stream|tool_call|work_update|project_status|branch_update|run_recorded|bot_status
	Seq       int64    `json:"seq,omitempty"`
	BootID    string   `json:"bootId,omitempty"`
	ProjectID string   `json:"projectId"`
	Stage     LabStage `json:"stage,omitempty"`
	Message   string   `json:"message,omitempty"`
	Payload   any      `json:"payload,omitempty"`
	Timestamp string   `json:"timestamp,omitempty"`
}

// LabStreamChunk 是 Bot 流式输出与实时工具轨迹的增量载荷。
type LabStreamChunk struct {
	StreamID  string            `json:"streamId"`
	Scope     string            `json:"scope"`
	Role      BotRole           `json:"role"`
	WorkID    string            `json:"workId,omitempty"`
	Phase     string            `json:"phase"` // start|delta|tool|end
	Delta     string            `json:"delta,omitempty"`
	ToolCall  *LabToolCallTrace `json:"toolCall,omitempty"`
	FinalText string            `json:"finalText,omitempty"`
}

type ProjectDetail struct {
	Project       LabProject               `json:"project"`
	Branches      []LabBranch              `json:"branches"`
	Runs          []LabRun                 `json:"runs"`
	Messages      []BotEnvelope            `json:"messages"`
	BotStatuses   []BotStatus              `json:"botStatuses"`
	StageMeta     []LabStageMeta           `json:"stageMeta"`
	Coordination  *LabCoordinationSnapshot `json:"coordination,omitempty"`
	LatexTable    string                   `json:"latexTable"`
	MarkdownTable string                   `json:"markdownTable"`
}

type CreateProjectRequest struct {
	Title        string                    `json:"title,omitempty"`
	Goal         string                    `json:"goal"`
	Domain       string                    `json:"domain,omitempty"`
	RepoPath     string                    `json:"repoPath,omitempty"`
	MutablePaths []string                  `json:"mutablePaths,omitempty"`
	FrozenPaths  []string                  `json:"frozenPaths,omitempty"`
	SeedDocKeys  []string                  `json:"seedDocKeys,omitempty"`
	BotRoutes    map[string]BotRouteConfig `json:"botRoutes,omitempty"`
	AutoStart    bool                      `json:"autoStart"`
}

type ApprovalRequest struct {
	Decision          string   `json:"decision"` // approve|reject
	ApprovedBranchIDs []string `json:"approvedBranchIds,omitempty"`
	Note              string   `json:"note,omitempty"`
}

type MentionRequest struct {
	Text   string  `json:"text"`
	Target BotRole `json:"target,omitempty"`
	Scope  string  `json:"scope,omitempty"` // room | dm:<role>
}

type CoordinationActionRequest struct {
	Action string `json:"action"` // resume|cancel|drop_wait|clear_scope
	WorkID string `json:"workId,omitempty"`
	WaitID string `json:"waitId,omitempty"`
	Scope  string `json:"scope,omitempty"`
	Note   string `json:"note,omitempty"`
}

type BranchCodeDiff struct {
	BranchID          string   `json:"branchId"`
	BranchName        string   `json:"branchName"`
	WorktreePath      string   `json:"worktreePath"`
	FrozenSHA256      string   `json:"frozenSha256"`
	FrozenIntact      bool     `json:"frozenIntact"`
	MutableFiles      []string `json:"mutableFiles"`
	FrozenFiles       []string `json:"frozenFiles"`
	DiffText          string   `json:"diffText"`
	ActiveFileName    string   `json:"activeFileName,omitempty"`
	ActiveFileContent string   `json:"activeFileContent,omitempty"`
}

// LedgerVerificationReport 记录文本中所有 [run:<id>] 引用与 SQLite 账本的一致性核验。
type LedgerVerificationReport struct {
	Passed      bool     `json:"passed"`
	CheckedRuns int      `json:"checkedRuns"`
	MissingRuns []string `json:"missingRuns,omitempty"`
	Mismatches  []string `json:"mismatches,omitempty"`
}
