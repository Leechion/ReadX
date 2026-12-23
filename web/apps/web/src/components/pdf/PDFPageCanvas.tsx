import { useEffect, useRef, useState } from 'react';
import { TextLayer, type PDFDocumentProxy } from 'pdfjs-dist';
import { fitPDFWidth, paragraphAt, type PDFLayout } from '@cbct/shared';
import { loadPDFParagraphLayout } from '../../api/pdfParagraphs';
import type { SelectedParagraph } from '../ParagraphActions';
import type { Annotation, AnnotationRect, AnnotationStroke } from '../../api/client';
import { pdfPageLinks, textCitationLinks, type PDFLinkTarget, type PDFSourceLink } from '../../lib/pdfReferences';
import { applyFindMarks, mergePDFMarkRects, pdfSelectionRects, textFromPDF, visualAt } from '../../lib/pdfFindMarks';
import { MarginNote } from '../MarginNote';
import { PDFLinkLayer } from './PDFLinkLayer';
import type { PendingSelection } from '../PDFView';
import { RxSelect } from '../ui/Primitives';

export function PDFPageCanvas({
  document,
  documentKey,
  page,
  annotations,
  focusedId,
  onSelect,
  onText,
  layout,
  paragraphMode = false,
  onParagraph,
  onAnnotationClick,
  continuousPage = false,
  scrollRoot,
  zoomLevel,
  find = null,
  onSourceLink,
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
  annotations: Annotation[];
  focusedId: string | null;
  onSelect: (selection: PendingSelection) => void;
  onText: (text: string) => void;
  layout?: PDFLayout | null;
  paragraphMode?: boolean;
  onParagraph?: (paragraph: SelectedParagraph) => void;
  onAnnotationClick?: (annotation: Annotation, position: { top: number; left: number }) => void;
  continuousPage?: boolean;
  scrollRoot?: HTMLElement | null;
  zoomLevel?: number;
  find?: { query: string; caseSensitive: boolean; activeOccurrence: number | null; nonce: number } | null;
  onSourceLink?: (target: PDFLinkTarget) => void;
  onMarginNoteEdit?: (annotation: Annotation) => void;
  onMarginNoteGeometry?: (annotation: Annotation, rect: AnnotationRect) => Promise<void>;
  toolMode?: 'select' | 'snip' | 'ink';
  inkColor?: string;
  onRegionSnip?: (data: { page: number; imageBase64: string }) => void;
  onInkCommit?: (data: { page: number; strokes: AnnotationStroke[] }) => Promise<void> | void;
  isTranslated?: boolean;
}) {
  const [loadedParagraphLayout, setLoadedParagraphLayout] = useState<{ document: PDFDocumentProxy; page: number; layout: PDFLayout | null } | null>(null);
  const paragraphLayout = documentKey
    ? loadedParagraphLayout?.document === document && loadedParagraphLayout.page === page ? loadedParagraphLayout.layout : null
    : layout;
  const container = useRef<HTMLDivElement>(null);
  const paper = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const textLayer = useRef<HTMLDivElement>(null);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;
  const previousRender = useRef<Promise<void>>(Promise.resolve());
  const [width, setWidth] = useState(600);
  const [zoom, setZoom] = useState(1);
  const activeZoom = zoomLevel ?? zoom;
  const [renderedPage, setRenderedPage] = useState<number | null>(null);
  const [renderNonce, setRenderNonce] = useState(0);
  const [sourceLinks, setSourceLinks] = useState<PDFSourceLink[]>([]);
  const [snipBox, setSnipBox] = useState<{ startX: number; startY: number; curX: number; curY: number } | null>(null);
  const [inkDraft, setInkDraft] = useState<AnnotationStroke[]>([]);
  const [activeStroke, setActiveStroke] = useState<AnnotationStroke | null>(null);
  const [savingInk, setSavingInk] = useState(false);

  useEffect(() => {
    if (toolMode !== 'ink') setActiveStroke(null);
    if (toolMode !== 'snip') setSnipBox(null);
  }, [toolMode]);

  const [rendering, setRendering] = useState(true);
  const [error, setError] = useState('');
  const [hoveredRegion, setHoveredRegion] = useState<{ kind: 'paragraph' | 'visual'; index: number } | null>(null);
  const hoverPointer = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!paragraphMode || !documentKey) return;
    let cancelled = false;
    void loadPDFParagraphLayout(document, documentKey, page).then((result) => {
      if (!cancelled) setLoadedParagraphLayout({ document, page, layout: result });
    }).catch(() => {
      if (!cancelled) setLoadedParagraphLayout({ document, page, layout: null });
    });
    return () => { cancelled = true; };
  }, [document, documentKey, page, paragraphMode, layout]);

  useEffect(() => {
    if (!paragraphMode || !paper.current) { setHoveredRegion(null); return; }
    let frame = 0;
    const update = () => {
      const pointer = hoverPointer.current;
      const element = paper.current;
      let region: { kind: 'paragraph' | 'visual'; index: number } | null = null;
      if (pointer && element && paragraphLayout) {
        const bounds = element.getBoundingClientRect();
        if (bounds.width > 0 && bounds.height > 0 && pointer.x >= bounds.left && pointer.x <= bounds.right
          && pointer.y >= bounds.top && pointer.y <= bounds.bottom
          && element.contains(window.document.elementFromPoint(pointer.x, pointer.y))) {
          const x = (pointer.x - bounds.left) / bounds.width;
          const y = (pointer.y - bounds.top) / bounds.height;
          const visual = visualAt(paragraphLayout, x, y);
          const paragraph = visual === null ? paragraphAt(paragraphLayout, x, y, 4 * paragraphLayout.width / bounds.width) : null;
          if (visual !== null) region = { kind: 'visual', index: visual };
          else if (paragraph !== null) region = { kind: 'paragraph', index: paragraph };
        }
      }
      setHoveredRegion((previous) => previous?.kind === region?.kind && previous?.index === region?.index ? previous : region);
    };
    const move = (event: MouseEvent) => { hoverPointer.current = { x: event.clientX, y: event.clientY }; update(); };
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(update); };
    const clear = () => { hoverPointer.current = null; setHoveredRegion(null); };
    const leave = (event: MouseEvent) => { if (!event.relatedTarget) clear(); };
    window.addEventListener('mousemove', move, { passive: true });
    window.addEventListener('blur', clear);
    window.addEventListener('mouseout', leave);
    const root = scrollRoot ?? container.current;
    root?.addEventListener('scroll', schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(paper.current);
    update();
    return () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('blur', clear);
      window.removeEventListener('mouseout', leave);
      root?.removeEventListener('scroll', schedule);
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [page, paragraphLayout, paragraphMode, renderNonce, scrollRoot]);

  useEffect(() => {
    if (!container.current) return;
    let frame = 0;
    const measure = () => {
      if (!container.current) return;
      const next = fitPDFWidth(container.current.clientWidth, continuousPage ? 0 : 40);
      setWidth((current) => current === next ? current : next);
    };
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    measure();
    observer.observe(container.current);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [continuousPage]);

  useEffect(() => {
    let cancelled = false;
    let render:
      | ReturnType<Awaited<ReturnType<PDFDocumentProxy['getPage']>>['render']>
      | undefined;
    let layer: TextLayer | undefined;
    setError('');
    setRendering(true);
    setSourceLinks([]);
    void (async () => {
      try {
        await previousRender.current.catch(() => undefined);
        if (cancelled) return;
        const pdfPage = await document.getPage(page);
        if (cancelled || !canvas.current || !paper.current || !textLayer.current) return;
        const natural = pdfPage.getViewport({ scale: 1 });
        const scale = (width / natural.width) * activeZoom;
        const viewport = pdfPage.getViewport({ scale });
        const ratio = Math.min(2, window.devicePixelRatio || 1);
        const element = canvas.current;
        element.width = Math.floor(viewport.width * ratio);
        element.height = Math.floor(viewport.height * ratio);
        element.style.width = `${viewport.width}px`;
        element.style.height = `${viewport.height}px`;
        paper.current.style.width = `${viewport.width}px`;
        paper.current.style.height = `${viewport.height}px`;
        textLayer.current.replaceChildren();
        textLayer.current.style.setProperty('--scale-factor', String(scale));
        const context = element.getContext('2d');
        if (!context) throw new Error('无法创建 PDF 画布');
        render = pdfPage.render({
          canvasContext: context,
          viewport,
          transform: [ratio, 0, 0, ratio, 0, 0],
        });
        previousRender.current = render.promise.catch(() => undefined);
        const content = await pdfPage.getTextContent();
        if (cancelled) return;
        onTextRef.current(textFromPDF(content));
        layer = new TextLayer({
          textContentSource: content,
          container: textLayer.current,
          viewport,
        });
        const renderDone = Promise.allSettled([render.promise, layer.render()]).then((results) => {
          const failed = results.find((result) => result.status === 'rejected');
          if (failed?.status === 'rejected' && !cancelled) throw failed.reason;
        });
        previousRender.current = renderDone.catch(() => undefined);
        await renderDone;
        const rawNativeLinks = await pdfPageLinks(pdfPage).catch(() => []);
        // 译文 PDF 保留的原文内部链接坐标已与中文排版错位，仅保留外链并改由文本层重新对齐生成引用热区
        const nativeLinks = isTranslated ? rawNativeLinks.filter((l) => Boolean(l.url)) : rawNativeLinks;
        if (!cancelled && textLayer.current && paper.current) {
          const citations = textCitationLinks(textLayer.current, paper.current.getBoundingClientRect(), nativeLinks);
          setSourceLinks([...nativeLinks, ...citations]);
          setRenderedPage(page);
          setRenderNonce((value) => value + 1);
          setRendering(false);
        }
      } catch (cause) {
        if (!cancelled) {
          setRendering(false);
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      }
    })();
    return () => {
      cancelled = true;
      render?.cancel();
      layer?.cancel();
    };
  }, [document, page, width, activeZoom, isTranslated]);

  useEffect(() => {
    if (!continuousPage) container.current?.scrollTo(0, 0);
  }, [page, continuousPage]);

  const findScrolledNonce = useRef(-1);
  useEffect(() => {
    const layer = textLayer.current;
    if (!layer) return;
    const active = applyFindMarks(
      layer,
      find?.query ?? '',
      find?.caseSensitive ?? false,
      find?.activeOccurrence ?? null,
    );
    if (!active || !find || find.nonce === findScrolledNonce.current) return;
    findScrolledNonce.current = find.nonce;
    window.setTimeout(() => {
      active.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 0);
  }, [renderNonce, find?.query, find?.caseSensitive, find?.activeOccurrence, find?.nonce]);

  useEffect(() => {
    if (!focusedId) return;
    (scrollRoot ?? container.current)
      ?.querySelector(`[data-annotation-id="${CSS.escape(focusedId)}"]`)
      ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [focusedId, page, scrollRoot]);

  const select = () => {
    const selection = window.getSelection();
    if (!selection?.rangeCount || !paper.current) return;
    const range = selection.getRangeAt(0);
    if (!paper.current.contains(range.commonAncestorContainer)) return;
    const quote = selection.toString().trim();
    if (!quote) return;
    const bounds = paper.current.getBoundingClientRect();
    const rects = pdfSelectionRects(range, bounds);
    const anchor = range.getBoundingClientRect();
    onSelect({
      annotation: {
        page,
        quote,
        kind: 'highlight',
        locator: { kind: 'pdf', rects },
      },
      top: anchor.bottom,
      left: anchor.left,
      pageAspect: bounds.width / bounds.height,
    });
  };

  return (
    <div className={`pdf-reader${continuousPage ? ' pdf-reader-page' : ''}`}>
      {!continuousPage && (
        <div className="reader-format-tools">
          <button onClick={() => setZoom((value) => Math.max(0.5, value - 0.2))}>−</button>
          <span>{Math.round(activeZoom * 100)}%</span>
          <button onClick={() => setZoom((value) => Math.min(3, value + 0.2))}>＋</button>
          <button onClick={() => setZoom(1)}>适合宽度</button>
          {paragraphMode && paragraphLayout && (
            <RxSelect
              aria-label="选择段落"
              className="paragraph-picker"
              value=""
              onChange={(event) => {
                if (!event.target.value) return;
                const index = Number(event.target.value) - 1;
                const block = paragraphLayout.blocks[index];
                if (!block) return;
                const anchor = event.currentTarget.getBoundingClientRect();
                const targetY = block.y / paragraphLayout.height;
                const viewportOffset = paper.current && scrollRoot
                  ? paper.current.getBoundingClientRect().top + targetY * paper.current.getBoundingClientRect().height - scrollRoot.getBoundingClientRect().top
                  : undefined;
                onParagraph?.({ text: block.text, position: page, index, targetY, viewportOffset, kind: 'pdf', top: anchor.bottom, left: anchor.left });
              }}
            >
              <option value="">识别 {paragraphLayout.blocks.length} 段 · 点击原文或选择</option>
              {paragraphLayout.blocks.map((block, index) => (
                <option key={index} value={index + 1}>第 {index + 1} 段：{block.text.slice(0, 60)}</option>
              ))}
            </RxSelect>
          )}
        </div>
      )}
      <div className="pdf-scroll" ref={container}>
        {error && <p role="alert">PDF 渲染失败：{error}</p>}
        <div
          className="pdf-paper"
          data-page={page}
          data-rendered-page={renderedPage ?? undefined}
          data-rendering={rendering}
          ref={paper}
          onMouseUp={select}
          onMouseLeave={() => setHoveredRegion(null)}
          onClick={(event) => {
            if (event.detail > 1) return;
            const selection = window.getSelection();
            if (selection && !selection.isCollapsed && selection.rangeCount && event.currentTarget.contains(selection.getRangeAt(0).commonAncestorContainer)) return;
            const bounds = event.currentTarget.getBoundingClientRect();
            const x = (event.clientX - bounds.left) / bounds.width;
            const y = (event.clientY - bounds.top) / bounds.height;
            const highlighted = annotations.filter((item) => item.page === page && item.kind === 'highlight').findLast((item) =>
              (item.locator?.rects ?? []).some((rect) => x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height),
            );
            if (highlighted) {
              onAnnotationClick?.(highlighted, { top: event.clientY, left: event.clientX });
              return;
            }
            if (!paragraphMode || !paragraphLayout) return;
            const visualIndex = visualAt(paragraphLayout, x, y);
            if (visualIndex !== null) {
              const visual = paragraphLayout.visuals?.[visualIndex];
              if (visual?.kind === 'formula') {
                const rect = {
                  x: visual.x / paragraphLayout.width,
                  y: visual.y / paragraphLayout.height,
                  width: visual.width / paragraphLayout.width,
                  height: visual.height / paragraphLayout.height,
                };
                onSelect({
                  annotation: {
                    page,
                    quote: visual.text.trim() || '公式',
                    kind: 'highlight',
                    locator: { kind: 'pdf', rects: [rect] },
                  },
                  top: event.clientY,
                  left: event.clientX,
                });
              }
              return;
            }
            const index = paragraphAt(paragraphLayout, x, y, 4 * paragraphLayout.width / bounds.width);
            if (index === null) return;
            const block = paragraphLayout.blocks[index]!;
            const targetY = block.y / paragraphLayout.height;
            const viewportOffset = scrollRoot
              ? bounds.top + targetY * bounds.height - scrollRoot.getBoundingClientRect().top
              : undefined;
            onParagraph?.({ text: block.text, position: page, index, targetY, viewportOffset, kind: 'pdf', top: event.clientY, left: event.clientX });
          }}
          onKeyUp={(event) => {
            if (event.key === 'Shift') select();
          }}
        >
          <canvas ref={canvas} />
          <div className="textLayer" ref={textLayer} />
          <PDFLinkLayer links={sourceLinks} onSourceLink={onSourceLink} />
          {paragraphMode && paragraphLayout && hoveredRegion !== null && (() => {
            const isVisual = hoveredRegion.kind === 'visual';
            const block = isVisual ? paragraphLayout.visuals?.[hoveredRegion.index] : paragraphLayout.blocks[hoveredRegion.index];
            return block && (
              <div
                className={`pdf-paragraph-hover${isVisual ? ' pdf-visual-hover' : ''}`}
                aria-hidden="true"
                style={{
                  left: `${(block.x / paragraphLayout.width) * 100}%`,
                  top: `${(block.y / paragraphLayout.height) * 100}%`,
                  width: `${(block.width / paragraphLayout.width) * 100}%`,
                  height: `${(block.height / paragraphLayout.height) * 100}%`,
                }}
              >
                {isVisual && (
                  <span>
                    {paragraphLayout.visuals?.[hoveredRegion.index]?.kind === 'table'
                      ? 'OCR 表格'
                      : paragraphLayout.visuals?.[hoveredRegion.index]?.kind === 'formula'
                        ? 'OCR 公式 · 点击添加高亮'
                        : 'OCR 图片'}
                  </span>
                )}
              </div>
            );
          })()}
          <div className="pdf-marks">
            {(() => {
              const pageAnnotations = annotations.filter((annotation) => annotation.page === page);
              const highlights = pageAnnotations.filter((item) => item.kind === 'highlight' || (item.kind === 'margin' && item.quote));
              return (
                <>
                  {highlights.map((annotation) => {
                    const paths: string[] = [];
                    for (const rect of annotation.locator?.rects ?? []) {
                      if (Number.isFinite(rect.x + rect.y + rect.width + rect.height) && rect.width > 0 && rect.height > 0) {
                        paths.push(`M${rect.x} ${rect.y}h${rect.width}v${rect.height}h-${rect.width}Z`);
                      }
                    }
                    return paths.length > 0 && (
                      <svg
                        key={`highlight-${annotation.id}`}
                        aria-hidden="true"
                        data-annotation-id={annotation.kind === 'margin' ? undefined : annotation.id}
                        className={`pdf-mark pdf-mark-highlight ann-highlight-${annotation.color}${focusedId === annotation.id ? ' ann-focused' : ''}`}
                        viewBox="0 0 1 1"
                        preserveAspectRatio="none"
                      >
                        <path d={paths.join('')} />
                      </svg>
                    );
                  })}
                  {pageAnnotations
                    .filter((annotation) => annotation.kind === 'ink' && annotation.locator?.strokes?.length)
                    .map((annotation) => (
                      <svg
                        key={`ink-${annotation.id}`}
                        data-annotation-id={annotation.id}
                        className={`pdf-mark pdf-mark-ink ann-ink-${annotation.color}${focusedId === annotation.id ? ' ann-focused' : ''}`}
                        viewBox="0 0 1 1"
                        preserveAspectRatio="none"
                      >
                        {(annotation.locator?.strokes ?? []).map((stroke, sIdx) => (
                          <polyline
                            key={sIdx}
                            fill="none"
                            strokeWidth={stroke.width ?? 0.003}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            points={stroke.points.map((pt) => `${pt.x},${pt.y}`).join(' ')}
                          />
                        ))}
                      </svg>
                    ))}
                  {pageAnnotations
                    .filter((annotation) => annotation.kind !== 'highlight' && annotation.kind !== 'margin' && annotation.kind !== 'ink')
                    .flatMap((a) => mergePDFMarkRects(a.locator?.rects ?? []).map((rect, index) => (
                      <span
                        key={`${a.id}-${index}`}
                        data-annotation-id={a.id}
                        title={a.note || a.quote}
                        className={`pdf-mark ann-${a.kind}-${a.color}${focusedId === a.id ? ' ann-focused' : ''}`}
                        style={{
                          left: `${rect.x * 100}%`,
                          top: `${rect.y * 100}%`,
                          width: `${rect.width * 100}%`,
                          height: `${rect.height * 100}%`,
                        }}
                      />
                    )))}
                </>
              );
            })()}
          </div>
          {toolMode === 'snip' && onRegionSnip ? (
            <div
              className="pdf-snip-layer"
              onPointerDown={(event) => {
                event.stopPropagation();
                const bounds = paper.current?.getBoundingClientRect();
                if (!bounds) return;
                event.currentTarget.setPointerCapture(event.pointerId);
                const x = Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width));
                const y = Math.min(1, Math.max(0, (event.clientY - bounds.top) / bounds.height));
                setSnipBox({ startX: x, startY: y, curX: x, curY: y });
              }}
              onPointerMove={(event) => {
                if (!snipBox) return;
                const bounds = paper.current?.getBoundingClientRect();
                if (!bounds) return;
                const x = Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width));
                const y = Math.min(1, Math.max(0, (event.clientY - bounds.top) / bounds.height));
                setSnipBox((cur) => (cur ? { ...cur, curX: x, curY: y } : null));
              }}
              onPointerUp={(event) => {
                event.stopPropagation();
                if (!snipBox) return;
                const x = Math.min(snipBox.startX, snipBox.curX);
                const y = Math.min(snipBox.startY, snipBox.curY);
                const w = Math.abs(snipBox.curX - snipBox.startX);
                const h = Math.abs(snipBox.curY - snipBox.startY);
                setSnipBox(null);
                if (w < 0.015 || h < 0.015 || !canvas.current) return;
                const src = canvas.current;
                const sx = Math.max(0, Math.floor(x * src.width));
                const sy = Math.max(0, Math.floor(y * src.height));
                const sw = Math.max(8, Math.min(src.width - sx, Math.ceil(w * src.width)));
                const sh = Math.max(8, Math.min(src.height - sy, Math.ceil(h * src.height)));
                const crop = window.document.createElement('canvas');
                crop.width = sw;
                crop.height = sh;
                const ctx = crop.getContext('2d');
                if (!ctx) return;
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, sw, sh);
                ctx.drawImage(src, sx, sy, sw, sh, 0, 0, sw, sh);
                onRegionSnip({ page, imageBase64: crop.toDataURL('image/png') });
              }}
            >
              {snipBox ? (
                <div
                  className="pdf-snip-rect"
                  style={{
                    left: `${Math.min(snipBox.startX, snipBox.curX) * 100}%`,
                    top: `${Math.min(snipBox.startY, snipBox.curY) * 100}%`,
                    width: `${Math.abs(snipBox.curX - snipBox.startX) * 100}%`,
                    height: `${Math.abs(snipBox.curY - snipBox.startY) * 100}%`,
                  }}
                />
              ) : null}
            </div>
          ) : null}
          {toolMode === 'ink' && onInkCommit ? (
            <>
              <svg
                className={`pdf-ink-layer ann-ink-${inkColor}`}
                viewBox="0 0 1 1"
                preserveAspectRatio="none"
                onPointerDown={(event) => {
                  event.stopPropagation();
                  const bounds = paper.current?.getBoundingClientRect();
                  if (!bounds) return;
                  event.currentTarget.setPointerCapture(event.pointerId);
                  const x = Number(Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width)).toFixed(4));
                  const y = Number(Math.min(1, Math.max(0, (event.clientY - bounds.top) / bounds.height)).toFixed(4));
                  setActiveStroke({ width: 0.0032, points: [{ x, y }, { x, y }] });
                }}
                onPointerMove={(event) => {
                  if (!activeStroke) return;
                  const bounds = paper.current?.getBoundingClientRect();
                  if (!bounds) return;
                  const x = Number(Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width)).toFixed(4));
                  const y = Number(Math.min(1, Math.max(0, (event.clientY - bounds.top) / bounds.height)).toFixed(4));
                  setActiveStroke((cur) => {
                    if (!cur) return null;
                    const last = cur.points[cur.points.length - 1];
                    if (last && Math.hypot(x - last.x, y - last.y) < 0.0025) return cur;
                    if (cur.points.length >= 480) return cur;
                    return { ...cur, points: [...cur.points, { x, y }] };
                  });
                }}
                onPointerUp={(event) => {
                  event.stopPropagation();
                  if (!activeStroke) return;
                  const finalized = activeStroke;
                  setActiveStroke(null);
                  if (finalized.points.length >= 2) {
                    setInkDraft((cur) => [...cur.slice(-79), finalized]);
                  }
                }}
              >
                {inkDraft.map((stroke, idx) => (
                  <polyline
                    key={idx}
                    fill="none"
                    strokeWidth={stroke.width ?? 0.0032}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    points={stroke.points.map((pt) => `${pt.x},${pt.y}`).join(' ')}
                  />
                ))}
                {activeStroke ? (
                  <polyline
                    fill="none"
                    strokeWidth={activeStroke.width ?? 0.0032}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    points={activeStroke.points.map((pt) => `${pt.x},${pt.y}`).join(' ')}
                  />
                ) : null}
              </svg>
              {inkDraft.length ? (
                <div className="pdf-ink-actions" onMouseUp={(event) => event.stopPropagation()}>
                  <span>第 {page} 页 · {inkDraft.length} 笔</span>
                  <button type="button" disabled={savingInk} onClick={() => setInkDraft((cur) => cur.slice(0, -1))}>
                    撤销
                  </button>
                  <button type="button" disabled={savingInk} onClick={() => setInkDraft([])}>
                    清空
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={savingInk}
                    onClick={() => {
                      setSavingInk(true);
                      void Promise.resolve(onInkCommit({ page, strokes: inkDraft }))
                        .then(() => setInkDraft([]))
                        .finally(() => setSavingInk(false));
                    }}
                  >
                    {savingInk ? '保存中…' : '保存手写'}
                  </button>
                </div>
              ) : null}
            </>
          ) : null}
          {onMarginNoteEdit && onMarginNoteGeometry && annotations
            .filter((item) => item.page === page && item.kind === 'margin' && item.locator?.kind === 'pdf' && item.locator.rects?.length)
            .map((item) => (
              <MarginNote
                key={item.id}
                item={item}
                focused={focusedId === item.id}
                fontSize={width * activeZoom * 0.022}
                pageAspect={paper.current?.clientHeight ? paper.current.clientWidth / paper.current.clientHeight : undefined}
                onEdit={onMarginNoteEdit}
                onGeometry={onMarginNoteGeometry}
              />
            ))}
        </div>
      </div>
    </div>
  );
}
