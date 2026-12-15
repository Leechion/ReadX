package autoresearch

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

// 阶段 6 · 交叉验收与科研战报（report）：Critic 基于真实 Diff 与实测账本给出验收意见，
// Chief 输出带 [run:id] 溯源的科研战报；Critic 调用失败时直接报错暂停（禁止模板兜底）。
func (e *LabEngine) stageReport(ctx context.Context, proj *LabProject) error {
	e.bus.SetBotStatus(proj.ID, RoleCritic, true, "基于真实 Diff 与账本指标进行验收评审", 0)
	e.bus.SetBotStatus(proj.ID, RoleChief, true, "汇总真实实验战报", 0)
	defer func() {
		e.bus.SetBotStatus(proj.ID, RoleCritic, false, "待命", 0)
		e.bus.SetBotStatus(proj.ID, RoleChief, false, "待命", 0)
	}()

	branches, err := e.listBranches(ctx, proj.ID)
	if err != nil {
		return err
	}
	runs, err := ListProjectRuns(ctx, e.db, proj.ID)
	if err != nil {
		return err
	}

	bestRunByBranch := map[string]LabRun{}
	for _, r := range runs {
		prev, exists := bestRunByBranch[r.BranchID]
		if !exists || r.Tier == TierFull || RunGain(r) > RunGain(prev) {
			bestRunByBranch[r.BranchID] = r
		}
	}
	// 确保选择时优先比较同层级 Full 记录
	for _, r := range runs {
		if r.Tier != TierFull || r.Status == RunFailed {
			continue
		}
		prev, exists := bestRunByBranch[r.BranchID]
		if !exists || prev.Tier != TierFull || RunGain(r) > RunGain(prev) {
			bestRunByBranch[r.BranchID] = r
		}
	}

	var winner *LabBranch
	bestGain := -1e9
	for i := range branches {
		b := &branches[i]
		if b.Name == "main" || b.Status != BranchFullRun {
			continue
		}
		r, ok := bestRunByBranch[b.ID]
		if !ok || r.Status == RunFailed {
			continue
		}
		diff := ComputeBranchDiff(ctx, *proj, *b)
		if !diff.FrozenIntact {
			if err := AssertBotCan(RoleCritic, ActionVeto); err == nil {
				b.Status = BranchVetoed
				b.CriticVerdict = "vetoed"
				b.CriticNotes = "Critic 行使一票否决权：检测到 Frozen Zone 完整性异常（真实 SHA-256 复核不一致）"
				_ = e.updateBranch(ctx, *b)
				_, _ = e.bus.Publish(ctx, BotEnvelope{
					ProjectID: proj.ID,
					Sender:    RoleCritic,
					Recipient: RoleChief,
					Kind:      "veto",
					BranchID:  b.ID,
					RunID:     r.RunID,
					Summary:   fmt.Sprintf("[%s] 被 Critic 一票否决 [run:%s]：评测区完整性校验未通过。", b.Name, r.RunID),
				})
			}
			continue
		}

		metricsJSON, _ := json.Marshal(r.Metrics)
		sys := "你是对抗审稿（Critic）。请基于真实代码变更 Diff、真实实验指标与命令日志给出验收评审意见：说明该分支结果是否可信、是否存在评测区/数据泄露/口径不一致风险、是否建议作为优胜分支，并引用 [run:id]。严禁编造未提供的实验事实。"
		user := fmt.Sprintf("课题：%s\n核心指标：%s（%s）\n分支：%s（%s）\n提案动机：%s\n提案机理：%s\n实测账本：run_id=%s tier=%s status=%s primary=%s=%.6f baseline=%.6f 真实增益=%+.6f 耗时=%.3fs OOM降级=%d\n全部指标 JSON：%s\nstdout tail:\n%s\nstderr tail:\n%s\n代码变更（截断）：\n%s\n请给出简洁中文验收意见。",
			proj.Goal, primaryMetricForProject(*proj), directionLabel(higherIsBetterForProject(*proj)),
			b.Name, b.Title, b.Proposal.Motivation, b.Proposal.Mechanism,
			r.RunID, r.Tier, r.Status, r.PrimaryMetricName, r.PrimaryMetricVal, r.BaselineVal, RunGain(r), r.RuntimeSec, r.OOMDowngrades,
			string(metricsJSON), tailText(r.StdoutTail, 800), tailText(r.StderrTail, 800), tailText(diff.DiffText, 2000))
		review, tokens, err := e.llmCallStrict(ctx, *proj, RoleCritic, StageReport, sys, user, 0.2)
		if err != nil {
			return err
		}
		b.TokenUsed += tokens
		rGain := RunGain(r)
		b.CriticVerdict = "accepted"
		b.CriticNotes = review
		b.UpdatedAt = nowISO()
		_ = e.updateBranch(ctx, *b)
		_, _ = e.bus.Publish(ctx, BotEnvelope{
			ProjectID: proj.ID,
			Sender:    RoleCritic,
			Recipient: RoleChief,
			Kind:      "review",
			BranchID:  b.ID,
			RunID:     r.RunID,
			Summary:   review,
		})
		if rGain > bestGain {
			bestGain = rGain
			winner = b
		}
	}

	if winner != nil {
		winner.Status = BranchWinner
		proj.WinnerBranchID = winner.ID
		_ = e.updateBranch(ctx, *winner)
		e.bus.Broadcast(LabEvent{Type: "branch_update", ProjectID: proj.ID, Payload: *winner})

		_, _ = e.memories.AppendLesson(ctx, BotMemoryEntry{
			ProjectID: proj.ID,
			BotRole:   RoleCritic,
			BranchID:  winner.ID,
			Kind:      "criterion",
			Title:     "验收通过判据：" + winner.Name,
			Content:   winner.CriticNotes,
		})
	}
	for i := range branches {
		if branches[i].Status == BranchFullRun && (winner == nil || branches[i].ID != winner.ID) {
			branches[i].UpdatedAt = nowISO()
			_ = e.updateBranch(ctx, branches[i])
		}
	}

	reportMD := BuildBattleReport(*proj, branches, runs, winner)
	verifyReport := VerifyLedgerCitations(reportMD, runs)
	proj.ReportMarkdown = reportMD

	repPayload, _ := json.Marshal(map[string]any{
		"winnerBranchId": proj.WinnerBranchID,
		"markdown":       reportMD,
		"latexTable":     RenderLatexTable(*proj, runs),
		"verification":   verifyReport,
	})
	_, _ = e.bus.Publish(ctx, BotEnvelope{
		ProjectID: proj.ID,
		Sender:    RoleChief,
		Recipient: RoleAll,
		Kind:      "report",
		BranchID:  proj.WinnerBranchID,
		Summary: fmt.Sprintf("科研战报已生成（核验 %d 条 [run:id] 账本溯源）。可直接从右侧「账本」一键导出 LaTeX 对比表至 Studio。",
			verifyReport.CheckedRuns),
		Payload: repPayload,
	})
	return nil
}

