import { useState } from 'react';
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
import { PipelineStageBar } from './autoresearch-ui/PipelineStageBar';
import { DispatchCommandIsland } from './autoresearch-ui/WorkDispatchHub';
import type { DrawerTabId } from './DetailsDrawer';

export function HeaderPillIsland({
  snapshot,
  botsById,
  activeBot,
  activeGroup,
  drawerOpen,
  connectionState,
  memoryBannerBotId,
  onToggleDrawer,
  onOpenDrawerTab,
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
  connectionState: string;
  memoryBannerBotId: string;
  onToggleDrawer: () => void;
  onOpenDrawerTab?: (tab: DrawerTabId) => void;
  onOpenSettings?: (page: 'bots' | 'models', targetId?: string) => void;
  onSelectChat?: (kind: DSChatKind, id: string) => void;
  onReconnect: () => void;
  onRefresh: () => void;
}) {
  const [islandExpanded, setIslandExpanded] = useState(false);
  const isResearchGrp = isDSResearchGroup(activeGroup, botsById);

  const activeWorks = snapshot.works.filter((w) => w.status === 'working' || w.status === 'paused');
  const openWaits = snapshot.waits.filter((wt) => wt.status === 'open');
  const goal = activeGroup?.goal;
  const hasMemoryNotice =
    Boolean(memoryBannerBotId) &&
    ((activeBot && activeBot.id === memoryBannerBotId) ||
      (activeGroup && activeGroup.members.includes(memoryBannerBotId)));

  const title = activeGroup ? activeGroup.name : activeBot?.name ?? 'Chief';
  const showPod = true;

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

        {onOpenDrawerTab && (
          <button
            type="button"
            className={`dsb-head-dispatch-pill ${activeWorks.length > 0 ? 'is-live' : ''}`}
            onClick={() => onOpenDrawerTab('dispatch')}
            title="打开 LeiBox 派单控制台与独立工单流"
          >
            {activeWorks.length > 0 ? (
              <LabThinkingOrb state="working" size={20} />
            ) : (
              <span className="dsb-head-dispatch-dot" aria-hidden="true" />
            )}
            <span>派单</span>
            <span className="dsb-head-dispatch-cnt">
              {activeWorks.length > 0 ? `${activeWorks.length} 运行中` : `${snapshot.works.length}`}
            </span>
          </button>
        )}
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
              <LabBorderBeam active={goal.status !== 'paused'} size="sm" colorVariant="forest" borderRadius={999}>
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

          <DispatchCommandIsland
            snapshot={snapshot}
            botsById={botsById}
            activeBot={activeBot}
            activeGroup={activeGroup}
            onSelectChat={onSelectChat}
            onRefresh={onRefresh}
          />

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
