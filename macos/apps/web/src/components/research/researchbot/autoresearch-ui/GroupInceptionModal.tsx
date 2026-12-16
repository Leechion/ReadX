import { useEffect, useMemo, useState } from 'react';
import type {
  DSComputeNode,
  DSComputeNodeSaveInput,
  DSGroupPreflightResult,
  DSPathMode,
  DSRosterSnapshot,
  DocumentSummary,
} from '@cbct/shared';
import { api } from '../../../../api/client';
import { BotMark } from '../CharacterMark';
import {
  LabBorderBeam,
  LabMatrixPulse,
  LabTactileButton,
  LabThinkingOrb,
} from '../leibox/LabLeiBoxKit';
import { CosmicPanels } from '../leibox/cosmic-panels/CosmicPanels';
import { RxSelect } from '../../../ui/Primitives';

const PATH_MODE_META: Array<{
  id: DSPathMode;
  title: string;
  tag: string;
  desc: string;
  forKind: 'local' | 'remote' | 'both';
}> = [
  {
    id: 'local_only',
    title: '模式 A · 本机项目路径',
    tag: '本机默认',
    desc: '代码、环境与数据都在当前电脑，直接走本机 Git Worktree 与 0-Token Runner',
    forKind: 'local',
  },
  {
    id: 'remote_direct',
    title: '模式 B · 远端服务器路径直连',
    tag: '远端推荐',
    desc: '代码与大数据集在实验室 GPU 服务器上，SSH 远端建 Worktree 跑卡、SFTP 回显 Diff 与图表',
    forKind: 'remote',
  },
  {
    id: 'local_sync_remote',
    title: '模式 C · 本机改码 + 远端同步跑卡',
    tag: '混合协同',
    desc: '本机 Worktree 改码，Runner 自动 Tar-over-SSH 增量同步至远端并软链大数据集跑卡',
    forKind: 'remote',
  },
  {
    id: 'none',
    title: '模式 D · 暂不绑定代码仓',
    tag: '纯调研/方案',
    desc: '先做文献综述、方案设计与预注册实验协议，物理护栏禁止编造假分支与假指标',
    forKind: 'both',
  },
];

