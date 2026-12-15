package autoresearch

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// IntakeQuestion 是 Chief 在立项访谈阶段向用户提出的结构化澄清问题。
type IntakeQuestion struct {
	ID          string   `json:"id"`
	Label       string   `json:"label"`
	Prompt      string   `json:"prompt"`
	Kind        string   `json:"kind"` // text|textarea|select
	Placeholder string   `json:"placeholder,omitempty"`
	Options     []string `json:"options,omitempty"`
	Required    bool     `json:"required"`
}

// LabIntake 保存立项访谈的问答、真实执行配置与确认简报。
type LabIntake struct {
	Status          string   `json:"status"` // questions | brief_ready | confirmed
	GoalPain        string   `json:"goalPain,omitempty"`
	RepoPath        string   `json:"repoPath,omitempty"`
	TrainCommand    string   `json:"trainCommand,omitempty"`
	EvalCommand     string   `json:"evalCommand,omitempty"`
	MutablePaths    []string `json:"mutablePaths,omitempty"`
	FrozenPaths     []string `json:"frozenPaths,omitempty"`
	BaselinePapers  string   `json:"baselinePapers,omitempty"`
	PrimaryMetric   string   `json:"primaryMetric,omitempty"`
	HigherIsBetter  *bool    `json:"higherIsBetter,omitempty"`
	TargetStopStage string   `json:"targetStopStage,omitempty"`
	Notes           string   `json:"notes,omitempty"`
	BriefMarkdown   string   `json:"briefMarkdown,omitempty"`
	Confirmed       bool     `json:"confirmed,omitempty"`
	UpdatedAt       string   `json:"updatedAt,omitempty"`
}

// IntakeSubmission 是内联表单或对话补充提交的立项访谈字段（空值表示保持原值）。
type IntakeSubmission struct {
	GoalPain        string   `json:"goalPain,omitempty"`
	RepoPath        string   `json:"repoPath,omitempty"`
	TrainCommand    string   `json:"trainCommand,omitempty"`
	EvalCommand     string   `json:"evalCommand,omitempty"`
	MutablePaths    []string `json:"mutablePaths,omitempty"`
	FrozenPaths     []string `json:"frozenPaths,omitempty"`
	BaselinePapers  string   `json:"baselinePapers,omitempty"`
	PrimaryMetric   string   `json:"primaryMetric,omitempty"`
	HigherIsBetter  *bool    `json:"higherIsBetter,omitempty"`
	TargetStopStage string   `json:"targetStopStage,omitempty"`
	Notes           string   `json:"notes,omitempty"`
}

// FailLoudError 表示必须立即向主频道推送错误卡片并暂停流程的失败（禁止模板兜底）。
type FailLoudError struct {
	Stage    LabStage
	Role     BotRole
	Title    string
	Reason   string
	Guidance string
}

func (e *FailLoudError) Error() string {
	return e.Title + "：" + e.Reason
}

// PrerequisiteError 表示缺少真实仓库/训练评测命令/核心指标等前置条件，
// 此时必须停在「仅调研与方案设计」，禁止伪造工作区、自检日志或实测指标。
type PrerequisiteError struct {
	Missing  []string
	Message  string
	Guidance string
}

func (e *PrerequisiteError) Error() string {
	return e.Message + "（缺少：" + strings.Join(e.Missing, "、") + "）"
}

func defaultLLMGuidance() string {
	return "请在 ReadX「AI 助手设置」中配置可用的模型渠道或本机编程助手 CLI（Codex / Claude Code / Kimi Code），并在「记忆与模型」中为对应角色绑定可用通道，然后点击顶栏「继续」重试。"
}

func experimentPrereqGuidance() string {
	return "请在立项访谈面板补充：本地代码仓库路径（真实存在的目录）、训练命令、评测命令、核心指标名称及高低方向，保存后点击顶栏「继续」重新推进。"
}

