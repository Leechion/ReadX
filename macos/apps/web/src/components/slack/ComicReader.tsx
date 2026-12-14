import { useCallback, useEffect, useRef, useState } from 'react';
import { STORAGE_KEYS } from '../../lib/storage';
import { Button, IconButton } from '../ui/Primitives';
import { getAssets } from './db';
import { recordPages } from './stats';
import type { SlackAsset, SlackItem, SlackProgress } from './types';

type Fit = 'page' | 'width' | 'strip';
type ComicPrefs = { fit: Fit; rtl: boolean; double: boolean; coverOffset: boolean };

const PREFS_KEY = STORAGE_KEYS.comicPrefs;
const STRIP_WINDOW = 4;

function readPrefs(): ComicPrefs {
  const fallback: ComicPrefs = { fit: 'page', rtl: false, double: false, coverOffset: false };
  try {
    const parsed = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<ComicPrefs>;
    return {
      fit: parsed.fit === 'width' || parsed.fit === 'strip' ? parsed.fit : 'page',
      rtl: typeof parsed.rtl === 'boolean' ? parsed.rtl : fallback.rtl,
      double: typeof parsed.double === 'boolean' ? parsed.double : fallback.double,
      coverOffset: typeof parsed.coverOffset === 'boolean' ? parsed.coverOffset : fallback.coverOffset,
    };
  } catch {
    return fallback;
  }
}

function normalizeSpreadIndex(
  target: number,
  count: number,
  spreadView: boolean,
  coverOffset: boolean,
): number {
  const max = Math.max(0, count - 1);
  const clamped = Math.min(Math.max(Math.round(target), 0), max);
  if (!spreadView) return clamped;
  if (coverOffset) {
    if (clamped === 0) return 0;
    return clamped % 2 === 1 ? clamped : Math.max(1, clamped - 1);
  }
  return Math.floor(clamped / 2) * 2;
}

