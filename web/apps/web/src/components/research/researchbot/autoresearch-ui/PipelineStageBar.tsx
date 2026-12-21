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
import { Icon } from '../../../ui/Icon';

export type DrawerTargetTab = 'details' | 'workspace' | 'code' | 'manuscript';

interface StageDef {
  id: string;
  num: string;
  label: string;
  matches: string[];
  drawerTab: DrawerTargetTab;
}

const ALL_STAGES: StageDef[] = [
  { id: 'topic_scoping', num: '1', label: '确立选题', matches: ['topic_scoping'], drawerTab: 'details' },
  { id: 'literature_survey', num: '2', label: '调研文献', matches: ['literature_survey'], drawerTab: 'details' },
  { id: 'hypothesis_ideation', num: '3', label: '构思查重', matches: ['hypothesis_ideation'], drawerTab: 'details' },
  { id: 'experiment', num: '4', label: '方案实测', matches: ['experiment_plan', 'experiment_exec'], drawerTab: 'code' },
  { id: 'result_synthesis', num: '5', label: '结果汇总', matches: ['result_synthesis'], drawerTab: 'workspace' },
  { id: 'manuscript_draft', num: '6', label: '初稿编写', matches: ['manuscript_draft', 'completed'], drawerTab: 'manuscript' },
];

export function stagesForGoalStage(goalStage?: string): StageDef[] {
  switch ((goalStage || '').toLowerCase()) {
    case 'ideation':
    case 'idea':
    case 'ideas':
      return ALL_STAGES.slice(0, 3);
    case 'survey':
    case 'survey_and_plan':
    case 'plan':
    case 'experiment_plan':
      return [
        ...ALL_STAGES.slice(0, 3),
        { id: 'experiment_plan', num: '4', label: '实验方案', matches: ['experiment_plan', 'completed'], drawerTab: 'details' },
      ];
    case 'experiment_only':
    case 'full':
    case 'full_experiment':
    case 'code':
    case 'code_and_sanity':
    case 'result_synthesis':
      return ALL_STAGES.slice(0, 5);
    default:
      return ALL_STAGES;
  }
}

function resolveStageIndex(stage: string | undefined, stages: StageDef[]): number {
  const s = (stage || 'topic_scoping').trim();
  if (s === 'completed') return stages.length;
  const idx = stages.findIndex((st) => st.matches.includes(s));
  if (idx >= 0) return idx;
  const globalIdx = ALL_STAGES.findIndex((st) => st.matches.includes(s));
  if (globalIdx >= stages.length) return stages.length;
  return 0;
}

function goalStageBadgeText(goalStage?: string): string {
  switch ((goalStage || '').toLowerCase()) {
    case 'ideation':
    case 'idea':
      return '目标：创新点构思';
    case 'survey':
    case 'survey_and_plan':
    case 'plan':
      return '目标：调研与方案';
    case 'experiment_only':
    case 'full':
    case 'code':
      return '目标：实测与汇总';
    default:
      return '';
  }
}

