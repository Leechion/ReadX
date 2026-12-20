import { useEffect, useRef, type RefObject } from 'react';
import {
  startWorkspaceBurnTransition,
  type WorkspaceBurnController,
  type WorkspaceBurnDirection,
} from './WorkspaceBurnEngine';

export interface WorkspaceBurnOverlayProps {
  direction: WorkspaceBurnDirection;
  clipTargetRef: RefObject<HTMLDivElement | null>;
  origin?: { x: number; y: number } | null;
  ready: boolean;
  onCommit: () => void;
  onComplete: () => void;
}

/**
 * Fullscreen 3-canvas WebGL2 paper-burn overlay driving the Research <-> 摸鱼界面 transition:
 *  - z-index 95: Base scorched paper edge + Voronoi charcoal ember cracks + Navier-Stokes smoke
 *  - z-index 96: Multi-pass 4-level Kawase HDR luminous fluid fire plumes
 *  - z-index 97: 780 Canvas2D tumbling jagged charred paper scraps, soot, and glowing sparks
 */
export function WorkspaceBurnOverlay({
  direction,
  clipTargetRef,
  origin,
  ready,
  onCommit,
  onComplete,
}: WorkspaceBurnOverlayProps) {
  const baseCanvasRef = useRef<HTMLCanvasElement>(null);
  const bloomCanvasRef = useRef<HTMLCanvasElement>(null);
  const particlesCanvasRef = useRef<HTMLCanvasElement>(null);
  const onCommitRef = useRef(onCommit);
  const onCompleteRef = useRef(onComplete);
  onCommitRef.current = onCommit;
  onCompleteRef.current = onComplete;

  useEffect(() => {
    if (!ready) return;
    let controller: WorkspaceBurnController | null = null;
    let cancelled = false;
    let waitFrames = 0;

    const tryStart = () => {
      if (cancelled) return;
      const clipTarget = clipTargetRef.current;
      const baseCanvas = baseCanvasRef.current;
      const bloomCanvas = bloomCanvasRef.current;
      const particlesCanvas = particlesCanvasRef.current;
      if (!clipTarget || !baseCanvas || !bloomCanvas || !particlesCanvas) {
        if (waitFrames++ < 15) {
          requestAnimationFrame(tryStart);
        } else {
          onCommitRef.current();
          onCompleteRef.current();
        }
        return;
      }

      controller = startWorkspaceBurnTransition({
        direction,
        clipTarget,
        baseCanvas,
        bloomCanvas,
        particlesCanvas,
        origin,
        onCommit: () => onCommitRef.current(),
        onComplete: () => onCompleteRef.current(),
      });
    };

    const startRaf = requestAnimationFrame(tryStart);
    return () => {
      cancelled = true;
      cancelAnimationFrame(startRaf);
      controller?.cancel();
      controller = null;
    };
  }, [direction, origin, ready, clipTargetRef]);

  return (
    <div
      className="rx-burn-overlay"
      data-burn-direction={direction}
      aria-hidden="true"
    >
      <canvas ref={baseCanvasRef} className="rx-burn-overlay__base" />
      <canvas ref={bloomCanvasRef} className="rx-burn-overlay__bloom" />
      <canvas ref={particlesCanvasRef} className="rx-burn-overlay__particles" />
    </div>
  );
}
