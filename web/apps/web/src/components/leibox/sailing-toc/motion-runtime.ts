/**
 * SailingToc motion runtime — zero-dependency reduced-motion watcher,
 * visibility/offscreen pause guard, and deterministic cleanup registry.
 */

export interface MotionPreferenceHandle {
  readonly reduced: boolean;
  setOverride: (override: boolean | undefined) => void;
  destroy: () => void;
}

export function createReducedMotionWatcher(
  initialOverride: boolean | undefined,
  onChange: (reduced: boolean) => void,
): MotionPreferenceHandle {
  let override = initialOverride;
  const mq =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;

  const compute = () => (typeof override === 'boolean' ? override : Boolean(mq?.matches));
  let current = compute();

  const handleMediaChange = () => {
    const next = compute();
    if (next !== current) {
      current = next;
      onChange(next);
    }
  };

  if (mq) {
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', handleMediaChange);
    } else if (typeof mq.addListener === 'function') {
      mq.addListener(handleMediaChange);
    }
  }

  return {
    get reduced() {
      return current;
    },
    setOverride(nextOverride: boolean | undefined) {
      override = nextOverride;
      const next = compute();
      if (next !== current) {
        current = next;
        onChange(next);
      }
    },
    destroy() {
      if (!mq) return;
      if (typeof mq.removeEventListener === 'function') {
        mq.removeEventListener('change', handleMediaChange);
      } else if (typeof mq.removeListener === 'function') {
        mq.removeListener(handleMediaChange);
      }
    },
  };
}

export function createVisibilityGuard(
  target: Element,
  onVisibilityChange: (visible: boolean) => void,
): { readonly visible: boolean; destroy: () => void } {
  let inViewport = true;
  let pageVisible = typeof document === 'undefined' ? true : !document.hidden;
  let visible = inViewport && pageVisible;

  const notify = () => {
    const next = inViewport && pageVisible;
    if (next !== visible) {
      visible = next;
      onVisibilityChange(next);
    }
  };

  const onDocVisibility = () => {
    pageVisible = !document.hidden;
    notify();
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onDocVisibility);
  }

  let io: IntersectionObserver | null = null;
  if (typeof IntersectionObserver !== 'undefined') {
    io = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        inViewport = entry.isIntersecting && entry.intersectionRatio > 0;
        notify();
      },
      { threshold: 0.01 },
    );
    io.observe(target);
  }

  return {
    get visible() {
      return visible;
    },
    destroy() {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onDocVisibility);
      }
      io?.disconnect();
    },
  };
}
