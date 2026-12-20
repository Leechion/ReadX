import type { DocumentSummary } from '@cbct/shared';
import type { Edge, Node } from '@xyflow/react';
import type {
  IdeaCanvasBoard,
  IdeaCanvasEdge,
  IdeaCanvasNode,
  IdeaCanvasNodeKind,
  IdeaStatus,
  ResearchIdea,
} from '../../../api/client';

export const CARD_WIDTH = 236;
export const CARD_HEIGHT = 138;

export const DETAIL_CARD_WIDTH = 480;
export const DETAIL_CARD_HEIGHT = 400;

export const NOTE_W = 216;
export const NOTE_H = CARD_HEIGHT;

export const PAPER_W = 228;
export const PAPER_H = 124;

export const REGION_HEADER_HEIGHT = 40;
export const REGION_PADDING = 12;
export const CARD_GAP = 12;
export const REGION_COLLAPSED_HEIGHT = 40;
export const REGION_FOOTER_HEIGHT = 36;

export const REGION_DEFAULT_W = REGION_PADDING * 2 + CARD_WIDTH * 3 + CARD_GAP * 2;
export const REGION_DEFAULT_H =
  REGION_HEADER_HEIGHT + REGION_PADDING * 2 + CARD_HEIGHT * 2 + CARD_GAP;

export const BOARD_DOT_GAP = 24;
export const MAX_VISIBLE_MEMBERS = 24;

export const DRAG_HANDLE_CLASS = 'idea-card-drag-handle';
export const DRAG_HANDLE_SELECTOR = `.${DRAG_HANDLE_CLASS}`;

const MEMBER_PREFIX = 'member::';

export function isRegionKind(kind: IdeaCanvasNodeKind): boolean {
  return kind === 'status_region' || kind === 'custom_region';
}

export function memberNodeId(regionId: string, ideaId: string): string {
  return `${MEMBER_PREFIX}${regionId}::${ideaId}`;
}

export function parseMemberNodeId(
  rfId: string,
): { regionId: string; ideaId: string } | null {
  if (!rfId.startsWith(MEMBER_PREFIX)) return null;
  const rest = rfId.slice(MEMBER_PREFIX.length);
  const sep = rest.indexOf('::');
  if (sep <= 0) return null;
  const regionId = rest.slice(0, sep);
  const ideaId = rest.slice(sep + 2);
  if (!regionId || !ideaId) return null;
  return { regionId, ideaId };
}

export function regionWidthForColumns(columns: number): number {
  const n = Math.max(1, Math.round(columns));
  return REGION_PADDING * 2 + n * CARD_WIDTH + (n - 1) * CARD_GAP;
}

export function regionHeightForRows(rows: number): number {
  const n = Math.max(1, Math.round(rows));
  return (
    REGION_HEADER_HEIGHT +
    REGION_PADDING * 2 +
    n * CARD_HEIGHT +
    (n - 1) * CARD_GAP
  );
}

export function columnsForRegionWidth(width: number): number {
  const usable = Math.max(width - REGION_PADDING * 2, CARD_WIDTH);
  return Math.max(1, Math.floor((usable + CARD_GAP) / (CARD_WIDTH + CARD_GAP)));
}

export function rowsForRegionHeight(height: number): number {
  const usable = Math.max(height - REGION_HEADER_HEIGHT - REGION_PADDING * 2, CARD_HEIGHT);
  return Math.max(1, Math.floor((usable + CARD_GAP) / (CARD_HEIGHT + CARD_GAP)));
}

export function effectiveColumns(node: IdeaCanvasNode, regionWidth: number): number {
  return (node.gridColumns ?? 0) > 0
    ? node.gridColumns!
    : columnsForRegionWidth(regionWidth);
}

export function visibleMemberCap(node: IdeaCanvasNode, columns: number): number {
  return (node.gridRows ?? 0) > 0 ? node.gridRows! * columns : MAX_VISIBLE_MEMBERS;
}

export function compareIdeasByRecency(a: ResearchIdea, b: ResearchIdea): number {
  const ta = Date.parse(a.updatedAt || a.createdAt || '');
  const tb = Date.parse(b.updatedAt || b.createdAt || '');
  const va = Number.isNaN(ta) ? 0 : ta;
  const vb = Number.isNaN(tb) ? 0 : tb;
  if (vb !== va) return vb - va;
  return b.id.localeCompare(a.id);
}

