import type { Viewport } from '@xyflow/react';
import type { IdeaCanvasState } from '../../../api/client';

const PREFIX = 'readx.idea-canvas';
const MINIMAP_KEY = `${PREFIX}.minimap`;
const FALLBACK_STATE_KEY = `${PREFIX}.fallback-state`;

function readStorage<T>(key: string, fallback: T): T {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeStorage(key: string, value: unknown): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota / private mode failures gracefully.
  }
}

export function loadCanvasViewport(boardId: string): Viewport | undefined {
  const vp = readStorage<Partial<Viewport> | null>(`${PREFIX}.viewport.${boardId}`, null);
  if (
    vp &&
    typeof vp.x === 'number' &&
    Number.isFinite(vp.x) &&
    typeof vp.y === 'number' &&
    Number.isFinite(vp.y) &&
    typeof vp.zoom === 'number' &&
    Number.isFinite(vp.zoom) &&
    vp.zoom > 0
  ) {
    return { x: vp.x, y: vp.y, zoom: vp.zoom };
  }
  return undefined;
}

export function saveCanvasViewport(boardId: string, viewport: Viewport): void {
  writeStorage(`${PREFIX}.viewport.${boardId}`, viewport);
}

export function loadCanvasExpandedRegions(boardId: string): string[] {
  const raw = readStorage<unknown>(`${PREFIX}.expanded-regions.${boardId}`, []);
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];
}

export function saveCanvasExpandedRegions(boardId: string, ids: string[]): void {
  writeStorage(`${PREFIX}.expanded-regions.${boardId}`, ids);
}

export function loadCanvasExpandedCards(boardId: string): string[] {
  const raw = readStorage<unknown>(`${PREFIX}.expanded-cards.${boardId}`, []);
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];
}

export function saveCanvasExpandedCards(boardId: string, ids: string[]): void {
  writeStorage(`${PREFIX}.expanded-cards.${boardId}`, ids);
}

export function loadCanvasMinimapVisible(): boolean {
  const val = readStorage<unknown>(MINIMAP_KEY, true);
  return typeof val === 'boolean' ? val : true;
}

export function saveCanvasMinimapVisible(visible: boolean): void {
  writeStorage(MINIMAP_KEY, visible);
}

export function loadCanvasFallbackState(): IdeaCanvasState | null {
  return readStorage<IdeaCanvasState | null>(FALLBACK_STATE_KEY, null);
}

export function saveCanvasFallbackState(state: IdeaCanvasState): void {
  writeStorage(FALLBACK_STATE_KEY, state);
}
