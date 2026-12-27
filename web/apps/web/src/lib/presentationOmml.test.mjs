import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

// Resolve extensionless relative `.ts` imports directly under Node >= 22.18 / 24 native TS stripping.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.[a-z]+$/i.test(specifier) &&
      context.parentURL?.startsWith('file:')
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const tsPath = path.resolve(parentDir, `${specifier}.ts`);
      if (existsSync(tsPath)) {
        return { url: pathToFileURL(tsPath).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

const JSZipModule = await import('jszip');
const JSZip = JSZipModule.default ?? JSZipModule;

const {
  buildPptxEquationXml,
  extractFormulasForPptx,
  injectOmmlIntoPptxBuffer,
  latexToOmmlInner,
} = await import('./presentationOmml.ts');

const {
  buildReadingDeck,
  latexToText,
  splitFontRuns,
} = await import('./presentation.ts');

const {
  auditDeckLayout,
  autoFixDeckLayout,
} = await import('./presentationLayoutAudit.ts');

const { createDeckScenes, DEFAULT_PRESENTATION_THEME } = await import('./presentationDesign.ts');

/** Minimal well-formed XML tag stack verifier for slide XML fragments. */
function assertWellFormedXml(xml) {
  const withoutDecl = xml.replace(/<\?xml[\s\S]*?\?>/g, '').replace(/<!--[\s\S]*?-->/g, '');
  const tagRe = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[^<>]*?)?)(\/?)>/g;
  const stack = [];
  let match;
  while ((match = tagRe.exec(withoutDecl)) !== null) {
    const [, isClose, name, , isSelfClose] = match;
    if (isSelfClose === '/') continue;
    if (isClose === '/') {
      const top = stack.pop();
      assert.equal(top, name, `Mismatched closing tag </${name}> (expected </${top}>)`);
    } else {
      stack.push(name);
    }
  }
  assert.deepEqual(stack, [], `Unclosed XML tags: ${stack.join(', ')}`);
}

test('extractFormulasForPptx extracts genuine LaTeX and ignores currency phrases', () => {
  const registry = [];
  const text = '公式 $E=mc^2$ 与 $\\frac{a+b}{c}$ 以及 $$\\sum_{i=1}^n x_i$$';
  const tokenized = extractFormulasForPptx(text, registry, latexToText);

  assert.equal(tokenized, '公式 ⟦OMML_0⟧ 与 ⟦OMML_1⟧ 以及 ⟦OMML_2⟧');
  assert.equal(registry.length, 3);
  assert.equal(registry[0].latex, 'E=mc^2');
  assert.equal(registry[1].latex, '\\frac{a+b}{c}');
  assert.equal(registry[2].latex, '\\sum_{i=1}^n x_i');

  const currencyCases = [
    'It costs $100 and $200 per GPU.',
    'Price is $100$ right now.',
    'Range is $50-$60 for training.',
    'Budget $100 USD and $200 USD total.',
    'Only $100 and $200$ remain.',
  ];
  for (const sample of currencyCases) {
    const reg = [];
    const out = extractFormulasForPptx(sample, reg, latexToText);
    assert.equal(out, sample, `Currency text must remain untouched: ${sample}`);
    assert.equal(reg.length, 0, `No formulas should be extracted from: ${sample}`);
  }

  const mixedReg = [];
  const mixed = extractFormulasForPptx('Budget $100 and $200, loss $L_2 = \\alpha x^2$.', mixedReg, latexToText);
  assert.equal(mixed, 'Budget $100 and $200, loss ⟦OMML_0⟧.');
  assert.equal(mixedReg.length, 1);
  assert.equal(mixedReg[0].latex, 'L_2 = \\alpha x^2');
});