export function computeRegionMembers(
  node: IdeaCanvasNode,
  ideas: readonly ResearchIdea[],
): ResearchIdea[] {
  if (node.kind === 'status_region') {
    const status = node.status || 'Idea';
    return ideas.filter((idea) => idea.status === status).sort(compareIdeasByRecency);
  }
  if (node.kind === 'custom_region') {
    const byId = new Map(ideas.map((idea) => [idea.id, idea]));
    const seen = new Set<string>();
    const list: ResearchIdea[] = [];
    for (const id of node.memberIds ?? []) {
      if (seen.has(id)) continue;
      seen.add(id);
      const item = byId.get(id);
      if (item) list.push(item);
    }
    return list.sort(compareIdeasByRecency);
  }
  return [];
}

export interface GridLayout {
  positions: { x: number; y: number }[];
  contentHeight: number;
  columns: number;
}

export function layoutRegionGrid(
  count: number,
  regionWidth: number,
  pinnedColumns = 0,
): GridLayout {
  const columns =
    pinnedColumns > 0 ? Math.round(pinnedColumns) : columnsForRegionWidth(regionWidth);
  const positions: { x: number; y: number }[] = [];
  for (let i = 0; i < count; i += 1) {
    const col = i % columns;
    const row = Math.floor(i / columns);
    positions.push({
      x: REGION_PADDING + col * (CARD_WIDTH + CARD_GAP),
      y: REGION_HEADER_HEIGHT + REGION_PADDING + row * (CARD_HEIGHT + CARD_GAP),
    });
  }
  const rows = Math.ceil(count / columns);
  const contentHeight =
    rows === 0
      ? REGION_COLLAPSED_HEIGHT + REGION_PADDING * 2 + CARD_HEIGHT
      : REGION_HEADER_HEIGHT +
        REGION_PADDING * 2 +
        rows * CARD_HEIGHT +
        (rows - 1) * CARD_GAP;
  return { positions, contentHeight, columns };
}

export interface CanvasRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RegionRect extends CanvasRect {
  nodeId: string;
  kind: IdeaCanvasNodeKind;
  status?: IdeaStatus;
}

export interface PinRect extends CanvasRect {
  nodeId: string;
  ideaId: string;
}

export type CanvasDropHint =
  | { type: 'canvas'; x: number; y: number }
  | { type: 'region'; regionId: string }
  | { type: 'status'; regionId: string; status: IdeaStatus }
  | { type: 'merge'; targetNodeId: string; targetIdeaId: string; rect: CanvasRect }
  | { type: 'same' };

export type CanvasDragSource =
  | { kind: 'member'; regionId: string; ideaId: string }
  | { kind: 'pin'; nodeId: string; ideaId: string };

export function computeDropHint(
  source: CanvasDragSource,
  pos: { x: number; y: number },
  regions: readonly RegionRect[],
  pins: readonly PinRect[],
): CanvasDropHint {
  const cx = pos.x + CARD_WIDTH / 2;
  const cy = pos.y + CARD_HEIGHT / 2;
  const hits = (r: CanvasRect) =>
    cx >= r.x && cx <= r.x + r.width && cy >= r.y && cy <= r.y + r.height;

  let hitCustom: RegionRect | null = null;
  let hitStatus: RegionRect | null = null;
  for (const r of regions) {
    if (!hits(r)) continue;
    if (r.kind === 'custom_region') hitCustom = r;
    else if (r.kind === 'status_region') hitStatus = r;
  }

  if (hitCustom) {
    if (source.kind === 'member' && hitCustom.nodeId === source.regionId) {
      return { type: 'same' };
    }
    return { type: 'region', regionId: hitCustom.nodeId };
  }

  let hitPin: PinRect | null = null;
  for (const p of pins) {
    if (source.kind === 'pin' && p.nodeId === source.nodeId) continue;
    if (p.ideaId === source.ideaId) continue;
    if (hits(p)) hitPin = p;
  }
  if (hitPin) {
    return {
      type: 'merge',
      targetNodeId: hitPin.nodeId,
      targetIdeaId: hitPin.ideaId,
      rect: {
        x: hitPin.x - REGION_PADDING,
        y: hitPin.y - REGION_HEADER_HEIGHT - REGION_PADDING,
        width: regionWidthForColumns(2),
        height: regionHeightForRows(1),
      },
    };
  }

  if (hitStatus) {
    if (source.kind === 'member' && hitStatus.nodeId === source.regionId) {
      return { type: 'same' };
    }
    if (hitStatus.status) {
      return { type: 'status', regionId: hitStatus.nodeId, status: hitStatus.status };
    }
  }
  return { type: 'canvas', x: pos.x, y: pos.y };
}

