import type { IdeaEvidence, IdeaEvidenceOrigin, IdeaStatus, ResearchIdea } from '../api/client';

export const IDEA_STATUS_ORDER: IdeaStatus[] = ['Idea', 'Planned', 'Running', 'Adopted', 'Rejected'];

export const IDEA_STATUS_META: Record<IdeaStatus, { label: string; badgeClass: string }> = {
  Idea: { label: '想法孵化', badgeClass: 'bg-surface-sunk text-ink-muted border-line' },
  Planned: { label: '待实验', badgeClass: 'bg-warn-soft text-warn border-warn/30' },
  Running: { label: '实验中', badgeClass: 'bg-accent-soft text-accent border-accent/30' },
  Adopted: { label: '已采纳', badgeClass: 'bg-good-soft text-good border-good/30' },
  Rejected: { label: '已否定', badgeClass: 'bg-bad-soft text-bad border-bad/30' },
};

export const IDEA_EVIDENCE_ORIGINS: IdeaEvidenceOrigin[] = ['论文原文', 'AI 解释', '研究建议', '个人笔记'];

export function filterResearchIdeas(
  ideas: ResearchIdea[],
  statusFilter: '' | IdeaStatus,
  query: string,
): ResearchIdea[] {
  const q = query.trim().toLowerCase();
  return ideas.filter((idea) => {
    if (statusFilter && idea.status !== statusFilter) return false;
    if (!q) return true;
    const evidenceText = (idea.evidence ?? [])
      .map((ev) => `${ev.paperTitle} ${ev.paperKey} ${ev.origin} ${ev.excerpt}`)
      .join(' ');
    return `${idea.question} ${idea.observation} ${idea.hypothesis} ${idea.method} ${idea.experiment} ${evidenceText}`
      .toLowerCase()
      .includes(q);
  });
}

export function formatIdeaChecklistMarkdown(idea: ResearchIdea): string {
  const statusLabel = IDEA_STATUS_META[idea.status]?.label ?? idea.status;
  const lines = [
    `## ${idea.question || '未命名研究想法'}`,
    `- 状态: ${statusLabel}`,
  ];
  if (idea.observation) lines.push(`- 关键观察: ${idea.observation}`);
  if (idea.hypothesis) lines.push(`- 研究假设: ${idea.hypothesis}`);
  if (idea.method) lines.push(`- 方法构想: ${idea.method}`);
  if (idea.experiment) {
    lines.push('', '### 验证实验清单');
    for (const row of idea.experiment.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) {
      lines.push(row.startsWith('- [') ? row : `- [ ] ${row.replace(/^[-*]\s*/, '')}`);
    }
  }
  if (idea.evidence?.length) {
    lines.push('', '### 支撑证据');
    for (const ev of idea.evidence) {
      const pageTag = ev.page ? ` P${ev.page}` : '';
      lines.push(`- [${ev.origin}] ${ev.paperTitle || ev.paperKey || '笔记'}${pageTag}: ${ev.excerpt}`);
    }
  }
  return lines.join('\n');
}

const LATEX_ESCAPE_MAP: Record<string, string> = {
  '\\': '\\textbackslash{}',
  '{': '\\{',
  '}': '\\}',
  '&': '\\&',
  '%': '\\%',
  '$': '\\$',
  '#': '\\#',
  _: '\\_',
  '^': '\\textasciicircum{}',
  '~': '\\textasciitilde{}',
};

function escapeLatexText(value: string): string {
  return value.replace(/[\\{}&%$#_^~]/g, (ch) => LATEX_ESCAPE_MAP[ch] ?? ch);
}

export function formatIdeaLatexDraft(idea: ResearchIdea): string {
  const citedKeys = [...new Set((idea.evidence ?? []).map((ev) => ev.paperKey).filter(Boolean))];
  const citeSuffix = citedKeys.length ? `~\\cite{${citedKeys.join(',')}}` : '';
  const blocks = [
    `\\section{${escapeLatexText(idea.question || 'Research Motivation and Hypothesis')}}`,
  ];
  if (idea.observation) {
    blocks.push(`\\paragraph{Observation.} ${escapeLatexText(idea.observation)}${citeSuffix}`);
  }
  if (idea.hypothesis) {
    blocks.push(`\\paragraph{Hypothesis.} ${escapeLatexText(idea.hypothesis)}`);
  }
  if (idea.method) {
    blocks.push(`\\paragraph{Proposed Method.} ${escapeLatexText(idea.method)}`);
  }
  if (idea.experiment) {
    blocks.push(`\\paragraph{Validation Plan.} ${escapeLatexText(idea.experiment)}`);
  }
  return blocks.join('\n\n');
}

export function createEvidenceID(): string {
  return `ev-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function isVerbatimExcerptEligible(excerpt: string): boolean {
  return excerpt.replace(/\s+/g, '').length >= 8;
}

export function buildQuickIdeaEvidence(params: {
  paperKey: string;
  paperTitle: string;
  page?: number | null;
  excerpt: string;
  origin?: IdeaEvidenceOrigin;
}): IdeaEvidence {
  const cleanExcerpt = params.excerpt.trim();
  const origin: IdeaEvidenceOrigin =
    params.origin ?? (isVerbatimExcerptEligible(cleanExcerpt) && params.page ? '论文原文' : '个人笔记');
  return {
    id: createEvidenceID(),
    paperKey: params.paperKey,
    paperTitle: params.paperTitle,
    origin,
    page: params.page ?? null,
    excerpt: cleanExcerpt,
  };
}