// IntakeQuestions 返回 Chief 的结构化澄清问题列表。
func IntakeQuestions() []IntakeQuestion {
	return []IntakeQuestion{
		{ID: "goalPain", Label: "课题目标与痛点", Prompt: "这项研究要解决什么问题、当前方法的核心痛点是什么？", Kind: "textarea", Placeholder: "例如：低剂量 CBCT 稀疏视角重建中金属伪影与边缘高频细节丢失……", Required: true},
		{ID: "repoPath", Label: "本地代码仓库路径", Prompt: "提供已存在的本地代码仓库/项目目录绝对路径（将用于创建真实隔离分支工作区）。", Kind: "text", Placeholder: "/path/to/your/repo", Required: true},
		{ID: "trainCommand", Label: "训练命令", Prompt: "在仓库根目录执行的训练命令；运行时会注入 READX_STAGE=sanity|proxy|full、READX_SEED、READX_METRICS_OUT 等环境变量。", Kind: "text", Placeholder: "例如：python train.py --config configs/base.yaml", Required: true},
		{ID: "evalCommand", Label: "评测命令", Prompt: "训练结束后执行的评测命令，需要把指标 JSON 写入环境变量 READX_METRICS_OUT 指定的文件（{\"metrics\":{\"指标名\":数值}}）。", Kind: "text", Placeholder: "例如：python eval.py --ckpt outputs/last.pt", Required: true},
		{ID: "mutablePaths", Label: "可变区路径（可选，逗号分隔）", Prompt: "允许 Engineer 修改的相对路径白名单，例如 train.py, models/, losses/。", Kind: "text", Placeholder: "train.py, models/, losses/", Required: false},
		{ID: "frozenPaths", Label: "冻结区路径（可选，逗号分隔）", Prompt: "评测/数据划分等物理只读文件的相对路径列表，例如 eval.py, metrics.py, splits/。", Kind: "text", Placeholder: "eval.py, metrics.py, splits/", Required: false},
		{ID: "baselinePapers", Label: "基准论文", Prompt: "列出该课题的基准论文、代表方法或 DOI/arXiv 编号。", Kind: "textarea", Placeholder: "例如：NAF (arXiv:2209.14540), ...", Required: false},
		{ID: "primaryMetric", Label: "核心指标名称", Prompt: "优化与比较所使用的主指标名称，需与评测输出 metrics 中的键一致。", Kind: "text", Placeholder: "例如：PSNR (dB) / MSE / Macro-F1", Required: true},
		{ID: "higherIsBetter", Label: "指标方向", Prompt: "核心指标是越高越好还是越低越好？", Kind: "select", Options: []string{"越高越好", "越低越好"}, Required: true},
		{ID: "targetStopStage", Label: "目标止步阶段", Prompt: "流程推进到哪个阶段停止？", Kind: "select", Options: []string{"kickoff", "debate", "sanity", "run", "report"}, Required: true},
		{ID: "notes", Label: "补充说明（可选）", Prompt: "其他约束、算力环境说明或注意事项。", Kind: "textarea", Required: false},
	}
}

func newInitialIntake(proj LabProject, req CreateProjectRequest) LabIntake {
	return LabIntake{
		Status:          "questions",
		GoalPain:        proj.Goal,
		RepoPath:        strings.TrimSpace(req.RepoPath),
		MutablePaths:    cleanPathList(req.MutablePaths),
		FrozenPaths:     cleanPathList(req.FrozenPaths),
		TargetStopStage: "report",
		UpdatedAt:       nowISO(),
	}
}

func (e *LabEngine) publishIntakeQuestions(ctx context.Context, proj LabProject) {
	questions := IntakeQuestions()
	payload, _ := json.Marshal(map[string]any{"questions": questions, "intake": proj.Intake})
	_, _ = e.bus.Publish(ctx, BotEnvelope{
		ProjectID: proj.ID,
		Sender:    RoleChief,
		Recipient: RoleHuman,
		Kind:      "intake",
		Summary:   "立项访谈：启动调研前，请补充课题目标与痛点、本地代码仓库与训练/评测命令、基准论文、核心指标及高低方向、目标止步阶段。可在中栏内联表单填写，或直接回复结构化文本（如「仓库: /path」「训练命令: ...」）。",
		Payload:   payload,
	})
}

func validateTargetStopStage(v string) (string, error) {
	v = strings.ToLower(strings.TrimSpace(v))
	if v == "" {
		return "", nil
	}
	switch v {
	case "kickoff", "debate", "sanity", "run", "report":
		return v, nil
	default:
		return "", fmt.Errorf("无效的目标止步阶段: %s（可选 kickoff/debate/sanity/run/report）", v)
	}
}

