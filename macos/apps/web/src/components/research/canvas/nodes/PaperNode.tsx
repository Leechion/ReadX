import { memo } from 'react';
import { Handle, NodeResizer, Position, type Node, type NodeProps } from '@xyflow/react';
import { Icon } from '../../../ui/Icon';
import { useIdeaCanvasView } from '../ideaCanvasContext';
import type { PaperNodeData } from '../ideaCanvasModel';
import { ColorWash } from '../ideaCanvasSwatches';

export type PaperFlowNode = Node<PaperNodeData, 'paper'>;

export const PaperNode = memo(function PaperNode({
  data,
  selected,
}: NodeProps<PaperFlowNode>) {
  const { dbNode, doc } = data;
  const { endNodeResize, openDocument, createIdeaFromPaper, deleteBoardNode } =
    useIdeaCanvasView();

  const title = doc?.title || dbNode.title || dbNode.paperKey || '未关联文献';
  const subtitle = [doc?.authors, doc?.year].filter(Boolean).join(' · ');

  return (
    <div
      className={`canvas-board-units relative flex h-full w-full flex-col overflow-hidden rounded-xl border bg-surface px-3 py-2.5 transition-colors ${
        selected
          ? 'border-accent ring-2 ring-accent/25'
          : 'border-line-strong hover:border-ink-faint'
      }`}
      onDoubleClick={(e) => {
        e.stopPropagation();
        if (doc) openDocument(doc.id);
      }}
    >
      <Handle id="top" type="target" position={Position.Top} className="idea-node-handle" />
      <Handle id="right" type="source" position={Position.Right} className="idea-node-handle" />
      <Handle id="bottom" type="source" position={Position.Bottom} className="idea-node-handle" />
      <Handle id="left" type="target" position={Position.Left} className="idea-node-handle" />

      <NodeResizer
        isVisible={Boolean(selected)}
        minWidth={190}
        minHeight={104}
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

      <ColorWash color={dbNode.color} className="rounded-xl" opacity={0.1} />

      <div className="relative flex items-center justify-between gap-1.5 text-[11px] font-medium text-accent">
        <span className="inline-flex items-center gap-1">
          <Icon name="book" size={12} />
          <span>文献锚点</span>
        </span>
        {doc ? (
          <div className="nodrag flex items-center gap-1">
            <button
              type="button"
              className="rounded border-0 bg-surface-sunk px-1.5 py-0.5 text-[10px] text-ink-muted cursor-pointer hover:bg-accent-soft hover:text-accent"
              onClick={(e) => {
                e.stopPropagation();
                createIdeaFromPaper(doc);
              }}
              title="围绕该文献衍生研究想法"
            >
              + 想法
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="nodrag rounded border-0 bg-transparent px-1 py-0.5 text-[10px] text-bad cursor-pointer hover:bg-bad-soft"
            onClick={() => deleteBoardNode(dbNode.id)}
          >
            移除
          </button>
        )}
      </div>

      <h4 className="relative m-0 mt-1.5 line-clamp-2 text-[12.5px] font-semibold leading-snug text-ink">
        {title}
      </h4>

      <div className="relative mt-auto flex items-center justify-between gap-2 pt-1 text-[10px] text-ink-faint">
        <span className="min-w-0 truncate">{subtitle || dbNode.paperKey}</span>
        {doc ? (
          <button
            type="button"
            className="nodrag shrink-0 border-0 bg-transparent p-0 text-[10px] text-accent cursor-pointer hover:underline"
            onClick={(e) => {
              e.stopPropagation();
              openDocument(doc.id);
            }}
          >
            阅读 ↗
          </button>
        ) : null}
      </div>
    </div>
  );
});
