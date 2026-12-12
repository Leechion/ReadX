import { useEffect, type RefObject } from 'react';

const NO_MARQUEE_SELECTOR = '.react-flow__node, .react-flow__panel, .react-flow__minimap, .react-flow__controls';

/** Prevents native text selection sweeps when left-dragging a marquee box across the board. */
export function useCanvasMarqueeTextGuard(surfaceRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;

    let active = false;

    const stop = () => {
      if (!active) return;
      active = false;
      surface.removeAttribute('data-canvas-marquee');
      window.removeEventListener('mouseup', stop, true);
      window.removeEventListener('blur', stop);
    };

    const onMouseDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const target = e.target;
      if (target instanceof Element && target.closest(NO_MARQUEE_SELECTOR) != null) return;
      active = true;
      surface.setAttribute('data-canvas-marquee', '');
      window.getSelection()?.removeAllRanges();
      window.addEventListener('mouseup', stop, true);
      window.addEventListener('blur', stop);
    };

    surface.addEventListener('mousedown', onMouseDown, true);
    return () => {
      surface.removeEventListener('mousedown', onMouseDown, true);
      stop();
    };
  }, [surfaceRef]);
}
