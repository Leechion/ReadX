import { useEffect, useState } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import type {
  IdeaEvidence,
  IdeaEvidenceOrigin,
  IdeaStatus,
} from '../../../api/client';
import {
  createEvidenceID,
  IDEA_EVIDENCE_ORIGINS,
  IDEA_STATUS_META,
  IDEA_STATUS_ORDER,
} from '../../../lib/researchIdeas';
import { AppDialog } from '../../AppDialog';
import { Icon } from '../../ui/Icon';
import { Button } from '../../ui/Primitives';

export interface IdeaFormState {
  question: string;
  observation: string;
  hypothesis: string;
  method: string;
  experiment: string;
  status: IdeaStatus;
  evidence: IdeaEvidence[];
}

export const EMPTY_IDEA_FORM: IdeaFormState = {
  question: '',
  observation: '',
  hypothesis: '',
  method: '',
  experiment: '',
  status: 'Idea',
  evidence: [],
};

export function IdeaComposerModal({
  open,
  editing,
  saving,
  initialForm,
  documents,
  defaultPaperKey,
  error,
  onClose,
  onSubmit,
}: {
  open: boolean;
  editing: boolean;
  saving: boolean;
  initialForm: IdeaFormState;
  documents: readonly DocumentSummary[];
  defaultPaperKey?: string;
  error: string;
  onClose: () => void;
  onSubmit: (form: IdeaFormState) => Promise<void>;
}) {
  const [form, setForm] = useState<IdeaFormState>(initialForm);
  const [localError, setLocalError] = useState('');
  const [evDraft, setEvDraft] = useState<{
    paperKey: string;
    origin: IdeaEvidenceOrigin;
    page: string;
    excerpt: string;
  }>({
    paperKey: defaultPaperKey || documents[0]?.key || '',
    origin: '个人笔记',
    page: '',
    excerpt: '',
  });

  useEffect(() => {
    if (!open) return;
    setForm(initialForm);
    setLocalError('');
    setEvDraft({
      paperKey: defaultPaperKey || documents[0]?.key || '',
      origin: '个人笔记',
      page: '',
      excerpt: '',
    });
  }, [open, initialForm, defaultPaperKey, documents]);

  const docByKey = new Map(documents.map((doc) => [doc.key, doc]));

  const addEvidenceToForm = () => {
    const excerpt = evDraft.excerpt.trim();
    if (!excerpt) {
      setLocalError('请填写证据内容或摘录。');
      return;
    }
    const pageNum = evDraft.page.trim() ? Number(evDraft.page.trim()) : null;
    if (evDraft.origin === '论文原文' && (!evDraft.paperKey || !pageNum || pageNum < 1)) {
      setLocalError('「论文原文」证据需要选择目标论文并填写有效页码（服务端会进行逐字摘录校验）。');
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
    setLocalError('');
    setForm((cur) => ({ ...cur, evidence: [...cur.evidence, item] }));
    setEvDraft((cur) => ({ ...cur, page: '', excerpt: '' }));
  };

  const handleSave = () => {
    if (!form.question.trim() && !form.hypothesis.trim()) {
      setLocalError('至少填写「核心研究问题」或「研究假设」。');
      return;
    }
    setLocalError('');
    void onSubmit(form);
  };

  const shownError = localError || error;

  return (
    <AppDialog open={open} onClose={onClose} busy={saving} closeOnBackdrop>
      <div className="p-5 flex flex-col gap-3 w-[min(94vw,760px)] max-h-[86vh] overflow-y-auto">
        <div className="flex items-center justify-between">
          <h3 className="m-0 text-base font-semibold text-ink">
            {editing ? '编辑研究想法' : '新建研究想法'}
          </h3>
          <button
            type="button"
            className="rx-ibtn"
            onClick={onClose}
            aria-label="关闭编辑窗口"
          >
            <Icon name="x" size={15} />
          </button>
        </div>

        {shownError ? (
          <p role="alert" className="m-0 rounded-lg bg-bad-soft px-3 py-2 text-xs text-bad">
            {shownError}
          </p>
        ) : null}

        <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
          <input
            autoFocus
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
              <option key={status} value={status}>
                {IDEA_STATUS_META[status].label} ({status})
              </option>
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

        <div className="rounded-lg border border-line bg-surface-sunk/60 p-3 flex flex-col gap-2">
          <span className="text-xs font-medium text-ink">
            挂接证据（论文原文 / AI 解释 / 研究建议 / 个人笔记）
          </span>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
            <select
              aria-label="关联文献"
              className="rx-input"
              value={evDraft.paperKey}
              onChange={(e) => setEvDraft((c) => ({ ...c, paperKey: e.target.value }))}
            >
              <option value="">不关联具体论文</option>
              {documents.map((doc) => (
                <option key={doc.key} value={doc.key}>
                  {doc.title || doc.key}
                </option>
              ))}
            </select>
            <select
              aria-label="证据来源"
              className="rx-input"
              value={evDraft.origin}
              onChange={(e) => setEvDraft((c) => ({ ...c, origin: e.target.value as IdeaEvidenceOrigin }))}
            >
              {IDEA_EVIDENCE_ORIGINS.map((origin) => (
                <option key={origin} value={origin}>
                  {origin}
                </option>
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
              <Icon name="plus" size={13} />
              <span>添加证据</span>
            </Button>
          </div>
          <input
            type="text"
            className="rx-input"
            placeholder={
              evDraft.origin === '论文原文'
                ? '粘贴原文逐字摘录（至少 8 个非空白字符，提交时服务端自动核验）'
                : '输入依据要点、AI 解释或个人笔记…'
            }
            value={evDraft.excerpt}
            onChange={(e) => setEvDraft((c) => ({ ...c, excerpt: e.target.value }))}
          />
          {form.evidence.length > 0 ? (
            <ul className="m-0 p-0 list-none flex flex-col gap-1.5">
              {form.evidence.map((ev) => (
                <li
                  key={ev.id}
                  className="flex items-center justify-between gap-2 text-xs bg-surface px-2.5 py-1.5 rounded border border-line"
                >
                  <div className="min-w-0 truncate">
                    <span className="font-medium text-accent mr-1.5">[{ev.origin}]</span>
                    <span className="text-ink-muted mr-1.5">
                      {ev.paperTitle || ev.paperKey}
                      {ev.page ? ` P${ev.page}` : ''}
                    </span>
                    <span className="text-ink">{ev.excerpt}</span>
                  </div>
                  <button
                    type="button"
                    className="border-0 bg-transparent text-bad hover:underline shrink-0 cursor-pointer"
                    onClick={() =>
                      setForm((c) => ({
                        ...c,
                        evidence: c.evidence.filter((item) => item.id !== ev.id),
                      }))
                    }
                  >
                    移除
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button variant="ghost" size="sm" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" size="sm" disabled={saving} onClick={handleSave}>
            {saving ? '提交中…' : editing ? '保存修改' : '创建并上板'}
          </Button>
        </div>
      </div>
    </AppDialog>
  );
}
