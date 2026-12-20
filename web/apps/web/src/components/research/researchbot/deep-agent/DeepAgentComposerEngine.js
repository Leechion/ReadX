/*!
 * DeepAgentComposerEngine — interaction and motion core.
 * Framework agnostic: receives DOM nodes + a MotionRuntime created by
 * motion-runtime.ts. Every controller is an independent instance that can be
 * disposed on unmount.
 */
import gsap from 'gsap';

export const EFFORT_VALUES = ['simple', 'medium', 'deep'];
export const EFFORT_LABELS = ['简单', '中度', '深度'];

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/**
 * Original Deep Agent spring ease (used by both the morphing menu and the
 * effort slider settle animation).
 */
export function springEase(stiffness, damping, duration) {
  const decay = damping / 2;
  const frequency = Math.sqrt(stiffness - decay * decay);
  return (progress) => {
    if (progress === 0 || progress === 1) return progress;
    const time = progress * duration;
    return 1 - Math.exp(-decay * time) * (Math.cos(frequency * time) + (decay / frequency) * Math.sin(frequency * time));
  };
}

/* ------------------------------------------------------------------ */
/* Model menu morphing shell                                           */
/* ------------------------------------------------------------------ */

const MORPH_OPEN = {
  width: { stiffness: 306.25, damping: 28, duration: 0.7, delay: 0 },
  height: { stiffness: 196, damping: 18.34, duration: 0.86, delay: 0.057 },
};
const MORPH_CLOSE = {
  width: { stiffness: 400, damping: 33, duration: 0.64, delay: 0.07 },
  height: { stiffness: 600.25, damping: 40, duration: 0.62, delay: 0 },
};

export const MORPH_COLLAPSED = {
  width: 132,
  height: 34,
  borderRadius: 17,
  opacity: 0,
  filter: 'blur(8px)',
  shadow: '0 0px 0px rgba(31, 38, 48, 0)',
};
export const MORPH_EXPANDED = {
  width: 264,
  borderRadius: 22,
  opacity: 1,
  filter: 'blur(0px)',
  shadow: '0 18px 48px rgba(31, 38, 48, 0.16)',
};

/**
 * MorphingMenuShell controller: one shell, width / height / continuous radius
 * / shadow / opacity / blur animate together and can reverse mid-flight.
 */
