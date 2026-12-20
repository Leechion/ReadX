import { useEffect, useMemo, useRef, useState } from 'react';
import { STORAGE_KEYS, readJSON, readString, writeJSON, writeString } from '../../lib/storage';
import { Icon } from '../ui/Icon';
import { Button, IconButton, SearchInput } from '../ui/Primitives';
import { Game2048 } from './Game2048';
import { CATEGORY_LABELS, GAME_CATALOG, type GameCategory, type GameEntry, type GameId } from './gameCatalog';
import { recordGaming } from './stats';
import '../../styles/screens/leisure-games.css';

const RECENT_GAMES_KEY = `${STORAGE_KEYS.slackGame}-recent`;

function iconUrl(id: string): string {
  return new URL(`game-icons/${id}.jpg`, document.baseURI).href;
}

function matchesCategory(game: GameEntry, category: 'all' | GameCategory): boolean {
  if (category === 'all') return true;
  if (category === 'puzzle' && game.id === 'split-the-work') return true;
  return game.category === category;
}

/** 读取各小游戏写入 localStorage 的最高分/战绩记录。 */
function readGameRecord(id: GameId): string | null {
  try {
    switch (id) {
      case '2048': {
        const data = JSON.parse(localStorage.getItem(STORAGE_KEYS.game2048) ?? 'null') as { best?: number } | null;
        return data?.best ? `最高 ${data.best}` : null;
      }
      case 'kitchen-rush': {
        const v = Number(localStorage.getItem('kitchen_best'));
        return v > 0 ? `最高 ${v} 分` : null;
      }
      case 'score-clash': {
        const rec = JSON.parse(localStorage.getItem('clash_record') ?? 'null') as { w?: [number, number] } | null;
        const total = (rec?.w?.[0] ?? 0) + (rec?.w?.[1] ?? 0);
        return total > 0 ? `战绩 ${rec?.w?.[0] ?? 0}:${rec?.w?.[1] ?? 0}` : null;
      }
      case 'split-the-work': {
        const v = Number(localStorage.getItem('split_best'));
        return v > 0 ? `最佳 ${v}s` : null;
      }
      case 'brick-smash': {
        const v = Number(localStorage.getItem('brick_best'));
        return v > 0 ? `最高 ${v}` : null;
      }
      case 'bullet-rain': {
        const v = Number(localStorage.getItem('rain_best'));
        return v > 0 ? `最高 ${v}` : null;
      }
      case 'full-row': {
        const v = Number(localStorage.getItem('fullrow_best'));
        return v > 0 ? `最高 ${v}` : null;
      }
      case 'gulp-cells': {
        const v = Number(localStorage.getItem('gulp_best'));
        return v > 0 ? `最大 ${Math.round(v)}` : null;
      }
      case 'endless-dash': {
        const v = Number(localStorage.getItem('dash_best'));
        return v > 0 ? `最远 ${v}m` : null;
      }
      case 'idle-empire': {
        const save = JSON.parse(localStorage.getItem('idle_save') ?? 'null') as { total?: number; coins?: number } | null;
        const val = Math.floor(save?.total ?? save?.coins ?? 0);
        return val > 0 ? `累计 ${val >= 10000 ? `${(val / 10000).toFixed(1)}万` : val}` : null;
      }
      case 'one-more-push': {
        const v = Number(localStorage.getItem('push_prog'));
        return v > 1 ? `已通 ${v - 1}/8 关` : null;
      }
      case 'tide-reap': {
        const meta = JSON.parse(localStorage.getItem('tide_meta') ?? 'null') as { best?: number; clears?: number } | null;
        if (meta?.clears) return `通关 ${meta.clears} 次`;
        return meta?.best ? `最高 ${meta.best}` : null;
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

function buildSrcDoc(game: GameEntry): string {
  const resolve = (file: string) => new URL(`games/${game.dir}/${file}`, document.baseURI).href;
  const cursorStyle = game.id === 'gulp-cells' ? 'cursor: crosshair;' : '';
  return `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${game.title}</title>
<style>
  html, body { margin: 0; height: 100%; background: ${game.background}; overflow: hidden; }
  body { font-variant-numeric: tabular-nums; }
  canvas { display: block; margin: 0 auto; ${cursorStyle} }
</style></head>
<body><canvas id="game"></canvas>
<script src="${resolve('config.js')}"></script>
<script src="${resolve('game.js')}"></script>
</body></html>`;
}

function applyIframeMute(win: Window, muted: boolean): void {
  try {
    win.document.querySelectorAll('audio, video').forEach((el) => {
      const media = el as HTMLMediaElement;
      media.muted = muted;
      if (muted && !media.paused) media.pause();
    });
    const w = win as unknown as {
      __readxAudioContexts?: Set<AudioContext>;
      __readxAudioPatched?: boolean;
      __readxAudioMuted?: boolean;
      AudioContext?: typeof AudioContext;
      webkitAudioContext?: typeof AudioContext;
    };
    if (!w.__readxAudioPatched) {
      w.__readxAudioPatched = true;
      const set = new Set<AudioContext>();
      w.__readxAudioContexts = set;
      const Ctor = w.AudioContext ?? w.webkitAudioContext;
      if (Ctor) {
        const Wrapped = function (this: AudioContext, options?: AudioContextOptions) {
          const ctx = new Ctor(options);
          set.add(ctx);
          if (w.__readxAudioMuted) void ctx.suspend().catch(() => {});
          return ctx;
        } as unknown as typeof AudioContext;
        Wrapped.prototype = Ctor.prototype;
        if (w.AudioContext) w.AudioContext = Wrapped;
        if (w.webkitAudioContext) w.webkitAudioContext = Wrapped;
      }
    }
    w.__readxAudioMuted = muted;
    w.__readxAudioContexts?.forEach((ctx) => {
      if (muted && ctx.state === 'running') void ctx.suspend().catch(() => {});
      else if (!muted && ctx.state === 'suspended') void ctx.resume().catch(() => {});
    });
  } catch {
    /* ignore same-origin edge states */
  }
}

function sendPauseKey(win: Window | null | undefined): void {
  if (!win) return;
  try {
    win.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', code: 'KeyP', bubbles: true }));
  } catch {
    /* ignore */
  }
}

function GameFrame({
  game,
  reloadKey,
  muted,
  paused,
  active,
  onEscape,
}: {
  game: GameEntry;
  reloadKey: number;
  muted: boolean;
  paused: boolean;
  active: boolean;
  onEscape: () => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const escape = useRef(onEscape);
  escape.current = onEscape;
  const effectiveMuted = muted || paused || !active;
  const mutedRef = useRef(effectiveMuted);
  mutedRef.current = effectiveMuted;
  const activeRef = useRef(active);
  activeRef.current = active;
  const prevPaused = useRef(paused);
  const prevActive = useRef(active);

  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const attach = () => {
      const contentWindow = element.contentWindow;
      if (!contentWindow) return;
      applyIframeMute(contentWindow, mutedRef.current);
      // iframe 里的按键不会冒泡到应用窗口：Esc 与 Boss 键（Ctrl+Shift+M）需要转发。
      contentWindow.addEventListener('keydown', (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          escape.current();
        } else if (event.ctrlKey && event.shiftKey && (event.key === 'M' || event.key === 'm')) {
          window.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: event.key,
              code: event.code,
              ctrlKey: true,
              shiftKey: true,
              bubbles: true,
            }),
          );
        }
      });
      if (activeRef.current) contentWindow.focus();
      contentWindow.dispatchEvent(new Event('resize'));
      setTimeout(() => {
        try {
          contentWindow.dispatchEvent(new Event('resize'));
        } catch {
          /* ignore */
        }
      }, 50);
    };
    element.addEventListener('load', attach);
    return () => element.removeEventListener('load', attach);
  }, [game, reloadKey]);

  useEffect(() => {
    const win = frame.current?.contentWindow;
    if (!win) return;
    applyIframeMute(win, effectiveMuted);
    if (prevPaused.current !== paused) {
      sendPauseKey(win);
      prevPaused.current = paused;
    }
    // Boss 键切离时主动暂停游戏逻辑
    if (prevActive.current && !active && !paused) {
      sendPauseKey(win);
    }
    prevActive.current = active;
    if (active && !paused) {
      win.focus();
      win.dispatchEvent(new Event('resize'));
    }
  }, [effectiveMuted, active, paused]);

  return (
    <div className="slack-game-frame-wrap">
      <iframe
        key={`${game.id}-${reloadKey}`}
        ref={frame}
        className="slack-game-frame"
        style={{ background: game.background }}
        title={game.title}
        srcDoc={buildSrcDoc(game)}
        allow="autoplay"
      />
      {paused ? (
        <div className="slack-game-paused" role="status">
          <strong>已暂停</strong>
        </div>
      ) : null}
    </div>
  );
}

