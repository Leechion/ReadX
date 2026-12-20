import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  MiniMap,
  Panel,
  useReactFlow,
  useStore,
  type Edge,
  type Node,
} from '@xyflow/react';
import type { DocumentSummary } from '@cbct/shared';
import type {
  IdeaCanvasNode,
  IdeaStatus,
  ResearchIdea,
} from '../../../api/client';
import { IDEA_STATUS_META, IDEA_STATUS_ORDER } from '../../../lib/researchIdeas';
import { Icon } from '../../ui/Icon';
import { useIdeaCanvasView } from './ideaCanvasContext';
import {
  CARD_HEIGHT,
  CARD_WIDTH,
  NOTE_H,
  NOTE_W,
  PAPER_H,
  PAPER_W,
  REGION_DEFAULT_H,
  REGION_DEFAULT_W,
  regionHeightForRows,
  regionWidthForColumns,
  type IdeaCardData,
  type NoteNodeData,
  type PaperNodeData,
  type RegionNodeData,
} from './ideaCanvasModel';
import {
  ColorDot,
  ColorPalette,
  GRID_CHOICES,
  GridChoice,
} from './ideaCanvasSwatches';
import {
  loadCanvasMinimapVisible,
  saveCanvasMinimapVisible,
} from './ideaCanvasStorage';

const DOCK_BTN_BASE =
  'inline-flex size-8 shrink-0 items-center justify-center rounded-full border-0 cursor-pointer transition-colors disabled:pointer-events-none disabled:opacity-40';
const DOCK_BTN = `${DOCK_BTN_BASE} bg-transparent text-ink-muted hover:bg-surface-hover hover:text-ink`;
const DOCK_BTN_PRESSED = `${DOCK_BTN_BASE} bg-accent text-on-accent`;
const DOCK_BTN_DANGER = `${DOCK_BTN_BASE} bg-transparent text-ink-muted hover:bg-bad-soft hover:text-bad`;

function DockButton({
  label,
  onClick,
  disabled,
  danger,
  pressed,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
  pressed?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={danger ? DOCK_BTN_DANGER : pressed ? DOCK_BTN_PRESSED : DOCK_BTN}
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      aria-pressed={pressed}
      title={label}
    >
      {children}
    </button>
  );
}

function DockDivider() {
  return <span className="mx-1 h-5 w-px shrink-0 bg-line-strong" aria-hidden="true" />;
}

