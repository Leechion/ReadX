import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { readString, STORAGE_KEYS, writeString } from '../../lib/storage';
import { Icon } from '../ui/Icon';
import { Button, DropdownPresence, IconButton, SearchInput, Segmented, Select } from '../ui/Primitives';
import { SkinMascot } from '../skin/SkinMascot';
import { getAsset } from './db';
import { usePendantMascot } from './pendantMascots';
import { formatSlackDuration, type SlackStatsWeek } from './stats';
import type { SlackItem } from './types';

export type SlackFilter = 'all' | 'novel' | 'comic';
export type SlackSort = 'opened' | 'progress' | 'title';
export type SlackShelfView = 'grid' | 'list';

function progressRatio(item: SlackItem): number {
  if (item.finished) return 1;
  if (item.kind === 'comic') {
    if (!item.pageCount) return 0;
    return Math.min(1, (item.progress.page + 1) / item.pageCount);
  }
  if (!item.chapterCount) return 0;
  return Math.min(1, (item.progress.chapter + item.progress.scroll) / item.chapterCount);
}

function progressLabel(item: SlackItem): string {
  if (item.finished) return '已读完';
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

function Cover({ item, stealth = false }: { item: SlackItem; stealth?: boolean }) {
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
          <small>{item.kind === 'novel' ? (stealth ? 'DOC' : 'NOVEL') : (stealth ? 'IMG' : 'COMIC')}</small>
        </div>
      )}
      <span className="slack-cover__kind">
        {item.finished
          ? '已读完'
          : item.kind === 'novel'
            ? (item.serial ? '连载' : stealth ? '文档' : '小说')
            : (stealth ? '图集' : '漫画')}
      </span>
      {item.pinned ? <span className="slack-cover__pin" title="已置顶">置顶</span> : null}
    </div>
  );
}