func (e *LabEngine) SubmitIntake(ctx context.Context, projectID string, in IntakeSubmission) (ProjectDetail, error) {
	proj, err := e.GetProject(ctx, projectID)
	if err != nil {
		return ProjectDetail{}, err
	}
	if proj.Stage != StageIntake && proj.Status != ProjectWaitingConfig {
		return ProjectDetail{}, errors.New("立项访谈只能在 intake 阶段或等待配置状态下补充")
	}
	intake := proj.Intake
	if intake.Status == "" {
		intake.Status = "questions"
	}
	if v := strings.TrimSpace(in.GoalPain); v != "" {
		intake.GoalPain = v
	}
	if v := strings.TrimSpace(in.RepoPath); v != "" {
		intake.RepoPath = v
		proj.RepoPath = v
	}
	if v := strings.TrimSpace(in.TrainCommand); v != "" {
		intake.TrainCommand = v
	}
	if v := strings.TrimSpace(in.EvalCommand); v != "" {
		intake.EvalCommand = v
	}
	if len(in.MutablePaths) > 0 {
		intake.MutablePaths = cleanPathList(in.MutablePaths)
	}
	if len(in.FrozenPaths) > 0 {
		intake.FrozenPaths = cleanPathList(in.FrozenPaths)
	}
	if m, f := NormalizeZonePaths(append(intake.MutablePaths, proj.MutablePaths...), append(intake.FrozenPaths, proj.FrozenPaths...)); len(intake.MutablePaths) > 0 || len(intake.FrozenPaths) > 0 {
		intake.MutablePaths, intake.FrozenPaths = m, f
		proj.MutablePaths, proj.FrozenPaths = m, f
	}
	if v := strings.TrimSpace(in.BaselinePapers); v != "" {
		intake.BaselinePapers = v
	}
	if v := strings.TrimSpace(in.PrimaryMetric); v != "" {
		intake.PrimaryMetric = v
	}
	if in.HigherIsBetter != nil {
		v := *in.HigherIsBetter
		intake.HigherIsBetter = &v
	}
	if v := strings.TrimSpace(in.TargetStopStage); v != "" {
		stop, err := validateTargetStopStage(v)
		if err != nil {
			return ProjectDetail{}, err
		}
		if stop != "" {
			intake.TargetStopStage = stop
		}
	}
	if in.Notes != "" {
		intake.Notes = strings.TrimSpace(in.Notes)
	}
	if intake.TargetStopStage == "" {
		intake.TargetStopStage = "report"
	}
	intake.Status = "brief_ready"
	intake.Confirmed = false
	intake.BriefMarkdown = renderIntakeBrief(proj, intake)
	intake.UpdatedAt = nowISO()
	proj.Intake = intake
	proj.UpdatedAt = nowISO()
	if err := e.updateProject(ctx, proj); err != nil {
		return ProjectDetail{}, err
	}
	payload, _ := json.Marshal(map[string]any{
		"briefMarkdown": intake.BriefMarkdown,
		"missing":       collectPrereqMissing(proj),
	})
	_, _ = e.bus.Publish(ctx, BotEnvelope{
		ProjectID: projectID,
		Sender:    RoleChief,
		Recipient: RoleHuman,
		Kind:      "brief",
		Summary:   "《立项确认简报》已生成，请核对简报内容后点击「确认立项并启动调研」；如信息有误可继续修改后重新生成。",
		Payload:   payload,
	})
	e.bus.Broadcast(LabEvent{Type: "project_status", ProjectID: projectID, Stage: proj.Stage, Payload: proj})
	return e.GetProjectDetail(ctx, projectID)
}

