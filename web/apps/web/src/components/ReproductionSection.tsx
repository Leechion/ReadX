import { useCallback, useEffect, useMemo, useState } from 'react';
import type { DocumentSummary, DSComputeNode } from '@cbct/shared';
import type {
  DemoSpec,
  MetricComparison,
  PaperMetricClaim,
  ReproductionPipelineState,
} from '../api/client';
import { api } from '../api/client';
import { downloadBlob } from '../lib/download';
import { AppDialog } from './AppDialog';
import { Icon } from './ui/Icon';
import { Button, CiteBadge, EmptyState, IconButton } from './ui/Primitives';

const VERDICT_META: Record<string, { label: string; tone: string }> = {
  matched: { label: '一致', tone: 'bg-good/15 text-good border-good/30' },
  close: { label: '轻微偏差', tone: 'bg-warn/15 text-warn border-warn/30' },
  mismatch: { label: '不符', tone: 'bg-bad/15 text-bad border-bad/30' },
  pending: { label: '待实测', tone: 'bg-surface-sunk text-ink-faint border-line' },
  extra: { label: '实测项', tone: 'bg-accent-soft text-accent border-accent/25' },
};

function fmtNum(v: number | null, unit = ''): string {
  if (v === null || Number.isNaN(v)) return '—';
  const rounded = Math.abs(v) >= 100 ? v.toFixed(2) : Math.abs(v) >= 1 ? v.toFixed(3).replace(/\.?0+$/, '') : v.toFixed(4).replace(/\.?0+$/, '');
  return unit ? `${rounded} ${unit}` : rounded;
}

function fmtDelta(delta: number | null, pct: number | null): string {
  if (delta === null) return '—';
  const sign = delta > 0 ? '+' : '';
  const dStr = `${sign}${Math.abs(delta) >= 1 ? delta.toFixed(3).replace(/\.?0+$/, '') : delta.toFixed(4).replace(/\.?0+$/, '')}`;
  if (pct === null) return dStr;
  const pSign = pct > 0 ? '+' : '';
  return `${dStr} (${pSign}${pct.toFixed(1)}%)`;
}

