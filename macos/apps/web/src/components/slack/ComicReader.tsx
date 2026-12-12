import { useCallback, useEffect, useRef, useState } from 'react';
import { STORAGE_KEYS } from '../../lib/storage';
import { Button, IconButton } from '../ui/Primitives';
import { getAssets } from './db';
import { recordPages } from './stats';
import type { SlackAsset, SlackItem, SlackProgress } from './types';

type Fit = 'page' | 'width' | 'strip';
type ComicPrefs = { fit: Fit; rtl: boolean; double: boolean };

const PREFS_KEY = STORAGE_KEYS.comicPrefs;
const STRIP_WINDOW = 4;

function readPrefs(): ComicPrefs {
  const fallback: ComicPrefs = { fit: 'page', rtl: false, double: false };
  try {
    const parsed = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<ComicPrefs>;
    return {
      fit: parsed.fit === 'width' || parsed.fit === 'strip' ? parsed.fit : 'page',
      rtl: typeof parsed.rtl === 'boolean' ? parsed.rtl : fallback.rtl,
      double: typeof parsed.double === 'boolean' ? parsed.double : fallback.double,
    };
  } catch {
    return fallback;
  }
}

export function ComicReader({
  active = true,
  item,
  onProgress,
}: {
  active?: boolean;
  item: SlackItem;
  onProgress: (progress: SlackProgress) => void;
}) {
  const [pages, setPages] = useState<SlackAsset[] | null>(null);
  const [error, setError] = useState('');
  const [index, setIndex] = useState(() => Math.max(0, item.progress.page));
  const [prefs, setPrefs] = useState<ComicPrefs>(readPrefs);
  const { fit, rtl, double } = prefs;
  const updatePrefs = (patch: Partial<ComicPrefs>) => setPrefs((current) => ({ ...current, ...patch }));
  const [zoom, setZoom] = useState(100);
  const [, setLoaded] = useState(0);
  const [barShown, setBarShown] = useState(true);
  const barHover = useRef(false);
  const hideTimer = useRef<number | undefined>(undefined);
  const wheelTime = useRef(0);
  const stageRef = useRef<HTMLDivElement>(null);
  const [pipToken, setPipToken] = useState(0);
  const urls = useRef<Map<number, string>>(new Map());
  const progressRef = useRef(onProgress);
  progressRef.current = onProgress;

  useEffect(() => {
    let cancelled = false;
    void getAssets(item.id)
      .then((list) => {
        if (!cancelled) setPages(list);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [item.id]);

  useEffect(() => {
    if (!pages?.length) return;
    setIndex((current) => Math.min(current, pages.length - 1));
  }, [pages]);

  // 只保留当前页前后窗口的 blob URL；滚远或翻页自动回收，防止长话条漫占用过多内存。
  useEffect(() => {
    if (!pages?.length) return;
    const cache = urls.current;
    for (const [order, url] of cache) {
      if (Math.abs(order - index) > STRIP_WINDOW + 1) {
        URL.revokeObjectURL(url);
        cache.delete(order);
      }
    }
    for (let order = index - STRIP_WINDOW; order <= index + STRIP_WINDOW; order += 1) {
      if (order < 0 || order >= pages.length || cache.has(order)) continue;
      const asset = pages[order];
      if (!asset) continue;
      cache.set(order, URL.createObjectURL(asset.blob));
    }
    setLoaded((value) => value + 1);
  }, [index, pages]);

  useEffect(
    () => () => {
      for (const url of urls.current.values()) URL.revokeObjectURL(url);
      urls.current.clear();
    },
    [],
  );

  useEffect(() => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {
      /* 隐私模式下写不了 localStorage：本次会话仍然生效。 */
    }
  }, [prefs]);

  // 摸鱼周报：正向翻了几页就记几页，回翻不重复计。
  const statPage = useRef(index);
  useEffect(() => {
    const delta = index - statPage.current;
    statPage.current = index;
    if (delta > 0) recordPages(delta);
  }, [index]);

  const cancelHide = useCallback(() => window.clearTimeout(hideTimer.current), []);
  const hideBarSoon = useCallback((delay = 1600) => {
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => setBarShown(false), delay);
  }, []);
  const showBar = useCallback(() => {
    window.clearTimeout(hideTimer.current);
    setBarShown(true);
  }, []);
  useEffect(() => () => window.clearTimeout(hideTimer.current), []);
  useEffect(() => {
    hideBarSoon(2400);
  }, [hideBarSoon]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      progressRef.current({ chapter: 0, page: index, scroll: 0 });
    }, 220);
    return () => window.clearTimeout(timer);
  }, [index]);

  useEffect(() => {
    setPipToken((value) => value + 1);
  }, [index]);

  const count = pages?.length ?? item.pageCount;
  const spreadView = double && fit === 'page' && count > 1;
  const stride = spreadView ? 2 : 1;
  const lastPageStart = Math.floor(Math.max(count - 1, 0) / stride) * stride;

  useEffect(() => {
    setIndex((current) => Math.min(Math.floor(current / stride) * stride, lastPageStart));
  }, [stride, lastPageStart]);

  const jumpToPage = useCallback((target: number) => {
    const clamped = Math.min(Math.max(Math.floor(target / stride) * stride, 0), lastPageStart);
    setIndex(clamped);
    if (fit === 'strip') {
      const node = stageRef.current?.querySelector<HTMLElement>(`[data-comic-page="${clamped}"]`);
      node?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
    if (!barHover.current) hideBarSoon();
  }, [fit, hideBarSoon, lastPageStart, stride]);

  const step = useCallback(
    (direction: 'next' | 'prev') => {
      const next = index + (direction === 'next' ? stride : -stride);
      jumpToPage(next);
    },
    [index, jumpToPage, stride],
  );

  // 条漫连续滚动模式：进入视口中央的页自动同步页码并推动预览窗口
  useEffect(() => {
    if (fit !== 'strip' || !pages?.length) return;
    const root = stageRef.current;
    if (!root || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        let bestOrder = -1;
        let bestRatio = 0;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const order = Number((entry.target as HTMLElement).dataset.comicPage);
          if (Number.isFinite(order) && entry.intersectionRatio >= bestRatio) {
            bestRatio = entry.intersectionRatio;
            bestOrder = order;
          }
        }
        if (bestOrder >= 0) {
          setIndex(bestOrder);
        }
      },
      { root, threshold: [0.15, 0.45, 0.75] },
    );
    const items = root.querySelectorAll<HTMLElement>('[data-comic-page]');
    items.forEach((node) => observer.observe(node));
    return () => observer.disconnect();
  }, [fit, pages]);

  // 切换到条漫模式时滚动定位到当前页
  useEffect(() => {
    if (fit !== 'strip' || !pages?.length) return;
    const frame = window.requestAnimationFrame(() => {
      const node = stageRef.current?.querySelector<HTMLElement>(`[data-comic-page="${index}"]`);
      node?.scrollIntoView({ block: 'start' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [fit, pages?.length]);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        step(rtl ? 'prev' : 'next');
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        step(rtl ? 'next' : 'prev');
      } else if (event.key === ' ' || event.key === 'PageDown') {
        if (fit === 'strip') return;
        event.preventDefault();
        step('next');
      } else if (event.key === 'PageUp' || event.key === 'Backspace') {
        if (fit === 'strip') return;
        event.preventDefault();
        step('prev');
      } else if (event.key === 'Home') {
        event.preventDefault();
        jumpToPage(0);
      } else if (event.key === 'End') {
        event.preventDefault();
        jumpToPage(lastPageStart);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, fit, jumpToPage, lastPageStart, rtl, step]);

  const current = pages?.[index];
  const currentUrl = current ? urls.current.get(index) : undefined;
  const nextUrl = urls.current.get(index + 1);

  if (error) {
    return <div className="slack-comic__error"><p>漫画加载失败：{error}</p></div>;
  }

  return (
    <div
      className={`slack-comic slack-comic--${fit}${barShown ? '' : ' slack-comic--bar-hidden'}`}
      onPointerMove={(event) => {
        const bounds = event.currentTarget.getBoundingClientRect();
        if (event.clientY >= bounds.bottom - 120) {
          showBar();
          hideBarSoon();
        } else if (!barHover.current) {
          hideBarSoon(700);
        }
      }}
      onPointerLeave={() => hideBarSoon(300)}
    >
      <div
        ref={stageRef}
        className="slack-comic__stage"
        onWheel={(event) => {
          if ((event.ctrlKey || event.metaKey) && (fit === 'width' || fit === 'strip')) {
            event.preventDefault();
            const delta = event.deltaY < 0 ? 10 : -10;
            setZoom((value) => Math.min(200, Math.max(50, value + delta)));
            return;
          }
          if (fit !== 'page' || Math.abs(event.deltaY) < 16 || Date.now() - wheelTime.current < 260) return;
          wheelTime.current = Date.now();
          step(event.deltaY > 0 ? 'next' : 'prev');
        }}
      >
        {pages === null ? (
          <p className="slack-comic__loading" role="status">正在读取漫画页…</p>
        ) : fit === 'strip' ? (
          <div className="slack-comic__strip">
            {pages.map((asset, order) => {
              const url = Math.abs(order - index) <= STRIP_WINDOW ? urls.current.get(order) : undefined;
              return (
                <div key={asset.id} data-comic-page={order} className="slack-comic__strip-slot">
                  {url ? (
                    <img
                      className="slack-comic__image"
                      src={url}
                      alt={`第 ${order + 1} 页`}
                      draggable={false}
                      style={{ width: `${zoom}%` }}
                    />
                  ) : (
                    <div className="slack-comic__strip-placeholder" aria-hidden="true">
                      第 {order + 1} 页
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : currentUrl ? (
          spreadView ? (
            <div className={`slack-comic__spread${rtl ? ' slack-comic__spread--rtl' : ''}`}>
              <img
                key={current?.id ?? index}
                className="slack-comic__image"
                src={currentUrl}
                alt={`第 ${index + 1} 页`}
                draggable={false}
              />
              {nextUrl ? (
                <img
                  className="slack-comic__image"
                  src={nextUrl}
                  alt={`第 ${index + 2} 页`}
                  draggable={false}
                />
              ) : (
                <span className="slack-comic__blank" aria-hidden="true" />
              )}
            </div>
          ) : (
            <img
              key={current?.id ?? index}
              className="slack-comic__image"
              src={currentUrl}
              alt={`第 ${index + 1} 页`}
              draggable={false}
              style={fit === 'width' ? { width: `${zoom}%` } : undefined}
            />
          )
        ) : (
          <p className="slack-comic__loading" role="status">正在解码第 {index + 1} 页…</p>
        )}

        {fit !== 'strip' ? (
          <>
            <button
              type="button"
              className="slack-comic__zone slack-comic__zone--left"
              disabled={rtl ? index >= lastPageStart : index <= 0}
              onClick={() => step(rtl ? 'next' : 'prev')}
              aria-label={rtl ? '下一页' : '上一页'}
            />
            <button
              type="button"
              className="slack-comic__zone slack-comic__zone--right"
              disabled={rtl ? index <= 0 : index >= lastPageStart}
              onClick={() => step(rtl ? 'prev' : 'next')}
              aria-label={rtl ? '上一页' : '下一页'}
            />
          </>
        ) : null}

        <div className="slack-comic__preload" aria-hidden="true">
          {nextUrl ? <img src={nextUrl} alt="" /> : null}
          {urls.current.get(index + 2) ? <img src={urls.current.get(index + 2)} alt="" /> : null}
          {urls.current.get(index + 3) ? <img src={urls.current.get(index + 3)} alt="" /> : null}
        </div>

        {count <= 1 ? <span className="slack-comic__single">单页</span> : null}
        {barShown ? null : (
          <span className="slack-comic__pip" key={pipToken} aria-hidden="true">{index + 1} / {count}</span>
        )}
      </div>

      <div
        className="slack-comic__bar"
        onPointerEnter={() => {
          barHover.current = true;
          cancelHide();
        }}
        onPointerLeave={() => {
          barHover.current = false;
          hideBarSoon(400);
        }}
      >
        <div className="slack-comic__nav">
          <IconButton
            size="sm"
            icon="left"
            onClick={() => step(rtl ? 'next' : 'prev')}
            disabled={rtl ? index >= lastPageStart : index <= 0}
            label={rtl ? '下一页' : '上一页'}
          />
          <input
            type="range"
            min={1}
            max={Math.max(count, 1)}
            value={index + 1}
            onChange={(event) => jumpToPage(Number(event.target.value) - 1)}
            aria-label="页码"
          />
          <span className="slack-comic__count">{index + 1} / {count}</span>
          <IconButton
            size="sm"
            icon="right"
            onClick={() => step(rtl ? 'prev' : 'next')}
            disabled={rtl ? index <= 0 : index >= lastPageStart}
            label={rtl ? '上一页' : '下一页'}
          />
        </div>

        <div className="slack-comic__tools">
          <Button
            size="sm"
            className={fit === 'page' ? 'active' : ''}
            onClick={() => updatePrefs({ fit: fit === 'page' ? 'width' : fit === 'width' ? 'strip' : 'page' })}
            title="在整页 / 适宽 / 条漫之间切换"
          >
            {fit === 'page' ? '整页' : fit === 'width' ? '适宽' : '条漫'}
          </Button>
          <Button
            size="sm"
            className={double ? 'active' : ''}
            disabled={fit !== 'page'}
            onClick={() => updatePrefs({ double: !double })}
            title={fit !== 'page' ? '仅整页模式支持双页' : '宽屏时两页并排阅读'}
          >
            双页
          </Button>
          {fit !== 'page' ? (
            <>
              <IconButton size="sm" icon="minus" onClick={() => setZoom((value) => Math.max(50, value - 10))} label="缩小" />
              <span className="slack-comic__zoom">{zoom}%</span>
              <IconButton size="sm" icon="plus" onClick={() => setZoom((value) => Math.min(200, value + 10))} label="放大" />
            </>
          ) : null}
          <Button
            size="sm"
            className={rtl ? 'active' : ''}
            disabled={fit === 'strip'}
            onClick={() => updatePrefs({ rtl: !rtl })}
            title="切换日漫从右往左翻页"
          >
            从右往左
          </Button>
        </div>
      </div>
    </div>
  );
}
