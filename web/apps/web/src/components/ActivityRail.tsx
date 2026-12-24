import { useCallback, useEffect, useRef, useState } from 'react';
import gsap from 'gsap';
import { Icon, type IconName } from './ui/Icon';
import { DropdownPresence, ProgressRing } from './ui/Primitives';
import { GlassButton, GlassThemeToggle, RxDotStatus } from './leibox';
import { SkinMascot } from './skin/SkinMascot';
import type { SkinChoice, ThemeChoice } from '../hooks/useTheme';

export type ScreenId =
  | 'library'
  | 'reader'
  | 'compare'
  | 'reproduction'
  | 'presentation'
  | 'latex'
  | 'calendar'
  | 'lab'
  | 'research'
  | 'mail'
  | 'skydive';

export const RAIL_ITEMS: ReadonlyArray<{
  id: ScreenId;
  label: string;
  icon: IconName;
  shortcut: string;
}> = [
  { id: 'library', label: '书库', icon: 'library', shortcut: 'Ctrl+1' },
  { id: 'reader', label: '阅读器', icon: 'book', shortcut: 'Ctrl+2' },
  { id: 'compare', label: '对照', icon: 'compare', shortcut: 'Ctrl+3' },
  { id: 'reproduction', label: '代码复现', icon: 'flask', shortcut: 'Ctrl+4' },
  { id: 'presentation', label: '演示稿', icon: 'slides', shortcut: 'Ctrl+5' },
  { id: 'latex', label: 'LaTeX Studio', icon: 'code', shortcut: 'Ctrl+6' },
  { id: 'calendar', label: '阅读日历', icon: 'cal', shortcut: 'Ctrl+7' },
  { id: 'lab', label: 'ReadX Lab', icon: 'bot', shortcut: 'Ctrl+8' },
  { id: 'research', label: '研究工作台', icon: 'desk', shortcut: 'Ctrl+9' },
  { id: 'mail', label: '邮箱', icon: 'mail', shortcut: 'Ctrl+E' },
  { id: 'skydive', label: 'openSkydive', icon: 'target', shortcut: 'Ctrl+J' },
];

const THEME_LABELS: Record<ThemeChoice, string> = {
  light: '浅色 · 极简纯白',
  dark: '深色 · 极简曜黑',
  paper: '护眼纸张',
  system: '跟随系统',
};

const SKIN_LABELS: Record<SkinChoice, string> = {
  none: '液体玻璃（默认）',
  naiwa: '像素奶娃',
  ggbond: '猪猪侠',
};

interface TipState {
  label: string;
  shortcut?: string;
  y: number;
  visible: boolean;
}

