import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSotaRows, formatSotaBooktabsLatex } from './sotaBenchmark.ts';

test('buildSotaRows aggregates ready papers, filters unknown values, and sorts by year', () => {
  const docs = [
    { id: '1', key: 'paper-a', title: 'Sparse-View CBCT Net', year: 2024 },
    { id: '2', key: 'paper-b', title: 'Dual-Domain Diffusion', year: 2026 },
    { id: '3', key: 'paper-empty', title: 'Not Extracted', year: 2025 },
  ];
  const cards = {
    'paper-a': {
      dataset: [{ k: 'Dataset', v: 'AAPM Low-Dose CT', page: 5 }],
      metrics: [{ k: 'Metric', v: 'PSNR / SSIM', page: 6 }],
      results: [{ k: 'PSNR', v: '38.4 dB', page: 6 }, { k: 'Note', v: '未提及' }],
    },
    'paper-b': {
      dataset: [{ k: 'Dataset', v: 'LIDC-IDRI', page: 4 }],
      metrics: [{ k: 'Metric', v: 'RMSE / SSIM', page: 5 }],
      results: [{ k: 'SSIM', v: '0.961', page: 7 }],
    },
  };

  const rows = buildSotaRows(docs, cards, { sortBy: 'year', descending: true });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].key, 'paper-b');
  assert.equal(rows[1].results.length, 1);

  const filtered = buildSotaRows(docs, cards, { query: 'AAPM' });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].key, 'paper-a');
});

test('formatSotaBooktabsLatex emits valid booktabs table with citations and escaped special chars', () => {
  const rows = buildSotaRows(
    [{ id: '1', key: 'k_1', title: '100% Fast & Accurate', year: 2026 }],
    {
      k_1: {
        dataset: [{ k: 'Benchmark', v: 'CT_50%' }],
        metrics: [{ k: 'Eval', v: 'PSNR' }],
        results: [{ k: 'Gain', v: '+2.1 dB' }],
      },
    },
  );
  const tex = formatSotaBooktabsLatex(rows);
  assert.match(tex, /\\toprule/);
  assert.match(tex, /\\midrule/);
  assert.match(tex, /\\bottomrule/);
  assert.match(tex, /\\cite\{k_1\}/);
  assert.match(tex, /100\\% Fast \\& Accurate/);
});
