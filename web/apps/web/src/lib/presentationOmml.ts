/**
 * PowerPoint 原生 OMML 数学公式引擎（LaTeX -> `<a14:m><m:oMath>`）。
 * 参考 GenOffice (Apache-2.0) `@genoffice/pptx-ops/src/equation-run.ts` 与
 * `@genoffice/docx-engine/math` 的 OMML 封装规范：
 * 将幻灯片中的 `$...$` / `$$...$$` 公式在导出 `.pptx` 时注入为 PowerPoint 原生可编辑公式，
 * 并附带纯文本 Fallback，兼容旧版查看器。
 */
import JSZip from 'jszip';

const M_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
const A14_NS = 'http://schemas.microsoft.com/office/drawing/2010/main';
const MC_NS = 'http://schemas.openxmlformats.org/markup-compatibility/2006';

export interface OmmlRunStyle {
  /** Font size in hundredths of a point (OOXML `sz`, e.g. `"1600"` for 16pt) */
  sz?: string;
  /** Raw `<a:solidFill>...</a:solidFill>` XML fragment inherited from the host run */
  solidFillXml?: string;
}

const LATEX_SYMBOLS: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ',
  tau: 'τ', upsilon: 'υ', phi: 'ϕ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  times: '×', cdot: '·', div: '÷', pm: '±', mp: '∓',
  le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠',
  approx: '≈', equiv: '≡', sim: '∼', simeq: '≃', propto: '∝',
  infty: '∞', partial: '∂', nabla: '∇', forall: '∀', exists: '∃',
  in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇',
  cup: '∪', cap: '∩', emptyset: '∅',
  to: '→', rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', Leftarrow: '⇐',
  leftrightarrow: '↔', Leftrightarrow: '⇔', mapsto: '↦',
  sum: '∑', prod: '∏', int: '∫', iint: '∬', oint: '∮',
  ldots: '…', dots: '…', cdots: '⋯', vdots: '⋮', ddots: '⋱',
  ell: 'ℓ', Re: 'ℜ', Im: 'ℑ', angle: '∠', perp: '⊥', parallel: '∥',
  circ: '∘', degree: '°',
  langle: '⟨', rangle: '⟩', lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉',
  lvert: '|', rvert: '|', vert: '|', lVert: '‖', rVert: '‖', Vert: '‖',
  lbrace: '{', rbrace: '}',
};

const DELIMITER_SYMBOLS: Record<string, string> = {
  langle: '⟨', rangle: '⟩',
  lfloor: '⌊', rfloor: '⌋',
  lceil: '⌈', rceil: '⌉',
  lvert: '|', rvert: '|', vert: '|',
  lVert: '‖', rVert: '‖', Vert: '‖', '|': '‖',
  lbrace: '{', rbrace: '}', '{': '{', '}': '}',
};

const ACCENT_CHARS: Record<string, string> = {
  hat: '\u0302', widehat: '\u0302', bar: '\u0304', overline: '\u0304',
  tilde: '\u0303', widetilde: '\u0303', vec: '\u20D7', dot: '\u0307', ddot: '\u0308',
};

const DELIM_PREFIX_CMDS = new Set([
  'left', 'right', 'big', 'Big', 'bigg', 'Bigg',
  'bigl', 'bigr', 'Bigl', 'Bigr', 'biggl', 'biggr', 'Biggl', 'Biggr',
]);

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildMathRPr(
  style?: OmmlRunStyle,
  opts?: { italic?: boolean; bold?: boolean },
): string {
  const szAttr = style?.sz ? ` sz="${style.sz}"` : '';
  const bAttr = opts?.bold ? ' b="1"' : '';
  const iAttr = opts?.italic === false ? ' i="0"' : ' i="1"';
  const fillXml = style?.solidFillXml ?? '';
  return (
    `<a:rPr lang="en-US"${szAttr}${bAttr}${iAttr}>` +
    `${fillXml}` +
    '<a:latin typeface="Cambria Math" panose="02040503050406030204" pitchFamily="18" charset="0"/>' +
    '</a:rPr>'
  );
}

