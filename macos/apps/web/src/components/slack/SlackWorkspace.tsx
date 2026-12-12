import { useEffect, useMemo, useRef, useState } from 'react';
import type { SkinChoice, ThemeChoice } from '../../hooks/useTheme';
import { useSlackLibrary } from '../../hooks/useSlackLibrary';
import { readString, writeString, STORAGE_KEYS } from '../../lib/storage';
import { Icon } from '../ui/Icon';
import { Button, IconButton, Select } from '../ui/Primitives';
import { BookFinder } from './BookFinder';
import { CountdownWidget } from './CountdownWidget';
import { GAME_TABS } from './gameCatalog';
import { GameHub } from './GameHub';
import { SlackLibrary, type SlackFilter } from './SlackLibrary';
import { SlackReader } from './SlackReader';
import { recordReading, weekStats, type SlackStatsWeek } from './stats';
import type { SlackItem } from './types';
import type { LauncherOpenRequest } from '@cbct/shared';
import '../../styles/screens/leisure-workspace.css';

export function SlackWorkspace({
  active = true,
  onExit,
  theme,
  onThemeChange,
  skin,
  onSkinChange,
  launchRequest,
}: {
  active?: boolean;
  onExit: () => void;
  theme: ThemeChoice;
  onThemeChange: (theme: ThemeChoice) => void;
  skin: SkinChoice;
  onSkinChange: (skin: SkinChoice) => void;
  launchRequest?: LauncherOpenRequest | null;
}) {
  const {
    items,
    ready,
    error,
    jobs,
    addFiles,
    importDownloadedBook,
    importWebNovel,
    loadWebChapter,
    refreshWebToc,
    remove,
    saveProgress,
    open,
    dismissJobs,
    setError,
  } = useSlackLibrary();
  const [openId, setOpenId] = useState<string | null>(null);
  const [section, setSection] = useState<'shelf' | 'find' | 'game'>('shelf');
  const [countdownHidden, setCountdownHidden] = useState(() => readString(STORAGE_KEYS.slackCountdownOff, '') === '1');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<SlackFilter>('all');
  const [confirmItem, setConfirmItem] = useState<SlackItem | null>(null);
  const [dragging, setDragging] = useState(false);
  const uploadInput = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const handledLaunch = useRef<number | null>(null);

  useEffect(() => {
    if (!launchRequest || !ready || handledLaunch.current === launchRequest.nonce) return;
    handledLaunch.current = launchRequest.nonce;
    if (launchRequest.id === 'section:game' || launchRequest.id === 'section:find') {
      setOpenId(null);
      setSection(launchRequest.id === 'section:game' ? 'game' : 'find');
    } else if (launchRequest.id && items.some((item) => item.id === launchRequest.id)) {
      setSection('shelf');
      setOpenId(launchRequest.id);
      void open(launchRequest.id);
    } else {
      setOpenId(null);
      setSection('shelf');
    }
  }, [launchRequest, ready, items, open]);

  const current = useMemo(() => items.find((item) => item.id === openId) ?? null, [items, openId]);

  // 摸鱼周报：回到书架时重算（current 变化必然触发），阅读中每 30 秒记一次时长；切回科研模式时暂停计时。
  const stats: SlackStatsWeek = useMemo(() => weekStats(), [current, section, items.length]);
  useEffect(() => {
    if (!active || !current) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) recordReading(30);
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [active, current]);

  const hideCountdown = () => {
    writeString(STORAGE_KEYS.slackCountdownOff, '1');
    setCountdownHidden(true);
  };
  const showCountdown = () => {
    writeString(STORAGE_KEYS.slackCountdownOff, '');
    setCountdownHidden(false);
  };

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (event.defaultPrevented) return;
      if (confirmItem) {
        event.preventDefault();
        setConfirmItem(null);
        return;
      }
      // 统一分层 Esc：先关正在读的书 -> 找书/游戏子页回书架 -> 书架主页才退出摸鱼模式。
      if (current) {
        event.preventDefault();
        setOpenId(null);
        return;
      }
      if (section === 'game' || section === 'find') {
        event.preventDefault();
        setSection('shelf');
        return;
      }
      event.preventDefault();
      onExit();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, confirmItem, current, onExit, section]);

  const handleOpen = (id: string) => {
    setOpenId(id);
    void open(id);
  };

  const handleDelete = async (item: SlackItem) => {
    if (openId === item.id) setOpenId(null);
    await remove(item.id);
  };

  return (
    <div
      className="slack-workspace"
      onDragEnter={(event) => {
        if (!active || !event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        dragDepth.current += 1;
        setDragging(true);
      }}
      onDragOver={(event) => {
        if (!active || !event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={() => {
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (!dragDepth.current) setDragging(false);
      }}
      onDrop={(event) => {
        if (!active) return;
        event.preventDefault();
        dragDepth.current = 0;
        setDragging(false);
        const files = Array.from(event.dataTransfer.files);
        if (files.length) void addFiles(files);
      }}
    >
      <input
        ref={uploadInput}
        type="file"
        multiple
        hidden
        accept=".txt,.md,.markdown,.epub,.zip,.cbz,image/*"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = '';
          if (files.length) void addFiles(files);
        }}
      />

      <header className="slack-topbar">
        <button
          type="button"
          className="slack-brand"
          onClick={() => {
            setOpenId(null);
            setSection('shelf');
          }}
          title="回到摸鱼书架"
        >
          <span className="slack-brand__mark" aria-hidden="true">
            <Icon name="fish" size={20} />
          </span>
          <span>
            <strong>ReadX</strong>
          </span>
        </button>

        <div className="slack-topbar__title">
          {current ? (
            <>
              <Button size="sm" className="slack-topbar__back" onClick={() => setOpenId(null)}>
                <Icon name="left" size={14} /> 摸鱼书架
              </Button>
              <span className="slack-topbar__divider" aria-hidden="true" />
              <strong>{current.title}</strong>
              <small>{current.kind === 'comic' ? '漫画' : '小说'}</small>
            </>
          ) : (
            <>
              <nav className="slack-section-nav" aria-label="摸鱼界面导航">
                <button type="button" className={section === 'shelf' ? 'active' : ''} aria-current={section === 'shelf' ? 'page' : undefined} onClick={() => setSection('shelf')}>摸鱼书架</button>
                <button type="button" className={section === 'find' ? 'active' : ''} aria-current={section === 'find' ? 'page' : undefined} onClick={() => setSection('find')}>找书</button>
                <button type="button" className={section === 'game' ? 'active' : ''} aria-current={section === 'game' ? 'page' : undefined} onClick={() => setSection('game')}>小游戏</button>
              </nav>
              <small>{section === 'find' ? '多书源 · 直接导入本地' : section === 'game' ? `${GAME_TABS.length} 款桌面小游戏` : '离线书架'}</small>
            </>
          )}
        </div>

        <div className="slack-topbar__actions">
          {current ? null : (
            <>
              <Select
                className="slack-theme"
                aria-label="界面主题"
                value={theme}
                onChange={(event) => onThemeChange(event.target.value as ThemeChoice)}
              >
                <option value="light">浅色</option>
                <option value="dark">深色</option>
                <option value="paper">纸张</option>
                <option value="system">跟随系统</option>
              </Select>
              <Select
                className="slack-theme"
                aria-label="角色皮肤"
                value={skin}
                onChange={(event) => onSkinChange(event.target.value as SkinChoice)}
              >
                <option value="none">默认皮肤</option>
                <option value="naiwa">像素奶娃</option>
                <option value="ggbond">猪猪侠</option>
              </Select>
            </>
          )}
          <Button size="sm" className="slack-boss" onClick={onExit} title="立即返回科研工作台（Ctrl+Shift+M / Esc）">
            <Icon name="left" size={14} /> 返回工作区
          </Button>
        </div>
      </header>

      <div className="slack-main">
        {current ? (
          <SlackReader
            key={current.id}
            active={active}
            item={current}
            onProgress={(progress) => void saveProgress(current.id, progress)}
            onLoadChapter={(chapter) => loadWebChapter(current.id, chapter)}
            onRefreshToc={() => refreshWebToc(current.id)}
          />
        ) : section === 'find' ? (
          <BookFinder
            items={items}
            onOpen={handleOpen}
            onUpload={() => uploadInput.current?.click()}
            onImport={async (file, metadata) => {
              const item = await importDownloadedBook(file, metadata);
              setSection('shelf');
              setOpenId(item.id);
              void open(item.id);
            }}
            onImportWebNovel={async (source, book) => {
              const item = await importWebNovel(source, book);
              setSection('shelf');
              setOpenId(item.id);
              void open(item.id);
            }}
          />
        ) : section === 'game' ? (
          <GameHub active={active} onEscape={() => setSection('shelf')} />
        ) : (
          <SlackLibrary
            items={items}
            ready={ready}
            query={query}
            onQuery={setQuery}
            filter={filter}
            onFilter={setFilter}
            onOpen={handleOpen}
            onDelete={setConfirmItem}
            onUpload={() => uploadInput.current?.click()}
            onFind={() => setSection('find')}
            stats={stats}
            countdownHidden={countdownHidden}
            onShowCountdown={showCountdown}
          />
        )}
      </div>

      {countdownHidden ? null : <CountdownWidget onClose={hideCountdown} />}

      {dragging ? (
        <div className="slack-drop" aria-hidden="true">
          <div>
            <Icon name="plus" size={34} />
            <strong>松手就加入摸鱼书架</strong>
            <small>TXT / EPUB / 图片 / ZIP / CBZ</small>
          </div>
        </div>
      ) : null}

      {error ? (
        <div className="slack-error-banner" role="alert">
          <span>{error}</span>
          <IconButton size="sm" icon="x" label="关闭提示" onClick={() => setError('')} />
        </div>
      ) : null}

      {jobs.length ? (
        <div className="slack-jobs" role="status" aria-live="polite">
          <header>
            <strong>导入队列</strong>
            <Button size="sm" variant="ghost" onClick={dismissJobs}>收起</Button>
          </header>
          <ul>
            {jobs.map((job) => (
              <li key={job.id} data-status={job.status}>
                <span className="slack-jobs__dot" aria-hidden="true" />
                <div>
                  <strong>{job.name}</strong>
                  <small>{job.message}</small>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {confirmItem ? (
        <div
          className="slack-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="slack-delete-title"
          onClick={() => setConfirmItem(null)}
        >
          <div className="slack-modal__card" onClick={(event) => event.stopPropagation()}>
            <h2 id="slack-delete-title">删除《{confirmItem.title}》？</h2>
            <p>只会从本机浏览器里删除，服务端和原文件都不受影响。此操作无法撤销。</p>
            <div className="slack-modal__actions">
              <Button onClick={() => setConfirmItem(null)}>取消</Button>
              <Button
                variant="danger"
                onClick={() => {
                  const target = confirmItem;
                  setConfirmItem(null);
                  void handleDelete(target);
                }}
              >
                删除
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
