import { memo, useRef, useState } from 'react';
import type { ResearchBot, DSToolCallTrace, DSWidgetCard } from '@cbct/shared';
import { LabBorderBeam, LabTactileButton, LabThinkingOrb } from './leibox/LabLeiBoxKit';
import {
  ThinkingParticleIcon,
  inferShapeForTool,
  inferShapeForTraces,
} from './thinking-particles/ThinkingParticles';
import { FileTypeIcon } from '../../ui/FileTypeIcon';
import { ChatConfigReceiptCard } from './autoresearch-ui/ChatConfigReceiptCard';
import { MilestoneGateCard } from './autoresearch-ui/MilestoneGateCard';
import { ManuscriptDeliveryCard } from './autoresearch-ui/ManuscriptDeliveryCard';
import { IdeaPitchCard } from './autoresearch-ui/IdeaPitchCard';
import { ExecutionPlanCard, ExperimentSpecCard } from './autoresearch-ui/ExecutionPlanCard';
import type { DrawerTargetTab } from './autoresearch-ui/PipelineStageBar';

const FILE_ACTION_RE = /^(读取文件|写入文件|编辑文件|修改文件|创建文件|删除文件|查看文件|Read|Edit|Write|Analyzed)\s+([^\s]+(?:\.[a-zA-Z0-9]+))(.*)$/;

export const ToolActivityRow = memo(function ToolActivityRow({ trace }: { trace: DSToolCallTrace }) {
  const [open, setOpen] = useState(false);
  const hasDetail = Boolean(trace.detail || trace.args);
  const dotTone =
    trace.status === 'error' ? 'danger' : trace.status === 'running' ? 'green' : 'muted';
  const rawLabel = trace.label || trace.tool;
  const fileMatch = rawLabel.match(FILE_ACTION_RE);
  return (
    <div className="dsb-tool-row">
      <button
        type="button"
        className={`dsb-tool-head ${hasDetail ? 'is-expandable' : ''}`}
        onClick={() => hasDetail && setOpen((v) => !v)}
        aria-expanded={hasDetail ? open : undefined}
      >
        <span className="dsb-tool-icon-slot" aria-hidden="true">
          {trace.status === 'running' ? (
            <ThinkingParticleIcon
              active
              shapeIndex={inferShapeForTool(trace.tool, trace.label, trace.summary)}
              size={18}
            />
          ) : (
            <span className={`dsb-tool-dot is-${dotTone}`} />
          )}
        </span>
        <span
          className={`dsb-tool-label ${trace.summary ? 'has-summary' : ''}`}
          title={rawLabel}
        >
          {fileMatch ? (
            <span className="inline-flex items-center gap-1.5 align-middle">
              <span>{fileMatch[1]}</span>
              <FileTypeIcon filename={fileMatch[2] || ''} size={14} />
              <span>
                {fileMatch[2]}
                {fileMatch[3]}
              </span>
            </span>
          ) : (
            rawLabel
          )}
        </span>
        {trace.summary ? <span className="dsb-tool-summary">{trace.summary}</span> : null}
        {trace.elapsedMs ? <span className="dsb-tool-time">{trace.elapsedMs}ms</span> : null}
        {hasDetail ? (
          <span className={`dsb-tool-chev ${open ? 'is-open' : ''}`} aria-hidden="true">›</span>
        ) : null}
      </button>
      {open && hasDetail && (
        <div className="dsb-tool-body">
          {trace.args ? <pre className="dsb-pre">{trace.args}</pre> : null}
          {trace.detail ? <pre className="dsb-pre">{trace.detail}</pre> : null}
        </div>
      )}
    </div>
  );
}, (prev, next) => {
  const a = prev.trace;
  const b = next.trace;
  return (
    a.id === b.id &&
    a.status === b.status &&
    a.label === b.label &&
    a.tool === b.tool &&
    a.summary === b.summary &&
    a.elapsedMs === b.elapsedMs &&
    a.args === b.args &&
    a.detail === b.detail
  );
});

