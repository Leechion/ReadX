import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import {
  SHIP_SVG_PATHS,
  clampNum,
  createSailingShipController,
  easeInOutCubic,
  mountSailingToc,
  type SailingRouteGeometry,
  type SailingShipController,
  type SailingTocOptions,
  type SailingTocSection,
} from './SailingTocEngine';

export interface SailingTocProps {
  height?: number;
  reducedMotion?: boolean;
  sections?: SailingTocSection[];
  className?: string;
}

/**
 * Standalone Sailing-Ship Table of Contents (1200x918 editorial reading demo).
 */
export function SailingToc({
  height,
  reducedMotion,
  sections,
  className = '',
}: SailingTocProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const instanceRef = useRef<ReturnType<typeof mountSailingToc> | null>(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const opts: SailingTocOptions = { height, reducedMotion, sections };
    const inst = mountSailingToc(el, opts);
    instanceRef.current = inst;
    return () => {
      inst.destroy();
      instanceRef.current = null;
    };
    // Remount only if sections dataset identity changes; height/reducedMotion update live below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sections]);

  useEffect(() => {
    instanceRef.current?.update({ height, reducedMotion });
  }, [height, reducedMotion]);

  return <div ref={hostRef} className={className} />;
}

export interface ReaderOutlineEntry {
  title: string;
  page: number;
  depth: number;
  y?: number;
}

export interface ReaderSailingOutlineProps {
  /** Heading label shown above the route (e.g. 'Contents' / 'PDF 目录' / '章节目录'). */
  headingLabel: string;
  /** Real paper outline items (or page fallback entries when no PDF outline exists). */
  items: ReaderOutlineEntry[];
  /** Current active index computed by ReaderScreen (used as fallback when scroll container is absent). */
  activeIndex: number;
  /** Reference to `.translation-panes` containing `.pdf-document-scroll` / `.epub-scroll`. */
  panesRef: RefObject<HTMLDivElement | null>;
  /** Called when the user selects an outline entry (syncs page state & non-continuous fallback). */
  onSelectEntry: (index: number, item: ReaderOutlineEntry) => void;
  /** Optional lightweight page sync while continuous scroll runs. */
  onSyncPage?: (page: number) => void;
  /** Optional reduced-motion override. */
  reducedMotion?: boolean;
  /** Whether this outline is currently open/visible (pauses work when sidebar collapses). */
  open?: boolean;
  /** Optional indexing status notice at the bottom of the sidebar. */
  indexingStatus?: string | null;
}

const SIDEBAR_BASE_X = 16;
const SIDEBAR_BEND_X = 38;
const SIDEBAR_BEND_HALF = 42;
const SIDEBAR_CTRL_HALF = 22;
const SIDEBAR_SHIP_SIZE = 48;
const ROUTE_TOP_PAD = 14;
const ROUTE_BOTTOM_PAD = 18;

/**
 * Live Sailing-Ship Outline wired directly into ReadX's Reader left sidebar.
 * Features the exact 11-path inline SVG ship, dual expanding water ripples,
 * dynamically curving dashed route, semi-implicit Euler spring physics,
 * and continuous real-time scroll-velocity steering within long paper sections.
 */
export function ReaderSailingOutline({
  headingLabel,
  items,
  activeIndex: externalActiveIndex,
  panesRef,
  onSelectEntry,
  onSyncPage,
  reducedMotion,
  open = true,
  indexingStatus,
}: ReaderSailingOutlineProps) {
  const scrollWrapRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const routePathRef = useRef<SVGPathElement>(null);
  const shipWrapRef = useRef<HTMLDivElement>(null);
  const ripple0Ref = useRef<SVGEllipseElement>(null);
  const ripple1Ref = useRef<SVGEllipseElement>(null);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const controllerRef = useRef<SailingShipController | null>(null);

  const [trackHeight, setTrackHeight] = useState(420);
  const [localActiveIndex, setLocalActiveIndex] = useState(() =>
    externalActiveIndex >= 0 ? externalActiveIndex : 0,
  );
  const activeIndexRef = useRef(localActiveIndex);
  activeIndexRef.current = localActiveIndex;

  const itemsRef = useRef(items);
  itemsRef.current = items;

  const jumpRafRef = useRef(0);
  const jumpLockIndexRef = useRef(-1);

  const getPaperScroller = useCallback((): HTMLElement | null => {
    const root = panesRef.current;
    if (!root) return null;
    return (
      root.querySelector<HTMLElement>('.publication-pane .pdf-document-scroll') ??
      root.querySelector<HTMLElement>('.publication-pane .epub-scroll') ??
      root.querySelector<HTMLElement>('.publication-pane .translation-document')
    );
  }, [panesRef]);

  const computeGeometry = useCallback((): SailingRouteGeometry => {
    const track = trackRef.current;
    const h = Math.max(track?.scrollHeight ?? trackHeight, 140);
    const topY = ROUTE_TOP_PAD;
    const bottomY = Math.max(topY + 48, h - ROUTE_BOTTOM_PAD);
    const minC = Math.min(bottomY - 12, topY + Math.min(34, (bottomY - topY) * 0.25));
    const maxC = Math.max(minC, bottomY - Math.min(34, (bottomY - topY) * 0.25));
    return {
      baseX: SIDEBAR_BASE_X,
      bendX: SIDEBAR_BEND_X,
      bendHalf: SIDEBAR_BEND_HALF,
      ctrlHalf: SIDEBAR_CTRL_HALF,
      topY,
      bottomY,
      minC,
      maxC,
      shipSize: SIDEBAR_SHIP_SIZE,
    };
  }, [trackHeight]);

  const getButtonCenterY = useCallback((index: number): number => {
    const btn = buttonRefs.current[index];
    const track = trackRef.current;
    if (!btn || !track) return ROUTE_TOP_PAD + 34;
    const btnRect = btn.getBoundingClientRect();
    const trackRect = track.getBoundingClientRect();
    if (btnRect.height > 0 && trackRect.height > 0) {
      return btnRect.top - trackRect.top + btnRect.height / 2;
    }
    return btn.offsetTop + btn.offsetHeight / 2;
  }, []);

  const ensureButtonInView = useCallback((index: number) => {
    const wrap = scrollWrapRef.current;
    const btn = buttonRefs.current[index];
    if (!wrap || !btn) return;
    const wrapRect = wrap.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    if (wrapRect.height <= 0 || btnRect.height <= 0) return;
    const pad = 44;
    if (btnRect.top < wrapRect.top + pad) {
      wrap.scrollTop = Math.max(0, wrap.scrollTop - (wrapRect.top + pad - btnRect.top));
    } else if (btnRect.bottom > wrapRect.bottom - pad) {
      wrap.scrollTop += btnRect.bottom - (wrapRect.bottom - pad);
    }
  }, []);

  const commitActiveIndex = useCallback(
    (nextIndex: number, immediate = false) => {
      const clamped = clampNum(nextIndex, 0, Math.max(0, itemsRef.current.length - 1));
      if (clamped !== activeIndexRef.current) {
        activeIndexRef.current = clamped;
        setLocalActiveIndex(clamped);
      }
      controllerRef.current?.setTargetY(getButtonCenterY(clamped), immediate);
      if (!immediate) ensureButtonInView(clamped);
    },
    [ensureButtonInView, getButtonCenterY],
  );

  // Sync external active index when user navigates via toolbar/citations/EPUB chapters
  useEffect(() => {
    if (jumpLockIndexRef.current >= 0) return;
    if (externalActiveIndex >= 0 && externalActiveIndex < items.length) {
      commitActiveIndex(externalActiveIndex, false);
    }
  }, [externalActiveIndex, items.length, commitActiveIndex]);

  // Mount physics & SVG controller
  useEffect(() => {
    const wrap = scrollWrapRef.current;
    const routePath = routePathRef.current;
    const shipWrap = shipWrapRef.current;
    if (!wrap || !routePath || !shipWrap) return;

    const controller = createSailingShipController({
      container: wrap,
      routePathEl: routePath,
      shipWrapEl: shipWrap,
      rippleEls: [ripple0Ref.current, ripple1Ref.current],
      getScrollTop: () => getPaperScroller()?.scrollTop ?? 0,
      getGeometry: computeGeometry,
      reducedMotion,
    });
    controllerRef.current = controller;

    // Wait for layout & 2 frames before placing initial ship smoothly
    let alive = true;
    const syncInitial = () => {
      if (!alive) return;
      if (trackRef.current) {
        setTrackHeight(Math.max(trackRef.current.scrollHeight, 140));
      }
      controller.syncNow(getButtonCenterY(activeIndexRef.current));
    };
    const r1 = requestAnimationFrame(() => {
      requestAnimationFrame(syncInitial);
    });

    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            if (!alive || !trackRef.current) return;
            setTrackHeight(Math.max(trackRef.current.scrollHeight, 140));
            controller.syncNow(getButtonCenterY(activeIndexRef.current));
          })
        : null;
    if (trackRef.current) ro?.observe(trackRef.current);
    ro?.observe(wrap);

    return () => {
      alive = false;
      cancelAnimationFrame(r1);
      ro?.disconnect();
      controller.destroy();
      controllerRef.current = null;
    };
  }, [computeGeometry, getButtonCenterY, getPaperScroller, reducedMotion]);

  useEffect(() => {
    controllerRef.current?.setReducedMotion(reducedMotion);
  }, [reducedMotion]);

  // Recalculate route height & ship target whenever TOC items list changes (e.g. outline finishes loading)
  useEffect(() => {
    if (!trackRef.current) return;
    const r = requestAnimationFrame(() => {
      if (!trackRef.current) return;
      setTrackHeight(Math.max(trackRef.current.scrollHeight, 140));
      const idx = clampNum(activeIndexRef.current, 0, Math.max(0, items.length - 1));
      controllerRef.current?.syncNow(getButtonCenterY(idx));
    });
    return () => cancelAnimationFrame(r);
  }, [items, open, getButtonCenterY]);

  const cancelPaperJump = useCallback(() => {
    if (jumpRafRef.current) {
      cancelAnimationFrame(jumpRafRef.current);
      jumpRafRef.current = 0;
    }
    jumpLockIndexRef.current = -1;
  }, []);

  // Resolve real vertical pixel position of an outline item inside the continuous PDF scroll container
  const resolveHeadingScrollTop = useCallback(
    (scroller: HTMLElement, entry: ReaderOutlineEntry): number | null => {
      const slot = scroller.querySelector<HTMLElement>(`.pdf-page-slot[data-page="${entry.page}"]`);
      if (!slot) return null;
      const scrollerRect = scroller.getBoundingClientRect();
      const slotRect = slot.getBoundingClientRect();
      if (slotRect.height <= 0) return null;
      const yRatio = typeof entry.y === 'number' && Number.isFinite(entry.y) ? clampNum(entry.y, 0, 1) : 0;
      return slotRect.top - scrollerRect.top + scroller.scrollTop + yRatio * slotRect.height;
    },
    [],
  );

  // Detect active heading from real continuous PDF scroll (180px top reading anchor + bottom cap)
  const detectActiveFromPaperScroll = useCallback(
    (scroller: HTMLElement) => {
      controllerRef.current?.notifyScroll();
      if (jumpLockIndexRef.current >= 0) return;
      const list = itemsRef.current;
      if (!list.length) return;
      if (scroller.clientHeight <= 0 || scroller.clientWidth <= 0) return;

      const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      if (maxScroll > 16 && scroller.scrollTop >= maxScroll - 4) {
        if (activeIndexRef.current !== list.length - 1) {
          commitActiveIndex(list.length - 1);
        }
        return;
      }

      const anchorY = scroller.scrollTop + 180;
      let matched = 0;
      let measuredAny = false;
      for (let i = 0; i < list.length; i++) {
        const yPos = resolveHeadingScrollTop(scroller, list[i]!);
        if (yPos === null) continue;
        measuredAny = true;
        if (yPos <= anchorY) matched = i;
      }
      if (measuredAny && matched !== activeIndexRef.current) {
        commitActiveIndex(matched);
      }
    },
    [commitActiveIndex, resolveHeadingScrollTop],
  );

  // Bind scroll & interrupt listeners to the live paper scroll container (surviving mode switches)
  useEffect(() => {
    const panes = panesRef.current;
    if (!panes) return;

    let boundScroller: HTMLElement | null = null;
    const onScroll = () => {
      if (boundScroller) detectActiveFromPaperScroll(boundScroller);
    };
    const onInterrupt = () => {
      if (jumpLockIndexRef.current >= 0) {
        cancelPaperJump();
        if (boundScroller) detectActiveFromPaperScroll(boundScroller);
      }
    };
    const onKeyInterrupt = (e: KeyboardEvent) => {
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(e.key)) {
        onInterrupt();
      }
    };

    const detach = () => {
      if (!boundScroller) return;
      boundScroller.removeEventListener('scroll', onScroll);
      boundScroller.removeEventListener('wheel', onInterrupt);
      boundScroller.removeEventListener('touchstart', onInterrupt);
      boundScroller.removeEventListener('keydown', onKeyInterrupt);
      boundScroller = null;
    };

    const bindIfChanged = () => {
      const next = getPaperScroller();
      if (next === boundScroller) return;
      detach();
      boundScroller = next;
      if (!boundScroller) return;
      boundScroller.addEventListener('scroll', onScroll, { passive: true });
      boundScroller.addEventListener('wheel', onInterrupt, { passive: true });
      boundScroller.addEventListener('touchstart', onInterrupt, { passive: true });
      boundScroller.addEventListener('keydown', onKeyInterrupt);
      detectActiveFromPaperScroll(boundScroller);
    };

    bindIfChanged();
    const mo = new MutationObserver(bindIfChanged);
    mo.observe(panes, { childList: true, subtree: true });

    return () => {
      cancelPaperJump();
      mo.disconnect();
      detach();
    };
  }, [panesRef, getPaperScroller, detectActiveFromPaperScroll, cancelPaperJump]);

  const handleActivate = useCallback(
    (index: number, item: ReaderOutlineEntry) => {
      cancelPaperJump();
      const prefersReduced =
        typeof reducedMotion === 'boolean'
          ? reducedMotion
          : typeof window !== 'undefined' &&
            Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

      commitActiveIndex(index, prefersReduced);

      const scroller = getPaperScroller();
      const headingY = scroller ? resolveHeadingScrollTop(scroller, item) : null;

      // Continuous PDF smooth cubic easeInOut jump (duration clamp(0.65 + dist/4200, 0.65, 1.45)s)
      if (scroller && headingY !== null) {
        const targetTop = Math.max(0, headingY - 92);
        onSyncPage?.(item.page);
        if (prefersReduced) {
          scroller.scrollTop = targetTop;
          return;
        }
        const startTop = scroller.scrollTop;
        const dist = Math.abs(targetTop - startTop);
        if (dist < 2) return;
        const durMs = clampNum(0.65 + dist / 4200, 0.65, 1.45) * 1000;
        const t0 = performance.now();
        jumpLockIndexRef.current = index;
        const step = (now: number) => {
          if (jumpLockIndexRef.current !== index) return;
          const p = clampNum((now - t0) / durMs, 0, 1);
          scroller.scrollTop = startTop + (targetTop - startTop) * easeInOutCubic(p);
          controllerRef.current?.notifyScroll();
          if (p < 1) {
            jumpRafRef.current = requestAnimationFrame(step);
          } else {
            jumpRafRef.current = 0;
            jumpLockIndexRef.current = -1;
            onSyncPage?.(item.page);
          }
        };
        jumpRafRef.current = requestAnimationFrame(step);
        return;
      }

      // Fallback for EPUB or not-yet-measured PDF slots
      onSelectEntry(index, item);
    },
    [
      cancelPaperJump,
      commitActiveIndex,
      getPaperScroller,
      onSelectEntry,
      onSyncPage,
      reducedMotion,
      resolveHeadingScrollTop,
    ],
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
      let next = -1;
      if (event.key === 'ArrowDown') next = Math.min(items.length - 1, index + 1);
      else if (event.key === 'ArrowUp') next = Math.max(0, index - 1);
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = items.length - 1;
      if (next >= 0) {
        event.preventDefault();
        buttonRefs.current[next]?.focus();
      }
    },
    [items.length],
  );

  const routeBottomY = useMemo(
    () => Math.max(ROUTE_TOP_PAD + 48, trackHeight - ROUTE_BOTTOM_PAD),
    [trackHeight],
  );

  return (
    <div className="rx-sailing-outline">
      <div className="rx-sailing-outline__head">
        <span className="rx-sailing-outline__title">{headingLabel}</span>
      </div>
      <div className="rx-sailing-outline__scroll" ref={scrollWrapRef}>
        <nav
          className="rx-sailing-outline__track"
          ref={trackRef}
          aria-label="Table of contents"
        >
          {/* Dashed route curving around the live ship center */}
          <svg
            className="rx-sailing-outline__route"
            viewBox={`0 0 56 ${Math.max(trackHeight, 140)}`}
            width={56}
            height={Math.max(trackHeight, 140)}
            aria-hidden="true"
          >
            <path
              ref={routePathRef}
              className="rx-sailing-outline__route-line"
              d={`M${SIDEBAR_BASE_X} ${ROUTE_TOP_PAD} L${SIDEBAR_BASE_X} ${routeBottomY}`}
              fill="none"
              strokeWidth="1.1"
              strokeDasharray="3 3"
            />
            <circle
              className="rx-sailing-outline__route-node"
              cx={SIDEBAR_BASE_X}
              cy={ROUTE_TOP_PAD}
              r="3.5"
              strokeWidth="1.1"
            />
            <circle
              className="rx-sailing-outline__route-dot"
              cx={SIDEBAR_BASE_X}
              cy={ROUTE_TOP_PAD}
              r="1"
            />
            <circle
              className="rx-sailing-outline__route-node"
              cx={SIDEBAR_BASE_X}
              cy={routeBottomY}
              r="3.5"
              strokeWidth="1.1"
            />
            <circle
              className="rx-sailing-outline__route-dot"
              cx={SIDEBAR_BASE_X}
              cy={routeBottomY}
              r="1"
            />
          </svg>

          {/* Line-drawn sailing ship with dual expanding water ripples behind hull */}
          <div
            className="rx-sailing-outline__ship-wrap"
            ref={shipWrapRef}
            aria-hidden="true"
          >
            <svg
              className="rx-sailing-outline__ship-svg"
              viewBox="0 0 100 88"
              width={SIDEBAR_SHIP_SIZE}
              height={SIDEBAR_SHIP_SIZE}
            >
              <ellipse
                ref={ripple0Ref}
                className="rx-sailing-outline__ripple"
                cx="51"
                cy="79"
                rx="24"
                ry="6"
                fill="none"
                strokeWidth="0.65"
                opacity="0"
              />
              <ellipse
                ref={ripple1Ref}
                className="rx-sailing-outline__ripple"
                cx="51"
                cy="79"
                rx="45"
                ry="12.5"
                fill="none"
                strokeWidth="0.65"
                opacity="0"
              />
              {SHIP_SVG_PATHS.map((spec, idx) => (
                <path
                  key={idx}
                  d={spec.d}
                  className={
                    spec.strokeOnly
                      ? 'rx-sailing-outline__ship-stroke'
                      : 'rx-sailing-outline__ship-fill'
                  }
                  strokeWidth="1.1"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              ))}
            </svg>
          </div>

          {/* Interactive heading buttons */}
          <ul className="rx-sailing-outline__list">
            {items.map((item, index) => {
              const isActive = index === localActiveIndex;
              return (
                <li key={`${item.page}-${index}`} className="rx-sailing-outline__li">
                  <button
                    ref={(el) => {
                      buttonRefs.current[index] = el;
                    }}
                    type="button"
                    className="rx-sailing-outline__btn"
                    aria-current={isActive ? 'location' : undefined}
                    style={{
                      paddingLeft: item.depth > 0 ? Math.min(item.depth, 3) * 8 : undefined,
                    }}
                    onClick={(event) => {
                      handleActivate(index, item);
                      event.currentTarget.focus({ preventScroll: true });
                    }}
                    onKeyDown={(event) => handleKeyDown(event, index)}
                  >
                    {item.title}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>
      </div>
      {indexingStatus ? (
        <p className="rx-sailing-outline__status" role="status">
          {indexingStatus}
        </p>
      ) : null}
    </div>
  );
}

export default SailingToc;
