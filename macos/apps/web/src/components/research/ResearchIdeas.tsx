import { useCallback, useEffect, useMemo, useState } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import {
  api,
  type IdeaEvidence,
  type IdeaEvidenceOrigin,
  type IdeaStatus,
  type ResearchIdea,
} from '../../api/client';
import {
  createEvidenceID,
  filterResearchIdeas,
  formatIdeaChecklistMarkdown,
  formatIdeaLatexDraft,
  IDEA_EVIDENCE_ORIGINS,
  IDEA_STATUS_META,
  IDEA_STATUS_ORDER,
} from '../../lib/researchIdeas';
import { Icon } from '../ui/Icon';
import { Button } from '../ui/Primitives';

interface DraftForm {
  question: string;
  observation: string;
  hypothesis: string;
  method: string;
  experiment: string;
  status: IdeaStatus;
  evidence: IdeaEvidence[];
}

export interface GraphIdeaPrefill extends Omit<DraftForm, 'status' | 'evidence'> {
  evidence: Omit<IdeaEvidence, 'id'>[];
}

const EMPTY_FORM: DraftForm = {
  question: '',
  observation: '',
  hypothesis: '',
  method: '',
  experiment: '',
  status: 'Idea',
  evidence: [],
};

export function ResearchIdeas({
  documents,
  onOpenAtPage,
  onOpenDocument,
  prefill,
  onConsumePrefill,
}: {
  documents: DocumentSummary[];
  onOpenAtPage?: (key: string, page: number, query: string) => void;
  onOpenDocument: (id: string) => void;
  prefill?: GraphIdeaPrefill | null;
  onConsumePrefill?: () => void;
}) {
  const [ideas, setIdeas] = useState<ResearchIdea[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [statusFilter, setStatusFilter] = useState<'' | IdeaStatus>('');
  const [query, setQuery] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const [form, setForm] = useState<DraftForm>(EMPTY_FORM);
  const [evDraft, setEvDraft] = useState<{
    paperKey: string;
    origin: IdeaEvidenceOrigin;
    page: string;
    excerpt: string;
  }>({ paperKey: '', origin: '个人笔记', page: '', excerpt: '' });

  const docByKey = useMemo(() => new Map(documents.map((doc) => [doc.key, doc])), [documents]);

  const loadIdeas = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.ideas();
      setIdeas(res.ideas ?? []);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadIdeas();
  }, [loadIdeas]);

  useEffect(() => {
    if (!prefill) return;
    setEditingId(null);
    setForm({
      ...EMPTY_FORM,
      question: prefill.question,
      observation: prefill.observation,
      hypothesis: prefill.hypothesis,
      method: prefill.method,
      experiment: prefill.experiment,
      evidence: prefill.evidence.map((item) => ({ ...item, id: createEvidenceID() })).slice(0, 8),
    });
    setComposerOpen(true);
    setEvDraft({ paperKey: documents[0]?.key ?? '', origin: '个人笔记', page: '', excerpt: '' });
    setNotice('已从知识图谱带入问题线索与原文依据，保存前请补充和核对。');
    onConsumePrefill?.();
  }, [prefill, onConsumePrefill, documents]);

  const countsByStatus = useMemo(() => {
    const counts: Record<IdeaStatus, number> = { Idea: 0, Planned: 0, Running: 0, Adopted: 0, Rejected: 0 };
    for (const idea of ideas) {
      if (idea.status in counts) counts[idea.status] += 1;
    }
    return counts;
  }, [ideas]);

  const visibleIdeas = useMemo(
    () => filterResearchIdeas(ideas, statusFilter, query),
    [ideas, statusFilter, query],
  );

  const startNew = () => {
    setEditingId(null);
    setForm(EMPTY_FORM);
    setEvDraft({ paperKey: documents[0]?.key ?? '', origin: '个人笔记', page: '', excerpt: '' });
    setComposerOpen(true);
    setError('');
  };

  const startEdit = (idea: ResearchIdea) => {
    setEditingId(idea.id);
    setForm({
      question: idea.question,
      observation: idea.observation,
      hypothesis: idea.hypothesis,
      method: idea.method,
      experiment: idea.experiment,
      status: idea.status,
      evidence: idea.evidence ?? [],
    });
    setEvDraft({ paperKey: documents[0]?.key ?? '', origin: '个人笔记', page: '', excerpt: '' });
    setComposerOpen(true);
    setError('');
  };

  const addEvidenceToForm = () => {
    const excerpt = evDraft.excerpt.trim();
    if (!excerpt) {
      setError('请填写证据内容或摘录。');
      return;
    }
    const pageNum = evDraft.page.trim() ? Number(evDraft.page.trim()) : null;
    if (evDraft.origin === '论文原文' && (!evDraft.paperKey || !pageNum || pageNum < 1)) {
      setError('「论文原文」证据需要选择目标论文并填写有效页码（后端会进行逐字摘录校验）。');
      return;
    }
    const doc = evDraft.paperKey ? docByKey.get(evDraft.paperKey) : undefined;
    const item: IdeaEvidence = {
      id: createEvidenceID(),
      paperKey: evDraft.paperKey,
      paperTitle: doc?.title || evDraft.paperKey || '自定义备注',
      origin: evDraft.origin,
      page: Number.isFinite(pageNum) && pageNum && pageNum > 0 ? pageNum : null,
      excerpt,
    };
    setError('');
    setForm((cur) => ({ ...cur, evidence: [...cur.evidence, item] }));
    setEvDraft((cur) => ({ ...cur, page: '', excerpt: '' }));
  };

  const handleSubmit = async () => {
    setError('');
    setNotice('');
    if (!form.question.trim() && !form.hypothesis.trim()) {
      setError('至少填写「核心研究问题」或「研究假设」。');
      return;
    }
    setSaving(true);
    try {
      if (editingId) {
        await api.updateIdea(editingId, form);
        setNotice('已更新研究想法');
      } else {
        await api.createIdea(form);
        setNotice('已保存新研究想法');
      }
      setComposerOpen(false);
      setEditingId(null);
      setForm(EMPTY_FORM);
      await loadIdeas();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const handleStatusChange = async (idea: ResearchIdea, status: IdeaStatus) => {
    setError('');
    try {
      await api.updateIdea(idea.id, { status });
      setIdeas((cur) => cur.map((item) => (item.id === idea.id ? { ...item, status } : item)));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const handleDelete = async (idea: ResearchIdea) => {
    setError('');
    setNotice('');
    try {
      await api.deleteIdea(idea.id);
      setIdeas((cur) => cur.filter((item) => item.id !== idea.id));
      setNotice('已删除研究想法');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard?.writeText(text);
      setNotice(`已复制${label}`);
    } catch {
      setError('复制到剪贴板失败');
    }
  };

  return (
    <div className="p-6 max-w-6xl mx-auto flex flex-col gap-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-[11px] uppercase tracking-wider text-ink-faint m-0">RESEARCH IDEAS CANVAS</p>
          <h2 className="text-lg font-semibold text-ink m-0 mt-0.5">研究想法与证据画布</h2>
          <p className="text-xs text-ink-muted m-0 mt-1">
            把阅读批注和跨论文灵感沉淀为「问题 → 观察 → 假设 → 方法 → 实验」，原文摘录由服务端逐字核验并支持一键回跳。
          </p>
        </div>
        <Button variant="primary" size="sm" onClick={startNew}>
          <Icon name="plus" size={14} />
          <span>新建研究想法</span>
        </Button>
      </header>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={`px-3 py-1.5 rounded-full text-xs border cursor-pointer transition ${statusFilter === '' ? 'bg-accent text-white border-accent' : 'bg-surface border-line text-ink-muted hover:text-ink'}`}
          onClick={() => setStatusFilter('')}
        >
          全部 ({ideas.length})
        </button>
        {IDEA_STATUS_ORDER.map((status) => (
          <button
            key={status}
            type="button"
            className={`px-3 py-1.5 rounded-full text-xs border cursor-pointer transition ${statusFilter === status ? 'bg-accent text-white border-accent' : 'bg-surface border-line text-ink-muted hover:text-ink'}`}
            onClick={() => setStatusFilter((cur) => (cur === status ? '' : status))}
          >
            {IDEA_STATUS_META[status].label} ({countsByStatus[status]})
          </button>
        ))}
        <input
          type="search"
          className="rx-input ml-auto min-w-[220px]"
          placeholder="检索问题、假设、实验或证据摘录…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      {error ? <p role="alert" className="text-xs text-bad bg-bad-soft px-3 py-2 rounded-lg m-0">{error}</p> : null}
      {notice ? <p role="status" className="text-xs text-ok bg-ok-soft px-3 py-2 rounded-lg m-0">{notice}</p> : null}

      {composerOpen ? (
        <section className="rounded-xl border border-line bg-surface p-4 flex flex-col gap-3 shadow-sm">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-ink m-0">{editingId ? '编辑研究想法' : '新建研究想法'}</h3>
            <button type="button" className="rx-icon-btn" onClick={() => setComposerOpen(false)} aria-label="收起表单">
              <Icon name="x" size={14} />
            </button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
            <input
              type="text"
              className="rx-input md:col-span-2"
              placeholder="核心问题（如：如何抑制稀疏视角 CBCT 中的金属伪影域偏移？）"
              value={form.question}
              onChange={(e) => setForm((c) => ({ ...c, question: e.target.value }))}
            />
            <select
              aria-label="想法状态"
              className="rx-input"
              value={form.status}
              onChange={(e) => setForm((c) => ({ ...c, status: e.target.value as IdeaStatus }))}
            >
              {IDEA_STATUS_ORDER.map((status) => (
                <option key={status} value={status}>{IDEA_STATUS_META[status].label} ({status})</option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            <textarea
              rows={2}
              className="rx-input"
              placeholder="关键观察 (Observation)：在哪些文献或现象中发现缺口？"
              value={form.observation}
              onChange={(e) => setForm((c) => ({ ...c, observation: e.target.value }))}
            />
            <textarea
              rows={2}
              className="rx-input"
              placeholder="研究假设 (Hypothesis)：如果引入何种机制，预期会有怎样的改进？"
              value={form.hypothesis}
              onChange={(e) => setForm((c) => ({ ...c, hypothesis: e.target.value }))}
            />
            <textarea
              rows={2}
              className="rx-input"
              placeholder="方法构想 (Method)：核心网络结构、损失函数或推理步骤…"
              value={form.method}
              onChange={(e) => setForm((c) => ({ ...c, method: e.target.value }))}
            />
            <textarea
              rows={2}
              className="rx-input"
              placeholder="验证实验 (Experiment)：每行一个步骤（数据集 / 基线 / 指标）"
              value={form.experiment}
              onChange={(e) => setForm((c) => ({ ...c, experiment: e.target.value }))}
            />
          </div>

          <div className="rounded-lg border border-line bg-surface-soft p-3 flex flex-col gap-2">
            <span className="text-xs font-medium text-ink">挂接证据（论文原文 / AI 解释 / 研究建议 / 个人笔记）</span>
            <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
              <select
                aria-label="关联文献"
                className="rx-input"
                value={evDraft.paperKey}
                onChange={(e) => setEvDraft((c) => ({ ...c, paperKey: e.target.value }))}
              >
                <option value="">不关联具体论文</option>
                {documents.map((doc) => (
                  <option key={doc.key} value={doc.key}>{doc.title || doc.key}</option>
                ))}
              </select>
              <select
                aria-label="证据来源"
                className="rx-input"
                value={evDraft.origin}
                onChange={(e) => setEvDraft((c) => ({ ...c, origin: e.target.value as IdeaEvidenceOrigin }))}
              >
                {IDEA_EVIDENCE_ORIGINS.map((origin) => (
                  <option key={origin} value={origin}>{origin}</option>
                ))}
              </select>
              <input
                type="number"
                min={1}
                className="rx-input"
                placeholder="页码（如 4）"
                value={evDraft.page}
                onChange={(e) => setEvDraft((c) => ({ ...c, page: e.target.value }))}
              />
              <Button variant="secondary" size="sm" onClick={addEvidenceToForm}>
                <Icon name="plus" size={13} /> 添加证据
              </Button>
            </div>
            <input
              type="text"
              className="rx-input"
              placeholder={evDraft.origin === '论文原文' ? '粘贴原文逐字摘录（至少 8 个非空白字符，提交时服务端自动核验）' : '输入依据要点、AI 解释或个人笔记…'}
              value={evDraft.excerpt}
              onChange={(e) => setEvDraft((c) => ({ ...c, excerpt: e.target.value }))}
            />
            {form.evidence.length > 0 ? (
              <ul className="m-0 p-0 list-none flex flex-col gap-1.5">
                {form.evidence.map((ev) => (
                  <li key={ev.id} className="flex items-center justify-between gap-2 text-xs bg-surface px-2.5 py-1.5 rounded border border-line">
                    <div className="min-w-0 truncate">
                      <span className="font-medium text-accent mr-1.5">[{ev.origin}]</span>
                      <span className="text-ink-muted mr-1.5">{ev.paperTitle || ev.paperKey}{ev.page ? ` P${ev.page}` : ''}</span>
                      <span className="text-ink">{ev.excerpt}</span>
                    </div>
                    <button
                      type="button"
                      className="text-bad hover:underline shrink-0"
                      onClick={() => setForm((c) => ({ ...c, evidence: c.evidence.filter((item) => item.id !== ev.id) }))}
                    >
                      移除
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>

          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setComposerOpen(false)}>取消</Button>
            <Button variant="primary" size="sm" disabled={saving} onClick={() => void handleSubmit()}>
              {saving ? '提交中…' : editingId ? '保存修改' : '创建想法'}
            </Button>
          </div>
        </section>
      ) : null}

      {loading ? (
        <p className="text-xs text-ink-muted m-0">正在加载研究想法…</p>
      ) : visibleIdeas.length === 0 ? (
        <div className="rounded-xl border border-dashed border-line p-8 text-center">
          <p className="text-sm font-medium text-ink m-0">
            {ideas.length === 0 ? '还没有记录研究想法' : '当前筛选下没有匹配的想法'}
          </p>
          <p className="text-xs text-ink-faint m-0 mt-1">
            可在上方点击「新建研究想法」，或在阅读器中划词后点击「💡 存为想法」直接带页码证据入库。
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {visibleIdeas.map((idea) => {
            const meta = IDEA_STATUS_META[idea.status] ?? IDEA_STATUS_META.Idea;
            return (
              <article key={idea.id} className="rounded-xl border border-line bg-surface p-4 flex flex-col gap-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <span className={`inline-block text-[11px] px-2 py-0.5 rounded-full border ${meta.badgeClass}`}>
                      {meta.label}
                    </span>
                    <h3 className="text-sm font-semibold text-ink m-0 mt-1.5 leading-snug">
                      {idea.question || idea.hypothesis || '未命名研究想法'}
                    </h3>
                  </div>
                  <select
                    aria-label="更新想法状态"
                    className="rx-input text-xs py-1 px-2 w-[112px] shrink-0"
                    value={idea.status}
                    onChange={(e) => void handleStatusChange(idea, e.target.value as IdeaStatus)}
                  >
                    {IDEA_STATUS_ORDER.map((status) => (
                      <option key={status} value={status}>{IDEA_STATUS_META[status].label}</option>
                    ))}
                  </select>
                </div>

                <div className="flex flex-col gap-1.5 text-xs text-ink-muted">
                  {idea.observation ? <p className="m-0"><strong className="text-ink">观察：</strong>{idea.observation}</p> : null}
                  {idea.hypothesis ? <p className="m-0"><strong className="text-ink">假设：</strong>{idea.hypothesis}</p> : null}
                  {idea.method ? <p className="m-0"><strong className="text-ink">方法：</strong>{idea.method}</p> : null}
                  {idea.experiment ? <p className="m-0 whitespace-pre-line"><strong className="text-ink">实验：</strong>{idea.experiment}</p> : null}
                </div>

                {idea.evidence?.length ? (
                  <div className="rounded-lg bg-surface-soft border border-line/70 p-2.5 flex flex-col gap-1.5">
                    <span className="text-[11px] font-medium text-ink-faint">关联证据（{idea.evidence.length}）</span>
                    {idea.evidence.map((ev) => {
                      const doc = ev.paperKey ? docByKey.get(ev.paperKey) : undefined;
                      return (
                        <div key={ev.id} className="text-xs flex flex-wrap items-baseline gap-1.5">
                          <span className="text-[11px] px-1.5 py-0.5 rounded bg-surface border border-line text-accent">
                            {ev.origin}{ev.verifiedAt ? ' ✓' : ''}
                          </span>
                          {ev.paperKey && ev.page && onOpenAtPage ? (
                            <button
                              type="button"
                              className="text-accent hover:underline font-medium"
                              onClick={() => onOpenAtPage(ev.paperKey, ev.page!, ev.excerpt.slice(0, 32))}
                            >
                              {ev.paperTitle || ev.paperKey} · P{ev.page}
                            </button>
                          ) : doc ? (
                            <button
                              type="button"
                              className="text-accent hover:underline font-medium"
                              onClick={() => onOpenDocument(doc.id)}
                            >
                              {ev.paperTitle || doc.title}
                            </button>
                          ) : null}
                          <span className="text-ink-muted">“{ev.excerpt}”</span>
                        </div>
                      );
                    })}
                  </div>
                ) : null}

                <footer className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-line/70 text-xs">
                  <div className="flex items-center gap-2">
                    <button type="button" className="text-accent hover:underline" onClick={() => startEdit(idea)}>
                      编辑 / 补充证据
                    </button>
                    <button type="button" className="text-ink-muted hover:text-ink" onClick={() => void copyText(formatIdeaChecklistMarkdown(idea), '实验清单 Markdown')}>
                      复制清单
                    </button>
                    <button type="button" className="text-ink-muted hover:text-ink" onClick={() => void copyText(formatIdeaLatexDraft(idea), 'LaTeX 草稿')}>
                      复制 LaTeX
                    </button>
                  </div>
                  <button type="button" className="text-bad hover:underline" onClick={() => void handleDelete(idea)}>
                    删除
                  </button>
                </footer>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
