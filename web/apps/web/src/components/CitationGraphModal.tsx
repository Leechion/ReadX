import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import {
  BookOpen,
  Check,
  Compass,
  Download,
  ExternalLink,
  Loader2,
  Maximize2,
  Minus,
  Plus,
  RefreshCw,
  Route,
  Sparkles,
  X,
} from 'lucide-react';
import { request } from '../api/client';
import { AppDialog } from './AppDialog';
import './citation-graph.css';

export interface CitationGraphModalProps {
  open: boolean;
  onClose: () => void;
  seedDocumentKeys?: string[];
  category?: string;
  scopeLabel?: string;
  onOpenDocument?: (docKey: string) => void;
  onLibraryChanged?: () => void;
}

export type CitationNodeStatus = 'deep_read' | 'in_library' | 'missing_must_read';
export type ReadingPathStage = 'foundational' | 'milestone' | 'frontier';

export interface CitationGraphNode {
  id: string;
  openalexId?: string;
  docKey?: string;
  title: string;
  authors: string[];
  year?: number | null;
  venue?: string;
  doi?: string;
  arxivId?: string;
  pdfUrl?: string;
  citationCount: number;
  coCitedCount: number;
  citedBySeeds: string[];
  status: CitationNodeStatus;
}

export interface CitationGraphEdge {
  source: string;
  target: string;
  kind: 'cites' | string;
}

export interface ReadingPathStep {
  nodeId: string;
  stage: ReadingPathStage;
  reason: string;
}

export interface CitationGraphResponse {
  ok: boolean;
  scopeLabel: string;
  threshold: number;
  offlineFallback?: boolean;
  stats: {
    deepReadCount: number;
    inLibraryCount: number;
    missingCount: number;
    edgeCount: number;
  };
  nodes: CitationGraphNode[];
  edges: CitationGraphEdge[];
  readingPath: ReadingPathStep[];
}

interface ImportMissingResponse {
  ok: boolean;
  existing?: boolean;
  docKey?: string;
  paywalled?: boolean;
  error?: string;
  externalUrl?: string;
  doi?: string | null;
  arxivId?: string | null;
}

interface LayoutNode {
  node: CitationGraphNode;
  x: number;
  y: number;
  colIndex: number;
}

interface YearColumn {
  key: string;
  label: string;
  year: number | null;
  x: number;
  count: number;
}

interface ViewTransform {
  x: number;
  y: number;
  scale: number;
}

const NODE_W = 216;
const NODE_H = 82;
const COL_GAP = 276;
const ROW_GAP = 108;
const CANVAS_PAD_X = 72;
const CANVAS_PAD_TOP = 86;
const CANVAS_PAD_BOTTOM = 72;

const STATUS_LABEL: Record<CitationNodeStatus, string> = {
  deep_read: '已精读',
  in_library: '在书库',
  missing_must_read: '缺失必读',
};

const STAGE_LABEL: Record<ReadingPathStage, string> = {
  foundational: '奠基',
  milestone: '里程碑',
  frontier: '前沿',
};

