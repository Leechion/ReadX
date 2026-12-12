import { useEffect, useMemo, useState } from 'react';
import { Icon } from '../ui/Icon';
import { Button, IconButton, SearchInput, Segmented, Select } from '../ui/Primitives';
import { SkinMascot } from '../skin/SkinMascot';
import { getAsset } from './db';
import { usePendantMascot } from './pendantMascots';
import { formatSlackDuration, type SlackStatsWeek } from './stats';
import type { SlackItem } from './types';

export type SlackFilter = 'all' | 'novel' | 'comic';
export type SlackSort = 'opened' | 'progress' | 'title';

function progressRatio(item: SlackItem): number {
  if (item.kind === 'comic') {
    if (!item.pageCount) return 0;
    return Math.min(1, (item.progress.page + 1) / item.pageCount);
  }
  if (!item.chapterCount) return 0;
  return Math.min(1, (item.progress.chapter + item.progress.scroll) / item.chapterCount);
}

function progressLabel(item: SlackItem): string {
  if (item.kind === 'comic') {
    if (!item.pageCount) return '还没有页面';
    return `第 ${Math.min(item.progress.page + 1, item.pageCount)} / ${item.pageCount} 页`;
  }
  if (!item.chapterCount) return '还没有章节';
  return `第 ${Math.min(item.progress.chapter + 1, item.chapterCount)} / ${item.chapterCount} 章`;
}

