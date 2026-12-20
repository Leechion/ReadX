/*!
 * ReadX Lab LeiBox Motion Kit
 * Adapted from MIT LeiBox components (https://leibox.pantoria.cn):
 * thinking-orbs, border-beam, bot-avatars, tactile-push-button,
 * ai-generating, thinking-particles, elastic-panel-resize, stacked-metadata, upload-tile.
 */
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ThinkingOrb, type OrbState } from 'thinking-orbs';
import { BorderBeam, type BorderBeamColorVariant, type BorderBeamSize } from 'border-beam';
import {
  BotAvatar,
  type BotAvatarShading,
  type BotAvatarState,
  type BotAvatarType,
} from 'bot-avatars';
import { GRADIENTS, INKS } from '../tokens';
import { GlassButton } from './liquid-glass/glass-button';

/** Shared singleton dark-theme observer across all LeiBox widgets (1 MutationObserver total). */
let sharedLabTheme: 'dark' | 'light' = 'light';
let sharedThemeObs: MutationObserver | null = null;
const themeListeners = new Set<() => void>();

function readLabDarkTheme(): 'dark' | 'light' {
  if (typeof document === 'undefined') return 'light';
  const root = document.querySelector('.dsb-root');
  return root?.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light';
}

function subscribeLabDarkTheme(listener: () => void): () => void {
  themeListeners.add(listener);
  if (typeof document !== 'undefined' && !sharedThemeObs) {
    sharedLabTheme = readLabDarkTheme();
    const sync = () => {
      const next = readLabDarkTheme();
      if (next !== sharedLabTheme) {
        sharedLabTheme = next;
        themeListeners.forEach((fn) => fn());
      }
    };
    const root = document.querySelector('.dsb-root');
    sharedThemeObs = new MutationObserver(sync);
    if (root) {
      sharedThemeObs.observe(root, { attributes: true, attributeFilter: ['data-ds-dark-theme'] });
    } else {
      sharedThemeObs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-ds-dark-theme'] });
    }
  }
  return () => {
    themeListeners.delete(listener);
    if (themeListeners.size === 0 && sharedThemeObs) {
      sharedThemeObs.disconnect();
      sharedThemeObs = null;
    }
  };
}

export function useLabDarkTheme(): 'dark' | 'light' {
  return useSyncExternalStore(subscribeLabDarkTheme, readLabDarkTheme, () => 'light');
}

const SHAPE_TO_BOT_AVATAR: Record<string, BotAvatarType> = {
  whale: 'puddle',
  star: 'star',
  moon: 'circle',
  cloud: 'cloud',
  spark: 'hexagon',
  bear: 'blob',
  puppy: 'ghost',
  kitty: 'cat',
  bunny: 'pill',
  octopus: 'alien',
  sprout: 'clover',
  bloom: 'flower',
  acorn: 'drop',
  squircle: 'square',
  gumdrop: 'droid',
  peanut: 'triangle',
  saucer: 'mech',
  beacon: 'mech',
  pebbles: 'pebble',
  plus: 'clover',
  owl: 'mech',
  frog: 'clover',
  fox: 'cat',
};

export function resolveBotHexColor(colorKey?: string): string {
  if (!colorKey) return '#1f2630';
  if (colorKey.startsWith('#')) return colorKey;
  const grad = GRADIENTS[colorKey];
  if (grad && grad.length > 0) return grad[1]?.[1] ?? grad[0]?.[1] ?? '#00B8D4';
  const pair = INKS[colorKey];
  return pair ? pair[0] : '#2563EB';
}

/**
 * Live Canvas 2D Bot Avatar powered by MIT `bot-avatars`.
 */
export function LabBotAvatar({
  shape,
  color,
  size = 36,
  state = 'idle',
  presenceStatus,
  isMain = false,
  paused = false,
  shading = 'smooth',
  className = '',
}: {
  shape?: string;
  color?: string;
  size?: number;
  state?: 'idle' | 'work' | 'alert' | 'error';
  presenceStatus?: 'online' | 'focus' | 'dnd';
  isMain?: boolean;
  paused?: boolean;
  shading?: BotAvatarShading;
  className?: string;
}) {
  const avatarType: BotAvatarType = SHAPE_TO_BOT_AVATAR[shape || ''] ?? (isMain ? 'puddle' : 'droid');
  const avatarState: BotAvatarState =
    state === 'work' ? 'working' : presenceStatus === 'dnd' ? 'sleeping' : 'default';
  const hex = resolveBotHexColor(color);
  // Pause idle Canvas 2D avatars so only actively working bots run 60fps Canvas loops.
  const autoPaused = paused || avatarState === 'default';

  return (
    <BotAvatar
      type={avatarType}
      state={avatarState}
      size={size}
      color={hex}
      shading={shading}
      hat={isMain ? 'crown' : 'none'}
      glasses={presenceStatus === 'focus' && !isMain ? 'round' : 'none'}
      paused={autoPaused}
      className={`leibox-bot-avatar ${className}`}
      aria-hidden="true"
    />
  );
}

