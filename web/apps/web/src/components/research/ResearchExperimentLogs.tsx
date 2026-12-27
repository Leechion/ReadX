import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  api,
  downloadExperimentLogsXlsx,
  experimentLogAssetUrl,
  type ExperimentFigure,
  type ExperimentLogItem,
  type ExperimentMetric,
  type ExperimentStatus,
} from '../../api/client';
import { askLingshuFromWorkbench } from '../../lib/researchWorkbench';
import {
  GlassBadge,
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  GlassCard,
  GlassSelect,
  GlassSwap,
  GlassTabs,
  ImageAccordion,
  ImageCompare,
  RxBorderBeam,
  RxDotStatus,
  RxStackedPills,
  RxThinkingOrb,
} from '../leibox';
import { AppDialog } from '../AppDialog';
import { LabElasticResizer } from './researchbot/leibox/LabLeiBoxKit';
import { MathText } from '../FormulaContent';
import { Icon } from '../ui/Icon';
import { Select } from '../ui/Primitives';
import './experiment-logs.css';

const STATUS_LABELS: Record<ExperimentStatus, string> = {
  completed: '已完成',
  running: '运行中',
  planned: '规划中',
  archived: '已归档',
  failed: '失败',
};

const STATUS_TAB_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'completed', label: '已完成' },
  { value: 'running', label: '运行中' },
  { value: 'planned', label: '规划中' },
  { value: 'archived', label: '归档' },
] as const;

type ServerFilter = string;

type SshConfigCandidate = {
  alias: string;
  name: string;
  host: string;
  port: number;
  sshUser: string;
  authKind: string;
  authRef: string;
  proxyJump: string;
  alreadyAdded: boolean;
};

type ServerFormDraft = {
  id?: string;
  name: string;
  host: string;
  port: string;
  sshUser: string;
  authKind: 'key_path' | 'secret_password';
  authRef: string;
  secretValue: string;
  hasSecret: boolean;
  proxyJump: string;
  experimentRootsText: string;
};

type ServerModalTab = 'nodes' | 'form' | 'import';

type ProbedServerCard = {
  id: string;
  name: string;
  host: string;
  port?: number;
  sshUser: string;
  authKind?: string;
  authRef?: string;
  hasSecret?: boolean;
  proxyJump?: string;
  experimentRoots?: string[];
  probedAt: string;
  ok: boolean;
  hardware: {
    ok?: boolean;
    hostname?: string;
    summary?: string;
    cpuCores?: number;
    ramMb?: number;
    ramTotalMb?: number;
    ramGb?: number;
    ramAvailMb?: number;
    ramAvailableMb?: number;
    disks?: unknown[];
    error?: string;
    gpus?: Array<{
      index: number;
      name: string;
      memoryTotalMb: number;
      memoryFreeMb: number;
      utilizationPct: number;
    }>;
  };
};

function hostToneClass(host?: string): string {
  const h = (host || '').trim();
  if (!h) return '';
  let hash = 0;
  for (let i = 0; i < h.length; i += 1) {
    hash = (hash * 31 + h.charCodeAt(i)) >>> 0;
  }
  return `is-tone-${hash % 3}`;
}

function emptyServerForm(): ServerFormDraft {
  return {
    name: '',
    host: '',
    port: '22',
    sshUser: '',
    authKind: 'key_path',
    authRef: '',
    secretValue: '',
    hasSecret: false,
    proxyJump: '',
    experimentRootsText: '',
  };
}

