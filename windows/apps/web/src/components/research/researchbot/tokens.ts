import type { DSAppearancePrefs, DSCustomThemeSpec } from '@cbct/shared';

export const INKS: Record<string, [string, string]> = {
  readx: ['#2B6651', '#8CCBA6'],
  deepseek: ['#4D6BFE', '#6A84FF'],
  charcoal: ['#141416', '#F1F2F4'],
  graphite: ['#2D2D2D', '#D6D6DA'],
  rose: ['#EC2F6B', '#FF5A7A'],
  sky: ['#0AA8D6', '#2EE6E0'],
  tangerine: ['#FF6900', '#FF8A2E'],
  cobalt: ['#082DFF', '#5C78FF'],
  black: ['#000000', '#FFFFFF'],
  brown: ['#9A6B44', '#7C5332'],
  red: ['#FF3E51', '#E02135'],
  orange: ['#FF6B1A', '#FF5E00'],
  yellow: ['#FFB020', '#F59E0B'],
  green: ['#10B981', '#059669'],
  cyan: ['#06B6D4', '#0891B2'],
  blue: ['#2563EB', '#3B82F6'],
  violet: ['#8B5CF6', '#7C3AED'],
  magenta: ['#F43F85', '#E11D74'],
  gray: ['#8A8F98', '#6E737B'],
  aurora: ['#00B8D4', '#2EE6E0'],
};

export const GRADIENTS: Record<string, Array<[number, string]>> = {
  aurora: [
    [0, '#A4FFB0'],
    [0.42, '#00F0E4'],
    [1, '#2E9EF7'],
  ],
};

export const ACCENT_INKS = ['readx', 'deepseek', 'charcoal', 'graphite', 'rose', 'sky', 'tangerine', 'cobalt'] as const;

export const CHARACTER_COLORS = [
  'black',
  'brown',
  'red',
  'orange',
  'yellow',
  'green',
  'cyan',
  'blue',
  'violet',
  'magenta',
  'gray',
  'aurora',
] as const;

export interface ThemeModeColors {
  bg: string;
  sidebar: string;
  bubble: string;
  card: string;
  text: string;
  user: string;
  userText: string;
  accent: string;
}

export interface DSThemeDefinition {
  id: string;
  label: string;
  light: ThemeModeColors;
  dark: ThemeModeColors;
  serifReply?: boolean;
}

export const BUILT_IN_THEMES: Record<string, DSThemeDefinition> = {
  readx: {
    id: 'readx',
    label: 'ReadX 绿白',
    light: { bg: '#fcfcfc', sidebar: '#f6f7f4', bubble: '#eef2ee', card: '#ffffff', text: '#1c2a23', user: '#2b6651', userText: '#ffffff', accent: '#2b6651' },
    dark: { bg: '#171f1b', sidebar: '#111714', bubble: '#202b25', card: '#1d2722', text: '#e6ede8', user: '#8ccba6', userText: '#0f2118', accent: '#8ccba6' },
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    light: { bg: '#fcfcfc', sidebar: '#f7f7f7', bubble: '#eeeeee', card: '#ffffff', text: '#141414', user: '#070707', userText: '#fcfcfc', accent: '#4d6bfe' },
    dark: { bg: '#141414', sidebar: '#1b1b1b', bubble: '#262626', card: '#1f1f1f', text: '#f2f2f2', user: '#f2f2f2', userText: '#141414', accent: '#5b7bff' },
  },
  mono: {
    id: 'mono',
    label: 'Mono',
    light: { bg: '#ffffff', sidebar: '#f9f9f9', bubble: '#f0f0f0', card: '#ffffff', text: '#0d0d0d', user: '#0d0d0d', userText: '#ffffff', accent: '#0d0d0d' },
    dark: { bg: '#0f0f0f', sidebar: '#171717', bubble: '#242424', card: '#1c1c1c', text: '#f4f4f4', user: '#f4f4f4', userText: '#0f0f0f', accent: '#f4f4f4' },
  },
  paper: {
    id: 'paper',
    label: 'Paper',
    light: { bg: '#faf9f5', sidebar: '#f3f0e8', bubble: '#ebe7dc', card: '#ffffff', text: '#1f1e1b', user: '#2b2a26', userText: '#faf9f5', accent: '#d97757' },
    dark: { bg: '#1f1e1b', sidebar: '#262521', bubble: '#34322d', card: '#2a2925', text: '#f3f0e8', user: '#f3f0e8', userText: '#1f1e1b', accent: '#e08a6d' },
  },
  moonlight: {
    id: 'moonlight',
    label: 'Moonlight',
    light: { bg: '#f7f9fc', sidebar: '#eef2f8', bubble: '#e5ebf5', card: '#ffffff', text: '#121826', user: '#1e3a8a', userText: '#ffffff', accent: '#1e86ff' },
    dark: { bg: '#0b1020', sidebar: '#10172a', bubble: '#1a2340', card: '#141c33', text: '#e8edf7', user: '#3b6fd8', userText: '#ffffff', accent: '#4f9dff' },
  },
  fei: {
    id: 'fei',
    label: 'Fei',
    light: { bg: '#faf6ee', sidebar: '#f3ede2', bubble: '#efe8db', card: '#fdfbf7', text: '#211f1b', user: '#e2eeec', userText: '#163f46', accent: '#1e8294' },
    dark: { bg: '#1d1c19', sidebar: '#23221e', bubble: '#2d2b26', card: '#27251f', text: '#f2ede3', user: '#1f4a51', userText: '#e6f1f0', accent: '#3fa9ba' },
    serifReply: true,
  },
};

