import { useMemo, useState } from 'react';
import type { DSWidgetCard } from '@cbct/shared';
import { Icon } from '../../../ui/Icon';

interface ConfigReceiptPayload {
  topicTitle?: string;
  track?: string;
  hardwareTier?: string;
  hardwareSummary?: string;
  recommendedScale?: string;
  repoPath?: string;
  trainCmd?: string;
  evalCmd?: string;
  probeCmd?: string;
  goalStage?: string;
  inferredCommands?: boolean;
  frozenPaths?: string[];
  autoPilot?: string;
}

function goalStageTagLabel(goalStage?: string): string {
  switch ((goalStage || '').toLowerCase()) {
    case 'ideation':
      return '仅构思创新点';
    case 'survey_and_plan':
    case 'survey':
      return '调研 + 方案';
    case 'experiment_only':
    case 'full':
      return '实测 + 汇总';
    case 'manuscript_draft':
      return '直达论文初稿';
    default:
      return '';
  }
}

export function ChatConfigReceiptCard({
  widget,
  onOpenConfigDrawer,
}: {
  widget: DSWidgetCard;
  onOpenConfigDrawer?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);

  const data = useMemo<ConfigReceiptPayload>(() => {
    if (!widget.rawJson) return {};
    try {
      return JSON.parse(widget.rawJson) as ConfigReceiptPayload;
    } catch {
      return {};
    }
  }, [widget.rawJson]);

  const isTrackA = data.track === 'track_a_code' || Boolean(data.repoPath);

  return (
    <div className="bt-q dsb-receipt-card">
      <div className="dsb-receipt-head">
        <span className="dsb-receipt-dot" aria-hidden="true" />
        <div className="dsb-receipt-titles">
          <span className="bt-q-title">{widget.title || 'Chat-as-Config · 科研配置已自动对齐'}</span>
          {data.topicTitle && <span className="dsb-receipt-topic">{data.topicTitle}</span>}
        </div>
        <button
          type="button"
          className="bt-more"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
        >
          {expanded ? '收起参数' : '查看详情'}
        </button>
        {onOpenConfigDrawer && (
          <button
            type="button"
            className="bt-more"
            onClick={onOpenConfigDrawer}
          >
            手动微调
          </button>
        )}
      </div>

      <div className="dsb-receipt-badges">
        <span className={`dsb-track-pill ${isTrackA ? 'is-track-a' : 'is-track-b'}`}>
          {isTrackA ? '已绑代码仓 · 可真实跑卡' : '未绑代码仓 · 零假数据协议'}
        </span>
        {goalStageTagLabel(data.goalStage) && (
          <span className="bt-tag" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <Icon name="target" size={12} />
            <span>{goalStageTagLabel(data.goalStage)}</span>
          </span>
        )}
        {data.hardwareSummary && (
          <span className="dsb-hw-pill">算力：{data.hardwareSummary}</span>
        )}
        <span className="bt-tag" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <Icon name={data.autoPilot === 'milestone_gate' ? 'compass' : 'lightning'} size={12} />
          <span>{data.autoPilot === 'milestone_gate' ? '里程碑伴航' : '全自动巡航'}</span>
        </span>
        {data.inferredCommands && (
          <span className="bt-tag">已自动识别训练/评测脚本</span>
        )}
      </div>

      {expanded && (
        <dl className="dsb-receipt-grid">
          <dt>本地代码仓</dt>
          <dd><code>{data.repoPath || '（未绑定，止步于预注册协议与初稿占位符）'}</code></dd>
          {data.probeCmd && (
            <>
              <dt>最小探针命令</dt>
              <dd><code>{data.probeCmd}</code></dd>
            </>
          )}
          <dt>训练命令</dt>
          <dd><code>{data.trainCmd || '—'}</code></dd>
          <dt>评测命令</dt>
          <dd><code>{data.evalCmd || '—'}</code></dd>
          <dt>冻结保护区</dt>
          <dd><code>{(data.frozenPaths ?? []).join(', ') || 'eval/, evaluate.py, data/splits/, metrics.py'}</code></dd>
          {data.recommendedScale && (
            <>
              <dt>算力建议</dt>
              <dd>{data.recommendedScale}</dd>
            </>
          )}
        </dl>
      )}
    </div>
  );
}
