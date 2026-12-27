import { memo, useEffect, useState } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import { formatBadgeLabel, isSectionFormat, statusLabel } from '@cbct/shared';
import type { Category, DocumentMeta, DocumentProcessingJob, SearchHit, SearchResponse } from '../../api/client';
import type { WorkspacePhase } from '../../hooks/useWorkspace';
import { categoryDot } from '../../categories';
import { LibraryCard } from '../LibraryCard';
import { LibraryTrashButton } from '../LibraryTrashButton';
import { RxShelfGlassFolder } from '../leibox';
import { jobStatus } from '../processingJobs';
import { Icon } from '../ui/Icon';
import { Button, Chip, EmptyState, IconButton, ProgressBar, Skeleton } from '../ui/Primitives';
import { DEFAULT_TABLE_COLUMNS, type GridDensity, type Layout, type SortKey, type TableColumn, type ViewId } from './types';

function ShelfOverview({
  documents, categories, meta, selectedId, onSelect, onOpenProcessing, onRetranslate, onOpenReproduction, onToggleTrash, onSetShelves, onOpenShelfCitationGraph, onOpenShelfEvidenceMatrix,
}: {
  documents: DocumentSummary[];
  categories: Category[];
  meta: Record<string, DocumentMeta>;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onOpenProcessing: (doc: DocumentSummary) => void;
  onRetranslate: (doc: DocumentSummary) => void;
  onOpenReproduction: (key: string) => void;
  onToggleTrash: (key: string) => Promise<unknown>;
  onSetShelves: (key: string, categories: string[]) => Promise<unknown>;
  onOpenShelfCitationGraph?: (shelfName: string) => void;
  onOpenShelfEvidenceMatrix?: (shelfName: string) => void;
}) {
  const [openShelfName, setOpenShelfName] = useState<string | null>(null);

  const groups = categories.map((shelf) => ({
    name: shelf.name,
    color: shelf.color,
    docs: documents.filter((doc) => (meta[doc.key]?.categories ?? []).includes(shelf.name)),
  }));

  useEffect(() => {
    if (openShelfName && !groups.some((g) => g.name === openShelfName)) {
      setOpenShelfName(null);
    }
  }, [openShelfName, groups]);

  useEffect(() => {
    if (!openShelfName) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenShelfName(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openShelfName]);

  if (!documents.length && !categories.length) {
    return <EmptyState title="书架里还没有论文" description="在全部文档中给论文选择所属书架，按研究领域整理阅读。" />;
  }

  const activeGroup = openShelfName ? groups.find((g) => g.name === openShelfName) ?? null : null;

  if (activeGroup) {
    const accent = categoryDot(activeGroup.color);
    return (
      <div className="rx-shelf-expanded">
        <div className="rx-shelf-expanded__head">
          <button
            type="button"
            className="rx-shelf-back-btn"
            onClick={() => setOpenShelfName(null)}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
              <path d="M9.8 3.6 5.4 8l4.4 4.4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span>全部书架</span>
          </button>
          <div className="rx-shelf-expanded__title-wrap">
            <span className="rx-shelf-expanded__dot" style={{ background: accent }} />
            <h3 className="rx-shelf-expanded__title">{activeGroup.name}</h3>
            <span className="rx-shelf-expanded__count">{activeGroup.docs.length} 篇</span>
          </div>
          {(onOpenShelfCitationGraph || onOpenShelfEvidenceMatrix) ? (
            <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6 }}>
              {onOpenShelfCitationGraph ? (
                <Button size="sm" variant="secondary" onClick={() => onOpenShelfCitationGraph(activeGroup.name)}>
                  <Icon name="compass" size={13} />引文图谱
                </Button>
              ) : null}
              {onOpenShelfEvidenceMatrix ? (
                <Button size="sm" variant="secondary" onClick={() => onOpenShelfEvidenceMatrix(activeGroup.name)}>
                  <Icon name="table" size={13} />对比矩阵
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
        {activeGroup.docs.length ? (
          <div className="book-grid p-0">
            {activeGroup.docs.map((doc) => (
              <LibraryCard
                key={`${activeGroup.name}-${doc.id}`}
                doc={doc}
                meta={meta[doc.key]}
                categories={categories}
                selected={doc.id === selectedId}
                onSelect={() => onSelect(doc.id)}
                onOpenProcessing={() => onOpenProcessing(doc)}
                onRetranslate={() => onRetranslate(doc)}
                onOpenReproduction={onOpenReproduction}
                onToggleTrash={() => onToggleTrash(doc.key)}
                onSetShelves={(names) => onSetShelves(doc.key, names)}
              />
            ))}
          </div>
        ) : (
          <EmptyState title="这个书架还没有论文" description="在全部文档中把论文归入此书架即可在这里看到。" />
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {!categories.length ? (
        <p className="rounded-lg border border-line bg-surface px-3 py-2 text-xs text-ink-soft">
          先在左侧点击「管理书架」，再用论文卡片上的「归入书架」整理同领域论文。
        </p>
      ) : (
        <div className="rx-shelf-folder-grid" role="list" aria-label="书架文件夹">
          {groups.map((shelf) => {
            const accent = categoryDot(shelf.color);
            return (
              <button
                key={shelf.name}
                type="button"
                role="listitem"
                className="rx-shelf-folder-tile"
                onClick={() => setOpenShelfName(shelf.name)}
                aria-label={`打开书架 ${shelf.name}，共 ${shelf.docs.length} 篇论文`}
              >
                <div className="rx-shelf-folder-tile__stage">
                  <RxShelfGlassFolder
                    titles={shelf.docs.map((d) => d.title || d.translatedTitle || d.key)}
                    count={shelf.docs.length}
                    accent={accent}
                  />
                </div>
                <span className="rx-shelf-folder-tile__name">{shelf.name}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ListRow({
  doc,
  job,
  meta,
  categories,
  selected,
  onInspect,
  onOpen,
  onOpenProcessing,
  onRetranslate,
  onOpenReproduction,
  onToggleFavorite,
  onToggleTrash,
}: {
  doc: DocumentSummary;
  job?: DocumentProcessingJob;
  meta: DocumentMeta | undefined;
  categories: Category[];
  selected: boolean;
  onInspect: () => void;
  onOpen: () => void;
  onOpenProcessing: () => void;
  onRetranslate: (doc: DocumentSummary) => void;
  onOpenReproduction: (key: string) => void;
  onToggleFavorite: () => void;
  onToggleTrash: () => Promise<unknown>;
}) {
  const jStatus = job ? jobStatus(job) : '';
  const translateStage = job?.stages.find((s) => s.key === 'translate');
  const pct = translateStage && translateStage.total > 0 ? Math.round((translateStage.completed / translateStage.total) * 100) : 0;

  const statusChip =
    jStatus === 'running' ? (
      <>
        <Chip tone="info" icon="loader" spin>
          <span className="num">
            {translateStage && translateStage.total > 0 ? `${translateStage.completed}/${translateStage.total} 段` : '处理中'}
          </span>
        </Chip>
        {translateStage && translateStage.total > 0 ? (
          <div className="w-16"><ProgressBar value={pct} /></div>
        ) : null}
      </>
    ) : jStatus === 'failed' || jStatus === 'interrupted' ? (
      <>
        <Chip tone="bad" icon="alert">{jStatus === 'failed' ? '处理失败' : '已中断'}</Chip>
        <Button size="sm" variant="secondary" onClick={onOpenProcessing}>重新处理</Button>
      </>
    ) : doc.status === 'done' ? (
      <Chip tone="good" icon="check">已精读</Chip>
    ) : doc.status === 'reading' ? (
      <Chip tone="accent" icon="book">在读</Chip>
    ) : (
      <Chip tone="mute" icon="queue">{statusLabel(doc.status)}</Chip>
    );

  return (
    <li
      className="rx-lib-row"
      aria-selected={selected ? 'true' : undefined}
      onClick={onInspect}
    >
      <div className="rx-fmt">{formatBadgeLabel(doc.format)}</div>

      <button type="button" onClick={onOpen} className="rx-lib-row-main">
        <h4>{doc.title || '（无标题）'}</h4>
        {doc.translatedTitle ? <p className="rx-lib-row-sub">{doc.translatedTitle}</p> : null}
        <div className="rx-lib-row-meta">
          <span>{doc.authors[0] ?? '作者未知'}{doc.authors.length > 1 ? ' 等' : ''}</span>
          {doc.venue || doc.year ? <span className="num">{[doc.venue, doc.year].filter(Boolean).join(' ')}</span> : null}
          {(meta?.categories ?? []).map((name) => {
            const definition = categories.find((item) => item.name === name);
            return (
              <span key={name} className="rx-tag gap-1">
                <span className="ann-color-dot" style={{ background: categoryDot(definition?.color ?? 'slate') }} />
                {name}
              </span>
            );
          })}
        </div>
      </button>

      <div className="rx-lib-row-end">
        {statusChip}
        <div className="rx-lib-row-hover-acts">
          <IconButton
            size="sm"
            icon="star"
            label={meta?.favorite ? '取消收藏' : '收藏'}
            active={Boolean(meta?.favorite)}
            onClick={(e) => { e.stopPropagation(); onToggleFavorite(); }}
          />
          {!isSectionFormat(doc.format) && doc.hasPdf ? (
            <Button size="sm" variant="ghost" onClick={(e) => { e.stopPropagation(); onRetranslate(doc); }}>
              重新翻译
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" onClick={(e) => { e.stopPropagation(); onOpenReproduction(doc.key); }}>
            复现
          </Button>
          <LibraryTrashButton title={doc.title || doc.key} deleted={Boolean(meta?.deleted)} onToggle={onToggleTrash} />
        </div>
      </div>
    </li>
  );
}

function DocumentTable({
  documents,
  meta,
  selectedId,
  sort,
  columns,
  onSort,
  onToggleColumn,
  onSelect,
  onOpenProcessing,
  onRetranslate,
  onOpenReproduction,
  onToggleTrash,
}: {
  documents: DocumentSummary[];
  meta: Record<string, DocumentMeta>;
  selectedId: string | null;
  sort: { key: SortKey; reverse: boolean };
  columns: TableColumn[];
  onSort: (key: SortKey) => void;
  onToggleColumn: (column: TableColumn) => void;
  onSelect: (id: string) => void;
  onOpenProcessing: (doc: DocumentSummary) => void;
  onRetranslate: (doc: DocumentSummary) => void;
  onOpenReproduction: (key: string) => void;
  onToggleTrash: (key: string) => Promise<unknown>;
}) {
  const arrow = (key: SortKey) => (sort.key === key ? (sort.reverse ? ' ↓' : ' ↑') : '');
  const visible = (column: TableColumn) => columns.includes(column);
  const labels: Record<TableColumn, string> = { title: '标题', author: '作者', year: '年份', status: '状态', shelves: '书架' };
  return (
    <div className="library-table-wrap">
      <div className="library-table-options" role="group" aria-label="表格列显示">
        <span>显示列</span>
        {DEFAULT_TABLE_COLUMNS.map((column) => (
          <label key={column}>
            <input type="checkbox" checked={visible(column)} disabled={visible(column) && columns.length === 1} onChange={() => onToggleColumn(column)} />{labels[column]}
          </label>
        ))}
      </div>
      <table className="w-full border-collapse text-left text-sm">
        <thead>
          <tr className="border-b border-line-strong text-xs text-ink-faint">
            {visible('title') ? <th className="cursor-pointer px-3 py-2 font-medium hover:text-ink" onClick={() => onSort('title')}>标题{arrow('title')}</th> : null}
            {visible('author') ? <th className="px-3 py-2 font-medium">作者</th> : null}
            {visible('year') ? <th className="cursor-pointer px-3 py-2 font-medium hover:text-ink" onClick={() => onSort('year')}>年份{arrow('year')}</th> : null}
            {visible('status') ? <th className="cursor-pointer px-3 py-2 font-medium hover:text-ink" onClick={() => onSort('status')}>状态{arrow('status')}</th> : null}
            {visible('shelves') ? <th className="px-3 py-2 font-medium">书架</th> : null}
            <th className="px-3 py-2 font-medium" />
          </tr>
        </thead>
        <tbody>
          {documents.map((doc) => {
            const item = meta[doc.key];
            return (
              <tr
                key={doc.id}
                className={`border-b border-line align-top transition ${doc.id === selectedId ? 'bg-accent-soft/50' : 'hover:bg-surface-hover'}`}
              >
                {visible('title') ? (
                  <td className="px-3 py-2.5">
                    <button type="button" onClick={() => onSelect(doc.id)} className="text-left font-medium text-ink hover:text-accent">
                      {item?.favorite ? <span className="mr-1 text-accent">★</span> : null}
                      {doc.title || '（无标题）'}
                      {doc.translatedTitle ? <small className="block text-xs text-ink-faint">{doc.translatedTitle}</small> : null}
                    </button>
                  </td>
                ) : null}
                {visible('author') ? <td className="px-3 py-2.5 text-xs text-ink-soft">{doc.authors[0] ?? '作者未知'}{doc.authors.length > 1 ? ' 等' : ''}</td> : null}
                {visible('year') ? <td className="px-3 py-2.5 num text-xs text-ink-soft">{doc.year ?? '—'}</td> : null}
                {visible('status') ? (
                  <td className="px-3 py-2.5">
                    <Chip tone={doc.status === 'done' ? 'good' : doc.status === 'reading' ? 'accent' : 'mute'}>{statusLabel(doc.status)}</Chip>
                  </td>
                ) : null}
                {visible('shelves') ? (
                  <td className="px-3 py-2.5">
                    {(item?.categories ?? []).length ? (
                      <span className="flex flex-wrap gap-1">
                        {(item?.categories ?? []).map((name) => (
                          <span key={name} className="rx-tag">{name}</span>
                        ))}
                      </span>
                    ) : <span className="text-ink-faint">—</span>}
                  </td>
                ) : null}
                <td className="px-3 py-2.5">
                  <div className="flex items-center gap-1.5">
                    {doc.format !== 'epub' && doc.hasPdf && doc.paperMemoryStatus && doc.paperMemoryStatus !== 'done' ? <Button size="sm" variant="secondary" onClick={() => onOpenProcessing(doc)}>处理</Button> : null}
                    {doc.format !== 'epub' && doc.hasPdf ? <Button size="sm" variant="ghost" onClick={() => onRetranslate(doc)}>重译</Button> : null}
                    <Button size="sm" variant="ghost" onClick={() => onOpenReproduction(doc.key)}>复现</Button>
                    <LibraryTrashButton title={doc.title || doc.key} deleted={Boolean(item?.deleted)} onToggle={() => onToggleTrash(doc.key)} />
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function SkeletonList() {
  return (
    <div className="p-5 flex flex-col gap-4">
      {[0, 1, 2, 3, 4].map((index) => (
        <div key={index} className="flex items-center gap-4 border-b border-line pb-4">
          <div className="h-11 w-9 rounded bg-surface-sunk" />
          <div className="flex-1 flex flex-col gap-2">
            <Skeleton width="68%" />
            <Skeleton width="42%" />
          </div>
        </div>
      ))}
    </div>
  );
}

export interface LibraryViewsProps {
  phase: WorkspacePhase;
  view: ViewId;
  layout: Layout;
  gridDensity: GridDensity;
  documents: DocumentSummary[];
  total: number;
  selectedId: string | null;
  inspectedDocId: string | null;
  categories: Category[];
  metaItems: Record<string, DocumentMeta>;
  jobsByDocKey: Map<string, DocumentProcessingJob>;
  sort: { key: SortKey; reverse: boolean };
  tableColumns: TableColumn[];
  duplicatesCount: number;
  arxivProgress: string;
  arxivSummary: string;
  fulltextActive: boolean;
  fulltext: SearchResponse | null;
  fulltextLoading: boolean;
  fulltextError: string;
  fulltextGroups: { key: string; title: string; year: number; hits: SearchHit[] }[];
  onInspectDoc: (id: string) => void;
  onOpenDocument: (id: string) => void;
  onOpenProcessing: (doc: DocumentSummary) => void;
  onRetranslate: (doc: DocumentSummary) => void;
  onOpenReproduction: (key: string) => void;
  onOpenImport: () => void;
  onResetFilters: () => void;
  onToggleFavorite: (key: string) => void;
  onToggleTrash: (key: string) => Promise<unknown>;
  onSetShelves: (key: string, categories: string[]) => Promise<unknown>;
  onSort: (key: SortKey) => void;
  onToggleColumn: (column: TableColumn) => void;
  onOpenAtPage: (key: string, page: number, query: string) => void;
  onOpenShelfCitationGraph?: (shelfName: string) => void;
  onOpenShelfEvidenceMatrix?: (shelfName: string) => void;
}

export const LibraryViews = memo(function LibraryViews({
  phase,
  view,
  layout,
  gridDensity,
  documents,
  total,
  selectedId,
  inspectedDocId,
  categories,
  metaItems,
  jobsByDocKey,
  sort,
  tableColumns,
  duplicatesCount,
  arxivProgress,
  arxivSummary,
  fulltextActive,
  fulltext,
  fulltextLoading,
  fulltextError,
  fulltextGroups,
  onInspectDoc,
  onOpenDocument,
  onOpenProcessing,
  onRetranslate,
  onOpenReproduction,
  onOpenImport,
  onResetFilters,
  onToggleFavorite,
  onToggleTrash,
  onSetShelves,
  onSort,
  onToggleColumn,
  onOpenAtPage,
  onOpenShelfCitationGraph,
  onOpenShelfEvidenceMatrix,
}: LibraryViewsProps) {
  const activeHighlightId = inspectedDocId ?? selectedId;

  return (
    <div className="rx-lib-body">
      {arxivProgress ? <p role="status" className="mx-5 mt-3 rounded-md bg-accent-soft px-3 py-2 text-xs text-accent">{arxivProgress}</p> : null}
      {arxivSummary ? <p role="status" className="mx-5 mt-3 rounded-md bg-surface-sunk px-3 py-2 text-xs text-ink-soft">{arxivSummary}</p> : null}
      {view === 'trash' ? (
        <div className="mx-5 mt-3 rounded-lg bg-surface-sunk px-3 py-2 text-xs leading-relaxed text-ink-soft">
          <p className="m-0">清空会删除 library 文件夹中未被其他论文引用的导入副本，原始位置文件保留。</p>
          {phase.kind === 'ready' ? <p className="m-0 break-all">导入副本位置：{phase.meta.dataRoot.replace(/[\\/]$/, '')}/library</p> : null}
        </div>
      ) : null}

      {fulltextActive ? (
        <section className="fulltext-results" aria-label="全文检索结果">
          {fulltextError ? (
            <p className="text-bad" role="alert">{fulltextError}</p>
          ) : fulltextLoading && !fulltext ? (
            <p role="status" className="text-sm text-ink-soft">正在检索正文…</p>
          ) : fulltext ? (
            <>
              <p className="fulltext-summary">
                命中 <strong>{fulltext.matches}</strong> 处，分布在 <span className="num">{fulltext.documents}</span> 篇论文
                {fulltext.truncated ? '（结果已截断，请用更具体的关键词）' : ''}
              </p>
              <p className="fulltext-coverage num">
                已索引 {fulltext.coverage.indexedDocuments} / {fulltext.coverage.documents} 篇 · {fulltext.coverage.indexedPages} 页
                {fulltext.coverage.unindexedDocuments > 0
                  ? ` · ${fulltext.coverage.unindexedDocuments} 篇还没有正文索引（未翻译且没在阅读器里打开过，或整篇是扫描页）`
                  : ''}
              </p>
              {!fulltextGroups.length ? (
                <p className="text-sm leading-relaxed text-ink-soft">
                  已索引的正文里没有「{fulltext.query}」。可以换关键词，或把这篇论文导入翻译后再搜。
                </p>
              ) : null}
              <ul className="fulltext-groups">
                {fulltextGroups.map((group) => (
                  <li key={group.key}>
                    <div className="fulltext-group-head">
                      <button type="button" onClick={() => onOpenAtPage(group.key, group.hits[0]!.page, fulltext.query)}>
                        {group.title}
                      </button>
                      {group.year ? <span className="num">{group.year}</span> : null}
                      <span className="num">{group.hits.length} 页命中</span>
                    </div>
                    <ul className="fulltext-hits">
                      {group.hits.map((hit) => (
                        <li key={`${hit.key}-${hit.page}`}>
                          <button type="button" onClick={() => onOpenAtPage(hit.key, hit.page, fulltext.query)}>
                            <span className="fulltext-page">P{hit.page}</span>
                            <span className="fulltext-snippet">
                              {hit.before}
                              <mark>{hit.match}</mark>
                              {hit.after}
                            </span>
                            {hit.count > 1 ? <span className="fulltext-count num">本页 {hit.count} 处</span> : null}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p className="text-sm text-ink-soft">输入至少 2 个字开始全文检索。</p>
          )}
        </section>
      ) : null}

      {!fulltextActive && phase.kind === 'loading' ? <SkeletonList /> : null}
      {!fulltextActive && phase.kind === 'error' ? (
        <p className="p-6 text-sm leading-relaxed text-ink-soft">{phase.message}</p>
      ) : null}

      {!fulltextActive && phase.kind === 'ready' && documents.length === 0 ? (
        view === 'trash' ? (
          <EmptyState title="回收站为空" description="点击文章右侧的删除按钮即可移入，移入后可以随时恢复到书库。" />
        ) : total === 0 ? (
          <EmptyState
            title="这个书库还没有论文"
            description="拖入 PDF 或 EPUB 到窗口任意位置，也可以用 arXiv 编号、DOI 或链接导入。"
            action={<Button variant="primary" onClick={onOpenImport}><Icon name="plus" size={14} />导入论文</Button>}
          />
        ) : (
          <EmptyState
            title="没有符合条件的文档"
            description="调整状态筛选、清空书架或更换关键词后再看。"
            action={<Button variant="secondary" onClick={onResetFilters}>重置筛选</Button>}
          />
        )
      ) : null}

      {!fulltextActive && view === 'shelves' && phase.kind === 'ready' ? (
        <div className="p-5">
          <ShelfOverview
            documents={documents}
            categories={categories}
            meta={metaItems}
            selectedId={selectedId}
            onSelect={onOpenDocument}
            onOpenProcessing={onOpenProcessing}
            onRetranslate={onRetranslate}
            onOpenReproduction={onOpenReproduction}
            onToggleTrash={onToggleTrash}
            onSetShelves={onSetShelves}
            onOpenShelfCitationGraph={onOpenShelfCitationGraph}
            onOpenShelfEvidenceMatrix={onOpenShelfEvidenceMatrix}
          />
        </div>
      ) : null}

      {!fulltextActive && view !== 'shelves' && phase.kind === 'ready' && documents.length > 0 && layout === 'list' ? (
        <ul className="rx-lib-list">
          {documents.map((doc) => (
            <ListRow
              key={doc.id}
              doc={doc}
              job={jobsByDocKey.get(doc.key)}
              meta={metaItems[doc.key]}
              categories={categories}
              selected={doc.id === activeHighlightId}
              onInspect={() => onInspectDoc(doc.id)}
              onOpen={() => onOpenDocument(doc.id)}
              onOpenProcessing={() => onOpenProcessing(doc)}
              onRetranslate={() => onRetranslate(doc)}
              onOpenReproduction={onOpenReproduction}
              onToggleFavorite={() => onToggleFavorite(doc.key)}
              onToggleTrash={() => onToggleTrash(doc.key)}
            />
          ))}
        </ul>
      ) : null}

      {!fulltextActive && view !== 'shelves' && phase.kind === 'ready' && documents.length > 0 && layout === 'grid' ? (
        <div className={`book-grid density-${gridDensity}`}>
          {documents.map((doc) => (
            <LibraryCard
              key={doc.id}
              doc={doc}
              meta={metaItems[doc.key]}
              categories={categories}
              selected={doc.id === activeHighlightId}
              onSelect={() => onOpenDocument(doc.id)}
              onOpenProcessing={() => onOpenProcessing(doc)}
              onRetranslate={() => onRetranslate(doc)}
              onOpenReproduction={onOpenReproduction}
              onToggleTrash={() => onToggleTrash(doc.key)}
              onSetShelves={(next) => onSetShelves(doc.key, next)}
            />
          ))}
        </div>
      ) : null}

      {!fulltextActive && view !== 'shelves' && phase.kind === 'ready' && documents.length > 0 && layout === 'table' ? (
        <DocumentTable
          documents={documents}
          meta={metaItems}
          selectedId={selectedId}
          sort={sort}
          columns={tableColumns}
          onSort={onSort}
          onToggleColumn={onToggleColumn}
          onSelect={onOpenDocument}
          onOpenProcessing={onOpenProcessing}
          onRetranslate={onRetranslate}
          onOpenReproduction={onOpenReproduction}
          onToggleTrash={onToggleTrash}
        />
      ) : null}

      {!fulltextActive && duplicatesCount > 0 ? (
        <p className="mx-5 my-4 rounded-lg bg-warn-soft px-3 py-2 text-xs leading-relaxed text-warn">
          检测到 {duplicatesCount} 组疑似重复（arXiv 号 / DOI / 标题+作者）。仅提示，不自动合并——逐篇核对后再手动取舍。
        </p>
      ) : null}
    </div>
  );
});
