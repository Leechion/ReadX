'use client';

// Original MIT source: https://github.com/bilalgursen/liquid-glass
// Docs: https://liquidglass.onemorethink.dev/docs/sweep
import type { ButtonHTMLAttributes } from 'react';
import { Moon, Sun } from 'lucide-react';
import { turnGlassTheme, warmThemeSweep, type GlassTheme } from './theme-turn';

export type GlassThemeToggleProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'onChange' | 'onClick'
> & {
  theme: GlassTheme;
  onThemeChange: (theme: GlassTheme) => void;
};

/** The original Liquid Glass site's theme button, with a controlled theme-provider callback. */
export function GlassThemeToggle({
  theme,
  onThemeChange,
  className = '',
  onPointerEnter,
  onFocus,
  ...props
}: GlassThemeToggleProps) {
  const dark = theme === 'dark';
  return (
    <button
      type="button"
      data-theme-toggle=""
      aria-pressed={dark}
      aria-label={props['aria-label'] ?? (dark ? '切换至浅色模式' : '切换至深色模式')}
      onPointerEnter={(event) => {
        warmThemeSweep();
        onPointerEnter?.(event);
      }}
      onFocus={(event) => {
        warmThemeSweep();
        onFocus?.(event);
      }}
      onClick={(event) => {
        const next: GlassTheme = dark ? 'light' : 'dark';
        turnGlassTheme(next, event.currentTarget, () => onThemeChange(next));
      }}
      className={`grid size-8 shrink-0 cursor-pointer place-items-center rounded-full transition-[color,background-color,transform] duration-150 ease-out active:scale-[0.96] motion-reduce:transition-none ${className}`}
      {...props}
    >
      {dark ? <Moon aria-hidden className="size-[18px]" strokeWidth={1.85} /> : <Sun aria-hidden className="size-[18px]" strokeWidth={1.85} />}
    </button>
  );
}