test('latexToOmmlInner & buildPptxEquationXml handle styling, limits, delimiters, leading & chained scripts', () => {
  const style = {
    sz: '1800',
    solidFillXml: '<a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>',
  };

  // oMathPara wrapper + style inheritance
  const eqXml = buildPptxEquationXml('E=mc^2', 'E=mc²', style);
  assert.match(eqXml, /<a14:m><m:oMathPara xmlns:m="[^"]+"><m:oMath>[\s\S]+<\/m:oMath><\/m:oMathPara><\/a14:m>/);
  assert.match(eqXml, /sz="1800"/);
  assert.match(eqXml, /<a:solidFill><a:srgbClr val="FFFFFF"\/><\/a:solidFill>/);
  assertWellFormedXml(eqXml);

  // \text, \mathrm, \mathbf upright / bold flags
  const styled = latexToOmmlInner('\\text{loss} + \\mathrm{ReLU} + \\mathbf{W}', style);
  assert.match(styled, /<m:rPr><m:nor\/><\/m:rPr><a:rPr[^>]*i="0"[^>]*>[\s\S]*?<m:t>loss<\/m:t>/);
  assert.match(styled, /<m:rPr><m:nor\/><\/m:rPr><a:rPr[^>]*i="0"[^>]*>[\s\S]*?<m:t>ReLU<\/m:t>/);
  assert.match(styled, /<m:rPr><m:nor\/><\/m:rPr><a:rPr[^>]*b="1"[^>]*i="0"[^>]*>[\s\S]*?<m:t>W<\/m:t>/);

  // \sum / \prod / \int missing upper or lower limit hides placeholder
  const sumOnlySub = latexToOmmlInner('\\sum_{i=1} x_i', style);
  assert.match(sumOnlySub, /<m:supHide m:val="1"\/>/);
  assert.doesNotMatch(sumOnlySub, /<m:subHide/);

  const prodOnlySup = latexToOmmlInner('\\prod^{n} x_i', style);
  assert.match(prodOnlySup, /<m:subHide m:val="1"\/>/);
  assert.doesNotMatch(prodOnlySup, /<m:supHide/);

  const intBoth = latexToOmmlInner('\\int_{0}^{\\infty} f(x)', style);
  assert.doesNotMatch(intBoth, /<m:subHide/);
  assert.doesNotMatch(intBoth, /<m:supHide/);

  // \left\langle / \right\rangle delimiters
  const innerProd = latexToOmmlInner('\\left\\langle x, y \\right\\rangle', style);
  assert.match(innerProd, /<m:t>⟨<\/m:t>/);
  assert.match(innerProd, /<m:t>⟩<\/m:t>/);
  assert.doesNotMatch(innerProd, /<m:t>langle<\/m:t>/);

  // Leading scripts `^2` and `{}_1^2`
  const leadSup = latexToOmmlInner('^2 x', style);
  assert.match(leadSup, /<m:sSup><m:e><m:r>[\s\S]*?<\/m:r><\/m:e><m:sup>[\s\S]*?<m:t>2<\/m:t>/);
  const preScript = latexToOmmlInner('{}_1^2 X', style);
  assert.match(preScript, /<m:sSubSup><m:e><m:r>[\s\S]*?<\/m:r><\/m:e><m:sub>[\s\S]*?<m:t>1<\/m:t>[\s\S]*?<m:sup>[\s\S]*?<m:t>2<\/m:t>/);

  // Chained subscripts `a_1_2`
  const chained = latexToOmmlInner('a_1_2', style);
  assert.match(chained, /<m:sSub><m:e><m:sSub><m:e>[\s\S]*?<m:t>a<\/m:t>[\s\S]*?<m:sub>[\s\S]*?<m:t>1<\/m:t>[\s\S]*?<\/m:sSub><\/m:e><m:sub>[\s\S]*?<m:t>2<\/m:t>/);
});

test('splitFontRuns preserves ⟦OMML_k⟧ as intact single runs alongside numbers and CJK', () => {
  const runs = splitFontRuns('损失 3.5% 与 ⟦OMML_0⟧ 及 ⟦OMML_12⟧ 共 42 项');
  const texts = runs.map((r) => r.text);

  assert.ok(texts.includes('⟦OMML_0⟧'), `Expected intact ⟦OMML_0⟧ in ${JSON.stringify(texts)}`);
  assert.ok(texts.includes('⟦OMML_12⟧'), `Expected intact ⟦OMML_12⟧ in ${JSON.stringify(texts)}`);
  assert.equal(texts.join(''), '损失 3.5% 与 ⟦OMML_0⟧ 及 ⟦OMML_12⟧ 共 42 项');

  const numRun = runs.find((r) => r.text === '3.5%');
  assert.equal(numRun?.options?.fontFace, 'Times New Roman');
  const cjkRun = runs.find((r) => r.text === '损失 ');
  assert.equal(cjkRun?.options?.fontFace, 'Microsoft YaHei');
});

