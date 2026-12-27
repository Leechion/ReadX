import { useEffect, useMemo, useRef, useState } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import { api, type Category, type DocumentMeta } from '../../api/client';
import './evidence-matrix.css';

export interface EvidenceCellData {
  value: string;
  page?: number | null;
  excerpt?: string | null;
  confidence?: 'exact' | 'inferred' | 'missing' | string | null;
  quote?: string;
}

export interface EvidenceRowData {
  documentKey: string;
  title: string;
  year?: number | null;
  venue?: string;
  cells: Record<string, EvidenceCellData>;
}

export interface EvidenceMatrixData {
  id: string;
  name: string;
  columns: string[];
  rows: EvidenceRowData[];
  updatedAt: string;
}

export interface EvidenceMatrixModalProps {
  open: boolean;
  onClose: () => void;
  documents: DocumentSummary[];
  onJumpToDocumentPage?: (docKey: string, page?: number) => void;
  initialDocumentKeys?: string[];
  initialCategory?: string;
  onJumpToPaperPage?: (docKey: string, page: number, excerpt?: string) => void;
  onOpenLatexProject?: (projectId: string, filePath?: string) => void;
}

const PRESET_COLUMNS = ['数据集', '核心方法 / 公式', '主要指标', '代码链接', '局限性'] as const;
const DEFAULT_COLUMNS = ['数据集', '核心方法 / 公式', '主要指标', '代码链接'];
const DEFAULT_LATEX_FILE = 'tables/evidence_matrix.tex';

function isHttpUrl(val: string): boolean {
  return /^https?:\/\/\S+$/i.test(val.trim());
}

function getCellExcerpt(cell?: EvidenceCellData): string {
  if (!cell) return '';
  return (cell.excerpt || cell.quote || '').trim();
}

function getConfidenceLabel(confidence?: string | null): string {
  if (confidence === 'exact') return '原文定位';
  if (confidence === 'inferred') return '推理定位';
  return '';
}

