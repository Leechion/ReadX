import { memo } from 'react';
import { Handle, NodeResizer, Position, type Node, type NodeProps } from '@xyflow/react';
import {
  formatIdeaChecklistMarkdown,
  formatIdeaLatexDraft,
  IDEA_STATUS_META,
  IDEA_STATUS_ORDER,
} from '../../../../lib/researchIdeas';
import type { IdeaStatus } from '../../../../api/client';
import { Icon } from '../../../ui/Icon';
import { RxSelect } from '../../../ui/Primitives';
import { useIdeaCanvasView } from '../ideaCanvasContext';
import {
  DETAIL_CARD_HEIGHT,
  DETAIL_CARD_WIDTH,
  DRAG_HANDLE_CLASS,
  type IdeaCardData,
} from '../ideaCanvasModel';
import { ColorWash } from '../ideaCanvasSwatches';

export type IdeaDetailFlowNode = Node<IdeaCardData, 'ideaDetail'>;

export const IdeaDetailNode = memo(function IdeaDetailNode({
  data,
  selected,
}: NodeProps<IdeaDetailFlowNode>) {
  const {
    setCardDetail,
    endNodeResize,
    openIdeaDrawer,
    startEditIdea,
    updateIdeaStatus,
    copyIdeaText,
    openAtPage,
    openDocument,
  } = useIdeaCanvasView();

  const { idea, pinNodeId, color } = data;
  if (!idea || !pinNodeId) return null;

  return (
    <div
      className={`canvas-board-units relative flex h-full w-full flex-col overflow-hidden rounded-2xl border bg-surface shadow-md transition-colors ${
        selected ? 'border-accent ring-2 ring-accent/25' : 'border-line-strong'
      }`}
    >
      <Handle id="top" type="target" position={Position.Top} className="idea-node-handle" />
      <Handle id="right" type="source" position={Position.Right} className="idea-node-handle" />
      <Handle id="bottom" type="source" position={Position.Bottom} className="idea-node-handle" />
      <Handle id="left" type="target" position={Position.Left} className="idea-node-handle" />

      <ColorWash color={color} className="rounded-2xl" opacity={0.07} />

      <NodeResizer
        isVisible={Boolean(selected)}
        minWidth={Math.round(DETAIL_CARD_WIDTH * 0.78)}
        minHeight={Math.round(DETAIL_CARD_HEIGHT * 0.7)}
        lineClassName="!border-accent/50"
        handleClassName="!size-2 !rounded-sm !border-accent !bg-surface"
        onResizeEnd={(_e, params) =>
          endNodeResize(pinNodeId, {
            width: params.width,
            height: params.height,
            x: params.x,
            y: params.y,
          })
        }
      />

      <header
        className={`${DRAG_HANDLE_CLASS} relative flex shrink-0 items-center justify-between gap-2 border-b border-line bg-surface-sunk/60 px-3.5 py-2 cursor-grab active:cursor-grabbing`}
      >
        <div className="flex min-w-0 items-center gap-2">
          <RxSelect
            aria-label="更新想法状态"
            className="nodrag rounded-md border border-line bg-surface px-2 py-0.5 text-[11px] font-medium text-ink outline-none focus:border-accent"
            value={idea.status}
            onChange={(e) => void updateIdeaStatus(idea, e.target.value as IdeaStatus)}
          >
            {IDEA_STATUS_ORDER.map((status) => (
              <option key={status} value={status}>
                {IDEA_STATUS_META[status].label}
              </option>
            ))}
          </RxSelect>
          <span className="truncate text-[11px] text-ink-faint">拖拽顶栏移动</span>
        </div>
        <div className="nodrag flex shrink-0 items-center gap-1">
          <button
            type="button"
            className="inline-flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-ink-muted cursor-pointer hover:bg-surface-hover hover:text-ink"
            onClick={() => openIdeaDrawer(idea.id)}
            title="在侧栏打开"
            aria-label="在侧栏打开"
          >
            <Icon name="panel" size={13} />
          </button>
          <button
            type="button"
            className="inline-flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-ink-muted cursor-pointer hover:bg-surface-hover hover:text-ink"
            onClick={() => startEditIdea(idea)}
            title="编辑想法与证据"
            aria-label="编辑想法与证据"
          >
            <Icon name="pen" size={13} />
          </button>
          <button
            type="button"
            className="inline-flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-ink-muted cursor-pointer hover:bg-surface-hover hover:text-ink"
            onClick={() => setCardDetail(pinNodeId, false)}
            title="收起为紧凑卡片"
            aria-label="收起为紧凑卡片"
          >
            <Icon name="minimize" size={13} />
          </button>
        </div>
      </header>

      <div className="nodrag nowheel relative min-h-0 flex-1 overflow-y-auto px-4 py-3 text-[12px] leading-relaxed text-ink select-text flex flex-col gap-2.5">
        <h3 className="m-0 text-[14px] font-semibold leading-snug text-ink">
          {idea.question || idea.hypothesis || '未命名研究想法'}
        </h3>

        {idea.observation ? (
          <p className="m-0 text-ink-soft">
            <strong className="text-ink">观察：</strong>
            {idea.observation}
          </p>
        ) : null}
        {idea.hypothesis ? (
          <p className="m-0 text-ink-soft">
            <strong className="text-ink">假设：</strong>
            {idea.hypothesis}
          </p>
        ) : null}
        {idea.method ? (
          <p className="m-0 text-ink-soft">
            <strong className="text-ink">方法：</strong>
            {idea.method}
          </p>
        ) : null}
        {idea.experiment ? (
          <p className="m-0 whitespace-pre-line text-ink-soft">
            <strong className="text-ink">实验：</strong>
            {idea.experiment}
          </p>
        ) : null}

        {idea.evidence?.length ? (
          <div className="mt-1 flex flex-col gap-1.5 rounded-lg border border-line bg-surface-sunk/60 p-2.5">
            <span className="text-[11px] font-medium text-ink-faint">
              关联证据（{idea.evidence.length}）
            </span>
            {idea.evidence.map((ev) => (
              <div key={ev.id} className="flex flex-wrap items-baseline gap-1.5 text-[11px]">
                <span className="rounded border border-line bg-surface px-1.5 py-0.5 text-accent">
                  {ev.origin}
                  {ev.verifiedAt ? ' ✓' : ''}
                </span>
                {ev.paperKey && ev.page && openAtPage ? (
                  <button
                    type="button"
                    className="border-0 bg-transparent p-0 font-medium text-accent cursor-pointer hover:underline"
                    onClick={() => openAtPage(ev.paperKey, ev.page!, ev.excerpt.slice(0, 32))}
                  >
                    {ev.paperTitle || ev.paperKey} · P{ev.page}
                  </button>
                ) : ev.paperKey ? (
                  <button
                    type="button"
                    className="border-0 bg-transparent p-0 font-medium text-accent cursor-pointer hover:underline"
                    onClick={() => openDocument(ev.paperKey)}
                  >
                    {ev.paperTitle || ev.paperKey}
                  </button>
                ) : null}
                <span className="text-ink-muted">“{ev.excerpt}”</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      <footer className="nodrag relative flex shrink-0 items-center justify-between gap-2 border-t border-line bg-surface-sunk/40 px-3.5 py-2 text-[11px]">
        <div className="flex items-center gap-3">
          <button
            type="button"
            className="border-0 bg-transparent p-0 text-ink-muted cursor-pointer hover:text-ink"
            onClick={() => void copyIdeaText(formatIdeaChecklistMarkdown(idea), '实验清单 Markdown')}
          >
            复制清单
          </button>
          <button
            type="button"
            className="border-0 bg-transparent p-0 text-ink-muted cursor-pointer hover:text-ink"
            onClick={() => void copyIdeaText(formatIdeaLatexDraft(idea), 'LaTeX 草稿')}
          >
            复制 LaTeX
          </button>
        </div>
        <button
          type="button"
          className="border-0 bg-transparent p-0 font-medium text-accent cursor-pointer hover:underline"
          onClick={() => startEditIdea(idea)}
        >
          编辑 / 补充证据
        </button>
      </footer>
    </div>
  );
});
