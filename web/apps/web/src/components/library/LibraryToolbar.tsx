import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import { api } from '../../api/client';
import { Icon } from '../ui/Icon';
import { Button, DropdownPresence, IconButton, RxSelect, Segmented } from '../ui/Primitives';
import { GlassBadge, GlassSearch, type GlassSearchItem, type GlassSearchLayer } from '../leibox';
import type { GridDensity, Layout, SortKey, StatusFilter, ViewId } from './types';

export interface LibraryToolbarProps {
  titleLabel: string;
  view: ViewId;
  categoryFilter: string;
  categories?: string[];
  allDocuments?: DocumentSummary[];
  onSelectCategory?: (category: string) => void;
  onOpenDocument?: (id: string) => void;
  onOpenAtPage?: (key: string, page: number, query: string) => void;
  onOpenImport?: () => void;
  onOpenLocalDocument?: () => void;
  onCreateMarkdown?: () => void;
  collapsed: boolean;
  onToggleSidebar: () => void;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  input: string;
  onInputChange: (value: string) => void;
  searchMode: 'meta' | 'fulltext';
  onSearchModeChange: (mode: 'meta' | 'fulltext') => void;
  fulltextQueryMode: 'phrase' | 'terms';
  onFulltextQueryModeChange: (mode: 'phrase' | 'terms') => void;
  fulltextActive: boolean;
  isReady: boolean;
  activeCount: number;
  runningJobsCount: number;
  doneCount: number;
  readingCount: number;
  hasTrashItems: boolean;
  onEmptyTrash: () => void;
  onOpenCitation: () => void;
  onOpenCitationGraph?: () => void;
  onOpenEvidenceMatrix?: () => void;
  onOpenSyncSettings: () => void;
  onOpenRag: () => void;
  onOpenFlashcards: () => void;
  onOpenGlossary: () => void;
  onOpenShare: () => void;
  missingPdfCount: number;
  fetchingArxiv: boolean;
  onFetchMissingArxiv: () => void;
  onStopFetchingArxiv: () => void;
  statusFilter: StatusFilter;
  onStatusFilterChange: (value: StatusFilter) => void;
  tags: string[];
  tagFilter: string;
  onTagFilterChange: (value: string) => void;
  sort: { key: SortKey; reverse: boolean };
  onSortSelect: (key: SortKey, reverse: boolean) => void;
  layout: Layout;
  onLayoutChange: (layout: Layout) => void;
  gridDensity: GridDensity;
  onGridDensityChange: (density: GridDensity) => void;
}

