/*!
 * ReadX Global LeiBox Liquid Glass UI Kit
 * Powered by MIT LeiBox components (https://leibox.pantoria.cn):
 * liquid-glass suite (GlassButton, GlassTabs, GlassLens, GlassCard, GlassInput,
 * GlassSearch, GlassSelect, GlassBadge, GlassSlideToConfirm, GlassButtonGroup,
 * Switch, Checkbox, RangeSlider), blue-fluted-glass, fluid-tooltip,
 * elastic-panel-resize, glass-folder, stacked-metadata, dot-status,
 * notes-text-color, reasoning-effort-slider, ai-generating,
 * border-beam, thinking-orbs, bot-avatars.
 */
import type { ReactNode } from 'react';
import { useSyncExternalStore } from 'react';
import { BorderBeam, type BorderBeamColorVariant, type BorderBeamSize } from 'border-beam';
import { ThinkingOrb, type OrbState } from 'thinking-orbs';
import { BotAvatar, type BotAvatarShading, type BotAvatarState, type BotAvatarType } from 'bot-avatars';

import {
  Switch as RawGlassSwitch,
  type SwitchProps as RawGlassSwitchProps,
} from '../research/researchbot/leibox/liquid-glass/controls/Switch';
import {
  Checkbox as RawGlassCheckbox,
  type CheckboxProps as RawGlassCheckboxProps,
} from '../research/researchbot/leibox/liquid-glass/controls/Checkbox';
import {
  RangeSlider as RawGlassRangeSlider,
  type RangeSliderProps as RawGlassRangeSliderProps,
} from '../research/researchbot/leibox/liquid-glass/controls/RangeSlider';
import { GlassLens as InternalGlassLens } from '../research/researchbot/leibox/liquid-glass/glass-lens';
import { AiImageGeneration } from './ai-generating/AiImageGeneration';

export {
  GlassButton,
  GlassTabs,
  GlassSelect,
  GlassInput,
  GlassSearch,
  GlassBadge,
  GlassSlideToConfirm,
  GlassCard,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  GlassButtonGroupText,
  GlassLens,
  GlassLayer,
  GlassStyles,
  GlassSwap,
  GlassReveal,
  GlassThemeToggle,
  turnGlassTheme,
  isTurningGlassTheme,
  warmThemeSweep,
  THEME_TURN,
  THEME_PALETTE,
  setGlassTempo,
  sweepPage,
  sweepFrom,
  warmSweep,
  pullPage,
  SWEEP,
  type GlassTheme,
  type GlassThemeToggleProps,
  type SweepOptions,
  type SweepFrom,
  type SweepWave,
  type GlassButtonProps,
  type GlassTabsProps,
  type GlassTabOption,
  type GlassSelectProps,
  type GlassInputProps,
  type GlassSearchProps,
  type GlassSearchLayer,
  type GlassSearchItem,
  type GlassSearchSize,
  type GlassBadgeProps,
  type GlassSlideToConfirmProps,
  type GlassCardProps,
  type GlassButtonGroupProps,
  type GlassButtonGroupItemProps,
  type GlassLensProps,
} from '../research/researchbot/leibox/liquid-glass';

export {
  GlassDialog,
  GlassDialogTrigger,
  GlassDialogContent,
  GlassDialogTitle,
  GlassDialogDescription,
  GlassDialogFooter,
  GlassDialogClose,
  type GlassDialogProps,
  type GlassDialogContentProps,
  type GlassDialogCloseProps,
} from '../research/researchbot/leibox/liquid-glass/glass-dialog';
export { ImageCompare } from './image-compare/ImageCompare';
export type { ImageCompareOptions } from './image-compare/ImageCompareEngine.d.ts';
export { ImageAccordion } from './image-accordion/ImageAccordion';
export type { ImageAccordionOptions } from './image-accordion/ImageAccordionEngine.d.ts';
export { LiquidAmbientBackdrop } from './LiquidAmbientBackdrop';
export { AiImageGeneration };
export { ThinkingOrb as DissolveThinkingOrb } from './thinking-orb/ThinkingOrb';
export type { ThinkingOrbOptions as DissolveThinkingOrbOptions } from './thinking-orb/ThinkingOrbEngine.d.ts';
export {
  SailingToc,
  ReaderSailingOutline,
  type SailingTocProps,
  type ReaderSailingOutlineProps,
  type ReaderOutlineEntry,
} from './sailing-toc/SailingToc';
export { AccountBurn } from './account-burn/AccountBurn';
export type { AccountBurnOptions } from './account-burn/AccountBurnEngine.js';
export {
  WorkspaceBurnOverlay,
  type WorkspaceBurnOverlayProps,
} from './account-burn/WorkspaceBurnOverlay';
export {
  startWorkspaceBurnTransition,
  type WorkspaceBurnDirection,
  type WorkspaceBurnConfig,
  type WorkspaceBurnController,
} from './account-burn/WorkspaceBurnEngine';