export interface CanvasSize {
  width: number;
  height: number;
}

export interface AlignmentGuide {
  axis: 'x' | 'y';
  at: number;
  from: number;
  to: number;
}

export interface AlignmentResult {
  dx: number;
  dy: number;
  guides: AlignmentGuide[];
}

const NO_ALIGNMENT: AlignmentResult = { dx: 0, dy: 0, guides: [] };

function edgesX(r: CanvasRect): [number, number, number] {
  return [r.x, r.x + r.width / 2, r.x + r.width];
}

function edgesY(r: CanvasRect): [number, number, number] {
  return [r.y, r.y + r.height / 2, r.y + r.height];
}

function snapToLattice(value: number, gap: number, tolerance: number): number {
  if (!(tolerance > 0)) return 0;
  const delta = Math.round(value / gap) * gap - value;
  return Math.abs(delta) <= tolerance ? delta : 0;
}

export function computeAlignment(
  moving: CanvasRect,
  others: readonly CanvasRect[],
  tolerance: number,
  gridGap?: number,
): AlignmentResult {
  if (!(tolerance > 0)) return NO_ALIGNMENT;
  if (others.length === 0 && !(gridGap && gridGap > 0)) return NO_ALIGNMENT;

  let bestX: { delta: number; at: number; other: CanvasRect } | null = null;
  let bestY: { delta: number; at: number; other: CanvasRect } | null = null;

  for (const other of others) {
    for (const from of edgesX(moving)) {
      for (const to of edgesX(other)) {
        const delta = to - from;
        if (Math.abs(delta) > tolerance) continue;
        if (!bestX || Math.abs(delta) < Math.abs(bestX.delta)) {
          bestX = { delta, at: to, other };
        }
      }
    }
    for (const from of edgesY(moving)) {
      for (const to of edgesY(other)) {
        const delta = to - from;
        if (Math.abs(delta) > tolerance) continue;
        if (!bestY || Math.abs(delta) < Math.abs(bestY.delta)) {
          bestY = { delta, at: to, other };
        }
      }
    }
  }

  const gridDx =
    gridGap && gridGap > 0 && !bestX
      ? snapToLattice(moving.x, gridGap, Math.min(tolerance, gridGap / 4))
      : 0;
  const gridDy =
    gridGap && gridGap > 0 && !bestY
      ? snapToLattice(moving.y, gridGap, Math.min(tolerance, gridGap / 4))
      : 0;

  const dx = bestX?.delta ?? gridDx;
  const dy = bestY?.delta ?? gridDy;

  const snapped: CanvasRect = { ...moving, x: moving.x + dx, y: moving.y + dy };
  const guides: AlignmentGuide[] = [];
  if (bestX) {
    guides.push({
      axis: 'x',
      at: bestX.at,
      from: Math.min(snapped.y, bestX.other.y),
      to: Math.max(snapped.y + snapped.height, bestX.other.y + bestX.other.height),
    });
  }
  if (bestY) {
    guides.push({
      axis: 'y',
      at: bestY.at,
      from: Math.min(snapped.x, bestY.other.x),
      to: Math.max(snapped.x + snapped.width, bestY.other.x + bestY.other.width),
    });
  }
  return { dx, dy, guides };
}