function formatCount(n: number): string {
  if (n >= 10000) return `${(n / 1000).toFixed(1)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function wrapTitleLines(title: string, maxCharsPerLine = 26, maxLines = 2): string[] {
  const clean = title.trim().replace(/\s+/g, ' ');
  if (!clean) return ['未命名文献'];

  const lines: string[] = [];
  let current = '';
  let weight = 0;

  for (const ch of clean) {
    const chWeight = ch.charCodeAt(0) > 255 ? 1.8 : 1;
    if (weight + chWeight > maxCharsPerLine && current.length > 0) {
      // 尽量在英文空格处断行
      const lastSpace = current.lastIndexOf(' ');
      if (lastSpace > current.length * 0.55 && ch !== ' ') {
        lines.push(current.slice(0, lastSpace).trim());
        current = current.slice(lastSpace + 1) + ch;
        weight = [...current].reduce((acc, c) => acc + (c.charCodeAt(0) > 255 ? 1.8 : 1), 0);
      } else {
        lines.push(current.trim());
        current = ch === ' ' ? '' : ch;
        weight = ch === ' ' ? 0 : chWeight;
      }
      if (lines.length === maxLines - 1) {
        break;
      }
    } else {
      current += ch;
      weight += chWeight;
    }
  }

  // 处理剩余文本为最后一行
  if (lines.length < maxLines) {
    const usedLen = lines.join(' ').length;
    const remainder = lines.length === 0 ? clean : clean.slice(usedLen).trim();
    if (remainder) {
      let lastLine = '';
      let w = 0;
      let truncated = false;
      for (const ch of remainder) {
        const cw = ch.charCodeAt(0) > 255 ? 1.8 : 1;
        if (w + cw > maxCharsPerLine - 1.5) {
          truncated = true;
          break;
        }
        lastLine += ch;
        w += cw;
      }
      lines.push(truncated ? `${lastLine.trim()}…` : lastLine.trim());
    }
  }
  return lines.slice(0, maxLines);
}

function externalPaperUrl(node: CitationGraphNode): string | null {
  if (node.arxivId) return `https://arxiv.org/abs/${node.arxivId}`;
  if (node.doi) return `https://doi.org/${node.doi}`;
  if (node.pdfUrl && /^https?:\/\//i.test(node.pdfUrl)) return node.pdfUrl;
  if (node.openalexId) return `https://openalex.org/${node.openalexId}`;
  return null;
}

function buildTimelineLayout(
  nodes: CitationGraphNode[],
  edges: CitationGraphEdge[],
): {
  positioned: LayoutNode[];
  byId: Map<string, LayoutNode>;
  columns: YearColumn[];
  bounds: { width: number; height: number };
} {
  if (nodes.length === 0) {
    return {
      positioned: [],
      byId: new Map(),
      columns: [],
      bounds: { width: 800, height: 500 },
    };
  }

  const groups = new Map<string, { year: number | null; items: CitationGraphNode[] }>();
  for (const n of nodes) {
    const hasYear = typeof n.year === 'number' && Number.isFinite(n.year) && n.year > 1800;
    const key = hasYear ? String(n.year) : 'unknown';
    const existing = groups.get(key);
    if (existing) {
      existing.items.push(n);
    } else {
      groups.set(key, { year: hasYear ? (n.year as number) : null, items: [n] });
    }
  }

  const sortedGroups = Array.from(groups.entries()).sort(([, a], [, b]) => {
    if (a.year === null && b.year === null) return 0;
    if (a.year === null) return 1;
    if (b.year === null) return -1;
    return a.year - b.year;
  });

  // 计算每个节点的图内度，列内按重要度排序减少视觉凌乱
  const degree = new Map<string, number>();
  for (const e of edges) {
    degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
    degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
  }

  const maxRows = Math.max(...sortedGroups.map(([, g]) => g.items.length), 1);
  const totalHeight =
    CANVAS_PAD_TOP + Math.max(maxRows - 1, 0) * ROW_GAP + NODE_H + CANVAS_PAD_BOTTOM;

  const columns: YearColumn[] = [];
  const positioned: LayoutNode[] = [];
  const byId = new Map<string, LayoutNode>();

  sortedGroups.forEach(([key, group], colIndex) => {
    const colX = CANVAS_PAD_X + colIndex * COL_GAP;
    columns.push({
      key,
      label: group.year !== null ? String(group.year) : '年份未知',
      year: group.year,
      x: colX,
      count: group.items.length,
    });

    const sortedItems = [...group.items].sort((a, b) => {
      const sa = a.status === 'missing_must_read' ? 2 : a.status === 'deep_read' ? 1 : 0;
      const sb = b.status === 'missing_must_read' ? 2 : b.status === 'deep_read' ? 1 : 0;
      if (b.coCitedCount !== a.coCitedCount) return b.coCitedCount - a.coCitedCount;
      if (sb !== sa) return sb - sa;
      const da = degree.get(a.id) ?? 0;
      const db = degree.get(b.id) ?? 0;
      if (db !== da) return db - da;
      return b.citationCount - a.citationCount;
    });

    // 垂直居中对齐每一列
    const colSpan = Math.max(sortedItems.length - 1, 0) * ROW_GAP + NODE_H;
    const availH = totalHeight - CANVAS_PAD_TOP - CANVAS_PAD_BOTTOM;
    const startY = CANVAS_PAD_TOP + Math.max(0, (availH - colSpan) / 2);

    sortedItems.forEach((node, rowIdx) => {
      const item: LayoutNode = {
        node,
        x: colX,
        y: startY + rowIdx * ROW_GAP,
        colIndex,
      };
      positioned.push(item);
      byId.set(node.id, item);
    });
  });

  const totalWidth =
    CANVAS_PAD_X * 2 + Math.max(columns.length - 1, 0) * COL_GAP + NODE_W;

  return {
    positioned,
    byId,
    columns,
    bounds: { width: Math.max(totalWidth, 720), height: Math.max(totalHeight, 440) },
  };
}

function buildEdgePath(src: LayoutNode, dst: LayoutNode): string {
  const sx = src.x;
  const sy = src.y + NODE_H / 2;
  const dx = dst.x;
  const dy = dst.y + NODE_H / 2;

  // 同列垂直引用弧线
  if (src.colIndex === dst.colIndex) {
    const anchorX = sx + NODE_W;
    const bend = Math.min(76, Math.max(36, Math.abs(dy - sy) * 0.38));
    return `M ${anchorX} ${sy} C ${anchorX + bend} ${sy}, ${anchorX + bend} ${dy}, ${anchorX} ${dy}`;
  }

  // 右侧较新论文 -> 左侧较早参考文献
  if (src.x > dst.x) {
    const startX = sx;
    const endX = dx + NODE_W;
    const span = Math.max(56, Math.abs(startX - endX) * 0.45);
    return `M ${startX} ${sy} C ${startX - span} ${sy}, ${endX + span} ${dy}, ${endX} ${dy}`;
  }

  // 反向跨列（极少数早年预印本引用同年/晚年修正版）
  const startX = sx + NODE_W;
  const endX = dx;
  const span = Math.max(56, Math.abs(endX - startX) * 0.45);
  return `M ${startX} ${sy} C ${startX + span} ${sy}, ${endX - span} ${dy}, ${endX} ${dy}`;
}

export function CitationGraphModal({
  open,
  onClose,
  seedDocumentKeys,
  category,
  scopeLabel,
  onOpenDocument,
  onLibraryChanged,
}: CitationGraphModalProps) {
  const [data, setData] = useState<CitationGraphResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | CitationNodeStatus>('all');
  const [showPathStrip, setShowPathStrip] = useState(true);
  const [refreshTick, setRefreshTick] = useState(0);
  const forceRefreshRef = useRef(false);

  // 一键拉入书库状态
  const [importingId, setImportingId] = useState<string | null>(null);
  const [importFeedback, setImportFeedback] = useState<
    Record<string, { kind: 'ok' | 'paywall' | 'error'; message: string; externalUrl?: string }>
  >({});

  // 画布缩放与平移
  const stageRef = useRef<HTMLDivElement>(null);
  const [transform, setTransform] = useState<ViewTransform>({ x: 32, y: 24, scale: 1 });
  const dragRef = useRef<{
    active: boolean;
    moved: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);

  const seedKeysSignature = useMemo(
    () => (seedDocumentKeys && seedDocumentKeys.length ? seedDocumentKeys.join('|') : ''),
    [seedDocumentKeys],
  );

  // 加载图谱数据
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const forceRefresh = forceRefreshRef.current;
    forceRefreshRef.current = false;

    setLoading(true);
    setError('');
    setImportFeedback({});

    const payload: Record<string, unknown> = { forceRefresh };
    if (seedDocumentKeys && seedDocumentKeys.length > 0) {
      payload.documentKeys = seedDocumentKeys;
    } else if (category && category.trim()) {
      payload.category = category.trim();
    }

    request<CitationGraphResponse>('/v1/citations/graph', {
      method: 'POST',
      body: payload,
      signal: controller.signal,
    })
      .then((res) => {
        setData(res);
        // 默认选中共引最高的缺失必读或阅读路径起点
        const defaultNode =
          res.nodes.find((n) => n.status === 'missing_must_read') ??
          res.nodes.find((n) => n.id === res.readingPath[0]?.nodeId) ??
          res.nodes[0] ??
          null;
        setSelectedId(defaultNode ? defaultNode.id : null);
      })
      .catch((cause: unknown) => {
        if (cause instanceof DOMException && cause.name === 'AbortError') return;
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, seedKeysSignature, category, refreshTick]);

  const visibleNodes = useMemo(() => {
    if (!data) return [];
    if (statusFilter === 'all') return data.nodes;
    return data.nodes.filter((n) => n.status === statusFilter);
  }, [data, statusFilter]);

  const visibleNodeIds = useMemo(
    () => new Set(visibleNodes.map((n) => n.id)),
    [visibleNodes],
  );

  const visibleEdges = useMemo(() => {
    if (!data) return [];
    return data.edges.filter(
      (e) => visibleNodeIds.has(e.source) && visibleNodeIds.has(e.target),
    );
  }, [data, visibleNodeIds]);

  const layout = useMemo(
    () => buildTimelineLayout(visibleNodes, visibleEdges),
    [visibleNodes, visibleEdges],
  );

  const nodeById = useMemo(() => {
    const map = new Map<string, CitationGraphNode>();
    for (const n of data?.nodes ?? []) {
      map.set(n.id, n);
    }
    return map;
  }, [data]);

  const pathStepById = useMemo(() => {
    const map = new Map<string, { index: number; step: ReadingPathStep }>();
    (data?.readingPath ?? []).forEach((step, index) => {
      map.set(step.nodeId, { index, step });
    });
    return map;
  }, [data]);

  const fitToView = useCallback(() => {
    const el = stageRef.current;
    if (!el || layout.positioned.length === 0) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const pad = 28;
    const scaleX = (rect.width - pad * 2) / layout.bounds.width;
    const scaleY = (rect.height - pad * 2) / layout.bounds.height;
    const nextScale = Math.max(0.38, Math.min(1.12, Math.min(scaleX, scaleY)));
    const x = (rect.width - layout.bounds.width * nextScale) / 2;
    const y = (rect.height - layout.bounds.height * nextScale) / 2;
    setTransform({ x, y, scale: nextScale });
  }, [layout]);

  useEffect(() => {
    if (!open || loading || layout.positioned.length === 0) return;
    const id = requestAnimationFrame(() => fitToView());
    return () => cancelAnimationFrame(id);
  }, [open, loading, layout, fitToView]);

  const centerOnNode = useCallback(
    (nodeId: string) => {
      const el = stageRef.current;
      const placed = layout.byId.get(nodeId);
      if (!el || !placed) return;
      const rect = el.getBoundingClientRect();
      const targetScale = Math.max(transform.scale, 0.92);
      const cx = placed.x + NODE_W / 2;
      const cy = placed.y + NODE_H / 2;
      setTransform({
        scale: targetScale,
        x: rect.width / 2 - cx * targetScale,
        y: rect.height / 2 - cy * targetScale,
      });
    },
    [layout, transform.scale],
  );

  const handleWheel = useCallback((event: ReactWheelEvent<SVGSVGElement>) => {
    event.preventDefault();
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const mx = event.clientX - rect.left;
    const my = event.clientY - rect.top;
    const factor = event.deltaY < 0 ? 1.12 : 0.89;
    setTransform((prev) => {
      const nextScale = Math.max(0.3, Math.min(2.2, prev.scale * factor));
      const ratio = nextScale / prev.scale;
      return {
        scale: nextScale,
        x: mx - (mx - prev.x) * ratio,
        y: my - (my - prev.y) * ratio,
      };
    });
  }, []);

  const handlePointerDown = useCallback((event: ReactPointerEvent<SVGSVGElement>) => {
    if (event.button !== 0) return;
    // 节点卡片上的点击由卡片自身处理
    const target = event.target as HTMLElement | SVGElement | null;
    if (target?.closest('[data-graph-node="true"]')) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      active: true,
      moved: false,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: transform.x,
      originY: transform.y,
    };
  }, [transform.x, transform.y]);

  const handlePointerMove = useCallback((event: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (!drag || !drag.active) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) > 4) {
      drag.moved = true;
    }
    if (drag.moved) {
      setTransform((prev) => ({
        ...prev,
        x: drag.originX + dx,
        y: drag.originY + dy,
      }));
    }
  }, []);

  const handlePointerUp = useCallback((event: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    if (event.currentTarget.hasPointerCapture(drag.pointerId)) {
      event.currentTarget.releasePointerCapture(drag.pointerId);
    }
    dragRef.current = null;
  }, []);

  const zoomStep = useCallback((multiplier: number) => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const mx = rect.width / 2;
    const my = rect.height / 2;
    setTransform((prev) => {
      const nextScale = Math.max(0.3, Math.min(2.2, prev.scale * multiplier));
      const ratio = nextScale / prev.scale;
      return {
        scale: nextScale,
        x: mx - (mx - prev.x) * ratio,
        y: my - (my - prev.y) * ratio,
      };
    });
  }, []);

  // 高亮邻接关系
  const activeFocusId = hoveredId ?? selectedId;
  const adjacentIds = useMemo(() => {
    const set = new Set<string>();
    if (!activeFocusId) return set;
    set.add(activeFocusId);
    for (const e of visibleEdges) {
      if (e.source === activeFocusId) set.add(e.target);
      if (e.target === activeFocusId) set.add(e.source);
    }
    return set;
  }, [activeFocusId, visibleEdges]);

  const selectedNode = selectedId ? nodeById.get(selectedId) ?? null : null;

  const selectedRefs = useMemo(() => {
    if (!selectedNode || !data) return [];
    return data.edges
      .filter((e) => e.source === selectedNode.id)
      .map((e) => nodeById.get(e.target))
      .filter((n): n is CitationGraphNode => Boolean(n));
  }, [selectedNode, data, nodeById]);

  const selectedCiters = useMemo(() => {
    if (!selectedNode || !data) return [];
    const ids = new Set<string>(selectedNode.citedBySeeds);
    for (const e of data.edges) {
      if (e.target === selectedNode.id) ids.add(e.source);
    }
    return Array.from(ids)
      .map((id) => nodeById.get(id))
      .filter((n): n is CitationGraphNode => Boolean(n));
  }, [selectedNode, data, nodeById]);

  const handleImportMissing = useCallback(
    async (node: CitationGraphNode) => {
      if (importingId) return;
      setImportingId(node.id);
      setImportFeedback((prev) => {
        const next = { ...prev };
        delete next[node.id];
        return next;
      });
      try {
        const res = await request<ImportMissingResponse>('/v1/citations/graph/import', {
          method: 'POST',
          body: {
            title: node.title,
            doi: node.doi,
            arxivId: node.arxivId,
            pdfUrl: node.pdfUrl,
            category: category?.trim() || undefined,
            authors: node.authors,
            year: node.year ?? undefined,
            venue: node.venue,
          },
        });
        if (res.ok && res.docKey) {
          const newDocKey = res.docKey;
          setData((prev) => {
            if (!prev) return prev;
            const wasMissing = prev.nodes.some(
              (n) => n.id === node.id && n.status === 'missing_must_read',
            );
            return {
              ...prev,
              stats: wasMissing
                ? {
                    ...prev.stats,
                    missingCount: Math.max(0, prev.stats.missingCount - 1),
                    inLibraryCount: prev.stats.inLibraryCount + 1,
                  }
                : prev.stats,
              nodes: prev.nodes.map((n) =>
                n.id === node.id
                  ? { ...n, status: 'in_library', docKey: newDocKey }
                  : n,
              ),
            };
          });
          setImportFeedback((prev) => ({
            ...prev,
            [node.id]: {
              kind: 'ok',
              message: res.existing ? '该文献已在书库中' : '已拉入书库',
            },
          }));
          onLibraryChanged?.();
        } else {
          setImportFeedback((prev) => ({
            ...prev,
            [node.id]: {
              kind: 'paywall',
              message: res.error || '未找到开放获取 PDF',
              externalUrl: res.externalUrl || externalPaperUrl(node) || undefined,
            },
          }));
        }
      } catch (cause: unknown) {
        setImportFeedback((prev) => ({
          ...prev,
          [node.id]: {
            kind: 'error',
            message: cause instanceof Error ? cause.message : String(cause),
            externalUrl: externalPaperUrl(node) || undefined,
          },
        }));
      } finally {
        setImportingId(null);
      }
    },
    [importingId, category, onLibraryChanged],
  );

  const handleSelectNode = useCallback(
    (nodeId: string, shouldCenter = false) => {
      setSelectedId(nodeId);
      if (statusFilter !== 'all') {
        const target = nodeById.get(nodeId);
        if (target && target.status !== statusFilter) {
          setStatusFilter('all');
        }
      }
      if (shouldCenter) {
        requestAnimationFrame(() => centerOnNode(nodeId));
      }
    },
    [statusFilter, nodeById, centerOnNode],
  );

  const headerScope = scopeLabel?.trim() || data?.scopeLabel || '当前文献';
  const readingPathItems = useMemo(() => {
    if (!data) return [];
    return data.readingPath
      .map((step, index) => {
        const node = nodeById.get(step.nodeId);
        return node ? { step, node, index } : null;
      })
      .filter((x): x is { step: ReadingPathStep; node: CitationGraphNode; index: number } =>
        Boolean(x),
      );
  }, [data, nodeById]);

  const activeFeedback = selectedNode ? importFeedback[selectedNode.id] : undefined;
  const activeExtUrl = selectedNode ? externalPaperUrl(selectedNode) : null;

  return (
    <AppDialog
      open={open}
      onClose={onClose}
      closeOnBackdrop
      className="citation-graph-modal"
      aria-labelledby="citation-graph-title"
    >
      <div className="cg-shell">
        <header className="cg-header">
          <div className="cg-header-left">
            <Compass size={17} className="cg-title-icon" />
            <h2 id="citation-graph-title" className="cg-title">
              引用演进图谱
            </h2>
            <span className="cg-scope-pill" title={headerScope}>
              {headerScope}
            </span>
            {data?.offlineFallback ? (
              <span className="cg-offline-pill">离线模式</span>
            ) : null}
          </div>

          <div className="cg-header-right">
            {data ? (
              <div className="cg-legend" role="group" aria-label="状态筛选">
                <button
                  type="button"
                  className={`cg-legend-pill ${statusFilter === 'all' ? 'is-active' : ''}`}
                  onClick={() => setStatusFilter('all')}
                >
                  全部 {data.nodes.length}
                </button>
                <button
                  type="button"
                  className={`cg-legend-pill is-deep ${statusFilter === 'deep_read' ? 'is-active' : ''}`}
                  onClick={() =>
                    setStatusFilter((v) => (v === 'deep_read' ? 'all' : 'deep_read'))
                  }
                >
                  <span className="cg-dot is-deep" />
                  已精读 {data.stats.deepReadCount}
                </button>
                <button
                  type="button"
                  className={`cg-legend-pill is-lib ${statusFilter === 'in_library' ? 'is-active' : ''}`}
                  onClick={() =>
                    setStatusFilter((v) => (v === 'in_library' ? 'all' : 'in_library'))
                  }
                >
                  <span className="cg-dot is-lib" />
                  在书库 {data.stats.inLibraryCount}
                </button>
                <button
                  type="button"
                  className={`cg-legend-pill is-missing ${statusFilter === 'missing_must_read' ? 'is-active' : ''}`}
                  onClick={() =>
                    setStatusFilter((v) =>
                      v === 'missing_must_read' ? 'all' : 'missing_must_read',
                    )
                  }
                >
                  <span className="cg-dot is-missing" />
                  缺失必读 {data.stats.missingCount}
                </button>
              </div>
            ) : null}

            <button
              type="button"
              className={`cg-icon-btn ${showPathStrip ? 'is-pressed' : ''}`}
              title="推荐阅读路径"
              onClick={() => setShowPathStrip((v) => !v)}
            >
              <Route size={15} />
              <span>阅读路径</span>
            </button>

            <button
              type="button"
              className="cg-icon-btn"
              disabled={loading}
              title="刷新图谱"
              onClick={() => {
                forceRefreshRef.current = true;
                setRefreshTick((t) => t + 1);
              }}
            >
              <RefreshCw size={14} className={loading ? 'cg-spin' : ''} />
            </button>

            <button
              type="button"
              className="cg-icon-btn cg-close-btn"
              title="关闭"
              onClick={onClose}
            >
              <X size={16} />
            </button>
          </div>
        </header>

        <div className="cg-workspace">
          <div className="cg-main-pane">
            <div className="cg-stage" ref={stageRef}>
              {loading ? (
                <div className="cg-center-state" role="status">
                  <Loader2 size={22} className="cg-spin" />
                  <span>正在构建引文演进图谱…</span>
                </div>
              ) : error ? (
                <div className="cg-center-state is-error" role="alert">
                  <span>{error}</span>
                  <button
                    type="button"
                    className="cg-retry-btn"
                    onClick={() => setRefreshTick((t) => t + 1)}
                  >
                    重试
                  </button>
                </div>
              ) : layout.positioned.length === 0 ? (
                <div className="cg-center-state">
                  <span>暂无可展示的引文节点</span>
                </div>
              ) : (
                <svg
                  className="cg-svg"
                  onWheel={handleWheel}
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  onPointerCancel={handlePointerUp}
                >
                  <defs>
                    <marker
                      id="cg-arrow"
                      viewBox="0 0 10 10"
                      refX="8.5"
                      refY="5"
                      markerWidth="6.5"
                      markerHeight="6.5"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" className="cg-arrow-head" />
                    </marker>
                    <marker
                      id="cg-arrow-active"
                      viewBox="0 0 10 10"
                      refX="8.5"
                      refY="5"
                      markerWidth="7"
                      markerHeight="7"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" className="cg-arrow-head is-active" />
                    </marker>
                  </defs>

                  <g transform={`translate(${transform.x}, ${transform.y}) scale(${transform.scale})`}>
                    {/* 年份时间轴列标与垂直引导线 */}
                    <g className="cg-year-axis">
                      {layout.columns.map((col) => {
                        const cx = col.x + NODE_W / 2;
                        return (
                          <g key={col.key}>
                            <line
                              x1={cx}
                              y1={42}
                              x2={cx}
                              y2={layout.bounds.height - 20}
                              className="cg-year-guide"
                            />
                            <rect
                              x={cx - 34}
                              y={14}
                              width={68}
                              height={24}
                              rx={12}
                              className="cg-year-pill-bg"
                            />
                            <text
                              x={cx}
                              y={30}
                              textAnchor="middle"
                              className="cg-year-pill-text"
                            >
                              {col.label}
                            </text>
                          </g>
                        );
                      })}
                    </g>

                    {/* 推荐阅读路径连线（轻量背景虚线） */}
                    {showPathStrip && readingPathItems.length >= 2 ? (
                      <g className="cg-reading-path-layer">
                        {readingPathItems.slice(0, -1).map((curr, idx) => {
                          const next = readingPathItems[idx + 1];
                          if (!next) return null;
                          const a = layout.byId.get(curr.node.id);
                          const b = layout.byId.get(next.node.id);
                          if (!a || !b) return null;
                          const x1 = a.x + NODE_W / 2;
                          const y1 = a.y + NODE_H / 2;
                          const x2 = b.x + NODE_W / 2;
                          const y2 = b.y + NODE_H / 2;
                          const midX = (x1 + x2) / 2;
                          return (
                            <path
                              key={`rp-${curr.node.id}-${next.node.id}`}
                              d={`M ${x1} ${y1} Q ${midX} ${Math.min(y1, y2) - 26}, ${x2} ${y2}`}
                              className="cg-reading-path-arc"
                            />
                          );
                        })}
                      </g>
                    ) : null}

                    {/* 有向引文边 */}
                    <g className="cg-edges">
                      {visibleEdges.map((edge) => {
                        const src = layout.byId.get(edge.source);
                        const dst = layout.byId.get(edge.target);
                        if (!src || !dst) return null;
                        const isHighlighted =
                          activeFocusId !== null &&
                          (edge.source === activeFocusId || edge.target === activeFocusId);
                        const isDimmed = activeFocusId !== null && !isHighlighted;
                        return (
                          <path
                            key={`${edge.source}->${edge.target}`}
                            d={buildEdgePath(src, dst)}
                            className={`cg-edge ${isHighlighted ? 'is-highlighted' : ''} ${
                              isDimmed ? 'is-dimmed' : ''
                            }`}
                            markerEnd={
                              isHighlighted ? 'url(#cg-arrow-active)' : 'url(#cg-arrow)'
                            }
                          />
                        );
                      })}
                    </g>

                    {/* 文献节点卡片 */}
                    <g className="cg-nodes">
                      {layout.positioned.map(({ node, x, y }) => {
                        const lines = wrapTitleLines(node.title, 25, 2);
                        const isSelected = selectedId === node.id;
                        const isDimmed =
                          activeFocusId !== null && !adjacentIds.has(node.id);
                        const pathInfo = showPathStrip ? pathStepById.get(node.id) : undefined;
                        const firstAuthor = node.authors[0] || '';
                        const subText = [
                          firstAuthor
                            ? node.authors.length > 1
                              ? `${firstAuthor} 等`
                              : firstAuthor
                            : '',
                          node.venue || '',
                        ]
                          .filter(Boolean)
                          .join(' · ');

                        return (
                          <g
                            key={node.id}
                            data-graph-node="true"
                            transform={`translate(${x}, ${y})`}
                            className={`cg-node is-${node.status} ${
                              isSelected ? 'is-selected' : ''
                            } ${isDimmed ? 'is-dimmed' : ''}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedId(node.id);
                            }}
                            onMouseEnter={() => setHoveredId(node.id)}
                            onMouseLeave={() =>
                              setHoveredId((cur) => (cur === node.id ? null : cur))
                            }
                          >
                            <rect
                              width={NODE_W}
                              height={NODE_H}
                              rx={11}
                              className="cg-node-card"
                            />

                            {/* 顶部元信息行 */}
                            <text x={12} y={19} className="cg-node-meta">
                              {node.year ?? '—'}
                              {node.citationCount > 0
                                ? ` · 被引 ${formatCount(node.citationCount)}`
                                : ''}
                            </text>

                            {/* 右上状态标识 */}
                            {node.status === 'deep_read' ? (
                              <g transform={`translate(${NODE_W - 26}, 8)`}>
                                <circle cx={8} cy={8} r={8} className="cg-deep-badge-bg" />
                                <path
                                  d="M 4.8 8.1 L 7.1 10.4 L 11.4 5.8"
                                  className="cg-deep-badge-check"
                                />
                              </g>
                            ) : node.status === 'missing_must_read' ? (
                              <g transform={`translate(${NODE_W - 68}, 7)`}>
                                <rect
                                  width={58}
                                  height={18}
                                  rx={9}
                                  className="cg-cocite-badge-bg"
                                />
                                <text
                                  x={29}
                                  y={12.5}
                                  textAnchor="middle"
                                  className="cg-cocite-badge-text"
                                >
                                  共引 {node.coCitedCount} 篇
                                </text>
                              </g>
                            ) : null}

                            {/* 标题两行 */}
                            <text x={12} y={39} className="cg-node-title">
                              {lines[0]}
                            </text>
                            {lines[1] ? (
                              <text x={12} y={55} className="cg-node-title">
                                {lines[1]}
                              </text>
                            ) : null}

                            {/* 底部作者 / 期刊 */}
                            {subText ? (
                              <text x={12} y={71} className="cg-node-sub">
                                {subText.length > 29 ? `${subText.slice(0, 28)}…` : subText}
                              </text>
                            ) : null}

                            {/* 阅读路径序号微标 */}
                            {pathInfo ? (
                              <g transform="translate(-8, -8)">
                                <circle cx={10} cy={10} r={10} className="cg-path-index-bg" />
                                <text
                                  x={10}
                                  y={14}
                                  textAnchor="middle"
                                  className="cg-path-index-text"
                                >
                                  {pathInfo.index + 1}
                                </text>
                              </g>
                            ) : null}
                          </g>
                        );
                      })}
                    </g>
                  </g>
                </svg>
              )}

              {/* 左下角缩放控件 */}
              {layout.positioned.length > 0 ? (
                <div className="cg-zoom-dock" role="toolbar" aria-label="画布缩放">
                  <button
                    type="button"
                    className="cg-zoom-btn"
                    title="缩小"
                    onClick={() => zoomStep(0.84)}
                  >
                    <Minus size={13} />
                  </button>
                  <span className="cg-zoom-readout">
                    {Math.round(transform.scale * 100)}%
                  </span>
                  <button
                    type="button"
                    className="cg-zoom-btn"
                    title="放大"
                    onClick={() => zoomStep(1.18)}
                  >
                    <Plus size={13} />
                  </button>
                  <span className="cg-zoom-sep" />
                  <button
                    type="button"
                    className="cg-zoom-btn is-fit"
                    title="适应画布"
                    onClick={fitToView}
                  >
                    <Maximize2 size={13} />
                    <span>适应</span>
                  </button>
                </div>
              ) : null}
            </div>

            {/* 底部可切换推荐阅读路径条 */}
            {showPathStrip && readingPathItems.length > 0 ? (
              <section className="cg-path-strip" aria-label="推荐阅读路径">
                <div className="cg-path-strip-head">
                  <Sparkles size={13} />
                  <span className="cg-path-strip-title">推荐阅读路径</span>
                  <span className="cg-path-stages-hint">奠基 → 里程碑 → 前沿</span>
                </div>
                <div className="cg-path-hops">
                  {readingPathItems.map(({ step, node, index }) => {
                    const isActive = selectedId === node.id;
                    return (
                      <div className="cg-path-hop-wrap" key={step.nodeId}>
                        <button
                          type="button"
                          className={`cg-path-hop is-${step.stage} ${
                            isActive ? 'is-active' : ''
                          }`}
                          onClick={() => handleSelectNode(node.id, true)}
                        >
                          <div className="cg-path-hop-top">
                            <span className="cg-path-hop-idx">{index + 1}</span>
                            <span className={`cg-stage-tag is-${step.stage}`}>
                              {STAGE_LABEL[step.stage] ?? step.stage}
                            </span>
                            <span className="cg-path-hop-year">{node.year ?? '—'}</span>
                            <span className={`cg-dot is-${node.status === 'deep_read' ? 'deep' : node.status === 'missing_must_read' ? 'missing' : 'lib'}`} />
                          </div>
                          <div className="cg-path-hop-title">{node.title}</div>
                          <div className="cg-path-hop-reason">{step.reason}</div>
                        </button>
                        {index < readingPathItems.length - 1 ? (
                          <span className="cg-path-arrow" aria-hidden="true">
                            →
                          </span>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </section>
            ) : null}
          </div>

          {/* 右侧文献详情检查器 */}
          {selectedNode ? (
            <aside className="cg-inspector" aria-label="文献详情">
              <div className="cg-inspector-top">
                <span className={`cg-status-badge is-${selectedNode.status}`}>
                  {selectedNode.status === 'deep_read' ? <Check size={12} /> : null}
                  {STATUS_LABEL[selectedNode.status]}
                </span>
                <button
                  type="button"
                  className="cg-inspector-close"
                  title="收起详情"
                  onClick={() => setSelectedId(null)}
                >
                  <X size={14} />
                </button>
              </div>

              <div className="cg-inspector-scroll">
                <h3 className="cg-inspector-title">{selectedNode.title}</h3>

                {selectedNode.authors.length > 0 ? (
                  <p className="cg-inspector-authors">
                    {selectedNode.authors.slice(0, 6).join(', ')}
                    {selectedNode.authors.length > 6 ? ' 等' : ''}
                  </p>
                ) : null}

                <div className="cg-inspector-meta-grid">
                  <div className="cg-meta-cell">
                    <span className="cg-meta-label">年份</span>
                    <span className="cg-meta-value">{selectedNode.year ?? '—'}</span>
                  </div>
                  <div className="cg-meta-cell">
                    <span className="cg-meta-label">总被引</span>
                    <span className="cg-meta-value">
                      {selectedNode.citationCount > 0
                        ? selectedNode.citationCount.toLocaleString()
                        : '—'}
                    </span>
                  </div>
                  {selectedNode.coCitedCount > 0 ? (
                    <div className="cg-meta-cell">
                      <span className="cg-meta-label">书库共引</span>
                      <span className="cg-meta-value">{selectedNode.coCitedCount} 篇</span>
                    </div>
                  ) : null}
                </div>

                {selectedNode.venue ? (
                  <div className="cg-inspector-venue">{selectedNode.venue}</div>
                ) : null}

                {/* 主操作区 */}
                <div className="cg-inspector-actions">
                  {selectedNode.status !== 'missing_must_read' && selectedNode.docKey ? (
                    <button
                      type="button"
                      className="cg-btn-primary"
                      onClick={() => {
                        onOpenDocument?.(selectedNode.docKey!);
                        onClose();
                      }}
                    >
                      <BookOpen size={14} />
                      <span>打开阅读</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="cg-btn-primary is-import"
                      disabled={importingId === selectedNode.id}
                      onClick={() => handleImportMissing(selectedNode)}
                    >
                      {importingId === selectedNode.id ? (
                        <>
                          <Loader2 size={14} className="cg-spin" />
                          <span>拉入中…</span>
                        </>
                      ) : (
                        <>
                          <Download size={14} />
                          <span>一键拉入书库</span>
                        </>
                      )}
                    </button>
                  )}

                  {activeExtUrl ? (
                    <a
                      href={activeExtUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="cg-btn-secondary"
                    >
                      <ExternalLink size={13} />
                      <span>{selectedNode.arxivId ? 'arXiv' : selectedNode.doi ? 'DOI' : '链接'}</span>
                    </a>
                  ) : null}
                </div>

                {activeFeedback ? (
                  <div className={`cg-feedback is-${activeFeedback.kind}`} role="status">
                    <span>{activeFeedback.message}</span>
                    {activeFeedback.externalUrl ? (
                      <a
                        href={activeFeedback.externalUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="cg-feedback-link"
                      >
                        打开原文页面
                        <ExternalLink size={11} />
                      </a>
                    ) : null}
                  </div>
                ) : null}

                {/* 引用它的书库论文 */}
                {selectedCiters.length > 0 ? (
                  <div className="cg-rel-section">
                    <div className="cg-rel-title">
                      引用它的论文 ({selectedCiters.length})
                    </div>
                    <ul className="cg-rel-list">
                      {selectedCiters.map((item) => (
                        <li key={item.id}>
                          <button
                            type="button"
                            className="cg-rel-item"
                            onClick={() => handleSelectNode(item.id, true)}
                          >
                            <span
                              className={`cg-dot is-${
                                item.status === 'deep_read'
                                  ? 'deep'
                                  : item.status === 'missing_must_read'
                                    ? 'missing'
                                    : 'lib'
                              }`}
                            />
                            <span className="cg-rel-item-title">{item.title}</span>
                            <span className="cg-rel-item-year">{item.year ?? ''}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {/* 图中参考文献 */}
                {selectedRefs.length > 0 ? (
                  <div className="cg-rel-section">
                    <div className="cg-rel-title">
                      引用的前置文献 ({selectedRefs.length})
                    </div>
                    <ul className="cg-rel-list">
                      {selectedRefs.map((item) => (
                        <li key={item.id}>
                          <button
                            type="button"
                            className="cg-rel-item"
                            onClick={() => handleSelectNode(item.id, true)}
                          >
                            <span
                              className={`cg-dot is-${
                                item.status === 'deep_read'
                                  ? 'deep'
                                  : item.status === 'missing_must_read'
                                    ? 'missing'
                                    : 'lib'
                              }`}
                            />
                            <span className="cg-rel-item-title">{item.title}</span>
                            <span className="cg-rel-item-year">{item.year ?? ''}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            </aside>
          ) : null}
        </div>
      </div>
    </AppDialog>
  );
}