func renderIntakeBrief(proj LabProject, intake LabIntake) string {
	var sb strings.Builder
	sb.WriteString("# 立项确认简报\n\n")
	sb.WriteString(fmt.Sprintf("- **课题标题**：%s\n", proj.Title))
	if strings.TrimSpace(proj.Goal) != "" {
		sb.WriteString(fmt.Sprintf("- **初始目标**：%s\n", proj.Goal))
	}
	if strings.TrimSpace(proj.Domain) != "" {
		sb.WriteString(fmt.Sprintf("- **学科方向**：%s\n", proj.Domain))
	}
	sb.WriteString(fmt.Sprintf("- **课题目标与痛点**：%s\n", firstNonEmpty(intake.GoalPain, "（未填写）")))
	repo := strings.TrimSpace(intake.RepoPath)
	repoState := "未填写"
	if repo != "" {
		if info, err := os.Stat(repo); err == nil && info.IsDir() {
			repoState = "目录存在"
		} else {
			repoState = "目录不存在或不可访问"
		}
	}
	sb.WriteString(fmt.Sprintf("- **本地代码仓库路径**：`%s`（%s）\n", firstNonEmpty(repo, "未填写"), repoState))
	sb.WriteString(fmt.Sprintf("- **训练命令**：`%s`\n", firstNonEmpty(intake.TrainCommand, "未配置")))
	sb.WriteString(fmt.Sprintf("- **评测命令**：`%s`\n", firstNonEmpty(intake.EvalCommand, "未配置")))
	sb.WriteString(fmt.Sprintf("- **可变区**：%s\n", firstNonEmpty(strings.Join(proj.MutablePaths, ", "), "未配置")))
	sb.WriteString(fmt.Sprintf("- **冻结区**：%s\n", firstNonEmpty(strings.Join(proj.FrozenPaths, ", "), "未配置")))
	sb.WriteString(fmt.Sprintf("- **基准论文**：%s\n", firstNonEmpty(intake.BaselinePapers, "未填写")))
	dir := "未填写"
	if intake.HigherIsBetter != nil {
		if *intake.HigherIsBetter {
			dir = "越高越好 ↑"
		} else {
			dir = "越低越好 ↓"
		}
	}
	sb.WriteString(fmt.Sprintf("- **核心指标**：%s（方向：%s）\n", firstNonEmpty(intake.PrimaryMetric, "未填写"), dir))
	sb.WriteString(fmt.Sprintf("- **目标止步阶段**：%s\n", firstNonEmpty(intake.TargetStopStage, "report")))
	if strings.TrimSpace(intake.Notes) != "" {
		sb.WriteString(fmt.Sprintf("- **补充说明**：%s\n", intake.Notes))
	}
	missing := collectPrereqMissing(proj)
	sb.WriteString("\n## 启动前检查\n")
	checks := []struct {
		label string
		ok    bool
	}{
		{"本地代码仓库路径有效", !containsMissing(missing, "本地代码仓库路径") && !containsPrefix(missing, "本地代码仓库路径")},
		{"训练命令已配置", !containsMissing(missing, "训练命令")},
		{"评测命令已配置", !containsMissing(missing, "评测命令")},
		{"核心指标及高低方向已配置", !containsMissing(missing, "核心指标") && !containsMissing(missing, "指标方向")},
	}
	for _, c := range checks {
		mark := " "
		if c.ok {
			mark = "x"
		}
		sb.WriteString(fmt.Sprintf("- [%s] %s\n", mark, c.label))
	}
	if len(missing) > 0 {
		sb.WriteString("\n> ⚠ 尚未满足实验前置条件（" + strings.Join(missing, "、") + "）。确认后流程只会推进到「仅调研与方案设计」，进入实验前将暂停并提示先绑定真实仓库与训练/评测命令。\n")
	}
	return sb.String()
}

func containsMissing(list []string, item string) bool {
	for _, v := range list {
		if v == item {
			return true
		}
	}
	return false
}

func containsPrefix(list []string, prefix string) bool {
	for _, v := range list {
		if strings.HasPrefix(v, prefix) {
			return true
		}
	}
	return false
}

