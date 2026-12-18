package researchbot

import (
	"context"
	"strings"

	"cbctv2/server/internal/ai"
)

// ScopedBotChatID returns a group-isolated member DM chat ID ("<groupID>::<botID>")
// when groupID is non-empty, or the bare botID for standalone DMs.
func ScopedBotChatID(groupID, botID string) string {
	gid := strings.TrimSpace(groupID)
	bid := strings.TrimSpace(botID)
	if gid != "" && bid != "" {
		return gid + "::" + bid
	}
	return bid
}

// ParseScopedBotChatID splits "<groupID>::<botID>" into (groupID, botID).
// Bare "<botID>" returns ("", botID).
func ParseScopedBotChatID(chatID string) (string, string) {
	if idx := strings.Index(chatID, "::"); idx > 0 {
		return strings.TrimSpace(chatID[:idx]), strings.TrimSpace(chatID[idx+2:])
	}
	return "", strings.TrimSpace(chatID)
}

// ChatKind identifies which surface a message belongs to.
type ChatKind string

const (
	ChatKindBot   ChatKind = "bot"
	ChatKindGroup ChatKind = "group"
	ChatKindSide  ChatKind = "side"
	ChatKindWork  ChatKind = "work"
)

// BuildSessionKey builds the canonical 3-part session coordinate: chatKind:chatId:partId.
func BuildSessionKey(kind ChatKind, chatID, partID string) string {
	pid := partID
	if pid == "" {
		if kind == ChatKindWork {
			pid = "main"
		} else {
			pid = "part_1"
		}
	}
	return string(kind) + ":" + chatID + ":" + pid
}

// TurnOptions overrides a bot's model/effort/permission for a single turn
// without mutating the persisted bot configuration.
type TurnOptions struct {
	Model            string `json:"model,omitempty"`
	Effort           string `json:"effort,omitempty"`
	PermissionPreset string `json:"permissionPreset,omitempty"`
}

type Bot struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Role        string `json:"role"`
	Shape       string `json:"shape"`
	Color       string `json:"color"`
	AvatarImage string `json:"avatarImage,omitempty"`
	IsMain      bool   `json:"isMain"`
	Engine      string `json:"engine,omitempty"`
	ModelRef    string `json:"modelRef,omitempty"`
	Effort      string `json:"effort,omitempty"`
	// ForcedEffort carries a per-turn effort override from the composer; it is
	// never persisted or serialized.
	ForcedEffort     string     `json:"-"`
	PresenceStatus   string     `json:"presenceStatus,omitempty"`
	Instructions     string     `json:"instructions,omitempty"`
	PermissionPreset string     `json:"permissionPreset"`
	WorkDir          string     `json:"workDir,omitempty"`
	ExtraDirs        []string   `json:"extraDirs,omitempty"`
	SkillIDs         []string   `json:"skillIds,omitempty"`
	PrivateMode      bool       `json:"privateMode"`
	SectionID        string     `json:"sectionId,omitempty"`
	Pinned           bool       `json:"pinned"`
	PinOrder         int        `json:"pinOrder"`
	Hidden           bool       `json:"hidden"`
	CurrentPartID    string     `json:"currentPartId"`
	Parts            []ChatPart `json:"parts"`
	CreatedAt        string     `json:"createdAt"`
	UpdatedAt        string     `json:"updatedAt"`
}

type ChatPart struct {
	ID        string `json:"id"`
	Title     string `json:"title,omitempty"`
	Summary   string `json:"summary,omitempty"`
	CreatedAt string `json:"createdAt"`
}

type GroupTodo struct {
	ID        string `json:"id"`
	Text      string `json:"text"`
	Done      bool   `json:"done"`
	CreatedBy string `json:"createdBy,omitempty"`
	CreatedAt string `json:"createdAt"`
}

type GroupTask struct {
	ID        string `json:"id"`
	BotID     string `json:"botId"`
	Goal      string `json:"goal"`
	Status    string `json:"status"` // active | review | blocked | done | cancelled
	Progress  string `json:"progress,omitempty"`
	Result    string `json:"result,omitempty"`
	Reason    string `json:"reason,omitempty"`
	StartedAt string `json:"startedAt"`
	UpdatedAt string `json:"updatedAt"`
}

type GoalTask struct {
	ID       string `json:"id"`
	BotID    string `json:"botId"`
	Task     string `json:"task"`
	Status   string `json:"status"` // pending | working | reported | done
	Report   string `json:"report,omitempty"`
	Evidence string `json:"evidence,omitempty"`
}

type GoalStage struct {
	ID         string     `json:"id"`
	Title      string     `json:"title"`
	Acceptance string     `json:"acceptance"`
	Status     string     `json:"status"` // pending | active | passed | reworked
	Reworks    int        `json:"reworks,omitempty"`
	Tasks      []GoalTask `json:"tasks"`
}

type GoalEvent struct {
	At   string `json:"at"`
	Kind string `json:"kind"`
	By   string `json:"by,omitempty"`
	Text string `json:"text,omitempty"`
}

