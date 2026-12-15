package autoresearch

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
)

// 阶段 2 · 调研与派单（kickoff）：Scout 真实检索 ReadX 书库 + arXiv/OpenAlex；
// Architect 必须通过真实 LLM/ACP CLI 结合真实文献与仓库文件树生成提案（无任何模板兜底）。
func (e *LabEngine) stageKickoff(ctx context.Context, proj *LabProject) error {
	e.bus.SetBotStatus(proj.ID, RoleChief, true, "确认立项后派单给 Scout 与 Architect", 0)
	defer e.bus.SetBotStatus(proj.ID, RoleChief, false, "待命", 0)

	// 幂等：恢复运行时若真实模型生成的提案分支已存在，不再重复调用模型。
	// 对旧版遗留的无 Motivation 分支（旧模板/旧数据），清理后重新生成。
	if existing, err := e.listBranches(ctx, proj.ID); err == nil {
		hasReal := false
		for _, b := range existing {
			if b.Name == "main" {
				continue
			}
			if strings.TrimSpace(b.Proposal.Motivation) == "" {
				_, _ = e.db.ExecContext(ctx, `DELETE FROM lab_branches WHERE id=? AND project_id=? AND NOT EXISTS (SELECT 1 FROM lab_runs WHERE branch_id=?)`, b.ID, proj.ID, b.ID)
				continue
			}
			hasReal = true
		}
		if hasReal {
			return nil
		}
	}

	intake := proj.Intake
	_, _ = e.bus.Publish(ctx, BotEnvelope{
		ProjectID: proj.ID,
		Sender:    RoleChief,
		Recipient: RoleAll,
		Kind:      "brief",
		Summary:   fmt.Sprintf("立项已确认：%s。核心指标=%s；目标止步阶段=%s。现派单给文献侦察（Scout）与方案架构（Architect）。", proj.Title, primaryMetricForProject(*proj), firstNonEmpty(intake.TargetStopStage, "report")),
	})

	// 1) Scout：只做真实检索（ReadX 本地书库 + arXiv/OpenAlex），无结果就如实报告
	e.bus.SetBotStatus(proj.ID, RoleScout, true, "真实检索 ReadX 书库与 arXiv/OpenAlex", 0)
	localCards := []PaperCard{}
	if e.hooks.LookupLibraryDocs != nil && len(proj.SeedDocKeys) > 0 {
		localCards = append(localCards, e.hooks.LookupLibraryDocs(ctx, proj.SeedDocKeys)...)
	}
	externalCards := []PaperCard{}
	if e.allowNetwork && e.hooks.SearchPapers != nil {
		query := firstNonEmpty(strings.TrimSpace(intake.BaselinePapers), strings.TrimSpace(proj.Goal))
		externalCards = append(externalCards, e.hooks.SearchPapers(ctx, query, proj.Domain, 8)...)
	}
	e.bus.SetBotStatus(proj.ID, RoleScout, false, "待命", 0)
	cards := append(append([]PaperCard{}, localCards...), externalCards...)
	cardJSON, _ := json.Marshal(map[string]any{"cards": cards, "localCount": len(localCards), "externalCount": len(externalCards)})
	summary := fmt.Sprintf("完成文献侦察：ReadX 本地书库 %d 篇，arXiv/OpenAlex 外部检索 %d 篇，共 %d 篇真实文献。", len(localCards), len(externalCards), len(cards))
	if len(cards) == 0 {
		summary = "文献侦察完成：ReadX 本地书库与 arXiv/OpenAlex 均未检索到匹配文献（不会使用任何虚构文献兜底）。"
	}
	_, _ = e.bus.Publish(ctx, BotEnvelope{
		ProjectID: proj.ID,
		Sender:    RoleScout,
		Recipient: RoleChief,
		Kind:      "brief",
		Summary:   summary,
		Payload:   cardJSON,
	})
	if ctx.Err() != nil {
		return ctx.Err()
	}

	// 2) Architect：读取负结果避坑库，并调用真实模型结合真实文献与仓库文件树生成提案
	e.bus.SetBotStatus(proj.ID, RoleArchitect, true, "结合真实文献与仓库文件树起草提案", 0)
	negResults, _ := e.memories.ListNegativeResults(ctx, 8)
	proposals, tokens, err := e.draftProposals(ctx, *proj, cards, negResults)
	e.bus.SetBotStatus(proj.ID, RoleArchitect, false, "待命", 0)
	if err != nil {
		return err
	}
	if len(proposals) == 0 {
		return &FailLoudError{
			Stage:    StageKickoff,
			Role:     RoleArchitect,
			Title:    "方案架构未生成有效提案",
			Reason:   "模型输出为空或无法解析为有效提案数组",
			Guidance: defaultLLMGuidance(),
		}
	}
	propJSON, _ := json.Marshal(map[string]any{"proposals": proposals, "negativeCount": len(negResults), "fetchedPapers": len(cards)})
	_, _ = e.bus.Publish(ctx, BotEnvelope{
		ProjectID: proj.ID,
		Sender:    RoleArchitect,
		Recipient: RoleChief,
		Kind:      "proposal",
		Summary:   fmt.Sprintf("已避开 %d 条历史负结果，基于 %d 篇真实检索文献与仓库文件树生成 %d 个结构化假说提案（tokens≈%d）。", len(negResults), len(cards), len(proposals), tokens),
		Payload:   propJSON,
	})

	// 将真实 LLM 生成的提案写入 lab_branches
	mainBr := e.findMainBranch(ctx, proj.ID)
	parentID := ""
	if mainBr != nil {
		parentID = mainBr.ID
	}
	now := nowISO()
	names := []string{"exp-a", "exp-b", "exp-c", "exp-d"}
	createdBranches := []LabBranch{}
	for i, prop := range proposals {
		name := fmt.Sprintf("exp-%d", i+1)
		if i < len(names) {
			name = names[i]
		}
		name = e.uniqueBranchName(ctx, proj.ID, name)
		title := firstNonEmpty(prop.Title, "未命名提案 "+name)
		br := LabBranch{
			ID:             newID("br"),
			ProjectID:      proj.ID,
			ParentBranchID: parentID,
			Name:           name,
			Title:          title,
			Proposal:       prop,
			Status:         BranchProposed,
			CreatedAt:      now,
			UpdatedAt:      now,
		}
		if err := e.insertBranch(ctx, br); err != nil {
			return err
		}
		createdBranches = append(createdBranches, br)
		e.bus.Broadcast(LabEvent{Type: "branch_update", ProjectID: proj.ID, Payload: br})
	}

	// 同步到 ReadX 思路画布
	if e.hooks.SyncIdeaCanvas != nil && len(createdBranches) > 0 {
		allBr, _ := e.listBranches(ctx, proj.ID)
		if boardID, err := e.hooks.SyncIdeaCanvas(ctx, *proj, allBr); err == nil && boardID != "" {
			proj.CanvasBoardID = boardID
		}
	}
	return nil
}

