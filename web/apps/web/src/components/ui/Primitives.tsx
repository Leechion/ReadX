import type {
  ButtonHTMLAttributes,
  InputHTMLAttributes,
  ReactNode,
  Ref,
  SelectHTMLAttributes,
  TextareaHTMLAttributes,
} from 'react';
import { Icon, type IconName } from './Icon';
import {
  GlassButton,
  GlassCard,
  GlassLens,
  GlassSearch,
  useAppDarkTheme,
  type GlassSearchItem,
  type GlassSearchLayer,
  type GlassSearchSize,
} from '../leibox';

import { RxSelect } from './RxSelect';
export {
  DropdownPresence,
  useAnimatedDisclosure,
  DROPDOWN_CLOSE_MS,
  type DropdownPresenceState,
} from './DropdownMotion';
export { RxSelect };

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg';

function normalizeButtonChildren(children: ReactNode): ReactNode {
  if (typeof children === 'string' || typeof children === 'number') return String(children);
  if (
    Array.isArray(children)
    && children.every((c) => c == null || typeof c === 'string' || typeof c === 'number' || typeof c === 'boolean')
  ) {
    return children.filter((c): c is string | number => typeof c === 'string' || typeof c === 'number').join('');
  }
  return children;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  glass,
  className = '',
  children,
  onClick,
  type = 'button',
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  glass?: boolean;
  ref?: Ref<HTMLButtonElement>;
}) {
  const theme = useAppDarkTheme();
  const useLiquidGlass = glass ?? (variant === 'primary' || variant === 'danger');
  if (useLiquidGlass) {
    const material = variant === 'primary' || variant === 'danger' || theme === 'dark' ? 'tinted' : 'clear';
    const toneClass = variant === 'danger' ? 'is-danger' : variant === 'primary' ? 'is-primary' : 'is-secondary';
    return (
      <GlassButton
        type={type}
        material={material}
        size={size}
        tint={material === 'clear' ? 0.64 : undefined}
        tempo="quick"
        className={`rx-glass-btn ${toneClass} is-${size}${className ? ` ${className}` : ''}`}
        onClick={onClick ? (event) => onClick(event as React.MouseEvent<HTMLButtonElement>) : undefined}
        {...(rest as Record<string, unknown>)}
      >
        {normalizeButtonChildren(children)}
      </GlassButton>
    );
  }
  const sizeClass = size === 'md' ? '' : ` ${size}`;
  return (
    <button
      type={type}
      className={`rx-btn ${variant}${sizeClass}${className ? ` ${className}` : ''}`}
      onClick={onClick}
      {...rest}
    >
      {children}
    </button>
  );
}

export function IconButton({
  size = 'md',
  icon,
  label,
  title,
  active,
  className = '',
  ...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label' | 'children'> & {
  size?: ButtonSize;
  icon: IconName;
  label: string;
  active?: boolean;
  ref?: Ref<HTMLButtonElement>;
}) {
  const sizeClass = size === 'md' ? '' : ` ${size}`;
  return (
    <button
      type="button"
      aria-label={label}
      title={title ?? label}
      aria-pressed={active}
      className={`rx-ibtn${sizeClass}${active ? ' active' : ''}${className ? ` ${className}` : ''}`}
      {...rest}
    >
      <Icon name={icon} size={size === 'sm' ? 14 : size === 'lg' ? 18 : 16} />
    </button>
  );
}

