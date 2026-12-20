import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { readJSON, STORAGE_KEYS, writeJSON } from '../../lib/storage';
import { Icon } from '../ui/Icon';
import { Button, IconButton, SearchInput, Segmented } from '../ui/Primitives';
import { recordChapters } from './stats';
import type { SlackAsset, SlackChapter, SlackItem, SlackProgress } from './types';

type ProseMode = 'paper' | 'ink' | 'plain' | 'night';
type ReadingLayout = 'paged' | 'scroll';
type ColumnMode = 'auto' | '1' | '2';
type FontChoice = 'serif' | 'sans' | 'kai' | 'mono';
type PageTurn = { from: number; to: number; direction: 1 | -1 };
type FindScope = 'chapter' | 'book';

interface FindHit {
  chapter: number;
  offset: number;
  indexInChapter: number;
}

interface NovelBookmark {
  id: string;
  chapter: number;
  chapterTitle: string;
  scroll: number;
  excerpt: string;
  createdAt: number;
}

interface NovelPrefs {
  fontSize: number;
  lineHeight: number;
  width: number;
  mode: ProseMode;
  layout: ReadingLayout;
  columns: ColumnMode;
  font: FontChoice;
}

const PREFS_KEY = STORAGE_KEYS.novelPrefs;
const LINE_HEIGHTS = [1.7, 1.9, 2.1, 2.4];
const WIDTHS = [640, 760, 900];
const MODES: ProseMode[] = ['paper', 'ink', 'plain', 'night'];
const MODE_LABEL: Record<ProseMode, string> = { paper: '纸张', ink: '水墨屏', plain: '跟随主题', night: '夜间' };
const WIDTH_LABEL: Record<number, string> = { 640: '窄', 760: '中', 900: '宽' };
const FONT_STACK: Record<FontChoice, string> = {
  serif: 'var(--font-serif)',
  sans: 'var(--font-sans)',
  kai: "'Kaiti SC', 'STKaiti', 'KaiTi', 'BiauKai', serif",
  mono: 'var(--font-mono)',
};
const AUTO_SCROLL_SPEEDS = [0, 22, 38, 58, 84, 118]; // px/s

function readPrefs(): NovelPrefs {
  const fallback: NovelPrefs = {
    fontSize: 19,
    lineHeight: 1.9,
    width: 760,
    mode: 'paper',
    layout: 'paged',
    columns: 'auto',
    font: 'serif',
  };
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<NovelPrefs>;
    return {
      fontSize:
        typeof parsed.fontSize === 'number' && parsed.fontSize >= 15 && parsed.fontSize <= 34
          ? parsed.fontSize
          : fallback.fontSize,
      lineHeight: LINE_HEIGHTS.includes(Number(parsed.lineHeight))
        ? Number(parsed.lineHeight)
        : fallback.lineHeight,
      width: WIDTHS.includes(Number(parsed.width)) ? Number(parsed.width) : fallback.width,
      mode: MODES.includes(parsed.mode as ProseMode) ? (parsed.mode as ProseMode) : fallback.mode,
      layout: parsed.layout === 'scroll' ? 'scroll' : 'paged',
      columns:
        parsed.columns === '1' || (parsed.columns as unknown) === 1
          ? '1'
          : parsed.columns === '2' || (parsed.columns as unknown) === 2
            ? '2'
            : 'auto',
      font:
        parsed.font === 'sans' || parsed.font === 'kai' || parsed.font === 'mono'
          ? parsed.font
          : 'serif',
    };
  } catch {
    return fallback;
  }
}

