import { useEffect, useState } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import type { IdeaStatus, ResearchIdea } from '../../../api/client';
import {
  formatIdeaChecklistMarkdown,
  formatIdeaLatexDraft,
  IDEA_STATUS_META,
  IDEA_STATUS_ORDER,
} from '../../../lib/researchIdeas';
import { Icon } from '../../ui/Icon';
import { Button, RxSelect } from '../../ui/Primitives';

export function IdeaDetailDrawer({
  idea,
  documents,
  onClose,
  onStatusChange,
  onEdit,
  onDelete,
  onCopy,
  onOpenAtPage,
  onOpenDocument,
  onPromoteToGroup,
  onAskLingshu,
  promotingIdeaId,
}: {
  idea: ResearchIdea | null;
  documents: readonly DocumentSummary[];
  onClose: () => void;
  onStatusChange: (idea: ResearchIdea, status: IdeaStatus) => Promise<boolean | void>;
  onEdit: (idea: ResearchIdea) => void;
  onDelete: (idea: ResearchIdea) => Promise<void>;
  onCopy: (text: string, label: string) => Promise<void>;
  onOpenAtPage?: (key: string, page: number, query: string) => void;
  onOpenDocument: (id: string) => void;
  onPromoteToGroup?: (idea: ResearchIdea) => Promise<void>;
  onAskLingshu?: (idea: ResearchIdea) => void;
  promotingIdeaId?: string | null;
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    setConfirmDelete(false);
  }, [idea?.id]);

  useEffect(() => {
    if (!idea) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [idea, onClose]);

  if (!idea) return null;

  const docByKey = new Map(documents.map((doc) => [doc.key, doc]));
  const isPromoting = promotingIdeaId === idea.id;

  return (
    <aside
      className="fixed inset-y-0 right-0 z-(--z-drawer) flex w-full max-w-[440px] flex-col border-l border-line-strong bg-surface shadow-lg"
      aria-label="研究想法详情侧栏"
    >
      <header className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <RxSelect
              aria-label="更新想法状态"
              className="rx-input h-7 w-[112px] px-2 text-xs"
              value={idea.status}
              onChange={(e) => void onStatusChange(idea, e.target.value as IdeaStatus)}
            >
              {IDEA_STATUS_ORDER.map((status) => (
                <option key={status} value={status}>
                  {IDEA_STATUS_META[status].label}
                </option>
              ))}
            </RxSelect>
            <span className="font-mono text-[11px] text-ink-faint">
              更新于 {(idea.updatedAt || idea.createdAt || '').slice(0, 10)}
            </span>
          </div>
          <h3 className="m-0 mt-2 text-base font-semibold leading-snug text-ink">
            {idea.question || idea.hypothesis || '未命名研究想法'}
          </h3>
        </div>
        <button
          type="button"
          className="rx-ibtn shrink-0"
          onClick={onClose}
          aria-label="关闭详情侧栏"
          title="关闭（Esc）"
        >
          <Icon name="x" size={16} />
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 flex flex-col gap-4 text-xs leading-relaxed text-ink">
        <section className="flex flex-col gap-2.5">
          {idea.observation ? (
            <div className="rounded-lg border border-line bg-surface-sunk/60 p-3">
              <div className="mb-1 text-[11px] font-semibold text-ink-faint">关键观察 (Observation)</div>
              <p className="m-0 text-ink-soft">{idea.observation}</p>
            </div>
          ) : null}
          {idea.hypothesis ? (
            <div className="rounded-lg border border-line bg-surface-sunk/60 p-3">
              <div className="mb-1 text-[11px] font-semibold text-ink-faint">研究假设 (Hypothesis)</div>
              <p className="m-0 text-ink-soft">{idea.hypothesis}</p>
            </div>
          ) : null}
          {idea.method ? (
            <div className="rounded-lg border border-line bg-surface-sunk/60 p-3">
              <div className="mb-1 text-[11px] font-semibold text-ink-faint">方法构想 (Method)</div>
              <p className="m-0 text-ink-soft">{idea.method}</p>
            </div>
          ) : null}
          {idea.experiment ? (
            <div className="rounded-lg border border-line bg-surface-sunk/60 p-3">
              <div className="mb-1 text-[11px] font-semibold text-ink-faint">验证实验 (Experiment)</div>
              <p className="m-0 whitespace-pre-line text-ink-soft">{idea.experiment}</p>
            </div>
          ) : null}
        </section>

        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-ink-faint">
              关联证据（{idea.evidence?.length ?? 0}）
            </span>
          </div>
          {idea.evidence?.length ? (
            <div className="flex flex-col gap-2">
              {idea.evidence.map((ev) => {
                const doc = ev.paperKey ? docByKey.get(ev.paperKey) : undefined;
                return (
                  <div
                    key={ev.id}
                    className="flex flex-col gap-1.5 rounded-lg border border-line bg-surface p-3"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded border border-line bg-accent-soft px-1.5 py-0.5 text-[11px] font-medium text-accent">
                        {ev.origin}
                        {ev.verifiedAt ? ' · 已核验 ✓' : ''}
                      </span>
                      {ev.paperKey && ev.page && onOpenAtPage ? (
                        <button
                          type="button"
                          className="border-0 bg-transparent p-0 text-[11px] font-medium text-accent cursor-pointer hover:underline"
                          onClick={() => onOpenAtPage(ev.paperKey, ev.page!, ev.excerpt.slice(0, 32))}
                        >
                          {ev.paperTitle || ev.paperKey} · P{ev.page} ↗
                        </button>
                      ) : doc ? (
                        <button
                          type="button"
                          className="border-0 bg-transparent p-0 text-[11px] font-medium text-accent cursor-pointer hover:underline"
                          onClick={() => onOpenDocument(doc.id)}
                        >
                          {ev.paperTitle || doc.title} ↗
                        </button>
                      ) : null}
                    </div>
                    <p className="m-0 text-ink-muted">“{ev.excerpt}”</p>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="m-0 rounded-lg border border-dashed border-line p-4 text-center text-ink-faint">
              暂未挂接证据，可在编辑中关联论文原文或让灵枢自动检索挂接。
            </p>
          )}
        </section>
      </div>

      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-surface-sunk/40 px-5 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" size="sm" onClick={() => onEdit(idea)}>
            <Icon name="pen" size={13} />
            <span>编辑</span>
          </Button>
          {onPromoteToGroup ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={isPromoting}
              title="按课题需求动态选配专家创建 ReadX Lab 课题群，并写入 seed_idea.md"
              onClick={() => void onPromoteToGroup(idea)}
            >
              <Icon name="flask" size={13} />
              <span>{isPromoting ? '立项中…' : '立项建群'}</span>
            </Button>
          ) : null}
          {onAskLingshu ? (
            <Button
              variant="secondary"
              size="sm"
              title="让灵枢检索本地文献库挂接原文页码证据并完善假设/实验设计"
              onClick={() => onAskLingshu(idea)}
            >
              <Icon name="sparkles" size={13} />
              <span>交给灵枢完善</span>
            </Button>
          ) : null}
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void onCopy(formatIdeaChecklistMarkdown(idea), '实验清单 Markdown')}
          >
            复制清单
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void onCopy(formatIdeaLatexDraft(idea), 'LaTeX 草稿')}
          >
            复制 LaTeX
          </Button>
        </div>
        {confirmDelete ? (
          <div className="flex items-center gap-1.5">
            <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>
              取消
            </Button>
            <Button variant="danger" size="sm" onClick={() => void onDelete(idea)}>
              确认彻底删除
            </Button>
          </div>
        ) : (
          <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(true)}>
            <Icon name="trash" size={13} />
            <span className="text-bad">彻底删除</span>
          </Button>
        )}
      </footer>
    </aside>
  );
}