/** Singleton `<html data-theme>` observer shared across all global LeiBox widgets. */
let cachedTheme: 'dark' | 'light' = 'light';
let themeObserver: MutationObserver | null = null;
const listeners = new Set<() => void>();

function readAppDarkTheme(): 'dark' | 'light' {
  if (typeof document === 'undefined') return 'light';
  const attr = document.documentElement.getAttribute('data-theme');
  return attr === 'dark' || document.documentElement.classList.contains('dark') ? 'dark' : 'light';
}

function subscribeAppDarkTheme(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof document !== 'undefined' && !themeObserver) {
    cachedTheme = readAppDarkTheme();
    themeObserver = new MutationObserver(() => {
      const next = readAppDarkTheme();
      if (next !== cachedTheme) {
        cachedTheme = next;
        listeners.forEach((fn) => fn());
      }
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class'],
    });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && themeObserver) {
      themeObserver.disconnect();
      themeObserver = null;
    }
  };
}

export function useAppDarkTheme(): 'dark' | 'light' {
  return useSyncExternalStore(subscribeAppDarkTheme, readAppDarkTheme, () => 'light');
}

/** Theme-synced MIT `border-beam` traveling monochrome silver rim light. */
export function RxBorderBeam({
  children,
  active = true,
  size = 'sm',
  colorVariant = 'mono',
  borderRadius = 18,
  strength = 0.72,
  duration = 3.2,
  className = '',
}: {
  children: ReactNode;
  active?: boolean;
  size?: BorderBeamSize;
  colorVariant?: BorderBeamColorVariant;
  borderRadius?: number;
  strength?: number;
  duration?: number;
  className?: string;
}) {
  const theme = useAppDarkTheme();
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
      className={className}
    >
      {children}
    </BorderBeam>
  );
}

/** Theme-synced MIT `thinking-orbs` animated AI reasoning orb. */
export function RxThinkingOrb({
  state = 'working',
  size = 20,
  paused = false,
  color,
  className = '',
  label = 'AI 处理中',
}: {
  state?: OrbState;
  size?: 20 | 32 | 64;
  paused?: boolean;
  color?: string;
  className?: string;
  label?: string;
}) {
  const theme = useAppDarkTheme();
  return (
    <span className={`inline-flex items-center justify-center shrink-0 ${className}`} title={label}>
      <ThinkingOrb
        state={state}
        size={size}
        theme={theme}
        color={color ?? (theme === 'dark' ? '#F4F4F5' : '#18181B')}
        paused={paused}
        aria-label={label}
      />
    </span>
  );
}

/** Theme-synced MIT `bot-avatars` Canvas 2D assistant avatar. */
export function RxBotAvatar({
  type = 'puddle',
  state = 'default',
  size = 24,
  color,
  shading = 'smooth',
  paused = true,
  className = '',
}: {
  type?: BotAvatarType;
  state?: BotAvatarState;
  size?: number;
  color?: string;
  shading?: BotAvatarShading;
  paused?: boolean;
  className?: string;
}) {
  const theme = useAppDarkTheme();
  return (
    <BotAvatar
      type={type}
      state={state}
      size={size}
      color={color ?? (theme === 'dark' ? '#F4F4F5' : '#18181B')}
      shading={shading}
      paused={paused}
      className={className}
      aria-hidden="true"
    />
  );
}

/** Theme-synced Liquid Glass Switch (`liquid-glass-switch`). */
export function RxGlassSwitch(props: RawGlassSwitchProps) {
  const theme = useAppDarkTheme();
  return (
    <RawGlassSwitch
      theme={theme}
      color={props.color ?? (theme === 'dark' ? '#F4F4F5' : '#18181B')}
      size={props.size ?? 'sm'}
      {...props}
    />
  );
}

/** Theme-synced Liquid Glass Checkbox (`liquid-glass-checkbox`). */
export function RxGlassCheckbox(props: RawGlassCheckboxProps) {
  const theme = useAppDarkTheme();
  return (
    <RawGlassCheckbox
      theme={theme}
      color={props.color ?? (theme === 'dark' ? '#F4F4F5' : '#18181B')}
      size={props.size ?? 'sm'}
      {...props}
    />
  );
}