function summarizeToolActions(traces: DSToolCallTrace[]): string {
  const verbs: string[] = [];
  for (const t of traces) {
    const raw = (t.label || t.tool || '').trim();
    if (!raw) continue;
    const head = raw.split(/\s+/)[0] || raw;
    if (!verbs.includes(head)) verbs.push(head);
    if (verbs.length >= 3) break;
  }
  const base = verbs.length ? verbs.join('、') : '执行操作';
  return traces.length > 1 ? `${base}（${traces.length} 步）` : base;
}

export function ToolActivityGroup({
  traces,
  streaming = false,
}: {
  traces: DSToolCallTrace[];
  streaming?: boolean;
}) {
  const hasRunning = streaming || traces.some((t) => t.status === 'running');
  // 锁定实时运行中曾展开的分组，防止任务结束瞬间自动折叠把页面猛地往上拉
  const initialOpenRef = useRef<boolean>(hasRunning || traces.length <= 4);
  if (hasRunning) initialOpenRef.current = true;
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const isOpen = userExpanded !== null ? userExpanded : initialOpenRef.current;
  const headerText = summarizeToolActions(traces);
  const groupShape = inferShapeForTraces(traces);

  return (
    <div className="dsb-tools-group">
      <button
        type="button"
        className="dsb-tools-group-toggle"
        onClick={() => setUserExpanded((prev) => !(prev !== null ? prev : isOpen))}
        aria-expanded={isOpen}
      >
        <span className="dsb-tool-icon-slot" aria-hidden="true">
          <ThinkingParticleIcon active={hasRunning} shapeIndex={groupShape} size={20} />
        </span>
        <span className="dsb-tools-group-label">{headerText}</span>
        <span className={`dsb-think-chev ${isOpen ? 'is-open' : ''}`} aria-hidden="true">›</span>
      </button>
      {isOpen && (
        <div className="dsb-tools-stack">
          {traces.map((tc) => (
            <ToolActivityRow key={tc.id} trace={tc} />
          ))}
        </div>
      )}
    </div>
  );
}

