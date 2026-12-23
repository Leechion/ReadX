import { memo, useState } from 'react';
import { request } from '../../api/client';
import { Icon } from '../ui/Icon';
import type { GitHubRepoCard } from './GitHubFeedView';

export interface RepoPaperLink {
  kind: 'arxiv' | 'openreview' | 'doi' | 'pdf';
  id: string;
  label: string;
  url: string;
  pdfUrl: string;
}

export interface ReadmeLangVariant {
  code: string;
  label: string;
  file: string;
  native: boolean;
}

export interface RepoBadgeItem {
  id: string;
  label: string;
  tone: 'paper' | 'good' | 'tech' | 'neutral' | string;
}

export interface RepoDigestData {
  tldr: string;
  problem: string;
  approach: string;
  fitFor: string;
  reproduceDifficulty: string;
  reproduceTips: string;
  extraTags?: string[];
}

export interface RepoHealthData {
  status: 'active' | 'steady' | 'slow' | 'stale' | 'archived' | string;
  statusLabel: string;
  archived: boolean;
  daysSinceLastCommit?: number | null;
  commitsLast12Weeks: number;
  weeklyPulse: number[];
  openIssues: number;
  subscribers: number;
  latestCommit?: {
    sha: string;
    message: string;
    date: string;
    author: string;
  } | null;
  latestRelease?: {
    tag: string;
    name: string;
    publishedAt: string;
    htmlUrl: string;
    body: string;
  } | null;
}

export interface CustomChannel {
  id: string;
  label: string;
  query: string;
}

export interface GitHubFeedPrefs {
  customChannels: CustomChannel[];
  mutedTerms: string[];
  mutedRepos: string[];
  mutedLanguages: string[];
}

export const PRESET_CUSTOM_CHANNELS: ReadonlyArray<{ label: string; query: string }> = [
  { label: 'CBCT / CT', query: 'cbct OR "sparse-view" OR "ct reconstruction"' },
  { label: '3DGS / NeRF', query: '"gaussian splatting" OR 3dgs OR nerf' },
  { label: 'Mamba / SSM', query: 'mamba OR "state space" vision' },
  { label: '医学分割', query: '"medical image" segmentation OR nnunet OR sam' },
  { label: '多智能体', query: 'multi-agent OR mcp OR "coding agent"' },
];

export const PRESET_MUTE_TERMS: ReadonlyArray<string> = [
  'awesome-',
  'interview',
  'roadmap',
  'cheatsheet',
  'template',
];

export const AI_README_LANGS: ReadonlyArray<{ code: string; label: string }> = [
  { code: 'zh', label: '中文' },
  { code: 'en', label: 'English' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'zh-TW', label: '繁體' },
  { code: 'fr', label: 'Français' },
  { code: 'de', label: 'Deutsch' },
  { code: 'es', label: 'Español' },
];

function shortDate(iso?: string): string {
  return iso ? iso.slice(0, 10) : '';
}

function fmtStars(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(n);
}