function parseRootsInput(text: string): string[] {
  return text
    .split(/[\n,，;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

type GalleryMode = 'grid' | 'accordion' | 'compare';

function renderInlineMarkdown(text: string): ReactNode[] {
  const tokens = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return tokens.map((tok, idx) => {
    if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
      return (
        <strong key={idx}>
          <MathText text={tok.slice(2, -2)} />
        </strong>
      );
    }
    if (tok.startsWith('`') && tok.endsWith('`') && tok.length > 2) {
      return <code key={idx}>{tok.slice(1, -1)}</code>;
    }
    return <MathText key={idx} text={tok} />;
  });
}

function ExperimentMarkdown({ content }: { content: string }) {
  const blocks = useMemo(() => {
    const lines = content.replace(/\r\n/g, '\n').split('\n');
    const nodes: ReactNode[] = [];
    let i = 0;
    let key = 0;

    while (i < lines.length) {
      const line = lines[i] ?? '';
      const trimmed = line.trim();
      if (!trimmed) {
        i += 1;
        continue;
      }

      if (trimmed.startsWith('```')) {
        const codeLines: string[] = [];
        i += 1;
        while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
          codeLines.push(lines[i] ?? '');
          i += 1;
        }
        i += 1;
        nodes.push(
          <pre key={key++}>
            <code>{codeLines.join('\n')}</code>
          </pre>,
        );
        continue;
      }

      if (trimmed.startsWith('#### ')) {
        nodes.push(<h3 key={key++}>{renderInlineMarkdown(trimmed.slice(5))}</h3>);
        i += 1;
        continue;
      }
      if (trimmed.startsWith('### ')) {
        nodes.push(<h3 key={key++}>{renderInlineMarkdown(trimmed.slice(4))}</h3>);
        i += 1;
        continue;
      }
      if (trimmed.startsWith('## ')) {
        nodes.push(<h2 key={key++}>{renderInlineMarkdown(trimmed.slice(3))}</h2>);
        i += 1;
        continue;
      }
      if (trimmed.startsWith('# ')) {
        nodes.push(<h2 key={key++}>{renderInlineMarkdown(trimmed.slice(2))}</h2>);
        i += 1;
        continue;
      }

      if (trimmed.startsWith('> ')) {
        const quoteLines: string[] = [];
        while (i < lines.length && (lines[i] ?? '').trim().startsWith('> ')) {
          quoteLines.push((lines[i] ?? '').trim().slice(2));
          i += 1;
        }
        nodes.push(
          <blockquote key={key++}>{renderInlineMarkdown(quoteLines.join(' '))}</blockquote>,
        );
        continue;
      }

      if (/^[-*]\s+/.test(trimmed)) {
        const items: string[] = [];
        while (i < lines.length && /^[-*]\s+/.test((lines[i] ?? '').trim())) {
          items.push((lines[i] ?? '').trim().replace(/^[-*]\s+/, ''));
          i += 1;
        }
        nodes.push(
          <ul key={key++}>
            {items.map((item, idx) => (
              <li key={idx}>{renderInlineMarkdown(item)}</li>
            ))}
          </ul>,
        );
        continue;
      }

      if (/^\d+\.\s+/.test(trimmed)) {
        const items: string[] = [];
        while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? '').trim())) {
          items.push((lines[i] ?? '').trim().replace(/^\d+\.\s+/, ''));
          i += 1;
        }
        nodes.push(
          <ol key={key++}>
            {items.map((item, idx) => (
              <li key={idx}>{renderInlineMarkdown(item)}</li>
            ))}
          </ol>,
        );
        continue;
      }

      if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
        const tableLines: string[] = [];
        while (i < lines.length && (lines[i] ?? '').trim().startsWith('|')) {
          tableLines.push((lines[i] ?? '').trim());
          i += 1;
        }
        const parsedRows = tableLines
          .filter((ln) => !/^\|[\s:|-]+\|$/.test(ln))
          .map((ln) =>
            ln
              .replace(/^\|/, '')
              .replace(/\|$/, '')
              .split('|')
              .map((cell) => cell.trim()),
          );
        if (parsedRows.length > 0) {
          const [hdr, ...bodyRows] = parsedRows;
          nodes.push(
            <div key={key++} className="exp-table-wrap" style={{ margin: '10px 0' }}>
              <table className="exp-table">
                {hdr ? (
                  <thead>
                    <tr>
                      {hdr.map((h, hIdx) => (
                        <th key={hIdx}>{renderInlineMarkdown(h)}</th>
                      ))}
                    </tr>
                  </thead>
                ) : null}
                {bodyRows.length > 0 ? (
                  <tbody>
                    {bodyRows.map((r, rIdx) => (
                      <tr key={rIdx}>
                        {r.map((c, cIdx) => (
                          <td key={cIdx}>{renderInlineMarkdown(c)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                ) : null}
              </table>
            </div>,
          );
          continue;
        }
      }

      const para: string[] = [];
      while (
        i < lines.length &&
        (lines[i] ?? '').trim() !== '' &&
        !(lines[i] ?? '').trim().startsWith('#') &&
        !(lines[i] ?? '').trim().startsWith('```') &&
        !(lines[i] ?? '').trim().startsWith('> ') &&
        !(lines[i] ?? '').trim().startsWith('|') &&
        !/^[-*]\s+/.test((lines[i] ?? '').trim()) &&
        !/^\d+\.\s+/.test((lines[i] ?? '').trim())
      ) {
        para.push((lines[i] ?? '').trim());
        i += 1;
      }
      nodes.push(<p key={key++}>{renderInlineMarkdown(para.join(' '))}</p>);
    }
    return nodes;
  }, [content]);

  return <div className="exp-md">{blocks}</div>;
}

type EditorDraft = {
  id?: string;
  project: string;
  title: string;
  category: string;
  status: ExperimentStatus;
  date: string;
  serverHost: string;
  remotePath: string;
  summary: string;
  tagsText: string;
  metricsText: string;
  bodyMd: string;
  pinned: boolean;
};

function itemToDraft(
  item?: ExperimentLogItem | null,
  defaultHost = '',
  defaultRoot = '',
): EditorDraft {
  if (!item) {
    return {
      project: '',
      title: '',
      category: '核心实验',
      status: 'running',
      date: new Date().toISOString().slice(0, 10),
      serverHost: defaultHost,
      remotePath: defaultRoot,
      summary: '',
      tagsText: '',
      metricsText: '',
      bodyMd: '## 实验目标\n\n\n## 实验配置与过程\n\n\n## 关键发现\n\n',
      pinned: false,
    };
  }
  return {
    id: item.id,
    project: item.project,
    title: item.title,
    category: item.category,
    status: item.status,
    date: item.date,
    serverHost: item.serverHost,
    remotePath: item.remotePath,
    summary: item.summary,
    tagsText: item.tags.join(', '),
    metricsText: item.metrics
      .map((m) => [m.label, m.value, m.unit ?? '', m.delta ?? ''].filter(Boolean).join(' | '))
      .join('\n'),
    bodyMd: item.bodyMd,
    pinned: item.pinned,
  };
}

function parseMetricsText(text: string): ExperimentMetric[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, index) => {
      const [label = '', value = '', unit = '', delta = ''] = line.split('|').map((s) => s.trim());
      return {
        label,
        value,
        unit: unit || undefined,
        delta: delta || undefined,
        highlight: index === 0,
      };
    })
    .filter((m) => m.label && m.value);
}

export function ResearchExperimentLogs() {
  const [items, setItems] = useState<ExperimentLogItem[]>([]);
  const [projects, setProjects] = useState<string[]>([]);
  const [stats, setStats] = useState({ total: 0, completed: 0, running: 0, figures: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [query, setQuery] = useState('');
  const [serverFilter, setServerFilter] = useState<ServerFilter>('all');
  const [projectFilter, setProjectFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState<'all' | ExperimentStatus>('all');
  const [selectedId, setSelectedId] = useState<string>('');
  const [listWidth, setListWidth] = useState(344);

  const [galleryMode, setGalleryMode] = useState<GalleryMode>('grid');
  const [compareBeforeIdx, setCompareBeforeIdx] = useState(0);
  const [compareAfterIdx, setCompareAfterIdx] = useState(1);

  const [syncing, setSyncing] = useState(false);
  const [exportingXlsx, setExportingXlsx] = useState(false);
  const [syncNotice, setSyncNotice] = useState<{ text: string; isError?: boolean } | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);

  const [serverModalOpen, setServerModalOpen] = useState(false);
  const [serverModalTab, setServerModalTab] = useState<ServerModalTab>('nodes');
  const [probingServers, setProbingServers] = useState(false);
  const [probedServers, setProbedServers] = useState<ProbedServerCard[]>([]);
  const [probeError, setProbeError] = useState('');
  const [serverForm, setServerForm] = useState<ServerFormDraft>(emptyServerForm);
  const [showServerPassword, setShowServerPassword] = useState(false);
  const [savingServer, setSavingServer] = useState(false);
  const [sshConfigPath, setSshConfigPath] = useState('');
  const [sshConfigItems, setSshConfigItems] = useState<SshConfigCandidate[]>([]);
  const [loadingSshConfig, setLoadingSshConfig] = useState(false);
  const [importingHost, setImportingHost] = useState('');

  const [lightbox, setLightbox] = useState<{ figures: ExperimentFigure[]; index: number; zoom: number } | null>(null);
  const [editor, setEditor] = useState<EditorDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<ExperimentLogItem | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleExportXlsx = useCallback(async () => {
    if (exportingXlsx) return;
    setExportingXlsx(true);
    setSyncNotice(null);
    try {
      const filename = await downloadExperimentLogsXlsx({
        project: projectFilter,
        status: statusFilter,
        server: serverFilter,
        q: query,
      });
      setSyncNotice({ text: `已导出 ${filename}` });
    } catch (err) {
      setSyncNotice({
        text: err instanceof Error ? err.message : '导出 Excel 失败',
        isError: true,
      });
    } finally {
      setExportingXlsx(false);
    }
  }, [exportingXlsx, projectFilter, statusFilter, serverFilter, query]);

  const loadList = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.experimentLogsList();
      setItems(res.experiments ?? []);
      setProjects(res.stats?.projects ?? []);
      setStats({
        total: res.stats?.total ?? (res.experiments?.length ?? 0),
        completed: res.stats?.completed ?? 0,
        running: res.stats?.running ?? 0,
        figures: res.stats?.figures ?? 0,
      });
      setSelectedId((prev) => {
        if (prev && res.experiments.some((e) => e.id === prev)) return prev;
        return res.experiments[0]?.id ?? '';
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载实验日志失败');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadCachedNodes = useCallback(async () => {
    try {
      const res = await api.researchbotComputeNodes();
      const cached: ProbedServerCard[] = (res.nodes ?? [])
        .filter((n) => n.kind === 'remote_ssh' && n.host)
        .map((n) => ({
          id: n.id,
          name: n.name || n.host || '',
          host: n.host ?? '',
          port: n.port ?? 22,
          sshUser: n.sshUser ?? '',
          authKind: n.authKind ?? 'key_path',
          authRef: n.authRef ?? '',
          hasSecret: Boolean(n.hasSecret),
          proxyJump: n.proxyJump ?? '',
          experimentRoots: n.experimentRoots ?? [],
          probedAt: n.lastProbedAt ?? '',
          ok: Boolean(n.lastHardware && (n.lastHardware as { ok?: boolean }).ok !== false),
          hardware: (n.lastHardware ?? {}) as ProbedServerCard['hardware'],
        }));
      setProbedServers(cached);
    } catch {
      // ignore initial node load errors
    }
  }, []);

  useEffect(() => {
    void loadList();
    void loadCachedNodes();
    const onUpdated = () => {
      void loadList();
    };
    window.addEventListener('readx:experiment-logs-updated', onUpdated);
    return () => window.removeEventListener('readx:experiment-logs-updated', onUpdated);
  }, [loadList, loadCachedNodes]);

  const serverNodeMap = useMemo(() => {
    const map = new Map<string, ProbedServerCard>();
    for (const s of probedServers) {
      if (s.host) map.set(s.host, s);
    }
    return map;
  }, [probedServers]);

  const serverLabel = useCallback(
    (host?: string) => {
      const h = (host || '').trim();
      if (!h) return '本机';
      const node = serverNodeMap.get(h);
      if (node?.name) return node.name;
      return h;
    },
    [serverNodeMap],
  );

  const serverPathDisplay = useCallback(
    (host?: string, remotePath?: string) => {
      const h = (host || '').trim();
      const rp = (remotePath || '').trim();
      if (!h) return rp;
      const user = serverNodeMap.get(h)?.sshUser?.trim();
      return user ? `${user}@${h}:${rp}` : `${h}:${rp}`;
    },
    [serverNodeMap],
  );

  const serverTabOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const n of probedServers) {
      if (n.host && !counts.has(n.host)) counts.set(n.host, 0);
    }
    for (const item of items) {
      const h = item.serverHost.trim();
      if (h) counts.set(h, (counts.get(h) ?? 0) + 1);
    }
    const entries = Array.from(counts.entries());
    return [
      { value: 'all', label: `全部 (${items.length})` },
      ...entries.map(([host, count]) => ({
        value: host,
        label: `${serverLabel(host)} (${count})`,
      })),
    ];
  }, [items, probedServers, serverLabel]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (serverFilter !== 'all' && item.serverHost !== serverFilter) return false;
      if (projectFilter !== 'all' && item.project !== projectFilter) return false;
      if (statusFilter !== 'all' && item.status !== statusFilter) return false;
      if (q) {
        const hay = [
          item.title,
          item.project,
          item.category,
          item.summary,
          item.serverHost,
          item.remotePath,
          item.bodyMd,
          ...item.tags,
          ...item.metrics.map((m) => `${m.label} ${m.value} ${m.delta ?? ''}`),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, serverFilter, projectFilter, statusFilter, query]);

  const filteredFigureCount = useMemo(
    () => filtered.reduce((acc, it) => acc + (it.figures?.length ?? 0), 0),
    [filtered],
  );

  const active = useMemo(() => {
    return filtered.find((item) => item.id === selectedId) ?? filtered[0] ?? null;
  }, [filtered, selectedId]);

  useEffect(() => {
    setCompareBeforeIdx(0);
    setCompareAfterIdx(1);
    if ((active?.figures.length ?? 0) < 2 && galleryMode !== 'grid') {
      setGalleryMode('grid');
    }
  }, [active?.id, active?.figures.length, galleryMode]);

  useEffect(() => {
    if (!lightbox) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setLightbox(null);
      else if (ev.key === 'ArrowLeft') {
        setLightbox((cur) =>
          cur ? { ...cur, zoom: 1, index: (cur.index - 1 + cur.figures.length) % cur.figures.length } : null,
        );
      } else if (ev.key === 'ArrowRight') {
        setLightbox((cur) =>
          cur ? { ...cur, zoom: 1, index: (cur.index + 1) % cur.figures.length } : null,
        );
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightbox]);

  const startResize = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = listWidth;
    const onMove = (ev: PointerEvent) => {
      const next = Math.max(260, Math.min(480, startW + (ev.clientX - startX)));
      setListWidth(next);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, [listWidth]);

  const handleProbeServers = useCallback(async () => {
    setProbingServers(true);
    setProbeError('');
    try {
      const res = await api.researchbotProbeAllComputeNodes();
      setProbedServers(res.servers ?? []);
    } catch (err) {
      setProbeError(err instanceof Error ? err.message : '探测服务器算力失败');
    } finally {
      setProbingServers(false);
    }
  }, []);

  const loadSshConfigCandidates = useCallback(async () => {
    setLoadingSshConfig(true);
    try {
      const res = await api.researchbotSshConfig();
      setSshConfigPath(res.configPath ?? '');
      setSshConfigItems(res.entries ?? []);
    } catch {
      setSshConfigItems([]);
    } finally {
      setLoadingSshConfig(false);
    }
  }, []);

  const openServerMonitor = (initialTab: ServerModalTab = 'nodes') => {
    setServerModalTab(initialTab);
    setServerModalOpen(true);
    void loadCachedNodes();
    if (initialTab === 'import') {
      void loadSshConfigCandidates();
    } else if (initialTab === 'nodes' && !probingServers) {
      void handleProbeServers();
    }
  };

  const handleSaveServerNode = async () => {
    const host = serverForm.host.trim();
    if (!host) {
      setProbeError('请填写服务器 Host 或 IP');
      return;
    }
    if (serverForm.authKind === 'secret_password' && !serverForm.secretValue && !serverForm.hasSecret) {
      setProbeError('密码连接模式下请填写 SSH 登录密码');
      return;
    }
    setSavingServer(true);
    setProbeError('');
    try {
      const saved = await api.researchbotSaveComputeNode({
        id: serverForm.id,
        name: serverForm.name.trim() || host,
        kind: 'remote_ssh',
        host,
        port: Number(serverForm.port) || 22,
        sshUser: serverForm.sshUser.trim(),
        authKind: serverForm.authKind,
        authRef: serverForm.authKind === 'key_path' ? serverForm.authRef.trim() : '',
        secretValue:
          serverForm.authKind === 'secret_password' && serverForm.secretValue
            ? serverForm.secretValue
            : undefined,
        proxyJump: serverForm.proxyJump.trim(),
        experimentRoots: parseRootsInput(serverForm.experimentRootsText),
      });
      setServerForm(emptyServerForm());
      setShowServerPassword(false);
      setServerModalTab('nodes');
      if (saved.node?.id) {
        await api.researchbotProbeComputeNode(saved.node.id).catch(() => undefined);
      }
      await loadCachedNodes();
    } catch (err) {
      setProbeError(err instanceof Error ? err.message : '保存服务器失败');
    } finally {
      setSavingServer(false);
    }
  };

  const handleDeleteServerNode = async (id: string) => {
    try {
      await api.researchbotDeleteComputeNode(id);
      await loadCachedNodes();
    } catch (err) {
      setProbeError(err instanceof Error ? err.message : '删除服务器失败');
    }
  };

  const handleImportSshCandidate = async (cand: SshConfigCandidate) => {
    setImportingHost(cand.alias || cand.host);
    setProbeError('');
    try {
      const saved = await api.researchbotSaveComputeNode({
        name: cand.name || cand.alias || cand.host,
        kind: 'remote_ssh',
        host: cand.host,
        port: cand.port || 22,
        sshUser: cand.sshUser || '',
        authKind: 'key_path',
        authRef: cand.authRef || '',
        proxyJump: cand.proxyJump || '',
      });
      if (saved.node?.id) {
        void api.researchbotProbeComputeNode(saved.node.id).then(() => loadCachedNodes()).catch(() => undefined);
      }
      await Promise.all([loadCachedNodes(), loadSshConfigCandidates()]);
    } catch (err) {
      setProbeError(err instanceof Error ? err.message : '导入服务器失败');
    } finally {
      setImportingHost('');
    }
  };

  const handleSyncServers = async (targetOverride?: string) => {
    if (syncing) return;
    if (!targetOverride && probedServers.length === 0) {
      openServerMonitor('import');
      return;
    }
    const target = targetOverride ?? (serverFilter !== 'all' ? serverFilter : 'all');
    setSyncing(true);
    setSyncNotice(null);
    try {
      const res = await api.experimentLogsSyncSsh({ target });
      const warnSuffix = res.warnings?.length ? `（部分警告：${res.warnings.join('；')}）` : '';
      setSyncNotice({
        text: `已同步 ${res.host}（扫描 ${res.scannedProjects} 项，新增 ${res.created}，更新 ${res.updated}，拉图 ${res.syncedImages}）${warnSuffix}`,
      });
      await loadList();
    } catch (err) {
      setSyncNotice({
        text: err instanceof Error ? err.message : '同步服务器失败',
        isError: true,
      });
    } finally {
      setSyncing(false);
    }
  };

  const handleCopyPath = (text: string) => {
    void navigator.clipboard?.writeText(text);
    setCopiedPath(true);
    window.setTimeout(() => setCopiedPath(false), 1600);
  };

  const handleTogglePin = async (item: ExperimentLogItem) => {
    try {
      await api.experimentLogsUpdate(item.id, { pinned: !item.pinned });
      await loadList();
    } catch (err) {
      setSyncNotice({ text: err instanceof Error ? err.message : '置顶操作失败', isError: true });
    }
  };

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    try {
      await api.experimentLogsDelete(pendingDelete.id);
      setPendingDelete(null);
      await loadList();
    } catch (err) {
      setSyncNotice({ text: err instanceof Error ? err.message : '删除失败', isError: true });
    }
  };

  const handleUploadImage = async (file: File) => {
    if (!active) return;
    const defaultCaption = file.name.replace(/\.[^.]+$/, '').trim() || file.name;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const dataUrl = typeof reader.result === 'string' ? reader.result : '';
        if (!dataUrl) return;
        await api.experimentLogsUploadAsset(active.id, {
          fileName: file.name,
          dataUrl,
          caption: defaultCaption,
          category: '实验配图',
        });
        await loadList();
      } catch (err) {
        setSyncNotice({ text: err instanceof Error ? err.message : '上传配图失败', isError: true });
      }
    };
    reader.readAsDataURL(file);
  };

  const handleSaveEditor = async () => {
    if (!editor || !editor.title.trim()) return;
    setSaving(true);
    try {
      const payload = {
        project: editor.project.trim() || '未分组',
        title: editor.title.trim(),
        category: editor.category.trim() || '核心实验',
        status: editor.status,
        date: editor.date.trim(),
        serverHost: editor.serverHost.trim(),
        remotePath: editor.remotePath.trim(),
        summary: editor.summary.trim(),
        tags: editor.tagsText
          .split(/[,，]/)
          .map((s) => s.trim())
          .filter(Boolean),
        metrics: parseMetricsText(editor.metricsText),
        bodyMd: editor.bodyMd,
        pinned: editor.pinned,
      };
      if (editor.id) {
        await api.experimentLogsUpdate(editor.id, payload);
      } else {
        const created = await api.experimentLogsCreate(payload);
        if (created.experiment?.id) setSelectedId(created.experiment.id);
      }
      setEditor(null);
      await loadList();
    } catch (err) {
      setSyncNotice({ text: err instanceof Error ? err.message : '保存失败', isError: true });
    } finally {
      setSaving(false);
    }
  };

  const visibleProjects = useMemo(() => {
    if (serverFilter === 'all') return projects;
    const set = new Set(
      items.filter((i) => i.serverHost === serverFilter && i.project).map((i) => i.project),
    );
    return Array.from(set).sort();
  }, [items, projects, serverFilter]);

  const projectOptions = useMemo(
    () => [
      { value: 'all', label: `全部项目 (${visibleProjects.length})` },
      ...visibleProjects.map((p) => ({ value: p, label: p })),
    ],
    [visibleProjects],
  );

  const galleryModeOptions = useMemo(() => {
    const base: Array<{ value: GalleryMode; label: string }> = [
      { value: 'grid', label: '图集网格' },
    ];
    if ((active?.figures.length ?? 0) >= 2) {
      base.push({ value: 'accordion', label: '弹性手风琴' });
      base.push({ value: 'compare', label: '双图对比' });
    }
    return base;
  }, [active?.figures.length]);

  const accordionOptions = useMemo(() => {
    if (!active) return undefined;
    const figs = active.figures.slice(0, 5);
    return {
      open: 58,
      reach: 38,
      bounce: 14,
      gap: 10,
      images: figs.map((f) => ({
        name: f.category || f.caption.slice(0, 18),
        src: experimentLogAssetUrl(f.file),
      })),
    };
  }, [active]);

  const compareOptions = useMemo(() => {
    if (!active || active.figures.length < 2) return undefined;
    const bIdx = Math.min(compareBeforeIdx, active.figures.length - 1);
    const aIdx = Math.min(compareAfterIdx, active.figures.length - 1);
    return {
      labels: true,
      corner: 16,
      beforeSrc: experimentLogAssetUrl(active.figures[bIdx]!.file),
      afterSrc: experimentLogAssetUrl(active.figures[aIdx]!.file),
    };
  }, [active, compareBeforeIdx, compareAfterIdx]);

  const activeStackedTags = useMemo(
    () =>
      (active?.tags ?? []).map((tag, idx) => ({
        id: `${active?.id}-${tag}`,
        label: `#${tag}`,
        tone: (idx === 0 ? 'accent' : 'neutral') as 'accent' | 'neutral',
      })),
    [active],
  );

  return (
    <div className="exp-root">
      <div className="exp-toolbar">
        <div className="exp-toolbar-search">
          <div className="exp-search-box">
            <Icon name="search" size={14} />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索实验、模型或路径…"
              aria-label="搜索实验、模型或路径"
            />
            {query ? (
              <button
                type="button"
                className="exp-search-clear"
                onClick={() => setQuery('')}
                aria-label="清除搜索"
                title="清除搜索"
              >
                ×
              </button>
            ) : null}
          </div>
        </div>

        {serverTabOptions.length > 1 && serverTabOptions.length <= 5 ? (
          <div className="exp-seg" role="tablist" aria-label="服务器筛选">
            {serverTabOptions.map((opt) => (
              <button
                key={opt.value}
                type="button"
                role="tab"
                aria-selected={serverFilter === opt.value}
                className={`exp-seg-item${serverFilter === opt.value ? ' is-active' : ''}`}
                onClick={() => {
                  setServerFilter(opt.value);
                  setProjectFilter('all');
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>
        ) : serverTabOptions.length > 5 ? (
          <Select
            aria-label="服务器筛选"
            value={serverFilter}
            onChange={(e) => {
              setServerFilter(e.target.value || 'all');
              setProjectFilter('all');
            }}
            className="exp-toolbar-select"
          >
            {serverTabOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </Select>
        ) : null}

        <Select
          aria-label="项目筛选"
          value={projectFilter}
          onChange={(e) => setProjectFilter(e.target.value || 'all')}
          className="exp-toolbar-select"
        >
          {projectOptions.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </Select>

        <div className="exp-seg" role="tablist" aria-label="实验状态筛选">
          {STATUS_TAB_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="tab"
              aria-selected={statusFilter === opt.value}
              className={`exp-seg-item${statusFilter === opt.value ? ' is-active' : ''}`}
              onClick={() => setStatusFilter(opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <span className="rx-spacer" />

        <div className="exp-toolbar-stats">
          <span>{filtered.length} / {stats.total} 实验</span>
          <span>{filteredFigureCount} 配图</span>
          {stats.running > 0 ? (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <RxDotStatus connected />
              {stats.running} 运行中
            </span>
          ) : null}
        </div>

        <button
          type="button"
          className="exp-tool-btn"
          disabled={exportingXlsx}
          onClick={() => void handleExportXlsx()}
          title="导出为 Excel (.xlsx)"
        >
          {exportingXlsx ? <RxThinkingOrb state="working" size={20} label="正在导出" /> : <Icon name="table" size={14} />}
          <span>{exportingXlsx ? '导出中…' : '导出 Excel'}</span>
        </button>

        <button
          type="button"
          className="exp-tool-btn"
          onClick={() => openServerMonitor('nodes')}
          title="管理远程 SSH 服务器与实时 GPU 状态"
        >
          <Icon name="layers" size={14} />
          <span>服务器{probedServers.length > 0 ? ` (${probedServers.length})` : ''}</span>
        </button>

        <button
          type="button"
          className="exp-tool-btn"
          disabled={syncing}
          onClick={() => void handleSyncServers()}
          title={
            probedServers.length === 0
              ? '添加或从 ~/.ssh/config 导入服务器后同步实验'
              : serverFilter !== 'all'
                ? `增量同步 ${serverLabel(serverFilter)}`
                : '同步全部已配置 SSH 服务器的实验目录'
          }
        >
          {syncing ? <RxThinkingOrb state="working" size={20} label="正在同步" /> : <Icon name="sync" size={14} />}
          <span>
            {syncing
              ? '同步中…'
              : probedServers.length === 0
                ? '接入服务器'
                : serverFilter !== 'all'
                  ? `同步 ${serverLabel(serverFilter)}`
                  : '同步服务器'}
          </span>
        </button>

        <button
          type="button"
          className="exp-tool-btn is-primary"
          onClick={() => {
            const targetHost =
              serverFilter !== 'all'
                ? serverFilter
                : (probedServers[0]?.host ?? '');
            const targetRoot =
              serverNodeMap.get(targetHost)?.experimentRoots?.[0] ?? '';
            setEditor(itemToDraft(null, targetHost, targetRoot));
          }}
        >
          <Icon name="plus" size={14} />
          <span>新建日志</span>
        </button>
      </div>

      {syncNotice ? (
        <div className={`exp-sync-banner${syncNotice.isError ? ' is-err' : ''}`}>
          <GlassSwap>{syncNotice.text}</GlassSwap>
          <GlassButton size="sm" material="clear" tempo="quick" onClick={() => setSyncNotice(null)}>
            关闭
          </GlassButton>
        </div>
      ) : null}

      <div className="exp-body">
        <aside
          className="exp-list-pane"
          style={{ width: `${listWidth}px` }}
          aria-label="实验日志目录"
        >
          {loading ? (
            <div className="exp-empty">
              <RxThinkingOrb state="working" size={32} label="加载实验日志" />
              <span>正在加载实验记录…</span>
            </div>
          ) : error ? (
            <div className="exp-empty">
              <span>{error}</span>
              <GlassButton size="sm" material="clear" onClick={() => void loadList()}>
                重试
              </GlassButton>
            </div>
          ) : filtered.length === 0 ? (
            <div className="exp-empty">
              <Icon name="flask" size={24} />
              <span>暂无匹配的实验日志</span>
            </div>
          ) : (
            filtered.map((item) => {
              const selected = active?.id === item.id;
              const cover = item.figures[0];
              const topMetric = item.metrics.find((m) => m.highlight) ?? item.metrics[0];
              const cardNode = (
                <button
                  type="button"
                  className={`exp-card${selected ? ' is-selected' : ''}`}
                  onClick={() => setSelectedId(item.id)}
                >
                  <div className="exp-card-top">
                    <span className="exp-card-proj">
                      <span className={`exp-dot ${item.status}`} />
                      {item.pinned ? '★ ' : ''}
                      {item.project}
                    </span>
                    <span className="tabular-nums">{item.date}</span>
                  </div>

                  <div className="exp-card-main">
                    <div className="exp-card-text">
                      <h4 className="exp-card-title">{item.title}</h4>
                      {item.summary ? <p className="exp-card-summary">{item.summary}</p> : null}
                    </div>
                    {cover ? (
                      <div className="exp-card-thumb">
                        <img
                          src={experimentLogAssetUrl(cover.file)}
                          alt={cover.caption}
                          loading="lazy"
                        />
                      </div>
                    ) : null}
                  </div>

                  <div className="exp-card-foot">
                    {item.serverHost ? (
                      <span className={`exp-server-chip ${hostToneClass(item.serverHost)}`}>
                        {serverLabel(item.serverHost)}
                      </span>
                    ) : null}
                    {topMetric ? (
                      <span className="exp-mini-chip accent">
                        {topMetric.label} {topMetric.value}
                        {topMetric.unit ? ` ${topMetric.unit}` : ''}
                      </span>
                    ) : null}
                    {item.figures.length > 0 ? (
                      <span className="exp-mini-chip">
                        <Icon name="image" size={11} />
                        {item.figures.length} 图
                      </span>
                    ) : null}
                    {item.tables.length > 0 ? (
                      <span className="exp-mini-chip">
                        <Icon name="table" size={11} />
                        {item.tables.length} 表
                      </span>
                    ) : null}
                  </div>
                </button>
              );

              return selected ? (
                <RxBorderBeam
                  key={item.id}
                  active
                  size="sm"
                  borderRadius={14}
                  strength={0.68}
                  duration={3.6}
                  className="exp-card-beam"
                >
                  {cardNode}
                </RxBorderBeam>
              ) : (
                <div key={item.id}>{cardNode}</div>
              );
            })
          )}
        </aside>

        <div className="exp-resizer-slot">
          <LabElasticResizer
            onPointerDown={startResize}
            onDoubleClick={() => setListWidth(344)}
            title="拖拽调整目录宽度，双击重置"
          />
        </div>

        <section className="exp-detail-pane" aria-label="实验详情">
          {!active ? (
            <div className="exp-empty">
              <Icon name="flask" size={28} />
              <span>选择左侧实验条目查看图文详情</span>
            </div>
          ) : (
            <div className="exp-detail-inner">
              <GlassCard className="exp-hero-card">
                <div className="exp-header-meta">
                  <span className={`exp-status-badge ${active.status}`}>
                    <span className={`exp-dot ${active.status}`} />
                    {STATUS_LABELS[active.status] ?? active.status}
                  </span>
                  {active.pinned ? (
                    <GlassBadge className="bg-blue-600 text-white" speed={0.32}>
                      核心实验
                    </GlassBadge>
                  ) : null}
                  {active.serverHost ? (
                    <span className={`exp-server-chip ${hostToneClass(active.serverHost)}`}>
                      {serverLabel(active.serverHost)}
                    </span>
                  ) : null}
                  <span className="exp-cat-pill">{active.project}</span>
                  <span className="exp-cat-pill">{active.category}</span>
                  <span className="exp-cat-pill tabular-nums">{active.date}</span>
                </div>

                <div className="exp-title-row">
                  <h2 className="exp-title">
                    <GlassSwap>{active.title}</GlassSwap>
                  </h2>

                  <GlassButtonGroup size="sm" material="clear" tempo="quick" aria-label="实验操作">
                    <GlassButtonGroupItem
                      reveal={active.pinned ? '取消置顶' : '置顶'}
                      onClick={() => void handleTogglePin(active)}
                    >
                      <Icon name="star" size={14} />
                    </GlassButtonGroupItem>
                    <GlassButtonGroupItem
                      reveal="加图"
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <Icon name="image" size={14} />
                    </GlassButtonGroupItem>
                    <GlassButtonGroupItem
                      reveal="编辑"
                      onClick={() => setEditor(itemToDraft(active))}
                    >
                      <Icon name="pen" size={14} />
                    </GlassButtonGroupItem>
                    <GlassButtonGroupItem
                      reveal="问灵枢"
                      onClick={() =>
                        askLingshuFromWorkbench(
                          `请调用 server_manage 访问服务器「${serverLabel(active.serverHost)}」（${active.serverHost || '本机'}，路径 ${active.remotePath}），结合实验日志「${active.title}」的最新状态与指标，帮我核查现场并给出下一步优化建议：\n\n${active.summary}\n\n关键指标：${active.metrics.map((m) => `${m.label}=${m.value}${m.unit ?? ''}`).join('；')}`,
                        )
                      }
                    >
                      <Icon name="sparkles" size={14} />
                    </GlassButtonGroupItem>
                    <GlassButtonGroupSeparator />
                    <GlassButtonGroupItem
                      reveal="删除"
                      className="text-red-600 dark:text-red-400"
                      onClick={() => setPendingDelete(active)}
                    >
                      <Icon name="trash" size={14} />
                    </GlassButtonGroupItem>
                  </GlassButtonGroup>
                </div>

                <div className="exp-path-row">
                  {active.remotePath ? (
                    <button
                      type="button"
                      className="exp-path-bar"
                      onClick={() =>
                        handleCopyPath(serverPathDisplay(active.serverHost, active.remotePath))
                      }
                      title="点击复制路径"
                    >
                      <Icon name="folder" size={13} />
                      <span>{serverPathDisplay(active.serverHost, active.remotePath)}</span>
                      <Icon name={copiedPath ? 'check' : 'copy'} size={12} />
                    </button>
                  ) : null}

                  {activeStackedTags.length > 0 ? (
                    <RxStackedPills items={activeStackedTags} />
                  ) : null}
                </div>

                {active.summary ? <p className="exp-summary-box">{active.summary}</p> : null}
              </GlassCard>

              {active.metrics.length > 0 ? (
                <div className="exp-metrics-grid">
                  {active.metrics.map((m, idx) => (
                    <GlassCard
                      key={`${m.label}-${idx}`}
                      className={`exp-metric-card${m.highlight ? ' is-highlight' : ''}`}
                    >
                      <span className="exp-metric-label">{m.label}</span>
                      <span className="exp-metric-val">
                        {m.value}
                        {m.unit ? <span className="exp-metric-unit">{m.unit}</span> : null}
                      </span>
                      {m.delta ? <span className="exp-metric-delta">{m.delta}</span> : null}
                    </GlassCard>
                  ))}
                </div>
              ) : null}

              {active.figures.length > 0 ? (
                <div>
                  <div className="exp-sec-hd">
                    <h3>
                      <Icon name="image" size={15} />
                      实验可视化图集 ({active.figures.length})
                    </h3>
                    {galleryModeOptions.length > 1 ? (
                      <GlassTabs<GalleryMode>
                        aria-label="图集浏览模式"
                        size="sm"
                        value={galleryMode}
                        onValueChange={setGalleryMode}
                        options={galleryModeOptions}
                      />
                    ) : null}
                  </div>

                  {galleryMode === 'grid' ? (
                    <div
                      className={`exp-fig-grid${active.figures.length === 1 ? ' is-single' : ''}`}
                    >
                      {active.figures.map((fig, idx) => (
                        <GlassCard
                          key={fig.id || `${fig.file}-${idx}`}
                          className="exp-fig-card"
                        >
                          <div
                            className="exp-fig-media"
                            onClick={() =>
                              setLightbox({ figures: active.figures, index: idx, zoom: 1 })
                            }
                          >
                            {fig.category ? <span className="exp-fig-cat">{fig.category}</span> : null}
                            <img
                              src={experimentLogAssetUrl(fig.file)}
                              alt={fig.caption}
                              loading="lazy"
                            />
                          </div>
                          <div className="exp-fig-cap">{fig.caption}</div>
                        </GlassCard>
                      ))}
                    </div>
                  ) : galleryMode === 'accordion' && accordionOptions ? (
                    <GlassCard className="exp-leibox-stage">
                      <div className="exp-leibox-accordion-host">
                        <ImageAccordion
                          key={`${active.id}-acc-${active.figures.length}`}
                          options={accordionOptions}
                        />
                      </div>
                      <div className="exp-stage-captions">
                        {active.figures.slice(0, 5).map((fig, idx) => (
                          <div
                            key={fig.id || idx}
                            className="exp-stage-cap-item"
                            onClick={() =>
                              setLightbox({ figures: active.figures, index: idx, zoom: 1 })
                            }
                          >
                            <span>
                              <strong>{idx + 1}.</strong> {fig.caption}
                            </span>
                            <Icon name="zoomIn" size={13} />
                          </div>
                        ))}
                      </div>
                    </GlassCard>
                  ) : galleryMode === 'compare' && compareOptions ? (
                    <GlassCard className="exp-leibox-stage">
                      <div className="exp-leibox-compare-controls">
                        <GlassSelect
                          label="左图"
                          value={String(compareBeforeIdx)}
                          onValueChange={(v) => setCompareBeforeIdx(Number(v ?? 0))}
                          options={active.figures.map((f, i) => ({
                            value: String(i),
                            label: `左图 ${i + 1}: ${f.category || f.caption.slice(0, 14)}`,
                          }))}
                          tempo="quick"
                          className="exp-toolbar-select"
                        />
                        <GlassSelect
                          label="右图"
                          value={String(compareAfterIdx)}
                          onValueChange={(v) => setCompareAfterIdx(Number(v ?? 1))}
                          options={active.figures.map((f, i) => ({
                            value: String(i),
                            label: `右图 ${i + 1}: ${f.category || f.caption.slice(0, 14)}`,
                          }))}
                          tempo="quick"
                          className="exp-toolbar-select"
                        />
                      </div>
                      <div className="exp-leibox-compare-host">
                        <ImageCompare
                          key={`${active.id}-cmp-${compareBeforeIdx}-${compareAfterIdx}`}
                          options={compareOptions}
                        />
                      </div>
                    </GlassCard>
                  ) : null}
                </div>
              ) : null}

              {active.tables.length > 0 ? (
                <div>
                  <div className="exp-sec-hd">
                    <h3>
                      <Icon name="table" size={15} />
                      定量指标与消融对照 ({active.tables.length})
                    </h3>
                  </div>
                  <div className="exp-tables-stack">
                    {active.tables.map((tbl, tIdx) => (
                      <GlassCard key={`${tbl.title}-${tIdx}`} className="exp-table-card">
                        <div className="exp-table-title">{tbl.title}</div>
                        <div className="exp-table-wrap">
                          <table className="exp-table">
                            <thead>
                              <tr>
                                {tbl.headers.map((h, hIdx) => (
                                  <th key={hIdx}>{h}</th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {tbl.rows.map((row, rIdx) => {
                                const isBest = tbl.highlightRows?.includes(rIdx) ?? false;
                                return (
                                  <tr key={rIdx} className={isBest ? 'is-best' : undefined}>
                                    {row.map((cell, cIdx) => (
                                      <td key={cIdx}>{cell}</td>
                                    ))}
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      </GlassCard>
                    ))}
                  </div>
                </div>
              ) : null}

              {active.bodyMd.trim() ? (
                <div>
                  <div className="exp-sec-hd">
                    <h3>
                      <Icon name="file" size={15} />
                      实验记录与结论分析
                    </h3>
                  </div>
                  <GlassCard className="exp-md-card">
                    <ExperimentMarkdown content={active.bodyMd} />
                  </GlassCard>
                </div>
              ) : null}
            </div>
          )}
        </section>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/svg+xml"
        style={{ display: 'none' }}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleUploadImage(f);
          e.target.value = '';
        }}
      />

      {lightbox ? (
        <div
          className="exp-lightbox"
          role="dialog"
          aria-modal="true"
          onClick={() => setLightbox(null)}
        >
          <div className="exp-lightbox-bar" onClick={(e) => e.stopPropagation()}>
            <span>
              {lightbox.index + 1} / {lightbox.figures.length} ·{' '}
              {lightbox.figures[lightbox.index]?.category || '实验图'}
            </span>
            <GlassButtonGroup size="sm" material="clear" tempo="quick" aria-label="灯箱控制">
              <GlassButtonGroupItem
                reveal="缩小"
                onClick={() =>
                  setLightbox((cur) =>
                    cur ? { ...cur, zoom: Math.max(1, Number((cur.zoom - 0.5).toFixed(1))) } : null,
                  )
                }
              >
                <Icon name="zoomOut" size={14} />
              </GlassButtonGroupItem>
              <GlassButtonGroupItem
                reveal="放大"
                onClick={() =>
                  setLightbox((cur) =>
                    cur ? { ...cur, zoom: Math.min(3, Number((cur.zoom + 0.5).toFixed(1))) } : null,
                  )
                }
              >
                <Icon name="zoomIn" size={14} />
              </GlassButtonGroupItem>
              <GlassButtonGroupSeparator />
              <GlassButtonGroupItem reveal="关闭" onClick={() => setLightbox(null)}>
                <Icon name="x" size={14} />
              </GlassButtonGroupItem>
            </GlassButtonGroup>
          </div>

          <div className="exp-lightbox-stage" onClick={(e) => e.stopPropagation()}>
            {lightbox.figures.length > 1 ? (
              <GlassButton
                size="sm"
                material="clear"
                className="exp-lightbox-nav prev"
                aria-label="上一张"
                onClick={() =>
                  setLightbox((cur) =>
                    cur
                      ? {
                          ...cur,
                          zoom: 1,
                          index: (cur.index - 1 + cur.figures.length) % cur.figures.length,
                        }
                      : null,
                  )
                }
              >
                <Icon name="left" size={18} />
              </GlassButton>
            ) : null}

            <img
              src={experimentLogAssetUrl(lightbox.figures[lightbox.index]!.file)}
              alt={lightbox.figures[lightbox.index]!.caption}
              style={{ transform: `scale(${lightbox.zoom})` }}
            />

            {lightbox.figures.length > 1 ? (
              <GlassButton
                size="sm"
                material="clear"
                className="exp-lightbox-nav next"
                aria-label="下一张"
                onClick={() =>
                  setLightbox((cur) =>
                    cur ? { ...cur, zoom: 1, index: (cur.index + 1) % cur.figures.length } : null,
                  )
                }
              >
                <Icon name="right" size={18} />
              </GlassButton>
            ) : null}
          </div>

          <div className="exp-lightbox-foot" onClick={(e) => e.stopPropagation()}>
            <div>{lightbox.figures[lightbox.index]?.caption}</div>
            {lightbox.figures[lightbox.index]?.remotePath ? (
              <div className="exp-lightbox-remote">
                {lightbox.figures[lightbox.index]?.remotePath}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* 编辑 / 新建实验日志弹窗 */}
      <AppDialog
        open={Boolean(editor)}
        onClose={() => setEditor(null)}
        closeOnBackdrop
        className="exp-flat-dialog exp-editor-dialog"
        aria-labelledby="exp-editor-dialog-title"
      >
        <div className="exp-server-dialog-head">
          <h2 id="exp-editor-dialog-title" className="exp-dialog-title">
            {editor?.id ? '编辑实验日志' : '新建实验日志'}
          </h2>
          <button
            type="button"
            className="exp-dialog-close-x"
            onClick={() => setEditor(null)}
            aria-label="关闭"
          >
            ×
          </button>
        </div>
        {editor ? (
          <div className="exp-editor-scroll">
            <div className="exp-form-grid">
              <div className="exp-field">
                <label>项目名称</label>
                <input
                  type="text"
                  className="exp-input"
                  value={editor.project}
                  onChange={(e) => setEditor({ ...editor, project: e.target.value })}
                  placeholder="maskCBCT / DualMaskDiff"
                />
              </div>
              <div className="exp-field">
                <label>实验分类</label>
                <input
                  type="text"
                  className="exp-input"
                  value={editor.category}
                  onChange={(e) => setEditor({ ...editor, category: e.target.value })}
                  placeholder="核心模型 / 扩散重建"
                />
              </div>
            </div>

            <div className="exp-field">
              <label>实验标题</label>
              <input
                type="text"
                className="exp-input"
                value={editor.title}
                onChange={(e) => setEditor({ ...editor, title: e.target.value })}
                placeholder="实验标题"
              />
            </div>

            <div className="exp-form-grid">
              <div className="exp-field">
                <label>状态</label>
                <Select
                  aria-label="状态"
                  value={editor.status}
                  onChange={(e) =>
                    setEditor({ ...editor, status: (e.target.value as ExperimentStatus) || 'running' })
                  }
                  className="exp-toolbar-select exp-full-select"
                >
                  <option value="completed">已完成</option>
                  <option value="running">运行中</option>
                  <option value="planned">规划中</option>
                  <option value="archived">已归档</option>
                  <option value="failed">失败</option>
                </Select>
              </div>
              <div className="exp-field">
                <label>实验日期</label>
                <input
                  type="date"
                  className="exp-input"
                  value={editor.date}
                  onChange={(e) => setEditor({ ...editor, date: e.target.value })}
                />
              </div>
            </div>

            <div className="exp-form-grid">
              <div className="exp-field">
                <label>服务器地址</label>
                <input
                  type="text"
                  className="exp-input"
                  value={editor.serverHost}
                  onChange={(e) => setEditor({ ...editor, serverHost: e.target.value })}
                />
              </div>
              <div className="exp-field">
                <label>远端目录路径</label>
                <input
                  type="text"
                  className="exp-input"
                  value={editor.remotePath}
                  onChange={(e) => setEditor({ ...editor, remotePath: e.target.value })}
                />
              </div>
            </div>

            <div className="exp-field">
              <label>核心结论摘要</label>
              <textarea
                value={editor.summary}
                onChange={(e) => setEditor({ ...editor, summary: e.target.value })}
                rows={2}
              />
            </div>

            <div className="exp-field">
              <label>标签（逗号分隔）</label>
              <input
                type="text"
                className="exp-input"
                value={editor.tagsText}
                onChange={(e) => setEditor({ ...editor, tagsText: e.target.value })}
                placeholder="CBCT, VitalBeam, COBRA2026"
              />
            </div>

            <div className="exp-field">
              <label>关键指标（每行：指标名 | 数值 | 单位 | 变化幅度）</label>
              <textarea
                value={editor.metricsText}
                onChange={(e) => setEditor({ ...editor, metricsText: e.target.value })}
                placeholder="2D PSNR | 50.48 | dB | +32.46 dB"
                rows={3}
              />
            </div>

            <div className="exp-field">
              <label>详细记录（Markdown / LaTeX）</label>
              <textarea
                className="mono"
                value={editor.bodyMd}
                onChange={(e) => setEditor({ ...editor, bodyMd: e.target.value })}
              />
            </div>
          </div>
        ) : null}
        <footer className="exp-dialog-footer">
          <button type="button" className="exp-tool-btn" onClick={() => setEditor(null)}>
            取消
          </button>
          <button
            type="button"
            className="exp-tool-btn is-accent"
            disabled={saving || !editor?.title.trim()}
            onClick={() => void handleSaveEditor()}
          >
            {saving ? '保存中…' : '保存日志'}
          </button>
        </footer>
      </AppDialog>

      {/* 服务器管理与算力监控弹窗（扁平原生样式，支持密钥与密码连接） */}
      <AppDialog
        open={serverModalOpen}
        onClose={() => setServerModalOpen(false)}
        closeOnBackdrop
        className="exp-flat-dialog exp-server-dialog"
        aria-labelledby="exp-server-dialog-title"
      >
        <div className="exp-server-dialog-head">
          <h2 id="exp-server-dialog-title" className="exp-dialog-title">
            服务器管理与算力
          </h2>
          <div className="exp-seg" role="tablist" aria-label="服务器管理视图">
            {(
              [
                { value: 'nodes', label: `已连接 (${probedServers.length})` },
                { value: 'form', label: serverForm.id ? '编辑节点' : '添加服务器' },
                { value: 'import', label: 'SSH Config 导入' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.value}
                type="button"
                role="tab"
                aria-selected={serverModalTab === opt.value}
                className={`exp-seg-item${serverModalTab === opt.value ? ' is-active' : ''}`}
                onClick={() => {
                  setServerModalTab(opt.value);
                  setProbeError('');
                  if (opt.value === 'import') void loadSshConfigCandidates();
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {probeError ? <div className="exp-server-err-banner">{probeError}</div> : null}

        <div className="exp-server-modal-body">
          {serverModalTab === 'nodes' ? (
            probingServers && probedServers.length === 0 ? (
              <div className="exp-empty">
                <RxThinkingOrb state="working" size={32} label="探测服务器算力" />
                <span>正在连接已配置服务器…</span>
              </div>
            ) : probedServers.length === 0 ? (
              <div className="exp-empty">
                <Icon name="layers" size={26} />
                <span>尚未添加远程 SSH 服务器</span>
                <div className="exp-empty-actions">
                  <button
                    type="button"
                    className="exp-tool-btn is-accent"
                    onClick={() => {
                      setServerModalTab('import');
                      void loadSshConfigCandidates();
                    }}
                  >
                    从 ~/.ssh/config 导入
                  </button>
                  <button
                    type="button"
                    className="exp-tool-btn"
                    onClick={() => {
                      setServerForm(emptyServerForm());
                      setShowServerPassword(false);
                      setServerModalTab('form');
                    }}
                  >
                    手动添加
                  </button>
                </div>
              </div>
            ) : (
              <div className="exp-server-cards">
                {probedServers.map((srv) => {
                  const hw = srv.hardware || {};
                  const gpus = hw.gpus ?? [];
                  const roots = srv.experimentRoots ?? [];
                  return (
                    <div key={srv.id || srv.host} className="exp-server-card">
                      <div className="exp-server-card-hd">
                        <div className="exp-server-card-title">
                          <RxDotStatus connected={Boolean(srv.ok)} />
                          <strong>{srv.name || srv.host}</strong>
                          <span className="exp-server-host-mono">
                            {srv.sshUser ? `${srv.sshUser}@` : ''}
                            {srv.host}
                            {srv.port && srv.port !== 22 ? `:${srv.port}` : ''}
                          </span>
                          {srv.authKind === 'secret_password' ? (
                            <span className="exp-cat-pill">密码连接</span>
                          ) : null}
                        </div>
                        <div className="exp-icon-actions">
                          <button
                            type="button"
                            className="exp-icon-btn"
                            title="编辑"
                            onClick={() => {
                              setServerForm({
                                id: srv.id,
                                name: srv.name,
                                host: srv.host,
                                port: String(srv.port || 22),
                                sshUser: srv.sshUser || '',
                                authKind: srv.authKind === 'secret_password' ? 'secret_password' : 'key_path',
                                authRef: srv.authKind === 'secret_password' ? '' : (srv.authRef || ''),
                                secretValue: '',
                                hasSecret: Boolean(srv.hasSecret),
                                proxyJump: srv.proxyJump || '',
                                experimentRootsText: roots.join(', '),
                              });
                              setShowServerPassword(false);
                              setServerModalTab('form');
                            }}
                          >
                            <Icon name="pen" size={13} />
                            <span>编辑</span>
                          </button>
                          <button
                            type="button"
                            className="exp-icon-btn"
                            title="同步日志"
                            onClick={() => {
                              setServerModalOpen(false);
                              void handleSyncServers(srv.id || srv.host);
                            }}
                          >
                            <Icon name="sync" size={13} />
                            <span>同步</span>
                          </button>
                          <button
                            type="button"
                            className="exp-icon-btn"
                            title="灵枢巡检"
                            onClick={() => {
                              setServerModalOpen(false);
                              askLingshuFromWorkbench(
                                `请调用 server_manage 巡检服务器「${srv.name || srv.host}」（${srv.host}）当前 GPU 显存占用、活跃训练进程和磁盘空间，并汇总正在运行的实验状态。`,
                              );
                            }}
                          >
                            <Icon name="sparkles" size={13} />
                            <span>巡检</span>
                          </button>
                          <button
                            type="button"
                            className="exp-icon-btn is-danger"
                            title="移除"
                            onClick={() => void handleDeleteServerNode(srv.id)}
                          >
                            <Icon name="trash" size={13} />
                          </button>
                        </div>
                      </div>

                      {roots.length > 0 ? (
                        <div className="exp-server-roots-row">
                          {roots.map((r) => (
                            <span key={r} className="exp-cat-pill">{r}</span>
                          ))}
                        </div>
                      ) : null}

                      {!srv.ok && hw.error ? (
                        <div className="exp-server-err">{hw.error}</div>
                      ) : (
                        <>
                          <div className="exp-server-sys-row">
                            {hw.hostname ? <span>主机 {hw.hostname}</span> : null}
                            {hw.cpuCores ? <span>{hw.cpuCores} 核 CPU</span> : null}
                            {(() => {
                              const totalMb = hw.ramTotalMb ?? hw.ramMb ?? (hw.ramGb ? hw.ramGb * 1024 : 0);
                              const availMb = hw.ramAvailableMb ?? hw.ramAvailMb ?? 0;
                              return totalMb > 0 ? (
                                <span>
                                  内存 {Math.round(availMb / 1024)} / {Math.round(totalMb / 1024)} GB 可用
                                </span>
                              ) : null;
                            })()}
                          </div>
                          {gpus.length > 0 ? (
                            <div className="exp-gpu-grid">
                              {gpus.map((g) => {
                                const usedMb = Math.max(0, g.memoryTotalMb - g.memoryFreeMb);
                                const pct = g.memoryTotalMb > 0 ? Math.min(100, Math.round((usedMb / g.memoryTotalMb) * 100)) : 0;
                                return (
                                  <div key={g.index} className="exp-gpu-item">
                                    <div className="exp-gpu-top">
                                      <span>GPU {g.index} · {g.name.replace(/^NVIDIA GeForce\s+/i, '')}</span>
                                      <span className="tabular-nums">利用率 {g.utilizationPct}%</span>
                                    </div>
                                    <div className="exp-gpu-bar">
                                      <span style={{ width: `${pct}%` }} />
                                    </div>
                                    <div className="exp-gpu-sub tabular-nums">
                                      显存 {(usedMb / 1024).toFixed(1)} / {(g.memoryTotalMb / 1024).toFixed(1)} GB（剩余 {(g.memoryFreeMb / 1024).toFixed(1)} GB）
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          ) : null}
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            )
          ) : serverModalTab === 'form' ? (
            <div className="exp-editor-scroll">
              <div className="exp-form-grid">
                <div className="exp-field">
                  <label>服务器别名</label>
                  <input
                    type="text"
                    className="exp-input"
                    value={serverForm.name}
                    onChange={(e) => setServerForm({ ...serverForm, name: e.target.value })}
                    placeholder="如 lab-A100 / 3090"
                  />
                </div>
                <div className="exp-field">
                  <label>主机地址 (IP 或域名)</label>
                  <input
                    type="text"
                    className="exp-input"
                    value={serverForm.host}
                    onChange={(e) => setServerForm({ ...serverForm, host: e.target.value })}
                    placeholder="192.168.1.100"
                  />
                </div>
              </div>
              <div className="exp-form-grid">
                <div className="exp-field">
                  <label>SSH 用户名</label>
                  <input
                    type="text"
                    className="exp-input"
                    value={serverForm.sshUser}
                    onChange={(e) => setServerForm({ ...serverForm, sshUser: e.target.value })}
                    placeholder="留空则沿用 SSH Config"
                  />
                </div>
                <div className="exp-field">
                  <label>端口</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    className="exp-input"
                    value={serverForm.port}
                    onChange={(e) => setServerForm({ ...serverForm, port: e.target.value })}
                    placeholder="22"
                  />
                </div>
              </div>

              <div className="exp-field">
                <label>认证方式</label>
                <div className="exp-seg exp-auth-seg" role="tablist" aria-label="SSH 认证方式">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={serverForm.authKind === 'key_path'}
                    className={`exp-seg-item${serverForm.authKind === 'key_path' ? ' is-active' : ''}`}
                    onClick={() => setServerForm({ ...serverForm, authKind: 'key_path' })}
                  >
                    密钥 / SSH Config
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={serverForm.authKind === 'secret_password'}
                    className={`exp-seg-item${serverForm.authKind === 'secret_password' ? ' is-active' : ''}`}
                    onClick={() => setServerForm({ ...serverForm, authKind: 'secret_password' })}
                  >
                    密码连接
                  </button>
                </div>
              </div>

              <div className="exp-form-grid">
                {serverForm.authKind === 'secret_password' ? (
                  <div className="exp-field">
                    <label>SSH 密码</label>
                    <div className="exp-password-wrap">
                      <input
                        type={showServerPassword ? 'text' : 'password'}
                        className="exp-input"
                        autoComplete="new-password"
                        value={serverForm.secretValue}
                        onChange={(e) => setServerForm({ ...serverForm, secretValue: e.target.value })}
                        placeholder={
                          serverForm.hasSecret ? '已保存密码，留空保持不变' : '输入 SSH 登录密码'
                        }
                      />
                      <button
                        type="button"
                        className="exp-password-toggle"
                        onClick={() => setShowServerPassword((v) => !v)}
                        aria-label={showServerPassword ? '隐藏密码' : '显示密码'}
                      >
                        <Icon name={showServerPassword ? 'eyeOff' : 'eye'} size={14} />
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="exp-field">
                    <label>私钥路径（可选）</label>
                    <input
                      type="text"
                      className="exp-input"
                      value={serverForm.authRef}
                      onChange={(e) => setServerForm({ ...serverForm, authRef: e.target.value })}
                      placeholder="~/.ssh/id_ed25519"
                    />
                  </div>
                )}
                <div className="exp-field">
                  <label>跳板机 ProxyJump（可选）</label>
                  <input
                    type="text"
                    className="exp-input"
                    value={serverForm.proxyJump}
                    onChange={(e) => setServerForm({ ...serverForm, proxyJump: e.target.value })}
                    placeholder="user@bastion"
                  />
                </div>
              </div>
              <div className="exp-field">
                <label>实验扫描根目录（逗号或换行分隔，留空默认远端 ~）</label>
                <textarea
                  value={serverForm.experimentRootsText}
                  onChange={(e) => setServerForm({ ...serverForm, experimentRootsText: e.target.value })}
                  placeholder="/home/user/projects, /data/experiments"
                  rows={2}
                />
              </div>
            </div>
          ) : (
            <div className="exp-ssh-import-list">
              {loadingSshConfig ? (
                <div className="exp-empty">
                  <RxThinkingOrb state="working" size={32} label="解析 SSH Config" />
                  <span>正在读取本机 SSH 配置…</span>
                </div>
              ) : sshConfigItems.length === 0 ? (
                <div className="exp-empty">
                  <span>未在 {sshConfigPath || '~/.ssh/config'} 中发现可用主机</span>
                  <button
                    type="button"
                    className="exp-tool-btn"
                    onClick={() => {
                      setServerForm(emptyServerForm());
                      setShowServerPassword(false);
                      setServerModalTab('form');
                    }}
                  >
                    改为手动添加
                  </button>
                </div>
              ) : (
                sshConfigItems.map((cand) => (
                  <div key={`${cand.alias}-${cand.host}`} className="exp-ssh-import-item">
                    <div className="exp-ssh-import-meta">
                      <strong>{cand.alias}</strong>
                      <span className="exp-server-host-mono">
                        {cand.sshUser ? `${cand.sshUser}@` : ''}
                        {cand.host}
                        {cand.port !== 22 ? `:${cand.port}` : ''}
                      </span>
                      {cand.proxyJump ? (
                        <span className="exp-cat-pill">Jump: {cand.proxyJump}</span>
                      ) : null}
                    </div>
                    {cand.alreadyAdded ? (
                      <span className="exp-status-badge completed">已接入</span>
                    ) : (
                      <button
                        type="button"
                        className="exp-tool-btn is-accent"
                        disabled={importingHost === (cand.alias || cand.host)}
                        onClick={() => void handleImportSshCandidate(cand)}
                      >
                        {importingHost === (cand.alias || cand.host) ? '导入中…' : '导入'}
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          )}
        </div>

        <footer className="exp-dialog-footer">
          {serverModalTab === 'nodes' ? (
            <>
              <button
                type="button"
                className="exp-tool-btn"
                disabled={probingServers || probedServers.length === 0}
                onClick={() => void handleProbeServers()}
              >
                {probingServers ? <RxThinkingOrb state="working" size={20} label="刷新中" /> : <Icon name="sync" size={13} />}
                <span>{probingServers ? '探测中…' : '刷新探测'}</span>
              </button>
              {probedServers.length > 0 ? (
                <button
                  type="button"
                  className="exp-tool-btn is-accent"
                  onClick={() => {
                    setServerModalOpen(false);
                    askLingshuFromWorkbench(
                      '请调用 server_manage(action="list_servers")、probe_all 与 active_jobs，帮我全面巡检全部已接入服务器的 GPU 空闲卡、活跃训练进程和磁盘空间。',
                    );
                  }}
                >
                  <Icon name="sparkles" size={13} />
                  <span>灵枢全机巡检</span>
                </button>
              ) : null}
            </>
          ) : serverModalTab === 'form' ? (
            <button
              type="button"
              className="exp-tool-btn is-accent"
              disabled={savingServer || !serverForm.host.trim()}
              onClick={() => void handleSaveServerNode()}
            >
              {savingServer ? '保存中…' : '保存并探测'}
            </button>
          ) : (
            <button
              type="button"
              className="exp-tool-btn"
              onClick={() => void loadSshConfigCandidates()}
            >
              重新扫描
            </button>
          )}
          <button
            type="button"
            className="exp-tool-btn"
            onClick={() => setServerModalOpen(false)}
          >
            关闭
          </button>
        </footer>
      </AppDialog>

      {/* 删除确认弹窗 */}
      <AppDialog
        open={Boolean(pendingDelete)}
        onClose={() => setPendingDelete(null)}
        closeOnBackdrop
        className="exp-flat-dialog exp-confirm-dialog"
        aria-labelledby="exp-delete-dialog-title"
      >
        <h2 id="exp-delete-dialog-title" className="exp-dialog-title">
          删除这条实验日志？
        </h2>
        <p className="exp-confirm-desc">
          {pendingDelete ? `「${pendingDelete.title}」将从本地实验档案中移除。` : ''}
        </p>
        <footer className="exp-dialog-footer">
          <button type="button" className="exp-tool-btn" onClick={() => setPendingDelete(null)}>
            取消
          </button>
          <button
            type="button"
            className="exp-tool-btn is-danger"
            onClick={() => void confirmDelete()}
          >
            删除
          </button>
        </footer>
      </AppDialog>
    </div>
  );
}
