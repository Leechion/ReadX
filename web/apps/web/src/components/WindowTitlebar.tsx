import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import type { ScreenId } from './ActivityRail';
import type { ThemeChoice } from '../hooks/useTheme';
import type { WorkspaceMode } from './slack/ModePendant';
import '../styles/titlebar.css';

interface DesktopWindowBridge {
  customTitlebar?: boolean;
  hideToBackground?: () => void;
  quitApp?: () => void;
  minimize?: () => void;
  toggleMaximize?: () => Promise<{ maximized?: boolean } | null>;
  isMaximized?: () => Promise<{ maximized?: boolean } | null>;
  startDrag?: () => void;
  dragResize?: (direction: string) => void;
  closeWindow?: () => void;
  setWindowTheme?: (theme: string) => void;
  onMaximizedChanged?: (cb: (payload: { maximized?: boolean }) => void) => () => void;
}

function getBridge(): DesktopWindowBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { __READX_APP__?: DesktopWindowBridge }).__READX_APP__;
}

export function hasCustomTitlebar(): boolean {
  return Boolean(getBridge()?.customTitlebar);
}

type MenuId = 'file' | 'view' | 'window' | null;

const VIEW_ITEMS: ReadonlyArray<{ id: ScreenId; label: string; shortcut: string }> = [
  { id: 'library', label: '书库', shortcut: 'Ctrl+1' },
  { id: 'reader', label: '阅读器', shortcut: 'Ctrl+2' },
  { id: 'compare', label: '对照', shortcut: 'Ctrl+3' },
  { id: 'reproduction', label: '代码复现', shortcut: 'Ctrl+4' },
  { id: 'presentation', label: '演示稿', shortcut: 'Ctrl+5' },
  { id: 'latex', label: 'LaTeX Studio', shortcut: 'Ctrl+6' },
  { id: 'calendar', label: '阅读日历', shortcut: 'Ctrl+7' },
  { id: 'lab', label: 'ReadX Lab', shortcut: 'Ctrl+8' },
  { id: 'research', label: '研究工作台', shortcut: 'Ctrl+9' },
  { id: 'mail', label: '邮箱', shortcut: 'Ctrl+E' },
  { id: 'skydive', label: 'openSkydive', shortcut: 'Ctrl+J' },
];

const THEME_OPTIONS: ReadonlyArray<{ id: ThemeChoice; label: string }> = [
  { id: 'light', label: '浅色主题' },
  { id: 'dark', label: '深色主题' },
  { id: 'paper', label: '护眼纸张' },
  { id: 'system', label: '跟随系统' },
];

