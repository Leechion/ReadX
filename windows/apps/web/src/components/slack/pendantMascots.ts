import { useCallback, useEffect, useState } from 'react';
import { STORAGE_KEYS } from '../../lib/storage';
import type { SkinChoice } from '../../hooks/useTheme';

export type PendantMascotId = 'kuro' | 'naiwa' | 'ggbond';

export interface PendantMascotOption {
  id: PendantMascotId;
  label: string;
  /** 位图造型（自带绳子） */
  src?: string;
  /** 精灵表造型：挂绳由 CSS 补一根绳子 */
  sprite?: Exclude<SkinChoice, 'none'>;
}

export const PENDANT_MASCOTS: readonly PendantMascotOption[] = [
  { id: 'kuro', label: '墨墨猫', src: '/slack/qwen.png' },
  { id: 'naiwa', label: '像素奶娃', src: '/slack/naiwa.png' },
  { id: 'ggbond', label: '猪猪侠', sprite: 'ggbond' },
];

export const DEFAULT_PENDANT_MASCOT: PendantMascotId = 'kuro';

const MASCOT_CHANGE_EVENT = 'readx:pendant-mascot-change';

export function normalizePendantMascot(value: unknown): PendantMascotId {
  return value === 'naiwa' || value === 'ggbond' ? value : 'kuro';
}

export function getPendantMascotOption(id: PendantMascotId): PendantMascotOption {
  return PENDANT_MASCOTS.find((item) => item.id === id) ?? PENDANT_MASCOTS[0]!;
}

function readStoredMascot(): PendantMascotId {
  if (typeof window === 'undefined') return DEFAULT_PENDANT_MASCOT;
  try {
    return normalizePendantMascot(window.localStorage.getItem(STORAGE_KEYS.pendantMascot));
  } catch {
    return DEFAULT_PENDANT_MASCOT;
  }
}

export function setStoredPendantMascot(next: PendantMascotId): void {
  const normalized = normalizePendantMascot(next);
  try {
    window.localStorage.setItem(STORAGE_KEYS.pendantMascot, normalized);
  } catch {
    // Ignore storage quota or private mode restrictions.
  }
  window.dispatchEvent(new CustomEvent<PendantMascotId>(MASCOT_CHANGE_EVENT, { detail: normalized }));
}

export function usePendantMascot(): [PendantMascotOption, (next: PendantMascotId) => void] {
  const [mascotId, setMascotId] = useState<PendantMascotId>(readStoredMascot);

  useEffect(() => {
    const onCustom = (event: Event) => {
      const detail = (event as CustomEvent<PendantMascotId>).detail;
      setMascotId(normalizePendantMascot(detail));
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEYS.pendantMascot) {
        setMascotId(normalizePendantMascot(event.newValue));
      }
    };
    window.addEventListener(MASCOT_CHANGE_EVENT, onCustom);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(MASCOT_CHANGE_EVENT, onCustom);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const updateMascot = useCallback((next: PendantMascotId) => {
    const normalized = normalizePendantMascot(next);
    setMascotId(normalized);
    setStoredPendantMascot(normalized);
  }, []);

  return [getPendantMascotOption(mascotId), updateMascot];
}
