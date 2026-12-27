/**
 * 幻灯片版面溢出 / 重叠 / 密度质检与一键自动修补引擎。
 * 参考 GenOffice (Apache-2.0) `@genoffice/pipelines/src/slides/layout-audit.ts`
 * 与 `page-patch.ts` 的质检思路，直接作用于 ReadX `PresentationScene` 几何节点。
 */
import {
  SLIDE_HEIGHT,
  SLIDE_WIDTH,
  wrapSlideText,
  type PresentationScene,
  type SlideNode,
  type TextNode,
} from './presentationDesign';

export type SlideAuditSeverity = 'error' | 'warn';
export type SlideAuditKind = 'overflow' | 'oob' | 'overlap' | 'density';

export interface SlideAuditIssue {
  slideIndex: number;
  slideTitle: string;
  kind: SlideAuditKind;
  severity: SlideAuditSeverity;
  message: string;
}

export interface DeckAuditReport {
  totalSlides: number;
  issues: SlideAuditIssue[];
  errorCount: number;
  warnCount: number;
  passed: boolean;
}

const MIN_READABLE_FONT_PT = 10.5;
const LINE_HEIGHT_RATIO = 1.18;
const SAFE_BOTTOM_IN = SLIDE_HEIGHT - 0.16;
const SAFE_RIGHT_IN = SLIDE_WIDTH - 0.12;
const WATERMARK_FONT_PT = 72;

function lineHeightIn(fontSize: number, storedLineHeight?: number): number {
  const minLineH = (fontSize / 72) * 1.12;
  const defaultLineH = (fontSize / 72) * LINE_HEIGHT_RATIO;
  if (typeof storedLineHeight === 'number' && Number.isFinite(storedLineHeight) && storedLineHeight > 0) {
    // TextNode.lineHeight is stored in inches (e.g. (fontSize / 72) * 1.18), not a multiplier.
    const maxSensible = (fontSize / 72) * 2.2;
    if (storedLineHeight <= maxSensible) {
      return Math.max(storedLineHeight, minLineH);
    }
  }
  return defaultLineH;
}

function estimateTextHeightIn(lines: string[], fontSize: number, storedLineHeight?: number): number {
  const lineH = lineHeightIn(fontSize, storedLineHeight);
  return Math.max(1, lines.length) * lineH;
}

function isDecorativeWatermark(node: SlideNode): node is TextNode {
  return (
    node.kind === 'text' &&
    node.fontSize >= WATERMARK_FONT_PT &&
    node.x >= -0.02 &&
    node.y >= -0.02 &&
    node.x + node.w <= SLIDE_WIDTH + 0.02 &&
    node.y + node.h <= SLIDE_HEIGHT + 0.02
  );
}

function isForegroundNode(node: SlideNode): node is Exclude<SlideNode, { kind: 'rect' } | { kind: 'line' }> {
  if (node.kind !== 'text' && node.kind !== 'table' && node.kind !== 'image') return false;
  if (isDecorativeWatermark(node)) return false;
  return true;
}

function overlapArea(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
): number {
  const ox = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const oy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return ox * oy;
}

function fitTextNodeToBox(node: TextNode): { node: TextNode; changed: boolean } {
  const text = node.text || node.lines.join('\n');
  let fontSize = node.fontSize;
  let lineHeight = node.lineHeight;
  let lines = wrapSlideText(text, node.w, fontSize);
  let estH = estimateTextHeightIn(lines, fontSize, lineHeight);
  let changed = false;

  while (estH > node.h * 1.06 && fontSize > MIN_READABLE_FONT_PT) {
    fontSize = Math.max(MIN_READABLE_FONT_PT, Number((fontSize - 0.8).toFixed(1)));
    lineHeight = (fontSize / 72) * LINE_HEIGHT_RATIO;
    lines = wrapSlideText(text, node.w, fontSize);
    estH = estimateTextHeightIn(lines, fontSize, lineHeight);
    changed = true;
  }

  if (!changed) return { node, changed: false };
  return {
    node: { ...node, fontSize, lineHeight, lines },
    changed: true,
  };
}

