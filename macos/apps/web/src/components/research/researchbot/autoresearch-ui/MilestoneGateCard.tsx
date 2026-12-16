import { useMemo, useState } from 'react';
import type { ResearchBot, DSWidgetCard } from '@cbct/shared';
import { BotMark } from '../CharacterMark';
import { LabBorderBeam, LabTactileButton, LabThinkingOrb } from '../leibox/LabLeiBoxKit';

interface MilestonePayload {
  fromStage?: string;
  nextStage?: string;
  nextLabel?: string;
  summary?: string;
  track?: string;
  hardware?: string;
  repoPath?: string;
  members?: string[];
}

/**
 * 里程碑伴航审批气泡：沿用 LeiBox `bouncy-access` 弹性胶囊展开交互语义，
 * 绑定 ReadX Lab 真实阶段产物摘要、参与角色头像堆叠与 confirm_advance 回调。
 */
export function MilestoneGateCard({
  messageId,
  widget,
  botsById,
  onAnswer,
  onRequestRevise,
}: {
  messageId: string;
  widget: DSWidgetCard;
  botsById: Record<string, ResearchBot>;
  onAnswer: (messageId: string, widgetId: string, answer: string) => Promise<void>;
  onRequestRevise?: (promptPrefix: string) => void;
}) {
  const settled = widget.status !== 'pending';
  const [expanded, setExpanded] = useState(!settled);
  const [busy, setBusy] = useState(false);

  const payload = useMemo<MilestonePayload>(() => {
    if (!widget.rawJson) return {};
    try {
      return JSON.parse(widget.rawJson) as MilestonePayload;
    } catch {
      return {};
    }
  }, [widget.rawJson]);

  const memberBots = useMemo(() => {
    const ids = payload.members ?? ['chief', 'scout', 'architect'];
    return ids.map((id) => botsById[id]).filter((b): b is ResearchBot => Boolean(b)).slice(0, 5);
  }, [payload.members, botsById]);

  const handleConfirm = async () => {
    if (busy || settled) return;
    setBusy(true);
    try {
      await onAnswer(messageId, widget.id, 'confirm_advance');
      setExpanded(false);
    } finally {
      setBusy(false);
    }
  };

  if (settled) {
    return (
      <div className="dsb-milestone-settled">
        <span className="dsb-milestone-check">✓</span>
        <span>{widget.answer || `已批准推进至 ${payload.nextLabel || '下一阶段'}`}</span>
      </div>
    );
  }

  return (
    <LabBorderBeam active={!settled} size="sm" colorVariant="forest" borderRadius={18}>
      <div className={`dsb-bouncy-gate${expanded ? ' is-open' : ''}`}>
        <button
          type="button"
          className="dsb-bouncy-head"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
        >
          <span className="dsb-bouncy-avatars" aria-hidden="true">
            {memberBots.map((b, idx) => (
              <span key={b.id} className="dsb-bouncy-av" style={{ zIndex: 10 - idx }}>
                <BotMark bot={b} size={24} badge={false} />
              </span>
            ))}
          </span>
          <span className="dsb-bouncy-meta">
            <span className="dsb-bouncy-title">{widget.title || '里程碑伴航待拍板'}</span>
            <span className="dsb-bouncy-sub">
              {payload.nextLabel ? `下一步：${payload.nextLabel}` : '点击展开查看阶段成果并确认推进'}
            </span>
          </span>
          <span className="dsb-bouncy-status">
            <LabThinkingOrb state="listening" size={20} color="#f59e0b" />
            <span className="bt-tag">待确认</span>
          </span>
        </button>

        <div className="dsb-bouncy-body-wrap">
          <div className="dsb-bouncy-body">
            {widget.prompt && <p className="dsb-bouncy-desc">{widget.prompt}</p>}
            <div className="dsb-bouncy-chips">
              {payload.hardware && <span className="dsb-hw-pill">{payload.hardware}</span>}
              {payload.repoPath ? (
                <span className="dsb-track-pill is-track-a">仓库：{payload.repoPath}</span>
              ) : (
                <span className="dsb-track-pill is-track-b">轨道 B · 协议模式</span>
              )}
            </div>
            <div className="dsb-bouncy-actions">
              <LabTactileButton
                variant="primary"
                size="sm"
                disabled={busy}
                onClick={() => void handleConfirm()}
              >
                {busy ? '推进中…' : `确认推进 → ${payload.nextLabel || '下一阶段'}`}
              </LabTactileButton>
              <button
                type="button"
                className="bt-soft bt-soft-sm"
                disabled={busy}
                onClick={() =>
                  onRequestRevise?.(
                    `关于「${payload.nextLabel || '当前里程碑'}」我想先微调一下：`,
                  )
                }
              >
                先聊两句微调
              </button>
            </div>
          </div>
        </div>
      </div>
    </LabBorderBeam>
  );
}
