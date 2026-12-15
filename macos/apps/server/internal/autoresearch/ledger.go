package autoresearch

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

var runRefPattern = regexp.MustCompile(`\[run:([a-zA-Z0-9_-]+)\]`)

// ListProjectRuns 从不可变 SQLite 账本读取课题全部实测记录。
func ListProjectRuns(ctx context.Context, db *sql.DB, projectID string) ([]LabRun, error) {
	rows, err := db.QueryContext(ctx, `
		SELECT r.run_id, r.project_id, r.branch_id, COALESCE(b.name, ''), r.tier, r.status,
			r.hyperparams_json, r.metrics_json, r.primary_metric_name, r.primary_metric_val,
			r.baseline_val, r.delta, r.higher_is_better, r.artifact_images_json, r.oom_downgrades, r.early_stop_reason,
			r.metrics_sha256, r.frozen_sha256, r.runtime_sec, r.stdout_tail, r.stderr_tail, r.created_at
		FROM lab_runs r
		LEFT JOIN lab_branches b ON b.id = r.branch_id
		WHERE r.project_id=?
		ORDER BY r.created_at DESC, r.rowid DESC`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []LabRun{}
	for rows.Next() {
		var rec LabRun
		var tier, status, hpStr, mStr, imgStr string
		var higherIsBetter int
		if err := rows.Scan(
			&rec.RunID, &rec.ProjectID, &rec.BranchID, &rec.BranchName, &tier, &status,
			&hpStr, &mStr, &rec.PrimaryMetricName, &rec.PrimaryMetricVal,
			&rec.BaselineVal, &rec.Delta, &higherIsBetter, &imgStr, &rec.OOMDowngrades, &rec.EarlyStopReason,
			&rec.MetricsSHA256, &rec.FrozenSHA256, &rec.RuntimeSec, &rec.StdoutTail, &rec.StderrTail, &rec.CreatedAt,
		); err != nil {
			return nil, err
		}
		rec.Tier = RunTier(tier)
		rec.Status = RunStatus(status)
		rec.HigherIsBetter = higherIsBetter != 0
		_ = json.Unmarshal([]byte(hpStr), &rec.Hyperparams)
		_ = json.Unmarshal([]byte(mStr), &rec.Metrics)
		_ = json.Unmarshal([]byte(imgStr), &rec.ArtifactImages)
		if rec.Hyperparams == nil {
			rec.Hyperparams = map[string]any{}
		}
		if rec.Metrics == nil {
			rec.Metrics = map[string]float64{}
		}
		if rec.ArtifactImages == nil {
			rec.ArtifactImages = []string{}
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

// VerifyLedgerCitations 校验任意战报/消息中的所有 [run:<run_id>] 是否真实存在于 SQLite 账本中。
func VerifyLedgerCitations(text string, runs []LabRun) LedgerVerificationReport {
	byID := make(map[string]LabRun, len(runs))
	for _, r := range runs {
		byID[r.RunID] = r
	}
	matches := runRefPattern.FindAllStringSubmatch(text, -1)
	report := LedgerVerificationReport{Passed: true}
	seen := map[string]struct{}{}
	for _, m := range matches {
		if len(m) < 2 {
			continue
		}
		id := m[1]
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		report.CheckedRuns++
		if _, ok := byID[id]; !ok {
			report.Passed = false
			report.MissingRuns = append(report.MissingRuns, id)
		}
	}
	return report
}

// RenderMarkdownTable 直接从 SQLite 实测账本渲染 Markdown 对比表。
func RenderMarkdownTable(runs []LabRun) string {
	if len(runs) == 0 {
		return "_尚未产生实测记录_"
	}
	var sb strings.Builder
	sb.WriteString("| 分支 | 阶段层级 | 主指标 | 相对基线 | 耗时(s) | OOM 降级 | 溯源 ID |\n")
	sb.WriteString("| --- | --- | ---: | ---: | ---: | ---: | --- |\n")
	for _, r := range runs {
		tierLabel := map[RunTier]string{TierSanity: "Sanity", TierProxy: "Proxy", TierFull: "Full"}[r.Tier]
		if tierLabel == "" {
			tierLabel = string(r.Tier)
		}
		if r.Status == RunFailed {
			sb.WriteString(fmt.Sprintf("| %s | %s | 执行失败 | — | %.1f | %d | [run:%s] |\n",
				r.BranchName, tierLabel, r.RuntimeSec, r.OOMDowngrades, r.RunID))
			continue
		}
		sb.WriteString(fmt.Sprintf("| %s | %s | %.4f (%s %s) | %+.4f | %.1f | %d | [run:%s] |\n",
			r.BranchName, tierLabel, r.PrimaryMetricVal, r.PrimaryMetricName, metricDirectionArrow(r.HigherIsBetter), RunGain(r), r.RuntimeSec, r.OOMDowngrades, r.RunID))
	}
	return sb.String()
}

// RenderLatexTable 直接从 SQLite 实测账本生成可一键送入 LaTeX Studio 的 booktabs 对比表。
func RenderLatexTable(proj LabProject, runs []LabRun) string {
	metricTitle := "Primary Metric"
	if len(runs) > 0 && runs[0].PrimaryMetricName != "" {
		metricTitle = escapeLatex(runs[0].PrimaryMetricName) + " " + metricDirectionLatex(runs[0].HigherIsBetter)
	}
	var sb strings.Builder
	sb.WriteString("% Auto-generated directly from ReadX SQLite Immutable Ledger (lab_runs)\n")
	sb.WriteString("% Frozen Zone SHA-256: " + proj.FrozenSHA256 + "\n")
	sb.WriteString("\\begin{table}[t]\n")
	sb.WriteString("\\centering\n")
	sb.WriteString(fmt.Sprintf("\\caption{Experimental comparison for %s (verified from SQLite ledger).}\n", escapeLatex(proj.Title)))
	sb.WriteString("\\label{tab:lab_results}\n")
	sb.WriteString("\\begin{tabular}{lccccc}\n")
	sb.WriteString("\\toprule\n")
	sb.WriteString(fmt.Sprintf("Branch & Tier & %s & $\\Delta$ vs. Base & Runtime (s) & Run ID \\\\\n", metricTitle))
	sb.WriteString("\\midrule\n")
	for _, r := range runs {
		if r.Status == RunFailed {
			sb.WriteString(fmt.Sprintf("%s & %s & --- & --- & %.1f & \\texttt{%s} \\\\\n",
				escapeLatex(r.BranchName),
				escapeLatex(strings.ToUpper(string(r.Tier))),
				r.RuntimeSec,
				escapeLatex(r.RunID),
			))
			continue
		}
		sb.WriteString(fmt.Sprintf("%s & %s & %.4f & %+.4f & %.1f & \\texttt{%s} \\\\\n",
			escapeLatex(r.BranchName),
			escapeLatex(strings.ToUpper(string(r.Tier))),
			r.PrimaryMetricVal,
			RunGain(r),
			r.RuntimeSec,
			escapeLatex(r.RunID),
		))
	}
	sb.WriteString("\\bottomrule\n")
	sb.WriteString("\\end{tabular}\n")
	sb.WriteString("\\end{table}\n")
	return sb.String()
}

// RenderLatexDocument 封装完整的 LaTeX Studio 初始模板（仅含真实表格与战报摘要，由人类主导论文写作）。
func RenderLatexDocument(proj LabProject, runs []LabRun) string {
	table := RenderLatexTable(proj, runs)
	return fmt.Sprintf(`\documentclass{article}
\usepackage{booktabs}
\usepackage{amsmath}
\usepackage{graphicx}
\title{%s — Experimental Ledger Report}
\author{ReadX Research Lab (Human-Authored Draft)}
\date{\today}
\begin{document}
\maketitle

\section{Verified Experimental Comparison}
The table below is exported directly from the immutable SQLite experiment ledger (\texttt{lab\_runs}). Every number is bound to a verified \texttt{run\_id} under Frozen Zone SHA-256 \texttt{%s}.

%s

\section{Analysis Notes}
%% Write your own discussion and ablation analysis here based on the verified runs above.

\end{document}
`, escapeLatex(proj.Title), escapeLatex(shortHash(proj.FrozenSHA256)), table)
}

// BuildBattleReport 汇总胜出分支归因、淘汰分支避坑记录、带 [run:id] 的实测表格与下轮建议。
func BuildBattleReport(proj LabProject, branches []LabBranch, runs []LabRun, winner *LabBranch) string {
	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("# 科研战报 · %s\n\n", proj.Title))
	sb.WriteString(fmt.Sprintf("- **研究目标**：%s\n", proj.Goal))
	sb.WriteString(fmt.Sprintf("- **评测区指纹**：`%s`（全程未篡改）\n", shortHash(proj.FrozenSHA256)))
	totalRuntime := 0.0
	for _, r := range runs {
		totalRuntime += r.RuntimeSec
	}
	sb.WriteString(fmt.Sprintf("- **累计真实运行耗时**：%.1f 秒（%d 条实测记录）\n\n", totalRuntime, len(runs)))

	if winner != nil {
		sb.WriteString(fmt.Sprintf("## 胜出分支归因：%s（%s）\n", winner.Name, winner.Title))
		sb.WriteString(fmt.Sprintf("- **核心机理**：%s\n", winner.Proposal.Mechanism))
		sb.WriteString(fmt.Sprintf("- **审稿意见（Critic）**：%s\n\n", winner.CriticNotes))
	} else {
		sb.WriteString("## 本轮结论\n暂无分支通过全部晋级与对抗验收，建议根据下方避坑记录调整假说方向。\n\n")
	}

	sb.WriteString("## SQLite 不可变实验账本\n\n")
	sb.WriteString(RenderMarkdownTable(runs))
	sb.WriteString("\n## 淘汰与否决分支（已沉淀至负结果库）\n")
	prunedCount := 0
	for _, b := range branches {
		if b.Status == BranchPruned || b.Status == BranchVetoed {
			prunedCount++
			sb.WriteString(fmt.Sprintf("- **%s（%s）**：%s — %s\n", b.Name, b.Title, b.Status, b.CriticNotes))
		}
	}
	if prunedCount == 0 {
		sb.WriteString("- 本轮无被淘汰或否决的实验分支。\n")
	}
	sb.WriteString("\n## 下一步建议\n- 点击右侧「账本」中的 **导出 LaTeX 表格到 Studio**，由你主导撰写实验分析与论文正文。\n- 可直接在下方输入框 `@Architect` 或 `@Critic` 发起下一轮针对性消融。\n")
	return sb.String()
}

func metricDirectionArrow(higherIsBetter bool) string {
	if higherIsBetter {
		return "↑"
	}
	return "↓"
}

func metricDirectionLatex(higherIsBetter bool) string {
	if higherIsBetter {
		return "$\\uparrow$"
	}
	return "$\\downarrow$"
}

func escapeLatex(s string) string {
	r := strings.NewReplacer(
		`\`, `\textbackslash{}`,
		`_`, `\_`,
		`%`, `\%`,
		`&`, `\&`,
		`#`, `\#`,
		`$`, `\$`,
	)
	return r.Replace(s)
}