function stepSpreadIndex(
  current: number,
  direction: 'next' | 'prev',
  count: number,
  spreadView: boolean,
  coverOffset: boolean,
): number {
  const max = Math.max(0, count - 1);
  if (!spreadView) return Math.min(Math.max(current + (direction === 'next' ? 1 : -1), 0), max);
  if (coverOffset) {
    if (direction === 'next') {
      if (current === 0) return Math.min(1, max);
      return normalizeSpreadIndex(current + 2, count, true, true);
    }
    if (current <= 1) return 0;
    return normalizeSpreadIndex(current - 2, count, true, true);
  }
  return normalizeSpreadIndex(current + (direction === 'next' ? 2 : -2), count, true, false);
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
  const { fit, rtl, double, coverOffset } = prefs;
  const updatePrefs = (patch: Partial<ComicPrefs>) => setPrefs((current) => ({ ...current, ...patch }));
  const [zoom, setZoom] = useState(85);
  const [pageZoom, setPageZoom] = useState(100);
  const [, setLoaded] = useState(0);
  const [barShown, setBarShown] = useState(true);
  const [preview, setPreview] = useState<{ page: number; ratio: number } | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string>('');
  const barHover = useRef(false);
  const hideTimer = useRef<number | undefined>(undefined);
  const wheelTime = useRef(0);
  const stageRef = useRef<HTMLDivElement>(null);
  const [pipToken, setPipToken] = useState(0);
  const urls = useRef<Map<number, string>>(new Map());
  const progressRef = useRef(onProgress);
  const indexRef = useRef(index);
  progressRef.current = onProgress;
  indexRef.current = index;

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

  // Boss 键切离时立刻落盘当前页码
  const prevActive = useRef(active);
  useEffect(() => {
    if (prevActive.current && !active) {
      progressRef.current({ chapter: 0, page: indexRef.current, scroll: 0 });
    }
    prevActive.current = active;
  }, [active]);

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

  // 滑杆缩略图预览 Blob URL 管理
  useEffect(() => {
    if (!preview || !pages) {
      setPreviewUrl('');
      return;
    }
    const existing = urls.current.get(preview.page);
    if (existing) {
      setPreviewUrl(existing);
      return;
    }
    const asset = pages[preview.page];
    if (!asset) {
      setPreviewUrl('');
      return;
    }
    const objectUrl = URL.createObjectURL(asset.blob);
    setPreviewUrl(objectUrl);
    return () => {
      URL.revokeObjectURL(objectUrl);
    };
  }, [preview, pages]);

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
  const isCoverSolo = spreadView && coverOffset && index === 0;
  const lastPageStart = normalizeSpreadIndex(Math.max(count - 1, 0), count, spreadView, coverOffset);

  useEffect(() => {
    setIndex((current) => normalizeSpreadIndex(current, count, spreadView, coverOffset));
  }, [count, spreadView, coverOffset]);

  const jumpToPage = useCallback((target: number) => {
    const clamped = normalizeSpreadIndex(target, count, spreadView, coverOffset);
    setIndex(clamped);
    if (fit === 'strip') {
      const node = stageRef.current?.querySelector<HTMLElement>(`[data-comic-page="${clamped}"]`);
      node?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
    if (!barHover.current) hideBarSoon();
  }, [count, coverOffset, fit, hideBarSoon, spreadView]);

  const step = useCallback(
    (direction: 'next' | 'prev') => {
      const next = stepSpreadIndex(index, direction, count, spreadView, coverOffset);
      jumpToPage(next);
    },
    [count, coverOffset, index, jumpToPage, spreadView],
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
  const pageCountLabel =
    spreadView && !isCoverSolo && index + 1 < count
      ? `${index + 1}-${index + 2} / ${count}`
      : `${index + 1} / ${count}`;

  const updateSliderPreview = (clientX: number, target: HTMLInputElement) => {
    if (count <= 1) return;
    const rect = target.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    const page = Math.min(count - 1, Math.max(0, Math.round(ratio * (count - 1))));
    setPreview({ page, ratio });
  };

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
          if (event.ctrlKey || event.metaKey) {
            event.preventDefault();
            const delta = event.deltaY < 0 ? 10 : -10;
            if (fit === 'page') {
              setPageZoom((value) => Math.min(240, Math.max(100, value + delta)));
            } else {
              const maxZoom = fit === 'strip' ? 100 : 200;
              setZoom((value) => Math.min(maxZoom, Math.max(50, value + delta)));
            }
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
                      style={{ width: `${Math.min(100, zoom)}%` }}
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
          spreadView && !isCoverSolo ? (
            <div
              className={`slack-comic__spread${rtl ? ' slack-comic__spread--rtl' : ''}`}
              style={pageZoom !== 100 ? { transform: `scale(${pageZoom / 100})` } : undefined}
            >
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
              style={
                fit === 'width'
                  ? { width: `${zoom}%` }
                  : pageZoom !== 100
                    ? { transform: `scale(${pageZoom / 100})` }
                    : undefined
              }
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
          <span className="slack-comic__pip" key={pipToken} aria-hidden="true">{pageCountLabel}</span>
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
          setPreview(null);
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
          <div className="slack-comic__slider-wrap">
            {preview ? (
              <div
                className="slack-comic__thumb-preview"
                style={{ left: `${Math.min(92, Math.max(8, preview.ratio * 100))}%` }}
                aria-hidden="true"
              >
                {previewUrl ? <img src={previewUrl} alt="" /> : <div className="slack-comic__thumb-empty" />}
                <span>第 {preview.page + 1} 页</span>
              </div>
            ) : null}
            <input
              type="range"
              min={1}
              max={Math.max(count, 1)}
              value={index + 1}
              onPointerMove={(event) => updateSliderPreview(event.clientX, event.currentTarget)}
              onPointerLeave={() => setPreview(null)}
              onPointerUp={() => setPreview(null)}
              onChange={(event) => {
                const next = Number(event.target.value) - 1;
                jumpToPage(next);
                if (count > 1) {
                  setPreview({ page: next, ratio: next / (count - 1) });
                }
              }}
              aria-label="页码"
            />
          </div>
          <span className="slack-comic__count">{pageCountLabel}</span>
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
          {spreadView ? (
            <Button
              size="sm"
              className={coverOffset ? 'active' : ''}
              onClick={() => updatePrefs({ coverOffset: !coverOffset })}
              title="第 1 页作为单页封面独显，从第 2–3 页起两两配对"
            >
              封面单页
            </Button>
          ) : null}
          {fit === 'page' && pageZoom !== 100 ? (
            <Button
              size="sm"
              onClick={() => setPageZoom(100)}
              title="恢复 100% 缩放（Ctrl+滚轮可继续缩放）"
            >
              {pageZoom}%
            </Button>
          ) : null}
          {fit === 'strip' ? (
            <label className="slack-comic__strip-zoom" title="调节条漫宽度（50%–100%）">
              <span>宽度</span>
              <input
                type="range"
                min={50}
                max={100}
                step={5}
                value={Math.min(100, zoom)}
                onChange={(event) => setZoom(Number(event.target.value))}
                aria-label="条漫宽度比例"
              />
              <span className="slack-comic__zoom">{Math.min(100, zoom)}%</span>
            </label>
          ) : fit === 'width' ? (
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
