import { useEffect, useState } from 'react';
import {
  isDSResearchGroup,
  type ResearchBot,
  type DSChatKind,
  type DSGroup,
  type DSRosterSnapshot,
} from '@cbct/shared';
import { BotMark, RoomCluster } from './CharacterMark';
import { api } from '../../../api/client';
import { LabBorderBeam, LabStackedTags, LabThinkingOrb } from './leibox/LabLeiBoxKit';
import {
  GlassDropdownMenu,
  GlassDropdownMenuContent,
  GlassDropdownMenuItem,
  GlassDropdownMenuSeparator,
  GlassDropdownMenuTrigger,
} from './leibox/liquid-glass/glass-dropdown-menu';
import { PipelineStageBar } from './autoresearch-ui/PipelineStageBar';
import type { DrawerTabId } from './DetailsDrawer';
import type { SettingsPageId } from './ResearchBotSidebar';
import type { WorkbenchTabId } from './WorkbenchPanel';

export function HeaderPillIsland({
  snapshot,
  botsById,
  activeBot,
  activeGroup,
  drawerOpen,
  sideChatOpen,
  activeWorkflowBotId,
  connectionState,
  memoryBannerBotId,
  onToggleDrawer,
  onToggleSideChat,
  onInspectGroupBot,
  onOpenDrawerTab,
  onOpenWorkbenchTab,
  onOpenSettings,
  onSelectChat,
  onReconnect,
  onRefresh,
}: {
  snapshot: DSRosterSnapshot;
  botsById: Record<string, ResearchBot>;
  activeBot: ResearchBot | null;
  activeGroup: DSGroup | null;
  drawerOpen: boolean;
  sideChatOpen?: boolean;
  activeWorkflowBotId?: string | null;
  connectionState: string;
  memoryBannerBotId: string;
  onToggleDrawer: () => void;
  onToggleSideChat?: () => void;
  onInspectGroupBot?: (groupId: string, botId: string) => void;
  onOpenDrawerTab?: (tab: DrawerTabId) => void;
  onOpenWorkbenchTab?: (tab: WorkbenchTabId) => void;
  onOpenSettings?: (page: SettingsPageId, targetId?: string) => void;
  onSelectChat?: (kind: DSChatKind, id: string) => void;
  onReconnect: () => void;
  onRefresh: () => void;
}) {
  const [islandExpanded, setIslandExpanded] = useState(false);
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [attnOpen, setAttnOpen] = useState(false);
  const [attnItems, setAttnItems] = useState<Array<{
    id: string;
    kind: string;
    ownerOnly: boolean;
    chatKind: DSChatKind;
    chatId: string;
    partId: string;
    chatLabel: string;
    senderName: string;
    title: string;
    summary: string;
    createdAt: string;
  }>>([]);
  const [attnPending, setAttnPending] = useState(0);
  const [attnNonce, setAttnNonce] = useState(0);
  const [gitStats, setGitStats] = useState<{ additions: number; deletions: number; branch: string; hasRepo: boolean }>({
    additions: 0,
    deletions: 0,
    branch: '',
    hasRepo: false,
  });
  const [runCount, setRunCount] = useState(0);
  const [overviewNonce, setOverviewNonce] = useState(0);
  const isResearchGrp = isDSResearchGroup(activeGroup, botsById);

  const activeWorks = snapshot.works.filter((w) => w.status === 'working' || w.status === 'paused');
  const openWaits = snapshot.waits.filter((wt) => wt.status === 'open');
  const goal = activeGroup?.goal;
  const hasMemoryNotice =
    Boolean(memoryBannerBotId) &&
    ((activeBot && activeBot.id === memoryBannerBotId) ||
      (activeGroup && activeGroup.members.includes(memoryBannerBotId)));

  const backgroundTaskCount =
    (activeGroup ? snapshot.works.filter((w) => w.roomId === activeGroup.id).length : snapshot.works.length) +
    (snapshot.schedules?.length ?? 0) +
    runCount;

  useEffect(() => {
    if (!activeGroup?.id || !activeGroup.repoPath?.trim()) {
      setGitStats({ additions: 0, deletions: 0, branch: '', hasRepo: false });
      setRunCount(0);
      return;
    }
    const ac = new AbortController();
    api
      .researchbotGroupDiff(activeGroup.id, undefined, undefined, ac.signal)
      .then((res) => {
        const raw = res as unknown as {
          totalAdditions?: number;
          totalDeletions?: number;
          branch?: string;
          changes?: Array<{ additions?: number; deletions?: number }>;
        };
        const additions =
          typeof raw.totalAdditions === 'number'
            ? raw.totalAdditions
            : (raw.changes ?? []).reduce((sum, f) => sum + (f.additions ?? 0), 0);
        const deletions =
          typeof raw.totalDeletions === 'number'
            ? raw.totalDeletions
            : (raw.changes ?? []).reduce((sum, f) => sum + (f.deletions ?? 0), 0);
        setGitStats({
          additions,
          deletions,
          branch: raw.branch || '',
          hasRepo: true,
        });
      })
      .catch(() => {
        if (!ac.signal.aborted) {
          setGitStats({ additions: 0, deletions: 0, branch: '', hasRepo: Boolean(activeGroup.repoPath?.trim()) });
        }
      });
    api
      .researchbotGroupRuns(activeGroup.id, ac.signal)
      .then((res) => {
        setRunCount(res.runs?.length ?? 0);
      })
      .catch(() => {
        if (!ac.signal.aborted) setRunCount(0);
      });
    return () => ac.abort();
  }, [activeGroup?.id, activeGroup?.repoPath, snapshot.works.length, overviewNonce]);

  useEffect(() => {
    const ac = new AbortController();
    const loadAttn = () => {
      api
        .researchbotAttentionQueue(ac.signal)
        .then((res) => {
          setAttnItems(res.items ?? []);
          setAttnPending(res.pendingApprovalCount ?? 0);
        })
        .catch(() => {
          /* ignore transient poll failures */
        });
    };
    loadAttn();
    const timer = window.setInterval(loadAttn, 20000);
    return () => {
      ac.abort();
      window.clearInterval(timer);
    };
  }, [attnNonce, snapshot.waits.length, snapshot.works.length]);

  const title = activeGroup ? activeGroup.name : activeBot?.name ?? 'Chief';
  const showPod = Boolean(
    connectionState === 'reconnecting' ||
      connectionState === 'error' ||
      goal ||
      openWaits.length > 0,
  );

  const handleWorkAction = async (workId: string, action: 'resume' | 'cancel' | 'drop_wait', waitId = '') => {
    try {
      await api.researchbotWorkAction(workId, action, waitId);
      onRefresh();
    } catch {
      /* ignore */
    }
  };

  const handleGoalAction = async (action: 'pause' | 'resume' | 'complete' | 'cancel') => {
    if (!activeGroup) return;
    try {
      await api.researchbotGroupGoal(activeGroup.id, { action });
      onRefresh();
    } catch {
      /* ignore */
    }
  };

  return (
    <div className="bt-head-wrap">
      <div className="bt-head">
        <button
          type="button"
          className="bt-pill"
          data-memory={hasMemoryNotice ? 'updated' : undefined}
          aria-expanded={drawerOpen}
          onClick={onToggleDrawer}
          title={drawerOpen ? '收起详情面板' : '查看详情面板'}
        >
          {activeGroup ? (
            <RoomCluster group={activeGroup} botsById={botsById} size={24} />
          ) : activeBot ? (
            <BotMark bot={activeBot} size={24} badge={false} />
          ) : null}
          <span className="bt-pill-name">{title}</span>
          {hasMemoryNotice && (
            <span className="bt-pill-mem-badge">记忆已更新</span>
          )}
          <span className="bt-pill-go" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
              <path d="M4.5 6.5 8 10l3.5-3.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
        </button>

        {activeGroup && onInspectGroupBot ? (() => {
          const orderedIds = Array.from(
            new Set([
              ...(activeGroup.adminBotId ? [activeGroup.adminBotId] : []),
              ...(activeGroup.members ?? []),
            ]),
          );
          const members = orderedIds
            .map((id) => botsById[id])
            .filter((b): b is ResearchBot => Boolean(b && !b.hidden && b.id !== 'butler'));
          if (members.length === 0) return null;
          return (
            <div className="dsb-head-members-strip" role="group" aria-label="点击成员头像在侧边展开工作流">
              {members.map((m) => {
                const working = (snapshot.activities ?? []).some(
                  (a) => a.botId === m.id && a.roomId === activeGroup.id && a.state === 'work',
                );
                const selected = activeWorkflowBotId === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    className={`dsb-head-member-av${selected ? ' is-selected' : ''}${working ? ' is-working' : ''}`}
                    onClick={() => onInspectGroupBot(activeGroup.id, m.id)}
                    title={`在侧边查看 ${m.name} 工作流${working ? '（工作中）' : ''}`}
                    aria-label={`查看 ${m.name} 工作流`}
                    aria-pressed={selected}
                  >
                    <BotMark bot={m} size={22} badge={false} state={working ? 'work' : 'idle'} />
                    {working ? <span className="dsb-head-member-dot" aria-hidden="true" /> : null}
                  </button>
                );
              })}
            </div>
          );
        })() : null}

        <div className="dsb-head-overview-anchor">
          <GlassDropdownMenu
            open={attnOpen}
            onOpenChange={(next) => {
              setAttnOpen(next);
              if (next) setAttnNonce((n) => n + 1);
            }}
            over="edge"
            tempo="quick"
          >
            <GlassDropdownMenuTrigger asChild>
              <button
                type="button"
                className={`dsb-overview-trigger dsb-attn-trigger${attnOpen ? ' is-open' : ''}${attnPending > 0 ? ' has-pending' : ''}`}
                title="跨会话待办队列（审批 / 提问 / 等待 / 异常）"
              >
                <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                  <path d="M8 2.2a3.8 3.8 0 0 0-3.8 3.8v2.6L2.8 11h10.4l-1.4-2.4V6A3.8 3.8 0 0 0 8 2.2Z" strokeLinejoin="round" />
                  <path d="M6.4 12.2a1.7 1.7 0 0 0 3.2 0" strokeLinecap="round" />
                </svg>
                <span>待办</span>
                {attnItems.length > 0 && (
                  <span className={`dsb-attn-badge${attnPending > 0 ? ' is-urgent' : ''}`}>
                    {attnItems.length}
                  </span>
                )}
              </button>
            </GlassDropdownMenuTrigger>
            <GlassDropdownMenuContent
              align="end"
              sideOffset={8}
              className="dsb-overview-card dsb-ov-leibox-menu dsb-attn-menu"
            >
              <div className="dsb-ov-header">
                <span className="dsb-ov-title">待办队列</span>
                <button
                  type="button"
                  className="dsb-ov-more"
                  title="刷新待办队列"
                  aria-label="刷新待办"
                  onClick={(e) => {
                    e.stopPropagation();
                    setAttnNonce((n) => n + 1);
                  }}
                >
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <path d="M13 8a5 5 0 1 1-1.35-3.4" strokeLinecap="round" />
                    <path d="M13 3.2v2.4h-2.4" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
              </div>
              {attnItems.length === 0 ? (
                <div className="dsb-attn-empty">当前没有待处理的审批、提问或异常</div>
              ) : (
                <div className="dsb-attn-list">
                  {attnItems.slice(0, 12).map((item) => (
                    <GlassDropdownMenuItem
                      key={item.id}
                      className="dsb-attn-item"
                      onSelect={() => {
                        setAttnOpen(false);
                        onSelectChat?.(item.chatKind, item.chatId);
                      }}
                    >
                      <div className="dsb-attn-item-top">
                        <span className={`dsb-attn-kind is-${item.kind}`}>
                          {item.kind === 'approval' ? '审批' : item.kind === 'ask_user' ? '提问' : item.kind === 'error' ? '异常' : '等待'}
                        </span>
                        <span className="dsb-attn-chat">{item.chatLabel || item.senderName}</span>
                      </div>
                      <div className="dsb-attn-title">{item.title}</div>
                      {item.summary && <div className="dsb-attn-summary">{item.summary}</div>}
                    </GlassDropdownMenuItem>
                  ))}
                </div>
              )}
            </GlassDropdownMenuContent>
          </GlassDropdownMenu>

          <GlassDropdownMenu
            open={overviewOpen}
            onOpenChange={(next) => {
              setOverviewOpen(next);
              if (next) setOverviewNonce((n) => n + 1);
            }}
            over="edge"
            tempo="quick"
          >
            <GlassDropdownMenuTrigger asChild>
              <button
                type="button"
                className={`dsb-overview-trigger${overviewOpen ? ' is-open' : ''}`}
                title="工作区概览与 Git 变更"
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                  <circle cx="4.5" cy="3.5" r="1.5" />
                  <circle cx="4.5" cy="12.5" r="1.5" />
                  <circle cx="11.5" cy="6" r="1.5" />
                  <path d="M4.5 5v6M11.5 7.5c0 2.2-1.8 3.5-7 3.5" strokeLinecap="round" />
                </svg>
                <span>Overview</span>
                {gitStats.hasRepo && (gitStats.additions > 0 || gitStats.deletions > 0) && (
                  <span className="dsb-ov-diff-inline">
                    <span className="is-add">+{gitStats.additions}</span>
                    <span className="is-del">-{gitStats.deletions}</span>
                  </span>
                )}
              </button>
            </GlassDropdownMenuTrigger>

            <GlassDropdownMenuContent
              align="end"
              sideOffset={8}
              className="dsb-overview-card dsb-ov-leibox-menu"
            >
              <div className="dsb-ov-header">
                <span className="dsb-ov-title">Overview</span>
                <button
                  type="button"
                  className="dsb-ov-more"
                  title="刷新 Git 与任务状态"
                  aria-label="刷新概览"
                  onClick={(e) => {
                    e.stopPropagation();
                    setOverviewNonce((n) => n + 1);
                    onRefresh();
                  }}
                >
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <path d="M13 8a5 5 0 1 1-1.35-3.4" strokeLinecap="round" />
                    <path d="M13 3.2v2.4h-2.4" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
              </div>

              <GlassDropdownMenuItem
                className="dsb-ov-item"
                onSelect={() => {
                  setOverviewOpen(false);
                  onOpenWorkbenchTab?.('review');
                }}
              >
                <svg className="dsb-ov-ico" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
                  <rect x="3" y="2.2" width="10" height="11.6" rx="1.8" />
                  <path d="M6.2 6h3.6M8 4.2v3.6M6.2 10.5h3.6" strokeLinecap="round" />
                </svg>
                <span className="dsb-ov-label">Review</span>
                <span className="dsb-ov-diff">
                  <span className="is-add">+{gitStats.additions}</span>
                  <span className="is-del">-{gitStats.deletions}</span>
                </span>
              </GlassDropdownMenuItem>

              <GlassDropdownMenuItem
                className="dsb-ov-item"
                onSelect={() => {
                  setOverviewOpen(false);
                  onOpenWorkbenchTab?.('files');
                }}
              >
                <svg className="dsb-ov-ico" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
                  <path d="M4 2.2h5.2L12.5 5.5v8.3a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z" strokeLinejoin="round" />
                  <path d="M9 2.2v3.5h3.5" strokeLinejoin="round" />
                </svg>
                <span className="dsb-ov-label">Files</span>
              </GlassDropdownMenuItem>

              <GlassDropdownMenuItem
                className="dsb-ov-item"
                onSelect={() => {
                  setOverviewOpen(false);
                  onOpenWorkbenchTab?.('terminal');
                }}
              >
                <svg className="dsb-ov-ico" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
                  <rect x="2.2" y="3" width="11.6" height="10" rx="1.8" />
                  <path d="M5 6.4 7 8 5 9.6M8.2 9.8h2.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <span className="dsb-ov-label">Terminal</span>
              </GlassDropdownMenuItem>

              <GlassDropdownMenuItem
                className="dsb-ov-item"
                onSelect={() => {
                  setOverviewOpen(false);
                  onOpenWorkbenchTab?.('browser');
                }}
              >
                <svg className="dsb-ov-ico" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
                  <circle cx="8" cy="8" r="5.8" />
                  <path d="M2.4 8h11.2M8 2.2c1.8 1.6 2.5 3.6 2.5 5.8s-.7 4.2-2.5 5.8C6.2 12.2 5.5 10.2 5.5 8S6.2 3.8 8 2.2Z" />
                </svg>
                <span className="dsb-ov-label">Browser</span>
              </GlassDropdownMenuItem>

              <GlassDropdownMenuItem
                className="dsb-ov-item"
                onSelect={() => {
                  setOverviewOpen(false);
                  onOpenSettings?.('skills');
                }}
              >
                <svg className="dsb-ov-ico" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
                  <path d="M6.2 2.8a1.4 1.4 0 1 1 2.8 0v1h2.2a1 1 0 0 1 1 1V7h1a1.4 1.4 0 1 1 0 2.8h-1v2.4a1 1 0 0 1-1 1H8.8v-1a1.4 1.4 0 1 0-2.8 0v1H3.8a1 1 0 0 1-1-1V9.6h1a1.4 1.4 0 1 0 0-2.8h-1V4.8a1 1 0 0 1 1-1h2.4v-1Z" strokeLinejoin="round" />
                </svg>
                <span className="dsb-ov-label">Plugins</span>
                <svg className="dsb-ov-chev" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
                  <path d="M6 4.5 9.5 8 6 11.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </GlassDropdownMenuItem>

              <GlassDropdownMenuSeparator className="dsb-ov-divider" />

              <GlassDropdownMenuItem
                className="dsb-ov-item dsb-ov-row"
                onSelect={() => {
                  setOverviewOpen(false);
                  onOpenWorkbenchTab?.('tasks');
                }}
              >
                <span className="dsb-ov-row-label">Background Tasks</span>
                <span className="dsb-ov-badge">{backgroundTaskCount}</span>
              </GlassDropdownMenuItem>
            </GlassDropdownMenuContent>
          </GlassDropdownMenu>

          {!activeGroup && onToggleSideChat ? (
            <button
              type="button"
              className={`dsb-overview-trigger${sideChatOpen ? ' is-open' : ''}`}
              title="侧边辅助聊天 (Ctrl+E)"
              onClick={onToggleSideChat}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                <rect x="2" y="2.5" width="12" height="11" rx="2" />
                <path d="M9.5 2.5v11" />
              </svg>
              <span>侧边快问</span>
            </button>
          ) : null}
        </div>
      </div>

      {/* Locked Three-Element Group Inception Strip (Topic + Compute/GPU + Project Path) */}
      {activeGroup && (activeGroup.topicLocked || activeGroup.topicGoal || (activeGroup.computeNodeId && activeGroup.computeNodeId !== 'local') || activeGroup.remoteRepoPath) && (() => {
        const node = (snapshot.computeNodes ?? []).find((n) => n.id === (activeGroup.computeNodeId || 'local'));
        const computeLabel = node
          ? `${node.name}${activeGroup.assignedGpuIds ? ` (GPU ${activeGroup.assignedGpuIds})` : ''}`
          : activeGroup.pipelineMeta?.hardwareSummary || activeGroup.computeNodeId || '本机算力';
        const pathLabel =
          activeGroup.pathMode === 'none'
            ? '纯调研/方案（无代码仓）'
            : activeGroup.pathMode === 'remote_direct'
              ? `远端：${activeGroup.remoteRepoPath || '未填写'}`
              : activeGroup.pathMode === 'local_sync_remote'
                ? `同步：${activeGroup.repoPath || '本机'} → ${activeGroup.remoteRepoPath || '远端'}`
                : activeGroup.repoPath || '未绑定路径';
        return (
          <div className="dsb-inc-contract-strip" title={activeGroup.topicGoal || activeGroup.name}>
            <span className="dsb-inc-contract-chip is-topic">
              <span>课题已锁定</span>
              {activeGroup.topicGoal ? <em>{activeGroup.topicGoal}</em> : null}
            </span>
            <span className="dsb-inc-contract-sep">·</span>
            <span className="dsb-inc-contract-chip is-compute">算力：{computeLabel}</span>
            <span className="dsb-inc-contract-sep">·</span>
            <span className="dsb-inc-contract-chip is-path">路径：{pathLabel}</span>
          </div>
        );
      })()}

      {/* Five-Stage AutoResearch Pipeline Bar (only for Research Groups) */}
      {isResearchGrp && activeGroup && (
        <PipelineStageBar
          group={activeGroup}
          botsById={botsById}
          activeWorks={activeWorks}
          heterogeneousCheck={snapshot.heterogeneousCheck}
          onOpenDrawerTab={(tab) => onOpenDrawerTab?.(tab)}
          onOpenSettings={onOpenSettings}
          onRefresh={onRefresh}
        />
      )}

      {/* Morphing Dynamic Island Pods (Connection / Active Works / Waits / Group Goal) */}
      {showPod && (
        <div className="dsb-island-pods">
          {(connectionState === 'reconnecting' || connectionState === 'error') && (
            <div className="bt-island-pod-bar is-warn">
              <LabThinkingOrb state="connecting" size={20} color="#ef4444" />
              <span className="bt-island-pod-label">
                {connectionState === 'reconnecting' ? '正在重连实时通道…' : '实时同步已断开'}
              </span>
              <button type="button" className="bt-island-act-btn" onClick={onReconnect}>
                重试
              </button>
            </div>
          )}

          {goal && (
            <div className="bt-island-pod-wrap">
              <LabBorderBeam active={goal.status !== 'paused'} size="sm" borderRadius={999}>
                <button
                  type="button"
                  className="bt-island-pod-bar"
                  aria-expanded={islandExpanded}
                  onClick={() => setIslandExpanded((v) => !v)}
                >
                  <LabThinkingOrb
                    state={goal.status === 'paused' ? 'breathing' : 'solving'}
                    size={20}
                    paused={goal.status === 'paused'}
                    color={goal.status === 'paused' ? '#f59e0b' : undefined}
                  />
                  <span className="bt-island-pod-label">目标：{goal.title}</span>
                  <span className="bt-island-pod-count">
                    {goal.status === 'paused' ? '已暂停' : '推进中'}
                  </span>
                </button>
              </LabBorderBeam>
              {islandExpanded && (
                <div className="bt-island-panel">
                  {goal.objective && <p className="bt-island-desc">{goal.objective}</p>}
                  {activeGroup && (
                    <LabStackedTags
                      items={activeGroup.members
                        .map((id) => botsById[id])
                        .filter((m): m is ResearchBot => Boolean(m))
                        .map((m) => ({
                          id: m.id,
                          label: m.name,
                          tone: m.id === activeGroup.adminBotId ? 'accent' : 'neutral',
                        }))}
                    />
                  )}
                  <div className="bt-island-actions">
                    {goal.status === 'running' ? (
                      <button type="button" className="bt-soft bt-soft-sm" onClick={() => void handleGoalAction('pause')}>
                        暂停
                      </button>
                    ) : (
                      <button type="button" className="bt-soft bt-soft-sm" onClick={() => void handleGoalAction('resume')}>
                        恢复
                      </button>
                    )}
                    <button type="button" className="bt-send bt-soft-sm" onClick={() => void handleGoalAction('complete')}>
                      完成归档
                    </button>
                    <button type="button" className="bt-soft bt-soft-sm" onClick={() => void handleGoalAction('cancel')}>
                      取消
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {openWaits.slice(0, 2).map((wt) => (
            <div key={wt.waitId} className="bt-island-pod-bar is-warn">
              <LabThinkingOrb state="listening" size={20} color="#f59e0b" />
              <span className="bt-island-pod-label">{wt.reason}</span>
              <button
                type="button"
                className="bt-island-act-btn"
                onClick={() => void handleWorkAction(wt.workId, 'drop_wait', wt.waitId)}
              >
                跳过等待
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
