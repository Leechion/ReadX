package autoresearch

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// ensureMainWorktree 在真实仓库上为基线分支创建/校验隔离工作区并锁定 Frozen Zone 指纹。
func (e *LabEngine) ensureMainWorktree(ctx context.Context, proj *LabProject) (*LabBranch, error) {
	mainBr := e.findMainBranch(ctx, proj.ID)
	if mainBr == nil {
		return nil, errors.New("缺少基线分支 main")
	}
	if strings.TrimSpace(mainBr.WorktreePath) == "" {
		wtPath, gitBr, frozenSHA, err := PrepareBranchWorktree(ctx, e.ProjectDir(proj.ID), proj.RepoPath, "main", proj.MutablePaths, proj.FrozenPaths)
		if err != nil {
			return nil, &PrerequisiteError{
				Missing:  []string{"本地代码仓库路径（无法创建隔离工作区）"},
				Message:  "无法基于本地代码仓库创建基线隔离工作区：" + err.Error(),
				Guidance: experimentPrereqGuidance(),
			}
		}
		mainBr.WorktreePath = wtPath
		mainBr.GitBranch = gitBr
		mainBr.UpdatedAt = nowISO()
		if err := e.updateBranch(ctx, *mainBr); err != nil {
			return nil, err
		}
		proj.FrozenSHA256 = frozenSHA
		proj.UpdatedAt = nowISO()
		if err := e.updateProject(ctx, *proj); err != nil {
			return nil, err
		}
	} else if strings.TrimSpace(proj.FrozenSHA256) == "" {
		sha, _, err := ComputeFrozenSHA256(mainBr.WorktreePath, proj.FrozenPaths)
		if err != nil {
			return nil, err
		}
		proj.FrozenSHA256 = sha
		_ = e.updateProject(ctx, *proj)
	}
	return mainBr, nil
}

