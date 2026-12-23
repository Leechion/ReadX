import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import {
  api,
  type IdeaCanvasBoard,
  type IdeaCanvasState,
  type IdeaEvidence,
  type IdeaStatus,
  type ResearchIdea,
} from '../../api/client';
import {
  createEvidenceID,
  filterResearchIdeas,
  formatIdeaChecklistMarkdown,
  formatIdeaLatexDraft,
  IDEA_STATUS_META,
  IDEA_STATUS_ORDER,
} from '../../lib/researchIdeas';
import { askLingshuFromWorkbench } from '../../lib/researchWorkbench';
import { Icon } from '../ui/Icon';
import { Button, RxSelect, SearchInput, Segmented } from '../ui/Primitives';
import { IdeaCanvasBoardList } from './canvas/IdeaCanvasBoardList';
import {
  CARD_HEIGHT,
  CARD_WIDTH,
  createCanvasId,
  seedDefaultBoard,
} from './canvas/ideaCanvasModel';
import {
  loadCanvasFallbackState,
  normalizeIdeaCanvasState,
  saveCanvasFallbackState,
} from './canvas/ideaCanvasStorage';
const IdeaCanvasView = lazy(() =>
  import('./canvas/IdeaCanvasView').then((module) => ({
    default: module.IdeaCanvasView,
  })),
);
import {
  EMPTY_IDEA_FORM,
  IdeaComposerModal,
  type IdeaFormState,
} from './canvas/IdeaComposerModal';
import { IdeaDetailDrawer } from './canvas/IdeaDetailDrawer';

export interface GraphIdeaPrefill extends Omit<IdeaFormState, 'status' | 'evidence'> {
  evidence: Omit<IdeaEvidence, 'id'>[];
}

