import { useCallback, useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { readString, STORAGE_KEYS, writeString } from '../lib/storage';
import { setStoredPendantMascot } from '../components/slack/pendantMascots';
import { isTurningGlassTheme, turnGlassTheme } from '../components/leibox';

export type ThemeChoice = 'light' | 'dark' | 'paper' | 'system';
export type SkinChoice = 'none' | 'naiwa' | 'ggbond';
export type InterfaceDensity = 'comfortable' | 'compact';
export type ReadingFont = 'sans' | 'serif';

const STORAGE_KEY = STORAGE_KEYS.theme;
const SKIN_KEY = STORAGE_KEYS.skin;
const APPEARANCE_KEY = 'cbct-v2-appearance';
const CHOICES: ThemeChoice[] = ['light', 'dark', 'paper', 'system'];
const SKINS: SkinChoice[] = ['none', 'naiwa', 'ggbond'];

interface AppearanceState {
  density: InterfaceDensity;
  readingFont: ReadingFont;
  readingSize: number;
}

const DEFAULT_APPEARANCE: AppearanceState = {
  density: 'comfortable',
  readingFont: 'sans',
  readingSize: 15,
};

function read(): ThemeChoice {
  if (typeof localStorage === 'undefined') return 'system';
  const stored = localStorage.getItem(STORAGE_KEY);
  return CHOICES.includes(stored as ThemeChoice) ? (stored as ThemeChoice) : 'system';
}

function readSkin(): SkinChoice {
  const stored = readString(SKIN_KEY, 'none');
  return SKINS.includes(stored as SkinChoice) ? (stored as SkinChoice) : 'none';
}

function readAppearance(): AppearanceState {
  if (typeof localStorage === 'undefined') return DEFAULT_APPEARANCE;
  try {
    const raw = JSON.parse(localStorage.getItem(APPEARANCE_KEY) ?? 'null') as Partial<AppearanceState> | null;
    const density: InterfaceDensity = raw?.density === 'compact' ? 'compact' : 'comfortable';
    const readingFont: ReadingFont = raw?.readingFont === 'serif' ? 'serif' : 'sans';
    const size = typeof raw?.readingSize === 'number' && Number.isFinite(raw.readingSize)
      ? Math.min(18, Math.max(14, Math.round(raw.readingSize)))
      : 15;
    return { density, readingFont, readingSize: size };
  } catch {
    return DEFAULT_APPEARANCE;
  }
}

function systemPrefersDark(): boolean {
  return typeof matchMedia !== 'undefined' && matchMedia('(prefers-color-scheme: dark)').matches;
}

/**
 * 三主题 + 跟随系统 + 角色皮肤 + 界面密度 / 译文字体 / 阅读字号偏好。
 * 主题写在 <html data-theme>，皮肤写在 <html data-skin>，密度写在 <html data-density>，
 * 译文字体写在 <html data-reading>，阅读字号写在 --reading-font-size，CSS 变量据此统一切换。
 */
export function useTheme() {
  const [choice, setChoice] = useState<ThemeChoice>(read);
  const [skin, setSkin] = useState<SkinChoice>(readSkin);
  const [systemDark, setSystemDark] = useState(systemPrefersDark);
  const [appearance, setAppearance] = useState<AppearanceState>(readAppearance);

  useEffect(() => {
    if (typeof matchMedia === 'undefined') return;
    const media = matchMedia('(prefers-color-scheme: dark)');
    const listener = () => setSystemDark(media.matches);
    media.addEventListener('change', listener);
    return () => media.removeEventListener('change', listener);
  }, []);

  const resolved = choice === 'system' ? (systemDark ? 'dark' : 'light') : choice;

  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute('data-theme', resolved);
    root.classList.toggle('dark', resolved === 'dark');
    root.style.colorScheme = resolved === 'dark' ? 'dark' : 'light';
    root.setAttribute('data-skin', skin);
    root.setAttribute('data-density', appearance.density);
    root.setAttribute('data-reading', appearance.readingFont);
    root.style.setProperty('--reading-font-size', `${appearance.readingSize}px`);
  }, [resolved, skin, appearance]);

  const commitTheme = useCallback((next: ThemeChoice) => {
    const resolvedNext = next === 'system'
      ? (systemPrefersDark() ? 'dark' : 'light')
      : next;
    const root = document.documentElement;
    root.setAttribute('data-theme', resolvedNext);
    root.classList.toggle('dark', resolvedNext === 'dark');
    root.style.colorScheme = resolvedNext === 'dark' ? 'dark' : 'light';
    flushSync(() => {
      setChoice(next);
    });
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* 隐私模式下写不了 localStorage：本次会话仍生效。 */
    }
  }, []);

  const update = useCallback((next: ThemeChoice) => {
    const resolvedNext = next === 'system'
      ? (systemPrefersDark() ? 'dark' : 'light')
      : next;
    // 若已由 GlassThemeToggle 发起 sweep 视图转场，直接同步提交 DOM 与 React 状态，避免二次触发或降级递归。
    if (
      isTurningGlassTheme() ||
      (typeof document !== 'undefined' && document.documentElement.hasAttribute('data-sweep'))
    ) {
      commitTheme(next);
      return;
    }
    const currentResolved = typeof document !== 'undefined'
      ? document.documentElement.getAttribute('data-theme')
      : null;
    if (
      (resolvedNext === 'dark' || resolvedNext === 'light') &&
      resolvedNext !== currentResolved
    ) {
      const anchor =
        document.querySelector<HTMLElement>('[data-theme-toggle]') ??
        document.documentElement;
      turnGlassTheme(resolvedNext, anchor, () => commitTheme(next));
      return;
    }
    commitTheme(next);
  }, [commitTheme]);

  const updateSkin = useCallback((next: SkinChoice) => {
    setSkin(next);
    writeString(SKIN_KEY, next);
    // 角色主题同时决定挂绳造型：奶娃 / 猪猪侠上身，默认皮肤回到墨墨猫。
    setStoredPendantMascot(next === 'none' ? 'kuro' : next);
    // 桌面伴侣同步换装（默认皮肤不覆盖用户在伴侣里自选的猫）。
    if (next !== 'none') void window.__READX_PET__?.updateSettings({ skin: next });
  }, []);

  const updateAppearance = useCallback((patch: Partial<AppearanceState>) => {
    setAppearance((current) => {
      const next: AppearanceState = {
        density: patch.density ?? current.density,
        readingFont: patch.readingFont ?? current.readingFont,
        readingSize: patch.readingSize !== undefined
          ? Math.min(18, Math.max(14, Math.round(patch.readingSize)))
          : current.readingSize,
      };
      try {
        localStorage.setItem(APPEARANCE_KEY, JSON.stringify(next));
      } catch {
        /* 隐私模式下写不了 localStorage：本次会话仍生效。 */
      }
      return next;
    });
  }, []);

  return {
    choice,
    resolved,
    setTheme: update,
    skin,
    setSkin: updateSkin,
    density: appearance.density,
    readingFont: appearance.readingFont,
    readingSize: appearance.readingSize,
    setAppearance: updateAppearance,
  };
}