// 阶段 4 · 沙箱落地与真实自检（sanity）：基于真实本地仓库创建隔离工作区，Engineer 通过真实模型改码并真实执行配置的训练命令。
func (e *LabEngine) stageSanity(ctx context.Context, proj *LabProject) error {
	e.bus.SetBotStatus(proj.ID, RoleEngineer, true, "在真实仓库隔离工作区的可变区改码并真实自检", 0)
	defer e.bus.SetBotStatus(proj.ID, RoleEngineer, false, "待命", 0)

	if err := e.requireExperimentPrerequisites(*proj); err != nil {
		return err
	}
	if _, err := e.ensureMainWorktree(ctx, proj); err != nil {
		return err
	}

	branches, err := e.listBranches(ctx, proj.ID)
	if err != nil {
		return err
	}
	threadID := newID("thr-sanity")
	passedCount := 0

	for i := range branches {
		b := branches[i]
		if b.Name == "main" || b.Status != BranchApproved {
			continue
		}
		wtPath, gitBr, branchFrozenSHA, wtErr := PrepareBranchWorktree(ctx, e.ProjectDir(proj.ID), proj.RepoPath, b.Name, proj.MutablePaths, proj.FrozenPaths)
		if wtErr != nil {
			return &PrerequisiteError{
				Missing:  []string{"本地代码仓库路径（无法创建分支隔离工作区）"},
				Message:  "无法基于本地代码仓库创建分支隔离工作区：" + wtErr.Error(),
				Guidance: experimentPrereqGuidance(),
			}
		}
		b.WorktreePath = wtPath
		b.GitBranch = gitBr

		// 校验 Frozen Zone SHA-256 与立项基线一致
		if proj.FrozenSHA256 != "" && branchFrozenSHA != proj.FrozenSHA256 {
			b.Status = BranchVetoed
			b.CriticNotes = "Frozen Zone 指纹与基线不一致，已拦截"
			_ = e.updateBranch(ctx, b)
			continue
		}

		// Engineer 仅在 Mutable Zone 写入真实模型生成的文件，并真实执行配置的训练命令（硬上限 3 次）
		var sanityRes SanityGateResult
		lastFailure := ""
		var branchTokens int
		// DS-Bot 式无进展检测：连续相同错误签名说明自愈没有实质变化，
		// 继续烧 LLM 与训练轮次只是空转——提前终止并给出可见说明。
		prevSignature, noProgressStreak := "", 0
		recordFailure := func(reason string) bool {
			sig := failureSignature(reason)
			if sig != "" && sig == prevSignature {
				noProgressStreak++
			} else {
				noProgressStreak, prevSignature = 1, sig
			}
			return noProgressStreak >= noProgressStreakLimit
		}
		for attempt := 1; attempt <= MaxHealRounds; attempt++ {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			b.HealRounds = attempt
			files, tokens, genErr := e.generateBranchFiles(ctx, *proj, b, attempt, lastFailure)
			branchTokens += tokens
			if genErr != nil {
				var fl *FailLoudError
				if errors.As(genErr, &fl) {
					return fl
				}
				lastFailure = genErr.Error()
				_, _ = e.bus.Publish(ctx, BotEnvelope{
					ProjectID: proj.ID,
					ThreadID:  threadID,
					Sender:    RoleEngineer,
					Recipient: RoleEngineer,
					Kind:      "sanity",
					BranchID:  b.ID,
					Summary:   fmt.Sprintf("[%s] 自检第 %d/%d 次：代码修改无法应用 — %s", b.Name, attempt, MaxHealRounds, truncateRunes(genErr.Error(), 180)),
				})
				if recordFailure(lastFailure) {
					break
				}
				continue
			}
			writeErr := error(nil)
			paths := make([]string, 0, len(files))
			for rel := range files {
				paths = append(paths, rel)
			}
			sortStrings(paths)
			for _, rel := range paths {
				if err := WriteMutableFile(wtPath, rel, files[rel], proj.MutablePaths, proj.FrozenPaths); err != nil {
					writeErr = fmt.Errorf("写入 %s 失败：%w", rel, err)
					break
				}
			}
			if writeErr != nil {
				lastFailure = writeErr.Error()
				_, _ = e.bus.Publish(ctx, BotEnvelope{
					ProjectID: proj.ID,
					ThreadID:  threadID,
					Sender:    RoleEngineer,
					Recipient: RoleEngineer,
					Kind:      "sanity",
					BranchID:  b.ID,
					Summary:   fmt.Sprintf("[%s] 自检第 %d/%d 次：%s", b.Name, attempt, MaxHealRounds, truncateRunes(writeErr.Error(), 200)),
				})
				if recordFailure(lastFailure) {
					break
				}
				continue
			}
			sanityRes = RunSanityGate(ctx, *proj, b, attempt)
			statusLabel := "失败重试"
			if sanityRes.Passed {
				statusLabel = "通过"
			}
			failureNote := ""
			if !sanityRes.Passed {
				failureNote = " · " + truncateRunes(sanityRes.FailureReason, 200)
			}
			_, _ = e.bus.Publish(ctx, BotEnvelope{
				ProjectID: proj.ID,
				ThreadID:  threadID,
				Sender:    RoleEngineer,
				Recipient: RoleRunner,
				Kind:      "sanity",
				BranchID:  b.ID,
				Summary: fmt.Sprintf("[%s] 真实自检第 %d/%d 次：%s（命令退出码 %d，耗时 %.2fs）%s",
					b.Name, attempt, MaxHealRounds, statusLabel, sanityRes.ExitCode, sanityRes.RuntimeSec, failureNote),
				Payload: mustRawJSON(map[string]any{
					"command":    sanityRes.Command,
					"exitCode":   sanityRes.ExitCode,
					"runtimeSec": sanityRes.RuntimeSec,
					"stdoutTail": sanityRes.StdoutTail,
					"stderrTail": sanityRes.StderrTail,
					"passed":     sanityRes.Passed,
				}),
			})
			if sanityRes.Passed {
				break
			}
			lastFailure = sanityRes.FailureReason
			if recordFailure(lastFailure) {
				_, _ = e.bus.Publish(ctx, BotEnvelope{
					ProjectID: proj.ID,
					ThreadID:  threadID,
					Sender:    RoleChief,
					Recipient: RoleEngineer,
					Kind:      "sanity",
					BranchID:  b.ID,
					Summary: fmt.Sprintf("无进展保护：[%s] 连续 %d 轮自愈产生完全相同的错误签名，提前终止自检以免空转（剩余轮次不再消耗）。分支将按自检失败处理。",
						b.Name, noProgressStreak),
				})
				break
			}
		}

		if sanityRes.Passed {
			b.Status = BranchSanityPass
			passedCount++
		} else {
			b.Status = BranchPruned
			b.CriticNotes = "真实自检未通过：" + firstNonEmpty(sanityRes.FailureReason, lastFailure)
			_, _ = e.memories.AppendLesson(ctx, BotMemoryEntry{
				ProjectID: proj.ID,
				BotRole:   RoleEngineer,
				BranchID:  b.ID,
				Kind:      "pitfall",
				Title:     "Sanity Gate 失败：" + b.Name,
				Content:   b.CriticNotes,
			})
		}
		b.TokenUsed += branchTokens
		b.UpdatedAt = nowISO()
		_ = e.updateBranch(ctx, b)
		e.bus.Broadcast(LabEvent{Type: "branch_update", ProjectID: proj.ID, Payload: b})
	}

	sanityPayload, _ := json.Marshal(map[string]any{"threadId": threadID, "passedCount": passedCount})
	_, _ = e.bus.Publish(ctx, BotEnvelope{
		ProjectID: proj.ID,
		Sender:    RoleEngineer,
		Recipient: RoleRunner,
		Kind:      "sanity",
		Summary:   fmt.Sprintf("真实自检完成：%d 个分支通过配置的训练命令自检且评测区 SHA-256 完整，移交算力管家（Runner）。", passedCount),
		Payload:   sanityPayload,
	})
	return nil
}

