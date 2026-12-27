import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { request } from '../api/client';
import { downloadBlob } from '../lib/download';
import { AppDialog } from './AppDialog';
import { Icon } from './ui/Icon';
import './calendar-weekly-report.css';

export interface CalendarWeeklyReportModalProps {
  open: boolean;
  onClose: () => void;
  onLaunchSlides?: (payload: {
    title: string;
    markdown: string;
    slidesOutline: unknown;
    paperKeys: string[];
  }) => void;
  onOpenMailDraft?: (draft: { subject: string; body: string }) => void;
}

interface WeeklyReportPaper {
  key: string;
  documentId?: string;
  title: string;
  translatedTitle?: string;
  venue?: string;
  year?: number | null;
  seconds: number;
  durationSec?: number;
  activeDays?: number;
  hasDeepReading?: boolean;
  deepReadingStatus?: string;
  annotationCount?: number;
  updatedAt?: string;
}

interface WeeklyReportAnnotation {
  id?: string;
  documentKey: string;
  title: string;
  page: number;
  quote: string;
  note: string;
  color?: string;
  createdAt?: string;
}

interface WeeklyReportExperiment {
  id: string;
  groupId?: string;
  groupName?: string;
  branch: string;
  roleTag?: string;
  role?: string;
  command: string;
  success: boolean;
  runtimeSec: number;
  frozenIntact?: boolean;
  metrics?: Record<string, number>;
  metricsDelta?: Record<string, number>;
  deltaSummary?: string;
  baselineBranch?: string | null;
  createdAt?: string;
}

interface WeeklyReportResponse {
  ok?: boolean;
  title: string;
  range?: {
    from: string;
    to: string;
    days: number;
  };
  stats: {
    totalSeconds?: number;
    paperCount?: number;
    annotationCount?: number;
    experimentRunCount?: number;
    papers?: number;
    annotations?: number;
    experiments?: number;
    completedTodos?: number;
    activeTodos?: number;
  };
  markdown: string;
  papers?: WeeklyReportPaper[];
  annotations?: WeeklyReportAnnotation[];
  experiments?: WeeklyReportExperiment[];
  nextPlan?: string[];
  slidesOutline?: unknown;
  slides?: unknown;
  mailDraft?: {
    subject: string;
    body: string;
  };
  aiEnhanced?: boolean;
  generatedAt?: string;
}

type RangePreset = 7 | 14 | 30 | 'custom';
type ContentTab = 'preview' | 'edit' | 'structured';

const PRESET_OPTIONS: ReadonlyArray<{ value: 7 | 14 | 30; label: string }> = [
  { value: 7, label: '本周 (7天)' },
  { value: 14, label: '双周 (14天)' },
  { value: 30, label: '本月 (30天)' },
];

function formatDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function shiftDateKey(daysDelta: number): string {
  const d = new Date();
  d.setDate(d.getDate() + daysDelta);
  return formatDateKey(d);
}

function formatDuration(sec?: number): string {
  const s = Math.max(0, Math.round(sec ?? 0));
  if (s === 0) return '0 分钟';
  if (s < 60) return `${s} 秒`;
  const totalMin = Math.floor(s / 60);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return `${m} 分钟`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

function formatDeltaNumber(value: number): string {
  const abs = Math.abs(value);
  const fixed = abs >= 10 ? value.toFixed(2) : abs >= 1 ? value.toFixed(3) : value.toFixed(4);
  const trimmed = fixed.replace(/\.?0+$/, '');
  return value >= 0 ? `+${trimmed}` : trimmed;
}

/** 轻量安全 Markdown 行内渲染（无 dangerouslySetInnerHTML） */
function renderInlineMarkdown(text: string): ReactNode[] {
  const tokens: ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(text.slice(lastIndex, match.index));
    }
    const raw = match[0];
    if (raw.startsWith('**') && raw.endsWith('**')) {
      tokens.push(<strong key={`b-${keyIdx++}`}>{raw.slice(2, -2)}</strong>);
    } else if (raw.startsWith('`') && raw.endsWith('`')) {
      tokens.push(<code key={`c-${keyIdx++}`}>{raw.slice(1, -1)}</code>);
    } else if (raw.startsWith('*') && raw.endsWith('*')) {
      tokens.push(<em key={`i-${keyIdx++}`}>{raw.slice(1, -1)}</em>);
    } else {
      tokens.push(raw);
    }
    lastIndex = match.index + raw.length;
  }
  if (lastIndex < text.length) {
    tokens.push(text.slice(lastIndex));
  }
  return tokens;
}