function formatSize(bytes: number): string {
  if (bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function relativeTime(timestamp: number): string {
  const delta = Date.now() - timestamp;
  if (delta < 60 * 1000) return '刚刚';
  if (delta < 60 * 60 * 1000) return `${Math.floor(delta / 60000)} 分钟前`;
  if (delta < 24 * 60 * 60 * 1000) return `${Math.floor(delta / 3600000)} 小时前`;
  if (delta < 48 * 60 * 60 * 1000) return '昨天';
  const date = new Date(timestamp);
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

function Cover({ item }: { item: SlackItem }) {
  const [url, setUrl] = useState('');

  useEffect(() => {
    if (!item.coverAssetId) {
      setUrl('');
      return;
    }
    let cancelled = false;
    let objectURL = '';
    void getAsset(item.coverAssetId).then((asset) => {
      if (cancelled || !asset) return;
      objectURL = URL.createObjectURL(asset.blob);
      setUrl(objectURL);
    });
    return () => {
      cancelled = true;
      if (objectURL) URL.revokeObjectURL(objectURL);
    };
  }, [item.coverAssetId]);

  return (
    <div className={`slack-cover slack-cover--tone-${item.coverTone}`}>
      {url ? (
        <img src={url} alt="" loading="lazy" />
      ) : (
        <div className="slack-cover__fallback">
          <span>{item.title.slice(0, 12)}</span>
          <small>{item.kind === 'novel' ? 'NOVEL' : 'COMIC'}</small>
        </div>
      )}
      <span className="slack-cover__kind">
        {item.kind === 'novel' ? (item.serial ? '连载' : '小说') : '漫画'}
      </span>
    </div>
  );
}

export function SlackLibrary({
  items,
  ready,
  query,
  onQuery,
  filter,
  onFilter,
  onOpen,
  onDelete,
  onUpload,
  onFind,
  stats,
  countdownHidden,
  onShowCountdown,
}: {
  items: SlackItem[];
  ready: boolean;
  query: string;
  onQuery: (value: string) => void;
  filter: SlackFilter;
  onFilter: (value: SlackFilter) => void;
  onOpen: (id: string) => void;
  onDelete: (item: SlackItem) => void;
  onUpload: () => void;
  onFind: () => void;
  stats: SlackStatsWeek;
  countdownHidden: boolean;
  onShowCountdown: () => void;
}) {
  const novels = items.filter((item) => item.kind === 'novel').length;
  const comics = items.filter((item) => item.kind === 'comic').length;
  const [sort, setSort] = useState<SlackSort>('opened');
  const [mascot] = usePendantMascot();

  // 摸鱼回访的第一诉求是「接着上次看」：把最近打开的一本顶到首屏。
  const latest = useMemo(
    () => items.reduce<SlackItem | null>((best, item) => (!best || item.openedAt > best.openedAt ? item : best), null),
    [items],
  );
  const showContinue = Boolean(latest && (filter === 'all' || latest.kind === filter) && !query.trim());

  const gridItems = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    const list = items.filter((item) => {
      if (showContinue && latest && item.id === latest.id) return false;
      if (filter !== 'all' && item.kind !== filter) return false;
      if (!keyword) return true;
      return `${item.title} ${item.author}`.toLowerCase().includes(keyword);
    });
    return list.sort((a, b) => {
      if (sort === 'progress') {
        return progressRatio(b) - progressRatio(a) || b.openedAt - a.openedAt;
      }
      if (sort === 'title') {
        return a.title.localeCompare(b.title, 'zh-Hans-CN');
      }
      return b.openedAt - a.openedAt;
    });
  }, [filter, items, latest, query, showContinue, sort]);

  return (
    <main className="slack-library">
      {!ready ? (
        <p className="slack-loading" role="status">正在读取摸鱼书架…</p>
      ) : !items.length ? (
        <div className="slack-empty slack-empty--hero">
          <div>
            <h2>摸鱼书架还是空的</h2>
            <p>把 TXT / EPUB / 图片 / CBZ 拖到窗口任意位置，点「选择文件」导入，或者先去书源找一本。</p>
            <div className="slack-empty__actions">
              <Button variant="primary" onClick={onUpload}>选择文件</Button>
              <Button className="slack-empty__find" onClick={onFind}>
                去找书 <Icon name="right" size={14} />
              </Button>
            </div>
          </div>
          {mascot.src ? <img src={mascot.src} alt="" /> : null}
          {mascot.sprite ? <SkinMascot skin={mascot.sprite} size={120} /> : null}
        </div>
      ) : (
        <>
          {stats.seconds > 0 || stats.chapters > 0 || stats.pages > 0 ? (
            <section className="slack-stats" aria-label="摸鱼周报">
              <span>本周摸鱼 <strong>{formatSlackDuration(stats.seconds)}</strong></span>
              <span>读完 <strong>{stats.chapters}</strong> 章{stats.pages > 0 ? <> · <strong>{stats.pages}</strong> 页</> : null}</span>
              {stats.streak > 1 ? <span>连续 <strong>{stats.streak}</strong> 天</span> : null}
            </section>
          ) : null}

          {showContinue && latest ? (
            <section className="slack-continue" aria-label="继续阅读">
              <button
                type="button"
                className="slack-continue__open"
                onClick={() => onOpen(latest.id)}
                title={`继续阅读《${latest.title}》`}
              >
                <Cover item={latest} />
                <div className="slack-continue__info">
                  <small>继续阅读 · {relativeTime(latest.openedAt)}</small>
                  <strong>{latest.title}</strong>
                  <span>{progressLabel(latest)}</span>
                </div>
                <div className="slack-continue__bar" aria-hidden="true">
                  <span style={{ width: `${Math.round(progressRatio(latest) * 100)}%` }} />
                </div>
                <span className="slack-continue__go" aria-hidden="true">
                  继续 <Icon name="right" size={14} />
                </span>
              </button>
            </section>
          ) : null}

          <div className="slack-toolbar">
            <div className="slack-toolbar__heading">
              <h1 className="slack-toolbar__title">摸鱼书架</h1>
              <span className="slack-toolbar__subtitle">我的焚决</span>
            </div>
            <Segmented<SlackFilter>
              ariaLabel="资料类型"
              className="slack-filters"
              value={filter}
              onChange={onFilter}
              options={[
                { value: 'all', label: `全部 ${items.length}` },
                { value: 'novel', label: `小说 ${novels}` },
                { value: 'comic', label: `漫画 ${comics}` },
              ]}
            />
            <Select
              aria-label="排序方式"
              className="slack-sort"
              value={sort}
              onChange={(event) => setSort(event.target.value as SlackSort)}
            >
              <option value="opened">最近阅读</option>
              <option value="progress">阅读进度</option>
              <option value="title">书名排序</option>
            </Select>
            <SearchInput
              className="slack-search"
              value={query}
              onChange={onQuery}
              placeholder="搜索标题 / 作者"
              aria-label="搜索书架资料"
            />
            <Button size="sm" className="slack-add" onClick={onUpload}>
              <Icon name="plus" size={14} /> 添加资料
            </Button>
            {countdownHidden ? (
              <Button size="sm" className="slack-countdown-toggle" onClick={onShowCountdown} title="显示下班倒计时挂件">
                <Icon name="timer" size={14} /> 倒计时
              </Button>
            ) : null}
          </div>
        </>
      )}

      {ready && items.length ? (
        gridItems.length ? (
          <div className="slack-grid">
            {gridItems.map((item) => {
              const ratio = progressRatio(item);
              const size = formatSize(item.sizeBytes);
              return (
                <article className="slack-card" key={item.id}>
                  <button
                    type="button"
                    className="slack-card__open"
                    onClick={() => onOpen(item.id)}
                    title={`继续阅读《${item.title}》`}
                  >
                    <Cover item={item} />
                    <div className="slack-card__body">
                      <strong>{item.title}</strong>
                      <small>{item.author || (item.kind === 'novel' ? `${item.chapterCount} 章` : `${item.pageCount} 页`)}</small>
                      <div className="slack-card__progress" aria-hidden="true">
                        <span style={{ width: `${Math.round(ratio * 100)}%` }} />
                      </div>
                      <span className="slack-card__meta">
                        {item.source ? <span className="slack-card__source">{item.source}</span> : null}
                        {progressLabel(item)} · {relativeTime(item.openedAt)}
                        {size ? ` · ${size}` : ''}
                      </span>
                    </div>
                  </button>
                  <IconButton
                    size="sm"
                    icon="x"
                    className="slack-card__delete"
                    onClick={() => onDelete(item)}
                    title="从摸鱼书架删除"
                    label={`删除《${item.title}》`}
                  />
                </article>
              );
            })}
          </div>
        ) : showContinue && latest ? null : (
          <div className="slack-empty slack-empty--small">
            <h2>没有匹配的资料</h2>
            <p>换个关键词，或者切回「全部」。</p>
          </div>
        )
      ) : null}
    </main>
  );
}
