import { useEffect, useState } from 'react';
import { api } from '../../api/client';
import { MathText } from '../FormulaContent';

/**
 * Feature #7: Paper-to-Code 对照审计 & 最小可复现 PyTorch 脚手架
 */
export function PaperToCodeModal({
  open,
  onClose,
  documentKey,
  documentTitle,
}: {
  open: boolean;
  onClose: () => void;
  documentKey: string;
  documentTitle: string;
}) {
  const [tab, setTab] = useState<'discover' | 'audit' | 'scaffold'>('discover');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [repos, setRepos] = useState<Array<{ fullName: string; url: string; description: string; stars: number; language: string; official: boolean }>>([]);
  const [selectedRepo, setSelectedRepo] = useState('');
  const [focus, setFocus] = useState('');
  const [auditReport, setAuditReport] = useState('');
  const [inspectedFiles, setInspectedFiles] = useState<string[]>([]);
  const [scaffoldFiles, setScaffoldFiles] = useState<Array<{ name: string; content: string }>>([]);
  const [savedDir, setSavedDir] = useState('');
  const [activeFile, setActiveFile] = useState('model.py');

  useEffect(() => {
    if (!open || !documentKey) return;
    setLoading(true);
    setError('');
    void api
      .paperToCode(documentKey, { action: 'discover' })
      .then((res) => {
        const list = res.repositories || [];
        setRepos(list);
        if (list[0] && !selectedRepo) setSelectedRepo(list[0].fullName);
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  }, [open, documentKey]);

  if (!open) return null;

  const handleAudit = async (repoName?: string) => {
    const repo = (repoName || selectedRepo).trim();
    if (!repo) {
      setError('请先选择或输入 owner/repo 格式的 GitHub 仓库');
      return;
    }
    setSelectedRepo(repo);
    setTab('audit');
    setLoading(true);
    setError('');
    try {
      const res = await api.paperToCode(documentKey, { action: 'audit', repoFullName: repo, focus });
      setAuditReport(res.auditReport || '');
      setInspectedFiles(res.inspectedFiles || []);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  const handleScaffold = async () => {
    setTab('scaffold');
    setLoading(true);
    setError('');
    try {
      const res = await api.paperToCode(documentKey, { action: 'scaffold', focus });
      setScaffoldFiles(res.files || []);
      setSavedDir(res.savedDir || '');
      if (res.files?.[0]) setActiveFile(res.files[0].name);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="rx-sp-modal-backdrop" role="dialog" aria-modal="true" aria-label="Paper-to-Code 复现审计" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="rx-sp-card rx-sp-modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="rx-sp-modal-head">
          <div>
            <strong style={{ fontSize: 15 }}>Paper-to-Code 复现直通车</strong>
            <div style={{ fontSize: 12, opacity: 0.7 }}>{documentTitle || documentKey}</div>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" className={`rx-sp-btn${tab === 'discover' ? ' is-primary' : ''}`} onClick={() => setTab('discover')}>关联仓库</button>
            <button type="button" className={`rx-sp-btn${tab === 'audit' ? ' is-primary' : ''}`} onClick={() => setTab('audit')}>公式↔代码审计</button>
            <button type="button" className={`rx-sp-btn${tab === 'scaffold' ? ' is-primary' : ''}`} onClick={() => setTab('scaffold')}>PyTorch 脚手架</button>
            <button type="button" className="rx-sp-btn" onClick={onClose}>关闭</button>
          </div>
        </div>

        <div className="rx-sp-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              className="rx-sp-input"
              style={{ flex: '1 1 220px' }}
              value={selectedRepo}
              onChange={(e) => setSelectedRepo(e.target.value)}
              placeholder="GitHub 仓库（如 owner/repo）"
            />
            <input
              className="rx-sp-input"
              style={{ flex: '1 1 240px' }}
              value={focus}
              onChange={(e) => setFocus(e.target.value)}
              placeholder="重点核对模块/公式（可选，如：TTT 内循环梯度更新）"
            />
            <button type="button" className="rx-sp-btn is-primary" onClick={() => void handleAudit()} disabled={loading}>
              {loading && tab === 'audit' ? '审计中…' : '核对公式与代码'}
            </button>
            <button type="button" className="rx-sp-btn" onClick={() => void handleScaffold()} disabled={loading}>
              {loading && tab === 'scaffold' ? '生成中…' : '生成 PyTorch 脚手架'}
            </button>
          </div>

          {error ? <div style={{ color: '#dc2626', fontSize: 12.5 }}>{error}</div> : null}

          {tab === 'discover' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {loading && repos.length === 0 ? <div style={{ fontSize: 13, opacity: 0.7 }}>正在扫描论文中的 GitHub 链接并检索社区复现仓库…</div> : null}
              {!loading && repos.length === 0 ? (
                <div style={{ fontSize: 13, opacity: 0.72 }}>未自动发现匹配仓库，可在上方手动输入 `owner/repo` 或直接生成最小 PyTorch 脚手架。</div>
              ) : null}
              {repos.map((r) => (
                <div key={r.fullName} className="rx-sp-card" style={{ padding: '10px 14px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <strong style={{ fontSize: 13.5 }}>{r.fullName}</strong>
                      {r.official ? <span className="rx-sp-chip">论文正文提及</span> : null}
                      {r.language ? <span className="rx-sp-chip">{r.language}</span> : null}
                      <span className="rx-sp-chip">★ {r.stars}</span>
                    </div>
                    <div style={{ fontSize: 12, opacity: 0.78, marginTop: 4 }}>{r.description || r.url}</div>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                    <button type="button" className="rx-sp-btn is-primary" onClick={() => void handleAudit(r.fullName)}>
                      对照审计
                    </button>
                    <button
                      type="button"
                      className="rx-sp-btn"
                      onClick={() => {
                        window.dispatchEvent(
                          new CustomEvent('readx:dispatch-to-lab', {
                            detail: {
                              docKey: documentKey,
                              title: documentTitle,
                              repoUrl: r.url,
                            },
                          }),
                        );
                        onClose();
                      }}
                    >
                      派发给 Lab
                    </button>
                    <a href={r.url} target="_blank" rel="noreferrer" className="rx-sp-btn" style={{ textDecoration: 'none' }}>
                      GitHub ↗
                    </a>
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {tab === 'audit' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {inspectedFiles.length > 0 ? (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                  <span style={{ fontSize: 12, opacity: 0.7 }}>已拉取核对源码：</span>
                  {inspectedFiles.map((f) => <span key={f} className="rx-sp-chip">{f}</span>)}
                </div>
              ) : null}
              {auditReport ? (
                <div style={{ padding: 14, borderRadius: 12, border: '1px solid var(--border, rgba(17,17,19,0.12))', fontSize: 13, lineHeight: 1.7 }}>
                  <MathText text={auditReport} />
                </div>
              ) : (
                <div style={{ fontSize: 13, opacity: 0.7 }}>选择仓库并点击「核对公式与代码」，自动拉取仓库核心 `.py` 文件与论文公式逐行比对。</div>
              )}
            </div>
          ) : null}

          {tab === 'scaffold' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {savedDir ? <div style={{ fontSize: 12, opacity: 0.75 }}>已自动落盘到本地目录：`{savedDir}`</div> : null}
              {scaffoldFiles.length > 0 ? (
                <>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', justifyContent: 'space-between' }}>
                    <div style={{ display: 'flex', gap: 6 }}>
                      {scaffoldFiles.map((f) => (
                        <button key={f.name} type="button" className={`rx-sp-btn${activeFile === f.name ? ' is-primary' : ''}`} onClick={() => setActiveFile(f.name)}>
                          {f.name}
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      className="rx-sp-btn"
                      onClick={() => {
                        const cur = scaffoldFiles.find((f) => f.name === activeFile);
                        if (cur) void navigator.clipboard?.writeText(cur.content);
                      }}
                    >
                      复制当前文件
                    </button>
                  </div>
                  <textarea
                    className="rx-sp-textarea"
                    readOnly
                    style={{ minHeight: 360 }}
                    value={scaffoldFiles.find((f) => f.name === activeFile)?.content || ''}
                  />
                </>
              ) : (
                <div style={{ fontSize: 13, opacity: 0.7 }}>点击上方「生成 PyTorch 脚手架」，将基于论文方法与公式生成可直接运行的 `model.py` 与最小训练脚本。</div>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