// SubmitIntakeDialogue 支持用户在主频道直接回复结构化文本补充访谈信息。
func (e *LabEngine) SubmitIntakeDialogue(ctx context.Context, projectID, text string) (ProjectDetail, error) {
	text = strings.TrimSpace(text)
	if text == "" {
		return ProjectDetail{}, errors.New("回复内容不能为空")
	}
	proj, err := e.GetProject(ctx, projectID)
	if err != nil {
		return ProjectDetail{}, err
	}
	in := IntakeSubmission{}
	unmatched := []string{}
	for _, rawLine := range strings.Split(text, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		normalized := strings.ReplaceAll(line, "：", ":")
		parts := strings.SplitN(normalized, ":", 2)
		if len(parts) != 2 {
			unmatched = append(unmatched, line)
			continue
		}
		key := strings.ToLower(strings.TrimSpace(parts[0]))
		val := strings.TrimSpace(parts[1])
		if key == "" || val == "" {
			unmatched = append(unmatched, line)
			continue
		}
		switch {
		case strings.Contains(key, "痛点") || strings.Contains(key, "目标与") || key == "goal" || strings.Contains(key, "goalpain"):
			in.GoalPain = val
		case strings.Contains(key, "仓库") || key == "repo" || strings.Contains(key, "repopath") || strings.Contains(key, "repo path"):
			in.RepoPath = val
		case strings.Contains(key, "训练命令") || strings.Contains(key, "traincommand") || key == "train":
			in.TrainCommand = val
		case strings.Contains(key, "评测命令") || strings.Contains(key, "evalcommand") || key == "eval":
			in.EvalCommand = val
		case strings.Contains(key, "基准论文") || strings.Contains(key, "baseline"):
			in.BaselinePapers = val
		case strings.Contains(key, "核心指标") && (strings.Contains(key, "方向") || strings.Contains(key, "高低")):
			in.PrimaryMetric = strings.TrimSpace(strings.Split(val, "，")[0])
		case strings.Contains(key, "方向") || strings.Contains(key, "higher"):
			low := strings.ToLower(val)
			v := strings.Contains(low, "低") || strings.Contains(low, "lower") || strings.Contains(low, "越小") || strings.Contains(low, "↓")
			in.HigherIsBetter = &v
		case strings.Contains(key, "核心指标") || strings.Contains(key, "指标") || key == "metric":
			in.PrimaryMetric = val
		case strings.Contains(key, "止步") || strings.Contains(key, "stop"):
			in.TargetStopStage = val
		case strings.Contains(key, "可变区") || strings.Contains(key, "mutable"):
			in.MutablePaths = splitIntakeList(val)
		case strings.Contains(key, "冻结区") || strings.Contains(key, "frozen"):
			in.FrozenPaths = splitIntakeList(val)
		default:
			unmatched = append(unmatched, line)
		}
	}
	existingNotes := strings.TrimSpace(proj.Intake.Notes)
	extra := strings.TrimSpace(text)
	if len(unmatched) > 0 {
		extra = strings.Join(unmatched, "\n")
	}
	if extra != "" {
		if existingNotes != "" {
			in.Notes = existingNotes + "\n" + extra
		} else {
			in.Notes = extra
		}
	}
	return e.SubmitIntake(ctx, projectID, in)
}

func splitIntakeList(v string) []string {
	return cleanPathList(strings.FieldsFunc(v, func(r rune) bool {
		return r == ',' || r == '，' || r == ';' || r == '；' || r == '\n'
	}))
}

// ConfirmIntake 仅在用户明确确认《立项确认简报》后启动调研与设计流程。
func (e *LabEngine) ConfirmIntake(ctx context.Context, projectID string) (ProjectDetail, error) {
	proj, err := e.GetProject(ctx, projectID)
	if err != nil {
		return ProjectDetail{}, err
	}
	if proj.Stage != StageIntake || proj.Intake.Status != "brief_ready" || strings.TrimSpace(proj.Intake.BriefMarkdown) == "" {
		return ProjectDetail{}, errors.New("请先填写立项访谈信息并生成《立项确认简报》，再确认立项")
	}
	intake := proj.Intake
	intake.Confirmed = true
	intake.Status = "confirmed"
	intake.UpdatedAt = nowISO()
	proj.Intake = intake
	proj.Stage = StageKickoff
	proj.ErrorMessage = ""
	proj.UpdatedAt = nowISO()
	if err := e.updateProject(ctx, proj); err != nil {
		return ProjectDetail{}, err
	}
	_, _ = e.bus.Publish(ctx, BotEnvelope{
		ProjectID: projectID,
		Sender:    RoleHuman,
		Recipient: RoleChief,
		Kind:      "steer",
		Summary:   "已确认《立项确认简报》，请开始派单给文献侦察（Scout）与方案架构（Architect）。",
	})
	if err := e.StartProject(ctx, projectID); err != nil {
		return ProjectDetail{}, err
	}
	return e.GetProjectDetail(ctx, projectID)
}

