import {
  ThinkingParticlesCanvasEngine,
  type ThemeColorConfig,
  type ThinkingParticlesCanvasOptions,
} from './ThinkingParticlesEngine';

export interface MotionRuntimeOptions extends ThinkingParticlesCanvasOptions {
  paused?: boolean;
  onTickElapsed?: (elapsedSec: number) => void;
}

export interface MotionRuntimeController {
  setShape: (idx: number) => void;
  setPaused: (paused: boolean) => void;
  setReducedMotion: (override?: boolean) => void;
  setThemeColors: (colors: ThemeColorConfig) => void;
  rotateBy: (deltaYaw: number) => void;
  resetRotation: () => void;
  destroy: () => void;
}

/**
 * Single-RAF lifecycle runtime for a ThinkingParticlesCanvasEngine instance.
 * Automatically pauses when page is hidden, canvas is offscreen, or paused === true;
 * resumes without time jumps; cleans up RAF, IntersectionObserver, MediaQuery & DOM listeners on destroy().
 */
export function mountThinkingParticlesRuntime(
  canvas: HTMLCanvasElement,
  options: MotionRuntimeOptions = {},
): MotionRuntimeController {
  const mql =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;

  let reducedOverride: boolean | undefined = options.reducedMotion;
  const resolveReduced = () =>
    typeof reducedOverride === 'boolean' ? reducedOverride : Boolean(mql?.matches);

  const engine = new ThinkingParticlesCanvasEngine(canvas, {
    ...options,
    reducedMotion: resolveReduced(),
  });

  let rafId: number | null = null;
  let lastTs = 0;
  let elapsed = 0;
  let paused = Boolean(options.paused);
  let visible = true;
  let hidden = typeof document !== 'undefined' ? document.hidden : false;
  let destroyed = false;
  let needsStaticRedraw = true;

  const shouldAnimate = () => !destroyed && !paused && visible && !hidden && !resolveReduced();

  const stopLoop = () => {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    lastTs = 0;
  };

  const drawStaticOnce = () => {
    if (destroyed) return;
    engine.render();
    needsStaticRedraw = false;
  };

  const tick = (now: number) => {
    rafId = null;
    if (destroyed) return;
    if (!shouldAnimate()) {
      if (needsStaticRedraw) drawStaticOnce();
      return;
    }
    const dt = lastTs > 0 ? Math.min(0.05, Math.max(0, (now - lastTs) / 1000)) : 1 / 60;
    lastTs = now;
    elapsed += dt;
    engine.step(dt);
    engine.render();
    options.onTickElapsed?.(elapsed);
    rafId = window.requestAnimationFrame(tick);
  };

  const ensureLoop = () => {
    if (destroyed) return;
    if (shouldAnimate()) {
      if (rafId === null) {
        lastTs = 0;
        rafId = window.requestAnimationFrame(tick);
      }
    } else {
      stopLoop();
      drawStaticOnce();
    }
  };

  // Visibility & offscreen observers
  const onVisibility = () => {
    hidden = document.hidden;
    if (hidden) stopLoop();
    else ensureLoop();
  };
  document.addEventListener('visibilitychange', onVisibility);

  let io: IntersectionObserver | null = null;
  if (typeof IntersectionObserver !== 'undefined') {
    io = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        visible = entry ? entry.isIntersecting : true;
        if (!visible) stopLoop();
        else ensureLoop();
      },
      { threshold: 0.01 },
    );
    io.observe(canvas);
  }

  // prefers-reduced-motion live updates
  const onMqlChange = () => {
    engine.setReducedMotion(resolveReduced());
    needsStaticRedraw = true;
    ensureLoop();
  };
  if (mql) {
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onMqlChange);
    } else if (typeof mql.addListener === 'function') {
      mql.addListener(onMqlChange);
    }
  }

  // Pointer drag rotation (0.008 rad/px) with touch-action: pan-y preserved
  let dragging = false;
  let lastX = 0;
  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    dragging = true;
    lastX = e.clientX;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };
  const onPointerMove = (e: PointerEvent) => {
    if (!dragging) return;
    const dx = e.clientX - lastX;
    lastX = e.clientX;
    if (Math.abs(dx) > 0) {
      engine.rotateBy(dx * 0.008);
      if (!shouldAnimate()) drawStaticOnce();
    }
  };
  const onPointerUp = (e: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    try {
      canvas.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };

  // Keyboard rotation: ArrowLeft/ArrowRight +-0.18 rad, Home reset
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      engine.rotateBy(-0.18);
      if (!shouldAnimate()) drawStaticOnce();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      engine.rotateBy(0.18);
      if (!shouldAnimate()) drawStaticOnce();
    } else if (e.key === 'Home') {
      e.preventDefault();
      engine.resetRotation();
      if (!shouldAnimate()) drawStaticOnce();
    }
  };

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);
  canvas.addEventListener('keydown', onKeyDown);

  // Initial kick
  engine.render();
  ensureLoop();

  return {
    setShape(idx: number) {
      engine.setShape(idx);
      needsStaticRedraw = true;
      if (!shouldAnimate()) {
        engine.settle();
        drawStaticOnce();
      }
    },
    setPaused(nextPaused: boolean) {
      paused = nextPaused;
      if (paused) {
        engine.settle();
        needsStaticRedraw = true;
        drawStaticOnce();
      }
      ensureLoop();
    },
    setReducedMotion(override?: boolean) {
      reducedOverride = override;
      engine.setReducedMotion(resolveReduced());
      needsStaticRedraw = true;
      ensureLoop();
    },
    setThemeColors(colors: ThemeColorConfig) {
      engine.setThemeColors(colors);
      needsStaticRedraw = true;
      if (!shouldAnimate()) drawStaticOnce();
    },
    rotateBy(deltaYaw: number) {
      engine.rotateBy(deltaYaw);
      if (!shouldAnimate()) drawStaticOnce();
    },
    resetRotation() {
      engine.resetRotation();
      if (!shouldAnimate()) drawStaticOnce();
    },
    destroy() {
      destroyed = true;
      stopLoop();
      document.removeEventListener('visibilitychange', onVisibility);
      io?.disconnect();
      if (mql) {
        if (typeof mql.removeEventListener === 'function') {
          mql.removeEventListener('change', onMqlChange);
        } else if (typeof mql.removeListener === 'function') {
          mql.removeListener(onMqlChange);
        }
      }
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
      canvas.removeEventListener('keydown', onKeyDown);
    },
  };
}
