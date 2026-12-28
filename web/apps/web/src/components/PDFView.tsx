import { useEffect, useRef, useState } from 'react';
import {
  getDocument,
  GlobalWorkerOptions,
  type PDFDocumentProxy,
} from 'pdfjs-dist';
import { mergePaperHeadings, type PaperHeading, type PDFLayout } from '@cbct/shared';
import { headingsFromPDFPage } from '../api/pdfOutline';
import type { SelectedParagraph } from './ParagraphActions';
import workerURL from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import 'pdfjs-dist/web/pdf_viewer.css';
import { api, type Annotation, type AnnotationRect, type AnnotationStroke, type NewAnnotation } from '../api/client';
import { findMatchRanges } from '../lib/findMatches';
import { findItemsText, textFromPDF } from '../lib/pdfFindMarks';
import { usePDFLinkStack } from './pdf/PDFLinkLayer';
import { PDFPageCanvas } from './pdf/PDFPageCanvas';

GlobalWorkerOptions.workerSrc = workerURL;

export { findItemsText, textFromPDF } from '../lib/pdfFindMarks';
export { PDFPageCanvas as PDFPage } from './pdf/PDFPageCanvas';

export type PDFOutline = PaperHeading;
export interface PendingSelection {
  annotation: NewAnnotation;
  top: number;
  left: number;
  marginAllowed?: boolean;
  pageAspect?: number;
}

/** 阅读器查找：命中所在的页与页内命中数（按页码升序）。 */
export interface PDFFindHitPage {
  page: number;
  count: number;
}

/**
 * 查找报告。scanning 非空表示还在逐页取文本，此时 pages 是「已扫到的部分」——
 * 界面必须显示扫描进度而不是把部分结果当成最终结果。
 * failed 是取文本失败的页数：这些页没有参与匹配，不能让它们看起来像「没有命中」。
 */
export interface PDFFindReport {
  pages: PDFFindHitPage[];
  scanning: { done: number; total: number } | null;
  failed: number;
}

/**
 * 查找态。
 *
 * query/caseSensitive 是「拿什么去扫」，必须在**还没有命中**时就传给视图，
 * 否则扫描无从开始。activePage/activeOccurrence 才是「跳到第几处命中」。
 */
export interface PDFFindState {
  query: string;
  caseSensitive: boolean;
  activePage?: number;
  activeOccurrence?: number;
  nonce: number;
}

export function usePDFData(data: ArrayBuffer | null) {
  const [loaded, setLoaded] = useState<{ input: ArrayBuffer; document: PDFDocumentProxy } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let task: ReturnType<typeof getDocument> | undefined;
    let cancelled = false;
    setLoaded(null);
    setError('');
    if (!data) return;
    task = getDocument({
      data: data.slice(0),
      isEvalSupported: false,
      cMapUrl: '/pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: '/pdfjs/standard_fonts/',
    });
    void task.promise.then((document) => {
      if (cancelled) return;
      setLoaded({ input: data, document });
    }).catch((cause: unknown) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => {
      cancelled = true;
      void task?.destroy();
    };
  }, [data]);
  return { document: loaded?.input === data ? loaded.document : null, error };
}

