import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api/client';
import { Icon } from '../ui/Icon';

export interface CitationAuditItem {
  citeKey: string;
  status:
    | 'verified_local'
    | 'verified_remote'
    | 'missing_bib'
    | 'suspected_hallucination'
    | 'author_year_mismatch'
    | 'unverified';
  occurrences: Array<{ file: string; line: number }>;
  bib?: {
    file: string;
    line: number;
    entryType: string;
    title: string;
    author: string;
    year: number | null;
    doi: string;
    venue: string;
  };
  issues: string[];
  canonical?: {
    source: string;
    docKey?: string | null;
    title: string;
    authors: string[];
    year: number | null;
    venue: string;
    doi: string;
  } | null;
  suggestedLocal?: {
    docKey: string;
    title: string;
    authors: string[];
    year: number | null;
    venue: string;
    doi: string;
  } | null;
}

export interface CitationAuditReport {
  summary: {
    totalCited: number;
    verified: number;
    missingBib: number;
    suspectedHallucination: number;
    mismatch: number;
    unverified: number;
    unusedBib: number;
  };
  bibFiles: string[];
  items: CitationAuditItem[];
  unusedBib: Array<{ citeKey: string; file: string; line: number; title: string; year: number | null }>;
  checkedAt: string;
}

const STATUS_META: Record<
  CitationAuditItem['status'],
  { label: string; color: string; bg: string }
> = {
  verified_local: { label: '已核验 · 本机书库', color: '#15803d', bg: 'rgba(34,197,94,0.12)' },
  verified_remote: { label: '已核验 · CrossRef/OpenAlex', color: '#0369a1', bg: 'rgba(14,165,233,0.12)' },
  missing_bib: { label: '未定义引用', color: '#b91c1c', bg: 'rgba(239,68,68,0.12)' },
  suspected_hallucination: { label: '疑似幻觉文献', color: '#b91c1c', bg: 'rgba(239,68,68,0.14)' },
  author_year_mismatch: { label: '作者/年份错配', color: '#b45309', bg: 'rgba(245,158,11,0.14)' },
  unverified: { label: '未核验', color: '#52525b', bg: 'rgba(113,113,122,0.12)' },
};