function fmtDuration(ms?: number | null): string {
  if (!ms || ms <= 0) return '—';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function gpuSummary(node: DSComputeNode): string {
  const hw = node.lastHardware as { gpus?: Array<{ name?: string; memoryTotalMb?: number }>; gpuCount?: number } | undefined;
  const gpus = hw?.gpus ?? [];
  if (gpus.length > 0) {
    const first = gpus[0]?.name || 'GPU';
    return gpus.length > 1 ? `${gpus.length}× ${first}` : first;
  }
  return node.kind === 'local' ? '本机' : node.host || 'SSH';
}

export function ReproductionSection({
  document,
  documents,
  onPick,
  onBack,
  refreshToken = 0,
}: {
  document: DocumentSummary | null;
  documents: DocumentSummary[];
  onPick: (key: string) => void;
  onBack?: () => void;
  refreshToken?: number;
}) {
  const key = document?.key ?? null;
  const [pipeline, setPipeline] = useState<ReproductionPipelineState | null>(null);
  const [nodes, setNodes] = useState<DSComputeNode[]>([]);
  const [loading, setLoading] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const [runningDemoId, setRunningDemoId] = useState<string | null>(null);
  const [probingNodeId, setProbingNodeId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [customRepoUrl, setCustomRepoUrl] = useState('');
  const [nodeId, setNodeId] = useState('local');
  const [workDir, setWorkDir] = useState('~/readx-repro');
  const [setupCmd, setSetupCmd] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);

  // Add SSH Server modal
  const [addServerOpen, setAddServerOpen] = useState(false);
  const [srvName, setSrvName] = useState('');
  const [srvHost, setSrvHost] = useState('');
  const [srvPort, setSrvPort] = useState('22');
  const [srvUser, setSrvUser] = useState('root');
  const [srvKeyPath, setSrvKeyPath] = useState('');
  const [srvEnvCmd, setSrvEnvCmd] = useState('');
  const [savingSrv, setSavingSrv] = useState(false);

  // Add Demo / Metric inline forms
  const [newDemoName, setNewDemoName] = useState('');
  const [newDemoCmd, setNewDemoCmd] = useState('');
  const [newMetricName, setNewMetricName] = useState('');
  const [newMetricDataset, setNewMetricDataset] = useState('');
  const [newMetricVal, setNewMetricVal] = useState('');
  const [newMetricUnit, setNewMetricUnit] = useState('');
  const [newMetricPage, setNewMetricPage] = useState('');

  const loadNodes = useCallback(async () => {
    try {
      const res = await api.researchbotComputeNodes();
      setNodes(res.nodes ?? []);
    } catch {
      /* ignore */
    }
  }, []);

  const loadPipeline = useCallback(async () => {
    if (!key) {
      setPipeline(null);
      return;
    }
    setLoading(true);
    try {
      const res = await api.reproductionPipeline(key);
      const p = res.pipeline;
      setPipeline(p);
      setNodeId(p.deploy.nodeId || 'local');
      setWorkDir(p.deploy.workDir || '~/readx-repro');
      setSetupCmd(p.deploy.setupCmd || '');
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [key]);

  useEffect(() => {
    void loadNodes();
  }, [loadNodes]);

  useEffect(() => {
    setNotice(null);
    setError(null);
    setCustomRepoUrl('');
    void loadPipeline();
  }, [loadPipeline]);

  useEffect(() => {
    if (refreshToken > 0) void loadPipeline();
  }, [refreshToken, loadPipeline]);

  const handleScan = async (overrideUrl?: string) => {
    if (!key || scanning) return;
    setScanning(true);
    setError(null);
    setNotice(null);
    try {
      const url = (overrideUrl ?? customRepoUrl).trim() || undefined;
      const res = await api.scanReproductionPipeline(key, url);
      const p = res.pipeline;
      setPipeline(p);
      setSetupCmd(p.deploy.setupCmd || '');
      if (url) setCustomRepoUrl('');
      setNotice(
        p.repos.length
          ? `发现 ${p.repos.length} 个 GitHub 仓库，提取 ${p.demos.length} 个 Demo 与 ${p.paperMetrics.length} 项论文指标`
          : `正文未发现 GitHub 链接，已提取 ${p.paperMetrics.length} 项论文指标，可手动填入仓库 URL`,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setScanning(false);
    }
  };

  const handleSelectRepo = async (repoUrl: string) => {
    if (!key || !pipeline) return;
    const next = { ...pipeline, selectedRepoUrl: repoUrl };
    setPipeline(next);
    try {
      const res = await api.saveReproductionPipeline(key, { selectedRepoUrl: repoUrl });
      setPipeline(res.pipeline);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const handleDeploy = async () => {
    if (!key || !pipeline || deploying) return;
    const targetUrl = pipeline.selectedRepoUrl || customRepoUrl.trim();
    if (!targetUrl) {
      setError('请先扫描论文或输入 GitHub 仓库链接');
      return;
    }
    setDeploying(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.deployReproductionRepo(key, {
        repoUrl: targetUrl,
        nodeId,
        workDir,
        setupCmd,
      });
      setPipeline(res.pipeline);
      if (res.ok) {
        setNotice(`部署完成：${res.pipeline.deploy.deployedPath}`);
      } else {
        setError(res.error || `部署退出码 ${res.pipeline.deploy.exitCode ?? -1}，请展开下方日志排查`);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDeploying(false);
    }
  };

  const handleRunDemo = async (demo: DemoSpec) => {
    if (!key || !pipeline || runningDemoId) return;
    if (!pipeline.deploy.deployedPath) {
      setError('请先将仓库部署到服务器');
      return;
    }
    setRunningDemoId(demo.id);
    setError(null);
    setNotice(null);
    try {
      const res = await api.runReproductionDemo(key, {
        demoId: demo.id,
        demoName: demo.name,
        command: demo.command,
        nodeId: pipeline.deploy.nodeId || nodeId,
        deployedPath: pipeline.deploy.deployedPath,
      });
      setPipeline(res.pipeline);
      const matched = res.run.comparisons.filter((c) => c.verdict === 'matched').length;
      const compared = res.run.comparisons.filter((c) => c.paperValue !== null && c.measuredValue !== null).length;
      if (res.ok) {
        setNotice(
          compared > 0
            ? `「${demo.name}」运行完成 · 数值核对 ${matched}/${compared} 项一致`
            : `「${demo.name}」运行完成 · 捕获 ${res.run.measuredMetrics.length} 项输出指标`,
        );
      } else {
        setError(`「${demo.name}」执行失败 (exit ${res.run.exitCode})，请查看日志`);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRunningDemoId(null);
    }
  };

  const handleRunAllDemos = async () => {
    if (!pipeline || !pipeline.demos.length || runningDemoId) return;
    for (const demo of pipeline.demos) {
      if (!demo.command.trim()) continue;
      await handleRunDemo(demo);
    }
  };

  const persistDemos = async (nextDemos: DemoSpec[]) => {
    if (!key || !pipeline) return;
    setPipeline({ ...pipeline, demos: nextDemos });
    try {
      const res = await api.saveReproductionPipeline(key, { demos: nextDemos });
      setPipeline(res.pipeline);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const persistPaperMetrics = async (nextMetrics: PaperMetricClaim[]) => {
    if (!key || !pipeline) return;
    setPipeline({ ...pipeline, paperMetrics: nextMetrics });
    try {
      const res = await api.saveReproductionPipeline(key, { paperMetrics: nextMetrics });
      setPipeline(res.pipeline);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const handleAddDemo = () => {
    if (!pipeline || !newDemoCmd.trim()) return;
    const next: DemoSpec = {
      id: `demo-${Date.now().toString(36)}`,
      name: newDemoName.trim() || `Demo #${pipeline.demos.length + 1}`,
      command: newDemoCmd.trim(),
      note: '自定义',
    };
    setNewDemoName('');
    setNewDemoCmd('');
    void persistDemos([...pipeline.demos, next]);
  };

  const handleAddMetric = () => {
    if (!pipeline || !newMetricName.trim()) return;
    const val = Number(newMetricVal.trim());
    if (!Number.isFinite(val)) {
      setError('请输入有效的数值');
      return;
    }
    const pageNum = newMetricPage.trim() ? Number(newMetricPage.trim()) : null;
    const next: PaperMetricClaim = {
      id: `pm-${Date.now().toString(36)}`,
      metric: newMetricName.trim(),
      dataset: newMetricDataset.trim() || '主实验',
      value: val,
      unit: newMetricUnit.trim(),
      page: pageNum && Number.isFinite(pageNum) ? pageNum : null,
      higherIsBetter: !/^(fid|lpips|rmse|mae|mse|ppl|loss)$/i.test(newMetricName.trim()),
    };
    setNewMetricName('');
    setNewMetricDataset('');
    setNewMetricVal('');
    setNewMetricUnit('');
    setNewMetricPage('');
    void persistPaperMetrics([...pipeline.paperMetrics, next]);
  };

  const handleProbeNode = async (id: string) => {
    setProbingNodeId(id);
    try {
      await api.researchbotProbeComputeNode(id);
      await loadNodes();
      setNotice('服务器硬件探测已更新');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setProbingNodeId(null);
    }
  };

  const handleSaveServer = async () => {
    if (!srvHost.trim() || savingSrv) return;
    setSavingSrv(true);
    try {
      const res = await api.researchbotSaveComputeNode({
        name: srvName.trim() || `${srvUser.trim() || 'ssh'}@${srvHost.trim()}`,
        kind: 'remote_ssh',
        host: srvHost.trim(),
        port: Number(srvPort) || 22,
        sshUser: srvUser.trim(),
        authKind: srvKeyPath.trim() ? 'key_path' : 'ssh_agent',
        authRef: srvKeyPath.trim(),
        envInitCmd: srvEnvCmd.trim(),
      });
      await loadNodes();
      setNodeId(res.node.id);
      setAddServerOpen(false);
      setSrvName('');
      setSrvHost('');
      setSrvKeyPath('');
      setSrvEnvCmd('');
      setNotice(`已添加服务器 ${res.node.name}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSavingSrv(false);
    }
  };

  const latestRun = pipeline?.runs[0] ?? null;
  const comparisons = useMemo<MetricComparison[]>(() => {
    if (!pipeline) return [];
    if (latestRun && latestRun.comparisons.length > 0) return latestRun.comparisons;
    return pipeline.paperMetrics.map((pm) => ({
      metric: pm.metric,
      dataset: pm.dataset,
      paperValue: pm.value,
      measuredValue: null,
      unit: pm.unit,
      page: pm.page,
      delta: null,
      relDeltaPct: null,
      verdict: 'pending',
    }));
  }, [pipeline, latestRun]);

  const matchStats = useMemo(() => {
    let matched = 0;
    let close = 0;
    let mismatch = 0;
    for (const c of comparisons) {
      if (c.verdict === 'matched') matched++;
      else if (c.verdict === 'close') close++;
      else if (c.verdict === 'mismatch') mismatch++;
    }
    return { matched, close, mismatch, totalPaper: pipeline?.paperMetrics.length ?? 0 };
  }, [comparisons, pipeline]);

  const exportMarkdown = () => {
    if (!document || !pipeline) return;
    const lines = [
      `# ${document.title || document.key} · 代码复现验证报告`,
      `仓库：${pipeline.selectedRepoUrl || '未指定'}`,
      `服务器：${pipeline.deploy.nodeName}（${pipeline.deploy.deployedPath || '未部署'}）`,
      '',
      '## 论文数值 vs 实测数值',
      '| 指标 | 数据集 | 论文数值 | 实测数值 | 差值 Δ | 判定 |',
      '| :--- | :--- | ---: | ---: | ---: | :--- |',
      ...comparisons.map(
        (c) =>
          `| ${c.metric} | ${c.dataset || '—'} | ${fmtNum(c.paperValue, c.unit)} | ${fmtNum(c.measuredValue, c.unit)} | ${fmtDelta(c.delta, c.relDeltaPct)} | ${VERDICT_META[c.verdict]?.label ?? c.verdict} |`,
      ),
      '',
      '## Demo 运行记录',
      ...pipeline.runs.slice(0, 5).flatMap((r) => [
        `### ${r.demoName}（exit ${r.exitCode} · ${fmtDuration(r.elapsedMs)}）`,
        '```bash',
        r.command,
        '```',
        r.stdout ? `\`\`\`\n${r.stdout.slice(0, 1500)}\n\`\`\`` : '',
      ]),
    ];
    downloadBlob(
      new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' }),
      `${(document.title || 'reproduction').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80)}-repro-report.md`,
    );
  };

  if (!document) {
    return (
      <main className="rx-main" style={{ justifyContent: 'center', alignItems: 'center', padding: 24 }}>
        <div className="max-w-lg w-full border border-line rounded-[12px] bg-surface p-6">
          <EmptyState
            icon="flask"
            title="选择一篇论文开始代码复现"
          />
          <div className="mt-4 flex max-h-64 flex-col gap-1.5 overflow-y-auto">
            {documents.map((doc) => (
              <button
                key={doc.id}
                type="button"
                onClick={() => onPick(doc.key)}
                className="flex items-center justify-between gap-2 rounded-md border border-line bg-surface px-3 py-2 text-left text-[13px] text-ink hover:border-accent hover:bg-surface-hover"
              >
                <span className="truncate">{doc.title || doc.key}</span>
                <Icon name="right" size={14} />
              </button>
            ))}
          </div>
        </div>
      </main>
    );
  }

  const remoteNodes = nodes.filter((n) => n.kind !== 'local');
  const selectedNodeObj = nodes.find((n) => n.id === nodeId);

  const renderPipelineBody = (compact = false) => (
    <div className={compact ? 'flex flex-col gap-3' : 'mx-auto flex w-full max-w-[1040px] flex-col gap-4 p-5 pb-12'}>
      {error ? (
        <div className="rx-banner bad" role="alert">
          <Icon name="alert" size={14} />
          <span className="flex-1 break-all">{error}</span>
          <button type="button" className="text-[12px] underline" onClick={() => setError(null)}>关闭</button>
        </div>
      ) : null}
      {notice ? (
        <div className="rx-banner info" role="status">
          <span className="flex-1">{notice}</span>
          <button type="button" className="text-[12px] underline" onClick={() => setNotice(null)}>知道了</button>
        </div>
      ) : null}

      {/* ① 扫描论文 GitHub 仓库 */}
      <section className="rounded-[12px] border border-line bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-accent-soft text-[11px] font-semibold text-accent">1</span>
            <h3 className="text-[14px] font-semibold text-ink">论文 GitHub 仓库</h3>
            {pipeline?.scannedAt ? (
              <span className="text-[11.5px] text-ink-faint">
                已扫描 {pipeline.repos.length} 个仓库
              </span>
            ) : null}
          </div>
          <Button variant="primary" size="sm" disabled={scanning || loading} onClick={() => void handleScan()}>
            <Icon name="search" size={13} />
            <span>{scanning ? '扫描中…' : pipeline?.scannedAt ? '重新扫描论文' : '扫描论文仓库'}</span>
          </Button>
        </div>

        {pipeline && pipeline.repos.length > 0 ? (
          <div className="mt-3 grid gap-2">
            {pipeline.repos.map((repo) => {
              const selected = repo.url.toLowerCase() === pipeline.selectedRepoUrl.toLowerCase();
              return (
                <div
                  key={repo.url}
                  onClick={() => void handleSelectRepo(repo.url)}
                  className={`flex flex-wrap items-start justify-between gap-2 rounded-[10px] border p-3 cursor-pointer transition-colors ${
                    selected ? 'border-accent bg-accent-soft/40' : 'border-line bg-canvas hover:border-line-strong'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13px] font-semibold text-ink">{repo.owner}/{repo.repo}</span>
                      {repo.language ? <span className="rounded-full border border-line bg-surface px-2 py-0.5 text-[11px] text-ink-soft">{repo.language}</span> : null}
                      {repo.stars > 0 ? <span className="text-[11.5px] text-ink-faint tabular-nums">★ {repo.stars.toLocaleString()}</span> : null}
                      {repo.page != null ? <CiteBadge label={`Page ${repo.page}`} /> : null}
                      {repo.hasRequirements ? <span className="rounded bg-surface-sunk px-1.5 py-0.5 text-[10.5px] text-ink-soft">requirements</span> : null}
                      {repo.hasEnvYml ? <span className="rounded bg-surface-sunk px-1.5 py-0.5 text-[10.5px] text-ink-soft">conda</span> : null}
                      {repo.hasDockerfile ? <span className="rounded bg-surface-sunk px-1.5 py-0.5 text-[10.5px] text-ink-soft">Docker</span> : null}
                    </div>
                    {repo.description ? (
                      <p className="mt-1 text-[12px] text-ink-soft line-clamp-2">{repo.description}</p>
                    ) : null}
                  </div>
                  <a
                    href={repo.url}
                    target="_blank"
                    rel="noreferrer"
                    onClick={(e) => e.stopPropagation()}
                    className="text-[12px] text-accent hover:underline shrink-0"
                  >
                    GitHub ↗
                  </a>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="mt-3 text-[12.5px] text-ink-faint">
            点击「扫描论文仓库」自动从正文提取 GitHub 链接与论文指标，或在下方直接输入仓库地址。
          </div>
        )}

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <input
            type="url"
            value={customRepoUrl}
            onChange={(e) => setCustomRepoUrl(e.target.value)}
            placeholder="手动补充或切换 GitHub 链接，如 https://github.com/owner/repo"
            className="min-w-[240px] flex-1 rounded-[8px] border border-line bg-canvas px-3 py-1.5 text-[12.5px] text-ink outline-none focus:border-accent"
            onKeyDown={(e) => {
              if (e.key === 'Enter' && customRepoUrl.trim()) void handleScan(customRepoUrl);
            }}
          />
          <Button variant="secondary" size="sm" disabled={scanning || !customRepoUrl.trim()} onClick={() => void handleScan(customRepoUrl)}>
            拉取仓库
          </Button>
        </div>
      </section>

      {/* ② 部署到服务器 */}
      <section className="rounded-[12px] border border-line bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-accent-soft text-[11px] font-semibold text-accent">2</span>
            <h3 className="text-[14px] font-semibold text-ink">服务器部署</h3>
            {pipeline?.deploy.status === 'deployed' ? (
              <span className="rounded-full border border-good/30 bg-good/15 px-2 py-0.5 text-[11px] font-medium text-good">
                已部署 · {fmtDuration(pipeline.deploy.elapsedMs)}
              </span>
            ) : pipeline?.deploy.status === 'failed' ? (
              <span className="rounded-full border border-bad/30 bg-bad/15 px-2 py-0.5 text-[11px] font-medium text-bad">
                部署失败
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-1.5">
            {selectedNodeObj && selectedNodeObj.kind !== 'local' ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={probingNodeId === selectedNodeObj.id}
                onClick={() => void handleProbeNode(selectedNodeObj.id)}
              >
                {probingNodeId === selectedNodeObj.id ? '探测中…' : '探测 GPU'}
              </Button>
            ) : null}
            <Button variant="secondary" size="sm" onClick={() => setAddServerOpen(true)}>
              <Icon name="plus" size={13} />
              <span>添加 SSH 服务器</span>
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={deploying || !(pipeline?.selectedRepoUrl || customRepoUrl.trim())}
              onClick={() => void handleDeploy()}
            >
              <span>{deploying ? '部署中…' : pipeline?.deploy.status === 'deployed' ? '更新并重新部署' : '部署到服务器'}</span>
            </Button>
          </div>
        </div>

        <div className="mt-3 grid grid-cols-1 gap-2.5 md:grid-cols-3">
          <label className="flex flex-col gap-1 text-[12px] text-ink-soft">
            <span>目标服务器</span>
            <select
              value={nodeId}
              onChange={(e) => setNodeId(e.target.value)}
              className="rounded-[8px] border border-line bg-canvas px-2.5 py-1.5 text-[12.5px] text-ink outline-none focus:border-accent"
            >
              <option value="local">本机工作区</option>
              {remoteNodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name} ({gpuSummary(n)})
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-[12px] text-ink-soft">
            <span>服务器工作目录</span>
            <input
              type="text"
              value={nodeId === 'local' ? '自动分配至 repro-workspaces' : workDir}
              disabled={nodeId === 'local'}
              onChange={(e) => setWorkDir(e.target.value)}
              placeholder="~/readx-repro"
              className="rounded-[8px] border border-line bg-canvas px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none focus:border-accent disabled:opacity-55"
            />
          </label>
          <label className="flex flex-col gap-1 text-[12px] text-ink-soft">
            <span>环境安装命令</span>
            <input
              type="text"
              value={setupCmd}
              onChange={(e) => setSetupCmd(e.target.value)}
              placeholder="pip install -r requirements.txt"
              className="rounded-[8px] border border-line bg-canvas px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none focus:border-accent"
            />
          </label>
        </div>

        {pipeline?.deploy.deployedPath ? (
          <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[12px] text-ink-faint">
            <span>部署路径：</span>
            <code className="rounded bg-canvas px-2 py-0.5 text-[11.5px] text-ink">{pipeline.deploy.deployedPath}</code>
            <span>· {pipeline.deploy.nodeName}</span>
          </div>
        ) : null}

        {pipeline && (pipeline.deploy.stdout || pipeline.deploy.stderr) ? (
          <details className="mt-2.5 rounded-[8px] border border-line bg-canvas p-2.5" open={pipeline.deploy.status === 'failed'}>
            <summary className="cursor-pointer text-[12px] text-ink-soft">
              部署终端日志（exit {pipeline.deploy.exitCode ?? '—'}）
            </summary>
            <pre className="mt-2 max-h-44 overflow-auto whitespace-pre-wrap font-mono text-[11.5px] leading-relaxed text-ink">
              {[pipeline.deploy.stdout, pipeline.deploy.stderr].filter(Boolean).join('\n--- stderr ---\n')}
            </pre>
          </details>
        ) : null}
      </section>

      {/* ③ 运行 Demo 验证 */}
      <section className="rounded-[12px] border border-line bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-accent-soft text-[11px] font-semibold text-accent">3</span>
            <h3 className="text-[14px] font-semibold text-ink">Demo 运行</h3>
            <span className="text-[11.5px] text-ink-faint tabular-nums">{pipeline?.demos.length ?? 0} 个脚本</span>
          </div>
          {pipeline && pipeline.demos.length > 1 ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={Boolean(runningDemoId) || !pipeline.deploy.deployedPath}
              onClick={() => void handleRunAllDemos()}
            >
              {runningDemoId ? '运行中…' : '依次运行全部 Demo'}
            </Button>
          ) : null}
        </div>

        <div className="mt-3 flex flex-col gap-2">
          {(pipeline?.demos ?? []).map((demo, idx) => {
            const isRunning = runningDemoId === demo.id;
            return (
              <div key={demo.id} className="flex flex-wrap items-center gap-2 rounded-[9px] border border-line bg-canvas p-2.5">
                <input
                  type="text"
                  value={demo.name}
                  onChange={(e) => {
                    if (!pipeline) return;
                    const next = pipeline.demos.map((d, i) => (i === idx ? { ...d, name: e.target.value } : d));
                    setPipeline({ ...pipeline, demos: next });
                  }}
                  onBlur={() => { if (pipeline) void persistDemos(pipeline.demos); }}
                  className="w-36 rounded border border-transparent bg-transparent px-1.5 py-1 text-[12.5px] font-medium text-ink focus:border-line focus:bg-surface outline-none"
                />
                <input
                  type="text"
                  value={demo.command}
                  onChange={(e) => {
                    if (!pipeline) return;
                    const next = pipeline.demos.map((d, i) => (i === idx ? { ...d, command: e.target.value } : d));
                    setPipeline({ ...pipeline, demos: next });
                  }}
                  onBlur={() => { if (pipeline) void persistDemos(pipeline.demos); }}
                  className="min-w-[200px] flex-1 rounded border border-line bg-surface px-2.5 py-1 font-mono text-[12px] text-ink outline-none focus:border-accent"
                />
                <Button
                  variant="primary"
                  size="sm"
                  disabled={Boolean(runningDemoId) || !pipeline?.deploy.deployedPath || !demo.command.trim()}
                  onClick={() => void handleRunDemo(demo)}
                >
                  {isRunning ? '运行中…' : '运行'}
                </Button>
                <IconButton
                  icon="x"
                  label="删除 Demo"
                  onClick={() => {
                    if (!pipeline) return;
                    void persistDemos(pipeline.demos.filter((d) => d.id !== demo.id));
                  }}
                />
              </div>
            );
          })}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <input
              type="text"
              value={newDemoName}
              onChange={(e) => setNewDemoName(e.target.value)}
              placeholder="Demo 名称"
              className="w-36 rounded-[8px] border border-line bg-canvas px-2.5 py-1.5 text-[12px] text-ink outline-none focus:border-accent"
            />
            <input
              type="text"
              value={newDemoCmd}
              onChange={(e) => setNewDemoCmd(e.target.value)}
              placeholder="命令，如 python eval.py --config configs/demo.yaml"
              className="min-w-[220px] flex-1 rounded-[8px] border border-line bg-canvas px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none focus:border-accent"
              onKeyDown={(e) => { if (e.key === 'Enter') handleAddDemo(); }}
            />
            <Button variant="secondary" size="sm" disabled={!newDemoCmd.trim()} onClick={handleAddDemo}>
              <Icon name="plus" size={13} />
              <span>添加 Demo</span>
            </Button>
          </div>
        </div>

        {pipeline && pipeline.runs.length > 0 ? (
          <div className="mt-3 flex flex-col gap-2">
            {pipeline.runs.slice(0, 5).map((run, idx) => (
              <details key={run.id} className="rounded-[9px] border border-line bg-canvas p-2.5" open={idx === 0 && run.exitCode !== 0}>
                <summary className="flex flex-wrap items-center gap-2 cursor-pointer text-[12px]">
                  <span className={`h-2 w-2 rounded-full ${run.exitCode === 0 ? 'bg-good' : 'bg-bad'}`} />
                  <strong className="text-ink">{run.demoName}</strong>
                  <code className="text-[11px] text-ink-faint truncate max-w-[320px]">{run.command}</code>
                  <span className="ml-auto text-ink-faint tabular-nums">
                    exit {run.exitCode} · {fmtDuration(run.elapsedMs)} · {run.nodeName}
                  </span>
                </summary>
                {run.measuredMetrics.length > 0 ? (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {run.measuredMetrics.map((m, mi) => (
                      <span key={mi} className="rounded-full border border-line bg-surface px-2 py-0.5 text-[11px] text-ink tabular-nums">
                        {m.metric}: <b>{fmtNum(m.value, m.unit)}</b>
                      </span>
                    ))}
                  </div>
                ) : null}
                <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-surface p-2 font-mono text-[11px] leading-relaxed text-ink">
                  {[run.stdout, run.stderr].filter(Boolean).join('\n--- stderr ---\n') || '(无输出)'}
                </pre>
              </details>
            ))}
          </div>
        ) : null}
      </section>

      {/* ④ 论文数值 vs 实测数值对照 */}
      <section className="rounded-[12px] border border-line bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-accent-soft text-[11px] font-semibold text-accent">4</span>
            <h3 className="text-[14px] font-semibold text-ink">论文 vs 实测数值对照</h3>
            {matchStats.totalPaper > 0 ? (
              <span className="text-[12px] text-ink-faint tabular-nums">
                一致 {matchStats.matched} · 偏差 {matchStats.close} · 不符 {matchStats.mismatch}
              </span>
            ) : null}
          </div>
        </div>

        {comparisons.length > 0 ? (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full border-collapse text-[12.5px]">
              <thead>
                <tr className="border-b border-line text-left text-[11.5px] text-ink-faint">
                  <th className="py-2 pr-3 font-medium">指标</th>
                  <th className="py-2 pr-3 font-medium">数据集 / 场景</th>
                  <th className="py-2 pr-3 text-right font-medium">论文数值</th>
                  <th className="py-2 pr-3 text-right font-medium">实测数值</th>
                  <th className="py-2 pr-3 text-right font-medium">差值 Δ</th>
                  <th className="py-2 text-right font-medium">判定</th>
                </tr>
              </thead>
              <tbody>
                {comparisons.map((c, idx) => {
                  const vm = VERDICT_META[c.verdict] ?? VERDICT_META.pending!;
                  return (
                    <tr key={`${c.metric}-${idx}`} className="border-b border-line/70 last:border-0">
                      <td className="py-2 pr-3 font-semibold text-ink">
                        <span>{c.metric}</span>
                        {c.page != null ? <span className="ml-1.5"><CiteBadge label={`P.${c.page}`} /></span> : null}
                      </td>
                      <td className="py-2 pr-3 text-ink-soft">{c.dataset || '—'}</td>
                      <td className="py-2 pr-3 text-right tabular-nums text-ink">{fmtNum(c.paperValue, c.unit)}</td>
                      <td className="py-2 pr-3 text-right tabular-nums font-medium text-ink">{fmtNum(c.measuredValue, c.unit)}</td>
                      <td className="py-2 pr-3 text-right tabular-nums text-ink-soft">{fmtDelta(c.delta, c.relDeltaPct)}</td>
                      <td className="py-2 text-right">
                        <span className={`inline-block rounded-full border px-2 py-0.5 text-[11px] font-medium ${vm.tone}`}>
                          {vm.label}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="mt-3 text-[12.5px] text-ink-faint">
            扫描论文后自动提取基准指标，或在下方手动添加待对照的论文指标。
          </div>
        )}

        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-line pt-3">
          <input
            type="text"
            value={newMetricName}
            onChange={(e) => setNewMetricName(e.target.value)}
            placeholder="指标名（如 PSNR）"
            className="w-32 rounded-[8px] border border-line bg-canvas px-2.5 py-1.5 text-[12px] text-ink outline-none focus:border-accent"
          />
          <input
            type="text"
            value={newMetricDataset}
            onChange={(e) => setNewMetricDataset(e.target.value)}
            placeholder="数据集"
            className="w-28 rounded-[8px] border border-line bg-canvas px-2.5 py-1.5 text-[12px] text-ink outline-none focus:border-accent"
          />
          <input
            type="number"
            step="any"
            value={newMetricVal}
            onChange={(e) => setNewMetricVal(e.target.value)}
            placeholder="论文数值"
            className="w-24 rounded-[8px] border border-line bg-canvas px-2.5 py-1.5 text-[12px] text-ink outline-none focus:border-accent"
          />
          <input
            type="text"
            value={newMetricUnit}
            onChange={(e) => setNewMetricUnit(e.target.value)}
            placeholder="单位"
            className="w-16 rounded-[8px] border border-line bg-canvas px-2.5 py-1.5 text-[12px] text-ink outline-none focus:border-accent"
          />
          <input
            type="number"
            value={newMetricPage}
            onChange={(e) => setNewMetricPage(e.target.value)}
            placeholder="页码"
            className="w-16 rounded-[8px] border border-line bg-canvas px-2.5 py-1.5 text-[12px] text-ink outline-none focus:border-accent"
          />
          <Button variant="secondary" size="sm" disabled={!newMetricName.trim() || !newMetricVal.trim()} onClick={handleAddMetric}>
            <Icon name="plus" size={13} />
            <span>添加基准</span>
          </Button>
          {pipeline && pipeline.paperMetrics.length > 0 ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void persistPaperMetrics(pipeline.paperMetrics.slice(0, -1))}
            >
              删末项
            </Button>
          ) : null}
        </div>
      </section>

      <AppDialog
        open={addServerOpen}
        onClose={() => setAddServerOpen(false)}
        closeOnBackdrop
        className="max-w-[480px]"
      >
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <h3 className="text-[15px] font-semibold text-ink">添加 SSH 算力服务器</h3>
            <IconButton icon="x" label="关闭" onClick={() => setAddServerOpen(false)} />
          </div>
          <label className="flex flex-col gap-1 text-[12px] text-ink-soft">
            <span>名称</span>
            <input type="text" value={srvName} onChange={(e) => setSrvName(e.target.value)} placeholder="如 A100-Server" className="rounded-[8px] border border-line bg-canvas px-3 py-1.5 text-[13px] text-ink outline-none focus:border-accent" />
          </label>
          <div className="grid grid-cols-3 gap-2">
            <label className="col-span-2 flex flex-col gap-1 text-[12px] text-ink-soft">
              <span>主机地址</span>
              <input type="text" value={srvHost} onChange={(e) => setSrvHost(e.target.value)} placeholder="192.168.1.100 或 gpu.lab.edu" className="rounded-[8px] border border-line bg-canvas px-3 py-1.5 font-mono text-[12.5px] text-ink outline-none focus:border-accent" />
            </label>
            <label className="flex flex-col gap-1 text-[12px] text-ink-soft">
              <span>端口</span>
              <input type="number" value={srvPort} onChange={(e) => setSrvPort(e.target.value)} className="rounded-[8px] border border-line bg-canvas px-3 py-1.5 font-mono text-[12.5px] text-ink outline-none focus:border-accent" />
            </label>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1 text-[12px] text-ink-soft">
              <span>SSH 用户名</span>
              <input type="text" value={srvUser} onChange={(e) => setSrvUser(e.target.value)} placeholder="root / ubuntu" className="rounded-[8px] border border-line bg-canvas px-3 py-1.5 font-mono text-[12.5px] text-ink outline-none focus:border-accent" />
            </label>
            <label className="flex flex-col gap-1 text-[12px] text-ink-soft">
              <span>私钥路径（可选）</span>
              <input type="text" value={srvKeyPath} onChange={(e) => setSrvKeyPath(e.target.value)} placeholder="~/.ssh/id_ed25519" className="rounded-[8px] border border-line bg-canvas px-3 py-1.5 font-mono text-[12.5px] text-ink outline-none focus:border-accent" />
            </label>
          </div>
          <label className="flex flex-col gap-1 text-[12px] text-ink-soft">
            <span>环境初始化命令（可选）</span>
            <input type="text" value={srvEnvCmd} onChange={(e) => setSrvEnvCmd(e.target.value)} placeholder="source ~/miniconda3/etc/profile.d/conda.sh && conda activate base" className="rounded-[8px] border border-line bg-canvas px-3 py-1.5 font-mono text-[12px] text-ink outline-none focus:border-accent" />
          </label>
          <div className="mt-1 flex justify-end gap-2">
            <Button variant="secondary" size="sm" onClick={() => setAddServerOpen(false)}>取消</Button>
            <Button variant="primary" size="sm" disabled={savingSrv || !srvHost.trim()} onClick={() => void handleSaveServer()}>
              {savingSrv ? '保存中…' : '保存服务器'}
            </Button>
          </div>
        </div>
      </AppDialog>
    </div>
  );

  // Embedded inside PrecisionReading
  if (!onBack) {
    return renderPipelineBody(true);
  }

  return (
    <main className="rx-main flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas">
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-line bg-surface px-4">
        <div className="flex min-w-0 items-center gap-2">
          <IconButton icon="left" label="返回书库" onClick={onBack} />
          <span className="text-[13.5px] font-semibold text-ink shrink-0">代码复现</span>
          <button
            type="button"
            onClick={() => setPickerOpen(true)}
            className="flex min-w-0 max-w-[420px] items-center gap-1.5 rounded-md border border-line bg-canvas px-2.5 py-1 text-[12.5px] text-ink-soft hover:border-accent hover:text-ink"
          >
            <span className="truncate">{document.title || document.key}</span>
            <Icon name="down" size={12} />
          </button>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" disabled={!pipeline} onClick={exportMarkdown}>
            <Icon name="export" size={13} />
            <span>导出报告</span>
          </Button>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {renderPipelineBody(false)}
      </div>

      <AppDialog
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        closeOnBackdrop
        className="max-w-[520px]"
      >
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-[15px] font-semibold text-ink">切换复现论文</h3>
          <IconButton icon="x" label="关闭" onClick={() => setPickerOpen(false)} />
        </div>
        <div className="flex max-h-[55vh] flex-col gap-1.5 overflow-y-auto">
          {documents.map((doc) => (
            <button
              key={doc.id}
              type="button"
              onClick={() => {
                setPickerOpen(false);
                onPick(doc.key);
              }}
              className={`flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-left text-[13px] ${
                doc.key === key
                  ? 'border-accent bg-accent-soft text-accent font-medium'
                  : 'border-line bg-surface text-ink hover:border-line-strong'
              }`}
            >
              <span className="truncate">{doc.title || doc.key}</span>
              {doc.key === key ? <Icon name="check" size={14} /> : null}
            </button>
          ))}
        </div>
      </AppDialog>
    </main>
  );
}