/** 对整套演示稿执行版面质检（溢出、越界、重叠、信息密度） */
export function auditDeckLayout(scenes: PresentationScene[]): DeckAuditReport {
  const issues: SlideAuditIssue[] = [];

  scenes.forEach((scene, slideIndex) => {
    const fgNodes = scene.nodes.filter(isForegroundNode);
    let pageChars = 0;

    for (const node of fgNodes) {
      if (node.x + node.w > SAFE_RIGHT_IN || node.y + node.h > SAFE_BOTTOM_IN || node.x < 0 || node.y < 0) {
        issues.push({
          slideIndex,
          slideTitle: scene.title,
          kind: 'oob',
          severity: 'error',
          message: `第 ${slideIndex + 1} 页存在元素超出安全画布边界`,
        });
      }
      if (node.kind === 'text') {
        const text = node.text || node.lines.join('\n');
        pageChars += text.length;
        const wrapped = wrapSlideText(text, node.w, node.fontSize);
        const estH = estimateTextHeightIn(wrapped, node.fontSize, node.lineHeight);
        if (estH > node.h * 1.12) {
          issues.push({
            slideIndex,
            slideTitle: scene.title,
            kind: 'overflow',
            severity: 'error',
            message: `第 ${slideIndex + 1} 页文本框内容溢出（预计 ${wrapped.length} 行，需缩小字号或精简）`,
          });
        }
      }
    }

    // 检查前景元素两两重叠
    for (let i = 0; i < fgNodes.length; i++) {
      for (let j = i + 1; j < fgNodes.length; j++) {
        const a = fgNodes[i]!;
        const b = fgNodes[j]!;
        const area = overlapArea(a, b);
        if (area <= 0.06) continue;
        const minArea = Math.max(0.01, Math.min(a.w * a.h, b.w * b.h));
        if (area / minArea > 0.14) {
          issues.push({
            slideIndex,
            slideTitle: scene.title,
            kind: 'overlap',
            severity: 'error',
            message: `第 ${slideIndex + 1} 页存在前景元素重叠（重叠率 ${Math.round((area / minArea) * 100)}%）`,
          });
          break;
        }
      }
    }

    if (slideIndex > 0 && pageChars > 340) {
      issues.push({
        slideIndex,
        slideTitle: scene.title,
        kind: 'density',
        severity: 'warn',
        message: `第 ${slideIndex + 1} 页文字偏密（${pageChars} 字符），建议控制在 260 字以内`,
      });
    }
  });

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warnCount = issues.filter((i) => i.severity === 'warn').length;
  return {
    totalSlides: scenes.length,
    issues,
    errorCount,
    warnCount,
    passed: errorCount === 0,
  };
}

/**
 * 自动修补版面溢出与越界：
 * 1) 保留大号装饰水印（封面年份、分隔页页码），避免误压字号；
 * 2) 若前景元素超出底部边界，压缩高度并重新适配字号与行高；
 * 3) 对溢出的 TextNode 逐步微调字号（最低 10.5pt）、同步更新 lineHeight 并重新折行；
 * 4) 扫描所有先前的水平重叠文本框消除多栏/单栏重叠，并在压缩高度后再次执行字号适配。
 */
export function autoFixDeckLayout(scenes: PresentationScene[]): {
  scenes: PresentationScene[];
  fixedCount: number;
} {
  let fixedCount = 0;

  const patched = scenes.map((scene) => {
    const nextNodes: SlideNode[] = scene.nodes.map((node) => {
      if (node.kind !== 'text') {
        if (node.kind === 'image' || node.kind === 'table') {
          if (node.y + node.h > SAFE_BOTTOM_IN) {
            fixedCount++;
            return { ...node, h: Math.max(0.8, SAFE_BOTTOM_IN - node.y) };
          }
        }
        return node;
      }

      if (isDecorativeWatermark(node)) {
        return node;
      }

      let candidate: TextNode = node;
      let clamped = false;
      if (candidate.y + candidate.h > SAFE_BOTTOM_IN) {
        candidate = { ...candidate, h: Math.max(0.35, SAFE_BOTTOM_IN - candidate.y) };
        clamped = true;
      }

      const fitted = fitTextNodeToBox(candidate);
      if (clamped || fitted.changed) {
        fixedCount++;
        return fitted.node;
      }
      return node;
    });

    // 扫描所有先前的水平重叠文本框以消除单栏/多栏重叠
    const textIndices = nextNodes
      .map((n, idx) => (n.kind === 'text' && !isDecorativeWatermark(n) ? idx : -1))
      .filter((idx) => idx >= 0)
      .sort((a, b) => {
        const na = nextNodes[a] as TextNode;
        const nb = nextNodes[b] as TextNode;
        return na.y - nb.y || na.x - nb.x;
      });

    for (let k = 1; k < textIndices.length; k++) {
      const cur = nextNodes[textIndices[k]!] as TextNode;
      let requiredY = cur.y;

      for (let p = 0; p < k; p++) {
        const prev = nextNodes[textIndices[p]!] as TextNode;
        const horizOverlap = Math.min(prev.x + prev.w, cur.x + cur.w) - Math.max(prev.x, cur.x);
        if (horizOverlap > 0.25 && cur.y < prev.y + prev.h - 0.02) {
          requiredY = Math.max(requiredY, prev.y + prev.h + 0.06);
        }
      }

      if (requiredY > cur.y + 0.01) {
        const shiftedY = Math.min(SAFE_BOTTOM_IN - 0.35, requiredY);
        if (shiftedY > cur.y + 0.01) {
          const newH = Math.max(0.35, Math.min(cur.h, SAFE_BOTTOM_IN - shiftedY));
          let updated: TextNode = { ...cur, y: shiftedY, h: newH };
          if (newH < cur.h) {
            updated = fitTextNodeToBox(updated).node;
          }
          nextNodes[textIndices[k]!] = updated;
          fixedCount++;
        }
      }
    }

    return { ...scene, nodes: nextNodes };
  });

  return { scenes: patched, fixedCount };
}
