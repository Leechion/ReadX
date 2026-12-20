import type { DiffLine } from './lineDiff';

export interface ReviewerPoint {
  id: string;
  reviewer: string;
  text: string;
}

export function formatLatexdiffMarkup(lines: DiffLine[]): string {
  return lines
    .map((line) => {
      if (line.kind === 'add') return `\\DIFadd{${line.text}}`;
      if (line.kind === 'del') return `\\DIFdel{${line.text}}`;
      return line.text;
    })
    .join('\n');
}

export function parseReviewerComments(rawText: string): ReviewerPoint[] {
  const clean = rawText.replace(/\r\n/g, '\n').trim();
  if (!clean) return [];

  const points: ReviewerPoint[] = [];
  let currentReviewer = 'Reviewer 1';
  let buffer: string[] = [];

  const flush = () => {
    const joined = buffer.join(' ').replace(/\s+/g, ' ').trim();
    if (joined) {
      points.push({
        id: `Q${points.length + 1}`,
        reviewer: currentReviewer,
        text: joined,
      });
    }
    buffer = [];
  };

  for (const rawLine of clean.split('\n')) {
    const line = rawLine.trim();
    const reviewerHeading = /^(?:#{1,3}\s*)?(?:\*\*)?(Reviewer\s*#?\s*\d+|R\d+|审稿人\s*#?\s*\d+|Meta-?Reviewer|AE)(?:\*\*)?[:：\s]*$/i.exec(line);
    if (reviewerHeading) {
      flush();
      currentReviewer = reviewerHeading[1]!.replace(/\s+/g, ' ').trim();
      continue;
    }

    if (!line) {
      flush();
      continue;
    }

    const bulletMatch = /^(?:[-*•]|\d+[.)、]|(?:Q|Comment|Concern|Point|Issue)\s*#?\d+[:.)：\s-])\s*(.+)$/i.exec(line);
    if (bulletMatch) {
      flush();
      buffer.push(bulletMatch[1]!.trim());
      continue;
    }

    buffer.push(line);
  }
  flush();
  return points;
}

function escapeTex(text: string): string {
  return text
    .replaceAll('\\', '\\textbackslash{}')
    .replaceAll('&', '\\&')
    .replaceAll('%', '\\%')
    .replaceAll('$', '\\$')
    .replaceAll('#', '\\#')
    .replaceAll('_', '\\_');
}

export function buildRebuttalSkeletonLatex(points: ReviewerPoint[], projectTitle: string): string {
  const byReviewer = new Map<string, ReviewerPoint[]>();
  for (const point of points) {
    const list = byReviewer.get(point.reviewer) ?? [];
    list.push(point);
    byReviewer.set(point.reviewer, list);
  }

  const sections: string[] = [
    `% Response to Reviewers for: ${projectTitle || 'Manuscript'}`,
    '\\section*{Response to Reviewers}',
    '',
    'We sincerely thank the editors and all reviewers for their constructive and insightful feedback. Below we provide point-by-point responses to every comment.',
    '',
  ];

  for (const [reviewer, items] of byReviewer) {
    sections.push(`\\subsection*{${escapeTex(reviewer)}}`);
    items.forEach((item, index) => {
      sections.push('');
      sections.push(`\\paragraph{Comment ${index + 1}.} \\textit{${escapeTex(item.text)}}`);
      sections.push('');
      sections.push('\\textbf{Response:} TODO: Address this comment with supporting quantitative results or manuscript revisions (see Section~\\ref{sec:method}).');
    });
    sections.push('');
  }

  return sections.join('\n');
}

export function buildRebuttalPrompt(
  points: ReviewerPoint[],
  projectTitle: string,
  filePath: string,
): string {
  const formatted = points
    .map((p, idx) => `${idx + 1}. [${p.reviewer} · ${p.id}] ${p.text}`)
    .join('\n');
  return [
    `请根据当前 LaTeX 项目《${projectTitle}》（主/当前文件 ${filePath}）以及我勾选的参考文献，为以下审稿意见撰写专业、礼貌、有实验与理论依据的逐条 LaTeX Rebuttal 回复。`,
    '输出要求：直接给出可编译的 `\\section*{Response to Reviewers}` LaTeX 正文，每条先用 `\\paragraph{Comment ...}` 简述问题，再给出 `\\textbf{Response:}` 与对应的修改位置说明。',
    '',
    formatted,
  ].join('\n');
}
