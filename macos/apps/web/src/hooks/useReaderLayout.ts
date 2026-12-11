import { useCallback, useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, RefObject } from 'react';
import { STORAGE_KEYS } from '../lib/storage';
import { useFullscreen } from './useFullscreen';

export type ReadingMode = 'source' | 'parallel' | 'translation';
export type FocusEdge = 'top' | 'left' | 'right' | null;

function readPanelWidth(name: string, fallback: number): number {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEYS.readerPanels) ?? '{}')[name];
    return typeof value === 'number' && Number.isFinite(value) && value >= 48 && value <= 2000 ? value : fallback;
  } catch {
    return fallback;
  }
}

function readReaderNumber(name: string, fallback: number, min: number, max: number): number {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEYS.readerLayout) ?? '{}')[name];
    return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : fallback;
  } catch {
    return fallback;
  }
}

export interface UseReaderLayoutOptions {
  epub: boolean;
  readerRoot: RefObject<HTMLDivElement | null>;
  readerToolbar: RefObject<HTMLElement | null>;
  panelRoot: RefObject<HTMLDivElement | null>;
  panes: RefObject<HTMLDivElement | null>;
}

export function useReaderLayout({
  epub,
  readerRoot,
  readerToolbar,
  panelRoot,
  panes,
}: UseReaderLayoutOptions) {
  const [leftOpen, setLeftOpen] = useState(() => window.innerWidth >= 1000);
  // AI 助教栏默认收起（原先宽窗口自动展开）：要问再开，阅读面留给原文。
  const [rightOpen, setRightOpen] = useState(false);
  const [splitOpen, setSplitOpen] = useState(false);
  const [swapped, setSwapped] = useState(false);
  const [divider, setDivider] = useState(() => readReaderNumber('divider', 50, 5, 95));
  const [sourceZoom, setSourceZoom] = useState(() => readReaderNumber('sourceZoom', 1, 0.5, 3));
  const [translatedZoom, setTranslatedZoom] = useState(() => readReaderNumber('translatedZoom', 1, 0.5, 3));
  const [focusMode, setFocusMode] = useState(false);
  const [focusEdge, setFocusEdge] = useState<FocusEdge>(null);
  const [leftWidth, setLeftWidth] = useState(() => readPanelWidth('toc', 220));
  const [rightWidth, setRightWidth] = useState(() => readPanelWidth('assistant', 440));
  const [splitWidth, setSplitWidth] = useState(() => readPanelWidth('split', 480));
  const [panelSpace, setPanelSpace] = useState(window.innerWidth);
  const [pillIdle, setPillIdle] = useState(false);

  const { isFullscreen, enterFullscreen, exitFullscreen } = useFullscreen(readerRoot);
  const wasFullscreen = useRef(false);
  const pillIdleTimer = useRef<number | undefined>(undefined);
  const dragCleanup = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!panelRoot.current) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setPanelSpace(entry.contentRect.width);
    });
    observer.observe(panelRoot.current);
    return () => observer.disconnect();
  }, [panelRoot]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.readerPanels, JSON.stringify({ toc: leftWidth, assistant: rightWidth, split: splitWidth }));
    } catch { /* Storage may be disabled. */ }
  }, [leftWidth, rightWidth, splitWidth]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.readerLayout, JSON.stringify({ divider, sourceZoom, translatedZoom }));
    } catch { /* The layout still applies for this session. */ }
  }, [divider, sourceZoom, translatedZoom]);

  const leaveFocus = useCallback(() => {
    setFocusMode(false);
    setFocusEdge(null);
    void exitFullscreen();
  }, [exitFullscreen]);

  const toggleFocus = useCallback(() => {
    if (focusMode) {
      leaveFocus();
      return;
    }
    setFocusMode(true);
    setFocusEdge(null);
    void enterFullscreen();
  }, [focusMode, leaveFocus, enterFullscreen]);

  useEffect(() => {
    if (wasFullscreen.current && !isFullscreen) {
      setFocusMode(false);
      setFocusEdge(null);
    }
    wasFullscreen.current = isFullscreen;
  }, [isFullscreen]);

  useEffect(() => {
    if (!focusMode) return;
    document.body.classList.add('reader-focus-active');
    return () => document.body.classList.remove('reader-focus-active');
  }, [focusMode]);

  useEffect(() => {
    const bump = () => {
      setPillIdle(false);
      window.clearTimeout(pillIdleTimer.current);
      pillIdleTimer.current = window.setTimeout(() => setPillIdle(true), 2200);
    };
    bump();
    const el = readerRoot.current;
    el?.addEventListener('pointermove', bump, { passive: true });
    el?.addEventListener('wheel', bump, { passive: true });
    el?.addEventListener('keydown', bump, { passive: true });
    return () => {
      window.clearTimeout(pillIdleTimer.current);
      el?.removeEventListener('pointermove', bump);
      el?.removeEventListener('wheel', bump);
      el?.removeEventListener('keydown', bump);
    };
  }, [readerRoot]);

  useEffect(() => {
    const onToggleSidebar = () => {
      if (focusMode) {
        setFocusEdge((prev) => (prev === 'left' ? null : 'left'));
        return;
      }
      setLeftOpen((prev) => !prev);
    };
    const onToggleInspector = () => {
      if (focusMode) {
        setFocusEdge((prev) => (prev === 'right' ? null : 'right'));
        return;
      }
      setRightOpen((prev) => !prev);
    };
    window.addEventListener('readx-toggle-sidebar', onToggleSidebar);
    window.addEventListener('readx-toggle-inspector', onToggleInspector);
    return () => {
      window.removeEventListener('readx-toggle-sidebar', onToggleSidebar);
      window.removeEventListener('readx-toggle-inspector', onToggleInspector);
    };
  }, [focusMode]);

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        toggleFocus();
      }
    };
    window.addEventListener('keydown', shortcut, true);
    return () => window.removeEventListener('keydown', shortcut, true);
  }, [toggleFocus]);

  useEffect(() => {
    if (!readerToolbar.current || !readerRoot.current) return;
    const update = () => readerRoot.current?.style.setProperty('--reader-toolbar-height', `${readerToolbar.current?.offsetHeight ?? 64}px`);
    const observer = new ResizeObserver(update);
    observer.observe(readerToolbar.current);
    update();
    return () => observer.disconnect();
  }, [readerRoot, readerToolbar]);

  useEffect(() => () => dragCleanup.current?.(), []);

  const actualLeftOpen = focusMode ? focusEdge === 'left' : leftOpen;
  const actualRightOpen = focusMode ? focusEdge === 'right' : rightOpen;
  const desiredLeft = !focusMode && leftOpen ? leftWidth : 0;
  const desiredRight = !focusMode && rightOpen ? rightWidth : 0;
  const desiredSplit = !focusMode && splitOpen && !epub ? splitWidth : 0;
  const panelScale = Math.min(1, Math.max(0, panelSpace - 252) / (desiredLeft + desiredRight + desiredSplit || 1));
  const visibleLeft = desiredLeft * panelScale;
  const visibleRight = desiredRight * panelScale;
  const visibleSplit = desiredSplit * panelScale;
  const focusLeftWidth = Math.min(leftWidth, Math.max(0, panelSpace - 64));
  const focusRightWidth = Math.min(rightWidth, Math.max(0, panelSpace - 64));

  const resizeLeft = useCallback((value: number) => {
    const next = Math.max(0, Math.min(value, panelSpace - visibleRight - visibleSplit - 252));
    setLeftOpen(next >= 48);
    if (next >= 48) setLeftWidth(next);
  }, [panelSpace, visibleRight, visibleSplit]);

  const resizeRight = useCallback((value: number) => {
    const next = Math.max(0, Math.min(value, panelSpace - visibleLeft - visibleSplit - 252));
    setRightOpen(next >= 48);
    if (next >= 48) setRightWidth(next);
  }, [panelSpace, visibleLeft, visibleSplit]);

  const resizeSplit = useCallback((value: number) => {
    const next = Math.max(260, Math.min(value, panelSpace - visibleLeft - visibleRight - 252));
    setSplitWidth(next);
  }, [panelSpace, visibleLeft, visibleRight]);

  const startDividerDrag = useCallback((event: ReactPointerEvent) => {
    event.preventDefault();
    const bounds = panes.current?.getBoundingClientRect();
    if (!bounds) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const move = (next: PointerEvent) => {
      const ratio = Math.min(95, Math.max(5, ((next.clientX - bounds.left) / bounds.width) * 100));
      setDivider(swapped ? 100 - ratio : ratio);
    };
    const stop = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      dragCleanup.current = null;
    };
    dragCleanup.current?.();
    dragCleanup.current = stop;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
  }, [panes, swapped]);

  const handleFocusPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!focusMode || event.pointerType === 'touch') return;
    if (focusEdge === 'top' && readerToolbar.current?.querySelector('.reader-tool-menu')) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    if (y <= 10) setFocusEdge('top');
    else if (x <= 10) setFocusEdge('left');
    else if (x >= bounds.width - 10) setFocusEdge('right');
    else if (focusEdge === 'top' && y <= (readerToolbar.current?.offsetHeight ?? 64) + 56) return;
    else if (focusEdge === 'left' && x <= focusLeftWidth + 12) return;
    else if (focusEdge === 'right' && x >= bounds.width - focusRightWidth - 12) return;
    else if (
      !(event.target as Element).closest('input, textarea, select')
      && !readerRoot.current?.querySelector('.reader-sidebar:focus-within, .assistant-sidebar:focus-within')
    ) {
      setFocusEdge(null);
    }
  }, [focusMode, focusEdge, focusLeftWidth, focusRightWidth, readerRoot, readerToolbar]);

  return {
    leftOpen,
    setLeftOpen,
    rightOpen,
    setRightOpen,
    splitOpen,
    setSplitOpen,
    swapped,
    setSwapped,
    divider,
    setDivider,
    sourceZoom,
    setSourceZoom,
    translatedZoom,
    setTranslatedZoom,
    focusMode,
    focusEdge,
    setFocusEdge,
    leaveFocus,
    toggleFocus,
    leftWidth,
    setLeftWidth,
    rightWidth,
    setRightWidth,
    splitWidth,
    setSplitWidth,
    actualLeftOpen,
    actualRightOpen,
    visibleLeft,
    visibleRight,
    visibleSplit,
    focusLeftWidth,
    focusRightWidth,
    pillIdle,
    resizeLeft,
    resizeRight,
    resizeSplit,
    startDividerDrag,
    handleFocusPointerMove,
  };
}
