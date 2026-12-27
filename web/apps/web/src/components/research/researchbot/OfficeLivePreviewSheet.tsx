import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ExternalLink,
  RefreshCw,
  X,
} from 'lucide-react';
import { request } from '../../../api/client';
import type {
  DocxBlock,
  DocxPreview,
  DocxRun,
  OfficeLiveSession,
  OfficePreviewPayload,
  PptxElement,
  PptxPreview,
  PptxSlide,
  XlsxPreview,
  XlsxSheetPreview,
} from './useResearchBotStore';
import './office-live-preview.css';

export interface OfficeLivePreviewSheetProps {
  sessions: OfficeLiveSession[];
  activeFilePath: string | null;
  width: number;
  onResizeWidth: (next: number) => void;
  onSelectFile: (filePath: string) => void;
  onRefresh: (filePath: string) => Promise<OfficePreviewPayload | null>;
  onClose: () => void;
}

const SAFE_DATA_IMAGE_RE =
  /^data:image\/(png|jpe?g|gif|webp|bmp|avif|tiff|x-icon|vnd\.microsoft\.icon|svg\+xml)(;charset=[^;,]+)?(;base64)?,/i;

function isSafeImageDataUrl(url?: string): url is string {
  return typeof url === 'string' && SAFE_DATA_IMAGE_RE.test(url.trim());
}

const HEX_COLOR_RE = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const BARE_HEX_RE = /^[0-9a-f]{6}$/i;
const FUNC_COLOR_RE = /^(rgb|rgba|hsl|hsla)\(\s*[\d.,%\s/]+\s*\)$/i;
const NAMED_COLOR_RE = /^[a-z]{3,20}$/i;

function sanitizeCssColor(raw?: string): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim();
  if (!s || s === 'auto' || s === 'none' || s === 'transparent') return undefined;
  if (HEX_COLOR_RE.test(s)) return s;
  if (BARE_HEX_RE.test(s)) return `#${s}`;
  if (FUNC_COLOR_RE.test(s)) return s;
  if (NAMED_COLOR_RE.test(s)) return s;
  return undefined;
}

function normalizeAlign(raw?: string): CSSProperties['textAlign'] | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'center' || v === 'ctr') return 'center';
  if (v === 'right' || v === 'r' || v === 'end') return 'right';
  if (v === 'justify' || v === 'both' || v === 'just') return 'justify';
  if (v === 'left' || v === 'l' || v === 'start') return 'left';
  return undefined;
}

