import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type {
  AutoResearchBackendInfo,
  AutoResearchHardwareProfile,
  BotConfigState,
  BotEnvelope,
  BotRole,
  CreateLabProjectInput,
  DocumentSummary,
  LabEvent,
  LabProject,
  LabProjectDetail,
  IntakeSubmission,
} from '@cbct/shared';
import { api, isTransportFailure } from '../../api/client';
import { MissionBriefLauncher } from './autoresearch/MissionBriefLauncher';
import { HypothesisCanvasView } from './autoresearch/HypothesisCanvasView';
import { LabLedgerTab } from './autoresearch/LabLedgerTab';
import { LabCodeTab } from './autoresearch/LabCodeTab';
import { LabBotsTab } from './autoresearch/LabBotsTab';
import { LabIntakePanel } from './autoresearch/LabIntakePanel';
import {
  BOT_META,
  BOT_ROLES_ORDER,
  LAB_STAGES,
  type DrawerTab,
  formatBranchStatus,
  formatHardwareSummary,
  formatProjectStatus,
  formatTimeShort,
  stageIndexOf,
} from './autoresearch/types';
import './auto-research.css';

interface AutoResearchWorkspaceProps {
  documents: DocumentSummary[];
  onOpenDocument?: (key: string) => void;
  onReload?: () => void;
  onOpenLatexProject?: (projectId: string) => void;
  onOpenIdeaCanvas?: (boardId?: string) => void;
}

/** 渲染含 [run:<id>] 溯源标签的文本：点击直接跳转到账本并高亮对应实测记录。 */
function renderWithRunPills(text: string, onJumpRun: (runId: string) => void) {
  const parts = text.split(/(\[run:[A-Za-z0-9_-]+\])/g);
  return parts.map((part, idx) => {
    const m = /^\[run:([A-Za-z0-9_-]+)\]$/.exec(part);
    const runId = m?.[1];
    if (!runId) return <span key={idx}>{part}</span>;
    return (
      <button
        key={`${runId}-${idx}`}
        type="button"
        className="ar-run-pill"
        onClick={() => onJumpRun(runId)}
        title={`点击查看账本中的真实实验记录 ${runId}`}
      >
        实测 {runId}
      </button>
    );
  });
}

/** 定性视觉对比图卡片：走鉴权 Blob 接口加载，卸载自动释放 ObjectURL。 */
function ArtifactComparisonStrip({ projectId, paths }: { projectId: string; paths: string[] }) {
  const [urls, setUrls] = useState<Array<{ path: string; url: string }>>([]);

  useEffect(() => {
    const imagePaths = paths.filter((p) => /\.(svg|png|jpe?g|webp)$/i.test(p)).slice(0, 4);
    if (!imagePaths.length) {
      setUrls([]);
      return;
    }
    const ac = new AbortController();
    const created: string[] = [];
    Promise.all(
      imagePaths.map(async (p) => {
        try {
          const blob = await api.labArtifactBlob(projectId, p, ac.signal);
          const url = URL.createObjectURL(blob);
          created.push(url);
          return { path: p, url };
        } catch {
          return null;
        }
      }),
    ).then((items) => {
      if (ac.signal.aborted) {
        created.forEach((u) => URL.revokeObjectURL(u));
        return;
      }
      setUrls(items.filter((x): x is { path: string; url: string } => x !== null));
    });
    return () => {
      ac.abort();
      created.forEach((u) => URL.revokeObjectURL(u));
    };
  }, [projectId, paths]);

  if (!urls.length) return null;
  return (
    <div className="ar-comparison-strip">
      {urls.map((item) => {
        const name = item.path.split('/').pop() || item.path;
        return (
          <figure key={item.path} className="ar-comparison-fig">
            <img src={item.url} alt={name} />
            <figcaption title={item.path}>{name}</figcaption>
          </figure>
        );
      })}
    </div>
  );
}