export function EvidenceMatrixModal({
  open,
  onClose,
  documents,
  onJumpToDocumentPage,
  initialDocumentKeys,
  initialCategory,
  onJumpToPaperPage,
  onOpenLatexProject,
}: EvidenceMatrixModalProps) {
  const [matrices, setMatrices] = useState<EvidenceMatrixData[]>([]);
  const [active, setActive] = useState<EvidenceMatrixData | null>(null);
  const [selectedDocs, setSelectedDocs] = useState<string[]>([]);
  const [selectedCategory, setSelectedCategory] = useState<string>('');
  const [categories, setCategories] = useState<Category[]>([]);
  const [docMetaMap, setDocMetaMap] = useState<Record<string, DocumentMeta>>({});
  const [docSearch, setDocSearch] = useState('');

  const [columns, setColumns] = useState<string[]>(DEFAULT_COLUMNS);
  const [newCol, setNewCol] = useState('');
  const [matrixName, setMatrixName] = useState('');
  const [extracting, setExtracting] = useState(false);
  const [error, setError] = useState('');

  const [latexProjects, setLatexProjects] = useState<Array<{ id: string; title: string }>>([]);
  const [targetProjectId, setTargetProjectId] = useState('');
  const [targetFilePath, setTargetFilePath] = useState(DEFAULT_LATEX_FILE);
  const [latexCode, setLatexCode] = useState('');
  const [showLatexCode, setShowLatexCode] = useState(false);
  const [writtenPath, setWrittenPath] = useState<string | null>(null);
  const [includeSnippet, setIncludeSnippet] = useState<string | null>(null);
  const [copiedSnippet, setCopiedSnippet] = useState(false);
  const [exportMsg, setExportMsg] = useState('');
  const [exporting, setExporting] = useState(false);

  const prevOpenRef = useRef(false);
  const appliedInitCategoryRef = useRef<string>('');

  useEffect(() => {
    if (!open) {
      prevOpenRef.current = false;
      appliedInitCategoryRef.current = '';
      return;
    }

    const justOpened = !prevOpenRef.current;
    prevOpenRef.current = true;

    void api
      .evidenceMatrices()
      .then((r) => {
        const list = (r.matrices || []) as EvidenceMatrixData[];
        setMatrices(list);
        setActive((prev) => prev || list[0] || null);
      })
      .catch(() => {});

    void api
      .latexProjects()
      .then((r) => {
        const list = (r.projects || []).map((p: { id: string; title: string }) => ({
          id: p.id,
          title: p.title,
        }));
        setLatexProjects(list);
        const first = list[0];
        if (first) {
          setTargetProjectId((prev) => prev || first.id);
        }
      })
      .catch(() => {});

    void api
      .categories()
      .then((r) => {
        setCategories(r.categories || []);
      })
      .catch(() => {});

    void api
      .documentsMeta()
      .then((r) => {
        const map: Record<string, DocumentMeta> = {};
        for (const item of r.meta || []) {
          if (item.key) map[item.key] = item;
        }
        setDocMetaMap(map);

        const initCat = initialCategory?.trim() || '';
        const hasInitKeys = Boolean(initialDocumentKeys && initialDocumentKeys.length > 0);
        if (!hasInitKeys && initCat && appliedInitCategoryRef.current !== initCat) {
          appliedInitCategoryRef.current = initCat;
          const catKeys = documents
            .filter((d) => {
              const meta = map[d.key];
              return !meta?.deleted && (meta?.categories || []).includes(initCat);
            })
            .map((d) => d.key);
          setSelectedCategory(initCat);
          setSelectedDocs(catKeys);
          if (!matrixName.trim()) {
            setMatrixName(initCat);
          }
        }
      })
      .catch(() => {});

    if (justOpened) {
      setError('');
      setExportMsg('');
      setWrittenPath(null);
      setIncludeSnippet(null);
      setCopiedSnippet(false);
      setShowLatexCode(false);

      if (initialDocumentKeys && initialDocumentKeys.length > 0) {
        const dedup = Array.from(new Set(initialDocumentKeys.filter(Boolean)));
        setSelectedDocs(dedup);
        setSelectedCategory(initialCategory?.trim() || '');
      } else if (initialCategory?.trim()) {
        setSelectedCategory(initialCategory.trim());
      } else if (documents.length > 0) {
        setSelectedDocs((prev) =>
          prev.length > 0 ? prev : documents.slice(0, Math.min(4, documents.length)).map((d) => d.key),
        );
      }
    }
  }, [open, documents, initialDocumentKeys, initialCategory]);

  const filteredDocuments = useMemo(() => {
    const q = docSearch.trim().toLowerCase();
    return documents.filter((doc) => {
      const meta = docMetaMap[doc.key];
      if (meta?.deleted) return false;
      if (selectedCategory && !(meta?.categories || []).includes(selectedCategory)) {
        return false;
      }
      if (!q) return true;
      const haystack = `${doc.title || ''} ${doc.translatedTitle || ''} ${doc.venue || ''}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [documents, docMetaMap, selectedCategory, docSearch]);

  const customColumns = useMemo(
    () => columns.filter((c) => !(PRESET_COLUMNS as readonly string[]).includes(c)),
    [columns],
  );

  if (!open) return null;

  const jumpToPaperPage = (docKey: string, page: number, excerpt?: string) => {
    const safePage = Math.max(1, Math.floor(page || 1));
    if (onJumpToPaperPage) {
      onJumpToPaperPage(docKey, safePage, excerpt);
    } else if (onJumpToDocumentPage) {
      onJumpToDocumentPage(docKey, safePage);
    }
    onClose();
  };

  const toggleDoc = (key: string) => {
    setSelectedDocs((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
  };

  const handleCategoryChange = (cat: string) => {
    setSelectedCategory(cat);
    if (!cat) return;
    const catKeys = documents
      .filter((d) => {
        const meta = docMetaMap[d.key];
        return !meta?.deleted && (meta?.categories || []).includes(cat);
      })
      .map((d) => d.key);
    setSelectedDocs(catKeys);
  };

  const togglePresetColumn = (col: string) => {
    setColumns((prev) => (prev.includes(col) ? prev.filter((x) => x !== col) : [...prev, col]));
  };

  const addColumn = () => {
    const c = newCol.trim();
    if (!c || columns.includes(c)) return;
    setColumns((prev) => [...prev, c]);
    setNewCol('');
  };

  const handleExtract = async () => {
    if (selectedDocs.length === 0 && !selectedCategory) {
      setError('请至少选择 1 篇论文或一个书架分类');
      return;
    }
    if (columns.length === 0) {
      setError('请至少保留 1 个对比维度列');
      return;
    }
    setExtracting(true);
    setError('');
    setLatexCode('');
    setWrittenPath(null);
    setIncludeSnippet(null);
    setExportMsg('');
    setShowLatexCode(false);
    try {
      const payload = {
        documentKeys: selectedDocs,
        category: selectedDocs.length === 0 && selectedCategory ? selectedCategory : undefined,
        columns,
        name: matrixName.trim() || undefined,
      };
      const res = (await api.evidenceMatrixExtract(
        payload as Parameters<typeof api.evidenceMatrixExtract>[0],
      )) as unknown as { ok: boolean; matrix: EvidenceMatrixData };
      setActive(res.matrix);
      setMatrices((prev) => [res.matrix, ...prev.filter((m) => m.id !== res.matrix.id)]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setExtracting(false);
    }
  };

  const handleDeleteMatrix = async (id: string) => {
    try {
      await api.evidenceMatrixDelete(id);
      setMatrices((prev) => {
        const next = prev.filter((m) => m.id !== id);
        if (active?.id === id) {
          setActive(next[0] || null);
          setLatexCode('');
          setWrittenPath(null);
          setIncludeSnippet(null);
          setExportMsg('');
        }
        return next;
      });
    } catch {
      // ignore
    }
  };

  const handleExportLatex = async (writeToProject: boolean) => {
    if (!active) return;
    if (writeToProject && !targetProjectId) {
      setExportMsg('请先选择目标 LaTeX 工程');
      return;
    }
    setExporting(true);
    setExportMsg('');
    setCopiedSnippet(false);
    try {
      const res = (await api.evidenceMatrixExportLatex({
        matrixId: active.id,
        latexProjectId: writeToProject ? targetProjectId : undefined,
        filePath: writeToProject ? targetFilePath.trim() || DEFAULT_LATEX_FILE : undefined,
      })) as unknown as {
        ok: boolean;
        latex: string;
        writtenPath?: string | null;
        includeSnippet?: string | null;
      };
      setLatexCode(res.latex);
      if (writeToProject && res.writtenPath) {
        const snippet = res.includeSnippet || `\\input{${res.writtenPath}}`;
        setWrittenPath(res.writtenPath);
        setIncludeSnippet(snippet);
        await navigator.clipboard?.writeText(snippet).catch(() => {});
        setExportMsg(`已写入 src/${res.writtenPath}`);
      } else {
        setWrittenPath(null);
        setIncludeSnippet(null);
        setShowLatexCode(true);
        await navigator.clipboard?.writeText(res.latex).catch(() => {});
        setExportMsg('已复制 booktabs 表格代码');
      }
    } catch (e) {
      setExportMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setExporting(false);
    }
  };

  const handleCopySnippet = async () => {
    if (!includeSnippet) return;
    await navigator.clipboard?.writeText(includeSnippet).catch(() => {});
    setCopiedSnippet(true);
    window.setTimeout(() => setCopiedSnippet(false), 1800);
  };

  return (
    <div
      className="rx-sp-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="跨论文证据矩阵"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="rx-sp-card rx-sp-modal rx-em-modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="rx-sp-modal-head">
          <div className="rx-em-head-left">
            <strong className="rx-em-title">跨论文证据矩阵</strong>
            <span className="rx-em-count-badge">已选 {selectedDocs.length} 篇</span>
          </div>
          <button type="button" className="rx-sp-btn" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="rx-sp-modal-body rx-em-body">
          {/* 配置区 */}
          <div className="rx-em-config-grid">
            {/* 左：论文与书架选择 */}
            <div className="rx-em-panel">
              <div className="rx-em-panel-head">
                <span className="rx-em-panel-label">论文范围</span>
                <div className="rx-em-inline-actions">
                  <button
                    type="button"
                    className="rx-em-link-btn"
                    onClick={() => setSelectedDocs(filteredDocuments.map((d) => d.key))}
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    className="rx-em-link-btn"
                    onClick={() => setSelectedDocs([])}
                  >
                    清空
                  </button>
                </div>
              </div>

              <div className="rx-em-doc-filters">
                {categories.length > 0 ? (
                  <select
                    className="rx-sp-input"
                    style={{ width: 136, flexShrink: 0 }}
                    value={selectedCategory}
                    onChange={(e) => handleCategoryChange(e.target.value)}
                    aria-label="按书架筛选"
                  >
                    <option value="">全部书架</option>
                    {categories.map((cat) => (
                      <option key={cat.name} value={cat.name}>
                        {cat.name}
                      </option>
                    ))}
                  </select>
                ) : null}
                <input
                  className="rx-sp-input"
                  value={docSearch}
                  onChange={(e) => setDocSearch(e.target.value)}
                  placeholder="筛选论文标题…"
                />
              </div>

              <div className="rx-em-doc-list">
                {filteredDocuments.length === 0 ? (
                  <div style={{ fontSize: 12, opacity: 0.6, padding: '8px 4px' }}>暂无匹配论文</div>
                ) : (
                  filteredDocuments.map((doc) => (
                    <label key={doc.key} className="rx-em-doc-item">
                      <input
                        type="checkbox"
                        checked={selectedDocs.includes(doc.key)}
                        onChange={() => toggleDoc(doc.key)}
                      />
                      <span className="rx-em-doc-title">{doc.translatedTitle || doc.title}</span>
                      {doc.year ? <span className="rx-em-doc-year">{doc.year}</span> : null}
                    </label>
                  ))
                )}
              </div>
            </div>

            {/* 右：维度列与抽取 */}
            <div className="rx-em-panel">
              <div className="rx-em-panel-head">
                <span className="rx-em-panel-label">对比维度</span>
                <span style={{ fontSize: 11.5, opacity: 0.6 }}>{columns.length} 列</span>
              </div>

              <div className="rx-em-chip-group">
                {PRESET_COLUMNS.map((col) => {
                  const isActive = columns.includes(col);
                  return (
                    <button
                      key={col}
                      type="button"
                      className={`rx-em-col-chip${isActive ? ' is-active' : ''}`}
                      onClick={() => togglePresetColumn(col)}
                    >
                      {col}
                    </button>
                  );
                })}
                {customColumns.map((col) => (
                  <span key={col} className="rx-em-col-chip is-active">
                    {col}
                    <button
                      type="button"
                      className="rx-em-col-remove"
                      aria-label={`移除 ${col}`}
                      onClick={() => setColumns((prev) => prev.filter((x) => x !== col))}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>

              <div className="rx-em-row-input">
                <input
                  className="rx-sp-input"
                  value={newCol}
                  onChange={(e) => setNewCol(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') addColumn();
                  }}
                  placeholder="自定义列（如：消融结论 / 显存开销）"
                />
                <button type="button" className="rx-sp-btn" onClick={addColumn}>
                  添加
                </button>
              </div>

              <div className="rx-em-row-input" style={{ marginTop: 'auto' }}>
                <input
                  className="rx-sp-input"
                  value={matrixName}
                  onChange={(e) => setMatrixName(e.target.value)}
                  placeholder={selectedCategory ? `${selectedCategory} 证据矩阵` : '矩阵标题（可选）'}
                />
                <button
                  type="button"
                  className="rx-sp-btn is-primary"
                  onClick={handleExtract}
                  disabled={extracting}
                  style={{ flexShrink: 0 }}
                >
                  {extracting ? '抽取中…' : '生成矩阵'}
                </button>
              </div>
            </div>
          </div>

          {error ? <div className="rx-em-error">{error}</div> : null}

          {/* 历史矩阵切换 */}
          {matrices.length > 0 ? (
            <div className="rx-em-saved-bar">
              {matrices.map((m) => {
                const isCur = active?.id === m.id;
                return (
                  <div
                    key={m.id}
                    className={`rx-em-saved-pill${isCur ? ' is-active' : ''}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => {
                      setActive(m);
                      setLatexCode('');
                      setWrittenPath(null);
                      setIncludeSnippet(null);
                      setExportMsg('');
                      setShowLatexCode(false);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setActive(m);
                      }
                    }}
                  >
                    <span>{m.name}</span>
                    <button
                      type="button"
                      className="rx-em-col-remove"
                      aria-label={`删除 ${m.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleDeleteMatrix(m.id);
                      }}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
          ) : null}

          {/* 矩阵结果与 LaTeX Studio 推送 */}
          {active ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="rx-em-result-head">
                <strong style={{ fontSize: 13.5 }}>{active.name}</strong>

                <div className="rx-em-latex-bar">
                  <button
                    type="button"
                    className="rx-sp-btn"
                    disabled={exporting}
                    onClick={() => void handleExportLatex(false)}
                  >
                    复制 LaTeX
                  </button>

                  {latexProjects.length > 0 ? (
                    <>
                      <select
                        className="rx-sp-input rx-em-latex-select"
                        value={targetProjectId}
                        onChange={(e) => setTargetProjectId(e.target.value)}
                        aria-label="选择 LaTeX 工程"
                      >
                        {latexProjects.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.title}
                          </option>
                        ))}
                      </select>
                      <input
                        className="rx-sp-input rx-em-latex-path"
                        value={targetFilePath}
                        onChange={(e) => setTargetFilePath(e.target.value)}
                        placeholder={DEFAULT_LATEX_FILE}
                        aria-label="目标文件路径"
                      />
                      <button
                        type="button"
                        className="rx-sp-btn is-primary"
                        disabled={exporting}
                        onClick={() => void handleExportLatex(true)}
                      >
                        插入 LaTeX Studio
                      </button>
                    </>
                  ) : null}
                </div>
              </div>

              {exportMsg || includeSnippet ? (
                <div className="rx-em-export-banner">
                  <div className="rx-em-export-banner-left">
                    {exportMsg ? <span>{exportMsg}</span> : null}
                    {includeSnippet ? (
                      <button
                        type="button"
                        className="rx-em-input-chip"
                        onClick={() => void handleCopySnippet()}
                        title="点击复制引用命令"
                      >
                        <span>{includeSnippet}</span>
                        <span style={{ opacity: 0.7 }}>{copiedSnippet ? '已复制' : '复制'}</span>
                      </button>
                    ) : null}
                  </div>
                  <div className="rx-em-inline-actions">
                    {latexCode ? (
                      <button
                        type="button"
                        className="rx-em-link-btn"
                        onClick={() => setShowLatexCode((v) => !v)}
                      >
                        {showLatexCode ? '收起代码' : '预览代码'}
                      </button>
                    ) : null}
                    {writtenPath && targetProjectId && onOpenLatexProject ? (
                      <button
                        type="button"
                        className="rx-sp-btn is-primary"
                        style={{ padding: '4px 10px', fontSize: 12 }}
                        onClick={() => {
                          onOpenLatexProject(targetProjectId, writtenPath);
                          onClose();
                        }}
                      >
                        前往 LaTeX Studio 打开
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {showLatexCode && latexCode ? (
                <textarea className="rx-sp-textarea rx-em-latex-preview" readOnly value={latexCode} />
              ) : null}

              <div className="rx-em-table-wrap">
                <table className="rx-matrix-table">
                  <thead>
                    <tr>
                      <th style={{ minWidth: 190 }}>论文</th>
                      {active.columns.map((c) => (
                        <th key={c}>{c}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {active.rows.map((row) => (
                      <tr key={row.documentKey}>
                        <td>
                          <button
                            type="button"
                            className="rx-em-paper-btn"
                            onClick={() => jumpToPaperPage(row.documentKey, 1)}
                          >
                            {row.title}
                          </button>
                          {row.venue || row.year ? (
                            <div className="rx-em-paper-meta">
                              {[row.venue, row.year].filter(Boolean).join(' · ')}
                            </div>
                          ) : null}
                        </td>
                        {active.columns.map((col) => {
                          const cell = row.cells[col];
                          const value = cell?.value?.trim() || '—';
                          const excerpt = getCellExcerpt(cell);
                          const page = cell?.page && cell.page >= 1 ? cell.page : null;
                          const isMissing =
                            cell?.confidence === 'missing' || value === '未提及' || value === '—';
                          const confLabel = getConfidenceLabel(cell?.confidence);

                          return (
                            <td key={col}>
                              <div className={`rx-em-cell${isMissing ? ' is-missing' : ''}`}>
                                <div>
                                  {isHttpUrl(value) ? (
                                    <a
                                      href={value}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="rx-em-cell-link"
                                    >
                                      {value}
                                    </a>
                                  ) : (
                                    value
                                  )}
                                </div>

                                {page ? (
                                  <div className="rx-em-cell-footer">
                                    <span className="rx-em-cite-wrap">
                                      <button
                                        type="button"
                                        className="rx-em-page-pill"
                                        title={excerpt ? `P.${page}: ${excerpt}` : `跳至第 ${page} 页`}
                                        onClick={() =>
                                          jumpToPaperPage(row.documentKey, page, excerpt || undefined)
                                        }
                                      >
                                        P.{page}
                                      </button>
                                      {excerpt ? (
                                        <span className="rx-em-excerpt-tip" role="tooltip">
                                          <span className="rx-em-excerpt-meta">
                                            <span>第 {page} 页原文依据</span>
                                            {confLabel ? <span>{confLabel}</span> : null}
                                          </span>
                                          <span>{excerpt}</span>
                                        </span>
                                      ) : null}
                                    </span>
                                  </div>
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
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
