import { useCallback, useEffect, useState } from 'react';
import type { DSGitHubSkillPreview, DSGitHubSkillRepo } from '@cbct/shared';
import { api } from '../../../api/client';
import { LabTactileButton, LabThinkingOrb } from './leibox/LabLeiBoxKit';
import './market-panels.css';

const SKILL_CATEGORIES: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'featured', label: '精选推荐' },
  { id: 'academic', label: '学术科研' },
  { id: 'coding', label: '编程工程' },
  { id: 'writing', label: '写作与展示' },
  { id: 'agent', label: 'Agent 编排' },
  { id: 'live', label: 'GitHub 全网实时' },
];

function formatStars(n: number): string {
  if (!n) return '';
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k`;
  return String(n);
}

export function GitHubSkillMarketPanel({
  onInstalled,
}: {
  onInstalled: (msg: string) => void;
}) {
  const [category, setCategory] = useState('featured');
  const [queryInput, setQueryInput] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [repos, setRepos] = useState<DSGitHubSkillRepo[]>([]);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState('');

  const [directRepo, setDirectRepo] = useState('');
  const [autoAssign, setAutoAssign] = useState(true);
  const [downloadingRepo, setDownloadingRepo] = useState('');
  const [statusBanner, setStatusBanner] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  // 仓库内含 SKILL.md 展开预览与勾选
  const [inspectingRepo, setInspectingRepo] = useState('');
  const [expandedRepo, setExpandedRepo] = useState('');
  const [inspectCache, setInspectCache] = useState<
    Record<string, { branch: string; skills: DSGitHubSkillPreview[]; message?: string }>
  >({});
  const [selectedMap, setSelectedMap] = useState<Record<string, string[]>>({});

  const loadRepos = useCallback(async (cat: string, q: string) => {
    setLoading(true);
    setNotice('');
    try {
      const res = await api.researchbotGitHubSkillsSearch({ category: cat, q });
      setRepos(res.items ?? []);
      if (res.remoteNotice) setNotice(res.remoteNotice);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : '连接 GitHub 搜索 Skill 失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRepos(category, activeQuery);
  }, [category, activeQuery, loadRepos]);

  const handleInspect = async (fullName: string) => {
    if (expandedRepo === fullName) {
      setExpandedRepo('');
      return;
    }
    setExpandedRepo(fullName);
    if (inspectCache[fullName]) return;

    setInspectingRepo(fullName);
    try {
      const res = await api.researchbotGitHubSkillsInspect(fullName);
      const skills = res.skills ?? [];
      setInspectCache((prev) => ({
        ...prev,
        [fullName]: { branch: res.branch || 'main', skills, message: res.message },
      }));
      setSelectedMap((prev) => ({
        ...prev,
        [fullName]: skills.map((s) => s.path),
      }));
    } catch (e) {
      setInspectCache((prev) => ({
        ...prev,
        [fullName]: {
          branch: 'main',
          skills: [],
          message: e instanceof Error ? e.message : '读取仓库目录树失败',
        },
      }));
    } finally {
      setInspectingRepo('');
    }
  };

  const handleDownload = async (
    repoSpec: string,
    opts?: { branch?: string; selectedPaths?: string[] },
  ) => {
    const clean = repoSpec.trim();
    if (!clean || downloadingRepo) return;
    setDownloadingRepo(clean);
    setStatusBanner(null);
    try {
      const res = await api.researchbotGitHubSkillsDownload({
        repo: clean,
        branch: opts?.branch,
        selectedPaths: opts?.selectedPaths,
        autoAssign,
      });
      const text = `已从 GitHub（${res.repo}）下载并安装 ${res.installedCount} 个 Skill 到「${res.pack}」${
        autoAssign ? '，并自动按职责分配给 Bot 团队' : ''
      }。`;
      setStatusBanner({ kind: 'ok', text });
      if (clean === directRepo.trim()) setDirectRepo('');
      onInstalled(text);
      void loadRepos(category, activeQuery);
    } catch (e) {
      setStatusBanner({
        kind: 'err',
        text: e instanceof Error ? e.message : '从 GitHub 下载 Skill 失败',
      });
    } finally {
      setDownloadingRepo('');
    }
  };

  return (
    <div className="rxm-wrap">
      <div className="bt-set-card dsb-pad-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div className="dsb-sec-between">
          <strong style={{ fontSize: 13.5 }}>GitHub Skill 下载</strong>
          {Boolean(downloadingRepo || inspectingRepo) && <LabThinkingOrb state="weaving" size={20} />}
        </div>

        <div className="dsb-inline-row" style={{ gap: 8 }}>
          <input
            className="bt-input"
            style={{ flex: 1 }}
            placeholder="粘贴任意 GitHub 仓库（如 anthropics/skills 或 https://github.com/owner/repo/tree/main/skills/xxx）"
            value={directRepo}
            onChange={(e) => setDirectRepo(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && directRepo.trim()) void handleDownload(directRepo);
            }}
          />
          <button
            type="button"
            className="bt-more"
            disabled={!directRepo.trim() || Boolean(inspectingRepo)}
            onClick={() => void handleInspect(directRepo.trim())}
          >
            预览目录
          </button>
          <LabTactileButton
            variant="primary"
            size="sm"
            disabled={!directRepo.trim() || Boolean(downloadingRepo)}
            onClick={() => void handleDownload(directRepo)}
          >
            {downloadingRepo === directRepo.trim() ? '下载中…' : '一键下载'}
          </LabTactileButton>
        </div>

        <label className="rxm-check-line">
          <input
            type="checkbox"
            checked={autoAssign}
            onChange={(e) => setAutoAssign(e.target.checked)}
          />
          <span>下载完成后自动按科研角色职责分配给对应 Bot</span>
        </label>

        {expandedRepo && expandedRepo === directRepo.trim() && inspectCache[expandedRepo] && (
          <div className="rxm-inspect-box">
            {inspectCache[expandedRepo]!.skills.length === 0 ? (
              <div className="bt-set-hint">{inspectCache[expandedRepo]!.message || '未发现 SKILL.md'}</div>
            ) : (
              <>
                <div className="dsb-sec-between">
                  <strong style={{ fontSize: 12 }}>
                    发现 {inspectCache[expandedRepo]!.skills.length} 个 Skill
                  </strong>
                  <LabTactileButton
                    variant="primary"
                    size="sm"
                    disabled={Boolean(downloadingRepo) || !(selectedMap[expandedRepo]?.length)}
                    onClick={() =>
                      void handleDownload(expandedRepo, {
                        branch: inspectCache[expandedRepo]!.branch,
                        selectedPaths: selectedMap[expandedRepo],
                      })
                    }
                  >
                    下载已选 ({selectedMap[expandedRepo]?.length ?? 0})
                  </LabTactileButton>
                </div>
                <div className="rxm-inspect-list">
                  {inspectCache[expandedRepo]!.skills.map((sk) => {
                    const checked = (selectedMap[expandedRepo] ?? []).includes(sk.path);
                    return (
                      <label key={sk.path} className="rxm-inspect-row">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            setSelectedMap((prev) => {
                              const cur = new Set(prev[expandedRepo] ?? []);
                              if (e.target.checked) cur.add(sk.path);
                              else cur.delete(sk.path);
                              return { ...prev, [expandedRepo]: Array.from(cur) };
                            });
                          }}
                        />
                        <div className="rxm-inspect-meta">
                          <div>
                            <span className="rxm-inspect-name">{sk.name}</span>
                            <span className="rxm-inspect-path">{sk.path}</span>
                          </div>
                          {sk.description && <div className="rxm-inspect-desc">{sk.description}</div>}
                        </div>
                      </label>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        )}

        {statusBanner && (
          <div
            className="rxm-notice"
            style={{
              borderColor:
                statusBanner.kind === 'err' ? 'rgba(239,68,68,0.45)' : 'rgba(16,185,129,0.45)',
              background:
                statusBanner.kind === 'err' ? 'rgba(239,68,68,0.08)' : 'rgba(16,185,129,0.08)',
              color: statusBanner.kind === 'err' ? '#ef4444' : '#10b981',
            }}
          >
            {statusBanner.text}
          </div>
        )}
      </div>

      <div className="rxm-subtabs">
        <div className="rxm-cats">
          {SKILL_CATEGORIES.map((c) => (
            <button
              key={c.id}
              type="button"
              className="bt-main-pill"
              aria-pressed={category === c.id}
              onClick={() => setCategory(c.id)}
            >
              {c.label}
            </button>
          ))}
        </div>

        <div className="rxm-toolbar" style={{ flex: 1, justifyContent: 'flex-end' }}>
          <input
            className="bt-input rxm-search"
            placeholder="搜索 GitHub 技能（如 latex / arxiv / pdf / ppt / python / review）…"
            value={queryInput}
            onChange={(e) => setQueryInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') setActiveQuery(queryInput.trim());
            }}
          />
          <LabTactileButton
            variant="primary"
            size="sm"
            disabled={loading}
            onClick={() => setActiveQuery(queryInput.trim())}
          >
            {loading ? '搜索中…' : '搜 GitHub'}
          </LabTactileButton>
        </div>
      </div>

      {notice && <div className="rxm-notice">{notice}</div>}

      {loading ? (
        <div className="rxm-empty">正在从 GitHub 检索 Skill 仓库…</div>
      ) : repos.length === 0 ? (
        <div className="rxm-empty">
          未找到匹配的 GitHub Skill 仓库，可更换关键词或直接上方粘贴仓库地址一键下载。
        </div>
      ) : (
        <div className="rxm-grid">
          {repos.map((repo) => {
            const isBusy = downloadingRepo === repo.fullName;
            const isInspecting = inspectingRepo === repo.fullName;
            const isOpen = expandedRepo === repo.fullName;
            const inspected = inspectCache[repo.fullName];
            const selected = selectedMap[repo.fullName] ?? [];
            const installed = Boolean(repo.installedPack);

            return (
              <div key={repo.fullName} className={`rxm-card ${installed ? 'is-installed' : ''}`}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div className="rxm-card-head">
                    <div className="rxm-card-title-wrap">
                      {repo.ownerAvatar ? (
                        <img
                          className="rxm-avatar"
                          src={repo.ownerAvatar}
                          alt={repo.owner}
                          loading="lazy"
                        />
                      ) : (
                        <span className="rxm-avatar">{repo.owner.slice(0, 2).toUpperCase()}</span>
                      )}
                      <div style={{ minWidth: 0 }}>
                        <div className="rxm-card-title">{repo.fullName}</div>
                        <div className="rxm-card-author">
                          {repo.owner}
                          {repo.language ? ` · ${repo.language}` : ''}
                        </div>
                      </div>
                    </div>
                    {repo.stars > 0 && (
                      <span className="rxm-badge rxm-badge--star">★ {formatStars(repo.stars)}</span>
                    )}
                  </div>

                  <div className="rxm-card-desc" title={repo.description}>
                    {repo.description}
                  </div>

                  <div className="rxm-tags">
                    {repo.featured && <span className="rxm-badge rxm-badge--official">精选</span>}
                    {installed && (
                      <span className="rxm-badge rxm-badge--installed">
                        已安装 ({repo.installedCount})
                      </span>
                    )}
                    {repo.topics.slice(0, 4).map((t) => (
                      <span key={t} className="rxm-badge">
                        {t}
                      </span>
                    ))}
                  </div>

                  {isOpen && (
                    <div className="rxm-inspect-box">
                      {isInspecting ? (
                        <div className="bt-set-hint">正在扫描仓库中的 SKILL.md…</div>
                      ) : !inspected || inspected.skills.length === 0 ? (
                        <div className="bt-set-hint">
                          {inspected?.message || '该仓库中暂未检测到 SKILL.md 文件'}
                        </div>
                      ) : (
                        <>
                          <div className="dsb-sec-between">
                            <span style={{ fontSize: 11.5, fontWeight: 600 }}>
                              内含 {inspected.skills.length} 个 Skill（已选 {selected.length}）
                            </span>
                            <div style={{ display: 'flex', gap: 6 }}>
                              <button
                                type="button"
                                className="bt-more"
                                onClick={() =>
                                  setSelectedMap((prev) => ({
                                    ...prev,
                                    [repo.fullName]:
                                      selected.length === inspected.skills.length
                                        ? []
                                        : inspected.skills.map((s) => s.path),
                                  }))
                                }
                              >
                                {selected.length === inspected.skills.length ? '全不选' : '全选'}
                              </button>
                              <LabTactileButton
                                variant="primary"
                                size="sm"
                                disabled={isBusy || selected.length === 0}
                                onClick={() =>
                                  void handleDownload(repo.fullName, {
                                    branch: inspected.branch,
                                    selectedPaths: selected,
                                  })
                                }
                              >
                                下载所选 ({selected.length})
                              </LabTactileButton>
                            </div>
                          </div>
                          <div className="rxm-inspect-list">
                            {inspected.skills.map((sk) => {
                              const checked = selected.includes(sk.path);
                              return (
                                <label key={sk.path} className="rxm-inspect-row">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={(e) => {
                                      setSelectedMap((prev) => {
                                        const cur = new Set(prev[repo.fullName] ?? []);
                                        if (e.target.checked) cur.add(sk.path);
                                        else cur.delete(sk.path);
                                        return { ...prev, [repo.fullName]: Array.from(cur) };
                                      });
                                    }}
                                  />
                                  <div className="rxm-inspect-meta">
                                    <div>
                                      <span className="rxm-inspect-name">{sk.name}</span>
                                      <span className="rxm-inspect-path">{sk.path}</span>
                                    </div>
                                    {sk.description && (
                                      <div className="rxm-inspect-desc">{sk.description}</div>
                                    )}
                                  </div>
                                </label>
                              );
                            })}
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>

                <div className="rxm-card-foot">
                  <div className="rxm-card-links">
                    <a
                      className="rxm-link"
                      href={repo.htmlUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      GitHub ↗
                    </a>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="bt-more"
                      disabled={isInspecting}
                      onClick={() => void handleInspect(repo.fullName)}
                    >
                      {isInspecting ? '扫描中…' : isOpen ? '收起' : '查看 Skill'}
                    </button>
                    <LabTactileButton
                      variant={installed ? 'neutral' : 'primary'}
                      size="sm"
                      disabled={isBusy}
                      onClick={() =>
                        void handleDownload(repo.fullName, { branch: repo.defaultBranch })
                      }
                    >
                      {isBusy ? '下载中…' : installed ? '更新整包' : '一键下载'}
                    </LabTactileButton>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
