import { useState } from 'react';
import type {
  LabBotStatus,
  LabCoordinationSnapshot,
  LabProject,
  LabStageMeta,
} from '@cbct/shared';
import { BOT_META, formatProjectStatus, stageIndexOf } from './types';

interface LabDynamicIslandProps {
  project: LabProject;
  stageMeta: LabStageMeta[];
  botStatuses: LabBotStatus[];
  coordination?: LabCoordinationSnapshot;
  pendingApprovalId?: string;
  controlling: boolean;
  onControl: (action: 'start' | 'pause' | 'resume' | 'cancel') => void;
  onDropWait: (waitId: string) => void;
  onResumeWork: (workId: string) => void;
  onJumpToApproval: (msgId: string) => void;
}

/**
 * 复刻 DS-Bot ui/island.js 的单一可变形顶部表面（DynamicIsland + IslandPod + IslandPanel）：
 * - 常态顶部胶囊展示当前阶段进度与运行脉冲
 * - 联合吊舱展示：阶段步进、活跃派活等待关系、与待人工审批提醒
 * - 点击展开同一表面为交互面板，直接操作暂停/继续/放弃等待
 */
export function LabDynamicIsland({
  project,
  stageMeta,
  botStatuses,
  coordination,
  pendingApprovalId,
  controlling,
  onControl,
  onDropWait,
  onResumeWork,
  onJumpToApproval,
}: LabDynamicIslandProps) {
  const [expanded, setExpanded] = useState(false);

  const stageIdx = stageIndexOf(project.stage);
  const currentStage = stageMeta[stageIdx] ?? stageMeta[0];
  const projStatus = formatProjectStatus(project.status);

  const activeBots = botStatuses.filter((b) => b.active);
  const openWorks = (coordination?.works ?? []).filter(
    (w) => w.status === 'running' || w.status === 'waiting' || w.status === 'paused' || w.status === 'needs_verification',
  );
  const openWaits = coordination?.waits ?? [];
  const pausedWork = openWorks.find((w) => w.status === 'paused' || w.status === 'needs_verification');

  const dotTone =
    pendingApprovalId || pausedWork
      ? 'star'
      : project.status === 'failed'
        ? 'danger'
        : project.status === 'running' || activeBots.length > 0
          ? 'green'
          : 'accent';

  return (
    <div className={`ar-island${expanded ? ' is-open' : ''}`}>
      <div className="ar-island-top">
        <button
          type="button"
          className="ar-island-pill"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <span className={`ar-island-dot tone-${dotTone}`} aria-hidden="true" />
          <span className="ar-island-title">
            {currentStage ? currentStage.shortTitle : project.stage}
          </span>
          <span className="ar-island-step-num ar-mono">
            {stageIdx + 1}/{stageMeta.length || 6}
          </span>
          <span className={`ar-pill is-${projStatus.tone}`}>{projStatus.label}</span>
          {activeBots.length > 0 ? (
            <span className="ar-island-active-summary">
              {activeBots.map((b) => BOT_META[b.role]?.shortName ?? b.role).join(' · ')}
            </span>
          ) : null}
          <span className="ar-island-chev" aria-hidden="true">{expanded ? '▴' : '▾'}</span>
        </button>

        {pendingApprovalId ? (
          <button
            type="button"
            className="ar-island-pod-btn is-star"
            onClick={() => onJumpToApproval(pendingApprovalId)}
          >
            <span className="ar-island-dot tone-star" aria-hidden="true" />
            <span>待批准实验分支</span>
          </button>
        ) : pausedWork ? (
          <button
            type="button"
            className="ar-island-pod-btn is-warn"
            onClick={() => setExpanded(true)}
          >
            <span className="ar-island-dot tone-star" aria-hidden="true" />
            <span>{pausedWork.pauseReason ? '任务已停滞暂停' : '存在待恢复工作'}</span>
          </button>
        ) : openWaits.length > 0 ? (
          <button
            type="button"
            className="ar-island-pod-btn"
            onClick={() => setExpanded(true)}
          >
            <span className="ar-island-dot tone-accent" aria-hidden="true" />
            <span>等待 {openWaits.length} 项派活回传</span>
          </button>
        ) : null}
      </div>

      {expanded ? (
        <div className="ar-island-panel">
          <div className="ar-island-steps" role="list" aria-label="流水线阶段步骤">
            {stageMeta.map((st, idx) => {
              const state = idx < stageIdx ? 'done' : idx === stageIdx ? 'active' : 'pending';
              return (
                <div key={st.id} role="listitem" className={`ar-island-step is-${state}`} title={st.description}>
                  <span className="ar-island-step-dot">{state === 'done' ? '✓' : st.step}</span>
                  <span className="ar-island-step-name">{st.shortTitle}</span>
                </div>
              );
            })}
          </div>

          {openWorks.length > 0 ? (
            <div className="ar-island-works">
              <div className="ar-island-sec-title">协调工作单元 ({openWorks.length})</div>
              {openWorks.slice(0, 6).map((w) => {
                const meta = BOT_META[w.botRole] ?? BOT_META.chief;
                const canResume = w.status === 'paused' || w.status === 'needs_verification';
                return (
                  <div key={w.workId} className="ar-island-work-row">
                    <span className="ar-mono ar-island-work-ref">#{w.workRef}</span>
                    <span className="ar-island-work-bot">{meta.shortName}</span>
                    <span className="ar-island-work-title">{w.title || w.logicalAddress}</span>
                    <span className={`ar-pill is-${canResume ? 'warn' : w.status === 'waiting' ? 'accent' : 'good'}`}>
                      {w.status}
                    </span>
                    {canResume ? (
                      <button
                        type="button"
                        className="ar-btn ar-btn-sm ar-btn-primary"
                        onClick={() => onResumeWork(w.workId)}
                      >
                        继续
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}

          {openWaits.length > 0 ? (
            <div className="ar-island-works">
              <div className="ar-island-sec-title">活跃等待栅栏 ({openWaits.length})</div>
              {openWaits.slice(0, 4).map((wt) => (
                <div key={wt.waitId} className="ar-island-work-row">
                  <span className="ar-mono ar-island-work-ref">{wt.kind}</span>
                  <span className="ar-island-work-title">等待 {wt.targetWorkId || wt.targetId}</span>
                  <button
                    type="button"
                    className="ar-btn ar-btn-sm ar-btn-ghost"
                    onClick={() => onDropWait(wt.waitId)}
                  >
                    不再等待
                  </button>
                </div>
              ))}
            </div>
          ) : null}

          <div className="ar-island-panel-foot">
            <span className="ar-island-foot-meta">
              {currentStage?.description || project.goal}
            </span>
            <div className="ar-island-foot-acts">
              {project.status === 'running' ? (
                <button
                  type="button"
                  className="ar-btn ar-btn-sm ar-btn-ghost"
                  disabled={controlling}
                  onClick={() => onControl('pause')}
                >
                  暂停
                </button>
              ) : project.status === 'idle' ||
                project.status === 'paused' ||
                project.status === 'waiting_config' ||
                project.status === 'cancelled' ||
                project.status === 'failed' ? (
                <button
                  type="button"
                  className="ar-btn ar-btn-sm ar-btn-primary"
                  disabled={controlling}
                  onClick={() =>
                    onControl(project.status === 'paused' || project.status === 'waiting_config' ? 'resume' : 'start')
                  }
                >
                  {project.status === 'paused' || project.status === 'waiting_config' ? '继续' : '启动'}
                </button>
              ) : null}
              {project.status !== 'completed' && project.status !== 'cancelled' ? (
                <button
                  type="button"
                  className="ar-btn ar-btn-sm ar-btn-ghost"
                  disabled={controlling}
                  onClick={() => onControl('cancel')}
                >
                  取消课题
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
