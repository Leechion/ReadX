import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Code2, Sigma, Sparkles } from 'lucide-react';
import { api } from '../../api/client';
import { MathText } from '../FormulaContent';
import {
  GlassMenu,
  GlassMenuContent,
  GlassMenuItem,
  GlassMenuTrigger,
} from '../research/researchbot/leibox/liquid-glass/glass-menu';

interface BibItem {
  num: string;
  text: string;
  page: number;
}
interface FigureItem {
  kind: 'figure' | 'table';
  num: string;
  label: string;
  caption: string;
  page: number;
  normBox?: [number, number, number, number] | null;
}
interface EquationItem {
  num: string;
  latex: string;
  page: number;
  normBox?: [number, number, number, number] | null;
}
interface SectionItem {
  num: string;
  title: string;
  page: number;
}
interface MathFormulaEntry {
  id: string;
  page: number;
  latex: string;
  display: boolean;
  normBox?: [number, number, number, number] | null;
  context: string;
  symbols: string[];
}
interface SymbolOrigin {
  symbol: string;
  page: number;
  excerpt: string;
}

type PeekPayload =
  | { kind: 'bib'; items: BibItem[]; focusedNum?: string }
  | { kind: 'figure' | 'table'; title: string; body: string; page: number; normBox?: [number, number, number, number] | null }
  | { kind: 'equation'; title: string; latex: string; page: number }
  | { kind: 'section'; title: string; body: string; page: number };

interface ReaderSmartOverlaysProps {
  documentKey: string;
  currentPage: number;
  containerSelector?: string;
  onJumpPage: (page: number) => void;
  onOpenPaperToCode?: () => void;
}

/** 展开单个方括号内所有引用键（支持数字 `[5, 9, 77]`、`[12–15]` 与字母型 `[CGMM23, Cor02]`）。 */
function expandCitationBracket(bracketText: string): string[] {
  const inner = bracketText.replace(/^\[|\]$/g, '');
  const keys: string[] = [];
  const seen = new Set<string>();
  const pushKey = (k: string) => {
    const clean = k.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    keys.push(clean);
  };
  for (const part of inner.split(/[,，;；]/)) {
    const clean = part.trim();
    if (!clean) continue;
    const rangeM = /^(\d{1,4})\s*[-–—~]\s*(\d{1,4})$/.exec(clean);
    if (rangeM?.[1] && rangeM[2]) {
      const start = Number(rangeM[1]);
      const end = Number(rangeM[2]);
      if (end >= start && end - start <= 12) {
        for (let i = start; i <= end; i += 1) pushKey(String(i));
      } else {
        pushKey(String(start));
        pushKey(String(end));
      }
      continue;
    }
    const numM = /^\d{1,4}$/.exec(clean);
    if (numM?.[0]) {
      pushKey(numM[0]);
      continue;
    }
    const alphaM = /^[A-Za-z][A-Za-z0-9+\-]{1,14}$/.exec(clean);
    if (alphaM?.[0]) {
      pushKey(alphaM[0]);
    }
  }
  return keys;
}

/** 获取指定文本节点在某行（同 y 附近）合并后的完整行文本及该节点起止偏移，避免 pdf.js 把 `[5, 9, 77]` 拆成多个 span。 */
function collectLineContextAroundSpan(span: HTMLElement): { lineText: string; spanStart: number; spanEnd: number } {
  const layer = span.closest('.textLayer');
  if (!layer) {
    const t = span.textContent || '';
    return { lineText: t, spanStart: 0, spanEnd: t.length };
  }
  const rect = span.getBoundingClientRect();
  const midY = (rect.top + rect.bottom) / 2;
  const tol = Math.max(6, rect.height * 0.65);
  const siblings: Array<{ el: HTMLElement; rect: DOMRect }> = [];
  for (const node of Array.from(layer.querySelectorAll('span'))) {
    const r = node.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    const my = (r.top + r.bottom) / 2;
    if (Math.abs(my - midY) <= tol) {
      siblings.push({ el: node as HTMLElement, rect: r });
    }
  }
  siblings.sort((a, b) => a.rect.left - b.rect.left);
  let lineText = '';
  let spanStart = 0;
  let spanEnd = 0;
  let prevRight = -Infinity;
  for (const item of siblings) {
    const txt = item.el.textContent || '';
    if (!txt) continue;
    if (lineText && item.rect.left - prevRight > 2.2) {
      lineText += ' ';
    }
    const start = lineText.length;
    lineText += txt;
    const end = lineText.length;
    if (item.el === span) {
      spanStart = start;
      spanEnd = end;
    }
    prevRight = Math.max(prevRight, item.rect.right);
  }
  return { lineText, spanStart, spanEnd };
}

