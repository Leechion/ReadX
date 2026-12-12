import type { ReactNode } from 'react';

export interface CanvasPaletteEntry {
  id: string;
  label: string;
  color: string;
}

export const CANVAS_PALETTE: readonly CanvasPaletteEntry[] = [
  { id: 'accent', label: '青松绿', color: 'var(--color-accent)' },
  { id: 'info', label: '湖水蓝', color: 'var(--color-info)' },
  { id: 'amber', label: '琥珀金', color: 'var(--color-warn)' },
  { id: 'rose', label: '珊瑚红', color: 'var(--color-bad)' },
  { id: 'violet', label: '紫罗兰', color: 'var(--color-entity-4)' },
  { id: 'neutral', label: '石板灰', color: 'var(--color-ink-faint)' },
] as const;

export function canvasTint(value: string | null | undefined): string | null {
  if (!value) return null;
  const entry = CANVAS_PALETTE.find((item) => item.id === value);
  return entry ? entry.color : null;
}

/** Tinted background wash rendered behind a node surface without blocking pointer hit-tests. */
export function ColorWash({
  color,
  className = '',
  opacity = 0.1,
}: {
  color: string | null | undefined;
  className?: string;
  opacity?: number;
}) {
  const tint = canvasTint(color);
  if (!tint) return null;
  return (
    <div
      className={`pointer-events-none absolute inset-0 ${className}`}
      style={{ backgroundColor: tint, opacity }}
      aria-hidden="true"
    />
  );
}

export function ColorDot({
  value,
  active,
  size = 12,
  className = '',
}: {
  value: string | null | undefined;
  active?: boolean;
  size?: number;
  className?: string;
}) {
  const tint = canvasTint(value);
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center rounded-full border ${
        active ? 'ring-2 ring-accent ring-offset-1 ring-offset-surface' : ''
      } ${className}`}
      style={{
        width: size,
        height: size,
        backgroundColor: tint ?? 'transparent',
        borderColor: tint ?? 'var(--color-line-strong)',
      }}
      aria-hidden="true"
    />
  );
}

export function ColorPalette({
  value,
  onSelect,
}: {
  value: string | null | undefined;
  onSelect: (color: string) => void;
}) {
  return (
    <div className="grid grid-cols-6 gap-1 p-1">
      {CANVAS_PALETTE.map((entry) => {
        const isActive = value === entry.id;
        return (
          <button
            key={entry.id}
            type="button"
            className="inline-flex size-6 items-center justify-center rounded-md border-0 bg-transparent cursor-pointer transition-colors hover:bg-surface-hover"
            onClick={() => onSelect(isActive ? '' : entry.id)}
            aria-label={entry.label}
            title={isActive ? `${entry.label}（点击清除）` : entry.label}
          >
            <ColorDot value={entry.id} active={isActive} size={13} />
          </button>
        );
      })}
    </div>
  );
}

export const GRID_CHOICES = [1, 2, 3, 4, 5, 6] as const;

export function GridChoice({
  label,
  active,
  onSelect,
}: {
  label: string;
  active: boolean;
  onSelect: () => void;
}): ReactNode {
  return (
    <button
      type="button"
      className={`inline-flex h-6 items-center justify-center rounded-md border-0 px-1.5 text-[11px] font-medium cursor-pointer transition-colors ${
        active
          ? 'bg-accent text-on-accent'
          : 'bg-transparent text-ink-muted hover:bg-surface-hover hover:text-ink'
      }`}
      onClick={onSelect}
    >
      {label}
    </button>
  );
}
