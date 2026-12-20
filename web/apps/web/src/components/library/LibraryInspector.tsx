import { memo } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import { formatBadgeLabel, isSectionFormat, statusLabel } from '@cbct/shared';
import type { DocumentProcessingJob } from '../../api/client';
import type { useLibraryMeta } from '../../hooks/useLibraryMeta';
import { categoryDot } from '../../categories';
import { DailyRecommendations } from '../DailyRecommendations';
import { LibraryProcessingControl } from '../LibraryProcessingControl';
import { ResizeHandle } from '../ResizeHandle';
import { jobStatus } from '../processingJobs';
import { Icon } from '../ui/Icon';
import { Button, Chip, IconButton, Tabs } from '../ui/Primitives';
import { GlassCard } from '../leibox';
import type { InspectorTab } from './types';

export interface LibraryInspectorProps {
  open: boolean;
  width: number;
  minWidth: number;
  maxWidth: number;
  defaultWidth: number;
  onResize: (width: number) => void;
  onClose: () => void;
  tab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  discoverCount: number;
  onDiscoverCountChange: (count: number) => void;
  runningJobsCount: number;
  rawDocuments: DocumentSummary[];
  allDocuments: DocumentSummary[];
  inspectedDoc: DocumentSummary | null;
  jobs: DocumentProcessingJob[];
  meta: ReturnType<typeof useLibraryMeta>;
  onReload: () => void;
  onOpenDocument: (id: string) => void;
  onOpenProcessing: (doc: DocumentSummary) => void;
  onRetranslate: (doc: DocumentSummary) => void;
  onOpenReproduction: (key: string) => void;
}

