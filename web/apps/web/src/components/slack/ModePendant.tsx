import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { STORAGE_KEYS } from '../../lib/storage';
import { SkinMascot } from '../skin/SkinMascot';
import { DropdownPresence } from '../ui/DropdownMotion';
import { PENDANT_MASCOTS, usePendantMascot } from './pendantMascots';

export type WorkspaceMode = 'research' | 'slack';

const POSITION_KEY = `${STORAGE_KEYS.pendantPosition}-right-v2`;
const PENDANT_WIDTH = 68;
const EDGE_GAP = 8;
const DEFAULT_RIGHT_GAP = 10;

function clampLeft(left: number) {
  return Math.min(Math.max(left, EDGE_GAP), Math.max(EDGE_GAP, window.innerWidth - PENDANT_WIDTH - EDGE_GAP));
}

function readRightGap(): number {
  if (typeof window === 'undefined') return DEFAULT_RIGHT_GAP;
  const saved = Number(window.localStorage.getItem(POSITION_KEY));
  return Number.isFinite(saved) && saved >= EDGE_GAP ? saved : DEFAULT_RIGHT_GAP;
}

function initialLeft() {
  if (typeof window === 'undefined') return EDGE_GAP;
  return clampLeft(window.innerWidth - PENDANT_WIDTH - readRightGap());
}

function syncPendantSafeRight(left: number) {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const distRight = window.innerWidth - (left + PENDANT_WIDTH);
  // 挂件靠近右上角时预留紧凑安全区；缩小后的挂件占约 52px 宽，预留 72px 彻底避免遮挡顶栏与检查器按钮
  const safeRight = distRight < 132 ? Math.max(72, Math.min(96, Math.round((window.innerWidth - left) * 0.72 + 16))) : 20;
  document.documentElement.style.setProperty('--pendant-safe-right', `${safeRight}px`);
}

/** 点击挂件触发 WebGL2 纸张燃烧转场，切换科研/摸鱼工作区。原生按钮同时支持键盘操作。 */
export function ModePendant({
  mode,
  onMode,
  onPreload,
}: {
  mode: WorkspaceMode;
  onMode: (mode: WorkspaceMode, origin?: { x: number; y: number }) => void;
  onPreload?: () => void;
}) {
  const next = mode === 'slack' ? 'research' : 'slack';
  const label = mode === 'slack' ? '点击挂件，燃烧转场返回科研界面' : '点击挂件，燃烧转场进入摸鱼界面';
  const [left, setLeft] = useState(initialLeft);
  const [mascot, setMascot] = usePendantMascot();
  const [menuOpen, setMenuOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{ pointerId: number; startX: number; startLeft: number } | null>(null);
  const leftRef = useRef(left);
  const moved = useRef(false);

  useEffect(() => {
    syncPendantSafeRight(left);
  }, [left]);

  useEffect(() => () => {
    if (typeof document !== 'undefined') {
      document.documentElement.style.removeProperty('--pendant-safe-right');
    }
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDownOutside = (event: globalThis.PointerEvent) => {
      if (rootRef.current && event.target instanceof Node && rootRef.current.contains(event.target)) return;
      setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDownOutside);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDownOutside);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  useEffect(() => {
    const onResize = () => {
      const nextLeft = clampLeft(window.innerWidth - PENDANT_WIDTH - readRightGap());
      leftRef.current = nextLeft;
      setLeft(nextLeft);
      syncPendantSafeRight(nextLeft);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const onPointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (!event.isPrimary || event.button !== 0) return;
    drag.current = { pointerId: event.pointerId, startX: event.clientX, startLeft: leftRef.current };
    moved.current = false;
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    const activeDrag = drag.current;
    if (!activeDrag || activeDrag.pointerId !== event.pointerId) return;
    const delta = event.clientX - activeDrag.startX;
    if (Math.abs(delta) >= 4) moved.current = true;
    if (!moved.current) return;
    const nextLeft = clampLeft(activeDrag.startLeft + delta);
    leftRef.current = nextLeft;
    setLeft(nextLeft);
    syncPendantSafeRight(nextLeft);
  };

  const onPointerUp = (event: PointerEvent<HTMLButtonElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    if (moved.current) {
      const rightGap = Math.max(EDGE_GAP, Math.round(window.innerWidth - (leftRef.current + PENDANT_WIDTH)));
      window.localStorage.setItem(POSITION_KEY, String(rightGap));
      // The browser dispatches click after pointerup; suppress that click after a drag.
      window.setTimeout(() => { moved.current = false; }, 0);
    }
  };

  const alignMenuLeft = typeof window !== 'undefined' && left < 120;

  const onContextMenu = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    setMenuOpen((open) => !open);
  };

  return (
    <div ref={rootRef} className="mode-pendant" data-mode={mode} style={{ left }}>
      <div className="mode-pendant__swing">
        <button
          type="button"
          className="mode-pendant__handle"
          aria-label={label}
          title={`${label}；按住可沿顶部拖动，右键切换造型`}
          onPointerEnter={() => onPreload?.()}
          onFocus={() => onPreload?.()}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onContextMenu={onContextMenu}
          onClick={(event) => {
            if (moved.current) return;
            setMenuOpen(false);
            const rect = event.currentTarget.getBoundingClientRect();
            onMode(next, { x: rect.left + rect.width * 0.5, y: rect.top + rect.height * 0.5 });
          }}
        >
          {mascot.src ? <img src={mascot.src} alt="" draggable={false} /> : null}
          {mascot.sprite ? (
            <>
              <span className="mode-pendant__cord" aria-hidden="true" />
              <SkinMascot skin={mascot.sprite} size={64} />
            </>
          ) : null}
        </button>
        {mode === 'slack' ? <span className="mode-pendant__tag">摸鱼中</span> : null}
      </div>
      <DropdownPresence open={menuOpen}>
        {(menuState) => (
          <div
            className={`mode-pendant__menu${alignMenuLeft ? ' mode-pendant__menu--left' : ''}`}
            role="menu"
            aria-label="挂绳吉祥物造型"
            data-dropdown-state={menuState}
          >
            <div className="mode-pendant__menu-title">挂绳造型</div>
            {PENDANT_MASCOTS.map((option) => {
              const active = option.id === mascot.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  className={`mode-pendant__menu-item${active ? ' is-active' : ''}`}
                  onClick={() => {
                    setMascot(option.id);
                    setMenuOpen(false);
                  }}
                >
                  {option.src ? <img src={option.src} alt="" draggable={false} /> : null}
                  {option.sprite ? <SkinMascot skin={option.sprite} size={30} animate={false} /> : null}
                  <span>{option.label}</span>
                  {active ? <span className="mode-pendant__menu-check" aria-hidden="true">✓</span> : null}
                </button>
              );
            })}
          </div>
        )}
      </DropdownPresence>
    </div>
  );
}