/** Lightweight upward popover without external menu dependencies. */
function DockPopover({
  label,
  trigger,
  wide = false,
  children,
}: {
  label: string;
  trigger: ReactNode;
  wide?: boolean;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as globalThis.Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  return (
    <div ref={wrapRef} className="relative flex items-center">
      <button
        type="button"
        className={open ? DOCK_BTN_PRESSED : DOCK_BTN}
        onClick={() => setOpen((v) => !v)}
        aria-label={label}
        aria-expanded={open}
        title={label}
      >
        {trigger}
      </button>
      {open ? (
        <div
          className={`absolute bottom-full left-1/2 mb-2 -translate-x-1/2 rounded-xl border border-line-strong bg-surface p-1.5 shadow-lg z-(--z-popover) ${
            wide ? 'w-64' : 'w-48'
          }`}
        >
          {children(() => setOpen(false))}
        </div>
      ) : null}
    </div>
  );
}

const ZOOM_STEP_MS = 150;
const MINIMAP_ASPECT = 150 / 200;
const MINIMAP_FALLBACK_W = 196;
const ZOOM_EPSILON = 0.001;

export function IdeaCanvasViewportPanel() {
  const { zoomIn, zoomOut, zoomTo } = useReactFlow();
  const zoom = useStore((s) => s.transform[2]);
  const minZoom = useStore((s) => s.minZoom);
  const maxZoom = useStore((s) => s.maxZoom);

  const [mapVisible, setMapVisible] = useState(loadCanvasMinimapVisible);
  const pillRef = useRef<HTMLDivElement>(null);
  const [pillWidth, setPillWidth] = useState(0);

  useLayoutEffect(() => {
    const el = pillRef.current;
    if (!el) return;
    const measure = () => setPillWidth(el.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const mapWidth = pillWidth || MINIMAP_FALLBACK_W;

  return (
    <Panel position="bottom-right" data-canvas-export-skip="">
      <div className="flex flex-col items-end gap-2">
        {mapVisible ? (
          <MiniMap
            pannable
            zoomable
            className="canvas-minimap shadow-md"
            style={{
              position: 'static',
              margin: 0,
              width: mapWidth,
              height: Math.round(mapWidth * MINIMAP_ASPECT),
            }}
          />
        ) : null}
        <div
          ref={pillRef}
          className="flex items-center gap-0.5 rounded-full border border-line-strong bg-surface/95 p-1 shadow-md backdrop-blur-sm"
          role="toolbar"
          aria-label="画布视口控制"
        >
          <DockButton
            label={mapVisible ? '隐藏缩略小地图' : '显示缩略小地图'}
            pressed={mapVisible}
            onClick={() => {
              const next = !mapVisible;
              setMapVisible(next);
              saveCanvasMinimapVisible(next);
            }}
          >
            <Icon name="map" size={15} />
          </DockButton>
          <DockDivider />
          <DockButton
            label="缩小画布"
            onClick={() => void zoomOut({ duration: ZOOM_STEP_MS })}
            disabled={zoom <= minZoom + ZOOM_EPSILON}
          >
            <Icon name="zoomOut" size={15} />
          </DockButton>
          <button
            type="button"
            className="inline-flex h-8 w-12 shrink-0 items-center justify-center rounded-full border-0 bg-transparent font-mono text-[11px] text-ink-muted cursor-pointer transition-colors hover:bg-surface-hover hover:text-ink"
            onClick={() => void zoomTo(1, { duration: ZOOM_STEP_MS })}
            aria-label="重置缩放到 100%"
            title="重置缩放到 100%"
          >
            {Math.round(zoom * 100)}%
          </button>
          <DockButton
            label="放大画布"
            onClick={() => void zoomIn({ duration: ZOOM_STEP_MS })}
            disabled={zoom >= maxZoom - ZOOM_EPSILON}
          >
            <Icon name="zoomIn" size={15} />
          </DockButton>
        </div>
      </div>
    </Panel>
  );
}

function AddNodePopover({
  ideas,
  documents,
  onAddNode,
  onNewIdeaAt,
}: {
  ideas: readonly ResearchIdea[];
  documents: readonly DocumentSummary[];
  onAddNode: (input: Omit<IdeaCanvasNode, 'id'>) => void;
  onNewIdeaAt: (point: { x: number; y: number }) => void;
}) {
  const { screenToFlowPosition } = useReactFlow();
  const [subTab, setSubTab] = useState<'main' | 'ideas' | 'papers' | 'status'>('main');
  const [search, setSearch] = useState('');

  const dropPoint = (width: number, height: number) => {
    const center = screenToFlowPosition({
      x: window.innerWidth / 2,
      y: window.innerHeight / 2,
    });
    const jitter = () => Math.round(Math.random() * 48 - 24);
    return {
      x: Math.round(center.x - width / 2 + jitter()),
      y: Math.round(center.y - height / 2 + jitter()),
    };
  };

  const filteredIdeas = useMemo(() => {
    const q = search.trim().toLowerCase();
    return ideas
      .filter((i) => !q || (i.question + i.hypothesis).toLowerCase().includes(q))
      .slice(0, 14);
  }, [ideas, search]);

  const filteredDocs = useMemo(() => {
    const q = search.trim().toLowerCase();
    return documents
      .filter((d) => !q || `${d.title} ${d.authors ?? ''}`.toLowerCase().includes(q))
      .slice(0, 14);
  }, [documents, search]);

  return (
    <DockPopover
      label="添加元素到画布"
      wide
      trigger={<Icon name="plus" size={16} />}
    >
      {(close) => (
        <div className="flex flex-col gap-1 text-xs text-ink">
          {subTab !== 'main' ? (
            <>
              <div className="flex items-center gap-1.5 border-b border-line px-1 pb-1.5 mb-1">
                <button
                  type="button"
                  className="inline-flex size-6 items-center justify-center rounded border-0 bg-transparent text-ink-muted cursor-pointer hover:bg-surface-hover"
                  onClick={() => {
                    setSubTab('main');
                    setSearch('');
                  }}
                >
                  <Icon name="left" size={13} />
                </button>
                <span className="font-medium text-ink">
                  {subTab === 'ideas'
                    ? '钉选已有想法'
                    : subTab === 'papers'
                      ? '钉选文献锚点'
                      : '新建状态自动分区'}
                </span>
              </div>
              {subTab !== 'status' ? (
                <input
                  type="search"
                  autoFocus
                  placeholder="筛选…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="rx-input mb-1 h-7 px-2 text-xs"
                />
              ) : null}
              <div className="max-h-56 overflow-y-auto flex flex-col gap-0.5">
                {subTab === 'status'
                  ? IDEA_STATUS_ORDER.map((status: IdeaStatus) => (
                      <button
                        key={status}
                        type="button"
                        className="flex items-center justify-between rounded-lg border-0 bg-transparent px-2.5 py-1.5 text-left text-xs text-ink cursor-pointer hover:bg-surface-hover"
                        onClick={() => {
                          const pt = dropPoint(REGION_DEFAULT_W, REGION_DEFAULT_H);
                          onAddNode({
                            kind: 'status_region',
                            status,
                            title: IDEA_STATUS_META[status].label,
                            gridColumns: 2,
                            x: pt.x,
                            y: pt.y,
                            width: regionWidthForColumns(2),
                            height: regionHeightForRows(2),
                          });
                          setSubTab('main');
                          close();
                        }}
                      >
                        <span>{IDEA_STATUS_META[status].label}</span>
                        <span className="font-mono text-[10px] text-ink-faint">{status}</span>
                      </button>
                    ))
                  : subTab === 'ideas'
                    ? filteredIdeas.length === 0
                      ? <p className="m-0 py-4 text-center text-ink-faint">没有匹配想法</p>
                      : filteredIdeas.map((idea) => (
                          <button
                            key={idea.id}
                            type="button"
                            className="flex flex-col rounded-lg border-0 bg-transparent px-2.5 py-1.5 text-left cursor-pointer hover:bg-surface-hover"
                            onClick={() => {
                              const pt = dropPoint(CARD_WIDTH, CARD_HEIGHT);
                              onAddNode({
                                kind: 'idea',
                                ideaId: idea.id,
                                x: pt.x,
                                y: pt.y,
                                width: CARD_WIDTH,
                                height: CARD_HEIGHT,
                              });
                              setSubTab('main');
                              setSearch('');
                              close();
                            }}
                          >
                            <span className="truncate font-medium text-ink">
                              {idea.question || idea.hypothesis || '未命名想法'}
                            </span>
                            <span className="text-[10px] text-ink-faint">
                              {IDEA_STATUS_META[idea.status]?.label}
                            </span>
                          </button>
                        ))
                    : filteredDocs.length === 0
                      ? <p className="m-0 py-4 text-center text-ink-faint">没有匹配文献</p>
                      : filteredDocs.map((doc) => (
                          <button
                            key={doc.key}
                            type="button"
                            className="flex flex-col rounded-lg border-0 bg-transparent px-2.5 py-1.5 text-left cursor-pointer hover:bg-surface-hover"
                            onClick={() => {
                              const pt = dropPoint(PAPER_W, PAPER_H);
                              onAddNode({
                                kind: 'paper',
                                paperKey: doc.key,
                                title: doc.title,
                                color: 'info',
                                x: pt.x,
                                y: pt.y,
                                width: PAPER_W,
                                height: PAPER_H,
                              });
                              setSubTab('main');
                              setSearch('');
                              close();
                            }}
                          >
                            <span className="truncate font-medium text-ink">{doc.title}</span>
                            {doc.authors ? (
                              <span className="truncate text-[10px] text-ink-faint">
                                {doc.authors}
                              </span>
                            ) : null}
                          </button>
                        ))}
              </div>
            </>
          ) : (
            <>
              <button
                type="button"
                className="flex items-center gap-2 rounded-lg border-0 bg-transparent px-2.5 py-2 text-left font-medium text-accent cursor-pointer hover:bg-accent-soft"
                onClick={() => {
                  const pt = dropPoint(CARD_WIDTH, CARD_HEIGHT);
                  onNewIdeaAt(pt);
                  close();
                }}
              >
                <Icon name="sparkles" size={14} />
                <span>新建研究想法卡片</span>
              </button>
              <button
                type="button"
                className="flex items-center gap-2 rounded-lg border-0 bg-transparent px-2.5 py-1.5 text-left text-ink cursor-pointer hover:bg-surface-hover"
                onClick={() => {
                  const pt = dropPoint(NOTE_W, NOTE_H);
                  onAddNode({
                    kind: 'note',
                    content: '',
                    color: 'amber',
                    x: pt.x,
                    y: pt.y,
                    width: NOTE_W,
                    height: NOTE_H,
                  });
                  close();
                }}
              >
                <Icon name="stickyNote" size={14} className="text-ink-muted" />
                <span>新建便利贴 (Note)</span>
              </button>
              <button
                type="button"
                className="flex items-center gap-2 rounded-lg border-0 bg-transparent px-2.5 py-1.5 text-left text-ink cursor-pointer hover:bg-surface-hover"
                onClick={() => {
                  const pt = dropPoint(REGION_DEFAULT_W, REGION_DEFAULT_H);
                  onAddNode({
                    kind: 'custom_region',
                    title: '新主题分区',
                    gridColumns: 2,
                    memberIds: [],
                    x: pt.x,
                    y: pt.y,
                    width: regionWidthForColumns(2),
                    height: regionHeightForRows(2),
                  });
                  close();
                }}
              >
                <Icon name="folderPlus" size={14} className="text-ink-muted" />
                <span>新建主题分组区域</span>
              </button>
              <div className="my-1 h-px bg-line" />
              <button
                type="button"
                className="flex items-center justify-between rounded-lg border-0 bg-transparent px-2.5 py-1.5 text-left text-ink cursor-pointer hover:bg-surface-hover"
                onClick={() => setSubTab('status')}
              >
                <span className="flex items-center gap-2">
                  <Icon name="layers" size={14} className="text-ink-muted" />
                  <span>状态自动分区</span>
                </span>
                <Icon name="right" size={12} className="text-ink-faint" />
              </button>
              <button
                type="button"
                className="flex items-center justify-between rounded-lg border-0 bg-transparent px-2.5 py-1.5 text-left text-ink cursor-pointer hover:bg-surface-hover"
                onClick={() => setSubTab('ideas')}
              >
                <span className="flex items-center gap-2">
                  <Icon name="flask" size={14} className="text-ink-muted" />
                  <span>钉选已有想法</span>
                </span>
                <Icon name="right" size={12} className="text-ink-faint" />
              </button>
              <button
                type="button"
                className="flex items-center justify-between rounded-lg border-0 bg-transparent px-2.5 py-1.5 text-left text-ink cursor-pointer hover:bg-surface-hover"
                onClick={() => setSubTab('papers')}
              >
                <span className="flex items-center gap-2">
                  <Icon name="book" size={14} className="text-ink-muted" />
                  <span>钉选文献锚点</span>
                </span>
                <Icon name="right" size={12} className="text-ink-faint" />
              </button>
            </>
          )}
        </div>
      )}
    </DockPopover>
  );
}

function RegionActions({ data }: { data: RegionNodeData }) {
  const {
    expandedRegions,
    setRegionExpanded,
    setRenamingRegionId,
    patchBoardNode,
    deleteBoardNode,
  } = useIdeaCanvasView();
  const { dbNode, memberTotal, visibleCount } = data;
  const expanded = expandedRegions.has(dbNode.id);
  const hasHidden = memberTotal > visibleCount;

  const setGrid = (columns: number, rows: number) => {
    patchBoardNode(dbNode.id, {
      gridColumns: columns,
      gridRows: rows,
      ...(columns > 0 ? { width: regionWidthForColumns(columns) } : {}),
      ...(rows > 0 ? { height: regionHeightForRows(rows) } : {}),
    });
  };

  return (
    <>
      <DockButton label="重命名分区" onClick={() => setRenamingRegionId(dbNode.id)}>
        <Icon name="pen" size={15} />
      </DockButton>
      <DockButton
        label={dbNode.collapsed ? '展开分区' : '折叠为胶囊'}
        onClick={() => patchBoardNode(dbNode.id, { collapsed: !dbNode.collapsed })}
      >
        <Icon name={dbNode.collapsed ? 'chevronsUpDown' : 'chevronsDownUp'} size={15} />
      </DockButton>
      {hasHidden || expanded ? (
        <DockButton
          label={expanded ? '收起多余卡片' : '显示全部卡片'}
          onClick={() => setRegionExpanded(dbNode.id, !expanded)}
        >
          <Icon name={expanded ? 'minimize' : 'expand'} size={15} />
        </DockButton>
      ) : null}
      <DockPopover label="调整网格列数/行数" trigger={<Icon name="grid" size={15} />}>
        {() => (
          <div className="flex flex-col gap-1.5 text-xs">
            <span className="px-1 text-[11px] text-ink-faint">每行列数</span>
            <div className="grid grid-cols-4 gap-1">
              <GridChoice
                label="自动"
                active={(dbNode.gridColumns ?? 0) === 0}
                onSelect={() => setGrid(0, dbNode.gridRows ?? 0)}
              />
              {GRID_CHOICES.map((n) => (
                <GridChoice
                  key={n}
                  label={String(n)}
                  active={dbNode.gridColumns === n}
                  onSelect={() => setGrid(n, dbNode.gridRows ?? 0)}
                />
              ))}
            </div>
            <span className="px-1 pt-1 text-[11px] text-ink-faint">最大可见行数</span>
            <div className="grid grid-cols-4 gap-1">
              <GridChoice
                label="自动"
                active={(dbNode.gridRows ?? 0) === 0}
                onSelect={() => setGrid(dbNode.gridColumns ?? 0, 0)}
              />
              {GRID_CHOICES.map((n) => (
                <GridChoice
                  key={n}
                  label={String(n)}
                  active={dbNode.gridRows === n}
                  onSelect={() => setGrid(dbNode.gridColumns ?? 0, n)}
                />
              ))}
            </div>
          </div>
        )}
      </DockPopover>
      <DockPopover
        label="分区配色"
        trigger={<ColorDot value={dbNode.color} size={15} />}
      >
        {(close) => (
          <ColorPalette
            value={dbNode.color}
            onSelect={(color) => {
              patchBoardNode(dbNode.id, { color });
              close();
            }}
          />
        )}
      </DockPopover>
      <DockButton
        label="移除分区"
        danger
        onClick={() => deleteBoardNode(dbNode.id)}
      >
        <Icon name="trash" size={15} />
      </DockButton>
    </>
  );
}

function IdeaCardActions({
  data,
  detail,
}: {
  data: IdeaCardData;
  detail: boolean;
}) {
  const {
    setCardDetail,
    detachMember,
    removeMember,
    deleteBoardNode,
    openIdeaDrawer,
    startEditIdea,
    patchBoardNode,
  } = useIdeaCanvasView();

  const { idea, pinNodeId, regionId, regionOwnsMembers } = data;
  if (!idea) {
    return pinNodeId ? (
      <DockButton label="移除失效卡片" danger onClick={() => deleteBoardNode(pinNodeId)}>
        <Icon name="trash" size={15} />
      </DockButton>
    ) : null;
  }

  return (
    <>
      {detail ? (
        <DockButton
          label="收起卡片"
          onClick={() => pinNodeId && setCardDetail(pinNodeId, false)}
        >
          <Icon name="minimize" size={15} />
        </DockButton>
      ) : (
        <>
          <DockButton
            label="画布内展开详情"
            onClick={() => {
              if (pinNodeId) setCardDetail(pinNodeId, true);
              else if (regionId) detachMember(regionId, idea.id, { expand: true });
            }}
          >
            <Icon name="expand" size={15} />
          </DockButton>
          <DockButton
            label="右侧栏查看详情"
            onClick={() => openIdeaDrawer(idea.id)}
          >
            <Icon name="panel" size={15} />
          </DockButton>
        </>
      )}
      <DockButton label="编辑想法与证据" onClick={() => startEditIdea(idea)}>
        <Icon name="pen" size={15} />
      </DockButton>
      {pinNodeId ? (
        <DockPopover
          label="卡片配色"
          trigger={<ColorDot value={data.color} size={15} />}
        >
          {(close) => (
            <ColorPalette
              value={data.color}
              onSelect={(color) => {
                patchBoardNode(pinNodeId, { color });
                close();
              }}
            />
          )}
        </DockPopover>
      ) : null}
      {regionId ? (
        <>
          <DockButton
            label="拖出为独立卡片"
            onClick={() => detachMember(regionId, idea.id)}
          >
            <Icon name="unlink" size={15} />
          </DockButton>
          {regionOwnsMembers ? (
            <DockButton
              label="从该分区移除"
              danger
              onClick={() => removeMember(regionId, idea.id)}
            >
              <Icon name="trash" size={15} />
            </DockButton>
          ) : null}
        </>
      ) : null}
      {pinNodeId ? (
        <DockButton
          label="从画布移除卡片（保留数据）"
          danger
          onClick={() => deleteBoardNode(pinNodeId)}
        >
          <Icon name="trash" size={15} />
        </DockButton>
      ) : null}
    </>
  );
}

const EDGE_LABELS = ['启发', '支撑', '衍生', '对比', '验证'] as const;

export function IdeaCanvasDock({
  ideas,
  documents,
  selectedNodes,
  selectedEdges,
  selectedIdeaCount,
  exporting,
  exportDisabled,
  onAddNode,
  onNewIdeaAt,
  onFitView,
  onAutoArrange,
  onExportPng,
  onGroupSelection,
  onDeleteSelection,
  onUpdateEdgeLabel,
}: {
  ideas: readonly ResearchIdea[];
  documents: readonly DocumentSummary[];
  selectedNodes: Node[];
  selectedEdges: Edge[];
  selectedIdeaCount: number;
  exporting: boolean;
  exportDisabled: boolean;
  onAddNode: (input: Omit<IdeaCanvasNode, 'id'>) => void;
  onNewIdeaAt: (point: { x: number; y: number }) => void;
  onFitView: () => void;
  onAutoArrange: () => void;
  onExportPng: () => void;
  onGroupSelection: () => void;
  onDeleteSelection: () => void;
  onUpdateEdgeLabel: (edgeId: string, label: string) => void;
}) {
  const { patchBoardNode, deleteBoardNode, openDocument, createIdeaFromPaper } =
    useIdeaCanvasView();
  const boardWidth = useStore((s) => s.width);

  const singleNode = selectedNodes.length === 1 && selectedEdges.length === 0 ? selectedNodes[0] : null;
  const singleEdge = selectedEdges.length === 1 && selectedNodes.length === 0 ? selectedEdges[0] : null;

  let elementActions: ReactNode = null;
  if (singleNode) {
    switch (singleNode.type) {
      case 'region':
        elementActions = (
          <RegionActions data={singleNode.data as unknown as RegionNodeData} />
        );
        break;
      case 'ideaCard':
      case 'ideaDetail':
        elementActions = (
          <IdeaCardActions
            data={singleNode.data as unknown as IdeaCardData}
            detail={singleNode.type === 'ideaDetail'}
          />
        );
        break;
      case 'note': {
        const dbNode = (singleNode.data as unknown as NoteNodeData).dbNode;
        elementActions = (
          <>
            <DockPopover
              label="便利贴配色"
              trigger={<Icon name="palette" size={15} />}
            >
              {(close) => (
                <ColorPalette
                  value={dbNode.color}
                  onSelect={(color) => {
                    patchBoardNode(dbNode.id, { color });
                    close();
                  }}
                />
              )}
            </DockPopover>
            <DockButton label="删除便利贴" danger onClick={() => deleteBoardNode(dbNode.id)}>
              <Icon name="trash" size={15} />
            </DockButton>
          </>
        );
        break;
      }
      case 'paper': {
        const { dbNode, doc } = singleNode.data as unknown as PaperNodeData;
        elementActions = (
          <>
            {doc ? (
              <>
                <DockButton label="打开文献阅读" onClick={() => openDocument(doc.id)}>
                  <Icon name="ext" size={15} />
                </DockButton>
                <DockButton label="从此文献衍生想法" onClick={() => createIdeaFromPaper(doc)}>
                  <Icon name="sparkles" size={15} />
                </DockButton>
              </>
            ) : null}
            <DockPopover label="卡片配色" trigger={<Icon name="palette" size={15} />}>
              {(close) => (
                <ColorPalette
                  value={dbNode.color}
                  onSelect={(color) => {
                    patchBoardNode(dbNode.id, { color });
                    close();
                  }}
                />
              )}
            </DockPopover>
            <DockButton label="移除文献锚点" danger onClick={() => deleteBoardNode(dbNode.id)}>
              <Icon name="trash" size={15} />
            </DockButton>
          </>
        );
        break;
      }
    }
  } else if (singleEdge) {
    elementActions = (
      <>
        <div className="flex items-center gap-0.5 px-1">
          {EDGE_LABELS.map((label) => (
            <button
              key={label}
              type="button"
              className={`rounded-full border-0 px-2 py-1 text-[11px] cursor-pointer transition-colors ${
                singleEdge.label === label
                  ? 'bg-accent text-on-accent'
                  : 'bg-transparent text-ink-muted hover:bg-surface-hover hover:text-ink'
              }`}
              onClick={() => onUpdateEdgeLabel(singleEdge.id, singleEdge.label === label ? '' : label)}
            >
              {label}
            </button>
          ))}
        </div>
        <DockButton label="删除连线" danger onClick={onDeleteSelection}>
          <Icon name="trash" size={15} />
        </DockButton>
      </>
    );
  } else if (selectedNodes.length + selectedEdges.length > 1) {
    elementActions = (
      <>
        <span className="px-2 font-mono text-[11px] text-ink-muted">
          已选 {selectedNodes.length + selectedEdges.length} 项
        </span>
        <DockButton
          label="将选中想法归入新分区"
          onClick={onGroupSelection}
          disabled={selectedIdeaCount === 0}
        >
          <Icon name="sparkles" size={15} />
        </DockButton>
        <DockButton label="移除所选元素" danger onClick={onDeleteSelection}>
          <Icon name="trash" size={15} />
        </DockButton>
      </>
    );
  }

  return (
    <Panel position="bottom-center" data-canvas-export-skip="">
      <div
        className="flex flex-wrap items-center justify-center gap-0.5 rounded-full border border-line-strong bg-surface/95 p-1 shadow-md backdrop-blur-sm"
        style={{
          maxWidth: boardWidth > 540 ? `calc(${boardWidth}px - 260px)` : '92vw',
        }}
        role="toolbar"
        aria-label="研究画布工具栏"
      >
        <AddNodePopover
          ideas={ideas}
          documents={documents}
          onAddNode={onAddNode}
          onNewIdeaAt={onNewIdeaAt}
        />
        <DockButton label="适应全部节点视野" onClick={onFitView}>
          <Icon name="expand" size={15} />
        </DockButton>
        <DockButton label="自动整齐排版" onClick={onAutoArrange}>
          <Icon name="grid" size={15} />
        </DockButton>
        <DockButton
          label="导出画布为 PNG"
          onClick={onExportPng}
          disabled={exporting || exportDisabled}
        >
          <Icon name={exporting ? 'loader' : 'image'} size={15} />
        </DockButton>
        {elementActions ? (
          <>
            <DockDivider />
            {elementActions}
          </>
        ) : null}
      </div>
    </Panel>
  );
}
