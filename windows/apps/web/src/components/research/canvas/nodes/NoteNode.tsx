import { memo, useEffect, useRef, useState } from 'react';
import { Handle, NodeResizer, Position, type Node, type NodeProps } from '@xyflow/react';
import { useIdeaCanvasView } from '../ideaCanvasContext';
import type { NoteNodeData } from '../ideaCanvasModel';
import { ColorWash } from '../ideaCanvasSwatches';

export type NoteFlowNode = Node<NoteNodeData, 'note'>;

export const NoteNode = memo(function NoteNode({
  data,
  selected,
}: NodeProps<NoteFlowNode>) {
  const { dbNode } = data;
  const { patchBoardNode, endNodeResize } = useIdeaCanvasView();
  const [draft, setDraft] = useState(dbNode.content ?? '');
  const [editing, setEditing] = useState(false);
  const [lastRemote, setLastRemote] = useState(dbNode.content ?? '');

  const remote = dbNode.content ?? '';
  if (remote !== lastRemote) {
    setLastRemote(remote);
    if (!editing) setDraft(remote);
  }

  const pendingRef = useRef<{
    text: string;
    nodeId: string;
    patch: typeof patchBoardNode;
  } | null>(null);

  const commit = () => {
    setEditing(false);
    pendingRef.current = null;
    if (draft !== (dbNode.content ?? '')) {
      patchBoardNode(dbNode.id, { content: draft });
    }
  };

  const edit = (text: string) => {
    setDraft(text);
    pendingRef.current =
      text === (dbNode.content ?? '')
        ? null
        : { text, nodeId: dbNode.id, patch: patchBoardNode };
  };

  useEffect(
    () => () => {
      const pending = pendingRef.current;
      if (pending) pending.patch(pending.nodeId, { content: pending.text });
    },
    [],
  );

  return (
    <div
      className={`canvas-board-units relative flex h-full w-full flex-col rounded-xl border bg-surface transition-colors ${
        selected
          ? 'border-accent ring-2 ring-accent/25'
          : 'border-line-strong hover:border-ink-faint'
      }`}
      onDoubleClick={(e) => {
        e.stopPropagation();
        setEditing(true);
      }}
    >
      <Handle id="top" type="target" position={Position.Top} className="idea-node-handle" />
      <Handle id="right" type="source" position={Position.Right} className="idea-node-handle" />
      <Handle id="bottom" type="source" position={Position.Bottom} className="idea-node-handle" />
      <Handle id="left" type="target" position={Position.Left} className="idea-node-handle" />

      <NodeResizer
        isVisible={Boolean(selected)}
        minWidth={150}
        minHeight={96}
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

      <ColorWash color={dbNode.color} className="rounded-xl" opacity={0.12} />

      {editing ? (
        <textarea
          autoFocus
          value={draft}
          onChange={(e) => edit(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              e.currentTarget.blur();
              return;
            }
            e.stopPropagation();
          }}
          placeholder="记录公式草图、假设追问或审稿人视角…"
          className="nodrag nowheel relative min-h-0 flex-1 resize-none rounded-xl border-0 bg-transparent p-3 text-[13px] leading-relaxed text-ink outline-none select-text placeholder:text-ink-faint"
        />
      ) : (
        <div
          className={`relative min-h-0 flex-1 overflow-hidden p-3 text-[13px] leading-relaxed whitespace-pre-wrap ${
            draft ? 'text-ink' : 'text-ink-faint'
          }`}
        >
          {draft || '双击编辑便利贴…'}
        </div>
      )}
    </div>
  );
});