function parseRunStyleFromRPr(rPrPart: string): OmmlRunStyle {
  const szMatch = /\bsz="(\d+)"/.exec(rPrPart);
  const fillMatch = /<a:solidFill>[\s\S]*?<\/a:solidFill>/.exec(rPrPart);
  return {
    sz: szMatch?.[1],
    solidFillXml: fillMatch?.[0],
  };
}

function ommlRun(
  text: string,
  style?: OmmlRunStyle,
  opts?: { normal?: boolean; bold?: boolean },
): string {
  if (!text) return '';
  const isNormal = Boolean(opts?.normal);
  const isBold = Boolean(opts?.bold);
  const mRPr = isNormal ? '<m:rPr><m:nor/></m:rPr>' : '';
  const aRPr = buildMathRPr(style, { italic: !isNormal, bold: isBold });
  return `<m:r>${mRPr}${aRPr}<m:t>${escapeXml(text)}</m:t></m:r>`;
}

/** Resolve plain or single-symbol content inside `\mathrm` / `\mathbf` / `\text` */
function resolveStyledRunText(content: string): string {
  const trimmed = content.trim();
  if (/^\\[A-Za-z]+$/.test(trimmed)) {
    const sym = LATEX_SYMBOLS[trimmed.slice(1)];
    if (sym) return sym;
  }
  return content;
}

/** 从 pos 开始读取一个 LaTeX 参数（`{...}` 或单个命令/字符） */
function readGroup(src: string, start: number): { content: string; next: number } {
  let i = start;
  while (i < src.length && src[i] === ' ') i++;
  if (i >= src.length) return { content: '', next: i };
  if (src[i] === '{') {
    let depth = 0;
    const bodyStart = i + 1;
    while (i < src.length) {
      if (src[i] === '\\' && i + 1 < src.length) {
        i += 2;
        continue;
      }
      if (src[i] === '{') depth++;
      else if (src[i] === '}') {
        depth--;
        if (depth === 0) {
          return { content: src.slice(bodyStart, i), next: i + 1 };
        }
      }
      i++;
    }
    return { content: src.slice(bodyStart), next: src.length };
  }
  if (src[i] === '\\') {
    let j = i + 1;
    while (j < src.length && /[A-Za-z]/.test(src[j]!)) j++;
    if (j === i + 1 && j < src.length) j++;
    return { content: src.slice(i, j), next: j };
  }
  return { content: src[i]!, next: i + 1 };
}

