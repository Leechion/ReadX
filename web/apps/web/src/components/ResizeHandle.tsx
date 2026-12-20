import { useRef, useState } from 'react';

/**
 * LeiBox `elastic-panel-resize` bending quadratic-Bezier splitter handle.
 * Used globally across Library sidebar/inspector, Reader sidebars, and LaTeX Studio.
 */
export function ResizeHandle({
  label,
  value,
  onStart,
  onStep,
  onReset,
}: {
  label: string;
  value: number;
  onStart: () => (delta: number) => void;
  onStep: (delta: number) => void;
  onReset: () => void;
}) {
  const drag = useRef<{ x: number; lastX: number; resize: (delta: number) => void } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [bend, setBend] = useState(0);

  const endDrag = () => {
    drag.current = null;
    setDragging(false);
    setBend(0);
  };

  const d = `M12 10 Q${12 + bend} 38 12 66`;

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={0}
      aria-valuenow={Math.round(value)}
      tabIndex={0}
      className={`reader-resize-handle rx-elastic-handle${dragging ? ' is-dragging' : ''}`}
      title={`${label}；双击恢复默认宽度，方向键微调`}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, lastX: event.clientX, resize: onStart() };
        setDragging(true);
      }}
      onPointerMove={(event) => {
        if (!drag.current) return;
        const velocity = event.clientX - drag.current.lastX;
        drag.current.lastX = event.clientX;
        setBend(Math.max(-9, Math.min(9, velocity * 0.85)));
        drag.current.resize(event.clientX - drag.current.x);
      }}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onDoubleClick={onReset}
      onKeyDown={(event) => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          onStep(event.key === 'ArrowLeft' ? -16 : 16);
        } else if (event.key === 'Home') {
          event.preventDefault();
          onReset();
        }
      }}
    >
      <svg className="rx-elastic-handle__svg" viewBox="0 0 24 76" aria-hidden="true">
        <path className="rx-elastic-handle__glow" d={d} />
        <path className="rx-elastic-handle__stroke" d={d} />
      </svg>
    </div>
  );
}