function MarkdownPreview({ source }: { source: string }) {
  const blocks = useMemo(() => {
    const lines = source.replace(/\r\n/g, '\n').split('\n');
    const nodes: ReactNode[] = [];
    let i = 0;
    let blockKey = 0;

    while (i < lines.length) {
      const line = lines[i] ?? '';
      const trimmed = line.trim();

      if (!trimmed) {
        i += 1;
        continue;
      }

      if (/^---+$/.test(trimmed)) {
        nodes.push(<hr key={`hr-${blockKey++}`} />);
        i += 1;
        continue;
      }

      const heading = /^(#{1,4})\s+(.*)$/.exec(trimmed);
      if (heading && heading[1] && heading[2] !== undefined) {
        const level = heading[1].length;
        const content = renderInlineMarkdown(heading[2]);
        if (level === 1) nodes.push(<h1 key={`h-${blockKey++}`}>{content}</h1>);
        else if (level === 2) nodes.push(<h2 key={`h-${blockKey++}`}>{content}</h2>);
        else if (level === 3) nodes.push(<h3 key={`h-${blockKey++}`}>{content}</h3>);
        else nodes.push(<h4 key={`h-${blockKey++}`}>{content}</h4>);
        i += 1;
        continue;
      }

      if (trimmed.startsWith('>')) {
        const quoteLines: string[] = [];
        while (i < lines.length && (lines[i] ?? '').trim().startsWith('>')) {
          quoteLines.push((lines[i] ?? '').trim().replace(/^>\s?/, ''));
          i += 1;
        }
        nodes.push(
          <blockquote key={`q-${blockKey++}`}>
            {quoteLines.map((ql, idx) => (
              <Fragment key={idx}>
                {idx > 0 && <br />}
                {renderInlineMarkdown(ql)}
              </Fragment>
            ))}
          </blockquote>,
        );
        continue;
      }

      if (/^[-*+]\s+/.test(trimmed)) {
        const items: Array<{ checked: boolean | null; text: string }> = [];
        while (i < lines.length && /^[-*+]\s+/.test((lines[i] ?? '').trim())) {
          const rawItem = (lines[i] ?? '').trim().replace(/^[-*+]\s+/, '');
          const cb = /^\[( |x|X)\]\s+(.*)$/.exec(rawItem);
          if (cb && cb[1] !== undefined && cb[2] !== undefined) {
            items.push({ checked: cb[1].toLowerCase() === 'x', text: cb[2] });
          } else {
            items.push({ checked: null, text: rawItem });
          }
          i += 1;
        }
        nodes.push(
          <ul key={`ul-${blockKey++}`}>
            {items.map((item, idx) => (
              <li key={idx} className={item.checked !== null ? 'cwr-md-task' : undefined}>
                {item.checked !== null && (
                  <span className={`cwr-md-check${item.checked ? ' is-done' : ''}`} aria-hidden="true">
                    {item.checked ? '✓' : ''}
                  </span>
                )}
                <span>{renderInlineMarkdown(item.text)}</span>
              </li>
            ))}
          </ul>,
        );
        continue;
      }

      if (/^\d+\.\s+/.test(trimmed)) {
        const items: string[] = [];
        while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? '').trim())) {
          items.push((lines[i] ?? '').trim().replace(/^\d+\.\s+/, ''));
          i += 1;
        }
        nodes.push(
          <ol key={`ol-${blockKey++}`}>
            {items.map((item, idx) => (
              <li key={idx}>{renderInlineMarkdown(item)}</li>
            ))}
          </ol>,
        );
        continue;
      }

      const paraLines: string[] = [trimmed];
      i += 1;
      while (
        i < lines.length &&
        (lines[i] ?? '').trim() !== '' &&
        !/^(#{1,4}\s+|>\s?|[-*+]\s+|\d+\.\s+|---+$)/.test((lines[i] ?? '').trim())
      ) {
        paraLines.push((lines[i] ?? '').trim());
        i += 1;
      }
      nodes.push(<p key={`p-${blockKey++}`}>{renderInlineMarkdown(paraLines.join(' '))}</p>);
    }

    return nodes;
  }, [source]);

  return <div className="cwr-md-preview">{blocks}</div>;
}