/** #4 详情弹窗顶部小红书式多图 / GIF 轮播器 */
export const ModalImageCarousel = memo(function ModalImageCarousel({
  images,
  activeIdx,
  onChangeIdx,
  repoName,
  fallback,
}: {
  images: string[];
  activeIdx: number;
  onChangeIdx: (next: number) => void;
  repoName: string;
  fallback: React.ReactNode;
}) {
  const [broken, setBroken] = useState<Set<string>>(() => new Set());
  const valid = images.filter((u) => u && !broken.has(u));

  if (valid.length === 0) {
    return <div className="ghf-modal-cover">{fallback}</div>;
  }
  const safeIdx = Math.max(0, Math.min(activeIdx, valid.length - 1));
  const curUrl = valid[safeIdx]!;

  return (
    <div className="ghf-carousel">
      <div className="ghf-carousel-stage">
        <a
          href={curUrl}
          target="_blank"
          rel="noopener noreferrer"
          title="点击查看原图 / 动图"
          className="ghf-carousel-link"
        >
          <img
            src={curUrl}
            alt={`${repoName} 展示图 ${safeIdx + 1}`}
            className="ghf-carousel-img"
            referrerPolicy="no-referrer"
            onError={() => {
              setBroken((prev) => {
                const next = new Set(prev);
                next.add(curUrl);
                return next;
              });
            }}
          />
        </a>
        {valid.length > 1 && (
          <>
            <span className="ghf-carousel-counter">
              {safeIdx + 1} / {valid.length}
            </span>
            <button
              type="button"
              className="ghf-carousel-nav is-prev"
              aria-label="上一张图 (←)"
              onClick={() => onChangeIdx((safeIdx - 1 + valid.length) % valid.length)}
            >
              ‹
            </button>
            <button
              type="button"
              className="ghf-carousel-nav is-next"
              aria-label="下一张图 (→)"
              onClick={() => onChangeIdx((safeIdx + 1) % valid.length)}
            >
              ›
            </button>
          </>
        )}
      </div>
      {valid.length > 1 && (
        <div className="ghf-carousel-thumbs" role="tablist" aria-label="README 图片列表">
          {valid.map((u, idx) => (
            <button
              key={u}
              type="button"
              role="tab"
              aria-selected={idx === safeIdx}
              className={`ghf-carousel-thumb ${idx === safeIdx ? 'is-active' : ''}`}
              onClick={() => onChangeIdx(idx)}
            >
              <img src={u} alt="" referrerPolicy="no-referrer" loading="lazy" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
});

/** #1 从仓库反抓原论文 · 一键导入 ReadX 书架并翻译 */
export const RepoPapersBar = memo(function RepoPapersBar({
  papers,
}: {
  papers: RepoPaperLink[];
}) {
  const [statusMap, setStatusMap] = useState<Record<string, { state: 'idle' | 'busy' | 'done' | 'err'; msg?: string }>>({});

  if (papers.length === 0) return null;

  const handleImport = async (paper: RepoPaperLink) => {
    setStatusMap((prev) => ({ ...prev, [paper.url]: { state: 'busy' } }));
    try {
      await request('/v1/capture/smart-url', {
        method: 'POST',
        body: { url: paper.url, action: 'import_translate' },
      });
      setStatusMap((prev) => ({
        ...prev,
        [paper.url]: { state: 'done', msg: '已导入书架并开始翻译' },
      }));
    } catch (err) {
      setStatusMap((prev) => ({
        ...prev,
        [paper.url]: {
          state: 'err',
          msg: err instanceof Error ? err.message : '导入失败',
        },
      }));
    }
  };

  return (
    <div className="ghf-papers-bar">
      <div className="ghf-papers-head">
        <span className="ghf-section-label">发现关联论文 ({papers.length})</span>
        <span className="ghf-papers-tip">一键入库 ReadX 书架并自动排入翻译</span>
      </div>
      <div className="ghf-papers-list">
        {papers.map((p) => {
          const st = statusMap[p.url] || { state: 'idle' };
          return (
            <div key={p.url} className="ghf-paper-item">
              <span className="ghf-paper-kind">{p.kind.toUpperCase()}</span>
              <a
                className="ghf-paper-link"
                href={p.url}
                target="_blank"
                rel="noopener noreferrer"
                title={p.url}
              >
                {p.label} ↗
              </a>
              <button
                type="button"
                className={`ghf-mini-btn ${st.state === 'done' ? 'is-done' : 'is-primary'}`}
                disabled={st.state === 'busy' || st.state === 'done'}
                onClick={() => void handleImport(p)}
              >
                {st.state === 'busy'
                  ? '导入中…'
                  : st.state === 'done'
                    ? '已入库 ✓'
                    : '导入书架'}
              </button>
              {st.state === 'err' && st.msg && (
                <span className="ghf-inline-err">{st.msg}</span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
});

/** #2 AI 中文「种草笔记」速读 + 规则复现标签 */
export const RepoDigestPanel = memo(function RepoDigestPanel({
  badges,
  digest,
  loading,
  error,
  onGenerate,
}: {
  badges: RepoBadgeItem[];
  digest: RepoDigestData | null;
  loading: boolean;
  error: string;
  onGenerate: (force?: boolean) => void;
}) {
  return (
    <div className="ghf-digest-box">
      <div className="ghf-digest-head">
        <div className="ghf-badge-row">
          {badges.map((b) => (
            <span key={b.id} className={`ghf-cap-badge is-${b.tone}`}>
              {b.label}
            </span>
          ))}
          {digest?.reproduceDifficulty && (
            <span className="ghf-cap-badge is-diff">
              复现难度：{digest.reproduceDifficulty}
            </span>
          )}
          {digest?.extraTags?.map((t) => (
            <span key={t} className="ghf-cap-badge is-neutral">
              {t}
            </span>
          ))}
        </div>
        <button
          type="button"
          className="ghf-mini-btn"
          disabled={loading}
          onClick={() => onGenerate(Boolean(digest))}
        >
          <Icon name="sparkles" size={12} />
          <span>{loading ? '提炼中…' : digest ? '重新生成' : 'AI 中文速读'}</span>
        </button>
      </div>

      {error && <div className="ghf-inline-err" style={{ marginTop: 6 }}>{error}</div>}

      {digest && (
        <div className="ghf-digest-card">
          {digest.tldr && <div className="ghf-digest-tldr">{digest.tldr}</div>}
          <div className="ghf-digest-grid">
            {digest.problem && (
              <div>
                <strong>解决痛点</strong>
                <p>{digest.problem}</p>
              </div>
            )}
            {digest.approach && (
              <div>
                <strong>核心做法</strong>
                <p>{digest.approach}</p>
              </div>
            )}
            {digest.fitFor && (
              <div>
                <strong>适用场景</strong>
                <p>{digest.fitFor}</p>
              </div>
            )}
            {digest.reproduceTips && (
              <div>
                <strong>复现建议</strong>
                <p>{digest.reproduceTips}</p>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
});

/** #2 README 多语言切换条（支持原生多语言文件 + AI 一键互译任意语言） */
export const ReadmeLangBar = memo(function ReadmeLangBar({
  nativeLanguages,
  activeFile,
  aiLang,
  translating,
  translateError,
  detectedLang,
  onSelectNativeFile,
  onTranslateTo,
  onClearAiTranslation,
}: {
  nativeLanguages: ReadmeLangVariant[];
  activeFile: string;
  aiLang: string | null;
  translating: boolean;
  translateError: string;
  detectedLang: string;
  onSelectNativeFile: (file: string) => void;
  onTranslateTo: (code: string) => void;
  onClearAiTranslation: () => void;
}) {
  const [moreOpen, setMoreOpen] = useState(false);

  const quickLangs = AI_README_LANGS.slice(0, 4);
  const extraLangs = AI_README_LANGS.slice(4);

  const handlePickLang = (code: string) => {
    setMoreOpen(false);
    // 若仓库自带该语言原生 README，优先直接切原生文件（0 成本、更准确）
    const nativeHit = nativeLanguages.find(
      (n) => n.code.toLowerCase() === code.toLowerCase(),
    );
    if (nativeHit) {
      onClearAiTranslation();
      if (nativeHit.file !== activeFile) {
        onSelectNativeFile(nativeHit.file);
      }
      return;
    }
    if (detectedLang.toLowerCase() === code.toLowerCase()) {
      onClearAiTranslation();
      return;
    }
    onTranslateTo(code);
  };

  return (
    <div className="ghf-lang-bar">
      <span className="ghf-lang-title">README 语言</span>
      <div className="ghf-lang-pills">
        {nativeLanguages.map((n) => {
          const isCurrent = !aiLang && n.file === activeFile;
          return (
            <button
              key={`${n.code}-${n.file}`}
              type="button"
              className={`ghf-lang-pill ${isCurrent ? 'is-active' : ''}`}
              title={`仓库原生文档：${n.file}`}
              onClick={() => {
                onClearAiTranslation();
                if (n.file !== activeFile) onSelectNativeFile(n.file);
              }}
            >
              <span>{n.label}</span>
              <span className="ghf-lang-origin">原生</span>
            </button>
          );
        })}

        {quickLangs
          .filter(
            (q) =>
              !nativeLanguages.some(
                (n) => n.code.toLowerCase() === q.code.toLowerCase(),
              ),
          )
          .map((q) => {
            const isCurrent = aiLang === q.code;
            return (
              <button
                key={q.code}
                type="button"
                className={`ghf-lang-pill ${isCurrent ? 'is-active' : ''}`}
                disabled={translating}
                title={`使用 AI 翻译为 ${q.label}`}
                onClick={() => handlePickLang(q.code)}
              >
                <span>{q.label}</span>
                <span className="ghf-lang-origin">AI</span>
              </button>
            );
          })}

        <div className="ghf-lang-more">
          <button
            type="button"
            className="ghf-lang-pill"
            disabled={translating}
            onClick={() => setMoreOpen((v) => !v)}
          >
            更多 ▾
          </button>
          {moreOpen && (
            <div className="ghf-lang-dropdown">
              {extraLangs.map((ex) => (
                <button
                  key={ex.code}
                  type="button"
                  className={`ghf-lang-drop-item ${aiLang === ex.code ? 'is-active' : ''}`}
                  onClick={() => handlePickLang(ex.code)}
                >
                  {ex.label}
                </button>
              ))}
            </div>
          )}
        </div>

        {aiLang && (
          <button
            type="button"
            className="ghf-lang-pill"
            onClick={onClearAiTranslation}
          >
            看原文
          </button>
        )}
      </div>
      {translating && <span className="ghf-lang-status">AI 正在翻译 README…</span>}
      {translateError && <span className="ghf-inline-err">{translateError}</span>}
    </div>
  );
});

/** #10 项目健康度、12 周提交脉冲与最新 Release 速览 */
export const RepoHealthCard = memo(function RepoHealthCard({
  health,
  loading,
}: {
  health: RepoHealthData | null;
  loading: boolean;
}) {
  const [relOpen, setRelOpen] = useState(false);

  if (loading && !health) {
    return (
      <div className="ghf-health-card">
        <span className="ghf-section-label">健康度 & Release</span>
        <div className="ghf-skel-block" style={{ height: 34, borderRadius: 8 }} />
      </div>
    );
  }
  if (!health) return null;

  const pulse = health.weeklyPulse.length > 0 ? health.weeklyPulse : [];
  const maxPulse = Math.max(1, ...pulse);

  return (
    <div className="ghf-health-card">
      <div className="ghf-health-top">
        <span className={`ghf-health-badge is-${health.status}`}>
          ● {health.statusLabel}
        </span>
        <span className="ghf-health-sub">
          {health.daysSinceLastCommit != null
            ? health.daysSinceLastCommit === 0
              ? '今天有提交'
              : `${health.daysSinceLastCommit} 天前提交`
            : '提交活跃度'}
          {pulse.length > 0 ? ` · 近12周 ${health.commitsLast12Weeks} 次` : ''}
        </span>
      </div>

      {pulse.length > 0 && (
        <div className="ghf-pulse-wrap" title="近 12 周每周 Commit 活跃脉冲">
          <svg
            viewBox={`0 0 ${pulse.length * 14} 26`}
            className="ghf-pulse-svg"
            aria-label="近 12 周提交脉冲图"
          >
            {pulse.map((cnt, idx) => {
              const h = cnt === 0 ? 2 : Math.max(4, Math.round((cnt / maxPulse) * 22));
              return (
                <rect
                  key={idx}
                  x={idx * 14 + 2}
                  y={25 - h}
                  width={10}
                  height={h}
                  rx={2}
                  className={cnt === 0 ? 'ghf-pulse-bar-zero' : 'ghf-pulse-bar'}
                >
                  <title>{`第 ${idx + 1} 周：${cnt} 次提交`}</title>
                </rect>
              );
            })}
          </svg>
        </div>
      )}

      {health.latestCommit && (
        <div className="ghf-health-commit" title={health.latestCommit.message}>
          <code>{health.latestCommit.sha}</code>
          <span>{health.latestCommit.message}</span>
        </div>
      )}

      {health.latestRelease && health.latestRelease.tag && (
        <div className="ghf-health-release">
          <div className="ghf-health-release-head">
            <a
              href={health.latestRelease.htmlUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="ghf-release-tag"
            >
              Release {health.latestRelease.tag} ↗
            </a>
            <span className="ghf-health-sub">
              {shortDate(health.latestRelease.publishedAt)}
            </span>
            {health.latestRelease.body && (
              <button
                type="button"
                className="ghf-link-btn"
                onClick={() => setRelOpen((v) => !v)}
              >
                {relOpen ? '收起日志' : '更新日志'}
              </button>
            )}
          </div>
          {relOpen && health.latestRelease.body && (
            <pre className="ghf-release-body">{health.latestRelease.body}</pre>
          )}
        </div>
      )}
    </div>
  );
});

/** #7 详情页底部「你可能还喜欢 · 相似项目推荐」 */
export const SimilarReposStrip = memo(function SimilarReposStrip({
  items,
  loading,
  onSelectRepo,
}: {
  items: GitHubRepoCard[];
  loading: boolean;
  onSelectRepo: (repo: GitHubRepoCard) => void;
}) {
  if (!loading && items.length === 0) return null;

  return (
    <div className="ghf-similar-section">
      <div className="ghf-similar-head">
        <span className="ghf-section-label">你可能还喜欢 · 相似项目</span>
        <span className="ghf-papers-tip">点击可直接切换预览</span>
      </div>
      {loading && items.length === 0 ? (
        <div className="ghf-similar-grid">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="ghf-skel-block" style={{ height: 74, borderRadius: 12 }} />
          ))}
        </div>
      ) : (
        <div className="ghf-similar-grid">
          {items.map((r) => (
            <button
              key={r.id}
              type="button"
              className="ghf-similar-card"
              onClick={() => onSelectRepo(r)}
            >
              <div className="ghf-similar-top">
                {r.readmeImageUrl ? (
                  <img
                    src={r.readmeImageUrl}
                    alt=""
                    className="ghf-similar-thumb"
                    referrerPolicy="no-referrer"
                    loading="lazy"
                  />
                ) : (
                  <img
                    src={r.ownerAvatar}
                    alt=""
                    className="ghf-similar-thumb is-avatar"
                    referrerPolicy="no-referrer"
                    loading="lazy"
                  />
                )}
                <div className="ghf-similar-meta">
                  <strong>{r.fullName}</strong>
                  <span>
                    ★ {fmtStars(r.stars)}
                    {r.language ? ` · ${r.language}` : ''}
                  </span>
                </div>
              </div>
              {r.description && <p className="ghf-similar-desc">{r.description}</p>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
});

/** #5 自定义频道 & 屏蔽词管理弹窗 */
export const FeedPrefsModal = memo(function FeedPrefsModal({
  prefs,
  initialTab = 'channels',
  onSave,
  onClose,
}: {
  prefs: GitHubFeedPrefs;
  initialTab?: 'channels' | 'mute';
  onSave: (next: GitHubFeedPrefs) => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<'channels' | 'mute'>(initialTab);
  const [label, setLabel] = useState('');
  const [query, setQuery] = useState('');
  const [termDraft, setTermDraft] = useState('');
  const [langDraft, setLangDraft] = useState('');

  const addChannel = (lbl: string, q: string) => {
    const cleanLabel = lbl.trim();
    const cleanQuery = q.trim();
    if (!cleanLabel || !cleanQuery) return;
    if (prefs.customChannels.some((c) => c.label === cleanLabel)) return;
    const next: GitHubFeedPrefs = {
      ...prefs,
      customChannels: [
        ...prefs.customChannels,
        { id: `ch-${Date.now().toString(36)}`, label: cleanLabel, query: cleanQuery },
      ],
    };
    onSave(next);
    setLabel('');
    setQuery('');
  };

  const removeChannel = (id: string) => {
    onSave({
      ...prefs,
      customChannels: prefs.customChannels.filter((c) => c.id !== id),
    });
  };

  const addMuteTerm = (t: string) => {
    const clean = t.trim();
    if (!clean) return;
    if (prefs.mutedTerms.some((x) => x.toLowerCase() === clean.toLowerCase())) return;
    onSave({ ...prefs, mutedTerms: [...prefs.mutedTerms, clean] });
    setTermDraft('');
  };

  const removeMuteTerm = (t: string) => {
    onSave({ ...prefs, mutedTerms: prefs.mutedTerms.filter((x) => x !== t) });
  };

  const addMuteLang = (l: string) => {
    const clean = l.trim();
    if (!clean) return;
    if (prefs.mutedLanguages.some((x) => x.toLowerCase() === clean.toLowerCase())) return;
    onSave({ ...prefs, mutedLanguages: [...prefs.mutedLanguages, clean] });
    setLangDraft('');
  };

  const removeMuteLang = (l: string) => {
    onSave({ ...prefs, mutedLanguages: prefs.mutedLanguages.filter((x) => x !== l) });
  };

  const unmuteRepo = (fullName: string) => {
    onSave({ ...prefs, mutedRepos: prefs.mutedRepos.filter((x) => x !== fullName) });
  };

  return (
    <div className="ghf-modal-backdrop" onClick={onClose}>
      <div
        className="ghf-auth-modal ghf-prefs-modal"
        role="dialog"
        aria-modal="true"
        aria-label="自定义频道与屏蔽词"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ghf-prefs-head">
          <div className="ghf-window-seg" role="tablist">
            <button
              type="button"
              className={`ghf-window-btn ${tab === 'channels' ? 'is-active' : ''}`}
              onClick={() => setTab('channels')}
            >
              自定义频道 ({prefs.customChannels.length})
            </button>
            <button
              type="button"
              className={`ghf-window-btn ${tab === 'mute' ? 'is-active' : ''}`}
              onClick={() => setTab('mute')}
            >
              屏蔽词 & 不感兴趣 ({prefs.mutedTerms.length + prefs.mutedRepos.length + prefs.mutedLanguages.length})
            </button>
          </div>
          <button type="button" className="ghf-modal-close" aria-label="关闭" onClick={onClose}>
            <Icon name="x" size={16} />
          </button>
        </div>

        {tab === 'channels' ? (
          <div className="ghf-prefs-body">
            <p className="ghf-auth-modal-desc">
              添加你的科研或开发专属频道（支持 GitHub 搜索语法，如 <code>cbct OR "sparse-view"</code>），将直接显示在顶部频道栏。
            </p>
            <div className="ghf-preset-row">
              {PRESET_CUSTOM_CHANNELS.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  className="ghf-mini-btn"
                  onClick={() => addChannel(p.label, p.query)}
                >
                  + {p.label}
                </button>
              ))}
            </div>
            <div className="ghf-prefs-form">
              <input
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="频道名称（如：CBCT 重建）"
              />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder='GitHub 搜索词（如：cbct OR "cone-beam"）'
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addChannel(label, query);
                  }
                }}
              />
              <button
                type="button"
                className="ghf-action-btn is-primary"
                style={{ width: 'auto', padding: '0 14px', height: 34 }}
                onClick={() => addChannel(label, query)}
              >
                添加
              </button>
            </div>
            <div className="ghf-prefs-list">
              {prefs.customChannels.length === 0 ? (
                <span className="ghf-papers-tip">还没有自定义频道，点上方预设即可一键加入。</span>
              ) : (
                prefs.customChannels.map((ch) => (
                  <div key={ch.id} className="ghf-prefs-item">
                    <div>
                      <strong>{ch.label}</strong>
                      <code>{ch.query}</code>
                    </div>
                    <button type="button" className="ghf-mini-btn" onClick={() => removeChannel(ch.id)}>
                      删除
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        ) : (
          <div className="ghf-prefs-body">
            <p className="ghf-auth-modal-desc">
              屏蔽不感兴趣的关键字（如套壳榜单 <code>awesome-</code>）、编程语言或单个仓库，刷屏时自动隐藏。
            </p>
            <div className="ghf-preset-row">
              {PRESET_MUTE_TERMS.map((t) => (
                <button
                  key={t}
                  type="button"
                  className="ghf-mini-btn"
                  onClick={() => addMuteTerm(t)}
                >
                  + 屏蔽 {t}
                </button>
              ))}
            </div>
            <div className="ghf-prefs-form">
              <input
                type="text"
                value={termDraft}
                onChange={(e) => setTermDraft(e.target.value)}
                placeholder="输入屏蔽关键词（名称/简介/Topic 包含即隐藏）"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addMuteTerm(termDraft);
                  }
                }}
              />
              <button
                type="button"
                className="ghf-mini-btn is-primary"
                onClick={() => addMuteTerm(termDraft)}
              >
                添加屏蔽词
              </button>
            </div>
            <div className="ghf-prefs-form">
              <input
                type="text"
                value={langDraft}
                onChange={(e) => setLangDraft(e.target.value)}
                placeholder="屏蔽编程语言（如 PHP / Java / HTML）"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addMuteLang(langDraft);
                  }
                }}
              />
              <button
                type="button"
                className="ghf-mini-btn"
                onClick={() => addMuteLang(langDraft)}
              >
                屏蔽语言
              </button>
            </div>

            {prefs.mutedTerms.length > 0 && (
              <div className="ghf-mute-group">
                <span className="ghf-section-label">已屏蔽关键词</span>
                <div className="ghf-badge-row">
                  {prefs.mutedTerms.map((t) => (
                    <button key={t} type="button" className="ghf-mute-tag" onClick={() => removeMuteTerm(t)}>
                      {t} ×
                    </button>
                  ))}
                </div>
              </div>
            )}

            {prefs.mutedLanguages.length > 0 && (
              <div className="ghf-mute-group">
                <span className="ghf-section-label">已屏蔽语言</span>
                <div className="ghf-badge-row">
                  {prefs.mutedLanguages.map((l) => (
                    <button key={l} type="button" className="ghf-mute-tag" onClick={() => removeMuteLang(l)}>
                      {l} ×
                    </button>
                  ))}
                </div>
              </div>
            )}

            {prefs.mutedRepos.length > 0 && (
              <div className="ghf-mute-group">
                <span className="ghf-section-label">已标记「不感兴趣」的仓库 ({prefs.mutedRepos.length})</span>
                <div className="ghf-badge-row">
                  {prefs.mutedRepos.map((r) => (
                    <button key={r} type="button" className="ghf-mute-tag" onClick={() => unmuteRepo(r)}>
                      {r} ×
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
});