/** 将 LaTeX 数学表达式递归转换为 Office Math (OMML) 节点序列 */
export function latexToOmmlInner(raw: string, style?: OmmlRunStyle): string {
  const src = raw.trim();
  if (!src) return '';
  const parts: string[] = [];
  let i = 0;

  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    let atom = '';
    if (ch === '\\') {
      let j = i + 1;
      while (j < src.length && /[A-Za-z]/.test(src[j]!)) j++;
      if (j === i + 1 && j < src.length) {
        const escaped = src[j]!;
        if (escaped === ',' || escaped === ';' || escaped === ':' || escaped === '!') {
          atom = ommlRun(' ', style);
        } else if (escaped === '|') {
          atom = ommlRun('‖', style);
        } else {
          atom = ommlRun(escaped, style);
        }
        i = j + 1;
      } else {
        const cmd = src.slice(i + 1, j);
        i = j;
        if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
          const num = readGroup(src, i);
          const den = readGroup(src, num.next);
          i = den.next;
          atom = `<m:f><m:num>${latexToOmmlInner(num.content, style)}</m:num><m:den>${latexToOmmlInner(den.content, style)}</m:den></m:f>`;
        } else if (cmd === 'sqrt') {
          let degXml = '';
          while (i < src.length && src[i] === ' ') i++;
          if (src[i] === '[') {
            const endBr = src.indexOf(']', i + 1);
            if (endBr > i) {
              degXml = `<m:deg>${latexToOmmlInner(src.slice(i + 1, endBr), style)}</m:deg>`;
              i = endBr + 1;
            }
          }
          const base = readGroup(src, i);
          i = base.next;
          const radPr = degXml ? '' : '<m:radPr><m:degHide m:val="1"/></m:radPr>';
          atom = `<m:rad>${radPr}${degXml || '<m:deg/>'}<m:e>${latexToOmmlInner(base.content, style)}</m:e></m:rad>`;
        } else if (cmd === 'text' || cmd === 'mathrm' || cmd === 'operatorname') {
          const grp = readGroup(src, i);
          i = grp.next;
          atom = ommlRun(resolveStyledRunText(grp.content), style, { normal: true });
        } else if (cmd === 'mathbf' || cmd === 'boldsymbol') {
          const grp = readGroup(src, i);
          i = grp.next;
          atom = ommlRun(resolveStyledRunText(grp.content), style, { normal: true, bold: true });
        } else if (ACCENT_CHARS[cmd]) {
          const grp = readGroup(src, i);
          i = grp.next;
          atom = `<m:acc><m:accPr><m:chr m:val="${ACCENT_CHARS[cmd]}"/></m:accPr><m:e>${latexToOmmlInner(grp.content, style)}</m:e></m:acc>`;
        } else if (DELIM_PREFIX_CMDS.has(cmd)) {
          while (i < src.length && src[i] === ' ') i++;
          if (i < src.length) {
            const delim = src[i] === '\\' ? readGroup(src, i) : { content: src[i]!, next: i + 1 };
            i = delim.next;
            if (delim.content !== '.') {
              const resolved = delim.content.startsWith('\\')
                ? (DELIMITER_SYMBOLS[delim.content.slice(1)] ?? LATEX_SYMBOLS[delim.content.slice(1)] ?? delim.content.slice(1))
                : delim.content;
              atom = ommlRun(resolved, style);
            }
          }
        } else if (cmd === 'sum' || cmd === 'prod' || cmd === 'int' || cmd === 'iint' || cmd === 'oint') {
          const sym = LATEX_SYMBOLS[cmd] || cmd;
          let sub = '';
          let sup = '';
          for (let k = 0; k < 2; k++) {
            while (i < src.length && src[i] === ' ') i++;
            if (src[i] === '_' && !sub) {
              const g = readGroup(src, i + 1);
              sub = latexToOmmlInner(g.content, style);
              i = g.next;
            } else if (src[i] === '^' && !sup) {
              const g = readGroup(src, i + 1);
              sup = latexToOmmlInner(g.content, style);
              i = g.next;
            }
          }
          if (sub || sup) {
            const subHide = sub ? '' : '<m:subHide m:val="1"/>';
            const supHide = sup ? '' : '<m:supHide m:val="1"/>';
            atom = `<m:nary><m:naryPr><m:chr m:val="${sym}"/>${subHide}${supHide}</m:naryPr><m:sub>${sub}</m:sub><m:sup>${sup}</m:sup><m:e/></m:nary>`;
          } else {
            atom = ommlRun(sym, style);
          }
        } else if (LATEX_SYMBOLS[cmd]) {
          atom = ommlRun(LATEX_SYMBOLS[cmd]!, style);
        } else {
          atom = ommlRun(cmd, style, { normal: true });
        }
      }
    } else if (ch === '{') {
      const grp = readGroup(src, i);
      i = grp.next;
      atom = latexToOmmlInner(grp.content, style);
    } else if ((ch === '_' || ch === '^') && i + 1 < src.length) {
      // 前导上下标（如 `^2`、`{}_1^2`）
      atom = '';
    } else {
      let j = i + 1;
      if (/[0-9.]/.test(ch)) {
        while (j < src.length && /[0-9.]/.test(src[j]!)) j++;
      }
      atom = ommlRun(src.slice(i, j), style);
      i = j;
    }

    // 处理紧跟在原子后面的上下标 (_ / ^)，安全支持前导上下标与链式上下标（如 `a_1_2`）
    let curAtom = atom;
    let subXml = '';
    let supXml = '';
    const flushScripts = () => {
      if (!subXml && !supXml) return;
      const base = curAtom || ommlRun('\u200B', style);
      if (subXml && supXml) {
        curAtom = `<m:sSubSup><m:e>${base}</m:e><m:sub>${subXml}</m:sub><m:sup>${supXml}</m:sup></m:sSubSup>`;
      } else if (supXml) {
        curAtom = `<m:sSup><m:e>${base}</m:e><m:sup>${supXml}</m:sup></m:sSup>`;
      } else {
        curAtom = `<m:sSub><m:e>${base}</m:e><m:sub>${subXml}</m:sub></m:sSub>`;
      }
      subXml = '';
      supXml = '';
    };

    while (i < src.length) {
      let look = i;
      while (look < src.length && src[look] === ' ') look++;
      const nextCh = src[look];
      if (nextCh === '_') {
        if (subXml) flushScripts();
        const g = readGroup(src, look + 1);
        subXml = latexToOmmlInner(g.content, style);
        i = g.next;
      } else if (nextCh === '^') {
        if (supXml) flushScripts();
        const g = readGroup(src, look + 1);
        supXml = latexToOmmlInner(g.content, style);
        i = g.next;
      } else {
        break;
      }
    }
    flushScripts();

    if (curAtom) {
      parts.push(curAtom);
    }
  }

  return parts.join('');
}