export function DeepViewCard({
  messageId,
  messageStatus,
  widget,
  groupId,
  botsById,
  onAnswer,
  onOpenDrawerTab,
  onOpenLatexProject,
  onPrefillDraft,
  onRefresh,
}: {
  messageId: string;
  messageStatus?: string;
  widget: DSWidgetCard;
  groupId?: string;
  botsById?: Record<string, ResearchBot>;
  onAnswer: (messageId: string, widgetId: string, answer: string) => Promise<void>;
  onOpenDrawerTab?: (tab: DrawerTargetTab, filePath?: string) => void;
  onOpenLatexProject?: (projectId: string) => void;
  onPrefillDraft?: (text: string) => void;
  onRefresh?: () => void;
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

  const [intakeForm, setIntakeForm] = useState(() => {
    let init: Record<string, unknown> = {};
    if (widget.rawJson) {
      try {
        init = JSON.parse(widget.rawJson) as Record<string, unknown>;
      } catch {
        /* ignore */
      }
    }
    return {
      goal: '',
      papers: '',
      repoPath: typeof init.repoPath === 'string' ? init.repoPath : '',
      trainCmd: typeof init.trainCmd === 'string' ? init.trainCmd : '',
      evalCmd: typeof init.evalCmd === 'string' ? init.evalCmd : '',
      goalStage: typeof init.goalStage === 'string' && init.goalStage ? init.goalStage : 'survey_and_plan',
    };
  });

  if (widget.kind === 'execution_plan') {
    return (
      <ExecutionPlanCard
        widget={widget}
        paused={messageStatus === 'stopped' || messageStatus === 'error'}
        onOpenWorkspaceFile={onOpenDrawerTab ? (fp) => onOpenDrawerTab('workspace', fp) : undefined}
      />
    );
  }

  if (widget.kind === 'experiment_spec') {
    return (
      <ExperimentSpecCard
        widget={widget}
        groupId={groupId}
        onOpenWorkspaceFile={onOpenDrawerTab ? (fp) => onOpenDrawerTab('workspace', fp) : undefined}
      />
    );
  }

  if (widget.kind === 'config_receipt') {
    return (
      <ChatConfigReceiptCard
        widget={widget}
        onOpenConfigDrawer={onOpenDrawerTab ? () => onOpenDrawerTab('details') : undefined}
      />
    );
  }

  if (widget.kind === 'milestone_gate') {
    return (
      <MilestoneGateCard
        messageId={messageId}
        widget={widget}
        botsById={botsById ?? {}}
        onAnswer={onAnswer}
        onRequestRevise={onPrefillDraft}
      />
    );
  }

  if (widget.kind === 'idea_pitch') {
    return (
      <IdeaPitchCard
        messageId={messageId}
        groupId={groupId}
        widget={widget}
        onAnswer={onAnswer}
        onPrefillDraft={onPrefillDraft}
        onRefresh={onRefresh}
      />
    );
  }

  if (widget.kind === 'manuscript_delivery' && groupId) {
    return (
      <ManuscriptDeliveryCard
        groupId={groupId}
        widget={widget}
        onOpenManuscriptTab={onOpenDrawerTab ? (fp) => onOpenDrawerTab('manuscript', fp) : undefined}
        onOpenLatexProject={onOpenLatexProject}
        onRefresh={onRefresh}
      />
    );
  }

  if (widget.kind === 'ask_user' && widget.viewType === 'form') {
    const settled = widget.status !== 'pending';
    const submitIntake = async () => {
      if (!intakeForm.goal.trim() || busy) return;
      await submit(JSON.stringify(intakeForm));
    };
    return (
      <LabBorderBeam active={!settled} size="sm" borderRadius={14}>
        <div className={`bt-q ${settled ? 'is-settled' : 'is-pending'}`}>
          <div className="bt-q-head">
            {settled ? (
              <span className="bt-q-dot is-done" />
            ) : (
              <LabThinkingOrb state="listening" size={20} />
            )}
            <span className="bt-q-title">{widget.title || '立项访谈'}</span>
            <span className="bt-tag">{settled ? '已确认' : '待确认'}</span>
          </div>
          {widget.prompt && <p className="bt-q-prompt">{widget.prompt}</p>}
          {settled ? (
            <pre className="bt-q-settled-ans" style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', margin: 0 }}>{widget.answer}</pre>
          ) : (
            <div className="bt-q-controls" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                <span>课题目标（必填）</span>
                <textarea
                  className="bt-input"
                  rows={2}
                  value={intakeForm.goal}
                  onChange={(e) => setIntakeForm((prev) => ({ ...prev, goal: e.target.value }))}
                  placeholder="例如：在 CBCT 稀疏视角重建任务上对比 3D-GS 与 NeRF 的 PSNR/SSIM，降低伪影"
                />
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                <span>参考论文（可选，可填书库论文标题/关键方法）</span>
                <input
                  type="text"
                  className="bt-input"
                  value={intakeForm.papers}
                  onChange={(e) => setIntakeForm((prev) => ({ ...prev, papers: e.target.value }))}
                  placeholder="例如：R2-Gaussian, SAX-NeRF"
                />
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                <span>本地代码仓路径（可选；不填则止步于调研与方案阶段，绝不伪造实验）</span>
                <input
                  type="text"
                  className="bt-input"
                  value={intakeForm.repoPath}
                  onChange={(e) => setIntakeForm((prev) => ({ ...prev, repoPath: e.target.value }))}
                  placeholder="/path/to/your/git-repo"
                />
              </label>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                  <span>训练命令（可选）</span>
                  <input
                    type="text"
                    className="bt-input"
                    value={intakeForm.trainCmd}
                    onChange={(e) => setIntakeForm((prev) => ({ ...prev, trainCmd: e.target.value }))}
                    placeholder="python train.py --batch_size 16"
                  />
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                  <span>评测命令（可选）</span>
                  <input
                    type="text"
                    className="bt-input"
                    value={intakeForm.evalCmd}
                    onChange={(e) => setIntakeForm((prev) => ({ ...prev, evalCmd: e.target.value }))}
                    placeholder="python eval.py"
                  />
                </label>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 4 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                  <span>目标阶段</span>
                  <select
                    className="bt-input"
                    style={{ width: 'auto', padding: '4px 8px' }}
                    value={intakeForm.goalStage}
                    onChange={(e) => setIntakeForm((prev) => ({ ...prev, goalStage: e.target.value }))}
                  >
                    <option value="survey_and_plan">文献调研与方案设计</option>
                    <option value="code_and_sanity">代码改造与理智自检</option>
                    <option value="full_experiment">完整实验与对比战报</option>
                  </select>
                </label>
                <button
                  type="button"
                  className="bt-send bt-soft-sm"
                  disabled={!intakeForm.goal.trim() || busy}
                  onClick={() => void submitIntake()}
                >
                  {busy ? '提交中…' : '确认并开始派单'}
                </button>
              </div>
            </div>
          )}
        </div>
      </LabBorderBeam>
    );
  }

  if (widget.kind === 'approval') {
    const settled = widget.status !== 'pending';
    const cancelled = widget.status === 'cancelled';
    const rejected = settled && !cancelled && (widget.answer || '').includes('拒绝');
    let parsed: {
      tool?: string;
      category?: string;
      categoryLabel?: string;
      risk?: string;
      path?: string;
      command?: string;
      preview?: string;
      botName?: string;
    } = {};
    try {
      if (widget.rawJson) parsed = JSON.parse(widget.rawJson);
    } catch {
      parsed = {};
    }
    const isHighRisk = parsed.risk === 'high';
    return (
      <LabBorderBeam active={!settled} size="sm" borderRadius={14}>
        <div className={`bt-q dsb-apr-card ${settled ? 'is-settled' : 'is-pending'} ${isHighRisk ? 'is-high-risk' : ''}`}>
          <div className="bt-q-head">
            {settled ? (
              <span className={`bt-q-dot ${rejected || cancelled ? 'is-danger' : 'is-done'}`} />
            ) : (
              <LabThinkingOrb state="listening" size={20} color={isHighRisk ? '#ef4444' : '#f59e0b'} />
            )}
            <span className="bt-q-title">{widget.title || '操作审批'}</span>
            {isHighRisk ? (
              <span className="dsb-apr-risk is-high">高危操作</span>
            ) : (
              <span className="dsb-apr-risk is-med">写入审批</span>
            )}
            <span className="bt-tag">{cancelled ? '已中断' : settled ? '已处理' : '待批准'}</span>
          </div>
          {widget.prompt && <p className="bt-q-prompt">{widget.prompt}</p>}
          {(parsed.command || parsed.path) && (
            <div className="dsb-apr-detail">
              {parsed.command ? (
                <pre className="dsb-apr-code">$ {parsed.command}</pre>
              ) : null}
              {parsed.path ? (
                <div className="dsb-apr-path">
                  <span className="dsb-apr-path-lbl">目标路径</span>
                  <code>{parsed.path}</code>
                </div>
              ) : null}
              {parsed.preview ? (
                <pre className="dsb-apr-preview">{parsed.preview}</pre>
              ) : null}
            </div>
          )}
          {settled ? (
            <div className={`bt-q-settled-ans ${rejected || cancelled ? 'is-rejected' : ''}`}>
              {widget.answer || (cancelled ? '已中断' : '已处理')}
            </div>
          ) : (
            <div className="dsb-apr-actions">
              <LabTactileButton
                variant="primary"
                size="sm"
                disabled={busy}
                onClick={() => void submit('approve_once')}
              >
                {busy ? '提交中…' : '批准本次'}
              </LabTactileButton>
              <LabTactileButton
                variant="neutral"
                size="sm"
                disabled={busy}
                title="本次对话中同类操作不再重复询问"
                onClick={() => void submit('approve_session')}
              >
                本会话同类免批
              </LabTactileButton>
              <LabTactileButton
                variant="danger"
                size="sm"
                disabled={busy}
                onClick={() => void submit('reject')}
              >
                拒绝
              </LabTactileButton>
            </div>
          )}
        </div>
      </LabBorderBeam>
    );
  }

  if (widget.kind === 'ask_user' || widget.kind === 'secret') {
    const settled = widget.status !== 'pending';
    return (
      <LabBorderBeam active={!settled} size="sm" borderRadius={14}>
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
