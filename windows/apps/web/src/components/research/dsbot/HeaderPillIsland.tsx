import { useState } from 'react';
import type { DSBot, DSGroup, DSRosterSnapshot } from '@cbct/shared';
import { BotMark, RoomCluster } from './CharacterMark';
import { api } from '../../../api/client';
import { LabBorderBeam, LabStackedTags, LabThinkingOrb } from './leibox/LabLeiBoxKit';

export function HeaderPillIsland({
  snapshot,
  botsById,
  activeBot,
  activeGroup,
  drawerOpen,
  connectionState,
  memoryBannerBotId,
  onToggleDrawer,
  onReconnect,
  onRefresh,
}: {
  snapshot: DSRosterSnapshot;
  botsById: Record<string, DSBot>;
  activeBot: DSBot | null;
  activeGroup: DSGroup | null;
  drawerOpen: boolean;
  connectionState: string;
  memoryBannerBotId: string;
  onToggleDrawer: () => void;
  onReconnect: () => void;
  onRefresh: () => void;
}) {
  const [islandExpanded, setIslandExpanded] = useState(false);

  const activeWorks = snapshot.works.filter((w) => w.status === 'working' || w.status === 'paused');
  const openWaits = snapshot.waits.filter((wt) => wt.status === 'open');
  const goal = activeGroup?.goal;
  const hasMemoryNotice =
    Boolean(memoryBannerBotId) &&
    ((activeBot && activeBot.id === memoryBannerBotId) ||
      (activeGroup && activeGroup.members.includes(memoryBannerBotId)));

  const title = activeGroup ? activeGroup.name : activeBot?.name ?? 'Chief';
  const showPod =
    activeWorks.length > 0 ||
    openWaits.length > 0 ||
    Boolean(goal) ||
    connectionState === 'reconnecting' ||
    connectionState === 'error';

  const handleWorkAction = async (workId: string, action: 'resume' | 'cancel' | 'drop_wait', waitId = '') => {
    try {
      await api.dsbotWorkAction(workId, action, waitId);
      onRefresh();
    } catch {
      /* ignore */
    }
  };

  const handleGoalAction = async (action: 'pause' | 'resume' | 'complete' | 'cancel') => {
    if (!activeGroup) return;
    try {
      await api.dsbotGroupGoal(activeGroup.id, { action });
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
      </div>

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
                        .filter((m): m is DSBot => Boolean(m))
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

          {activeWorks.slice(0, 3).map((w) => {
            const b = botsById[w.botId];
            return (
              <LabBorderBeam
                key={w.workId}
                active={w.status !== 'paused'}
                size="sm"
                colorVariant="forest"
                borderRadius={999}
              >
                <div className="bt-island-pod-bar">
                  <LabThinkingOrb
                    state={w.status === 'paused' ? 'breathing' : 'working'}
                    size={20}
                    paused={w.status === 'paused'}
                    color={w.status === 'paused' ? '#f59e0b' : undefined}
                  />
                  <span className="bt-island-pod-label">
                    {b?.name ?? w.botId} · #{w.workRef}
                  </span>
                  <span className="bt-island-pod-meta">
                    {w.status === 'paused' ? w.pauseReason || '已暂停' : w.goal}
                  </span>
                  {w.status === 'paused' && (
                    <button
                      type="button"
                      className="bt-island-act-btn"
                      onClick={() => void handleWorkAction(w.workId, 'resume')}
                    >
                      继续
                    </button>
                  )}
                  <button
                    type="button"
                    className="bt-island-act-btn"
                    onClick={() => void handleWorkAction(w.workId, 'cancel')}
                  >
                    取消
                  </button>
                </div>
              </LabBorderBeam>
            );
          })}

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
