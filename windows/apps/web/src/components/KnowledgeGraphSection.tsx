import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  GraphEdge,
  GraphEvidence,
  GraphBatchJob,
  GraphOverrides,
  GraphNode,
  GraphPaper,
  KnowledgeGraphResponse,
} from '../api/client';
import { api } from '../api/client';
import type { DocumentSummary } from '@cbct/shared';
import { downloadBlob } from '../lib/download';
import type { WorkspacePhase } from '../hooks/useWorkspace';
import { Graph3DCloud } from './Graph3DCloud';
import { LibraryChatDialog } from './LibraryChatDialog';
import type { GraphIdeaPrefill } from './research/ResearchIdeas';
import { Button, RxSelect } from './ui/Primitives';

/** 三类实体的展示名与配色（配色走既有 token，随主题生效）。 */
const KIND_META: Record<string, { label: string; tone: string; hex: string }> = {
  concept: { label: '概念', tone: 'graph-kind-concept', hex: 'var(--color-accent)' },
  method: { label: '方法', tone: 'graph-kind-method', hex: 'var(--color-good)' },
  conclusion: { label: '结论', tone: 'graph-kind-conclusion', hex: 'var(--color-warn)' },
};

const KIND_ORDER = ['concept', 'method', 'conclusion'] as const;
const GRAPH_JOB_STORAGE_KEY = 'readx.knowledge-graph.batch-job';

function readGraphJob(): GraphBatchJob | null {
  try {
    const raw = localStorage.getItem(GRAPH_JOB_STORAGE_KEY);
    return raw ? JSON.parse(raw) as GraphBatchJob : null;
  } catch {
    return null;
  }
}

type ViewId = 'cloud' | 'matrix' | 'network' | 'conclusions' | 'timeline';

function shortLabel(value: string, max = 26): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** 实体检索用的宽松匹配：忽略大小写与空白，中英都适用。 */
function matchesQuery(label: string, aliases: string[] | undefined, query: string): boolean {
  if (!query) return true;
  const needle = query.toLowerCase().replace(/\s+/g, '');
  const haystacks = [label, ...(aliases ?? [])];
  return haystacks.some((item) => item.toLowerCase().replace(/\s+/g, '').includes(needle));
}

interface Props {
  phase: WorkspacePhase;
  onBack?: () => void;
  /** 点某条关系的原文依据时跳到阅读器对应页（App 里的 cite 通路）。 */
  onCite: (target: { key: string; page: number }) => void;
  documents: DocumentSummary[];
  categories: { name: string }[];
  metaItems: Record<string, { categories?: string[]; deleted?: boolean }>;
  onOpenCompare: (keys: string[]) => void;
  onCreateIdea: (draft: GraphIdeaPrefill) => void;
}

/**
 * 知识图谱。
 *
 * 默认视图是**三维点云**（双环同心）：内环是跨文献共享的实体、外圈是单篇实体、最外层是论文。
 * 它回答的是「这堆论文里的知识长成什么形状」——一团向心的云，每个点都能点开看它的连线与原文依据。
 * 点云视图铺满整个内容区（工具栏与详情面板是浮层），因为一团云被挤在小格子里就没法看了。
 *
 * 保留另外两个视图，因为它们回答不同的问题：
 *  - **对照表（矩阵）**：实测两篇 CT 重建论文抽出 102 节点、却只有 2 个跨文献合并节点时，
 *    点云会显得很稀；矩阵把「共有 / 仅各篇」逐条列清楚，比形状更精确。
 *  - **结论**：论证链数据太稀（conclusion 占比低）时不画链条，退化为按结论分组的列表。
 * 所以点云负责「看形状」，矩阵负责「读交集」，两者都给跨文献实体数与关系数，
 * 不用一张漂亮的图暗示不存在的结构。
 *
 * 硬要求不变：每条关系都有逐字、页锚定的原文依据，点依据回到阅读器对应页。
 */