export function packLayout(
  nodes: readonly IdeaCanvasNode[],
  renderedSizes: ReadonlyMap<string, CanvasSize>,
  opts: { gap?: number; rowWidth?: number } = {},
): Array<{ id: string; x: number; y: number }> {
  const gap = opts.gap ?? 48;
  const rowWidth = opts.rowWidth ?? 2200;
  const sizeOf = (node: IdeaCanvasNode): CanvasSize =>
    renderedSizes.get(node.id) ?? { width: node.width, height: node.height };

  const sorted = [...nodes].sort((a, b) => {
    const ra = isRegionKind(a.kind) ? 0 : 1;
    const rb = isRegionKind(b.kind) ? 0 : 1;
    if (ra !== rb) return ra - rb;
    const ha = sizeOf(a).height;
    const hb = sizeOf(b).height;
    if (hb !== ha) return hb - ha;
    return a.id.localeCompare(b.id);
  });

  const moves: Array<{ id: string; x: number; y: number }> = [];
  let cursorX = gap;
  let cursorY = gap;
  let rowMaxH = 0;

  for (const node of sorted) {
    const size = sizeOf(node);
    if (cursorX > gap && cursorX + size.width > rowWidth) {
      cursorX = gap;
      cursorY += rowMaxH + gap;
      rowMaxH = 0;
    }
    const nx = Math.round(cursorX / BOARD_DOT_GAP) * BOARD_DOT_GAP;
    const ny = Math.round(cursorY / BOARD_DOT_GAP) * BOARD_DOT_GAP;
    if (Math.abs(nx - node.x) > 0.5 || Math.abs(ny - node.y) > 0.5) {
      moves.push({ id: node.id, x: nx, y: ny });
    }
    cursorX += size.width + gap;
    rowMaxH = Math.max(rowMaxH, size.height);
  }
  return moves;
}

export type RegionNodeData = {
  dbNode: IdeaCanvasNode;
  memberTotal: number;
  visibleCount: number;
  runningCount: number;
};

export type IdeaCardData = {
  pinNodeId: string | null;
  regionId: string | null;
  regionOwnsMembers: boolean;
  idea: ResearchIdea | null;
  ideaId: string;
  color: string | null;
  dbNode?: IdeaCanvasNode;
};

export type NoteNodeData = {
  dbNode: IdeaCanvasNode;
};

export type PaperNodeData = {
  dbNode: IdeaCanvasNode;
  doc: DocumentSummary | null;
};

export interface DeriveFlowParams {
  boardNodes: readonly IdeaCanvasNode[];
  boardEdges: readonly IdeaCanvasEdge[];
  ideas: readonly ResearchIdea[];
  documents: readonly DocumentSummary[];
  expandedRegions: ReadonlySet<string>;
  detailCards: ReadonlySet<string>;
  selectedIds: ReadonlySet<string>;
  overlay: ReadonlyMap<string, { x: number; y: number }>;
  sizeOverlay: ReadonlyMap<string, { width: number; height: number }>;
  frozenMembers: ReadonlyMap<string, string[]> | null;
}

export interface DeriveFlowResult {
  nodes: Node[];
  edges: Edge[];
  regionRects: RegionRect[];
  pinRects: PinRect[];
  renderedSizes: Map<string, CanvasSize>;
  unpinnedIdeas: ResearchIdea[];
  selectedIdeaIds: Set<string>;
}