export const LibraryToolbar = memo(function LibraryToolbar({
  titleLabel,
  view,
  categoryFilter,
  categories = [],
  allDocuments = [],
  onSelectCategory,
  onOpenDocument,
  onOpenAtPage,
  onOpenImport,
  onOpenLocalDocument,
  onCreateMarkdown,
  collapsed,
  onToggleSidebar,
  inspectorOpen,
  onToggleInspector,
  input,
  onInputChange,
  searchMode,
  onSearchModeChange,
  fulltextQueryMode,
  onFulltextQueryModeChange,
  fulltextActive,
  isReady,
  activeCount,
  runningJobsCount,
  doneCount,
  readingCount,
  hasTrashItems,
  onEmptyTrash,
  onOpenCitation,
  onOpenCitationGraph,
  onOpenEvidenceMatrix,
  onOpenSyncSettings,
  onOpenRag,
  onOpenFlashcards,
  onOpenGlossary,
  onOpenShare,
  missingPdfCount,
  fetchingArxiv,
  onFetchMissingArxiv,
  onStopFetchingArxiv,
  statusFilter,
  onStatusFilterChange,
  tags,
  tagFilter,
  onTagFilterChange,
  sort,
  onSortSelect,
  layout,
  onLayoutChange,
  gridDensity,
  onGridDensityChange,
}: LibraryToolbarProps) {
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement | null>(null);
  const moreButtonRef = useRef<HTMLButtonElement | null>(null);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const viewMenuRef = useRef<HTMLDivElement | null>(null);
  const viewButtonRef = useRef<HTMLButtonElement | null>(null);
  const [glassLayer, setGlassLayer] = useState<string | null>(searchMode === 'fulltext' ? 'fulltext' : null);

  useEffect(() => {
    setGlassLayer((prev) => {
      if (searchMode === 'fulltext') return 'fulltext';
      return prev === 'fulltext' ? null : prev;
    });
  }, [searchMode]);

  const searchLayers = useMemo<GlassSearchLayer[]>(() => {
    const paperItems: GlassSearchItem[] = allDocuments.map((doc) => ({
      value: doc.id,
      label: doc.title || doc.key,
      description: [doc.translatedTitle, (doc.authors ?? [])[0], doc.year ? String(doc.year) : '', doc.venue]
        .filter(Boolean)
        .join(' · '),
      keywords: [
        doc.key,
        doc.translatedTitle ?? '',
        ...(doc.authors ?? []),
        doc.venue ?? '',
      ].filter(Boolean),
    }));

    const shelfItems: GlassSearchItem[] = [
      ...categories.map((cat) => ({
        value: `cat:${cat}`,
        label: cat,
        description: '书架分类',
        keywords: ['书架', '分类', cat],
      })),
      ...tags.map((tag) => ({
        value: `tag:${tag}`,
        label: `#${tag}`,
        description: '文献标签',
        keywords: ['标签', tag],
      })),
    ];

    const actionItems: GlassSearchItem[] = [
      ...(onOpenCitationGraph
        ? [{ value: 'citation-graph', label: '引文图谱', description: '演化脉络与缺失必读发现', keywords: ['引文', '图谱', 'citation', 'graph'] }]
        : []),
      ...(onOpenEvidenceMatrix
        ? [{ value: 'evidence-matrix', label: '对比矩阵', description: '多篇论文结构化对比与页码溯源', keywords: ['对比', '矩阵', 'matrix', 'evidence'] }]
        : []),
      { value: 'rag', label: '全库智能问答 (RAG)', description: '基于已入库论文语义检索问答', keywords: ['问答', 'rag', 'ai'] },
      { value: 'flashcards', label: '记忆闪卡复习', description: '间隔重复卡片与知识点巩固', keywords: ['闪卡', '复习', 'flashcard'] },
      { value: 'glossary', label: '专业术语表', description: '管理中英术语与译文对照', keywords: ['术语', '词汇', 'glossary'] },
      { value: 'citation', label: '导出书目引用', description: 'BibTeX / RIS / CSL 格式导出', keywords: ['导出', '引用', 'bibtex'] },
      ...(onOpenLocalDocument
        ? [{ value: 'open-local', label: '打开本地 Markdown / PDF 文档 (Ctrl+O)', description: '直接打开本机 .md / .pdf 文档并进入编辑器', keywords: ['打开', '本地', 'md', 'markdown', 'pdf', 'open', 'editor'] }]
        : []),
      ...(onCreateMarkdown
        ? [{ value: 'new-md', label: '新建 Markdown 文档 (Ctrl+N)', description: '创建新 Markdown 笔记并进入分栏编辑器', keywords: ['新建', '笔记', 'md', 'markdown', 'new'] }]
        : []),
      ...(onOpenImport
        ? [{ value: 'import', label: '导入 PDF / EPUB 论文', description: '本地文件、arXiv 或 Zotero 导入', keywords: ['导入', '上传', 'pdf'] }]
        : []),
      { value: 'sync', label: '跨设备同步设置', description: 'WebDAV / 云端书库同步', keywords: ['同步', 'sync'] },
    ];

    return [
      {
        value: 'papers',
        label: '论文',
        icon: <Icon name="file" size={16} />,
        items: paperItems,
      },
      {
        value: 'fulltext',
        label: '全文',
        icon: <Icon name="book" size={16} />,
        search: async (q, signal) => {
          const trimmed = q.trim();
          if (trimmed.length < 2) return [];
          const res = await api.search(trimmed, signal, {
            mode: fulltextQueryMode,
            category: categoryFilter || undefined,
          });
          return (res.hits ?? []).slice(0, 12).map((hit, idx) => ({
            value: `ft:${hit.key}:${hit.page}:${idx}`,
            label: hit.title || hit.key,
            description: `P.${hit.page} · ${`${hit.before ?? ''}${hit.match ?? ''}${hit.after ?? ''}`.trim()}`,
          }));
        },
      },
      {
        value: 'shelves',
        label: '书架',
        icon: <Icon name="shelves" size={16} />,
        items: shelfItems,
      },
      {
        value: 'actions',
        label: '快捷',
        icon: <Icon name="lightning" size={16} />,
        items: actionItems,
      },
    ];
  }, [allDocuments, categories, tags, fulltextQueryMode, categoryFilter, onOpenImport, onOpenLocalDocument, onCreateMarkdown, onOpenCitationGraph, onOpenEvidenceMatrix]);

  const handleGlassLayerChange = useCallback(
    (next: string | null) => {
      setGlassLayer(next);
      if (next === 'fulltext') {
        if (searchMode !== 'fulltext') onSearchModeChange('fulltext');
      } else if (searchMode === 'fulltext') {
        onSearchModeChange('meta');
      }
    },
    [searchMode, onSearchModeChange],
  );

  const handleGlassAction = useCallback(
    (item: GlassSearchItem, layer: GlassSearchLayer) => {
      if (layer.value === 'papers') {
        onOpenDocument?.(item.value);
        return;
      }
      if (layer.value === 'fulltext' && item.value.startsWith('ft:')) {
        const parts = item.value.split(':');
        const docKey = parts[1];
        const page = Number(parts[2] ?? 1);
        if (docKey) {
          if (onOpenAtPage) onOpenAtPage(docKey, Number.isFinite(page) ? page : 1, input.trim());
          else onOpenDocument?.(docKey);
        }
        return;
      }
      if (layer.value === 'shelves') {
        if (item.value.startsWith('cat:')) onSelectCategory?.(item.value.slice(4));
        else if (item.value.startsWith('tag:')) onTagFilterChange(item.value.slice(4));
        return;
      }
      if (layer.value === 'actions') {
        if (item.value === 'open-local') onOpenLocalDocument?.();
        else if (item.value === 'new-md') onCreateMarkdown?.();
        else if (item.value === 'citation-graph') onOpenCitationGraph?.();
        else if (item.value === 'evidence-matrix') onOpenEvidenceMatrix?.();
        else if (item.value === 'rag') onOpenRag();
        else if (item.value === 'flashcards') onOpenFlashcards();
        else if (item.value === 'glossary') onOpenGlossary();
        else if (item.value === 'citation') onOpenCitation();
        else if (item.value === 'import') onOpenImport?.();
        else if (item.value === 'sync') onOpenSyncSettings();
      }
    },
    [
      input,
      onCreateMarkdown,
      onOpenAtPage,
      onOpenCitation,
      onOpenCitationGraph,
      onOpenDocument,
      onOpenEvidenceMatrix,
      onOpenFlashcards,
      onOpenGlossary,
      onOpenImport,
      onOpenLocalDocument,
      onOpenRag,
      onOpenSyncSettings,
      onSelectCategory,
      onTagFilterChange,
    ],
  );

  useEffect(() => {
    if (!moreOpen && !viewMenuOpen) return;
    const closeOnOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (moreOpen && !moreRef.current?.contains(target)) setMoreOpen(false);
      if (viewMenuOpen && !viewMenuRef.current?.contains(target)) setViewMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (moreOpen) {
        setMoreOpen(false);
        moreButtonRef.current?.focus();
      }
      if (viewMenuOpen) {
        setViewMenuOpen(false);
        viewButtonRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', closeOnOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [moreOpen, viewMenuOpen]);

  return (
    <>
      <header className="rx-topbar">
        <IconButton
          size="md"
          icon="sidebar"
          label={collapsed ? '展开侧栏 (Ctrl+\\)' : '折叠侧栏 (Ctrl+\\)'}
          active={!collapsed}
          onClick={onToggleSidebar}
        />
        <h3>{titleLabel}</h3>

        <div className="rx-glass-search-wrap rx-glass-search-wrap--hero">
          <GlassSearch
            inputId="library-search-input"
            label={searchMode === 'meta' ? '搜索文献标题、作者或标签' : '在全库正文里检索'}
            value={input}
            onQueryChange={onInputChange}
            placeholder={searchMode === 'meta' ? '搜索论文、作者、书架或快捷命令' : '全文正文检索（多词或短语）'}
            layers={searchLayers}
            activeLayer={glassLayer}
            onLayerChange={handleGlassLayerChange}
            onAction={handleGlassAction}
            size="topbar"
            tempo="quick"
            layersAfter={420}
            closeOnBlur
            clearable
            limit={8}
            empty="没有匹配的论文、书架或全文片段"
            className="w-full"
          />
        </div>

        <Segmented
          ariaLabel="搜索范围"
          value={searchMode}
          onChange={onSearchModeChange}
          options={[
            { value: 'meta', label: '元信息', title: '按标题、作者、会场筛选' },
            { value: 'fulltext', label: '全文', title: '在已索引的逐页正文里检索' },
          ]}
        />

        <div className="rx-grow" />

        {view === 'trash' ? (
          <Button variant="danger" disabled={!hasTrashItems} onClick={onEmptyTrash}>
            <Icon name="trash" size={14} />清空回收站
          </Button>
        ) : (
          <>
            {onOpenLocalDocument ? (
              <Button
                variant="secondary"
                glass
                onClick={onOpenLocalDocument}
                title="打开本地 .md / .pdf 文档并进入编辑器 (Ctrl+O)"
              >
                <Icon name="folder" size={14} />打开文档
              </Button>
            ) : null}
            {onCreateMarkdown ? (
              <Button
                variant="secondary"
                glass
                onClick={onCreateMarkdown}
                title="新建一篇 Markdown 文档并进入编辑器 (Ctrl+N)"
              >
                <Icon name="filePlus" size={14} />新建 MD
              </Button>
            ) : null}
            {onOpenCitationGraph ? (
              <Button
                variant="secondary"
                glass
                onClick={onOpenCitationGraph}
                title={categoryFilter ? `打开书架「${categoryFilter}」引文图谱` : '打开引文图谱'}
              >
                <Icon name="compass" size={14} />引文图谱
              </Button>
            ) : null}
            {onOpenEvidenceMatrix ? (
              <Button
                variant="secondary"
                glass
                onClick={onOpenEvidenceMatrix}
                title={categoryFilter ? `打开书架「${categoryFilter}」对比矩阵` : '打开对比矩阵'}
              >
                <Icon name="table" size={14} />对比矩阵
              </Button>
            ) : null}
            <Button
              variant="secondary"
              glass
              onClick={onOpenCitation}
              title={categoryFilter ? `导出书架「${categoryFilter}」的书目` : '导出整库书目（不含回收站）'}
            >
              <Icon name="export" size={14} />导出书目
            </Button>
            <IconButton
              size="md"
              icon="sync"
              label="跨设备同步设置"
              onClick={onOpenSyncSettings}
            />
          </>
        )}

        <div className="relative" ref={moreRef}>
          <IconButton
            ref={moreButtonRef}
            size="md"
            icon="more"
            label="更多书库工具"
            active={moreOpen}
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen((v) => !v)}
          />
          <DropdownPresence open={moreOpen}>
            {(menuState) => (
              <div className="rx-menu absolute right-0 top-[calc(100%+6px)] z-40 min-w-[210px]" role="menu" data-align="end" data-dropdown-state={menuState} onClick={() => setMoreOpen(false)}>
                <button type="button" className="rx-menu-item" onClick={onOpenRag}>
                  <Icon name="chat" size={14} /><span>跨库 RAG 问答</span>
                </button>
                <button type="button" className="rx-menu-item" onClick={onOpenFlashcards}>
                  <Icon name="star" size={14} /><span>记忆闪卡复习</span>
                </button>
                <button type="button" className="rx-menu-item" onClick={onOpenGlossary}>
                  <Icon name="translate" size={14} /><span>学科术语库管理</span>
                </button>
                <button type="button" className="rx-menu-item" onClick={() => void api.exportMarkdownVault(categoryFilter ? { category: categoryFilter } : undefined)}>
                  <Icon name="export" size={14} /><span>导出笔记库 ZIP</span>
                </button>
                <button type="button" className="rx-menu-item" onClick={onOpenShare}>
                  <Icon name="link" size={14} /><span>只读分享 / 局域网浏览</span>
                </button>
                {missingPdfCount > 0 ? (
                  <button type="button" className="rx-menu-item" disabled={fetchingArxiv} onClick={onFetchMissingArxiv}>
                    <Icon name="import" size={14} /><span>{fetchingArxiv ? '正在获取缺失 PDF…' : `自动补全缺失 PDF（${missingPdfCount}）`}</span>
                  </button>
                ) : null}
                {fetchingArxiv ? (
                  <button type="button" className="rx-menu-item text-bad" onClick={onStopFetchingArxiv}>
                    <Icon name="x" size={14} /><span>停止自动获取</span>
                  </button>
                ) : null}
              </div>
            )}
          </DropdownPresence>
        </div>

        <IconButton
          size="md"
          icon="panel"
          label={inspectorOpen ? '关闭检查器 (Ctrl+.)' : '打开检查器 (Ctrl+.)'}
          active={inspectorOpen}
          onClick={onToggleInspector}
        />
      </header>

      {!fulltextActive && isReady && view !== 'trash' ? (
        <div className="rx-lib-summary num" aria-label="书库概览">
          <span><b>{activeCount}</b>在库</span>
          <span className="inline-flex items-center gap-1.5">
            <b>{runningJobsCount}</b>处理中
            {runningJobsCount > 0 ? (
              <GlassBadge className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-950 text-[10px] px-2 py-0.5 rounded-full">
                LIVE
              </GlassBadge>
            ) : null}
          </span>
          <span><b>{doneCount}</b>已精读</span>
          <span><b>{readingCount}</b>在读</span>
        </div>
      ) : null}

      <div className="rx-lib-filters">
        {searchMode === 'fulltext' ? (
          <Segmented
            ariaLabel="全文匹配模式"
            value={fulltextQueryMode}
            onChange={onFulltextQueryModeChange}
            options={[
              { value: 'terms', label: '多词匹配' },
              { value: 'phrase', label: '完整短语' },
            ]}
          />
        ) : (
          <Segmented
            ariaLabel="阅读状态筛选"
            value={statusFilter}
            onChange={onStatusFilterChange}
            options={[
              { value: '', label: '全部' },
              { value: 'reading', label: '在读' },
              { value: 'unread', label: '未读' },
              { value: 'done', label: '已精读' },
            ]}
          />
        )}

        <span className="rx-sep" />

        {tags.length > 0 ? (
          <RxSelect
            aria-label="标签筛选"
            value={tagFilter}
            onChange={(e) => onTagFilterChange(e.target.value)}
            className="rx-menu-btn bg-transparent border-0 outline-0 cursor-pointer"
          >
            <option value="">全部标签</option>
            {tags.map((tag) => (
              <option key={tag} value={tag}>{tag}</option>
            ))}
          </RxSelect>
        ) : null}

        <RxSelect
          aria-label="排序方式"
          value={`${sort.key}:${sort.reverse ? 'desc' : 'asc'}`}
          onChange={(e) => {
            const [k, dir] = e.target.value.split(':');
            onSortSelect(k as SortKey, dir === 'desc');
          }}
          className="rx-menu-btn bg-transparent border-0 outline-0 cursor-pointer"
        >
          <option value="title:asc">标题 A–Z</option>
          <option value="year:desc">最新年份</option>
          <option value="year:asc">最早年份</option>
          <option value="status:asc">按阅读状态</option>
        </RxSelect>

        <div className="relative" ref={viewMenuRef}>
          <Button
            ref={viewButtonRef}
            variant="secondary"
            size="sm"
            aria-expanded={viewMenuOpen}
            aria-haspopup="menu"
            onClick={() => setViewMenuOpen((v) => !v)}
          >
            <Icon name={layout === 'list' ? 'list' : layout === 'grid' ? 'grid' : 'compare'} size={14} />
            <span>{layout === 'list' ? '列表' : layout === 'grid' ? (gridDensity === 'compact' ? '封面 · 紧凑' : '封面') : '表格'}</span>
            <Icon name="down" size={12} />
          </Button>
          <DropdownPresence open={viewMenuOpen}>
            {(menuState) => (
              <div className="rx-menu absolute right-0 top-[calc(100%+6px)] z-40 min-w-[172px]" role="menu" aria-label="视图与密度" data-align="end" data-dropdown-state={menuState}>
                <div className="px-2.5 py-1 text-xs font-medium text-ink-faint">视图模式</div>
                {(
                  [
                    ['list', 'list', '列表'],
                    ['grid', 'grid', '封面'],
                    ['table', 'compare', '表格'],
                  ] as const
                ).map(([value, iconName, label]) => (
                  <button
                    key={value}
                    type="button"
                    role="menuitemradio"
                    aria-checked={layout === value}
                    className={`rx-menu-item${layout === value ? ' active' : ''}`}
                    onClick={() => {
                      onLayoutChange(value);
                      if (value !== 'grid') setViewMenuOpen(false);
                    }}
                  >
                    <Icon name={iconName} size={14} />
                    <span className="flex-1">{label}</span>
                    {layout === value ? <Icon name="check" size={13} /> : null}
                  </button>
                ))}
                {layout === 'grid' ? (
                  <>
                    <div className="my-1 h-px bg-line" />
                    <div className="px-2.5 py-1 text-xs font-medium text-ink-faint">封面密度</div>
                    {(
                      [
                        ['comfortable', '舒适'],
                        ['compact', '紧凑'],
                      ] as const
                    ).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={gridDensity === value}
                        className={`rx-menu-item${gridDensity === value ? ' active' : ''}`}
                        onClick={() => {
                          onGridDensityChange(value);
                          setViewMenuOpen(false);
                        }}
                      >
                        <span className="flex-1">{label}</span>
                        {gridDensity === value ? <Icon name="check" size={13} /> : null}
                      </button>
                    ))}
                  </>
                ) : null}
              </div>
            )}
          </DropdownPresence>
        </div>
      </div>
    </>
  );
});
