import type { Viewport } from '@xyflow/react';
import type {
  IdeaCanvasBoard,
  IdeaCanvasEdge,
  IdeaCanvasNode,
  IdeaCanvasNodeKind,
  IdeaCanvasState,
  IdeaStatus,
} from '../../../api/client';

const PREFIX = 'readx.idea-canvas';
const MINIMAP_KEY = `${PREFIX}.minimap`;
const FALLBACK_STATE_KEY = `${PREFIX}.fallback-state`;
const VALID_NODE_KINDS: readonly IdeaCanvasNodeKind[] = [
  'status_region',
  'custom_region',
  'idea',
  'note',
  'paper',
];
const VALID_STATUSES: readonly IdeaStatus[] = ['Idea', 'Planned', 'Running', 'Rejected', 'Adopted'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function normalizeCanvasNode(raw: unknown): IdeaCanvasNode | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;
  if (typeof raw.kind !== 'string' || !VALID_NODE_KINDS.includes(raw.kind as IdeaCanvasNodeKind)) {
    return null;
  }
  const width = finiteNumber(raw.width, 236);
  const height = finiteNumber(raw.height, 138);
  const node: IdeaCanvasNode = {
    id,
    kind: raw.kind as IdeaCanvasNodeKind,
    x: finiteNumber(raw.x, 0),
    y: finiteNumber(raw.y, 0),
    width: width > 0 ? width : 236,
    height: height > 0 ? height : 138,
  };
  if (typeof raw.color === 'string') node.color = raw.color;
  if (typeof raw.title === 'string') node.title = raw.title;
  if (typeof raw.collapsed === 'boolean') node.collapsed = raw.collapsed;
  if (typeof raw.gridColumns === 'number' && Number.isFinite(raw.gridColumns)) {
    node.gridColumns = Math.max(0, Math.min(12, Math.round(raw.gridColumns)));
  }
  if (typeof raw.gridRows === 'number' && Number.isFinite(raw.gridRows)) {
    node.gridRows = Math.max(0, Math.min(12, Math.round(raw.gridRows)));
  }
  if (typeof raw.status === 'string' && VALID_STATUSES.includes(raw.status as IdeaStatus)) {
    node.status = raw.status as IdeaStatus;
  }
  if (Array.isArray(raw.memberIds)) {
    node.memberIds = raw.memberIds.filter((v): v is string => typeof v === 'string');
  }
  if (typeof raw.ideaId === 'string') node.ideaId = raw.ideaId;
  if (typeof raw.content === 'string') node.content = raw.content;
  if (typeof raw.paperKey === 'string') node.paperKey = raw.paperKey;
  return node;
}

function normalizeCanvasEdge(raw: unknown): IdeaCanvasEdge | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const source = typeof raw.source === 'string' ? raw.source.trim() : '';
  const target = typeof raw.target === 'string' ? raw.target.trim() : '';
  if (!id || !source || !target) return null;
  const edge: IdeaCanvasEdge = { id, source, target };
  if (typeof raw.sourceHandle === 'string') edge.sourceHandle = raw.sourceHandle;
  if (typeof raw.targetHandle === 'string') edge.targetHandle = raw.targetHandle;
  if (typeof raw.label === 'string') edge.label = raw.label;
  if (raw.kind === 'inspires' || raw.kind === 'supports' || raw.kind === 'derives' || raw.kind === 'contrasts') {
    edge.kind = raw.kind;
  }
  return edge;
}

function normalizeCanvasBoard(raw: unknown): IdeaCanvasBoard | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : '未命名画板';
  const nodes = (Array.isArray(raw.nodes) ? raw.nodes : [])
    .map(normalizeCanvasNode)
    .filter((node): node is IdeaCanvasNode => node !== null);
  const edges = (Array.isArray(raw.edges) ? raw.edges : [])
    .map(normalizeCanvasEdge)
    .filter((edge): edge is IdeaCanvasEdge => edge !== null);
  const board: IdeaCanvasBoard = {
    id,
    name,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    nodes,
    edges,
  };
  if (typeof raw.description === 'string') board.description = raw.description;
  if (typeof raw.color === 'string') board.color = raw.color;
  return board;
}

/**
 * 把接口/本地兜底里任何来源的画布状态规范化为 `{version, activeBoardId, boards}`，
 * 并补齐每个画板缺失的 `nodes`/`edges` 数组。旧版单画布 `{nodes, edges, viewport}`
 * 或损坏数据返回 null，由调用方重新播种默认画布。
 */
export function normalizeIdeaCanvasState(raw: unknown): IdeaCanvasState | null {
  if (!isRecord(raw) || !Array.isArray(raw.boards)) return null;
  const boards: IdeaCanvasBoard[] = [];
  const seen = new Set<string>();
  for (const item of raw.boards) {
    const board = normalizeCanvasBoard(item);
    if (!board || seen.has(board.id)) continue;
    seen.add(board.id);
    boards.push(board);
  }
  const version = finiteNumber(raw.version, 1);
  const activeRaw = typeof raw.activeBoardId === 'string' ? raw.activeBoardId : '';
  const activeBoardId = boards.some((b) => b.id === activeRaw) ? activeRaw : boards[0]?.id ?? '';
  return {
    version: version > 0 ? Math.trunc(version) : 1,
    activeBoardId,
    boards,
  };
}

function readStorage<T>(key: string, fallback: T): T {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeStorage(key: string, value: unknown): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota / private mode failures gracefully.
  }
}

export function loadCanvasViewport(boardId: string): Viewport | undefined {
  const vp = readStorage<Partial<Viewport> | null>(`${PREFIX}.viewport.${boardId}`, null);
  if (
    vp &&
    typeof vp.x === 'number' &&
    Number.isFinite(vp.x) &&
    typeof vp.y === 'number' &&
    Number.isFinite(vp.y) &&
    typeof vp.zoom === 'number' &&
    Number.isFinite(vp.zoom) &&
    vp.zoom > 0
  ) {
    return { x: vp.x, y: vp.y, zoom: vp.zoom };
  }
  return undefined;
}

export function saveCanvasViewport(boardId: string, viewport: Viewport): void {
  writeStorage(`${PREFIX}.viewport.${boardId}`, viewport);
}

export function loadCanvasExpandedRegions(boardId: string): string[] {
  const raw = readStorage<unknown>(`${PREFIX}.expanded-regions.${boardId}`, []);
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];
}

export function saveCanvasExpandedRegions(boardId: string, ids: string[]): void {
  writeStorage(`${PREFIX}.expanded-regions.${boardId}`, ids);
}

export function loadCanvasExpandedCards(boardId: string): string[] {
  const raw = readStorage<unknown>(`${PREFIX}.expanded-cards.${boardId}`, []);
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];
}

export function saveCanvasExpandedCards(boardId: string, ids: string[]): void {
  writeStorage(`${PREFIX}.expanded-cards.${boardId}`, ids);
}

export function loadCanvasMinimapVisible(): boolean {
  const val = readStorage<unknown>(MINIMAP_KEY, true);
  return typeof val === 'boolean' ? val : true;
}

export function saveCanvasMinimapVisible(visible: boolean): void {
  writeStorage(MINIMAP_KEY, visible);
}

export function loadCanvasFallbackState(): IdeaCanvasState | null {
  return normalizeIdeaCanvasState(readStorage<unknown>(FALLBACK_STATE_KEY, null));
}

export function saveCanvasFallbackState(state: IdeaCanvasState): void {
  writeStorage(FALLBACK_STATE_KEY, state);
}