export function deriveIdeaFlowGraph(params: DeriveFlowParams): DeriveFlowResult {
  const {
    boardNodes,
    boardEdges,
    ideas,
    documents,
    expandedRegions,
    detailCards,
    selectedIds,
    overlay,
    sizeOverlay,
    frozenMembers,
  } = params;

  const ideaById = new Map(ideas.map((item) => [item.id, item]));
  const docByKey = new Map(documents.map((doc) => [doc.key, doc]));

  const nodes: Node[] = [];
  const regionRects: RegionRect[] = [];
  const pinRects: PinRect[] = [];
  const renderedSizes = new Map<string, CanvasSize>();
  const visibleIdeaIds = new Set<string>();
  const validNodeIds = new Set<string>();

  for (const dbNode of boardNodes) {
    const pos = overlay.get(dbNode.id) ?? { x: dbNode.x, y: dbNode.y };
    const resized = sizeOverlay.get(dbNode.id);

    if (isRegionKind(dbNode.kind)) {
      const frozenOrder = frozenMembers?.get(dbNode.id);
      let members: ResearchIdea[];
      if (frozenOrder) {
        const seen = new Set<string>();
        members = frozenOrder
          .filter((id) => {
            if (seen.has(id)) return false;
            seen.add(id);
            return true;
          })
          .map((id) => ideaById.get(id))
          .filter((item): item is ResearchIdea => Boolean(item));
      } else {
        members = computeRegionMembers(dbNode, ideas);
      }
      for (const m of members) visibleIdeaIds.add(m.id);

      const runningCount = members.filter((m) => m.status === 'Running').length;
      const baseW = resized?.width ?? dbNode.width;
      const cols = resized
        ? columnsForRegionWidth(resized.width)
        : effectiveColumns(dbNode, baseW);
      const renderedW = resized
        ? resized.width
        : (dbNode.gridColumns ?? 0) > 0
          ? regionWidthForColumns(cols)
          : baseW;

      const isRegionExpanded = expandedRegions.has(dbNode.id);
      const cap = isRegionExpanded ? members.length : visibleMemberCap(dbNode, cols);
      const visibleMembers = dbNode.collapsed ? [] : members.slice(0, cap);
      const hiddenCount = Math.max(0, members.length - visibleMembers.length);

      let renderedH: number;
      let gridPositions: { x: number; y: number }[] = [];
      if (dbNode.collapsed) {
        renderedH = REGION_COLLAPSED_HEIGHT;
      } else {
        const layout = layoutRegionGrid(visibleMembers.length, renderedW, cols);
        gridPositions = layout.positions;
        const storedH = resized?.height ?? dbNode.height;
        const footerExtra = hiddenCount > 0 || isRegionExpanded ? REGION_FOOTER_HEIGHT : 0;
        renderedH = Math.max(storedH, layout.contentHeight + footerExtra);
      }

      renderedSizes.set(dbNode.id, { width: renderedW, height: renderedH });
      if (!dbNode.collapsed) {
        regionRects.push({
          nodeId: dbNode.id,
          kind: dbNode.kind,
          status: dbNode.kind === 'status_region' ? dbNode.status ?? 'Idea' : undefined,
          x: pos.x,
          y: pos.y,
          width: renderedW,
          height: renderedH,
        });
      }
      validNodeIds.add(dbNode.id);
      nodes.push({
        id: dbNode.id,
        type: 'region',
        position: pos,
        width: renderedW,
        height: renderedH,
        selected: selectedIds.has(dbNode.id),
        zIndex: 0,
        data: {
          dbNode,
          memberTotal: members.length,
          visibleCount: visibleMembers.length,
          runningCount,
        } satisfies RegionNodeData as unknown as Record<string, unknown>,
      });

      if (!dbNode.collapsed) {
        visibleMembers.forEach((idea, index) => {
          const rfId = memberNodeId(dbNode.id, idea.id);
          const mPos = overlay.get(rfId) ?? gridPositions[index] ?? { x: REGION_PADDING, y: REGION_HEADER_HEIGHT };
          validNodeIds.add(rfId);
          nodes.push({
            id: rfId,
            type: 'ideaCard',
            parentId: dbNode.id,
            position: mPos,
            width: CARD_WIDTH,
            height: CARD_HEIGHT,
            selected: selectedIds.has(rfId),
            zIndex: 5,
            data: {
              pinNodeId: null,
              regionId: dbNode.id,
              regionOwnsMembers: dbNode.kind === 'custom_region',
              idea,
              ideaId: idea.id,
              color: dbNode.color ?? null,
            } satisfies IdeaCardData as unknown as Record<string, unknown>,
          });
        });
      }
      continue;
    }

    if (dbNode.kind === 'idea') {
      const ideaId = dbNode.ideaId ?? '';
      const idea = ideaById.get(ideaId) ?? null;
      if (idea) visibleIdeaIds.add(idea.id);
      const isDetail = Boolean(idea && detailCards.has(dbNode.id));
      const width = isDetail
        ? resized?.width ?? Math.max(dbNode.width, DETAIL_CARD_WIDTH)
        : CARD_WIDTH;
      const height = isDetail
        ? resized?.height ?? Math.max(dbNode.height, DETAIL_CARD_HEIGHT)
        : CARD_HEIGHT;

      renderedSizes.set(dbNode.id, { width, height });
      if (idea && !isDetail) {
        pinRects.push({
          nodeId: dbNode.id,
          ideaId: idea.id,
          x: pos.x,
          y: pos.y,
          width,
          height,
        });
      }
      validNodeIds.add(dbNode.id);
      nodes.push({
        id: dbNode.id,
        type: isDetail ? 'ideaDetail' : 'ideaCard',
        position: pos,
        width,
        height,
        selected: selectedIds.has(dbNode.id),
        dragHandle: isDetail ? DRAG_HANDLE_SELECTOR : undefined,
        zIndex: isDetail ? 15 : 8,
        data: {
          pinNodeId: dbNode.id,
          regionId: null,
          regionOwnsMembers: false,
          idea,
          ideaId,
          color: dbNode.color ?? null,
          dbNode,
        } satisfies IdeaCardData as unknown as Record<string, unknown>,
      });
      continue;
    }

    if (dbNode.kind === 'note') {
      const width = resized?.width ?? dbNode.width ?? NOTE_W;
      const height = resized?.height ?? dbNode.height ?? NOTE_H;
      renderedSizes.set(dbNode.id, { width, height });
      validNodeIds.add(dbNode.id);
      nodes.push({
        id: dbNode.id,
        type: 'note',
        position: pos,
        width,
        height,
        selected: selectedIds.has(dbNode.id),
        zIndex: 8,
        data: { dbNode } satisfies NoteNodeData as unknown as Record<string, unknown>,
      });
      continue;
    }

    if (dbNode.kind === 'paper') {
      const width = resized?.width ?? dbNode.width ?? PAPER_W;
      const height = resized?.height ?? dbNode.height ?? PAPER_H;
      renderedSizes.set(dbNode.id, { width, height });
      validNodeIds.add(dbNode.id);
      const doc = dbNode.paperKey ? docByKey.get(dbNode.paperKey) ?? null : null;
      nodes.push({
        id: dbNode.id,
        type: 'paper',
        position: pos,
        width,
        height,
        selected: selectedIds.has(dbNode.id),
        zIndex: 8,
        data: { dbNode, doc } satisfies PaperNodeData as unknown as Record<string, unknown>,
      });
    }
  }

  const selectedIdeaIds = new Set<string>();
  for (const n of nodes) {
    if (!n.selected) continue;
    if (n.type === 'ideaCard' || n.type === 'ideaDetail') {
      const data = n.data as unknown as IdeaCardData;
      if (data.ideaId) selectedIdeaIds.add(data.ideaId);
    }
  }

  const edges: Edge[] = boardEdges
    .filter((edge) => validNodeIds.has(edge.source) && validNodeIds.has(edge.target))
    .map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      sourceHandle: edge.sourceHandle,
      targetHandle: edge.targetHandle,
      label: edge.label,
      selected: selectedIds.has(edge.id),
      type: 'smoothstep',
      animated: edge.kind === 'derives',
    }));

  const unpinnedIdeas = ideas
    .filter((idea) => !visibleIdeaIds.has(idea.id))
    .sort(compareIdeasByRecency);

  return {
    nodes,
    edges,
    regionRects,
    pinRects,
    renderedSizes,
    unpinnedIdeas,
    selectedIdeaIds,
  };
}