// 阶段 4 · 阶梯烧卡与账本锁死（run）：Runner 零 Token 跑 Baseline + Proxy→Full 阶梯训练并直写 SQLite。
func (e *LabEngine) stageRun(ctx context.Context, proj *LabProject) (bool, error) {
	e.bus.SetBotStatus(proj.ID, RoleRunner, true, "阶梯保真调度（Proxy → Full）", 72)
	defer e.bus.SetBotStatus(proj.ID, RoleRunner, false, "待命", 0)

	branches, err := e.listBranches(ctx, proj.ID)
	if err != nil {
		return false, err
	}

	// 1. 先真实执行基线分支 main（Proxy 与 Full 同层级锚点），保证阶梯对比公平
	mainBr, err := e.ensureMainWorktree(ctx, proj)
	if err != nil {
		return false, err
	}

	baselineProxyRun, err := e.runner.ExecuteBranchRun(ctx, *proj, *mainBr, TierProxy, 0)
	if err != nil {
		return false, err
	}
	e.bus.Broadcast(LabEvent{Type: "run_recorded", ProjectID: proj.ID, Payload: baselineProxyRun})
	if baselineProxyRun.Status == RunFailed {
		return false, fmt.Errorf("基线分支 Proxy 执行失败：%s", baselineProxyRun.EarlyStopReason)
	}
	baseProxyVal := baselineProxyRun.PrimaryMetricVal

	baselineFullRun, fullBaseErr := e.runner.ExecuteBranchRun(ctx, *proj, *mainBr, TierFull, 0)
	if fullBaseErr != nil {
		return false, fullBaseErr
	}
	e.bus.Broadcast(LabEvent{Type: "run_recorded", ProjectID: proj.ID, Payload: baselineFullRun})
	if baselineFullRun.Status == RunFailed {
		return false, fmt.Errorf("基线分支 Full 执行失败：%s", baselineFullRun.EarlyStopReason)
	}
	baseFullVal := baselineFullRun.PrimaryMetricVal

	// 2. 对所有通过自检的分支执行 Proxy Run → 相对同层级基线有正增益才晋级 Full Run
	comparisonItems := []map[string]any{{
		"branchId":       mainBr.ID,
		"branchName":     "Baseline (main)",
		"runId":          baselineFullRun.RunID,
		"metricName":     baselineFullRun.PrimaryMetricName,
		"metricVal":      baselineFullRun.PrimaryMetricVal,
		"delta":          0.0,
		"higherIsBetter": baselineFullRun.HigherIsBetter,
		"images":         baselineFullRun.ArtifactImages,
	}}

	for i := range branches {
		b := branches[i]
		if b.Name == "main" || (b.Status != BranchSanityPass && b.Status != BranchApproved) {
			continue
		}

		// Step A: Proxy Run 真实快速筛查（与基线 Proxy 同层级对比）
		b.Status = BranchProxyRun
		_ = e.updateBranch(ctx, b)
		proxyRun, runErr := e.runner.ExecuteBranchRun(ctx, *proj, b, TierProxy, baseProxyVal)
		if runErr != nil {
			if strings.Contains(runErr.Error(), "FROZEN_ZONE_TAMPERED") {
				b.Status = BranchVetoed
				b.CriticNotes = runErr.Error()
				_ = e.updateBranch(ctx, b)
				_, _ = e.bus.Publish(ctx, BotEnvelope{
					ProjectID: proj.ID,
					Sender:    RoleRunner,
					Recipient: RoleCritic,
					Kind:      "veto",
					BranchID:  b.ID,
					Summary:   runErr.Error(),
				})
				continue
			}
			return false, runErr
		}
		e.bus.Broadcast(LabEvent{Type: "run_recorded", ProjectID: proj.ID, Payload: proxyRun})

		if proxyRun.Status == RunFailed {
			b.Status = BranchPruned
			b.CriticNotes = "Proxy 真实执行失败：" + firstNonEmpty(proxyRun.EarlyStopReason, "命令异常退出")
			b.UpdatedAt = nowISO()
			_ = e.updateBranch(ctx, b)
			_, _ = e.bus.Publish(ctx, BotEnvelope{
				ProjectID: proj.ID,
				Sender:    RoleRunner,
				Recipient: RoleChief,
				Kind:      "metric",
				BranchID:  b.ID,
				RunID:     proxyRun.RunID,
				Summary:   fmt.Sprintf("[%s] Proxy 执行失败 [run:%s]：%s", b.Name, proxyRun.RunID, truncateRunes(proxyRun.EarlyStopReason, 160)),
			})
			_, _ = e.memories.AppendLesson(ctx, BotMemoryEntry{
				ProjectID: proj.ID,
				BotRole:   RoleArchitect,
				BranchID:  b.ID,
				Kind:      "negative_result",
				Title:     fmt.Sprintf("Proxy 执行失败：%s (%s)", b.Name, b.Title),
				Content:   fmt.Sprintf("[run:%s] %s", proxyRun.RunID, truncateRunes(proxyRun.EarlyStopReason, 240)),
			})
			continue
		}

		if proxyRun.Status == RunEarlyStopped || !RunImproved(proxyRun) {
			b.Status = BranchPruned
			proxyGain := RunGain(proxyRun)
			b.CriticNotes = firstNonEmpty(proxyRun.EarlyStopReason, fmt.Sprintf("Proxy 筛查未见正向增益（真实增益 %+.4f），按阶梯规则淘汰释卡", proxyGain))
			b.UpdatedAt = nowISO()
			_ = e.updateBranch(ctx, b)
			_, _ = e.bus.Publish(ctx, BotEnvelope{
				ProjectID: proj.ID,
				Sender:    RoleRunner,
				Recipient: RoleChief,
				Kind:      "metric",
				BranchID:  b.ID,
				RunID:     proxyRun.RunID,
				Summary:   fmt.Sprintf("[%s] Proxy 筛查淘汰 [run:%s]：%s=%.4f（真实增益 %+.4f），已释卡。", b.Name, proxyRun.RunID, proxyRun.PrimaryMetricName, proxyRun.PrimaryMetricVal, proxyGain),
			})
			_, _ = e.memories.AppendLesson(ctx, BotMemoryEntry{
				ProjectID: proj.ID,
				BotRole:   RoleArchitect,
				BranchID:  b.ID,
				Kind:      "negative_result",
				Title:     fmt.Sprintf("Proxy 淘汰：%s (%s)", b.Name, b.Title),
				Content:   fmt.Sprintf("[run:%s] 相对基线真实增益 %+.4f（%s），未达到全量晋级门槛。", proxyRun.RunID, proxyGain, proxyRun.PrimaryMetricName),
			})
			continue
		}

		// Step B: 相对同层级基线有真实正增益 → 晋级 Full Run
		b.Status = BranchFullRun
		_ = e.updateBranch(ctx, b)
		fullRun, fullErr := e.runner.ExecuteBranchRun(ctx, *proj, b, TierFull, baseFullVal)
		if fullErr != nil {
			return false, fullErr
		}
		b.UpdatedAt = nowISO()
		_ = e.updateBranch(ctx, b)
		e.bus.Broadcast(LabEvent{Type: "run_recorded", ProjectID: proj.ID, Payload: fullRun})
		if fullRun.Status == RunFailed {
			b.Status = BranchPruned
			b.CriticNotes = "Full 真实执行失败：" + firstNonEmpty(fullRun.EarlyStopReason, "命令异常退出")
			b.UpdatedAt = nowISO()
			_ = e.updateBranch(ctx, b)
			_, _ = e.bus.Publish(ctx, BotEnvelope{
				ProjectID: proj.ID,
				Sender:    RoleRunner,
				Recipient: RoleCritic,
				Kind:      "metric",
				BranchID:  b.ID,
				RunID:     fullRun.RunID,
				Summary:   fmt.Sprintf("[%s] Full 执行失败 [run:%s]：%s", b.Name, fullRun.RunID, truncateRunes(fullRun.EarlyStopReason, 160)),
			})
			continue
		}

		oomNote := ""
		if fullRun.OOMDowngrades > 0 {
			oomNote = fmt.Sprintf("（触发 %d 次 OOM 自动折半 micro-batch 并翻倍 grad_accum）", fullRun.OOMDowngrades)
		}
		_, _ = e.bus.Publish(ctx, BotEnvelope{
			ProjectID:     proj.ID,
			Sender:        RoleRunner,
			Recipient:     RoleCritic,
			Kind:          "metric",
			BranchID:      b.ID,
			RunID:         fullRun.RunID,
			ArtifactPaths: fullRun.ArtifactImages,
			Summary:       fmt.Sprintf("[%s] 晋级 Full Run 完成 [run:%s]：%s=%.4f（真实增益 %+.4f）%s。", b.Name, fullRun.RunID, fullRun.PrimaryMetricName, fullRun.PrimaryMetricVal, RunGain(fullRun), oomNote),
		})

		comparisonItems = append(comparisonItems, map[string]any{
			"branchId":       b.ID,
			"branchName":     b.Name + " · " + b.Title,
			"runId":          fullRun.RunID,
			"metricName":     fullRun.PrimaryMetricName,
			"metricVal":      fullRun.PrimaryMetricVal,
			"delta":          fullRun.Delta,
			"higherIsBetter": fullRun.HigherIsBetter,
			"images":         fullRun.ArtifactImages,
		})
	}

	// 在主频道发布「并排定性对比图卡片」供人类与 Critic 直观检验
	if len(comparisonItems) >= 2 {
		compPayload, _ := json.Marshal(map[string]any{"items": comparisonItems})
		_, _ = e.bus.Publish(ctx, BotEnvelope{
			ProjectID: proj.ID,
			Sender:    RoleRunner,
			Recipient: RoleAll,
			Kind:      "comparison",
			Summary:   fmt.Sprintf("已生成 %d 组分支并排定性对比图与 SQLite 锁死指标，移交对抗审稿（Critic）验收。", len(comparisonItems)),
			Payload:   compPayload,
		})
	}
	return false, nil
}

func sortStrings(items []string) {
	for i := 1; i < len(items); i++ {
		for j := i; j > 0 && items[j] < items[j-1]; j-- {
			items[j], items[j-1] = items[j-1], items[j]
		}
	}
}
