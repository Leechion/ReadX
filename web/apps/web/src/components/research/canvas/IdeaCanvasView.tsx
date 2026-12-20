import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Background,
  BackgroundVariant,
  ReactFlow,
  ReactFlowProvider,
  SelectionMode,
  ViewportPortal,
  getNodesBounds,
  getViewportForBounds,
  useReactFlow,
  type Connection,
  type Node,
  type NodeChange,
  type NodeTypes,
  type Viewport,
} from '@xyflow/react';
import type { DocumentSummary } from '@cbct/shared';
import { toBlob } from 'html-to-image';
import type {
  IdeaCanvasBoard,
  IdeaCanvasEdge,
  IdeaCanvasNode,
  IdeaStatus,
  ResearchIdea,
} from '../../../api/client';
import { downloadBlob } from '../../../lib/download';
import { AppDialog } from '../../AppDialog';
import { Button } from '../../ui/Primitives';
import { IdeaCanvasDock, IdeaCanvasViewportPanel } from './IdeaCanvasDock';
import { IdeaCanvasProvider, type IdeaCanvasContextValue } from './ideaCanvasContext';
import {
  BOARD_DOT_GAP,
  CARD_HEIGHT,
  CARD_WIDTH,
  REGION_PADDING,
  applyBoardDrop,
  columnsForRegionWidth,
  computeAlignment,
  computeDropHint,
  computeRegionMembers,
  createCanvasId,
  deriveIdeaFlowGraph,
  isRegionKind,
  packLayout,
  parseMemberNodeId,
  regionHeightForRows,
  regionWidthForColumns,
  rowsForRegionHeight,
  type AlignmentGuide,
  type CanvasDragSource,
  type CanvasDropHint,
  type CanvasRect,
  type IdeaCardData,
  type PinRect,
  type RegionRect,
} from './ideaCanvasModel';
import {
  loadCanvasExpandedCards,
  loadCanvasExpandedRegions,
  loadCanvasViewport,
  saveCanvasExpandedCards,
  saveCanvasExpandedRegions,
  saveCanvasViewport,
} from './ideaCanvasStorage';
import { IdeaCardNode } from './nodes/IdeaCardNode';
import { IdeaDetailNode } from './nodes/IdeaDetailNode';
import { NoteNode } from './nodes/NoteNode';
import { PaperNode } from './nodes/PaperNode';
import { RegionNode } from './nodes/RegionNode';
import { useCanvasMarqueeTextGuard } from './useCanvasMarqueeTextGuard';
import { useCanvasRightDragPan } from './useCanvasRightDragPan';
import './idea-canvas.css';

const NODE_TYPES = {
  region: RegionNode,
  ideaCard: IdeaCardNode,
  ideaDetail: IdeaDetailNode,
  note: NoteNode,
  paper: PaperNode,
} as unknown as NodeTypes;

const ALIGN_TOLERANCE_PX = 6;
const VIEWPORT_SAVE_DELAY_MS = 400;

function isEditingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function CanvasFlowInner({
  board,
  ideas,
  documents,
  onChangeBoard,
  onNewIdeaAt,
  onOpenIdeaDrawer,
  onStartEditIdea,
  onUpdateIdeaStatus,
  onCopyIdeaText,
  onOpenAtPage,
  onOpenDocument,
  onCreateIdeaFromPaper,
  onNotice,
  onError,
}: {
  board: IdeaCanvasBoard;
  ideas: readonly ResearchIdea[];
  documents: readonly DocumentSummary[];
  onChangeBoard: (updater: (prev: IdeaCanvasBoard) => IdeaCanvasBoard) => void;
  onNewIdeaAt: (point: { x: number; y: number }) => void;
  onOpenIdeaDrawer: (ideaId: string) => void;
  onStartEditIdea: (idea: ResearchIdea) => void;
  onUpdateIdeaStatus: (idea: ResearchIdea, status: IdeaStatus) => Promise<boolean>;
  onCopyIdeaText: (text: string, label: string) => Promise<void>;
  onOpenAtPage?: (key: string, page: number, query: string) => void;
  onOpenDocument: (id: string) => void;
  onCreateIdeaFromPaper: (doc: DocumentSummary) => void;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const { fitView } = useReactFlow();
  const surfaceRef = useRef<HTMLDivElement>(null);
  useCanvasRightDragPan(surfaceRef);
  useCanvasMarqueeTextGuard(surfaceRef);

  const [initialViewport] = useState(() => loadCanvasViewport(board.id));
  const [expandedRegions, setExpandedRegions] = useState<ReadonlySet<string>>(
    () => new Set(loadCanvasExpandedRegions(board.id)),
  );
  const [detailCards, setDetailCards] = useState<ReadonlySet<string>>(
    () => new Set(loadCanvasExpandedCards(board.id)),
  );
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [renamingRegionId, setRenamingRegionId] = useState<string | null>(null);
  const [overlay, setOverlay] = useState<ReadonlyMap<string, { x: number; y: number }>>(
    () => new Map(),
  );
  const [sizeOverlay, setSizeOverlay] = useState<
    ReadonlyMap<string, { width: number; height: number }>
  >(() => new Map());
  const [frozenMembers, setFrozenMembers] = useState<ReadonlyMap<string, string[]> | null>(
    null,
  );
  const [dragSource, setDragSource] = useState<{
    token: number;
    rfId: string;
    source: CanvasDragSource;
  } | null>(null);
  const [alignGuides, setAlignGuides] = useState<readonly AlignmentGuide[]>([]);
  const [exporting, setExporting] = useState(false);
  const [pendingNoteConfirm, setPendingNoteConfirm] = useState<{
    count: number;
    run: () => void;
  } | null>(null);

  const dragTokenRef = useRef(0);
  const draggedNodeIdsRef = useRef<ReadonlySet<string>>(new Set());
  const alignCandidatesRef = useRef<CanvasRect[]>([]);
  const alignPrimaryRef = useRef<{ id: string; width: number; height: number } | null>(null);
  const altHeldRef = useRef(false);
  const lastSnapRef = useRef<{ dx: number; dy: number }>({ dx: 0, dy: 0 });
  const zoomRef = useRef(initialViewport?.zoom ?? 1);
  const vpTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const sync = (e: KeyboardEvent) => {
      altHeldRef.current = e.altKey;
    };
    const clear = () => {
      altHeldRef.current = false;
    };
    window.addEventListener('keydown', sync);
    window.addEventListener('keyup', sync);
    window.addEventListener('blur', clear);
    return () => {
      window.removeEventListener('keydown', sync);
      window.removeEventListener('keyup', sync);
      window.removeEventListener('blur', clear);
      if (vpTimerRef.current) window.clearTimeout(vpTimerRef.current);
    };
  }, []);

  const derived = useMemo(
    () =>
      deriveIdeaFlowGraph({
        boardNodes: board.nodes,
        boardEdges: board.edges,
        ideas,
        documents,
        expandedRegions,
        detailCards,
        selectedIds,
        overlay,
        sizeOverlay,
        frozenMembers,
      }),
    [
      board.nodes,
      board.edges,
      ideas,
      documents,
      expandedRegions,
      detailCards,
      selectedIds,
      overlay,
      sizeOverlay,
      frozenMembers,
    ],
  );

  const derivedRef = useRef(derived);
  derivedRef.current = derived;
  const boardRef = useRef(board);
  boardRef.current = board;

  const setRegionExpanded = useCallback(
    (regionId: string, open: boolean) => {
      setExpandedRegions((prev) => {
        const next = new Set(prev);
        if (open) next.add(regionId);
        else next.delete(regionId);
        saveCanvasExpandedRegions(board.id, [...next]);
        return next;
      });
    },
    [board.id],
  );

  const setCardDetail = useCallback(
    (nodeId: string, open: boolean) => {
      setDetailCards((prev) => {
        const next = new Set(prev);
        if (open) next.add(nodeId);
        else next.delete(nodeId);
        saveCanvasExpandedCards(board.id, [...next]);
        return next;
      });
    },
    [board.id],
  );

  const addBoardNode = useCallback(
    (input: Omit<IdeaCanvasNode, 'id'>) => {
      const node: IdeaCanvasNode = {
        ...input,
        id: createCanvasId(input.kind),
      };
      onChangeBoard((cur) => ({
        ...cur,
        nodes: [...cur.nodes, node],
      }));
      setSelectedIds(new Set([node.id]));
    },
    [onChangeBoard],
  );

  const patchBoardNode = useCallback(
    (nodeId: string, patch: Partial<IdeaCanvasNode>) => {
      onChangeBoard((cur) => ({
        ...cur,
        nodes: cur.nodes.map((n) => (n.id === nodeId ? { ...n, ...patch } : n)),
      }));
    },
    [onChangeBoard],
  );

  const endNodeResize = useCallback(
    (nodeId: string, geometry: { x: number; y: number; width: number; height: number }) => {
      const existing = boardRef.current.nodes.find((n) => n.id === nodeId);
      const gridPatch =
        existing && isRegionKind(existing.kind)
          ? {
              gridColumns: columnsForRegionWidth(geometry.width),
              gridRows: rowsForRegionHeight(geometry.height),
            }
          : {};
      patchBoardNode(nodeId, { ...geometry, ...gridPatch });
      setOverlay((prev) => {
        if (!prev.has(nodeId)) return prev;
        const next = new Map(prev);
        next.delete(nodeId);
        return next;
      });
      setSizeOverlay((prev) => {
        if (!prev.has(nodeId)) return prev;
        const next = new Map(prev);
        next.delete(nodeId);
        return next;
      });
    },
    [patchBoardNode],
  );

  const deleteBoardNodes = useCallback(
    (nodeIds: string[], edgeIds: string[] = []) => {
      const nodeSet = new Set(nodeIds);
      const edgeSet = new Set(edgeIds);
      onChangeBoard((cur) => ({
        ...cur,
        nodes: cur.nodes.filter((n) => !nodeSet.has(n.id)),
        edges: cur.edges.filter(
          (e) => !edgeSet.has(e.id) && !nodeSet.has(e.source) && !nodeSet.has(e.target),
        ),
      }));
      setSelectedIds(new Set());
    },
    [onChangeBoard],
  );

  const deleteBoardNode = useCallback(
    (nodeId: string) => {
      const target = boardRef.current.nodes.find((n) => n.id === nodeId);
      if (target?.kind === 'note' && target.content?.trim()) {
        setPendingNoteConfirm({
          count: 1,
          run: () => deleteBoardNodes([nodeId]),
        });
        return;
      }
      deleteBoardNodes([nodeId]);
    },
    [deleteBoardNodes],
  );

  const detachMember = useCallback(
    (regionId: string, ideaId: string, opts?: { expand?: boolean }) => {
      const rect = derivedRef.current.regionRects.find((r) => r.nodeId === regionId);
      const x = rect ? rect.x + rect.width + 32 : 80;
      const y = rect ? rect.y : 80;
      const newNode: IdeaCanvasNode = {
        id: createCanvasId('idea'),
        kind: 'idea',
        ideaId,
        x,
        y,
        width: CARD_WIDTH,
        height: CARD_HEIGHT,
      };
      onChangeBoard((cur) => ({
        ...cur,
        nodes: [
          ...cur.nodes.map((n) =>
            n.id === regionId && n.kind === 'custom_region'
              ? { ...n, memberIds: (n.memberIds ?? []).filter((id) => id !== ideaId) }
              : n,
          ),
          newNode,
        ],
      }));
      if (opts?.expand) setCardDetail(newNode.id, true);
      setSelectedIds(new Set([newNode.id]));
    },
    [onChangeBoard, setCardDetail],
  );

  const removeMember = useCallback(
    (regionId: string, ideaId: string) => {
      onChangeBoard((cur) => ({
        ...cur,
        nodes: cur.nodes.map((n) =>
          n.id === regionId && n.kind === 'custom_region'
            ? { ...n, memberIds: (n.memberIds ?? []).filter((id) => id !== ideaId) }
            : n,
        ),
      }));
    },
    [onChangeBoard],
  );

  const handleNodesChange = useCallback((changes: NodeChange[]) => {
    let hasSelectionChange = false;
    for (const c of changes) {
      if (c.type === 'select') hasSelectionChange = true;
    }
    if (hasSelectionChange) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const c of changes) {
          if (c.type !== 'select') continue;
          if (c.selected) next.add(c.id);
          else next.delete(c.id);
        }
        return next;
      });
    }

    let snapDx = 0;
    let snapDy = 0;
    const primary = alignPrimaryRef.current;
    if (primary && !altHeldRef.current) {
      const lead = changes.find(
        (c) => c.type === 'position' && c.id === primary.id && c.dragging,
      );
      if (lead?.type === 'position' && lead.position) {
        const { dx, dy, guides } = computeAlignment(
          {
            x: lead.position.x,
            y: lead.position.y,
            width: primary.width,
            height: primary.height,
          },
          alignCandidatesRef.current,
          ALIGN_TOLERANCE_PX / Math.max(zoomRef.current, 0.05),
          BOARD_DOT_GAP,
        );
        snapDx = dx;
        snapDy = dy;
        lastSnapRef.current = { dx, dy };
        setAlignGuides((prev) => (prev.length === 0 && guides.length === 0 ? prev : guides));
      }
    } else if (primary && altHeldRef.current) {
      lastSnapRef.current = { dx: 0, dy: 0 };
      setAlignGuides((prev) => (prev.length === 0 ? prev : []));
    }

    setOverlay((prev) => {
      let next: Map<string, { x: number; y: number }> | null = null;
      for (const c of changes) {
        if (c.type !== 'position' || !c.position) continue;
        next ??= new Map(prev);
        const snap = c.dragging === true;
        next.set(c.id, {
          x: c.position.x + (snap ? snapDx : 0),
          y: c.position.y + (snap ? snapDy : 0),
        });
      }
      return next ?? prev;
    });

    const liveSizes: Array<[string, { width: number; height: number }]> = [];
    for (const c of changes) {
      if (c.type !== 'dimensions' || !c.dimensions || c.resizing !== true) continue;
      const existing = boardRef.current.nodes.find((n) => n.id === c.id);
      const isRegion = Boolean(existing && isRegionKind(existing.kind));
      liveSizes.push([
        c.id,
        isRegion
          ? {
              width: regionWidthForColumns(columnsForRegionWidth(c.dimensions.width)),
              height: regionHeightForRows(rowsForRegionHeight(c.dimensions.height)),
            }
          : c.dimensions,
      ]);
    }
    if (liveSizes.length > 0) {
      setSizeOverlay((prev) => {
        const next = new Map(prev);
        for (const [id, size] of liveSizes) next.set(id, size);
        return next;
      });
    }
  }, []);

  const beginDrag = useCallback((node: Node, draggedNodes: Node[]): number => {
    const moving = new Set(
      draggedNodes.length > 0 ? draggedNodes.map((n) => n.id) : [node.id],
    );
    draggedNodeIdsRef.current = moving;
    const candidates: CanvasRect[] = [];
    for (const n of derivedRef.current.nodes) {
      if (n.parentId || moving.has(n.id)) continue;
      candidates.push({
        x: n.position.x,
        y: n.position.y,
        width: n.width ?? 0,
        height: n.height ?? 0,
      });
    }
    alignCandidatesRef.current = candidates;
    const primary =
      draggedNodes.find((n) => n.id === node.id) ?? draggedNodes[0] ?? node;
    alignPrimaryRef.current = parseMemberNodeId(primary.id)
      ? null
      : {
          id: primary.id,
          width: primary.width ?? 0,
          height: primary.height ?? 0,
        };
    setAlignGuides([]);
    lastSnapRef.current = { dx: 0, dy: 0 };
    return ++dragTokenRef.current;
  }, []);

  const handleNodeDragStart = useCallback(
    (_e: unknown, node: Node, draggedNodes: Node[]) => {
      const token = beginDrag(node, draggedNodes);
      const member = parseMemberNodeId(node.id);
      if (member) {
        const reg = boardRef.current.nodes.find((n) => n.id === member.regionId);
        if (!reg) return;
        setDragSource({
          token,
          rfId: node.id,
          source: { kind: 'member', regionId: member.regionId, ideaId: member.ideaId },
        });
        const members = computeRegionMembers(reg, ideas);
        setFrozenMembers(new Map([[member.regionId, members.map((m) => m.id)]]));
        return;
      }
      if (node.type !== 'ideaCard') return;
      const data = node.data as unknown as IdeaCardData;
      if (!data.pinNodeId || !data.idea) return;
      setDragSource({
        token,
        rfId: node.id,
        source: { kind: 'pin', nodeId: data.pinNodeId, ideaId: data.idea.id },
      });
    },
    [beginDrag, ideas],
  );

  const handleSelectionDragStart = useCallback(
    (_e: unknown, nodes: Node[]) => {
      const first = nodes[0];
      if (first) beginDrag(first, nodes);
    },
    [beginDrag],
  );

  const absoluteDragPosition = useCallback(
    (
      source: CanvasDragSource,
      relative: { x: number; y: number },
      regions: readonly RegionRect[],
    ) => {
      if (source.kind !== 'member') return relative;
      const rect = regions.find((r) => r.nodeId === source.regionId);
      return rect ? { x: rect.x + relative.x, y: rect.y + relative.y } : relative;
    },
    [],
  );

  const dropHint = useMemo<CanvasDropHint | null>(() => {
    if (!dragSource) return null;
    const relative = overlay.get(dragSource.rfId);
    if (!relative) return null;
    const abs = absoluteDragPosition(
      dragSource.source,
      relative,
      derived.regionRects,
    );
    return computeDropHint(dragSource.source, abs, derived.regionRects, derived.pinRects);
  }, [dragSource, overlay, derived.regionRects, derived.pinRects, absoluteDragPosition]);

  const dropTargetRegionId =
    dropHint?.type === 'region' || dropHint?.type === 'status'
      ? dropHint.regionId
      : null;

  const clearDragState = useCallback((nodeIds: string[], token: number) => {
    const superseded = dragTokenRef.current !== token;
    setOverlay((prev) => {
      if (prev.size === 0) return prev;
      const next = new Map(prev);
      for (const id of nodeIds) {
        if (superseded && draggedNodeIdsRef.current.has(id)) continue;
        next.delete(id);
      }
      return next;
    });
    if (superseded) return;
    setFrozenMembers(null);
    setDragSource(null);
    setAlignGuides([]);
    alignPrimaryRef.current = null;
    alignCandidatesRef.current = [];
  }, []);

  const snapForFinalPositions = useCallback((dragged: Node[]) => {
    const primary = alignPrimaryRef.current;
    if (!primary || !dragged.some((n) => n.id === primary.id)) {
      return { dx: 0, dy: 0 };
    }
    return lastSnapRef.current;
  }, []);

  const finishDragMoves = useCallback(
    (dragged: Node[], drop?: { source: CanvasDragSource; hint: CanvasDropHint }) => {
      const moveMap = new Map<string, { x: number; y: number }>();
      for (const n of dragged) {
        if (!n.parentId) moveMap.set(n.id, n.position);
      }
      onChangeBoard((cur) => ({
        ...cur,
        ...applyBoardDrop(cur.nodes, cur.edges, moveMap, drop),
      }));
    },
    [onChangeBoard],
  );

  const handleNodeDragStop = useCallback(
    async (_e: unknown, node: Node, draggedNodes: Node[]) => {
      const token = dragTokenRef.current;
      const raw = draggedNodes.length > 0 ? draggedNodes : [node];
      const snap = snapForFinalPositions(raw);
      const dragged =
        snap.dx === 0 && snap.dy === 0
          ? raw
          : raw.map((n) => ({
              ...n,
              position: { x: n.position.x + snap.dx, y: n.position.y + snap.dy },
            }));
      const grabbed = dragged.find((n) => n.id === node.id) ?? node;
      const source =
        dragSource?.rfId === node.id && dragSource.token === token
          ? dragSource.source
          : null;

      const finalPos = new Map(dragged.map((n) => [n.id, n.position]));
      const regions: RegionRect[] = derivedRef.current.regionRects.map((r) => {
        const moved = finalPos.get(r.nodeId);
        return moved ? { ...r, x: moved.x, y: moved.y } : r;
      });
      const pins: PinRect[] = derivedRef.current.pinRects.map((p) => {
        const moved = finalPos.get(p.nodeId);
        return moved ? { ...p, x: moved.x, y: moved.y } : p;
      });

      const hint = source
        ? computeDropHint(
            source,
            absoluteDragPosition(source, grabbed.position, regions),
            regions,
            pins,
          )
        : null;

      try {
        let dropPayload = source && hint ? { source, hint } : undefined;
        if (source && hint?.type === 'status') {
          const idea = ideas.find((item) => item.id === source.ideaId);
          if (idea && idea.status !== hint.status) {
            const updated = await onUpdateIdeaStatus(idea, hint.status);
            if (!updated) {
              // Status update failed: keep the loose pin intact rather than deleting it.
              dropPayload = undefined;
            }
          }
        }
        finishDragMoves(dragged, dropPayload);
      } catch (cause) {
        finishDragMoves(dragged);
        onError(cause instanceof Error ? cause.message : '更新想法状态失败');
      } finally {
        clearDragState(
          dragged.map((n) => n.id),
          token,
        );
      }
    },
    [
      dragSource,
      snapForFinalPositions,
      absoluteDragPosition,
      finishDragMoves,
      ideas,
      onUpdateIdeaStatus,
      onError,
      clearDragState,
    ],
  );

  const handleSelectionDragStop = useCallback(
    (_e: unknown, nodes: Node[]) => {
      const token = dragTokenRef.current;
      const snap = snapForFinalPositions(nodes);
      const dragged =
        snap.dx === 0 && snap.dy === 0
          ? nodes
          : nodes.map((n) => ({
              ...n,
              position: { x: n.position.x + snap.dx, y: n.position.y + snap.dy },
            }));
      finishDragMoves(dragged);
      clearDragState(
        nodes.map((n) => n.id),
        token,
      );
    },
    [snapForFinalPositions, finishDragMoves, clearDragState],
  );

  const handleNodeDoubleClick = useCallback(
    (_e: React.MouseEvent, node: Node) => {
      if (node.type !== 'ideaCard') return;
      const data = node.data as unknown as IdeaCardData;
      if (!data.idea) return;
      if (data.pinNodeId) setCardDetail(data.pinNodeId, true);
      else if (data.regionId) detachMember(data.regionId, data.idea.id, { expand: true });
    },
    [setCardDetail, detachMember],
  );

  const handleConnect = useCallback(
    (conn: Connection) => {
      if (!conn.source || !conn.target || conn.source === conn.target) return;
      const edge: IdeaCanvasEdge = {
        id: createCanvasId('edge'),
        source: conn.source,
        target: conn.target,
        sourceHandle: conn.sourceHandle ?? undefined,
        targetHandle: conn.targetHandle ?? undefined,
        kind: 'inspires',
      };
      onChangeBoard((cur) => ({
        ...cur,
        edges: [...cur.edges, edge],
      }));
    },
    [onChangeBoard],
  );

  const selectedNodes = useMemo(
    () => derived.nodes.filter((n) => n.selected),
    [derived.nodes],
  );
  const selectedEdges = useMemo(
    () => derived.edges.filter((e) => e.selected),
    [derived.edges],
  );

  const selectionSummary = useMemo(() => {
    const ideaIds: string[] = [];
    const consumeNodeIds: string[] = [];
    const deletableNodeIds: string[] = [];
    const writtenNoteIds: string[] = [];

    for (const n of selectedNodes) {
      if (!n.parentId) deletableNodeIds.push(n.id);
      if (n.type === 'note') {
        const dbNode = board.nodes.find((item) => item.id === n.id);
        if (dbNode?.content?.trim()) writtenNoteIds.push(n.id);
        continue;
      }
      if (n.type === 'ideaCard' || n.type === 'ideaDetail') {
        const data = n.data as unknown as IdeaCardData;
        if (data.idea) {
          ideaIds.push(data.idea.id);
          if (data.pinNodeId) consumeNodeIds.push(data.pinNodeId);
        }
      }
    }
    return {
      ideaIds: [...new Set(ideaIds)],
      consumeNodeIds,
      deletableNodeIds,
      edgeIds: selectedEdges.map((e) => e.id),
      writtenNoteIds,
    };
  }, [selectedNodes, selectedEdges, board.nodes]);

  const handleDeleteSelection = useCallback(() => {
    const { deletableNodeIds, edgeIds, writtenNoteIds } = selectionSummary;
    if (deletableNodeIds.length === 0 && edgeIds.length === 0) return;
    if (writtenNoteIds.length > 0) {
      setPendingNoteConfirm({
        count: writtenNoteIds.length,
        run: () => deleteBoardNodes(deletableNodeIds, edgeIds),
      });
      return;
    }
    deleteBoardNodes(deletableNodeIds, edgeIds);
  }, [selectionSummary, deleteBoardNodes]);

  const handleGroupSelection = useCallback(() => {
    if (selectionSummary.ideaIds.length === 0) return;
    const bounds = getNodesBounds(selectedNodes);
    const cols = Math.max(
      1,
      Math.min(6, columnsForRegionWidth(bounds.width + REGION_PADDING * 2)),
    );
    const rows = Math.max(1, Math.ceil(selectionSummary.ideaIds.length / cols));
    const regionId = createCanvasId('custom_region');
    const consumeSet = new Set(selectionSummary.consumeNodeIds);
    onChangeBoard((cur) => ({
      ...cur,
      nodes: [
        ...cur.nodes.filter((n) => !consumeSet.has(n.id)),
        {
          id: regionId,
          kind: 'custom_region',
          title: '研究主题分区',
          memberIds: selectionSummary.ideaIds,
          gridColumns: cols,
          x: Math.round(bounds.x - REGION_PADDING),
          y: Math.round(bounds.y - REGION_PADDING),
          width: regionWidthForColumns(cols),
          height: regionHeightForRows(rows),
        },
      ],
      edges: cur.edges.filter(
        (e) => !consumeSet.has(e.source) && !consumeSet.has(e.target),
      ),
    }));
    setSelectedIds(new Set([regionId]));
  }, [selectionSummary, selectedNodes, onChangeBoard]);

  const handleAutoArrange = useCallback(() => {
    const moves = packLayout(board.nodes, derived.renderedSizes);
    if (moves.length === 0) return;
    const moveMap = new Map(moves.map((m) => [m.id, m]));
    onChangeBoard((cur) => ({
      ...cur,
      nodes: cur.nodes.map((n) => {
        const m = moveMap.get(n.id);
        return m ? { ...n, x: m.x, y: m.y } : n;
      }),
    }));
    window.requestAnimationFrame(() => void fitView({ padding: 0.14, duration: 220 }));
    onNotice('已自动整齐排版画布元素');
  }, [board.nodes, derived.renderedSizes, onChangeBoard, fitView, onNotice]);

  const handleExportPng = useCallback(async () => {
    const surface = surfaceRef.current;
    if (!surface || derived.nodes.length === 0) return;
    setExporting(true);
    try {
      const topNodes = derived.nodes.filter((n) => !n.parentId);
      const bounds = getNodesBounds(topNodes.length > 0 ? topNodes : derived.nodes);
      const pad = 48;
      const width = Math.max(600, Math.min(3200, Math.ceil(bounds.width + pad * 2)));
      const height = Math.max(400, Math.min(2400, Math.ceil(bounds.height + pad * 2)));
      const vp = getViewportForBounds(bounds, width, height, 0.2, 2, 0.08);
      const viewportEl = surface.querySelector('.react-flow__viewport') as HTMLElement | null;
      if (!viewportEl) throw new Error('画布尚未就绪');

      const exportOptions = {
        width,
        height,
        backgroundColor:
          getComputedStyle(surface).getPropertyValue('--color-canvas').trim() || '#F6F7F4',
        style: {
          width: `${width}px`,
          height: `${height}px`,
          transform: `translate(${vp.x}px, ${vp.y}px) scale(${vp.zoom})`,
        },
        filter: (el: Element) =>
          !(el instanceof HTMLElement && el.hasAttribute('data-canvas-export-skip')),
      };
      let blob: Blob | null = null;
      try {
        blob = await toBlob(viewportEl, exportOptions);
      } catch {
        // Retry without embedding webfonts when strict CSP or offline fonts block fetch.
        blob = await toBlob(viewportEl, { ...exportOptions, skipFonts: true });
      }
      if (!blob) throw new Error('未能生成 PNG 图像');
      const safeName = board.name.replace(/[\\/:*?"<>|]+/g, '-') || 'idea-canvas';
      downloadBlob(blob, `${safeName}.png`);
      onNotice('已导出研究画布 PNG');
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : '导出 PNG 失败');
    } finally {
      setExporting(false);
    }
  }, [derived.nodes, board.name, onNotice, onError]);

  const pinAllUnpinnedIdeas = useCallback(() => {
    const list = derived.unpinnedIdeas;
    if (list.length === 0) return;
    let maxY = 48;
    for (const n of board.nodes) {
      const size = derived.renderedSizes.get(n.id);
      maxY = Math.max(maxY, n.y + (size?.height ?? n.height) + 48);
    }
    const startY = Math.round(maxY / BOARD_DOT_GAP) * BOARD_DOT_GAP;
    const cols = 4;
    const added: IdeaCanvasNode[] = list.map((idea, idx) => ({
      id: createCanvasId('idea'),
      kind: 'idea',
      ideaId: idea.id,
      x: 48 + (idx % cols) * (CARD_WIDTH + 24),
      y: startY + Math.floor(idx / cols) * (CARD_HEIGHT + 24),
      width: CARD_WIDTH,
      height: CARD_HEIGHT,
    }));
    onChangeBoard((cur) => ({
      ...cur,
      nodes: [...cur.nodes, ...added],
    }));
    onNotice(`已将 ${added.length} 条研究想法卡片平铺到画布`);
  }, [derived.unpinnedIdeas, derived.renderedSizes, board.nodes, onChangeBoard, onNotice]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditingTarget(e.target)) return;
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selectionSummary.deletableNodeIds.length > 0 || selectionSummary.edgeIds.length > 0) {
          e.preventDefault();
          handleDeleteSelection();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectionSummary, handleDeleteSelection]);

  const contextValue = useMemo<IdeaCanvasContextValue>(
    () => ({
      expandedRegions,
      setRegionExpanded,
      detailCards,
      setCardDetail,
      selectedIdeaIds: derived.selectedIdeaIds,
      dropTargetRegionId,
      renamingRegionId,
      setRenamingRegionId,
      patchBoardNode,
      endNodeResize,
      deleteBoardNode,
      detachMember,
      removeMember,
      openIdeaDrawer: onOpenIdeaDrawer,
      startEditIdea: onStartEditIdea,
      updateIdeaStatus: onUpdateIdeaStatus,
      copyIdeaText: onCopyIdeaText,
      openAtPage: onOpenAtPage,
      openDocument: onOpenDocument,
      createIdeaFromPaper: onCreateIdeaFromPaper,
    }),
    [
      expandedRegions,
      setRegionExpanded,
      detailCards,
      setCardDetail,
      derived.selectedIdeaIds,
      dropTargetRegionId,
      renamingRegionId,
      patchBoardNode,
      endNodeResize,
      deleteBoardNode,
      detachMember,
      removeMember,
      onOpenIdeaDrawer,
      onStartEditIdea,
      onUpdateIdeaStatus,
      onCopyIdeaText,
      onOpenAtPage,
      onOpenDocument,
      onCreateIdeaFromPaper,
    ],
  );

  return (
    <IdeaCanvasProvider value={contextValue}>
      <div ref={surfaceRef} className="idea-canvas-surface">
        <ReactFlow
          nodes={derived.nodes}
          edges={derived.edges}
          nodeTypes={NODE_TYPES}
          defaultViewport={initialViewport}
          fitView={!initialViewport}
          fitViewOptions={{ padding: 0.14 }}
          minZoom={0.25}
          maxZoom={2}
          panOnDrag={[]}
          panOnScroll
          zoomOnScroll
          selectionOnDrag
          selectionMode={SelectionMode.Partial}
          multiSelectionKeyCode={['Meta', 'Control', 'Shift']}
          onNodesChange={handleNodesChange}
          onEdgesChange={(changes) => {
            let changed = false;
            for (const c of changes) {
              if (c.type === 'select') changed = true;
            }
            if (changed) {
              setSelectedIds((prev) => {
                const next = new Set(prev);
                for (const c of changes) {
                  if (c.type !== 'select') continue;
                  if (c.selected) next.add(c.id);
                  else next.delete(c.id);
                }
                return next;
              });
            }
          }}
          onNodeDragStart={handleNodeDragStart}
          onNodeDragStop={handleNodeDragStop}
          onSelectionDragStart={handleSelectionDragStart}
          onSelectionDragStop={handleSelectionDragStop}
          onNodeDoubleClick={handleNodeDoubleClick}
          onConnect={handleConnect}
          onMoveEnd={(_e, vp: Viewport) => {
            zoomRef.current = vp.zoom;
            if (vpTimerRef.current) window.clearTimeout(vpTimerRef.current);
            vpTimerRef.current = window.setTimeout(() => {
              saveCanvasViewport(board.id, vp);
            }, VIEWPORT_SAVE_DELAY_MS);
          }}
        >
          <Background
            variant={BackgroundVariant.Dots}
            gap={BOARD_DOT_GAP}
            size={1.4}
            className="canvas-dots"
          />

          <ViewportPortal>
            {alignGuides.map((g, idx) =>
              g.axis === 'x' ? (
                <div
                  key={`gx-${idx}`}
                  className="pointer-events-none absolute border-l border-dashed border-accent/70"
                  style={{
                    left: g.at,
                    top: g.from,
                    height: Math.max(1, g.to - g.from),
                  }}
                />
              ) : (
                <div
                  key={`gy-${idx}`}
                  className="pointer-events-none absolute border-t border-dashed border-accent/70"
                  style={{
                    top: g.at,
                    left: g.from,
                    width: Math.max(1, g.to - g.from),
                  }}
                />
              ),
            )}

            {dropHint?.type === 'merge' ? (
              <div
                className="pointer-events-none absolute rounded-2xl border-2 border-dashed border-accent bg-accent/10"
                style={{
                  left: dropHint.rect.x,
                  top: dropHint.rect.y,
                  width: dropHint.rect.width,
                  height: dropHint.rect.height,
                }}
              />
            ) : null}
          </ViewportPortal>

          {derived.unpinnedIdeas.length > 0 ? (
            <div className="react-flow__panel top left" data-canvas-export-skip="">
              <div className="flex items-center gap-2 rounded-full border border-line-strong bg-surface/95 px-3 py-1.5 text-xs shadow-sm backdrop-blur-sm">
                <span className="text-ink-muted">
                  还有 <strong className="text-ink">{derived.unpinnedIdeas.length}</strong> 条想法未出现在当前画板
                </span>
                <button
                  type="button"
                  className="rounded-full border-0 bg-accent-soft px-2.5 py-0.5 text-xs font-medium text-accent cursor-pointer hover:bg-accent hover:text-on-accent transition-colors"
                  onClick={pinAllUnpinnedIdeas}
                >
                  全部铺开到画布
                </button>
              </div>
            </div>
          ) : null}

          <IdeaCanvasDock
            ideas={ideas}
            documents={documents}
            selectedNodes={selectedNodes}
            selectedEdges={selectedEdges}
            selectedIdeaCount={selectionSummary.ideaIds.length}
            exporting={exporting}
            exportDisabled={derived.nodes.length === 0}
            onAddNode={addBoardNode}
            onNewIdeaAt={onNewIdeaAt}
            onFitView={() => void fitView({ padding: 0.14, duration: 220 })}
            onAutoArrange={handleAutoArrange}
            onExportPng={() => void handleExportPng()}
            onGroupSelection={handleGroupSelection}
            onDeleteSelection={handleDeleteSelection}
            onUpdateEdgeLabel={(edgeId, label) => {
              onChangeBoard((cur) => ({
                ...cur,
                edges: cur.edges.map((e) => (e.id === edgeId ? { ...e, label } : e)),
              }));
            }}
          />
          <IdeaCanvasViewportPanel />
        </ReactFlow>

        <AppDialog
          open={Boolean(pendingNoteConfirm)}
          onClose={() => setPendingNoteConfirm(null)}
          closeOnBackdrop
        >
          {pendingNoteConfirm ? (
            <div className="p-5 flex flex-col gap-3 w-[min(92vw,360px)]">
              <h3 className="m-0 text-base font-semibold text-ink">
                删除包含文字的便利贴？
              </h3>
              <p className="m-0 text-xs text-ink-muted">
                当前选中包含 {pendingNoteConfirm.count} 条已书写内容的便利贴，删除后无法撤销。
              </p>
              <div className="flex items-center justify-end gap-2 pt-2">
                <Button variant="ghost" size="sm" onClick={() => setPendingNoteConfirm(null)}>
                  取消
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  onClick={() => {
                    pendingNoteConfirm.run();
                    setPendingNoteConfirm(null);
                  }}
                >
                  确认删除
                </Button>
              </div>
            </div>
          ) : null}
        </AppDialog>
      </div>
    </IdeaCanvasProvider>
  );
}

export function IdeaCanvasView(props: {
  board: IdeaCanvasBoard;
  ideas: readonly ResearchIdea[];
  documents: readonly DocumentSummary[];
  onChangeBoard: (updater: (prev: IdeaCanvasBoard) => IdeaCanvasBoard) => void;
  onNewIdeaAt: (point: { x: number; y: number }) => void;
  onOpenIdeaDrawer: (ideaId: string) => void;
  onStartEditIdea: (idea: ResearchIdea) => void;
  onUpdateIdeaStatus: (idea: ResearchIdea, status: IdeaStatus) => Promise<boolean>;
  onCopyIdeaText: (text: string, label: string) => Promise<void>;
  onOpenAtPage?: (key: string, page: number, query: string) => void;
  onOpenDocument: (id: string) => void;
  onCreateIdeaFromPaper: (doc: DocumentSummary) => void;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  return (
    <ReactFlowProvider>
      <CanvasFlowInner key={props.board.id} {...props} />
    </ReactFlowProvider>
  );
}
