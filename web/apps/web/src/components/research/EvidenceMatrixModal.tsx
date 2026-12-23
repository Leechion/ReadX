import { useEffect, useState } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import { api } from '../../api/client';

interface EvidenceMatrixData {
  id: string;
  name: string;
  columns: string[];
  rows: Array<{
    documentKey: string;
    title: string;
    year?: number | null;
    venue?: string;
    cells: Record<string, { value: string; page?: number | null; quote?: string }>;
  }>;
  updatedAt: string;
}

const DEFAULT_COLS = ['核心方法', '数据集', '主要指标与结果', '时间/显存复杂度', '局限性'];

/**
 * Feature #3: 跨论文结构化证据矩阵（Evidence Matrix）
 * - 多选论文 + 自定义抽取列 -> AI 批量抽取带页码溯源的对比表
 * - 单元格页码徽章一键直跳原论文对应页
 * - 一键生成 LaTeX booktabs 表格并直接写入 LaTeX Studio 工程
 */
export function EvidenceMatrixModal({
  open,
  onClose,
  documents,
  onJumpToDocumentPage,
}: {
  open: boolean;
  onClose: () => void;
  documents: DocumentSummary[];
  onJumpToDocumentPage: (docKey: string, page?: number) => void;
}) {
  const [matrices, setMatrices] = useState<EvidenceMatrixData[]>([]);
  const [active, setActive] = useState<EvidenceMatrixData | null>(null);
  const [selectedDocs, setSelectedDocs] = useState<string[]>([]);
  const [columns, setColumns] = useState<string[]>(DEFAULT_COLS);
  const [newCol, setNewCol] = useState('');
  const [matrixName, setMatrixName] = useState('');
  const [extracting, setExtracting] = useState(false);
  const [error, setError] = useState('');

  const [latexCode, setLatexCode] = useState('');
  const [latexProjects, setLatexProjects] = useState<Array<{ id: string; title: string }>>([]);
  const [targetProjectId, setTargetProjectId] = useState('');
  const [exportMsg, setExportMsg] = useState('');

  useEffect(() => {
    if (!open) return;
    void api.evidenceMatrices().then((r) => {
      const list = r.matrices || [];
      setMatrices(list);
      if (!active && list[0]) setActive(list[0]);
    }).catch(() => {});
    void api.latexProjects().then((r) => {
      const list = (r.projects || []).map((p: { id: string; title: string }) => ({ id: p.id, title: p.title }));
      setLatexProjects(list);
      if (list[0] && !targetProjectId) setTargetProjectId(list[0].id);
    }).catch(() => {});
    if (selectedDocs.length === 0 && documents.length > 0) {
      setSelectedDocs(documents.slice(0, Math.min(4, documents.length)).map((d) => d.key));
    }
  }, [open, documents]);

  if (!open) return null;

  const toggleDoc = (key: string) => {
    setSelectedDocs((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
  };

  const addColumn = () => {
    const c = newCol.trim();
    if (!c || columns.includes(c)) return;
    setColumns((prev) => [...prev, c]);
    setNewCol('');
  };

  const handleExtract = async () => {
    if (selectedDocs.length === 0) {
      setError('请至少选择 1 篇论文');
      return;
    }
    setExtracting(true);
    setError('');
    setLatexCode('');
    setExportMsg('');
    try {
      const res = await api.evidenceMatrixExtract({
        documentKeys: selectedDocs,
        columns,
        name: matrixName.trim() || undefined,
      });
      setActive(res.matrix);
      setMatrices((prev) => [res.matrix, ...prev.filter((m) => m.id !== res.matrix.id)]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setExtracting(false);
    }
  };

  const handleExportLatex = async (writeToProject: boolean) => {
    if (!active) return;
    setExportMsg('');
    try {
      const res = await api.evidenceMatrixExportLatex({
        matrixId: active.id,
        latexProjectId: writeToProject ? targetProjectId : undefined,
      });
      setLatexCode(res.latex);
      await navigator.clipboard?.writeText(res.latex).catch(() => {});
      setExportMsg(
        res.writtenPath
          ? `已写入 LaTeX 工程文件 ${res.writtenPath}，并复制代码到剪贴板`
          : '已生成 booktabs 表格代码并复制到剪贴板',
      );
    } catch (e) {
      setExportMsg(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="rx-sp-modal-backdrop" role="dialog" aria-modal="true" aria-label="跨论文证据矩阵" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="rx-sp-card rx-sp-modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="rx-sp-modal-head">
          <div>
            <strong style={{ fontSize: 15 }}>跨论文结构化证据矩阵（Evidence Matrix）</strong>
            <div style={{ fontSize: 12, opacity: 0.68 }}>批量抽取对比指标 · 单元格直跳原页 · 一键导出 LaTeX booktabs</div>
          </div>
          <button type="button" className="rx-sp-btn" onClick={onClose}>关闭</button>
        </div>

        <div className="rx-sp-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* 配置区 */}
          <div className="rx-sp-grid">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ fontSize: 12.5, fontWeight: 600 }}>1. 选择对比论文（已选 {selectedDocs.length} 篇）</div>
              <div style={{ maxHeight: 150, overflowY: 'auto', border: '1px solid var(--border, rgba(17,17,19,0.12))', borderRadius: 10, padding: 8, display: 'flex', flexDirection: 'column', gap: 5 }}>
                {documents.map((doc) => (
                  <label key={doc.key} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, cursor: 'pointer' }}>
                    <input type="checkbox" checked={selectedDocs.includes(doc.key)} onChange={() => toggleDoc(doc.key)} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{doc.translatedTitle || doc.title}</span>
                  </label>
                ))}
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ fontSize: 12.5, fontWeight: 600 }}>2. 自定义抽取维度列</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {columns.map((c) => (
                  <span key={c} className="rx-sp-chip">
                    {c}
                    <button
                      type="button"
                      style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'inherit', padding: 0 }}
                      onClick={() => setColumns((prev) => prev.filter((x) => x !== c))}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  className="rx-sp-input"
                  value={newCol}
                  onChange={(e) => setNewCol(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') addColumn(); }}
                  placeholder="新增列（如：开源代码 / 消融关键发现）"
                />
                <button type="button" className="rx-sp-btn" onClick={addColumn}>添加</button>
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 4 }}>
                <input
                  className="rx-sp-input"
                  value={matrixName}
                  onChange={(e) => setMatrixName(e.target.value)}
                  placeholder="矩阵标题（可选）"
                />
                <button type="button" className="rx-sp-btn is-primary" onClick={handleExtract} disabled={extracting}>
                  {extracting ? 'AI 批量抽取中…' : '开始抽取矩阵'}
                </button>
              </div>
            </div>
          </div>

          {error ? <div style={{ color: '#dc2626', fontSize: 12.5 }}>{error}</div> : null}

          {/* 历史矩阵切换 */}
          {matrices.length > 1 ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12, opacity: 0.7 }}>已保存矩阵：</span>
              {matrices.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className={`rx-sp-btn${active?.id === m.id ? ' is-primary' : ''}`}
                  style={{ padding: '3px 10px', fontSize: 12 }}
                  onClick={() => { setActive(m); setLatexCode(''); }}
                >
                  {m.name}
                </button>
              ))}
            </div>
          ) : null}

          {/* 矩阵结果表 */}
          {active ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <strong style={{ fontSize: 13.5 }}>{active.name}</strong>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <button type="button" className="rx-sp-btn" onClick={() => void handleExportLatex(false)}>
                    复制 LaTeX booktabs
                  </button>
                  {latexProjects.length > 0 ? (
                    <>
                      <select
                        className="rx-sp-input"
                        style={{ width: 170 }}
                        value={targetProjectId}
                        onChange={(e) => setTargetProjectId(e.target.value)}
                      >
                        {latexProjects.map((p) => (
                          <option key={p.id} value={p.id}>{p.title}</option>
                        ))}
                      </select>
                      <button type="button" className="rx-sp-btn is-primary" onClick={() => void handleExportLatex(true)}>
                        写入 LaTeX 工程
                      </button>
                    </>
                  ) : null}
                </div>
              </div>

              {exportMsg ? <div style={{ fontSize: 12, opacity: 0.82 }}>{exportMsg}</div> : null}

              <div style={{ overflowX: 'auto' }}>
                <table className="rx-matrix-table">
                  <thead>
                    <tr>
                      <th style={{ minWidth: 180 }}>论文</th>
                      {active.columns.map((c) => <th key={c}>{c}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {active.rows.map((row) => (
                      <tr key={row.documentKey}>
                        <td>
                          <button
                            type="button"
                            style={{ background: 'none', border: 'none', padding: 0, textAlign: 'left', fontWeight: 600, cursor: 'pointer', color: 'inherit' }}
                            onClick={() => { onJumpToDocumentPage(row.documentKey, 1); onClose(); }}
                          >
                            {row.title}
                          </button>
                          <div style={{ fontSize: 11, opacity: 0.65 }}>{[row.venue, row.year].filter(Boolean).join(' · ')}</div>
                        </td>
                        {active.columns.map((col) => {
                          const cell = row.cells[col];
                          return (
                            <td key={col}>
                              <div>
                                {cell?.value || '—'}
                                {cell?.page ? (
                                  <button
                                    type="button"
                                    className="rx-page-cite-btn"
                                    title={cell.quote ? `依据：${cell.quote}` : `跳至第 ${cell.page} 页`}
                                    onClick={() => { onJumpToDocumentPage(row.documentKey, cell.page!); onClose(); }}
                                  >
                                    p.{cell.page}
                                  </button>
                                ) : null}
                              </div>
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {latexCode ? (
                <textarea className="rx-sp-textarea" readOnly value={latexCode} style={{ minHeight: 140 }} />
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
