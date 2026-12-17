import { useState } from 'react';
import type {
  DSExecutionPlan,
  DSExecutionPlanStep,
  DSExperimentSpecSummary,
  DSWidgetCard,
} from '@cbct/shared';
import { api } from '../../../../api/client';

function normalizeStepStatus(raw?: string): 'pending' | 'in_progress' | 'completed' | 'error' {
  const s = (raw || '').trim().toLowerCase();
  if (s === 'in_progress' || s === 'in-progress' || s === 'running' || s === 'active' || s === 'working') {
    return 'in_progress';
  }
  if (s === 'completed' || s === 'complete' || s === 'done' || s === 'ok' || s === 'passed') {
    return 'completed';
  }
  if (s === 'error' || s === 'failed' || s === 'blocked') {
    return 'error';
  }
  return 'pending';
}

function StepStatusIcon({
  status,
  paused,
}: {
  status: 'pending' | 'in_progress' | 'completed' | 'error';
  paused?: boolean;
}) {
  if (status === 'in_progress') {
    return (
      <span
        className={`dsb-exec-plan-quad ${paused ? 'is-paused' : ''}`}
        aria-label={paused ? '已暂停' : '执行中'}
      >
        <i />
        <i />
        <i />
        <i />
      </span>
    );
  }
  if (status === 'completed') {
    return (
      <span className="dsb-exec-plan-icon is-completed" aria-label="已完成">
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.35" opacity="0.55" />
          <path
            d="M5.1 8.2l2 2 3.8-4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </span>
    );
  }
  if (status === 'error') {
    return (
      <span className="dsb-exec-plan-icon is-error" aria-label="异常">
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.35" />
          <path d="M8 5v3.5M8 11h.01" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </span>
    );
  }
  return (
    <span className="dsb-exec-plan-icon is-pending" aria-label="待执行">
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.35" />
      </svg>
    </span>
  );
}

export function ExecutionPlanCard({
  widget,
  paused = false,
  onOpenWorkspaceFile,
}: {
  widget: DSWidgetCard;
  paused?: boolean;
  onOpenWorkspaceFile?: (filePath: string) => void;
}) {
  let parsed: DSExecutionPlan | null = null;
  if (widget.rawJson) {
    try {
      parsed = JSON.parse(widget.rawJson) as DSExecutionPlan;
    } catch {
      parsed = null;
    }
  }

  const steps: DSExecutionPlanStep[] = parsed?.steps?.length
    ? parsed.steps
    : (widget.steps ?? []).map((s, idx) => ({
        id: `step-${idx + 1}`,
        title: s.title,
        status: s.status,
        detail: s.detail,
      }));

  if (!steps.length) return null;

  const isCancelled = paused || widget.status === 'cancelled';
  const sourcePath = parsed?.sourcePath || '';

  return (
    <div className="dsb-exec-plan-card" role="list" aria-label={parsed?.title || widget.title || '实验计划'}>
      {steps.map((step, idx) => {
        const st = normalizeStepStatus(step.status);
        return (
          <div
            key={step.id || idx}
            role="listitem"
            className={`dsb-exec-plan-row is-${st}`}
          >
            <StepStatusIcon status={st} paused={isCancelled} />
            <div className="dsb-exec-plan-text-col">
              <span className="dsb-exec-plan-title">{step.title}</span>
              {step.detail ? <span className="dsb-exec-plan-detail">{step.detail}</span> : null}
            </div>
          </div>
        );
      })}
      {sourcePath && onOpenWorkspaceFile ? (
        <div className="dsb-exec-plan-foot">
          <button
            type="button"
            className="dsb-exec-plan-src-btn"
            onClick={() => onOpenWorkspaceFile(sourcePath)}
            title={`查看依据的实验方案 (${sourcePath})`}
          >
            依据方案：{sourcePath} ›
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function ExperimentSpecCard({
  widget,
  groupId,
  onOpenWorkspaceFile,
}: {
  widget: DSWidgetCard;
  groupId?: string;
  onOpenWorkspaceFile?: (filePath: string) => void;
}) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const [fullContent, setFullContent] = useState<string>('');
  const [loading, setLoading] = useState(false);

  let spec: DSExperimentSpecSummary = {
    path: 'plan/experiment_plan.md',
    title: widget.title || '实验方案白皮书',
    positioning: widget.prompt || '',
  };
  if (widget.rawJson) {
    try {
      const parsed = JSON.parse(widget.rawJson) as Partial<DSExperimentSpecSummary>;
      spec = {
        ...spec,
        ...parsed,
        path: parsed.path || spec.path,
        title: parsed.title || spec.title,
      };
    } catch {
      /* ignore */
    }
  }

  const togglePreview = async () => {
    const next = !previewOpen;
    setPreviewOpen(next);
    if (next && !fullContent && groupId) {
      setLoading(true);
      try {
        const res = await api.researchbotReadFile(groupId, spec.path);
        setFullContent(res.content || '');
      } catch {
        setFullContent('（无法读取文件预览，请点击右侧按钮在工作区打开）');
      } finally {
        setLoading(false);
      }
    }
  };

  return (
    <div className="dsb-exp-spec-card">
      <div className="dsb-exp-spec-head">
        <div className="dsb-exp-spec-title-wrap">
          <span className="dsb-exp-spec-badge">实验方案白皮书</span>
          <strong className="dsb-exp-spec-title">{spec.title}</strong>
        </div>
        <span className="dsb-exp-spec-path">{spec.path}</span>
      </div>

      {spec.positioning ? <p className="dsb-exp-spec-pos">{spec.positioning}</p> : null}

      {spec.hypothesis ? (
        <div className="dsb-exp-spec-hyp">
          <strong>核心科学假设：</strong>
          <span>{spec.hypothesis}</span>
        </div>
      ) : null}

      {spec.sections?.length ? (
        <div className="dsb-exp-spec-tags">
          {spec.sections.map((sec, idx) => (
            <span key={idx} className="dsb-exp-spec-tag">
              {sec}
            </span>
          ))}
        </div>
      ) : null}

      {spec.stepPreview?.length ? (
        <div className="dsb-exp-spec-steps">
          <div className="dsb-exp-spec-steps-hd">工程落地步骤预览（供 @Engineer 逐步执行）</div>
          <ol>
            {spec.stepPreview.slice(0, 5).map((st, idx) => (
              <li key={idx}>{st}</li>
            ))}
          </ol>
        </div>
      ) : null}

      <div className="dsb-exp-spec-actions">
        {groupId ? (
          <button type="button" className="bt-soft bt-soft-sm" onClick={() => void togglePreview()}>
            {previewOpen ? '收起方案预览' : '展开白皮书预览'}
          </button>
        ) : null}
        {onOpenWorkspaceFile ? (
          <button
            type="button"
            className="bt-send bt-soft-sm"
            onClick={() => onOpenWorkspaceFile(spec.path)}
          >
            在工作区打开全文 ›
          </button>
        ) : null}
      </div>

      {previewOpen ? (
        <pre className="dsb-exp-spec-preview">
          {loading ? '正在读取实验方案全文…' : fullContent || '（暂无内容）'}
        </pre>
      ) : null}
    </div>
  );
}