export function ActivityRail({
  screen,
  onScreen,
  onImport,
  onSettings,
  onReload,
  onToggleCommandPalette,
  theme,
  onThemeChange,
  skin,
  onSkinChange,
  connected,
  activeJobCount = 0,
  onOpenJobs,
}: {
  screen: ScreenId;
  onScreen: (next: ScreenId) => void;
  onImport: () => void;
  onSettings: () => void;
  onReload: () => void;
  onToggleCommandPalette?: () => void;
  theme: ThemeChoice;
  onThemeChange: (next: ThemeChoice) => void;
  skin: SkinChoice;
  onSkinChange: (next: SkinChoice) => void;
  connected: boolean;
  activeJobCount?: number;
  onOpenJobs?: () => void;
}) {
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const [cheer, setCheer] = useState(0);
  const themeMenuRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<TipState>({ label: '', y: 0, visible: false });

  // LeiBox `fluid-tooltip` smooth GSAP gliding capsule across rail entries.
  const showTip = useCallback((el: HTMLElement, label: string, shortcut?: string) => {
    const rect = el.getBoundingClientRect();
    const y = Math.round(rect.top + rect.height / 2 - 16);
    setTip({ label, shortcut, y, visible: true });
    if (tipRef.current) {
      gsap.to(tipRef.current, {
        y,
        opacity: 1,
        scale: 1,
        duration: 0.24,
        ease: 'power3.out',
        overwrite: 'auto',
      });
    }
  }, []);

  const hideTip = useCallback(() => {
    setTip((prev) => ({ ...prev, visible: false }));
    if (tipRef.current) {
      gsap.to(tipRef.current, {
        opacity: 0,
        scale: 0.94,
        duration: 0.16,
        ease: 'power2.out',
        overwrite: 'auto',
      });
    }
  }, []);

  useEffect(() => {
    if (!themeMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!themeMenuRef.current?.contains(event.target as Node)) setThemeMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setThemeMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [themeMenuOpen]);

  const isDarkActive =
    theme === 'dark'
    || (theme === 'system' && typeof matchMedia !== 'undefined' && matchMedia('(prefers-color-scheme: dark)').matches);

  return (
    <nav className="rx-rail" aria-label="ReadX 工作区导航" onMouseLeave={hideTip}>
      <button
        type="button"
        className="rx-mark"
        onClick={() => onScreen('library')}
        onMouseEnter={(e) => showTip(e.currentTarget, 'ReadX · 极简书库')}
        aria-label="ReadX，返回书库"
      >
        <img src="/icon.svg" alt="ReadX" draggable={false} />
      </button>

      <GlassButton
        material="tinted"
        size="sm"
        tempo="quick"
        className="rx-rail-add-glass"
        onClick={onImport}
        onMouseEnter={(e) => showTip(e.currentTarget as HTMLElement, '导入 PDF / EPUB')}
        aria-label="导入 PDF / EPUB"
      >
        <Icon name="plus" size={18} />
      </GlassButton>

      {RAIL_ITEMS.map((item) => {
        const active = screen === item.id;
        return (
          <button
            key={item.id}
            type="button"
            className="rx-rail-nav"
            aria-current={active ? 'page' : undefined}
            aria-label={`${item.label}（${item.shortcut}）`}
            onClick={() => onScreen(item.id)}
            onMouseEnter={(e) => showTip(e.currentTarget, item.label, item.shortcut)}
            onFocus={(e) => showTip(e.currentTarget, item.label, item.shortcut)}
            onBlur={hideTip}
          >
            <Icon name={item.icon} size={19} />
          </button>
        );
      })}

      <div className="rx-rail-spacer" />

      {skin !== 'none' ? (
        <button
          type="button"
          className="rx-rail-nav rx-rail-skin"
          onClick={() => setCheer((n) => n + 1)}
          onMouseEnter={(e) => showTip(e.currentTarget, `${SKIN_LABELS[skin]} · 点我打招呼`)}
          aria-label={`${SKIN_LABELS[skin]}角色形象，点击打招呼`}
        >
          <SkinMascot skin={skin} size={34} cheer={cheer} />
        </button>
      ) : null}

      {onToggleCommandPalette ? (
        <button
          type="button"
          className="rx-rail-nav"
          onClick={onToggleCommandPalette}
          onMouseEnter={(e) => showTip(e.currentTarget, '命令面板', 'Ctrl+K')}
          aria-label="命令面板（Ctrl+K）"
        >
          <Icon name="search" size={18} />
        </button>
      ) : null}

      {activeJobCount > 0 && onOpenJobs ? (
        <button
          type="button"
          className="rx-rail-sync"
          onClick={onOpenJobs}
          onMouseEnter={(e) => showTip(e.currentTarget, `后台处理任务：${activeJobCount} 个进行中`)}
          aria-label={`后台处理任务：${activeJobCount} 个进行中`}
        >
          <ProgressRing value={45} max={100} />
          <span className="num">{activeJobCount}</span>
        </button>
      ) : null}

      <button
        type="button"
        className="rx-rail-nav rx-dot-status-btn"
        onClick={onReload}
        onMouseEnter={(e) => showTip(e.currentTarget, connected ? '后端已连接 · 点击刷新' : '后端未连接 · 点击重试')}
        aria-label={connected ? '后端已连接，点按重连' : '后端未连接，点按重试'}
      >
        <RxDotStatus connected={connected} />
      </button>

      <div className="rx-rail-menu-wrap" ref={themeMenuRef}>
        <GlassThemeToggle
          theme={isDarkActive ? 'dark' : 'light'}
          onThemeChange={(next) => {
            setThemeMenuOpen(false);
            onThemeChange(next);
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            setThemeMenuOpen((open) => !open);
          }}
          onMouseEnter={(e) => showTip(e.currentTarget, `昼夜光带切换 · ${THEME_LABELS[theme]}`, '右键更多主题')}
          aria-label={`切换黑白主题（当前：${THEME_LABELS[theme]}，右键打开主题菜单）`}
          className="rx-rail-nav !size-[38px]"
        />
        <DropdownPresence open={themeMenuOpen}>
          {(menuState) => (
            <div className="rx-rail-popover" role="menu" aria-label="界面主题" data-dropdown-state={menuState}>
              <button
                type="button"
                className="rx-menu-item font-medium text-accent"
                onClick={() => {
                  onThemeChange(isDarkActive ? 'light' : 'dark');
                  setThemeMenuOpen(false);
                }}
              >
                <Icon name={isDarkActive ? 'sun' : 'moon'} size={14} />
                <span className="flex-1">{isDarkActive ? '一键切换至极简纯白' : '一键切换至极简曜黑'}</span>
              </button>
              <div className="rx-menu-group">光感主题</div>
              {(['light', 'dark', 'paper', 'system'] as const).map((item) => (
                <button
                  key={item}
                  type="button"
                  role="menuitemradio"
                  aria-checked={theme === item}
                  className="rx-menu-item"
                  onClick={() => {
                    onThemeChange(item);
                    setThemeMenuOpen(false);
                  }}
                >
                  <Icon name={item === 'dark' ? 'moon' : item === 'system' ? 'sliders' : 'sun'} size={14} />
                  <span className="flex-1">{THEME_LABELS[item]}</span>
                  {theme === item ? <Icon name="check" size={14} /> : null}
                </button>
              ))}
              <div className="rx-menu-group">角色主题</div>
              {(['none', 'naiwa', 'ggbond'] as const).map((item) => (
                <button
                  key={item}
                  type="button"
                  role="menuitemradio"
                  aria-checked={skin === item}
                  className="rx-menu-item"
                  onClick={() => {
                    onSkinChange(item);
                    setThemeMenuOpen(false);
                  }}
                >
                  {item === 'none' ? <Icon name="star" size={14} /> : <SkinMascot skin={item} size={20} animate={false} />}
                  <span className="flex-1">{SKIN_LABELS[item]}</span>
                  {skin === item ? <Icon name="check" size={14} /> : null}
                </button>
              ))}
            </div>
          )}
        </DropdownPresence>
      </div>

      <button
        type="button"
        className="rx-rail-nav"
        onClick={onSettings}
        onMouseEnter={(e) => showTip(e.currentTarget, '全局设置')}
        aria-label="设置"
      >
        <Icon name="sliders" size={18} />
      </button>

      {/* LeiBox FluidTooltip floating glass capsule */}
      <div
        ref={tipRef}
        className="rx-fluid-tip"
        aria-hidden={!tip.visible}
        style={{ transform: `translate3d(0, ${tip.y}px, 0)` }}
      >
        <span>{tip.label}</span>
        {tip.shortcut ? <span className="rx-fluid-tip__kbd">{tip.shortcut}</span> : null}
      </div>
    </nav>
  );
}
