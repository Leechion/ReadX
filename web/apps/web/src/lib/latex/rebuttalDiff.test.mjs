import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildRebuttalSkeletonLatex,
  formatLatexdiffMarkup,
  parseReviewerComments,
} from './rebuttalDiff.ts';

test('parseReviewerComments splits multi-reviewer numbered and bulleted points', () => {
  const raw = `
Reviewer #1:
1. Clarification on sparse-view sampling geometry is needed.
2. Please compare against FDK-Net on AAPM.

Reviewer 2
- Computational runtime overhead should be reported.
`;
  const parsed = parseReviewerComments(raw);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].reviewer, 'Reviewer #1');
  assert.equal(parsed[1].id, 'Q2');
  assert.equal(parsed[2].reviewer, 'Reviewer 2');
  assert.match(parsed[2].text, /Computational runtime/);
});

test('formatLatexdiffMarkup emits DIFadd and DIFdel commands', () => {
  const out = formatLatexdiffMarkup([
    { kind: 'context', text: '\\section{Intro}' },
    { kind: 'del', text: 'Old sentence.' },
    { kind: 'add', text: 'Improved sentence.' },
  ]);
  assert.equal(out, '\\section{Intro}\n\\DIFdel{Old sentence.}\n\\DIFadd{Improved sentence.}');
});

test('buildRebuttalSkeletonLatex generates structured Response to Reviewers TeX', () => {
  const pts = parseReviewerComments('Reviewer 1:\n1. Add ablation 100% metrics.');
  const tex = buildRebuttalSkeletonLatex(pts, 'CBCT Diffusion');
  assert.match(tex, /\\section\*\{Response to Reviewers\}/);
  assert.match(tex, /\\subsection\*\{Reviewer 1\}/);
  assert.match(tex, /100\\% metrics/);
});