export function AutoResearchWorkspace({
  documents,
  onOpenLatexProject,
  onOpenIdeaCanvas,
}: AutoResearchWorkspaceProps) {
  const [hardware, setHardware] = useState<AutoResearchHardwareProfile | undefined>(undefined);
  const [backends, setBackends] = useState<AutoResearchBackendInfo[]>([]);
  const [botsConfig, setBotsConfig] = useState<BotConfigState | null>(null);
  const [projects, setProjects] = useState<LabProject[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [detail, setDetail] = useState<LabProjectDetail | null>(null);
  // 复刻 DS-Bot「每个暂停/失败都可见」原则：加载失败必须有横幅提示，
  // 不允许 .catch(() => {}) 静默吞掉导致界面永远停在加载态。
  const [loadError, setLoadError] = useState('');

  const [showLauncher, setShowLauncher] = useState(false);
  const [creating, setCreating] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('ledger');
  const [selectedBranchId, setSelectedBranchId] = useState<string | null>(null);
  const [selectedBotRole, setSelectedBotRole] = useState<BotRole>('chief');
  const [highlightedRunId, setHighlightedRunId] = useState<string | null>(null);
  const [exportingLatex, setExportingLatex] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(true);
  const [controlling, setControlling] = useState(false);

  // 审批卡交互状态
  const [approvalBranches, setApprovalBranches] = useState<Record<string, string[]>>({});
  const [approvalNote, setApprovalNote] = useState('');
  const [submittingApproval, setSubmittingApproval] = useState(false);
  const [intakeBusy, setIntakeBusy] = useState(false);
  const [editingBranchId, setEditingBranchId] = useState<string | null>(null);
  const [editBranchTitle, setEditBranchTitle] = useState('');
  const [editBranchMotivation, setEditBranchMotivation] = useState('');
  const [savingBranchId, setSavingBranchId] = useState<string | null>(null);

  // 底部 @Bot 输入栏
  const [composerText, setComposerText] = useState('');
  const [sendingMention, setSendingMention] = useState(false);
  const [botMentionQuery, setBotMentionQuery] = useState<string | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const feedEndRef = useRef<HTMLDivElement | null>(null);

  // Toast 轻提示
  const [toast, setToast] = useState<string | null>(null);
  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((curr) => (curr === msg ? null : curr));
    }, 3200);
  }, []);

  const refreshDetail = useCallback(async (projectId: string, signal?: AbortSignal) => {
    const res = await api.labProjectDetail(projectId, signal);
    setDetail(res);
    setProjects((prev) => {
      const exists = prev.some((p) => p.id === res.project.id);
      if (!exists) return [res.project, ...prev];
      return prev.map((p) => (p.id === res.project.id ? res.project : p));
    });
    const firstBranch = res.branches[0];
    if (firstBranch) {
      setSelectedBranchId((prev) =>
        prev && res.branches.some((b) => b.id === prev) ? prev : firstBranch.id,
      );
    }
    return res;
  }, []);

  // 初始化加载硬件、模型通道、6-Bot 配置与课题列表
  useEffect(() => {
    const ac = new AbortController();
    const describe = (err: unknown) =>
      isTransportFailure(err)
        ? '本地服务未响应：请确认 ReadX 服务已启动，然后重试。'
        : err instanceof Error
          ? err.message
          : String(err);
    void api
      .labHardware(ac.signal)
      .then((r) => setHardware(r.hardware))
      .catch((err: unknown) => setLoadError((prev) => prev || `硬件探测失败：${describe(err)}`));
    void api
      .labBackends(ac.signal)
      .then((r) => setBackends(r.backends || []))
      .catch((err: unknown) => setLoadError((prev) => prev || `模型通道探测失败：${describe(err)}`));
    void api
      .labBotsConfig(ac.signal)
      .then((r) => setBotsConfig(r))
      .catch((err: unknown) => setLoadError((prev) => prev || `6-Bot 配置加载失败：${describe(err)}`));
    void api
      .labProjects(ac.signal)
      .then((r) => {
        const list = r.projects || [];
        setProjects(list);
        setLoadError('');
        const firstProj = list[0];
        if (firstProj) {
          setActiveProjectId((prev) => prev || firstProj.id);
          setShowLauncher(false);
        } else {
          setShowLauncher(true);
        }
      })
      .catch((err: unknown) => setLoadError(describe(err)));
    return () => ac.abort();
  }, []);

  // 切换课题时加载详情并建立 SSE 订阅
  useEffect(() => {
    if (!activeProjectId) return;
    const ac = new AbortController();
    void refreshDetail(activeProjectId, ac.signal).catch((err: unknown) => {
      if (!ac.signal.aborted) {
        setLoadError(
          isTransportFailure(err)
            ? '本地服务未响应：课题详情加载失败，请确认 ReadX 服务已启动。'
            : err instanceof Error
              ? err.message
              : String(err),
        );
      }
    });

    void api
      .labSubscribe(
        activeProjectId,
        (ev: LabEvent) => {
          if (ev.type === 'message' && ev.payload) {
            const env = ev.payload as BotEnvelope;
            setDetail((prev) => {
              if (!prev || prev.project.id !== activeProjectId) return prev;
              if (prev.messages.some((m) => m.id === env.id)) return prev;
              return { ...prev, messages: [...prev.messages, env] };
            });
          }
          if (
            ev.type === 'project_status' ||
            ev.type === 'branch_update' ||
            ev.type === 'run_recorded' ||
            ev.type === 'bot_status'
          ) {
            void refreshDetail(activeProjectId).catch(() => {});
          }
        },
        ac.signal,
      )
      .catch((err: unknown) => {
        if (!ac.signal.aborted) {
          setLoadError(
            isTransportFailure(err)
              ? '实时事件流（SSE）连接失败：进度将不会实时刷新，请确认服务已启动。'
              : err instanceof Error
                ? err.message
                : String(err),
          );
        }
      });

    return () => ac.abort();
  }, [activeProjectId, refreshDetail]);

  // 消息更新时自动滚动到底部
  useEffect(() => {
    feedEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [detail?.messages?.length]);

  const handleCreateProject = async (input: CreateLabProjectInput) => {
    setCreating(true);
    try {
      const res = await api.labCreateProject(input);
      setProjects((prev) => [res.project, ...prev]);
      setActiveProjectId(res.project.id);
      setShowLauncher(false);
      await refreshDetail(res.project.id);
      showToast('课题已立项，6 位科研助手开始协作');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '创建课题失败');
    } finally {
      setCreating(false);
    }
  };

  const handleDeleteProject = async () => {
    if (!detail) return;
    const targetId = detail.project.id;
    try {
      await api.labDeleteProject(targetId);
      const remaining = projects.filter((p) => p.id !== targetId);
      setProjects(remaining);
      const nextProj = remaining[0];
      if (nextProj) {
        setActiveProjectId(nextProj.id);
      } else {
        setActiveProjectId(null);
        setDetail(null);
        setShowLauncher(true);
      }
      showToast('课题已删除');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除课题失败');
    }
  };

  const openDrawer = useCallback((tab: DrawerTab) => {
    setDrawerTab(tab);
    setDrawerOpen(true);
  }, []);

  const handleControl = async (action: 'start' | 'pause' | 'resume' | 'cancel') => {
    if (!detail) return;
    setControlling(true);
    try {
      const updated = await api.labControl(detail.project.id, action);
      setDetail(updated);
      setProjects((prev) => prev.map((p) => (p.id === updated.project.id ? updated.project : p)));
      const label =
        action === 'start'
          ? '课题已启动'
          : action === 'pause'
            ? '课题已暂停'
            : action === 'resume'
              ? '课题已继续推进'
              : '课题已取消';
      showToast(label);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '控制课题失败');
    } finally {
      setControlling(false);
    }
  };

  const handleJumpRun = (runId: string) => {
    openDrawer('ledger');
    setHighlightedRunId(runId);
  };

  const handleExportLatex = async () => {
    if (!detail) return;
    setExportingLatex(true);
    try {
      const res = await api.labExportLatex(detail.project.id);
      await refreshDetail(detail.project.id);
      showToast('已将 SQLite 实测对比表导出到 LaTeX Studio');
      if (res.latexProjectId && onOpenLatexProject) {
        onOpenLatexProject(res.latexProjectId);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导出 LaTeX 表格失败');
    } finally {
      setExportingLatex(false);
    }
  };

  const handleBranchAction = async (
    branchId: string,
    action: 'prune' | 'stop' | 'resume',
  ) => {
    if (!detail) return;
    try {
      await api.labBranchAction(detail.project.id, branchId, action);
      await refreshDetail(detail.project.id);
      showToast('已更新分支状态');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '操作分支失败');
    }
  };

  const handleSubmitIntake = async (input: IntakeSubmission) => {
    if (!detail) return;
    setIntakeBusy(true);
    try {
      const updated = await api.labSubmitIntake(detail.project.id, input);
      setDetail(updated);
      setProjects((prev) => prev.map((p) => (p.id === updated.project.id ? updated.project : p)));
      showToast(updated.project.intake.status === 'brief_ready' ? '《立项确认简报》已生成，请核对后确认' : '立项访谈已保存');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存立项访谈失败');
    } finally {
      setIntakeBusy(false);
    }
  };

  const handleConfirmIntake = async () => {
    if (!detail) return;
    setIntakeBusy(true);
    try {
      const updated = await api.labConfirmIntake(detail.project.id);
      setDetail(updated);
      setProjects((prev) => prev.map((p) => (p.id === updated.project.id ? updated.project : p)));
      showToast('已确认立项，Chief 开始派单调研');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '确认立项失败');
    } finally {
      setIntakeBusy(false);
    }
  };

  const handleSaveBranchEdit = async (branchId: string) => {
    if (!detail) return;
    setSavingBranchId(branchId);
    try {
      await api.labUpdateBranch(detail.project.id, branchId, {
        title: editBranchTitle.trim(),
        motivation: editBranchMotivation.trim(),
      });
      await refreshDetail(detail.project.id);
      setEditingBranchId(null);
      showToast('分支说明已保存');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存分支说明失败');
    } finally {
      setSavingBranchId(null);
    }
  };

  const handleDeleteBranch = async (branchId: string, name: string) => {
    if (!detail) return;
    if (!window.confirm(`确定从当前方案中删除分支 ${name}？`)) return;
    setSavingBranchId(branchId);
    try {
      await api.labDeleteBranch(detail.project.id, branchId);
      setApprovalBranches((prev) => {
        const next: Record<string, string[]> = {};
        for (const [k, ids] of Object.entries(prev)) next[k] = ids.filter((id) => id !== branchId);
        return next;
      });
      await refreshDetail(detail.project.id);
      showToast(`已删除分支 ${name}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除分支失败');
    } finally {
      setSavingBranchId(null);
    }
  };

  const handleResolveApproval = async (
    envelope: BotEnvelope,
    decision: 'approve' | 'reject',
  ) => {
    if (!detail) return;
    const chosen = approvalBranches[envelope.id] ?? [];
    if (decision === 'approve' && chosen.length === 0) {
      showToast('请先勾选至少一个要批准推进的实验分支');
      return;
    }
    setSubmittingApproval(true);
    try {
      const updated = await api.labApprove(detail.project.id, envelope.id, {
        decision,
        approvedBranchIds: decision === 'approve' ? chosen : undefined,
        note: approvalNote.trim() || undefined,
      });
      setDetail(updated);
      setApprovalNote('');
      showToast(decision === 'approve' ? '已确认放行，课题组继续推进' : '已驳回，已通知助手重新调整');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '提交审批失败');
    } finally {
      setSubmittingApproval(false);
    }
  };

  const botMentionCandidates = useMemo(() => {
    if (botMentionQuery === null) return [];
    const q = botMentionQuery.trim().toLowerCase();
    return BOT_ROLES_ORDER.map((r) => BOT_META[r]).filter((m) => {
      if (!q) return true;
      return (
        m.shortName.toLowerCase().includes(q) ||
        m.displayName.toLowerCase().includes(q) ||
        m.role.includes(q)
      );
    });
  }, [botMentionQuery]);

  const handleComposerChange = (next: string) => {
    setComposerText(next);
    const el = composerRef.current;
    const cursor = el ? el.selectionStart : next.length;
    const before = next.slice(0, cursor);
    const match = /@([^\s@]{0,20})$/.exec(before);
    setBotMentionQuery(match ? (match[1] ?? '') : null);
  };

  const insertBotHandle = (role: BotRole) => {
    const handle = BOT_META[role].handle;
    setComposerText((prev) => {
      if (/@([^\s@]{0,20})$/.test(prev)) {
        return prev.replace(/@([^\s@]{0,20})$/, `${handle} `);
      }
      return `${prev ? `${prev} ` : ''}${handle} `;
    });
    setBotMentionQuery(null);
    composerRef.current?.focus();
  };

  const handleSendMention = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!detail || !composerText.trim() || sendingMention) return;
    setSendingMention(true);
    try {
      await api.labMention(detail.project.id, composerText.trim());
      setComposerText('');
      setBotMentionQuery(null);
      await refreshDetail(detail.project.id);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '发送指令失败');
    } finally {
      setSendingMention(false);
    }
  };

  const hw = formatHardwareSummary(detail?.project.hardware || hardware);
  const currentStageIdx = stageIndexOf(detail?.project.stage);
  const projStatus = formatProjectStatus(detail?.project.status);

  if (showLauncher || (!detail && projects.length === 0)) {
    return (
      <div className="ar-workspace">
        <MissionBriefLauncher
          documents={documents}
          hardware={hardware}
          botsConfig={botsConfig}
          submitting={creating}
          onCreate={handleCreateProject}
          onCancel={projects.length > 0 ? () => setShowLauncher(false) : undefined}
        />
        {toast && <div className="ar-toast">{toast}</div>}
      </div>
    );
  }

  return (
    <div className={`ar-workspace${drawerOpen ? '' : ' is-drawer-hidden'}`}>
      {loadError ? (
        <div role="alert" className="rx-stale">
          <span className="min-w-0 flex-1 truncate" title={loadError}>
            {loadError}
          </span>
          <button
            type="button"
            className="cursor-pointer border-none bg-transparent text-inherit"
            onClick={() => setLoadError('')}
            aria-label="关闭提示"
          >
            ×
          </button>
        </div>
      ) : null}
      {/* 顶栏：右侧预留 ModePendant 挂件安全区 */}
      <header className="ar-topbar">
        <div className="ar-topbar-left">
          <select
            className="ar-select ar-project-select"
            value={activeProjectId || ''}
            onChange={(e) => setActiveProjectId(e.target.value)}
            aria-label="切换科研课题"
          >
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="ar-btn ar-btn-primary ar-btn-sm"
            onClick={() => setShowLauncher(true)}
          >
            + 新建课题
          </button>
          {detail && (
            <button
              type="button"
              className="ar-btn ar-btn-ghost ar-btn-sm"
              onClick={() => void handleDeleteProject()}
              title="删除当前课题记录"
            >
              删除
            </button>
          )}
        </div>

        {/* 5 阶段受控进度条 */}
        <nav className="ar-stepper" aria-label="课题推进阶段">
          {(detail?.stageMeta?.length ? detail.stageMeta : LAB_STAGES).map((st, idx) => {
            const state =
              idx < currentStageIdx ? 'is-done' : idx === currentStageIdx ? 'is-active' : 'is-pending';
            return (
              <div key={st.id} className={`ar-step ${state}`} title={st.description}>
                <span className="ar-step-dot">{idx < currentStageIdx ? '✓' : st.step}</span>
                <span className="ar-step-label">{st.shortTitle}</span>
              </div>
            );
          })}
        </nav>

        <div className="ar-topbar-right">
          {detail && (
            <>
              {detail.project.status === 'running' ? (
                <button
                  type="button"
                  className="ar-btn ar-btn-ghost ar-btn-sm"
                  disabled={controlling}
                  onClick={() => void handleControl('pause')}
                  title="暂停当前流水线（保留阶段进度，可稍后继续）"
                >
                  暂停
                </button>
              ) : detail.project.status === 'idle' ||
                detail.project.status === 'paused' ||
                detail.project.status === 'waiting_config' ||
                detail.project.status === 'cancelled' ||
                detail.project.status === 'failed' ? (
                <button
                  type="button"
                  className="ar-btn ar-btn-primary ar-btn-sm"
                  disabled={controlling}
                  onClick={() =>
                    void handleControl(
                      detail.project.status === 'paused' || detail.project.status === 'waiting_config' ? 'resume' : 'start',
                    )
                  }
                >
                  {detail.project.status === 'paused' || detail.project.status === 'waiting_config' ? '继续' : '启动'}
                </button>
              ) : null}
              {detail.project.status !== 'completed' && detail.project.status !== 'cancelled' && (
                <button
                  type="button"
                  className="ar-btn ar-btn-ghost ar-btn-sm"
                  disabled={controlling}
                  onClick={() => void handleControl('cancel')}
                  title="取消当前课题运行"
                >
                  取消
                </button>
              )}
              <button
                type="button"
                className="ar-btn ar-btn-ghost ar-btn-sm"
                onClick={() => setDrawerOpen((v) => !v)}
                title={drawerOpen ? '隐藏右侧证据抽屉，释放主频道宽度' : '展开右侧证据抽屉'}
              >
                {drawerOpen ? '收起面板' : '展开面板'}
              </button>
            </>
          )}
          {detail && (
            <span className={`ar-pill is-${projStatus.tone}`}>{projStatus.label}</span>
          )}
          <span className="ar-hw-chip" title={hw.tooltip}>
            {hw.label}
          </span>
        </div>
      </header>

      {/* 三栏主工作区 */}
      {detail ? (
        <div className="ar-shell">
          {/* 左栏：虚拟课题组 + 分支列表 */}
          <aside className="ar-left-rail">
            <section className="ar-rail-section">
              <div className="ar-rail-title">
                <span>虚拟课题组（6 位助手）</span>
                {botsConfig && !botsConfig.crossFamilyOk && (
                  <button
                    type="button"
                    className="ar-pill is-warn"
                    onClick={() => {
                      setSelectedBotRole('critic');
                      openDrawer('bots');
                    }}
                    title={botsConfig.crossFamilyWarning}
                  >
                    需跨家族
                  </button>
                )}
              </div>
              <div className="ar-bot-list">
                {BOT_ROLES_ORDER.map((role) => {
                  const meta = BOT_META[role];
                  const status = detail.botStatuses?.find((s) => s.role === role);
                  return (
                    <button
                      key={role}
                      type="button"
                      className={`ar-bot-item ${status?.active ? 'is-active' : ''}`}
                      onClick={() => {
                        setSelectedBotRole(role);
                        openDrawer('bots');
                      }}
                      title={`${meta.displayName}\n${meta.permissionSummary}`}
                    >
                      <span className="ar-bot-avatar" style={{ '--bot-accent': meta.accentVar } as CSSProperties}>
                        {meta.avatarText}
                        {status?.active && <span className="ar-live-dot" />}
                      </span>
                      <div className="ar-bot-info">
                        <div className="ar-bot-name-row">
                          <span className="ar-bot-name">{meta.displayName}</span>
                        </div>
                        <div className="ar-bot-activity">
                          {status?.activity || (meta.zeroToken ? '零模型消耗待命' : '待命')}
                        </div>
                        {role === 'runner' && typeof status?.gpuUtilPct === 'number' && status.gpuUtilPct > 0 && (
                          <div className="ar-gpu-bar">
                            <span style={{ width: `${Math.min(100, status.gpuUtilPct)}%` }} />
                          </div>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>

            <section className="ar-rail-section ar-rail-branches">
              <div className="ar-rail-title">
                <span>实验分支（{detail.branches.length}）</span>
              </div>
              {detail.branches.length === 0 ? (
                <div className="ar-muted ar-pad-sm">等待方案架构提出分支…</div>
              ) : (
                <div className="ar-branch-list">
                  {detail.branches.map((branch) => {
                    const st = formatBranchStatus(branch.status);
                    const isSelected = selectedBranchId === branch.id;
                    return (
                      <div
                        key={branch.id}
                        className={`ar-branch-item ${isSelected ? 'is-selected' : ''}`}
                        onClick={() => {
                          setSelectedBranchId(branch.id);
                          openDrawer('code');
                        }}
                      >
                        <div className="ar-branch-top">
                          <span className="ar-branch-name ar-mono">{branch.name}</span>
                          <span className={`ar-pill is-${st.tone}`}>{st.label}</span>
                        </div>
                        <div className="ar-branch-title">{branch.title || branch.proposal?.title}</div>
                        <div className="ar-branch-actions" onClick={(e) => e.stopPropagation()}>
                          {branch.status !== 'pruned' && branch.status !== 'winner' && (
                            <button
                              type="button"
                              className="ar-link-btn"
                              onClick={() => void handleBranchAction(branch.id, 'prune')}
                            >
                              剪枝
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </aside>

          {/* 中栏：# 课题主控台（群聊协作流 + 审批卡 + 底部 @Bot 输入框） */}
          <main className="ar-center-channel">
            <div className="ar-channel-header">
              <div>
                <strong># 课题主控台 · {detail.project.title}</strong>
                <p className="ar-channel-goal">{detail.project.goal}</p>
              </div>
            </div>

            {(detail.project.stage === 'intake' || detail.project.status === 'waiting_config') && (
              <LabIntakePanel
                project={detail.project}
                busy={intakeBusy}
                onSubmit={handleSubmitIntake}
                onConfirm={handleConfirmIntake}
              />
            )}

            <div className="ar-message-feed">
              {detail.messages.map((msg) => {
                const sender = BOT_META[msg.sender] || BOT_META.chief;
                const isApproval =
                  msg.kind === 'approval' &&
                  msg.approvalStatus === 'pending';
                const isCollapsible =
                  msg.kind === 'critique' || msg.kind === 'sanity' || msg.kind === 'metric';
                const payloadText =
                  msg.payload && Object.keys(msg.payload).length > 0
                    ? JSON.stringify(msg.payload, null, 2)
                    : '';

                return (
                  <article
                    key={msg.id}
                    className={`ar-msg-card kind-${msg.kind} ${msg.sender === 'human' ? 'is-human' : ''}`}
                  >
                    <div className="ar-msg-head">
                      <span
                        className="ar-bot-avatar ar-bot-avatar-sm"
                        style={{ '--bot-accent': sender.accentVar } as CSSProperties}
                      >
                        {sender.avatarText}
                      </span>
                      <strong>{sender.displayName}</strong>
                      {msg.recipient && msg.recipient !== 'all' && (
                        <span className="ar-msg-to">
                          → {BOT_META[msg.recipient as BotRole]?.shortName || msg.recipient}
                        </span>
                      )}
                      {msg.runId && (
                        <button
                          type="button"
                          className="ar-run-pill"
                          onClick={() => handleJumpRun(msg.runId!)}
                        >
                          实测 {msg.runId}
                        </button>
                      )}
                      <span className="ar-msg-time">{formatTimeShort(msg.createdAt)}</span>
                    </div>

                    <div className="ar-msg-body">
                      {renderWithRunPills(msg.summary, handleJumpRun)}
                    </div>

                    {msg.artifactPaths && msg.artifactPaths.length > 0 && (
                      <ArtifactComparisonStrip projectId={detail.project.id} paths={msg.artifactPaths} />
                    )}

                    {/* 战报快捷操作 */}
                    {msg.kind === 'report' && (
                      <div className="ar-msg-actions">
                        <button
                          type="button"
                          className="ar-btn ar-btn-primary ar-btn-sm"
                          disabled={exportingLatex}
                          onClick={() => void handleExportLatex()}
                        >
                          {exportingLatex ? '导出中…' : '导出 LaTeX 表格到 Studio'}
                        </button>
                        <button
                          type="button"
                          className="ar-btn ar-btn-ghost ar-btn-sm"
                          onClick={() => openDrawer('ledger')}
                        >
                          核对完整实验账本
                        </button>
                      </div>
                    )}

                    {/* 交互式立项审批卡 */}
                    {isApproval && (
                      <div className="ar-approval-card">
                        <div className="ar-approval-head">
                          <strong>需要你的确认：批准进入下一阶段</strong>
                          <span className="ar-pill is-warn">待决策</span>
                        </div>

                        {(() => {
                          const candidates = detail.branches.filter(
                            (b) => b.name !== 'main' && b.status !== 'pruned' && b.status !== 'vetoed',
                          );
                          const currentSet = approvalBranches[msg.id] ?? [];
                          if (candidates.length === 0) {
                            return <div className="ar-muted">当前没有可审批的实验分支。</div>;
                          }
                          return (
                            <div className="ar-approval-branches">
                              <div className="ar-approval-label">
                                {candidates.length} 个候选分支 · 默认不勾选；请逐项审阅并勾选要推进的分支（可先编辑说明或删除分支）：
                              </div>
                              {candidates.map((b) => {
                                const checked = currentSet.includes(b.id);
                                const editing = editingBranchId === b.id;
                                const busyBranch = savingBranchId === b.id;
                                const prop = b.proposal;
                                return (
                                  <div key={b.id} className={`ar-approval-branch-card ${checked ? 'is-checked' : ''}`}>
                                    <div className="ar-approval-branch-top">
                                      <label className="ar-approval-branch-check">
                                        <input
                                          type="checkbox"
                                          checked={checked}
                                          onChange={(e) => {
                                            const next = e.target.checked
                                              ? [...currentSet, b.id]
                                              : currentSet.filter((id) => id !== b.id);
                                            setApprovalBranches((prev) => ({ ...prev, [msg.id]: next }));
                                          }}
                                        />
                                        <span className="ar-mono ar-approval-branch-name">{b.name}</span>
                                      </label>
                                      <div className="ar-approval-branch-actions">
                                        {!editing ? (
                                          <>
                                            <button
                                              type="button"
                                              className="ar-link-btn"
                                              disabled={busyBranch}
                                              onClick={() => {
                                                setEditingBranchId(b.id);
                                                setEditBranchTitle(b.title || prop?.title || '');
                                                setEditBranchMotivation(prop?.motivation || '');
                                              }}
                                            >
                                              编辑说明
                                            </button>
                                            <button
                                              type="button"
                                              className="ar-link-btn ar-link-btn--danger"
                                              disabled={busyBranch}
                                              onClick={() => void handleDeleteBranch(b.id, b.name)}
                                            >
                                              删除分支
                                            </button>
                                          </>
                                        ) : (
                                          <>
                                            <button
                                              type="button"
                                              className="ar-link-btn"
                                              disabled={busyBranch}
                                              onClick={() => void handleSaveBranchEdit(b.id)}
                                            >
                                              {busyBranch ? '保存中…' : '保存说明'}
                                            </button>
                                            <button
                                              type="button"
                                              className="ar-link-btn"
                                              disabled={busyBranch}
                                              onClick={() => setEditingBranchId(null)}
                                            >
                                              取消
                                            </button>
                                          </>
                                        )}
                                      </div>
                                    </div>
                                    {editing ? (
                                      <div className="ar-approval-branch-edit">
                                        <input
                                          className="ar-input"
                                          value={editBranchTitle}
                                          onChange={(e) => setEditBranchTitle(e.target.value)}
                                          placeholder="分支标题"
                                        />
                                        <textarea
                                          className="ar-textarea"
                                          rows={3}
                                          value={editBranchMotivation}
                                          onChange={(e) => setEditBranchMotivation(e.target.value)}
                                          placeholder="提案动机与说明（Motivation）"
                                        />
                                      </div>
                                    ) : (
                                      <>
                                        <div className="ar-approval-branch-title">
                                          <strong>{b.title || prop?.title}</strong>
                                        </div>
                                        <dl className="ar-approval-meta">
                                          <div>
                                            <dt>提案动机</dt>
                                            <dd>{prop?.motivation || '模型未填写提案动机'}</dd>
                                          </div>
                                          <div>
                                            <dt>技术机理</dt>
                                            <dd>{prop?.mechanism || '未提供'}</dd>
                                          </div>
                                          <div>
                                            <dt>拟修改文件</dt>
                                            <dd>
                                              {prop?.targetModules?.length ? (
                                                <span className="ar-approval-files">
                                                  {prop.targetModules.map((f) => (
                                                    <code key={f} className="ar-file-chip is-mutable ar-mono">{f}</code>
                                                  ))}
                                                </span>
                                              ) : (
                                                '未提供'
                                              )}
                                            </dd>
                                          </div>
                                          <div>
                                            <dt>Critic 真实风险/反对意见</dt>
                                            <dd className={b.criticNotes ? '' : 'ar-muted'}>
                                              {b.criticNotes || '尚无 Critic 评审意见'}
                                            </dd>
                                          </div>
                                          <div>
                                            <dt>预期开销与收益</dt>
                                            <dd>
                                              预计耗时约 {Number.isFinite(prop?.estimatedGpuMin) ? prop.estimatedGpuMin : '?'} 分钟
                                              {prop?.expectedGain ? ` · ${prop.expectedGain}` : ''}
                                              {prop?.sideEffects ? ` · 风险：${prop.sideEffects}` : ''}
                                            </dd>
                                          </div>
                                        </dl>
                                      </>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          );
                        })()}

                        <input
                          className="ar-input"
                          placeholder="补充要求或审批备注（可选）"
                          value={approvalNote}
                          onChange={(e) => setApprovalNote(e.target.value)}
                        />

                        <div className="ar-approval-actions">
                          <button
                            type="button"
                            className="ar-btn ar-btn-primary ar-btn-sm"
                            disabled={submittingApproval || (approvalBranches[msg.id] ?? []).length === 0}
                            onClick={() => void handleResolveApproval(msg, 'approve')}
                          >
                            批准所选分支并继续
                          </button>
                          <button
                            type="button"
                            className="ar-btn ar-btn-ghost ar-btn-sm"
                            disabled={submittingApproval}
                            onClick={() => void handleResolveApproval(msg, 'reject')}
                          >
                            驳回重议
                          </button>
                        </div>
                      </div>
                    )}

                    {/* 折叠子线程详情（保持主通道清爽） */}
                    {isCollapsible && payloadText && (
                      <details className="ar-msg-details">
                        <summary>展开结构化证据详情</summary>
                        <pre className="ar-code-pre ar-mono">{payloadText}</pre>
                      </details>
                    )}
                  </article>
                );
              })}
              <div ref={feedEndRef} />
            </div>

            {/* 底部 @Bot 指挥输入区 */}
            <form className="ar-composer" onSubmit={handleSendMention}>
              <div className="ar-quick-mentions">
                {BOT_ROLES_ORDER.map((role) => (
                  <button
                    key={role}
                    type="button"
                    className="ar-quick-mention-btn"
                    onClick={() => insertBotHandle(role)}
                  >
                    {BOT_META[role].handle}
                  </button>
                ))}
              </div>
              <div className="ar-composer-input-wrap">
                {botMentionQuery !== null && botMentionCandidates.length > 0 && (
                  <div className="ar-mention-popover is-up" role="listbox" aria-label="选择要呼叫的助手">
                    {botMentionCandidates.map((m) => (
                      <button
                        key={m.role}
                        type="button"
                        className="ar-mention-item"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          insertBotHandle(m.role);
                        }}
                      >
                        <span className="ar-mention-title">{m.displayName}</span>
                        <span className="ar-mention-meta">{m.tagline}</span>
                      </button>
                    ))}
                  </div>
                )}
                <textarea
                  ref={composerRef}
                  className="ar-composer-textarea"
                  rows={2}
                  value={composerText}
                  onChange={(e) => handleComposerChange(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleSendMention();
                    }
                  }}
                  placeholder={
                    detail.project.stage === 'intake'
                      ? '直接回复立项访谈信息（如「仓库: /path」「训练命令: ...」），或填写上方表单；Enter 发送'
                      : '输入 @总管 / @侦察 / @架构 / @工程 / @算力 / @审稿 下达指示（Enter 发送，Shift+Enter 换行）'
                  }
                />
                <button
                  type="submit"
                  className="ar-btn ar-btn-primary ar-composer-send"
                  disabled={!composerText.trim() || sendingMention}
                  aria-label={sendingMention ? '发送中' : '发送'}
                >
                  {sendingMention ? '…' : '↑'}
                </button>
              </div>
            </form>
          </main>

          {/* 右栏：证据与资产抽屉 */}
          <aside className="ar-right-drawer">
            <div className="ar-drawer-tabs" role="tablist" aria-label="证据与资产抽屉">
              <button
                type="button"
                role="tab"
                aria-selected={drawerTab === 'ledger'}
                className={`ar-drawer-tab ${drawerTab === 'ledger' ? 'is-active' : ''}`}
                onClick={() => setDrawerTab('ledger')}
              >
                实验账本 ({detail.runs.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={drawerTab === 'canvas'}
                className={`ar-drawer-tab ${drawerTab === 'canvas' ? 'is-active' : ''}`}
                onClick={() => setDrawerTab('canvas')}
              >
                分支画布
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={drawerTab === 'code'}
                className={`ar-drawer-tab ${drawerTab === 'code' ? 'is-active' : ''}`}
                onClick={() => setDrawerTab('code')}
              >
                代码与冻结区
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={drawerTab === 'bots'}
                className={`ar-drawer-tab ${drawerTab === 'bots' ? 'is-active' : ''}`}
                onClick={() => setDrawerTab('bots')}
              >
                记忆与模型
              </button>
              <button
                type="button"
                className="ar-drawer-close"
                onClick={() => setDrawerOpen(false)}
                title="收起右侧抽屉，释放主频道宽度"
                aria-label="收起右侧抽屉"
              >
                ×
              </button>
            </div>

            <div className="ar-drawer-body">
              {drawerTab === 'ledger' && (
                <LabLedgerTab
                  project={detail.project}
                  branches={detail.branches}
                  runs={detail.runs}
                  latexTable={detail.latexTable}
                  highlightedRunId={highlightedRunId}
                  exportingLatex={exportingLatex}
                  onSelectRun={setHighlightedRunId}
                  onExportLatex={handleExportLatex}
                  onOpenLatexProject={onOpenLatexProject}
                />
              )}
              {drawerTab === 'canvas' && (
                <HypothesisCanvasView
                  project={detail.project}
                  branches={detail.branches}
                  runs={detail.runs}
                  selectedBranchId={selectedBranchId}
                  onSelectBranch={(bid) => {
                    setSelectedBranchId(bid);
                    openDrawer('code');
                  }}
                  onOpenIdeaCanvas={onOpenIdeaCanvas}
                />
              )}
              {drawerTab === 'code' && (
                <LabCodeTab
                  project={detail.project}
                  branches={detail.branches}
                  selectedBranchId={selectedBranchId}
                  onSelectBranch={setSelectedBranchId}
                />
              )}
              {drawerTab === 'bots' && (
                <LabBotsTab
                  selectedRole={selectedBotRole}
                  onSelectRole={setSelectedBotRole}
                  botsConfig={botsConfig}
                  backends={backends}
                  onConfigUpdated={setBotsConfig}
                  projectId={detail.project.id}
                />
              )}
            </div>
          </aside>
        </div>
      ) : (
        <div className="ar-empty-box">正在加载科研课题…</div>
      )}

      {toast && <div className="ar-toast">{toast}</div>}
    </div>
  );
}