// collectPrereqMissing 返回进入真实实验前缺失的前置条件列表。
func collectPrereqMissing(proj LabProject) []string {
	missing := []string{}
	repo := strings.TrimSpace(proj.RepoPath)
	if repo == "" && strings.TrimSpace(proj.Intake.RepoPath) != "" {
		repo = strings.TrimSpace(proj.Intake.RepoPath)
	}
	if repo == "" {
		missing = append(missing, "本地代码仓库路径")
	} else if info, err := os.Stat(repo); err != nil || !info.IsDir() {
		missing = append(missing, "本地代码仓库路径（目录不存在或不可访问："+repo+"）")
	} else if entries, err := os.ReadDir(repo); err != nil || len(entries) == 0 {
		missing = append(missing, "本地代码仓库路径（目录为空："+repo+"）")
	}
	if strings.TrimSpace(proj.Intake.TrainCommand) == "" {
		missing = append(missing, "训练命令")
	}
	if strings.TrimSpace(proj.Intake.EvalCommand) == "" {
		missing = append(missing, "评测命令")
	}
	if strings.TrimSpace(proj.Intake.PrimaryMetric) == "" {
		missing = append(missing, "核心指标")
	}
	if proj.Intake.HigherIsBetter == nil {
		missing = append(missing, "指标方向")
	}
	return missing
}

func (e *LabEngine) requireExperimentPrerequisites(proj LabProject) error {
	missing := collectPrereqMissing(proj)
	if len(missing) > 0 {
		return &PrerequisiteError{
			Missing:  missing,
			Message:  "尚未绑定真实本地代码仓库或未配置真实训练/评测命令，已停在「仅调研与方案设计」阶段",
			Guidance: experimentPrereqGuidance(),
		}
	}
	return nil
}

// llmCallStrict 强制调用真实 LLM/ACP CLI，失败即返回 FailLoudError（禁止任何模板兜底）。
// 复刻 DS-Bot 的失败分类学：瞬态错误退避重试（对频道可见），永久错误立即
// fail-loud，凭据/配额类阻断错误升级为可见的 bot 阻断态。
func (e *LabEngine) llmCallStrict(ctx context.Context, proj LabProject, role BotRole, stage LabStage, system, prompt string, temp float64) (string, int, error) {
	text, tokens, err := e.callBotLLMResilient(ctx, &proj, role, stage, system, prompt, temp)
	if err != nil {
		var failLoud *FailLoudError
		if errors.As(err, &failLoud) {
			return "", tokens, err
		}
		return "", 0, &FailLoudError{
			Stage:    stage,
			Role:     role,
			Title:    fmt.Sprintf("%s 模型调用失败", BotPermission(role).ShortName),
			Reason:   err.Error(),
			Guidance: defaultLLMGuidance(),
		}
	}
	if strings.TrimSpace(text) == "" {
		return "", tokens, &FailLoudError{
			Stage:    stage,
			Role:     role,
			Title:    fmt.Sprintf("%s 返回空响应", BotPermission(role).ShortName),
			Reason:   "模型/CLI 未返回任何内容",
			Guidance: defaultLLMGuidance(),
		}
	}
	return text, tokens, nil
}

// failProjectWithCard 推送显式错误卡片并暂停/等待配置，同时在主频道保留可追溯消息。
func (e *LabEngine) failProjectWithCard(ctx context.Context, proj *LabProject, status ProjectStatus, title, reason, guidance string, missing []string) {
	proj.Status = status
	proj.ErrorMessage = title + "：" + reason
	proj.UpdatedAt = nowISO()
	_ = e.updateProject(ctx, *proj)
	payload, _ := json.Marshal(map[string]any{
		"error":    true,
		"title":    title,
		"reason":   reason,
		"guidance": guidance,
		"missing":  missing,
	})
	_, _ = e.bus.Publish(ctx, BotEnvelope{
		ProjectID: proj.ID,
		Sender:    RoleChief,
		Recipient: RoleHuman,
		Kind:      "system",
		Summary:   "⚠ " + title + "：" + reason + "。" + guidance,
		Payload:   payload,
	})
	e.bus.Broadcast(LabEvent{Type: "project_status", ProjectID: proj.ID, Stage: proj.Stage, Payload: *proj})
}

// primaryMetricForProject 优先使用立项访谈中用户确认的核心指标。
func primaryMetricForProject(proj LabProject) string {
	if v := strings.TrimSpace(proj.Intake.PrimaryMetric); v != "" {
		return v
	}
	return detectPrimaryMetricName(proj)
}

// higherIsBetterForProject 优先使用立项访谈中用户确认的指标方向。
func higherIsBetterForProject(proj LabProject) bool {
	if proj.Intake.HigherIsBetter != nil {
		return *proj.Intake.HigherIsBetter
	}
	return InferHigherIsBetter(primaryMetricForProject(proj))
}

