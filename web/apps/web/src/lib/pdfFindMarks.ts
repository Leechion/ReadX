import type { PDFLayout } from '@cbct/shared';
import type { TextContent } from 'pdfjs-dist/types/src/display/api';
import { findMatchRanges, normalizeFindTextWithOffsets } from './findMatches';

export type PDFMarkRect = { x: number; y: number; width: number; height: number };

export function textFromPDF(content: TextContent): string {
  return content.items
    .map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : ''))
    .join('')
    .trim();
}

/**
 * 查找用的整本扫描文本：按「item 之间补一个空格」拼接，与页内文本层的拼接规则一致
 * （textFromPDF 会插入换行，偏移和文本层对不上，不能拿来做命中计数）。
 */
export function findItemsText(content: TextContent): string {
  return content.items
    .map((item) => ('str' in item ? item.str : ''))
    .filter((value) => value.trim())
    .join(' ');
}

/**
 * 清理上一次查找留下的 mark，把文本节点还原（相邻文本节点合并，避免反复查找后碎片化）。
 */
export function clearFindMarks(container: HTMLElement): void {
  for (const mark of Array.from(container.querySelectorAll('mark.pdf-find-hit'))) {
    const parent = mark.parentNode;
    if (!parent) continue;
    parent.replaceChild(window.document.createTextNode(mark.textContent ?? ''), mark);
    parent.normalize();
  }
}

/**
 * 在文本层里标注 query 的全部命中，返回当前命中（activeOccurrence）对应的元素。
 *
 * 文本层是 pdf.js 生成的绝对定位 span：文字是透明的，只有背景可见，
 * 所以这里只包 <mark> 改背景，不碰任何排版属性。
 */
export function applyFindMarks(
  container: HTMLElement,
  query: string,
  caseSensitive: boolean,
  activeOccurrence: number | null,
): HTMLElement | null {
  clearFindMarks(container);
  if (query.trim().length < 2) return null;

  const nodes: Text[] = [];
  const walker = window.document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.nodeValue ?? '';
    if (text.trim()) nodes.push(node as Text);
  }
  if (!nodes.length) return null;

  const joined = nodes.map((node) => node.nodeValue ?? '').join(' ');
  const normalized = normalizeFindTextWithOffsets(joined);
  const ranges = findMatchRanges(normalized.text, query, caseSensitive).map((range) => ({
    start: normalized.starts[range.start] ?? range.start,
    end: normalized.ends[range.end - 1] ?? range.end,
  }));
  if (!ranges.length) return null;

  let active: HTMLElement | null = null;
  let offset = 0;
  for (const node of nodes) {
    const text = node.nodeValue ?? '';
    const nodeStart = offset;
    offset += text.length + 1; // +1 是拼接时插入的分隔空格
    const local = ranges
      .map((range, index) => ({
        order: index + 1,
        start: Math.max(range.start - nodeStart, 0),
        end: Math.min(range.end - nodeStart, text.length),
      }))
      .filter((item) => item.end > item.start);
    if (!local.length) continue;

    const fragment = window.document.createDocumentFragment();
    let cursor = 0;
    for (const item of local) {
      if (item.start > cursor)
        fragment.appendChild(window.document.createTextNode(text.slice(cursor, item.start)));
      const mark = window.document.createElement('mark');
      mark.className = 'pdf-find-hit';
      mark.textContent = text.slice(item.start, item.end);
      if (activeOccurrence === item.order) {
        mark.classList.add('pdf-find-hit-active');
        active = mark;
      }
      fragment.appendChild(mark);
      cursor = item.end;
    }
    if (cursor < text.length)
      fragment.appendChild(window.document.createTextNode(text.slice(cursor)));
    node.parentNode?.replaceChild(fragment, node);
  }
  return active;
}

export function visualAt(layout: PDFLayout, x: number, y: number): number | null {
  const px = x * layout.width;
  const py = y * layout.height;
  let index: number | null = null;
  for (let i = 0; i < (layout.visuals?.length ?? 0); i++) {
    const block = layout.visuals![i]!;
    if (px < block.x || px > block.x + block.width || py < block.y || py > block.y + block.height) continue;
    const previous = index === null ? null : layout.visuals![index]!;
    if (!previous || block.width * block.height < previous.width * previous.height) index = i;
  }
  return index;
}

export function mergePDFMarkRects(rects: PDFMarkRect[]): PDFMarkRect[] {
  const rows: { top: number; bottom: number; rects: PDFMarkRect[] }[] = [];
  for (const rect of [...rects]
    .filter((item) => Number.isFinite(item.x + item.y + item.width + item.height) && item.width > 0 && item.height > 0)
    .sort((a, b) => a.y - b.y || a.x - b.x)) {
    const bottom = rect.y + rect.height;
    const center = rect.y + rect.height / 2;
    const row = rows.find((candidate) => {
      const overlap = Math.max(0, Math.min(bottom, candidate.bottom) - Math.max(rect.y, candidate.top));
      const minHeight = Math.min(rect.height, candidate.bottom - candidate.top);
      const rowCenter = (candidate.top + candidate.bottom) / 2;
      return overlap / minHeight >= 0.55 || Math.abs(center - rowCenter) <= minHeight * 0.32;
    });
    if (row) {
      row.top = Math.min(row.top, rect.y);
      row.bottom = Math.max(row.bottom, bottom);
      row.rects.push(rect);
    } else rows.push({ top: rect.y, bottom, rects: [rect] });
  }

  return rows.flatMap((row) => {
    const merged: PDFMarkRect[] = [];
    for (const rect of row.rects.sort((a, b) => a.x - b.x)) {
      const previous = merged[merged.length - 1];
      if (previous && rect.x <= previous.x + previous.width + 0.0025) {
        const right = Math.max(previous.x + previous.width, rect.x + rect.width);
        const top = Math.min(previous.y, rect.y);
        const bottom = Math.max(previous.y + previous.height, rect.y + rect.height);
        previous.x = Math.min(previous.x, rect.x);
        previous.width = right - previous.x;
        previous.y = top;
        previous.height = bottom - top;
      } else merged.push({ ...rect });
    }
    return merged;
  });
}

export function pdfSelectionRects(range: Range, bounds: DOMRect): PDFMarkRect[] {
  const rects = Array.from(range.getClientRects()).flatMap((rect) => {
    const left = Math.max(bounds.left, rect.left);
    const top = Math.max(bounds.top, rect.top);
    const right = Math.min(bounds.right, rect.right);
    const bottom = Math.min(bounds.bottom, rect.bottom);
    if (right - left <= 1 || bottom - top <= 1) return [];
    return [{
      x: (left - bounds.left) / bounds.width,
      y: (top - bounds.top) / bounds.height,
      width: (right - left) / bounds.width,
      height: (bottom - top) / bounds.height,
    }];
  });
  return mergePDFMarkRects(rects);
}