// draftProposals 强制调用真实模型生成结构化提案；任何失败都直接返回 FailLoudError，无模板兜底。
func (e *LabEngine) draftProposals(ctx context.Context, proj LabProject, cards []PaperCard, negResults []BotMemoryEntry) ([]HypothesisProposal, int, error) {
	var cardsText strings.Builder
	for _, c := range cards {
		cardsText.WriteString(fmt.Sprintf("- [%s] %s | %s | 方法: %s | 局限: %s | %s\n", c.ID, c.Title, c.Source, firstNonEmpty(c.Method, "（文献未提供方法摘要）"), firstNonEmpty(c.Limitation, "（未提供）"), firstNonEmpty(c.URL, c.DOI)))
	}
	if cardsText.Len() == 0 {
		cardsText.WriteString("（真实检索未返回任何文献，请勿编造文献引用）\n")
	}
	negText := ""
	for _, n := range negResults {
		negText += "- " + n.Title + ": " + n.Content + "\n"
	}
	if negText == "" {
		negText = "（无历史负结果）\n"
	}
	repoFiles := repoFileTree(proj.RepoPath, 120)
	repoTree := "(未绑定本地仓库)"
	if len(repoFiles) > 0 {
		repoTree = strings.Join(repoFiles, "\n")
	}
	intake := proj.Intake
	sys := `你是方案架构师（Architect）。请严格输出 JSON 数组（不要输出任何其他文字），每个元素字段：
id, title, motivation(提案动机：为什么针对当前痛点提出该方案), mechanism(技术机理), targetModules(string[]，拟修改的真实仓库相对文件路径), expectedGain, sideEffects, estimatedGpuMin(number), noveltyScore(1-10), feasibilityScore(1-10), citations(string[]).
禁止编造文献、实验指标或仓库中不存在的文件；只能引用输入中提供的真实文献与仓库文件树。`
	user := fmt.Sprintf(`课题标题：%s
初始目标：%s
领域：%s
立项访谈 · 目标与痛点：%s
核心指标：%s（%s）
基准论文：%s
目标止步阶段：%s
允许修改的可变区：%v
冻结区（只读）：%v
本地仓库文件树：
%s
真实检索到的文献：
%s
需避开的历史负结果：
%s
请输出 2~4 个差异化结构化提案 JSON 数组。`,
		proj.Title, proj.Goal, proj.Domain,
		firstNonEmpty(intake.GoalPain, proj.Goal), primaryMetricForProject(proj), directionLabel(higherIsBetterForProject(proj)),
		firstNonEmpty(intake.BaselinePapers, "（未填写）"), firstNonEmpty(intake.TargetStopStage, "report"),
		proj.MutablePaths, proj.FrozenPaths, repoTree, cardsText.String(), negText)
	raw, tokens, err := e.llmCallStrict(ctx, proj, RoleArchitect, StageKickoff, sys, user, 0.4)
	if err != nil {
		return nil, 0, err
	}
	parsed := extractProposalArray(raw)
	if len(parsed) == 0 {
		return nil, tokens, &FailLoudError{
			Stage:    StageKickoff,
			Role:     RoleArchitect,
			Title:    "方案架构输出无法解析为提案",
			Reason:   "模型响应中未找到可解析的 JSON 提案数组：" + truncateRunes(raw, 160),
			Guidance: defaultLLMGuidance(),
		}
	}
	for i := range parsed {
		if strings.TrimSpace(parsed[i].ID) == "" {
			parsed[i].ID = fmt.Sprintf("H%d", i+1)
		}
	}
	return parsed, tokens, nil
}

