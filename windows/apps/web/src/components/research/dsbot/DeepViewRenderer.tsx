import { useState } from 'react';
import type { DSToolCallTrace, DSWidgetCard } from '@cbct/shared';
import { LabBorderBeam, LabThinkingOrb } from './leibox/LabLeiBoxKit';

export function ToolActivityRow({ trace }: { trace: DSToolCallTrace }) {
  const [open, setOpen] = useState(false);
  const dotTone =
    trace.status === 'error' ? 'danger' : trace.status === 'running' ? 'green' : 'muted';
  return (
    <div className="dsb-tool-row">
      <button
        type="button"
        className="dsb-tool-head"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        {trace.status === 'running' ? (
          <LabThinkingOrb state="searching" size={20} />
        ) : (
          <span className={`dsb-tool-dot is-${dotTone}`} />
        )}
        <span className="dsb-tool-label">{trace.label || trace.tool}</span>
        {trace.summary ? <span className="dsb-tool-summary">{trace.summary}</span> : null}
        {trace.elapsedMs ? <span className="dsb-tool-time">{trace.elapsedMs}ms</span> : null}
      </button>
      {open && (trace.detail || trace.args) && (
        <div className="dsb-tool-body">
          {trace.args ? <pre className="dsb-pre">{trace.args}</pre> : null}
          {trace.detail ? <pre className="dsb-pre">{trace.detail}</pre> : null}
        </div>
      )}
    </div>
  );
}

export function DeepViewCard({
  messageId,
  widget,
  onAnswer,
}: {
  messageId: string;
  widget: DSWidgetCard;
  onAnswer: (messageId: string, widgetId: string, answer: string) => Promise<void>;
}) {
  const [customVal, setCustomVal] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (val: string) => {
    const trimmed = val.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      await onAnswer(messageId, widget.id, trimmed);
    } finally {
      setBusy(false);
    }
  };

  if (widget.kind === 'ask_user' || widget.kind === 'secret') {
    const settled = widget.status !== 'pending';
    return (
      <LabBorderBeam active={!settled} size="sm" colorVariant="forest" borderRadius={14}>
        <div className={`bt-q ${settled ? 'is-settled' : 'is-pending'}`}>
          <div className="bt-q-head">
            {settled ? (
              <span className="bt-q-dot is-done" />
            ) : (
              <LabThinkingOrb state="listening" size={20} color="#f59e0b" />
            )}
          <span className="bt-q-title">{widget.title || (widget.kind === 'secret' ? '安全凭据输入' : '请确认')}</span>
          <span className="bt-tag">{settled ? '已完成' : '待回答'}</span>
        </div>
        {widget.prompt && <p className="bt-q-prompt">{widget.prompt}</p>}
        {settled ? (
          <div className="bt-q-settled-ans">{widget.answer}</div>
        ) : (
          <div className="bt-q-controls">
            {widget.kind === 'ask_user' && widget.options?.length ? (
              <div className="bt-q-options">
                {widget.options.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className="bt-soft bt-soft-sm bt-q-opt-btn"
                    disabled={busy}
                    onClick={() => void submit(opt.label)}
                    title={opt.description}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            ) : null}
            {(widget.kind === 'secret' || widget.allowCustom || !widget.options?.length) && (
              <div className="bt-q-input-row">
                <input
                  type={widget.kind === 'secret' ? 'password' : 'text'}
                  className="bt-input"
                  value={customVal}
                  onChange={(e) => setCustomVal(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void submit(customVal);
                    }
                  }}
                  placeholder={widget.kind === 'secret' ? `输入 ${widget.secretName || '密钥'}（安全存储）` : '输入回答…'}
                />
                <button
                  type="button"
                  className="bt-send bt-soft-sm"
                  disabled={!customVal.trim() || busy}
                  onClick={() => void submit(customVal)}
                >
                  {busy ? '提交中' : '确认'}
                </button>
              </div>
            )}
          </div>
        )}
        </div>
      </LabBorderBeam>
    );
  }

  // DeepView visualization cards: metrics / table / bar / line / donut / steps
  const vt = widget.viewType || 'metrics';
  const maxVal = Math.max(1, ...(widget.points ?? []).map((p) => Math.abs(p.value)));

  return (
    <div className="bt-q bt-dv-card">
      {widget.title && (
        <div className="bt-q-head">
          <span className="bt-q-title">{widget.title}</span>
        </div>
      )}

      {vt === 'metrics' && widget.metrics?.length ? (
        <div className="bt-dv-metrics">
          {widget.metrics.map((m, i) => (
            <div key={i} className="bt-dv-metric">
              <span className="bt-dv-metric-lbl">{m.label}</span>
              <strong className="bt-dv-metric-val">{m.value}</strong>
              {m.hint && <span className="bt-dv-metric-hint">{m.hint}</span>}
            </div>
          ))}
        </div>
      ) : null}

      {(vt === 'bar' || vt === 'line' || vt === 'donut') && widget.points?.length ? (
        <div className="bt-dv-bars">
          {widget.points.map((pt, i) => {
            const pct = Math.max(4, Math.round((Math.abs(pt.value) / maxVal) * 100));
            return (
              <div key={i} className="bt-dv-bar-row">
                <span className="bt-dv-bar-lbl">{pt.label}</span>
                <div className="bt-dv-bar-track">
                  <div className="bt-dv-bar-fill" style={{ width: `${pct}%` }} />
                </div>
                <span className="bt-dv-bar-val">{pt.value}</span>
              </div>
            );
          })}
        </div>
      ) : null}

      {vt === 'table' && (widget.columns?.length || widget.rows?.length) ? (
        <div className="bt-dv-table-wrap">
          <table className="bt-dv-table">
            {widget.columns?.length ? (
              <thead>
                <tr>
                  {widget.columns.map((c, idx) => (
                    <th key={idx}>{c}</th>
                  ))}
                </tr>
              </thead>
            ) : null}
            <tbody>
              {(widget.rows ?? []).map((row, ri) => (
                <tr key={ri}>
                  {row.map((cell, ci) => (
                    <td key={ci}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {vt === 'steps' && widget.steps?.length ? (
        <div className="bt-dv-steps">
          {widget.steps.map((st, i) => (
            <div key={i} className={`bt-dv-step is-${st.status || 'pending'}`}>
              <span className="bt-dv-step-dot" />
              <div className="bt-dv-step-body">
                <strong>{st.title}</strong>
                {st.detail && <span>{st.detail}</span>}
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