function isHexColor(v: string): boolean {
  return /^#[0-9a-f]{6}$/i.test(v.trim());
}

function rgbOf(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  return [
    parseInt(clean.slice(0, 2), 16) || 0,
    parseInt(clean.slice(2, 4), 16) || 0,
    parseInt(clean.slice(4, 6), 16) || 0,
  ];
}

function rgbaOf(hex: string, alpha: number): string {
  const [r, g, b] = rgbOf(hex);
  return `rgba(${r},${g},${b},${alpha})`;
}

function luminance(hex: string): number {
  return rgbOf(hex)
    .map((c) => {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    })
    .reduce((sum, c, i) => sum + c * ([0.2126, 0.7152, 0.0722][i] ?? 0), 0);
}

function contrastRatio(a: string, b: string): number {
  const la = luminance(a) + 0.05;
  const lb = luminance(b) + 0.05;
  return la > lb ? la / lb : lb / la;
}

export function accentInkOn(accentHex: string): string {
  if (!isHexColor(accentHex)) return '#ffffff';
  return contrastRatio('#ffffff', accentHex) >= 4.2
    ? '#ffffff'
    : luminance(accentHex) > 0.35
      ? '#141414'
      : '#ffffff';
}

export function resolveInkHex(color: string | undefined, dark: boolean): string {
  const grayPair = INKS.gray ?? ['#8A8F98', '#6E737B'];
  if (!color) return grayPair[dark ? 1 : 0];
  if (isHexColor(color)) return color;
  const pair = INKS[color] ?? grayPair;
  return pair[dark ? 1 : 0];
}

export function inkCssText(color: string | undefined): string {
  if (!color || color === 'black') return 'var(--bt-ink-gray)';
  if (isHexColor(color)) return color;
  return `var(--bt-ink-${INKS[color] ? color : 'gray'})`;
}

export function paintCss(color: string | undefined): string {
  if (!color) return 'var(--bt-ink-gray)';
  const grad = GRADIENTS[color];
  if (grad) {
    return `linear-gradient(135deg,${grad.map(([pos, val]) => `${val} ${pos * 100}%`).join(',')})`;
  }
  if (isHexColor(color)) return color;
  return `var(--bt-ink-${INKS[color] ? color : 'gray'})`;
}