export function GameHub({
  active = true,
  stealth = false,
  theater = false,
  onTheaterChange,
  onStatsChange,
  onEscape,
}: {
  active?: boolean;
  stealth?: boolean;
  theater?: boolean;
  onTheaterChange?: (value: boolean) => void;
  onStatsChange?: () => void;
  onEscape: () => void;
}) {
  const [playingId, setPlayingId] = useState<GameId | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [muted, setMuted] = useState(false);
  const [paused, setPaused] = useState(false);
  const [category, setCategory] = useState<'all' | GameCategory>('all');
  const [query, setQuery] = useState('');
  const [detailGame, setDetailGame] = useState<GameEntry | null>(null);
  const [featuredIndex, setFeaturedIndex] = useState(0);
  const [favorites, setFavorites] = useState<string[]>(() => {
    const saved = readJSON<string[]>(STORAGE_KEYS.slackGameFavorites, []);
    return Array.isArray(saved) ? saved.filter((id) => GAME_CATALOG.some((g) => g.id === id)) : [];
  });
  const [recentIds, setRecentIds] = useState<string[]>(() => {
    const saved = readJSON<string[]>(RECENT_GAMES_KEY, []);
    if (Array.isArray(saved) && saved.length) {
      return saved.filter((id) => GAME_CATALOG.some((g) => g.id === id));
    }
    const last = readString(STORAGE_KEYS.slackGame, '');
    return GAME_CATALOG.some((g) => g.id === last) ? [last] : [];
  });

  const activeGame = useMemo(
    () => (playingId ? GAME_CATALOG.find((g) => g.id === playingId) ?? null : null),
    [playingId],
  );

  // 游玩中每 30 秒记录时长到周报统计（Boss 键切离、暂停或隐藏时停计）
  useEffect(() => {
    if (!active || !activeGame || paused) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        recordGaming(30);
        onStatsChange?.();
      }
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [active, activeGame, paused, onStatsChange]);

  // 退出游玩时自动退出影院模式与暂停态
  useEffect(() => {
    if (!activeGame) {
      setPaused(false);
      if (theater) onTheaterChange?.(false);
    }
  }, [activeGame, theater, onTheaterChange]);

  // 分层 Esc：详情弹窗 -> 关闭弹窗；影院模式 -> 退出影院；游玩中 -> 返回商店；商店主页 -> 交由 SlackWorkspace 返回书架。
  useEffect(() => {
    if (!active || (!detailGame && !activeGame)) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (detailGame) {
        setDetailGame(null);
      } else if (theater) {
        onTheaterChange?.(false);
      } else if (activeGame) {
        setPlayingId(null);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [active, detailGame, activeGame, theater, onTheaterChange]);

  const toggleFavorite = (id: GameId) => {
    setFavorites((prev) => {
      const next = prev.includes(id) ? prev.filter((item) => item !== id) : [id, ...prev];
      writeJSON(STORAGE_KEYS.slackGameFavorites, next);
      return next;
    });
  };

  const launchGame = (id: GameId) => {
    setDetailGame(null);
    setPaused(false);
    setPlayingId(id);
    setReloadKey((k) => k + 1);
    writeString(STORAGE_KEYS.slackGame, id);
    setRecentIds((prev) => {
      const next = [id, ...prev.filter((item) => item !== id)].slice(0, 5);
      writeJSON(RECENT_GAMES_KEY, next);
      return next;
    });
  };

  const featuredGames = useMemo(() => GAME_CATALOG.filter((g) => g.featured), []);
  const spotlight = featuredGames[featuredIndex % Math.max(featuredGames.length, 1)] ?? GAME_CATALOG[0];

  const recentGames = useMemo(
    () => recentIds.map((id) => GAME_CATALOG.find((g) => g.id === id)).filter((g): g is GameEntry => Boolean(g)),
    [recentIds],
  );

  // 读取各游戏本地最高分（每次回到商店页重算）
  const records = useMemo(() => {
    const map: Record<string, string | null> = {};
    for (const game of GAME_CATALOG) map[game.id] = readGameRecord(game.id);
    return map;
  }, [playingId]);

  const filteredGames = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = GAME_CATALOG.filter((game) => {
      if (!matchesCategory(game, category)) return false;
      if (!q) return true;
      return (
        game.title.toLowerCase().includes(q) ||
        game.subtitle.toLowerCase().includes(q) ||
        game.description.toLowerCase().includes(q) ||
        game.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
    // 收藏置顶
    return [...list].sort((a, b) => {
      const fa = favorites.includes(a.id) ? 1 : 0;
      const fb = favorites.includes(b.id) ? 1 : 0;
      return fb - fa;
    });
  }, [category, query, favorites]);

  const storeTitle = stealth ? '工具实验场' : '摸鱼游戏商店';
  const backShelfLabel = stealth ? '返回参考资料' : '返回摸鱼书架';

  if (activeGame) {
    return (
      <div className={`slack-gamehub${theater ? ' slack-gamehub--theater' : ''}`}>
        <div className="slack-gamehub__bar">
          <div className="slack-gamehub__playing">
            <Button
              size="sm"
              className="slack-topbar__back"
              onClick={() => setPlayingId(null)}
            >
              <Icon name="left" size={14} /> {stealth ? '实验场' : '游戏商店'}
            </Button>
            <img
              className="slack-store__icon slack-store__icon--xs"
              src={iconUrl(activeGame.id)}
              alt=""
            />
            <strong>{activeGame.title}</strong>
            <span className="slack-store__pill">{activeGame.players}</span>
          </div>
          <div className="slack-gamehub__meta">
            <small>{activeGame.hint}</small>
            {activeGame.dir ? (
              <>
                <Button
                  size="sm"
                  className={paused ? 'active' : ''}
                  aria-pressed={paused}
                  onClick={() => setPaused((value) => !value)}
                  title={paused ? '继续游戏' : '暂停游戏'}
                >
                  <Icon name={paused ? 'play' : 'pause'} size={14} /> {paused ? '继续' : '暂停'}
                </Button>
                <Button
                  size="sm"
                  className={muted ? 'active' : ''}
                  aria-pressed={muted}
                  onClick={() => setMuted((value) => !value)}
                  title={muted ? '恢复声音' : '全局静音'}
                >
                  <Icon name={muted ? 'volumeOff' : 'volumeOn'} size={14} /> {muted ? '已静音' : '静音'}
                </Button>
                <Button
                  size="sm"
                  className="slack-topbar__back"
                  onClick={() => {
                    setPaused(false);
                    setReloadKey((k) => k + 1);
                  }}
                  title="重新载入当前游戏"
                >
                  <Icon name="reset" size={14} /> 重载
                </Button>
              </>
            ) : null}
            {onTheaterChange ? (
              <Button
                size="sm"
                className={theater ? 'active' : ''}
                aria-pressed={theater}
                onClick={() => onTheaterChange(!theater)}
                title={theater ? '退出影院全屏' : '影院全屏（隐藏外层顶栏）'}
              >
                <Icon name={theater ? 'minimize' : 'expand'} size={14} /> {theater ? '退出全屏' : '全屏'}
              </Button>
            ) : null}
          </div>
        </div>
        {activeGame.dir ? (
          <GameFrame
            game={activeGame}
            reloadKey={reloadKey}
            muted={muted}
            paused={paused}
            active={active}
            onEscape={() => setPlayingId(null)}
          />
        ) : (
          <Game2048 active={active} />
        )}
      </div>
    );
  }

  return (
    <div className="slack-store">
      <div className="slack-store__inner">
        <header className="slack-store__header">
          <div>
            <h1>{storeTitle}</h1>
          </div>
          <div className="slack-store__controls">
            <div className="slack-filters" role="tablist" aria-label="游戏分类">
              {CATEGORY_LABELS.map((item) => {
                const count = GAME_CATALOG.filter((g) => matchesCategory(g, item.id)).length;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={category === item.id}
                    className={category === item.id ? 'active' : ''}
                    onClick={() => setCategory(item.id)}
                  >
                    {item.label} ({count})
                  </button>
                );
              })}
            </div>
            <SearchInput
              className="slack-search"
              value={query}
              onChange={setQuery}
              placeholder="搜索游戏、玩法或标签…"
              aria-label="搜索小游戏"
            />
          </div>
        </header>

        {recentGames.length > 0 && !query.trim() && category === 'all' ? (
          <section className="slack-store__recent" aria-label="最近常玩">
            <span className="slack-store__label">最近在玩</span>
            <div className="slack-store__recent-list">
              {recentGames.map((game) => (
                <button
                  key={game.id}
                  type="button"
                  className="slack-store__recent-chip"
                  onClick={() => launchGame(game.id)}
                >
                  <img
                    className="slack-store__icon slack-store__icon--sm"
                    src={iconUrl(game.id)}
                    alt=""
                  />
                  <span>{game.title}</span>
                  <small>继续</small>
                </button>
              ))}
            </div>
          </section>
        ) : null}

        {spotlight && !query.trim() && category === 'all' ? (
          <section className="slack-store__hero" aria-label="精选推荐">
            <div className="slack-store__hero-main">
              <img
                className="slack-store__icon slack-store__icon--xl"
                src={iconUrl(spotlight.id)}
                alt={`${spotlight.title} 图标`}
              />
              <div className="slack-store__hero-info">
                <div className="slack-store__hero-badges">
                  <span className="slack-store__badge slack-store__badge--accent">精选推荐</span>
                  <span className="slack-store__pill">{spotlight.players}</span>
                  {spotlight.tags.map((tag) => (
                    <span key={tag} className="slack-store__pill">{tag}</span>
                  ))}
                </div>
                <h2>{spotlight.title}</h2>
                <p>{spotlight.description}</p>
                <div className="slack-store__hero-actions">
                  <Button variant="primary" onClick={() => launchGame(spotlight.id)}>
                    立即开玩
                  </Button>
                  <Button className="slack-store__secondary" onClick={() => setDetailGame(spotlight)}>
                    查看玩法说明
                  </Button>
                </div>
              </div>
            </div>
            <div className="slack-store__hero-switcher" aria-label="切换推荐游戏">
              {featuredGames.map((item, idx) => (
                <button
                  key={item.id}
                  type="button"
                  className={item.id === spotlight.id ? 'active' : ''}
                  onClick={() => setFeaturedIndex(idx)}
                  title={item.title}
                >
                  <img
                    className="slack-store__icon slack-store__icon--sm"
                    src={iconUrl(item.id)}
                    alt=""
                  />
                  <span>{item.title}</span>
                </button>
              ))}
            </div>
          </section>
        ) : null}

        <section aria-label="全部游戏列表">
          <div className="slack-store__section-head">
            <h3>
              {query.trim()
                ? `搜索结果 (${filteredGames.length})`
                : category === 'all'
                  ? (stealth ? '全部模块' : '全部游戏')
                  : `${CATEGORY_LABELS.find((c) => c.id === category)?.label ?? ''} (${filteredGames.length})`}
            </h3>
            {favorites.length > 0 ? <small>已收藏 {favorites.length} 款（置顶展示）</small> : null}
          </div>

          {filteredGames.length === 0 ? (
            <div className="slack-empty slack-empty--small">
              <div>
                <h2>没有找到匹配的小游戏</h2>
                <p>试试清空搜索词或切换到「全部」分类。</p>
                <Button
                  variant="primary"
                  onClick={() => {
                    setQuery('');
                    setCategory('all');
                  }}
                >
                  显示全部游戏
                </Button>
              </div>
            </div>
          ) : (
            <div className="slack-store__grid">
              {filteredGames.map((game) => {
                const isFav = favorites.includes(game.id);
                const record = records[game.id];
                return (
                  <article
                    key={game.id}
                    className={`slack-store__card${isFav ? ' is-fav' : ''}`}
                    role="button"
                    tabIndex={0}
                    aria-label={`查看《${game.title}》详情或开始游戏`}
                    onClick={() => setDetailGame(game)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        setDetailGame(game);
                      }
                    }}
                  >
                    <img
                      className="slack-store__icon slack-store__icon--lg"
                      src={iconUrl(game.id)}
                      alt={`${game.title} 图标`}
                      loading="lazy"
                    />
                    <div className="slack-store__card-body">
                      <div className="slack-store__card-title">
                        <strong>{game.title}</strong>
                        {game.isCoop ? <span className="slack-store__badge">双人</span> : null}
                      </div>
                      <p>{game.subtitle}</p>
                      <div className="slack-store__card-tags">
                        <span className="slack-store__pill">{game.players}</span>
                        {record ? (
                          <span className="slack-store__pill slack-store__pill--record">{record}</span>
                        ) : (
                          game.tags.slice(0, 1).map((tag) => (
                            <span key={tag} className="slack-store__pill">{tag}</span>
                          ))
                        )}
                      </div>
                    </div>
                    <div className="slack-store__card-actions">
                      <IconButton
                        size="sm"
                        icon="star"
                        className={`slack-store__fav${isFav ? ' active' : ''}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          toggleFavorite(game.id);
                        }}
                        title={isFav ? '取消收藏' : '收藏置顶'}
                        label={isFav ? `取消收藏《${game.title}》` : `收藏《${game.title}》`}
                      />
                      <button
                        type="button"
                        className="slack-store__get"
                        onClick={(event) => {
                          event.stopPropagation();
                          launchGame(game.id);
                        }}
                      >
                        打开
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        <footer className="slack-store__footer">
          <Button size="sm" className="slack-topbar__back" onClick={onEscape}>
            <Icon name="left" size={14} /> {backShelfLabel}
          </Button>
        </footer>
      </div>

      {detailGame ? (
        <div
          className="slack-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="slack-game-detail-title"
          onClick={() => setDetailGame(null)}
        >
          <div
            className="slack-modal__card slack-store__detail"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="slack-store__detail-head">
              <img
                className="slack-store__icon slack-store__icon--xl"
                src={iconUrl(detailGame.id)}
                alt={`${detailGame.title} 图标`}
              />
              <div className="slack-store__detail-meta">
                <div className="slack-store__hero-badges">
                  {detailGame.featured ? (
                    <span className="slack-store__badge slack-store__badge--accent">精选</span>
                  ) : null}
                  <span className="slack-store__pill">{detailGame.players}</span>
                  {records[detailGame.id] ? (
                    <span className="slack-store__pill slack-store__pill--record">{records[detailGame.id]}</span>
                  ) : null}
                  {detailGame.tags.map((tag) => (
                    <span key={tag} className="slack-store__pill">{tag}</span>
                  ))}
                </div>
                <h2 id="slack-game-detail-title">{detailGame.title}</h2>
                <p>{detailGame.subtitle}</p>
              </div>
            </div>

            <div className="slack-store__detail-section">
              <h3>玩法介绍</h3>
              <p>{detailGame.description}</p>
            </div>

            <div className="slack-store__detail-section">
              <h3>操作说明</h3>
              <ul>
                {detailGame.controls.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>

            <div className="slack-modal__actions">
              <Button onClick={() => setDetailGame(null)}>关闭</Button>
              <Button variant="primary" onClick={() => launchGame(detailGame.id)}>
                立即开始
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