type Goal struct {
	ID          string      `json:"id"`
	Revision    int         `json:"revision"`
	Status      string      `json:"status"` // drafting | running | paused | completed | cancelled
	Title       string      `json:"title"`
	Brief       string      `json:"brief,omitempty"`
	Objective   string      `json:"objective,omitempty"`
	Acceptance  string      `json:"acceptance,omitempty"`
	Constraints []string    `json:"constraints,omitempty"`
	Stages      []GoalStage `json:"stages"`
	Current     int         `json:"current"`
	Events      []GoalEvent `json:"events,omitempty"`
	Summary     string      `json:"summary,omitempty"`
	CreatedAt   string      `json:"createdAt"`
	UpdatedAt   string      `json:"updatedAt"`
}

type Group struct {
	ID               string      `json:"id"`
	Name             string      `json:"name"`
	Named            bool        `json:"named"`
	Notice           string      `json:"notice,omitempty"`
	AvatarImage      string      `json:"avatarImage,omitempty"`
	Mode             string      `json:"mode"` // admin | everyone
	AdminBotID       string      `json:"adminBotId"`
	Members          []string    `json:"members"`
	PermissionPreset string      `json:"permissionPreset"`
	WorkDir          string      `json:"workDir,omitempty"`
	ExtraDirs        []string    `json:"extraDirs,omitempty"`
	SectionID        string      `json:"sectionId,omitempty"`
	Pinned           bool        `json:"pinned"`
	PinOrder         int         `json:"pinOrder"`
	Hidden           bool        `json:"hidden"`
	RepoPath             string                `json:"repoPath,omitempty"`
	FrozenPaths          []string              `json:"frozenPaths,omitempty"`
	TrainCmd             string                `json:"trainCmd,omitempty"`
	EvalCmd              string                `json:"evalCmd,omitempty"`
	GoalStage            string                `json:"goalStage,omitempty"`
	PipelineStage        string                `json:"pipelineStage,omitempty"`
	AutoPilot            string                `json:"autoPilot,omitempty"`
	PipelineMeta         *ResearchPipelineMeta `json:"pipelineMeta,omitempty"`
	TopicGoal            string                `json:"topicGoal,omitempty"`
	TopicLocked          bool                  `json:"topicLocked,omitempty"`
	SeedPapers           []string              `json:"seedPapers,omitempty"`
	ComputeNodeID        string                `json:"computeNodeId,omitempty"`
	AssignedGPUIDs       string                `json:"assignedGpuIds,omitempty"`
	ComputeTier          string                `json:"computeTier,omitempty"`
	PathMode             string                `json:"pathMode,omitempty"` // local_only | remote_direct | local_sync_remote | none
	RemoteRepoPath       string                `json:"remoteRepoPath,omitempty"`
	RemoteDataMount      string                `json:"remoteDataMount,omitempty"`
	FrozenBaselineSHA256 string                `json:"frozenBaselineSha256,omitempty"`
	Goal             *Goal                 `json:"goal,omitempty"`
	PastGoals        []Goal      `json:"pastGoals,omitempty"`
	Todos            []GroupTodo `json:"todos"`
	Tasks            []GroupTask `json:"tasks"`
	CurrentPartID    string      `json:"currentPartId"`
	Parts            []ChatPart  `json:"parts"`
	CreatedAt        string      `json:"createdAt"`
	UpdatedAt        string      `json:"updatedAt"`
}

// IsResearchGroup reports whether a group is configured as a ReadX Lab research topic group.
func (g Group) IsResearchGroup() bool {
	if g.TopicGoal != "" || g.TopicLocked || g.RepoPath != "" || g.RemoteRepoPath != "" || g.TrainCmd != "" || g.EvalCmd != "" || g.GoalStage != "" || g.PipelineStage != "" || len(g.FrozenPaths) > 0 {
		return true
	}
	hasChief := false
	researchMembers := 0
	for _, id := range g.Members {
		switch strings.ToLower(strings.TrimSpace(id)) {
		case "chief":
			hasChief = true
		case "scout", "scholar", "architect", "engineer", "runner", "critic", "writer":
			researchMembers++
		}
	}
	return researchMembers >= 2 || (hasChief && researchMembers >= 1)
}

type InnovationCandidate struct {
	ID                 string             `json:"id"`
	Title              string             `json:"title"`
	Axis               string             `json:"axis,omitempty"` // representation | optimization | inference
	TargetFailure      string             `json:"targetFailure,omitempty"`
	BrokenAssumption   string             `json:"brokenAssumption,omitempty"`
	CoreMechanism      string             `json:"coreMechanism"`
	ComputeFootprint   string             `json:"computeFootprint,omitempty"`
	MinimalProbe       string             `json:"minimalProbe,omitempty"`
	CollisionQueries   []string           `json:"collisionQueries,omitempty"`
	NoveltyStatus      string             `json:"noveltyStatus,omitempty"` // green | yellow | red | unchecked
	ClosestCompetitors []string           `json:"closestCompetitors,omitempty"`
	NoveltySummary     string             `json:"noveltySummary,omitempty"`
	CriticScore        float64            `json:"criticScore,omitempty"`
	CriticScores       map[string]float64 `json:"criticScores,omitempty"`
	CriticVerdict      string             `json:"criticVerdict,omitempty"` // primary | fallback | rejected | falsified
	CriticComment      string             `json:"criticComment,omitempty"`
	RejectionRisk      string             `json:"rejectionRisk,omitempty"`
	SupportingCiteKeys []string           `json:"supportingCiteKeys,omitempty"`
}

