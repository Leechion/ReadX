import { useMemo, useState } from 'react';
import type { DSIdeaPitchPayload, DSInnovationCandidate, DSWidgetCard } from '@cbct/shared';
import { api } from '../../../../api/client';
import { LabBorderBeam, LabTactileButton, LabThinkingOrb } from '../leibox/LabLeiBoxKit';

function axisMeta(axis?: string): { label: string; tone: string } {
  switch ((axis || '').toLowerCase()) {
    case 'representation':
      return { label: '表征 / 先验层', tone: 'blue' };
    case 'optimization':
      return { label: '优化 / 监督层', tone: 'violet' };
    case 'inference':
      return { label: '推理 / 轻量适配', tone: 'teal' };
    default:
      return { label: axis || '核心机制', tone: 'muted' };
  }
}

function noveltyMeta(status?: string): { label: string; cls: string; dot: string } {
  switch ((status || '').toLowerCase()) {
    case 'green':
      return { label: '明确空白', cls: 'is-green', dot: '#16a34a' };
    case 'yellow':
      return { label: '邻域迁移', cls: 'is-yellow', dot: '#d97706' };
    case 'red':
      return { label: '高度撞车', cls: 'is-red', dot: '#dc2626' };
    default:
      return { label: '待查重', cls: 'is-muted', dot: '#94a3b8' };
  }
}

function verdictMeta(verdict?: string): { label: string; cls: string } | null {
  switch ((verdict || '').toLowerCase()) {
    case 'primary':
      return { label: '主推方案', cls: 'is-primary' };
    case 'fallback':
      return { label: '备选方案', cls: 'is-fallback' };
    case 'falsified':
      return { label: '实测证伪', cls: 'is-rejected' };
    case 'rejected':
      return { label: '建议淘汰', cls: 'is-rejected' };
    default:
      return null;
  }
}

