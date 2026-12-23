import { useEffect, useState } from 'react';
import { api } from '../../api/client';

/**
 * Feature #8: 模拟审稿 & Rebuttal 作战室（LaTeX Studio × Mail × 书库）
 */
export function ReviewRebuttalModal({
  open,
  onClose,
  initialMode = 'review',
  latexProjectId,
  latexFile,
  initialMailId,
  initialReviewText,
  onJumpLatexLine,
}: {
  open: boolean;
  onClose: () => void;
  initialMode?: 'review' | 'rebuttal';
  latexProjectId?: string;
  latexFile?: string;
  initialMailId?: string;
  initialReviewText?: string;
  onJumpLatexLine?: (line: number) => void;
}) {
  const [mode, setMode] = useState<'review' | 'rebuttal'>(initialMode);
  const [projects, setProjects] = useState<Array<{ id: string; title: string; mainFile?: string }>>([]);
  const [projId, setProjId] = useState(latexProjectId || '');
  const [file, setFile] = useState(latexFile || '');
  const [venue, setVenue] = useState('CVPR / MICCAI / NeurIPS');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // Review state
  const [reviewData, setReviewData] = useState<{
    metaSummary?: string;
    reviewers?: Array<{
      name: string;
      score: number;
      confidence: number;
      strengths: string[];
      issues: Array<{ line: number; severity: string; issue: string; suggestion: string }>;
    }>;
  } | null>(null);

  // Rebuttal state
  const [reviewText, setReviewText] = useState(initialReviewText || '');
  const [paperTitle, setPaperTitle] = useState('');
  const [supportingRefs, setSupportingRefs] = useState<Array<{ key: string; title: string; authors: string; year: number; venue: string }>>([]);
  const [rebuttalData, setRebuttalData] = useState<{
    points?: Array<{ id: string; reviewer: string; severity: string; summary: string; strategy: string; responseEn: string; citedDocs?: string[] }>;
    fullRebuttalMarkdown?: string;
  } | null>(null);

  useEffect(() => {
    if (!open) return;
    setMode(initialMode);
    if (latexProjectId) setProjId(latexProjectId);
    if (latexFile) setFile(latexFile);
    if (initialReviewText) setReviewText(initialReviewText);
    void api.latexProjects().then((r) => {
      const list = (r.projects || []) as Array<{ id: string; title: string; mainFile?: string }>;
      setProjects(list);
      if (!projId && !latexProjectId && list[0]) setProjId(list[0].id);
    }).catch(() => {});
  }, [open, initialMode, latexProjectId, latexFile, initialReviewText]);

  if (!open) return null;

  const runSimulateReview = async () => {
    if (!projId) {
      setError('请先选择一个 LaTeX 工程');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const res = await api.latexSimulateReview(projId, { file: file.trim() || undefined, venue });
      setReviewData(res.review);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  const runRebuttal = async () => {
    if (!reviewText.trim() && !initialMailId) {
      setError('请粘贴审稿意见文本，或从邮箱邮件直接发起');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const res = await api.rebuttalGenerate({
        mailId: initialMailId,
        reviewText: reviewText.trim(),
        venue,
        paperTitle,
      });
      setSupportingRefs(res.supportingRefs || []);
      setRebuttalData(res.rebuttal);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="rx-sp-modal-backdrop" role="dialog" aria-modal="true" aria-label="模拟审稿与 Rebuttal 作战室" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="rx-sp-card rx-sp-modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="rx-sp-modal-head">
          <div>
            <strong style={{ fontSize: 15 }}>模拟审稿 & Rebuttal 作战室</strong>
            <div style={{ fontSize: 12, opacity: 0.7 }}>3 位风格化审稿人带行号诊断 · 联动书库佐证起草逐条 Rebuttal</div>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" className={`rx-sp-btn${mode === 'review' ? ' is-primary' : ''}`} onClick={() => setMode('review')}>模拟审稿</button>
            <button type="button" className={`rx-sp-btn${mode === 'rebuttal' ? ' is-primary' : ''}`} onClick={() => setMode('rebuttal')}>Rebuttal 作战室</button>
            <button type="button" className="rx-sp-btn" onClick={onClose}>关闭</button>
          </div>
        </div>

        <div className="rx-sp-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {error ? <div style={{ color: '#dc2626', fontSize: 12.5 }}>{error}</div> : null}

          {mode === 'review' ? (
            <>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <select className="rx-sp-input" style={{ width: 220 }} value={projId} onChange={(e) => setProjId(e.target.value)}>
                  {projects.length === 0 ? <option value="">暂无 LaTeX 工程</option> : null}
                  {projects.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
                </select>
                <input className="rx-sp-input" style={{ width: 160 }} value={file} onChange={(e) => setFile(e.target.value)} placeholder="源码文件（默认 main.tex）" />
                <input className="rx-sp-input" style={{ width: 190 }} value={venue} onChange={(e) => setVenue(e.target.value)} placeholder="目标会议" />
                <button type="button" className="rx-sp-btn is-primary" onClick={() => void runSimulateReview()} disabled={loading}>
                  {loading ? '审稿委员会评审中…' : '开始 3 角色模拟审稿'}
                </button>
              </div>

              {reviewData ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  {reviewData.metaSummary ? (
                    <div className="rx-sp-card" style={{ padding: '10px 14px', fontSize: 13 }}>
                      <strong>Meta-Review 总评：</strong>{reviewData.metaSummary}
                    </div>
                  ) : null}
                  {(reviewData.reviewers || []).map((rev, idx) => (
                    <div key={idx} className="rx-sp-card" style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                        <strong>{rev.name}</strong>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <span className="rx-sp-chip">评分 {rev.score}/10</span>
                          <span className="rx-sp-chip">信心 {rev.confidence}/5</span>
                        </div>
                      </div>
                      {rev.strengths?.length ? (
                        <div style={{ fontSize: 12.5, opacity: 0.85 }}>
                          <strong>亮点：</strong>{rev.strengths.join('；')}
                        </div>
                      ) : null}
                      {(rev.issues || []).map((iss, j) => (
                        <div key={j} style={{ padding: '8px 10px', borderRadius: 9, border: '1px solid var(--border, rgba(17,17,19,0.1))', fontSize: 12.5 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                            <span className="rx-sp-chip" style={{ fontWeight: 600 }}>{iss.severity}</span>
                            {iss.line > 0 ? (
                              <button
                                type="button"
                                className="rx-page-cite-btn"
                                onClick={() => { onJumpLatexLine?.(iss.line); onClose(); }}
                              >
                                L{iss.line}
                              </button>
                            ) : null}
                            <strong>{iss.issue}</strong>
                          </div>
                          <div style={{ opacity: 0.84, lineHeight: 1.55 }}>建议：{iss.suggestion}</div>
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              ) : null}
            </>
          ) : (
            <>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <input className="rx-sp-input" style={{ flex: '1 1 220px' }} value={paperTitle} onChange={(e) => setPaperTitle(e.target.value)} placeholder="投稿论文标题（可选）" />
                <input className="rx-sp-input" style={{ width: 190 }} value={venue} onChange={(e) => setVenue(e.target.value)} placeholder="会议/期刊" />
                <button type="button" className="rx-sp-btn is-primary" onClick={() => void runRebuttal()} disabled={loading}>
                  {loading ? '拆解审稿点并检索书库佐证…' : '生成逐条 Rebuttal 草稿'}
                </button>
              </div>
              <textarea
                className="rx-sp-textarea"
                value={reviewText}
                onChange={(e) => setReviewText(e.target.value)}
                placeholder="粘贴 Reviewer 审稿邮件全文，或直接从「邮箱」界面点击「转入 Rebuttal 作战室」自动导入…"
              />

              {supportingRefs.length > 0 ? (
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 6 }}>自动从本地书库匹配的佐证文献</div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {supportingRefs.map((ref) => (
                      <span key={ref.key} className="rx-sp-chip">{ref.title} ({ref.year || 'N/A'})</span>
                    ))}
                  </div>
                </div>
              ) : null}

              {rebuttalData?.points?.length ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {rebuttalData.points.map((pt, i) => (
                    <div key={i} className="rx-sp-card" style={{ padding: '10px 14px', fontSize: 12.5 }}>
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 4 }}>
                        <span className="rx-sp-chip">{pt.id || `P${i + 1}`}</span>
                        <span className="rx-sp-chip">{pt.severity}</span>
                        <strong>{pt.summary}</strong>
                      </div>
                      <div style={{ opacity: 0.78, marginBottom: 6 }}>策略：{pt.strategy}</div>
                      <div style={{ padding: '8px 10px', borderRadius: 8, background: 'rgba(128,128,136,0.08)', whiteSpace: 'pre-wrap', lineHeight: 1.55 }}>
                        {pt.responseEn}
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}

              {rebuttalData?.fullRebuttalMarkdown ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong style={{ fontSize: 13 }}>完整 Rebuttal 汇总草稿</strong>
                    <button type="button" className="rx-sp-btn" onClick={() => void navigator.clipboard?.writeText(rebuttalData.fullRebuttalMarkdown || '')}>
                      复制全文
                    </button>
                  </div>
                  <textarea className="rx-sp-textarea" style={{ minHeight: 200 }} readOnly value={rebuttalData.fullRebuttalMarkdown} />
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
