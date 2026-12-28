import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import { isSectionFormat } from '@cbct/shared';
import { api, type DocumentProcessingJob, type SearchHit, type SearchResponse } from '../api/client';
import type { Filters, WorkspacePhase } from '../hooks/useWorkspace';
import { useDebouncedValue } from '../hooks/useWorkspace';
import type { useLibraryMeta } from '../hooks/useLibraryMeta';
import type { SkinChoice } from '../hooks/useTheme';
import { STORAGE_KEYS } from '../lib/storage';
import { jobStatus } from './processingJobs';
import {
  DEFAULT_TABLE_COLUMNS,
  type GridDensity,
  type InspectorTab,
  type Layout,
  type SortKey,
  type StatusFilter,
  type TableColumn,
  type ViewId,
} from './library/types';
import { LibrarySidebar, ReleaseNotesContent, UpdateControl } from './library/LibrarySidebar';
import { LibraryToolbar } from './library/LibraryToolbar';
import { LibraryViews } from './library/LibraryViews';
import { LibraryInspector } from './library/LibraryInspector';
import { LibraryModals } from './library/LibraryModals';

const CitationGraphModal = lazy(() =>
  import('./CitationGraphModal').then((module) => ({ default: module.CitationGraphModal })),
);
const EvidenceMatrixModal = lazy(() =>
  import('./research/EvidenceMatrixModal').then((module) => ({ default: module.EvidenceMatrixModal })),
);

export { ReleaseNotesContent, UpdateControl };

const DAILY_STORAGE = STORAGE_KEYS.libraryDaily;
const DAILY_DEFAULT_WIDTH = 320;
const DAILY_MIN_WIDTH = 280;
const DAILY_MAX_WIDTH = 560;

function readInspectorPanel(): { open: boolean; width: number } {
  const fallback = { open: typeof window !== 'undefined' && window.innerWidth >= 1360, width: DAILY_DEFAULT_WIDTH };
  if (typeof localStorage === 'undefined') return fallback;
  try {
    const value = JSON.parse(localStorage.getItem(DAILY_STORAGE) ?? 'null') as { open?: unknown; width?: unknown } | null;
    return {
      open: typeof value?.open === 'boolean' ? value.open : fallback.open,
      width: typeof value?.width === 'number' && Number.isFinite(value.width)
        ? Math.min(DAILY_MAX_WIDTH, Math.max(DAILY_MIN_WIDTH, value.width))
        : fallback.width,
    };
  } catch {
    return fallback;
  }
}

const LAYOUT_STORAGE = STORAGE_KEYS.libraryLayout;
const GRID_DENSITY_STORAGE = STORAGE_KEYS.libraryGridDensity;
const TABLE_STORAGE = STORAGE_KEYS.libraryTable;
const SIDEBAR_WIDTH_STORAGE = STORAGE_KEYS.librarySidebarWidth;
const DEFAULT_SIDEBAR_WIDTH = 240;
const MIN_SIDEBAR_WIDTH = 190;
const MAX_SIDEBAR_WIDTH = 380;

function readGridDensity(): GridDensity {
  try { return localStorage.getItem(GRID_DENSITY_STORAGE) === 'compact' ? 'compact' : 'comfortable'; }
  catch { return 'comfortable'; }
}

function readTablePreferences(): { sort: { key: SortKey; reverse: boolean }; columns: TableColumn[] } {
  try {
    const value = JSON.parse(localStorage.getItem(TABLE_STORAGE) ?? 'null') as { sort?: { key?: unknown; reverse?: unknown }; columns?: unknown } | null;
    const key = value?.sort?.key;
    const sort: { key: SortKey; reverse: boolean } = {
      key: key === 'year' || key === 'status' ? key : 'title',
      reverse: value?.sort?.reverse === true,
    };
    const savedColumns = value?.columns;
    const columns = Array.isArray(savedColumns)
      ? DEFAULT_TABLE_COLUMNS.filter((column) => savedColumns.includes(column))
      : DEFAULT_TABLE_COLUMNS;
    return { sort, columns: columns.length ? columns : ['title'] };
  } catch { return { sort: { key: 'title', reverse: false }, columns: DEFAULT_TABLE_COLUMNS }; }
}

