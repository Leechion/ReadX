import { memo, useState } from 'react';
import { Handle, NodeResizer, Position, type Node, type NodeProps } from '@xyflow/react';
import { IDEA_STATUS_META } from '../../../../lib/researchIdeas';
import { Icon } from '../../../ui/Icon';
import { useIdeaCanvasView } from '../ideaCanvasContext';
import type { RegionNodeData } from '../ideaCanvasModel';
import { REGION_FOOTER_HEIGHT, REGION_HEADER_HEIGHT } from '../ideaCanvasModel';
import { ColorWash } from '../ideaCanvasSwatches';

export type RegionFlowNode = Node<RegionNodeData, 'region'>;

export const RegionNode = memo(function RegionNode({
  data,
  selected,
}: NodeProps<RegionFlowNode>) {
  const { dbNode, memberTotal, visibleCount, runningCount } = data;
  const {
    expandedRegions,
    setRegionExpanded,
    renamingRegionId,
    setRenamingRegionId,
    dropTargetRegionId,
    patchBoardNode,
    endNodeResize,
  } = useIdeaCanvasView();

  const [draft, setDraft] = useState<string | null>(null);

  const fallbackName =
    dbNode.kind === 'status_region'
      ? IDEA_STATUS_META[dbNode.status ?? 'Idea']?.label ?? '状态分组'
      : '主题分区';
  const name = dbNode.title?.trim() || fallbackName;

  const collapsed = Boolean(dbNode.collapsed);
  const expanded = expandedRegions.has(dbNode.id);
  const hiddenCount = expanded ? 0 : Math.max(0, memberTotal - visibleCount);
  const editing = renamingRegionId === dbNode.id;
  const dropTarget = dropTargetRegionId === dbNode.id;

  const stored = dbNode.title ?? '';
  const draftValue = draft ?? stored;

  const endRename = () => {
    setRenamingRegionId(null);
    setDraft(null);
  };

  const commitRename = () => {
    endRename();
    const next = draftValue.trim();
    if (next !== stored) {
      patchBoardNode(dbNode.id, { title: next });
    }
  };

  return (
    <div
      className={`canvas-board-units relative flex h-full w-full flex-col border transition-colors ${
        collapsed ? 'rounded-full' : 'rounded-2xl'
      } ${
        dropTarget
          ? 'border-accent bg-accent/5 ring-2 ring-accent/40'
          : selected
            ? 'border-accent bg-surface/85 ring-2 ring-accent/25'
            : 'border-line-strong bg-surface/75 hover:border-ink-faint'
      }`}
    >
      <Handle id="top" type="target" position={Position.Top} className="idea-node-handle" />
      <Handle id="right" type="source" position={Position.Right} className="idea-node-handle" />
      <Handle id="bottom" type="source" position={Position.Bottom} className="idea-node-handle" />
      <Handle id="left" type="target" position={Position.Left} className="idea-node-handle" />

      <ColorWash
        color={dbNode.color}
        opacity={0.09}
        className={collapsed ? 'rounded-full' : 'rounded-2xl'}
      />

      <NodeResizer
        isVisible={Boolean(selected) && !collapsed}
        minWidth={260}
        minHeight={180}
        lineClassName="!border-accent/50"
        handleClassName="!size-2 !rounded-sm !border-accent !bg-surface"
        onResizeEnd={(_e, params) =>
          endNodeResize(dbNode.id, {
            width: params.width,
            height: params.height,
            x: params.x,
            y: params.y,
          })
        }
      />

      <div
        className={`relative flex shrink-0 items-center gap-1.5 px-3 ${!collapsed ? 'pt-2.5' : ''}`}
        style={{ height: REGION_HEADER_HEIGHT }}
      >
        <Icon
          name={dbNode.kind === 'status_region' ? 'layers' : 'sparkles'}
          size={14}
          className="text-ink-muted"
        />
        {editing ? (
          <input
            autoFocus
            value={draftValue}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitRename}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitRename();
              if (e.key === 'Escape') {
                e.stopPropagation();
                endRename();
              }
            }}
            placeholder={fallbackName}
            className="nodrag min-w-0 flex-1 rounded-md border border-line-strong bg-surface px-1.5 py-0.5 text-[13px] font-semibold text-ink outline-none focus:border-accent"
          />
        ) : (
          <span
            className="min-w-0 flex-1 truncate text-[13px] font-semibold text-ink"
            onDoubleClick={(e) => {
              e.stopPropagation();
              setRenamingRegionId(dbNode.id);
            }}
            title="双击重命名分区"
          >
            {name}
          </span>
        )}

        <span className="shrink-0 font-mono text-[11px] text-ink-faint">
          {memberTotal}
        </span>

        {runningCount > 0 ? (
          <span
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-accent-soft px-1.5 py-px font-mono text-[10px] font-medium text-accent"
            title={`${runningCount} 项正在实验`}
          >
            <span className="size-1.5 rounded-full bg-accent motion-safe:animate-pulse" />
            {runningCount}
          </span>
        ) : null}
      </div>

      {!collapsed ? (
        <div className="relative flex min-h-0 flex-1 flex-col justify-end">
          {memberTotal === 0 ? (
            <div className="flex flex-1 items-center justify-center px-4 text-center text-[12px] text-ink-faint">
              {dbNode.kind === 'status_region'
                ? `暂无「${fallbackName}」想法`
                : '将散落的研究想法卡片拖入此分区即可归组'}
            </div>
          ) : null}

          {hiddenCount > 0 || expanded ? (
            <div
              className="flex shrink-0 items-center justify-center px-3"
              style={{ height: REGION_FOOTER_HEIGHT }}
            >
              <button
                type="button"
                className="nodrag inline-flex items-center gap-1 rounded-full border border-line bg-surface/90 px-2.5 py-0.5 text-[11px] font-medium text-ink-muted cursor-pointer transition-colors hover:border-line-strong hover:text-ink"
                onClick={() => setRegionExpanded(dbNode.id, !expanded)}
              >
                <Icon name={expanded ? 'up' : 'down'} size={12} />
                <span>{expanded ? '收起多余卡片' : `展开其余 ${hiddenCount} 项`}</span>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});