export function usePDF(key: string | null, translated = false, reloadNonce = 0) {
  const [document, setDocument] = useState<PDFDocumentProxy | null>(null);
  const [outline, setOutline] = useState<PDFOutline[]>([]);
  const [error, setError] = useState('');
  const [indexing, setIndexing] = useState('');
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    let task: ReturnType<typeof getDocument> | undefined;
    setDocument(null);
    setOutline([]);
    setError('');
    setIndexing('');
    void (async () => {
      try {
        let data!: ArrayBuffer;
        if (translated) {
          while (!controller.signal.aborted) {
            try {
              data = await api.translatedFile(key, controller.signal);
              break;
            } catch {
              if (controller.signal.aborted) return;
              await new Promise<void>((resolve) => {
                const timer = window.setTimeout(resolve, 2500);
                controller.signal.addEventListener('abort', () => { window.clearTimeout(timer); resolve(); }, { once: true });
              });
            }
          }
          if (controller.signal.aborted) return;
        } else {
          data = await api.file(key, controller.signal, reloadNonce > 0 ? reloadNonce : undefined);
        }
        if (controller.signal.aborted) return;
        task = getDocument({
          data,
          isEvalSupported: false,
          cMapUrl: '/pdfjs/cmaps/',
          cMapPacked: true,
          standardFontDataUrl: '/pdfjs/standard_fonts/',
        });
        const doc = await task.promise;
        if (controller.signal.aborted) return;
        setDocument(doc);
        const tree = await doc.getOutline();
        const entries: PDFOutline[] = [];
        const visit = async (items: NonNullable<typeof tree>, depth: number) => {
          for (const item of items) {
            try {
              const dest =
                typeof item.dest === 'string'
                  ? await doc.getDestination(item.dest)
                  : item.dest;
              if (dest?.[0] != null) {
                const page =
                  typeof dest[0] === 'number'
                    ? dest[0] + 1
                    : (await doc.getPageIndex(dest[0])) + 1;
                const mode = dest[1]?.name;
                const top = mode === 'XYZ' ? dest[3] : mode === 'FitH' || mode === 'FitBH' ? dest[2] : mode === 'FitR' ? dest[5] : undefined;
                let y: number | undefined;
                if (typeof top === 'number') {
                  const viewport = (await doc.getPage(page)).getViewport({ scale: 1 });
                  const left = mode === 'XYZ' && typeof dest[2] === 'number' ? dest[2] : 0;
                  y = Math.max(0, Math.min(1, viewport.convertToViewportPoint(left, top)[1]! / viewport.height));
                }
                entries.push({ title: item.title, page, depth, y });
              }
            } catch {
              /* An invalid PDF destination should not prevent reading. */
            }
            await visit(item.items, depth + 1);
          }
        };
        if (tree) await visit(tree, 0);
        if (!controller.signal.aborted) setOutline(entries);
        if (translated) {
          if (!controller.signal.aborted) setIndexing('');
          return;
        }
        const cached = new Set(
          (await api.pages(key, controller.signal)).pages.map((item) => item.page),
        );
        let empty = 0;
        const inferred: PDFOutline[] = [];
        for (let page = 1; page <= doc.numPages; page++) {
          if (controller.signal.aborted) return;
          const pdfPage = await doc.getPage(page);
          const content = await pdfPage.getTextContent();
          if (controller.signal.aborted) return;
          inferred.push(...headingsFromPDFPage(pdfPage, content));
          setOutline(mergePaperHeadings(entries, inferred));
          if (cached.has(page)) { await new Promise((resolve) => setTimeout(resolve, 0)); continue; }
          setIndexing(`正在提取正文与目录 ${page}/${doc.numPages}`);
          const text = textFromPDF(content);
          if (controller.signal.aborted) return;
          if (text) await api.putPage(key, page, text, controller.signal);
          else empty++;
        }
        if (!controller.signal.aborted)
          setIndexing(
            empty
              ? `${empty} 页是扫描页；OCR 与译文由 LeePDF 处理，可切换到译文查看`
              : '',
          );
      } catch (cause) {
        if (!controller.signal.aborted) {
          const message = cause instanceof Error ? cause.message : String(cause);
          if (task) setIndexing(`正文提取未完成：${message}`);
          else setError(message);
        }
      }
    })();
    return () => {
      controller.abort();
      void task?.destroy();
    };
  }, [key, translated]);
  return { document, outline, error, indexing };
}