export function PipelineStageBar({
  group,
  botsById,
  activeWorks,
  onOpenDrawerTab,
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

  const stages = stagesForGoalStage(group.goalStage);
  const curStage = group.pipelineStage || 'topic_scoping';
  const curIdx = resolveStageIndex(curStage, stages);
  const completed = curStage === 'completed' || curIdx >= stages.length;
  const autoPilot: DSAutoPilotMode = group.autoPilot === 'milestone_gate' ? 'milestone_gate' : 'full_auto';
  const meta = group.pipelineMeta;
  const pendingGate = Boolean(meta?.pendingMilestone);
  const waitingIdeaPick =
    curStage === 'hypothesis_ideation' &&
    meta?.ideationPhase === 'pitch_ready' &&
    !meta?.selectedIdeaId &&
    (group.goalStage === 'ideation' || autoPilot === 'milestone_gate');
  const goalBadge = goalStageBadgeText(group.goalStage);
  const groupWork = activeWorks.find((w) => w.roomId === group.id);
  const workingBot = groupWork ? botsById[groupWork.botId] : undefined;

  const [stoppingGroup, setStoppingGroup] = useState(false);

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

  const handleStopGroup = async () => {
    if (stoppingGroup) return;
    setStoppingGroup(true);
    try {
      await api.researchbotStopBot('__group__', { chatKind: 'group', chatId: group.id });
      setToast('已中断当前任务，可在群聊直接发消息调整方向');
      window.setTimeout(() => setToast(''), 2800);
      onRefresh();
    } finally {
      setStoppingGroup(false);
    }
  };

  return (
    <div className="dsb-pipeline-wrap">
      <LabBorderBeam
        active={Boolean(groupWork) && !pendingGate}
        size="sm"
        borderRadius={16}
      >
        <div className="dsb-pipeline-bar">
          <ol className="dsb-pipeline-steps" aria-label={`${stages.length}阶段科研流水线`}>
            {stages.map((st, idx) => {
              const isDone = completed || idx < curIdx;
              const isCurrent = !completed && idx === curIdx;
              const isWaiting = isCurrent && (pendingGate || waitingIdeaPick);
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
                  {idx < stages.length - 1 && (
                    <span className={`dsb-pipe-rail${isDone ? ' is-done' : ''}`} aria-hidden="true" />
                  )}
                </li>
              );
            })}
          </ol>

          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            {groupWork && (
              <button
                type="button"
                className="dsb-pipe-stop-btn"
                disabled={stoppingGroup}
                onClick={() => void handleStopGroup()}
                title="立即中断当前课题群正在执行的任务"
              >
                <span className="dsb-pipe-stop-sq" aria-hidden="true" />
                <span>{stoppingGroup ? '中断中…' : '中断'}</span>
              </button>
            )}

            <div className="dsb-autopilot-seg" role="group" aria-label="科研巡航模式">
              <button
                type="button"
                className={`dsb-autopilot-btn${autoPilot === 'full_auto' ? ' is-on' : ''}`}
                disabled={switching}
                onClick={() => void setAutoPilot('full_auto')}
                title="全自动巡航：五阶段接力自动推进至初稿，零表单打断"
              >
                全自动
              </button>
              <button
                type="button"
                className={`dsb-autopilot-btn${autoPilot === 'milestone_gate' ? ' is-on' : ''}`}
                disabled={switching}
                onClick={() => void setAutoPilot('milestone_gate')}
                title="里程碑伴航：在选题确立后与烧 GPU 实验前弹出确认气泡"
              >
                伴航
              </button>
            </div>
          </div>
        </div>
      </LabBorderBeam>

      {(groupWork || pendingGate || waitingIdeaPick || meta?.selectedIdeaTitle || (meta?.pivotCount ?? 0) > 0 || goalBadge || toast) && (
        <div className="dsb-pipeline-sub">
          {groupWork && (
            <span className="dsb-work-pill">
              #{groupWork.workRef} {workingBot?.name ?? groupWork.botId}
              {meta?.activeBranch ? ` · ${meta.activeBranch}` : ''}
            </span>
          )}
          {goalBadge && <span className="dsb-pipe-meta-pill">{goalBadge}</span>}
          {meta?.selectedIdeaTitle && (
            <span className="dsb-pipe-meta-pill is-idea" title={`当前主选创新点：${meta.selectedIdeaTitle}`}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <Icon name="lightbulb" size={12} />
                <span>{meta.selectedIdeaTitle}</span>
              </span>
            </span>
          )}
          {(meta?.pivotCount ?? 0) > 0 && (
            <span className="dsb-pipe-meta-pill is-pivot" title="原假设实测证伪后触发的备选转向次数">
              ↺ 转向 ×{meta?.pivotCount}
            </span>
          )}
          {waitingIdeaPick && (
            <span className="dsb-gate-pill">
              创新点已查重预审，等你拍板
            </span>
          )}
          {pendingGate && (
            <span className="dsb-gate-pill">
              等待确认进入下一步
            </span>
          )}
          {toast && <span className="dsb-pipe-toast">{toast}</span>}
        </div>
      )}
    </div>
  );
}
