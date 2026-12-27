import { useCallback, useEffect, useMemo, useState } from 'react';
import type { DSGroup } from '@cbct/shared';
import { api, request } from '../../api/client';
import { Icon } from '../ui/Icon';
import { IconButton } from '../ui/Primitives';
import './latex-rebuttal-workbench.css';

export type RebuttalCategory = 'clarification' | 'citation' | 'experiment' | 'writing';
export type RebuttalSeverity = 'major' | 'minor';
export type RebuttalStatus = 'todo' | 'in_progress' | 'experiment_dispatched' | 'done';

export interface RebuttalConcern {
  id: string;
  reviewer: string;
  number: string;
  title: string;
  originalComment: string;
  category: RebuttalCategory;
  severity: RebuttalSeverity;
  status: RebuttalStatus;
  responseDraft: string;
  texRevisionBlock: string;
  targetFile: string;
  linkedLabGroupId: string;
  linkedLabTaskNote: string;
}

export interface RebuttalWorkspace {
  projectId: string;
  venue: string;
  rawReviewText: string;
  updatedAt: string;
  concerns: RebuttalConcern[];
}

interface DispatchLabResponse {
  ok: boolean;
  concern: RebuttalConcern;
  groupId: string;
  groupName: string;
  targetRole: string;
  messageId: string;
}

interface ExportTexResponse {
  ok: boolean;
  filePath: string;
  latex: string;
}

type FilterKey = 'all' | 'experiment' | 'citation' | 'clarification' | 'writing';

const CATEGORY_LABEL: Record<RebuttalCategory, string> = {
  experiment: '补实验',
  citation: '补引用',
  clarification: '文字澄清',
  writing: '写作润色',
};

const STATUS_OPTIONS: { value: RebuttalStatus; label: string }[] = [
  { value: 'todo', label: '待处理' },
  { value: 'in_progress', label: '修改中' },
  { value: 'experiment_dispatched', label: '已派发实验' },
  { value: 'done', label: '已完成' },
];

const EMPTY_WORKSPACE = (projectId: string): RebuttalWorkspace => ({
  projectId,
  venue: '',
  rawReviewText: '',
  updatedAt: '',
  concerns: [],
});

