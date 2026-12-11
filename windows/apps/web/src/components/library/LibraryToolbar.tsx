import { memo, useEffect, useRef, useState } from 'react';
import { api } from '../../api/client';
import { Icon } from '../ui/Icon';
import { Button, IconButton, SearchInput, Segmented } from '../ui/Primitives';
import type { GridDensity, Layout, SortKey, StatusFilter, ViewId } from './types';

export interface LibraryToolbarProps {
  titleLabel: string;
  view: ViewId;
  categoryFilter: string;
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

  useEffect(() => {
    if (!moreOpen) return;
    const closeOnOutside = (event: PointerEvent) => {
      if (!moreRef.current?.contains(event.target as Node)) setMoreOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setMoreOpen(false);
      moreButtonRef.current?.focus();
    };
    document.addEventListener('pointerdown', closeOnOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [moreOpen]);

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

        <SearchInput
          id="library-search-input"
          value={input}
          onChange={onInputChange}
          placeholder={searchMode === 'meta' ? '搜索标题、作者或标签' : '全文正文检索（多词或短语）'}
          shortcut="Ctrl F"
          className="w-[300px] max-w-[36vw]"
          aria-label={searchMode === 'meta' ? '搜索文献标题、作者或标签' : '在全库正文里检索'}
        />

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
            <Button
              variant="secondary"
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
          {moreOpen ? (
            <div className="rx-menu absolute right-0 top-[calc(100%+6px)] z-40 min-w-[210px]" role="menu" onClick={() => setMoreOpen(false)}>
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
          ) : null}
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
          <span><b>{runningJobsCount}</b>处理中</span>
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
          <select
            aria-label="标签筛选"
            value={tagFilter}
            onChange={(e) => onTagFilterChange(e.target.value)}
            className="rx-menu-btn bg-transparent border-0 outline-0 cursor-pointer"
          >
            <option value="">全部标签</option>
            {tags.map((tag) => (
              <option key={tag} value={tag}>{tag}</option>
            ))}
          </select>
        ) : null}

        <select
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
        </select>

        <div className="flex-1" />

        {layout === 'grid' ? (
          <Segmented
            ariaLabel="封面密度"
            value={gridDensity}
            onChange={onGridDensityChange}
            options={[
              { value: 'comfortable', label: '舒适' },
              { value: 'compact', label: '紧凑' },
            ]}
          />
        ) : null}

        <Segmented
          ariaLabel="视图模式"
          value={layout}
          onChange={onLayoutChange}
          options={[
            { value: 'list', label: <><Icon name="list" size={14} /><span>列表</span></> },
            { value: 'grid', label: <><Icon name="grid" size={14} /><span>封面</span></> },
            { value: 'table', label: <><Icon name="compare" size={14} /><span>表格</span></> },
          ]}
        />
      </div>
    </>
  );
});