function stripHtml(raw: string): string {
  return raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function chapterPlainText(chapter: SlackChapter | undefined): string {
  if (!chapter) return '';
  if (chapter.text) return chapter.text;
  if (chapter.html) return stripHtml(chapter.html);
  return '';
}

function highlightParagraph(
  text: string,
  query: string,
  startHitOffset: number,
  activeHitInChapter: number,
): { nodes: ReactNode; count: number } {
  if (!query) return { nodes: text, count: 0 };
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
  const parts: ReactNode[] = [];
  let cursor = 0;
  let count = 0;
  while (cursor < text.length) {
    const found = lower.indexOf(q, cursor);
    if (found === -1) {
      parts.push(text.slice(cursor));
      break;
    }
    if (found > cursor) parts.push(text.slice(cursor, found));
    const hitIdx = startHitOffset + count;
    const isActive = hitIdx === activeHitInChapter;
    parts.push(
      <mark
        key={`${hitIdx}-${found}`}
        data-find-hit={hitIdx}
        className={`slack-find-hit${isActive ? ' slack-find-hit--active' : ''}`}
      >
        {text.slice(found, found + query.length)}
      </mark>,
    );
    count += 1;
    cursor = found + query.length;
  }
  return { nodes: parts, count };
}

export function NovelReader({
  active = true,
  stealth = false,
  immersive = false,
  onImmersiveChange,
  headerSlot = null,
  item,
  chapters,
  assets,
  onProgress,
  onNeedChapter,
  onRefreshToc,
}: {
  active?: boolean;
  stealth?: boolean;
  immersive?: boolean;
  onImmersiveChange?: (value: boolean) => void;
  headerSlot?: HTMLDivElement | null;
  item: SlackItem;
  chapters: SlackChapter[];
  assets: SlackAsset[];
  onProgress: (progress: SlackProgress) => void;
  /** 连载书源：当前章节正文为空且带 URL 时按需加载。 */
  onNeedChapter?: (index: number) => Promise<void>;
  /** 连载书源：重新抓取目录，返回更新后的章节数。 */
  onRefreshToc?: () => Promise<number>;
}) {
  const [prefs, setPrefs] = useState<NovelPrefs>(readPrefs);
  const [index, setIndex] = useState(() => {
    const last = Math.max(0, chapters.length - 1);
    return Math.min(Math.max(item.progress.chapter, 0), last);
  });
  const [tocOpen, setTocOpen] = useState(false);
  const [tocTab, setTocTab] = useState<'toc' | 'bookmarks'>('toc');
  const [tocQuery, setTocQuery] = useState('');
  const [tocReversed, setTocReversed] = useState(false);
  const [displayOpen, setDisplayOpen] = useState(false);
  const [containerWidth, setContainerWidth] = useState(1200);
  const [autoScrollSpeed, setAutoScrollSpeed] = useState<0 | 1 | 2 | 3 | 4 | 5>(0);

  // 书签持久化
  const bookmarkKey = STORAGE_KEYS.novelBookmarks(item.id);
  const [bookmarks, setBookmarks] = useState<NovelBookmark[]>(() =>
    readJSON<NovelBookmark[]>(bookmarkKey, []),
  );

  // 自定义 Ctrl+F 查找浮条
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findScope, setFindScope] = useState<FindScope>('chapter');
  const [findCursor, setFindCursor] = useState(0);
  const findInputRef = useRef<HTMLInputElement>(null);
  const pendingFocusHit = useRef<number | null>(null);

  const aaPanel = useRef<HTMLDivElement>(null);
  const activeTocRef = useRef<HTMLButtonElement | null>(null);
  const [scrollRatio, setScrollRatio] = useState(item.progress.scroll);
  const [spread, setSpread] = useState({ page: 0, count: 1, step: 0 });
  const [pageTurn, setPageTurn] = useState<PageTurn | null>(null);
  const turning = useRef(false);
  const turnTimer = useRef<number | undefined>(undefined);
  const tocMsgTimer = useRef<number | undefined>(undefined);
  const scrollSaveTimer = useRef<number | undefined>(undefined);
  const requestedRatio = useRef<number | null>(null);
  const [assetUrls, setAssetUrls] = useState<Record<string, string>>({});
  const scrollRef = useRef<HTMLDivElement>(null);
  const verticalScrollRef = useRef<HTMLDivElement>(null);
  const progressRef = useRef(onProgress);
  const indexRef = useRef(index);
  const initialChapter = useRef(index);
  const initialScroll = useRef(item.progress.scroll);
  const restored = useRef(false);
  const displayedChapter = useRef<number | null>(null);
  const ratioRef = useRef(item.progress.scroll);
  const spreadRef = useRef(spread);
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const wheelTime = useRef(0);
  const restoring = useRef(true);
  const loadingRef = useRef<number | null>(null);
  const [loadingChapter, setLoadingChapter] = useState<number | null>(null);
  const [chapterError, setChapterError] = useState('');
  const [refreshTocBusy, setRefreshTocBusy] = useState(false);
  const [tocMessage, setTocMessage] = useState('');
  const [retryToken, setRetryToken] = useState(0);

  const effectiveMode: ProseMode = stealth ? 'plain' : prefs.mode;
  const effectiveColumns: 1 | 2 =
    prefs.columns === 'auto'
      ? (containerWidth > 0 && containerWidth < 860 ? 1 : 2)
      : prefs.columns === '1'
        ? 1
        : 2;

  const chapter = chapters[index];
  const html = useMemo(() => {
    if (!chapter?.html) return '';
    return chapter.html.replace(/slack-asset:\/\/([A-Za-z0-9-]+)/g, (_match, id: string) => assetUrls[id] ?? '');
  }, [assetUrls, chapter]);

  progressRef.current = onProgress;
  indexRef.current = index;
  spreadRef.current = spread;

  useEffect(() => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {
      /* ignore */
    }
  }, [prefs]);

  useEffect(() => () => {
    window.clearTimeout(tocMsgTimer.current);
    window.clearTimeout(scrollSaveTimer.current);
    window.clearTimeout(turnTimer.current);
  }, []);

  // Boss 键切离摸鱼区时立刻落盘当前进度并暂停自动滚屏
  const prevActive = useRef(active);
  useEffect(() => {
    if (prevActive.current && !active) {
      progressRef.current({ chapter: indexRef.current, page: 0, scroll: ratioRef.current });
      setAutoScrollSpeed(0);
    }
    prevActive.current = active;
  }, [active]);

  // 摸鱼周报：正向翻了几章就记几章，回翻不重复计。
  const statChapter = useRef(index);
  useEffect(() => {
    const delta = index - statChapter.current;
    statChapter.current = index;
    if (delta > 0) recordChapters(delta);
  }, [index]);

  useEffect(() => {
    const map: Record<string, string> = {};
    for (const asset of assets) map[asset.id] = URL.createObjectURL(asset.blob);
    setAssetUrls(map);
    return () => {
      for (const url of Object.values(map)) URL.revokeObjectURL(url);
    };
  }, [assets]);

  // 自动滚屏（纵向滚动模式下）
  useEffect(() => {
    if (prefs.layout !== 'scroll' || !autoScrollSpeed || !active) return;
    const container = verticalScrollRef.current;
    if (!container) return;
    let rafId = 0;
    let lastTime = performance.now();
    let carry = 0;
    const pxPerSec = AUTO_SCROLL_SPEEDS[autoScrollSpeed] ?? 38;
    const step = (now: number) => {
      const dt = Math.min(0.1, (now - lastTime) / 1000);
      lastTime = now;
      carry += pxPerSec * dt;
      if (carry >= 1) {
        const move = Math.floor(carry);
        carry -= move;
        const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
        if (container.scrollTop >= maxScroll - 1) {
          setAutoScrollSpeed(0);
          return;
        }
        container.scrollTop = Math.min(maxScroll, container.scrollTop + move);
      }
      rafId = window.requestAnimationFrame(step);
    };
    rafId = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(rafId);
  }, [prefs.layout, autoScrollSpeed, active]);

  // 切回翻页模式时停掉自动滚屏
  useEffect(() => {
    if (prefs.layout !== 'scroll') setAutoScrollSpeed(0);
  }, [prefs.layout]);

  // 翻页模式排版测量 + 容器宽度监测（< 860px 自动单栏）
  useLayoutEffect(() => {
    if (prefs.layout !== 'paged') return;
    const element = scrollRef.current;
    if (!element) return;
    if (assets.some((asset) => !assetUrls[asset.id])) return;
    restoring.current = true;
    const prose = element.querySelector<HTMLElement>('.slack-prose');
    if (!prose) return;
    if (!restored.current) {
      ratioRef.current = index === initialChapter.current ? initialScroll.current : 0;
    } else if (displayedChapter.current !== index) {
      ratioRef.current = requestedRatio.current ?? 0;
    }
    requestedRatio.current = null;
    displayedChapter.current = index;
    const images = Array.from(element.querySelectorAll('img'));
    let frame = 0;
    const measure = () => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        const width = element.clientWidth;
        if (width > 0) setContainerWidth((prev) => (Math.abs(prev - width) >= 2 ? width : prev));
        element.style.setProperty('--slack-page-height', `${element.clientHeight}px`);
        const style = getComputedStyle(prose);
        const gap = parseFloat(style.columnGap) || 0;
        const columns = effectiveColumns;
        const step = prose.clientWidth + gap;
        const columnWidth = (prose.clientWidth - gap * (columns - 1)) / columns;
        const columnCount = Math.max(columns, Math.ceil((prose.scrollWidth + gap - 1) / (columnWidth + gap)));
        const count = Math.max(1, Math.ceil(columnCount / columns));
        const page = Math.min(count - 1, Math.round(ratioRef.current * (count - 1)));
        const next = { page, count, step };
        spreadRef.current = next;
        setSpread(next);
        setScrollRatio(ratioRef.current);
        restored.current = true;
        restoring.current = false;
      });
    };
    for (const image of images) {
      image.addEventListener('load', measure);
      image.addEventListener('error', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
      for (const image of images) {
        image.removeEventListener('load', measure);
        image.removeEventListener('error', measure);
      }
    };
  }, [assetUrls, assets, html, index, chapter, prefs, effectiveColumns, loadingChapter, chapterError, immersive]);

  // 纵向滚动模式位置恢复
  useLayoutEffect(() => {
    if (prefs.layout !== 'scroll') return;
    const container = verticalScrollRef.current;
    if (!container) return;
    if (!restored.current) {
      ratioRef.current = index === initialChapter.current ? initialScroll.current : 0;
    } else if (displayedChapter.current !== index) {
      ratioRef.current = requestedRatio.current ?? 0;
    }
    requestedRatio.current = null;
    displayedChapter.current = index;
    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
    container.scrollTop = Math.round(ratioRef.current * maxScroll);
    setScrollRatio(ratioRef.current);
    restored.current = true;
    restoring.current = false;
  }, [prefs.layout, index, html, loadingChapter, chapterError]);

  // 目录打开时自动滚到当前在读章节
  useEffect(() => {
    if (!tocOpen || tocTab !== 'toc') return;
    const frame = window.requestAnimationFrame(() => {
      activeTocRef.current?.scrollIntoView({ block: 'center' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [tocOpen, tocTab]);

  useEffect(() => {
    setChapterError('');
    const current = chapters[index];
    if (!onNeedChapter || !current || current.text || current.html || !current.url) return;
    if (loadingRef.current === index) return;
    loadingRef.current = index;
    setLoadingChapter(index);
    void onNeedChapter(index)
      .catch((cause: unknown) => {
        setChapterError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (loadingRef.current === index) loadingRef.current = null;
        setLoadingChapter((value) => (value === index ? null : value));
      });
  }, [index, chapters, onNeedChapter, retryToken]);

  const refreshToc = useCallback(async () => {
    if (!onRefreshToc || refreshTocBusy) return;
    setRefreshTocBusy(true);
    setChapterError('');
    try {
      const count = await onRefreshToc();
      window.clearTimeout(tocMsgTimer.current);
      setTocMessage(`目录已更新，共 ${count} 章`);
      tocMsgTimer.current = window.setTimeout(() => setTocMessage(''), 4000);
    } catch (cause) {
      setChapterError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRefreshTocBusy(false);
    }
  }, [onRefreshToc, refreshTocBusy]);

  const setProgress = useCallback((nextChapter: number, scroll: number) => {
    progressRef.current({ chapter: nextChapter, page: 0, scroll });
  }, []);

  const finishTurn = useCallback(() => {
    window.clearTimeout(turnTimer.current);
    turning.current = false;
    setPageTurn(null);
  }, []);

  useEffect(() => {
    finishTurn();
    return () => window.clearTimeout(turnTimer.current);
  }, [index, prefs, html, finishTurn]);

  const go = useCallback(
    (delta: number, ratio = 0) => {
      const current = indexRef.current;
      const next = Math.min(Math.max(current + delta, 0), chapters.length - 1);
      if (next !== current) {
        requestedRatio.current = ratio;
        ratioRef.current = ratio;
        setIndex(next);
        setProgress(next, ratio);
      }
      setTocOpen(false);
    },
    [chapters.length, setProgress],
  );

  const jumpToChapter = useCallback(
    (targetChapter: number, ratio = 0) => {
      const clamped = Math.min(Math.max(targetChapter, 0), chapters.length - 1);
      requestedRatio.current = ratio;
      ratioRef.current = ratio;
      if (clamped !== indexRef.current) {
        setIndex(clamped);
      } else if (prefs.layout === 'scroll') {
        const container = verticalScrollRef.current;
        if (container) {
          const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
          container.scrollTop = Math.round(ratio * maxScroll);
        }
        setScrollRatio(ratio);
      } else {
        const current = spreadRef.current;
        const page = Math.min(current.count - 1, Math.round(ratio * (current.count - 1)));
        const next = { ...current, page };
        spreadRef.current = next;
        setSpread(next);
        setScrollRatio(ratio);
      }
      setProgress(clamped, ratio);
      setTocOpen(false);
    },
    [chapters.length, prefs.layout, setProgress],
  );

  const turnPage = useCallback((delta: number) => {
    if (prefs.layout === 'scroll') {
      const container = verticalScrollRef.current;
      if (!container) return;
      const stepY = Math.max(200, container.clientHeight * 0.85);
      container.scrollBy({ top: delta * stepY, behavior: 'smooth' });
      return;
    }
    if (restoring.current || turning.current || tocOpen || loadingChapter !== null || chapterError) return;
    const current = spreadRef.current;
    const page = Math.min(Math.max(current.page + delta, 0), current.count - 1);
    if (page === current.page) {
      go(delta > 0 ? 1 : -1, delta > 0 ? 0 : 1);
      return;
    }
    if (effectiveColumns === 2 && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      turning.current = true;
      setPageTurn({ from: current.page, to: page, direction: delta > 0 ? 1 : -1 });
      turnTimer.current = window.setTimeout(finishTurn, 650);
    }
    const ratio = current.count > 1 ? page / (current.count - 1) : 0;
    ratioRef.current = ratio;
    const next = { ...current, page };
    spreadRef.current = next;
    setSpread(next);
    setScrollRatio(ratio);
    setProgress(indexRef.current, ratio);
  }, [prefs.layout, effectiveColumns, setProgress, go, finishTurn, tocOpen, loadingChapter, chapterError]);

  // 书签操作
  const currentBookmark = useMemo(
    () =>
      bookmarks.find(
        (b) => b.chapter === index && Math.abs(b.scroll - scrollRatio) < 0.08,
      ) ?? null,
    [bookmarks, index, scrollRatio],
  );

  const toggleBookmark = useCallback(() => {
    setBookmarks((prev) => {
      const existing = prev.find(
        (b) => b.chapter === indexRef.current && Math.abs(b.scroll - ratioRef.current) < 0.08,
      );
      const next = existing
        ? prev.filter((b) => b.id !== existing.id)
        : [
            {
              id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
              chapter: indexRef.current,
              chapterTitle: chapters[indexRef.current]?.title ?? `第 ${indexRef.current + 1} 章`,
              scroll: ratioRef.current,
              excerpt: chapterPlainText(chapters[indexRef.current]).slice(0, 64),
              createdAt: Date.now(),
            },
            ...prev,
          ].slice(0, 50);
      writeJSON(bookmarkKey, next);
      return next;
    });
  }, [bookmarkKey, chapters]);

  const removeBookmark = useCallback(
    (id: string) => {
      setBookmarks((prev) => {
        const next = prev.filter((b) => b.id !== id);
        writeJSON(bookmarkKey, next);
        return next;
      });
    },
    [bookmarkKey],
  );

  // 查找匹配列表
  const findHits = useMemo<FindHit[]>(() => {
    const q = findQuery.trim().toLowerCase();
    if (!findOpen || !q) return [];
    const hits: FindHit[] = [];
    const startChapter = findScope === 'book' ? 0 : index;
    const endChapter = findScope === 'book' ? chapters.length - 1 : index;
    for (let ch = startChapter; ch <= endChapter; ch += 1) {
      const raw = chapterPlainText(chapters[ch]).toLowerCase();
      if (!raw) continue;
      let pos = 0;
      let inChapter = 0;
      while (pos < raw.length && hits.length < 500) {
        const found = raw.indexOf(q, pos);
        if (found === -1) break;
        hits.push({ chapter: ch, offset: found, indexInChapter: inChapter });
        inChapter += 1;
        pos = found + q.length;
      }
    }
    return hits;
  }, [findOpen, findQuery, findScope, chapters, index]);

  const safeFindCursor = findHits.length ? ((findCursor % findHits.length) + findHits.length) % findHits.length : 0;
  const activeHit = findHits[safeFindCursor] ?? null;

  const focusFindMark = useCallback(
    (hitIndexInChapter: number) => {
      window.requestAnimationFrame(() => {
        const root = prefs.layout === 'scroll' ? verticalScrollRef.current : scrollRef.current;
        if (!root) return;
        const marks = root.querySelectorAll<HTMLElement>('mark.slack-find-hit');
        const target = marks[hitIndexInChapter] ?? marks[0];
        if (!target) return;
        marks.forEach((m) => m.classList.remove('slack-find-hit--active'));
        target.classList.add('slack-find-hit--active');
        if (prefs.layout === 'scroll') {
          target.scrollIntoView({ block: 'center', behavior: 'smooth' });
        } else {
          const prose = root.querySelector<HTMLElement>('.slack-prose');
          if (!prose) return;
          const proseRect = prose.getBoundingClientRect();
          const markRect = target.getBoundingClientRect();
          const current = spreadRef.current;
          if (current.step <= 0) return;
          const offsetFromProseStart = markRect.left - proseRect.left;
          const targetPage = Math.min(
            current.count - 1,
            Math.max(0, Math.floor(offsetFromProseStart / current.step)),
          );
          if (targetPage !== current.page) {
            const ratio = current.count > 1 ? targetPage / (current.count - 1) : 0;
            ratioRef.current = ratio;
            const next = { ...current, page: targetPage };
            spreadRef.current = next;
            setSpread(next);
            setScrollRatio(ratio);
            setProgress(indexRef.current, ratio);
          }
        }
      });
    },
    [prefs.layout, setProgress],
  );

  const goToHit = useCallback(
    (nextIdx: number) => {
      if (!findHits.length) return;
      const wrapped = ((nextIdx % findHits.length) + findHits.length) % findHits.length;
      setFindCursor(wrapped);
      const hit = findHits[wrapped];
      if (!hit) return;
      if (hit.chapter !== indexRef.current) {
        pendingFocusHit.current = hit.indexInChapter;
        jumpToChapter(hit.chapter, 0);
      } else {
        focusFindMark(hit.indexInChapter);
      }
    },
    [findHits, focusFindMark, jumpToChapter],
  );

  // HTML 章节高亮（通过安全 TreeWalker 仅替换文本节点）
  useEffect(() => {
    if (!html) return;
    const root = prefs.layout === 'scroll' ? verticalScrollRef.current : scrollRef.current;
    const container = root?.querySelector<HTMLElement>('.slack-prose__html');
    if (!container) return;
    // 清理旧高亮
    container.querySelectorAll('mark.slack-find-hit').forEach((mark) => {
      const parent = mark.parentNode;
      if (!parent) return;
      parent.replaceChild(document.createTextNode(mark.textContent ?? ''), mark);
      parent.normalize();
    });
    const q = findOpen ? findQuery.trim() : '';
    if (!q) return;
    const qLower = q.toLowerCase();
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const textNodes: Text[] = [];
    let current = walker.nextNode();
    while (current) {
      if (current.nodeValue && current.nodeValue.toLowerCase().includes(qLower)) {
        textNodes.push(current as Text);
      }
      current = walker.nextNode();
    }
    let hitCounter = 0;
    const activeInChapter = activeHit && activeHit.chapter === index ? activeHit.indexInChapter : -1;
    for (const node of textNodes) {
      const text = node.nodeValue ?? '';
      const lower = text.toLowerCase();
      const frag = document.createDocumentFragment();
      let cursor = 0;
      while (cursor < text.length) {
        const found = lower.indexOf(qLower, cursor);
        if (found === -1) {
          frag.appendChild(document.createTextNode(text.slice(cursor)));
          break;
        }
        if (found > cursor) frag.appendChild(document.createTextNode(text.slice(cursor, found)));
        const mark = document.createElement('mark');
        mark.className = `slack-find-hit${hitCounter === activeInChapter ? ' slack-find-hit--active' : ''}`;
        mark.dataset.findHit = String(hitCounter);
        mark.textContent = text.slice(found, found + q.length);
        frag.appendChild(mark);
        hitCounter += 1;
        cursor = found + q.length;
      }
      node.parentNode?.replaceChild(frag, node);
    }
  }, [html, findOpen, findQuery, index, activeHit, prefs.layout]);

  // 跨章跳转或搜索词变化后聚焦对应高亮
  useEffect(() => {
    if (!findOpen || !findQuery.trim()) return;
    if (pendingFocusHit.current !== null) {
      const target = pendingFocusHit.current;
      pendingFocusHit.current = null;
      focusFindMark(target);
    } else if (activeHit && activeHit.chapter === index) {
      focusFindMark(activeHit.indexInChapter);
    }
  }, [findOpen, findQuery, index, activeHit, focusFindMark]);

  useEffect(() => {
    if (!displayOpen) return;
    const close = (event: PointerEvent) => {
      if (event.target instanceof Node && aaPanel.current?.contains(event.target)) return;
      setDisplayOpen(false);
    };
    window.addEventListener('pointerdown', close, true);
    return () => window.removeEventListener('pointerdown', close, true);
  }, [displayOpen]);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      // 拦截 Ctrl+F / Cmd+F，避免破坏双栏分页 translateX 布局
      if ((event.ctrlKey || event.metaKey) && !event.altKey && (event.key === 'f' || event.key === 'F')) {
        event.preventDefault();
        event.stopPropagation();
        setFindOpen(true);
        if (immersive) onImmersiveChange?.(false);
        window.requestAnimationFrame(() => findInputRef.current?.select());
        return;
      }
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'Escape') {
        if (findOpen) {
          event.preventDefault();
          event.stopPropagation();
          setFindOpen(false);
          return;
        }
        if (displayOpen) {
          event.preventDefault();
          event.stopPropagation();
          setDisplayOpen(false);
          return;
        }
        if (tocOpen) {
          event.preventDefault();
          event.stopPropagation();
          setTocOpen(false);
          return;
        }
        if (immersive) {
          event.preventDefault();
          event.stopPropagation();
          onImmersiveChange?.(false);
          return;
        }
        return;
      }
      const target = event.target as HTMLElement | null;
      if (target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)) return;
      if (event.key === 'ArrowRight' || event.key === 'PageDown') {
        event.preventDefault();
        turnPage(1);
      } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        event.preventDefault();
        turnPage(-1);
      } else if (event.key === 't' || event.key === 'T') {
        setTocOpen((value) => !value);
      } else if (event.key === 'f' || event.key === 'F') {
        event.preventDefault();
        onImmersiveChange?.(!immersive);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [active, turnPage, displayOpen, tocOpen, findOpen, immersive, onImmersiveChange]);

  const paragraphs = useMemo(
    () => (chapter?.text ?? '').split(/\n+/).map((line) => line.trim()).filter(Boolean),
    [chapter],
  );

  const tocEntries = useMemo(() => {
    const keyword = tocQuery.trim().toLowerCase();
    const mapped = chapters.map((entry, order) => ({ entry, order }));
    const filtered = keyword
      ? mapped.filter(({ entry, order }) => `${order + 1} ${entry.title}`.toLowerCase().includes(keyword))
      : mapped;
    return tocReversed ? [...filtered].reverse() : filtered;
  }, [chapters, tocQuery, tocReversed]);

  const overall = Math.min(1, (index + scrollRatio) / Math.max(chapters.length, 1));
  const htmlHasHeading = /^\s*<h[1-6][\s>]/i.test(html);
  const activeQuery = findOpen ? findQuery.trim() : '';
  const activeHitInChapter = activeHit && activeHit.chapter === index ? activeHit.indexInChapter : -1;

  const renderArticle = (translateX?: number, widthPx?: number) => {
    let runningHitOffset = 0;
    return (
      <article
        className="slack-prose"
        style={{
          fontSize: `${prefs.fontSize}px`,
          lineHeight: prefs.lineHeight,
          fontFamily: FONT_STACK[prefs.font],
          ...(translateX !== undefined ? { transform: `translateX(-${translateX}px)` } : {}),
          ...(widthPx !== undefined ? { maxWidth: `${widthPx}px` } : {}),
        }}
      >
        <header className={`slack-prose__head${htmlHasHeading ? ' slack-prose__head--compact' : ''}`}>
          <small>{item.title}{item.serial ? ' · 连载' : ''}</small>
          {htmlHasHeading ? null : <h2>{chapter?.title ?? '正文'}</h2>}
        </header>
        {loadingChapter === index ? (
          <p className="slack-loading" role="status">正在加载本章…</p>
        ) : chapterError ? (
          <div className="slack-chapter-error" role="alert">
            <p>{chapterError}</p>
            <Button
              variant="primary"
              onClick={() => {
                setChapterError('');
                setRetryToken((value) => value + 1);
              }}
            >
              重试
            </Button>
          </div>
        ) : html ? (
          <div className="slack-prose__html" dangerouslySetInnerHTML={{ __html: html }} />
        ) : (
          <div className="slack-prose__text">
            {paragraphs.map((paragraph, order) => {
              const { nodes, count } = activeQuery
                ? highlightParagraph(paragraph, activeQuery, runningHitOffset, activeHitInChapter)
                : { nodes: paragraph, count: 0 };
              runningHitOffset += count;
              return <p key={`${index}-${order}`}>{nodes}</p>;
            })}
            {!paragraphs.length ? <p className="slack-muted">这一章没有内容。</p> : null}
          </div>
        )}
        <footer className="slack-prose__foot">
          {index < chapters.length - 1 ? (
            <Button variant="primary" onClick={() => go(1)}>
              继续阅读下一章 <Icon name="right" size={14} />
            </Button>
          ) : item.serial ? (
            <span>— 已是最新一章 —</span>
          ) : (
            <span>— 全书完 —</span>
          )}
        </footer>
      </article>
    );
  };

  const toolbarControls = (
    <div className={`slack-reader-controls${headerSlot ? ' slack-reader-controls--inline' : ''}`}>
      <Button
        size="sm"
        className={tocOpen ? 'active' : ''}
        onClick={() => setTocOpen((value) => !value)}
        aria-expanded={tocOpen}
        title="目录与书签（T）"
      >
        <Icon name="menu" size={14} /> 目录
      </Button>
      {onRefreshToc ? (
        <Button size="sm" disabled={refreshTocBusy} onClick={() => void refreshToc()}>
          {refreshTocBusy ? '更新中…' : '更新目录'}
        </Button>
      ) : null}
      {tocMessage ? <span className="slack-reader-toolbar__notice">{tocMessage}</span> : null}
      <div className="slack-reader-toolbar__nav">
        <Button size="sm" disabled={index <= 0} onClick={() => go(-1)} title="上一章">
          <Icon name="left" size={13} />
        </Button>
        <span>{index + 1} / {chapters.length}</span>
        <Button size="sm" disabled={index >= chapters.length - 1} onClick={() => go(1)} title="下一章">
          <Icon name="right" size={13} />
        </Button>
      </div>
      <IconButton
        size="sm"
        icon="star"
        className={currentBookmark ? 'active' : ''}
        onClick={toggleBookmark}
        title={currentBookmark ? '取消当前书签' : '添加书签'}
        label={currentBookmark ? '取消当前书签' : '添加书签'}
      />
      <IconButton
        size="sm"
        icon="search"
        className={findOpen ? 'active' : ''}
        onClick={() => {
          setFindOpen((v) => !v);
          window.requestAnimationFrame(() => findInputRef.current?.focus());
        }}
        title="章内 / 全书查找（Ctrl+F）"
        label="查找正文"
      />
      {onImmersiveChange ? (
        <IconButton
          size="sm"
          icon={immersive ? 'minimize' : 'expand'}
          className={immersive ? 'active' : ''}
          onClick={() => onImmersiveChange(!immersive)}
          title="沉浸阅读（F 或点击正文中央）"
          label="切换沉浸阅读"
        />
      ) : null}
      <div className="slack-aa" ref={aaPanel}>
        <Button
          size="sm"
          className={displayOpen ? 'active' : ''}
          aria-expanded={displayOpen}
          aria-haspopup="dialog"
          title="排版与主题"
          onClick={() => setDisplayOpen((value) => !value)}
        >
          Aa
        </Button>
        {displayOpen ? (
          <div className="slack-aa__panel" role="dialog" aria-label="排版设置">
            <div className="slack-aa__row">
              <span className="slack-aa__label">阅读模式</span>
              <Segmented<ReadingLayout>
                ariaLabel="阅读模式"
                className="slack-seg"
                value={prefs.layout}
                onChange={(layout) => setPrefs((current) => ({ ...current, layout }))}
                options={[
                  { value: 'paged', label: '翻页' },
                  { value: 'scroll', label: '纵向滚动' },
                ]}
              />
            </div>
            {prefs.layout === 'paged' ? (
              <div className="slack-aa__row">
                <span className="slack-aa__label">分栏（窄屏自动单栏）</span>
                <Segmented<ColumnMode>
                  ariaLabel="分栏模式"
                  className="slack-seg"
                  value={prefs.columns}
                  onChange={(columns) => setPrefs((current) => ({ ...current, columns }))}
                  options={[
                    { value: 'auto', label: '自动' },
                    { value: '1', label: '单栏' },
                    { value: '2', label: '双栏' },
                  ]}
                />
              </div>
            ) : (
              <div className="slack-aa__row">
                <span className="slack-aa__label">自动滚屏（滚轮/点击即停）</span>
                <div className="slack-seg" role="group" aria-label="自动滚屏速度">
                  {([0, 1, 2, 3, 4, 5] as const).map((speed) => (
                    <button
                      key={speed}
                      type="button"
                      className={autoScrollSpeed === speed ? 'active' : ''}
                      onClick={() => setAutoScrollSpeed(speed)}
                    >
                      {speed === 0 ? '关' : `${speed}档`}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="slack-aa__row">
              <span className="slack-aa__label">字体</span>
              <Segmented<FontChoice>
                ariaLabel="正文字体"
                className="slack-seg"
                value={prefs.font}
                onChange={(font) => setPrefs((current) => ({ ...current, font }))}
                options={[
                  { value: 'serif', label: '宋体' },
                  { value: 'sans', label: '黑体' },
                  { value: 'kai', label: '楷体' },
                  { value: 'mono', label: '等宽' },
                ]}
              />
            </div>
            <div className="slack-aa__row">
              <span className="slack-aa__label">字号</span>
              <div className="slack-font-control" role="group" aria-label="正文字号">
                <button
                  type="button"
                  title="减小字号"
                  aria-label="减小字号"
                  disabled={prefs.fontSize <= 15}
                  onClick={() => setPrefs((current) => ({ ...current, fontSize: Math.max(15, current.fontSize - 1) }))}
                >
                  A−
                </button>
                <input
                  type="range"
                  min="15"
                  max="34"
                  step="1"
                  value={prefs.fontSize}
                  aria-label="正文字号"
                  aria-valuetext={`${prefs.fontSize} 像素`}
                  onChange={(event) => setPrefs((current) => ({ ...current, fontSize: Number(event.target.value) }))}
                />
                <output>{prefs.fontSize}px</output>
                <button
                  type="button"
                  title="增大字号"
                  aria-label="增大字号"
                  disabled={prefs.fontSize >= 34}
                  onClick={() => setPrefs((current) => ({ ...current, fontSize: Math.min(34, current.fontSize + 1) }))}
                >
                  A<Icon name="plus" size={11} />
                </button>
              </div>
            </div>
            <div className="slack-aa__row">
              <span className="slack-aa__label">行距</span>
              <div className="slack-seg" role="group" aria-label="行距">
                {LINE_HEIGHTS.map((value) => (
                  <button
                    key={value}
                    type="button"
                    className={prefs.lineHeight === value ? 'active' : ''}
                    onClick={() => setPrefs((current) => ({ ...current, lineHeight: value }))}
                  >
                    {value.toFixed(1)}
                  </button>
                ))}
              </div>
            </div>
            <div className="slack-aa__row">
              <span className="slack-aa__label">版心</span>
              <div className="slack-seg" role="group" aria-label="版心宽度">
                {WIDTHS.map((value) => (
                  <button
                    key={value}
                    type="button"
                    className={prefs.width === value ? 'active' : ''}
                    onClick={() => setPrefs((current) => ({ ...current, width: value }))}
                  >
                    {WIDTH_LABEL[value]}
                  </button>
                ))}
              </div>
            </div>
            <div className="slack-aa__row">
              <span className="slack-aa__label">主题{stealth ? '（低调模式跟随主站）' : ''}</span>
              <div className="slack-seg" role="group" aria-label="阅读主题">
                {MODES.map((value) => (
                  <button
                    key={value}
                    type="button"
                    className={effectiveMode === value ? 'active' : ''}
                    disabled={stealth && value !== 'plain'}
                    onClick={() => setPrefs((current) => ({ ...current, mode: value }))}
                  >
                    {MODE_LABEL[value]}
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );

  return (
    <div className={`slack-novel slack-novel--${effectiveMode}${immersive ? ' slack-novel--immersive' : ''}`}>
      {headerSlot ? createPortal(toolbarControls, headerSlot) : (
        <div className="slack-reader-toolbar">{toolbarControls}</div>
      )}

      <div className="slack-novel__body">
        {findOpen ? (
          <div className="slack-findbar" role="search" aria-label="正文查找">
            <input
              ref={findInputRef}
              type="text"
              value={findQuery}
              placeholder="查找正文…"
              aria-label="查找关键词"
              onChange={(event) => {
                setFindQuery(event.target.value);
                setFindCursor(0);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  goToHit(safeFindCursor + (event.shiftKey ? -1 : 1));
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  setFindOpen(false);
                }
              }}
            />
            <div className="slack-findbar__scope">
              <button
                type="button"
                className={findScope === 'chapter' ? 'active' : ''}
                onClick={() => { setFindScope('chapter'); setFindCursor(0); }}
              >
                本章
              </button>
              <button
                type="button"
                className={findScope === 'book' ? 'active' : ''}
                onClick={() => { setFindScope('book'); setFindCursor(0); }}
              >
                全书
              </button>
            </div>
            <span className="slack-findbar__count">
              {findQuery.trim()
                ? findHits.length
                  ? `${safeFindCursor + 1} / ${findHits.length}`
                  : '无结果'
                : ''}
            </span>
            <IconButton
              size="sm"
              icon="up"
              disabled={!findHits.length}
              onClick={() => goToHit(safeFindCursor - 1)}
              label="上一处"
            />
            <IconButton
              size="sm"
              icon="down"
              disabled={!findHits.length}
              onClick={() => goToHit(safeFindCursor + 1)}
              label="下一处"
            />
            <IconButton size="sm" icon="x" onClick={() => setFindOpen(false)} label="关闭查找" />
          </div>
        ) : null}

        {tocOpen ? (
          <>
            <div className="slack-toc__scrim" onClick={() => setTocOpen(false)} />
            <aside className="slack-toc" aria-label="目录与书签">
              <header>
                <div className="slack-toc__tabs" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tocTab === 'toc'}
                    className={tocTab === 'toc' ? 'active' : ''}
                    onClick={() => setTocTab('toc')}
                  >
                    目录 ({chapters.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tocTab === 'bookmarks'}
                    className={tocTab === 'bookmarks' ? 'active' : ''}
                    onClick={() => setTocTab('bookmarks')}
                  >
                    书签 ({bookmarks.length})
                  </button>
                </div>
                <div className="slack-toc__head-actions">
                  {tocTab === 'toc' ? (
                    <Button size="sm" variant="ghost" onClick={() => setTocReversed((v) => !v)} title="切换正序 / 倒序">
                      {tocReversed ? '倒序' : '正序'}
                    </Button>
                  ) : null}
                  <IconButton size="sm" icon="x" onClick={() => setTocOpen(false)} label="收起目录" />
                </div>
              </header>
              {tocTab === 'toc' ? (
                <>
                  {chapters.length > 12 ? (
                    <div className="slack-toc__search">
                      <SearchInput
                        value={tocQuery}
                        onChange={setTocQuery}
                        placeholder="筛选章节名或序号…"
                        aria-label="搜索章节"
                      />
                    </div>
                  ) : null}
                  <div className="slack-toc__list">
                    {tocEntries.map(({ entry, order }) => {
                      const activeItem = order === index;
                      return (
                        <button
                          key={`${order}-${entry.title}`}
                          ref={activeItem ? activeTocRef : undefined}
                          type="button"
                          className={activeItem ? 'active' : ''}
                          onClick={() => jumpToChapter(order, 0)}
                        >
                          <span>{String(order + 1).padStart(2, '0')}</span>
                          {entry.title}
                        </button>
                      );
                    })}
                    {!tocEntries.length ? <p className="slack-toc__empty">没有匹配章节</p> : null}
                  </div>
                </>
              ) : (
                <div className="slack-toc__list slack-bookmarks">
                  {bookmarks.length ? (
                    bookmarks.map((bm) => (
                      <div key={bm.id} className="slack-bookmark-item">
                        <button
                          type="button"
                          className="slack-bookmark-item__go"
                          onClick={() => jumpToChapter(bm.chapter, bm.scroll)}
                        >
                          <strong>{bm.chapterTitle}</strong>
                          <small>{Math.round(bm.scroll * 100)}% · {bm.excerpt || '书签位置'}</small>
                        </button>
                        <IconButton
                          size="sm"
                          icon="x"
                          onClick={() => removeBookmark(bm.id)}
                          label="删除书签"
                        />
                      </div>
                    ))
                  ) : (
                    <p className="slack-toc__empty">暂无书签，点击顶栏星标即可收藏当前阅读位置。</p>
                  )}
                </div>
              )}
            </aside>
          </>
        ) : null}

        {prefs.layout === 'scroll' ? (
          <div
            ref={verticalScrollRef}
            className="slack-reader-scroll slack-reader-scroll--vertical"
            onWheel={() => { if (autoScrollSpeed) setAutoScrollSpeed(0); }}
            onTouchStart={() => { if (autoScrollSpeed) setAutoScrollSpeed(0); }}
            onClick={(event) => {
              if (autoScrollSpeed) {
                setAutoScrollSpeed(0);
                return;
              }
              if ((event.target as Element).closest('a, button, input, select, textarea, summary, [role="button"]')) return;
              if (window.getSelection()?.toString()) return;
              const bounds = event.currentTarget.getBoundingClientRect();
              const position = (event.clientX - bounds.left) / bounds.width;
              if (position > 0.2 && position < 0.8) {
                onImmersiveChange?.(!immersive);
              }
            }}
            onScroll={(event) => {
              if (restoring.current) return;
              const el = event.currentTarget;
              const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
              const ratio = maxScroll > 0 ? Math.min(1, Math.max(0, el.scrollTop / maxScroll)) : 0;
              ratioRef.current = ratio;
              setScrollRatio(ratio);
              window.clearTimeout(scrollSaveTimer.current);
              scrollSaveTimer.current = window.setTimeout(() => {
                setProgress(indexRef.current, ratioRef.current);
              }, 240);
            }}
          >
            {renderArticle(undefined, prefs.width)}
          </div>
        ) : (
          <div
            className="slack-reader-scroll slack-reader-scroll--paged"
            onClick={(event) => {
              if (event.target !== event.currentTarget) return;
              const bounds = event.currentTarget.getBoundingClientRect();
              const position = (event.clientX - bounds.left) / bounds.width;
              if (position <= 0.2) turnPage(-1);
              else if (position >= 0.8) turnPage(1);
              else onImmersiveChange?.(!immersive);
            }}
          >
            <button
              type="button"
              className="slack-novel__edge slack-novel__edge--previous"
              aria-label="点击左侧，上一页"
              title="上一页"
              disabled={spread.page <= 0 && index <= 0}
              onClick={() => turnPage(-1)}
            >
              <span aria-hidden="true"><Icon name="left" size={24} /></span>
            </button>
            <button
              type="button"
              className="slack-novel__edge slack-novel__edge--next"
              aria-label="点击右侧，下一页"
              title="下一页"
              disabled={spread.page >= spread.count - 1 && index >= chapters.length - 1}
              onClick={() => turnPage(1)}
            >
              <span aria-hidden="true"><Icon name="right" size={24} /></span>
            </button>
            <div
              className={`slack-novel__pages${effectiveColumns === 1 ? ' slack-novel__pages--single' : ''}`}
              ref={scrollRef}
              style={{ maxWidth: `${effectiveColumns === 1 ? prefs.width : prefs.width * 2}px` }}
              onClick={(event) => {
                if ((event.target as Element).closest('a, button, input, select, textarea, summary, [role="button"]')) return;
                if (window.getSelection()?.toString()) return;
                const bounds = event.currentTarget.getBoundingClientRect();
                const position = (event.clientX - bounds.left) / bounds.width;
                if (position <= 0.2) turnPage(-1);
                else if (position >= 0.8) turnPage(1);
                else onImmersiveChange?.(!immersive);
              }}
              onWheel={(event) => {
                const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
                if (event.ctrlKey || Math.abs(delta) < 12 || Date.now() - wheelTime.current < 420) return;
                wheelTime.current = Date.now();
                turnPage(delta > 0 ? 1 : -1);
              }}
              onTouchStart={(event) => {
                const touch = event.touches[0];
                touchStart.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
              }}
              onTouchEnd={(event) => {
                const start = touchStart.current;
                const touch = event.changedTouches[0];
                touchStart.current = null;
                if (!start || !touch) return;
                const dx = touch.clientX - start.x;
                if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(touch.clientY - start.y)) turnPage(dx < 0 ? 1 : -1);
              }}
            >
              {renderArticle(spread.page * spread.step)}
              {pageTurn && effectiveColumns === 2 ? (
                <div
                  className={`slack-book-turn slack-book-turn--${pageTurn.direction > 0 ? 'next' : 'previous'}`}
                  aria-hidden="true"
                  ref={(node) => { node?.setAttribute('inert', ''); }}
                >
                  <div className="slack-book-turn__stationary">{renderArticle(pageTurn.from * spread.step)}</div>
                  <div className="slack-book-turn__leaf" onAnimationEnd={(event) => {
                    if (event.target === event.currentTarget) finishTurn();
                  }}>
                    <div className="slack-book-turn__face slack-book-turn__face--front">
                      <div className="slack-book-turn__spread">{renderArticle(pageTurn.from * spread.step)}</div>
                    </div>
                    <div className="slack-book-turn__face slack-book-turn__face--back">
                      <div className="slack-book-turn__spread">{renderArticle(pageTurn.to * spread.step)}</div>
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        )}

        {autoScrollSpeed > 0 && prefs.layout === 'scroll' ? (
          <div className="slack-autoscroll-pill" role="status">
            <span>自动滚屏 · {autoScrollSpeed} 档</span>
            <button type="button" onClick={() => setAutoScrollSpeed(0)}>暂停</button>
          </div>
        ) : null}
      </div>

      <footer className="slack-novel__footer" aria-label="阅读翻页与进度">
        <div className="slack-novel__footer-progress" aria-hidden="true">
          <span style={{ width: `${Math.round(overall * 100)}%` }} />
        </div>
        <span className="slack-novel__footer-chapter" title={chapter?.title ?? ''}>{chapter?.title ?? ''}</span>
        <div className="slack-novel__footer-nav">
          <Button size="sm" disabled={prefs.layout === 'paged' ? (spread.page <= 0 && index <= 0) : index <= 0} onClick={() => prefs.layout === 'scroll' ? go(-1) : turnPage(-1)} aria-label={prefs.layout === 'scroll' ? '上一章' : '上一页'}>
            <Icon name="left" size={13} /> {prefs.layout === 'scroll' ? '上一章' : '上一页'}
          </Button>
          <span aria-live="polite">
            {prefs.layout === 'scroll' ? `${index + 1} / ${chapters.length} 章` : `${spread.page + 1} / ${spread.count}`}
          </span>
          <Button size="sm" disabled={prefs.layout === 'paged' ? (spread.page >= spread.count - 1 && index >= chapters.length - 1) : index >= chapters.length - 1} onClick={() => prefs.layout === 'scroll' ? go(1) : turnPage(1)} aria-label={prefs.layout === 'scroll' ? '下一章' : '下一页'}>
            {prefs.layout === 'scroll' ? '下一章' : '下一页'} <Icon name="right" size={13} />
          </Button>
        </div>
        <span className="slack-novel__footer-percent">{Math.round(overall * 100)}%</span>
      </footer>
    </div>
  );
}