type ResearchPipelineMeta struct {
	TopicTitle           string                `json:"topicTitle,omitempty"`
	Track                string                `json:"track,omitempty"` // track_a_code | track_b_protocol
	HardwareTier         string                `json:"hardwareTier,omitempty"`
	HardwareSummary      string                `json:"hardwareSummary,omitempty"`
	InferredCommands     bool                  `json:"inferredCommands,omitempty"`
	PendingMilestone     string                `json:"pendingMilestone,omitempty"`
	PendingMilestoneDesc string                `json:"pendingMilestoneDesc,omitempty"`
	GroundingPassed      bool                  `json:"groundingPassed,omitempty"`
	GroundingCheckedAt   string                `json:"groundingCheckedAt,omitempty"`
	GroundingErrors      []string              `json:"groundingErrors,omitempty"`
	VerifiedCitations    int                   `json:"verifiedCitations,omitempty"`
	ManuscriptReady      bool                  `json:"manuscriptReady,omitempty"`
	LatexProjectID       string                `json:"latexProjectId,omitempty"`
	ActiveBranch         string                `json:"activeBranch,omitempty"`
	VetoCount            int                   `json:"vetoCount,omitempty"`
	LastStageNote        string                `json:"lastStageNote,omitempty"`
	SelectedIdeaID       string                `json:"selectedIdeaId,omitempty"`
	SelectedIdeaTitle    string                `json:"selectedIdeaTitle,omitempty"`
	TriedIdeaIDs         []string              `json:"triedIdeaIds,omitempty"`
	CandidateIdeas          []InnovationCandidate `json:"candidateIdeas,omitempty"`
	IdeationPhase           string                `json:"ideationPhase,omitempty"` // candidates | novelty_check | critic_review | pitch_ready | selected
	IdeationRound           int                   `json:"ideationRound,omitempty"`
	PlanReviewRejects       int                   `json:"planReviewRejects,omitempty"`
	PlanPostRejectRevisions int                   `json:"planPostRejectRevisions,omitempty"`
	DraftReviewRejects      int                   `json:"draftReviewRejects,omitempty"`
	PivotCount              int                   `json:"pivotCount,omitempty"`
	MaxPivots               int                   `json:"maxPivots,omitempty"`
	ProbeCmd                string                `json:"probeCmd,omitempty"`
	ProbePassed             bool                  `json:"probePassed,omitempty"`
	LastRunKind             string                `json:"lastRunKind,omitempty"` // probe | full
	SeedIdeaID              string                `json:"seedIdeaId,omitempty"`
	SeedIdeaContext         string                `json:"seedIdeaContext,omitempty"`
	ExecutionPlan           *ExecutionPlan        `json:"executionPlan,omitempty"`
}

type ExecutionPlanStep struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Status string `json:"status"` // pending | in_progress | completed | error
	Detail string `json:"detail,omitempty"`
}

type ExecutionPlan struct {
	PlanID     string              `json:"planId"`
	WorkID     string              `json:"workId,omitempty"`
	Title      string              `json:"title,omitempty"`
	SourcePath string              `json:"sourcePath,omitempty"`
	UpdatedBy  string              `json:"updatedBy,omitempty"`
	UpdatedAt  string              `json:"updatedAt,omitempty"`
	Steps      []ExecutionPlanStep `json:"steps"`
}

type ExperimentSpecSummary struct {
	Path        string   `json:"path"`
	Title       string   `json:"title"`
	Positioning string   `json:"positioning,omitempty"`
	Hypothesis  string   `json:"hypothesis,omitempty"`
	Sections    []string `json:"sections,omitempty"`
	StepPreview []string `json:"stepPreview,omitempty"`
	CharCount   int      `json:"charCount"`
	UpdatedAt   string   `json:"updatedAt"`
}

type ExperimentRun struct {
	ID            string             `json:"id"`
	GroupID       string             `json:"groupId"`
	Branch        string             `json:"branch"`
	RoleTag       string             `json:"roleTag"` // baseline | proposed | ablation | sanity
	CommitSHA     string             `json:"commitSha,omitempty"`
	Command       string             `json:"command"`
	FinalCommand  string             `json:"finalCommand,omitempty"`
	WorkDir       string             `json:"workDir,omitempty"`
	HardwareLabel string             `json:"hardwareLabel,omitempty"`
	ExitCode      int                `json:"exitCode"`
	Success       bool               `json:"success"`
	OOMDowngrades int                `json:"oomDowngrades"`
	RuntimeSec    float64            `json:"runtimeSec"`
	FrozenIntact  bool               `json:"frozenIntact"`
	FrozenSHA256  string             `json:"frozenSha256,omitempty"`
	Metrics       map[string]float64 `json:"metrics"`
	Artifacts     []string           `json:"artifacts"`
	StdoutTail    string             `json:"stdoutTail,omitempty"`
	StderrTail    string             `json:"stderrTail,omitempty"`
	ReviewStatus  string             `json:"reviewStatus"` // pending | approved | vetoed
	ReviewNote    string             `json:"reviewNote,omitempty"`
	CreatedAt     string             `json:"createdAt"`
}