export function LatexCitationGuardDialog({
  open,
  projectId,
  onClose,
  onOpenFileAtLine,
  onBibUpdated,
}: {
  open: boolean;
  projectId: string;
  onClose: () => void;
  onOpenFileAtLine: (file: string, line?: number) => void;
  onBibUpdated: () => void;
}) {
  const [report, setReport] = useState<CitationAuditReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [checkRemote, setCheckRemote] = useState(true);
  const [filter, setFilter] = useState<'all' | 'problems' | 'verified' | 'unused'>('all');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyKey, setBusyKey] = useState('');
  const [manualQuery, setManualQuery] = useState<Record<string, string>>({});

  const runAudit = useCallback(
    async (remote = checkRemote) => {
      setLoading(true);
      setError('');
      setNotice('');
      try {
        const res = await api.latexCitationsAudit(projectId, { checkRemote: remote });
        setReport(res);
      } catch (e) {
        setError(e instanceof Error ? e.message : '引用体检失败');
      } finally {
        setLoading(false);
      }
    },
    [projectId, checkRemote],
  );

  useEffect(() => {
    if (open) {
      void runAudit(checkRemote);
    }
  }, [open, projectId]);

  if (!open) return null;

  const handleAutofill = async (payload: {
    citeKey: string;
    docKey?: string;
    doi?: string;
    title?: string;
    replaceExisting?: boolean;
  }) => {
    setBusyKey(payload.citeKey);
    setError('');
    setNotice('');
    try {
      const res = await api.latexCitationsAutofill(projectId, payload);
      setNotice(`已写入 ${res.bibFile}：\\cite{${res.citeKey}}`);
      onBibUpdated();
      await runAudit(checkRemote);
    } catch (e) {
      setError(e instanceof Error ? e.message : '自动补全 BibTeX 失败');
    } finally {
      setBusyKey('');
    }
  };

  const filteredItems = (report?.items ?? []).filter((it) => {
    if (filter === 'problems') {
      return (
        it.status === 'missing_bib' ||
        it.status === 'suspected_hallucination' ||
        it.status === 'author_year_mismatch'
      );
    }
    if (filter === 'verified') {
      return it.status === 'verified_local' || it.status === 'verified_remote';
    }
    return true;
  });

  const s = report?.summary;

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1200,
        background: 'rgba(15, 23, 42, 0.45)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
      }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-label="LaTeX 引用防幻觉体检"
        style={{
          width: 'min(860px, 94vw)',
          maxHeight: '86vh',
          background: 'var(--bg-elevated, #ffffff)',
          color: 'var(--text-primary, #0f172a)',
          border: '1px solid var(--border-subtle, #e2e8f0)',
          borderRadius: 14,
          boxShadow: '0 24px 64px rgba(15, 23, 42, 0.22)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '14px 18px',
            borderBottom: '1px solid var(--border-subtle, #e2e8f0)',
            gap: 12,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Icon name="check" size={16} />
            <strong style={{ fontSize: 15 }}>引用防幻觉核验与 BibTeX 自动补全</strong>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12.5, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={checkRemote}
                onChange={(e) => setCheckRemote(e.target.checked)}
              />
              <span>联查 CrossRef / OpenAlex</span>
            </label>
            <button
              type="button"
              className="latex-more-btn"
              disabled={loading}
              onClick={() => void runAudit(checkRemote)}
            >
              {loading ? '核验中…' : '重新体检'}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭"
              style={{
                border: 0,
                background: 'transparent',
                fontSize: 18,
                cursor: 'pointer',
                color: 'inherit',
                padding: '2px 6px',
              }}
            >
              ×
            </button>
          </div>
        </div>

        {s && (
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: 8,
              padding: '10px 18px',
              borderBottom: '1px solid var(--border-subtle, #e2e8f0)',
              background: 'var(--bg-subtle, rgba(148,163,184,0.06))',
            }}
          >
            <button
              type="button"
              className={`latex-more-btn${filter === 'all' ? ' active' : ''}`}
              onClick={() => setFilter('all')}
            >
              全部引用 ({s.totalCited})
            </button>
            <button
              type="button"
              className={`latex-more-btn${filter === 'problems' ? ' active' : ''}`}
              onClick={() => setFilter('problems')}
              style={{ color: s.missingBib + s.suspectedHallucination + s.mismatch > 0 ? '#b91c1c' : undefined }}
            >
              异常项 ({s.missingBib + s.suspectedHallucination + s.mismatch})
            </button>
            <button
              type="button"
              className={`latex-more-btn${filter === 'verified' ? ' active' : ''}`}
              onClick={() => setFilter('verified')}
            >
              已核验 ({s.verified})
            </button>
            <button
              type="button"
              className={`latex-more-btn${filter === 'unused' ? ' active' : ''}`}
              onClick={() => setFilter('unused')}
            >
              未引用 .bib ({s.unusedBib})
            </button>
            <span style={{ marginLeft: 'auto', fontSize: 12, opacity: 0.68 }}>
              未定义 {s.missingBib} · 疑似幻觉 {s.suspectedHallucination} · 错配 {s.mismatch}
            </span>
          </div>
        )}

        {error && (
          <div style={{ padding: '8px 18px', color: '#b91c1c', fontSize: 12.5, background: 'rgba(239,68,68,0.08)' }}>
            {error}
          </div>
        )}
        {notice && (
          <div style={{ padding: '8px 18px', color: '#15803d', fontSize: 12.5, background: 'rgba(34,197,94,0.08)' }}>
            {notice}
          </div>
        )}

        <div style={{ flex: 1, overflowY: 'auto', padding: '12px 18px', display: 'flex', flexDirection: 'column', gap: 10 }}>
          {loading && !report ? (
            <div style={{ padding: 28, textAlign: 'center', opacity: 0.7, fontSize: 13 }}>
              正在扫描工程 .tex / .bib 并核验本地书库与 CrossRef / OpenAlex…
            </div>
          ) : filter === 'unused' ? (
            (report?.unusedBib ?? []).length === 0 ? (
              <div style={{ padding: 24, textAlign: 'center', opacity: 0.68, fontSize: 13 }}>
                没有未被引用的 .bib 条目。
              </div>
            ) : (
              (report?.unusedBib ?? []).map((u) => (
                <div
                  key={`${u.file}:${u.citeKey}`}
                  style={{
                    padding: '10px 12px',
                    borderRadius: 10,
                    border: '1px solid var(--border-subtle, #e2e8f0)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <code style={{ fontWeight: 600 }}>{u.citeKey}</code>{' '}
                    <span style={{ fontSize: 12, opacity: 0.7 }}>
                      {u.year ? `(${u.year}) ` : ''}
                      {u.title || '无标题'}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="latex-more-btn"
                    onClick={() => {
                      onOpenFileAtLine(u.file, u.line);
                      onClose();
                    }}
                  >
                    {u.file}:{u.line}
                  </button>
                </div>
              ))
            )
          ) : filteredItems.length === 0 ? (
            <div style={{ padding: 24, textAlign: 'center', opacity: 0.68, fontSize: 13 }}>
              {report?.summary.totalCited === 0 ? '工程正文中暂未发现 \\cite 引用。' : '当前筛选下无条目。'}
            </div>
          ) : (
            filteredItems.map((item) => {
              const badge = STATUS_META[item.status] ?? STATUS_META.unverified;
              const isBusy = busyKey === item.citeKey;
              const firstOcc = item.occurrences[0];
              const qVal = manualQuery[item.citeKey] ?? '';
              return (
                <div
                  key={item.citeKey}
                  style={{
                    padding: '12px 14px',
                    borderRadius: 10,
                    border: '1px solid var(--border-subtle, #e2e8f0)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <code style={{ fontWeight: 650, fontSize: 13 }}>{item.citeKey}</code>
                    <span
                      style={{
                        fontSize: 11.5,
                        fontWeight: 600,
                        padding: '2px 8px',
                        borderRadius: 999,
                        color: badge.color,
                        background: badge.bg,
                      }}
                    >
                      {badge.label}
                    </span>
                    {firstOcc && (
                      <button
                        type="button"
                        className="latex-more-btn"
                        style={{ marginLeft: 'auto', fontSize: 11.5 }}
                        onClick={() => {
                          onOpenFileAtLine(firstOcc.file, firstOcc.line);
                          onClose();
                        }}
                      >
                        定位 {firstOcc.file}:{firstOcc.line}
                        {item.occurrences.length > 1 ? ` (+${item.occurrences.length - 1})` : ''}
                      </button>
                    )}
                  </div>

                  {item.bib && (
                    <div style={{ fontSize: 12.5, opacity: 0.85 }}>
                      <strong>{item.bib.title || '（无标题）'}</strong>
                      {item.bib.author ? ` · ${item.bib.author}` : ''}
                      {item.bib.year ? ` (${item.bib.year})` : ''}
                    </div>
                  )}

                  {item.issues.map((iss, idx) => (
                    <div key={idx} style={{ fontSize: 12, color: badge.color }}>
                      • {iss}
                    </div>
                  ))}

                  {item.canonical && item.status === 'author_year_mismatch' && (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        padding: '7px 10px',
                        borderRadius: 8,
                        background: 'rgba(245,158,11,0.08)',
                        fontSize: 12,
                      }}
                    >
                      <span>
                        权威元数据（{item.canonical.source}）：{item.canonical.title} ·{' '}
                        {item.canonical.authors.slice(0, 3).join(', ')} ({item.canonical.year ?? '?'})
                      </span>
                      <button
                        type="button"
                        className="latex-more-btn"
                        disabled={isBusy}
                        onClick={() =>
                          void handleAutofill({
                            citeKey: item.citeKey,
                            docKey: item.canonical?.docKey || undefined,
                            doi: item.canonical?.doi || undefined,
                            title: item.canonical?.title || undefined,
                            replaceExisting: true,
                          })
                        }
                      >
                        {isBusy ? '修正中…' : '一键修正 .bib'}
                      </button>
                    </div>
                  )}

                  {item.status === 'missing_bib' && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginTop: 2 }}>
                      {item.suggestedLocal && (
                        <button
                          type="button"
                          className="latex-more-btn"
                          disabled={isBusy}
                          onClick={() =>
                            void handleAutofill({
                              citeKey: item.citeKey,
                              docKey: item.suggestedLocal!.docKey,
                            })
                          }
                        >
                          {isBusy
                            ? '补全中…'
                            : `从书库补全：${item.suggestedLocal.title.slice(0, 32)}`}
                        </button>
                      )}
                      <input
                        type="text"
                        placeholder="输入 DOI 或论文标题自动补全 BibTeX…"
                        value={qVal}
                        onChange={(e) =>
                          setManualQuery((prev) => ({ ...prev, [item.citeKey]: e.target.value }))
                        }
                        style={{
                          flex: 1,
                          minWidth: 200,
                          height: 30,
                          padding: '0 10px',
                          borderRadius: 7,
                          border: '1px solid var(--border-subtle, #cbd5e1)',
                          background: 'transparent',
                          color: 'inherit',
                          fontSize: 12,
                        }}
                      />
                      <button
                        type="button"
                        className="latex-more-btn"
                        disabled={isBusy || !qVal.trim()}
                        onClick={() => {
                          const v = qVal.trim();
                          const isDoi = v.startsWith('10.') || v.toLowerCase().includes('doi.org/');
                          void handleAutofill({
                            citeKey: item.citeKey,
                            doi: isDoi ? v : undefined,
                            title: isDoi ? undefined : v,
                          });
                        }}
                      >
                        {isBusy ? '拉取中…' : 'CrossRef 补全'}
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
