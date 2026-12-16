import { useState } from 'react';
import type {
  DSAutoPilotMode,
  ResearchBot,
  DSGroup,
  DSHeterogeneousCheck,
  DSWork,
} from '@cbct/shared';
import { api } from '../../../../api/client';
import { LabBorderBeam, LabThinkingOrb } from '../leibox/LabLeiBoxKit';

export type DrawerTargetTab = 'details' | 'ledger' | 'code' | 'manuscript';

interface StageDef {
  id: string;
  num: string;
  label: string;
  matches: string[];
  drawerTab: DrawerTargetTab;
}

const STAGES: StageDef[] = [
  { id: 'topic_scoping', num: '1', label: '确立选题', matches: ['topic_scoping'], drawerTab: 'details' },
  { id: 'literature_survey', num: '2', label: '调研文献', matches: ['literature_survey'], drawerTab: 'details' },
  { id: 'experiment', num: '3', label: '方案与实测', matches: ['experiment_plan', 'experiment_exec'], drawerTab: 'code' },
  { id: 'result_synthesis', num: '4', label: '结果汇总', matches: ['result_synthesis'], drawerTab: 'ledger' },
  { id: 'manuscript_draft', num: '5', label: '初稿编写', matches: ['manuscript_draft', 'completed'], drawerTab: 'manuscript' },
];

function resolveStageIndex(stage?: string): number {
  const s = (stage || 'topic_scoping').trim();
  if (s === 'completed') return 5;
  const idx = STAGES.findIndex((st) => st.matches.includes(s));
  return idx >= 0 ? idx : 0;
}

export function PipelineStageBar({
  group,
  botsById,
  activeWorks,
  heterogeneousCheck,
  onOpenDrawerTab,
  onOpenSettings,
  onRefresh,
}: {
  group: DSGroup;
  botsById: Record<string, ResearchBot>;
  activeWorks: DSWork[];
  heterogeneousCheck?: DSHeterogeneousCheck;
  onOpenDrawerTab: (tab: DrawerTargetTab) => void;
  onOpenSettings?: (page: 'bots' | 'models', targetId?: string) => void;
  onRefresh: () => void;
}) {
  const [switching, setSwitching] = useState(false);
  const [toast, setToast] = useState('');

  const curStage = group.pipelineStage || 'topic_scoping';
  const curIdx = resolveStageIndex(curStage);
  const completed = curStage === 'completed';
  const autoPilot: DSAutoPilotMode = group.autoPilot === 'milestone_gate' ? 'milestone_gate' : 'full_auto';
  const meta = group.pipelineMeta;
  const pendingGate = Boolean(meta?.pendingMilestone);
  const groupWork = activeWorks.find((w) => w.roomId === group.id);
  const workingBot = groupWork ? botsById[groupWork.botId] : undefined;
  const isTrackA = meta?.track === 'track_a_code' || Boolean(group.repoPath?.trim());

  const setAutoPilot = async (mode: 'full_auto' | 'milestone_gate') => {
    if (switching || mode === autoPilot) return;
    setSwitching(true);
    try {
      await api.researchbotGroupPipeline(group.id, { action: 'set_autopilot', autoPilot: mode });
      setToast(mode === 'full_auto' ? '已切换至全自动巡航（下一阶段生效）' : '已切换至里程碑伴航（关键节点将询问拍板）');
      window.setTimeout(() => setToast(''), 2600);
      onRefresh();
    } finally {
      setSwitching(false);
    }
  };

  return (
    <div className="dsb-pipeline-wrap">
      <LabBorderBeam
        active={Boolean(groupWork) && !pendingGate}
        size="sm"
        colorVariant="forest"
        borderRadius={16}
      >
        <div className="dsb-pipeline-bar">
          <ol className="dsb-pipeline-steps" aria-label="五阶段全自动科研流水线">
            {STAGES.map((st, idx) => {
              const isDone = completed || idx < curIdx;
              const isCurrent = !completed && idx === curIdx;
              const isWaiting = isCurrent && pendingGate;
              return (
                <li
                  key={st.id}
                  className={`dsb-pipe-step${isDone ? ' is-done' : ''}${isCurrent ? ' is-active' : ''}${isWaiting ? ' is-waiting' : ''}`}
                >
                  <button
                    type="button"
                    className="dsb-pipe-step-btn"
                    onClick={() => onOpenDrawerTab(st.drawerTab)}
                    title={`查看「${st.label}」对应产物`}
                  >
                    <span className="dsb-pipe-dot">
                      {isWaiting ? (
                        <LabThinkingOrb state="listening" size={20} color="#f59e0b" />
                      ) : isCurrent ? (
                        <LabThinkingOrb state={groupWork ? 'working' : 'solving'} size={20} />
                      ) : isDone ? (
                        <span className="dsb-pipe-check" aria-hidden="true">✓</span>
                      ) : (
                        <span className="dsb-pipe-num">{st.num}</span>
                      )}
                    </span>
                    <span className="dsb-pipe-lbl">{st.label}</span>
                  </button>
                  {idx < STAGES.length - 1 && (
                    <span className={`dsb-pipe-rail${isDone ? ' is-done' : ''}`} aria-hidden="true" />
                  )}
                </li>
              );
            })}
          </ol>

          <div className="dsb-autopilot-seg" role="group" aria-label="科研巡航模式">
            <button
              type="button"
              className={`dsb-autopilot-btn${autoPilot === 'full_auto' ? ' is-on' : ''}`}
              disabled={switching}
              onClick={() => void setAutoPilot('full_auto')}
              title="全自动巡航：五阶段接力自动推进至初稿，零表单打断"
            >
              ⚡ 全自动
            </button>
            <button
              type="button"
              className={`dsb-autopilot-btn${autoPilot === 'milestone_gate' ? ' is-on' : ''}`}
              disabled={switching}
              onClick={() => void setAutoPilot('milestone_gate')}
              title="里程碑伴航：在选题确立后与烧 GPU 实验前弹出确认气泡"
            >
              🧭 伴航
            </button>
          </div>
        </div>
      </LabBorderBeam>

      <div className="dsb-pipeline-sub">
        <span className={`dsb-track-pill ${isTrackA ? 'is-track-a' : 'is-track-b'}`}>
          {isTrackA ? '轨道 A · 真实代码实测' : '轨道 B · 预注册协议（严禁假数据）'}
        </span>
        {meta?.hardwareSummary && (
          <span className="dsb-hw-pill" title={`推荐算力档位：${meta.hardwareTier || 'auto'}`}>
            {meta.hardwareSummary}
          </span>
        )}
        {groupWork && (
          <span className="dsb-work-pill">
            #{groupWork.workRef} {workingBot?.name ?? groupWork.botId}
            {meta?.activeBranch ? ` · ${meta.activeBranch}` : ''}
          </span>
        )}
        {pendingGate && (
          <span className="dsb-gate-pill">
            等待确认进入下一步
          </span>
        )}
        {heterogeneousCheck?.sameFamily && (
          <button
            type="button"
            className="dsb-het-warn-pill"
            onClick={() => onOpenSettings?.('bots', 'critic')}
            title={heterogeneousCheck.warningMessage}
          >
            ⚠ Critic 与 Architect 同源模型，建议异构
          </button>
        )}
        {toast && <span className="dsb-pipe-toast">{toast}</span>}
      </div>
    </div>
  );
}
