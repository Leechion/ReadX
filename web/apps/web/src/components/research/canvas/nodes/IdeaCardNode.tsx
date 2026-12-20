import { memo } from 'react';
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { IDEA_STATUS_META } from '../../../../lib/researchIdeas';
import { Icon } from '../../../ui/Icon';
import { useIdeaCanvasView } from '../ideaCanvasContext';
import type { IdeaCardData } from '../ideaCanvasModel';
import { ColorWash } from '../ideaCanvasSwatches';

export type IdeaCardFlowNode = Node<IdeaCardData, 'ideaCard'>;

const STATUS_DOT: Record<string, string> = {
  Idea: 'bg-ink-faint',
  Planned: 'bg-warn',
  Running: 'bg-accent',
  Adopted: 'bg-good',
  Rejected: 'bg-bad',
};

export const IdeaCardNode = memo(function IdeaCardNode({
  data,
  selected,
}: NodeProps<IdeaCardFlowNode>) {
  const { selectedIdeaIds, deleteBoardNode, openIdeaDrawer } = useIdeaCanvasView();
  const { idea, ideaId, pinNodeId, color } = data;

  if (!idea) {
    return (
      <div className="canvas-board-units flex h-full w-full flex-col items-start justify-between overflow-hidden rounded-xl border border-dashed border-line-strong bg-surface/70 p-3 opacity-80">
        <div className="flex items-center gap-1.5 text-ink-muted">
          <Icon name="unlink" size={14} />
          <span className="text-[12px]">关联的研究想法已被删除</span>
        </div>
        {pinNodeId ? (
          <button
            type="button"
            className="nodrag inline-flex items-center gap-1 rounded-md border-0 bg-transparent px-1.5 py-1 text-[11px] text-bad cursor-pointer hover:bg-bad-soft"
            onClick={() => deleteBoardNode(pinNodeId)}
          >
            <Icon name="trash" size={12} />
            <span>从画布移除</span>
          </button>
        ) : null}
      </div>
    );
  }

  const meta = IDEA_STATUS_META[idea.status] ?? IDEA_STATUS_META.Idea;
  const running = idea.status === 'Running';
  const mirrored = !selected && selectedIdeaIds.has(ideaId);
  const evCount = idea.evidence?.length ?? 0;
  const verifiedCount = idea.evidence?.filter((ev) => Boolean(ev.verifiedAt)).length ?? 0;
  const snippet = idea.hypothesis || idea.method || idea.observation || '';
  const firstPaper = idea.evidence?.find((ev) => ev.paperTitle || ev.paperKey);

  return (
    <div
      className={`canvas-board-units relative flex h-full w-full flex-col overflow-hidden rounded-xl border bg-surface px-3 py-2.5 transition-colors ${
        running ? 'ring-1 ring-accent/35' : ''
      } ${
        selected
          ? 'border-accent ring-2 ring-accent/25'
          : mirrored
            ? 'border-accent/60 ring-2 ring-accent/15'
            : 'border-line-strong hover:border-ink-faint'
      }`}
    >
      <Handle id="top" type="target" position={Position.Top} className="idea-node-handle" />
      <Handle id="right" type="source" position={Position.Right} className="idea-node-handle" />
      <Handle id="bottom" type="source" position={Position.Bottom} className="idea-node-handle" />
      <Handle id="left" type="target" position={Position.Left} className="idea-node-handle" />

      <ColorWash color={color} className="rounded-xl" opacity={0.08} />

      <div className="relative flex h-4 shrink-0 items-center justify-between gap-1.5">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-ink-muted">
          <span
            className={`size-1.5 rounded-full ${STATUS_DOT[idea.status] ?? 'bg-ink-faint'} ${
              running ? 'motion-safe:animate-pulse' : ''
            }`}
          />
          <span>{meta.label}</span>
        </span>
        <div className="flex items-center gap-1">
          {evCount > 0 ? (
            <span
              className={`rounded-full px-1.5 py-px font-mono text-[10px] ${
                verifiedCount > 0
                  ? 'bg-good-soft text-good'
                  : 'bg-surface-sunk text-ink-muted'
              }`}
              title={verifiedCount > 0 ? `含 ${verifiedCount} 条已核验原文证据` : `${evCount} 条关联证据`}
            >
              {verifiedCount > 0 ? `✓ ${evCount}` : `${evCount} 证`}
            </span>
          ) : null}
          <button
            type="button"
            className="nodrag inline-flex size-5 items-center justify-center rounded border-0 bg-transparent text-ink-faint cursor-pointer hover:bg-surface-hover hover:text-ink"
            onClick={(e) => {
              e.stopPropagation();
              openIdeaDrawer(idea.id);
            }}
            title="在侧栏查看详情"
            aria-label="在侧栏查看详情"
          >
            <Icon name="panel" size={12} />
          </button>
        </div>
      </div>

      <h4 className="relative m-0 mt-1.5 line-clamp-2 text-[13px] font-semibold leading-snug text-ink">
        {idea.question || idea.hypothesis || '未命名研究想法'}
      </h4>

      {snippet ? (
        <p className="relative m-0 mt-1 line-clamp-2 text-[11px] leading-relaxed text-ink-muted">
          {snippet}
        </p>
      ) : null}

      <div className="relative mt-auto flex items-center justify-between gap-2 pt-1 text-[10px] text-ink-faint">
        <span className="min-w-0 truncate">
          {firstPaper ? firstPaper.paperTitle || firstPaper.paperKey : '双击展开卡片'}
        </span>
        <span className="shrink-0 font-mono">
          {(idea.updatedAt || idea.createdAt || '').slice(5, 10)}
        </span>
      </div>
    </div>
  );
});
