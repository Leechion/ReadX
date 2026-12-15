import { useState, type ReactNode } from 'react';
import type { LabProject, LabRun, LabToolCallTrace, LabWork } from '@cbct/shared';
import { BOT_META } from './types';

export interface DeepViewButton {
  key?: string;
  label: string;
  variant?: 'primary' | 'secondary' | 'danger';
  disabled?: boolean;
  onClick: () => void;
}

/**
 * 复刻 DS-Bot ui/deep-view.js 唯一卡片骨架：
 * - pending 态：清晰展示图标/状态点、标题、内容体与底部操作条
 * - settled 态：收拢为紧凑可展开卡片，保留完整审批/执行留痕
 */
export function LabDeepView({
  mode = 'pending',
  wide = false,
  dotTone,
  title,
  detail,
  badge,
  settledStatus,
  defaultExpanded = false,
  buttons,
  className = '',
  children,
}: {
  mode?: 'pending' | 'settled';
  wide?: boolean;
  dotTone?: 'accent' | 'star' | 'warn' | 'danger' | 'green';
  title: string;
  detail?: string;
  badge?: string;
  settledStatus?: 'done' | 'rejected' | 'warn';
  defaultExpanded?: boolean;
  buttons?: Array<DeepViewButton | null | false>;
  className?: string;
  children?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const validButtons = (buttons ?? []).filter((b): b is DeepViewButton => Boolean(b));

  if (mode === 'settled') {
    return (
      <section className={`ar-dv ar-dv-settled${wide ? ' is-wide' : ''}${className ? ` ${className}` : ''}`}>
        <button
          type="button"
          className="ar-dv-settled-head"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <span className={`ar-dv-mark is-${settledStatus ?? 'done'}`} aria-hidden="true">
            {settledStatus === 'rejected' ? '✕' : settledStatus === 'warn' ? '!' : '✓'}
          </span>
          <span className="ar-dv-settled-title">{title}</span>
          {badge ? <span className="ar-dv-badge">{badge}</span> : null}
          <span className="ar-dv-chev">{expanded ? '收起 ▴' : '展开 ▾'}</span>
        </button>
        {expanded && children ? <div className="ar-dv-settled-body">{children}</div> : null}
      </section>
    );
  }

  return (
    <section className={`ar-dv ar-dv-pending${wide ? ' is-wide' : ''}${className ? ` ${className}` : ''}`}>
      <header className="ar-dv-head">
        {dotTone ? <span className={`ar-dv-dot tone-${dotTone}`} aria-hidden="true" /> : null}
        <div className="ar-dv-head-text">
          <div className="ar-dv-title">{title}</div>
          {detail ? <div className="ar-dv-detail">{detail}</div> : null}
        </div>
        {badge ? <span className="ar-dv-badge">{badge}</span> : null}
      </header>
      {children ? <div className="ar-dv-body">{children}</div> : null}
      {validButtons.length > 0 ? (
        <footer className="ar-dv-foot">
          {validButtons.map((btn, idx) => (
            <button
              key={btn.key ?? idx}
              type="button"
              disabled={btn.disabled}
              className={`ar-btn ar-btn-sm ar-btn-${btn.variant ?? 'secondary'}`}
              onClick={btn.onClick}
            >
              {btn.label}
            </button>
          ))}
        </footer>
      ) : null}
    </section>
  );
}

/**
 * 复刻 DS-Bot DeepViewRow：实时折叠展示单次工具调用轨迹（read_file / patch_file / delegate_work 等）。
 */
export function LabDeepViewRow({ trace }: { trace: LabToolCallTrace }) {
  const [open, setOpen] = useState(trace.status === 'error' || trace.status === 'blocked');
  const hasDetail = Boolean(trace.inputBrief || trace.outputTail);
  return (
    <div className={`ar-dv-row status-${trace.status}`}>
      <button
        type="button"
        className="ar-dv-row-head"
        aria-expanded={open}
        disabled={!hasDetail}
        onClick={() => hasDetail && setOpen((v) => !v)}
      >
        <span className={`ar-dv-row-dot status-${trace.status}`} aria-hidden="true" />
        <code className="ar-dv-row-tool ar-mono">{trace.tool}</code>
        {trace.target ? <span className="ar-dv-row-target ar-mono">{trace.target}</span> : null}
        <span className="ar-dv-row-meta">
          {trace.status === 'running'
            ? '执行中…'
            : trace.durationMs !== undefined
              ? `${trace.durationMs}ms`
              : trace.status}
        </span>
      </button>
      {open && hasDetail ? (
        <div className="ar-dv-row-body">
          {trace.inputBrief ? <div className="ar-dv-row-brief">{trace.inputBrief}</div> : null}
          {trace.outputTail ? <pre className="ar-code-pre ar-mono">{trace.outputTail}</pre> : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * 停滞 / 中断工作恢复卡（基于 LabDeepView 统一骨架）。
 */
export function LabStagnationCard({
  work,
  busy,
  onResume,
  onCancel,
}: {
  work: LabWork;
  busy?: boolean;
  onResume: (workId: string) => void;
  onCancel: (workId: string) => void;
}) {
  const meta = BOT_META[work.botRole] ?? BOT_META.chief;
  return (
    <LabDeepView
      mode="pending"
      dotTone="warn"
      title={`${meta.shortName} 任务已安全暂停 (#${work.workRef})`}
      detail={work.title}
      badge={work.status === 'needs_verification' ? '重启待确认' : `停滞 ${work.stagnationCount} 次`}
      buttons={[
        { key: 'cancel', label: '中止任务', variant: 'secondary', disabled: busy, onClick: () => onCancel(work.workId) },
        { key: 'resume', label: busy ? '恢复中…' : '继续执行', variant: 'primary', disabled: busy, onClick: () => onResume(work.workId) },
      ]}
    >
      <p className="ar-dv-note">{work.pauseReason || '检测到连续无实质进展，已停在安全检查点。'}</p>
    </LabDeepView>
  );
}

/**
 * 完整科研战报卡（承载完整 reportMarkdown 与 [run:id] 账本跳转）。
 */
export function LabReportCard({
  project,
  runs,
  markdown,
  exportingLatex,
  onSelectRun,
  onOpenLedger,
  onExportLatex,
}: {
  project: LabProject;
  runs: LabRun[];
  markdown: string;
  exportingLatex: boolean;
  onSelectRun: (runId: string) => void;
  onOpenLedger: () => void;
  onExportLatex: () => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const fullText = (markdown || project.reportMarkdown || '').trim();
  const lines = fullText ? fullText.split('\n') : [];

  return (
    <LabDeepView
      mode="pending"
      wide
      dotTone="green"
      title="最终科研战报"
      badge={`${runs.length} 次账本记录`}
      buttons={[
        { key: 'toggle', label: expanded ? '收起战报正文' : '展开完整战报', variant: 'secondary', onClick: () => setExpanded((v) => !v) },
        { key: 'ledger', label: '查看账本', variant: 'secondary', onClick: onOpenLedger },
        { key: 'latex', label: exportingLatex ? '导出中…' : '导出到 LaTeX Studio', variant: 'primary', disabled: exportingLatex, onClick: onExportLatex },
      ]}
    >
      {expanded && fullText ? (
        <div className="ar-report-md">
          {lines.map((line, idx) => {
            if (line.startsWith('### ')) return <h4 key={idx}>{line.slice(4)}</h4>;
            if (line.startsWith('## ')) return <h3 key={idx}>{line.slice(3)}</h3>;
            if (line.startsWith('# ')) return <h2 key={idx}>{line.slice(2)}</h2>;
            if (!line.trim()) return <div key={idx} className="ar-report-gap" />;
            const parts = line.split(/(\[run:[a-zA-Z0-9_-]+\])/g);
            return (
              <p key={idx}>
                {parts.map((part, pIdx) => {
                  const m = /^\[run:([a-zA-Z0-9_-]+)\]$/.exec(part);
                  if (!m) return <span key={pIdx}>{part}</span>;
                  return (
                    <button
                      key={pIdx}
                      type="button"
                      className="ar-run-pill ar-mono"
                      onClick={() => onSelectRun(m[1]!)}
                    >
                      {part}
                    </button>
                  );
                })}
              </p>
            );
          })}
        </div>
      ) : null}
    </LabDeepView>
  );
}