/** Continuous document canvas. It preserves a single scroll surface and renders nearby pages lazily. */
export function PDFDocumentView({
  document,
  documentKey,
  page,
  onPage,
  annotations,
  focusedId,
  onSelect,
  onText,
  layout,
  paragraphMode = false,
  onParagraph,
  onAnnotationClick,
  navigationRequest,
  find = null,
  onFind,
  zoom,
  onZoomChange,
  onMarginNoteEdit,
  onMarginNoteGeometry,
  toolMode = 'select',
  inkColor = 'rose',
  onRegionSnip,
  onInkCommit,
  isTranslated = false,
}: {
  document: PDFDocumentProxy;
  documentKey?: string;
  page: number;
  onPage: (page: number) => void;
  annotations: Annotation[];
  focusedId: string | null;
  onSelect: (selection: PendingSelection) => void;
  onText: (text: string) => void;
  layout?: PDFLayout | null;
  paragraphMode?: boolean;
  onParagraph?: (paragraph: SelectedParagraph) => void;
  onAnnotationClick?: (annotation: Annotation, position: { top: number; left: number }) => void;
  navigationRequest?: { page: number; y?: number; viewportOffset?: number; instant?: boolean; nonce: number };
  find?: PDFFindState | null;
  /** 只有当前正在查找的那一栏会拿到 onFind，另一栏就不会重复扫描与标注。 */
  onFind?: (report: PDFFindReport) => void;
  zoom: number;
  onZoomChange: (zoom: number) => void;
  onMarginNoteEdit?: (annotation: Annotation) => void;
  onMarginNoteGeometry?: (annotation: Annotation, rect: AnnotationRect) => Promise<void>;
  toolMode?: 'select' | 'snip' | 'ink';
  inkColor?: string;
  onRegionSnip?: (data: { page: number; imageBase64: string }) => void;
  onInkCommit?: (data: { page: number; strokes: AnnotationStroke[] }) => Promise<void> | void;
  isTranslated?: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  const slots = useRef(new Map<number, HTMLDivElement>());
  const onPageRef = useRef(onPage);
  onPageRef.current = onPage;
  const activePageRef = useRef(page);
  activePageRef.current = page;
  const readingAnchor = useRef({ page, ratio: 0 });
  const geometry = useRef({ document, width: 0, zoom });
  const programmaticScrollUntil = useRef(0);
  const initializedDocRef = useRef<PDFDocumentProxy | null>(null);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const onZoomChangeRef = useRef(onZoomChange);
  onZoomChangeRef.current = onZoomChange;
  const onFindRef = useRef(onFind);
  onFindRef.current = onFind;
  const findEnabled = Boolean(onFind);
  const [scrollRoot, setScrollRoot] = useState<HTMLElement | null>(null);
  const [nearPages, setNearPages] = useState<Set<number>>(() => new Set([page]));
  const [pageRatios, setPageRatios] = useState<number[]>([]);

  const { canJumpBack, linkStatus, openSourceLink, jumpBack } = usePDFLinkStack({
    document,
    scrollRoot,
    slots,
    activePageRef,
    onPageRef,
    pageRatiosLength: pageRatios.length,
    onEnsurePageNear: (targetPage) => setNearPages((previous) => new Set([...previous, targetPage])),
  });

  // 逐页取文本算命中：防抖 + 可中断。整本重扫只在关键词或大小写开关变化时发生。
  useEffect(() => {
    const report = onFindRef.current;
    if (!report || !findEnabled) return;
    const query = find?.query.trim() ?? '';
    if (query.length < 2) {
      report({ pages: [], scanning: null, failed: 0 });
      return;
    }
    const caseSensitive = find?.caseSensitive ?? false;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        const total = document.numPages;
        const pages: PDFFindHitPage[] = [];
        let failed = 0;
        report({ pages: [], scanning: { done: 0, total }, failed: 0 });
        for (let number = 1; number <= total; number++) {
          try {
            const pdfPage = await document.getPage(number);
            const content = await pdfPage.getTextContent();
            if (cancelled) return;
            const count = findMatchRanges(findItemsText(content), query, caseSensitive).length;
            if (count) pages.push({ page: number, count });
          } catch {
            failed++;
          }
          if (cancelled) return;
          if (number % 5 === 0 || number === total)
            report({
              pages: [...pages],
              scanning: number === total ? null : { done: number, total },
              failed,
            });
        }
      })();
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [document, findEnabled, find?.query, find?.caseSensitive]);

  useEffect(() => setScrollRoot(root.current), []);
  useEffect(() => {
    if (!scrollRoot) return;
    const handleWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.deltaY === 0) return;
      const step = event.deltaY < 0 ? 0.1 : -0.1;
      const next = Math.min(3, Math.max(0.5, Math.round((zoomRef.current + step) * 100) / 100));
      if (next !== zoomRef.current) onZoomChangeRef.current(next);
    };
    scrollRoot.addEventListener('wheel', handleWheel, { passive: false });
    return () => scrollRoot.removeEventListener('wheel', handleWheel);
  }, [scrollRoot]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const ratios = await Promise.all(
        Array.from({ length: document.numPages }, async (_, index) => {
          const pdfPage = await document.getPage(index + 1);
          const viewport = pdfPage.getViewport({ scale: 1 });
          return viewport.width / viewport.height;
        }).map((ratioPromise) => ratioPromise.catch(() => 0.707)),
      );
      if (!cancelled) setPageRatios(ratios);
    })();
    return () => { cancelled = true; };
  }, [document]);

  useEffect(() => {
    if (!scrollRoot || pageRatios.length !== document.numPages) return;
    const nearObserver = new IntersectionObserver((entries) => {
      setNearPages((previous) => {
        const next = new Set(previous);
        for (const entry of entries) {
          const pageNumber = Number((entry.target as HTMLElement).dataset.page);
          if (entry.isIntersecting) next.add(pageNumber);
          else next.delete(pageNumber);
        }
        return next;
      });
    }, { root: scrollRoot, rootMargin: '1200px 0px' });
    for (const slot of slots.current.values()) nearObserver.observe(slot);

    let frame = 0;
    const restoreGeometry = () => {
      const width = scrollRoot.clientWidth;
      const height = scrollRoot.clientHeight;
      // Hidden under <Activity mode="hidden"> or unmeasured: never corrupt scroll/geometry.
      if (width <= 0 || height <= 0) return;
      const previous = geometry.current;
      geometry.current = { document, width, zoom };
      if (previous.document !== document || previous.width === 0 || (previous.width === width && previous.zoom === zoom)) return;
      if (performance.now() < programmaticScrollUntil.current) return;
      const anchor = readingAnchor.current;
      if (scrollRoot.scrollTop <= 4 && anchor.page === 1 && anchor.ratio <= 0.01) {
        scrollRoot.scrollTop = 0;
        return;
      }
      const slot = slots.current.get(anchor.page);
      if (!slot) return;
      cancelAnimationFrame(frame);
      const padTop = parseFloat(getComputedStyle(scrollRoot).paddingTop) || 0;
      const delta = slot.getBoundingClientRect().top - (scrollRoot.getBoundingClientRect().top + padTop) + anchor.ratio * slot.clientHeight;
      scrollRoot.scrollTop = Math.max(0, scrollRoot.scrollTop + delta);
      activePageRef.current = anchor.page;
      onPageRef.current(anchor.page);
    };
    const sizeObserver = new ResizeObserver(restoreGeometry);
    sizeObserver.observe(scrollRoot);

    const updateActivePage = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (scrollRoot.clientWidth <= 0 || scrollRoot.clientHeight <= 0) return;
        if (performance.now() < programmaticScrollUntil.current) return;
        if (geometry.current.width !== scrollRoot.clientWidth || geometry.current.zoom !== zoom) return;
        if (scrollRoot.scrollTop <= 4) {
          readingAnchor.current = { page: 1, ratio: 0 };
          if (activePageRef.current !== 1) {
            activePageRef.current = 1;
            onPageRef.current(1);
          }
          return;
        }
        const rootBounds = scrollRoot.getBoundingClientRect();
        const padTop = parseFloat(getComputedStyle(scrollRoot).paddingTop) || 0;
        const marker = rootBounds.top + Math.min(96, rootBounds.height * 0.2);
        let nearestPage = 1;
        let nearestDistance = Number.POSITIVE_INFINITY;
        for (const [pageNumber, slot] of slots.current) {
          const bounds = slot.getBoundingClientRect();
          if (bounds.top <= marker && bounds.bottom > marker) {
            nearestPage = pageNumber;
            nearestDistance = 0;
            break;
          }
          const distance = Math.min(Math.abs(bounds.top - marker), Math.abs(bounds.bottom - marker));
          if (distance < nearestDistance) {
            nearestDistance = distance;
            nearestPage = pageNumber;
          }
        }
        if (nearestPage !== activePageRef.current) {
          activePageRef.current = nearestPage;
          onPageRef.current(nearestPage);
        }
        const activeSlot = slots.current.get(nearestPage);
        if (activeSlot) readingAnchor.current = {
          page: nearestPage,
          ratio: Math.max(0, Math.min(1, (rootBounds.top + padTop - activeSlot.getBoundingClientRect().top) / Math.max(1, activeSlot.clientHeight))),
        };
      });
    };
    scrollRoot.addEventListener('scroll', updateActivePage, { passive: true });
    if (scrollRoot.clientWidth > 0 && scrollRoot.clientHeight > 0) {
      geometry.current = { document, width: scrollRoot.clientWidth, zoom };
    }
    return () => {
      nearObserver.disconnect();
      sizeObserver.disconnect();
      scrollRoot.removeEventListener('scroll', updateActivePage);
      cancelAnimationFrame(frame);
    };
  }, [scrollRoot, document, pageRatios.length, zoom]);

  useEffect(() => {
    if (!scrollRoot || pageRatios.length !== document.numPages) return;
    const isInitialDocMount = initializedDocRef.current !== document;
    if (isInitialDocMount) {
      initializedDocRef.current = document;
    }
    const nonce = navigationRequest?.nonce ?? 0;
    const targetPage = nonce > 0 ? (navigationRequest?.page ?? page) : page;
    const isTopOfFirstPage = targetPage <= 1 && !(navigationRequest?.y && navigationRequest.y > 0) && !(navigationRequest?.viewportOffset && navigationRequest.viewportOffset > 0);
    if (isTopOfFirstPage) {
      programmaticScrollUntil.current = performance.now() + 260;
      readingAnchor.current = { page: 1, ratio: 0 };
      activePageRef.current = 1;
      scrollRoot.scrollTo({ top: 0, behavior: isInitialDocMount || navigationRequest?.instant ? 'auto' : 'smooth' });
      return;
    }
    const slot = slots.current.get(targetPage);
    if (!slot) return;
    const useInstant = isInitialDocMount || Boolean(navigationRequest?.instant);
    programmaticScrollUntil.current = performance.now() + (useInstant ? 260 : 700);
    readingAnchor.current = { page: targetPage, ratio: Math.max(0, Math.min(1, navigationRequest?.y ?? 0)) };
    activePageRef.current = targetPage;
    const rootTop = scrollRoot.getBoundingClientRect().top;
    const top = slot.getBoundingClientRect().top - rootTop + scrollRoot.scrollTop - 14
      + Math.max(0, Math.min(1, navigationRequest?.y ?? 0)) * slot.clientHeight
      - Math.max(0, Math.min(scrollRoot.clientHeight, navigationRequest?.viewportOffset ?? 0));
    scrollRoot.scrollTo({ top: Math.max(0, top), behavior: useInstant ? 'auto' : 'smooth' });
  }, [navigationRequest?.nonce, scrollRoot, pageRatios.length, document]);

  return (
    <div className="pdf-reader pdf-document-reader">
      <div className="reader-format-tools">
        <button onClick={() => onZoomChange(Math.max(0.5, Math.round((zoom - 0.2) * 10) / 10))} disabled={zoom <= 0.5} aria-label="缩小">−</button>
        <span>{Math.round(zoom * 100)}%</span>
        <button onClick={() => onZoomChange(Math.min(3, Math.round((zoom + 0.2) * 10) / 10))} disabled={zoom >= 3} aria-label="放大">＋</button>
        <button onClick={() => onZoomChange(1)}>适合宽度</button>
        {canJumpBack ? <button type="button" onClick={jumpBack}>返回引用处</button> : null}
      </div>
      {linkStatus ? <p className="pdf-link-status" role="status">{linkStatus}</p> : null}
      <div className="pdf-document-scroll" ref={root}>
        {pageRatios.length !== document.numPages ? (
          <p className="pdf-page-placeholder-status" role="status">正在准备连续阅读…</p>
        ) : Array.from({ length: document.numPages }, (_, index) => {
          const pageNumber = index + 1;
          return (
            <div
              className="pdf-page-slot"
              data-page={pageNumber}
              key={pageNumber}
              ref={(element) => {
                if (!element) { slots.current.delete(pageNumber); return; }
                slots.current.set(pageNumber, element);
              }}
              style={{ aspectRatio: `${(pageRatios[pageNumber - 1] ?? 0.707) / zoom}` }}
            >
              {nearPages.has(pageNumber) ? (
                <PDFPageCanvas
                  document={document}
                  documentKey={documentKey}
                  page={pageNumber}
                  annotations={annotations}
                  focusedId={focusedId}
                  onSelect={onSelect}
                  onText={onText}
                  layout={pageNumber === page ? layout : null}
                  paragraphMode={paragraphMode}
                  onParagraph={onParagraph}
                  onAnnotationClick={onAnnotationClick}
                  onMarginNoteEdit={onMarginNoteEdit}
                  onMarginNoteGeometry={onMarginNoteGeometry}
                  toolMode={toolMode}
                  inkColor={inkColor}
                  onRegionSnip={onRegionSnip}
                  onInkCommit={onInkCommit}
                  isTranslated={isTranslated}
                  continuousPage
                  scrollRoot={scrollRoot}
                  zoomLevel={zoom}
                  onSourceLink={(target) => void openSourceLink(target)}
                  find={
                    find && find.query.trim().length >= 2
                      ? {
                          query: find.query,
                          caseSensitive: find.caseSensitive,
                          activeOccurrence:
                            find.activePage === pageNumber ? find.activeOccurrence ?? null : null,
                          nonce: find.activePage === pageNumber ? find.nonce : 0,
                        }
                      : null
                  }
                />
              ) : <span className="pdf-page-placeholder">{pageNumber}</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
}