type ExperimentAggregationRow struct {
	RunID         string             `json:"runId"`
	Branch        string             `json:"branch"`
	RoleTag       string             `json:"roleTag"`
	Metrics       map[string]float64 `json:"metrics"`
	Deltas        map[string]float64 `json:"deltas"`
	OOMDowngrades int                `json:"oomDowngrades"`
	RuntimeSec    float64            `json:"runtimeSec"`
	FrozenIntact  bool               `json:"frozenIntact"`
	FrozenSHA256  string             `json:"frozenSha256,omitempty"`
	ReviewStatus  string             `json:"reviewStatus"`
	ReviewNote    string             `json:"reviewNote,omitempty"`
	Artifacts     []string           `json:"artifacts"`
	Excluded      bool               `json:"excluded"`
	ExcludeReason string             `json:"excludeReason,omitempty"`
}

type ExperimentAggregation struct {
	GroupID        string                     `json:"groupId"`
	BaselineBranch string                     `json:"baselineBranch,omitempty"`
	MetricKeys     []string                   `json:"metricKeys"`
	ValidCount     int                        `json:"validCount"`
	ExcludedCount  int                        `json:"excludedCount"`
	Rows           []ExperimentAggregationRow `json:"rows"`
	LatexTable     string                     `json:"latexTable"`
	GeneratedAt    string                     `json:"generatedAt"`
}

type VerifiedCitation struct {
	ID        string `json:"id"`
	GroupID   string `json:"groupId"`
	CiteKey   string `json:"citeKey"`
	DocKey    string `json:"docKey,omitempty"`
	Title     string `json:"title"`
	Authors   string `json:"authors,omitempty"`
	Year      int    `json:"year,omitempty"`
	Venue     string `json:"venue,omitempty"`
	DOI       string `json:"doi,omitempty"`
	ArxivID   string `json:"arxivId,omitempty"`
	BibTeX    string `json:"bibtex,omitempty"`
	CreatedAt string `json:"createdAt"`
}

type ManuscriptFile struct {
	Path      string `json:"path"`
	Name      string `json:"name"`
	Kind      string `json:"kind"` // markdown | latex | bibtex | table | other
	SizeBytes int64  `json:"sizeBytes"`
	UpdatedAt string `json:"updatedAt,omitempty"`
}

type ManuscriptBundle struct {
	GroupID          string             `json:"groupId"`
	Title            string             `json:"title,omitempty"`
	Track            string             `json:"track,omitempty"`
	Files            []ManuscriptFile   `json:"files"`
	ActiveFile       string             `json:"activeFile,omitempty"`
	ActiveContent    string             `json:"activeContent,omitempty"`
	Citations        []VerifiedCitation `json:"citations"`
	GroundingPassed  bool               `json:"groundingPassed"`
	GroundingErrors  []string           `json:"groundingErrors,omitempty"`
	LatexReady       bool               `json:"latexReady"`
	LatexProjectID   string             `json:"latexProjectId,omitempty"`
	HasRealRuns      bool               `json:"hasRealRuns"`
}

type HeterogeneousCheck struct {
	SameFamily       bool   `json:"sameFamily"`
	ArchitectModel   string `json:"architectModel,omitempty"`
	CriticModel      string `json:"criticModel,omitempty"`
	ArchitectFamily  string `json:"architectFamily,omitempty"`
	CriticFamily     string `json:"criticFamily,omitempty"`
	WarningMessage   string `json:"warningMessage,omitempty"`
}

type Section struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Color     string `json:"color"`
	Collapsed bool   `json:"collapsed"`
	SortOrder int    `json:"sortOrder"`
	CreatedAt string `json:"createdAt"`
}

type ToolCallTrace struct {
	ID        string `json:"id"`
	Tool      string `json:"tool"`
	Label     string `json:"label"`
	Args      string `json:"args,omitempty"`
	Status    string `json:"status"` // running | ok | error
	Summary   string `json:"summary,omitempty"`
	Detail    string `json:"detail,omitempty"`
	ElapsedMs int64  `json:"elapsedMs,omitempty"`
}

type WidgetOption struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

type WidgetChartPoint struct {
	Label string  `json:"label"`
	Value float64 `json:"value"`
	Color string  `json:"color,omitempty"`
}

