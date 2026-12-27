import { useEffect, useState } from 'react';
import type { DSGroup, DocumentSummary } from '@cbct/shared';
import { api } from '../../api/client';
import { Icon } from '../ui/Icon';

export interface DispatchToLabContext {
  docKey: string;
  title: string;
  authors?: string[];
  year?: number | null;
  venue?: string;
  doi?: string;
  page?: number;
  excerpt?: string;
  formulaLatex?: string;
  annotationText?: string;
  repoUrl?: string;
}

export function DispatchToLabModal({
  open,
  context,
  selectedDoc,
  onClose,
}: {
  open: boolean;
  context: DispatchToLabContext | null;
  selectedDoc?: DocumentSummary | null;
  onClose: () => void;
}) {
  const [groups, setGroups] = useState<DSGroup[]>([]);
  const [loading, setLoading] = useState(false);
  const [targetGroupId, setTargetGroupId] = useState<string>('new');
  const [newGroupName, setNewGroupName] = useState('');
  const [taskKind, setTaskKind] = useState<'reproduce' | 'baseline_compare' | 'deep_analysis'>('reproduce');
  const [repoUrl, setRepoUrl] = useState('');
  const [customNote, setCustomNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [dispatched, setDispatched] = useState<{ groupId: string; groupName: string; targetRole: string } | null>(null);

  const effectiveTitle = context?.title || selectedDoc?.title || context?.docKey || '';
  const effectiveKey = context?.docKey || selectedDoc?.key || '';

  useEffect(() => {
    if (!open) return;
    setDispatched(null);
    setError('');
    setRepoUrl(context?.repoUrl || '');
    setNewGroupName(effectiveTitle ? `复现 · ${effectiveTitle.slice(0, 22)}` : '论文复现与对比课题');
    setLoading(true);
    api
      .researchbotState()
      .then((snap) => {
        const list = (snap.groups ?? []).filter((g) => !g.hidden);
        setGroups(list);
        setTargetGroupId(list[0]?.id ?? 'new');
      })
      .catch(() => {
        setGroups([]);
        setTargetGroupId('new');
      })
      .finally(() => setLoading(false));
  }, [open, effectiveTitle, context?.repoUrl]);

  if (!open || !effectiveKey) return null;

  const handleDispatch = async () => {
    setSubmitting(true);
    setError('');
    try {
      const targetRole =
        taskKind === 'reproduce' ? 'engineer' : taskKind === 'baseline_compare' ? 'scout' : 'chief';
      const res = await api.researchbotDispatchPaper(targetGroupId, {
        docKey: effectiveKey,
        title: effectiveTitle,
        authors: context?.authors ?? selectedDoc?.authors ?? [],
        year: context?.year ?? selectedDoc?.year ?? null,
        venue: context?.venue ?? '',
        doi: context?.doi ?? '',
        page: context?.page,
        excerpt: context?.excerpt,
        formulaLatex: context?.formulaLatex,
        annotationText: context?.annotationText,
        repoUrl: repoUrl.trim() || undefined,
        taskKind,
        targetRole,
        customNote: customNote.trim() || undefined,
        groupName: targetGroupId === 'new' ? newGroupName.trim() || undefined : undefined,
      });
      setDispatched({
        groupId: res.groupId,
        groupName: res.groupName,
        targetRole: res.targetRole,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : '派发失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1300,
        background: 'rgba(15, 23, 42, 0.45)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
      }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-label="派发给 ReadX Lab"
        style={{
          width: 'min(520px, 94vw)',
          background: 'var(--bg-elevated, #ffffff)',
          color: 'var(--text-primary, #0f172a)',
          border: '1px solid var(--border-subtle, #e2e8f0)',
          borderRadius: 14,
          boxShadow: '0 24px 60px rgba(15,23,42,0.22)',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '14px 18px',
            borderBottom: '1px solid var(--border-subtle, #e2e8f0)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Icon name="send" size={15} />
            <strong style={{ fontSize: 15 }}>派发给 ReadX Lab</strong>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            style={{ border: 0, background: 'transparent', fontSize: 18, cursor: 'pointer', color: 'inherit' }}
          >
            ×
          </button>
        </div>

        <div style={{ padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 10,
              background: 'var(--bg-subtle, rgba(148,163,184,0.08))',
              fontSize: 12.5,
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
            }}
          >
            <strong>{effectiveTitle}</strong>
            {context?.page ? <span style={{ opacity: 0.72 }}>来源：第 {context.page} 页</span> : null}
            {context?.formulaLatex ? (
              <code style={{ fontSize: 11.5, opacity: 0.85, wordBreak: 'break-all' }}>
                {context.formulaLatex.slice(0, 140)}
              </code>
            ) : null}
            {context?.excerpt ? (
              <span style={{ opacity: 0.78 }}>{context.excerpt.slice(0, 140)}</span>
            ) : null}
          </div>

          {dispatched ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: '6px 0' }}>
              <div style={{ fontSize: 13, color: '#15803d' }}>
                已写入课题群「{dispatched.groupName}」种子文献并唤醒 @{dispatched.targetRole} 开始执行。
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button
                  type="button"
                  onClick={onClose}
                  style={{
                    height: 34,
                    padding: '0 14px',
                    borderRadius: 8,
                    border: '1px solid var(--border-subtle, #cbd5e1)',
                    background: 'transparent',
                    color: 'inherit',
                    cursor: 'pointer',
                  }}
                >
                  留在阅读器
                </button>
                <button
                  type="button"
                  onClick={() => {
                    window.dispatchEvent(
                      new CustomEvent('readx:open-lab-group', {
                        detail: { groupId: dispatched.groupId },
                      }),
                    );
                    onClose();
                  }}
                  style={{
                    height: 34,
                    padding: '0 14px',
                    borderRadius: 8,
                    border: 0,
                    background: '#2563eb',
                    color: '#ffffff',
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  前往 ReadX Lab 查看
                </button>
              </div>
            </div>
          ) : (
            <>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12.5 }}>
                <span style={{ fontWeight: 600 }}>目标课题群</span>
                <select
                  value={targetGroupId}
                  disabled={loading}
                  onChange={(e) => setTargetGroupId(e.target.value)}
                  style={{
                    height: 34,
                    padding: '0 10px',
                    borderRadius: 8,
                    border: '1px solid var(--border-subtle, #cbd5e1)',
                    background: 'var(--bg-elevated, #ffffff)',
                    color: 'inherit',
                  }}
                >
                  {groups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}（{g.members.length} 成员）
                    </option>
                  ))}
                  <option value="new">+ 新建独立课题群</option>
                </select>
              </label>

              {targetGroupId === 'new' && (
                <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12.5 }}>
                  <span style={{ fontWeight: 600 }}>新课题群名称</span>
                  <input
                    type="text"
                    value={newGroupName}
                    onChange={(e) => setNewGroupName(e.target.value)}
                    style={{
                      height: 34,
                      padding: '0 10px',
                      borderRadius: 8,
                      border: '1px solid var(--border-subtle, #cbd5e1)',
                      background: 'transparent',
                      color: 'inherit',
                    }}
                  />
                </label>
              )}

              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12.5 }}>
                <span style={{ fontWeight: 600 }}>派发任务类型</span>
                <div style={{ display: 'flex', gap: 8 }}>
                  {(
                    [
                      ['reproduce', '代码复现 · Engineer'],
                      ['baseline_compare', '基线对比 · Scout'],
                      ['deep_analysis', '深度立项 · Chief'],
                    ] as const
                  ).map(([k, label]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setTaskKind(k)}
                      style={{
                        flex: 1,
                        height: 34,
                        borderRadius: 8,
                        border:
                          taskKind === k
                            ? '1.5px solid #2563eb'
                            : '1px solid var(--border-subtle, #cbd5e1)',
                        background:
                          taskKind === k ? 'rgba(37,99,235,0.08)' : 'transparent',
                        color: taskKind === k ? '#2563eb' : 'inherit',
                        fontWeight: taskKind === k ? 600 : 500,
                        fontSize: 12,
                        cursor: 'pointer',
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12.5 }}>
                <span style={{ fontWeight: 600 }}>关联代码仓库（可选）</span>
                <input
                  type="text"
                  placeholder="https://github.com/..."
                  value={repoUrl}
                  onChange={(e) => setRepoUrl(e.target.value)}
                  style={{
                    height: 34,
                    padding: '0 10px',
                    borderRadius: 8,
                    border: '1px solid var(--border-subtle, #cbd5e1)',
                    background: 'transparent',
                    color: 'inherit',
                  }}
                />
              </label>

              <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12.5 }}>
                <span style={{ fontWeight: 600 }}>补充指令（可选）</span>
                <textarea
                  rows={2}
                  placeholder="例如：重点复现 Table 2 中的 Sparse-View 消融配置…"
                  value={customNote}
                  onChange={(e) => setCustomNote(e.target.value)}
                  style={{
                    padding: '8px 10px',
                    borderRadius: 8,
                    border: '1px solid var(--border-subtle, #cbd5e1)',
                    background: 'transparent',
                    color: 'inherit',
                    resize: 'vertical',
                    fontSize: 12.5,
                  }}
                />
              </label>

              {error && <div style={{ color: '#b91c1c', fontSize: 12.5 }}>{error}</div>}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
                <button
                  type="button"
                  onClick={onClose}
                  style={{
                    height: 34,
                    padding: '0 14px',
                    borderRadius: 8,
                    border: '1px solid var(--border-subtle, #cbd5e1)',
                    background: 'transparent',
                    color: 'inherit',
                    cursor: 'pointer',
                  }}
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void handleDispatch()}
                  style={{
                    height: 34,
                    padding: '0 16px',
                    borderRadius: 8,
                    border: 0,
                    background: '#2563eb',
                    color: '#ffffff',
                    fontWeight: 600,
                    cursor: 'pointer',
                    opacity: submitting ? 0.65 : 1,
                  }}
                >
                  {submitting ? '派发中…' : '立即派发'}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