export function CalendarWeeklyReportModal({
  open,
  onClose,
  onLaunchSlides,
  onOpenMailDraft,
}: CalendarWeeklyReportModalProps) {
  const [preset, setPreset] = useState<RangePreset>(7);
  const [fromDate, setFromDate] = useState<string>(() => shiftDateKey(-6));
  const [toDate, setToDate] = useState<string>(() => shiftDateKey(0));
  const [includeAnnotations, setIncludeAnnotations] = useState<boolean>(true);
  const [includeExperiments, setIncludeExperiments] = useState<boolean>(true);
  const [useAi, setUseAi] = useState<boolean>(true);
  const [activeTab, setActiveTab] = useState<ContentTab>('preview');

  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<WeeklyReportResponse | null>(null);
  const [markdownDraft, setMarkdownDraft] = useState<string>('');
  const [copied, setCopied] = useState<boolean>(false);
  const [notice, setNotice] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const noticeTimerRef = useRef<number | null>(null);

  const flashNotice = useCallback((text: string) => {
    setNotice(text);
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(() => {
      setNotice(null);
      noticeTimerRef.current = null;
    }, 2400);
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  const fetchReport = useCallback(
    async (opts: {
      preset: RangePreset;
      fromDate: string;
      toDate: string;
      includeAnnotations: boolean;
      includeExperiments: boolean;
      useAi: boolean;
    }) => {
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;

      setLoading(true);
      setError(null);
      try {
        const body: Record<string, unknown> = {
          fromDate: opts.fromDate,
          toDate: opts.toDate,
          includeAnnotations: opts.includeAnnotations,
          includeExperiments: opts.includeExperiments,
          useAi: opts.useAi,
        };
        if (opts.preset !== 'custom') {
          body.days = opts.preset;
        }
        const data = await request<WeeklyReportResponse>('/v1/workbench/weekly-report', {
          method: 'POST',
          body,
          signal: ctrl.signal,
        });
        if (ctrl.signal.aborted) return;
        setReport(data);
        setMarkdownDraft(data.markdown ?? '');
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : '周报生成失败');
      } finally {
        if (!ctrl.signal.aborted) {
          setLoading(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (!open) return;
    void fetchReport({
      preset,
      fromDate,
      toDate,
      includeAnnotations,
      includeExperiments,
      useAi,
    });
  }, [open, preset, fromDate, toDate, includeAnnotations, includeExperiments, useAi, fetchReport]);

  const handleSelectPreset = (days: 7 | 14 | 30) => {
    setPreset(days);
    setFromDate(shiftDateKey(-(days - 1)));
    setToDate(shiftDateKey(0));
  };

  const handleFromDateChange = (next: string) => {
    setPreset('custom');
    setFromDate(next);
  };

  const handleToDateChange = (next: string) => {
    setPreset('custom');
    setToDate(next);
  };

  const stats = useMemo(() => {
    const s = report?.stats;
    return {
      totalSeconds: s?.totalSeconds ?? 0,
      paperCount: s?.paperCount ?? s?.papers ?? report?.papers?.length ?? 0,
      annotationCount: s?.annotationCount ?? s?.annotations ?? report?.annotations?.length ?? 0,
      experimentRunCount: s?.experimentRunCount ?? s?.experiments ?? report?.experiments?.length ?? 0,
    };
  }, [report]);

  const rangeLabel = useMemo(() => {
    const from = report?.range?.from || fromDate;
    const to = report?.range?.to || toDate;
    return `${from} ~ ${to}`;
  }, [report, fromDate, toDate]);

  const handleCopyMarkdown = async () => {
    const content = markdownDraft.trim();
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      flashNotice('已复制 Markdown');
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      flashNotice('复制失败，请手动全选复制');
    }
  };

  const handleExportMarkdown = () => {
    const content = markdownDraft.trim();
    if (!content) return;
    const from = report?.range?.from || fromDate;
    const to = report?.range?.to || toDate;
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
    downloadBlob(blob, `research-report-${from}_${to}.md`);
    flashNotice('已导出 .md 文件');
  };

  const handleLaunchSlides = () => {
    if (!report || !onLaunchSlides) return;
    const paperKeys = (report.papers ?? [])
      .map((p) => p.key)
      .filter((k): k is string => Boolean(k && k.trim()));
    onLaunchSlides({
      title: report.title || `科研周报（${rangeLabel}）`,
      markdown: markdownDraft,
      slidesOutline: report.slidesOutline ?? report.slides ?? [],
      paperKeys,
    });
  };

  const handleOpenMailDraft = () => {
    if (!report || !onOpenMailDraft) return;
    const fallbackSubject = `【科研进展汇报】${rangeLabel}`;
    const subject = report.mailDraft?.subject?.trim() || fallbackSubject;
    const body =
      report.mailDraft?.body?.trim() ||
      `老师您好：\n\n以下是 ${rangeLabel} 期间的科研进展汇报：\n\n${markdownDraft}\n\n请老师指正，谢谢！`;
    onOpenMailDraft({ subject, body });
  };

  const papers = report?.papers ?? [];
  const annotations = report?.annotations ?? [];
  const experiments = report?.experiments ?? [];
  const nextPlan = report?.nextPlan ?? [];

  return (
    <AppDialog
      open={open}
      onClose={onClose}
      closeOnBackdrop
      className="cwr-dialog"
      aria-labelledby="cwr-modal-title"
      aria-busy={loading}
    >
      <div className="cwr-shell">
        <header className="cwr-header">
          <div className="cwr-header-title-group">
            <h2 id="cwr-modal-title" className="cwr-title">
              科研周报
            </h2>
            <span className="cwr-range-badge">{rangeLabel}</span>
            {report && (
              <span className={`cwr-mode-pill${report.aiEnhanced ? ' is-ai' : ''}`}>
                {report.aiEnhanced ? 'AI 润色' : '快速汇总'}
              </span>
            )}
          </div>
          <div className="cwr-header-actions">
            <button
              type="button"
              className="cwr-icon-btn"
              onClick={() =>
                void fetchReport({
                  preset,
                  fromDate,
                  toDate,
                  includeAnnotations,
                  includeExperiments,
                  useAi,
                })
              }
              disabled={loading}
              title="重新生成"
              aria-label="重新生成"
            >
              <Icon name="sync" size={15} className={loading ? 'cwr-spin' : undefined} />
            </button>
            <button
              type="button"
              className="cwr-icon-btn"
              onClick={onClose}
              title="关闭"
              aria-label="关闭"
            >
              <Icon name="x" size={16} />
            </button>
          </div>
        </header>

        <section className="cwr-controls" aria-label="统计范围与选项">
          <div className="cwr-control-row">
            <div className="cwr-segmented" role="group" aria-label="周期快捷切换">
              {PRESET_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`cwr-seg-btn${preset === opt.value ? ' is-active' : ''}`}
                  onClick={() => handleSelectPreset(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div className="cwr-date-inputs">
              <input
                type="date"
                className="cwr-date-input"
                value={fromDate}
                max={toDate}
                onChange={(e) => e.target.value && handleFromDateChange(e.target.value)}
                aria-label="起始日期"
              />
              <span className="cwr-date-sep" aria-hidden="true">
                —
              </span>
              <input
                type="date"
                className="cwr-date-input"
                value={toDate}
                min={fromDate}
                onChange={(e) => e.target.value && handleToDateChange(e.target.value)}
                aria-label="截止日期"
              />
            </div>
          </div>

          <div className="cwr-control-row cwr-control-row-secondary">
            <div className="cwr-checks">
              <label className="cwr-check-label">
                <input
                  type="checkbox"
                  checked={includeAnnotations}
                  onChange={(e) => setIncludeAnnotations(e.target.checked)}
                />
                <span>含精读批注</span>
              </label>
              <label className="cwr-check-label">
                <input
                  type="checkbox"
                  checked={includeExperiments}
                  onChange={(e) => setIncludeExperiments(e.target.checked)}
                />
                <span>含 Lab 实验指标 Δ</span>
              </label>
              <label className="cwr-check-label">
                <input
                  type="checkbox"
                  checked={useAi}
                  onChange={(e) => setUseAi(e.target.checked)}
                />
                <span>AI 润色</span>
              </label>
            </div>

            <div className="cwr-view-tabs" role="tablist" aria-label="周报视图">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'preview'}
                className={`cwr-tab-btn${activeTab === 'preview' ? ' is-active' : ''}`}
                onClick={() => setActiveTab('preview')}
              >
                预览
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'edit'}
                className={`cwr-tab-btn${activeTab === 'edit' ? ' is-active' : ''}`}
                onClick={() => setActiveTab('edit')}
              >
                编辑
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'structured'}
                className={`cwr-tab-btn${activeTab === 'structured' ? ' is-active' : ''}`}
                onClick={() => setActiveTab('structured')}
              >
                明细
              </button>
            </div>
          </div>
        </section>

        <section className="cwr-summary-strip" aria-label="周期统计">
          <div className="cwr-stat-chip">
            <span className="cwr-stat-label">总阅读时长</span>
            <span className="cwr-stat-value">{formatDuration(stats.totalSeconds)}</span>
          </div>
          <div className="cwr-stat-chip">
            <span className="cwr-stat-label">论文数</span>
            <span className="cwr-stat-value">{stats.paperCount} 篇</span>
          </div>
          <div className="cwr-stat-chip">
            <span className="cwr-stat-label">批注数</span>
            <span className="cwr-stat-value">{stats.annotationCount} 条</span>
          </div>
          <div className="cwr-stat-chip">
            <span className="cwr-stat-label">实验轮次</span>
            <span className="cwr-stat-value">{stats.experimentRunCount} 轮</span>
          </div>
        </section>

        {error && (
          <div className="cwr-error-banner" role="alert">
            <Icon name="alert" size={14} />
            <span>{error}</span>
          </div>
        )}

        <main className="cwr-body">
          {loading && !report ? (
            <div className="cwr-loading-state">
              <Icon name="loader" size={18} className="cwr-spin" />
              <span>正在汇总阅读日历与实验数据…</span>
            </div>
          ) : activeTab === 'preview' ? (
            <div className={`cwr-preview-pane${loading ? ' is-refreshing' : ''}`}>
              <MarkdownPreview source={markdownDraft} />
            </div>
          ) : activeTab === 'edit' ? (
            <textarea
              className="cwr-editor"
              value={markdownDraft}
              onChange={(e) => setMarkdownDraft(e.target.value)}
              spellCheck={false}
              aria-label="编辑周报 Markdown"
            />
          ) : (
            <div className={`cwr-structured${loading ? ' is-refreshing' : ''}`}>
              <div className="cwr-struct-section">
                <div className="cwr-struct-head">
                  <Icon name="book" size={14} />
                  <span>阅读文献</span>
                  <span className="cwr-struct-count">{papers.length}</span>
                </div>
                {papers.length === 0 ? (
                  <p className="cwr-empty-hint">该时间段暂无阅读记录</p>
                ) : (
                  <div className="cwr-struct-list">
                    {papers.map((p) => (
                      <div key={p.key} className="cwr-paper-row">
                        <div className="cwr-paper-main">
                          <span className="cwr-paper-title">{p.title}</span>
                          {p.translatedTitle && (
                            <span className="cwr-paper-sub">{p.translatedTitle}</span>
                          )}
                        </div>
                        <div className="cwr-paper-meta">
                          {p.venue && <span className="cwr-tag">{p.venue}</span>}
                          {p.hasDeepReading && <span className="cwr-tag is-deep">已精读</span>}
                          <span className="cwr-tag is-num">
                            {formatDuration(p.seconds ?? p.durationSec)}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {includeAnnotations && (
                <div className="cwr-struct-section">
                  <div className="cwr-struct-head">
                    <Icon name="pen" size={14} />
                    <span>精读批注</span>
                    <span className="cwr-struct-count">{annotations.length}</span>
                  </div>
                  {annotations.length === 0 ? (
                    <p className="cwr-empty-hint">该时间段暂无批注记录</p>
                  ) : (
                    <div className="cwr-struct-list">
                      {annotations.slice(0, 12).map((a, idx) => (
                        <div key={a.id ?? `${a.documentKey}-${idx}`} className="cwr-ann-row">
                          <div className="cwr-ann-meta">
                            <span className="cwr-ann-doc">{a.title}</span>
                            <span className="cwr-tag is-num">p.{a.page}</span>
                          </div>
                          {a.note && <p className="cwr-ann-note">{a.note}</p>}
                          {a.quote && <p className="cwr-ann-quote">「{a.quote}」</p>}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {includeExperiments && (
                <div className="cwr-struct-section">
                  <div className="cwr-struct-head">
                    <Icon name="flask" size={14} />
                    <span>Lab 实验指标 Δ</span>
                    <span className="cwr-struct-count">{experiments.length}</span>
                  </div>
                  {experiments.length === 0 ? (
                    <p className="cwr-empty-hint">该时间段暂无 Lab 实验运行记录</p>
                  ) : (
                    <div className="cwr-struct-list">
                      {experiments.map((exp) => {
                        const deltaEntries = Object.entries(exp.metricsDelta ?? {});
                        return (
                          <div key={exp.id} className="cwr-exp-row">
                            <div className="cwr-exp-top">
                              <span
                                className={`cwr-status-dot${exp.success ? ' is-pass' : ' is-fail'}`}
                              >
                                {exp.success ? 'PASS' : 'FAIL'}
                              </span>
                              <code className="cwr-exp-branch">{exp.branch}</code>
                              <span className="cwr-tag">{exp.roleTag || exp.role || 'proposed'}</span>
                              <span className="cwr-tag is-num">{exp.runtimeSec.toFixed(1)}s</span>
                              {exp.frozenIntact === false && (
                                <span className="cwr-tag is-warn">Frozen 变更</span>
                              )}
                            </div>
                            {deltaEntries.length > 0 && (
                              <div className="cwr-delta-list">
                                {deltaEntries.map(([metric, delta]) => (
                                  <span
                                    key={metric}
                                    className={`cwr-delta-pill${delta > 0 ? ' is-pos' : delta < 0 ? ' is-neg' : ''}`}
                                  >
                                    {metric} {formatDeltaNumber(delta)}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {nextPlan.length > 0 && (
                <div className="cwr-struct-section">
                  <div className="cwr-struct-head">
                    <Icon name="target" size={14} />
                    <span>下周计划</span>
                    <span className="cwr-struct-count">{nextPlan.length}</span>
                  </div>
                  <ul className="cwr-plan-list">
                    {nextPlan.map((item, idx) => (
                      <li key={idx}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </main>

        <footer className="cwr-footer">
          <div className="cwr-footer-status" aria-live="polite">
            {notice && <span className="cwr-notice">{notice}</span>}
          </div>
          <div className="cwr-footer-actions">
            <button
              type="button"
              className="cwr-btn"
              onClick={() => void handleCopyMarkdown()}
              disabled={!markdownDraft.trim()}
            >
              <Icon name={copied ? 'check' : 'copy'} size={14} />
              <span>{copied ? '已复制' : '复制 Markdown'}</span>
            </button>
            <button
              type="button"
              className="cwr-btn"
              onClick={handleExportMarkdown}
              disabled={!markdownDraft.trim()}
            >
              <Icon name="export" size={14} />
              <span>导出 .md</span>
            </button>
            {onLaunchSlides && (
              <button
                type="button"
                className="cwr-btn cwr-btn-accent"
                onClick={handleLaunchSlides}
                disabled={!report || loading}
              >
                <Icon name="slides" size={14} />
                <span>生成组会 Slides</span>
              </button>
            )}
            {onOpenMailDraft && (
              <button
                type="button"
                className="cwr-btn cwr-btn-primary"
                onClick={handleOpenMailDraft}
                disabled={!report || loading}
              >
                <Icon name="mail" size={14} />
                <span>草拟导师邮件</span>
              </button>
            )}
          </div>
        </footer>
      </div>
    </AppDialog>
  );
}