export function computeThemeVars(
  prefs: DSAppearancePrefs,
  systemDark: boolean,
  customThemes?: DSCustomThemeSpec[],
): { vars: Record<string, string>; dark: boolean; serifReply: boolean } {
  const dark = prefs.mode === 'dark' ? true : prefs.mode === 'light' ? false : systemDark;
  const themeMap: Record<string, DSThemeDefinition> = { ...BUILT_IN_THEMES };
  for (const ct of customThemes ?? prefs.customThemes ?? []) {
    if (ct.id && ct.light && ct.dark) {
      themeMap[ct.id] = {
        id: ct.id,
        label: ct.label || ct.id,
        light: ct.light as unknown as ThemeModeColors,
        dark: ct.dark as unknown as ThemeModeColors,
      };
    }
  }
  const themeDef = themeMap[prefs.theme] ?? BUILT_IN_THEMES.readx!;
  const modeColors = dark ? themeDef.dark : themeDef.light;
  let accent = modeColors.accent;
  if (prefs.accent) {
    const presetInk = INKS[prefs.accent];
    if (presetInk) {
      accent = presetInk[dark ? 1 : 0];
    } else if (isHexColor(prefs.accent)) {
      accent = prefs.accent;
    }
  }
  const text = modeColors.text;
  const vars: Record<string, string> = {
    '--bt-ink': text,
    '--bt-ink-2': rgbaOf(text, 0.6),
    '--bt-ink-3': rgbaOf(text, 0.36),
    '--bt-main': modeColors.bg,
    '--bt-sidebar': modeColors.sidebar,
    '--bt-bubble': modeColors.bubble,
    '--bt-card': modeColors.card,
    '--bt-user': modeColors.user,
    '--bt-user-ink': modeColors.userText,
    '--bt-accent': accent,
    '--bt-accent-ink': accentInkOn(accent),
    '--bt-line': rgbaOf(text, 0.08),
    '--bt-line-2': rgbaOf(text, 0.15),
    '--bt-hover': dark ? 'rgba(160,160,160,.12)' : 'rgba(119,119,119,.09)',
    '--bt-active': dark ? 'rgba(160,160,160,.2)' : 'rgba(119,119,119,.17)',
    '--bt-tag-bg': rgbaOf(text, dark ? 0.09 : 0.06),
    '--bt-tag-ink': rgbaOf(text, 0.58),
    '--bt-warn': dark ? '#f0b84a' : '#8a5a00',
    '--bt-danger': dark ? '#ff6b72' : '#e02135',
    '--bt-green': '#00c972',
    '--bt-star': '#ff9800',
    '--bt-glass-bg': `color-mix(in srgb,${modeColors.bg} 82%,transparent)`,
    '--bt-glass-rim': dark ? 'rgba(255,255,255,.11)' : 'rgba(20,20,20,.09)',
    '--bt-glass-shadow': dark
      ? '0 12px 32px -6px rgba(0,0,0,.42),0 2px 8px -1px rgba(0,0,0,.28),inset 0 1px 0 rgba(255,255,255,.12)'
      : '0 8px 28px -6px rgba(0,0,0,.08),0 2px 6px -1px rgba(0,0,0,.04),inset 0 1px 0 rgba(255,255,255,.82)',
    '--bt-dialog-shadow': dark
      ? '0 32px 96px -12px rgba(0,0,0,.62),0 10px 28px -4px rgba(0,0,0,.42),inset 0 1px 0 rgba(255,255,255,.1)'
      : '0 28px 90px -12px rgba(0,0,0,.22),0 8px 24px -4px rgba(0,0,0,.08),inset 0 1px 0 rgba(255,255,255,.78)',
    '--bt-card-shadow': dark
      ? '0 1px 3px rgba(0,0,0,.22),inset 0 .5px 0 rgba(255,255,255,.07)'
      : '0 1px 2px rgba(20,20,20,.03),inset 0 1px 0 rgba(255,255,255,.65)',
    '--bt-nav-thumb-bg': `color-mix(in srgb,${accent} ${dark ? 18 : 10}%,${modeColors.card})`,
    '--bt-accent-soft': `color-mix(in srgb,${accent} ${dark ? 18 : 14}%,transparent)`,
    '--bt-msg-w': `${Math.max(55, Math.min(100, prefs.messageWidth || 80)) / 100}`,
    '--bt-content-fs': `${Math.max(12, Math.min(18, prefs.fontSize || 14))}px`,
  };
  for (const [name, pair] of Object.entries(INKS)) {
    vars[`--bt-ink-${name}`] = pair[dark ? 1 : 0];
  }
  return { vars, dark, serifReply: Boolean(themeDef.serifReply) };
}
