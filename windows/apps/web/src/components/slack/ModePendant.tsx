import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { STORAGE_KEYS } from '../../lib/storage';
import { SkinMascot } from '../skin/SkinMascot';
import { DropdownPresence } from '../ui/DropdownMotion';
import { PENDANT_MASCOTS, usePendantMascot } from './pendantMascots';

export type WorkspaceMode = 'research' | 'slack';

const POSITION_KEY = STORAGE_KEYS.pendantPosition;
const PENDANT_WIDTH = 68;
const EDGE_GAP = 8;

function clampLeft(left: number) {
  return Math.min(Math.max(left, EDGE_GAP), Math.max(EDGE_GAP, window.innerWidth - PENDANT_WIDTH - EDGE_GAP));
}

function initialLeft() {
  if (typeof window === 'undefined') return EDGE_GAP;
  const saved = Number(window.localStorage.getItem(POSITION_KEY));
  return clampLeft(Number.isFinite(saved) && saved > 0 ? saved : window.innerWidth - PENDANT_WIDTH - 26);
}

function syncPendantSafeRight(left: number) {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const distRight = window.innerWidth - (left + PENDANT_WIDTH);
  // 挂件靠近右上角时才为顶栏右侧预留空间；被拖到左侧或中部时自动释放右侧安全区
  const safeRight = distRight < 132 ? Math.max(84, Math.min(120, Math.round(window.innerWidth - left + 10))) : 20;
  document.documentElement.style.setProperty('--pendant-safe-right', `${safeRight}px`);
}

/** 点击挂件拉上舞台幕布，在幕布后切换工作区。原生按钮同时支持键盘操作。 */
export function ModePendant({
  mode,
  onMode,
}: {
  mode: WorkspaceMode;
  onMode: (mode: WorkspaceMode) => void;
}) {
  const next = mode === 'slack' ? 'research' : 'slack';
  const label = mode === 'slack' ? '点击挂件，拉幕返回科研界面' : '点击挂件，拉幕进入摸鱼界面';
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
      const nextLeft = clampLeft(leftRef.current);
      leftRef.current = nextLeft;
      setLeft(nextLeft);
      syncPendantSafeRight(nextLeft);
      window.localStorage.setItem(POSITION_KEY, String(nextLeft));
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
      window.localStorage.setItem(POSITION_KEY, String(leftRef.current));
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
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onContextMenu={onContextMenu}
          onClick={() => {
            if (moved.current) return;
            setMenuOpen(false);
            onMode(next);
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
