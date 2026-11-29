export interface BenchmarkField {
  k: string;
  v: string;
  page?: number;
  excerpt?: string;
}

export interface BenchmarkDoc {
  id: string;
  key: string;
  title: string;
  year?: number | null;
}

export interface SotaBenchmarkRow {
  id: string;
  key: string;
  title: string;
  year: number | null;
  datasets: BenchmarkField[];
  methodSummary: BenchmarkField[];
  baselines: BenchmarkField[];
  metrics: BenchmarkField[];
  results: BenchmarkField[];
}

const DECLARED_UNKNOWN = new Set([
  '当前文本无法核实', '论文未说明', '论文中未说明', '论文中未找到', '未报告', '论文未报告',
  '论文未提及', '未提及', '原文未说明', '文中未提及', '论文中没有说明',
]);

function keepKnownFields(fields: BenchmarkField[] | undefined): BenchmarkField[] {
  if (!Array.isArray(fields)) return [];
  return fields.filter((field) => {
    const val = (field.v ?? '').trim();
    return Boolean(val) && !DECLARED_UNKNOWN.has(val);
  });
}

export function buildSotaRows(
  documents: BenchmarkDoc[],
  cardsByKey: Record<string, Record<string, BenchmarkField[]> | undefined>,
  options?: { query?: string; sortBy?: 'year' | 'title' | 'results'; descending?: boolean },
): SotaBenchmarkRow[] {
  const query = (options?.query ?? '').trim().toLowerCase();
  const rows: SotaBenchmarkRow[] = [];

  for (const doc of documents) {
    const groups = cardsByKey[doc.key];
    if (!groups) continue;
    const datasets = keepKnownFields(groups.dataset);
    const baselines = keepKnownFields(groups.baselines);
    const metrics = keepKnownFields(groups.metrics);
    const results = keepKnownFields(groups.results);
    const methodSummary = [
      ...keepKnownFields(groups.acquisition),
      ...keepKnownFields(groups.training),
      ...keepKnownFields(groups.loss),
    ].slice(0, 4);

    if (!datasets.length && !baselines.length && !metrics.length && !results.length && !methodSummary.length) {
      continue;
    }

    if (query) {
      const hay = [
        doc.title,
        doc.key,
        String(doc.year ?? ''),
        ...datasets.map((f) => `${f.k} ${f.v}`),
        ...methodSummary.map((f) => `${f.k} ${f.v}`),
        ...baselines.map((f) => `${f.k} ${f.v}`),
        ...metrics.map((f) => `${f.k} ${f.v}`),
        ...results.map((f) => `${f.k} ${f.v}`),
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(query)) continue;
    }

    rows.push({
      id: doc.id,
      key: doc.key,
      title: doc.title || doc.key,
      year: doc.year ?? null,
      datasets,
      methodSummary,
      baselines,
      metrics,
      results,
    });
  }

  const sortBy = options?.sortBy ?? 'year';
  const desc = options?.descending ?? true;
  rows.sort((a, b) => {
    let cmp = 0;
    if (sortBy === 'year') {
      cmp = (a.year ?? 0) - (b.year ?? 0);
    } else if (sortBy === 'results') {
      cmp = a.results.length - b.results.length;
    } else {
      cmp = a.title.localeCompare(b.title);
    }
    if (cmp === 0) cmp = a.title.localeCompare(b.title);
    return desc ? -cmp : cmp;
  });

  return rows;
}

function escapeLatexCell(value: string): string {
  return value
    .replaceAll('\\', '\\textbackslash{}')
    .replaceAll('&', '\\&')
    .replaceAll('%', '\\%')
    .replaceAll('$', '\\$')
    .replaceAll('#', '\\#')
    .replaceAll('_', '\\_')
    .replace(/\s+/g, ' ')
    .trim();
}

function summarizeFieldsForCell(fields: BenchmarkField[], maxItems = 3): string {
  if (!fields.length) return '--';
  const text = fields
    .slice(0, maxItems)
    .map((f) => (f.k ? `${f.k}: ${f.v}` : f.v))
    .join('; ');
  return escapeLatexCell(text.length > 140 ? `${text.slice(0, 137)}...` : text);
}

export function formatSotaBooktabsLatex(
  rows: SotaBenchmarkRow[],
  caption = 'Quantitative comparison of benchmarked methods across datasets and evaluation metrics.',
): string {
  const body = rows.map((row) => {
    const titleShort = escapeLatexCell(row.title.length > 48 ? `${row.title.slice(0, 45)}...` : row.title);
    const yearCell = row.year ? String(row.year) : '--';
    const dataCell = summarizeFieldsForCell(row.datasets, 2);
    const metricCell = summarizeFieldsForCell(row.metrics, 2);
    const resultCell = summarizeFieldsForCell(row.results, 3);
    return `  ${titleShort} \\cite{${row.key}} & ${yearCell} & ${dataCell} & ${metricCell} & ${resultCell} \\\\`;
  });

  return [
    '% Requires \\usepackage{booktabs}',
    '\\begin{table*}[t]',
    '  \\centering',
    `  \\caption{${escapeLatexCell(caption)}}`,
    '  \\label{tab:sota-benchmark}',
    '  \\begin{tabular}{p{4.2cm} c p{3.2cm} p{2.8cm} p{4.2cm}}',
    '    \\toprule',
    '    Method / Paper & Year & Dataset & Metrics & Key Results \\\\',
    '    \\midrule',
    ...(body.length ? body : ['    -- & -- & -- & -- & -- \\\\']),
    '    \\bottomrule',
    '  \\end{tabular}',
    '\\end{table*}',
  ].join('\n');
}
