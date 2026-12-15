import { useEffect, useState } from 'react';
import type { IntakeSubmission, LabProject } from '@cbct/shared';
import { RxSelect } from '../../ui/Primitives';

interface LabIntakePanelProps {
  project: LabProject;
  busy: boolean;
  onSubmit: (input: IntakeSubmission) => Promise<void>;
  onConfirm: () => Promise<void>;
}

const STOP_STAGE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'kickoff', label: '仅调研（kickoff）' },
  { value: 'debate', label: '仅调研与方案设计（debate）' },
  { value: 'sanity', label: '推进到真实自检（sanity）' },
  { value: 'run', label: '推进到真实实测（run）' },
  { value: 'report', label: '完整战报（report）' },
];

function splitPaths(raw: string): string[] {
  return raw
    .split(/[\n,，;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function LabIntakePanel({ project, busy, onSubmit, onConfirm }: LabIntakePanelProps) {
  const intake = project.intake;
  const [goalPain, setGoalPain] = useState('');
  const [repoPath, setRepoPath] = useState('');
  const [trainCommand, setTrainCommand] = useState('');
  const [evalCommand, setEvalCommand] = useState('');
  const [mutableText, setMutableText] = useState('');
  const [frozenText, setFrozenText] = useState('');
  const [baselinePapers, setBaselinePapers] = useState('');
  const [primaryMetric, setPrimaryMetric] = useState('');
  const [higherText, setHigherText] = useState('');
  const [targetStopStage, setTargetStopStage] = useState('report');
  const [notes, setNotes] = useState('');

  useEffect(() => {
    const src = project.intake;
    setGoalPain(src.goalPain || project.goal || '');
    setRepoPath(src.repoPath || project.repoPath || '');
    setTrainCommand(src.trainCommand || '');
    setEvalCommand(src.evalCommand || '');
    const mp = src.mutablePaths?.length ? src.mutablePaths : project.mutablePaths;
    const fp = src.frozenPaths?.length ? src.frozenPaths : project.frozenPaths;
    setMutableText((mp || []).join(', '));
    setFrozenText((fp || []).join(', '));
    setBaselinePapers(src.baselinePapers || '');
    setPrimaryMetric(src.primaryMetric || '');
    setHigherText(src.higherIsBetter === true ? 'higher' : src.higherIsBetter === false ? 'lower' : '');
    setTargetStopStage(src.targetStopStage || 'report');
    setNotes(src.notes || '');
  }, [project.id, project.goal, project.repoPath, project.mutablePaths, project.frozenPaths, intake.updatedAt]);

  const handleSave = async () => {
    const payload: IntakeSubmission = {
      goalPain: goalPain.trim(),
      repoPath: repoPath.trim(),
      trainCommand: trainCommand.trim(),
      evalCommand: evalCommand.trim(),
      mutablePaths: splitPaths(mutableText),
      frozenPaths: splitPaths(frozenText),
      baselinePapers: baselinePapers.trim(),
      primaryMetric: primaryMetric.trim(),
      targetStopStage,
      notes: notes.trim(),
    };
    if (higherText === 'higher') payload.higherIsBetter = true;
    if (higherText === 'lower') payload.higherIsBetter = false;
    await onSubmit(payload);
  };

  const isWaitingConfig = project.status === 'waiting_config';
  const briefReady = Boolean(intake.briefMarkdown);
  const canConfirm = project.stage === 'intake' && !intake.confirmed && briefReady;

  return (
    <section className="ar-intake-panel" aria-label="立项访谈">
      <div className="ar-intake-head">
        <div>
          <strong>Chief · 立项访谈</strong>
          <p className="ar-muted">
            {intake.confirmed
              ? '立项简报已确认。实验前如缺少真实仓库或训练/评测命令，流程会停在「仅调研与方案设计」并提示补充。'
              : '请回答以下结构化澄清问题（也可在底部输入框直接回复，如「仓库: /path」「训练命令: ...」）。生成简报并明确点击确认前，不会派单调研或生成实验分支。'}
          </p>
        </div>
        <span className={`ar-pill ${intake.confirmed ? 'is-good' : briefReady ? 'is-warn' : 'is-neutral'}`}>
          {intake.confirmed ? '已确认立项' : briefReady ? '待确认简报' : '待补充信息'}
        </span>
      </div>

      <div className="ar-intake-grid">
        <div className="ar-field ar-intake-span-2">
          <label htmlFor="lab-intake-goal">① 课题目标与痛点</label>
          <textarea
            id="lab-intake-goal"
            className="ar-textarea"
            rows={3}
            value={goalPain}
            onChange={(e) => setGoalPain(e.target.value)}
            placeholder="这项研究要解决什么问题、当前方法的核心痛点是什么？"
          />
        </div>
        <div className="ar-field">
          <label htmlFor="lab-intake-repo">② 本地代码仓库路径</label>
          <input
            id="lab-intake-repo"
            className="ar-input ar-mono"
            value={repoPath}
            onChange={(e) => setRepoPath(e.target.value)}
            placeholder="/path/to/real/repo"
          />
        </div>
        <div className="ar-field">
          <label htmlFor="lab-intake-metric">⑤ 核心指标名称</label>
          <input
            id="lab-intake-metric"
            className="ar-input ar-mono"
            value={primaryMetric}
            onChange={(e) => setPrimaryMetric(e.target.value)}
            placeholder="需与评测输出 metrics 键一致，如 PSNR (dB) / MSE"
          />
        </div>
        <div className="ar-field">
          <label htmlFor="lab-intake-train">② 训练命令</label>
          <input
            id="lab-intake-train"
            className="ar-input ar-mono"
            value={trainCommand}
            onChange={(e) => setTrainCommand(e.target.value)}
            placeholder="在仓库根目录执行；注入 READX_STAGE / READX_METRICS_OUT"
          />
        </div>
        <div className="ar-field">
          <label htmlFor="lab-intake-eval">② 评测命令</label>
          <input
            id="lab-intake-eval"
            className="ar-input ar-mono"
            value={evalCommand}
            onChange={(e) => setEvalCommand(e.target.value)}
            placeholder="将指标 JSON 写入 READX_METRICS_OUT 指定的文件"
          />
        </div>
        <div className="ar-field">
          <label htmlFor="lab-intake-mutable">可变区路径（可选，逗号分隔）</label>
          <input
            id="lab-intake-mutable"
            className="ar-input ar-mono"
            value={mutableText}
            onChange={(e) => setMutableText(e.target.value)}
            placeholder="train.py, models/, losses/"
          />
        </div>
        <div className="ar-field">
          <label htmlFor="lab-intake-frozen">冻结区路径（可选，逗号分隔）</label>
          <input
            id="lab-intake-frozen"
            className="ar-input ar-mono"
            value={frozenText}
            onChange={(e) => setFrozenText(e.target.value)}
            placeholder="eval.py, metrics.py, splits/"
          />
        </div>
        <div className="ar-field">
          <label htmlFor="lab-intake-direction">⑤ 指标方向</label>
          <RxSelect
            id="lab-intake-direction"
            className="ar-select"
            value={higherText}
            onChange={(e) => setHigherText(e.target.value)}
          >
            <option value="">请选择…</option>
            <option value="higher">越高越好 ↑</option>
            <option value="lower">越低越好 ↓</option>
          </RxSelect>
        </div>
        <div className="ar-field">
          <label htmlFor="lab-intake-stop">⑥ 目标止步阶段</label>
          <RxSelect
            id="lab-intake-stop"
            className="ar-select"
            value={targetStopStage}
            onChange={(e) => setTargetStopStage(e.target.value)}
          >
            {STOP_STAGE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </RxSelect>
        </div>
        <div className="ar-field ar-intake-span-2">
          <label htmlFor="lab-intake-papers">④ 基准论文</label>
          <textarea
            id="lab-intake-papers"
            className="ar-textarea"
            rows={2}
            value={baselinePapers}
            onChange={(e) => setBaselinePapers(e.target.value)}
            placeholder="论文标题、方法或 DOI/arXiv 编号"
          />
        </div>
        <div className="ar-field ar-intake-span-2">
          <label htmlFor="lab-intake-notes">补充说明（可选）</label>
          <textarea
            id="lab-intake-notes"
            className="ar-textarea"
            rows={2}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </div>
      </div>

      <div className="ar-intake-actions">
        <button type="button" className="ar-btn ar-btn-primary ar-btn-sm" disabled={busy} onClick={() => void handleSave()}>
          {busy ? '保存中…' : briefReady ? '更新立项确认简报' : '保存并生成《立项确认简报》'}
        </button>
        {canConfirm && (
          <button type="button" className="ar-btn ar-btn-primary ar-btn-sm" disabled={busy} onClick={() => void onConfirm()}>
            确认立项并启动调研
          </button>
        )}
        {isWaitingConfig && (
          <span className="ar-muted">已确认立项；补充/修正配置并保存后，请点击顶栏「继续」重新推进。</span>
        )}
      </div>

      {briefReady && (
        <div className="ar-intake-brief">
          <div className="ar-subcard-head">
            <strong>《立项确认简报》</strong>
            {canConfirm && <span className="ar-muted">请核对后点击「确认立项并启动调研」</span>}
          </div>
          <pre className="ar-intake-brief-md">{intake.briefMarkdown}</pre>
        </div>
      )}
    </section>
  );
}