/** 找到直接位于 `pdf-source-link` 按钮正下方的文本层上下文与按钮内文字。 */
function inspectUnderLinkButton(btn: HTMLElement): {
  underText: string;
  lineText: string;
  underStart: number;
  underEnd: number;
} {
  const pageWrap = btn.closest('.pdf-page-slot, .pdf-page-canvas, .pdf-paper, .pdf-page') || btn.parentElement?.parentElement;
  const layer = pageWrap?.querySelector('.textLayer');
  if (!layer) return { underText: '', lineText: '', underStart: 0, underEnd: 0 };

  const bRect = btn.getBoundingClientRect();
  const bMidY = (bRect.top + bRect.bottom) / 2;
  const tolY = Math.max(7, bRect.height * 0.75);
  const lineSpans: Array<{ el: HTMLElement; rect: DOMRect }> = [];

  for (const node of Array.from(layer.querySelectorAll('span'))) {
    const r = node.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    const my = (r.top + r.bottom) / 2;
    if (Math.abs(my - bMidY) <= tolY) {
      lineSpans.push({ el: node as HTMLElement, rect: r });
    }
  }
  lineSpans.sort((a, b) => a.rect.left - b.rect.left);

  let lineText = '';
  let underText = '';
  let underStart = -1;
  let underEnd = -1;
  let prevRight = -Infinity;

  for (const item of lineSpans) {
    const txt = item.el.textContent || '';
    if (!txt) continue;
    if (lineText && item.rect.left - prevRight > 2.2) {
      lineText += ' ';
    }
    const start = lineText.length;
    lineText += txt;

    // 计算该 span 与链接按钮的水平重叠，定位精确覆盖的字符子区间
    const overlapLeft = Math.max(item.rect.left, bRect.left - 1.5);
    const overlapRight = Math.min(item.rect.right, bRect.right + 1.5);
    if (overlapRight > overlapLeft && item.rect.width > 0) {
      const ratio0 = Math.max(0, Math.min(1, (overlapLeft - item.rect.left) / item.rect.width));
      const ratio1 = Math.max(0, Math.min(1, (overlapRight - item.rect.left) / item.rect.width));
      const c0 = Math.floor(ratio0 * txt.length);
      const c1 = Math.min(txt.length, Math.max(c0 + 1, Math.ceil(ratio1 * txt.length)));
      const slice = txt.slice(c0, c1);
      underText += slice;
      if (underStart < 0) underStart = start + c0;
      underEnd = start + c1;
    }
    prevRight = Math.max(prevRight, item.rect.right);
  }
  return {
    underText: underText.trim(),
    lineText,
    underStart: Math.max(0, underStart),
    underEnd: Math.max(0, underEnd),
  };
}

/** 精确获取鼠标指针处落在 `.textLayer` span 内的字符偏移（兼容 pdf.js `transform: scaleX`）。 */
function caretOffsetInSpan(span: HTMLElement, clientX: number, clientY: number): number | null {
  const rect = span.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  if (
    clientX < rect.left - 3 ||
    clientX > rect.right + 3 ||
    clientY < rect.top - 3 ||
    clientY > rect.bottom + 3
  ) {
    return null;
  }

  const doc = span.ownerDocument as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  let targetNode: Node | null = null;
  let targetOffset = 0;
  if (typeof doc.caretRangeFromPoint === 'function') {
    const r = doc.caretRangeFromPoint(clientX, clientY);
    if (r) {
      targetNode = r.startContainer;
      targetOffset = r.startOffset;
    }
  } else if (typeof doc.caretPositionFromPoint === 'function') {
    const p = doc.caretPositionFromPoint(clientX, clientY);
    if (p) {
      targetNode = p.offsetNode;
      targetOffset = p.offset;
    }
  }
  if (targetNode && span.contains(targetNode)) {
    const walker = doc.createTreeWalker(span, NodeFilter.SHOW_TEXT);
    let acc = 0;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n === targetNode) return acc + targetOffset;
      acc += n.nodeValue?.length ?? 0;
    }
  }

  // Fallback：部分 scaleX 透明文本层 span 下 caretRangeFromPoint 返回 null，按视觉水平比例反推字符位置
  const fullText = span.textContent || '';
  if (!fullText.length) return null;
  const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  return Math.min(fullText.length - 1, Math.floor(ratio * fullText.length));
}

/**
 * Features #1 & #2:
 * - #1 Hover 悬浮预览引用 [N] / 多引用 [5, 9, 77] / 范围 [12–15]、图表 Fig/Table（带 PDF 区域高清截图）、公式 Eq.、章节 Sec.
 * - #2 公式点击检视器：KaTeX 预览、一键复制 LaTeX、符号首次定义溯源跳页、AI 逐步推导与推送灵枢小窗
 */