export function createMorphController({ panelEl, runtime, reducedMotion = false, onClosed }) {
  let open = false;
  let timeline = null;
  let reduced = Boolean(reducedMotion);
  let targetHeight = 320;
  let disposed = false;

  function snapshotCurrent() {
    if (!panelEl) return {};
    const cs = getComputedStyle(panelEl);
    return {
      width: parseFloat(cs.width) || MORPH_COLLAPSED.width,
      height: parseFloat(cs.height) || MORPH_COLLAPSED.height,
      borderRadius: parseFloat(cs.borderRadius) || MORPH_COLLAPSED.borderRadius,
      opacity: parseFloat(cs.opacity),
      filter: cs.filter && cs.filter !== 'none' ? cs.filter : 'blur(0px)',
      boxShadow: cs.boxShadow && cs.boxShadow !== 'none' ? cs.boxShadow : MORPH_COLLAPSED.shadow,
    };
  }

  function applyCollapsed() {
    if (!panelEl) return;
    panelEl.scrollTop = 0;
    panelEl.scrollLeft = 0;
    gsap.set(panelEl, {
      width: MORPH_COLLAPSED.width,
      height: MORPH_COLLAPSED.height,
      borderRadius: MORPH_COLLAPSED.borderRadius,
      opacity: MORPH_COLLAPSED.opacity,
      filter: MORPH_COLLAPSED.filter,
      boxShadow: MORPH_COLLAPSED.shadow,
      visibility: 'hidden',
      pointerEvents: 'none',
    });
  }

  function reset() {
    timeline?.kill();
    timeline = null;
    if (!panelEl) return;
    gsap.set(panelEl, { clearProps: 'all' });
    applyCollapsed();
  }

  function animateTo(nextOpen) {
    if (!panelEl || disposed) return;
    timeline?.kill();
    timeline = null;
    open = nextOpen;
    panelEl.scrollTop = 0;
    panelEl.scrollLeft = 0;
    if (open) {
      // Measure natural height at the expanded width.
      gsap.set(panelEl, { visibility: 'visible', pointerEvents: 'auto' });
      const previous = {
        width: panelEl.style.width,
        height: panelEl.style.height,
        position: panelEl.style.position,
        visibility: panelEl.style.visibility,
      };
      panelEl.style.width = `${MORPH_EXPANDED.width}px`;
      panelEl.style.height = 'auto';
      targetHeight = Math.max(120, panelEl.offsetHeight || 320);
      panelEl.style.width = previous.width;
      panelEl.style.height = previous.height;
      panelEl.style.visibility = 'visible';
    }

    const current = snapshotCurrent();
    const from = {
      width: open && current.width <= MORPH_COLLAPSED.width + 2 ? MORPH_COLLAPSED.width : current.width,
      height: open && current.height <= MORPH_COLLAPSED.height + 2 ? MORPH_COLLAPSED.height : current.height,
      borderRadius: current.borderRadius,
      opacity: open ? Math.max(current.opacity, 0) : current.opacity,
      filter: current.filter,
      boxShadow: current.boxShadow,
    };

    const target = open
      ? {
          width: MORPH_EXPANDED.width,
          height: targetHeight,
          borderRadius: MORPH_EXPANDED.borderRadius,
          opacity: MORPH_EXPANDED.opacity,
          filter: MORPH_EXPANDED.filter,
          boxShadow: MORPH_EXPANDED.shadow,
        }
      : {
          width: MORPH_COLLAPSED.width,
          height: MORPH_COLLAPSED.height,
          borderRadius: MORPH_COLLAPSED.borderRadius,
          opacity: MORPH_COLLAPSED.opacity,
          filter: MORPH_COLLAPSED.filter,
          boxShadow: MORPH_COLLAPSED.shadow,
        };

    if (reduced) {
      gsap.set(panelEl, {
        ...target,
        visibility: open ? 'visible' : 'hidden',
        pointerEvents: open ? 'auto' : 'none',
      });
      if (!open) onClosed?.();
      return;
    }

    gsap.set(panelEl, { ...from, visibility: 'visible' });
    const cfg = open ? MORPH_OPEN : MORPH_CLOSE;
    const tl = gsap.timeline({
      onComplete: () => {
        if (timeline !== tl) return;
        if (!open) {
          applyCollapsed();
          onClosed?.();
        } else {
          panelEl.scrollTop = 0;
          panelEl.scrollLeft = 0;
          gsap.set(panelEl, { height: 'auto' });
        }
      },
    });
    timeline = tl;
    tl.to(
      panelEl,
      {
        width: target.width,
        duration: cfg.width.duration,
        delay: cfg.width.delay,
        ease: springEase(cfg.width.stiffness, cfg.width.damping, cfg.width.duration),
      },
      0,
    );
    tl.to(
      panelEl,
      {
        height: target.height,
        duration: cfg.height.duration,
        delay: cfg.height.delay,
        ease: springEase(cfg.height.stiffness, cfg.height.damping, cfg.height.duration),
      },
      0,
    );
    tl.to(
      panelEl,
      {
        borderRadius: target.borderRadius,
        boxShadow: target.boxShadow,
        filter: target.filter,
        opacity: target.opacity,
        duration: Math.min(cfg.width.duration, cfg.height.duration),
        ease: 'power2.out',
      },
      0,
    );
  }

  applyCollapsed();

  return {
    open: () => animateTo(true),
    close: () => animateTo(false),
    toggle: () => animateTo(!open),
    isOpen: () => open,
    recalcHeight() {
      if (!panelEl || !open) return;
      const prevH = panelEl.style.height;
      const prevW = panelEl.style.width;
      panelEl.style.visibility = 'visible';
      panelEl.style.width = `${MORPH_EXPANDED.width}px`;
      panelEl.style.height = 'auto';
      targetHeight = Math.max(120, panelEl.offsetHeight || targetHeight);
      panelEl.style.width = prevW;
      panelEl.style.height = prevH;
    },
    setReducedMotion(next) {
      reduced = Boolean(next);
    },
    reset,
    dispose() {
      disposed = true;
      timeline?.kill();
      timeline = null;
    },
  };
}

/* ------------------------------------------------------------------ */
/* Effort slider field & motion (ported from the original Deep Agent code) */
/* ------------------------------------------------------------------ */

