export type FrameCallback = (dt: number, nowSec: number) => void;

export interface MotionRuntimeOptions {
  target: HTMLElement;
  paused?: boolean;
  reducedMotion?: boolean;
  maxStep?: number;
  onFrame: FrameCallback;
  onStateChange?: (state: { active: boolean; reducedMotion: boolean; paused: boolean }) => void;
}

export interface MotionRuntime {
  isReducedMotion(): boolean;
  isActive(): boolean;
  setPaused(paused: boolean): void;
  setReducedMotion(override: boolean | undefined): void;
  wake(): void;
  destroy(): void;
}

export function stepMassSpring(
  state: { x: number; v: number },
  target: number,
  stiffness: number,
  damping: number,
  dt: number,
  maxStep = 1 / 120,
): boolean {
  let remaining = Math.min(Math.max(dt, 0), 0.1);
  if (remaining === 0) return Math.abs(state.x - target) > 1e-4 || Math.abs(state.v) > 1e-4;
  while (remaining > 0) {
    const h = Math.min(remaining, maxStep);
    const force = -stiffness * (state.x - target) - damping * state.v;
    state.v += force * h;
    state.x += state.v * h;
    remaining -= h;
  }
  const settled = Math.abs(state.x - target) < 0.0008 && Math.abs(state.v) < 0.0008;
  if (settled) {
    state.x = target;
    state.v = 0;
  }
  return !settled;
}

export function createMotionRuntime(options: MotionRuntimeOptions): MotionRuntime {
  const { target, maxStep = 1 / 120, onFrame, onStateChange } = options;
  let paused = Boolean(options.paused);
  let reducedOverride: boolean | undefined = options.reducedMotion;
  let destroyed = false;
  let rafId = 0;
  let lastTs = 0;
  let inViewport = true;
  let docVisible = typeof document !== 'undefined' ? !document.hidden : true;
  const startTime = typeof performance !== 'undefined' ? performance.now() : 0;

  const mediaQuery =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;

  const computeReduced = () =>
    typeof reducedOverride === 'boolean' ? reducedOverride : Boolean(mediaQuery?.matches);

  const canRun = () => !destroyed && !paused && inViewport && docVisible;

  const emitState = () => {
    onStateChange?.({ active: canRun(), reducedMotion: computeReduced(), paused });
  };

  const stopLoop = () => {
    if (rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    lastTs = 0;
  };

  const tick = (ts: number) => {
    rafId = 0;
    if (!canRun()) return;
    if (lastTs === 0) lastTs = ts;
    const rawDt = Math.max(0, (ts - lastTs) / 1000);
    lastTs = ts;
    const dt = Math.min(rawDt, maxStep * 6);
    onFrame(dt, (ts - startTime) / 1000);
    if (canRun()) {
      rafId = requestAnimationFrame(tick);
    }
  };

  const wake = () => {
    if (!canRun() || rafId || typeof requestAnimationFrame !== 'function') return;
    lastTs = 0;
    rafId = requestAnimationFrame(tick);
  };

  const onVisibility = () => {
    docVisible = typeof document !== 'undefined' ? !document.hidden : true;
    if (canRun()) wake();
    else stopLoop();
    emitState();
  };

  const onMediaChange = () => {
    emitState();
    if (canRun()) wake();
  };

  let observer: IntersectionObserver | null = null;
  if (typeof IntersectionObserver !== 'undefined') {
    observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        inViewport = entry ? entry.isIntersecting : true;
        if (canRun()) wake();
        else stopLoop();
        emitState();
      },
      { threshold: 0 },
    );
    observer.observe(target);
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility);
  }
  if (mediaQuery) {
    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', onMediaChange);
    } else if (typeof mediaQuery.addListener === 'function') {
      mediaQuery.addListener(onMediaChange);
    }
  }

  wake();

  return {
    isReducedMotion: computeReduced,
    isActive: canRun,
    setPaused(nextPaused: boolean) {
      paused = Boolean(nextPaused);
      if (canRun()) wake();
      else stopLoop();
      emitState();
    },
    setReducedMotion(override: boolean | undefined) {
      reducedOverride = override;
      emitState();
      if (canRun()) wake();
    },
    wake,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      stopLoop();
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
      if (mediaQuery) {
        if (typeof mediaQuery.removeEventListener === 'function') {
          mediaQuery.removeEventListener('change', onMediaChange);
        } else if (typeof mediaQuery.removeListener === 'function') {
          mediaQuery.removeListener(onMediaChange);
        }
      }
    },
  };
}
