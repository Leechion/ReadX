import { useEffect, type RefObject } from 'react';
import { useReactFlow } from '@xyflow/react';

const PAN_EXEMPT_SELECTOR =
  '.react-flow__panel, .react-flow__minimap, input, textarea, select, [contenteditable="true"], [contenteditable=""]';
const PAN_BUTTONS_MASK = 6; // Right (2) | Middle (4)

function isPanButton(button: number): boolean {
  return button === 1 || button === 2;
}

/**
 * Right-drag and middle-drag panning across the entire canvas surface,
 * including over ReactFlow nodes whose `nopan` wrapper otherwise blocks d3-zoom.
 */
export function useCanvasRightDragPan(surfaceRef: RefObject<HTMLElement | null>): void {
  const { getViewport, setViewport } = useReactFlow();

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;

    let origin: { clientX: number; clientY: number; x: number; y: number; zoom: number } | null = null;

    const stop = () => {
      if (!origin) return;
      origin = null;
      surface.removeAttribute('data-canvas-panning');
      window.removeEventListener('mousemove', onMouseMove, true);
      window.removeEventListener('mouseup', onMouseUp, true);
      window.removeEventListener('blur', stop);
    };

    const onMouseMove = (e: MouseEvent) => {
      if (!origin) return;
      if ((e.buttons & PAN_BUTTONS_MASK) === 0) {
        stop();
        return;
      }
      void setViewport({
        x: origin.x + (e.clientX - origin.clientX),
        y: origin.y + (e.clientY - origin.clientY),
        zoom: origin.zoom,
      });
    };

    const onMouseUp = (e: MouseEvent) => {
      if (!origin || !isPanButton(e.button)) return;
      stop();
    };

    const onMouseDown = (e: MouseEvent) => {
      if (!isPanButton(e.button)) return;
      const target = e.target;
      if (target instanceof Element && target.closest(PAN_EXEMPT_SELECTOR) != null) return;
      const viewport = getViewport();
      origin = {
        clientX: e.clientX,
        clientY: e.clientY,
        x: viewport.x,
        y: viewport.y,
        zoom: viewport.zoom,
      };
      surface.setAttribute('data-canvas-panning', '');
      window.addEventListener('mousemove', onMouseMove, true);
      window.addEventListener('mouseup', onMouseUp, true);
      window.addEventListener('blur', stop);
      e.preventDefault();
      e.stopPropagation();
    };

    const onContextMenu = (e: MouseEvent) => {
      const target = e.target;
      if (target instanceof Element && target.closest(PAN_EXEMPT_SELECTOR) != null) return;
      e.preventDefault();
    };

    surface.addEventListener('mousedown', onMouseDown, true);
    surface.addEventListener('contextmenu', onContextMenu, true);
    return () => {
      surface.removeEventListener('mousedown', onMouseDown, true);
      surface.removeEventListener('contextmenu', onContextMenu, true);
      stop();
    };
  }, [surfaceRef, getViewport, setViewport]);
}
