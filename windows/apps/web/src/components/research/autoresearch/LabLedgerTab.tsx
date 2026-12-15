import { useEffect, useRef, useState } from 'react';
import type { LabBranch, LabProject, LabRun } from '@cbct/shared';
import { formatRunTier, formatTimeShort, shortSha } from './types';

interface LabLedgerTabProps {
  project: LabProject;
  branches: LabBranch[];
  runs: LabRun[];
  latexTable: string;
  highlightedRunId: string | null;
  exportingLatex: boolean;
  onSelectRun: (runId: string) => void;
  onExportLatex: () => Promise<void>;
  onOpenLatexProject?: (projectId: string) => void;
}

export function LabLedgerTab({
  project,
  branches,
  runs,
  latexTable,
  highlightedRunId,
  exportingLatex,
  onSelectRun,
  onExportLatex,
  onOpenLatexProject,
}: LabLedgerTabProps) {
  const [showLatexPreview, setShowLatexPreview] = useState(false);
  const [copied, setCopied] = useState(false);
  const rowRefs = useRef<Record<string, HTMLTableRowElement | null>>({});

  useEffect(() => {
    if (!highlightedRunId) return;
    const el = rowRefs.current[highlightedRunId];
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [highlightedRunId]);

  const branchNameOf = (run: LabRun) => {
    if (run.branchName) return run.branchName;
    const found = branches.find((b) => b.id === run.branchId);
    return found ? found.name : run.branchId;
  };

  const handleCopyLatex = async () => {
    if (!latexTable) return;
    try {
      await navigator.clipboard.writeText(latexTable);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      /* ignore clipboard error */
    }
  };

  return (
    <div className="ar-drawer-panel ar-ledger-panel">
      <div className="ar-panel-toolbar">
        <div className="ar-panel-toolbar-left">
          <strong>实验指标账本（只读核验）</strong>
          <span
            className="ar-pill is-good"
            title={`冻结区 SHA-256: ${project.frozenSha256 || '待初始化'}\n仅算力管家（Runner）可写入 SQLite 账本`}
          >
            实测已核验 ✓ · {runs.length} 条记录
          </span>
        </div>
        <div className="ar-panel-toolbar-right">
          {project.latexProjectId && onOpenLatexProject && (
            <button
              type="button"
              className="ar-btn ar-btn-ghost ar-btn-sm"
              onClick={() => onOpenLatexProject(project.latexProjectId!)}
            >
              打开 LaTeX 项目
            </button>
          )}
          <button
            type="button"
            className="ar-btn ar-btn-primary ar-btn-sm"
            disabled={runs.length === 0 || exportingLatex}
            onClick={() => void onExportLatex()}
          >
            {exportingLatex ? '导出中…' : '导出 LaTeX 表格到 Studio'}
          </button>
        </div>
      </div>

      {runs.length === 0 ? (
        <div className="ar-empty-box">
          算力管家（Runner）尚无实测入账记录。进入「3. 自检」或「4. 烧卡」阶段后，所有真实指标将自动落入不可篡改账本。
        </div>
      ) : (
        <div className="ar-ledger-table-wrap">
          <table className="ar-ledger-table">
            <thead>
              <tr>
                <th>运行编号</th>
                <th>分支</th>
                <th>阶段</th>
                <th>主指标 / 变化</th>
                <th>耗时与保护</th>
                <th>校验</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => {
                const isHighlighted = highlightedRunId === run.runId;
                const higherIsBetter = run.higherIsBetter !== false;
                const gain = higherIsBetter ? run.delta : -run.delta;
                const deltaSign = run.delta >= 0 ? '+' : '';
                const deltaTone = gain > 0.0001 ? 'is-good' : gain < -0.0001 ? 'is-bad' : '';
                const hashTooltip = [
                  `Run ID: ${run.runId}`,
                  `指标签名 SHA-256: ${run.metricsSha256 || '无'}`,
                  `冻结区 SHA-256: ${run.frozenSha256 || '无'}`,
                  `记录时间: ${run.createdAt}`,
                  run.earlyStopReason ? `早停原因: ${run.earlyStopReason}` : '',
                ].filter(Boolean).join('\n');

                return (
                  <tr
                    key={run.runId}
                    ref={(el) => {
                      rowRefs.current[run.runId] = el;
                    }}
                    className={isHighlighted ? 'is-highlighted' : ''}
                    onClick={() => onSelectRun(run.runId)}
                  >
                    <td className="ar-mono" title={hashTooltip}>
                      {run.runId}
                    </td>
                    <td>{branchNameOf(run)}</td>
                    <td>
                      <span className={`ar-pill ${run.tier === 'full' ? 'is-info' : run.tier === 'proxy' ? 'is-warn' : 'is-neutral'}`}>
                        {formatRunTier(run.tier)}
                      </span>
                    </td>
                    <td className="ar-mono">
                      {run.status === 'failed' ? (
                        <div>
                          <strong>{run.primaryMetricName}</strong> 执行失败
                          <div className="ar-ledger-note" title={run.earlyStopReason || ''}>
                            {run.earlyStopReason || 'train.py 异常退出'}
                          </div>
                        </div>
                      ) : (
                        <>
                          <div>
                            <strong title={higherIsBetter ? '越高越好' : '越低越好'}>
                              {run.primaryMetricName} {higherIsBetter ? '↑' : '↓'}
                            </strong>{' '}
                            {run.primaryMetricVal.toFixed(4)}
                          </div>
                          <div className={`ar-delta ${deltaTone}`}>
                            较基线 {deltaSign}{run.delta.toFixed(4)}
                            {!higherIsBetter ? '（越低越好）' : ''}
                          </div>
                        </>
                      )}
                    </td>
                    <td>
                      <div>{run.runtimeSec.toFixed(1)}s</div>
                      {run.oomDowngrades > 0 && (
                        <div className="ar-ledger-note">显存自动降级 {run.oomDowngrades} 次</div>
                      )}
                      {run.earlyStopReason && run.status !== 'failed' && (
                        <div className="ar-ledger-note">触发早停</div>
                      )}
                    </td>
                    <td title={hashTooltip}>
                      <span className={`ar-pill ${run.status === 'failed' ? 'is-bad' : 'is-good'}`}>
                        {run.status === 'completed' ? '已签名 ✓' : run.status === 'early_stopped' ? '早停归档' : '执行失败'}
                      </span>
                      <div className="ar-ledger-time">{formatTimeShort(run.createdAt)}</div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {latexTable && (
        <div className="ar-latex-preview-box">
          <div className="ar-latex-preview-head">
            <button
              type="button"
              className="ar-link-btn"
              onClick={() => setShowLatexPreview((v) => !v)}
            >
              {showLatexPreview ? '收起 SQLite 直出 LaTeX 表格源码 ▴' : '查看 SQLite 直出 LaTeX 表格源码 ▾'}
            </button>
            <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => void handleCopyLatex()}>
              {copied ? '已复制 ✓' : '复制表格代码'}
            </button>
          </div>
          {showLatexPreview && (
            <pre className="ar-code-pre ar-mono">{latexTable}</pre>
          )}
        </div>
      )}

      <div className="ar-ledger-footnote" title={project.frozenSha256}>
        冻结区指纹：{shortSha(project.frozenSha256)} · 战报中所有 <code>[run:编号]</code> 均直接绑定本表真实记录。
      </div>
    </div>
  );
}