test('buildReadingDeck cleans formulas for SVG preview and preserves $...$ when preserveLatex is true', () => {
  const input = {
    document: {
      id: 'doc-1',
      key: 'doc-1',
      title: 'Test Paper',
      authors: ['Alice'],
      year: 2025,
      venue: 'CVPR',
      doi: '',
      url: '',
      status: 'done',
      pdfPath: '',
      addedAt: '',
      updatedAt: '',
    },
    entries: {
      method: {
        kind: 'method',
        value: '',
        narrative: '## 核心公式\n- 损失函数为 $E=mc^2$ 与 $\\frac{a+b}{c}$，训练开销 $100 and $200。',
      },
    },
    analyses: [],
    visuals: [],
  };

  const previewScenes = buildReadingDeck(input);
  const previewTexts = previewScenes
    .flatMap((s) => s.nodes)
    .filter((n) => n.kind === 'text')
    .map((n) => n.text)
    .join('\n');

  assert.doesNotMatch(previewTexts, /\\frac/);
  assert.doesNotMatch(previewTexts, /\$E=mc\^2\$/);
  assert.match(previewTexts, /E=mc²/);
  assert.match(previewTexts, /\$100 and \$200/);

  const exportScenes = buildReadingDeck({ ...input, preserveLatex: true });
  const exportTexts = exportScenes
    .flatMap((s) => s.nodes)
    .filter((n) => n.kind === 'text')
    .map((n) => n.text)
    .join('\n');

  assert.match(exportTexts, /\$E=mc\^2\$/);
  assert.match(exportTexts, /\$\\frac\{a\+b\}\{c\}\$/);
});

test('injectOmmlIntoPptxBuffer handles xml:space="preserve", does not cross </a:r>, inherits style, and yields valid XML', async () => {
  const registry = [];
  const t1 = extractFormulasForPptx('前缀 $E=mc^2$ 后缀', registry, latexToText);
  const t2 = extractFormulasForPptx('$$\\sum_{i=1}^n \\frac{x_i}{n}$$', registry, latexToText);

  const slideXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
    '<p:cSld><p:spTree><p:sp><p:txBody><a:bodyPr/><a:lstStyle/>' +
    '<a:p>' +
    '<a:r><a:rPr lang="en-US" sz="1200"/><a:t/></a:r>' +
    `<a:r><a:rPr lang="en-US" sz="1800" dirty="0"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:latin typeface="Microsoft YaHei"/></a:rPr><a:t xml:space="preserve">${t1}</a:t></a:r>` +
    '</a:p>' +
    '<a:p>' +
    `<a:r><a:rPr lang="en-US" sz="1600" dirty="0"><a:solidFill><a:srgbClr val="21342C"/></a:solidFill></a:rPr><a:t>${t2}</a:t></a:r>` +
    '</a:p>' +
    '</p:txBody></p:sp></p:spTree></p:cSld></p:sld>';

  const zip = new JSZip();
  zip.file('ppt/slides/slide1.xml', slideXml);
  const inputBuffer = await zip.generateAsync({ type: 'arraybuffer' });

  const patchedBlob = await injectOmmlIntoPptxBuffer(inputBuffer, registry);
  const patchedBuffer = await patchedBlob.arrayBuffer();
  const outZip = await JSZip.loadAsync(patchedBuffer);
  const outXml = await outZip.file('ppt/slides/slide1.xml').async('string');

  assertWellFormedXml(outXml);
  assert.doesNotMatch(outXml, /⟦OMML_/, 'Zero leftover ⟦OMML_ tokens allowed');
  // Empty run before the formula run must remain intact and untouched
  assert.match(outXml, /<a:r><a:rPr lang="en-US" sz="1200"\/><a:t\/><\/a:r>/);
  // Surrounding text segments preserved with xml:space="preserve"
  assert.match(outXml, /<a:t xml:space="preserve">前缀 <\/a:t>/);
  assert.match(outXml, /<a:t xml:space="preserve"> 后缀<\/a:t>/);
  // Both equations wrapped in <a14:m><m:oMathPara><m:oMath>
  assert.equal((outXml.match(/<a14:m><m:oMathPara /g) ?? []).length, 2);
  // Inherited sz and solidFill for both dark & light themes
  assert.match(outXml, /<m:r><a:rPr lang="en-US" sz="1800" i="1"><a:solidFill><a:srgbClr val="FFFFFF"\/><\/a:solidFill>/);
  assert.match(outXml, /<m:r><a:rPr lang="en-US" sz="1600" i="1"><a:solidFill><a:srgbClr val="21342C"\/><\/a:solidFill>/);
});