export function SearchInput({
  id,
  value,
  onChange,
  placeholder,
  shortcut,
  layers,
  onAction,
  activeLayer,
  onLayerChange,
  size = 'sm',
  layersAfter = 450,
  limit = 10,
  className = '',
  'aria-label': ariaLabel,
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'size'> & {
  value: string;
  onChange: (value: string) => void;
  shortcut?: string;
  layers?: GlassSearchLayer[];
  onAction?: (item: GlassSearchItem, layer: GlassSearchLayer) => unknown;
  activeLayer?: string | null;
  onLayerChange?: (layer: string | null) => void;
  size?: GlassSearchSize;
  layersAfter?: number;
  limit?: number;
}) {
  const hasLayers = Boolean(layers && layers.length > 0);
  const labelText = ariaLabel ?? placeholder ?? '搜索';
  const hintPlaceholder =
    shortcut && placeholder && !value ? `${placeholder}  (${shortcut})` : placeholder;
  return (
    <div className={`rx-glass-search-wrap${className ? ` ${className}` : ''}`}>
      <GlassSearch
        label={labelText}
        inputId={id}
        value={value}
        onQueryChange={onChange}
        placeholder={hintPlaceholder}
        layers={layers ?? []}
        onAction={onAction}
        activeLayer={activeLayer}
        onLayerChange={onLayerChange}
        showResults={hasLayers}
        closeOnBlur={hasLayers}
        clearable
        size={size}
        tempo="quick"
        layersAfter={layersAfter}
        limit={limit}
        className="w-full min-w-[160px]"
      />
    </div>
  );
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  className = '',
}: {
  options: ReadonlyArray<{ value: T; label: ReactNode; title?: string; disabled?: boolean }>;
  value: T;
  onChange: (next: T) => void;
  ariaLabel: string;
  className?: string;
}) {
  return (
    <div
      className={`rx-glass-seg${className ? ` ${className}` : ''}`}
      role="radiogroup"
      aria-label={ariaLabel}
      data-glass-host=""
    >
      <GlassLens value={value} />
      {options.map((opt) => {
        const selected = value === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={selected}
            title={opt.title}
            disabled={opt.disabled}
            className={`rx-glass-seg__item${selected ? ' is-selected' : ''}`}
            onClick={() => onChange(opt.value)}
          >
            {selected ? <span aria-hidden data-glass-highlight="" className="rx-glass-seg__highlight" /> : null}
            <span className="relative z-20 inline-flex items-center gap-1">{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export function Tabs<T extends string>({
  items,
  value,
  onChange,
  ariaLabel,
  className = '',
}: {
  items: ReadonlyArray<{ value: T; label: ReactNode; badge?: number | string }>;
  value: T;
  onChange: (next: T) => void;
  ariaLabel?: string;
  className?: string;
}) {
  return (
    <div
      className={`rx-glass-tabs${className ? ` ${className}` : ''}`}
      role="tablist"
      aria-label={ariaLabel}
      data-glass-host=""
    >
      <GlassLens value={value} />
      {items.map((item) => {
        const selected = value === item.value;
        return (
          <button
            key={item.value}
            type="button"
            role="tab"
            aria-selected={selected}
            className={`rx-glass-tabs__item${selected ? ' is-selected' : ''}`}
            onClick={() => onChange(item.value)}
          >
            {selected ? <span aria-hidden data-glass-highlight="" className="rx-glass-tabs__highlight" /> : null}
            <span className="relative z-20">{item.label}</span>
            {item.badge !== undefined && Number(item.badge) > 0 ? (
              <span className="rx-badge num relative z-20">{item.badge}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export type ChipTone = 'good' | 'warn' | 'bad' | 'info' | 'accent' | 'mute';

export function Chip({
  tone = 'mute',
  icon,
  spin,
  children,
  className = '',
  title,
}: {
  tone?: ChipTone;
  icon?: IconName;
  spin?: boolean;
  children: ReactNode;
  className?: string;
  title?: string;
}) {
  return (
    <span className={`rx-chip ${tone}${className ? ` ${className}` : ''}`} title={title}>
      {icon ? <Icon name={icon} size={13} className={spin ? 'rx-spin' : undefined} /> : null}
      {children}
    </span>
  );
}

export function CiteBadge({
  label,
  kind = 'page',
  onClick,
  title,
}: {
  label: string;
  kind?: 'page' | 'figure';
  onClick?: () => void;
  title?: string;
}) {
  return (
    <button
      type="button"
      className="rx-cite num"
      onClick={onClick}
      title={title ?? `跳转到 ${label}`}
    >
      <Icon name={kind === 'figure' ? 'image' : 'file'} size={12} />
      <span>{label}</span>
    </button>
  );
}

export function ProgressBar({ value, max = 100 }: { value: number; max?: number }) {
  const pct = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0;
  return (
    <div className="rx-progress">
      <i style={{ width: `${pct}%` }} />
    </div>
  );
}

export function ProgressRing({
  value,
  max = 100,
  size = 22,
  color = 'var(--color-info)',
}: {
  value: number;
  max?: number;
  size?: number;
  color?: string;
}) {
  const pct = max > 0 ? Math.min(1, Math.max(0, value / max)) : 0.35;
  const circumference = 2 * Math.PI * 9;
  const dash = `${(pct * circumference).toFixed(1)} ${circumference.toFixed(1)}`;
  return (
    <svg className="rx-ring" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="9" fill="none" stroke="var(--color-line-strong)" strokeWidth="2.5" />
      <circle
        cx="12"
        cy="12"
        r="9"
        fill="none"
        stroke={color}
        strokeWidth="2.5"
        strokeDasharray={dash}
        strokeLinecap="round"
        transform="rotate(-90 12 12)"
      />
    </svg>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon?: IconName;
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <GlassCard blur={8} tint={0.68} className="rx-empty max-w-md mx-auto my-8 p-7 rounded-3xl">
      {icon ? (
        <span className="rx-empty-icon" aria-hidden="true">
          <Icon name={icon} size={22} />
        </span>
      ) : (
        <svg
          width="120"
          height="80"
          viewBox="0 0 120 80"
          fill="none"
          stroke="var(--color-line-strong)"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="30" y="14" width="44" height="56" rx="3" transform="rotate(-8 52 42)" />
          <rect x="44" y="10" width="44" height="56" rx="3" />
          <path d="M52 22h28M52 30h28M52 38h20M52 52h28M52 58h16" />
          <path d="M96 60l10 10M101 51v-6M108 58h6" />
        </svg>
      )}
      <h4>{title}</h4>
      {description ? <p>{description}</p> : null}
      {action}
    </GlassCard>
  );
}

export function Skeleton({ width = '100%' }: { width?: string }) {
  return <div className="rx-skel" style={{ width }} aria-hidden="true" />;
}

export function Field({
  label,
  htmlFor,
  hint,
  error,
  className = '',
  children,
}: {
  label: ReactNode;
  htmlFor?: string;
  hint?: ReactNode;
  error?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={`rx-field${className ? ` ${className}` : ''}`}>
      {htmlFor ? (
        <label htmlFor={htmlFor} className="rx-field-label">{label}</label>
      ) : (
        <span className="rx-field-label">{label}</span>
      )}
      {children}
      {hint ? <span className="rx-field-hint">{hint}</span> : null}
      {error ? <span className="rx-field-error" role="alert">{error}</span> : null}
    </div>
  );
}

export function Select({
  className = '',
  ...rest
}: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <RxSelect
      className={`rx-field-control${className ? ` ${className}` : ''}`}
      {...rest}
    />
  );
}

export function Textarea({
  className = '',
  ...rest
}: TextareaHTMLAttributes<HTMLTextAreaElement> & { ref?: Ref<HTMLTextAreaElement> }) {
  return (
    <textarea
      className={`rx-field-control${className ? ` ${className}` : ''}`}
      {...rest}
    />
  );
}

export function Checkbox({
  checked,
  onChange,
  label,
  description,
  disabled,
  className = '',
  ...rest
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'checked' | 'onChange'> & {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: ReactNode;
  description?: ReactNode;
}) {
  return (
    <label className={`rx-check${disabled ? ' is-disabled' : ''}${className ? ` ${className}` : ''}`}>
      <input
        type="checkbox"
        className="rx-check-native"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        {...rest}
      />
      <span className={`rx-cb${checked ? ' on' : ''}`} aria-hidden="true">
        {checked ? <Icon name="check" size={11} /> : null}
      </span>
      {(label || description) ? (
        <span className="rx-check-text">
          {label ? <span className="rx-check-label">{label}</span> : null}
          {description ? <span className="rx-check-desc">{description}</span> : null}
        </span>
      ) : null}
    </label>
  );
}

export function DisclosureCard({
  title,
  subtitle,
  badge,
  defaultOpen = false,
  className = '',
  children,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  badge?: ReactNode;
  defaultOpen?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <details
      className={`rx-disclosure${className ? ` ${className}` : ''}`}
      open={defaultOpen || undefined}
    >
      <summary className="rx-disclosure-head">
        <Icon name="right" size={14} className="rx-disclosure-chevron" />
        <span className="rx-disclosure-titles">
          <span className="rx-disclosure-title">{title}</span>
          {subtitle ? <span className="rx-disclosure-sub">{subtitle}</span> : null}
        </span>
        {badge ? <span className="rx-disclosure-badge">{badge}</span> : null}
      </summary>
      <div className="rx-disclosure-body">{children}</div>
    </details>
  );
}