export function IdeaPitchCard({
  messageId,
  groupId,
  widget,
  onAnswer,
  onPrefillDraft,
  onRefresh,
}: {
  messageId: string;
  groupId?: string;
  widget: DSWidgetCard;
  onAnswer: (messageId: string, widgetId: string, answer: string) => Promise<void>;
  onPrefillDraft?: (text: string) => void;
  onRefresh?: () => void;
}) {
  const payload = useMemo<DSIdeaPitchPayload>(() => {
    if (!widget.rawJson) return {};
    try {
      return JSON.parse(widget.rawJson) as DSIdeaPitchPayload;
    } catch {
      return {};
    }
  }, [widget.rawJson]);

  const candidates: DSInnovationCandidate[] = payload.candidates ?? [];
  const effectiveGroupId = groupId || payload.groupId || '';
  const [localSelectedId, setLocalSelectedId] = useState<string>('');
  const activeSelectedId = payload.selectedIdeaId || localSelectedId;
  const settled = (widget.status !== 'pending' && Boolean(widget.answer || activeSelectedId)) || Boolean(localSelectedId);

  const [busyIdeaId, setBusyIdeaId] = useState<string | null>(null);
  const [savedIds, setSavedIds] = useState<Record<string, boolean>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string>('');
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  const handleSelectIdea = async (idea: DSInnovationCandidate, nextGoalStage: 'survey_and_plan' | 'manuscript_draft') => {
    if (busyIdeaId) return;
    setBusyIdeaId(idea.id);
    setFeedback('');
    try {
      await onAnswer(
        messageId,
        widget.id,
        JSON.stringify({ ideaId: idea.id, nextGoalStage }),
      );
      setLocalSelectedId(idea.id);
      setFeedback(`已选定「${idea.title}」，Architect 正在接着设计实验方案…`);
      onRefresh?.();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : '选择方案失败，请重试');
    } finally {
      setBusyIdeaId(null);
    }
  };

  const handleSaveToCanvas = async (idea: DSInnovationCandidate) => {
    if (!effectiveGroupId || savingId) return;
    setSavingId(idea.id);
    setFeedback('');
    try {
      await api.researchbotGroupPipeline(effectiveGroupId, {
        action: 'save_idea_to_canvas',
        ideaId: idea.id,
      });
      setSavedIds((prev) => ({ ...prev, [idea.id]: true }));
      setFeedback(`已把「${idea.title}」连同核验引用存进 ReadX 灵感画布。`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : '存入灵感画布失败');
    } finally {
      setSavingId(null);
    }
  };

  if (candidates.length === 0) {
    return null;
  }

  return (
    <LabBorderBeam active={!settled} size="sm" borderRadius={18}>
      <div className={`dsb-idea-pitch ${settled ? 'is-settled' : ''}`}>
        <div className="dsb-idea-pitch-head">
          <div className="dsb-idea-pitch-head-left">
            {settled ? (
              <span className="dsb-milestone-check" aria-hidden="true">✓</span>
            ) : (
              <LabThinkingOrb state="listening" size={20} color="#10b981" />
            )}
            <div className="dsb-idea-pitch-titles">
              <span className="dsb-idea-pitch-title">
                {widget.title || '候选创新点提案（已完成查重与审稿预审）'}
              </span>
              <span className="dsb-idea-pitch-sub">
                {settled
                  ? widget.answer || '已选定创新点并进入下一步'
                  : widget.prompt || '挑一个最对路的点子继续做实验，或者先存进 ReadX 灵感画布'}
              </span>
            </div>
          </div>
          <div className="dsb-idea-pitch-meta">
            {payload.hardwareSummary && (
              <span className="dsb-hw-pill">{payload.hardwareSummary}</span>
            )}
            <span className="bt-tag">{settled ? '已拍板' : `${candidates.length} 个候选`}</span>
          </div>
        </div>

        <div className="dsb-idea-grid">
          {candidates.map((idea, idx) => {
            const ax = axisMeta(idea.axis);
            const nov = noveltyMeta(idea.noveltyStatus);
            const verdict = verdictMeta(idea.criticVerdict);
            const isSelected = Boolean(activeSelectedId && activeSelectedId === idea.id);
            const verdictLower = (idea.criticVerdict || '').toLowerCase();
            const isRejected = verdictLower === 'rejected' || verdictLower === 'falsified' || (idea.noveltyStatus || '').toLowerCase() === 'red';
            const isExpanded = Boolean(expandedIds[idea.id]);
            const isSaved = Boolean(savedIds[idea.id]);

            return (
              <div
                key={idea.id || idx}
                className={`dsb-idea-card${isSelected ? ' is-chosen' : ''}${isRejected ? ' is-rejected' : ''}${verdict?.cls === 'is-primary' ? ' is-primary-rec' : ''}`}
              >
                <div className="dsb-idea-card-top">
                  <div className="dsb-idea-card-badges">
                    <span className={`dsb-idea-pill is-axis-${ax.tone}`}>{ax.label}</span>
                    <span className={`dsb-idea-pill ${nov.cls}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <span style={{ width: 6, height: 6, borderRadius: 99, background: nov.dot, flexShrink: 0 }} aria-hidden="true" />
                      <span>{nov.label}</span>
                    </span>
                    {verdict && (
                      <span className={`dsb-idea-pill ${verdict.cls}`}>{verdict.label}</span>
                    )}
                  </div>
                  {typeof idea.criticScore === 'number' && idea.criticScore > 0 && (
                    <span className="dsb-idea-score" title="Critic 审稿预审综合评分">
                      {idea.criticScore.toFixed(1)}
                      <small>/10</small>
                    </span>
                  )}
                </div>

                <h4 className="dsb-idea-card-title">
                  {idx + 1}. {idea.title}
                </h4>

                <p className="dsb-idea-mechanism">{idea.coreMechanism}</p>

                <dl className="dsb-idea-details">
                  {idea.brokenAssumption && (
                    <>
                      <dt>打破假设</dt>
                      <dd>{idea.brokenAssumption}</dd>
                    </>
                  )}
                  {idea.computeFootprint && (
                    <>
                      <dt>算力预估</dt>
                      <dd>{idea.computeFootprint}</dd>
                    </>
                  )}
                  {idea.criticComment && (
                    <>
                      <dt>审稿锐评</dt>
                      <dd>{idea.criticComment}</dd>
                    </>
                  )}
                  {idea.rejectionRisk && (
                    <>
                      <dt>拒稿风险</dt>
                      <dd className="is-risk">{idea.rejectionRisk}</dd>
                    </>
                  )}
                </dl>

                {(idea.minimalProbe || idea.noveltySummary || (idea.closestCompetitors?.length ?? 0) > 0) && (
                  <div className="dsb-idea-more-wrap">
                    <button
                      type="button"
                      className="bt-more"
                      onClick={() =>
                        setExpandedIds((prev) => ({ ...prev, [idea.id]: !prev[idea.id] }))
                      }
                    >
                      {isExpanded ? '收起查重与探针细节' : '展开查重与探针细节'}
                    </button>
                    {isExpanded && (
                      <dl className="dsb-idea-details is-sub">
                        {idea.targetFailure && (
                          <>
                            <dt>瞄准痛点</dt>
                            <dd>{idea.targetFailure}</dd>
                          </>
                        )}
                        {idea.minimalProbe && (
                          <>
                            <dt>最小探针</dt>
                            <dd>{idea.minimalProbe}</dd>
                          </>
                        )}
                        {idea.noveltySummary && (
                          <>
                            <dt>查重结论</dt>
                            <dd>{idea.noveltySummary}</dd>
                          </>
                        )}
                        {idea.closestCompetitors && idea.closestCompetitors.length > 0 && (
                          <>
                            <dt>最接近竞品</dt>
                            <dd>{idea.closestCompetitors.join('；')}</dd>
                          </>
                        )}
                      </dl>
                    )}
                  </div>
                )}

                <div className="dsb-idea-card-actions">
                  {!settled && (
                    <>
                      <LabTactileButton
                        variant="primary"
                        size="sm"
                        disabled={Boolean(busyIdeaId)}
                        onClick={() => void handleSelectIdea(idea, 'survey_and_plan')}
                        title="采纳该方案，让 Architect 设计探针与完整实验方案"
                      >
                        {busyIdeaId === idea.id ? '启动中…' : '采纳并做实验方案'}
                      </LabTactileButton>
                      <button
                        type="button"
                        className="bt-soft bt-soft-sm"
                        disabled={Boolean(busyIdeaId)}
                        onClick={() => void handleSelectIdea(idea, 'manuscript_draft')}
                        title="采纳该方案并一路推进到实验与论文初稿"
                      >
                        跑全流程至初稿
                      </button>
                    </>
                  )}
                  {effectiveGroupId && (
                    <button
                      type="button"
                      className={`bt-soft bt-soft-sm${isSaved ? ' is-saved' : ''}`}
                      disabled={savingId === idea.id || isSaved}
                      onClick={() => void handleSaveToCanvas(idea)}
                    >
                      {isSaved ? '✓ 已存灵感画布' : savingId === idea.id ? '保存中…' : '存入灵感画布'}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div className="dsb-idea-pitch-foot">
          {!settled && onPrefillDraft && (
            <button
              type="button"
              className="bt-more"
              onClick={() =>
                onPrefillDraft(
                  '这几个候选点里我有个补充想法，想微调一下切入点再筛选：',
                )
              }
            >
              补充我的想法再微调…
            </button>
          )}
          {feedback && <span className="dsb-idea-feedback">{feedback}</span>}
        </div>
      </div>
    </LabBorderBeam>
  );
}
