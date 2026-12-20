import { useEffect, useState, type ReactNode } from 'react';

/** 与 GlassDropdownMenu `quick` 闭合节奏对齐（190ms 收回） */
export const DROPDOWN_CLOSE_MS = 190;

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export type DropdownPresenceState = 'open' | 'closing';

/**
 * 保留下拉菜单关闭时的退场动画时间窗：
 * - open=true -> 立即挂载并进入 `open` 弹性展开态
 * - open=false -> 维持挂载并切换至 `closing` 回缩态，190ms 后卸载
 * - 动画中途重新打开会直接打断退场并从当前帧继续展开
 */
export function useAnimatedDisclosure(
  open: boolean,
  durationMs = DROPDOWN_CLOSE_MS,
): { present: boolean; state: DropdownPresenceState } {
  const [present, setPresent] = useState(open);

  useEffect(() => {
    if (open) {
      setPresent(true);
      return;
    }
    if (!present) return;
    if (durationMs <= 0 || prefersReducedMotion()) {
      setPresent(false);
      return;
    }
    const timer = window.setTimeout(() => setPresent(false), durationMs);
    return () => window.clearTimeout(timer);
  }, [open, present, durationMs]);

  return {
    present: open || present,
    state: open ? 'open' : 'closing',
  };
}

export function DropdownPresence({
  open,
  durationMs = DROPDOWN_CLOSE_MS,
  children,
}: {
  open: boolean;
  durationMs?: number;
  children: (state: DropdownPresenceState) => ReactNode;
}) {
  const { present, state } = useAnimatedDisclosure(open, durationMs);
  if (!present) return null;
  return <>{children(state)}</>;
}
