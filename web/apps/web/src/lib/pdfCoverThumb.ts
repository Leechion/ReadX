import { useEffect, useState } from 'react';
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import workerURL from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { api } from '../api/client';

if (!GlobalWorkerOptions.workerSrc) {
  GlobalWorkerOptions.workerSrc = workerURL;
}

const MAX_CACHE_ENTRIES = 160;
const MAX_CONCURRENCY = 2;
const TARGET_WIDTH_PX = 160;

/**
 * In-memory LRU cache:
 * - string: rendered page-1 cover data URL
 * - null: unavailable / non-PDF / failed load (prevents retry loops)
 */
const coverCache = new Map<string, string | null>();
const inFlight = new Map<string, Promise<string | null>>();

let activeCount = 0;
const waitQueue: Array<() => void> = [];

function acquireSlot(): Promise<void> {
  if (activeCount < MAX_CONCURRENCY) {
    activeCount += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    waitQueue.push(() => {
      activeCount += 1;
      resolve();
    });
  });
}

function releaseSlot(): void {
  activeCount = Math.max(0, activeCount - 1);
  const next = waitQueue.shift();
  if (next) next();
}

function setCache(key: string, value: string | null): void {
  if (coverCache.has(key)) {
    coverCache.delete(key);
  }
  coverCache.set(key, value);
  while (coverCache.size > MAX_CACHE_ENTRIES) {
    const oldest = coverCache.keys().next().value;
    if (oldest === undefined) break;
    coverCache.delete(oldest);
  }
}

export function getCachedPdfCover(key: string): string | null | undefined {
  if (!coverCache.has(key)) return undefined;
  const val = coverCache.get(key);
  // Refresh LRU order
  coverCache.delete(key);
  coverCache.set(key, val ?? null);
  return val;
}

async function renderFirstPageDataUrl(key: string): Promise<string | null> {
  if (typeof document === 'undefined') return null;

  let task: ReturnType<typeof getDocument> | undefined;
  try {
    const data = await api.file(key);
    if (!data || data.byteLength < 8) return null;

    task = getDocument({
      data: new Uint8Array(data),
      isEvalSupported: false,
      cMapUrl: '/pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: '/pdfjs/standard_fonts/',
      disableAutoFetch: true,
      disableStream: true,
    });

    const pdf = await task.promise;
    try {
      const page = await pdf.getPage(1);
      try {
        const baseViewport = page.getViewport({ scale: 1 });
        if (baseViewport.width <= 0 || baseViewport.height <= 0) return null;

        const scale = Math.min(2, Math.max(0.2, TARGET_WIDTH_PX / baseViewport.width));
        const viewport = page.getViewport({ scale });

        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(viewport.width));
        canvas.height = Math.max(1, Math.round(viewport.height));

        const ctx = canvas.getContext('2d', { alpha: false });
        if (!ctx) return null;

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        await page.render({ canvasContext: ctx, viewport }).promise;

        const webp = canvas.toDataURL('image/webp', 0.84);
        if (webp.startsWith('data:image/webp')) return webp;
        return canvas.toDataURL('image/jpeg', 0.84);
      } finally {
        page.cleanup();
      }
    } finally {
      await pdf.destroy();
    }
  } catch {
    return null;
  } finally {
    if (task) {
      try {
        await task.destroy();
      } catch {
        /* ignore cleanup errors */
      }
    }
  }
}

export function loadPdfCover(key: string): Promise<string | null> {
  const cached = getCachedPdfCover(key);
  if (cached !== undefined) return Promise.resolve(cached);

  const existing = inFlight.get(key);
  if (existing) return existing;

  const promise = (async () => {
    await acquireSlot();
    try {
      const url = await renderFirstPageDataUrl(key);
      setCache(key, url);
      return url;
    } finally {
      releaseSlot();
      inFlight.delete(key);
    }
  })();

  inFlight.set(key, promise);
  return promise;
}

export interface PdfCoverThumbState {
  src: string | null;
  loading: boolean;
}

export function usePdfCoverThumb(
  key: string | null | undefined,
  enabled: boolean,
): PdfCoverThumbState {
  const cached = key ? getCachedPdfCover(key) : undefined;
  const [resolved, setResolved] = useState<{ key: string; src: string | null } | null>(() =>
    key && cached !== undefined ? { key, src: cached } : null,
  );

  useEffect(() => {
    if (!key || !enabled) return;

    const hit = getCachedPdfCover(key);
    if (hit !== undefined) {
      setResolved({ key, src: hit });
      return;
    }

    let active = true;
    void loadPdfCover(key).then((src) => {
      if (!active) return;
      setResolved({ key, src });
    });

    return () => {
      active = false;
    };
  }, [key, enabled]);

  if (!key) return { src: null, loading: false };
  if (cached !== undefined) return { src: cached, loading: false };
  if (resolved && resolved.key === key) return { src: resolved.src, loading: false };
  return { src: null, loading: enabled };
}