func extractProposalArray(raw string) []HypothesisProposal {
	raw = stripCodeFence(raw)
	start := strings.Index(raw, "[")
	end := strings.LastIndex(raw, "]")
	if start < 0 || end <= start {
		return nil
	}
	var out []HypothesisProposal
	if json.Unmarshal([]byte(raw[start:end+1]), &out) != nil {
		return nil
	}
	valid := make([]HypothesisProposal, 0, len(out))
	for _, p := range out {
		if strings.TrimSpace(p.Title) == "" || strings.TrimSpace(p.Mechanism) == "" {
			continue
		}
		if len(p.TargetModules) == 0 {
			continue
		}
		valid = append(valid, p)
	}
	return valid
}

// generateBranchFiles 强制调用真实 Engineer 模型输出分支文件修改（JSON：{"files":{"相对路径":"完整内容"}}）。
// 失败返回错误（LLM 调用失败返回 FailLoudError），不产生任何模板代码。
func (e *LabEngine) generateBranchFiles(ctx context.Context, proj LabProject, br LabBranch, attempt int, lastFailure string) (map[string]string, int, error) {
	repoFiles := repoFileTree(br.WorktreePath, 200)
	treeText := "(隔离工作区为空)"
	if len(repoFiles) > 0 {
		treeText = strings.Join(repoFiles, "\n")
	}
	propJSON, _ := json.Marshal(br.Proposal)
	// 预先读入 TargetModules 与可变区核心源码片段，同时支持 Engineer 通过多轮工具主动读/查代码
	var existingSnippets strings.Builder
	readCount := 0
	for _, tm := range br.Proposal.TargetModules {
		if readCount >= 3 {
			break
		}
		if content, err := ReadWorktreeFile(br.WorktreePath, tm); err == nil {
			existingSnippets.WriteString(fmt.Sprintf("\n--- %s（当前内容）---\n%s\n", tm, truncateRunes(content, 2400)))
			readCount++
		}
	}
	sys := `你是代码工程（Engineer）。请根据提案修改真实仓库的可变区文件，严格输出 JSON 对象（不要输出其他文字）：
{"files": {"相对路径": "该文件完整内容"}}
只能修改可变区白名单内的相对路径，严禁修改冻结区文件；不要编造不存在的文件或结果。
训练命令与评测命令会由 Runner 在仓库根目录真实执行，评测命令会把指标写入环境变量 READX_METRICS_OUT 指定文件。`
	user := fmt.Sprintf(`课题：%s
核心指标：%s（%s）
提案 JSON：%s
可变区白名单：%v
冻结区只读：%v
训练命令：%s
评测命令：%s
当前隔离工作区文件树：
%s%s
第 %d/%d 次尝试。`, proj.Goal, primaryMetricForProject(proj), directionLabel(higherIsBetterForProject(proj)), string(propJSON),
		proj.MutablePaths, proj.FrozenPaths, proj.Intake.TrainCommand, proj.Intake.EvalCommand, treeText, existingSnippets.String(), attempt, MaxHealRounds)
	if strings.TrimSpace(lastFailure) != "" {
		user += "\n上一次真实执行失败原因：\n" + truncateRunes(lastFailure, 1200) + "\n请据此修复代码。"
	}
	var engWorkID string
	if e.coord != nil {
		if w, wErr := e.coord.CreateWork(ctx, LabWork{
			ProjectID:      proj.ID,
			BotRole:        RoleEngineer,
			Kind:           "room_work",
			LogicalAddress: fmt.Sprintf("room:%s:%s", proj.ID, RoleEngineer),
			BranchID:       br.ID,
			Status:         "running",
			Title:          fmt.Sprintf("[%s] 改码与自检 (%d/%d)", br.Name, attempt, MaxHealRounds),
		}); wErr == nil {
			engWorkID = w.WorkID
		}
	}
	raw, tokens, traces, err := e.RunBotToolLoop(ctx, proj, RoleEngineer, StageSanity, MessageScopeRoom, engWorkID, br.WorktreePath, sys, user, 0.2, true)
	if e.coord != nil && engWorkID != "" {
		status := "done"
		errStr := ""
		if err != nil {
			status = "failed"
			errStr = err.Error()
		}
		e.coord.FinishWork(ctx, proj.ID, engWorkID, status, fmt.Sprintf("tools=%d", len(traces)), errStr)
	}
	if err != nil {
		return nil, 0, err
	}
	raw = stripCodeFence(raw)
	start := strings.Index(raw, "{")
	end := strings.LastIndex(raw, "}")
	if start < 0 || end <= start {
		return nil, tokens, fmt.Errorf("模型输出不是合法的文件 JSON：%s", truncateRunes(raw, 200))
	}
	var payload struct {
		Files map[string]string `json:"files"`
	}
	if err := json.Unmarshal([]byte(raw[start:end+1]), &payload); err != nil {
		return nil, tokens, fmt.Errorf("解析模型输出 JSON 失败：%w", err)
	}
	if len(payload.Files) == 0 {
		return nil, tokens, fmt.Errorf("模型未返回任何文件修改")
	}
	// 稳定顺序校验并过滤非法路径
	paths := make([]string, 0, len(payload.Files))
	for p := range payload.Files {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	cleanFiles := map[string]string{}
	for _, rel := range paths {
		clean := strings.TrimSpace(strings.ReplaceAll(rel, "\\", "/"))
		clean = strings.TrimPrefix(filepathCleanSlash(clean), "./")
		if err := AssertMutablePath(clean, proj.MutablePaths, proj.FrozenPaths); err != nil {
			return nil, tokens, fmt.Errorf("模型试图写入非法或冻结路径 %s：%w", rel, err)
		}
		cleanFiles[clean] = payload.Files[rel]
	}
	return cleanFiles, tokens, nil
}

func filepathCleanSlash(p string) string {
	for strings.Contains(p, "//") {
		p = strings.ReplaceAll(p, "//", "/")
	}
	return p
}

func stripCodeFence(s string) string {
	s = strings.TrimSpace(s)
	if strings.HasPrefix(s, "```") {
		if idx := strings.Index(s, "\n"); idx >= 0 {
			s = s[idx+1:]
		}
		s = strings.TrimSuffix(strings.TrimSpace(s), "```")
	}
	return strings.TrimSpace(s)
}