/**
 * Animated 9-state Canvas 2D Orb powered by MIT `thinking-orbs`.
 */
export function LabThinkingOrb({
  state = 'working',
  size = 20,
  paused = false,
  color,
  className = '',
  label,
}: {
  state?: OrbState;
  size?: 20 | 32 | 64;
  paused?: boolean;
  color?: string;
  className?: string;
  label?: string;
}) {
  const theme = useLabDarkTheme();
  return (
    <span className={`leibox-orb-wrap ${className}`} title={label}>
      <ThinkingOrb
        state={state}
        size={size}
        theme={theme}
        color={color}
        paused={paused}
        aria-label={label || 'AI 思考中'}
      />
    </span>
  );
}

/**
 * Animated traveling border light powered by MIT `border-beam`.
 */
export function LabBorderBeam({
  children,
  active = true,
  size = 'sm',
  colorVariant = 'mono',
  borderRadius,
  strength = 0.78,
  duration = 2.6,
  className = '',
}: {
  children: React.ReactNode;
  active?: boolean;
  size?: BorderBeamSize;
  colorVariant?: BorderBeamColorVariant;
  borderRadius?: number;
  strength?: number;
  duration?: number;
  className?: string;
}) {
  const theme = useLabDarkTheme();
  return (
    <BorderBeam
      active={active}
      size={size}
      colorVariant={colorVariant}
      staticColors={colorVariant === 'mono'}
      theme={theme}
      borderRadius={borderRadius}
      strength={active ? strength : 0}
      duration={duration}
      className={`leibox-beam-shell ${className}`}
    >
      {children}
    </BorderBeam>
  );
}

/**
 * LeiBox `ai-generating` 14x14 organic breathing dot field on Canvas 2D,
 * rendered in native LeiBox neutral grayscale tones.
 */
export function LabMatrixPulse({
  size = 112,
  active = true,
  label,
  className = '',
}: {
  size?: number;
  active?: boolean;
  label?: string;
  className?: string;
}) {
  const theme = useLabDarkTheme();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const cols = 14;
    const rows = 14;
    const step = size / (cols + 1);
    const radius = size * 0.36;
    const baseRGB: [number, number, number] = theme === 'dark' ? [46, 46, 52] : [228, 228, 231];
    const activeRGB: [number, number, number] = theme === 'dark' ? [161, 161, 170] : [152, 152, 152];
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let raf = 0;
    const render = (now: number) => {
      const t = (reducedMotion || !active ? 1.2 : now * 0.0014);
      const orb1 = { x: size * 0.5 + Math.sin(t * 0.85) * (size * 0.24), y: size * 0.5 + Math.cos(t * 1.15) * (size * 0.2) };
      const orb2 = { x: size * 0.5 + Math.sin(-t * 1.25 + 2) * (size * 0.22), y: size * 0.5 + Math.cos(t * 0.9 + 1.4) * (size * 0.26) };

      ctx.clearRect(0, 0, size, size);
      for (let ry = 0; ry < rows; ry++) {
        for (let cx = 0; cx < cols; cx++) {
          const px = (cx + 1) * step;
          const py = (ry + 1) * step;
          const d1 = Math.hypot(orb1.x - px, orb1.y - py);
          const d2 = Math.hypot(orb2.x - px, orb2.y - py);
          let intensity = 0;
          if (d1 < radius) intensity += Math.pow(1 - d1 / radius, 1.4);
          if (d2 < radius) intensity += Math.pow(1 - d2 / radius, 1.4) * 0.85;
          intensity = Math.min(1, intensity);

          const r = Math.round(baseRGB[0] + (activeRGB[0] - baseRGB[0]) * intensity);
          const g = Math.round(baseRGB[1] + (activeRGB[1] - baseRGB[1]) * intensity);
          const b = Math.round(baseRGB[2] + (activeRGB[2] - baseRGB[2]) * intensity);
          const dotR = (step * 0.19) + (step * 0.2) * intensity;

          ctx.beginPath();
          ctx.arc(px, py, dotR, 0, Math.PI * 2);
          ctx.fillStyle = `rgb(${r},${g},${b})`;
          ctx.fill();
        }
      }

      if (active && !reducedMotion) {
        raf = requestAnimationFrame(render);
      }
    };

    raf = requestAnimationFrame(render);
    return () => cancelAnimationFrame(raf);
  }, [size, active, theme]);

  return (
    <div className={`leibox-matrix-card ${className}`} role="img" aria-label={label || 'ReadX Lab 科研矩阵'}>
      <canvas ref={canvasRef} style={{ width: `${size}px`, height: `${size}px`, display: 'block' }} />
      {label ? <span className="leibox-matrix-label">{label}</span> : null}
    </div>
  );
}

