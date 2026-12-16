/*!
 * DeepAgentComposer motion runtime.
 * Owns every animation resource of one composer instance (GSAP ticker
 * subscriptions, timers, observers and media-query listeners) so multiple
 * instances on the same page stay isolated and unmounting stops all work.
 */
import gsap from 'gsap';

export interface MotionFrame {
  (time: number, deltaMs: number): void;
}

export interface MotionRuntimeOptions {
  /** Explicit override for prefers-reduced-motion. */
  reducedMotion?: boolean;
}

export interface MotionRuntime {
  readonly gsap: typeof gsap;
  readonly disposed: boolean;
  /** Subscribe a per-frame callback. The GSAP ticker is only active while someone listens. */
  onFrame(fn: MotionFrame): () => void;
  offFrame(fn: MotionFrame): void;
  /** Register a cleanup function (timers, listeners, observers) executed on dispose. */
  addCleanup(fn: () => void): void;
  /** Effective reduced motion flag (override wins over the system media query). */
  isReducedMotion(): boolean;
  /** Change the override at runtime; notifies listeners. */
  setReducedMotion(override: boolean | undefined): void;
  /** Subscribe to reduced-motion changes (system media query or override). */
  onReducedMotionChange(cb: (reduced: boolean) => void): () => void;
  /** Run a timer tracked by this runtime; cleared automatically on dispose. */
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
  dispose(): void;
}

function systemPrefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export function createMotionRuntime(options: MotionRuntimeOptions = {}): MotionRuntime {
  const frames = new Set<MotionFrame>();
  const cleanups = new Set<() => void>();
  const reducedListeners = new Set<(reduced: boolean) => void>();
  let override: boolean | undefined = options.reducedMotion;
  let disposed = false;

  const tickerHandler = (time: number, deltaTime: number) => {
    if (disposed) return;
    // Snapshot so callbacks may safely unsubscribe inside the frame.
    for (const fn of Array.from(frames)) {
      try {
        fn(time, deltaTime);
      } catch {
        /* a broken frame listener must never stop the ticker for others */
      }
    }
  };

  let mediaQuery: MediaQueryList | null = null;
  let mediaHandler: (() => void) | null = null;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      mediaQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
      mediaHandler = () => notifyReduced();
      if (typeof mediaQuery.addEventListener === 'function') {
        mediaQuery.addEventListener('change', mediaHandler);
      } else if (typeof mediaQuery.addListener === 'function') {
        mediaQuery.addListener(mediaHandler);
      }
    } catch {
      mediaQuery = null;
    }
  }

  let lastReduced = override !== undefined ? override : systemPrefersReducedMotion();
  function notifyReduced() {
    const next = override !== undefined ? override : systemPrefersReducedMotion();
    if (next === lastReduced) return;
    lastReduced = next;
    for (const cb of Array.from(reducedListeners)) {
      try {
        cb(next);
      } catch {
        /* ignore listener errors */
      }
    }
  }

  const runtime: MotionRuntime = {
    gsap,
    get disposed() {
      return disposed;
    },
    onFrame(fn) {
      if (disposed) return () => {};
      frames.add(fn);
      if (frames.size === 1) gsap.ticker.add(tickerHandler);
      return () => runtime.offFrame(fn);
    },
    offFrame(fn) {
      if (!frames.delete(fn)) return;
      if (frames.size === 0) gsap.ticker.remove(tickerHandler);
    },
    addCleanup(fn) {
      if (disposed) {
        try {
          fn();
        } catch {
          /* ignore */
        }
        return;
      }
      cleanups.add(fn);
    },
    isReducedMotion() {
      return override !== undefined ? override : systemPrefersReducedMotion();
    },
    setReducedMotion(next) {
      override = next;
      notifyReduced();
    },
    onReducedMotionChange(cb) {
      reducedListeners.add(cb);
      return () => reducedListeners.delete(cb);
    },
    setTimeout(fn, ms) {
      if (disposed) return 0;
      const id = window.setTimeout(() => {
        cleanups.delete(cancel);
        if (!disposed) fn();
      }, ms);
      const cancel = () => window.clearTimeout(id);
      cleanups.add(cancel);
      return id;
    },
    clearTimeout(id) {
      window.clearTimeout(id);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      frames.clear();
      gsap.ticker.remove(tickerHandler);
      if (mediaQuery && mediaHandler) {
        if (typeof mediaQuery.removeEventListener === 'function') {
          mediaQuery.removeEventListener('change', mediaHandler);
        } else if (typeof mediaQuery.removeListener === 'function') {
          mediaQuery.removeListener(mediaHandler);
        }
      }
      mediaQuery = null;
      mediaHandler = null;
      for (const fn of Array.from(cleanups)) {
        try {
          fn();
        } catch {
          /* ignore cleanup errors */
        }
      }
      cleanups.clear();
      reducedListeners.clear();
    },
  };

  return runtime;
}

/** No-op fallback used when a component renders without a runtime. */
export function createDetachedRuntime(): MotionRuntime {
  return createMotionRuntime({ reducedMotion: false });
}
