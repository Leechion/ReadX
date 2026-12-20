import { useMemo, useState } from 'react';
import type { IdeaCanvasBoard } from '../../../api/client';
import { AppDialog } from '../../AppDialog';
import { Icon } from '../../ui/Icon';
import { Button, SearchInput } from '../../ui/Primitives';
import { IdeaCanvasPreview } from './IdeaCanvasPreview';
import { ColorDot, ColorPalette, ColorWash } from './ideaCanvasSwatches';

export function IdeaCanvasBoardList({
  boards,
  activeBoardId,
  onOpenBoard,
  onCreateBoard,
  onUpdateBoard,
  onDeleteBoard,
}: {
  boards: readonly IdeaCanvasBoard[];
  activeBoardId: string;
  onOpenBoard: (boardId: string) => void;
  onCreateBoard: (input: { name: string; description: string; color: string }) => void;
  onUpdateBoard: (boardId: string, patch: { name: string; description: string; color: string }) => void;
  onDeleteBoard: (boardId: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [formTarget, setFormTarget] = useState<{ open: boolean; board: IdeaCanvasBoard | null }>({
    open: false,
    board: null,
  });
  const [nameDraft, setNameDraft] = useState('');
  const [descDraft, setDescDraft] = useState('');
  const [colorDraft, setColorDraft] = useState('accent');
  const [deleteTarget, setDeleteTarget] = useState<IdeaCanvasBoard | null>(null);

  const openCreate = () => {
    setNameDraft('');
    setDescDraft('');
    setColorDraft('accent');
    setFormTarget({ open: true, board: null });
  };

  const openEdit = (board: IdeaCanvasBoard) => {
    setNameDraft(board.name);
    setDescDraft(board.description ?? '');
    setColorDraft(board.color ?? '');
    setFormTarget({ open: true, board });
  };

  const visibleBoards = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return boards;
    return boards.filter(
      (b) =>
        b.name.toLowerCase().includes(q) ||
        (b.description ?? '').toLowerCase().includes(q),
    );
  }, [boards, query]);

  return (
    <div className="p-6 max-w-6xl mx-auto flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="m-0 text-base font-semibold text-ink">
            全部研究画板 ({boards.length})
          </h3>
          <p className="m-0 mt-0.5 text-xs text-ink-muted">
            每个画板可自由组合分组区域、研究想法卡片、文献锚点、便利贴与关系连线。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder="搜索画板名称或描述…"
            className="w-56"
          />
          <Button variant="primary" size="sm" onClick={openCreate}>
            <Icon name="plus" size={14} />
            <span>新建画板</span>
          </Button>
        </div>
      </div>

      {visibleBoards.length === 0 ? (
        <div className="rounded-xl border border-dashed border-line p-10 text-center text-xs text-ink-muted">
          没有匹配「{query.trim()}」的画板。
        </div>
      ) : (
        <div className="grid auto-rows-fr grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-4">
          {visibleBoards.map((board) => {
            const isActive = board.id === activeBoardId;
            return (
              <article
                key={board.id}
                className={`group relative flex flex-col overflow-hidden rounded-xl border bg-surface transition ${
                  isActive ? 'border-accent ring-1 ring-accent/30' : 'border-line hover:border-line-strong'
                }`}
              >
                <ColorWash color={board.color} className="rounded-xl" opacity={0.05} />
                <button
                  type="button"
                  onClick={() => onOpenBoard(board.id)}
                  className="relative flex flex-1 flex-col border-0 bg-transparent p-0 text-left cursor-pointer"
                >
                  <IdeaCanvasPreview
                    board={board}
                    className="h-32 w-full border-b border-line bg-canvas/70"
                  />
                  <div className="flex flex-1 flex-col gap-1 p-3">
                    <div className="flex items-center gap-1.5">
                      <ColorDot value={board.color} size={10} />
                      <span className="truncate text-sm font-semibold text-ink">
                        {board.name}
                      </span>
                      {isActive ? (
                        <span className="ml-auto rounded-full bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
                          当前
                        </span>
                      ) : null}
                    </div>
                    {board.description ? (
                      <p className="m-0 line-clamp-2 text-xs text-ink-muted">
                        {board.description}
                      </p>
                    ) : null}
                    <div className="mt-auto flex items-center justify-between pt-2 text-[11px] text-ink-faint font-mono">
                      <span>
                        {board.nodes.length} 节点 · {board.edges.length} 连线
                      </span>
                      <span>{(board.updatedAt || '').slice(0, 10)}</span>
                    </div>
                  </div>
                </button>
                <div className="relative flex items-center justify-end gap-1 border-t border-line/70 px-2.5 py-1.5">
                  <button
                    type="button"
                    className="rounded border-0 bg-transparent px-2 py-0.5 text-[11px] text-ink-muted cursor-pointer hover:bg-surface-hover hover:text-ink"
                    onClick={() => openEdit(board)}
                  >
                    编辑
                  </button>
                  {boards.length > 1 ? (
                    <button
                      type="button"
                      className="rounded border-0 bg-transparent px-2 py-0.5 text-[11px] text-bad cursor-pointer hover:bg-bad-soft"
                      onClick={() => setDeleteTarget(board)}
                    >
                      删除
                    </button>
                  ) : null}
                </div>
              </article>
            );
          })}

          {!query.trim() ? (
            <button
              type="button"
              onClick={openCreate}
              className="flex min-h-[210px] flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-line-strong bg-surface/50 text-xs text-ink-muted cursor-pointer transition hover:border-accent hover:bg-accent-soft/20 hover:text-accent"
            >
              <Icon name="plus" size={20} />
              <span>新建主题画板</span>
            </button>
          ) : null}
        </div>
      )}

      <AppDialog
        open={formTarget.open}
        onClose={() => setFormTarget({ open: false, board: null })}
        closeOnBackdrop
      >
        <div className="p-5 flex flex-col gap-3 w-[min(92vw,420px)]">
          <h3 className="m-0 text-base font-semibold text-ink">
            {formTarget.board ? '编辑画板信息' : '新建研究画板'}
          </h3>
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-ink-muted">画板名称</span>
            <input
              autoFocus
              type="text"
              className="rx-input"
              placeholder="如：稀疏视角重建消融实验、MICCAI 2027 投稿线索"
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-ink-muted">画板简介（可选）</span>
            <textarea
              rows={2}
              className="rx-input"
              placeholder="简要说明本画板聚焦的研究主线…"
              value={descDraft}
              onChange={(e) => setDescDraft(e.target.value)}
            />
          </label>
          <div className="flex flex-col gap-1 text-xs">
            <span className="text-ink-muted">主题色标</span>
            <ColorPalette value={colorDraft} onSelect={setColorDraft} />
          </div>
          <div className="flex items-center justify-end gap-2 pt-2">
            <Button variant="ghost" size="sm" onClick={() => setFormTarget({ open: false, board: null })}>
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={!nameDraft.trim()}
              onClick={() => {
                const payload = {
                  name: nameDraft.trim(),
                  description: descDraft.trim(),
                  color: colorDraft,
                };
                if (formTarget.board) onUpdateBoard(formTarget.board.id, payload);
                else onCreateBoard(payload);
                setFormTarget({ open: false, board: null });
              }}
            >
              {formTarget.board ? '保存' : '创建并进入'}
            </Button>
          </div>
        </div>
      </AppDialog>

      <AppDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        closeOnBackdrop
      >
        {deleteTarget ? (
          <div className="p-5 flex flex-col gap-3 w-[min(92vw,380px)]">
            <h3 className="m-0 text-base font-semibold text-ink">删除画板「{deleteTarget.name}」？</h3>
            <p className="m-0 text-xs leading-relaxed text-ink-muted">
              仅移除画板与便利贴布局，已入库的研究想法记录与库内文献不会被删除。
            </p>
            <div className="flex items-center justify-end gap-2 pt-2">
              <Button variant="ghost" size="sm" onClick={() => setDeleteTarget(null)}>
                取消
              </Button>
              <Button
                variant="danger"
                size="sm"
                onClick={() => {
                  onDeleteBoard(deleteTarget.id);
                  setDeleteTarget(null);
                }}
              >
                确认删除
              </Button>
            </div>
          </div>
        ) : null}
      </AppDialog>
    </div>
  );
}
