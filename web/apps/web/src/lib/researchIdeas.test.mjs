import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildQuickIdeaEvidence,
  filterResearchIdeas,
  formatIdeaChecklistMarkdown,
  formatIdeaLatexDraft,
} from './researchIdeas.ts';

const SAMPLE_IDEA = {
  id: 'idea-1',
  question: 'Can sparse-view CBCT artifact reduction generalize across scanners?',
  observation: 'Residual FDK streaking dominates at 60 views.',
  hypothesis: 'Dual-domain sinogram-image consistency reduces domain shift.',
  method: 'Condition diffusion prior on scanner geometry embeddings.',
  experiment: 'Evaluate PSNR/SSIM on AAPM Low Dose CT\nCompare 60 vs 120 views',
  status: 'Planned',
  evidence: [
    {
      id: 'ev-1',
      paperKey: 'fdk-2025',
      paperTitle: 'FDK Reconstruction Revisited',
      origin: '论文原文',
      page: 4,
      excerpt: 'Angular undersampling induces prominent streak artifacts.',
      verifiedAt: '2026-11-29T10:00:00Z',
    },
  ],
  createdAt: '2026-11-29T10:00:00Z',
  updatedAt: '2026-11-29T10:00:00Z',
};

test('filterResearchIdeas filters by status and evidence text', () => {
  assert.equal(filterResearchIdeas([SAMPLE_IDEA], 'Planned', '').length, 1);
  assert.equal(filterResearchIdeas([SAMPLE_IDEA], 'Running', '').length, 0);
  assert.equal(filterResearchIdeas([SAMPLE_IDEA], '', 'sinogram').length, 1);
  assert.equal(filterResearchIdeas([SAMPLE_IDEA], '', 'Revisited').length, 1);
});

test('formatIdeaChecklistMarkdown generates checklist and evidence lines', () => {
  const md = formatIdeaChecklistMarkdown(SAMPLE_IDEA);
  assert.match(md, /## Can sparse-view CBCT/);
  assert.match(md, /- \[ \] Evaluate PSNR\/SSIM on AAPM Low Dose CT/);
  assert.match(md, /\[论文原文\] FDK Reconstruction Revisited P4/);
});

test('formatIdeaLatexDraft includes escaped paragraphs and citations', () => {
  const tex = formatIdeaLatexDraft({
    ...SAMPLE_IDEA,
    question: 'Can ~20% doses & {x_i}^2 generalize via \\prior?',
  });
  assert.ok(
    tex.includes(
      '\\section{Can \\textasciitilde{}20\\% doses \\& \\{x\\_i\\}\\textasciicircum{}2 generalize via \\textbackslash{}prior?}',
    ),
  );
  assert.match(tex, /~\\cite\{fdk-2025\}/);
});

test('buildQuickIdeaEvidence selects origin based on verbatim length & page', () => {
  const verbatim = buildQuickIdeaEvidence({
    paperKey: 'p1',
    paperTitle: 'Paper 1',
    page: 2,
    excerpt: 'Long enough verbatim quote from PDF',
  });
  assert.equal(verbatim.origin, '论文原文');

  const shortNote = buildQuickIdeaEvidence({
    paperKey: 'p1',
    paperTitle: 'Paper 1',
    page: 2,
    excerpt: 'short',
  });
  assert.equal(shortNote.origin, '个人笔记');
});