export function createEffortField(canvas, getRatio) {
  const ctx = canvas.getContext("2d");
  let width = 0;
  let height = 0;
  let phase = 0;
  let lastTime = 0;
  const stars = Array.from({ length: 64 }, (_, i) => ({
    x: (i * 0.61803398875) % 1,
    y: (i * 0.754877666) % 1,
    size: 0.35 + (i % 5) * 0.13,
    speed: 0.3 + (i % 7) * 0.1,
  }));
  const resize = () => {
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  const draw = (time = 0, still = false, motionBoost = 1) => {
    if (!ctx || width <= 0 || height <= 0) return;
    const ratio = getRatio();
    if (!still) phase += Math.min(Math.max(time - lastTime, 0), 0.05) * (0.16 + ratio * 0.85) * Math.max(1, motionBoost);
    lastTime = time;
    const hue = 210 + ratio * ratio * 63;
    const fill = 32 + (width - 32) * ratio;
    ctx.clearRect(0, 0, width, height);
    const base = ctx.createLinearGradient(0, 0, Math.max(fill, 32), 0);
    base.addColorStop(0, "#30343a");
    base.addColorStop(0.28, `hsl(${hue - 12} 38% 47%)`);
    base.addColorStop(0.65, `hsl(${hue} 79% 70%)`);
    base.addColorStop(1, `hsl(${hue + 5} 88% 70%)`);
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, width, height);
    ctx.save();
    ctx.globalCompositeOperation = "screen";
    for (let band = 0; band < 7; band++) {
      ctx.beginPath();
      for (let x = 0; x <= width + 4; x += 4) {
        const y =
          height * (0.12 + band * 0.15) +
          Math.sin(x * 0.034 + phase + band * 1.8) * 5 +
          Math.sin(x * 0.079 - phase * 0.6 + band) * 2 -
          x * 0.035;
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.lineWidth = 2 + (band % 3) * 2;
      ctx.strokeStyle = `hsla(${hue + band * 2} 90% 87% / ${0.06 + ratio * 0.025})`;
      ctx.stroke();
    }
    const glowX = fill * (0.6 + Math.sin(phase * 0.7) * 0.12);
    const glow = ctx.createRadialGradient(glowX, height * 0.7, 0, glowX, height * 0.7, 46);
    glow.addColorStop(0, `hsla(${hue - 12} 100% 88% / .35)`);
    glow.addColorStop(1, `hsla(${hue} 100% 80% / 0)`);
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, width, height);
    for (const [i, star] of stars.entries()) {
      const x = ((star.x + phase * star.speed * 0.08) % 1) * width;
      const y = ((((star.y - phase * star.speed * 0.04) % 1) + 1) % 1) * height;
      const fade = Math.min(1, x / 55);
      const twinkle = 0.45 + Math.sin(phase * 2 + i * 1.9) * 0.25;
      ctx.fillStyle = `rgba(255,255,255,${fade * twinkle * (0.4 + ratio * 0.6)})`;
      ctx.beginPath();
      ctx.ellipse(x, y, star.size * (1 + ratio * 0.5), star.size * 0.65, -0.45, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
    const shade = ctx.createLinearGradient(0, 0, Math.max(fill, 32), 0);
    shade.addColorStop(0, "rgba(36,39,44,.8)");
    shade.addColorStop(0.45, "rgba(36,39,44,0)");
    ctx.fillStyle = shade;
    ctx.fillRect(0, 0, width, height);
  };
  const observer = new ResizeObserver(() => {
    resize();
    draw(lastTime, true);
  });
  observer.observe(canvas);
  resize();
  return { draw, dispose: () => observer.disconnect() };
}

const SPRING = [
  [0, 0],
  [0.02, 0.015],
  [0.04, 0.0532],
  [0.06, 0.1065],
  [0.08, 0.1686],
  [0.1, 0.2351],
  [0.13, 0.3363],
  [0.16, 0.4332],
  [0.2, 0.5495],
  [0.24, 0.648],
  [0.28, 0.7287],
  [0.33, 0.807],
  [0.38, 0.8646],
  [0.44, 0.9128],
  [0.5, 0.9447],
  [0.57, 0.968],
  [0.65, 0.9834],
  [0.74, 0.9924],
  [0.85, 0.9975],
  [1, 1],
];

function glideEase(progress) {
  const end = SPRING.findIndex(([x]) => x >= progress);
  if (end <= 0) return end === 0 ? 0 : 1;
  const [x0, y0] = SPRING[end - 1];
  const [x1, y1] = SPRING[end];
  return y0 + ((y1 - y0) * (progress - x0)) / (x1 - x0);
}

const returnEase = springEase(400, 23, 0.72);

/**
 * Original Deep Agent effort motion: GSAP tweens a JS state object and writes
 * CSS custom properties on the slider root; the thumb/fill are styled purely
 * from those variables, while the Canvas field follows intensity + drag boost.
 */
export function createEffortMotion(rootEl, canvasEl, initialRatio, initialReducedMotion) {
  const state = { ratio: initialRatio, press: 1, body: 0, lean: 0, boost: 1 };
  let targetRatio = initialRatio;
  let reduced = initialReducedMotion;
  let attached = false;
  let disposed = false;
  let positionTween;
  let pressTween;
  let shapeTween;
  let boostTween;
  const field = createEffortField(canvasEl, () => state.ratio);
  const variables = () => ({
    "--effort-ratio": String(state.ratio),
    "--effort-press": String(state.press),
    "--effort-jelly-x": String(1 + state.body),
    "--effort-jelly-y": String(1 - state.body * 0.3),
    "--effort-jelly-offset": `${-state.lean * 9}px`,
    "--effort-jelly-skew": `${-state.lean * 12}deg`,
    "--effort-jelly-left": `${50 + state.lean * 32}%`,
    "--effort-jelly-right": `${50 - state.lean * 24}%`,
  });
  const context = gsap.context(() => {
    gsap.set(rootEl, variables());
  }, rootEl);
  const paint = () => {
    if (disposed) return;
    for (const [name, value] of Object.entries(variables())) rootEl.style.setProperty(name, value);
    if (reduced) field.draw(gsap.ticker.time, true);
  };
  const draw = (time) => {
    if (!document.hidden) field.draw(time, false, state.boost);
  };
  const syncTicker = () => {
    if (attached) gsap.ticker.remove(draw);
    attached = !reduced;
    field.draw(gsap.ticker.time, true);
    if (attached) gsap.ticker.add(draw);
  };
  const stopTweens = () => {
    positionTween?.kill();
    pressTween?.kill();
    shapeTween?.kill();
    boostTween?.kill();
  };
  syncTicker();
  return {
    moveTo(ratio, immediate) {
      targetRatio = Math.max(0, Math.min(1, ratio));
      positionTween?.kill();
      positionTween = gsap.to(state, {
        ratio: targetRatio,
        duration: immediate || reduced ? 0 : 0.5,
        ease: glideEase,
        onUpdate: paint,
      });
    },
    press() {
      pressTween?.kill();
      pressTween = gsap.to(state, { press: reduced ? 1 : 0.96, duration: reduced ? 0 : 0.08, onUpdate: paint });
    },
    drag(velocity) {
      if (reduced || disposed) return;
      const speed = Math.min(3.5, Math.abs(velocity));
      const deformation = Math.min(0.46, 0.045 + speed * 0.17);
      const lean = Math.sign(velocity) * deformation;
      shapeTween?.kill();
      shapeTween = gsap
        .timeline({ onUpdate: paint })
        .to(state, { body: deformation, lean, duration: 0.09, ease: "power2.out" })
        .to(state, { body: 0, lean: 0, duration: 0.72, ease: returnEase }, ">0.07");
      boostTween?.kill();
      boostTween = gsap.to(state, {
        boost: 1 + Math.min(2.2, 0.55 + speed * 0.6),
        duration: 0.12,
        ease: "power2.out",
      });
    },
    release() {
      pressTween?.kill();
      shapeTween?.kill();
      boostTween?.kill();
      pressTween = gsap.to(state, { press: 1, duration: reduced ? 0 : 0.32, ease: "power2.out", onUpdate: paint });
      shapeTween = gsap.to(state, {
        body: 0,
        lean: 0,
        duration: reduced ? 0 : 0.72,
        ease: returnEase,
        onUpdate: paint,
      });
      boostTween = gsap.to(state, { boost: 1, duration: reduced ? 0 : 0.7, ease: "power2.out" });
    },
    setReducedMotion(next) {
      if (next === reduced) return;
      reduced = next;
      stopTweens();
      Object.assign(state, { ratio: targetRatio, press: 1, body: 0, lean: 0, boost: 1 });
      paint();
      syncTicker();
    },
    dispose() {
      disposed = true;
      stopTweens();
      gsap.ticker.remove(draw);
      field.dispose();
      context.revert();
    },
  };
}

export default {
  EFFORT_VALUES,
  EFFORT_LABELS,
  springEase,
  createMorphController,
  createEffortMotion,
  createEffortField,
};