export interface PreviewRect {
  x: number;
  y: number;
  width: number;
  height: number;
  kind: IdeaCanvasNodeKind;
  color: string | null;
}

export function computeBoardPreviewRects(board: IdeaCanvasBoard): PreviewRect[] {
  const ordered = [...board.nodes].sort((a, b) => {
    const ra = isRegionKind(a.kind) ? 0 : 1;
    const rb = isRegionKind(b.kind) ? 0 : 1;
    return ra - rb;
  });
  return ordered.slice(0, 64).map((node) => ({
    x: node.x,
    y: node.y,
    width: node.width || CARD_WIDTH,
    height: node.collapsed ? REGION_COLLAPSED_HEIGHT : node.height || CARD_HEIGHT,
    kind: node.kind,
    color: node.color ?? null,
  }));
}

export function createCanvasId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

const DEFAULT_STATUS_REGIONS: ReadonlyArray<{
  status: IdeaStatus;
  title: string;
  color: string;
}> = [
  { status: 'Idea', title: '想法孵化', color: 'accent' },
  { status: 'Planned', title: '待实验验证', color: 'amber' },
  { status: 'Running', title: '实验进行中', color: 'info' },
];

export function seedDefaultBoard(ideas: readonly ResearchIdea[]): IdeaCanvasBoard {
  const colW = regionWidthForColumns(2);
  const colH = regionHeightForRows(2);
  const gap = 48;

  const activeStatuses = DEFAULT_STATUS_REGIONS.filter(
    (entry) =>
      entry.status === 'Idea' ||
      entry.status === 'Planned' ||
      ideas.some((idea) => idea.status === entry.status),
  );

  const nodes: IdeaCanvasNode[] = activeStatuses.map((entry, idx) => ({
    id: `reg-status-${entry.status.toLowerCase()}`,
    kind: 'status_region',
    status: entry.status,
    title: entry.title,
    color: entry.color,
    gridColumns: 2,
    gridRows: 0,
    x: gap + idx * (colW + gap),
    y: gap,
    width: colW,
    height: colH,
  }));

  if (ideas.length === 0) {
    nodes.push({
      id: 'note-welcome',
      kind: 'note',
      x: gap,
      y: gap + colH + gap,
      width: NOTE_W + 60,
      height: NOTE_H,
      color: 'amber',
      content: '双击即可编辑便利贴；右键拖拽平移画布，拖拽卡片可对齐或叠放成新分区。',
    });
  }

  return {
    id: 'board-main',
    name: '研究主画布',
    description: '围绕研究问题、观察、假设、方法与原文证据的空间工作板',
    color: 'accent',
    updatedAt: new Date().toISOString(),
    nodes,
    edges: [],
  };
}