// repoFileTree 列出真实本地仓库中的文件（跳过 .git/node_modules 等），用于 Architect 提案上下文。
func repoFileTree(repoPath string, limit int) []string {
	repoPath = strings.TrimSpace(repoPath)
	if repoPath == "" || limit <= 0 {
		return []string{}
	}
	info, err := os.Stat(repoPath)
	if err != nil || !info.IsDir() {
		return []string{}
	}
	out := []string{}
	skip := map[string]bool{".git": true, "node_modules": true, "__pycache__": true, ".venv": true, "venv": true, "dist": true, "build": true}
	_ = filepath.Walk(repoPath, func(p string, fi os.FileInfo, walkErr error) error {
		if walkErr != nil || fi == nil {
			return nil
		}
		if fi.IsDir() {
			if p != repoPath && skip[fi.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		rel, err := filepath.Rel(repoPath, p)
		if err != nil {
			return nil
		}
		out = append(out, filepath.ToSlash(rel))
		if len(out) >= limit {
			return filepath.SkipAll
		}
		return nil
	})
	sort.Strings(out)
	return out
}

// ---- 分支审批前的说明编辑与删除 ----

type BranchPatch struct {
	Title        *string `json:"title,omitempty"`
	Motivation   *string `json:"motivation,omitempty"`
	Mechanism    *string `json:"mechanism,omitempty"`
	ExpectedGain *string `json:"expectedGain,omitempty"`
	SideEffects  *string `json:"sideEffects,omitempty"`
}

func (e *LabEngine) UpdateBranchDetails(ctx context.Context, projectID, branchID string, patch BranchPatch) (LabBranch, error) {
	proj, err := e.GetProject(ctx, projectID)
	if err != nil {
		return LabBranch{}, err
	}
	if proj.Stage == StageRun || proj.Stage == StageReport || proj.Status == ProjectCompleted || proj.Status == ProjectRunning {
		return LabBranch{}, errors.New("分支已进入实验阶段，不能再修改审批说明")
	}
	br, err := e.getBranch(ctx, projectID, branchID)
	if err != nil {
		return LabBranch{}, err
	}
	if br.Name == "main" {
		return LabBranch{}, errors.New("不能修改基线分支 main")
	}
	if patch.Title != nil {
		if strings.TrimSpace(*patch.Title) != "" {
			br.Title = strings.TrimSpace(*patch.Title)
		}
	}
	if patch.Motivation != nil {
		br.Proposal.Motivation = strings.TrimSpace(*patch.Motivation)
	}
	if patch.Mechanism != nil {
		br.Proposal.Mechanism = strings.TrimSpace(*patch.Mechanism)
	}
	if patch.ExpectedGain != nil {
		br.Proposal.ExpectedGain = strings.TrimSpace(*patch.ExpectedGain)
	}
	if patch.SideEffects != nil {
		br.Proposal.SideEffects = strings.TrimSpace(*patch.SideEffects)
	}
	br.UpdatedAt = nowISO()
	if err := e.updateBranch(ctx, br); err != nil {
		return LabBranch{}, err
	}
	e.bus.Broadcast(LabEvent{Type: "branch_update", ProjectID: projectID, Payload: br})
	return br, nil
}

func (e *LabEngine) DeleteBranch(ctx context.Context, projectID, branchID string) error {
	proj, err := e.GetProject(ctx, projectID)
	if err != nil {
		return err
	}
	if proj.Stage == StageRun || proj.Stage == StageReport || proj.Status == ProjectCompleted || proj.Status == ProjectRunning {
		return errors.New("分支已进入实验阶段，不能删除")
	}
	br, err := e.getBranch(ctx, projectID, branchID)
	if err != nil {
		return err
	}
	if br.Name == "main" {
		return errors.New("不能删除基线分支 main")
	}
	var runCount int
	if err := e.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM lab_runs WHERE branch_id=?`, branchID).Scan(&runCount); err != nil {
		return err
	}
	if runCount > 0 {
		return errors.New("该分支已有实测账本记录，不能删除")
	}
	if _, err := e.db.ExecContext(ctx, `DELETE FROM lab_branches WHERE project_id=? AND id=?`, projectID, branchID); err != nil {
		return err
	}
	e.bus.Broadcast(LabEvent{Type: "branch_update", ProjectID: projectID, Payload: map[string]any{"deleted": true, "branchId": branchID}})
	return nil
}

// 确保 database/sql 在本文件被引用（错误比较使用）。
var _ = sql.ErrNoRows