// 阶段 3 · 闭门对抗与立项审批（debate）：Critic/Architect 必须调用真实模型；失败即报错暂停。
func (e *LabEngine) stageDebate(ctx context.Context, proj *LabProject) (bool, error) {
	e.bus.SetBotStatus(proj.ID, RoleCritic, true, "真实对抗审查提案风险与可行性", 0)
	e.bus.SetBotStatus(proj.ID, RoleArchitect, true, "真实回应 Critic 质疑", 0)
	defer func() {
		e.bus.SetBotStatus(proj.ID, RoleCritic, false, "待命", 0)
		e.bus.SetBotStatus(proj.ID, RoleArchitect, false, "待命", 0)
	}()

	branches, err := e.listBranches(ctx, proj.ID)
	if err != nil {
		return false, err
	}
	threadID := newID("thr-debate")
	candidateBranches := []LabBranch{}
	needsDebate := false
	for i := range branches {
		b := &branches[i]
		if b.Name == "main" || b.Status == BranchPruned || b.Status == BranchVetoed {
			continue
		}
		candidateBranches = append(candidateBranches, *b)
		if b.DebateRounds < MaxDebateRounds || strings.TrimSpace(b.CriticNotes) == "" {
			needsDebate = true
		}
	}
	if len(candidateBranches) == 0 {
		return false, &FailLoudError{
			Stage:    StageDebate,
			Role:     RoleArchitect,
			Title:    "没有可评审的实验分支",
			Reason:   "上一阶段没有生成任何有效提案分支",
			Guidance: defaultLLMGuidance(),
		}
	}

	if needsDebate {
		repoFiles := repoFileTree(proj.RepoPath, 80)
		repoTree := "(未绑定本地仓库)"
		if len(repoFiles) > 0 {
			repoTree = strings.Join(repoFiles, "\n")
		}
		for i := range branches {
			b := branches[i]
			if b.Name == "main" || b.Status == BranchPruned || b.Status == BranchVetoed {
				continue
			}
			if b.DebateRounds >= MaxDebateRounds && strings.TrimSpace(b.CriticNotes) != "" {
				continue
			}
			b.Status = BranchDebating
			propJSON, _ := json.Marshal(b.Proposal)
			// 种子历史评审：再辩论时把上一轮 CriticNotes（含用户驳回意见）作为
			// Critic 的历史输入，而不是从空白开始重复同样的质询。
			lastCritique := b.CriticNotes
			for round := 1; round <= MaxDebateRounds; round++ {
				if ctx.Err() != nil {
					return false, ctx.Err()
				}
				criticSys := "你是对抗审稿（Critic）。请基于真实提案、仓库文件树与历史负结果，用严格、具体的评审意见指出该提案的动机是否成立、技术风险、复现风险、可能的作弊/数据泄露风险与可行性质疑。输出简洁中文评审意见（可分段），不要编造实验数据。"
				criticUser := fmt.Sprintf("课题：%s\n核心指标：%s（方向：%s）\n仓库文件树：\n%s\n历史评审：%s\n待评审提案 JSON：\n%s\n这是第 %d/%d 轮对抗评审。", proj.Goal, primaryMetricForProject(*proj), directionLabel(higherIsBetterForProject(*proj)), repoTree, firstNonEmpty(lastCritique, "（无）"), string(propJSON), round, MaxDebateRounds)
				critique, tokens, err := e.llmCallStrict(ctx, *proj, RoleCritic, StageDebate, criticSys, criticUser, 0.3)
				if err != nil {
					return false, err
				}
				lastCritique = critique
				b.CriticNotes = critique
				b.CriticVerdict = "reviewed"
				b.TokenUsed += tokens
				_, _ = e.bus.Publish(ctx, BotEnvelope{
					ProjectID: proj.ID,
					ThreadID:  threadID,
					Sender:    RoleCritic,
					Recipient: RoleArchitect,
					Kind:      "critique",
					BranchID:  b.ID,
					Summary:   critique,
					Payload:   mustRawJSON(map[string]any{"round": round, "critique": critique}),
				})

				archSys := "你是方案架构（Architect）。请针对 Critic 的真实评审意见逐条回应，说明哪些会被采纳、哪些不采纳及理由，并对提案做出必要的收敛说明；不要编造实验结果。"
				archUser := fmt.Sprintf("提案 JSON：\n%s\nCritic 第 %d 轮意见：\n%s\n请输出简洁中文回应。", string(propJSON), round, critique)
				reply, tokens2, err := e.llmCallStrict(ctx, *proj, RoleArchitect, StageDebate, archSys, archUser, 0.3)
				if err != nil {
					return false, err
				}
				b.TokenUsed += tokens2
				_, _ = e.bus.Publish(ctx, BotEnvelope{
					ProjectID: proj.ID,
					ThreadID:  threadID,
					Sender:    RoleArchitect,
					Recipient: RoleCritic,
					Kind:      "proposal",
					BranchID:  b.ID,
					Summary:   reply,
					Payload:   mustRawJSON(map[string]any{"round": round, "reply": reply}),
				})
				b.DebateRounds = round
				b.UpdatedAt = nowISO()
				_ = e.updateBranch(ctx, b)
				e.bus.Broadcast(LabEvent{Type: "branch_update", ProjectID: proj.ID, Payload: b})
			}
			b.Status = BranchProposed
			b.UpdatedAt = nowISO()
			_ = e.updateBranch(ctx, b)
			e.bus.Broadcast(LabEvent{Type: "branch_update", ProjectID: proj.ID, Payload: b})
		}
	}

	// 重新读取最终分支（含真实 Critic 意见）
	branches, _ = e.listBranches(ctx, proj.ID)
	candidateBranches = []LabBranch{}
	for i := range branches {
		b := branches[i]
		if b.Name == "main" || b.Status == BranchPruned || b.Status == BranchVetoed {
			continue
		}
		candidateBranches = append(candidateBranches, b)
	}

	// 未绑定真实仓库或未配置真实训练/评测命令：停在仅调研与方案设计并给出可执行指引
	if err := e.requireExperimentPrerequisites(*proj); err != nil {
		return false, err
	}

	// 用户在上游访谈中选择「仅调研与方案设计」时直接停止，不进入分支审批与实验
	if strings.ToLower(strings.TrimSpace(proj.Intake.TargetStopStage)) == "debate" {
		_, _ = e.bus.Publish(ctx, BotEnvelope{
			ProjectID: proj.ID,
			Sender:    RoleChief,
			Recipient: RoleHuman,
			Kind:      "report",
			Summary:   fmt.Sprintf("方案设计已完成（%d 个候选分支及真实 Critic 风险意见已生成）。按立项访谈设定的目标止步阶段，流程在此停止，不进入实验阶段。", len(candidateBranches)),
		})
		return false, nil
	}

	// 在主频道发一张交互式立项审批卡（由人类逐项审阅、编辑/删除分支后显式勾选批准）
	crossOK, crossWarn := CheckCrossFamily(proj.BotRoutes)
	approvalPayload, _ := json.Marshal(map[string]any{
		"threadId":           threadID,
		"debateRounds":       MaxDebateRounds,
		"branches":           candidateBranches,
		"crossFamilyOk":      crossOK,
		"crossFamilyWarning": crossWarn,
	})
	_, _ = e.bus.Publish(ctx, BotEnvelope{
		ProjectID:      proj.ID,
		Sender:         RoleChief,
		Recipient:      RoleHuman,
		Kind:           "approval",
		Summary:        fmt.Sprintf("闭门对抗完成（Critic 真实评审 %d 轮）。请审阅 %d 个候选分支的动机、拟改文件、Critic 风险意见与预期开销，手工勾选要推进的分支后再批准。", MaxDebateRounds, len(candidateBranches)),
		Payload:        approvalPayload,
		ApprovalStatus: "pending",
	})

	return true, nil
}

func directionLabel(higherIsBetter bool) string {
	if higherIsBetter {
		return "越高越好 ↑"
	}
	return "越低越好 ↓"
}

func mustRawJSON(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}
