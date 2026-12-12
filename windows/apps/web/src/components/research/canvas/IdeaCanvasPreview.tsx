import { memo, type CSSProperties } from 'react';
import type { IdeaCanvasBoard } from '../../../api/client';
import { Icon } from '../../ui/Icon';
import { computeBoardPreviewRects, isRegionKind, type PreviewRect } from './ideaCanvasModel';
import { canvasTint } from './ideaCanvasSwatches';

const PAD_RATIO = 0.08;
const MIN_EXTENT = 1100;

const DOTS: CSSProperties = {
  backgroundImage:
    'radial-gradient(circle, color-mix(in oklab, var(--color-ink-faint) 24%, transparent) 1px, transparent 1.2px)',
  backgroundSize: '14px 14px',
};

function previewFrame(rects: readonly PreviewRect[]) {
  if (rects.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of rects) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.width);
    maxY = Math.max(maxY, r.y + r.height);
  }
  const width = Math.max(maxX - minX, MIN_EXTENT);
  const height = Math.max(maxY - minY, MIN_EXTENT * 0.56);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const padX = width * PAD_RATIO;
  const padY = height * PAD_RATIO;
  return {
    x: cx - width / 2 - padX,
    y: cy - height / 2 - padY,
    width: width + padX * 2,
    height: height + padY * 2,
  };
}

function shapeStyle(rect: PreviewRect) {
  const tint = canvasTint(rect.color);
  if (isRegionKind(rect.kind)) {
    return {
      fill: tint ?? 'var(--color-ink-faint)',
      fillOpacity: tint ? 0.14 : 0.08,
      stroke: tint ?? 'var(--color-ink)',
      radius: 22,
    };
  }
  if (rect.kind === 'paper') {
    return {
      fill: tint ?? 'var(--color-info)',
      fillOpacity: 0.28,
      stroke: 'var(--color-ink)',
      radius: 12,
    };
  }
  return {
    fill: tint ?? 'var(--color-surface)',
    fillOpacity: tint ? 0.32 : 1,
    stroke: 'var(--color-ink)',
    radius: 12,
  };
}

export const IdeaCanvasPreview = memo(function IdeaCanvasPreview({
  board,
  className = '',
}: {
  board: IdeaCanvasBoard;
  className?: string;
}) {
  const rects = computeBoardPreviewRects(board);
  const frame = previewFrame(rects);

  return (
    <div className={className} style={DOTS} aria-hidden="true">
      {frame ? (
        <svg
          className="size-full"
          viewBox={`${frame.x} ${frame.y} ${frame.width} ${frame.height}`}
          preserveAspectRatio="xMidYMid meet"
        >
          {rects.map((rect, idx) => {
            const shape = shapeStyle(rect);
            return (
              <rect
                key={idx}
                x={rect.x}
                y={rect.y}
                width={rect.width}
                height={rect.height}
                rx={shape.radius}
                fill={shape.fill}
                fillOpacity={shape.fillOpacity}
                stroke={shape.stroke}
                strokeOpacity={0.25}
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
              />
            );
          })}
        </svg>
      ) : (
        <div className="flex size-full items-center justify-center text-ink-faint/40">
          <Icon name="map" size={28} />
        </div>
      )}
    </div>
  );
});