type IdeasViewMode = 'canvas' | 'boards' | 'list';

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
  const [canvasState, setCanvasState] = useState<IdeaCanvasState | null>(null);
  const [viewMode, setViewMode] = useState<IdeasViewMode>('canvas');
  const [loading, setLoading] = useState(true);
  const [savingIdea, setSavingIdea] = useState(false);
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [statusFilter, setStatusFilter] = useState<'' | IdeaStatus>('');
  const [query, setQuery] = useState('');

  const [composerOpen, setComposerOpen] = useState(false);
  const [editingIdea, setEditingIdea] = useState<ResearchIdea | null>(null);
  const [composerInitial, setComposerInitial] = useState<IdeaFormState>(EMPTY_IDEA_FORM);
  const [defaultPaperKey, setDefaultPaperKey] = useState<string>('');
  const [pendingDropPoint, setPendingDropPoint] = useState<{ x: number; y: number } | null>(
    null,
  );
  const [drawerIdeaId, setDrawerIdeaId] = useState<string | null>(null);

  const noticeTimerRef = useRef<number | null>(null);
  const saveCanvasTimerRef = useRef<number | null>(null);

  const showNotice = useCallback((msg: string) => {
    setNotice(msg);
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setNotice(''), 3500);
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
      if (saveCanvasTimerRef.current) window.clearTimeout(saveCanvasTimerRef.current);
    };
  }, []);

  const persistCanvasState = useCallback((nextState: IdeaCanvasState) => {
    saveCanvasFallbackState(nextState);
    if (saveCanvasTimerRef.current) window.clearTimeout(saveCanvasTimerRef.current);
    saveCanvasTimerRef.current = window.setTimeout(() => {
      void api.saveIdeaCanvas(nextState).catch((cause) => {
        setError(cause instanceof Error ? cause.message : String(cause));
      });
    }, 380);
  }, []);

  const loadAll = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError('');
    try {
      const [ideasRes, serverCanvas] = await Promise.all([
        api.ideas(),
        api.ideaCanvas().catch(() => null),
      ]);
      const loadedIdeas = Array.isArray(ideasRes?.ideas) ? ideasRes.ideas : [];
      setIdeas(loadedIdeas);

      let resolved = normalizeIdeaCanvasState(serverCanvas);
      if (!resolved || resolved.boards.length === 0) {
        const fallback = loadCanvasFallbackState();
        if (fallback && fallback.boards.length > 0) {
          resolved = fallback;
        } else {
          const seeded = seedDefaultBoard(loadedIdeas);
          resolved = {
            version: 1,
            activeBoardId: seeded.id,
            boards: [seeded],
          };
        }
        void api.saveIdeaCanvas(resolved).catch(() => {});
      }
      if (!resolved.boards.some((b) => b.id === resolved!.activeBoardId)) {
        resolved = { ...resolved, activeBoardId: resolved.boards[0]?.id ?? '' };
      }
      setCanvasState(resolved);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll(false);
  }, [loadAll]);

  useEffect(() => {
    const onIdeasUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<{ source?: string }>).detail;
      if (detail?.source === 'web') return;
      void loadAll(true);
    };
    window.addEventListener('readx:ideas-updated', onIdeasUpdated);
    return () => window.removeEventListener('readx:ideas-updated', onIdeasUpdated);
  }, [loadAll]);

  useEffect(() => {
    if (!prefill) return;
    setEditingIdea(null);
    setPendingDropPoint(null);
    setDefaultPaperKey(prefill.evidence[0]?.paperKey || documents[0]?.key || '');
    setComposerInitial({
      ...EMPTY_IDEA_FORM,
      question: prefill.question,
      observation: prefill.observation,
      hypothesis: prefill.hypothesis,
      method: prefill.method,
      experiment: prefill.experiment,
      evidence: prefill.evidence
        .map((item) => ({ ...item, id: createEvidenceID() }))
        .slice(0, 8),
    });
    setComposerOpen(true);
    showNotice('已从知识图谱带入问题线索与原文依据，保存前请补充和核对。');
    onConsumePrefill?.();
  }, [prefill, onConsumePrefill, documents, showNotice]);

  const docByKey = useMemo(
    () => new Map(documents.map((doc) => [doc.key, doc])),
    [documents],
  );

  const activeBoard = useMemo<IdeaCanvasBoard | null>(() => {
    if (!canvasState || canvasState.boards.length === 0) return null;
    return (
      canvasState.boards.find((b) => b.id === canvasState.activeBoardId) ??
      canvasState.boards[0] ??
      null
    );
  }, [canvasState]);

  const updateCanvasState = useCallback(
    (updater: (prev: IdeaCanvasState) => IdeaCanvasState) => {
      setCanvasState((prev) => {
        if (!prev) return prev;
        const next = updater(prev);
        persistCanvasState(next);
        return next;
      });
    },
    [persistCanvasState],
  );

  const handleChangeActiveBoard = useCallback(
    (updater: (prev: IdeaCanvasBoard) => IdeaCanvasBoard) => {
      updateCanvasState((state) => {
        const targetId =
          state.boards.find((b) => b.id === state.activeBoardId)?.id ??
          state.boards[0]?.id;
        if (!targetId) return state;
        return {
          ...state,
          boards: state.boards.map((board) =>
            board.id === targetId
              ? { ...updater(board), updatedAt: new Date().toISOString() }
              : board,
          ),
        };
      });
    },
    [updateCanvasState],
  );

  const startNewIdea = useCallback(
    (opts?: { point?: { x: number; y: number }; paperDoc?: DocumentSummary }) => {
      setEditingIdea(null);
      setPendingDropPoint(opts?.point ?? null);
      setDefaultPaperKey(opts?.paperDoc?.key ?? documents[0]?.key ?? '');
      setComposerInitial(
        opts?.paperDoc
          ? {
              ...EMPTY_IDEA_FORM,
              evidence: [
                {
                  id: createEvidenceID(),
                  paperKey: opts.paperDoc.key,
                  paperTitle: opts.paperDoc.title || opts.paperDoc.key,
                  origin: '个人笔记',
                  page: null,
                  excerpt: `围绕《${opts.paperDoc.title}》衍生的研究问题`,
                },
              ],
            }
          : EMPTY_IDEA_FORM,
      );
      setComposerOpen(true);
      setError('');
    },
    [documents],
  );

  const startEditIdea = useCallback(
    (idea: ResearchIdea) => {
      setEditingIdea(idea);
      setPendingDropPoint(null);
      setDefaultPaperKey(documents[0]?.key ?? '');
      setComposerInitial({
        question: idea.question,
        observation: idea.observation,
        hypothesis: idea.hypothesis,
        method: idea.method,
        experiment: idea.experiment,
        status: idea.status,
        evidence: idea.evidence ?? [],
      });
      setComposerOpen(true);
      setError('');
    },
    [documents],
  );

  const handleComposerSubmit = async (form: IdeaFormState) => {
    setError('');
    setSavingIdea(true);
    try {
      if (editingIdea) {
        const updated = await api.updateIdea(editingIdea.id, form);
        setIdeas((cur) => cur.map((item) => (item.id === updated.id ? updated : item)));
        showNotice('已更新研究想法');
      } else {
        const created = await api.createIdea(form);
        setIdeas((cur) => [created, ...cur]);
        const currentBoard = activeBoard;
        const hasStatusRegion = currentBoard?.nodes.some(
          (n) => n.kind === 'status_region' && (n.status ?? 'Idea') === created.status,
        );
        if (currentBoard && (pendingDropPoint || !hasStatusRegion)) {
          const drop = pendingDropPoint ?? { x: 120, y: 120 };
          handleChangeActiveBoard((board) => ({
            ...board,
            nodes: [
              ...board.nodes,
              {
                id: createCanvasId('idea'),
                kind: 'idea',
                ideaId: created.id,
                x: drop.x,
                y: drop.y,
                width: CARD_WIDTH,
                height: CARD_HEIGHT,
              },
            ],
          }));
        }
        showNotice('已创建并同步至研究画布');
      }
      setComposerOpen(false);
      setEditingIdea(null);
      setPendingDropPoint(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSavingIdea(false);
    }
  };

  const handleStatusChange = async (idea: ResearchIdea, status: IdeaStatus): Promise<boolean> => {
    setError('');
    try {
      const updated = await api.updateIdea(idea.id, { status });
      setIdeas((cur) => cur.map((item) => (item.id === idea.id ? updated : item)));
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    }
  };

  const handleDeleteIdea = async (idea: ResearchIdea) => {
    setError('');
    try {
      await api.deleteIdea(idea.id);
      setIdeas((cur) => cur.filter((item) => item.id !== idea.id));
      if (drawerIdeaId === idea.id) setDrawerIdeaId(null);
      updateCanvasState((state) => ({
        ...state,
        boards: state.boards.map((board) => ({
          ...board,
          nodes: board.nodes
            .filter((n) => !(n.kind === 'idea' && n.ideaId === idea.id))
            .map((n) =>
              n.kind === 'custom_region'
                ? { ...n, memberIds: (n.memberIds ?? []).filter((id) => id !== idea.id) }
                : n,
            ),
        })),
      }));
      showNotice('已彻底删除研究想法');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const handleAskLingshuIdea = useCallback((idea: ResearchIdea) => {
    const title = idea.question || idea.hypothesis || '未命名研究想法';
    askLingshuFromWorkbench(
      `请围绕我的研究想法「${title}」（ID: ${idea.id}，当前状态：${idea.status}${idea.hypothesis ? `，假设：${idea.hypothesis}` : ''}${idea.method ? `，方法：${idea.method}` : ''}），调用 library_manage(action="search") 在本地文献库中检索最相关的论文页码证据，并通过 workbench_manage(action="update_idea", ideaId="${idea.id}", paperKeys=[...]) 自动挂接原文依据、完善实验设计方案。`,
    );
  }, []);

  const handlePromoteToGroup = useCallback(
    async (idea: ResearchIdea) => {
      setError('');
      setPromotingId(idea.id);
      try {
        const res = await api.promoteIdeaToGroup({ ideaId: idea.id, autoStart: false });
        if (res?.idea) {
          setIdeas((cur) => cur.map((item) => (item.id === res.idea.id ? res.idea : item)));
        }
        void loadAll(true);
        showNotice(`已立项创建课题群「${res.group?.name || idea.question}」，正在打开 ReadX Lab…`);
        if (res?.groupId) {
          const prefill = `我们刚从研究工作台立项了想法「${idea.question || idea.hypothesis}」（已写入 plan/seed_idea.md），请先审阅立项种子方案并给出第一阶段推进计划。`;
          try {
            if (window.opener && !window.opener.closed) {
              window.opener.dispatchEvent(
                new CustomEvent('readx:open-lab-group', {
                  detail: { groupId: res.groupId, prefill },
                }),
              );
              window.opener.focus();
              return;
            }
          } catch {
            /* ignore cross-window error */
          }
          window.dispatchEvent(
            new CustomEvent('readx:open-lab-group', {
              detail: { groupId: res.groupId, prefill },
            }),
          );
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setPromotingId(null);
      }
    },
    [loadAll, showNotice],
  );

  const copyText = useCallback(
    async (text: string, label: string) => {
      try {
        await navigator.clipboard?.writeText(text);
        showNotice(`已复制${label}`);
      } catch {
        setError('复制到剪贴板失败');
      }
    },
    [showNotice],
  );

  const countsByStatus = useMemo(() => {
    const counts: Record<IdeaStatus, number> = {
      Idea: 0,
      Planned: 0,
      Running: 0,
      Adopted: 0,
      Rejected: 0,
    };
    for (const idea of ideas) {
      if (idea.status in counts) counts[idea.status] += 1;
    }
    return counts;
  }, [ideas]);

  const visibleIdeas = useMemo(
    () => filterResearchIdeas(ideas, statusFilter, query),
    [ideas, statusFilter, query],
  );

  const drawerIdea = useMemo(
    () => (drawerIdeaId ? ideas.find((i) => i.id === drawerIdeaId) ?? null : null),
    [drawerIdeaId, ideas],
  );

  return (
    <div className="flex flex-1 min-h-0 h-full flex-col bg-surface">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-line bg-surface px-5 py-2.5">
        <div className="flex min-w-0 items-center gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="m-0 text-sm font-semibold text-ink">研究想法与空间画布</h2>
              <span className="rounded-full bg-surface-sunk px-2 py-0.5 font-mono text-[11px] text-ink-muted">
                {ideas.length} 想法
              </span>
            </div>
            <p className="m-0 hidden text-[11px] text-ink-faint sm:block">
              问题 → 观察 → 假设 → 方法 → 实验；支持分组分区、便利贴、文献锚点、灵枢自动挂接证据与一键课题群立项
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {activeBoard && canvasState ? (
            <div className="flex items-center gap-1 rounded-lg border border-line bg-canvas px-2 py-1 text-xs">
              <Icon name="map" size={13} className="text-accent" />
              <RxSelect
                aria-label="切换当前画板"
                className="border-0 bg-transparent text-xs font-medium text-ink outline-none cursor-pointer"
                value={activeBoard.id}
                onChange={(e) => {
                  const id = e.target.value;
                  updateCanvasState((s) => ({ ...s, activeBoardId: id }));
                  setViewMode('canvas');
                }}
              >
                {canvasState.boards.map((board) => (
                  <option key={board.id} value={board.id}>
                    {board.name}
                  </option>
                ))}
              </RxSelect>
            </div>
          ) : null}

          <Segmented
            ariaLabel="研究想法视图切换"
            value={viewMode}
            onChange={setViewMode}
            options={[
              { value: 'canvas', label: '空间画布' },
              {
                value: 'boards',
                label: canvasState ? `全部画板 (${canvasState.boards.length})` : '全部画板',
              },
              { value: 'list', label: '清单列表' },
            ]}
          />

          <Button
            variant="secondary"
            size="sm"
            title="让灵枢结合本地文献库头脑风暴研究想法并自动带页码证据排入空间画布"
            onClick={() =>
              askLingshuFromWorkbench(
                '请先用 library_manage 查看我近期在读的论文，再结合我现有的研究想法（workbench_manage list_ideas），帮我头脑风暴 1-2 个具有创新点且可验证的研究想法，调用 workbench_manage(action="add_idea", paperKeys=[...]) 自动挂接原文页码证据并落入空间画布。',
              )
            }
          >
            <Icon name="sparkles" size={13} />
            <span>灵枢孵化</span>
          </Button>

          <Button variant="primary" size="sm" onClick={() => startNewIdea()}>
            <Icon name="plus" size={14} />
            <span>新建想法</span>
          </Button>
        </div>
      </header>

      {error ? (
        <p role="alert" className="mx-5 mt-2 mb-0 shrink-0 rounded-lg bg-bad-soft px-3 py-1.5 text-xs text-bad">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="mx-5 mt-2 mb-0 shrink-0 rounded-lg bg-good-soft px-3 py-1.5 text-xs text-good">
          {notice}
        </p>
      ) : null}

      {loading ? (
        <div className="flex flex-1 items-center justify-center text-xs text-ink-muted">
          正在加载研究想法与画布…
        </div>
      ) : viewMode === 'canvas' && activeBoard ? (
        <div className="relative min-h-0 flex-1 overflow-hidden">
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center text-xs text-ink-muted">
                正在初始化空间画布…
              </div>
            }
          >
            <IdeaCanvasView
              board={activeBoard}
              ideas={ideas}
              documents={documents}
              onChangeBoard={handleChangeActiveBoard}
              onNewIdeaAt={(point) => startNewIdea({ point })}
              onOpenIdeaDrawer={(id) => setDrawerIdeaId(id)}
              onStartEditIdea={startEditIdea}
              onUpdateIdeaStatus={handleStatusChange}
              onCopyIdeaText={copyText}
              onOpenAtPage={onOpenAtPage}
              onOpenDocument={onOpenDocument}
              onCreateIdeaFromPaper={(doc) => startNewIdea({ paperDoc: doc })}
              onNotice={showNotice}
              onError={setError}
            />
          </Suspense>
        </div>
      ) : viewMode === 'boards' && canvasState ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <IdeaCanvasBoardList
            boards={canvasState.boards}
            activeBoardId={canvasState.activeBoardId}
            onOpenBoard={(boardId) => {
              updateCanvasState((s) => ({ ...s, activeBoardId: boardId }));
              setViewMode('canvas');
            }}
            onCreateBoard={({ name, description, color }) => {
              const id = createCanvasId('board');
              const seeded = seedDefaultBoard([]);
              const board: IdeaCanvasBoard = {
                ...seeded,
                id,
                name,
                description,
                color,
                nodes: [
                  {
                    id: createCanvasId('custom_region'),
                    kind: 'custom_region',
                    title: '核心线索区',
                    color: color || 'accent',
                    gridColumns: 2,
                    memberIds: [],
                    x: 48,
                    y: 48,
                    width: 508,
                    height: 340,
                  },
                ],
                edges: [],
                updatedAt: new Date().toISOString(),
              };
              updateCanvasState((s) => ({
                ...s,
                activeBoardId: id,
                boards: [board, ...s.boards],
              }));
              setViewMode('canvas');
              showNotice(`已创建画板「${name}」`);
            }}
            onUpdateBoard={(boardId, patch) => {
              updateCanvasState((s) => ({
                ...s,
                boards: s.boards.map((b) =>
                  b.id === boardId
                    ? { ...b, ...patch, updatedAt: new Date().toISOString() }
                    : b,
                ),
              }));
              showNotice('已更新画板信息');
            }}
            onDeleteBoard={(boardId) => {
              updateCanvasState((s) => {
                const remaining = s.boards.filter((b) => b.id !== boardId);
                if (remaining.length === 0) {
                  const fallback = seedDefaultBoard(ideas);
                  return { ...s, activeBoardId: fallback.id, boards: [fallback] };
                }
                return {
                  ...s,
                  activeBoardId:
                    s.activeBoardId === boardId
                      ? remaining[0]?.id ?? s.activeBoardId
                      : s.activeBoardId,
                  boards: remaining,
                };
              });
              showNotice('已删除画板');
            }}
          />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="p-6 max-w-6xl mx-auto flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className={`px-3 py-1.5 rounded-full text-xs border cursor-pointer transition ${
                  statusFilter === ''
                    ? 'bg-accent text-on-accent border-accent'
                    : 'bg-surface border-line text-ink-muted hover:text-ink'
                }`}
                onClick={() => setStatusFilter('')}
              >
                全部 ({ideas.length})
              </button>
              {IDEA_STATUS_ORDER.map((status) => (
                <button
                  key={status}
                  type="button"
                  className={`px-3 py-1.5 rounded-full text-xs border cursor-pointer transition ${
                    statusFilter === status
                      ? 'bg-accent text-on-accent border-accent'
                      : 'bg-surface border-line text-ink-muted hover:text-ink'
                  }`}
                  onClick={() => setStatusFilter((cur) => (cur === status ? '' : status))}
                >
                  {IDEA_STATUS_META[status].label} ({countsByStatus[status]})
                </button>
              ))}
              <SearchInput
                value={query}
                onChange={setQuery}
                placeholder="检索问题、假设、实验或证据摘录…"
                className="ml-auto min-w-[220px]"
              />
            </div>

            {visibleIdeas.length === 0 ? (
              <div className="rounded-xl border border-dashed border-line p-8 text-center">
                <p className="text-sm font-medium text-ink m-0">
                  {ideas.length === 0 ? '还没有记录研究想法' : '当前筛选下没有匹配的想法'}
                </p>
                <p className="text-xs text-ink-faint m-0 mt-1">
                  可点击右上角「新建想法」，或在阅读器中划词后点击「存为想法」直接带页码证据入库。
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                {visibleIdeas.map((idea) => {
                  const meta = IDEA_STATUS_META[idea.status] ?? IDEA_STATUS_META.Idea;
                  return (
                    <article
                      key={idea.id}
                      className="rounded-xl border border-line bg-surface p-4 flex flex-col gap-3"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <span
                            className={`inline-block text-[11px] px-2 py-0.5 rounded-full border ${meta.badgeClass}`}
                          >
                            {meta.label}
                          </span>
                          <h3 className="text-sm font-semibold text-ink m-0 mt-1.5 leading-snug">
                            {idea.question || idea.hypothesis || '未命名研究想法'}
                          </h3>
                        </div>
                        <RxSelect
                          aria-label="更新想法状态"
                          className="rx-input text-xs py-1 px-2 w-[112px] shrink-0"
                          value={idea.status}
                          onChange={(e) =>
                            void handleStatusChange(idea, e.target.value as IdeaStatus)
                          }
                        >
                          {IDEA_STATUS_ORDER.map((status) => (
                            <option key={status} value={status}>
                              {IDEA_STATUS_META[status].label}
                            </option>
                          ))}
                        </RxSelect>
                      </div>

                      <div className="flex flex-col gap-1.5 text-xs text-ink-muted">
                        {idea.observation ? (
                          <p className="m-0">
                            <strong className="text-ink">观察：</strong>
                            {idea.observation}
                          </p>
                        ) : null}
                        {idea.hypothesis ? (
                          <p className="m-0">
                            <strong className="text-ink">假设：</strong>
                            {idea.hypothesis}
                          </p>
                        ) : null}
                        {idea.method ? (
                          <p className="m-0">
                            <strong className="text-ink">方法：</strong>
                            {idea.method}
                          </p>
                        ) : null}
                        {idea.experiment ? (
                          <p className="m-0 whitespace-pre-line">
                            <strong className="text-ink">实验：</strong>
                            {idea.experiment}
                          </p>
                        ) : null}
                      </div>

                      {idea.evidence?.length ? (
                        <div className="rounded-lg bg-surface-sunk/60 border border-line/70 p-2.5 flex flex-col gap-1.5">
                          <span className="text-[11px] font-medium text-ink-faint">
                            关联证据（{idea.evidence.length}）
                          </span>
                          {idea.evidence.map((ev) => {
                            const doc = ev.paperKey ? docByKey.get(ev.paperKey) : undefined;
                            return (
                              <div
                                key={ev.id}
                                className="text-xs flex flex-wrap items-baseline gap-1.5"
                              >
                                <span className="text-[11px] px-1.5 py-0.5 rounded bg-surface border border-line text-accent">
                                  {ev.origin}
                                  {ev.verifiedAt ? ' ✓' : ''}
                                </span>
                                {ev.paperKey && ev.page && onOpenAtPage ? (
                                  <button
                                    type="button"
                                    className="border-0 bg-transparent p-0 text-accent hover:underline font-medium cursor-pointer"
                                    onClick={() =>
                                      onOpenAtPage(
                                        ev.paperKey,
                                        ev.page!,
                                        ev.excerpt.slice(0, 32),
                                      )
                                    }
                                  >
                                    {ev.paperTitle || ev.paperKey} · P{ev.page}
                                  </button>
                                ) : doc ? (
                                  <button
                                    type="button"
                                    className="border-0 bg-transparent p-0 text-accent hover:underline font-medium cursor-pointer"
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
                        <div className="flex flex-wrap items-center gap-3">
                          <button
                            type="button"
                            className="border-0 bg-transparent p-0 text-accent hover:underline cursor-pointer inline-flex items-center gap-1 font-medium"
                            disabled={promotingId === idea.id}
                            onClick={() => void handlePromoteToGroup(idea)}
                          >
                            <Icon name="flask" size={12} />
                            <span>{promotingId === idea.id ? '立项中…' : '立项建群'}</span>
                          </button>
                          <button
                            type="button"
                            className="border-0 bg-transparent p-0 text-accent hover:underline cursor-pointer inline-flex items-center gap-1"
                            onClick={() => handleAskLingshuIdea(idea)}
                          >
                            <Icon name="sparkles" size={12} />
                            <span>交给灵枢</span>
                          </button>
                          <button
                            type="button"
                            className="border-0 bg-transparent p-0 text-ink-muted hover:text-ink cursor-pointer"
                            onClick={() => startEditIdea(idea)}
                          >
                            编辑 / 补充证据
                          </button>
                          <button
                            type="button"
                            className="border-0 bg-transparent p-0 text-ink-muted hover:text-ink cursor-pointer"
                            onClick={() => setDrawerIdeaId(idea.id)}
                          >
                            侧栏详情
                          </button>
                          <button
                            type="button"
                            className="border-0 bg-transparent p-0 text-ink-muted hover:text-ink cursor-pointer"
                            onClick={() =>
                              void copyText(
                                formatIdeaChecklistMarkdown(idea),
                                '实验清单 Markdown',
                              )
                            }
                          >
                            复制清单
                          </button>
                          <button
                            type="button"
                            className="border-0 bg-transparent p-0 text-ink-muted hover:text-ink cursor-pointer"
                            onClick={() =>
                              void copyText(formatIdeaLatexDraft(idea), 'LaTeX 草稿')
                            }
                          >
                            复制 LaTeX
                          </button>
                        </div>
                        <button
                          type="button"
                          className="border-0 bg-transparent p-0 text-bad hover:underline cursor-pointer"
                          onClick={() => void handleDeleteIdea(idea)}
                        >
                          删除
                        </button>
                      </footer>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      <IdeaComposerModal
        open={composerOpen}
        editing={Boolean(editingIdea)}
        saving={savingIdea}
        initialForm={composerInitial}
        documents={documents}
        defaultPaperKey={defaultPaperKey}
        error={error}
        onClose={() => {
          setComposerOpen(false);
          setEditingIdea(null);
          setPendingDropPoint(null);
        }}
        onSubmit={handleComposerSubmit}
      />

      <IdeaDetailDrawer
        idea={drawerIdea}
        documents={documents}
        onClose={() => setDrawerIdeaId(null)}
        onStatusChange={handleStatusChange}
        onEdit={(idea) => {
          setDrawerIdeaId(null);
          startEditIdea(idea);
        }}
        onDelete={handleDeleteIdea}
        onCopy={copyText}
        onOpenAtPage={onOpenAtPage}
        onOpenDocument={onOpenDocument}
        onPromoteToGroup={handlePromoteToGroup}
        onAskLingshu={handleAskLingshuIdea}
        promotingIdeaId={promotingId}
      />
    </div>
  );
}