/**
 * Pure board update for drag end: moves top-level dragged nodes, detaches a
 * dragged custom_region member from its source region whenever re-homed
 * (to open canvas, another custom_region, or a merged region), consumes any
 * absorbed/merged loose pins along with their incident edges, and appends any
 * newly detached pin or merged custom_region.
 */
export function applyBoardDrop(
  boardNodes: readonly IdeaCanvasNode[],
  boardEdges: readonly IdeaCanvasEdge[],
  moveMap: ReadonlyMap<string, { x: number; y: number }>,
  drop?: { source: CanvasDragSource; hint: CanvasDropHint },
): { nodes: IdeaCanvasNode[]; edges: IdeaCanvasEdge[] } {
  let nextNodes = boardNodes.map((n) => {
    const moved = moveMap.get(n.id);
    return moved ? { ...n, x: moved.x, y: moved.y } : n;
  });
  let nextEdges = [...boardEdges];

  if (!drop || drop.hint.type === 'same') {
    return { nodes: nextNodes, edges: nextEdges };
  }

  const { source, hint } = drop;
  const shouldDetachFromSourceRegion =
    source.kind === 'member' &&
    (hint.type === 'canvas' || hint.type === 'region' || hint.type === 'merge');

  if (shouldDetachFromSourceRegion) {
    nextNodes = nextNodes.map((n) =>
      n.id === source.regionId && n.kind === 'custom_region'
        ? { ...n, memberIds: (n.memberIds ?? []).filter((id) => id !== source.ideaId) }
        : n,
    );
  }

  if (hint.type === 'canvas' && source.kind === 'member') {
    nextNodes.push({
      id: createCanvasId('idea'),
      kind: 'idea',
      ideaId: source.ideaId,
      x: hint.x,
      y: hint.y,
      width: CARD_WIDTH,
      height: CARD_HEIGHT,
    });
    return { nodes: nextNodes, edges: nextEdges };
  }

  const consumedIds = new Set<string>();
  if (hint.type === 'region') {
    nextNodes = nextNodes.map((n) => {
      if (n.id !== hint.regionId || n.kind !== 'custom_region') return n;
      const members = new Set(n.memberIds ?? []);
      members.add(source.ideaId);
      return { ...n, memberIds: [...members] };
    });
    if (source.kind === 'pin') consumedIds.add(source.nodeId);
  } else if (hint.type === 'status') {
    if (source.kind === 'pin') consumedIds.add(source.nodeId);
  } else if (hint.type === 'merge') {
    consumedIds.add(hint.targetNodeId);
    if (source.kind === 'pin') consumedIds.add(source.nodeId);
    nextNodes.push({
      id: createCanvasId('custom_region'),
      kind: 'custom_region',
      title: '灵感组合分区',
      memberIds: [...new Set([hint.targetIdeaId, source.ideaId])],
      gridColumns: 2,
      x: hint.rect.x,
      y: hint.rect.y,
      width: hint.rect.width,
      height: hint.rect.height,
    });
  }

  if (consumedIds.size > 0) {
    nextNodes = nextNodes.filter((n) => !consumedIds.has(n.id));
    nextEdges = nextEdges.filter(
      (e) => !consumedIds.has(e.source) && !consumedIds.has(e.target),
    );
  }

  return { nodes: nextNodes, edges: nextEdges };
}