/**
 * LeiBox `thinking-particles` 3x3 animated particle thinking badge.
 */
export function LabThinkingBadge({ active = true }: { active?: boolean }) {
  return (
    <span className={`leibox-tp-grid ${active ? 'is-active' : ''}`} aria-hidden="true">
      {Array.from({ length: 9 }, (_, i) => (
        <i key={i} style={{ '--i': i } as React.CSSProperties} />
      ))}
    </span>
  );
}

function normalizeGlassButtonChildren(children: React.ReactNode): React.ReactNode {
  if (typeof children === 'string' || typeof children === 'number') return String(children);
  if (
    Array.isArray(children) &&
    children.every(
      (c) => c == null || typeof c === 'string' || typeof c === 'number' || typeof c === 'boolean',
    )
  ) {
    return children
      .filter((c): c is string | number => typeof c === 'string' || typeof c === 'number')
      .join('');
  }
  return children;
}

/**
 * LeiBox `liquid-glass-button` (GlassButton) — WebGL2 liquid-glass pill button
 * with specular rim refraction, spring hover swell, press bounce, gel drag pull,
 * and blur letter-by-letter text swap.
 */
export function LabTactileButton({
  children,
  variant = 'primary',
  size = 'md',
  className = '',
  disabled = false,
  type = 'button',
  onClick,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'neutral' | 'danger';
  size?: 'sm' | 'md';
}) {
  const material = variant === 'neutral' ? 'clear' : 'tinted';
  const toneClass =
    variant === 'danger'
      ? 'leibox-glass-cta is-danger'
      : variant === 'neutral'
        ? 'leibox-glass-cta is-neutral'
        : 'leibox-glass-cta is-primary';

  return (
    <GlassButton
      type={type}
      material={material}
      size={size}
      disabled={disabled}
      tint={variant === 'neutral' ? 0.58 : undefined}
      tempo="quick"
      className={`${toneClass} is-${size} ${className}`.trim()}
      onClick={
        onClick
          ? (event) => onClick(event as React.MouseEvent<HTMLButtonElement>)
          : undefined
      }
      {...(rest as Record<string, unknown>)}
    >
      {normalizeGlassButtonChildren(children)}
    </GlassButton>
  );
}

/**
 * LeiBox `elastic-panel-resize` bending SVG quadratic-Bezier separator drag grip.
 */