/** Theme-synced Liquid Glass RangeSlider (`liquid-glass-slider`). */
export function RxGlassSlider(props: RawGlassRangeSliderProps) {
  const theme = useAppDarkTheme();
  return (
    <RawGlassRangeSlider
      theme={theme}
      color={props.color ?? (theme === 'dark' ? '#F4F4F5' : '#18181B')}
      size={props.size ?? 'sm'}
      {...props}
    />
  );
}

/** LeiBox `dot-status` breathing status pill for backend connectivity / live state. */
export function RxDotStatus({
  connected,
  className = '',
}: {
  connected: boolean;
  className?: string;
}) {
  return (
    <span
      className={`rx-dot-status-pill${connected ? '' : ' is-offline'}${className ? ` ${className}` : ''}`}
      aria-hidden="true"
    >
      <i />
      <i />
      <i />
    </span>
  );
}

/** LeiBox `stacked-metadata` overlapping expanding glass pill cluster. */
export function RxStackedPills({
  items,
  className = '',
}: {
  items: ReadonlyArray<{ id: string; label: string; dot?: string; tone?: 'accent' | 'neutral' }>;
  className?: string;
}) {
  if (!items.length) return null;
  return (
    <div className={`rx-stacked-pills${className ? ` ${className}` : ''}`}>
      {items.map((item) => (
        <span
          key={item.id}
          className={`rx-stacked-pill${item.tone === 'accent' ? ' is-accent' : ''}`}
          title={item.label}
        >
          {item.dot ? <span className="ann-color-dot" style={{ background: item.dot, width: 7, height: 7 }} /> : null}
          {item.label}
        </span>
      ))}
    </div>
  );
}

/** LeiBox `glass-folder` inspired frosted fan-out shelf folder preview. */
export function RxShelfGlassFolder({
  titles,
  count,
  accent,
}: {
  titles: string[];
  count: number;
  accent: string;
}) {
  const sheets = titles.length
    ? titles.slice(0, 3)
    : ['空书架', '拖入或归入论文'];
  return (
    <div className="rx-shelf-folder" style={{ '--shelf-accent': accent } as React.CSSProperties} aria-hidden="true">
      <div className="rx-shelf-folder__tab" />
      <div className="rx-shelf-folder__back" />
      {sheets.map((title, idx) => (
        <div key={idx} className={`rx-shelf-folder__sheet rx-shelf-folder__sheet--${idx}`}>
          {title}
        </div>
      ))}
      <div className="rx-shelf-folder__front">
        <span className="rx-shelf-folder__count">{count} 篇</span>
      </div>
    </div>
  );
}

/** Cosmic 3-stop reasoning effort control powered by LeiBox WebGL2 `GlassLens`. */
export function RxReasoningEffort({
  value,
  onChange,
  disabled = false,
}: {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
}) {
  const stops = [
    { value: 'low', label: '简洁 · Low' },
    { value: 'medium', label: '均衡 · Medium' },
    { value: 'high', label: '深度 · High' },
  ] as const;
  const active = stops.some((s) => s.value === value) ? value : 'medium';

  return (
    <div
      className={`rx-cosmic-effort${disabled ? ' is-disabled' : ''}`}
      role="radiogroup"
      aria-label="推理强度"
      data-glass-host=""
    >
      <InternalGlassLens value={active} />
      {stops.map((stop) => {
        const selected = stop.value === active;
        return (
          <button
            key={stop.value}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={disabled}
            className={`rx-cosmic-effort__item${selected ? ' is-selected' : ''}`}
            onClick={() => onChange(stop.value)}
          >
            {selected ? <span aria-hidden data-glass-highlight="" className="rx-cosmic-effort__highlight" /> : null}
            <span className="relative z-20">{stop.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/** LeiBox `notes-text-color` frosted floating annotation color bar. */
export function RxNotesColorBar({
  colors,
  value,
  onChange,
  disabled = false,
}: {
  colors: ReadonlyArray<{ id: string; hex: string; label: string }>;
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
}) {
  return (
    <div className="rx-notes-color-bar" role="radiogroup" aria-label="批注颜色">
      {colors.map((c) => {
        const active = c.id === value;
        return (
          <button
            key={c.id}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={c.label}
            title={c.label}
            disabled={disabled}
            onClick={() => onChange(c.id)}
            className={`rx-notes-color-dot${active ? ' is-active' : ''}`}
            style={{ background: c.hex }}
          />
        );
      })}
    </div>
  );
}