export function ComputeNodeEditorDrawer({
  initialNode,
  onSaved,
  onCancel,
}: {
  initialNode?: DSComputeNode | null;
  onSaved: (node: DSComputeNode) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initialNode?.name ?? '');
  const [host, setHost] = useState(initialNode?.host ?? '');
  const [port, setPort] = useState(String(initialNode?.port || 22));
  const [sshUser, setSshUser] = useState(initialNode?.sshUser ?? '');
  const [proxyJump, setProxyJump] = useState(initialNode?.proxyJump ?? '');
  const [authKind, setAuthKind] = useState<'key_path' | 'secret_key' | 'secret_password' | 'ssh_agent'>(
    (initialNode?.authKind as 'key_path' | 'secret_key' | 'secret_password' | 'ssh_agent') || 'key_path',
  );
  const [authRef, setAuthRef] = useState(initialNode?.authRef || '~/.ssh/id_ed25519');
  const [secretValue, setSecretValue] = useState('');
  const [envInitCmd, setEnvInitCmd] = useState(initialNode?.envInitCmd ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const handleSave = async (andProbe: boolean) => {
    if (!host.trim() || !sshUser.trim() || saving) {
      setError('请填写服务器 Host 与 SSH 用户名');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const payload: DSComputeNodeSaveInput = {
        id: initialNode?.id,
        name: name.trim() || `${sshUser.trim()}@${host.trim()}`,
        kind: 'remote_ssh',
        host: host.trim(),
        port: Number(port) || 22,
        sshUser: sshUser.trim(),
        proxyJump: proxyJump.trim(),
        authKind,
        authRef: authKind === 'key_path' ? authRef.trim() : '',
        secretValue: authKind === 'secret_key' || authKind === 'secret_password' ? secretValue : undefined,
        envInitCmd: envInitCmd.trim(),
      };
      const saved = await api.researchbotSaveComputeNode(payload);
      let finalNode = saved.node;
      if (andProbe) {
        try {
          const probed = await api.researchbotProbeComputeNode(saved.node.id);
          finalNode = probed.node;
        } catch (probeErr) {
          setError(`服务器已保存，但探测失败：${probeErr instanceof Error ? probeErr.message : '连接超时'}`);
          onSaved(finalNode);
          setSaving(false);
          return;
        }
      }
      onSaved(finalNode);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存服务器失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="dsb-inc-server-drawer">
      <div className="dsb-inc-server-drawer-head">
        <span>{initialNode ? '编辑远程 GPU 服务器' : '新增远程 GPU 服务器（AES-256-GCM 静态加密）'}</span>
        <button type="button" className="bt-more" onClick={onCancel}>
          收起
        </button>
      </div>
      <div className="dsb-inc-grid-2">
        <label className="bt-field">
          <span className="bt-field-label">服务器别名</span>
          <input
            className="bt-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="如：Lab-4x4090-Node01"
          />
        </label>
        <label className="bt-field">
          <span className="bt-field-label">SSH 用户名 *</span>
          <input
            className="bt-input"
            value={sshUser}
            onChange={(e) => setSshUser(e.target.value)}
            placeholder="如：ubuntu / root / lab"
          />
        </label>
        <label className="bt-field">
          <span className="bt-field-label">服务器 Host / IP *</span>
          <input
            className="bt-input"
            value={host}
            onChange={(e) => setHost(e.target.value)}
            placeholder="如：10.16.22.88 或 gpu.lab.edu"
          />
        </label>
        <label className="bt-field">
          <span className="bt-field-label">SSH 端口</span>
          <input
            className="bt-input"
            value={port}
            onChange={(e) => setPort(e.target.value)}
            placeholder="22"
          />
        </label>
      </div>

      <div className="dsb-inc-grid-2">
        <label className="bt-field">
          <span className="bt-field-label">跳板机 ProxyJump（选填）</span>
          <input
            className="bt-input"
            value={proxyJump}
            onChange={(e) => setProxyJump(e.target.value)}
            placeholder="如：jumpuser@bastion.edu.cn:22"
          />
        </label>
        <label className="bt-field">
          <span className="bt-field-label">认证方式</span>
          <RxSelect
            className="bt-input"
            value={authKind}
            onChange={(e) => setAuthKind(e.target.value as 'key_path' | 'secret_key' | 'secret_password' | 'ssh_agent')}
          >
            <option value="key_path">本机 SSH 私钥文件路径</option>
            <option value="secret_key">粘贴私钥（AES-256-GCM 加密库）</option>
            <option value="secret_password">SSH 密码（AES-256-GCM 加密库）</option>
            <option value="ssh_agent">使用本机 SSH Agent</option>
          </RxSelect>
        </label>
      </div>

      {authKind === 'key_path' && (
        <label className="bt-field">
          <span className="bt-field-label">本机私钥路径</span>
          <input
            className="bt-input"
            value={authRef}
            onChange={(e) => setAuthRef(e.target.value)}
            placeholder="~/.ssh/id_ed25519"
          />
        </label>
      )}
      {authKind === 'secret_key' && (
        <label className="bt-field">
          <span className="bt-field-label">私钥内容（PEM，仅内存解密，不进提示词）</span>
          <textarea
            className="bt-input bt-input-area"
            rows={2}
            value={secretValue}
            onChange={(e) => setSecretValue(e.target.value)}
            placeholder={initialNode?.hasSecret ? '已保存加密私钥，留空保持不变…' : '-----BEGIN OPENSSH PRIVATE KEY-----'}
          />
        </label>
      )}
      {authKind === 'secret_password' && (
        <label className="bt-field">
          <span className="bt-field-label">SSH 密码（加密存储，导出 reader.db 不泄露）</span>
          <input
            type="password"
            className="bt-input"
            value={secretValue}
            onChange={(e) => setSecretValue(e.target.value)}
            placeholder={initialNode?.hasSecret ? '已保存加密密码，留空保持不变…' : '输入 SSH 登录密码'}
          />
        </label>
      )}

      <label className="bt-field">
        <span className="bt-field-label">远端运行环境前缀（选填）</span>
        <input
          className="bt-input"
          value={envInitCmd}
          onChange={(e) => setEnvInitCmd(e.target.value)}
          placeholder="如：source ~/miniconda3/etc/profile.d/conda.sh && conda activate torch24"
        />
      </label>

      {error && <div className="bt-error">{error}</div>}

      <div className="dsb-inc-server-drawer-foot">
        <button type="button" className="bt-soft bt-soft-sm" disabled={saving} onClick={() => void handleSave(false)}>
          仅保存
        </button>
        <LabTactileButton variant="primary" size="sm" disabled={saving} onClick={() => void handleSave(true)}>
          {saving ? '连接探测中…' : '保存并探测 GPU'}
        </LabTactileButton>
      </div>
    </div>
  );
}

/**
 * Reusable Compute Server Pool panel for SettingsConsole ("算力服务器" tab).
 */
export function ComputeNodesSettingsPanel({
  nodes,
  onRefresh,
}: {
  nodes: DSComputeNode[];
  onRefresh: () => void;
}) {
  const [editing, setEditing] = useState<DSComputeNode | null>(null);
  const [creating, setCreating] = useState(false);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState('');

  const handleProbe = async (id: string) => {
    setProbingId(id);
    setStatusMsg('');
    try {
      const res = await api.researchbotProbeComputeNode(id);
      setStatusMsg(`已探测 ${res.node.name}：${res.node.lastHardware?.summary || '就绪'}`);
      onRefresh();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : '探测失败');
    } finally {
      setProbingId(null);
    }
  };

  return (
    <div className="dsb-inc-settings-wrap">
      <div className="dsb-inc-cosmic-banner">
        <CosmicPanels className="dsb-inc-cosmic-host" options={{ height: 112 }} />
        <div className="dsb-inc-cosmic-overlay">
          <div>
            <strong>算力节点池（Compute Nodes）</strong>
            <p>配一次远程 GPU 服务器，后续建群下拉即选；SSH 私钥与密码经 AES-256-GCM 独立加密，与 Agent 提示词绝对隔离。</p>
          </div>
          <LabTactileButton
            variant="primary"
            size="sm"
            onClick={() => {
              setEditing(null);
              setCreating(true);
            }}
          >
            + 新增服务器
          </LabTactileButton>
        </div>
      </div>

      {(creating || editing) && (
        <ComputeNodeEditorDrawer
          initialNode={editing}
          onSaved={() => {
            setCreating(false);
            setEditing(null);
            onRefresh();
          }}
          onCancel={() => {
            setCreating(false);
            setEditing(null);
          }}
        />
      )}

      {statusMsg && <div className="dsb-skill-status">{statusMsg}</div>}

      <div className="dsb-inc-node-list">
        {nodes.map((node) => {
          const isProbing = probingId === node.id;
          return (
            <LabBorderBeam key={node.id} active={isProbing} size="sm" colorVariant="forest" borderRadius={14}>
              <div className="dsb-inc-node-card">
                <div className="dsb-inc-node-head">
                  <div>
                    <strong>{node.name}</strong>
                    <span className="dsb-inc-node-sub">
                      {node.kind === 'local'
                        ? '本机宿主 · Local'
                        : `${node.sshUser}@${node.host}:${node.port || 22}${node.proxyJump ? ` (经 ${node.proxyJump})` : ''}`}
                    </span>
                  </div>
                  <div className="dsb-inc-node-acts">
                    <button
                      type="button"
                      className="bt-more"
                      disabled={isProbing}
                      onClick={() => void handleProbe(node.id)}
                    >
                      {isProbing ? '探测中…' : '探测算力'}
                    </button>
                    {node.kind !== 'local' && (
                      <>
                        <button
                          type="button"
                          className="bt-more"
                          onClick={() => {
                            setCreating(false);
                            setEditing(node);
                          }}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          className="bt-more dsb-btn-danger"
                          onClick={async () => {
                            await api.researchbotDeleteComputeNode(node.id);
                            onRefresh();
                          }}
                        >
                          删除
                        </button>
                      </>
                    )}
                  </div>
                </div>
                {node.lastHardware && (
                  <div className="dsb-inc-node-hw">
                    <span className="dsb-inc-hw-pill">{node.lastHardware.tier || 'auto'}</span>
                    <span>{node.lastHardware.summary || node.lastHardware.notes}</span>
                  </div>
                )}
                {node.lastHardware?.gpus?.length ? (
                  <div className="dsb-inc-gpu-grid">
                    {node.lastHardware.gpus.map((g) => {
                      const freeGB = (g.memoryFreeMb / 1024).toFixed(1);
                      const totalGB = (g.memoryTotalMb / 1024).toFixed(0);
                      return (
                        <div key={g.index} className="dsb-inc-gpu-chip is-readonly">
                          <strong>GPU {g.index}</strong>
                          <span>{g.name}</span>
                          <em>空闲 {freeGB}/{totalGB} GB</em>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            </LabBorderBeam>
          );
        })}
      </div>
    </div>
  );
}

/**
 * LeiBox 3-Section Group Inception Modal:
 * Locks ① Research Topic + ② Compute Resource / GPU Pinning + ③ Project Path + Preflight in one flow.
 */
export function GroupInceptionModal({
  snapshot,
  documents = [],
  onClose,
  onCreated,
}: {
  snapshot: DSRosterSnapshot;
  documents?: DocumentSummary[];
  onClose: () => void;
  onCreated: (groupId: string) => void;
}) {
  const [groupKind, setGroupKind] = useState<'research' | 'general'>('research');
  const [activeBlock, setActiveBlock] = useState<1 | 2 | 3>(1);

  // Block 1: Research Topic & Team
  const [topicGoal, setTopicGoal] = useState('');
  const [name, setName] = useState('');
  const [notice, setNotice] = useState('');
  const [mode, setMode] = useState<'admin' | 'everyone'>('admin');
  const [seedPapers, setSeedPapers] = useState<string[]>([]);
  const [paperFilter, setPaperFilter] = useState('');
  const [goalStage, setGoalStage] = useState<'manuscript_draft' | 'full' | 'survey'>('manuscript_draft');
  const [autoPilot, setAutoPilot] = useState<'full_auto' | 'milestone_gate'>('full_auto');
  const [ensureResearchTeam, setEnsureResearchTeam] = useState(true);
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    snapshot.bots.map((b) => b.id),
  );
  const [adminBotId, setAdminBotId] = useState(snapshot.mainBotIds?.[0] ?? snapshot.bots[0]?.id ?? 'chief');

  // Block 2: Compute Resource / Remote GPU Server
  const [nodes, setNodes] = useState<DSComputeNode[]>(() =>
    snapshot.computeNodes?.length
      ? snapshot.computeNodes
      : [{ id: 'local', name: '本机算力 (Local)', kind: 'local', authKind: 'local' }],
  );
  const [computeNodeId, setComputeNodeId] = useState<string>('local');
  const [selectedGpuIds, setSelectedGpuIds] = useState<number[]>([]);
  const [addServerOpen, setAddServerOpen] = useState(false);
  const [probingNodeId, setProbingNodeId] = useState<string | null>(null);

  // Block 3: Project Path & Commands
  const [pathMode, setPathMode] = useState<DSPathMode>('local_only');
  const [repoPath, setRepoPath] = useState('');
  const [remoteRepoPath, setRemoteRepoPath] = useState('');
  const [remoteDataMount, setRemoteDataMount] = useState('');
  const [trainCmd, setTrainCmd] = useState('');
  const [evalCmd, setEvalCmd] = useState('');
  const [frozenPathsText, setFrozenPathsText] = useState('eval/, eval.py, metrics.py, splits/');
  const [autoStart, setAutoStart] = useState(true);

  // Preflight & Submission
  const [preflighting, setPreflighting] = useState(false);
  const [preflight, setPreflight] = useState<DSGroupPreflightResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    void api
      .researchbotComputeNodes()
      .then((res) => {
        if (alive && res.nodes?.length) {
          setNodes(res.nodes);
        }
      })
      .catch(() => {});
    // Probe local hardware silently on open if not yet cached
    const localNode = nodes.find((n) => n.id === 'local');
    if (localNode && !localNode.lastHardware) {
      void api
        .researchbotProbeComputeNode('local')
        .then((res) => {
          if (!alive) return;
          setNodes((prev) => prev.map((n) => (n.id === 'local' ? res.node : n)));
        })
        .catch(() => {});
    }
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const currentNode = useMemo(
    () => nodes.find((n) => n.id === computeNodeId) ?? nodes[0],
    [nodes, computeNodeId],
  );
  const isRemoteNode = currentNode?.kind === 'remote_ssh';

  const handleSelectNode = (nextId: string) => {
    setComputeNodeId(nextId);
    setActiveBlock(2);
    setPreflight(null);
    const nextNode = nodes.find((n) => n.id === nextId);
    const gpus = nextNode?.lastHardware?.gpus ?? [];
    if (gpus.length > 0) {
      // Auto-pick the GPU with the most free VRAM
      const best = [...gpus].sort((a, b) => b.memoryFreeMb - a.memoryFreeMb)[0];
      setSelectedGpuIds(best ? [best.index] : []);
    } else {
      setSelectedGpuIds([]);
    }
    if (nextNode?.kind === 'remote_ssh') {
      if (pathMode === 'local_only') setPathMode('remote_direct');
    } else {
      if (pathMode === 'remote_direct' || pathMode === 'local_sync_remote') setPathMode('local_only');
    }
  };

  const handleProbeNode = async (id: string) => {
    setProbingNodeId(id);
    setError('');
    try {
      const res = await api.researchbotProbeComputeNode(id);
      setNodes((prev) => {
        const exists = prev.some((n) => n.id === res.node.id);
        return exists ? prev.map((n) => (n.id === res.node.id ? res.node : n)) : [...prev, res.node];
      });
      const gpus = res.node.lastHardware?.gpus ?? [];
      if (id === computeNodeId && gpus.length > 0 && selectedGpuIds.length === 0) {
        const best = [...gpus].sort((a, b) => b.memoryFreeMb - a.memoryFreeMb)[0];
        if (best) setSelectedGpuIds([best.index]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '算力探测失败');
    } finally {
      setProbingNodeId(null);
    }
  };

  const runPreflight = async (): Promise<DSGroupPreflightResult | null> => {
    setPreflighting(true);
    setError('');
    try {
      const res = await api.researchbotGroupPreflight({
        computeNodeId,
        assignedGpuIds: selectedGpuIds.join(','),
        pathMode,
        repoPath: repoPath.trim(),
        remoteRepoPath: remoteRepoPath.trim(),
        remoteDataMount: remoteDataMount.trim(),
      });
      setPreflight(res);
      if (res.inferredTrainCmd && !trainCmd.trim()) setTrainCmd(res.inferredTrainCmd);
      if (res.inferredEvalCmd && !evalCmd.trim()) setEvalCmd(res.inferredEvalCmd);
      if (res.inferredFrozenPaths?.length) setFrozenPathsText(res.inferredFrozenPaths.join(', '));
      if (res.hardware) {
        setNodes((prev) =>
          prev.map((n) => (n.id === computeNodeId ? { ...n, lastHardware: res.hardware } : n)),
        );
      }
      if (!res.ok && res.error) setError(res.error);
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '连通性预检失败';
      setError(msg);
      return null;
    } finally {
      setPreflighting(false);
    }
  };

  const handleCreate = async () => {
    if (busy) return;
    if (groupKind === 'research' && !topicGoal.trim()) {
      setActiveBlock(1);
      setError('请先填写研究课题与核心目标');
      return;
    }
    if (groupKind === 'general' && selectedIds.length === 0) {
      setError('请至少选择 1 位群成员');
      return;
    }

    setBusy(true);
    setError('');
    try {
      let pf = preflight;
      if (groupKind === 'research' && !pf) {
        pf = await runPreflight();
        if (pf && !pf.ok) {
          setBusy(false);
          return;
        }
      }
      const frozenPaths = frozenPathsText
        .split(/[,\n]/)
        .map((s) => s.trim())
        .filter(Boolean);

      const res = await api.researchbotCreateGroup({
        name: name.trim(),
        notice: notice.trim(),
        mode: groupKind === 'research' ? 'admin' : mode,
        adminBotId: groupKind === 'research' ? 'chief' : selectedIds.includes(adminBotId) ? adminBotId : selectedIds[0],
        members: selectedIds,
        ...(groupKind === 'research'
          ? {
              topicGoal: topicGoal.trim(),
              seedPapers,
              computeNodeId,
              assignedGpuIds: selectedGpuIds.join(','),
              computeTier: pf?.computeTier || currentNode?.lastHardware?.tier || '',
              pathMode,
              repoPath: pathMode === 'local_only' || pathMode === 'local_sync_remote' ? repoPath.trim() : '',
              remoteRepoPath: pathMode === 'remote_direct' || pathMode === 'local_sync_remote' ? remoteRepoPath.trim() : '',
              remoteDataMount: pathMode === 'local_sync_remote' ? remoteDataMount.trim() : '',
              frozenPaths,
              frozenBaselineSha256: pf?.frozenBaselineSha256 || '',
              trainCmd: trainCmd.trim() || pf?.inferredTrainCmd || '',
              evalCmd: evalCmd.trim() || pf?.inferredEvalCmd || '',
              goalStage,
              autoPilot,
              ensureResearchTeam,
              autoStart,
            }
          : {}),
      });
      onCreated(res.group.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建课题群失败');
      setBusy(false);
    }
  };

  const filteredDocs = useMemo(() => {
    const q = paperFilter.trim().toLowerCase();
    return documents
      .filter((d) => !q || (d.title || d.key).toLowerCase().includes(q))
      .slice(0, 14);
  }, [documents, paperFilter]);

  const toggleMember = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const toggleGpu = (idx: number) => {
    setSelectedGpuIds((prev) =>
      prev.includes(idx) ? prev.filter((x) => x !== idx) : [...prev, idx].sort((a, b) => a - b),
    );
  };

  const visiblePathModes = PATH_MODE_META.filter(
    (m) => m.forKind === 'both' || (isRemoteNode ? m.forKind === 'remote' : m.forKind === 'local'),
  );

  return (
    <div className="bt-ui-dialog-mask" onMouseDown={onClose}>
      <div
        className="bt-create-dialog dsb-inc-dialog"
        onMouseDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="创建科研课题群"
      >
        {/* Top LeiBox Cosmic Banner Header */}
        <div className="dsb-inc-hero">
          <CosmicPanels className="dsb-inc-hero-cosmic" options={{ height: 84 }} />
          <div className="dsb-inc-hero-content">
            <div className="dsb-inc-hero-title-row">
              <LabThinkingOrb state={preflighting || busy ? 'solving' : 'working'} size={20} />
              <div>
                <span className="dsb-inc-hero-title">新建课题群 · 建群即锁定环境</span>
                <span className="dsb-inc-hero-sub">一次敲定 ① 研究课题 + ② 算力服务器与显卡 + ③ 项目路径，进群零表单直跑</span>
              </div>
            </div>
            <div className="dsb-inc-hero-right">
              <div className="dsb-inc-mode-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={groupKind === 'research'}
                  onClick={() => setGroupKind('research')}
                >
                  科研课题群
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={groupKind === 'general'}
                  onClick={() => setGroupKind('general')}
                >
                  普通协作群
                </button>
              </div>
              <button type="button" className="bt-icon-btn" onClick={onClose} aria-label="关闭">
                ×
              </button>
            </div>
          </div>
        </div>

        <div className="dsb-inc-body">
          {groupKind === 'research' ? (
            <>
              {/* 区块 1：研究课题 */}
              <LabBorderBeam active={activeBlock === 1} size="sm" colorVariant="forest" borderRadius={16}>
                <section
                  className={`dsb-inc-section ${activeBlock === 1 ? 'is-focused' : ''}`}
                  onFocusCapture={() => setActiveBlock(1)}
                  onClick={() => setActiveBlock(1)}
                >
                  <div className="dsb-inc-sec-head">
                    <span className="dsb-inc-step-num">01</span>
                    <div>
                      <strong>锁定研究课题（Topic）</strong>
                      <span>定死本群研究目标、种子文献与推进终点</span>
                    </div>
                  </div>

                  <label className="bt-field">
                    <span className="bt-field-label">研究课题 / 核心目标 *</span>
                    <textarea
                      className="bt-input bt-input-area"
                      rows={2}
                      autoFocus
                      value={topicGoal}
                      onChange={(e) => setTopicGoal(e.target.value)}
                      placeholder="例如：针对低剂量 CBCT 金属伪影去除，设计轻量频域解耦模块，在基线上跑 2 组消融实验并产出英文顶会初稿"
                    />
                  </label>

                  <div className="dsb-inc-grid-3">
                    <label className="bt-field">
                      <span className="bt-field-label">课题群名称（留空自动提炼）</span>
                      <input
                        className="bt-input"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder="留空按研究课题首句生成"
                      />
                    </label>
                    <label className="bt-field">
                      <span className="bt-field-label">目标终点</span>
                      <RxSelect
                        className="bt-input"
                        value={goalStage}
                        onChange={(e) => setGoalStage(e.target.value as 'manuscript_draft' | 'full' | 'survey')}
                      >
                        <option value="manuscript_draft">直达论文初稿 (5 阶段)</option>
                        <option value="full">止步于实验结果汇总</option>
                        <option value="survey">仅文献调研与方案设计</option>
                      </RxSelect>
                    </label>
                    <label className="bt-field">
                      <span className="bt-field-label">推进方式</span>
                      <RxSelect
                        className="bt-input"
                        value={autoPilot}
                        onChange={(e) => setAutoPilot(e.target.value as 'full_auto' | 'milestone_gate')}
                      >
                        <option value="full_auto">全自动巡航 (Full Auto)</option>
                        <option value="milestone_gate">关键节点审批确认</option>
                      </RxSelect>
                    </label>
                  </div>

                  {documents.length > 0 && (
                    <div className="bt-field">
                      <div className="dsb-sec-between">
                        <span className="bt-field-label">关联参考论文（选填，已选 {seedPapers.length} 篇）</span>
                        <input
                          className="bt-input dsb-inc-mini-search"
                          value={paperFilter}
                          onChange={(e) => setPaperFilter(e.target.value)}
                          placeholder="筛选书库论文…"
                        />
                      </div>
                      <div className="dsb-inc-paper-chips">
                        {filteredDocs.map((doc) => {
                          const on = seedPapers.includes(doc.key);
                          return (
                            <button
                              key={doc.key}
                              type="button"
                              className={`dsb-inc-paper-chip ${on ? 'is-on' : ''}`}
                              onClick={() =>
                                setSeedPapers((prev) =>
                                  prev.includes(doc.key) ? prev.filter((k) => k !== doc.key) : [...prev, doc.key],
                                )
                              }
                            >
                              <span>{on ? '✓ ' : '+ '}{doc.title || doc.key}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <label className="dsb-inc-team-toggle">
                    <input
                      type="checkbox"
                      checked={ensureResearchTeam}
                      onChange={(e) => setEnsureResearchTeam(e.target.checked)}
                    />
                    <span>自动编组完整 7-Bot 科研团队（Chief · Scout · Architect · Engineer · Runner 0-TOK · Critic · Writer）</span>
                  </label>
                </section>
              </LabBorderBeam>

              {/* 区块 2：资源算力 / 远程 GPU 服务器 */}
              <LabBorderBeam active={activeBlock === 2 || Boolean(probingNodeId)} size="sm" colorVariant="forest" borderRadius={16}>
                <section
                  className={`dsb-inc-section ${activeBlock === 2 ? 'is-focused' : ''}`}
                  onFocusCapture={() => setActiveBlock(2)}
                  onClick={() => setActiveBlock(2)}
                >
                  <div className="dsb-inc-sec-head">
                    <span className="dsb-inc-step-num">02</span>
                    <div>
                      <strong>选定资源算力与显卡（Compute Resource）</strong>
                      <span>支持本机算力或复用已加密保存的实验室/云端远程 GPU 服务器，按卡号隔离多群并行</span>
                    </div>
                    <button
                      type="button"
                      className="dsb-bouncy-quick-add"
                      onClick={(e) => {
                        e.stopPropagation();
                        setAddServerOpen((v) => !v);
                      }}
                    >
                      {addServerOpen ? '收起新增' : '+ 新增服务器'}
                    </button>
                  </div>

                  <div className="dsb-inc-node-cards">
                    {nodes.map((node) => {
                      const selected = computeNodeId === node.id;
                      const isProbing = probingNodeId === node.id;
                      return (
                        <div
                          key={node.id}
                          className={`dsb-inc-node-pick ${selected ? 'is-selected' : ''}`}
                          onClick={() => handleSelectNode(node.id)}
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') handleSelectNode(node.id);
                          }}
                        >
                          <div className="dsb-inc-node-pick-top">
                            <span className={`dsb-inc-node-kind-dot is-${node.kind}`} />
                            <strong>{node.name}</strong>
                            <button
                              type="button"
                              className="bt-more"
                              disabled={isProbing}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleProbeNode(node.id);
                              }}
                            >
                              {isProbing ? '探测中…' : '探测'}
                            </button>
                          </div>
                          <div className="dsb-inc-node-pick-meta">
                            {node.kind === 'local'
                              ? node.lastHardware?.summary || '本机算力（点击探测硬件）'
                              : `${node.sshUser}@${node.host}:${node.port || 22} · ${node.lastHardware?.summary || '待探测 GPU'}`}
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {addServerOpen && (
                    <ComputeNodeEditorDrawer
                      onSaved={(saved) => {
                        setNodes((prev) => {
                          const exists = prev.some((n) => n.id === saved.id);
                          return exists ? prev.map((n) => (n.id === saved.id ? saved : n)) : [...prev, saved];
                        });
                        setAddServerOpen(false);
                        handleSelectNode(saved.id);
                      }}
                      onCancel={() => setAddServerOpen(false)}
                    />
                  )}

                  {/* GPU Pinning Multi-Select Pills */}
                  {currentNode?.lastHardware?.gpus && currentNode.lastHardware.gpus.length > 0 && (
                    <div className="dsb-inc-gpu-block">
                      <span className="bt-field-label">
                        本课题分配显卡（CUDA_VISIBLE_DEVICES={selectedGpuIds.length ? selectedGpuIds.join(',') : '自动'}）
                      </span>
                      <div className="dsb-inc-gpu-grid">
                        {currentNode.lastHardware.gpus.map((g) => {
                          const checked = selectedGpuIds.includes(g.index);
                          const freeRatio = g.memoryTotalMb > 0 ? Math.round((g.memoryFreeMb / g.memoryTotalMb) * 100) : 0;
                          const freeGB = (g.memoryFreeMb / 1024).toFixed(1);
                          const totalGB = (g.memoryTotalMb / 1024).toFixed(0);
                          return (
                            <button
                              key={g.index}
                              type="button"
                              className={`dsb-inc-gpu-chip ${checked ? 'is-checked' : ''} ${freeRatio < 25 ? 'is-busy' : ''}`}
                              onClick={() => toggleGpu(g.index)}
                            >
                              <div className="dsb-inc-gpu-chip-top">
                                <strong>{checked ? '☑' : '☐'} GPU {g.index}</strong>
                                <span>{g.name}</span>
                              </div>
                              <div className="dsb-inc-gpu-bar">
                                <span style={{ width: `${Math.max(4, 100 - freeRatio)}%` }} />
                              </div>
                              <em>空闲 {freeGB}/{totalGB} GB · 利用率 {g.utilizationPct}%</em>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </section>
              </LabBorderBeam>

              {/* 区块 3：项目路径与运行脚本 */}
              <LabBorderBeam active={activeBlock === 3} size="sm" colorVariant="forest" borderRadius={16}>
                <section
                  className={`dsb-inc-section ${activeBlock === 3 ? 'is-focused' : ''}`}
                  onFocusCapture={() => setActiveBlock(3)}
                  onClick={() => setActiveBlock(3)}
                >
                  <div className="dsb-inc-sec-head">
                    <span className="dsb-inc-step-num">03</span>
                    <div>
                      <strong>绑定项目路径与运行环境（Project Path）</strong>
                      <span>按所选算力自动适配路径模式，支持预检自动扫描 train/eval 与冻结评测区</span>
                    </div>
                  </div>

                  <div className="dsb-inc-path-modes">
                    {visiblePathModes.map((pm) => (
                      <button
                        key={pm.id}
                        type="button"
                        className={`dsb-inc-path-mode ${pathMode === pm.id ? 'is-selected' : ''}`}
                        onClick={() => {
                          setPathMode(pm.id);
                          setPreflight(null);
                        }}
                      >
                        <div className="dsb-inc-path-mode-top">
                          <strong>{pm.title}</strong>
                          <span>{pm.tag}</span>
                        </div>
                        <p>{pm.desc}</p>
                      </button>
                    ))}
                  </div>

                  {(pathMode === 'local_only' || pathMode === 'local_sync_remote') && (
                    <div className="bt-field">
                      <span className="bt-field-label">本机项目目录 (localRepoPath)</span>
                      <div className="dsb-inline-row">
                        <input
                          className="bt-input"
                          value={repoPath}
                          onChange={(e) => {
                            setRepoPath(e.target.value);
                            setPreflight(null);
                          }}
                          placeholder="例如：/Users/you/projects/cbct-mar"
                        />
                        <button
                          type="button"
                          className="bt-soft bt-soft-sm"
                          onClick={async () => {
                            const bridge = (window as Window & { __READX_SYNC__?: { chooseFolder?: () => Promise<string | null> } }).__READX_SYNC__;
                            const picked = await bridge?.chooseFolder?.();
                            if (picked) {
                              setRepoPath(picked);
                              setPreflight(null);
                            }
                          }}
                        >
                          选择目录
                        </button>
                      </div>
                    </div>
                  )}

                  {(pathMode === 'remote_direct' || pathMode === 'local_sync_remote') && (
                    <div className="dsb-inc-grid-2">
                      <label className="bt-field">
                        <span className="bt-field-label">
                          {pathMode === 'remote_direct' ? '远端服务器项目绝对路径 *' : '远端运行同步目录 (remoteSyncRoot) *'}
                        </span>
                        <input
                          className="bt-input"
                          value={remoteRepoPath}
                          onChange={(e) => {
                            setRemoteRepoPath(e.target.value);
                            setPreflight(null);
                          }}
                          placeholder="/data/lab/cbct-mar"
                        />
                      </label>
                      {pathMode === 'local_sync_remote' && (
                        <label className="bt-field">
                          <span className="bt-field-label">远端数据集软链映射（免传大文件）</span>
                          <input
                            className="bt-input"
                            value={remoteDataMount}
                            onChange={(e) => setRemoteDataMount(e.target.value)}
                            placeholder="data:/mnt/nas/cbct_dataset"
                          />
                        </label>
                      )}
                    </div>
                  )}

                  {pathMode !== 'none' && (
                    <div className="dsb-inc-grid-2">
                      <label className="bt-field">
                        <span className="bt-field-label">训练命令（预检可自动推断）</span>
                        <input
                          className="bt-input"
                          value={trainCmd}
                          onChange={(e) => setTrainCmd(e.target.value)}
                          placeholder="如：python train.py --batch_size 16"
                        />
                      </label>
                      <label className="bt-field">
                        <span className="bt-field-label">评测命令（预检可自动推断）</span>
                        <input
                          className="bt-input"
                          value={evalCmd}
                          onChange={(e) => setEvalCmd(e.target.value)}
                          placeholder="如：python eval.py"
                        />
                      </label>
                    </div>
                  )}

                  {pathMode !== 'none' && (
                    <label className="bt-field">
                      <span className="bt-field-label">冻结评测保护区（Frozen Zone，物理只读 + SHA-256 校验）</span>
                      <input
                        className="bt-input"
                        value={frozenPathsText}
                        onChange={(e) => setFrozenPathsText(e.target.value)}
                        placeholder="eval/, eval.py, metrics.py, splits/"
                      />
                    </label>
                  )}
                </section>
              </LabBorderBeam>

              {/* Preflight Live Panel */}
              {(preflighting || preflight) && (
                <div className={`dsb-inc-preflight ${preflight?.ok ? 'is-ok' : preflight ? 'is-err' : ''}`}>
                  {preflighting ? (
                    <div className="dsb-inc-preflight-busy">
                      <LabMatrixPulse size={44} active />
                      <div>
                        <strong>正在执行建群前连通性与路径预检…</strong>
                        <span>探测算力显存、校验目录权限、扫描训练/评测脚本并采集冻结区初始哈希</span>
                      </div>
                    </div>
                  ) : preflight ? (
                    <div className="dsb-inc-preflight-list">
                      <div className="dsb-inc-preflight-head">
                        <strong>{preflight.ok ? '✓ 预检通过 · 三要素环境已就绪' : '⚠ 预检未通过'}</strong>
                        {preflight.computeTier && <span className="dsb-inc-hw-pill">{preflight.computeTier}</span>}
                      </div>
                      {preflight.checks.map((ck) => (
                        <div key={ck.key} className={`dsb-inc-check-row is-${ck.status}`}>
                          <span className="dsb-inc-check-dot" />
                          <strong>{ck.label}</strong>
                          <span>{ck.message}</span>
                        </div>
                      ))}
                      {preflight.warnings?.map((w, i) => (
                        <div key={i} className="dsb-inc-check-row is-warn">
                          <span className="dsb-inc-check-dot" />
                          <strong>提醒</strong>
                          <span>{w}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              )}
            </>
          ) : (
            /* General Group Mode */
            <div className="dsb-inc-section">
              <label className="bt-field">
                <span className="bt-field-label">群名称</span>
                <input
                  className="bt-input"
                  autoFocus
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="留空则按成员名自动生成"
                />
              </label>

              <label className="bt-field">
                <span className="bt-field-label">群公告（可选）</span>
                <textarea
                  className="bt-input bt-input-area"
                  value={notice}
                  onChange={(e) => setNotice(e.target.value)}
                  placeholder="协作背景与约定…"
                />
              </label>

              <div className="bt-field">
                <span className="bt-field-label">选择成员（已选 {selectedIds.length}）</span>
                <div className="dsb-member-picker">
                  {snapshot.bots.map((b) => {
                    const checked = selectedIds.includes(b.id);
                    return (
                      <button
                        key={b.id}
                        type="button"
                        className={`dsb-member-pick ${checked ? 'is-checked' : ''}`}
                        onClick={() => toggleMember(b.id)}
                      >
                        <BotMark bot={b} size={24} badge={false} />
                        <span>{b.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="dsb-inc-grid-2">
                <label className="bt-field">
                  <span className="bt-field-label">谁来回复</span>
                  <RxSelect className="bt-input" value={mode} onChange={(e) => setMode(e.target.value as 'admin' | 'everyone')}>
                    <option value="admin">由管理员统筹</option>
                    <option value="everyone">全员依次回应</option>
                  </RxSelect>
                </label>
                {mode === 'admin' && selectedIds.length > 0 && (
                  <label className="bt-field">
                    <span className="bt-field-label">群管理员</span>
                    <RxSelect className="bt-input" value={adminBotId} onChange={(e) => setAdminBotId(e.target.value)}>
                      {selectedIds.map((id) => {
                        const b = snapshot.bots.find((x) => x.id === id);
                        return (
                          <option key={id} value={id}>
                            {b?.name ?? id}
                          </option>
                        );
                      })}
                    </RxSelect>
                  </label>
                )}
              </div>
            </div>
          )}

          {error && <div className="bt-error">{error}</div>}
        </div>

        {/* Sticky Bottom Action Bar */}
        <div className="dsb-inc-foot">
          {groupKind === 'research' ? (
            <label className="dsb-inc-autostart">
              <input type="checkbox" checked={autoStart} onChange={(e) => setAutoStart(e.target.checked)} />
              <span>建群后立即跳过表单、自动启动首阶段推进</span>
            </label>
          ) : (
            <span />
          )}
          <div className="dsb-inc-foot-btns">
            <button type="button" className="bt-soft" onClick={onClose}>
              取消
            </button>
            {groupKind === 'research' && (
              <LabTactileButton
                variant="neutral"
                size="sm"
                disabled={preflighting || busy}
                onClick={() => void runPreflight()}
              >
                {preflighting ? '预检中…' : '预检连通性'}
              </LabTactileButton>
            )}
            <LabTactileButton
              variant="primary"
              size="sm"
              disabled={busy || preflighting || (groupKind === 'research' ? !topicGoal.trim() : selectedIds.length === 0)}
              onClick={() => void handleCreate()}
            >
              {busy
                ? '创建中…'
                : groupKind === 'research'
                  ? preflight?.ok
                    ? '锁定环境并创建课题群'
                    : '预检并创建课题群'
                  : '创建群聊'}
            </LabTactileButton>
          </div>
        </div>
      </div>
    </div>
  );
}