function formatClock(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function extBadgeLabel(ext: 'docx' | 'pptx' | 'xlsx'): string {
  if (ext === 'pptx') return 'PPT';
  if (ext === 'xlsx') return 'EXCEL';
  return 'WORD';
}

function colIndexToLetter(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/* ============================================================================
 * Diff Helpers
 * ============================================================================ */

function docxBlockSignature(b: DocxBlock): string {
  const runsPart = b.runs
    ? b.runs
        .map(
          (r) =>
            `${r.text}|${r.bold ? 1 : 0}${r.italic ? 1 : 0}${r.underline ? 1 : 0}${r.strike ? 1 : 0}${r.ins ? 1 : 0}${r.del ? 1 : 0}|${r.color ?? ''}`,
        )
        .join('\u001f')
    : '';
  const rowsPart = b.rows ? b.rows.map((row) => row.join('\u001e')).join('\u001d') : '';
  const imgPart = b.imageDataUrl
    ? `${b.imageDataUrl.length}:${b.imageDataUrl.slice(0, 40)}:${b.imageDataUrl.slice(-24)}`
    : '';
  return `${b.kind}|${b.level ?? ''}|${b.align ?? ''}|${b.listKind ?? ''}|${b.text}|${runsPart}|${rowsPart}|${imgPart}`;
}

function computeDocxChangedIndices(
  curr: DocxPreview,
  prev?: DocxPreview | null,
): Set<number> {
  const changed = new Set<number>();
  if (!prev || prev.blocks.length === 0) return changed;

  const currSigs = curr.blocks.map(docxBlockSignature);
  const prevSigs = prev.blocks.map(docxBlockSignature);
  const n = currSigs.length;
  const m = prevSigs.length;

  // LCS matching prevents highlighting every trailing block when 1 block is inserted
  if (n * m <= 160_000) {
    const dp = new Int32Array((n + 1) * (m + 1));
    const stride = m + 1;
    for (let i = n - 1; i >= 0; i--) {
      const si = currSigs[i];
      const rowOffset = i * stride;
      const nextRowOffset = (i + 1) * stride;
      for (let j = m - 1; j >= 0; j--) {
        if (si === prevSigs[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
        } else {
          const down = dp[nextRowOffset + j]!;
          const right = dp[rowOffset + j + 1]!;
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }
    const matchedCurr = new Set<number>();
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (currSigs[i] === prevSigs[j]) {
        matchedCurr.add(i);
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
        i++;
      } else {
        j++;
      }
    }
    for (let idx = 0; idx < n; idx++) {
      if (!matchedCurr.has(idx)) changed.add(idx);
    }
    return changed;
  }

  // Fallback for very large documents: match by block id
  const prevById = new Map<string, string>();
  for (let idx = 0; idx < prev.blocks.length; idx++) {
    prevById.set(prev.blocks[idx]!.id, prevSigs[idx]!);
  }
  for (let idx = 0; idx < curr.blocks.length; idx++) {
    const prevSig = prevById.get(curr.blocks[idx]!.id);
    if (prevSig === undefined || prevSig !== currSigs[idx]) {
      changed.add(idx);
    }
  }
  return changed;
}

function pptxElementSignature(el: PptxElement): string {
  const paras = el.paragraphs
    ? el.paragraphs
        .map(
          (p) =>
            `${p.align ?? ''}|${p.bullet ? 1 : 0}|${p.runs
              .map(
                (r) =>
                  `${r.text}:${r.fontSizePt ?? ''}:${r.bold ? 1 : 0}${r.italic ? 1 : 0}:${r.color ?? ''}`,
              )
              .join('\u001f')}`,
        )
        .join('\u001e')
    : '';
  const rows = el.tableRows
    ? el.tableRows.map((r) => r.join('\u001f')).join('\u001e')
    : '';
  const img = el.imageDataUrl
    ? `${el.imageDataUrl.length}:${el.imageDataUrl.slice(0, 32)}:${el.imageDataUrl.slice(-16)}`
    : '';
  return `${el.kind}|${el.xPct.toFixed(2)},${el.yPct.toFixed(2)},${el.wPct.toFixed(2)},${el.hPct.toFixed(2)}|${el.fillColor ?? ''}|${el.borderColor ?? ''}|${paras}|${rows}|${img}`;
}

interface PptxDiffResult {
  changedSlides: Set<number>;
  changedElementsBySlide: Map<number, Set<string>>;
}

function computePptxDiff(
  curr: PptxPreview,
  prev?: PptxPreview | null,
): PptxDiffResult {
  const changedSlides = new Set<number>();
  const changedElementsBySlide = new Map<number, Set<string>>();
  if (!prev || prev.slides.length === 0) {
    return { changedSlides, changedElementsBySlide };
  }

  const prevByIndex = new Map<number, PptxSlide>();
  for (const s of prev.slides) {
    prevByIndex.set(s.index, s);
  }

  for (const slide of curr.slides) {
    const prevSlide = prevByIndex.get(slide.index);
    const changedEls = new Set<string>();

    if (!prevSlide) {
      changedSlides.add(slide.index);
      for (const el of slide.elements) changedEls.add(el.id);
      changedElementsBySlide.set(slide.index, changedEls);
      continue;
    }

    const prevElMap = new Map<string, string>();
    for (const el of prevSlide.elements) {
      prevElMap.set(el.id, pptxElementSignature(el));
    }

    let slideDirty = (prevSlide.bgColor ?? '') !== (slide.bgColor ?? '');
    if (prevSlide.elements.length !== slide.elements.length) {
      slideDirty = true;
    }

    for (const el of slide.elements) {
      const sig = pptxElementSignature(el);
      const prevSig = prevElMap.get(el.id);
      if (prevSig === undefined || prevSig !== sig) {
        changedEls.add(el.id);
        slideDirty = true;
      }
    }

    if (slideDirty) {
      changedSlides.add(slide.index);
    }
    if (changedEls.size > 0) {
      changedElementsBySlide.set(slide.index, changedEls);
    }
  }

  return { changedSlides, changedElementsBySlide };
}

interface XlsxDiffResult {
  changedSheets: Set<string>;
  changedCellsBySheet: Map<string, Set<string>>;
}

function computeXlsxDiff(
  curr: XlsxPreview,
  prev?: XlsxPreview | null,
): XlsxDiffResult {
  const changedSheets = new Set<string>();
  const changedCellsBySheet = new Map<string, Set<string>>();
  if (!prev || prev.sheets.length === 0) {
    return { changedSheets, changedCellsBySheet };
  }

  const prevByName = new Map<string, XlsxSheetPreview>();
  for (const s of prev.sheets) {
    prevByName.set(s.name, s);
  }

  for (const sheet of curr.sheets) {
    const prevSheet = prevByName.get(sheet.name);
    const cells = new Set<string>();

    if (!prevSheet) {
      changedSheets.add(sheet.name);
      sheet.headers.forEach((h, c) => {
        if (h !== '') cells.add(`h:${c}`);
      });
      sheet.rows.forEach((row, r) => {
        row.forEach((val, c) => {
          if (val !== '') cells.add(`r:${r}:${c}`);
        });
      });
      changedCellsBySheet.set(sheet.name, cells);
      continue;
    }

    const maxHeaderCols = Math.max(sheet.headers.length, prevSheet.headers.length);
    for (let c = 0; c < maxHeaderCols; c++) {
      if ((sheet.headers[c] ?? '') !== (prevSheet.headers[c] ?? '')) {
        cells.add(`h:${c}`);
      }
    }

    for (let r = 0; r < sheet.rows.length; r++) {
      const row = sheet.rows[r] ?? [];
      const prevRow = prevSheet.rows[r] ?? [];
      const cols = Math.max(row.length, prevRow.length);
      for (let c = 0; c < cols; c++) {
        if ((row[c] ?? '') !== (prevRow[c] ?? '')) {
          cells.add(`r:${r}:${c}`);
        }
      }
    }

    if (cells.size > 0 || sheet.rows.length !== prevSheet.rows.length) {
      changedSheets.add(sheet.name);
      changedCellsBySheet.set(sheet.name, cells);
    }
  }

  return { changedSheets, changedCellsBySheet };
}

/* ============================================================================
 * 1. Word (.docx) Renderer
 * ============================================================================ */

function renderDocxRuns(runs: DocxRun[] | undefined, fallbackText: string) {
  if (!runs || runs.length === 0) {
    return fallbackText || '\u00a0';
  }
  return runs.map((run, idx) => {
    const style: CSSProperties = {};
    if (run.bold) style.fontWeight = 700;
    if (run.italic) style.fontStyle = 'italic';
    if (run.underline && run.strike) {
      style.textDecoration = 'underline line-through';
    } else if (run.underline) {
      style.textDecoration = 'underline';
    } else if (run.strike) {
      style.textDecoration = 'line-through';
    }
    const color = sanitizeCssColor(run.color);
    if (color) style.color = color;

    if (run.ins) {
      return (
        <ins key={idx} className="olp-docx-ins" style={style}>
          {run.text}
        </ins>
      );
    }
    if (run.del) {
      return (
        <del key={idx} className="olp-docx-del" style={style}>
          {run.text}
        </del>
      );
    }
    return (
      <span key={idx} style={style}>
        {run.text}
      </span>
    );
  });
}

function DocxLiveView({
  docx,
  prevDocx,
  revision,
}: {
  docx: DocxPreview;
  prevDocx?: DocxPreview | null;
  revision: number;
}) {
  const firstChangedRef = useRef<HTMLDivElement | null>(null);

  const changedIndices = useMemo(
    () => computeDocxChangedIndices(docx, prevDocx),
    [docx, prevDocx],
  );

  const firstChangedIdx = useMemo(() => {
    let min = -1;
    for (const idx of changedIndices) {
      if (min === -1 || idx < min) min = idx;
    }
    return min;
  }, [changedIndices]);

  useEffect(() => {
    if (firstChangedIdx >= 0 && firstChangedRef.current) {
      firstChangedRef.current.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      });
    }
  }, [revision, firstChangedIdx]);

  // Compute running numbers for consecutive ordered list blocks
  const listNumbers = useMemo(() => {
    const nums: number[] = [];
    let counter = 0;
    for (const b of docx.blocks) {
      const lk = (b.listKind ?? '').toLowerCase();
      if (b.kind === 'paragraph' && (lk === 'ordered' || lk === 'number' || lk === 'decimal')) {
        counter += 1;
        nums.push(counter);
      } else {
        counter = 0;
        nums.push(0);
      }
    }
    return nums;
  }, [docx.blocks]);

  return (
    <div className="olp-docx-desk">
      <article className="olp-docx-paper">
        {docx.blocks.length === 0 ? (
          <div className="olp-placeholder">文档为空</div>
        ) : (
          docx.blocks.map((block, idx) => {
            const isChanged = changedIndices.has(idx);
            const isFirstChanged = idx === firstChangedIdx;
            const align = normalizeAlign(block.align);
            const lk = (block.listKind ?? '').toLowerCase();
            const isOrdered = lk === 'ordered' || lk === 'number' || lk === 'decimal';
            const isBullet = Boolean(lk) && !isOrdered;

            let inner = null;
            if (block.kind === 'heading') {
              const lvl = Math.max(1, Math.min(6, Math.round(block.level ?? 1)));
              const cls = `olp-docx-h${lvl}`;
              const content = renderDocxRuns(block.runs, block.text);
              const style = align ? { textAlign: align } : undefined;
              if (lvl === 1) inner = <h1 className={cls} style={style}>{content}</h1>;
              else if (lvl === 2) inner = <h2 className={cls} style={style}>{content}</h2>;
              else if (lvl === 3) inner = <h3 className={cls} style={style}>{content}</h3>;
              else if (lvl === 4) inner = <h4 className={cls} style={style}>{content}</h4>;
              else if (lvl === 5) inner = <h5 className={cls} style={style}>{content}</h5>;
              else inner = <h6 className={cls} style={style}>{content}</h6>;
            } else if (block.kind === 'table') {
              const rows = block.rows ?? [];
              inner = (
                <div className="olp-docx-table-wrap">
                  <table className="olp-docx-table">
                    <tbody>
                      {rows.map((row, rIdx) => (
                        <tr key={rIdx}>
                          {row.map((cell, cIdx) => (
                            <td key={cIdx}>{cell}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            } else if (block.kind === 'image') {
              inner = isSafeImageDataUrl(block.imageDataUrl) ? (
                <img
                  className="olp-docx-img"
                  src={block.imageDataUrl}
                  alt={block.text || ''}
                />
              ) : null;
            } else if (isOrdered || isBullet) {
              inner = (
                <div className="olp-docx-list-row" style={align ? { textAlign: align } : undefined}>
                  <span className="olp-docx-list-marker">
                    {isOrdered ? `${listNumbers[idx]}.` : '•'}
                  </span>
                  <p className="olp-docx-p" style={{ flex: 1 }}>
                    {renderDocxRuns(block.runs, block.text)}
                  </p>
                </div>
              );
            } else {
              inner = (
                <p className="olp-docx-p" style={align ? { textAlign: align } : undefined}>
                  {renderDocxRuns(block.runs, block.text)}
                </p>
              );
            }

            if (!inner) return null;

            return (
              <div
                key={`${block.id}-${idx}-${isChanged ? revision : 's'}`}
                ref={isFirstChanged ? firstChangedRef : undefined}
                className={`olp-docx-block${isChanged ? ' is-changed' : ''}`}
              >
                {inner}
              </div>
            );
          })
        )}

        {docx.truncated && (
          <div className="olp-truncated-chip">
            已显示 {docx.blocks.length} / {docx.blockCount} 块
          </div>
        )}
      </article>
    </div>
  );
}

/* ============================================================================
 * 2. PowerPoint (.pptx) Renderer
 * ============================================================================ */

function renderSlideElements(
  slide: PptxSlide,
  scale: number,
  changedElIds?: Set<string>,
  revision?: number,
) {
  return slide.elements.map((el) => {
    const isChanged = Boolean(changedElIds?.has(el.id));
    const fill = sanitizeCssColor(el.fillColor);
    const border = sanitizeCssColor(el.borderColor);
    const style: CSSProperties = {
      left: `${el.xPct}%`,
      top: `${el.yPct}%`,
      width: `${el.wPct}%`,
      height: `${el.hPct}%`,
      backgroundColor: fill,
      border: border ? `1px solid ${border}` : undefined,
    };

    const tableFontPx = Math.max(6, Math.round(11 * (96 / 72) * scale * 10) / 10);

    return (
      <div
        key={`${el.id}-${isChanged ? (revision ?? 0) : 's'}`}
        className={`olp-pptx-el${isChanged ? ' is-changed' : ''}`}
        style={style}
      >
        {el.kind === 'image' && isSafeImageDataUrl(el.imageDataUrl) ? (
          <img className="olp-pptx-img" src={el.imageDataUrl} alt="" />
        ) : el.kind === 'table' && el.tableRows && el.tableRows.length > 0 ? (
          <table className="olp-pptx-table" style={{ fontSize: `${tableFontPx}px` }}>
            <tbody>
              {el.tableRows.map((row, rIdx) => (
                <tr key={rIdx}>
                  {row.map((cell, cIdx) => (
                    <td key={cIdx}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        ) : el.paragraphs && el.paragraphs.length > 0 ? (
          el.paragraphs.map((p, pIdx) => {
            const pAlign = normalizeAlign(p.align);
            return (
              <p
                key={pIdx}
                className="olp-pptx-p"
                style={pAlign ? { textAlign: pAlign } : undefined}
              >
                {p.bullet ? <span className="olp-pptx-bullet">•</span> : null}
                {p.runs.map((run, rIdx) => {
                  const pt = run.fontSizePt && run.fontSizePt > 0 ? run.fontSizePt : 16;
                  const px = Math.max(6, Math.round(pt * (96 / 72) * scale * 10) / 10);
                  const color = sanitizeCssColor(run.color);
                  return (
                    <span
                      key={rIdx}
                      style={{
                        fontSize: `${px}px`,
                        fontWeight: run.bold ? 700 : undefined,
                        fontStyle: run.italic ? 'italic' : undefined,
                        color,
                      }}
                    >
                      {run.text}
                    </span>
                  );
                })}
              </p>
            );
          })
        ) : null}
      </div>
    );
  });
}

function PptxLiveView({
  pptx,
  prevPptx,
  revision,
}: {
  pptx: PptxPreview;
  prevPptx?: PptxPreview | null;
  revision: number;
}) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageBox, setStageBox] = useState<{ w: number; h: number }>({ w: 480, h: 300 });
  const [selectedSlideIndex, setSelectedSlideIndex] = useState<number>(
    () => pptx.slides[0]?.index ?? 0,
  );

  const diff = useMemo(() => computePptxDiff(pptx, prevPptx), [pptx, prevPptx]);

  // Measure stage with ResizeObserver for accurate proportional slide & font scaling
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageBox({ w: rect.width, h: rect.height });
      }
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Auto-switch to the first modified slide on each revision
  const lastRevRef = useRef<number>(revision);
  useEffect(() => {
    if (pptx.slides.length === 0) return;
    const validCurrent = pptx.slides.some((s) => s.index === selectedSlideIndex);
    if (revision !== lastRevRef.current) {
      lastRevRef.current = revision;
      if (diff.changedSlides.size > 0) {
        const firstChanged = pptx.slides.find((s) => diff.changedSlides.has(s.index));
        if (firstChanged) {
          setSelectedSlideIndex(firstChanged.index);
          return;
        }
      }
    }
    if (!validCurrent) {
      setSelectedSlideIndex(pptx.slides[0]!.index);
    }
  }, [revision, pptx.slides, diff.changedSlides, selectedSlideIndex]);

  const widthIn = pptx.widthIn > 0 ? pptx.widthIn : 13.333;
  const heightIn = pptx.heightIn > 0 ? pptx.heightIn : 7.5;
  const aspect = widthIn / heightIn;

  const availW = Math.max(120, stageBox.w - 32);
  const availH = Math.max(80, stageBox.h - 32);
  let canvasW = availW;
  let canvasH = canvasW / aspect;
  if (canvasH > availH) {
    canvasH = availH;
    canvasW = canvasH * aspect;
  }
  const scale = canvasW / (widthIn * 96);

  const currentPos = Math.max(
    0,
    pptx.slides.findIndex((s) => s.index === selectedSlideIndex),
  );
  const activeSlide = pptx.slides[currentPos] ?? pptx.slides[0] ?? null;
  const activeChangedEls = activeSlide
    ? diff.changedElementsBySlide.get(activeSlide.index)
    : undefined;

  // Mini thumbnail geometry (96px wide)
  const thumbW = 96;
  const thumbH = Math.round(thumbW / aspect);
  const thumbBaseW = 480;
  const thumbBaseH = Math.round(thumbBaseW / aspect);
  const thumbScaleFactor = thumbW / thumbBaseW;
  const thumbFontScale = thumbBaseW / (widthIn * 96);

  return (
    <div className="olp-pptx-wrap">
      <div className="olp-pptx-toolbar">
        <div className="olp-pptx-nav">
          <button
            type="button"
            className="olp-icon-btn"
            disabled={currentPos <= 0}
            onClick={() => {
              const prev = pptx.slides[currentPos - 1];
              if (prev) setSelectedSlideIndex(prev.index);
            }}
            aria-label="上一页"
          >
            <ChevronLeft size={15} />
          </button>
          <span className="olp-pptx-counter">
            {pptx.slides.length > 0 ? `${currentPos + 1} / ${pptx.slides.length}` : '0 / 0'}
          </span>
          <button
            type="button"
            className="olp-icon-btn"
            disabled={currentPos >= pptx.slides.length - 1}
            onClick={() => {
              const next = pptx.slides[currentPos + 1];
              if (next) setSelectedSlideIndex(next.index);
            }}
            aria-label="下一页"
          >
            <ChevronRight size={15} />
          </button>
        </div>

        {diff.changedSlides.size > 0 && (
          <span className="olp-pptx-diff-tag">
            <span className="olp-change-dot" />
            {diff.changedSlides.size} 页已更新
          </span>
        )}
      </div>

      <div className="olp-pptx-stage" ref={stageRef}>
        {activeSlide ? (
          <div
            className="olp-pptx-canvas"
            style={{
              width: `${Math.round(canvasW)}px`,
              height: `${Math.round(canvasH)}px`,
              background: sanitizeCssColor(activeSlide.bgColor) || '#ffffff',
            }}
          >
            {renderSlideElements(activeSlide, scale, activeChangedEls, revision)}
          </div>
        ) : (
          <div className="olp-placeholder">演示文稿为空</div>
        )}
      </div>

      {pptx.slides.length > 0 && (
        <div className="olp-pptx-filmstrip" role="tablist" aria-label="幻灯片缩略图">
          {pptx.slides.map((slide, idx) => {
            const isActive = activeSlide?.index === slide.index;
            const isChanged = diff.changedSlides.has(slide.index);
            return (
              <button
                key={slide.index}
                type="button"
                role="tab"
                aria-selected={isActive}
                className={`olp-pptx-thumb-btn${isActive ? ' is-active' : ''}`}
                onClick={() => setSelectedSlideIndex(slide.index)}
                title={slide.plainText ? slide.plainText.slice(0, 120) : `第 ${idx + 1} 页`}
              >
                <div
                  className="olp-pptx-thumb-frame"
                  style={{ width: `${thumbW}px`, height: `${thumbH}px` }}
                >
                  <div
                    className="olp-pptx-thumb-mini"
                    style={{
                      width: `${thumbBaseW}px`,
                      height: `${thumbBaseH}px`,
                      background: sanitizeCssColor(slide.bgColor) || '#ffffff',
                      transform: `scale(${thumbScaleFactor})`,
                    }}
                  >
                    {renderSlideElements(slide, thumbFontScale)}
                  </div>
                </div>
                <span className="olp-pptx-thumb-meta">
                  <span>{idx + 1}</span>
                  {isChanged ? <span className="olp-change-dot" /> : null}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ============================================================================
 * 3. Excel (.xlsx) Renderer
 * ============================================================================ */

function XlsxLiveView({
  xlsx,
  prevXlsx,
  revision,
}: {
  xlsx: XlsxPreview;
  prevXlsx?: XlsxPreview | null;
  revision: number;
}) {
  const [activeSheetName, setActiveSheetName] = useState<string>(
    () => xlsx.sheets[0]?.name ?? '',
  );
  const firstChangedCellRef = useRef<HTMLTableCellElement | null>(null);

  const diff = useMemo(() => computeXlsxDiff(xlsx, prevXlsx), [xlsx, prevXlsx]);

  // Auto-switch to the first modified sheet when a new revision lands
  const lastRevRef = useRef<number>(revision);
  useEffect(() => {
    if (xlsx.sheets.length === 0) return;
    const exists = xlsx.sheets.some((s) => s.name === activeSheetName);
    if (revision !== lastRevRef.current) {
      lastRevRef.current = revision;
      if (diff.changedSheets.size > 0 && !diff.changedSheets.has(activeSheetName)) {
        const firstChanged = xlsx.sheets.find((s) => diff.changedSheets.has(s.name));
        if (firstChanged) {
          setActiveSheetName(firstChanged.name);
          return;
        }
      }
    }
    if (!exists) {
      setActiveSheetName(xlsx.sheets[0]!.name);
    }
  }, [revision, xlsx.sheets, diff.changedSheets, activeSheetName]);

  const activeSheet =
    xlsx.sheets.find((s) => s.name === activeSheetName) ?? xlsx.sheets[0] ?? null;

  const changedCells = activeSheet
    ? diff.changedCellsBySheet.get(activeSheet.name)
    : undefined;

  const colCount = useMemo(() => {
    if (!activeSheet) return 0;
    let max = activeSheet.headers.length;
    for (const row of activeSheet.rows) {
      if (row.length > max) max = row.length;
    }
    return Math.max(1, max);
  }, [activeSheet]);

  const hasHeaders = Boolean(activeSheet && activeSheet.headers.length > 0);
  const firstChangedKey = useMemo(() => {
    if (!changedCells || changedCells.size === 0) return null;
    for (const k of changedCells) return k;
    return null;
  }, [changedCells]);

  useEffect(() => {
    if (firstChangedKey && firstChangedCellRef.current) {
      firstChangedCellRef.current.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest',
        inline: 'nearest',
      });
    }
  }, [revision, firstChangedKey, activeSheetName]);

  if (!activeSheet) {
    return <div className="olp-placeholder">工作簿为空</div>;
  }

  return (
    <div className="olp-xlsx-wrap">
      <div className="olp-xlsx-bar">
        <div className="olp-xlsx-tabs" role="tablist" aria-label="工作表切换">
          {xlsx.sheets.map((s) => {
            const isActive = s.name === activeSheet.name;
            const isChanged = diff.changedSheets.has(s.name);
            return (
              <button
                key={s.name}
                type="button"
                role="tab"
                aria-selected={isActive}
                className={`olp-xlsx-tab${isActive ? ' is-active' : ''}`}
                onClick={() => setActiveSheetName(s.name)}
              >
                <span>{s.name}</span>
                {isChanged ? <span className="olp-change-dot" /> : null}
              </button>
            );
          })}
        </div>

        <span className="olp-xlsx-meta">
          {activeSheet.truncated
            ? `${activeSheet.rows.length + (hasHeaders ? 1 : 0)}/${activeSheet.totalRows ?? '?'} 行 · ${colCount}/${activeSheet.totalCols ?? '?'} 列`
            : `${activeSheet.rows.length + (hasHeaders ? 1 : 0)} 行 · ${colCount} 列`}
        </span>
      </div>

      <div className="olp-xlsx-grid-wrap">
        <table className="olp-xlsx-table">
          <thead>
            <tr>
              <th className="olp-xlsx-row-num olp-xlsx-corner" aria-label="行号" />
              {Array.from({ length: colCount }, (_, c) => (
                <th key={c}>{colIndexToLetter(c)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {hasHeaders && (
              <tr className="is-header-row">
                <td className="olp-xlsx-row-num">1</td>
                {Array.from({ length: colCount }, (_, c) => {
                  const key = `h:${c}`;
                  const isChanged = Boolean(changedCells?.has(key));
                  const val = activeSheet.headers[c] ?? '';
                  return (
                    <td
                      key={`${c}-${isChanged ? revision : 's'}`}
                      ref={key === firstChangedKey ? firstChangedCellRef : undefined}
                      className={isChanged ? 'is-changed' : undefined}
                      title={val || undefined}
                    >
                      {val}
                    </td>
                  );
                })}
              </tr>
            )}
            {activeSheet.rows.map((row, rIdx) => {
              const displayRowNum = hasHeaders ? rIdx + 2 : rIdx + 1;
              return (
                <tr key={rIdx}>
                  <td className="olp-xlsx-row-num">{displayRowNum}</td>
                  {Array.from({ length: colCount }, (_, c) => {
                    const key = `r:${rIdx}:${c}`;
                    const isChanged = Boolean(changedCells?.has(key));
                    const val = row[c] ?? '';
                    return (
                      <td
                        key={`${c}-${isChanged ? revision : 's'}`}
                        ref={key === firstChangedKey ? firstChangedCellRef : undefined}
                        className={isChanged ? 'is-changed' : undefined}
                        title={val || undefined}
                      >
                        {val}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ============================================================================
 * Main Side Preview Sheet
 * ============================================================================ */

export function OfficeLivePreviewSheet({
  sessions,
  activeFilePath,
  width,
  onResizeWidth,
  onSelectFile,
  onRefresh,
  onClose,
}: OfficeLivePreviewSheetProps) {
  const [resizing, setResizing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [openingExternal, setOpeningExternal] = useState(false);
  const [timelineExpanded, setTimelineExpanded] = useState(false);

  const session = useMemo(() => {
    if (activeFilePath) {
      const found = sessions.find((s) => s.filePath === activeFilePath);
      if (found) return found;
    }
    return sessions[0] ?? null;
  }, [sessions, activeFilePath]);

  const startResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    setResizing(true);

    const onMove = (ev: PointerEvent) => {
      const maxW = Math.min(860, Math.max(440, Math.round(window.innerWidth * 0.68)));
      const next = Math.max(380, Math.min(maxW, startW + (startX - ev.clientX)));
      onResizeWidth(next);
    };
    const onUp = () => {
      setResizing(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  if (!session) return null;

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await onRefresh(session.filePath);
    } finally {
      setRefreshing(false);
    }
  };

  const handleOpenExternal = async () => {
    if (openingExternal) return;
    setOpeningExternal(true);
    try {
      await request<{ ok?: boolean }>('/v1/office/live-preview/open', {
        method: 'POST',
        body: { filePath: session.filePath },
      });
    } catch {
      /* ignore transient open errors */
    } finally {
      setOpeningExternal(false);
    }
  };

  const latestStep =
    session.history.length > 0
      ? session.history[session.history.length - 1]
      : null;

  const preview = session.preview;
  const prevPreview = session.prevPreview;
  const previewKind = preview?.kind ?? session.ext;

  return (
    <aside
      className={`olp-sheet${resizing ? ' is-resizing' : ''}`}
      style={{ width: `${width}px` }}
      aria-label="实时文档预览"
    >
      <div
        className="olp-resize-handle"
        onPointerDown={startResize}
        title="拖拽调整宽度"
      />

      {/* Header */}
      <header className="olp-head">
        <div className="olp-head-main">
          <span className={`olp-ext-pill is-${session.ext}`}>
            {extBadgeLabel(session.ext)}
          </span>
          <span className="olp-filename" title={session.filePath}>
            {session.fileName}
          </span>
          {session.phase === 'editing' ? (
            <span className="olp-state-badge is-editing">
              <span className="olp-pulse-dot" />
              编辑中…
            </span>
          ) : session.phase === 'error' ? (
            <span className="olp-state-badge is-error" title={session.error}>
              错误
            </span>
          ) : (
            <span className="olp-state-badge is-updated">
              v{session.revision}
            </span>
          )}
        </div>

        <div className="olp-head-actions">
          <button
            type="button"
            className="olp-icon-btn"
            onClick={() => void handleRefresh()}
            disabled={refreshing}
            title="刷新预览"
            aria-label="刷新预览"
          >
            <RefreshCw size={15} className={refreshing ? 'olp-spin' : undefined} />
          </button>
          <button
            type="button"
            className="olp-icon-btn"
            onClick={() => void handleOpenExternal()}
            disabled={openingExternal}
            title="在系统应用中打开"
            aria-label="在系统应用中打开"
          >
            <ExternalLink size={15} />
          </button>
          <button
            type="button"
            className="olp-icon-btn"
            onClick={onClose}
            title="关闭预览"
            aria-label="关闭预览"
          >
            <X size={16} />
          </button>
        </div>
      </header>

      {/* Multi-file Switcher Tabs */}
      {sessions.length > 1 && (
        <div className="olp-file-tabs" role="tablist" aria-label="切换预览文档">
          {sessions.map((s) => {
            const active = s.filePath === session.filePath;
            return (
              <button
                key={s.filePath}
                type="button"
                role="tab"
                aria-selected={active}
                className={`olp-file-tab${active ? ' is-active' : ''}`}
                onClick={() => onSelectFile(s.filePath)}
                title={s.filePath}
              >
                <span
                  className={`olp-ext-dot is-${s.ext}${s.phase === 'editing' ? ' is-pulsing' : ''}`}
                />
                <span className="olp-file-tab-name">{s.fileName}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Inline error banner when a previous preview still exists */}
      {session.phase === 'error' && session.error && preview && (
        <div className="olp-error-banner" role="alert">
          <span className="olp-error-text" title={session.error}>
            {session.error}
          </span>
          <button
            type="button"
            className="olp-retry-btn"
            onClick={() => void handleRefresh()}
          >
            重试
          </button>
        </div>
      )}

      {/* Preview Body */}
      <div className="olp-body">
        {session.phase === 'editing' && <div className="olp-editing-bar" />}

        {preview && previewKind === 'docx' && preview.docx ? (
          <DocxLiveView
            docx={preview.docx}
            prevDocx={prevPreview?.docx}
            revision={session.revision}
          />
        ) : preview && previewKind === 'pptx' && preview.pptx ? (
          <PptxLiveView
            pptx={preview.pptx}
            prevPptx={prevPreview?.pptx}
            revision={session.revision}
          />
        ) : preview && previewKind === 'xlsx' && preview.xlsx ? (
          <XlsxLiveView
            xlsx={preview.xlsx}
            prevXlsx={prevPreview?.xlsx}
            revision={session.revision}
          />
        ) : session.phase === 'error' ? (
          <div className="olp-placeholder">
            <span>{session.error || '预览加载失败'}</span>
            <button
              type="button"
              className="olp-retry-btn"
              onClick={() => void handleRefresh()}
            >
              重新加载
            </button>
          </div>
        ) : (
          <div className="olp-placeholder">
            <div className="olp-skeleton-card">
              <div className="olp-skeleton-line w-60" />
              <div className="olp-skeleton-line w-95" />
              <div className="olp-skeleton-line w-80" />
              <div className="olp-skeleton-line w-45" />
            </div>
            <span>{session.phase === 'editing' ? '正在同步预览…' : '暂无预览内容'}</span>
          </div>
        )}
      </div>

      {/* Compact Bottom Edit-Timeline Bar */}
      {latestStep && (
        <div className="olp-timeline">
          <button
            type="button"
            className="olp-timeline-toggle"
            onClick={() => setTimelineExpanded((v) => !v)}
            aria-expanded={timelineExpanded}
          >
            <span className="olp-timeline-latest">
              <span className={`olp-step-dot is-${latestStep.phase}`} />
              <span className="olp-timeline-text">
                #{latestStep.revision} · {latestStep.toolName}
                {latestStep.opSummary ? ` · ${latestStep.opSummary}` : ''}
              </span>
            </span>
            <span className="olp-timeline-meta">
              <span>{session.history.length} 步</span>
              {timelineExpanded ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
            </span>
          </button>

          {timelineExpanded && (
            <div className="olp-timeline-list">
              {[...session.history].reverse().map((step, idx) => (
                <div key={`${step.revision}-${step.timestamp}-${idx}`} className="olp-timeline-row">
                  <span className={`olp-step-dot is-${step.phase}`} />
                  <span className="olp-timeline-rev">#{step.revision}</span>
                  <span className="olp-timeline-tool">{step.toolName}</span>
                  <span className="olp-timeline-summary" title={step.opSummary || ''}>
                    {step.opSummary || (step.phase === 'editing' ? '编辑中…' : step.phase === 'error' ? '错误' : '已更新')}
                  </span>
                  <span className="olp-timeline-time">{formatClock(step.timestamp)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
