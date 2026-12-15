package dsbot

import (
	"context"

	"cbctv2/server/internal/ai"
)

// ChatKind identifies which surface a message belongs to.
type ChatKind string

const (
	ChatKindBot   ChatKind = "bot"
	ChatKindGroup ChatKind = "group"
	ChatKindSide  ChatKind = "side"
)

// TurnOptions overrides a bot's model/effort/permission for a single turn
// without mutating the persisted bot configuration.
type TurnOptions struct {
	Model            string `json:"model,omitempty"`
	Effort           string `json:"effort,omitempty"`
	PermissionPreset string `json:"permissionPreset,omitempty"`
}

type Bot struct {
	ID               string     `json:"id"`
	Name             string     `json:"name"`
	Role             string     `json:"role"`
	Shape            string     `json:"shape"`
	Color            string     `json:"color"`
	AvatarImage      string     `json:"avatarImage,omitempty"`
	IsMain           bool       `json:"isMain"`
	Engine           string     `json:"engine,omitempty"`
	ModelRef         string     `json:"modelRef,omitempty"`
	Effort           string     `json:"effort,omitempty"`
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
	Goal             *Goal       `json:"goal,omitempty"`
	PastGoals        []Goal      `json:"pastGoals,omitempty"`
	Todos            []GroupTodo `json:"todos"`
	Tasks            []GroupTask `json:"tasks"`
	CurrentPartID    string      `json:"currentPartId"`
	Parts            []ChatPart  `json:"parts"`
	CreatedAt        string      `json:"createdAt"`
	UpdatedAt        string      `json:"updatedAt"`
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
	Kind        string             `json:"kind"` // ask_user | secret | deepview | confirm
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
	ID             string   `json:"id"`
	Name           string   `json:"name"`
	Efforts        []string `json:"efforts,omitempty"`
	SupportsVision bool     `json:"supportsVision,omitempty"`
}

type Provider struct {
	ID           string          `json:"id"`
	Name         string          `json:"name"`
	Kind         string          `json:"kind"` // openai | deepseek | anthropic | gemini | ollama | custom
	BaseURL      string          `json:"baseUrl"`
	APIKeyMasked string          `json:"apiKeyMasked"`
	HasKey       bool            `json:"hasKey"`
	Models       []ProviderModel `json:"models"`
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
	Theme         string            `json:"theme"` // deepseek | mono | paper | moonlight | fei | my-*
	Mode          string            `json:"mode"`  // system | light | dark
	Accent        string            `json:"accent,omitempty"`
	Layout        string            `json:"layout"`      // bubble | flat
	Density       string            `json:"density"`     // compact | standard | roomy
	AvatarMotion  string            `json:"avatarMotion"` // quiet | normal | lively
	Effects       string            `json:"effects"`     // full | reduced | off
	MessageWidth  int               `json:"messageWidth"` // 55..100 (%)
	FontSize      int               `json:"fontSize"`     // 12..18
	ShowThinking  bool              `json:"showThinking"`
	CustomThemes  []CustomThemeSpec `json:"customThemes,omitempty"`
	CustomCSS     string            `json:"customCss,omitempty"`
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
	BackgroundAfterSec int             `json:"backgroundAfterSec"`
	SkillsAssignedInit bool            `json:"skillsAssignedInit,omitempty"`
	DisabledSkillIDs   []string        `json:"disabledSkillIds,omitempty"`
	PinnedSkillIDs     []string        `json:"pinnedSkillIds,omitempty"`
}

type BotRuntimeActivity struct {
	BotID   string `json:"botId"`
	ChatID  string `json:"chatId"`
	State   string `json:"state"` // idle | work | ask
	Doing   string `json:"doing,omitempty"`
	Since   string `json:"since,omitempty"`
	WorkID  string `json:"workId,omitempty"`
	RoomID  string `json:"roomId,omitempty"`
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
	Activities      []BotRuntimeActivity `json:"activities"`
}

type SSEEvent struct {
	Seq       int64  `json:"seq"`
	BootID    string `json:"bootId,omitempty"`
	Type      string `json:"type"` // hello | resync_required | roster | message | stream_delta | stream_thinking | tool_call | work | memory_updated | activity | usage
	ChatKind  string `json:"chatKind,omitempty"`
	ChatID    string `json:"chatId,omitempty"`
	BotID     string `json:"botId,omitempty"`
	MessageID string `json:"messageId,omitempty"`
	Payload   any    `json:"payload,omitempty"`
	Timestamp string `json:"timestamp"`
}

// ExternalHooks connects DSBot Engine to ReadX's server capabilities.
type ExternalHooks struct {
	ResolveDefaultAI   func() (providerName, baseURL, model, apiKey, effort string, ready bool)
	ListReadXProviders func(ctx context.Context) []ProviderRecord
	ResolveAIClient    func(kind, baseURL, model, apiKey, effort string) (ai.Config, error)
	SearchPapers       func(ctx context.Context, query string, limit int) []map[string]any
	ReadPaper          func(ctx context.Context, key string, page int, query string) (string, error)
}