/** 构造 PowerPoint `<mc:AlternateContent>` 原生公式节点（带纯文本 Fallback） */
export function buildPptxEquationXml(
  latex: string,
  fallbackPlain: string,
  style?: OmmlRunStyle,
): string {
  const inner = latexToOmmlInner(latex, style);
  const safeFallback = escapeXml(fallbackPlain || latex);
  return (
    `<mc:AlternateContent xmlns:mc="${MC_NS}">` +
    `<mc:Choice xmlns:a14="${A14_NS}" Requires="a14">` +
    `<a14:m><m:oMathPara xmlns:m="${M_NS}"><m:oMath>${inner}</m:oMath></m:oMathPara></a14:m>` +
    `</mc:Choice>` +
    `<mc:Fallback><a:r>${buildMathRPr(style, { italic: false })}<a:t>${safeFallback}</a:t></a:r></mc:Fallback>` +
    `</mc:AlternateContent>`
  );
}

export interface FormulaTokenEntry {
  marker: string;
  latex: string;
  fallback: string;
}

/** 区分真正的行内数学公式与货币/普通英文短语 */
function isLikelyInlineMath(raw: string): boolean {
  if (!raw) return false;
  // 纯数字或货币金额（如 `$100$`、`$3.50$`、`$1,000$`、`$50k$`）
  if (/^\d+(?:[.,]\d+)*(?:[kKmMbB%])?$/.test(raw)) return false;
  // 包含 LaTeX 命令、上下标、花括号或常见数学运算符/符号
  if (/[\\^_{}=<>+\-*/|±×÷·≤≥≠≈∈∉⊂⊆∪∩→←⇒⇔∑∏∫∂∇∞α-ωΑ-Ω]/.test(raw)) return true;
  // 单个数学变量或短函数调用（如 `x`、`N`、`f(x)`、`O(n)`）
  if (/^[A-Za-z][A-Za-z0-9']*(?:\([^)]*\))?$/.test(raw) && raw.length <= 12) return true;
  // 短变量列表（如 `x, y`）
  if (/^[A-Za-z](?:\s*,\s*[A-Za-z]){1,4}$/.test(raw)) return true;
  return false;
}

/**
 * 将文本中的 `$...$` / `$$...$$` 替换为唯一占位符 `⟦OMML_k⟧` 并记录公式表，
 * 供 pptxgenjs 正常排版后，再在 `.pptx` zip 阶段替换为原生 PowerPoint `<a14:m>` 公式。
 */
export function extractFormulasForPptx(
  text: string,
  registry: FormulaTokenEntry[],
  fallbackConverter: (raw: string) => string,
): string {
  if (!text.includes('$')) return text;

  let out = '';
  let i = 0;

  const registerFormula = (raw: string): string => {
    const idx = registry.length;
    const marker = `⟦OMML_${idx}⟧`;
    registry.push({
      marker,
      latex: raw,
      fallback: fallbackConverter(raw),
    });
    return marker;
  };

  while (i < text.length) {
    if (text[i] === '\\' && text[i + 1] === '$') {
      out += '\\$';
      i += 2;
      continue;
    }
    if (text[i] !== '$') {
      out += text[i]!;
      i += 1;
      continue;
    }

    // 块级公式 `$$...$$`
    if (text[i + 1] === '$') {
      let close = text.indexOf('$$', i + 2);
      while (close !== -1 && text[close - 1] === '\\') {
        close = text.indexOf('$$', close + 2);
      }
      if (close !== -1) {
        const raw = text.slice(i + 2, close).trim();
        if (raw) {
          out += registerFormula(raw);
          i = close + 2;
          continue;
        }
      }
      out += '$$';
      i += 2;
      continue;
    }

    // 行内公式 `$...$`：开 `$` 后不可为空白，闭 `$` 前不可为空白且后不可紧跟数字
    const afterOpen = text[i + 1];
    if (!afterOpen || /\s/.test(afterOpen) || afterOpen === '$') {
      out += '$';
      i += 1;
      continue;
    }

    let close = -1;
    for (let j = i + 1; j < text.length; j++) {
      const ch = text[j]!;
      if (ch === '\n' || ch === '\r') break;
      if (ch === '\\' && j + 1 < text.length) {
        j += 1;
        continue;
      }
      if (ch === '$') {
        const prevCh = text[j - 1]!;
        const nextCh = text[j + 1];
        if (!/\s/.test(prevCh) && !(nextCh && /[0-9$]/.test(nextCh))) {
          close = j;
        }
        break;
      }
    }

    if (close !== -1) {
      const raw = text.slice(i + 1, close).trim();
      if (isLikelyInlineMath(raw)) {
        out += registerFormula(raw);
        i = close + 1;
        continue;
      }
    }

    out += '$';
    i += 1;
  }

  return out;
}

const SLIDE_RUN_PATTERN = /<a:r>((?:(?!<\/a:r>)[\s\S])*?)<a:t(\s[^>]*)?>([\s\S]*?)<\/a:t><\/a:r>/g;

/**
 * 对 pptxgenjs 生成的 `.pptx` ArrayBuffer 执行后处理：
 * 扫描所有 `ppt/slides/slide*.xml`，将包含 `⟦OMML_k⟧` 的 `<a:r>` 替换为原生 OMML 公式 XML。
 */
export async function injectOmmlIntoPptxBuffer(
  buffer: ArrayBuffer,
  registry: FormulaTokenEntry[],
): Promise<Blob> {
  if (registry.length === 0) {
    return new Blob([buffer], {
      type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    });
  }
  const zip = await JSZip.loadAsync(buffer);
  const slidePaths = Object.keys(zip.files).filter((p) => /^ppt\/slides\/slide\d+\.xml$/i.test(p));
  const lookup = new Map(registry.map((e) => [e.marker, e]));

  for (const path of slidePaths) {
    const file = zip.file(path);
    if (!file) continue;
    let xml = await file.async('string');
    if (!xml.includes('⟦OMML_')) continue;

    // 匹配包含至少一个 ⟦OMML_n⟧ 的单个 <a:r>...</a:r>（支持 <a:t xml:space="preserve"> 且绝不跨越 </a:r>）
    xml = xml.replace(
      SLIDE_RUN_PATTERN,
      (full, rPrPart: string, tAttrs: string | undefined, textBody: string) => {
        if (!textBody.includes('⟦OMML_')) return full;
        const style = parseRunStyleFromRPr(rPrPart);
        const segments = textBody.split(/(⟦OMML_\d+⟧)/g).filter(Boolean);
        return segments
          .map((seg) => {
            const entry = lookup.get(seg);
            if (entry) return buildPptxEquationXml(entry.latex, entry.fallback, style);
            const attr = tAttrs ?? (/^\s|\s$/.test(seg) ? ' xml:space="preserve"' : '');
            return `<a:r>${rPrPart}<a:t${attr}>${seg}</a:t></a:r>`;
          })
          .join('');
      },
    );

    zip.file(path, xml);
  }

  return zip.generateAsync({
    type: 'blob',
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  });
}
