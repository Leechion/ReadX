import { useMemo, useState } from 'react';
import type { DSWidgetCard } from '@cbct/shared';

interface ConfigReceiptPayload {
  topicTitle?: string;
  track?: string;
  hardwareTier?: string;
  hardwareSummary?: string;
  recommendedScale?: string;
  repoPath?: string;
  trainCmd?: string;
  evalCmd?: string;
  inferredCommands?: boolean;
  frozenPaths?: string[];
  autoPilot?: string;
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
          {isTrackA ? '轨道 A · 本地仓库真跑' : '轨道 B · 预注册协议（0 假数据）'}
        </span>
        {data.hardwareSummary && (
          <span className="dsb-hw-pill">算力：{data.hardwareSummary}</span>
        )}
        <span className="bt-tag">
          {data.autoPilot === 'milestone_gate' ? '🧭 里程碑伴航' : '⚡ 全自动巡航'}
        </span>
        {data.inferredCommands && (
          <span className="bt-tag">Engineer 已自动探仓推断命令</span>
        )}
      </div>

      {expanded && (
        <dl className="dsb-receipt-grid">
          <dt>本地代码仓</dt>
          <dd><code>{data.repoPath || '（未绑定，止步于预注册协议与初稿占位符）'}</code></dd>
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