export function SlackLibrary({
  items,
  ready,
  stealth = false,
  query,
  onQuery,
  filter,
  onFilter,
  onOpen,
  onDelete,
  onUpdateMeta,
  onUpload,
  onFind,
  stats,
  countdownHidden,
  onShowCountdown,
}: {
  items: SlackItem[];
  ready: boolean;
  stealth?: boolean;
  query: string;
  onQuery: (value: string) => void;
  filter: SlackFilter;
  onFilter: (value: SlackFilter) => void;
  onOpen: (id: string) => void;
  onDelete: (item: SlackItem) => void;
  onUpdateMeta?: (
    id: string,
    patch: Partial<Pick<SlackItem, 'title' | 'author' | 'pinned' | 'finished'>>,
  ) => Promise<void>;
  onUpload: () => void;
  onFind: () => void;
  stats: SlackStatsWeek;
  countdownHidden: boolean;
  onShowCountdown: () => void;
}) {
  const novels = items.filter((item) => item.kind === 'novel').length;
  const comics = items.filter((item) => item.kind === 'comic').length;
  const [sort, setSort] = useState<SlackSort>('opened');
  const [view, setView] = useState<SlackShelfView>(() =>
    readString(STORAGE_KEYS.slackShelfView, 'grid') === 'list' ? 'list' : 'grid',
  );
  const [menuId, setMenuId] = useState<string | null>(null);
  const [editItem, setEditItem] = useState<SlackItem | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editAuthor, setEditAuthor] = useState('');
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [mascot] = usePendantMascot();

  useEffect(() => {
    if (!menuId) return;
    const onOutside = (event: PointerEvent) => {
      if (menuRef.current && event.target instanceof Node && menuRef.current.contains(event.target)) return;
      setMenuId(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuId(null);
    };
    document.addEventListener('pointerdown', onOutside, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onOutside, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [menuId]);

  const changeView = (next: SlackShelfView) => {
    setView(next);
    writeString(STORAGE_KEYS.slackShelfView, next);
  };

  // 摸鱼回访的第一诉求是「接着上次看」：把最近打开的一本顶到首屏。
  const latest = useMemo(
    () => items.reduce<SlackItem | null>((best, item) => (!best || item.openedAt > best.openedAt ? item : best), null),
    [items],
  );
  const showContinue = Boolean(latest && (filter === 'all' || latest.kind === filter) && !query.trim());
  const hasStats = stats.seconds > 0 || stats.gameSeconds > 0 || stats.chapters > 0 || stats.pages > 0;

  const gridItems = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    const list = items.filter((item) => {
      if (showContinue && latest && item.id === latest.id) return false;
      if (filter !== 'all' && item.kind !== filter) return false;
      if (!keyword) return true;
      return `${item.title} ${item.author}`.toLowerCase().includes(keyword);
    });
    return list.sort((a, b) => {
      // 置顶项始终排在最前
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      if (sort === 'progress') {
        return progressRatio(b) - progressRatio(a) || b.openedAt - a.openedAt;
      }
      if (sort === 'title') {
        return a.title.localeCompare(b.title, 'zh-Hans-CN');
      }
      return b.openedAt - a.openedAt;
    });
  }, [filter, items, latest, query, showContinue, sort]);

  const startEdit = (item: SlackItem) => {
    setMenuId(null);
    setEditItem(item);
    setEditTitle(item.title);
    setEditAuthor(item.author);
  };

  const submitEdit = async (event: FormEvent) => {
    event.preventDefault();
    if (!editItem || !onUpdateMeta) return;
    const title = editTitle.trim();
    if (!title) return;
    await onUpdateMeta(editItem.id, { title, author: editAuthor.trim() });
    setEditItem(null);
  };

  const renderCardMenu = (item: SlackItem) => (
    <div
      className="slack-card__menu-wrap"
      ref={menuId === item.id ? menuRef : undefined}
      onClick={(event) => event.stopPropagation()}
    >
      <IconButton
        size="sm"
        icon="more"
        className="slack-card__more"
        onClick={() => setMenuId((curr) => (curr === item.id ? null : item.id))}
        title="更多操作"
        label={`《${item.title}》更多操作`}
      />
      <IconButton
        size="sm"
        icon="x"
        className="slack-card__delete"
        onClick={() => onDelete(item)}
        title={`从${stealth ? '参考资料' : '摸鱼书架'}删除`}
        label={`删除《${item.title}》`}
      />
      <DropdownPresence open={menuId === item.id}>
        {(menuState) => (
          <div className="slack-card__menu" role="menu" aria-label="书籍操作" data-dropdown-state={menuState}>
            {onUpdateMeta ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuId(null);
                    void onUpdateMeta(item.id, { pinned: !item.pinned });
                  }}
                >
                  <Icon name="star" size={13} /> {item.pinned ? '取消置顶' : '置顶书架'}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuId(null);
                    void onUpdateMeta(item.id, { finished: !item.finished });
                  }}
                >
                  <Icon name="check" size={13} /> {item.finished ? '取消已读完' : '标为已读完'}
                </button>
                <button type="button" role="menuitem" onClick={() => startEdit(item)}>
                  <Icon name="pen" size={13} /> 修改书名 / 作者
                </button>
              </>
            ) : null}
            <button
              type="button"
              role="menuitem"
              className="danger"
              onClick={() => {
                setMenuId(null);
                onDelete(item);
              }}
            >
              <Icon name="trash" size={13} /> 删除
            </button>
          </div>
        )}
      </DropdownPresence>
    </div>
  );

  const shelfTitle = stealth ? '参考资料' : '摸鱼书架';
  const shelfSubtitle = stealth ? '本地存档' : '我的焚决';

  return (
    <main className="slack-library">
      {!ready ? (
        <p className="slack-loading" role="status">正在读取{shelfTitle}…</p>
      ) : !items.length ? (
        <div className="slack-empty slack-empty--hero">
          <div>
            <h2>{shelfTitle}还是空的</h2>
            <p>把 TXT / EPUB / 图片 / CBZ 拖到窗口任意位置，点「选择文件」导入，或者先去书源找一本。</p>
            <div className="slack-empty__actions">
              <Button variant="primary" onClick={onUpload}>选择文件</Button>
              <Button className="slack-empty__find" onClick={onFind}>
                {stealth ? '去检索' : '去找书'} <Icon name="right" size={14} />
              </Button>
            </div>
          </div>
          {!stealth && mascot.src ? <img src={mascot.src} alt="" /> : null}
          {!stealth && mascot.sprite ? <SkinMascot skin={mascot.sprite} size={120} /> : null}
        </div>
      ) : (
        <>
          {(showContinue && latest) || hasStats ? (
            <section className="slack-hero-row" aria-label="继续阅读与本周统计">
              {showContinue && latest ? (
                <button
                  type="button"
                  className="slack-continue__open"
                  onClick={() => onOpen(latest.id)}
                  title={`继续阅读《${latest.title}》`}
                >
                  <Cover item={latest} stealth={stealth} />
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
              ) : null}

              {hasStats ? (
                <div className="slack-stats slack-stats--compact" aria-label={stealth ? '本周阅读统计' : '摸鱼周报'}>
                  <div className="slack-stats__row">
                    <span>{stealth ? '本周阅读' : '本周阅读'} <strong>{formatSlackDuration(stats.seconds)}</strong></span>
                    {stats.gameSeconds > 0 ? (
                      <span>{stealth ? '实验交互' : '小游戏'} <strong>{formatSlackDuration(stats.gameSeconds)}</strong></span>
                    ) : null}
                  </div>
                  <div className="slack-stats__row">
                    <span>读完 <strong>{stats.chapters}</strong> 章{stats.pages > 0 ? <> · <strong>{stats.pages}</strong> 页</> : null}</span>
                    {stats.streak > 1 ? <span>连续 <strong>{stats.streak}</strong> 天</span> : null}
                  </div>
                </div>
              ) : null}
            </section>
          ) : null}

          <div className="slack-toolbar">
            <div className="slack-toolbar__heading">
              <h1 className="slack-toolbar__title">{shelfTitle}</h1>
              <span className="slack-toolbar__subtitle">{shelfSubtitle}</span>
            </div>
            <Segmented<SlackFilter>
              ariaLabel="资料类型"
              className="slack-filters"
              value={filter}
              onChange={onFilter}
              options={[
                { value: 'all', label: `全部 ${items.length}` },
                { value: 'novel', label: `${stealth ? '文档' : '小说'} ${novels}` },
                { value: 'comic', label: `${stealth ? '图集' : '漫画'} ${comics}` },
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
            <div className="slack-view-toggle" role="group" aria-label="书架视图">
              <IconButton
                size="sm"
                icon="grid"
                className={view === 'grid' ? 'active' : ''}
                onClick={() => changeView('grid')}
                title="网格视图"
                label="网格视图"
              />
              <IconButton
                size="sm"
                icon="list"
                className={view === 'list' ? 'active' : ''}
                onClick={() => changeView('list')}
                title="紧凑列表视图"
                label="紧凑列表视图"
              />
            </div>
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
              <Button size="sm" className="slack-countdown-toggle" onClick={onShowCountdown} title="显示倒计时">
                <Icon name="timer" size={14} /> 倒计时
              </Button>
            ) : null}
          </div>
        </>
      )}

      {ready && items.length ? (
        gridItems.length ? (
          view === 'list' ? (
            <div className="slack-list">
              {gridItems.map((item) => {
                const ratio = progressRatio(item);
                const size = formatSize(item.sizeBytes);
                return (
                  <article
                    className={`slack-list__row${item.pinned ? ' is-pinned' : ''}${menuId === item.id ? ' is-menu-open' : ''}`}
                    key={item.id}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      setMenuId(item.id);
                    }}
                  >
                    <button
                      type="button"
                      className="slack-list__open"
                      onClick={() => onOpen(item.id)}
                      title={`继续阅读《${item.title}》`}
                    >
                      <span className="slack-list__badge">
                        {item.kind === 'novel' ? (item.serial ? '连载' : stealth ? '文档' : '小说') : (stealth ? '图集' : '漫画')}
                      </span>
                      <strong className="slack-list__title">
                        {item.pinned ? <Icon name="star" size={12} className="slack-list__pin-icon" /> : null}
                        {item.title}
                      </strong>
                      <span className="slack-list__author">{item.author || '—'}</span>
                      <span className="slack-list__progress-wrap">
                        <span className="slack-list__progress-bar">
                          <span style={{ width: `${Math.round(ratio * 100)}%` }} />
                        </span>
                        <small>{progressLabel(item)}</small>
                      </span>
                      <span className="slack-list__meta">
                        {item.source ? <span className="slack-card__source">{item.source}</span> : null}
                        {relativeTime(item.openedAt)}
                        {size ? ` · ${size}` : ''}
                      </span>
                    </button>
                    {renderCardMenu(item)}
                  </article>
                );
              })}
            </div>
          ) : (
            <div className="slack-grid">
              {gridItems.map((item) => {
                const ratio = progressRatio(item);
                const size = formatSize(item.sizeBytes);
                return (
                  <article
                    className={`slack-card${item.pinned ? ' is-pinned' : ''}${menuId === item.id ? ' is-menu-open' : ''}`}
                    key={item.id}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      setMenuId(item.id);
                    }}
                  >
                    <button
                      type="button"
                      className="slack-card__open"
                      onClick={() => onOpen(item.id)}
                      title={`继续阅读《${item.title}》`}
                    >
                      <Cover item={item} stealth={stealth} />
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
                    {renderCardMenu(item)}
                  </article>
                );
              })}
            </div>
          )
        ) : showContinue && latest ? null : (
          <div className="slack-empty slack-empty--small">
            <h2>没有匹配的资料</h2>
            <p>换个关键词，或者切回「全部」。</p>
          </div>
        )
      ) : null}

      {editItem ? (
        <div
          className="slack-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="slack-edit-meta-title"
          onClick={() => setEditItem(null)}
        >
          <form
            className="slack-modal__card slack-edit-modal"
            onClick={(event) => event.stopPropagation()}
            onSubmit={(event) => void submitEdit(event)}
          >
            <h2 id="slack-edit-meta-title">修改书籍信息</h2>
            <label>
              书名
              <input
                type="text"
                value={editTitle}
                onChange={(event) => setEditTitle(event.target.value)}
                required
                autoFocus
              />
            </label>
            <label>
              作者
              <input
                type="text"
                value={editAuthor}
                onChange={(event) => setEditAuthor(event.target.value)}
                placeholder="可选"
              />
            </label>
            <div className="slack-modal__actions">
              <Button type="button" onClick={() => setEditItem(null)}>取消</Button>
              <Button type="submit" variant="primary" disabled={!editTitle.trim()}>保存</Button>
            </div>
          </form>
        </div>
      ) : null}
    </main>
  );
}