export function LabElasticResizer({
  onPointerDown,
  onDoubleClick,
  title = '拖拽调整侧栏宽度，双击重置',
}: {
  onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
  onDoubleClick?: () => void;
  title?: string;
}) {
  const [dragging, setDragging] = useState(false);
  const [bend, setBend] = useState(0);
  const lastXRef = useRef<number | null>(null);

  useEffect(() => {
    if (!dragging) return;
    const onMove = (ev: PointerEvent) => {
      if (lastXRef.current !== null) {
        const dx = ev.clientX - lastXRef.current;
        const clamped = Math.max(-10, Math.min(10, dx * 0.9));
        setBend(clamped);
      }
      lastXRef.current = ev.clientX;
    };
    const onUp = () => {
      setDragging(false);
      setBend(0);
      lastXRef.current = null;
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [dragging]);

  const path = `M20 18 Q${20 + bend} 54 20 90`;

  return (
    <div
      className={`bt-leftcol-grip leibox-elastic-grip ${dragging ? 'is-dragging' : ''}`}
      role="separator"
      aria-orientation="vertical"
      aria-label="调整侧边栏宽度"
      title={title}
      onPointerDown={(e) => {
        lastXRef.current = e.clientX;
        setDragging(true);
        onPointerDown(e);
      }}
      onDoubleClick={onDoubleClick}
    >
      <svg className="leibox-elastic-svg" viewBox="0 0 40 108" aria-hidden="true">
        <path className="leibox-elastic-outline" d={path} />
        <path className="leibox-elastic-ink" d={path} />
      </svg>
    </div>
  );
}

const DEFAULT_EFFORT_LEVELS = ['low', 'medium', 'high'];
const EFFORT_STOP_LABELS: Record<string, string> = {
  none: '关闭',
  minimal: '最低',
  low: '简洁',
  medium: '均衡',
  high: '深度',
  xhigh: '超高',
  max: '最强',
  ultra: 'Ultra',
};

/**
 * Spring effort pill selector，档位由当前模型自身支持列表驱动（未知时才回退 low/medium/high）。
 */
export function LabEffortSlider({
  value = 'medium',
  onChange,
  disabled = false,
  levels,
}: {
  value?: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  levels?: string[];
}) {
  const stops = levels && levels.length > 0 ? levels : DEFAULT_EFFORT_LEVELS;
  const activeIdx = Math.max(0, stops.indexOf((value || '').toLowerCase()));

  return (
    <div
      className={`leibox-effort-track ${disabled ? 'is-disabled' : ''}`}
      style={{ gridTemplateColumns: `repeat(${stops.length}, minmax(0, 1fr))` }}
      role="radiogroup"
      aria-label="推理深度"
    >
      <span
        className="leibox-effort-thumb"
        style={{
          width: `calc((100% - 6px) / ${stops.length})`,
          transform: `translateX(${activeIdx * 100}%)`,
        }}
        aria-hidden="true"
      />
      {stops.map((stop) => {
        const active = stop === (value || '').toLowerCase();
        return (
          <button
            key={stop}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            className={`leibox-effort-stop ${active ? 'is-active' : ''}`}
            onClick={() => onChange(stop)}
          >
            {EFFORT_STOP_LABELS[stop] ?? stop.toUpperCase()}
          </button>
        );
      })}
    </div>
  );
}

/**
 * LeiBox `stacked-metadata` spring-fanned compact metadata tag cluster.
 */
export function LabStackedTags({
  items,
  maxVisible = 3,
}: {
  items: Array<{ id: string; label: string; tone?: 'accent' | 'neutral' }>;
  maxVisible?: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const shown = useMemo(
    () => (expanded ? items : items.slice(0, maxVisible)),
    [expanded, items, maxVisible],
  );
  const hiddenCount = Math.max(0, items.length - maxVisible);

  if (items.length === 0) return null;

  return (
    <div
      className={`leibox-stacked-meta ${expanded ? 'is-expanded' : ''}`}
      onMouseEnter={() => setExpanded(true)}
      onMouseLeave={() => setExpanded(false)}
    >
      {shown.map((item, idx) => (
        <span
          key={item.id}
          className={`leibox-stacked-pill is-${item.tone || 'neutral'}`}
          style={{ '--sm-i': idx } as React.CSSProperties}
        >
          {item.label}
        </span>
      ))}
      {!expanded && hiddenCount > 0 && (
        <button
          type="button"
          className="leibox-stacked-more"
          onClick={() => setExpanded(true)}
          aria-label={`展开其余 ${hiddenCount} 项`}
        >
          +{hiddenCount}
        </button>
      )}
    </div>
  );
}

/**
 * LeiBox `upload-tile` tactile attachment chip with subtle enter dissolve & dismiss control.
 */
export function LabAttachmentTile({
  name,
  kind = 'file',
  onRemove,
}: {
  name: string;
  kind?: string;
  onRemove: () => void;
}) {
  return (
    <span className="dsb-att-chip leibox-upload-tile" data-kind={kind}>
      <span className="leibox-upload-dot" aria-hidden="true" />
      <span className="leibox-upload-name">{name}</span>
      <button type="button" className="leibox-upload-rm" onClick={onRemove} aria-label={`移除 ${name}`}>
        ×
      </button>
    </span>
  );
}
