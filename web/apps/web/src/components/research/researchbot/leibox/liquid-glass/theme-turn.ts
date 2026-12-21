// Original theme switch: bilalgursen/liquid-glass, MIT. Preserve palette and timing.
export const THEME_TURN = {
  look: 'band' as const,
  gather: 620,
  hold: 1,
  strike: 1,
  snap: 440,
  release: 220,
  run: 2700,
  tight: 28,
  curve: 0.12,
  alpha: 1.1,
  brightness: 1.15,
  dim: 1.15,
  swell: 0.15,
  tones: 0,
  soft: 1.2,
  dusk: 0.09,
};

export const THEME_PALETTE = {
  dark: {
    a: [0.6845, 0.4668, 0.5485] as [number, number, number],
    b: [0.3523, 0.3275, 0.4449] as [number, number, number],
    c: [0.5, 0.5, 0.5] as [number, number, number],
    d: [0.8777, 0.2144, 0.525] as [number, number, number],
  },
  light: {
    a: [0.2145, 0.5587, 0.8347] as [number, number, number],
    b: [0.258, 0.2285, 0.173] as [number, number, number],
    c: [0.5, 0.5, 0.5] as [number, number, number],
    d: [0.3511, 0.9302, 0.6401] as [number, number, number],
  },
};

export const loadThemeSweep = () => import('./glass-sweep');
export const warmThemeSweep = () => {
  void loadThemeSweep().catch(() => {});
};

export type GlassTheme = 'light' | 'dark';

let turningTheme = false;
export const isTurningGlassTheme = () => turningTheme;

const isWebKit =
  typeof navigator !== 'undefined' &&
  /AppleWebKit/i.test(navigator.userAgent) &&
  !/Chrome|Chromium|Edg/i.test(navigator.userAgent);

/** The callback commits the host's theme inside the engine's view transition. */
export function turnGlassTheme(
  next: GlassTheme,
  control: HTMLElement | undefined | null,
  change: () => void,
) {
  const runChange = () => {
    turningTheme = true;
    try {
      change();
    } finally {
      turningTheme = false;
    }
  };
  if (
    !control ||
    typeof document === 'undefined' ||
    document.hidden ||
    matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    runChange();
    return;
  }
  void loadThemeSweep().then(({ sweepFrom, sweepPage }) => {
    const { at, keep, above } = sweepFrom(control, 'bottom-left');
    // macOS WKWebView: skip the heavy CPU dom-snapshot lean pass, PNG veil mask, and
    // redundant full-DOM view-transition-name walks; render the soft band at 1x DPR.
    const tune = isWebKit
      ? {
          ...THEME_TURN,
          gather: 40,
          release: 160,
          run: 1400,
          soft: 0,
          dusk: 0,
          palette: THEME_PALETTE[next],
        }
      : { ...THEME_TURN, palette: THEME_PALETTE[next] };
    if (
      !sweepPage({
        at,
        keep,
        above,
        from: 'bottom-left',
        colors: null,
        lean: !isWebKit,
        unname: false,
        dpr: isWebKit ? 1 : undefined,
        tune,
        work: Promise.resolve(),
        change: runChange,
      })
    ) {
      runChange();
    }
  }, runChange);
}
