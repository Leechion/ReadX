import { memo, useEffect, useRef, useState } from 'react';
import { request } from '../../api/client';
import { Icon } from '../ui/Icon';
import { RichMarkdownBody } from './researchbot/ConversationStage';
import type { GitHubRepoCard } from './GitHubFeedView';

function isSafeExternalUrl(raw?: string): boolean {
  return Boolean(raw && /^https?:\/\//i.test(raw.trim()));
}

export interface RepoKeyFile {
  path: string;
  kind: string;
  size: number;
  language: string;
}

export interface RepoInspectData {
  owner: string;
  repo: string;
  branch: string;
  verdict: 'ready' | 'code_only' | 'minimal' | 'shell' | 'unknown' | string;
  verdictLabel: string;
  verdictReason: string;
  totalFiles: number;
  codeFiles: number;
  hasDocker: boolean;
  hasConda: boolean;
  hasRequirements: boolean;
  hasPyproject: boolean;
  hasSetupPy: boolean;
  hasCudaOps: boolean;
  hasNotebooks: boolean;
  hasWeightFiles: boolean;
  hasConfigs: boolean;
  hasTests: boolean;
  torchSpec?: string | null;
  frameworks: string[];
  keyFiles: RepoKeyFile[];
}

export interface LibraryMatchInfo {
  docId: string;
  docKey: string;
  title: string;
  year?: number | null;
  hasReading: boolean;
  hasAnnotation: boolean;
  matchReason: 'arxiv' | 'url' | 'topic' | string;
}

export interface SavedRepoMeta {
  tags: string[];
  note: string;
}

export interface StarSnapshot {
  firstStars: number;
  firstAt: number;
  lastStars: number;
  lastAt: number;
}

export interface GitHubProState {
  seenIds: number[];
  savedMeta: Record<string, SavedRepoMeta>;
  starHistory: Record<string, StarSnapshot>;
}

export const PRESET_SAVED_TAGS = [
  'Baseline候选',
  '待复现',
  '可借鉴Loss',
  '工程参考',
  '数据集/工具',
] as const;

export function computeStarVelocity(
  repo: Pick<GitHubRepoCard, 'id' | 'stars' | 'createdAt'>,
  history?: StarSnapshot,
): { perDay: number; label: string; isDarkHorse: boolean } {
  // 优先使用本地快照真实增量（间隔 >= 6 小时）
  if (history && history.lastAt - history.firstAt >= 6 * 3600 * 1000) {
    const days = Math.max(0.25, (history.lastAt - history.firstAt) / 86400_000);
    const delta = repo.stars - history.firstStars;
    if (delta > 0) {
      const rate = delta / days;
      if (rate >= 5) {
        return {
          perDay: Math.round(rate),
          label: `+${Math.round(rate)}/天`,
          isDarkHorse: rate >= 25,
        };
      }
    }
  }
  const createdMs = Date.parse(repo.createdAt || '');
  if (!Number.isFinite(createdMs)) return { perDay: 0, label: '', isDarkHorse: false };
  const ageDays = Math.max(1, (Date.now() - createdMs) / 86400_000);
  const perDay = repo.stars / ageDays;
  const isDarkHorse = (ageDays <= 45 && perDay >= 15) || (ageDays <= 14 && repo.stars >= 80);
  const label = perDay >= 8 ? `+${Math.round(perDay)}/天` : '';
  return { perDay, label, isDarkHorse };
}

export function isResearchCodeRepo(repo: GitHubRepoCard): boolean {
  const nameLow = repo.name.toLowerCase();
  const descLow = (repo.description || '').toLowerCase();
  if (
    nameLow.startsWith('awesome-') ||
    nameLow.includes('awesome_') ||
    nameLow.includes('roadmap') ||
    nameLow.includes('interview') ||
    nameLow.includes('cheatsheet') ||
    nameLow.includes('curated-list')
  ) {
    return false;
  }
  if (!repo.language) return false;
  const blob = `${nameLow} ${descLow} ${repo.topics.join(' ').toLowerCase()}`;
  return /arxiv|paper|cvpr|iccv|eccv|neurips|iclr|icml|miccai|aaai|acl|emnlp|pytorch|official|implementation|reconstruction|segmentation|diffusion|transformer|gaussian|3dgs|nerf|cbct|mamba|agent|llm|benchmark|dataset/.test(
    blob,
  );
}

/** #2 零 Clone 复现环境体检卡 + 关键代码文件在线预览 */
export const RepoInspectPanel = memo(function RepoInspectPanel({
  repo,
  inspect,
  loading,
}: {
  repo: GitHubRepoCard;
  inspect: RepoInspectData | null;
  loading: boolean;
}) {
  const [activePath, setActivePath] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<string>('');
  const [fileTruncated, setFileTruncated] = useState(false);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState('');
  const [copied, setCopied] = useState(false);
  const fileAbortRef = useRef<AbortController | null>(null);
  const fileReqIdRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    fileAbortRef.current?.abort();
    fileAbortRef.current = null;
    fileReqIdRef.current += 1;
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setActivePath(null);
    setFileContent('');
    setFileError('');
    setFileTruncated(false);
    setFileLoading(false);
    setCopied(false);
  }, [repo.id]);

  useEffect(() => {
    return () => {
      fileAbortRef.current?.abort();
      fileAbortRef.current = null;
      fileReqIdRef.current += 1;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const handleOpenFile = async (path: string) => {
    if (activePath === path) {
      fileAbortRef.current?.abort();
      fileAbortRef.current = null;
      fileReqIdRef.current += 1;
      setActivePath(null);
      setFileLoading(false);
      return;
    }
    fileAbortRef.current?.abort();
    const ac = new AbortController();
    fileAbortRef.current = ac;
    const reqId = ++fileReqIdRef.current;

    setActivePath(path);
    setFileLoading(true);
    setFileError('');
    setFileContent('');
    setFileTruncated(false);
    try {
      const qs = new URLSearchParams({
        owner: repo.owner,
        repo: repo.name,
        branch: inspect?.branch || repo.defaultBranch || 'main',
        path,
      });
      const res = await request<{ content?: string; truncated?: boolean; error?: string }>(
        `/v1/github/file?${qs.toString()}`,
        { signal: ac.signal },
      );
      if (reqId !== fileReqIdRef.current) return;
      setFileContent(res?.content || '');
      setFileTruncated(Boolean(res?.truncated));
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return;
      if (reqId !== fileReqIdRef.current) return;
      setFileError(e instanceof Error ? e.message : '读取文件失败');
    } finally {
      if (reqId === fileReqIdRef.current) {
        setFileLoading(false);
      }
    }
  };

  const verdictTone =
    inspect?.verdict === 'ready'
      ? 'is-good'
      : inspect?.verdict === 'shell'
        ? 'is-bad'
        : inspect?.verdict === 'code_only' || inspect?.verdict === 'minimal'
          ? 'is-warn'
          : '';

  return (
    <div className="ghf-inspect-card">
      <div className="ghf-inspect-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <Icon name="code" size={14} />
          <strong>复现环境体检与关键源码</strong>
          {inspect && (
            <span className={`ghf-verdict-pill ${verdictTone}`}>{inspect.verdictLabel}</span>
          )}
        </div>
        {inspect && inspect.totalFiles > 0 && (
          <span className="ghf-inspect-counts">
            源码 {inspect.codeFiles} / 共 {inspect.totalFiles} 文件
          </span>
        )}
      </div>

      {loading ? (
        <div className="ghf-inspect-loading">正在扫描仓库文件树与依赖清单…</div>
      ) : !inspect ? (
        <div className="ghf-inspect-loading">暂未获取到仓库目录信息</div>
      ) : (
        <>
          <div className="ghf-inspect-reason">{inspect.verdictReason}</div>
          <div className="ghf-inspect-chips">
            {inspect.torchSpec && <span className="ghf-env-chip is-tech">{inspect.torchSpec}</span>}
            {inspect.frameworks.map((fw) => (
              <span key={fw} className="ghf-env-chip is-tech">
                {fw}
              </span>
            ))}
            {inspect.hasCudaOps && (
              <span className="ghf-env-chip is-warn">含自定义 CUDA (.cu) 算子</span>
            )}
            {inspect.hasWeightFiles && (
              <span className="ghf-env-chip is-good">含权重/Checkpoint目录</span>
            )}
            {inspect.hasConfigs && <span className="ghf-env-chip">含 configs/</span>}
            {inspect.hasTests && <span className="ghf-env-chip">含测试</span>}
          </div>

          {inspect.keyFiles.length > 0 && (
            <div className="ghf-keyfiles-wrap">
              <div className="ghf-keyfiles-label">关键文件</div>
              <div className="ghf-keyfiles-list">
                {inspect.keyFiles.map((f) => (
                  <button
                    key={f.path}
                    type="button"
                    className={`ghf-keyfile-btn ${activePath === f.path ? 'is-active' : ''}`}
                    onClick={() => void handleOpenFile(f.path)}
                    title={`${f.path} (${Math.max(1, Math.round(f.size / 1024))} KB)`}
                  >
                    <span className="ghf-keyfile-kind">{f.kind}</span>
                    <span>{f.path}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {activePath && (
            <div className="ghf-code-preview">
              <div className="ghf-code-preview-head">
                <code>{activePath}</code>
                <div style={{ display: 'flex', gap: 6 }}>
                  {fileContent && (
                    <button
                      type="button"
                      className="ghf-mini-btn"
                      onClick={() => {
                        void navigator.clipboard
                          ?.writeText(fileContent)
                          .then(() => {
                            setCopied(true);
                            if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
                            copyTimerRef.current = window.setTimeout(() => {
                              copyTimerRef.current = null;
                              setCopied(false);
                            }, 1500);
                          })
                          .catch(() => {});
                      }}
                    >
                      {copied ? '已复制' : '复制代码'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="ghf-mini-btn"
                    onClick={() => setActivePath(null)}
                  >
                    收起
                  </button>
                </div>
              </div>
              {fileLoading ? (
                <div className="ghf-inspect-loading" style={{ padding: 12 }}>
                  正在拉取 {activePath}…
                </div>
              ) : fileError ? (
                <div className="ghf-inline-err" style={{ padding: 10 }}>
                  {fileError}
                </div>
              ) : (
                <>
                  <pre className="ghf-code-pre">
                    <code>{fileContent}</code>
                  </pre>
                  {fileTruncated && (
                    <div className="ghf-code-trunc">文件较大，仅预览前段内容</div>
                  )}
                </>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
});

/** #4 收藏仓库自定义标签与个人短评编辑器 */
export const SavedMetaEditor = memo(function SavedMetaEditor({
  meta,
  onSave,
}: {
  meta: SavedRepoMeta;
  onSave: (next: SavedRepoMeta) => void;
}) {
  const [noteDraft, setNoteDraft] = useState(meta.note || '');
  const [customTag, setCustomTag] = useState('');

  useEffect(() => {
    setNoteDraft(meta.note || '');
  }, [meta.note]);

  const toggleTag = (tag: string) => {
    const exists = meta.tags.includes(tag);
    const nextTags = exists ? meta.tags.filter((t) => t !== tag) : [...meta.tags, tag];
    onSave({ tags: nextTags, note: noteDraft.trim() });
  };

  const addCustomTag = () => {
    const clean = customTag.trim();
    if (!clean) return;
    if (!meta.tags.includes(clean)) {
      onSave({ tags: [...meta.tags, clean], note: noteDraft.trim() });
    }
    setCustomTag('');
  };

  return (
    <div className="ghf-saved-meta-box">
      <div className="ghf-saved-meta-title">收藏标签与科研短评</div>
      <div className="ghf-saved-tags-row">
        {PRESET_SAVED_TAGS.map((t) => {
          const on = meta.tags.includes(t);
          return (
            <button
              key={t}
              type="button"
              className={`ghf-saved-tag-btn ${on ? 'is-on' : ''}`}
              onClick={() => toggleTag(t)}
            >
              {on ? '✓ ' : '+ '}
              {t}
            </button>
          );
        })}
        {meta.tags
          .filter((t) => !(PRESET_SAVED_TAGS as readonly string[]).includes(t))
          .map((t) => (
            <button
              key={t}
              type="button"
              className="ghf-saved-tag-btn is-on"
              onClick={() => toggleTag(t)}
            >
              ✓ {t} ×
            </button>
          ))}
      </div>
      <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
        <input
          type="text"
          className="ghf-saved-input"
          placeholder="自定义标签…"
          value={customTag}
          onChange={(e) => setCustomTag(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              addCustomTag();
            }
          }}
          style={{ width: 110, flex: 'none' }}
        />
        <input
          type="text"
          className="ghf-saved-input"
          placeholder="写一句个人短评（例如：可做 Table 2 Baseline）…"
          value={noteDraft}
          onChange={(e) => setNoteDraft(e.target.value)}
          onBlur={() => {
            if (noteDraft.trim() !== (meta.note || '')) {
              onSave({ tags: meta.tags, note: noteDraft.trim() });
            }
          }}
        />
      </div>
    </div>
  );
});

/** #4 底部悬浮对比篮 */
export const RepoCompareTray = memo(function RepoCompareTray({
  repos,
  onRemove,
  onClear,
  onOpenCompare,
}: {
  repos: GitHubRepoCard[];
  onRemove: (id: number) => void;
  onClear: () => void;
  onOpenCompare: () => void;
}) {
  if (repos.length === 0) return null;
  return (
    <div className="ghf-compare-tray" role="region" aria-label="仓库对比篮">
      <div className="ghf-compare-tray-items">
        <span className="ghf-compare-tray-label">对比篮 ({repos.length}/4)</span>
        {repos.map((r) => (
          <span key={r.id} className="ghf-compare-pill">
            <span>{r.name}</span>
            <button
              type="button"
              aria-label={`移除 ${r.name}`}
              onClick={() => onRemove(r.id)}
            >
              ×
            </button>
          </span>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <button type="button" className="ghf-mini-btn" onClick={onClear}>
          清空
        </button>
        <button
          type="button"
          className="ghf-mini-btn is-primary"
          disabled={repos.length < 2}
          onClick={onOpenCompare}
        >
          {repos.length < 2 ? '再选 1 个对比' : `横向对比 (${repos.length})`}
        </button>
      </div>
    </div>
  );
});

/** #4 同类仓库横向对比弹窗 */
export const RepoCompareModal = memo(function RepoCompareModal({
  repos,
  starHistory,
  onClose,
  onDispatchLab,
}: {
  repos: GitHubRepoCard[];
  starHistory: Record<string, StarSnapshot>;
  onClose: () => void;
  onDispatchLab: (repo: GitHubRepoCard, inspect?: RepoInspectData | null) => void;
}) {
  const [inspectMap, setInspectMap] = useState<Record<number, RepoInspectData>>({});
  const [aiMd, setAiMd] = useState('');
  const [aiBusy, setAiBusy] = useState(false);
  const [aiErr, setAiErr] = useState('');
  const aiAbortRef = useRef<AbortController | null>(null);
  const aiReqIdRef = useRef(0);

  useEffect(() => {
    const ac = new AbortController();
    let alive = true;
    repos.forEach((r) => {
      const qs = new URLSearchParams({
        owner: r.owner,
        repo: r.name,
        branch: r.defaultBranch || 'main',
      });
      void request<RepoInspectData>(`/v1/github/inspect?${qs.toString()}`, {
        signal: ac.signal,
      })
        .then((res) => {
          if (alive && res) {
            setInspectMap((prev) => ({ ...prev, [r.id]: res }));
          }
        })
        .catch(() => {
          /* ignore */
        });
    });
    return () => {
      alive = false;
      ac.abort();
    };
  }, [repos]);

  useEffect(() => {
    return () => {
      aiAbortRef.current?.abort();
      aiAbortRef.current = null;
      aiReqIdRef.current += 1;
    };
  }, []);

  const handleRunAiCompare = async () => {
    aiAbortRef.current?.abort();
    const ac = new AbortController();
    aiAbortRef.current = ac;
    const reqId = ++aiReqIdRef.current;

    setAiBusy(true);
    setAiErr('');
    try {
      const payload = repos.map((r) => {
        const ins = inspectMap[r.id];
        return {
          fullName: r.fullName,
          description: r.description,
          language: r.language,
          stars: r.stars,
          license: r.license,
          frameworks: ins?.frameworks ?? [],
          verdictLabel: ins?.verdictLabel ?? '',
        };
      });
      const res = await request<{ markdown?: string; error?: string }>('/v1/github/compare-ai', {
        method: 'POST',
        body: { repos: payload },
        signal: ac.signal,
      });
      if (reqId !== aiReqIdRef.current) return;
      setAiMd(res?.markdown || '');
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return;
      if (reqId !== aiReqIdRef.current) return;
      setAiErr(e instanceof Error ? e.message : 'AI 对比生成失败');
    } finally {
      if (reqId === aiReqIdRef.current) {
        setAiBusy(false);
      }
    }
  };

  return (
    <div className="ghf-modal-backdrop" onClick={onClose}>
      <div
        className="ghf-compare-modal"
        role="dialog"
        aria-modal="true"
        aria-label="同类开源仓库横向对比"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ghf-compare-modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Icon name="compare" size={16} />
            <strong>同类开源仓库横向对比 ({repos.length})</strong>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button
              type="button"
              className="ghf-mini-btn is-primary"
              disabled={aiBusy}
              onClick={() => void handleRunAiCompare()}
            >
              {aiBusy ? 'AI 分析差异中…' : '✨ AI 核心差异总结'}
            </button>
            <button type="button" className="ghf-modal-close" aria-label="关闭" onClick={onClose}>
              <Icon name="x" size={16} />
            </button>
          </div>
        </div>

        {aiErr && <div className="ghf-banner is-error">{aiErr}</div>}
        {aiMd && (
          <div className="ghf-compare-ai-box">
            <div style={{ fontWeight: 700, marginBottom: 6, fontSize: 12.5 }}>AI 选型与差异结论</div>
            <div className="ghf-compare-ai-text">
              <RichMarkdownBody content={aiMd} />
            </div>
          </div>
        )}

        <div className="ghf-compare-table-wrap">
          <table className="ghf-compare-table">
            <thead>
              <tr>
                <th style={{ width: 110 }}>对比维度</th>
                {repos.map((r) => (
                  <th key={r.id}>
                    {isSafeExternalUrl(r.htmlUrl) ? (
                      <a href={r.htmlUrl} target="_blank" rel="noopener noreferrer">
                        {r.fullName}
                      </a>
                    ) : (
                      <span>{r.fullName}</span>
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Star / 增速</td>
                {repos.map((r) => {
                  const vel = computeStarVelocity(r, starHistory[String(r.id)]);
                  return (
                    <td key={r.id}>
                      <strong>★ {r.stars.toLocaleString()}</strong>
                      {vel.label ? <span className="ghf-vel-inline"> · 🔥 {vel.label}</span> : null}
                    </td>
                  );
                })}
              </tr>
              <tr>
                <td>复现体检</td>
                {repos.map((r) => {
                  const ins = inspectMap[r.id];
                  return (
                    <td key={r.id}>
                      {ins ? (
                        <>
                          <span
                            className={`ghf-verdict-pill ${
                              ins.verdict === 'ready'
                                ? 'is-good'
                                : ins.verdict === 'shell'
                                  ? 'is-bad'
                                  : 'is-warn'
                            }`}
                          >
                            {ins.verdictLabel}
                          </span>
                          <div style={{ fontSize: 11.5, opacity: 0.72, marginTop: 3 }}>
                            源码 {ins.codeFiles} 文件
                          </div>
                        </>
                      ) : (
                        <span style={{ opacity: 0.6 }}>扫描中…</span>
                      )}
                    </td>
                  );
                })}
              </tr>
              <tr>
                <td>框架 / 环境</td>
                {repos.map((r) => {
                  const ins = inspectMap[r.id];
                  return (
                    <td key={r.id}>
                      {ins ? (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                          {ins.torchSpec && <span className="ghf-env-chip is-tech">{ins.torchSpec}</span>}
                          {ins.frameworks.length > 0
                            ? ins.frameworks.map((f) => (
                                <span key={f} className="ghf-env-chip is-tech">
                                  {f}
                                </span>
                              ))
                            : r.language || '—'}
                          {ins.hasCudaOps && <span className="ghf-env-chip is-warn">CUDA .cu</span>}
                        </div>
                      ) : (
                        r.language || '—'
                      )}
                    </td>
                  );
                })}
              </tr>
              <tr>
                <td>协议 / 更新</td>
                {repos.map((r) => (
                  <td key={r.id}>
                    {r.license || '未声明'} · {(r.pushedAt || '').slice(0, 10)}
                  </td>
                ))}
              </tr>
              <tr>
                <td>简介</td>
                {repos.map((r) => (
                  <td key={r.id} style={{ fontSize: 12, lineHeight: 1.5 }}>
                    {r.description || '—'}
                  </td>
                ))}
              </tr>
              <tr>
                <td>操作</td>
                {repos.map((r) => (
                  <td key={r.id}>
                    <button
                      type="button"
                      className="ghf-mini-btn is-primary"
                      onClick={() => onDispatchLab(r, inspectMap[r.id] ?? null)}
                    >
                      派发给 ReadX Lab
                    </button>
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
});