export function ReaderSmartOverlays({
  documentKey,
  currentPage,
  containerSelector,
  onJumpPage,
  onOpenPaperToCode,
}: ReaderSmartOverlaysProps) {
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const [paperPaneEl, setPaperPaneEl] = useState<HTMLElement | null>(null);
  const [dockBottom, setDockBottom] = useState(18);
  const [bib, setBib] = useState<Record<string, BibItem>>({});
  const [figures, setFigures] = useState<FigureItem[]>([]);
  const [equations, setEquations] = useState<EquationItem[]>([]);
  const [sections, setSections] = useState<SectionItem[]>([]);
  const [formulas, setFormulas] = useState<MathFormulaEntry[]>([]);
  const [symbolOrigins, setSymbolOrigins] = useState<Record<string, SymbolOrigin>>({});

  // #1 Hover Peek State
  const [peek, setPeek] = useState<{ payload: PeekPayload; x: number; y: number; key: string } | null>(null);
  const [peekImgUrl, setPeekImgUrl] = useState<string | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const imgCacheRef = useRef<Map<string, string>>(new Map());
  const lastMoveTsRef = useRef(0);

  // #2 Math Inspector State
  const [mathOpen, setMathOpen] = useState(false);
  const [selectedFormulaId, setSelectedFormulaId] = useState<string | null>(null);
  const [showAllPagesMath, setShowAllPagesMath] = useState(false);
  const [copiedLatex, setCopiedLatex] = useState(false);
  const [deriving, setDeriving] = useState(false);
  const [derivation, setDerivation] = useState('');
  const [deriveErr, setDeriveErr] = useState('');

  // Locate the paper viewport container (.translation-panes) so all reader overlays stay strictly inside the paper page.
  useLayoutEffect(() => {
    const selector = containerSelector || '.translation-panes';
    const findPane = (): HTMLElement | null => {
      const root = anchorRef.current?.closest('.workspace-reader');
      return (
        root?.querySelector<HTMLElement>(selector) ??
        document.querySelector<HTMLElement>(`.workspace-reader ${selector}`) ??
        document.querySelector<HTMLElement>(selector)
      );
    };

    const existing = findPane();
    if (existing) {
      setPaperPaneEl(existing);
      return;
    }

    const scope = anchorRef.current?.closest('.workspace-reader') ?? document.body;
    const observer = new MutationObserver(() => {
      const found = findPane();
      if (found) {
        setPaperPaneEl(found);
        observer.disconnect();
      }
    });
    observer.observe(scope, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [containerSelector, documentKey]);

  // Keep the floating GlassMenu trigger inside the paper pane without colliding with the bottom pagination pill.
  useEffect(() => {
    if (!paperPaneEl) return;

    const updateDockBottom = () => {
      const paneRect = paperPaneEl.getBoundingClientRect();
      if (paneRect.width <= 0 || paneRect.height <= 0) return;
      const pillEl = paperPaneEl
        .closest('.workspace-reader')
        ?.querySelector<HTMLElement>('.rx-reader-pill-wrap');
      const pillRect = pillEl?.getBoundingClientRect();
      const dockRight = paneRect.right - 18;
      const dockLeft = dockRight - 118;
      const dockTopAtBase = paneRect.bottom - 62;
      const collidesWithPill = Boolean(
        pillRect &&
        pillRect.width > 0 &&
        pillRect.height > 0 &&
        pillRect.right + 10 > dockLeft &&
        pillRect.left - 10 < dockRight &&
        pillRect.top < paneRect.bottom &&
        pillRect.bottom > dockTopAtBase,
      );
      const rawBottom = collidesWithPill && pillRect
        ? Math.max(72, Math.ceil(paneRect.bottom - pillRect.top + 12))
        : 18;
      const clamped = Math.min(rawBottom, Math.max(18, Math.floor(paneRect.height - 64)));
      setDockBottom((prev) => (prev === clamped ? prev : clamped));
    };

    updateDockBottom();
    const ro = new ResizeObserver(updateDockBottom);
    ro.observe(paperPaneEl);
    const pillEl = paperPaneEl
      .closest('.workspace-reader')
      ?.querySelector<HTMLElement>('.rx-reader-pill-wrap');
    if (pillEl) ro.observe(pillEl);
    window.addEventListener('resize', updateDockBottom);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', updateDockBottom);
    };
  }, [paperPaneEl]);

  useEffect(() => {
    if (!documentKey) return;
    const ctrl = new AbortController();
    setPeek(null);
    setSelectedFormulaId(null);
    setDerivation('');
    void api
      .referencesIndex(documentKey, ctrl.signal)
      .then((res) => {
        setBib(res.bibliography || {});
        setFigures(res.figures || []);
        setEquations(res.equations || []);
        setSections(res.sections || []);
      })
      .catch(() => {});
    void api
      .mathIndex(documentKey, ctrl.signal)
      .then((res) => {
        setFormulas(res.formulas || []);
        setSymbolOrigins(res.symbolOrigins || {});
      })
      .catch(() => {});
    return () => {
      ctrl.abort();
      for (const u of imgCacheRef.current.values()) URL.revokeObjectURL(u);
      imgCacheRef.current.clear();
    };
  }, [documentKey]);

  /**
   * 仅匹配**正好覆盖光标偏移 `[cursorStart, cursorEnd]`** 的目标 token，
   * 绝不会在鼠标悬停于 `[58]` 之前的普通英文单词时误触发；且对 `[5, 9, 77]` / `[12-15]` 返回完整列表。
   */
  const matchTokenAtOffset = useCallback(
    (
      lineText: string,
      cursorStart: number,
      cursorEnd: number,
      explicitCitationNum?: string,
      explicitDest?: string,
    ): { payload: PeekPayload; key: string } | null => {
      const overlaps = (start: number, end: number) => cursorEnd >= start - 1 && cursorStart <= end + 1;

      // 1) 多引用 / 单引用方括号：[58]、[5, 9, 77]、[12–15]、[CGMM23, Cor02]
      const reBibGroup = /\[\s*(?:\d{1,4}|[A-Za-z][A-Za-z0-9+\-]{1,14})(?:\s*[,，;；\-–—~]\s*(?:\d{1,4}|[A-Za-z][A-Za-z0-9+\-]{1,14}))*\s*\]/g;
      for (const m of lineText.matchAll(reBibGroup)) {
        const start = m.index ?? 0;
        const end = start + m[0].length;
        if (!overlaps(start, end)) continue;
        const nums = expandCitationBracket(m[0]);
        if (explicitCitationNum && !nums.includes(explicitCitationNum)) nums.unshift(explicitCitationNum);
        const items = nums.map((n) => bib[n]).filter((x): x is BibItem => Boolean(x));
        if (items.length > 0) {
          // 找出光标正下方具体落在哪一个编号/键上，高亮并置顶该条
          let focused = explicitCitationNum;
          if (!focused) {
            for (const nm of m[0].matchAll(/\d{1,4}|[A-Za-z][A-Za-z0-9+\-]{1,14}/g)) {
              const ns = start + (nm.index ?? 0);
              const ne = ns + nm[0].length;
              if (cursorEnd >= ns - 1 && cursorStart <= ne + 1) {
                focused = nm[0];
                break;
              }
            }
          }
          const ordered = focused
            ? [...items.filter((i) => i.num === focused), ...items.filter((i) => i.num !== focused)]
            : items;
          return {
            payload: { kind: 'bib', items: ordered, focusedNum: focused },
            key: `bib:${nums.join(',')}:${focused || ''}`,
          };
        }
      }

      // 1b) 跨行多引用半括号兜底（例如 `[7,\n23,24,71]` 的行尾 `[7,` 或行首 `23,24,71]`）
      const reHalfBib = /(?:\[\s*(?:\d{1,4}|[A-Za-z][A-Za-z0-9+\-]{1,14})(?:\s*[,，;；\-–—~]\s*(?:\d{1,4}|[A-Za-z][A-Za-z0-9+\-]{1,14}))*\s*[,，;；\-–—~]?\s*$)|(?:^\s*(?:\d{1,4}|[A-Za-z][A-Za-z0-9+\-]{1,14})(?:\s*[,，;；\-–—~]\s*(?:\d{1,4}|[A-Za-z][A-Za-z0-9+\-]{1,14}))*\s*\])/g;
      for (const m of lineText.matchAll(reHalfBib)) {
        const start = m.index ?? 0;
        const end = start + m[0].length;
        if (!overlaps(start, end)) continue;
        const nums = expandCitationBracket(`[${m[0].replace(/^\[|\]$/g, '')}]`);
        if (explicitCitationNum && !nums.includes(explicitCitationNum)) nums.unshift(explicitCitationNum);
        const items = nums.map((n) => bib[n]).filter((x): x is BibItem => Boolean(x));
        if (items.length > 0) {
          let focused = explicitCitationNum;
          if (!focused) {
            for (const nm of m[0].matchAll(/\d{1,4}|[A-Za-z][A-Za-z0-9+\-]{1,14}/g)) {
              const ns = start + (nm.index ?? 0);
              const ne = ns + nm[0].length;
              if (cursorEnd >= ns - 1 && cursorStart <= ne + 1) {
                focused = nm[0];
                break;
              }
            }
          }
          const ordered = focused
            ? [...items.filter((i) => i.num === focused), ...items.filter((i) => i.num !== focused)]
            : items;
          return {
            payload: { kind: 'bib', items: ordered, focusedNum: focused },
            key: `bib:${nums.join(',')}:${focused || ''}`,
          };
        }
      }

      // 若显式带 citationNum（例如译文或无方括号覆盖按钮），直接回显该条目
      if (explicitCitationNum && bib[explicitCitationNum]) {
        const item = bib[explicitCitationNum];
        return {
          payload: { kind: 'bib', items: [item], focusedNum: explicitCitationNum },
          key: `bib:${explicitCitationNum}`,
        };
      }

      // 2) 图表：Fig. 1 / Figure 1 / 图 1
      const reFig = /(?:Figure|Fig\.?|图)\s*(\d+[a-z]?)/gi;
      for (const m of lineText.matchAll(reFig)) {
        const start = m.index ?? 0;
        const end = start + m[0].length;
        if (!overlaps(start, end) || !m[1]) continue;
        const num = m[1].toLowerCase();
        const hit = figures.find((f) => f.kind === 'figure' && f.num.toLowerCase() === num);
        if (hit) {
          return {
            payload: { kind: 'figure', title: `${hit.label} · 第 ${hit.page} 页`, body: hit.caption, page: hit.page, normBox: hit.normBox },
            key: `fig:${hit.num}`,
          };
        }
      }

      // 3) 表格：Table 1 / Tab. 1 / 表 1
      const reTab = /(?:Table|Tab\.?|表)\s*(\d+[a-z]?)/gi;
      for (const m of lineText.matchAll(reTab)) {
        const start = m.index ?? 0;
        const end = start + m[0].length;
        if (!overlaps(start, end) || !m[1]) continue;
        const num = m[1].toLowerCase();
        const hit = figures.find((f) => f.kind === 'table' && f.num.toLowerCase() === num);
        if (hit) {
          return {
            payload: { kind: 'table', title: `${hit.label} · 第 ${hit.page} 页`, body: hit.caption, page: hit.page, normBox: hit.normBox },
            key: `tab:${hit.num}`,
          };
        }
      }

      // 4) 公式：Eq. (3) / Equation 3 / 式 (3)
      const reEq = /(?:Eq\.?|Equation|式|公式)\s*\(?(\d{1,3})\)?/gi;
      for (const m of lineText.matchAll(reEq)) {
        const start = m.index ?? 0;
        const end = start + m[0].length;
        if (!overlaps(start, end) || !m[1]) continue;
        const hit = equations.find((e) => e.num === m[1]);
        if (hit) {
          return {
            payload: { kind: 'equation', title: `Eq. (${hit.num}) · 第 ${hit.page} 页`, latex: hit.latex, page: hit.page },
            key: `eq:${hit.num}`,
          };
        }
      }

      // 5) 章节：Sec. 3.2 / Section 3 / 第 3 节
      const reSec = /(?:Sec\.?|Section|第)\s*(\d+(?:\.\d+){0,2})\s*节?/gi;
      for (const m of lineText.matchAll(reSec)) {
        const start = m.index ?? 0;
        const end = start + m[0].length;
        if (!overlaps(start, end) || !m[1]) continue;
        const hit = sections.find((s) => s.num === m[1]);
        if (hit) {
          return {
            payload: { kind: 'section', title: `Sec. ${hit.num} · 第 ${hit.page} 页`, body: hit.title, page: hit.page },
            key: `sec:${hit.num}`,
          };
        }
      }

      // 6) 原生 PDF 目的锚点兜底（例如 hyperref `figure.1` / `figure.caption.1` / `table.caption.2` / `equation.3`）
      if (explicitDest) {
        const dLow = explicitDest.toLowerCase();
        const fm = /^figure\.(?:caption\.)?(\d+[a-z]?)/.exec(dLow);
        if (fm?.[1]) {
          const hit = figures.find((f) => f.kind === 'figure' && f.num.toLowerCase() === fm[1]);
          if (hit) {
            return {
              payload: { kind: 'figure', title: `${hit.label} · 第 ${hit.page} 页`, body: hit.caption, page: hit.page, normBox: hit.normBox },
              key: `fig:${hit.num}`,
            };
          }
        }
        const tm = /^table\.(?:caption\.)?(\d+[a-z]?)/.exec(dLow);
        if (tm?.[1]) {
          const hit = figures.find((f) => f.kind === 'table' && f.num.toLowerCase() === tm[1]);
          if (hit) {
            return {
              payload: { kind: 'table', title: `${hit.label} · 第 ${hit.page} 页`, body: hit.caption, page: hit.page, normBox: hit.normBox },
              key: `tab:${hit.num}`,
            };
          }
        }
        const em = /^equation\.(?:\d+\.)?(\d+)/.exec(dLow);
        if (em?.[1]) {
          const hit = equations.find((e) => e.num === em[1]);
          if (hit) {
            return {
              payload: { kind: 'equation', title: `Eq. (${hit.num}) · 第 ${hit.page} 页`, latex: hit.latex, page: hit.page },
              key: `eq:${hit.num}`,
            };
          }
        }
      }
      return null;
    },
    [bib, equations, figures, sections],
  );

  // 精确监听 pdf-source-link 按钮与 textLayer 光标位置（彻底解决“停在 [65] 前面才触发”和“多个引用只出第一个”）
  useEffect(() => {
    const cancelHide = () => {
      if (hideTimerRef.current != null) {
        window.clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
    };
    const scheduleHide = () => {
      cancelHide();
      hideTimerRef.current = window.setTimeout(() => setPeek(null), 260);
    };

    const showPeekAt = (matched: { payload: PeekPayload; key: string }, anchorRect: DOMRect) => {
      cancelHide();
      const bounds = paperPaneEl?.getBoundingClientRect();
      const minLeft = bounds ? bounds.left + 12 : 12;
      const maxRight = bounds ? bounds.right - 12 : window.innerWidth - 12;
      const minTop = bounds ? bounds.top + 12 : 12;
      const maxBottom = bounds ? bounds.bottom - 12 : window.innerHeight - 12;
      const cardW = Math.min(420, Math.max(240, maxRight - minLeft));
      const x = Math.min(Math.max(minLeft, anchorRect.left), Math.max(minLeft, maxRight - cardW));
      const y =
        anchorRect.bottom + 10 + 260 > maxBottom
          ? Math.max(minTop, anchorRect.top - 240)
          : Math.max(minTop, anchorRect.bottom + 10);
      setPeek((prev) => (prev && prev.key === matched.key ? prev : { ...matched, x, y }));
    };

    const handlePointerProbe = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      if (target.closest('.rx-hover-peek')) {
        cancelHide();
        return;
      }

      // Case A: 直接悬停在 PDFLinkLayer 的引用/交叉引用按钮上（例如 [65] 中的 65，或 [5, 9, 77] 中的 9）
      const linkBtn = target.closest('.pdf-source-link') as HTMLElement | null;
      if (linkBtn) {
        const citNum = linkBtn.dataset.citationNum || undefined;
        const dest = linkBtn.dataset.pdfDest || undefined;
        const { underText, lineText, underStart, underEnd } = inspectUnderLinkButton(linkBtn);
        // 清理原生链接框附带的方括号/逗号（例如 `[20]`、`[24,`、`,14,`、`56]`、`[OS80]`）
        const strippedUnder = underText.replace(/^[\[\(\s,，;；\-–—]+|[\]\)\s,，;；.\-–—]+$/g, '');
        const inferredNum =
          citNum || (/^(?:\d{1,4}|[A-Za-z][A-Za-z0-9+\-]{1,14})$/.test(strippedUnder) ? strippedUnder : undefined);
        const matched = matchTokenAtOffset(lineText, underStart, underEnd, inferredNum, dest);
        if (matched) {
          showPeekAt(matched, linkBtn.getBoundingClientRect());
          return;
        }
      }

      // Case B: 悬停在 .textLayer 文本节点上 —— 用精确光标字符位置判定，仅当鼠标真正停在引用/图表编号上才弹出
      const span = target.closest('.textLayer span') as HTMLElement | null;
      if (span) {
        const offsetInSpan = caretOffsetInSpan(span, ev.clientX, ev.clientY);
        if (offsetInSpan == null) {
          scheduleHide();
          return;
        }
        const { lineText, spanStart } = collectLineContextAroundSpan(span);
        const absPos = spanStart + offsetInSpan;
        const matched = matchTokenAtOffset(lineText, absPos, absPos);
        if (matched) {
          const anchor = new DOMRect(ev.clientX - 12, ev.clientY - 8, 24, 20);
          showPeekAt(matched, anchor);
          return;
        }
        scheduleHide();
        return;
      }

      if (target.closest('.pdf-reader')) {
        scheduleHide();
      }
    };

    const onMouseMove = (ev: MouseEvent) => {
      const now = performance.now();
      if (now - lastMoveTsRef.current < 45) return;
      lastMoveTsRef.current = now;
      handlePointerProbe(ev);
    };

    const onMouseOver = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target?.closest('.pdf-source-link') || target?.closest('.rx-hover-peek')) {
        handlePointerProbe(ev);
      }
    };

    const onMouseOut = (ev: MouseEvent) => {
      const related = ev.relatedTarget as HTMLElement | null;
      if (related && (related.closest('.rx-hover-peek') || related.closest('.pdf-source-link'))) return;
      const target = ev.target as HTMLElement | null;
      if (target && (target.closest('.pdf-source-link') || target.closest('.rx-hover-peek'))) {
        scheduleHide();
      }
    };

    const onClick = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      if (!target || !target.closest('.textLayer')) return;
      const txt = (target.textContent || '').trim();
      if (!txt) return;
      if (txt.includes('$') || txt.includes('\\')) {
        const cleaned = txt.replace(/^\$+|\$+$/g, '').trim();
        const hit =
          formulas.find((f) => f.page === currentPage && (f.latex.includes(cleaned) || cleaned.includes(f.latex))) ||
          formulas.find((f) => f.latex.includes(cleaned) || cleaned.includes(f.latex));
        if (hit) {
          setSelectedFormulaId(hit.id);
          setMathOpen(true);
          setDerivation('');
          setDeriveErr('');
        }
      }
    };

    document.addEventListener('mousemove', onMouseMove, true);
    document.addEventListener('mouseover', onMouseOver, true);
    document.addEventListener('mouseout', onMouseOut, true);
    document.addEventListener('click', onClick, true);
    return () => {
      cancelHide();
      document.removeEventListener('mousemove', onMouseMove, true);
      document.removeEventListener('mouseover', onMouseOver, true);
      document.removeEventListener('mouseout', onMouseOut, true);
      document.removeEventListener('click', onClick, true);
    };
  }, [currentPage, formulas, matchTokenAtOffset, paperPaneEl]);

  // 加载悬停图表的高清 PDF 区域裁剪图
  useEffect(() => {
    setPeekImgUrl(null);
    if (!peek) return;
    if ((peek.payload.kind === 'figure' || peek.payload.kind === 'table') && peek.payload.normBox) {
      const box = peek.payload.normBox;
      const cacheKey = `${documentKey}:${peek.payload.page}:${box.map((v) => v.toFixed(3)).join(',')}`;
      const cached = imgCacheRef.current.get(cacheKey);
      if (cached) {
        setPeekImgUrl(cached);
        return;
      }
      const ctrl = new AbortController();
      void api
        .regionPreviewBlobUrl(documentKey, peek.payload.page, box, false, ctrl.signal)
        .then((url) => {
          imgCacheRef.current.set(cacheKey, url);
          setPeekImgUrl(url);
        })
        .catch(() => {});
      return () => ctrl.abort();
    }
  }, [documentKey, peek]);

  const visibleFormulas = useMemo(() => {
    if (showAllPagesMath) return formulas;
    const onPage = formulas.filter((f) => f.page === currentPage);
    return onPage.length > 0 ? onPage : formulas.slice(0, 24);
  }, [currentPage, formulas, showAllPagesMath]);

  const activeFormula = useMemo(
    () => formulas.find((f) => f.id === selectedFormulaId) ?? visibleFormulas[0] ?? null,
    [formulas, selectedFormulaId, visibleFormulas],
  );

  const handleCopyLatex = () => {
    if (!activeFormula) return;
    void navigator.clipboard?.writeText(activeFormula.latex);
    setCopiedLatex(true);
    window.setTimeout(() => setCopiedLatex(false), 1600);
  };

  const handleDerive = async () => {
    if (!activeFormula || deriving) return;
    setDeriving(true);
    setDeriveErr('');
    try {
      const hints = activeFormula.symbols
        .map((s) => symbolOrigins[s])
        .filter(Boolean);
      const res = await api.mathDerive(documentKey, {
        latex: activeFormula.latex,
        page: activeFormula.page,
        context: activeFormula.context,
        symbolHints: hints,
      });
      setDerivation(res.derivation || '');
    } catch (e) {
      setDeriveErr(e instanceof Error ? e.message : String(e));
    } finally {
      setDeriving(false);
    }
  };

  const handleSendToLingshu = () => {
    if (!activeFormula) return;
    const dock = (window as unknown as {
      __READX_DOCK__?: { openChat?: (opts: { botId?: string; draft?: string; autoSend?: boolean }) => void };
    }).__READX_DOCK__;
    const draft = `请帮我分步推导并通俗解释第 ${activeFormula.page} 页的公式：\n$$\n${activeFormula.latex}\n$$\n上下文：${activeFormula.context}`;
    if (dock?.openChat) {
      dock.openChat({ botId: 'butler', draft, autoSend: true });
    } else {
      void navigator.clipboard?.writeText(draft);
    }
  };

  const dockCssVars = useMemo(
    () => ({ '--rx-math-dock-bottom': `${dockBottom}px` }) as CSSProperties,
    [dockBottom],
  );

  const paperViewportOverlays = (
    <>
      {/* Floating Paper Tools GlassMenu Trigger (#2 Math Inspector & #7 Paper-to-Code) */}
      <div className="rx-math-dock-bar" style={dockCssVars}>
        <GlassMenu tempo="quick">
          <GlassMenuTrigger
            aria-label="论文工具"
            className="rx-math-dock-trigger"
            data-active={mathOpen ? 'true' : undefined}
          >
            <Sparkles aria-hidden="true" />
            <span>论文工具</span>
          </GlassMenuTrigger>
          <GlassMenuContent
            side="top"
            align="end"
            sideOffset={10}
            collisionPadding={12}
            className="rx-math-glass-menu"
          >
            {onOpenPaperToCode ? (
              <GlassMenuItem
                value="paper-to-code"
                onSelect={() => onOpenPaperToCode()}
              >
                <Code2 aria-hidden="true" />
                <span>Paper-to-Code</span>
              </GlassMenuItem>
            ) : null}
            <GlassMenuItem
              value="math-inspector"
              onSelect={() => setMathOpen((v) => !v)}
            >
              <Sigma aria-hidden="true" />
              <span>公式检视</span>
              <span className="rx-sp-menu-count" data-active={mathOpen ? 'true' : undefined}>
                {formulas.length}
              </span>
            </GlassMenuItem>
          </GlassMenuContent>
        </GlassMenu>
      </div>

      {/* #2 Math Inspector Popover Drawer (不透明纯色背景，严格限定在论文页内) */}
      {mathOpen ? (
        <div className="rx-sp-card rx-math-drawer" style={dockCssVars} role="dialog" aria-label="公式交互检视器">
          <div className="rx-sp-modal-head" style={{ padding: '10px 14px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <strong style={{ fontSize: 13.5 }}>公式交互检视器</strong>
              <button
                type="button"
                className="rx-sp-btn"
                style={{ padding: '2px 8px', fontSize: 11 }}
                onClick={() => setShowAllPagesMath((v) => !v)}
              >
                {showAllPagesMath ? `全篇 (${formulas.length})` : `第 ${currentPage} 页`}
              </button>
            </div>
            <button type="button" className="rx-sp-btn" style={{ padding: '2px 8px' }} onClick={() => setMathOpen(false)}>
              ✕
            </button>
          </div>

          {visibleFormulas.length === 0 ? (
            <div style={{ padding: 18, fontSize: 13, opacity: 0.72 }}>
              当前论文尚未检测到 LaTeX 公式（翻译或 OCR 完成后自动提取）。
            </div>
          ) : (
            <>
              <div className="rx-math-list">
                {visibleFormulas.map((f, idx) => (
                  <button
                    key={f.id}
                    type="button"
                    className={`rx-math-pill${activeFormula?.id === f.id ? ' is-active' : ''}`}
                    onClick={() => {
                      setSelectedFormulaId(f.id);
                      setDerivation('');
                      setDeriveErr('');
                    }}
                  >
                    p.{f.page} #{idx + 1}: {f.latex.slice(0, 32)}
                  </button>
                ))}
              </div>

              {activeFormula ? (
                <div style={{ padding: 14, overflowY: 'auto', flex: 1, display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <div style={{ padding: '12px 14px', borderRadius: 10, background: 'rgba(128,128,136,0.08)', overflowX: 'auto' }}>
                    <MathText text={`$$${activeFormula.latex}$$`} />
                  </div>

                  <code style={{ fontSize: 11.5, padding: '6px 9px', borderRadius: 8, background: 'rgba(128,128,136,0.07)', wordBreak: 'break-all' }}>
                    {activeFormula.latex}
                  </code>

                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    <button type="button" className="rx-sp-btn" onClick={handleCopyLatex}>
                      {copiedLatex ? '✓ 已复制 LaTeX' : '复制 LaTeX'}
                    </button>
                    <button type="button" className="rx-sp-btn" onClick={() => onJumpPage(activeFormula.page)}>
                      跳至第 {activeFormula.page} 页
                    </button>
                    <button type="button" className="rx-sp-btn is-primary" onClick={handleDerive} disabled={deriving}>
                      {deriving ? '推导中…' : 'AI 分步推导'}
                    </button>
                    <button type="button" className="rx-sp-btn" onClick={handleSendToLingshu}>
                      发给灵枢小窗
                    </button>
                  </div>

                  {/* 符号首次定义溯源 */}
                  {activeFormula.symbols.length > 0 ? (
                    <div>
                      <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>符号首次定义溯源</div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        {activeFormula.symbols.map((sym) => {
                          const orig = symbolOrigins[sym];
                          return (
                            <div key={sym} style={{ fontSize: 12, padding: '6px 9px', borderRadius: 8, border: '1px solid var(--border, rgba(17,17,19,0.12))' }}>
                              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 2 }}>
                                <span style={{ fontWeight: 600 }}>
                                  <MathText text={`$${sym}$`} />
                                </span>
                                {orig ? (
                                  <button type="button" className="rx-page-cite-btn" onClick={() => onJumpPage(orig.page)}>
                                    首次定义 p.{orig.page}
                                  </button>
                                ) : (
                                  <span style={{ fontSize: 11, opacity: 0.6 }}>局部符号</span>
                                )}
                              </div>
                              {orig ? <div style={{ opacity: 0.85, lineHeight: 1.45 }}>{orig.excerpt}</div> : null}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}

                  {deriveErr ? <div style={{ color: '#dc2626', fontSize: 12 }}>{deriveErr}</div> : null}
                  {derivation ? (
                    <div style={{ padding: '10px 12px', borderRadius: 10, border: '1px solid var(--border, rgba(17,17,19,0.12))', fontSize: 12.5, lineHeight: 1.65 }}>
                      <div style={{ fontWeight: 600, marginBottom: 6 }}>灵枢公式推导</div>
                      <MathText text={derivation} />
                    </div>
                  ) : null}
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </>
  );

  return (
    <>
      <span ref={anchorRef} hidden />
      {/* #1 Hover Citation (单条 & 多条完整展开) / Figure / Equation Peek Card */}
      {peek ? (
        <div
          className="rx-sp-card rx-hover-peek"
          style={{ left: peek.x, top: peek.y }}
          onMouseEnter={() => {
            if (hideTimerRef.current != null) {
              window.clearTimeout(hideTimerRef.current);
              hideTimerRef.current = null;
            }
          }}
          onMouseLeave={() => setPeek(null)}
        >
          {peek.payload.kind === 'bib' ? (
            <div className="rx-hover-peek-bib-list">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, fontWeight: 600 }}>
                <span>
                  {peek.payload.items.length > 1
                    ? `参考文献（共 ${peek.payload.items.length} 条）`
                    : `参考文献 [${peek.payload.items[0]?.num ?? ''}]`}
                </span>
                <button type="button" className="rx-sp-btn" style={{ padding: '1px 7px', fontSize: 11 }} onClick={() => setPeek(null)}>
                  ✕
                </button>
              </div>
              {peek.payload.items.map((item) => {
                const isFocused = peek.payload.kind === 'bib' && peek.payload.focusedNum === item.num && peek.payload.items.length > 1;
                return (
                  <div key={item.num} className={`rx-hover-peek-bib-item${isFocused ? ' is-focused' : ''}`}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 4 }}>
                      <strong style={{ fontSize: 12 }}>[{item.num}]</strong>
                      <button
                        type="button"
                        className="rx-sp-btn"
                        style={{ padding: '1px 8px', fontSize: 11 }}
                        onClick={() => {
                          onJumpPage(item.page);
                          setPeek(null);
                        }}
                      >
                        跳至第 {item.page} 页
                      </button>
                    </div>
                    <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.55 }}>{item.text}</p>
                  </div>
                );
              })}
            </div>
          ) : (() => {
            const detail = peek.payload;
            return (
              <>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 6 }}>
                  <span style={{ fontSize: 12.5, fontWeight: 600 }}>{detail.title}</span>
                  <button
                    type="button"
                    className="rx-sp-btn"
                    style={{ padding: '2px 9px', fontSize: 11.5 }}
                    onClick={() => {
                      onJumpPage(detail.page);
                      setPeek(null);
                    }}
                  >
                    跳转第 {detail.page} 页
                  </button>
                </div>
                {peekImgUrl ? <img src={peekImgUrl} alt="区域预览" className="rx-hover-peek-img" /> : null}
                {detail.kind === 'equation' ? (
                  <div>
                    <div style={{ padding: '8px 10px', borderRadius: 8, background: 'rgba(128,128,136,0.1)', marginBottom: 8 }}>
                      <MathText text={`$$${detail.latex}$$`} />
                    </div>
                    <button
                      type="button"
                      className="rx-sp-btn is-primary"
                      style={{ fontSize: 11.5 }}
                      onClick={() => {
                        const found = formulas.find((f) => f.latex === detail.latex);
                        if (found) setSelectedFormulaId(found.id);
                        setMathOpen(true);
                        setPeek(null);
                      }}
                    >
                      在公式检视器中推导
                    </button>
                  </div>
                ) : (
                  <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.58 }}>
                    {detail.body}
                  </p>
                )}
              </>
            );
          })()}
        </div>
      ) : null}

      {paperPaneEl ? createPortal(paperViewportOverlays, paperPaneEl) : null}
    </>
  );
}