export function WindowTitlebar({
  screen,
  mode,
  themeChoice,
  resolvedTheme,
  onScreen,
  onMode,
  onThemeChange,
  onImport,
  onCommandPalette,
  onSettings,
  onReload,
}: {
  screen: ScreenId;
  mode: WorkspaceMode;
  themeChoice: ThemeChoice;
  resolvedTheme: 'light' | 'dark' | 'paper' | string;
  onScreen: (next: ScreenId) => void;
  onMode: (next: WorkspaceMode) => void;
  onThemeChange: (next: ThemeChoice) => void;
  onImport: () => void;
  onCommandPalette: () => void;
  onSettings: () => void;
  onReload: () => void;
}) {
  const bridge = getBridge();
  const active = Boolean(bridge?.customTitlebar);
  const [maximized, setMaximized] = useState(false);
  const [openMenu, setOpenMenu] = useState<MenuId>(null);
  const menuRootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!active || !bridge) return;
    const root = document.documentElement;
    root.dataset.customTitlebar = 'true';
    root.style.setProperty('--titlebar-height', '32px');

    void bridge.isMaximized?.().then((res) => {
      if (res && typeof res.maximized === 'boolean') setMaximized(res.maximized);
    });
    const offMax = bridge.onMaximizedChanged?.((payload) => {
      if (payload && typeof payload.maximized === 'boolean') setMaximized(payload.maximized);
    });
    return () => {
      offMax?.();
      delete root.dataset.customTitlebar;
      root.style.removeProperty('--titlebar-height');
    };
  }, [active, bridge]);

  useEffect(() => {
    if (!active || !bridge) return;
    bridge.setWindowTheme?.(resolvedTheme === 'dark' ? 'dark' : 'light');
  }, [active, bridge, resolvedTheme]);

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (ev: globalThis.PointerEvent) => {
      if (menuRootRef.current && ev.target instanceof Node && menuRootRef.current.contains(ev.target)) return;
      setOpenMenu(null);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setOpenMenu(null);
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [openMenu]);

  if (!active || !bridge) return null;

  const onDragPointerDown = (ev: PointerEvent<HTMLDivElement>) => {
    if (ev.button !== 0) return;
    if (ev.detail === 2) return;
    bridge.startDrag?.();
  };

  const onDragDoubleClick = (ev: MouseEvent<HTMLDivElement>) => {
    if (ev.button !== 0) return;
    void bridge.toggleMaximize?.().then((res) => {
      if (res && typeof res.maximized === 'boolean') setMaximized(res.maximized);
    });
  };

  const handleResizeDown = (dir: string) => (ev: PointerEvent<HTMLDivElement>) => {
    if (ev.button !== 0 || maximized) return;
    ev.stopPropagation();
    ev.preventDefault();
    bridge.dragResize?.(dir);
  };

  const runMenuAction = (fn: () => void) => {
    setOpenMenu(null);
    fn();
  };

  return (
    <div
      className="rx-titlebar"
      data-maximized={maximized ? 'true' : 'false'}
      role="banner"
      aria-label="窗口标题栏"
    >
      {!maximized ? (
        <>
          <div className="rx-titlebar-resize-top" onPointerDown={handleResizeDown('North')} aria-hidden="true" />
          <div className="rx-titlebar-resize-nw" onPointerDown={handleResizeDown('NorthWest')} aria-hidden="true" />
          <div className="rx-titlebar-resize-ne" onPointerDown={handleResizeDown('NorthEast')} aria-hidden="true" />
        </>
      ) : null}

      <div className="rx-titlebar-left" ref={menuRootRef}>
        <button
          type="button"
          className="rx-titlebar-brand"
          onClick={() => {
            onMode('research');
            onScreen('library');
          }}
          title="ReadX 首页"
        >
          <img src="/icon-256.png?v=2" alt="" width={16} height={16} draggable={false} />
          <span>ReadX</span>
        </button>

        <nav className="rx-titlebar-menus" aria-label="应用菜单">
          <div className="rx-titlebar-menu-wrap">
            <button
              type="button"
              className="rx-titlebar-menu-btn"
              aria-expanded={openMenu === 'file'}
              onClick={() => setOpenMenu((m) => (m === 'file' ? null : 'file'))}
              onMouseEnter={() => {
                if (openMenu) setOpenMenu('file');
              }}
            >
              文件
            </button>
            {openMenu === 'file' ? (
              <div className="rx-titlebar-popover" role="menu">
                <button type="button" role="menuitem" onClick={() => runMenuAction(onImport)}>
                  <span>导入 PDF / EPUB…</span>
                </button>
                <button type="button" role="menuitem" onClick={() => runMenuAction(onCommandPalette)}>
                  <span>快速搜索</span>
                  <kbd>Ctrl+K</kbd>
                </button>
                <button type="button" role="menuitem" onClick={() => runMenuAction(onSettings)}>
                  <span>设置</span>
                </button>
                <div className="rx-titlebar-sep" role="separator" />
                <button type="button" role="menuitem" onClick={() => runMenuAction(() => bridge.hideToBackground?.())}>
                  <span>隐藏到系统托盘</span>
                </button>
                <button type="button" role="menuitem" className="is-danger" onClick={() => runMenuAction(() => bridge.quitApp?.())}>
                  <span>退出 ReadX</span>
                </button>
              </div>
            ) : null}
          </div>

          <div className="rx-titlebar-menu-wrap">
            <button
              type="button"
              className="rx-titlebar-menu-btn"
              aria-expanded={openMenu === 'view'}
              onClick={() => setOpenMenu((m) => (m === 'view' ? null : 'view'))}
              onMouseEnter={() => {
                if (openMenu) setOpenMenu('view');
              }}
            >
              视图
            </button>
            {openMenu === 'view' ? (
              <div className="rx-titlebar-popover" role="menu">
                {VIEW_ITEMS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitem"
                    className={mode === 'research' && screen === item.id ? 'is-active' : undefined}
                    onClick={() =>
                      runMenuAction(() => {
                        onMode('research');
                        onScreen(item.id);
                      })
                    }
                  >
                    <span>{item.label}</span>
                    <kbd>{item.shortcut}</kbd>
                  </button>
                ))}
                <div className="rx-titlebar-sep" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => runMenuAction(() => onMode(mode === 'slack' ? 'research' : 'slack'))}
                >
                  <span>{mode === 'slack' ? '返回科研模式' : '切换摸鱼模式'}</span>
                </button>
                <div className="rx-titlebar-sep" role="separator" />
                {THEME_OPTIONS.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    role="menuitem"
                    className={themeChoice === t.id ? 'is-active' : undefined}
                    onClick={() => runMenuAction(() => onThemeChange(t.id))}
                  >
                    <span>{t.label}</span>
                    {themeChoice === t.id ? <span className="rx-titlebar-check">✓</span> : null}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          <div className="rx-titlebar-menu-wrap">
            <button
              type="button"
              className="rx-titlebar-menu-btn"
              aria-expanded={openMenu === 'window'}
              onClick={() => setOpenMenu((m) => (m === 'window' ? null : 'window'))}
              onMouseEnter={() => {
                if (openMenu) setOpenMenu('window');
              }}
            >
              窗口
            </button>
            {openMenu === 'window' ? (
              <div className="rx-titlebar-popover" role="menu">
                <button type="button" role="menuitem" onClick={() => runMenuAction(() => bridge.minimize?.())}>
                  <span>最小化</span>
                </button>
                <button type="button" role="menuitem" onClick={() => runMenuAction(() => void bridge.toggleMaximize?.())}>
                  <span>{maximized ? '还原窗口' : '最大化'}</span>
                </button>
                <div className="rx-titlebar-sep" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => runMenuAction(() => window.dispatchEvent(new CustomEvent('readx:replay-opening')))}
                >
                  <span>重播开场动画</span>
                </button>
                <button type="button" role="menuitem" onClick={() => runMenuAction(onReload)}>
                  <span>刷新数据</span>
                </button>
              </div>
            ) : null}
          </div>
        </nav>
      </div>

      <div
        className="rx-titlebar-drag"
        onPointerDown={onDragPointerDown}
        onDoubleClick={onDragDoubleClick}
      />

      <div className="rx-titlebar-controls" aria-label="窗口控制">
        <button
          type="button"
          className="rx-titlebar-ctl"
          aria-label="最小化"
          title="最小化"
          onClick={() => bridge.minimize?.()}
        >
          <svg width="11" height="11" viewBox="0 0 11 11" aria-hidden="true">
            <line x1="0.5" y1="5.5" x2="10.5" y2="5.5" stroke="currentColor" strokeWidth="1" />
          </svg>
        </button>
        <button
          type="button"
          className="rx-titlebar-ctl"
          aria-label={maximized ? '还原' : '最大化'}
          title={maximized ? '还原' : '最大化'}
          onClick={() => {
            void bridge.toggleMaximize?.().then((res) => {
              if (res && typeof res.maximized === 'boolean') setMaximized(res.maximized);
            });
          }}
        >
          {maximized ? (
            <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true">
              <path d="M2.5 3.5h5.5v5.5H2.5z" stroke="currentColor" strokeWidth="1" />
              <path d="M3.5 3.5V1.5h6v6h-1.5" stroke="currentColor" strokeWidth="1" />
            </svg>
          ) : (
            <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true">
              <rect x="1.5" y="1.5" width="8" height="8" stroke="currentColor" strokeWidth="1" />
            </svg>
          )}
        </button>
        <button
          type="button"
          className="rx-titlebar-ctl rx-titlebar-ctl--close"
          aria-label="关闭"
          title="关闭"
          onClick={() => bridge.closeWindow?.()}
        >
          <svg width="11" height="11" viewBox="0 0 11 11" aria-hidden="true">
            <path d="M1.5 1.5l8 8M9.5 1.5l-8 8" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
          </svg>
        </button>
      </div>
    </div>
  );
}