type WidgetCard struct {
	ID          string             `json:"id"`
	Kind        string             `json:"kind"` // ask_user | secret | deepview | confirm | approval | execution_plan | experiment_spec
	Title       string             `json:"title,omitempty"`
	Prompt      string             `json:"prompt,omitempty"`
	ViewType    string             `json:"viewType,omitempty"` // bar | line | donut | table | metrics | steps | form
	Options     []WidgetOption     `json:"options,omitempty"`
	AllowCustom bool               `json:"allowCustom,omitempty"`
	MultiSelect bool               `json:"multiSelect,omitempty"`
	SecretName  string             `json:"secretName,omitempty"`
	Delivery    string             `json:"delivery,omitempty"`
	Metrics     []map[string]any   `json:"metrics,omitempty"`
	Points      []WidgetChartPoint `json:"points,omitempty"`
	Columns     []string           `json:"columns,omitempty"`
	Rows        [][]string         `json:"rows,omitempty"`
	Steps       []map[string]any   `json:"steps,omitempty"`
	RawJSON     string             `json:"rawJson,omitempty"`
	Status      string             `json:"status"` // pending | answered | cancelled
	Answer      string             `json:"answer,omitempty"`
	AnsweredAt  string             `json:"answeredAt,omitempty"`
}

type MessageAttachment struct {
	Name    string `json:"name"`
	Path    string `json:"path,omitempty"`
	Kind    string `json:"kind"` // file | image | chat_ref | paper
	RefID   string `json:"refId,omitempty"`
	Excerpt string `json:"excerpt,omitempty"`
	DataURL string `json:"dataUrl,omitempty"`
	Mime    string `json:"mime,omitempty"`
	Size    int    `json:"size,omitempty"`
}

type MessageReaction struct {
	Emoji string   `json:"emoji"`
	Users []string `json:"users"`
}

type MessageUsage struct {
	Provider        string `json:"provider,omitempty"`
	Model           string `json:"model,omitempty"`
	InputTokens     int    `json:"inputTokens"`
	CacheReadTokens int    `json:"cacheReadTokens"`
	OutputTokens    int    `json:"outputTokens"`
}

type Message struct {
	ID           string              `json:"id"`
	Seq          int64               `json:"seq"`
	ChatKind     ChatKind            `json:"chatKind"`
	ChatID       string              `json:"chatId"`
	PartID       string              `json:"partId"`
	SenderKind   string              `json:"senderKind"` // user | bot | system
	SenderID     string              `json:"senderId,omitempty"`
	SenderName   string              `json:"senderName,omitempty"`
	RecipientID  string              `json:"recipientId,omitempty"`
	WorkID       string              `json:"workId,omitempty"`
	ReplyToMsgID string              `json:"replyToMsgId,omitempty"`
	Thinking     string              `json:"thinking,omitempty"`
	Content      string              `json:"content"`
	ToolCalls    []ToolCallTrace     `json:"toolCalls,omitempty"`
	Widgets      []WidgetCard        `json:"widgets,omitempty"`
	Attachments  []MessageAttachment `json:"attachments,omitempty"`
	Reactions    []MessageReaction   `json:"reactions,omitempty"`
	Usage        *MessageUsage       `json:"usage,omitempty"`
	Status       string              `json:"status"` // streaming | done | error | stopped
	DurationMs   int64               `json:"durationMs,omitempty"`
	CreatedAt    string              `json:"createdAt"`
}

type Work struct {
	WorkID          string `json:"workId"`
	WorkRef         string `json:"workRef"`
	BotID           string `json:"botId"`
	RoomID          string `json:"roomId,omitempty"`
	ParentWorkID    string `json:"parentWorkId,omitempty"`
	CallerBotID     string `json:"callerBotId,omitempty"`
	Kind            string `json:"kind"`
	DeliverTo       string `json:"deliverTo"`
	Goal            string `json:"goal"`
	Status          string `json:"status"`
	StagnationCount int    `json:"stagnationCount"`
	PauseReason     string `json:"pauseReason,omitempty"`
	ResultSummary   string `json:"resultSummary,omitempty"`
	ErrorMessage    string `json:"errorMessage,omitempty"`
	CreatedAt       string `json:"createdAt"`
	UpdatedAt       string `json:"updatedAt"`
	FinishedAt      string `json:"finishedAt,omitempty"`
}

type Call struct {
	CallID        string `json:"callId"`
	ParentWorkID  string `json:"parentWorkId"`
	ChildWorkID   string `json:"childWorkId"`
	CallerBotID   string `json:"callerBotId"`
	CalleeBotID   string `json:"calleeBotId"`
	RoomID        string `json:"roomId,omitempty"`
	Goal          string `json:"goal"`
	Status        string `json:"status"` // open | waiting_answer | done | failed | stopped
	Question      string `json:"question,omitempty"`
	Answer        string `json:"answer,omitempty"`
	ResultSummary string `json:"resultSummary,omitempty"`
	CreatedAt     string `json:"createdAt"`
	UpdatedAt     string `json:"updatedAt"`
	SettledAt     string `json:"settledAt,omitempty"`
}

type Wait struct {
	WaitID      string `json:"waitId"`
	WorkID      string `json:"workId"`
	BlockerKind string `json:"blockerKind"`
	BlockerID   string `json:"blockerId"`
	BotID       string `json:"botId,omitempty"`
	RoomID      string `json:"roomId,omitempty"`
	Reason      string `json:"reason"`
	Status      string `json:"status"` // open | resolved | dropped
	CreatedAt   string `json:"createdAt"`
	ResolvedAt  string `json:"resolvedAt,omitempty"`
}

