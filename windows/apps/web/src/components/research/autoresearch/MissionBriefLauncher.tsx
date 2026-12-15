import { useMemo, useRef, useState } from 'react';
import type {
  AutoResearchHardwareProfile,
  BotConfigState,
  CreateLabProjectInput,
  DocumentSummary,
} from '@cbct/shared';
import { BOT_META, BOT_ROLES_ORDER, formatHardwareSummary } from './types';

interface MissionBriefLauncherProps {
  documents: DocumentSummary[];
  hardware?: AutoResearchHardwareProfile;
  botsConfig?: BotConfigState | null;
  submitting: boolean;
  onCreate: (input: CreateLabProjectInput) => Promise<void>;
  onCancel?: () => void;
}

export function MissionBriefLauncher({
  documents,
  hardware,
  botsConfig,
  submitting,
  onCreate,
  onCancel,
}: MissionBriefLauncherProps) {
  const [goal, setGoal] = useState('');
  const [title, setTitle] = useState('');
  const [domain, setDomain] = useState('');
  const [seedKeys, setSeedKeys] = useState<string[]>([]);

  // @ 书库文献提及弹层
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const hw = formatHardwareSummary(hardware);

  const mentionCandidates = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.trim().toLowerCase();
    return documents
      .filter((doc) => !seedKeys.includes(doc.key))
      .filter((doc) => {
        if (!q) return true;
        return (
          doc.title.toLowerCase().includes(q) ||
          (doc.translatedTitle ?? '').toLowerCase().includes(q) ||
          doc.key.toLowerCase().includes(q)
        );
      })
      .slice(0, 8);
  }, [documents, mentionQuery, seedKeys]);

  const handleGoalChange = (next: string) => {
    setGoal(next);
    const el = textareaRef.current;
    const cursor = el ? el.selectionStart : next.length;
    const before = next.slice(0, cursor);
    const match = /@([^\s@]{0,30})$/.exec(before);
    if (match) {
      setMentionQuery(match[1] ?? '');
    } else {
      setMentionQuery(null);
    }
  };

  const insertSeedDoc = (doc: DocumentSummary) => {
    setSeedKeys((prev) => (prev.includes(doc.key) ? prev : [...prev, doc.key]));
    setGoal((prev) => prev.replace(/@([^\s@]{0,30})$/, '').trimEnd());
    setMentionQuery(null);
    textareaRef.current?.focus();
  };

  const removeSeedDoc = (key: string) => {
    setSeedKeys((prev) => prev.filter((k) => k !== key));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!goal.trim() || submitting) return;
    await onCreate({
      title: title.trim() || undefined,
      goal: goal.trim(),
      domain: domain.trim() || undefined,
      seedDocKeys: seedKeys,
    });
  };

  return (
    <div className="ar-launcher-shell">
      <form className="ar-launcher-card" onSubmit={handleSubmit}>
        <div className="ar-launcher-header">
          <div>
            <span className="ar-launcher-eyebrow">ReadX 科研协同工作台 · 6 角色受控协作</span>
            <h2>新建科研课题</h2>
            <p className="ar-launcher-sub">
              创建后先进入 Chief 主持的立项访谈，补充真实仓库、训练/评测命令与核心指标并确认简报后，才会派单调研与生成提案。拒绝编造指标，也不替代你写论文。
            </p>
          </div>
          <div className="ar-launcher-hw-badge" title={hw.tooltip}>
            {hw.label}
          </div>
        </div>

        <div className="ar-field">
          <label htmlFor="lab-goal-input">
            研究问题与目标
            <span className="ar-field-hint">输入 @ 可引用书库中已精读的种子文献</span>
          </label>
          <div className="ar-textarea-wrap">
            <textarea
              ref={textareaRef}
              id="lab-goal-input"
              className="ar-textarea"
              rows={4}
              value={goal}
              onChange={(e) => handleGoalChange(e.target.value)}
              placeholder="例如：在 CBCT 稀疏视角重建中，如何在不增加推理延迟的前提下抑制金属伪影？期望在保留边缘清晰度的同时提升 PSNR 与 SSIM……"
              required
            />
            {mentionQuery !== null && mentionCandidates.length > 0 && (
              <div className="ar-mention-popover" role="listbox" aria-label="选择书库种子文献">
                <div className="ar-mention-head">选择种子文献（回车或点击引用）</div>
                {mentionCandidates.map((doc) => (
                  <button
                    key={doc.key}
                    type="button"
                    className="ar-mention-item"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      insertSeedDoc(doc);
                    }}
                  >
                    <span className="ar-mention-title">{doc.translatedTitle || doc.title}</span>
                    <span className="ar-mention-meta">
                      {doc.year ?? ''} {doc.venue ? `· ${doc.venue}` : ''}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
          {seedKeys.length > 0 && (
            <div className="ar-seed-chips">
              {seedKeys.map((key) => {
                const doc = documents.find((d) => d.key === key);
                return (
                  <span key={key} className="ar-seed-chip">
                    <span className="ar-seed-chip-text">{doc?.translatedTitle || doc?.title || key}</span>
                    <button type="button" onClick={() => removeSeedDoc(key)} aria-label="移除种子文献">
                      ×
                    </button>
                  </span>
                );
              })}
            </div>
          )}
        </div>

        <div className="ar-grid-2">
          <div className="ar-field">
            <label htmlFor="lab-title-input">课题简称（可选）</label>
            <input
              id="lab-title-input"
              className="ar-input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="留空则按研究目标自动生成"
            />
          </div>
          <div className="ar-field">
            <label htmlFor="lab-domain-input">学科方向（可选）</label>
            <input
              id="lab-domain-input"
              className="ar-input"
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
              placeholder="例如：医学影像重建 / 多模态检索"
            />
          </div>
        </div>

        <div className="ar-launcher-roster">
          <div className="ar-roster-head">
            <span>本次课题组编排（6 位助手 · 硬编码物理权限边界）</span>
            {botsConfig && (
              <span className={`ar-pill ${botsConfig.crossFamilyOk ? 'is-good' : 'is-warn'}`}>
                {botsConfig.crossFamilyOk
                  ? '架构与审稿已跨模型家族 ✓'
                  : '建议为对抗审稿指定不同家族模型'}
              </span>
            )}
          </div>
          <div className="ar-roster-grid">
            {BOT_ROLES_ORDER.map((role) => {
              const meta = BOT_META[role];
              const route = botsConfig?.routes?.[role];
              return (
                <div key={role} className="ar-roster-chip" title={meta.permissionSummary}>
                  <span className="ar-bot-dot" style={{ background: meta.accentVar }} />
                  <div className="ar-roster-chip-body">
                    <strong>{meta.displayName}</strong>
                    <span className="ar-roster-route">
                      {meta.zeroToken
                        ? '零模型消耗 · 本机守护'
                        : route?.model || route?.backend || '跟随全局模型'}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="ar-launcher-actions">
          {onCancel && (
            <button type="button" className="ar-btn ar-btn-ghost" onClick={onCancel}>
              返回当前课题
            </button>
          )}
          <button type="submit" className="ar-btn ar-btn-primary" disabled={!goal.trim() || submitting}>
            {submitting ? '正在立项并唤醒课题组…' : '创建课题并开始立项'}
          </button>
        </div>
      </form>
    </div>
  );
}