test('auditDeckLayout & autoFixDeckLayout preserve 86pt cover year & 150pt divider watermark, update lineHeight, and resolve two-column overlaps', () => {
  // 1) Cover year (86pt, y+h=7.48) and 150pt section divider watermark
  const decorativeScenes = [
    {
      id: 'cover',
      title: 'Cover',
      label: '封面',
      background: '173D32',
      notes: '',
      nodes: [
        {
          kind: 'text',
          x: 0.95, y: 1.7, w: 11.5, h: 1.4,
          text: 'Paper Title',
          lines: ['Paper Title'],
          fontSize: 40,
          lineHeight: (40 / 72) * 1.18,
          bold: true,
          color: 'FFFFFF',
          align: 'left',
        },
        {
          kind: 'text',
          x: 8.9, y: 6.22, w: 3.9, h: 1.26,
          text: '2025',
          lines: ['2025'],
          fontSize: 86,
          lineHeight: (86 / 72) * 1.18,
          bold: true,
          color: '3A5E53',
          align: 'right',
        },
      ],
    },
    {
      id: 'divider-0',
      title: '方法设计',
      label: '方法设计',
      background: '173D32',
      notes: '',
      nodes: [
        {
          kind: 'text',
          x: 8.6, y: 1.15, w: 4.05, h: 3.1,
          text: '01',
          lines: ['01'],
          fontSize: 150,
          lineHeight: (150 / 72) * 1.18,
          bold: true,
          color: '3A5E53',
          align: 'right',
        },
        {
          kind: 'text',
          x: 0.95, y: 2.5, w: 8.0, h: 1.0,
          text: '方法设计',
          lines: ['方法设计'],
          fontSize: 38,
          lineHeight: (38 / 72) * 1.18,
          bold: true,
          color: 'FFFFFF',
          align: 'left',
        },
      ],
    },
  ];

  const decoAudit = auditDeckLayout(decorativeScenes);
  assert.equal(decoAudit.errorCount, 0, `Unexpected watermark audit errors: ${JSON.stringify(decoAudit.issues)}`);
  assert.equal(decoAudit.passed, true);

  const decoFix = autoFixDeckLayout(decorativeScenes);
  assert.equal(decoFix.fixedCount, 0);
  assert.equal(decoFix.scenes[0].nodes[1].fontSize, 86);
  assert.equal(decoFix.scenes[0].nodes[1].h, 1.26);
  assert.equal(decoFix.scenes[1].nodes[0].fontSize, 150);
  assert.equal(decoFix.scenes[1].nodes[0].h, 3.1);

  // Also verify real createDeckScenes output passes cleanly
  const generatedScenes = createDeckScenes(
    {
      id: 'd1', key: 'd1', title: 'Adaptive CBCT Reconstruction',
      authors: ['Alice'], year: 2025, venue: 'MICCAI',
      doi: '', url: '', status: 'done', pdfPath: '', addedAt: '', updatedAt: '',
    },
    [
      { section: 'motivation', title: '研究动机', bullets: ['临床低剂量需求迫切', '稀疏视角导致伪影'] },
      { section: 'method', title: '核心方法', bullets: ['引入隐式神经场建模', '联合正则约束收敛'] },
    ],
    DEFAULT_PRESENTATION_THEME,
  );
  const genFix = autoFixDeckLayout(generatedScenes);
  const genAudit = auditDeckLayout(genFix.scenes);
  assert.equal(genAudit.errorCount, 0, `Generated deck should pass audit: ${JSON.stringify(genAudit.issues)}`);

  // 2) Real overflow shrinks fontSize AND updates lineHeight to (newFontSize / 72) * 1.18
  const longText = '这是一段很长的实验结论描述，用于验证真实文本框溢出时，自动排版引擎会同步缩小字号与行高，从而消除溢出。'.repeat(2);
  const overflowScene = [{
    id: 'overflow-1',
    title: 'Overflow Test',
    label: '测试',
    background: 'FFFFFF',
    notes: '',
    nodes: [{
      kind: 'text',
      x: 0.68, y: 2.0, w: 4.5, h: 1.1,
      text: longText,
      lines: [longText],
      fontSize: 22,
      lineHeight: (22 / 72) * 1.18,
      bold: false,
      color: '21342C',
      align: 'left',
    }],
  }];

  const beforeOverflow = auditDeckLayout(overflowScene);
  assert.ok(beforeOverflow.issues.some((i) => i.kind === 'overflow'));
  const fixedOverflow = autoFixDeckLayout(overflowScene);
  const fixedNode = fixedOverflow.scenes[0].nodes[0];
  assert.ok(fixedNode.fontSize < 22, 'fontSize should shrink on overflow');
  assert.ok(
    Math.abs(fixedNode.lineHeight - (fixedNode.fontSize / 72) * 1.18) < 1e-6,
    `lineHeight (${fixedNode.lineHeight}) should match (fontSize / 72) * 1.18`,
  );
  const afterOverflow = auditDeckLayout(fixedOverflow.scenes);
  assert.equal(afterOverflow.errorCount, 0, `Overflow should be resolved: ${JSON.stringify(afterOverflow.issues)}`);

  // 3) Two-column overlap: Left-Top (y=2.0..3.5), Right-Top (y=2.2..3.2), Left-Bottom (y=3.0..4.2)
  const twoColScene = [{
    id: 'two-col',
    title: 'Two Column Overlap',
    label: '双栏',
    background: 'FFFFFF',
    notes: '',
    nodes: [
      {
        kind: 'text',
        x: 0.68, y: 2.0, w: 5.2, h: 1.5,
        text: '左栏上方内容',
        lines: ['左栏上方内容'],
        fontSize: 16,
        lineHeight: (16 / 72) * 1.18,
        bold: false,
        color: '21342C',
        align: 'left',
      },
      {
        kind: 'text',
        x: 6.8, y: 2.2, w: 5.2, h: 1.0,
        text: '右栏上方内容',
        lines: ['右栏上方内容'],
        fontSize: 16,
        lineHeight: (16 / 72) * 1.18,
        bold: false,
        color: '21342C',
        align: 'left',
      },
      {
        kind: 'text',
        x: 0.68, y: 3.0, w: 5.2, h: 1.2,
        text: '左栏下方内容（与左栏上方重叠）',
        lines: ['左栏下方内容（与左栏上方重叠）'],
        fontSize: 16,
        lineHeight: (16 / 72) * 1.18,
        bold: false,
        color: '21342C',
        align: 'left',
      },
    ],
  }];

  const beforeTwoCol = auditDeckLayout(twoColScene);
  assert.ok(beforeTwoCol.issues.some((i) => i.kind === 'overlap'));
  const fixedTwoCol = autoFixDeckLayout(twoColScene);
  const leftTop = fixedTwoCol.scenes[0].nodes[0];
  const leftBottom = fixedTwoCol.scenes[0].nodes[2];
  assert.ok(leftBottom.y >= leftTop.y + leftTop.h, `Expected leftBottom.y (${leftBottom.y}) >= leftTop bottom (${leftTop.y + leftTop.h})`);
  const afterTwoCol = auditDeckLayout(fixedTwoCol.scenes);
  assert.equal(afterTwoCol.errorCount, 0, `Two-column overlap should be resolved: ${JSON.stringify(afterTwoCol.issues)}`);
});