export function KnowledgeGraphSection({ phase, onBack, onCite, documents, categories, metaItems, onOpenCompare, onCreateIdea }: Props) {
  const [graph, setGraph] = useState<KnowledgeGraphResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [view, setView] = useState<ViewId>('cloud');
  const [kindFilter, setKindFilter] = useState<string>('all');
  const [shelfCategory, setShelfCategory] = useState('');
  const [sharedOnly, setSharedOnly] = useState(false);
  const [selectedRelations, setSelectedRelations] = useState<string[]>([]);
  const [batchJob, setBatchJob] = useState<GraphBatchJob | null>(readGraphJob);
  const [query, setQuery] = useState('');
  const [selectedEntity, setSelectedEntity] = useState<string | null>(null);
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null);
  const [focusPaper, setFocusPaper] = useState<string | null>(null);
  const [manageOpen, setManageOpen] = useState(false);
  const [overridesOpen, setOverridesOpen] = useState(false);
  const [overrides, setOverrides] = useState<GraphOverrides>({ renames: {}, merges: [], hidden: [] });
  const [overrideSelection, setOverrideSelection] = useState<string[]>([]);
  const [renameDraft, setRenameDraft] = useState('');
  const [overrideBusy, setOverrideBusy] = useState(false);
  const [chatLaunch, setChatLaunch] = useState<{ key: string; keys: string[]; question: string } | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    void api.graphOverrides().then((value) => { if (active) setOverrides(value); }).catch((cause) => {
      if (active) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => { active = false; };
  }, []);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const result = await api.graph({ category: shelfCategory || undefined }, signal);
      setGraph(result);
      setError(null);
    } catch (cause) {
      if (signal?.aborted) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [shelfCategory]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    try {
      if (batchJob) localStorage.setItem(GRAPH_JOB_STORAGE_KEY, JSON.stringify(batchJob));
      else localStorage.removeItem(GRAPH_JOB_STORAGE_KEY);
    } catch {
      // The task remains usable for this session if browser storage is unavailable.
    }
  }, [batchJob]);

  useEffect(() => {
    const id = batchJob?.id;
    if (!id || (batchJob.state !== 'queued' && batchJob.state !== 'running')) return;
    let active = true;
    let timer = 0;
    let pollFailures = 0;
    const poll = async () => {
      try {
        const current = await api.graphBatchJob(id);
        if (!active) return;
        pollFailures = 0;
        setBatchJob(current);
        if (current.state === 'succeeded' || current.state === 'failed' || current.state === 'cancelled') {
          await load();
          return;
        }
      } catch (cause) {
        if (active) {
          setError(cause instanceof Error ? cause.message : String(cause));
          pollFailures += 1;
          if (pollFailures >= 5) {
            setBatchJob((current) => current?.id === id ? { ...current, state: 'failed', error: '连续 5 次无法读取任务状态；可重新创建抽取任务。' } : current);
            return;
          }
        }
      }
      if (active) timer = window.setTimeout(() => void poll(), 1200);
    };
    timer = window.setTimeout(() => void poll(), 500);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [batchJob?.id, batchJob?.state, load]);

  // Esc 收起详情面板：找东西的时候不必再去够那个小 ×。
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (selectedEdge) setSelectedEdge(null);
      else if (selectedEntity) setSelectedEntity(null);
      else if (focusPaper) setFocusPaper(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedEdge, selectedEntity, focusPaper]);

  const nodes = graph?.nodes ?? [];
  const edges = graph?.edges ?? [];
  const papers = graph?.papers ?? [];
  const scopedDocuments = useMemo(
    () => documents.filter((doc) => !metaItems[doc.key]?.deleted && (!shelfCategory || metaItems[doc.key]?.categories?.includes(shelfCategory))),
    [documents, metaItems, shelfCategory],
  );

  const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  const titleByKey = useMemo(
    () => new Map([...documents.map((doc) => [doc.key, doc.title] as const), ...papers.map((paper) => [paper.key, paper.title] as const)]),
    [documents, papers],
  );
  const extractedKeys = useMemo(() => new Set(papers.map((paper) => paper.key)), [papers]);
  const pendingKeys = new Set(graph?.pendingKeys ?? []);
  const pending = scopedDocuments.filter((doc) => pendingKeys.has(doc.key) && !extractedKeys.has(doc.key));

  const filteredNodes = useMemo(
    () =>
      nodes.filter(
        (node) =>
          !node.hidden &&
          (kindFilter === 'all' || node.kind === kindFilter) &&
          (!sharedOnly || node.docs.length > 1) &&
          matchesQuery(node.label, node.aliases, query),
      ),
    [nodes, kindFilter, query, sharedOnly],
  );

  const filteredIds = useMemo(() => new Set(filteredNodes.map((node) => node.id)), [filteredNodes]);
  const filteredEdges = useMemo(
    () => edges.filter((edge) =>
      filteredIds.has(edge.from) && filteredIds.has(edge.to) &&
      (!selectedRelations.length || selectedRelations.includes(edge.label))),
    [edges, filteredIds, selectedRelations],
  );

  // 跨文献＝同一实体出现在多篇；这是整个视图要回答的第一等问题。
  const sharedNodes = useMemo(
    () => filteredNodes.filter((node) => node.docs.length > 1),
    [filteredNodes],
  );
  const crossPaperEdges = useMemo(
    () => filteredEdges.filter((edge) => edge.docs.length > 1),
    [filteredEdges],
  );

  /** 每篇文献独有的实体（矩阵里「仅 A」「仅 B」那几组）。 */
  const paperGroups = useMemo(
    () =>
      papers.map((paper) => ({
        paper,
        nodes: filteredNodes.filter(
          (node) => node.docs.length === 1 && node.docs.includes(paper.key),
        ),
      })),
    [papers, filteredNodes],
  );

  const relationsOf = useCallback(
    (entityId: string, paperKey: string | null) =>
      filteredEdges.filter(
        (edge) =>
          (edge.from === entityId || edge.to === entityId) &&
          (!paperKey || edge.docs.includes(paperKey)),
      ),
    [filteredEdges],
  );

  const extract = async (key: string, force: boolean) => {
    setBusyKey(key);
    setNotice(null);
    setError(null);
    try {
      const result = await api.graphExtract(key, force);
      setNotice(
        result.skipped
          ? '已有图谱结果，未重复调用模型（点「重抽取」才会重跑）。'
          : `已抽取：节点 ${result.paper.nodeCount}、关系 ${result.paper.relationCount}${
              result.paper.dropped ? `，丢弃无依据条目 ${result.paper.dropped}` : ''
            }`,
      );
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyKey(null);
    }
  };

  const remove = async (key: string) => {
    setBusyKey(key);
    try {
      await api.graphRemove(key);
      setSelectedEdge(null);
      setSelectedEntity(null);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyKey(null);
    }
  };

  const startBatch = async (keys: string[], force = false) => {
    if (batchJob && (batchJob.state === 'queued' || batchJob.state === 'running')) return;
    setError(null);
    setNotice('正在创建批量抽取任务…');
    try {
      const job = await api.graphExtractBatch({
        keys: keys.length ? keys : undefined,
        category: keys.length ? undefined : shelfCategory || undefined,
        force,
      });
      setBatchJob(job);
      setNotice('批量抽取已进入后台队列，可关闭面板继续使用图谱。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const cancelBatch = async () => {
    if (!batchJob) return;
    try {
      setBatchJob(await api.graphBatchCancel(batchJob.id));
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const saveOverrides = async (next: GraphOverrides) => {
    setOverrideBusy(true);
    setError(null);
    try {
      const saved = await api.saveGraphOverrides(next);
      setOverrides(saved);
      setOverrideSelection([]);
      setRenameDraft('');
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setOverrideBusy(false);
    }
  };

  const renameSelected = () => {
    const node = nodes.find((item) => item.id === overrideSelection[0]);
    const target = renameDraft.trim();
    if (!node || overrideSelection.length !== 1 || !target) return;
    void saveOverrides({ ...overrides, renames: { ...overrides.renames, [node.label]: target } });
  };

  const mergeSelected = () => {
    const selected = nodes.filter((node) => overrideSelection.includes(node.id));
    if (selected.length < 2 || selected.some((node) => (node.kind === 'conclusion') !== (selected[0]?.kind === 'conclusion'))) return;
    void saveOverrides({ ...overrides, merges: [...overrides.merges, selected.map((node) => node.label)] });
  };

  const setSelectedHidden = (hidden: boolean) => {
    const selected = nodes.filter((node) => overrideSelection.includes(node.id));
    if (!selected.length) return;
    const selectedLabels = new Set(selected.flatMap((node) => [node.label, ...(node.aliases ?? [])].map((label) => label.toLowerCase())));
    const current = overrides.hidden.filter((label) => !selectedLabels.has(label.toLowerCase()));
    const next = hidden ? [...current, ...selected.map((node) => node.label)] : current;
    void saveOverrides({ ...overrides, hidden: next });
  };

  const askAboutEntity = (node: GraphNode) => {
    const firstHop = new Set([node.id]);
    const contextEdges = new Map<string, GraphEdge>();
    for (let depth = 0; depth < 2; depth += 1) {
      const additions = new Set<string>();
      for (const edge of edges) {
        if (firstHop.has(edge.from) || firstHop.has(edge.to)) {
          contextEdges.set(edge.id, edge);
          additions.add(edge.from);
          additions.add(edge.to);
        }
      }
      additions.forEach((id) => firstHop.add(id));
    }
    const relevantEdges = [...contextEdges.values()].slice(0, 16);
    const keys = [...new Set([
      ...[...firstHop].flatMap((id) => nodeById.get(id)?.docs ?? []),
      ...relevantEdges.flatMap((edge) => edge.docs),
    ])].filter((key) => documents.some((doc) => doc.key === key && !metaItems[key]?.deleted)).slice(0, 6);
    const selectedDocumentIDs = keys.flatMap((key) => {
      const document = documents.find((item) => item.key === key);
      return document ? [document.id] : [];
    });
    const title = (key: string) => titleByKey.get(key) ?? key;
    const evidenceLines = relevantEdges.flatMap((edge) => edge.evidence.slice(0, 2).map((item) =>
      `- ${nodeById.get(edge.from)?.label ?? edge.from} —${edge.label}→ ${nodeById.get(edge.to)?.label ?? edge.to}：${item.excerpt} [${title(item.paperKey)} · p.${item.page}]`,
    )).slice(0, 12);
    const question = `请围绕知识图谱实体「${node.label}」梳理其与相邻概念、方法和结论的关系，并指出证据支持到什么程度。以下图谱线索来自逐字核验过的论文摘录，请优先回到所选论文原文核验，不要把线索当成额外事实：\n${evidenceLines.join('\n') || '当前没有可附带的关系证据。'}\n回答中的关键判断请引用论文与页码。`;
    setChatLaunch({ key: `${node.id}-${Date.now()}`, keys: selectedDocumentIDs, question });
  };

  const draftIdeaFromEntity = (node: GraphNode) => {
    const evidence = relationsOf(node.id, null).flatMap((edge) => edge.evidence.map((item) => ({
      paperKey: item.paperKey,
      paperTitle: item.paperTitle,
      origin: '论文原文' as const,
      page: item.page,
      excerpt: item.excerpt,
    }))).slice(0, 8);
    onCreateIdea({
      question: `如何进一步研究「${node.label}」？`,
      observation: `由知识图谱中的「${node.label}」及其相邻关系生成的研究线索；请结合原文补充观察。`,
      hypothesis: '',
      method: '',
      experiment: '',
      evidence,
    });
  };

  const draftIdeaFromGap = (method: GraphNode, concept: GraphNode) => {
    const evidence = [...relationsOf(method.id, null), ...relationsOf(concept.id, null)].flatMap((edge) => edge.evidence.map((item) => ({
      paperKey: item.paperKey,
      paperTitle: item.paperTitle,
      origin: '论文原文' as const,
      page: item.page,
      excerpt: item.excerpt,
    }))).filter((item, index, all) => all.findIndex((other) => other.paperKey === item.paperKey && other.page === item.page && other.excerpt === item.excerpt) === index).slice(0, 8);
    onCreateIdea({
      question: `能否将「${method.label}」用于「${concept.label}」？`,
      observation: `当前图谱中「${method.label}」与「${concept.label}」没有直接证据连线。这只说明当前抽取范围未找到关联，不代表论文证明二者不可行。`,
      hypothesis: '',
      method: '',
      experiment: '',
      evidence,
    });
  };

  const exportSubgraph = (format: 'markdown' | 'mermaid') => {
    const nodeLabel = new Map(filteredNodes.map((node) => [node.id, node.label]));
    let content = '';
    if (format === 'markdown') {
      content = `# 知识图谱子图${shelfCategory ? `：${shelfCategory}` : ''}\n\n` +
        `节点 ${filteredNodes.length} 个，关系 ${filteredEdges.length} 条。\n\n` +
        `## 实体\n${filteredNodes.map((node) => `- ${node.label}（${KIND_META[node.kind]?.label ?? node.kind}；${node.docs.map((key) => titleByKey.get(key) ?? key).join('、')}）`).join('\n')}\n\n` +
        `## 有证据的关系\n${filteredEdges.map((edge) => {
          const citations = edge.evidence.map((item) => `[${titleByKey.get(item.paperKey) ?? item.paperTitle}, p.${item.page}]`).join(' ');
          return `- ${nodeLabel.get(edge.from) ?? edge.from} —${edge.label}→ ${nodeLabel.get(edge.to) ?? edge.to} ${citations}`;
        }).join('\n')}\n`;
    } else {
      const safe = (value: string) => value.replaceAll('"', '\\"').replaceAll('\n', ' ');
      const mermaidID = new Map(filteredNodes.map((node, index) => [node.id, `n${index + 1}`]));
      content = `flowchart LR\n${filteredNodes.map((node) => `  ${mermaidID.get(node.id)}["${safe(node.label)}"]`).join('\n')}\n` +
        filteredEdges.map((edge) => `  ${mermaidID.get(edge.from)} -->|${safe(edge.label)}| ${mermaidID.get(edge.to)}`).join('\n');
    }
    downloadBlob(new Blob([content], { type: 'text/plain;charset=utf-8' }), format === 'markdown' ? 'ReadX-knowledge-graph.md' : 'ReadX-knowledge-graph.mmd');
  };

  const copySubgraphMarkdown = async () => {
    const labels = new Map(filteredNodes.map((node) => [node.id, node.label]));
    const lines = filteredEdges.map((edge) => {
      const citations = edge.evidence.map((item) => `[${titleByKey.get(item.paperKey) ?? item.paperTitle}, p.${item.page}]`).join(' ');
      return `- ${labels.get(edge.from) ?? edge.from} —${edge.label}→ ${labels.get(edge.to) ?? edge.to} ${citations}`;
    });
    const content = `# 知识图谱综述提纲${shelfCategory ? `：${shelfCategory}` : ''}\n\n` +
      `当前筛选包含 ${filteredNodes.length} 个实体、${filteredEdges.length} 条有证据的关系。\n\n` +
      `## 实体\n${filteredNodes.map((node) => `- ${node.label}（${KIND_META[node.kind]?.label ?? node.kind}）`).join('\n')}\n\n` +
      `## 证据关系\n${lines.join('\n')}\n`;
    try {
      await navigator.clipboard.writeText(content);
      setNotice('已复制带论文与页码依据的 Markdown 提纲，可粘贴到 LaTeX Studio。');
      setError(null);
    } catch {
      setError('复制失败，请使用「导出 Markdown」下载文件。');
    }
  };

  const pickEntity = (entityId: string, paperKey: string | null) => {
    setSelectedEntity(entityId);
    setSelectedEdge(null);
    setFocusPaper(paperKey);
  };

  const hasGraph = papers.length > 0 && nodes.length > 0;
  /**
   * 图谱有数据、只是被筛选筛空：与「库里根本没抽过」是两件事，提示语必须分开——
   * 否则用户会跑去重抽已经抽过的论文。注意判断要基于**筛选后**的点数：
   * 用未筛选的 nodes 判断会让筛空时仍然走进视图分支，提示语永远显示不出来。
   */
  const filterMatchedNothing = hasGraph && filteredNodes.length === 0;

  return (
    <div className={`graph-section${view === 'cloud' && hasGraph && !filterMatchedNothing && !manageOpen && !overridesOpen ? ' cloud-fullbleed' : ''}`}>
      <header className="graph-toolbar">
        <div className="graph-toolbar-row">
          {onBack ? (
            <button type="button" className="graph-back" onClick={onBack} title="返回书库">
              ←
            </button>
          ) : null}
          <h1 className="text-[15px] font-medium">知识图谱</h1>
          <span className="text-[11px] text-ink-faint" title="跨文献实体＝同一概念/方法被多篇论文提到">
            {graph
              ? `${papers.length}/${graph.totalDocuments} 篇已抽取${shelfCategory ? ` · ${shelfCategory}` : ''} · ${nodes.length} 节点 · 跨文献实体 ${sharedNodes.length}`
              : '加载中…'}
          </span>
          <button
            type="button"
            className={`graph-chip ml-auto${manageOpen ? ' active' : ''}`}
            onClick={() => { setManageOpen((value) => !value); setOverridesOpen(false); }}
          >
            抽取管理{pending.length ? ` (${pending.length})` : ''}
          </button>
          <button
            type="button"
            className={`graph-chip${overridesOpen ? ' active' : ''}`}
            onClick={() => { setOverridesOpen((value) => !value); setManageOpen(false); }}
          >
            图谱整理
          </button>
        </div>

        <div className="graph-toolbar-row">
          <span className="graph-tabs" role="tablist">
            {(
              [
                { id: 'cloud', label: '点云' },
                { id: 'matrix', label: '对照表' },
                { id: 'network', label: '关系网络' },
                { id: 'conclusions', label: '结论' },
                { id: 'timeline', label: '脉络与空白' },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={view === item.id}
                className={`graph-tab${view === item.id ? ' active' : ''}`}
                onClick={() => setView(item.id)}
              >
                {item.label}
              </button>
            ))}
          </span>

          <input
            ref={searchRef}
            className="graph-search"
            value={query}
            placeholder="搜实体（支持别名，如 PSNR / 稀疏视角）"
            onChange={(event) => setQuery(event.target.value)}
          />

          <span className="graph-chip-group">
            {(['all', ...KIND_ORDER] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                className={`graph-chip${kindFilter === kind ? ' active' : ''}`}
                onClick={() => setKindFilter(kind)}
              >
                {kind === 'all' ? '全部' : KIND_META[kind]?.label ?? kind}
              </button>
            ))}
          </span>
          <RxSelect
            className="graph-scope-select"
            value={shelfCategory}
            onChange={(event) => {
              setShelfCategory(event.target.value);
              setSelectedEntity(null);
              setSelectedEdge(null);
              setFocusPaper(null);
            }}
            aria-label="按书架筛选图谱"
          >
            <option value="">全部书架</option>
            {categories.map((category) => <option key={category.name} value={category.name}>{category.name}</option>)}
          </RxSelect>
          <button
            type="button"
            className={`graph-chip${sharedOnly ? ' active' : ''}`}
            aria-pressed={sharedOnly}
            onClick={() => setSharedOnly((value) => !value)}
            title="隐藏只在一篇论文中出现的实体"
          >
            仅看跨文献共享
          </button>
          <details className="graph-relation-filter">
            <summary>关系动词{selectedRelations.length ? ` · ${selectedRelations.length}` : ''}</summary>
            <div className="graph-relation-filter-menu">
              <button type="button" onClick={() => setSelectedRelations([])}>显示全部</button>
              {[...new Set(edges.map((edge) => edge.label))].sort((a, b) => a.localeCompare(b, 'zh')).map((label) => (
                <label key={label}>
                  <input
                    type="checkbox"
                    checked={selectedRelations.includes(label)}
                    onChange={(event) => setSelectedRelations((current) =>
                      event.target.checked ? [...current, label] : current.filter((item) => item !== label),
                    )}
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
          </details>
          <div className="graph-export-actions">
            <button type="button" className="graph-chip" onClick={() => void copySubgraphMarkdown()}>复制综述提纲</button>
            <button type="button" className="graph-chip" onClick={() => exportSubgraph('markdown')}>导出 Markdown</button>
            <button type="button" className="graph-chip" onClick={() => exportSubgraph('mermaid')}>导出 Mermaid</button>
          </div>
        </div>
      </header>

      {error ? <p className="graph-banner bad">{error}</p> : null}
      {notice ? <p className="graph-banner good">{notice}</p> : null}

      {manageOpen ? (
        <PapersPanel
          pending={pending}
          papers={papers}
          busyKey={busyKey}
          batchJob={batchJob}
          onExtract={extract}
          onBatch={() => void startBatch(pending.map((doc) => doc.key))}
          onCancelBatch={() => void cancelBatch()}
          onRemove={remove}
          onClose={() => setManageOpen(false)}
        />
      ) : null}

      {overridesOpen ? (
        <section className="graph-overrides-panel" aria-label="图谱人工整理">
          <div className="graph-overrides-heading">
            <div>
              <strong>图谱人工整理</strong>
              <span>重命名、合并和隐藏规则独立保存，重新抽取不会覆盖。</span>
            </div>
            <button type="button" className="graph-close" onClick={() => setOverridesOpen(false)} aria-label="关闭图谱整理">×</button>
          </div>
          <div className="graph-overrides-actions">
            {overrideSelection.length === 1 ? (
              <>
                <input value={renameDraft} onChange={(event) => setRenameDraft(event.target.value)} placeholder="输入规范名称" aria-label="实体规范名称" />
                <Button size="sm" variant="secondary" disabled={overrideBusy || !renameDraft.trim()} onClick={renameSelected}>重命名</Button>
              </>
            ) : null}
            <Button size="sm" variant="secondary" disabled={overrideBusy || overrideSelection.length < 2 || nodes.filter((node) => overrideSelection.includes(node.id)).some((node) => (node.kind === 'conclusion') !== (nodes.find((item) => item.id === overrideSelection[0])?.kind === 'conclusion'))} onClick={mergeSelected}>合并所选</Button>
            <Button size="sm" variant="secondary" disabled={overrideBusy || !overrideSelection.length} onClick={() => setSelectedHidden(true)}>隐藏所选</Button>
            <Button size="sm" variant="secondary" disabled={overrideBusy || !overrideSelection.length} onClick={() => setSelectedHidden(false)}>取消隐藏</Button>
            {overrideBusy ? <span role="status">正在保存…</span> : null}
          </div>
          <div className="graph-overrides-list">
            {nodes.map((node) => (
              <label key={node.id} className={node.hidden ? 'is-hidden' : ''}>
                <input
                  type="checkbox"
                  checked={overrideSelection.includes(node.id)}
                  onChange={(event) => setOverrideSelection((current) => event.target.checked ? [...current, node.id] : current.filter((id) => id !== node.id))}
                />
                <span>{node.label}</span>
                <small>{KIND_META[node.kind]?.label ?? node.kind} · {node.docs.length} 篇{node.hidden ? ' · 已隐藏' : ''}</small>
              </label>
            ))}
            {!nodes.length ? <p>当前书架还没有可整理的实体。</p> : null}
          </div>
        </section>
      ) : null}

      <div className={`graph-body${selectedEntity || selectedEdge || focusPaper ? '' : ' bare'}`}>
        <div className="graph-main">
          {!hasGraph ? (
            <p className="graph-empty">
              {phase.kind === 'ready'
                ? '还没有图谱数据。点右上角「抽取管理」，对论文逐篇抽取：AI 只输出结构（概念/方法/结论与关系），展示的每一句都来自 PDF 正文并标了页码。'
                : '加载中…'}
            </p>
          ) : filterMatchedNothing ? (
            <p className="graph-empty">
              当前筛选下没有匹配的实体
              {query.trim() ? `（关键词「${query.trim()}」）` : ''}
              {kindFilter !== 'all' ? `（类型：${KIND_META[kindFilter]?.label ?? kindFilter}）` : ''}
              {sharedOnly ? '（仅看共享）' : ''}
              {selectedRelations.length ? '（关系动词已筛选）' : ''}
              ：清空搜索、关系筛选和共享筛选即可看到完整图谱。
            </p>
          ) : view === 'cloud' ? (
            <Graph3DCloud
              nodes={filteredNodes}
              edges={filteredEdges}
              papers={papers}
              selectedId={selectedEntity}
              onPick={(id) => {
                // 论文点点击＝聚焦那篇；实体点点击＝打开实体详情。
                if (id.startsWith('paper:')) {
                  const key = id.slice('paper:'.length);
                  setSelectedEntity(null);
                  setSelectedEdge(null);
                  setFocusPaper(key);
                  return;
                }
                pickEntity(id, null);
              }}
            />
          ) : view === 'matrix' ? (
            <MatrixView
              papers={papers}
              sharedNodes={sharedNodes}
              paperGroups={paperGroups}
              titleByKey={titleByKey}
              selectedEntity={selectedEntity}
              focusPaper={focusPaper}
              relationCount={(id, paperKey) => relationsOf(id, paperKey).length}
              onPick={pickEntity}
            />
          ) : view === 'network' ? (
            <NetworkView
              sharedNodes={sharedNodes}
              paperGroups={paperGroups}
              edges={filteredEdges}
              crossPaperEdges={crossPaperEdges}
              nodeById={nodeById}
              selectedEntity={selectedEntity}
              onPick={pickEntity}
              onPickEdge={(edgeId) => {
                setSelectedEdge(edgeId);
                setSelectedEntity(null);
              }}
            />
          ) : view === 'timeline' ? (
            <TimelineAndGapsView
              papers={papers}
              documents={documents}
              nodes={filteredNodes}
              edges={filteredEdges}
              titleByKey={titleByKey}
              onCreateGapIdea={draftIdeaFromGap}
              onPick={pickEntity}
              onPickEdge={(edgeId) => {
                setSelectedEdge(edgeId);
                setSelectedEntity(null);
              }}
            />
          ) : (
            <ConclusionsView
              nodes={filteredNodes.filter((node) => node.kind === 'conclusion')}
              edges={filteredEdges}
              nodeById={nodeById}
              titleByKey={titleByKey}
              onPick={pickEntity}
              onCite={onCite}
            />
          )}
        </div>

        {selectedEdge ? (
          <aside className="graph-side">
            <EdgeDetail
              edge={edges.find((edge) => edge.id === selectedEdge) ?? null}
              nodeById={nodeById}
              onClose={() => setSelectedEdge(null)}
              onCite={onCite}
            />
          </aside>
        ) : selectedEntity ? (
          <aside className="graph-side">
            <EntityDetail
              node={nodeById.get(selectedEntity) ?? null}
              relations={relationsOf(selectedEntity, focusPaper)}
              allRelations={relationsOf(selectedEntity, null)}
              focusPaper={focusPaper}
              focusPaperTitle={focusPaper ? titleByKey.get(focusPaper) ?? focusPaper : null}
              nodeById={nodeById}
              titleByKey={titleByKey}
              onClearPaper={() => setFocusPaper(null)}
              onPickEdge={(edgeId) => {
                setSelectedEdge(edgeId);
                setSelectedEntity(null);
              }}
              onPickEntity={(entityId) => pickEntity(entityId, focusPaper)}
              onAsk={(node) => askAboutEntity(node)}
              onCompare={(node) => onOpenCompare(node.docs.slice(0, 4))}
              onCreateIdea={(node) => draftIdeaFromEntity(node)}
              onCite={onCite}
              onClose={() => {
                setSelectedEntity(null);
                setFocusPaper(null);
              }}
            />
          </aside>
        ) : focusPaper ? (
          <aside className="graph-side">
            <PaperDetail
              paper={papers.find((paper) => paper.key === focusPaper) ?? null}
              titleByKey={titleByKey}
              nodes={filteredNodes.filter((node) => node.docs.includes(focusPaper))}
              onPick={(entityId) => pickEntity(entityId, focusPaper)}
              onClose={() => setFocusPaper(null)}
            />
          </aside>
        ) : null}
      </div>
      {chatLaunch ? (
        <LibraryChatDialog
          key={chatLaunch.key}
          open
          documents={documents.filter((doc) => !metaItems[doc.key]?.deleted)}
          categories={categories.map((category) => category.name)}
          activeCategory=""
          initialKeys={chatLaunch.keys}
          initialQuestion={chatLaunch.question}
          onClose={() => setChatLaunch(null)}
          onOpenAtPage={(key, page) => onCite({ key, page })}
        />
      ) : null}
    </div>
  );
}

/* ---------------- 对照表（默认视图） ---------------- */

/**
 * 三分组对照表：共有置顶，然后每篇文献独有的各自成组。
 *
 * 行排序照搬 seriation 的用意——让相似行聚成肉眼可见的块；
 * 这里的分组键是「出现在哪些文献」，所以「共有」这一组就是跨文献比较的落点。
 */
function MatrixView({
  papers,
  sharedNodes,
  paperGroups,
  titleByKey,
  selectedEntity,
  focusPaper,
  relationCount,
  onPick,
}: {
  papers: GraphPaper[];
  sharedNodes: GraphNode[];
  paperGroups: { paper: GraphPaper; nodes: GraphNode[] }[];
  titleByKey: Map<string, string>;
  selectedEntity: string | null;
  focusPaper: string | null;
  relationCount: (id: string, paperKey: string | null) => number;
  onPick: (id: string, paperKey: string | null) => void;
}) {
  if (!papers.length) return <p className="graph-empty">还没有已抽取的文献。</p>;

  return (
    <div className="graph-matrix-wrap">
      <table className="graph-matrix">
        <thead>
          <tr>
            <th className="graph-matrix-corner">实体</th>
            {papers.map((paper) => (
              <th key={paper.key} title={titleByKey.get(paper.key) ?? paper.title}>
                {shortLabel(titleByKey.get(paper.key) ?? paper.title, 18)}
              </th>
            ))}
            <th className="graph-matrix-note">依据</th>
          </tr>
        </thead>
        <tbody>
          <tr className="graph-matrix-group">
            <td colSpan={papers.length + 2}>
              共有实体 {sharedNodes.length}
              <span className="graph-matrix-group-hint">
                {sharedNodes.length
                  ? '同一概念/方法出现在多篇文献里 —— 跨文献比较看这一组'
                  : '两篇没有共有的概念/方法；说明它们的术语体系不重叠，这本身就是结论'}
              </span>
            </td>
          </tr>
          {sharedNodes.map((node) => (
            <MatrixRow
              key={node.id}
              node={node}
              papers={papers}
              selected={selectedEntity === node.id && focusPaper == null}
              onPick={onPick}
              relationCount={relationCount}
            />
          ))}

          {paperGroups.map((group) =>
            group.nodes.length ? (
              <Fragment key={group.paper.key}>
                <tr className="graph-matrix-group">
                  <td colSpan={papers.length + 2}>
                    仅《{shortLabel(titleByKey.get(group.paper.key) ?? group.paper.title, 40)}》{group.nodes.length}
                    <span className="graph-matrix-group-hint">只有这篇提出的概念/方法</span>
                  </td>
                </tr>
                {group.nodes.map((node) => (
                  <MatrixRow
                    key={node.id}
                    node={node}
                    papers={papers}
                    selected={selectedEntity === node.id && focusPaper === group.paper.key}
                    onPick={onPick}
                    relationCount={relationCount}
                  />
                ))}
              </Fragment>
            ) : null,
          )}
        </tbody>
      </table>
      <p className="graph-hint">
        行是实体、列是文献；实心点表示这篇提到了它。点格子看该实体在这篇里的关系与原文依据，点实体名看它跨全部文献的关系。
      </p>
    </div>
  );
}

function MatrixRow({
  node,
  papers,
  selected,
  onPick,
  relationCount,
}: {
  node: GraphNode;
  papers: GraphPaper[];
  selected: boolean;
  onPick: (id: string, paperKey: string | null) => void;
  relationCount: (id: string, paperKey: string | null) => number;
}) {
  return (
    <tr className={selected ? 'graph-matrix-selected' : undefined}>
      <th scope="row">
        <button
          type="button"
          className="graph-matrix-entity"
          onClick={() => onPick(node.id, null)}
          title={node.aliases?.length ? `${node.label}（别名：${node.aliases.join('、')}）` : node.label}
        >
          <span className={`graph-dot ${KIND_META[node.kind]?.tone ?? ''}`} />
          <span className="graph-matrix-label">{node.label}</span>
          <span className={`graph-kind-tag ${KIND_META[node.kind]?.tone ?? ''}`}>
            {KIND_META[node.kind]?.label ?? node.kind}
          </span>
          {node.docs.length > 1 ? <span className="graph-matrix-shared">跨 {node.docs.length} 篇</span> : null}
        </button>
      </th>
      {papers.map((paper) => {
        const present = node.docs.includes(paper.key);
        const count = present ? relationCount(node.id, paper.key) : 0;
        return (
          <td key={paper.key} className="graph-matrix-cell">
            {present ? (
              <button
                type="button"
                className={`graph-cell-dot${count ? '' : ' lonely'}`}
                onClick={() => onPick(node.id, paper.key)}
                title={`${node.label} · 该篇里有 ${count} 条关系有原文依据`}
              >
                <span />
                {count ? <em>{count}</em> : null}
              </button>
            ) : (
              <span className="graph-cell-empty" title="这篇没有提到">
                ·
              </span>
            )}
          </td>
        );
      })}
      <td className="graph-matrix-note">{relationCount(node.id, null)}</td>
    </tr>
  );
}

/* ---------------- 关系网络（按文献成簇） ---------------- */

const BAND_WIDTH = 900;
const BAND_MIN = 132;
const NODE_R = 7;

interface Placement {
  x: number;
  y: number;
}

/**
 * 按文献成簇的布局：每篇文献一个横向条带（Group-in-a-Box 的线性 meta-layout），
 * 条带内独立跑力导向，跨条带的边画成贝塞尔曲线。
 *
 * 不做全局力导向是有意的：全局布局会让两篇不相干的文献互相挤成一团，
 * 看不出「谁和谁在一篇里」，而簇的边界恰好承载了这个信息。
 */
function useBandLayout(
  bands: { key: string; nodes: GraphNode[] }[],
  edges: GraphEdge[],
): { placements: Map<string, Placement>; bandTops: Map<string, number>; heights: number[]; total: number } {
  const [, setTick] = useState(0);
  const store = useRef<{ placements: Map<string, Placement>; bandTops: Map<string, number>; heights: number[]; total: number }>({
    placements: new Map(),
    bandTops: new Map(),
    heights: [],
    total: 0,
  });

  const signature = bands.map((band) => `${band.key}:${band.nodes.map((node) => node.id).join(',')}`).join('|') +
    `#${edges.map((edge) => `${edge.from}>${edge.to}`).join(',')}`;

  useEffect(() => {
    let raf = 0;
    const placements = new Map<string, Placement>();
    const bandTops = new Map<string, number>();
    const heights = bands.map((band) => Math.max(BAND_MIN, Math.min(420, 56 + band.nodes.length * 13)));
    let top = 0;
    for (let i = 0; i < bands.length; i += 1) {
      const band = bands[i];
      const height = heights[i];
      if (!band || height == null) continue;
      bandTops.set(band.key, top);
      top += height + 14;
    }
    const total = Math.max(160, top);

    const local: { id: string; x: number; y: number; vx: number; vy: number }[] = [];
    const index = new Map<string, number>();
    bands.forEach((band, bandIndex) => {
      const height = heights[bandIndex] ?? BAND_MIN;
      const bandTop = bandTops.get(band.key) ?? 0;
      band.nodes.forEach((node, i) => {
        const angle = i * 2.399963;
        const radius = 26 + Math.sqrt(i) * 26;
        index.set(node.id, local.length);
        local.push({
          id: node.id,
          x: BAND_WIDTH / 2 + Math.cos(angle) * radius * 1.8,
          y: bandTop + height / 2 + Math.sin(angle) * radius * 0.7,
          vx: 0,
          vy: 0,
        });
      });
    });

    const bandOf = new Map<string, number>();
    const membersByBand = bands.map(() => [] as number[]);
    bands.forEach((band, bandIndex) => band.nodes.forEach((node) => bandOf.set(node.id, bandIndex)));
    local.forEach((item, index) => membersByBand[bandOf.get(item.id) ?? 0]?.push(index));

    // 只把带内边当作弹簧；跨带的边用曲线表达，不参与受力，
    // 否则两篇的节点会被互相拖拽、簇就散了。
    const springs: [number, number][] = [];
    for (const edge of edges) {
      const a = index.get(edge.from);
      const b = index.get(edge.to);
      if (a == null || b == null || a === b) continue;
      const bandA = bandOf.get(edge.from);
      const bandB = bandOf.get(edge.to);
      if (bandA === bandB) springs.push([a, b]);
    }

    let step = 0;
    const iterate = () => {
      for (const members of membersByBand) {
        for (let memberIndex = 0; memberIndex < members.length; memberIndex += 1) {
          const i = members[memberIndex];
          const a = i == null ? undefined : local[i];
          if (!a || i == null) continue;
          for (let otherIndex = memberIndex + 1; otherIndex < members.length; otherIndex += 1) {
            const j = members[otherIndex];
            const b = j == null ? undefined : local[j];
            if (!b) continue;
            const dx = a.x - b.x;
            const dy = a.y - b.y;
            const dist = Math.hypot(dx, dy) || 0.01;
            const repulsion = 3600 / (dist * dist);
            const fx = (dx / dist) * repulsion;
            const fy = (dy / dist) * repulsion;
            a.vx += fx;
            a.vy += fy;
            b.vx -= fx;
            b.vy -= fy;
          }
        }
      }
      for (const a of local) {
        const bandA = bandOf.get(a.id) ?? 0;
        const height = heights[bandA] ?? BAND_MIN;
        const bandTop = bandTops.get(bands[bandA]?.key ?? '') ?? 0;
        // 带内重力：把节点压在各自条带的水平中线上。
        const midY = bandTop + height / 2;
        a.vy += (midY - a.y) * 0.06;
        a.vx += (BAND_WIDTH / 2 - a.x) * 0.0012;
      }
      for (const [i, j] of springs) {
        const a = local[i];
        const b = local[j];
        if (!a || !b) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy) || 0.01;
        const pull = (dist - 92) * 0.02;
        const fx = (dx / dist) * pull;
        const fy = (dy / dist) * pull;
        a.vx += fx;
        a.vy += fy;
        b.vx -= fx;
        b.vy -= fy;
      }
      for (const item of local) {
        const bandIndex = bandOf.get(item.id) ?? 0;
        const height = heights[bandIndex] ?? BAND_MIN;
        const bandTop = bandTops.get(bands[bandIndex]?.key ?? '') ?? 0;
        item.vx *= 0.84;
        item.vy *= 0.84;
        item.x = Math.max(NODE_R + 30, Math.min(BAND_WIDTH - NODE_R - 30, item.x + Math.max(-16, Math.min(16, item.vx))));
        item.y = Math.max(bandTop + 22, Math.min(bandTop + height - 22, item.y + Math.max(-16, Math.min(16, item.vy))));
      }
      step += 1;
      if (step < 260) {
        raf = requestAnimationFrame(iterate);
        if (step % 8 === 0) {
          for (const item of local) placements.set(item.id, { x: item.x, y: item.y });
          store.current = { placements: new Map(placements), bandTops, heights, total };
          setTick((value) => value + 1);
        }
      } else {
        for (const item of local) placements.set(item.id, { x: item.x, y: item.y });
        store.current = { placements, bandTops, heights, total };
        setTick((value) => value + 1);
      }
    };
    raf = requestAnimationFrame(iterate);
    return () => cancelAnimationFrame(raf);
    // 布局只在「哪些节点在哪个带里」或边集变化时重算。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);

  return store.current;
}

function NetworkView({
  sharedNodes,
  paperGroups,
  edges,
  crossPaperEdges,
  nodeById,
  selectedEntity,
  onPick,
  onPickEdge,
}: {
  sharedNodes: GraphNode[];
  paperGroups: { paper: GraphPaper; nodes: GraphNode[] }[];
  edges: GraphEdge[];
  crossPaperEdges: GraphEdge[];
  nodeById: Map<string, GraphNode>;
  selectedEntity: string | null;
  onPick: (id: string, paperKey: string | null) => void;
  onPickEdge: (edgeId: string) => void;
}) {
  const bands = useMemo(() => {
    const list: { key: string; label: string; nodes: GraphNode[]; shared: boolean }[] = [];
    if (sharedNodes.length) list.push({ key: '__shared__', label: '共有实体', nodes: sharedNodes, shared: true });
    for (const group of paperGroups) {
      if (group.nodes.length) list.push({ key: group.paper.key, label: group.paper.title, nodes: group.nodes, shared: false });
    }
    return list;
  }, [sharedNodes, paperGroups]);

  const bandOf = useMemo(() => {
    const map = new Map<string, number>();
    bands.forEach((band, index) => band.nodes.forEach((node) => map.set(node.id, index)));
    return map;
  }, [bands]);
  const bandIndexByKey = useMemo(() => new Map(bands.map((band, index) => [band.key, index])), [bands]);

  const { placements, bandTops, heights, total } = useBandLayout(
    bands.map((band) => ({ key: band.key, nodes: band.nodes })),
    edges,
  );

  if (!bands.length) return <p className="graph-empty">当前筛选下没有节点。</p>;

  return (
    <div className="graph-network-wrap">
      {sharedNodes.length === 0 ? (
        <p className="graph-network-note">
          没有共有实体：这些论文之间连术语层面的重合都没有。分成互不相连的两簇是如实呈现，
          而不是把两篇硬凑成一张网 —— 真正的比较结论就是「它们不共享概念」。
        </p>
      ) : crossPaperEdges.length === 0 ? (
        <p className="graph-network-note soft">
          {sharedNodes.length} 个共有实体把各篇连了起来（虚线），但还没有一条关系本身被两篇共同引用。
          跨文献的关联先看这些共有实体。
        </p>
      ) : null}
      <svg className="graph-network" viewBox={`0 0 ${BAND_WIDTH} ${total}`} width="100%" style={{ height: total }}>
        <defs>
          {KIND_ORDER.map((kind) => (
            <marker
              key={kind}
              id={`band-arrow-${kind}`}
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="5"
              markerHeight="5"
              orient="auto-start-reverse"
            >
              <path d="M 0 0 L 10 5 L 0 10 z" fill={KIND_META[kind]?.hex ?? 'var(--color-accent)'} />
            </marker>
          ))}
        </defs>

        {bands.map((band) => {
          const top = bandTops.get(band.key) ?? 0;
          const height = heights[bandIndexByKey.get(band.key) ?? -1] ?? BAND_MIN;
          return (
            <g key={band.key}>
              <rect
                className={`graph-band${band.shared ? ' shared' : ''}`}
                x={8}
                y={top}
                width={BAND_WIDTH - 16}
                height={height}
                rx={10}
              />
              <text className="graph-band-title" x={20} y={top + 20}>
                {band.shared ? `共有实体（${band.nodes.length}）` : `${shortLabel(band.label, 52)}（${band.nodes.length}）`}
              </text>
            </g>
          );
        })}

        {/* 先画跨带曲线，再画带内边，最后画节点——保证节点压在线上方。 */}
        {edges.map((edge) => {
          const a = placements.get(edge.from);
          const b = placements.get(edge.to);
          if (!a || !b) return null;
          const bandA = bandOf.get(edge.from) ?? -1;
          const bandB = bandOf.get(edge.to) ?? -1;
          const cross = bandA !== bandB;
          const midY = (a.y + b.y) / 2;
          const d = cross
            ? `M ${a.x} ${a.y} C ${a.x} ${midY} ${b.x} ${midY} ${b.x} ${b.y}`
            : `M ${a.x} ${a.y} L ${b.x} ${b.y}`;
          const kind = nodeById.get(edge.from)?.kind ?? 'concept';
          return (
            <g key={edge.id}>
              <path
                className={`graph-band-edge${cross ? ' cross' : ''}`}
                d={d}
                markerEnd={`url(#band-arrow-${kind})`}
              />
              <path
                className="graph-band-edge-hit"
                d={d}
                onClick={() => onPickEdge(edge.id)}
                data-cross={cross ? 'true' : undefined}
              />
            </g>
          );
        })}

        {bands.map((band) =>
          band.nodes.map((node) => {
            const point = placements.get(node.id);
            if (!point) return null;
            const active = selectedEntity === node.id;
            return (
              <g
                key={node.id}
                className={`graph-band-node ${KIND_META[node.kind]?.tone ?? ''}${active ? ' active' : ''}`}
                transform={`translate(${point.x} ${point.y})`}
                onClick={() => onPick(node.id, band.shared ? null : band.key)}
              >
                <title>{node.label}</title>
                <circle r={node.docs.length > 1 ? NODE_R + 2 : NODE_R} />
                <text y={-NODE_R - 5}>{shortLabel(node.label, 16)}</text>
              </g>
            );
          }),
        )}
      </svg>
      <p className="graph-hint">每篇文献一簇，簇内是它自己的概念/方法/结论；跨簇曲线才是跨文献关联。点节点或连线看原文依据。</p>
    </div>
  );
}

/* ---------------- 结论（论证链退化形态） ---------------- */

/**
 * 不画「概念→方法→结论」链条：实测 conclusion 只占 4%、≥2 跳链条仅 1 条，
 * 画出来是个空壳。退化成按结论分组的列表——结论、它的关系、原文依据。
 */
function ConclusionsView({
  nodes,
  edges,
  nodeById,
  titleByKey,
  onPick,
  onCite,
}: {
  nodes: GraphNode[];
  edges: GraphEdge[];
  nodeById: Map<string, GraphNode>;
  titleByKey: Map<string, string>;
  onPick: (id: string, paperKey: string | null) => void;
  onCite: (target: { key: string; page: number }) => void;
}) {
  if (!nodes.length) {
    return (
      <p className="graph-empty">
        没有抽到结论类实体。结论是「这篇论文得出了什么」的落点，值得在抽取时专门要求；
        现在可以回「抽取管理」重抽某篇试试。
      </p>
    );
  }
  return (
    <div className="graph-conclusions">
      {nodes.map((node) => {
        const incoming = edges.filter((edge) => edge.to === node.id);
        const papers = node.docs;
        return (
          <section key={node.id} className="graph-conclusion">
            <header>
              <span className="graph-dot graph-kind-conclusion" />
              <button type="button" className="graph-conclusion-title" onClick={() => onPick(node.id, null)}>
                {node.label}
              </button>
              <span className="graph-evidence-count">
                {papers.map((key) => shortLabel(titleByKey.get(key) ?? key, 22)).join('、')}
              </span>
            </header>
            {incoming.length ? (
              <ul className="graph-conclusion-relations">
                {incoming.map((edge) => {
                  const from = nodeById.get(edge.from);
                  return (
                    <li key={edge.id}>
                      <p className="graph-conclusion-relation">
                        <span className={`graph-kind-tag ${KIND_META[from?.kind ?? '']?.tone ?? ''}`}>
                          {KIND_META[from?.kind ?? '']?.label ?? from?.kind}
                        </span>
                        <button type="button" onClick={() => onPick(edge.from, null)}>
                          {from?.label ?? edge.from}
                        </button>
                        <span className="text-ink-faint">{edge.label}→</span>
                        <span>本结论</span>
                      </p>
                      <EvidenceList evidence={edge.evidence} onCite={onCite} compact />
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="text-[11px] text-ink-faint">这条结论没有带证据的入边（可能是抽取时只列了结论）。</p>
            )}
          </section>
        );
      })}
    </div>
  );
}

/* ---------------- 时间脉络与交叉研究空白 ---------------- */

function TimelineAndGapsView({
  papers,
  documents,
  nodes,
  edges,
  titleByKey,
  onCreateGapIdea,
  onPick,
  onPickEdge,
}: {
  papers: GraphPaper[];
  documents: { id: string; key: string; title: string; year?: number | null }[];
  nodes: GraphNode[];
  edges: GraphEdge[];
  titleByKey: Map<string, string>;
  onCreateGapIdea: (method: GraphNode, concept: GraphNode) => void;
  onPick: (id: string, paperKey: string | null) => void;
  onPickEdge: (edgeId: string) => void;
}) {
  const yearByKey = useMemo(
    () => new Map(documents.map((doc) => [doc.key, doc.year ?? null] as const)),
    [documents],
  );

  const yearGroups = useMemo(() => {
    const groups = new Map<number, GraphPaper[]>();
    for (const paper of papers) {
      const year = yearByKey.get(paper.key) ?? 0;
      const list = groups.get(year) ?? [];
      list.push(paper);
      groups.set(year, list);
    }
    return [...groups.entries()].sort(([a], [b]) => {
      if (a === 0) return 1;
      if (b === 0) return -1;
      return a - b;
    });
  }, [papers, yearByKey]);

  const topMethods = useMemo(
    () =>
      nodes
        .filter((n) => n.kind === 'method')
        .sort((a, b) => b.docs.length - a.docs.length || a.label.localeCompare(b.label, 'zh'))
        .slice(0, 6),
    [nodes],
  );
  const topConcepts = useMemo(
    () =>
      nodes
        .filter((n) => n.kind === 'concept')
        .sort((a, b) => b.docs.length - a.docs.length || a.label.localeCompare(b.label, 'zh'))
        .slice(0, 6),
    [nodes],
  );

  const pairEdges = useMemo(() => {
    const lookup = new Map<string, GraphEdge[]>();
    for (const edge of edges) {
      for (const pairKey of [`${edge.from}::${edge.to}`, `${edge.to}::${edge.from}`]) {
        const list = lookup.get(pairKey) ?? [];
        list.push(edge);
        lookup.set(pairKey, list);
      }
    }
    return lookup;
  }, [edges]);

  return (
    <div className="graph-timeline-wrap">
      <section className="graph-timeline-section">
        <header className="graph-timeline-head">
          <h2>按年份技术演进脉络</h2>
          <span>仅统计已抽取图谱的 {papers.length} 篇论文</span>
        </header>
        <div className="graph-timeline-list">
          {yearGroups.map(([year, groupPapers]) => (
            <div key={year} className="graph-timeline-year">
              <div className="graph-timeline-badge">{year > 0 ? year : '年份未标注'}</div>
              <div className="graph-timeline-papers">
                {groupPapers.map((paper) => {
                  const paperNodes = nodes
                    .filter((n) => n.docs.includes(paper.key))
                    .sort((a, b) => b.docs.length - a.docs.length)
                    .slice(0, 8);
                  return (
                    <article key={paper.key} className="graph-timeline-card">
                      <h3>{titleByKey.get(paper.key) ?? paper.title}</h3>
                      <div className="graph-timeline-chips">
                        {paperNodes.map((node) => (
                          <button
                            key={node.id}
                            type="button"
                            className={`graph-chip ${KIND_META[node.kind]?.tone ?? ''}${node.docs.length > 1 ? ' shared' : ''}`}
                            onClick={() => onPick(node.id, paper.key)}
                            title={node.docs.length > 1 ? `跨 ${node.docs.length} 篇共享` : '本篇实体'}
                          >
                            {shortLabel(node.label, 22)}
                            {node.docs.length > 1 ? ` · ${node.docs.length}篇` : ''}
                          </button>
                        ))}
                      </div>
                    </article>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="graph-timeline-section">
        <header className="graph-timeline-head">
          <h2>方法 × 概念/问题 交叉空白矩阵</h2>
          <span>无直接证据连线的格子代表当前已抽取文献中的潜在研究空白</span>
        </header>
        {topMethods.length && topConcepts.length ? (
          <div className="graph-matrix-wrap">
            <table className="graph-matrix graph-gap-matrix">
              <thead>
                <tr>
                  <th className="graph-matrix-corner">方法 \ 概念与问题</th>
                  {topConcepts.map((concept) => (
                    <th key={concept.id}>
                      <button type="button" onClick={() => onPick(concept.id, null)}>
                        {shortLabel(concept.label, 18)}
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {topMethods.map((method) => (
                  <tr key={method.id}>
                    <th>
                      <button type="button" onClick={() => onPick(method.id, null)}>
                        {shortLabel(method.label, 20)}
                      </button>
                    </th>
                    {topConcepts.map((concept) => {
                      const hits = pairEdges.get(`${method.id}::${concept.id}`) ?? [];
                      if (!hits.length) {
                        return (
                          <td key={concept.id} className="graph-gap-empty">
                            <button type="button" onClick={() => onCreateGapIdea(method, concept)} title="把这一未连接组合转为研究想法">
                              未连接 · 转为想法
                            </button>
                          </td>
                        );
                      }
                      const first = hits[0]!;
                      return (
                        <td key={concept.id} className="graph-gap-hit">
                          <button type="button" onClick={() => onPickEdge(first.id)}>
                            {first.label} ({hits.length})
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="graph-hint">需要同时存在「方法」与「概念」类实体，才能生成交叉矩阵。</p>
        )}
      </section>
    </div>
  );
}

/* ---------------- 详情面板 ---------------- */

function EntityDetail({
  node,
  relations,
  allRelations,
  focusPaper,
  focusPaperTitle,
  nodeById,
  titleByKey,
  onClearPaper,
  onPickEdge,
  onPickEntity,
  onAsk,
  onCompare,
  onCreateIdea,
  onCite,
  onClose,
}: {
  node: GraphNode | null;
  relations: GraphEdge[];
  allRelations: GraphEdge[];
  focusPaper: string | null;
  focusPaperTitle: string | null;
  nodeById: Map<string, GraphNode>;
  titleByKey: Map<string, string>;
  onClearPaper: () => void;
  onPickEdge: (edgeId: string) => void;
  onPickEntity: (entityId: string) => void;
  onAsk: (node: GraphNode) => void;
  onCompare: (node: GraphNode) => void;
  onCreateIdea: (node: GraphNode) => void;
  onCite: (target: { key: string; page: number }) => void;
  onClose: () => void;
}) {
  if (!node) {
    return (
      <div className="graph-detail">
        <p className="text-[11px] text-ink-faint">这个实体已不在图谱里（可能被重抽覆盖）。</p>
        <button type="button" className="graph-chip" onClick={onClose}>
          关闭
        </button>
      </div>
    );
  }
  return (
    <div className="graph-detail">
      <div className="graph-detail-head">
        <span className={`graph-kind-tag ${KIND_META[node.kind]?.tone ?? ''}`}>
          {KIND_META[node.kind]?.label ?? node.kind}
        </span>
        <button type="button" className="graph-close" onClick={onClose} title="关闭（Esc）">
          ×
        </button>
      </div>
      <h2>{node.label}</h2>
      {node.aliases?.length ? (
        <p className="graph-alias">别名：{node.aliases.join('、')}</p>
      ) : null}
      <p className="graph-detail-meta">
        出现在 {node.docs.length} 篇：
        {node.docs.map((key) => shortLabel(titleByKey.get(key) ?? key, 24)).join('、')}
      </p>
      <div className="graph-detail-actions">
        <Button size="sm" variant="secondary" onClick={() => onAsk(node)}>以此子图追问 AI</Button>
        {node.docs.length >= 2 ? <Button size="sm" variant="secondary" onClick={() => onCompare(node)}>对照这 {Math.min(node.docs.length, 4)} 篇论文</Button> : null}
        <Button size="sm" variant="secondary" onClick={() => onCreateIdea(node)}>转为研究想法</Button>
      </div>

      {focusPaper ? (
        <p className="graph-focus">
          只看《{shortLabel(focusPaperTitle ?? focusPaper, 30)}》
          <button type="button" onClick={onClearPaper}>
            看全部 {allRelations.length} 条
          </button>
        </p>
      ) : null}

      <p className="graph-section-label">
        关系 {relations.length} 条{relations.length ? '（每条都有原文依据）' : ''}
      </p>
      {relations.length ? (
        <ul className="graph-evidence-list">
          {relations.map((edge) => {
            const otherId = edge.from === node.id ? edge.to : edge.from;
            const other = nodeById.get(otherId);
            const outgoing = edge.from === node.id;
            return (
              <li key={edge.id}>
                <div className="graph-relation-head">
                  <button
                    type="button"
                    className="graph-relation-neighbor"
                    onClick={() => onPickEntity(otherId)}
                    title={`聚焦 ${other?.label ?? otherId}`}
                  >
                    <span className={`graph-dot ${KIND_META[other?.kind ?? '']?.tone ?? ''}`} />
                    <span className="graph-relation-text">
                      {outgoing
                        ? `${node.label} —${edge.label}→ ${other?.label ?? otherId}`
                        : `${other?.label ?? otherId} —${edge.label}→ ${node.label}`}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="graph-evidence-count graph-relation-evidence"
                    onClick={() => onPickEdge(edge.id)}
                    title="看这条关系的全部原文依据"
                  >
                    {edge.evidence.length} 条依据
                  </button>
                </div>
                <EvidenceList evidence={edge.evidence} onCite={onCite} compact />
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-[11px] text-ink-faint">这篇里它没有带证据的关系。</p>
      )}
    </div>
  );
}

function EdgeDetail({
  edge,
  nodeById,
  onClose,
  onCite,
}: {
  edge: GraphEdge | null;
  nodeById: Map<string, GraphNode>;
  onClose: () => void;
  onCite: (target: { key: string; page: number }) => void;
}) {
  if (!edge) {
    return (
      <div className="graph-detail">
        <p className="text-[11px] text-ink-faint">这条关系已不在图谱里。</p>
        <button type="button" className="graph-chip" onClick={onClose}>
          关闭
        </button>
      </div>
    );
  }
  const from = nodeById.get(edge.from);
  const to = nodeById.get(edge.to);
  return (
    <div className="graph-detail">
      <div className="graph-detail-head">
        <span className="text-[11px] text-ink-faint">关系</span>
        <button type="button" className="graph-close" onClick={onClose} title="关闭（Esc）">
          ×
        </button>
      </div>
      <p className="graph-relation-line">
        <span className={KIND_META[from?.kind ?? '']?.tone}>{from?.label ?? edge.from}</span>
        <span className="mx-1 text-ink-faint">—{edge.label}→</span>
        <span className={KIND_META[to?.kind ?? '']?.tone}>{to?.label ?? edge.to}</span>
      </p>
      <p className="graph-detail-meta">
        出现在 {edge.docs.length} 篇文献 · {edge.evidence.length} 条原文依据
      </p>
      <p className="graph-section-label">原文依据</p>
      <EvidenceList evidence={edge.evidence} onCite={onCite} />
    </div>
  );
}

/** 证据列表：每条都能点回原文那一页，这是整个视图的硬要求。 */
function EvidenceList({
  evidence,
  onCite,
  compact,
}: {
  evidence: GraphEvidence[];
  onCite: (target: { key: string; page: number }) => void;
  compact?: boolean;
}) {
  if (!evidence.length) return null;
  const shown = compact ? evidence.slice(0, 1) : evidence;
  return (
    <ul className="graph-evidence-list">
      {shown.map((item, index) => (
        <li key={`${item.paperKey}-${item.page}-${index}`}>
          <button
            type="button"
            className="graph-evidence-jump"
            onClick={() => onCite({ key: item.paperKey, page: item.page })}
            title="跳到原文这一页"
          >
            <span className="graph-evidence-head">
              <span className="graph-evidence-title">{item.paperTitle || item.paperKey}</span>
              <span className="graph-page">第 {item.page} 页</span>
            </span>
            <blockquote className="graph-quote">{item.excerpt}</blockquote>
          </button>
        </li>
      ))}
      {compact && evidence.length > 1 ? (
        <li className="graph-evidence-more">另有 {evidence.length - 1} 条同类依据</li>
      ) : null}
    </ul>
  );
}

/* ---------------- 抽取管理 ---------------- */

function PaperDetail({
  paper,
  titleByKey,
  nodes,
  onPick,
  onClose,
}: {
  paper: GraphPaper | null;
  titleByKey: Map<string, string>;
  nodes: GraphNode[];
  onPick: (entityId: string) => void;
  onClose: () => void;
}) {
  if (!paper) return null;
  return (
    <div className="graph-detail">
      <div className="graph-detail-head">
        <span className="graph-section-label">论文</span>
        <button type="button" className="graph-close" onClick={onClose} aria-label="关闭论文详情">×</button>
      </div>
      <h2 className="graph-detail-title">{titleByKey.get(paper.key) ?? paper.title ?? paper.key}</h2>
      <p className="graph-detail-summary">包含 {nodes.length} 个图谱实体。选择一个实体查看关系和原文依据。</p>
      <ul className="graph-pending-list">
        {nodes.map((node) => (
          <li key={node.id}>
            <button type="button" className="graph-chip" onClick={() => onPick(node.id)}>
              {node.label}
            </button>
            <span className="graph-evidence-count">{KIND_META[node.kind]?.label ?? node.kind}</span>
          </li>
        ))}
        {!nodes.length ? <li className="text-[11px] text-ink-faint">当前筛选下没有实体。</li> : null}
      </ul>
    </div>
  );
}

/* ---------------- 抽取管理 ---------------- */

function PapersPanel({
  pending,
  papers,
  busyKey,
  batchJob,
  onExtract,
  onBatch,
  onCancelBatch,
  onRemove,
  onClose,
}: {
  pending: { key: string; title: string }[];
  papers: GraphPaper[];
  busyKey: string | null;
  batchJob: GraphBatchJob | null;
  onExtract: (key: string, force: boolean) => Promise<void>;
  onBatch: () => void;
  onCancelBatch: () => void;
  onRemove: (key: string) => Promise<void>;
  onClose: () => void;
}) {
  return (
    <div className="graph-papers">
      <div className="graph-papers-head">
        <span className="graph-section-label">抽取管理</span>
        <button type="button" className="graph-close" onClick={onClose}>
          ×
        </button>
      </div>
      <div className="graph-papers-cols">
        <div>
          <p className="graph-section-label">未抽取 {pending.length}</p>
          {pending.length ? (
            <button
              type="button"
              className="graph-chip graph-batch-start"
              disabled={Boolean(batchJob && (batchJob.state === 'queued' || batchJob.state === 'running'))}
              onClick={onBatch}
            >
              批量抽取当前范围未抽取论文（{pending.length}）
            </button>
          ) : null}
          {batchJob ? (
            <div className="graph-batch-status" role="status">
              <strong>{batchJob.state === 'queued' ? '排队中' : batchJob.state === 'running' ? '批量抽取中' : batchJob.state === 'succeeded' ? '批量抽取完成' : batchJob.state === 'cancelled' ? '批量任务已取消' : '部分抽取失败'}</strong>
              <span>{batchJob.progress || batchJob.error || ''}</span>
              {batchJob.state === 'queued' || batchJob.state === 'running' ? (
                <>
                  <div className="graph-batch-progress"><i style={{ width: `${batchJob.percent ?? 0}%` }} /></div>
                  <button type="button" className="graph-chip" onClick={onCancelBatch}>取消队列</button>
                </>
              ) : null}
              {batchJob.error ? <small>{batchJob.error}</small> : null}
            </div>
          ) : null}
          {pending.length ? (
            <ul className="graph-pending-list">
              {pending.map((doc) => (
                <li key={doc.key}>
                  <span className="graph-pending-title" title={doc.title}>
                    {doc.title}
                  </span>
                  <button
                    type="button"
                    className="graph-chip"
                    disabled={busyKey === doc.key}
                    onClick={() => void onExtract(doc.key, false)}
                  >
                    {busyKey === doc.key ? '抽取中…' : '抽取'}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[11px] text-ink-faint">库里有正文缓存的文献都已抽取。</p>
          )}
        </div>
        <div>
          <p className="graph-section-label">已抽取 {papers.length}</p>
          <ul className="graph-pending-list">
            {papers.map((paper) => (
              <li key={paper.key}>
                <span className="graph-pending-title" title={paper.title}>
                  {paper.title}
                </span>
                <span className="graph-evidence-count">
                  {paper.nodeCount} 节点 · {paper.relationCount} 关系
                  {paper.dropped ? ` · 丢弃 ${paper.dropped}` : ''}
                </span>
                <span className="flex shrink-0 gap-1">
                  <button
                    type="button"
                    className="graph-chip"
                    disabled={busyKey === paper.key}
                    onClick={() => void onExtract(paper.key, true)}
                  >
                    {busyKey === paper.key ? '…' : '重抽取'}
                  </button>
                  <button
                    type="button"
                    className="graph-chip danger"
                    disabled={busyKey === paper.key}
                    onClick={() => void onRemove(paper.key)}
                  >
                    移除
                  </button>
                </span>
              </li>
            ))}
            {!papers.length ? <li className="text-[11px] text-ink-faint">暂无</li> : null}
          </ul>
        </div>
      </div>
    </div>
  );
}