export const LibraryInspector = memo(function LibraryInspector({
  open,
  width,
  minWidth,
  maxWidth,
  defaultWidth,
  onResize,
  onClose,
  tab,
  onTabChange,
  discoverCount,
  onDiscoverCountChange,
  runningJobsCount,
  rawDocuments,
  allDocuments,
  inspectedDoc,
  jobs,
  meta,
  onReload,
  onOpenDocument,
  onOpenProcessing,
  onRetranslate,
  onOpenReproduction,
}: LibraryInspectorProps) {
  if (!open) return null;

  return (
    <>
      <ResizeHandle
        label="检查器宽度"
        value={width}
        onStart={() => {
          const start = width;
          return (delta: number) => onResize(Math.min(maxWidth, Math.max(minWidth, start - delta)));
        }}
        onStep={(delta: number) => onResize(Math.min(maxWidth, Math.max(minWidth, width - delta)))}
        onReset={() => onResize(defaultWidth)}
      />
      <aside className="rx-inspector rx-inspector--drawer" style={{ width }} aria-label="书库检查器">
        <div className="flex items-center border-b border-line pr-2">
          <div className="flex-1 min-w-0">
            <Tabs
              value={tab}
              onChange={onTabChange}
              ariaLabel="书库检查器标签"
              className="border-b-0"
              items={[
                { value: 'detail', label: '详情' },
                { value: 'discover', label: '发现', badge: discoverCount },
                { value: 'jobs', label: '任务', badge: runningJobsCount },
              ]}
            />
          </div>
          <IconButton size="sm" icon="x" label="关闭检查器" onClick={onClose} />
        </div>

        <div className="rx-insp-body">
          {tab === 'discover' ? (
            <DailyRecommendations
              documents={rawDocuments}
              onReload={onReload}
              embedded
              onVisibleCountChange={onDiscoverCountChange}
            />
          ) : tab === 'jobs' ? (
            <div className="flex flex-col gap-3">
              <p className="rx-insp-hint">后台文档识别、翻译与论文记忆任务</p>
              <LibraryProcessingControl documents={allDocuments} onOpenDocument={onOpenDocument} onReload={onReload} />
              {jobs.length === 0 ? (
                <p className="text-xs text-ink-faint">暂无后台处理任务记录。</p>
              ) : (
                <ul className="flex flex-col gap-2 m-0 p-0 list-none">
                  {jobs.slice(0, 12).map((job) => {
                    const st = jobStatus(job);
                    const doc = allDocuments.find((d) => d.key === (job.documentKey || job.key));
                    const tone = st === 'done' ? 'good' : st === 'running' ? 'info' : st === 'failed' ? 'bad' : 'mute';
                    return (
                      <li key={job.key} className="rx-card p-3 flex flex-col gap-2">
                        <div className="flex items-start justify-between gap-2">
                          <strong className="text-xs font-medium text-ink line-clamp-2">{doc?.title || job.name || job.key}</strong>
                          <Chip tone={tone} icon={st === 'done' ? 'check' : st === 'running' ? 'loader' : st === 'failed' ? 'alert' : 'queue'} spin={st === 'running'}>
                            {st === 'done' ? '完成' : st === 'running' ? '处理中' : st === 'failed' ? '失败' : st === 'interrupted' ? '中断' : '队列'}
                          </Chip>
                        </div>
                        {doc ? (
                          <div className="flex gap-2">
                            <Button size="sm" variant="secondary" onClick={() => onOpenProcessing(doc)}>查看详情</Button>
                            <Button size="sm" variant="ghost" onClick={() => onOpenDocument(doc.id)}>打开阅读</Button>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ) : inspectedDoc ? (
            <GlassCard blur={8} tint={0.68} className="rounded-2xl p-4 flex flex-col gap-4">
              <div>
                <span className="rx-tag">{formatBadgeLabel(inspectedDoc.format)}</span>
                <h4 className="mt-2 mb-1 text-base font-semibold leading-snug text-ink">{inspectedDoc.title || '（无标题）'}</h4>
                {inspectedDoc.translatedTitle ? <p className="m-0 text-xs text-ink-soft">{inspectedDoc.translatedTitle}</p> : null}
              </div>
              <dl className="grid grid-cols-[64px_1fr] gap-y-2 gap-x-2 text-xs m-0">
                <dt className="text-ink-faint">作者</dt>
                <dd className="m-0 text-ink-soft">{inspectedDoc.authors.join(' · ') || '—'}</dd>
                <dt className="text-ink-faint">来源</dt>
                <dd className="m-0 text-ink-soft">{[inspectedDoc.venue, inspectedDoc.year].filter(Boolean).join(' · ') || '—'}</dd>
                <dt className="text-ink-faint">状态</dt>
                <dd className="m-0 text-ink-soft">{statusLabel(inspectedDoc.status)}</dd>
                {inspectedDoc.doi ? (
                  <>
                    <dt className="text-ink-faint">DOI</dt>
                    <dd className="m-0 text-ink-soft break-all">{inspectedDoc.doi}</dd>
                  </>
                ) : null}
              </dl>
              <div className="flex flex-wrap gap-2">
                <Button variant="primary" size="sm" onClick={() => onOpenDocument(inspectedDoc.id)}>
                  <Icon name="book" size={14} />打开阅读
                </Button>
                {!isSectionFormat(inspectedDoc.format) && inspectedDoc.hasPdf ? (
                  <>
                    <Button variant="secondary" size="sm" onClick={() => onOpenProcessing(inspectedDoc)}>处理详情</Button>
                    <Button variant="ghost" size="sm" onClick={() => onRetranslate(inspectedDoc)}>重新翻译</Button>
                  </>
                ) : null}
                <Button variant="ghost" size="sm" onClick={() => onOpenReproduction(inspectedDoc.key)}>代码复现</Button>
              </div>
              {meta.categories.length > 0 ? (
                <div className="border-t border-line pt-3">
                  <p className="m-0 mb-2 text-xs font-medium text-ink-soft">所属书架</p>
                  <div className="flex flex-wrap gap-1.5">
                    {meta.categories.map((cat) => {
                      const assigned = (meta.items[inspectedDoc.key]?.categories ?? []).includes(cat.name);
                      return (
                        <button
                          key={cat.name}
                          type="button"
                          onClick={() => {
                            const cur = meta.items[inspectedDoc.key]?.categories ?? [];
                            const next = assigned ? cur.filter((x) => x !== cat.name) : [...cur, cat.name];
                            void meta.patch(inspectedDoc.key, { categories: next });
                          }}
                          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition ${
                            assigned ? 'border-accent bg-accent-soft text-accent font-medium' : 'border-line bg-surface text-ink-soft hover:border-line-strong'
                          }`}
                        >
                          <span className="ann-color-dot" style={{ background: categoryDot(cat.color) }} />
                          <span>{cat.name}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </GlassCard>
          ) : (
            <p className="rx-insp-hint">从左侧列表中选择一篇论文查看详情。</p>
          )}
        </div>
      </aside>
    </>
  );
});