type MemoryEntry struct {
	ID        string `json:"id"`
	Scope     string `json:"scope"` // team | group | bot
	OwnerID   string `json:"ownerId,omitempty"`
	Content   string `json:"content"`
	Kind      string `json:"kind"`
	Enabled   bool   `json:"enabled"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
}

type MemorySnapshot struct {
	ID        string `json:"id"`
	Scope     string `json:"scope"`
	OwnerID   string `json:"ownerId,omitempty"`
	Markdown  string `json:"markdown"`
	Note      string `json:"note,omitempty"`
	CreatedAt string `json:"createdAt"`
}

type Schedule struct {
	ID          string `json:"id"`
	TargetKind  string `json:"targetKind"` // bot | group
	TargetID    string `json:"targetId"`
	Title       string `json:"title"`
	Prompt      string `json:"prompt"`
	RRule       string `json:"rrule,omitempty"`
	IntervalSec int    `json:"intervalSec"`
	NextRunAt   string `json:"nextRunAt,omitempty"`
	LastRunAt   string `json:"lastRunAt,omitempty"`
	LastStatus  string `json:"lastStatus,omitempty"`
	Active      bool   `json:"active"`
	CreatedAt   string `json:"createdAt"`
	UpdatedAt   string `json:"updatedAt"`
}

type SecretEntry struct {
	Name      string `json:"name"`
	Masked    string `json:"masked"`
	Delivery  string `json:"delivery"` // env | file
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
}

type ProviderModel struct {
	ID              string   `json:"id"`
	Name            string   `json:"name"`
	Efforts         []string `json:"efforts,omitempty"`
	SupportsVision  bool     `json:"supportsVision,omitempty"`
	ContextLength   int      `json:"contextLength,omitempty"`
	MaxOutputTokens int      `json:"maxOutputTokens,omitempty"`
	Free            bool     `json:"free,omitempty"`
	Reasoning       bool     `json:"reasoning,omitempty"`
	OwnedBy         string   `json:"ownedBy,omitempty"`
}

type Provider struct {
	ID           string          `json:"id"`
	Name         string          `json:"name"`
	Kind         string          `json:"kind"` // openai | deepseek | anthropic | gemini | ollama | custom
	BaseURL      string          `json:"baseUrl"`
	APIKeyMasked string          `json:"apiKeyMasked"`
	HasKey       bool            `json:"hasKey"`
	Models       []ProviderModel `json:"models"`
	DefaultModel string          `json:"defaultModel,omitempty"`
	Enabled      bool            `json:"enabled"`
	ReadOnly     bool            `json:"readOnly,omitempty"`
	CreatedAt    string          `json:"createdAt,omitempty"`
	UpdatedAt    string          `json:"updatedAt,omitempty"`
}

type LocalAgentInfo struct {
	Route     string   `json:"route"` // cli/claude | cli/codex | cli/gemini
	Name      string   `json:"name"`
	Available bool     `json:"available"`
	Path      string   `json:"path,omitempty"`
	Models    []string `json:"models,omitempty"`
}

type UsageBucket struct {
	Day             string `json:"day"`
	InputTokens     int    `json:"inputTokens"`
	CacheReadTokens int    `json:"cacheReadTokens"`
	OutputTokens    int    `json:"outputTokens"`
	Calls           int    `json:"calls"`
}

type BotUsageSummary struct {
	BotID           string `json:"botId"`
	BotName         string `json:"botName"`
	InputTokens     int    `json:"inputTokens"`
	CacheReadTokens int    `json:"cacheReadTokens"`
	OutputTokens    int    `json:"outputTokens"`
	Calls           int    `json:"calls"`
	CacheHitRate    int    `json:"cacheHitRate"`
}

type UsageSummary struct {
	TotalInputTokens     int               `json:"totalInputTokens"`
	TotalCacheReadTokens int               `json:"totalCacheReadTokens"`
	TotalOutputTokens    int               `json:"totalOutputTokens"`
	TotalCalls           int               `json:"totalCalls"`
	CacheHitRate         int               `json:"cacheHitRate"`
	Days                 []UsageBucket     `json:"days"`
	ByBot                []BotUsageSummary `json:"byBot"`
}

type CustomThemeSpec struct {
	ID    string            `json:"id"`
	Label string            `json:"label"`
	Light map[string]string `json:"light"`
	Dark  map[string]string `json:"dark"`
}

type AppearancePrefs struct {
	Theme        string            `json:"theme"` // deepseek | mono | paper | moonlight | fei | my-*
	Mode         string            `json:"mode"`  // system | light | dark
	Accent       string            `json:"accent,omitempty"`
	Layout       string            `json:"layout"`       // bubble | flat
	Density      string            `json:"density"`      // compact | standard | roomy
	AvatarMotion string            `json:"avatarMotion"` // quiet | normal | lively
	Effects      string            `json:"effects"`      // full | reduced | off
	MessageWidth int               `json:"messageWidth"` // 55..100 (%)
	FontSize     int               `json:"fontSize"`     // 12..18
	ShowThinking bool              `json:"showThinking"`
	CustomThemes []CustomThemeSpec `json:"customThemes,omitempty"`
	CustomCSS    string            `json:"customCss,omitempty"`
}

type InstalledSkill struct {
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	Pack          string   `json:"pack"`
	Source        string   `json:"source"` // managed | local
	SourceRepo    string   `json:"sourceRepo,omitempty"`
	Description   string   `json:"description"`
	SkillPath     string   `json:"skillPath,omitempty"`
	RelFiles      []string `json:"relFiles,omitempty"`
	HasReferences bool     `json:"hasReferences"`
	HasScripts    bool     `json:"hasScripts"`
	Enabled       bool     `json:"enabled"`
	Pinned        bool     `json:"pinned"`
	Removable     bool     `json:"removable"`
}

type TeamPrefs struct {
	Appearance         AppearancePrefs `json:"appearance"`
	EnterToSend        bool            `json:"enterToSend"`
	DefaultBotModel    string          `json:"defaultBotModel,omitempty"`
	DefaultPermission  string          `json:"defaultPermission"`
	MemorySizeTeam     int             `json:"memorySizeTeam"`
	MemorySizeGroup    int             `json:"memorySizeGroup"`
	MemorySizeBot      int             `json:"memorySizeBot"`
	BackgroundAfterSec     int             `json:"backgroundAfterSec"`
	SkillsAssignedInit       bool                `json:"skillsAssignedInit,omitempty"`
	ResearchTeamV7Upgraded   bool                `json:"researchTeamV7Upgraded,omitempty"`
	DefaultPermFullUpgraded  bool                `json:"defaultPermFullUpgraded,omitempty"`
	DisabledSkillIDs       []string            `json:"disabledSkillIds,omitempty"`
	PinnedSkillIDs         []string            `json:"pinnedSkillIds,omitempty"`
	SelectedModelsByProvider map[string][]string `json:"selectedModelsByProvider,omitempty"`
}

type BotRuntimeActivity struct {
	BotID      string `json:"botId"`
	ChatKind   string `json:"chatKind,omitempty"`
	ChatID     string `json:"chatId"`
	PartID     string `json:"partId,omitempty"`
	SessionKey string `json:"sessionKey,omitempty"`
	RunID      string `json:"runId,omitempty"`
	State      string `json:"state"` // idle | work | ask
	Doing      string `json:"doing,omitempty"`
	Since      string `json:"since,omitempty"`
	WorkID     string `json:"workId,omitempty"`
	RoomID     string `json:"roomId,omitempty"`
}

type RosterSnapshot struct {
	Bots            []Bot                `json:"bots"`
	Groups          []Group              `json:"groups"`
	Sections        []Section            `json:"sections"`
	MainBotIDs      []string             `json:"mainBotIds"`
	Prefs           TeamPrefs            `json:"prefs"`
	Providers       []Provider           `json:"providers"`
	LocalAgents     []LocalAgentInfo     `json:"localAgents"`
	InstalledSkills []InstalledSkill     `json:"installedSkills"`
	Schedules       []Schedule           `json:"schedules"`
	Secrets         []SecretEntry        `json:"secrets"`
	Works           []Work               `json:"works"`
	Calls           []Call               `json:"calls"`
	Waits           []Wait               `json:"waits"`
	Activities         []BotRuntimeActivity `json:"activities"`
	ComputeNodes       []ComputeNode        `json:"computeNodes,omitempty"`
	Previews           map[string]string    `json:"previews,omitempty"`
	HeterogeneousCheck *HeterogeneousCheck  `json:"heterogeneousCheck,omitempty"`
}

type GpuDevice struct {
	Index          int    `json:"index"`
	Name           string `json:"name"`
	MemoryTotalMB  int    `json:"memoryTotalMb"`
	MemoryFreeMB   int    `json:"memoryFreeMb"`
	UtilizationPct int    `json:"utilizationPct"`
}

type ComputeNodeHardware struct {
	Tier             string      `json:"tier,omitempty"`
	Accelerator      string      `json:"accelerator,omitempty"`
	GPUs             []GpuDevice `json:"gpus,omitempty"`
	CPUCores         int         `json:"cpuCores,omitempty"`
	RAMGB            int         `json:"ramGb,omitempty"`
	DiskFreeGB       int         `json:"diskFreeGb,omitempty"`
	PythonPath       string      `json:"pythonPath,omitempty"`
	TorchCUDA        bool        `json:"torchCuda,omitempty"`
	OS               string      `json:"os,omitempty"`
	Summary          string      `json:"summary,omitempty"`
	RecommendedScale string      `json:"recommendedScale,omitempty"`
	Notes            string      `json:"notes,omitempty"`
}

type ComputeNode struct {
	ID              string               `json:"id"`
	Name            string               `json:"name"`
	Kind            string               `json:"kind"` // local | remote_ssh
	Host            string               `json:"host,omitempty"`
	Port            int                  `json:"port,omitempty"`
	SSHUser         string               `json:"sshUser,omitempty"`
	ProxyJump       string               `json:"proxyJump,omitempty"`
	AuthKind        string               `json:"authKind,omitempty"` // local | key_path | secret_key | secret_password | ssh_agent
	AuthRef         string               `json:"authRef,omitempty"`
	HasSecret       bool                 `json:"hasSecret,omitempty"`
	HostFingerprint string               `json:"hostFingerprint,omitempty"`
	EnvInitCmd      string               `json:"envInitCmd,omitempty"`
	LastHardware    *ComputeNodeHardware `json:"lastHardware,omitempty"`
	LastProbedAt    string               `json:"lastProbedAt,omitempty"`
	CreatedAt       string               `json:"createdAt,omitempty"`
	UpdatedAt       string               `json:"updatedAt,omitempty"`
}

type ComputeNodeSaveInput struct {
	ID              string `json:"id,omitempty"`
	Name            string `json:"name"`
	Kind            string `json:"kind"`
	Host            string `json:"host"`
	Port            int    `json:"port"`
	SSHUser         string `json:"sshUser"`
	ProxyJump       string `json:"proxyJump"`
	AuthKind        string `json:"authKind"`
	AuthRef         string `json:"authRef"`
	SecretValue     string `json:"secretValue,omitempty"` // 明文私钥或密码，仅在写入时经 secretbox 加密，绝不回传前端
	HostFingerprint string `json:"hostFingerprint,omitempty"`
	EnvInitCmd      string `json:"envInitCmd"`
}

type GroupPreflightRequest struct {
	ComputeNodeID   string `json:"computeNodeId"`
	AssignedGPUIDs  string `json:"assignedGpuIds"`
	PathMode        string `json:"pathMode"` // local_only | remote_direct | local_sync_remote | none
	RepoPath        string `json:"repoPath"`
	RemoteRepoPath  string `json:"remoteRepoPath"`
	RemoteDataMount string `json:"remoteDataMount"`
}

type PreflightCheckItem struct {
	Key     string `json:"key"`
	Label   string `json:"label"`
	Status  string `json:"status"` // ok | warn | error | skipped
	Message string `json:"message"`
}

type GroupPreflightResult struct {
	OK                   bool                 `json:"ok"`
	ComputeTier          string               `json:"computeTier"`
	Hardware             *ComputeNodeHardware `json:"hardware,omitempty"`
	HostFingerprint      string               `json:"hostFingerprint,omitempty"`
	InferredTrainCmd     string               `json:"inferredTrainCmd,omitempty"`
	InferredEvalCmd      string               `json:"inferredEvalCmd,omitempty"`
	InferredFrozenPaths  []string             `json:"inferredFrozenPaths,omitempty"`
	FrozenBaselineSHA256 string               `json:"frozenBaselineSha256,omitempty"`
	IsGitRepo            bool                 `json:"isGitRepo"`
	DiskFreeGB           int                  `json:"diskFreeGb,omitempty"`
	Checks               []PreflightCheckItem `json:"checks"`
	Warnings             []string             `json:"warnings,omitempty"`
	Error                string               `json:"error,omitempty"`
}

type SSEEvent struct {
	Seq        int64  `json:"seq"`
	BootID     string `json:"bootId,omitempty"`
	Type       string `json:"type"` // hello | resync_required | roster | message | stream_delta | stream_thinking | tool_call | work | memory_updated | activity | usage
	ChatKind   string `json:"chatKind,omitempty"`
	ChatID     string `json:"chatId,omitempty"`
	PartID     string `json:"partId,omitempty"`
	SessionKey string `json:"sessionKey,omitempty"`
	RunID      string `json:"runId,omitempty"`
	BotID      string `json:"botId,omitempty"`
	MessageID  string `json:"messageId,omitempty"`
	Payload    any    `json:"payload,omitempty"`
	Timestamp  string `json:"timestamp"`
}

type ResearchIdeaEvidenceInput struct {
	PaperKey   string `json:"paperKey,omitempty"`
	PaperTitle string `json:"paperTitle,omitempty"`
	Origin     string `json:"origin,omitempty"`
	Excerpt    string `json:"excerpt"`
}

type ResearchIdeaSaveInput struct {
	Question    string                      `json:"question"`
	Observation string                      `json:"observation"`
	Hypothesis  string                      `json:"hypothesis"`
	Method      string                      `json:"method"`
	Experiment  string                      `json:"experiment"`
	Status      string                      `json:"status,omitempty"`
	Evidence    []ResearchIdeaEvidenceInput `json:"evidence,omitempty"`
}

// ExternalHooks connects ResearchBot Engine to ReadX's server capabilities.
type ExternalHooks struct {
	ResolveDefaultAI   func() (providerName, baseURL, model, apiKey, effort string, ready bool)
	ListReadXProviders func(ctx context.Context) []ProviderRecord
	ResolveAIClient    func(kind, baseURL, model, apiKey, effort string) (ai.Config, error)
	SearchPapers       func(ctx context.Context, query string, limit int) []map[string]any
	ReadPaper          func(ctx context.Context, key string, page int, query string) (string, error)
	SaveResearchIdea   func(ctx context.Context, input ResearchIdeaSaveInput) (map[string]any, error)
	ListResearchIdeas  func(ctx context.Context) ([]map[string]any, error)
}