function readSidebarWidth(): number {
  try {
    const width = Number(localStorage.getItem(SIDEBAR_WIDTH_STORAGE));
    return Number.isFinite(width) && width > 0 ? Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, width)) : DEFAULT_SIDEBAR_WIDTH;
  } catch { return DEFAULT_SIDEBAR_WIDTH; }
}

function readLayout(): Layout {
  if (typeof localStorage === 'undefined') return 'list';
  const value = localStorage.getItem(LAYOUT_STORAGE);
  return value === 'grid' || value === 'table' || value === 'list' ? value : 'list';
}

function normalizePaperTitle(value: string): string {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function extractArxivId(value: string | undefined): string | null {
  if (!value) return null;
  return value.match(/(?:arxiv(?:\.org\/(?:abs|pdf)\/|:)\s*)?(\d{4}\.\d{4,5}(?:v\d+)?|[a-z][a-z.-]*\/\d{7}(?:v\d+)?)/i)?.[1] ?? null;
}

interface Props {
  phase: WorkspacePhase;
  allDocuments: DocumentSummary[];
  filters: Filters;
  setFilters: (next: Partial<Filters>) => void;
  selectedId: string | null;
  onOpenDocument: (id: string) => void;
  onOpenDocumentByKey?: (key: string) => void;
  onOpenLatexProject?: (projectId: string, filePath?: string) => void;
  onOpenProcessing: (doc: DocumentSummary) => void;
  onRetranslate: (doc: DocumentSummary) => void;
  onOpenImport: () => void;
  onOpenLocalDocument?: () => void;
  onCreateMarkdown?: (shelfCategory?: string) => void;
  onOpenAcademic: () => void;
  onOpenSettings: () => void;
  meta: ReturnType<typeof useLibraryMeta>;
  view: ViewId;
  onViewChange: (view: ViewId) => void;
  onOpenReproduction: (key: string) => void;
  onTrashEmptied: () => void;
  onReload: () => void;
  onOpenAtPage: (key: string, page: number, query: string) => void;
  skin: SkinChoice;
}

export function LibraryScreen({
  phase,
  allDocuments,
  filters,
  setFilters,
  selectedId,
  onOpenDocument,
  onOpenDocumentByKey,
  onOpenLatexProject,
  onOpenProcessing,
  onRetranslate,
  onOpenImport,
  onOpenLocalDocument,
  onCreateMarkdown,
  meta,
  view,
  onViewChange,
  onOpenReproduction,
  onTrashEmptied,
  onReload,
  onOpenAtPage,
  skin,
}: Props) {
  const [emptyTrashKeys, setEmptyTrashKeys] = useState<string[] | null>(null);
  const [input, setInput] = useState(filters.q);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [tagFilter, setTagFilter] = useState('');
  const [layout, setLayout] = useState<Layout>(readLayout);
  const [gridDensity, setGridDensity] = useState<GridDensity>(readGridDensity);
  const [tablePreferences, setTablePreferences] = useState(readTablePreferences);
  const { sort, columns: tableColumns } = tablePreferences;
  const [duplicates, setDuplicates] = useState<{ primaryKey: string; keys: string[] }[]>([]);
  const [collapsed, setCollapsed] = useState(() => typeof window !== 'undefined' && window.innerWidth < 1100);
  const [sidebarWidth, setSidebarWidth] = useState(readSidebarWidth);
  const [inspectorOpen, setInspectorOpen] = useState(() => readInspectorPanel().open);
  const [inspectorWidth, setInspectorWidth] = useState(() => readInspectorPanel().width);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('discover');
  const [inspectedDocId, setInspectedDocId] = useState<string | null>(selectedId);
  const [jobs, setJobs] = useState<DocumentProcessingJob[]>([]);
  const [discoverCount, setDiscoverCount] = useState(0);

  const [fetchingArxiv, setFetchingArxiv] = useState(false);
  const [arxivProgress, setArxivProgress] = useState('');
  const [arxivSummary, setArxivSummary] = useState('');
  const [citationOpen, setCitationOpen] = useState(false);
  const [citationGraphTarget, setCitationGraphTarget] = useState<{
    open: boolean;
    category?: string;
    seedDocumentKeys?: string[];
    scopeLabel?: string;
  }>({ open: false });
  const [evidenceMatrixTarget, setEvidenceMatrixTarget] = useState<{
    open: boolean;
    category?: string;
    documentKeys?: string[];
  }>({ open: false });
  const [ragOpen, setRagOpen] = useState(false);
  const [flashcardsOpen, setFlashcardsOpen] = useState(false);
  const [glossaryOpen, setGlossaryOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [syncSettingsOpen, setSyncSettingsOpen] = useState(false);

  const [searchMode, setSearchMode] = useState<'meta' | 'fulltext'>('meta');
  const [fulltextQueryMode, setFulltextQueryMode] = useState<'phrase' | 'terms'>('terms');
  const [fulltext, setFulltext] = useState<SearchResponse | null>(null);
  const [fulltextLoading, setFulltextLoading] = useState(false);
  const [fulltextError, setFulltextError] = useState('');
  const arxivController = useRef<AbortController | null>(null);
  const debounced = useDebouncedValue(input, 300);
  const fulltextActive = searchMode === 'fulltext' && input.trim().length >= 2;

  useEffect(() => {
    try {
      localStorage.setItem(DAILY_STORAGE, JSON.stringify({ open: inspectorOpen, width: inspectorWidth }));
    } catch { /* Storage may be disabled. */ }
  }, [inspectorOpen, inspectorWidth]);

  useEffect(() => {
    const onToggleSidebar = () => setCollapsed((v) => !v);
    const onToggleInspector = () => setInspectorOpen((v) => !v);
    const onOpenJobs = () => {
      setInspectorOpen(true);
      setInspectorTab('jobs');
    };
    const onFindShortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 'f') {
        const inputEl = document.getElementById('library-search-input');
        if (inputEl) {
          event.preventDefault();
          inputEl.focus();
        }
      }
    };
    window.addEventListener('readx-toggle-sidebar', onToggleSidebar);
    window.addEventListener('readx-toggle-inspector', onToggleInspector);
    window.addEventListener('readx-open-jobs', onOpenJobs);
    window.addEventListener('keydown', onFindShortcut);
    return () => {
      window.removeEventListener('readx-toggle-sidebar', onToggleSidebar);
      window.removeEventListener('readx-toggle-inspector', onToggleInspector);
      window.removeEventListener('readx-open-jobs', onOpenJobs);
      window.removeEventListener('keydown', onFindShortcut);
    };
  }, []);

  useEffect(() => {
    if (typeof api.documentJobs !== 'function') return;
    const controller = new AbortController();
    let timer: number | undefined;
    const loadJobs = async () => {
      try {
        const res = await api.documentJobs(controller.signal);
        if (!controller.signal.aborted) setJobs(res.jobs);
      } catch {
        /* ignore background polling errors */
      }
      if (!controller.signal.aborted) timer = window.setTimeout(loadJobs, inspectorOpen && inspectorTab === 'jobs' ? 1500 : 5000);
    };
    void loadJobs();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [inspectorOpen, inspectorTab]);

 useEffect(() => {
    if (searchMode === 'meta' && debounced !== filters.q) setFilters({ q: debounced });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced, searchMode]);

  useEffect(() => {
    if (searchMode !== 'fulltext') {
      setFulltext(null);
      setFulltextError('');
      return;
    }
    const query = debounced.trim();
    if (query.length < 2) {
      setFulltext(null);
      setFulltextError('');
      return;
    }
    const controller = new AbortController();
    setFulltextLoading(true);
    setFulltextError('');
    api
      .search(query, controller.signal, {
        mode: fulltextQueryMode,
        category: categoryFilter || undefined,
      })
      .then((value) => setFulltext(value))
      .catch((cause: unknown) => {
        if (cause instanceof DOMException && cause.name === 'AbortError') return;
        setFulltextError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setFulltextLoading(false);
      });
    return () => controller.abort();
  }, [searchMode, debounced, fulltextQueryMode, categoryFilter]);

  const fulltextGroups = useMemo(() => {
    const groups: { key: string; title: string; year: number; hits: SearchHit[] }[] = [];
    for (const hit of fulltext?.hits ?? []) {
      const last = groups[groups.length - 1];
      if (last && last.key === hit.key) last.hits.push(hit);
      else groups.push({ key: hit.key, title: hit.title, year: hit.year, hits: [hit] });
    }
    return groups;
  }, [fulltext]);

  useEffect(() => {
    try { localStorage.setItem(LAYOUT_STORAGE, layout); } catch { /* ignore */ }
  }, [layout]);
  useEffect(() => {
    try { localStorage.setItem(GRID_DENSITY_STORAGE, gridDensity); } catch { /* ignore */ }
  }, [gridDensity]);
  useEffect(() => {
    try { localStorage.setItem(TABLE_STORAGE, JSON.stringify({ sort, columns: tableColumns })); } catch { /* ignore */ }
  }, [sort, tableColumns]);
  useEffect(() => {
    try { localStorage.setItem(SIDEBAR_WIDTH_STORAGE, String(sidebarWidth)); } catch { /* ignore */ }
  }, [sidebarWidth]);

  useEffect(() => {
    const controller = new AbortController();
    api
      .duplicates(controller.signal)
      .then((result) => setDuplicates(result.groups))
      .catch(() => undefined);
    return () => controller.abort();
  }, [phase.kind === 'ready' ? phase.meta.documentsTotal : 0]);

  const rawDocuments = phase.kind === 'ready' ? phase.documents.documents : [];
  const total = phase.kind === 'ready' ? phase.meta.documentsTotal : 0;
  const trashCount = allDocuments.filter((doc) => meta.items[doc.key]?.deleted).length;
  const activeDocuments = useMemo(
    () => rawDocuments.filter((doc) => !meta.items[doc.key]?.deleted),
    [rawDocuments, meta.items],
  );
  const favoriteCount = allDocuments.filter((doc) => meta.items[doc.key]?.favorite && !meta.items[doc.key]?.deleted).length;

  const toggleTrash = useCallback(
    (key: string) => meta.patch(key, { deleted: !meta.items[key]?.deleted }),
    [meta],
  );
  const toggleFavorite = useCallback(
    (key: string) => { void meta.patch(key, { favorite: !meta.items[key]?.favorite }).catch(() => undefined); },
    [meta],
  );
  const setShelves = useCallback(
    (key: string, categories: string[]) => meta.patch(key, { categories }),
    [meta],
  );

  const missingPDFs = useMemo(
    () => allDocuments.filter((doc) =>
      !meta.items[doc.key]?.deleted && doc.title.trim() && !isSectionFormat(doc.format) && !(doc.hasPdf ?? Boolean(doc.pdfPath))),
    [allDocuments, meta.items],
  );

  const fetchMissingArxivPDFs = useCallback(async () => {
    if (fetchingArxiv || missingPDFs.length === 0) return;
    const controller = new AbortController();
    arxivController.current = controller;
    setFetchingArxiv(true);
    setArxivSummary('');
    const saved: string[] = [];
    const skipped: string[] = [];
    const failed: string[] = [];
    for (let index = 0; index < missingPDFs.length; index++) {
      const doc = missingPDFs[index]!;
      if (controller.signal.aborted) break;
      setArxivProgress(`正在检索 ${index + 1}/${missingPDFs.length}：${doc.title}`);
      try {
        const candidates = (await api.searchImport(doc.title, controller.signal)).results;
        const titleKey = normalizePaperTitle(doc.title);
        const exactMatches = candidates
          .filter((candidate) => normalizePaperTitle(candidate.title) === titleKey)
          .map((candidate) => ({ candidate, arxiv: extractArxivId(candidate.arxiv || candidate.url) }))
          .filter((item): item is { candidate: typeof candidates[number]; arxiv: string } => Boolean(item.arxiv));
        const uniqueMatches = [...new Map(exactMatches.map((item) => [item.arxiv.replace(/v\d+$/i, ''), item])).values()];
        if (uniqueMatches.length !== 1) {
          skipped.push(doc.title);
          continue;
        }
        const match = uniqueMatches[0]!;
        setArxivProgress(`正在下载 ${index + 1}/${missingPDFs.length}：${doc.title}`);
        await api.attachArxivPDF(doc.key, match.arxiv, controller.signal, (progress) => {
          const size = progress.total ? `（${(progress.received / 1048576).toFixed(1)}/${(progress.total / 1048576).toFixed(1)} MB）` : '';
          setArxivProgress(`正在下载 ${index + 1}/${missingPDFs.length}：${doc.title}${size}`);
        });
        saved.push(doc.title);
      } catch (cause) {
        if (controller.signal.aborted) break;
        failed.push(`${doc.title}：${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }
    arxivController.current = null;
    setFetchingArxiv(false);
    setArxivProgress('');
    const stopped = controller.signal.aborted;
    const parts = [`已获取 ${saved.length} 篇`];
    if (skipped.length) parts.push(`${skipped.length} 篇未找到标题完全匹配的 arXiv 版本`);
    if (failed.length) parts.push(`${failed.length} 篇下载失败`);
    if (stopped) parts.push('已停止');
    setArxivSummary(`${parts.join('；')}${skipped.length ? `。未匹配：${skipped.slice(0, 3).join('、')}${skipped.length > 3 ? '等' : ''}` : ''}${failed.length ? `。失败：${failed.slice(0, 2).join('；')}` : ''}`);
    if (saved.length) onReload();
  }, [fetchingArxiv, missingPDFs, onReload]);

  const documents = useMemo(() => {
    const filtered = rawDocuments.filter((doc) => {
      const item = meta.items[doc.key];
      if (view === 'trash') return Boolean(item?.deleted);
      if (item?.deleted) return false;
      if (view === 'favorite' && !item?.favorite) return false;
      if (categoryFilter && !(item?.categories ?? []).includes(categoryFilter)) return false;
      if (tagFilter && !(item?.tags ?? []).includes(tagFilter)) return false;
      if (statusFilter === 'reading' && doc.status !== 'reading') return false;
      if (statusFilter === 'done' && doc.status !== 'done') return false;
      if (statusFilter === 'unread' && (doc.status === 'reading' || doc.status === 'done')) return false;
      return true;
    });
    const direction = sort.reverse ? -1 : 1;
    return [...filtered].sort((a, b) => {
      let delta = 0;
      if (sort.key === 'title') delta = a.title.localeCompare(b.title, 'zh');
      else if (sort.key === 'year') delta = (a.year ?? 0) - (b.year ?? 0);
      else delta = a.status.localeCompare(b.status);
      return delta !== 0 ? delta * direction : a.title.localeCompare(b.title, 'zh');
    });
  }, [rawDocuments, meta.items, view, categoryFilter, tagFilter, statusFilter, sort]);

  const inspectedDoc = useMemo(
    () => documents.find((d) => d.id === inspectedDocId) ?? documents.find((d) => d.id === selectedId) ?? documents[0] ?? null,
    [documents, inspectedDocId, selectedId],
  );

  const toggleSort = useCallback(
    (key: SortKey) =>
      setTablePreferences((current) => ({ ...current, sort: current.sort.key === key ? { key, reverse: !current.sort.reverse } : { key, reverse: false } })),
    [],
  );

  const selectSort = useCallback(
    (key: SortKey, reverse: boolean) =>
      setTablePreferences((current) => ({ ...current, sort: { key, reverse } })),
    [],
  );

  const toggleTableColumn = useCallback((column: TableColumn) => setTablePreferences((current) => {
    const columns = current.columns.includes(column)
      ? current.columns.filter((item) => item !== column)
      : DEFAULT_TABLE_COLUMNS.filter((item) => current.columns.includes(item) || item === column);
    return { ...current, columns: columns.length ? columns : ['title'] };
  }), []);

  const countInShelf = useCallback(
    (name: string) => activeDocuments.filter((doc) => (meta.items[doc.key]?.categories ?? []).includes(name)).length,
    [activeDocuments, meta.items],
  );

  const jobsByDocKey = useMemo(() => {
    const map = new Map<string, DocumentProcessingJob>();
    for (const j of jobs) map.set(j.documentKey || j.key, j);
    return map;
  }, [jobs]);

  const runningJobsCount = jobs.filter((j) => jobStatus(j) === 'running').length;
  const readingCount = activeDocuments.filter((d) => d.status === 'reading').length;
  const doneCount = activeDocuments.filter((d) => d.status === 'done').length;
  const hasTrashItems = useMemo(() => Object.values(meta.items).some((item) => item.deleted), [meta.items]);

  const titleLabel =
    categoryFilter
      ? categoryFilter
      : view === 'all'
        ? '全部文档'
        : view === 'favorite'
          ? '收藏'
          : view === 'trash'
            ? '回收站'
            : '我的书架';

  const handleSearchModeChange = useCallback((mode: 'meta' | 'fulltext') => {
    setSearchMode(mode);
    if (mode === 'fulltext') setFilters({ q: '' });
  }, [setFilters]);

  const handleResetFilters = useCallback(() => {
    setInput('');
    setStatusFilter('');
    setCategoryFilter('');
    setTagFilter('');
  }, []);

  const handleEmptyTrash = useCallback(() => {
    setEmptyTrashKeys(Object.values(meta.items).filter((item) => item.deleted).map((item) => item.key));
  }, [meta.items]);

  const nonDeletedDocs = useMemo(
    () => allDocuments.filter((doc) => !meta.items[doc.key]?.deleted),
    [allDocuments, meta.items],
  );

  const openCitationGraph = useCallback(
    (shelfOverride?: string) => {
      const cat = shelfOverride ?? (categoryFilter || undefined);
      if (cat) {
        setCitationGraphTarget({ open: true, category: cat, scopeLabel: `书架：${cat}` });
        return;
      }
      const isFilteredSubset =
        view === 'favorite' || Boolean(statusFilter) || Boolean(tagFilter) || Boolean(input.trim());
      if (isFilteredSubset && documents.length > 0) {
        setCitationGraphTarget({
          open: true,
          seedDocumentKeys: documents.map((d) => d.key),
          scopeLabel: titleLabel,
        });
        return;
      }
      setCitationGraphTarget({ open: true, scopeLabel: '全部文献' });
    },
    [categoryFilter, documents, input, statusFilter, tagFilter, titleLabel, view],
  );

  const openEvidenceMatrix = useCallback(
    (shelfOverride?: string) => {
      const cat = shelfOverride ?? (categoryFilter || undefined);
      if (cat) {
        setEvidenceMatrixTarget({ open: true, category: cat });
        return;
      }
      const seedKeys = documents.slice(0, 6).map((d) => d.key);
      setEvidenceMatrixTarget({
        open: true,
        documentKeys: seedKeys.length > 0 ? seedKeys : undefined,
      });
    },
    [categoryFilter, documents],
  );

  const handleOpenDocKey = useCallback(
    (docKey: string) => {
      if (onOpenDocumentByKey) {
        onOpenDocumentByKey(docKey);
        return;
      }
      const found = allDocuments.find((doc) => doc.key === docKey);
      if (found) onOpenDocument(found.id);
    },
    [allDocuments, onOpenDocument, onOpenDocumentByKey],
  );

  return (
    <div className="flex flex-1 min-w-0 min-h-0 relative overflow-hidden">
      <LibrarySidebar
        collapsed={collapsed}
        sidebarWidth={sidebarWidth}
        minWidth={MIN_SIDEBAR_WIDTH}
        maxWidth={MAX_SIDEBAR_WIDTH}
        defaultWidth={DEFAULT_SIDEBAR_WIDTH}
        onResize={setSidebarWidth}
        view={view}
        onViewChange={onViewChange}
        categoryFilter={categoryFilter}
        onCategoryFilterChange={setCategoryFilter}
        statusFilter={statusFilter}
        onStatusFilterChange={setStatusFilter}
        onClearTagFilter={() => setTagFilter('')}
        total={total}
        trashCount={trashCount}
        readingCount={readingCount}
        favoriteCount={favoriteCount}
        countInShelf={countInShelf}
        meta={meta}
        skin={skin}
        onOpenImport={onOpenImport}
      />

      <main className="rx-main">
        <LibraryToolbar
          titleLabel={titleLabel}
          view={view}
          categoryFilter={categoryFilter}
          categories={meta.categories.map((c) => c.name)}
          allDocuments={allDocuments}
          onSelectCategory={setCategoryFilter}
          onOpenDocument={onOpenDocument}
          onOpenAtPage={onOpenAtPage}
          onOpenImport={onOpenImport}
          onOpenLocalDocument={onOpenLocalDocument}
          onCreateMarkdown={onCreateMarkdown ? () => onCreateMarkdown(categoryFilter || undefined) : undefined}
          collapsed={collapsed}
          onToggleSidebar={() => setCollapsed((v) => !v)}
          inspectorOpen={inspectorOpen}
          onToggleInspector={() => setInspectorOpen((v) => !v)}
          input={input}
          onInputChange={setInput}
          searchMode={searchMode}
          onSearchModeChange={handleSearchModeChange}
          fulltextQueryMode={fulltextQueryMode}
          onFulltextQueryModeChange={setFulltextQueryMode}
          fulltextActive={fulltextActive}
          isReady={phase.kind === 'ready'}
          activeCount={activeDocuments.length}
          runningJobsCount={runningJobsCount}
          doneCount={doneCount}
          readingCount={readingCount}
          hasTrashItems={hasTrashItems}
          onEmptyTrash={handleEmptyTrash}
          onOpenCitation={() => setCitationOpen(true)}
          onOpenCitationGraph={() => openCitationGraph()}
          onOpenEvidenceMatrix={() => openEvidenceMatrix()}
          onOpenSyncSettings={() => setSyncSettingsOpen(true)}
          onOpenRag={() => setRagOpen(true)}
          onOpenFlashcards={() => setFlashcardsOpen(true)}
          onOpenGlossary={() => setGlossaryOpen(true)}
          onOpenShare={() => setShareOpen(true)}
          missingPdfCount={missingPDFs.length}
          fetchingArxiv={fetchingArxiv}
          onFetchMissingArxiv={() => void fetchMissingArxivPDFs()}
          onStopFetchingArxiv={() => arxivController.current?.abort()}
          statusFilter={statusFilter}
          onStatusFilterChange={setStatusFilter}
          tags={meta.tags}
          tagFilter={tagFilter}
          onTagFilterChange={setTagFilter}
          sort={sort}
          onSortSelect={selectSort}
          layout={layout}
          onLayoutChange={setLayout}
          gridDensity={gridDensity}
          onGridDensityChange={setGridDensity}
        />

        <LibraryViews
          phase={phase}
          view={view}
          layout={layout}
          gridDensity={gridDensity}
          documents={documents}
          total={total}
          selectedId={selectedId}
          inspectedDocId={inspectedDoc?.id ?? null}
          categories={meta.categories}
          metaItems={meta.items}
          jobsByDocKey={jobsByDocKey}
          sort={sort}
          tableColumns={tableColumns}
          duplicatesCount={duplicates.length}
          arxivProgress={arxivProgress}
          arxivSummary={arxivSummary}
          fulltextActive={fulltextActive}
          fulltext={fulltext}
          fulltextLoading={fulltextLoading}
          fulltextError={fulltextError}
          fulltextGroups={fulltextGroups}
          onInspectDoc={setInspectedDocId}
          onOpenDocument={onOpenDocument}
          onOpenProcessing={onOpenProcessing}
          onRetranslate={onRetranslate}
          onOpenReproduction={onOpenReproduction}
          onOpenImport={onOpenImport}
          onResetFilters={handleResetFilters}
          onToggleFavorite={toggleFavorite}
          onToggleTrash={toggleTrash}
          onSetShelves={setShelves}
          onSort={toggleSort}
          onToggleColumn={toggleTableColumn}
          onOpenAtPage={onOpenAtPage}
          onOpenShelfCitationGraph={(shelfName) => openCitationGraph(shelfName)}
          onOpenShelfEvidenceMatrix={(shelfName) => openEvidenceMatrix(shelfName)}
        />
     </main>

      <LibraryInspector
        open={inspectorOpen}
        width={inspectorWidth}
        minWidth={DAILY_MIN_WIDTH}
        maxWidth={DAILY_MAX_WIDTH}
        defaultWidth={DAILY_DEFAULT_WIDTH}
        onResize={setInspectorWidth}
        onClose={() => setInspectorOpen(false)}
        tab={inspectorTab}
        onTabChange={setInspectorTab}
        discoverCount={discoverCount}
        onDiscoverCountChange={setDiscoverCount}
        runningJobsCount={runningJobsCount}
        rawDocuments={rawDocuments}
        allDocuments={allDocuments}
        inspectedDoc={inspectedDoc}
        jobs={jobs}
        meta={meta}
        onReload={onReload}
        onOpenDocument={onOpenDocument}
        onOpenProcessing={onOpenProcessing}
        onRetranslate={onRetranslate}
        onOpenReproduction={onOpenReproduction}
      />

      <LibraryModals
        allDocuments={allDocuments}
        meta={meta}
        categoryFilter={categoryFilter}
        emptyTrashKeys={emptyTrashKeys}
        onCloseEmptyTrash={() => setEmptyTrashKeys(null)}
        onTrashEmptied={onTrashEmptied}
        citationOpen={citationOpen}
        onCloseCitation={() => setCitationOpen(false)}
        syncSettingsOpen={syncSettingsOpen}
        onCloseSyncSettings={() => setSyncSettingsOpen(false)}
        onReload={onReload}
        ragOpen={ragOpen}
        onCloseRag={() => setRagOpen(false)}
        flashcardsOpen={flashcardsOpen}
        onCloseFlashcards={() => setFlashcardsOpen(false)}
        glossaryOpen={glossaryOpen}
        onCloseGlossary={() => setGlossaryOpen(false)}
        shareOpen={shareOpen}
        onCloseShare={() => setShareOpen(false)}
        onOpenAtPage={onOpenAtPage}
      />

      {citationGraphTarget.open ? (
        <Suspense fallback={null}>
          <CitationGraphModal
            open={citationGraphTarget.open}
            onClose={() => setCitationGraphTarget({ open: false })}
            seedDocumentKeys={citationGraphTarget.seedDocumentKeys}
            category={citationGraphTarget.category}
            scopeLabel={citationGraphTarget.scopeLabel}
            onOpenDocument={(docKey) => {
              setCitationGraphTarget({ open: false });
              handleOpenDocKey(docKey);
            }}
            onLibraryChanged={() => {
              onReload();
              void meta.reload();
            }}
          />
        </Suspense>
      ) : null}

      {evidenceMatrixTarget.open ? (
        <Suspense fallback={null}>
          <EvidenceMatrixModal
            open={evidenceMatrixTarget.open}
            onClose={() => setEvidenceMatrixTarget({ open: false })}
            documents={nonDeletedDocs}
            initialCategory={evidenceMatrixTarget.category}
            initialDocumentKeys={evidenceMatrixTarget.documentKeys}
            onJumpToPaperPage={(docKey, targetPage, excerpt) => {
              setEvidenceMatrixTarget({ open: false });
              onOpenAtPage(docKey, targetPage, excerpt || '');
            }}
            onJumpToDocumentPage={(docKey, targetPage) => {
              setEvidenceMatrixTarget({ open: false });
              onOpenAtPage(docKey, targetPage || 1, '');
            }}
            onOpenLatexProject={
              onOpenLatexProject
                ? (projectId, filePath) => {
                    setEvidenceMatrixTarget({ open: false });
                    onOpenLatexProject(projectId, filePath);
                  }
                : undefined
            }
          />
        </Suspense>
      ) : null}
    </div>
  );
}