export function LatexRebuttalWorkbench({
  projectId,
  projectTitle,
  activeFilePath,
  onClose,
  onInsertTex,
  onExportedTex,
}: {
  projectId: string;
  projectTitle: string;
  activeFilePath: string;
  onClose: () => void;
  onInsertTex: (snippet: string, label?: string, targetFile?: string) => void | Promise<void>;
  onExportedTex: (filePath: string) => void | Promise<void>;
}) {
  const [workspace, setWorkspace] = useState<RebuttalWorkspace>(() => EMPTY_WORKSPACE(projectId));
  const [loading, setLoading] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [useAi, setUseAi] = useState(true);
  const [ingestOpen, setIngestOpen] = useState(true);
  const [filter, setFilter] = useState<FilterKey>('all');
  const [labGroups, setLabGroups] = useState<DSGroup[]>([]);
  const [selectedGroupByConcern, setSelectedGroupByConcern] = useState<Record<string, string>>({});
  const [dispatchingId, setDispatchingId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const encodedId = encodeURIComponent(projectId);

  const loadWorkspace = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await request<RebuttalWorkspace>(`/v1/latex/projects/${encodedId}/rebuttal`);
      setWorkspace(data);
      setDirty(false);
      if (data.concerns.length > 0) {
        setIngestOpen(false);
      } else {
        setIngestOpen(true);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [encodedId]);

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  useEffect(() => {
    let active = true;
    void api
      .researchbotState()
      .then((snap) => {
        if (!active) return;
        const visible = (snap.groups ?? []).filter((g) => !g.hidden);
        setLabGroups(visible);
      })
      .catch(() => {
        // Lab groups are optional if researchbot is not configured yet.
      });
    return () => {
      active = false;
    };
  }, []);

  const stats = useMemo(() => {
    const total = workspace.concerns.length;
    let done = 0;
    let experiment = 0;
    let citation = 0;
    let clarification = 0;
    let writing = 0;
    for (const c of workspace.concerns) {
      if (c.status === 'done') done += 1;
      if (c.category === 'experiment') experiment += 1;
      else if (c.category === 'citation') citation += 1;
      else if (c.category === 'writing') writing += 1;
      else clarification += 1;
    }
    return { total, done, experiment, citation, clarification, writing };
  }, [workspace.concerns]);

  const filteredConcerns = useMemo(() => {
    if (filter === 'all') return workspace.concerns;
    return workspace.concerns.filter((c) => c.category === filter);
  }, [filter, workspace.concerns]);

  const updateConcern = useCallback((concernId: string, patch: Partial<RebuttalConcern>) => {
    setWorkspace((prev) => ({
      ...prev,
      concerns: prev.concerns.map((item) => (item.id === concernId ? { ...item, ...patch } : item)),
    }));
    setDirty(true);
  }, []);

  const removeConcern = useCallback((concernId: string) => {
    setWorkspace((prev) => ({
      ...prev,
      concerns: prev.concerns.filter((item) => item.id !== concernId),
    }));
    setDirty(true);
  }, []);

  const addBlankConcern = useCallback(() => {
    const nextNum = workspace.concerns.length + 1;
    const newItem: RebuttalConcern = {
      id: `c_manual_${Date.now().toString(36)}`,
      reviewer: 'R1',
      number: `Q${nextNum}`,
      title: `审稿意见 ${nextNum}`,
      originalComment: '',
      category: 'clarification',
      severity: 'major',
      status: 'todo',
      responseDraft: '',
      texRevisionBlock: '\\textcolor{blue}{...}',
      targetFile: activeFilePath || 'main.tex',
      linkedLabGroupId: '',
      linkedLabTaskNote: '',
    };
    setWorkspace((prev) => ({ ...prev, concerns: [...prev.concerns, newItem] }));
    setDirty(true);
  }, [activeFilePath, workspace.concerns.length]);

  const handleSave = useCallback(async (): Promise<RebuttalWorkspace | null> => {
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const saved = await request<RebuttalWorkspace>(`/v1/latex/projects/${encodedId}/rebuttal`, {
        method: 'PUT',
        body: workspace,
      });
      setWorkspace(saved);
      setDirty(false);
      setNotice('已保存');
      return saved;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return null;
    } finally {
      setSaving(false);
    }
  }, [encodedId, workspace]);

  const handleParse = useCallback(async () => {
    if (!workspace.rawReviewText.trim()) {
      setError('请先粘贴审稿意见原文');
      return;
    }
    setParsing(true);
    setError('');
    setNotice('');
    try {
      const parsed = await request<RebuttalWorkspace>(`/v1/latex/projects/${encodedId}/rebuttal/parse`, {
        method: 'POST',
        body: {
          rawReviewText: workspace.rawReviewText,
          venue: workspace.venue,
          useAi,
        },
      });
      setWorkspace(parsed);
      setDirty(false);
      setIngestOpen(false);
      setFilter('all');
      setNotice(`已拆解 ${parsed.concerns.length} 条意见`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setParsing(false);
    }
  }, [encodedId, useAi, workspace.rawReviewText, workspace.venue]);

  const handleDispatchLab = useCallback(
    async (concern: RebuttalConcern) => {
      const groupId =
        selectedGroupByConcern[concern.id]
        || concern.linkedLabGroupId
        || labGroups[0]?.id
        || '';
      if (!groupId) {
        setError('请先选择 ReadX Lab 课题群');
        return;
      }
      setDispatchingId(concern.id);
      setError('');
      setNotice('');
      try {
        if (dirty) {
          await request<RebuttalWorkspace>(`/v1/latex/projects/${encodedId}/rebuttal`, {
            method: 'PUT',
            body: workspace,
          });
          setDirty(false);
        }
        const res = await request<DispatchLabResponse>(
          `/v1/latex/projects/${encodedId}/rebuttal/dispatch-lab`,
          {
            method: 'POST',
            body: { concernId: concern.id, groupId },
          },
        );
        setWorkspace((prev) => ({
          ...prev,
          concerns: prev.concerns.map((item) => (item.id === concern.id ? res.concern : item)),
        }));
        setNotice(`已派发至 ${res.groupName} (@${res.targetRole})`);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setDispatchingId(null);
      }
    },
    [dirty, encodedId, labGroups, selectedGroupByConcern, workspace],
  );

  const handleExportTex = useCallback(async () => {
    setExporting(true);
    setError('');
    setNotice('');
    try {
      const res = await request<ExportTexResponse>(
        `/v1/latex/projects/${encodedId}/rebuttal/export-tex`,
        {
          method: 'POST',
          body: {
            filePath: 'response_letter.tex',
            title: projectTitle,
            workspace,
          },
        },
      );
      setDirty(false);
      setNotice(`已生成 ${res.filePath}`);
      await onExportedTex(res.filePath);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setExporting(false);
    }
  }, [encodedId, onExportedTex, projectTitle, workspace]);

  const progressPct = stats.total > 0 ? Math.round((stats.done / stats.total) * 100) : 0;

  return (
    <aside className="latex-rebuttal-column" aria-label="审稿回复工作台">
      <header className="latex-rebuttal-head">
        <div className="latex-rebuttal-head-title">
          <Icon name="reply" size={14} />
          <strong>审稿回复</strong>
          {workspace.venue ? (
            <span className="latex-rebuttal-venue-tag" title={workspace.venue}>
              {workspace.venue}
            </span>
          ) : null}
        </div>
        <div className="latex-rebuttal-head-actions">
          <button
            type="button"
            className="latex-rebuttal-btn sm"
            onClick={addBlankConcern}
            title="新增审稿意见卡片"
          >
            <Icon name="plus" size={12} />
            <span>新增</span>
          </button>
          <IconButton size="sm" icon="x" label="关闭审稿回复" onClick={onClose} />
        </div>
      </header>

      <div className="latex-rebuttal-summary">
        <div className="latex-rebuttal-metrics">
          <span>
            总计 {stats.total} 条 · 已完成 {stats.done} · 补实验 {stats.experiment}
          </span>
          <span>{progressPct}%</span>
        </div>
        <div className="latex-rebuttal-progress-track" aria-hidden="true">
          <div className="latex-rebuttal-progress-fill" style={{ width: `${progressPct}%` }} />
        </div>
        <div className="latex-rebuttal-filters" role="tablist" aria-label="按类别筛选">
          <button
            type="button"
            className={`latex-rebuttal-pill${filter === 'all' ? ' active' : ''}`}
            onClick={() => setFilter('all')}
          >
            全部 {stats.total}
          </button>
          <button
            type="button"
            className={`latex-rebuttal-pill${filter === 'experiment' ? ' active' : ''}`}
            onClick={() => setFilter('experiment')}
          >
            补实验 {stats.experiment}
          </button>
          <button
            type="button"
            className={`latex-rebuttal-pill${filter === 'citation' ? ' active' : ''}`}
            onClick={() => setFilter('citation')}
          >
            补引用 {stats.citation}
          </button>
          <button
            type="button"
            className={`latex-rebuttal-pill${filter === 'clarification' ? ' active' : ''}`}
            onClick={() => setFilter('clarification')}
          >
            文字澄清 {stats.clarification}
          </button>
          {stats.writing > 0 || filter === 'writing' ? (
            <button
              type="button"
              className={`latex-rebuttal-pill${filter === 'writing' ? ' active' : ''}`}
              onClick={() => setFilter('writing')}
            >
              写作润色 {stats.writing}
            </button>
          ) : null}
        </div>
      </div>

      <div className="latex-rebuttal-scroll">
        <section className="latex-rebuttal-ingest">
          <button
            type="button"
            className="latex-rebuttal-ingest-toggle"
            aria-expanded={ingestOpen}
            onClick={() => setIngestOpen((prev) => !prev)}
          >
            <span>审稿意见原文</span>
            <Icon name={ingestOpen ? 'up' : 'down'} size={13} />
          </button>
          {ingestOpen ? (
            <div className="latex-rebuttal-ingest-body">
              <input
                type="text"
                className="latex-rebuttal-input"
                placeholder="会议或期刊（如 CVPR 2026）"
                value={workspace.venue}
                onChange={(e) => {
                  setWorkspace((prev) => ({ ...prev, venue: e.target.value }));
                  setDirty(true);
                }}
              />
              <textarea
                className="latex-rebuttal-textarea"
                rows={6}
                placeholder="粘贴 Reviewer #1 / R1 / Q1 / 编号或条目审稿意见..."
                value={workspace.rawReviewText}
                onChange={(e) => {
                  setWorkspace((prev) => ({ ...prev, rawReviewText: e.target.value }));
                  setDirty(true);
                }}
              />
              <div className="latex-rebuttal-ingest-bar">
                <label className="latex-rebuttal-check">
                  <input
                    type="checkbox"
                    checked={useAi}
                    onChange={(e) => setUseAi(e.target.checked)}
                  />
                  <span>AI 拆解</span>
                </label>
                <button
                  type="button"
                  className="latex-rebuttal-btn primary"
                  disabled={parsing || !workspace.rawReviewText.trim()}
                  onClick={() => void handleParse()}
                >
                  <Icon name="sparkles" size={12} />
                  <span>{parsing ? '拆解中…' : '拆解意见'}</span>
                </button>
              </div>
            </div>
          ) : null}
        </section>

        {loading ? (
          <div className="latex-rebuttal-empty">加载中…</div>
        ) : filteredConcerns.length === 0 ? (
          <div className="latex-rebuttal-empty">
            {workspace.concerns.length === 0
              ? '粘贴审稿意见并点击「拆解意见」'
              : '当前筛选下无条目'}
          </div>
        ) : (
          filteredConcerns.map((concern) => {
            const selectedGroupId =
              selectedGroupByConcern[concern.id]
              || concern.linkedLabGroupId
              || labGroups[0]?.id
              || '';
            const isDispatching = dispatchingId === concern.id;

            return (
              <article
                key={concern.id}
                className={`latex-rebuttal-card status-${concern.status}`}
              >
                <div className="latex-rebuttal-card-top">
                  <span className="latex-rebuttal-code">
                    {concern.reviewer}-{concern.number}
                  </span>
                  <span className={`latex-rebuttal-cat cat-${concern.category}`}>
                    {CATEGORY_LABEL[concern.category] ?? concern.category}
                  </span>
                  <span className={`latex-rebuttal-sev sev-${concern.severity}`}>
                    {concern.severity === 'major' ? 'Major' : 'Minor'}
                  </span>
                  <div className="latex-rebuttal-card-top-right">
                    <select
                      className="latex-rebuttal-select"
                      aria-label="状态"
                      value={concern.status}
                      onChange={(e) =>
                        updateConcern(concern.id, {
                          status: e.target.value as RebuttalStatus,
                        })
                      }
                    >
                      {STATUS_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="latex-rebuttal-icon-btn"
                      title="删除条目"
                      aria-label="删除条目"
                      onClick={() => removeConcern(concern.id)}
                    >
                      <Icon name="trash" size={12} />
                    </button>
                  </div>
                </div>

                <h4 className="latex-rebuttal-card-title">{concern.title}</h4>

                {concern.originalComment ? (
                  <blockquote className="latex-rebuttal-quote">
                    {concern.originalComment}
                  </blockquote>
                ) : null}

                <div className="latex-rebuttal-field">
                  <div className="latex-rebuttal-field-head">
                    <span>回复草稿</span>
                  </div>
                  <textarea
                    className="latex-rebuttal-textarea"
                    rows={3}
                    placeholder="撰写逐条回复..."
                    value={concern.responseDraft}
                    onChange={(e) =>
                      updateConcern(concern.id, { responseDraft: e.target.value })
                    }
                  />
                </div>

                <div className="latex-rebuttal-field">
                  <div className="latex-rebuttal-field-head">
                    <span>\textcolor&#123;blue&#125; 修订片段</span>
                    <button
                      type="button"
                      className="latex-rebuttal-btn sm"
                      disabled={!concern.texRevisionBlock.trim()}
                      onClick={() =>
                        void onInsertTex(
                          concern.texRevisionBlock,
                          `${concern.reviewer}-${concern.number}`,
                          concern.targetFile,
                        )
                      }
                    >
                      <Icon name="arrow" size={11} />
                      <span>插入当前 .tex</span>
                    </button>
                  </div>
                  <textarea
                    className="latex-rebuttal-textarea mono"
                    rows={3}
                    value={concern.texRevisionBlock}
                    onChange={(e) =>
                      updateConcern(concern.id, { texRevisionBlock: e.target.value })
                    }
                  />
                </div>

                <div className="latex-rebuttal-lab-row">
                  <select
                    className="latex-rebuttal-select"
                    aria-label="选择 Lab 课题群"
                    value={selectedGroupId}
                    disabled={labGroups.length === 0 || isDispatching}
                    onChange={(e) =>
                      setSelectedGroupByConcern((prev) => ({
                        ...prev,
                        [concern.id]: e.target.value,
                      }))
                    }
                  >
                    {labGroups.length === 0 ? (
                      <option value="">暂无 Lab 课题群</option>
                    ) : (
                      labGroups.map((g) => (
                        <option key={g.id} value={g.id}>
                          {g.name}
                        </option>
                      ))
                    )}
                  </select>
                  <button
                    type="button"
                    className="latex-rebuttal-btn sm"
                    disabled={labGroups.length === 0 || !selectedGroupId || isDispatching}
                    onClick={() => void handleDispatchLab(concern)}
                  >
                    <Icon name="flask" size={12} />
                    <span>{isDispatching ? '派发中…' : '派发 Lab 补实验'}</span>
                  </button>
                </div>

                {concern.linkedLabTaskNote ? (
                  <div className="latex-rebuttal-lab-badge">
                    <Icon name="check" size={11} />
                    <span>{concern.linkedLabTaskNote}</span>
                  </div>
                ) : null}
              </article>
            );
          })
        )}
      </div>

      {error ? (
        <p className="latex-rebuttal-banner error" role="alert">
          {error}
        </p>
      ) : notice ? (
        <p className="latex-rebuttal-banner notice" role="status">
          {notice}
        </p>
      ) : null}

      <footer className="latex-rebuttal-footer">
        <div className="latex-rebuttal-footer-actions">
          <button
            type="button"
            className="latex-rebuttal-btn"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? '保存中…' : dirty ? '保存 *' : '保存'}
          </button>
          <button
            type="button"
            className="latex-rebuttal-btn primary"
            disabled={exporting || workspace.concerns.length === 0}
            onClick={() => void handleExportTex()}
          >
            <Icon name="file" size={12} />
            <span>{exporting ? '生成中…' : '生成 response_letter.tex'}</span>
          </button>
        </div>
      </footer>
    </aside>
  );
}
