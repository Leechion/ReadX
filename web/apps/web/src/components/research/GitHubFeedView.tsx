import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { request } from '../../api/client';
import {
  askLingshuFromWorkbench,
  localDay,
  type WorkbenchData,
} from '../../lib/researchWorkbench';
import { Icon } from '../ui/Icon';
import {
  FeedPrefsModal,
  ModalImageCarousel,
  ReadmeLangBar,
  RepoDigestPanel,
  RepoHealthCard,
  RepoPapersBar,
  SimilarReposStrip,
  type GitHubFeedPrefs,
  type ReadmeLangVariant,
  type RepoBadgeItem,
  type RepoDigestData,
  type RepoHealthData,
  type RepoPaperLink,
} from './GitHubFeedExtras';
import {
  DispatchToLabModal,
  type DispatchToLabContext,
} from '../reader/DispatchToLabModal';
import {
  PRESET_SAVED_TAGS,
  RepoCompareModal,
  RepoCompareTray,
  RepoInspectPanel,
  SavedMetaEditor,
  computeStarVelocity,
  isResearchCodeRepo,
  type GitHubProState,
  type LibraryMatchInfo,
  type RepoInspectData,
  type SavedRepoMeta,
} from './GitHubFeedPro';
import './github-feed.css';

export interface GitHubRepoCard {
  id: number;
  fullName: string;
  name: string;
  owner: string;
  ownerAvatar: string;
  description: string;
  language: string;
  stars: number;
  forks: number;
  watchers: number;
  openIssues: number;
  topics: string[];
  license: string;
  htmlUrl: string;
  homepage: string;
  defaultBranch: string;
  createdAt: string;
  updatedAt: string;
  pushedAt: string;
  ogImageUrl: string;
  readmeImageUrl?: string;
  readmeImages?: string[];
}

export interface GitHubUserProfile {
  login: string;
  name: string;
  avatarUrl: string;
  bio: string;
  company?: string;
  location?: string;
  blog?: string;
  htmlUrl: string;
  publicRepos: number;
  followers: number;
  following: number;
  type?: string;
}

type CategoryKey = 'discover' | 'for_you' | 'ai' | 'cv' | 'rust' | 'python' | 'tools' | 'skills' | 'saved' | 'starred';
type TimeWindow = 'week' | 'month' | 'all';

const CATEGORIES: ReadonlyArray<{ key: CategoryKey; label: string }> = [
  { key: 'discover', label: '发现' },
  { key: 'for_you', label: '为你推荐' },
  { key: 'ai', label: 'AI / 大模型' },
  { key: 'cv', label: '视觉 / 医学' },
  { key: 'rust', label: 'Rust' },
  { key: 'python', label: 'Python' },
  { key: 'tools', label: '效率神器' },
  { key: 'skills', label: 'Agent 技能' },
  { key: 'saved', label: '收藏' },
];

const WINDOWS: ReadonlyArray<{ key: TimeWindow; label: string }> = [
  { key: 'week', label: '7天' },
  { key: 'month', label: '30天' },
  { key: 'all', label: '总榜' },
];

const ASPECT_RATIOS = ['4 / 3', '1 / 1', '5 / 6', '16 / 10', '6 / 5'];

function formatCount(n: number): string {
  if (n >= 10000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function shortDate(iso: string): string {
  return iso ? iso.slice(0, 10) : '';
}

function pickAspectRatio(id: number): string {
  return ASPECT_RATIOS[Math.abs(id) % ASPECT_RATIOS.length] || '4 / 3';
}

function isSafeHref(raw: string): boolean {
  return /^(https?:|mailto:)/i.test(raw.trim());
}

function isSafeHttpUrl(raw?: string): boolean {
  return Boolean(raw && /^https?:\/\//i.test(raw.trim()));
}

function resolveReadmeAsset(raw: string, fullName: string, branch: string): string {
  const clean = raw.trim().replace(/^["'<>]+|["'<>]+$/g, '');
  if (!clean || clean.startsWith('data:') || clean.startsWith('#')) return '';
  if (/^https?:\/\//i.test(clean)) {
    const blobMatch = clean.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/i);
    if (blobMatch) {
      return `https://raw.githubusercontent.com/${blobMatch[1]}/${blobMatch[2]}/${blobMatch[3]}/${blobMatch[4]?.split('?')[0] || ''}`;
    }
    return clean;
  }
  if (clean.startsWith('//')) return `https:${clean}`;
  const rel = clean.replace(/^\.\//, '').replace(/^\/+/, '').split('#')[0] || '';
  if (!rel) return '';
  return `https://raw.githubusercontent.com/${fullName}/${branch || 'main'}/${rel}`;
}

function isReadmeBadgeUrl(url: string): boolean {
  const low = url.toLowerCase();
  return /shields\.io|badgen\.net|badge\.fury|forthebadge|star-history\.com|trendshift\.io|codecov\.io|visitor-badge|komarev\.com|github-readme-stats|coderabbit\.ai|actions\/workflows/.test(low);
}

/** 增强 README Markdown 渲染器：支持真实图片直链、代码块复制、标题、列表、引用与链接。 */
const ReadmeMarkdown = memo(function ReadmeMarkdown({
  content,
  fullName,
  branch,
}: {
  content: string;
  fullName: string;
  branch: string;
}) {
  const segments = useMemo(() => {
    // 把 HTML <img> 转换为 Markdown 图片语法，移除注释与布局容器标签
    const cleaned = content
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<img[^>]*src=["']([^"']+)["'][^>]*>/gi, (_m, src: string) => {
        const resolved = resolveReadmeAsset(src, fullName, branch);
        if (!resolved || isReadmeBadgeUrl(resolved)) return '';
        return `\n![image](${resolved})\n`;
      })
      .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, '')
      .replace(/<\/?(?:div|p|center|picture|source|span|br|sub|sup|details|summary|table|thead|tbody|tr|td|th|h[1-6]|a)[^>]*>/gi, '\n');
    const out: Array<{ kind: 'text' | 'code'; body: string }> = [];
    const fenceRe = /```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)(?:```|$)/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = fenceRe.exec(cleaned)) !== null) {
      if (m.index > last) out.push({ kind: 'text', body: cleaned.slice(last, m.index) });
      out.push({ kind: 'code', body: (m[1] ?? '').replace(/\n$/, '') });
      last = m.index + m[0].length;
    }
    if (last < cleaned.length) out.push({ kind: 'text', body: cleaned.slice(last) });
    return out;
  }, [content, fullName, branch]);

  const renderInline = (src: string): ReactNode[] => {
    const re = /(\*\*[^*\n]+\*\*|`[^`\n]+`|\[([^\]\n]+)\]\(([^)\s]+)\))/g;
    const out: ReactNode[] = [];
    let last = 0;
    let m: RegExpExecArray | null;
    let k = 0;
    while ((m = re.exec(src)) !== null) {
      if (m.index > last) out.push(src.slice(last, m.index));
      const tok = m[0];
      if (tok.startsWith('**') && tok.endsWith('**')) {
        out.push(<strong key={k++}>{tok.slice(2, -2)}</strong>);
      } else if (tok.startsWith('`') && tok.endsWith('`')) {
        out.push(<code key={k++}>{tok.slice(1, -1)}</code>);
      } else if (m[2] !== undefined && m[3] !== undefined && isSafeHref(m[3])) {
        out.push(
          <a key={k++} href={m[3]} target="_blank" rel="noopener noreferrer">
            {m[2]}
          </a>,
        );
      } else {
        out.push(m[2] || tok);
      }
      last = m.index + tok.length;
    }
    if (last < src.length) out.push(src.slice(last));
    return out;
  };

  return (
    <div className="ghf-readme">
      {segments.map((seg, si) => {
        if (seg.kind === 'code') {
          return (
            <pre key={si}>
              <code>{seg.body}</code>
            </pre>
          );
        }
        const blocks: ReactNode[] = [];
        const lines = seg.body.split('\n');
        let list: string[] = [];
        let pLines: string[] = [];

        const flushP = () => {
          if (pLines.length === 0) return;
          const joined = pLines.join(' ').trim();
          if (joined) blocks.push(<p key={`p-${si}-${blocks.length}`}>{renderInline(joined)}</p>);
          pLines = [];
        };
        const flushList = () => {
          if (list.length === 0) return;
          blocks.push(
            <ul key={`l-${si}-${blocks.length}`}>
              {list.map((it, i) => (
                <li key={i}>{renderInline(it)}</li>
              ))}
            </ul>,
          );
          list = [];
        };

        for (const raw of lines) {
          const line = raw.trim();
          if (!line) {
            flushP();
            flushList();
            continue;
          }
          const imgMatch = line.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/);
          if (imgMatch?.[2]) {
            flushP();
            flushList();
            const resolved = resolveReadmeAsset(imgMatch[2], fullName, branch);
            if (resolved && !isReadmeBadgeUrl(resolved)) {
              blocks.push(
                <img
                  key={`img-${si}-${blocks.length}`}
                  src={resolved}
                  alt={imgMatch[1] || ''}
                  className="ghf-readme-img"
                  referrerPolicy="no-referrer"
                  decoding="async"
                  onError={(e) => {
                    e.currentTarget.style.display = 'none';
                  }}
                />,
              );
            }
            continue;
          }
          if (/^-{3,}$|^\*{3,}$/.test(line)) {
            flushP();
            flushList();
            blocks.push(<hr key={`hr-${si}-${blocks.length}`} className="ghf-readme-hr" />);
            continue;
          }
          const bq = line.match(/^>\s+(.+)/);
          if (bq?.[1]) {
            flushP();
            flushList();
            blocks.push(
              <blockquote key={`bq-${si}-${blocks.length}`} className="ghf-readme-quote">
                {renderInline(bq[1])}
              </blockquote>,
            );
            continue;
          }
          const h = line.match(/^(#{1,4})\s+(.+)/);
          if (h?.[1] && h[2]) {
            flushP();
            flushList();
            const lv = h[1].length;
            if (lv === 1) blocks.push(<h1 key={`h-${si}-${blocks.length}`}>{renderInline(h[2])}</h1>);
            else if (lv === 2) blocks.push(<h2 key={`h-${si}-${blocks.length}`}>{renderInline(h[2])}</h2>);
            else blocks.push(<h3 key={`h-${si}-${blocks.length}`}>{renderInline(h[2])}</h3>);
            continue;
          }
          const li = line.match(/^[-*•]\s+(.+)/);
          if (li?.[1]) {
            flushP();
            list.push(li[1]);
            continue;
          }
          flushList();
          pLines.push(line);
        }
        flushP();
        flushList();
        return <div key={si}>{blocks}</div>;
      })}
    </div>
  );
});

const HeartIcon = ({ filled }: { filled: boolean }) => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill={filled ? 'currentColor' : 'none'}
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
  </svg>
);

const RepoAvatar = memo(function RepoAvatar({
  src,
  name,
  size = 20,
}: {
  src?: string;
  name: string;
  size?: number;
}) {
  const [failed, setFailed] = useState(false);
  const initial = (name || '?').slice(0, 1).toUpperCase();
  if (!src || failed) {
    return (
      <span
        className="ghf-avatar ghf-avatar-fallback"
        style={{ width: size, height: size, fontSize: Math.max(9, Math.round(size * 0.48)) }}
        aria-hidden="true"
      >
        {initial}
      </span>
    );
  }
  return (
    <img
      src={src}
      alt=""
      className="ghf-avatar"
      style={{ width: size, height: size }}
      referrerPolicy="no-referrer"
      decoding="async"
      onError={() => setFailed(true)}
    />
  );
});

const RepoCover = memo(function RepoCover({
  repo,
  showBadge = true,
}: {
  repo: GitHubRepoCard;
  ratio?: string;
  showBadge?: boolean;
}) {
  const rawList = useMemo(() => {
    const arr = Array.isArray(repo.readmeImages) && repo.readmeImages.length > 0
      ? repo.readmeImages
      : repo.readmeImageUrl
        ? [repo.readmeImageUrl]
        : [];
    return arr.filter(Boolean);
  }, [repo.readmeImageUrl, repo.readmeImages]);

  const [broken, setBroken] = useState<Set<string>>(() => new Set());
  const [imgIdx, setImgIdx] = useState(0);

  useEffect(() => {
    setBroken(new Set());
    setImgIdx(0);
  }, [repo.id, repo.readmeImageUrl]);

  const valid = rawList.filter((u) => !broken.has(u));
  const safeIdx = Math.max(0, Math.min(imgIdx, Math.max(0, valid.length - 1)));
  const curUrl = valid[safeIdx];

  if (curUrl) {
    return (
      <div className="ghf-cover ghf-cover-is-img">
        <img
          src={curUrl}
          alt={repo.fullName}
          className="ghf-cover-img"
          referrerPolicy="no-referrer"
          decoding="async"
          onError={() => {
            setBroken((prev) => {
              const next = new Set(prev);
              next.add(curUrl);
              return next;
            });
          }}
        />
        {showBadge && repo.language && (
          <span className="ghf-cover-badge">{repo.language}</span>
        )}
        {valid.length > 1 && (
          <>
            <span className="ghf-card-multi-badge">
              {safeIdx + 1}/{valid.length}
            </span>
            <button
              type="button"
              className="ghf-card-img-nav is-prev"
              aria-label="上一张预览图"
              onClick={(e) => {
                e.stopPropagation();
                setImgIdx((safeIdx - 1 + valid.length) % valid.length);
              }}
            >
              ‹
            </button>
            <button
              type="button"
              className="ghf-card-img-nav is-next"
              aria-label="下一张预览图"
              onClick={(e) => {
                e.stopPropagation();
                setImgIdx((safeIdx + 1) % valid.length);
              }}
            >
              ›
            </button>
            <div className="ghf-card-dots" aria-hidden="true">
              {valid.map((u, i) => (
                <span key={u} className={`ghf-card-dot ${i === safeIdx ? 'is-active' : ''}`} />
              ))}
            </div>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="ghf-cover ghf-cover-is-poster">
      <div className="ghf-cover-poster">
        <div className="ghf-poster-head">
          <RepoAvatar src={repo.ownerAvatar} name={repo.owner} size={42} />
          {showBadge && repo.language && (
            <span className="ghf-poster-lang">{repo.language}</span>
          )}
        </div>
        <div className="ghf-poster-path">
          <span className="ghf-poster-owner">{repo.owner}/</span>
          <span className="ghf-poster-title">{repo.name}</span>
        </div>
        {repo.description ? (
          <p className="ghf-poster-desc">{repo.description}</p>
        ) : null}
        <div className="ghf-poster-meta">
          <span>★ {formatCount(repo.stars)}</span>
          {repo.forks > 0 && <span>⑂ {formatCount(repo.forks)}</span>}
          {repo.license && <span>{repo.license}</span>}
        </div>
      </div>
    </div>
  );
});

const GitHubMark = ({ size = 15 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2z" />
  </svg>
);

const RepoWaterfallCard = memo(function RepoWaterfallCard({
  repo,
  saved,
  focused = false,
  seen = false,
  compared = false,
  velocity,
  libraryMatch,
  savedMeta,
  onOpen,
  onOpenAuthor,
  onToggleSave,
  onAskLingshu,
  onMuteRepo,
  onToggleCompare,
}: {
  repo: GitHubRepoCard;
  saved: boolean;
  focused?: boolean;
  seen?: boolean;
  compared?: boolean;
  velocity?: { perDay: number; label: string; isDarkHorse: boolean };
  libraryMatch?: LibraryMatchInfo;
  savedMeta?: SavedRepoMeta;
  onOpen: (repo: GitHubRepoCard) => void;
  onOpenAuthor: (login: string, avatar?: string) => void;
  onToggleSave: (repo: GitHubRepoCard) => void;
  onAskLingshu?: (repo: GitHubRepoCard) => void;
  onMuteRepo?: (repo: GitHubRepoCard) => void;
  onToggleCompare?: (repo: GitHubRepoCard) => void;
}) {
  const ratio = pickAspectRatio(repo.id);
  return (
    <article
      className={`ghf-card ${focused ? 'is-kbd-focused' : ''} ${seen ? 'is-seen' : ''}`}
      data-repo-id={repo.id}
      style={{ position: 'relative' }}
      onClick={() => onOpen(repo)}
    >
      {onMuteRepo && (
        <button
          type="button"
          className="ghf-card-mute-btn"
          title="不感兴趣（不再展示此项目）"
          aria-label={`屏蔽项目 ${repo.fullName}`}
          onClick={(e) => {
            e.stopPropagation();
            onMuteRepo(repo);
          }}
        >
          ×
        </button>
      )}
      <RepoCover repo={repo} ratio={ratio} />
      <div className="ghf-card-body">
        {(velocity?.label || velocity?.isDarkHorse || libraryMatch || seen) && (
          <div className="ghf-card-signals">
            {velocity?.isDarkHorse ? (
              <span className="ghf-vel-badge is-hot" title={`日均增速约 ${Math.round(velocity.perDay)} Stars/天`}>
                🔥 新晋黑马 {velocity.label}
              </span>
            ) : velocity?.label ? (
              <span className="ghf-vel-badge" title={`日均增速约 ${Math.round(velocity.perDay)} Stars/天`}>
                🔥 {velocity.label}
              </span>
            ) : null}
            {libraryMatch && (
              <span
                className="ghf-lib-badge"
                title={`已关联本地书库论文：${libraryMatch.title}`}
              >
                📚 书库关联
              </span>
            )}
            {seen && <span className="ghf-seen-pill">已读</span>}
          </div>
        )}
        <h3 className="ghf-card-title">{repo.name}</h3>
        {repo.description ? <p className="ghf-card-desc">{repo.description}</p> : null}
        {savedMeta && (savedMeta.tags.length > 0 || savedMeta.note) && (
          <div className="ghf-card-saved-meta">
            {savedMeta.tags.slice(0, 3).map((t) => (
              <span key={t} className="ghf-saved-mini-tag">{t}</span>
            ))}
            {savedMeta.note && <p className="ghf-saved-mini-note">“{savedMeta.note}”</p>}
          </div>
        )}
        {repo.topics.length > 0 && (
          <div className="ghf-card-tags">
            {repo.topics.slice(0, 3).map((t) => (
              <span key={t} className="ghf-tag">#{t}</span>
            ))}
          </div>
        )}
        <div className="ghf-card-foot">
          <button
            type="button"
            className="ghf-author ghf-author-btn"
            title={`查看 ${repo.owner} 的所有仓库`}
            onClick={(e) => {
              e.stopPropagation();
              onOpenAuthor(repo.owner, repo.ownerAvatar);
            }}
          >
            <RepoAvatar src={repo.ownerAvatar} name={repo.owner} size={20} />
            <span className="ghf-author-name">{repo.owner}</span>
          </button>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            {onToggleCompare && (
              <button
                type="button"
                className={`ghf-like-btn ${compared ? 'is-saved' : ''}`}
                title={compared ? '移出横向对比篮' : '加入横向对比篮（最多 4 个）'}
                aria-label={`对比仓库 ${repo.fullName}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleCompare(repo);
                }}
              >
                <Icon name="compare" size={12} />
              </button>
            )}
            {onAskLingshu ? (
              <button
                type="button"
                className="ghf-like-btn"
                title="让灵枢阅读仓库 README、评估并转入研究想法画布"
                aria-label={`让灵枢评估仓库 ${repo.fullName}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onAskLingshu(repo);
                }}
              >
                <Icon name="sparkles" size={13} />
              </button>
            ) : null}
            <button
              type="button"
              className={`ghf-like-btn ${saved ? 'is-saved' : ''}`}
              title={saved ? '取消收藏' : '收藏到小红书清单'}
              onClick={(e) => {
                e.stopPropagation();
                onToggleSave(repo);
              }}
            >
              <HeartIcon filled={saved} />
              <span>{formatCount(repo.stars)}</span>
            </button>
          </div>
        </div>
      </div>
    </article>
  );
});

export function GitHubFeedView({
  setData,
}: {
  setData: Dispatch<SetStateAction<WorkbenchData>>;
}) {
  const [category, setCategory] = useState<CategoryKey>('discover');
  const [timeWindow, setTimeWindow] = useState<TimeWindow>('month');
  const [searchDraft, setSearchDraft] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [items, setItems] = useState<GitHubRepoCard[]>([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [errorText, setErrorText] = useState('');
  const [noteText, setNoteText] = useState('');
  const [savedItems, setSavedItems] = useState<GitHubRepoCard[]>([]);
  const [selected, setSelected] = useState<GitHubRepoCard | null>(null);
  const [readme, setReadme] = useState('');
  const [readmeBranch, setReadmeBranch] = useState('main');
  const [readmeLoading, setReadmeLoading] = useState(false);
  const [readmeError, setReadmeError] = useState('');
  const [copiedClone, setCopiedClone] = useState(false);
  const [todoAdded, setTodoAdded] = useState(false);

  // GitHub 账号授权状态
  const [authUser, setAuthUser] = useState<GitHubUserProfile | null>(null);
  const [authorized, setAuthorized] = useState(false);
  const [tokenHint, setTokenHint] = useState('');
  const [authMenuOpen, setAuthMenuOpen] = useState(false);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState('');

  // 作者主页与仓库列表视图
  const [authorView, setAuthorView] = useState<{ login: string; avatar?: string } | null>(null);
  const [authorProfile, setAuthorProfile] = useState<GitHubUserProfile | null>(null);
  const [authorSort, setAuthorSort] = useState<'stars' | 'updated'>('stars');
  const [authorRepos, setAuthorRepos] = useState<GitHubRepoCard[]>([]);
  const [authorPage, setAuthorPage] = useState(1);
  const [authorHasMore, setAuthorHasMore] = useState(false);
  const [authorLoading, setAuthorLoading] = useState(false);
  const [authorError, setAuthorError] = useState('');
  const [authorFollowing, setAuthorFollowing] = useState(false);

  // #1 #2 #4 #5 #7 #8 #10 增强状态
  const [prefs, setPrefs] = useState<GitHubFeedPrefs>({
    customChannels: [],
    mutedTerms: [],
    mutedRepos: [],
    mutedLanguages: [],
  });
  const [activeCustomChannelId, setActiveCustomChannelId] = useState<string | null>(null);
  const [prefsModalTab, setPrefsModalTab] = useState<'channels' | 'mute' | null>(null);
  const [lastMutedRepo, setLastMutedRepo] = useState<string | null>(null);

  const [readmeFile, setReadmeFile] = useState('README.md');
  const [readmeImages, setReadmeImages] = useState<string[]>([]);
  const [carouselIdx, setCarouselIdx] = useState(0);
  const [readmePapers, setReadmePapers] = useState<RepoPaperLink[]>([]);
  const [readmeLangs, setReadmeLangs] = useState<ReadmeLangVariant[]>([]);
  const [readmeDetectedLang, setReadmeDetectedLang] = useState('other');
  const [repoBadges, setRepoBadges] = useState<RepoBadgeItem[]>([]);
  const [aiTranslatedMd, setAiTranslatedMd] = useState<string | null>(null);
  const [aiLang, setAiLang] = useState<string | null>(null);
  const [translatingReadme, setTranslatingReadme] = useState(false);
  const [translateError, setTranslateError] = useState('');

  const [digest, setDigest] = useState<RepoDigestData | null>(null);
  const [digestLoading, setDigestLoading] = useState(false);
  const [digestError, setDigestError] = useState('');

  const [health, setHealth] = useState<RepoHealthData | null>(null);
  const [healthLoading, setHealthLoading] = useState(false);

  const [similarRepos, setSimilarRepos] = useState<GitHubRepoCard[]>([]);
  const [similarLoading, setSimilarLoading] = useState(false);

  const [socialStarred, setSocialStarred] = useState(false);
  const [socialFollowing, setSocialFollowing] = useState(false);
  const [socialBusy, setSocialBusy] = useState(false);
  const [socialError, setSocialError] = useState('');

  const [kbdIndex, setKbdIndex] = useState(-1);

  // Pro 5 项增强状态
  const [proState, setProState] = useState<GitHubProState>({ seenIds: [], savedMeta: {}, starHistory: {} });
  const [libraryMatches, setLibraryMatches] = useState<Record<string, LibraryMatchInfo>>({});
  const [inspectData, setInspectData] = useState<RepoInspectData | null>(null);
  const [inspectLoading, setInspectLoading] = useState(false);
  const [compareRepos, setCompareRepos] = useState<GitHubRepoCard[]>([]);
  const [compareModalOpen, setCompareModalOpen] = useState(false);
  const [researchOnly, setResearchOnly] = useState(false);
  const [hideSeen, setHideSeen] = useState(false);
  const [savedTagFilter, setSavedTagFilter] = useState<string>('');
  const [derivedTopics, setDerivedTopics] = useState<string[]>([]);
  const [dispatchCtx, setDispatchCtx] = useState<DispatchToLabContext | null>(null);
  const [exportedMdNotice, setExportedMdNotice] = useState(false);
  const matchedRepoIdsRef = useRef<Set<number>>(new Set());
  const matchingInFlightIdsRef = useRef<Set<number>>(new Set());
  const mountedRef = useRef(true);
  const proStateRef = useRef<GitHubProState>({ seenIds: [], savedMeta: {}, starHistory: {} });
  const proStateLoadedRef = useRef(false);
  const proStatePendingWriteRef = useRef(false);
  const proStateSaveTimerRef = useRef<number | null>(null);
  const exportedMdTimerRef = useRef<number | null>(null);
  const copiedCloneTimerRef = useRef<number | null>(null);

  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const reqGenRef = useRef(0);
  const authMenuRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const savedIdSet = useMemo(() => new Set(savedItems.map((x) => x.id)), [savedItems]);
  const seenIdSet = useMemo(() => new Set(proState.seenIds), [proState.seenIds]);
  const compareIdSet = useMemo(() => new Set(compareRepos.map((x) => x.id)), [compareRepos]);

  const flushPersistProState = useCallback(() => {
    if (!proStateLoadedRef.current) {
      proStatePendingWriteRef.current = true;
      return;
    }
    proStatePendingWriteRef.current = false;
    if (proStateSaveTimerRef.current !== null) {
      window.clearTimeout(proStateSaveTimerRef.current);
    }
    proStateSaveTimerRef.current = window.setTimeout(() => {
      proStateSaveTimerRef.current = null;
      if (!proStateLoadedRef.current) return;
      void request('/v1/github/state', {
        method: 'PUT',
        body: proStateRef.current,
      }).catch(() => {});
    }, 250);
  }, []);

  const updateProState = useCallback(
    (updater: (prev: GitHubProState) => GitHubProState | null) => {
      const next = updater(proStateRef.current);
      if (!next || next === proStateRef.current) return;
      proStateRef.current = next;
      setProState(next);
      flushPersistProState();
    },
    [flushPersistProState],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (proStateSaveTimerRef.current !== null) {
        window.clearTimeout(proStateSaveTimerRef.current);
        proStateSaveTimerRef.current = null;
      }
      if (exportedMdTimerRef.current !== null) {
        window.clearTimeout(exportedMdTimerRef.current);
        exportedMdTimerRef.current = null;
      }
      if (copiedCloneTimerRef.current !== null) {
        window.clearTimeout(copiedCloneTimerRef.current);
        copiedCloneTimerRef.current = null;
      }
    };
  }, []);

  // 加载持久化收藏、Pro 状态 & 账号授权状态
  useEffect(() => {
    let alive = true;
    void request<GitHubProState>('/v1/github/state')
      .then((res) => {
        if (!alive) return;
        const serverSeen = Array.isArray(res?.seenIds) ? res.seenIds : [];
        const serverMeta =
          res?.savedMeta && typeof res.savedMeta === 'object' ? res.savedMeta : {};
        const serverHist =
          res?.starHistory && typeof res.starHistory === 'object' ? res.starHistory : {};

        const local = proStateRef.current;
        const mergedSeen: number[] = [];
        const seenDup = new Set<number>();
        for (const id of [...local.seenIds, ...serverSeen]) {
          if (!seenDup.has(id)) {
            seenDup.add(id);
            mergedSeen.push(id);
            if (mergedSeen.length >= 500) break;
          }
        }
        const mergedMeta: Record<string, SavedRepoMeta> = {
          ...serverMeta,
          ...local.savedMeta,
        };
        const mergedHist: GitHubProState['starHistory'] = { ...serverHist };
        for (const [k, snap] of Object.entries(local.starHistory)) {
          const cur = mergedHist[k];
          if (!cur) {
            mergedHist[k] = snap;
          } else if (snap.lastAt > cur.lastAt) {
            mergedHist[k] = {
              ...cur,
              lastStars: snap.lastStars,
              lastAt: snap.lastAt,
            };
          }
        }
        const merged: GitHubProState = {
          seenIds: mergedSeen,
          savedMeta: mergedMeta,
          starHistory: mergedHist,
        };
        proStateRef.current = merged;
        proStateLoadedRef.current = true;
        setProState(merged);
        if (proStatePendingWriteRef.current) {
          flushPersistProState();
        }
      })
      .catch(() => {});
    void request<{ items: GitHubRepoCard[] }>('/v1/github/saved')
      .then((res) => {
        if (Array.isArray(res?.items)) setSavedItems(res.items);
      })
      .catch(() => {
        /* ignore */
      });
    void request<{ authorized: boolean; tokenHint?: string; user?: GitHubUserProfile | null }>('/v1/github/auth')
      .then((res) => {
        setAuthorized(Boolean(res?.authorized));
        setTokenHint(res?.tokenHint || '');
        setAuthUser(res?.user ?? null);
      })
      .catch(() => {
        /* ignore */
      });
    void request<GitHubFeedPrefs>('/v1/github/prefs')
      .then((res) => {
        if (res && typeof res === 'object') {
          setPrefs({
            customChannels: Array.isArray(res.customChannels) ? res.customChannels : [],
            mutedTerms: Array.isArray(res.mutedTerms) ? res.mutedTerms : [],
            mutedRepos: Array.isArray(res.mutedRepos) ? res.mutedRepos : [],
            mutedLanguages: Array.isArray(res.mutedLanguages) ? res.mutedLanguages : [],
          });
        }
      })
      .catch(() => {
        /* ignore */
      });
    const onRemoteSaved = (ev: Event) => {
      const detail = (ev as CustomEvent<{ source?: string; items?: GitHubRepoCard[] }>).detail;
      if (detail?.source === 'web') return;
      if (Array.isArray(detail?.items)) {
        setSavedItems(detail.items);
      }
    };
    window.addEventListener('readx:github-saved-updated', onRemoteSaved);
    return () => {
      alive = false;
      window.removeEventListener('readx:github-saved-updated', onRemoteSaved);
    };
  }, [flushPersistProState]);

  useEffect(() => {
    if (!authMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (authMenuRef.current && !authMenuRef.current.contains(e.target as Node)) {
        setAuthMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [authMenuOpen]);

  const openAuthorProfile = useCallback((login: string, avatar?: string) => {
    const clean = login.trim();
    if (!clean) return;
    setSelected(null);
    setAuthMenuOpen(false);
    setAuthorView({ login: clean, avatar });
    setAuthorProfile(null);
    setAuthorRepos([]);
    setAuthorError('');
    setAuthorPage(1);
  }, []);

  const fetchAuthorRepos = useCallback(
    async (login: string, sort: 'stars' | 'updated', targetPage: number, append: boolean) => {
      if (append) setLoadingMore(true);
      else setAuthorLoading(true);
      setAuthorError('');
      try {
        const qs = new URLSearchParams({ login, sort, page: String(targetPage) });
        const res = await request<{
          profile?: GitHubUserProfile | null;
          items: GitHubRepoCard[];
          hasMore: boolean;
        }>(`/v1/github/user?${qs.toString()}`);
        if (res?.profile) setAuthorProfile(res.profile);
        const list = Array.isArray(res?.items) ? res.items : [];
        setAuthorPage(targetPage);
        setAuthorHasMore(Boolean(res?.hasMore));
        setAuthorRepos((prev) => {
          if (!append) return list;
          const seen = new Set(prev.map((x) => x.id));
          return [...prev, ...list.filter((x) => !seen.has(x.id))];
        });
      } catch (err) {
        setAuthorError(err instanceof Error ? err.message : '拉取作者仓库失败');
        if (!append) setAuthorRepos([]);
        setAuthorHasMore(false);
      } finally {
        setAuthorLoading(false);
        setLoadingMore(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (!authorView) return;
    void fetchAuthorRepos(authorView.login, authorSort, 1, false);
    if (authorized) {
      void request<{ following?: boolean }>(
        `/v1/github/social?owner=${encodeURIComponent(authorView.login)}`,
      )
        .then((res) => setAuthorFollowing(Boolean(res?.following)))
        .catch(() => setAuthorFollowing(false));
    } else {
      setAuthorFollowing(false);
    }
  }, [authorView, authorSort, authorized, fetchAuthorRepos]);

  const savePrefs = useCallback((next: GitHubFeedPrefs) => {
    setPrefs(next);
    if (
      activeCustomChannelId &&
      !next.customChannels.some((c) => c.id === activeCustomChannelId)
    ) {
      setActiveCustomChannelId(null);
    }
    void request('/v1/github/prefs', {
      method: 'PUT',
      body: next,
    }).catch(() => {
      /* ignore */
    });
  }, [activeCustomChannelId]);

  const handleMuteRepo = useCallback(
    (repo: GitHubRepoCard) => {
      const fn = repo.fullName;
      if (!fn) return;
      if (prefs.mutedRepos.includes(fn)) return;
      savePrefs({ ...prefs, mutedRepos: [fn, ...prefs.mutedRepos] });
      setLastMutedRepo(fn);
    },
    [prefs, savePrefs],
  );

  const handleUndoMuteRepo = useCallback(() => {
    if (!lastMutedRepo) return;
    savePrefs({
      ...prefs,
      mutedRepos: prefs.mutedRepos.filter((x) => x !== lastMutedRepo),
    });
    setLastMutedRepo(null);
  }, [lastMutedRepo, prefs, savePrefs]);

  const handleSaveAuthToken = async (e: React.FormEvent) => {
    e.preventDefault();
    const tok = tokenInput.trim();
    if (!tok) {
      setAuthError('请粘贴 GitHub Personal Access Token');
      return;
    }
    setAuthBusy(true);
    setAuthError('');
    try {
      const res = await request<{
        authorized: boolean;
        tokenHint?: string;
        user?: GitHubUserProfile | null;
      }>('/v1/github/auth', {
        method: 'PUT',
        body: { token: tok },
      });
      setAuthorized(Boolean(res?.authorized));
      setTokenHint(res?.tokenHint || '');
      setAuthUser(res?.user ?? null);
      setTokenInput('');
      setAuthModalOpen(false);
      void fetchFeed({ targetPage: 1, append: false, refresh: true });
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : '验证 Token 失败');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSignOutAuth = async () => {
    setAuthMenuOpen(false);
    try {
      await request('/v1/github/auth', { method: 'DELETE' });
    } catch {
      /* ignore */
    }
    setAuthorized(false);
    setAuthUser(null);
    setTokenHint('');
    if (category === 'starred') setCategory('discover');
  };

  const persistSaved = useCallback((next: GitHubRepoCard[]) => {
    setSavedItems(next);
    void request('/v1/github/saved', {
      method: 'PUT',
      body: { items: next },
    }).catch(() => {
      /* ignore */
    });
  }, []);

  const toggleSave = useCallback(
    (repo: GitHubRepoCard) => {
      setSavedItems((prev) => {
        const exists = prev.some((x) => x.id === repo.id);
        const next = exists ? prev.filter((x) => x.id !== repo.id) : [repo, ...prev];
        persistSaved(next);
        return next;
      });
    },
    [persistSaved],
  );

  const activeCustomChannel = useMemo(
    () => prefs.customChannels.find((c) => c.id === activeCustomChannelId) ?? null,
    [prefs.customChannels, activeCustomChannelId],
  );

  const fetchFeed = useCallback(
    async (opts: { targetPage: number; append: boolean; refresh?: boolean }) => {
      if (category === 'saved' && !activeCustomChannel) return;
      const gen = ++reqGenRef.current;
      if (opts.append) setLoadingMore(true);
      else setLoading(true);
      setErrorText('');
      setNoteText('');

      try {
        let res: {
          items: GitHubRepoCard[];
          hasMore: boolean;
          note?: string;
          error?: string;
          derivedTopics?: string[];
        };
        if (category === 'starred' && !activeCustomChannel) {
          res = await request(`/v1/github/starred?page=${opts.targetPage}`);
        } else if (category === 'for_you' && !activeCustomChannel && !activeQuery) {
          const qs = new URLSearchParams({ page: String(opts.targetPage) });
          if (opts.refresh) qs.set('refresh', 'true');
          res = await request(`/v1/github/for-you?${qs.toString()}`);
        } else {
          const qs = new URLSearchParams({
            category: activeCustomChannel || category === 'for_you' ? 'discover' : category,
            window: timeWindow,
            page: String(opts.targetPage),
          });
          const effectiveQ = activeQuery || activeCustomChannel?.query || '';
          if (effectiveQ) qs.set('q', effectiveQ);
          if (opts.refresh) qs.set('refresh', '1');
          res = await request(`/v1/github/feed?${qs.toString()}`);
        }

        if (gen !== reqGenRef.current) return;
        const incoming = Array.isArray(res?.items) ? res.items : [];
        if (Array.isArray(res?.derivedTopics)) setDerivedTopics(res.derivedTopics);
        else if (category !== 'for_you') setDerivedTopics([]);
        if (res?.note) setNoteText(res.note);
        setPage(opts.targetPage);
        setHasMore(Boolean(res?.hasMore));
        setItems((prev) => {
          if (!opts.append) return incoming;
          const seen = new Set(prev.map((x) => x.id));
          return [...prev, ...incoming.filter((x) => !seen.has(x.id))];
        });
        if (incoming.length > 0) {
          updateProState((prev) => {
            const now = Date.now();
            let changed = false;
            const nextHist = { ...prev.starHistory };
            for (const r of incoming) {
              const k = String(r.id);
              const cur = nextHist[k];
              if (!cur) {
                nextHist[k] = { firstStars: r.stars, firstAt: now, lastStars: r.stars, lastAt: now };
                changed = true;
              } else if (r.stars !== cur.lastStars || now - cur.lastAt > 6 * 3600_000) {
                nextHist[k] = { ...cur, lastStars: r.stars, lastAt: now };
                changed = true;
              }
            }
            if (!changed) return null;
            return { ...prev, starHistory: nextHist };
          });
        }
      } catch (err) {
        if (gen !== reqGenRef.current) return;
        setErrorText(err instanceof Error ? err.message : '加载 GitHub 瀑布流失败');
        if (!opts.append) setItems([]);
        setHasMore(false);
      } finally {
        if (gen === reqGenRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [category, timeWindow, activeQuery, activeCustomChannel, updateProState],
  );

  useEffect(() => {
    if (category === 'saved' && !activeCustomChannel) return;
    setKbdIndex(-1);
    void fetchFeed({ targetPage: 1, append: false });
  }, [category, timeWindow, activeQuery, activeCustomChannel, fetchFeed]);

  // 触底自动加载下一页
  useEffect(() => {
    if (category === 'saved' || !hasMore || loading || loadingMore) return;
    const node = sentinelRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          void fetchFeed({ targetPage: page + 1, append: true });
        }
      },
      { rootMargin: '260px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [category, hasMore, loading, loadingMore, page, fetchFeed]);

  const loadRepoReadme = useCallback(
    async (repo: GitHubRepoCard, file?: string, aliveRef?: { current: boolean }) => {
      setReadmeLoading(true);
      setReadmeError('');
      try {
        const qs = new URLSearchParams({
          owner: repo.owner,
          repo: repo.name,
          branch: repo.defaultBranch || 'main',
        });
        if (file) qs.set('file', file);
        const res = await request<{
          markdown: string;
          branch?: string;
          file?: string;
          images?: string[];
          papers?: RepoPaperLink[];
          languages?: ReadmeLangVariant[];
          badges?: RepoBadgeItem[];
          detectedLang?: string;
        }>(`/v1/github/readme?${qs.toString()}`);
        if (aliveRef && !aliveRef.current) return;
        setReadme(res?.markdown || '');
        if (res?.branch) setReadmeBranch(res.branch);
        if (res?.file) setReadmeFile(res.file);
        if (!file) {
          const imgs = Array.isArray(res?.images) && res.images.length > 0
            ? res.images
            : repo.readmeImages?.length
              ? repo.readmeImages
              : repo.readmeImageUrl
                ? [repo.readmeImageUrl]
                : [];
          setReadmeImages(imgs);
          setReadmePapers(Array.isArray(res?.papers) ? res.papers : []);
          setReadmeLangs(Array.isArray(res?.languages) ? res.languages : []);
          setRepoBadges(Array.isArray(res?.badges) ? res.badges : []);
        }
        if (res?.detectedLang) setReadmeDetectedLang(res.detectedLang);
      } catch (err) {
        if (aliveRef && !aliveRef.current) return;
        setReadme('');
        setReadmeError(err instanceof Error ? err.message : '拉取 README 失败');
      } finally {
        if (!aliveRef || aliveRef.current) setReadmeLoading(false);
      }
    },
    [],
  );

  // 打开卡片详情时并发拉取 README（含论文/多图/多语言）、健康度、相似推荐、社交状态
  useEffect(() => {
    if (!selected) {
      setDigest(null);
      setDigestError('');
      setInspectData(null);
      setInspectLoading(false);
      return;
    }
    setCopiedClone(false);
    setTodoAdded(false);
    setReadme('');
    setReadmeError('');
    setReadmeBranch(selected.defaultBranch || 'main');
    setReadmeFile('README.md');
    setReadmeImages(
      selected.readmeImages?.length
        ? selected.readmeImages
        : selected.readmeImageUrl
          ? [selected.readmeImageUrl]
          : [],
    );
    setCarouselIdx(0);
    setReadmePapers([]);
    setReadmeLangs([]);
    setReadmeDetectedLang('other');
    setRepoBadges([]);
    setAiTranslatedMd(null);
    setAiLang(null);
    setTranslateError('');
    setDigest(null);
    setDigestError('');
    setHealth(null);
    setHealthLoading(true);
    setSimilarRepos([]);
    setSimilarLoading(true);
    setSocialStarred(false);
    setSocialFollowing(false);
    setSocialError('');
    setInspectData(null);
    setInspectLoading(true);

    updateProState((prev) => {
      if (prev.seenIds.includes(selected.id)) return null;
      const nextSeen = [selected.id, ...prev.seenIds].slice(0, 500);
      return { ...prev, seenIds: nextSeen };
    });

    const aliveRef = { current: true };
    void loadRepoReadme(selected, undefined, aliveRef);

    const insQs = new URLSearchParams({
      owner: selected.owner,
      repo: selected.name,
      branch: selected.defaultBranch || 'main',
    });
    void request<RepoInspectData>(`/v1/github/inspect?${insQs.toString()}`)
      .then((res) => {
        if (aliveRef.current && res) setInspectData(res);
      })
      .catch(() => {})
      .finally(() => {
        if (aliveRef.current) setInspectLoading(false);
      });

    // #10 健康度与 Release
    void request<RepoHealthData>(
      `/v1/github/health?owner=${encodeURIComponent(selected.owner)}&repo=${encodeURIComponent(selected.name)}`,
    )
      .then((res) => {
        if (aliveRef.current && res) setHealth(res);
      })
      .catch(() => {})
      .finally(() => {
        if (aliveRef.current) setHealthLoading(false);
      });

    // #7 相似项目推荐
    const simQs = new URLSearchParams({
      owner: selected.owner,
      repo: selected.name,
    });
    if (selected.topics.length > 0) simQs.set('topics', selected.topics.slice(0, 3).join(','));
    if (selected.language) simQs.set('language', selected.language);
    void request<{ items?: GitHubRepoCard[] }>(`/v1/github/similar?${simQs.toString()}`)
      .then((res) => {
        if (aliveRef.current && Array.isArray(res?.items)) setSimilarRepos(res.items);
      })
      .catch(() => {})
      .finally(() => {
        if (aliveRef.current) setSimilarLoading(false);
      });

    // #8 GitHub 真实 Star / Follow 状态
    if (authorized) {
      void request<{ starred?: boolean; following?: boolean }>(
        `/v1/github/social?owner=${encodeURIComponent(selected.owner)}&repo=${encodeURIComponent(selected.name)}`,
      )
        .then((res) => {
          if (!aliveRef.current) return;
          setSocialStarred(Boolean(res?.starred));
          setSocialFollowing(Boolean(res?.following));
        })
        .catch(() => {});
    }

    return () => {
      aliveRef.current = false;
    };
  }, [selected, authorized, loadRepoReadme, updateProState]);

  const handleTranslateReadme = useCallback(
    async (targetCode: string) => {
      if (!selected || !readme) return;
      setTranslatingReadme(true);
      setTranslateError('');
      try {
        const res = await request<{ markdown?: string; targetLang?: string }>(
          '/v1/github/readme/translate',
          {
            method: 'POST',
            body: {
              owner: selected.owner,
              repo: selected.name,
              file: readmeFile,
              targetLang: targetCode,
              markdown: readme,
            },
          },
        );
        if (res?.markdown) {
          setAiTranslatedMd(res.markdown);
          setAiLang(targetCode);
        }
      } catch (err) {
        setTranslateError(err instanceof Error ? err.message : '翻译 README 失败');
      } finally {
        setTranslatingReadme(false);
      }
    },
    [selected, readme, readmeFile],
  );

  const handleGenerateDigest = useCallback(
    async (force = false) => {
      if (!selected) return;
      setDigestLoading(true);
      setDigestError('');
      try {
        const res = await request<{ digest?: RepoDigestData; badges?: RepoBadgeItem[] }>(
          '/v1/github/digest',
          {
            method: 'POST',
            body: {
              owner: selected.owner,
              repo: selected.name,
              description: selected.description,
              language: selected.language,
              license: selected.license,
              stars: selected.stars,
              topics: selected.topics,
              markdown: readme,
              force,
            },
          },
        );
        if (res?.digest) setDigest(res.digest);
        if (Array.isArray(res?.badges) && res.badges.length > 0) setRepoBadges(res.badges);
      } catch (err) {
        setDigestError(err instanceof Error ? err.message : 'AI 速读生成失败');
      } finally {
        setDigestLoading(false);
      }
    },
    [selected, readme],
  );

  const handleToggleGitHubStar = useCallback(
    async (repo: GitHubRepoCard) => {
      if (!authorized) {
        setAuthError('请先授权 GitHub 账号（勾选 public_repo 权限）即可实时同步 Star');
        setAuthModalOpen(true);
        return;
      }
      setSocialBusy(true);
      setSocialError('');
      const wantStar = !socialStarred;
      try {
        await request('/v1/github/star', {
          method: wantStar ? 'PUT' : 'DELETE',
          body: { owner: repo.owner, repo: repo.name },
        });
        setSocialStarred(wantStar);
        const delta = wantStar ? 1 : -1;
        setSelected((cur) =>
          cur && cur.id === repo.id ? { ...cur, stars: Math.max(0, cur.stars + delta) } : cur,
        );
        setItems((list) =>
          list.map((r) => (r.id === repo.id ? { ...r, stars: Math.max(0, r.stars + delta) } : r)),
        );
      } catch (err) {
        setSocialError(err instanceof Error ? err.message : 'Star 同步失败');
      } finally {
        setSocialBusy(false);
      }
    },
    [authorized, socialStarred],
  );

  const handleToggleGitHubFollow = useCallback(
    async (username: string, isAuthorPage = false) => {
      if (!authorized) {
        setAuthError('请先授权 GitHub 账号（勾选 user:follow 权限）即可关注作者');
        setAuthModalOpen(true);
        return;
      }
      setSocialBusy(true);
      setSocialError('');
      const curState = isAuthorPage ? authorFollowing : socialFollowing;
      const wantFollow = !curState;
      try {
        await request('/v1/github/follow', {
          method: wantFollow ? 'PUT' : 'DELETE',
          body: { username },
        });
        if (isAuthorPage) setAuthorFollowing(wantFollow);
        else setSocialFollowing(wantFollow);
      } catch (err) {
        setSocialError(err instanceof Error ? err.message : '关注操作失败');
      } finally {
        setSocialBusy(false);
      }
    },
    [authorized, authorFollowing, socialFollowing],
  );

  const displayedItems = useMemo(() => {
    if (category === 'saved' && !activeCustomChannel) {
      const q = activeQuery.trim().toLowerCase();
      return savedItems.filter((r) => {
        if (savedTagFilter) {
          const tags = proState.savedMeta[String(r.id)]?.tags ?? [];
          if (!tags.includes(savedTagFilter)) return false;
        }
        if (researchOnly && !isResearchCodeRepo(r)) return false;
        if (!q) return true;
        const meta = proState.savedMeta[String(r.id)];
        const hay = `${r.fullName} ${r.description} ${r.language} ${r.topics.join(' ')} ${meta?.tags.join(' ') ?? ''} ${meta?.note ?? ''}`.toLowerCase();
        return hay.includes(q);
      });
    }
    const mutedRepoSet = new Set(prefs.mutedRepos.map((x) => x.toLowerCase()));
    const mutedLangSet = new Set(prefs.mutedLanguages.map((x) => x.toLowerCase()));
    const mutedTerms = prefs.mutedTerms.map((x) => x.toLowerCase());
    return items.filter((r) => {
      if (mutedRepoSet.has(r.fullName.toLowerCase())) return false;
      if (r.language && mutedLangSet.has(r.language.toLowerCase())) return false;
      if (mutedTerms.length > 0) {
        const hay = `${r.fullName} ${r.description} ${r.topics.join(' ')}`.toLowerCase();
        if (mutedTerms.some((t) => hay.includes(t))) return false;
      }
      if (researchOnly && !isResearchCodeRepo(r)) return false;
      if (hideSeen && seenIdSet.has(r.id)) return false;
      return true;
    });
  }, [category, activeCustomChannel, items, savedItems, activeQuery, prefs, researchOnly, hideSeen, seenIdSet, savedTagFilter, proState.savedMeta]);

  useEffect(() => {
    const source = authorView ? authorRepos : displayedItems;
    if (source.length === 0) return;
    const unmatched = source.filter(
      (r) => !matchedRepoIdsRef.current.has(r.id) && !matchingInFlightIdsRef.current.has(r.id),
    );
    if (unmatched.length === 0) return;

    const BATCH_SIZE = 60;
    for (let i = 0; i < unmatched.length; i += BATCH_SIZE) {
      const batch = unmatched.slice(i, i + BATCH_SIZE);
      for (const r of batch) matchingInFlightIdsRef.current.add(r.id);
      void request<{ matches?: Record<string, LibraryMatchInfo> }>('/v1/github/library-match', {
        method: 'POST',
        body: {
          repos: batch.map((r) => ({
            id: r.id,
            fullName: r.fullName,
            name: r.name,
            description: r.description,
            htmlUrl: r.htmlUrl,
            homepage: r.homepage,
            topics: r.topics,
          })),
        },
      })
        .then((res) => {
          for (const r of batch) matchedRepoIdsRef.current.add(r.id);
          if (mountedRef.current && res?.matches) {
            setLibraryMatches((prev) => ({ ...prev, ...res.matches }));
          }
        })
        .catch(() => {})
        .finally(() => {
          for (const r of batch) matchingInFlightIdsRef.current.delete(r.id);
        });
    }
  }, [displayedItems, authorView, authorRepos]);

  const velocityById = useMemo(() => {
    const map = new Map<number, ReturnType<typeof computeStarVelocity>>();
    const list = authorView ? authorRepos : displayedItems;
    for (const r of list) {
      map.set(r.id, computeStarVelocity(r, proState.starHistory[String(r.id)]));
    }
    return map;
  }, [authorView, authorRepos, displayedItems, proState.starHistory]);

  const handleToggleCompare = useCallback((repo: GitHubRepoCard) => {
    setCompareRepos((prev) => {
      if (prev.some((r) => r.id === repo.id)) return prev.filter((r) => r.id !== repo.id);
      if (prev.length >= 4) return [...prev.slice(1), repo];
      return [...prev, repo];
    });
  }, []);

  const handleSaveRepoMeta = useCallback(
    (repoId: number, meta: SavedRepoMeta) => {
      updateProState((prev) => ({
        ...prev,
        savedMeta: { ...prev.savedMeta, [String(repoId)]: meta },
      }));
    },
    [updateProState],
  );

  const handleOpenDispatchLab = useCallback(
    (repo: GitHubRepoCard, overrideInspect?: RepoInspectData | null) => {
      const lib = libraryMatches[String(repo.id)];
      const isSelectedRepo = selected?.id === repo.id;
      const activeDigest = isSelectedRepo ? digest : null;
      const activeInspect =
        overrideInspect !== undefined
          ? overrideInspect
          : isSelectedRepo
            ? inspectData
            : null;
      const extraNote = [
        repo.description ? `仓库简介：${repo.description}` : '',
        activeDigest?.reproduceTips ? `AI 复现提示：${activeDigest.reproduceTips}` : '',
        activeInspect?.verdictLabel
          ? `环境体检：${activeInspect.verdictLabel}（${activeInspect.frameworks.join(', ') || repo.language || '未知框架'}）`
          : '',
      ]
        .filter(Boolean)
        .join('\n');
      setDispatchCtx({
        docKey: lib?.docKey || `github:${repo.fullName}`,
        title: lib?.title || repo.fullName,
        year: lib?.year ?? null,
        repoUrl: repo.htmlUrl,
        annotationText: extraNote || undefined,
      });
    },
    [libraryMatches, selected?.id, digest, inspectData],
  );

  const allSavedTags = useMemo(() => {
    const set = new Set<string>(PRESET_SAVED_TAGS);
    Object.values(proState.savedMeta).forEach((m) => m.tags?.forEach((t) => set.add(t)));
    return Array.from(set);
  }, [proState.savedMeta]);

  const handleExportSavedMarkdown = useCallback(() => {
    const rows = displayedItems.map((r, i) => {
      const meta = proState.savedMeta[String(r.id)];
      const tags = meta?.tags?.length ? ` [${meta.tags.join(', ')}]` : '';
      const note = meta?.note ? `\n  - 短评：${meta.note}` : '';
      return `${i + 1}. **[${r.fullName}](${r.htmlUrl})** (★ ${r.stars}${r.language ? ` · ${r.language}` : ''})${tags}\n  - ${r.description || '暂无简介'}${note}`;
    });
    const md = `# GitHub 科研收藏清单 (${localDay()})\n\n${rows.join('\n\n')}\n`;
    void navigator.clipboard
      ?.writeText(md)
      .then(() => {
        setExportedMdNotice(true);
        if (exportedMdTimerRef.current !== null) window.clearTimeout(exportedMdTimerRef.current);
        exportedMdTimerRef.current = window.setTimeout(() => {
          exportedMdTimerRef.current = null;
          setExportedMdNotice(false);
        }, 2000);
      })
      .catch(() => {});
  }, [displayedItems, proState.savedMeta]);

  // #7 键盘快捷刷屏：列表 J/K/Enter/S 与 `/` 搜索；详情弹窗 ←/→ 切图、J/K 切仓库、S 收藏、G Star、Esc 关闭
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (dispatchCtx) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setDispatchCtx(null);
        }
        return;
      }
      if (compareModalOpen) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setCompareModalOpen(false);
        }
        return;
      }
      if (authModalOpen || prefsModalTab) {
        if (e.key === 'Escape') {
          setAuthModalOpen(false);
          setPrefsModalTab(null);
        }
        return;
      }
      const tag = (e.target as HTMLElement | null)?.tagName;
      const editable =
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        Boolean((e.target as HTMLElement | null)?.isContentEditable);
      if (editable) return;

      const activeList = authorView ? authorRepos : displayedItems;

      if (selected) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setSelected(null);
          return;
        }
        if (e.key === 'ArrowLeft' && readmeImages.length > 1) {
          e.preventDefault();
          setCarouselIdx((i) => (i - 1 + readmeImages.length) % readmeImages.length);
          return;
        }
        if (e.key === 'ArrowRight' && readmeImages.length > 1) {
          e.preventDefault();
          setCarouselIdx((i) => (i + 1) % readmeImages.length);
          return;
        }
        if (e.key === 'j' || e.key === 'J') {
          const curIdx = activeList.findIndex((r) => r.id === selected.id);
          if (curIdx >= 0 && curIdx + 1 < activeList.length) {
            e.preventDefault();
            setSelected(activeList[curIdx + 1]!);
          }
          return;
        }
        if (e.key === 'k' || e.key === 'K') {
          const curIdx = activeList.findIndex((r) => r.id === selected.id);
          if (curIdx > 0) {
            e.preventDefault();
            setSelected(activeList[curIdx - 1]!);
          }
          return;
        }
        if (e.key === 's' || e.key === 'S') {
          e.preventDefault();
          toggleSave(selected);
          return;
        }
        if (e.key === 'g' || e.key === 'G') {
          e.preventDefault();
          void handleToggleGitHubStar(selected);
          return;
        }
        return;
      }

      if (e.key === '/') {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if (activeList.length === 0) return;
      if (e.key === 'j' || e.key === 'J') {
        e.preventDefault();
        setKbdIndex((prev) => {
          const next = Math.min(activeList.length - 1, prev + 1);
          const id = activeList[next]?.id;
          if (id != null) {
            document.querySelector(`[data-repo-id="${id}"]`)?.scrollIntoView({
              behavior: 'smooth',
              block: 'nearest',
            });
          }
          return next;
        });
        return;
      }
      if (e.key === 'k' || e.key === 'K') {
        e.preventDefault();
        setKbdIndex((prev) => {
          const next = Math.max(0, prev <= 0 ? 0 : prev - 1);
          const id = activeList[next]?.id;
          if (id != null) {
            document.querySelector(`[data-repo-id="${id}"]`)?.scrollIntoView({
              behavior: 'smooth',
              block: 'nearest',
            });
          }
          return next;
        });
        return;
      }
      if (e.key === 'Enter' && kbdIndex >= 0 && activeList[kbdIndex]) {
        e.preventDefault();
        setSelected(activeList[kbdIndex]!);
        return;
      }
      if ((e.key === 's' || e.key === 'S') && kbdIndex >= 0 && activeList[kbdIndex]) {
        e.preventDefault();
        toggleSave(activeList[kbdIndex]!);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    dispatchCtx,
    compareModalOpen,
    selected,
    authModalOpen,
    prefsModalTab,
    authorView,
    authorRepos,
    displayedItems,
    readmeImages.length,
    kbdIndex,
    toggleSave,
    handleToggleGitHubStar,
  ]);

  const handleAddTodo = (repo: GitHubRepoCard) => {
    const today = localDay(new Date());
    const todoId = `gh-${repo.id}`;
    const todoTitle = `调研 GitHub 项目：${repo.fullName}`;
    const todoNotes = `${repo.description ? `${repo.description}\n` : ''}${repo.htmlUrl}`;
    setData((cur) => {
      if (cur.todos.some((t) => t.id === todoId || t.title === todoTitle)) {
        return cur;
      }
      return {
        ...cur,
        todos: [
          {
            id: todoId,
            title: todoTitle,
            done: false,
            priority: 'medium',
            due: today,
            notes: todoNotes,
            createdAt: new Date().toISOString(),
          },
          ...cur.todos,
        ],
      };
    });
    void request('/v1/workbench/todos', {
      method: 'POST',
      body: {
        source: 'github-feed',
        todos: [
          {
            id: todoId,
            title: todoTitle,
            priority: 'medium',
            due: today,
            notes: todoNotes,
            kind: 'github',
          },
        ],
      },
    }).catch(() => {
      /* local optimistic update already applied */
    });
    setTodoAdded(true);
  };

  const handleAskLingshuRepo = useCallback((repo: GitHubRepoCard) => {
    askLingshuFromWorkbench(
      `请调用 github_explore(action="read_readme", fullName="${repo.fullName}", branch="${repo.defaultBranch || 'main'}") 深度阅读开源项目「${repo.fullName}」（${repo.htmlUrl}${repo.description ? `，简介：${repo.description}` : ''}），结合我本地文献库中的论文评估它是否适合作为当前课题的 Baseline 或方法组件；若适合，请调用 github_explore(action="repo_to_idea", fullName="${repo.fullName}", htmlUrl="${repo.htmlUrl}") 将提炼出的研究问题带证据同步到空间画布。`,
    );
  }, []);

  return (
    <div className={`ghf-root${compareRepos.length > 0 ? ' has-compare-tray' : ''}`}>
      {/* 顶部吸顶小红书式筛选栏 */}
      <div className="ghf-toolbar">
        <div className="ghf-toolbar-top">
          <form
            className="ghf-search-form"
            onSubmit={(e) => {
              e.preventDefault();
              setActiveQuery(searchDraft.trim());
            }}
          >
            <Icon name="search" size={15} />
            <input
              ref={searchInputRef}
              type="text"
              className="ghf-search-input"
              value={searchDraft}
              onChange={(e) => setSearchDraft(e.target.value)}
              placeholder="搜 GitHub 项目、技术栈或方向…（按 / 聚焦）"
            />
            {(searchDraft || activeQuery) && (
              <button
                type="button"
                className="ghf-search-clear"
                aria-label="清空搜索"
                onClick={() => {
                  setSearchDraft('');
                  setActiveQuery('');
                }}
              >
                <Icon name="x" size={13} />
              </button>
            )}
            <button type="submit" className="ghf-search-submit">搜索</button>
          </form>

          {category !== 'saved' && category !== 'starred' && (
            <div className="ghf-window-seg" role="group" aria-label="时间范围">
              {WINDOWS.map((w) => (
                <button
                  key={w.key}
                  type="button"
                  className={`ghf-window-btn ${timeWindow === w.key ? 'is-active' : ''}`}
                  onClick={() => {
                    setAuthorView(null);
                    setTimeWindow(w.key);
                  }}
                >
                  {w.label}
                </button>
              ))}
            </div>
          )}

          {category !== 'saved' && (
            <button
              type="button"
              className={`ghf-refresh-btn ${loading ? 'is-spinning' : ''}`}
              title="换一批 / 刷新最新榜单"
              aria-label="刷新"
              disabled={loading}
              onClick={() => {
                if (authorView) {
                  void fetchAuthorRepos(authorView.login, authorSort, 1, false);
                } else {
                  void fetchFeed({ targetPage: 1, append: false, refresh: true });
                }
              }}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                <path d="M3 3v5h5" />
                <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
                <path d="M16 16h5v5" />
              </svg>
            </button>
          )}

          {/* 右侧：授权自己的 GitHub 账号头像 */}
          <div className="ghf-auth-slot" ref={authMenuRef}>
            {authorized && authUser ? (
              <button
                type="button"
                className="ghf-auth-avatar-btn"
                title={`${authUser.name || authUser.login} (@${authUser.login})`}
                onClick={() => setAuthMenuOpen((v) => !v)}
              >
                <RepoAvatar src={authUser.avatarUrl} name={authUser.login} size={32} />
              </button>
            ) : (
              <button
                type="button"
                className="ghf-auth-btn"
                title="授权自己的 GitHub 账号（提升额度至 5000 次/小时，浏览主页与 Star）"
                onClick={() => {
                  setAuthError('');
                  setAuthModalOpen(true);
                }}
              >
                <GitHubMark size={15} />
                <span>{authorized ? '已授权' : '授权账号'}</span>
              </button>
            )}

            {authMenuOpen && authorized && (
              <div className="ghf-auth-menu" role="menu">
                <div className="ghf-auth-menu-head">
                  {authUser && <RepoAvatar src={authUser.avatarUrl} name={authUser.login} size={36} />}
                  <div style={{ minWidth: 0 }}>
                    <div className="ghf-auth-menu-name">{authUser?.name || authUser?.login || 'GitHub'}</div>
                    <div className="ghf-auth-menu-sub">
                      {authUser?.login ? `@${authUser.login}` : tokenHint}
                    </div>
                  </div>
                </div>
                <div className="ghf-auth-menu-sep" />
                {authUser?.login && (
                  <button
                    type="button"
                    className="ghf-auth-menu-item"
                    onClick={() => openAuthorProfile(authUser.login, authUser.avatarUrl)}
                  >
                    我的仓库 ({authUser.publicRepos})
                  </button>
                )}
                <button
                  type="button"
                  className="ghf-auth-menu-item"
                  onClick={() => {
                    setAuthMenuOpen(false);
                    setAuthorView(null);
                    setCategory('starred');
                  }}
                >
                  我的 GitHub Star
                </button>
                <button
                  type="button"
                  className="ghf-auth-menu-item"
                  onClick={() => {
                    setAuthMenuOpen(false);
                    setAuthError('');
                    setAuthModalOpen(true);
                  }}
                >
                  更新 Token ({tokenHint})
                </button>
                <div className="ghf-auth-menu-sep" />
                <button
                  type="button"
                  className="ghf-auth-menu-item is-danger"
                  onClick={() => void handleSignOutAuth()}
                >
                  退出授权
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="ghf-chips" role="tablist" aria-label="GitHub 频道">
          {CATEGORIES.map((c) => (
            <button
              key={c.key}
              type="button"
              role="tab"
              aria-selected={!authorView && !activeCustomChannelId && category === c.key}
              className={`ghf-chip ${!authorView && !activeCustomChannelId && category === c.key ? 'is-active' : ''}`}
              onClick={() => {
                setAuthorView(null);
                setActiveCustomChannelId(null);
                setCategory(c.key);
              }}
            >
              <span>{c.label}</span>
              {c.key === 'saved' && savedItems.length > 0 && (
                <span className="ghf-chip-count">{savedItems.length}</span>
              )}
            </button>
          ))}
          {prefs.customChannels.map((ch) => (
            <button
              key={ch.id}
              type="button"
              role="tab"
              aria-selected={!authorView && activeCustomChannelId === ch.id}
              className={`ghf-chip ${!authorView && activeCustomChannelId === ch.id ? 'is-active' : ''}`}
              title={`自定义频道查询：${ch.query}`}
              onClick={() => {
                setAuthorView(null);
                setActiveCustomChannelId(ch.id);
              }}
            >
              <span>{ch.label}</span>
            </button>
          ))}
          {authorized && (
            <button
              type="button"
              role="tab"
              aria-selected={!authorView && !activeCustomChannelId && category === 'starred'}
              className={`ghf-chip ${!authorView && !activeCustomChannelId && category === 'starred' ? 'is-active' : ''}`}
              onClick={() => {
                setAuthorView(null);
                setActiveCustomChannelId(null);
                setCategory('starred');
              }}
            >
              <span>我的 Star</span>
            </button>
          )}
          <button
            type="button"
            className="ghf-chip ghf-chip-action"
            title="新增自定义科研/技术频道"
            onClick={() => setPrefsModalTab('channels')}
          >
            <span>+ 频道</span>
          </button>
          <button
            type="button"
            className="ghf-chip ghf-chip-action"
            title="管理屏蔽词与不感兴趣的仓库"
            onClick={() => setPrefsModalTab('mute')}
          >
            <span>屏蔽</span>
            {prefs.mutedTerms.length + prefs.mutedRepos.length + prefs.mutedLanguages.length > 0 && (
              <span className="ghf-chip-count">
                {prefs.mutedTerms.length + prefs.mutedRepos.length + prefs.mutedLanguages.length}
              </span>
            )}
          </button>
          <button
            type="button"
            className={`ghf-chip ghf-chip-filter ${researchOnly ? 'is-active' : ''}`}
            title="自动过滤 awesome 列表、roadmap、面试题与纯资料汇总仓"
            onClick={() => setResearchOnly((v) => !v)}
          >
            <span>🔬 仅科研代码</span>
          </button>
          {category !== 'saved' && (
            <button
              type="button"
              className={`ghf-chip ghf-chip-filter ${hideSeen ? 'is-active' : ''}`}
              title="隐藏你已经点开看过的仓库"
              onClick={() => setHideSeen((v) => !v)}
            >
              <span>隐藏已读</span>
            </button>
          )}
        </div>
      </div>

      {/* 作者主页与仓库列表视图 */}
      {authorView ? (
        <div className="ghf-author-page">
          <div className="ghf-author-banner">
            <button
              type="button"
              className="ghf-back-btn"
              onClick={() => setAuthorView(null)}
            >
              ← 返回
            </button>
            <RepoAvatar
              src={authorProfile?.avatarUrl || authorView.avatar}
              name={authorView.login}
              size={64}
            />
            <div className="ghf-author-info">
              <div className="ghf-author-name-row">
                <strong>{authorProfile?.name || authorView.login}</strong>
                <span className="ghf-author-handle">@{authorView.login}</span>
              </div>
              {authorProfile?.bio && <p className="ghf-author-bio">{authorProfile.bio}</p>}
              <div className="ghf-author-stats">
                {authorProfile ? (
                  <>
                    <span>{authorProfile.publicRepos} 个公开仓库</span>
                    <span>{formatCount(authorProfile.followers)} 粉丝</span>
                    <span>{formatCount(authorProfile.following)} 关注</span>
                    {authorProfile.location && <span>{authorProfile.location}</span>}
                  </>
                ) : (
                  <span>正在加载作者信息…</span>
                )}
              </div>
            </div>
            <div className="ghf-author-actions">
              <button
                type="button"
                className={`ghf-mini-btn ${authorFollowing ? 'is-done' : 'is-primary'}`}
                style={{ height: 32, padding: '0 14px', fontSize: 12.5 }}
                disabled={socialBusy}
                onClick={() => void handleToggleGitHubFollow(authorView.login, true)}
              >
                {authorFollowing ? '✓ 已关注' : '+ 关注作者'}
              </button>
              <div className="ghf-window-seg" role="group" aria-label="仓库排序">
                <button
                  type="button"
                  className={`ghf-window-btn ${authorSort === 'stars' ? 'is-active' : ''}`}
                  onClick={() => setAuthorSort('stars')}
                >
                  按 Star
                </button>
                <button
                  type="button"
                  className={`ghf-window-btn ${authorSort === 'updated' ? 'is-active' : ''}`}
                  onClick={() => setAuthorSort('updated')}
                >
                  最近更新
                </button>
              </div>
              <a
                className="ghf-more-btn"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 5, textDecoration: 'none', height: 32, padding: '0 14px' }}
                href={
                  isSafeHttpUrl(authorProfile?.htmlUrl)
                    ? authorProfile!.htmlUrl
                    : `https://github.com/${encodeURIComponent(authorView.login)}`
                }
                target="_blank"
                rel="noopener noreferrer"
              >
                <Icon name="ext" size={13} />
                <span>主页</span>
              </a>
            </div>
          </div>

          {authorError && <div className="ghf-banner is-error"><span>{authorError}</span></div>}

          {authorLoading ? (
            <div className="ghf-masonry" aria-busy="true">
              {Array.from({ length: 8 }).map((_, i) => (
                <div key={i} className="ghf-skel">
                  <div className="ghf-skel-block" style={{ height: 184 }} />
                </div>
              ))}
            </div>
          ) : authorRepos.length === 0 ? (
            <div className="ghf-empty">
              <strong>未找到公开仓库</strong>
              <span>该账号暂无可见公开项目。</span>
            </div>
          ) : (
            <>
              <div className="ghf-masonry">
                {authorRepos.map((repo) => (
                  <RepoWaterfallCard
                    key={repo.id}
                    repo={repo}
                    saved={savedIdSet.has(repo.id)}
                    seen={seenIdSet.has(repo.id)}
                    compared={compareIdSet.has(repo.id)}
                    velocity={velocityById.get(repo.id)}
                    libraryMatch={libraryMatches[String(repo.id)]}
                    savedMeta={proState.savedMeta[String(repo.id)]}
                    onOpen={setSelected}
                    onOpenAuthor={openAuthorProfile}
                    onToggleSave={toggleSave}
                    onAskLingshu={handleAskLingshuRepo}
                    onToggleCompare={handleToggleCompare}
                  />
                ))}
              </div>
              {authorHasMore && (
                <div className="ghf-footer">
                  <button
                    type="button"
                    className="ghf-more-btn"
                    disabled={loadingMore}
                    onClick={() => void fetchAuthorRepos(authorView.login, authorSort, authorPage + 1, true)}
                  >
                    {loadingMore ? '正在加载更多仓库…' : '加载更多仓库'}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        <>

      {lastMutedRepo && (
        <div className="ghf-banner">
          <span>已隐藏「{lastMutedRepo}」，以后刷屏不再显示。</span>
          <button
            type="button"
            className="ghf-mini-btn"
            onClick={handleUndoMuteRepo}
          >
            撤销
          </button>
        </div>
      )}
      {category === 'for_you' && !activeCustomChannel && derivedTopics.length > 0 && (
        <div className="ghf-banner">
          <span>推荐主题：{derivedTopics.map((t) => `#${t}`).join('  ')}</span>
        </div>
      )}
      {category === 'saved' && !activeCustomChannel && savedItems.length > 0 && (
        <div className="ghf-saved-filter-bar">
          <div className="ghf-saved-filter-tags">
            <button
              type="button"
              className={`ghf-saved-tag-btn ${savedTagFilter === '' ? 'is-on' : ''}`}
              onClick={() => setSavedTagFilter('')}
            >
              全部 ({savedItems.length})
            </button>
            {allSavedTags.map((tag) => (
              <button
                key={tag}
                type="button"
                className={`ghf-saved-tag-btn ${savedTagFilter === tag ? 'is-on' : ''}`}
                onClick={() => setSavedTagFilter((cur) => (cur === tag ? '' : tag))}
              >
                {tag}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="ghf-mini-btn"
            onClick={handleExportSavedMarkdown}
          >
            {exportedMdNotice ? '✓ 已复制 Markdown 清单' : '导出 Markdown 清单'}
          </button>
        </div>
      )}
      {noteText && <div className="ghf-banner">{noteText}</div>}
      {errorText && (
        <div className="ghf-banner is-error">
          <span>{errorText}</span>
          <button
            type="button"
            className="ghf-more-btn"
            style={{ height: 28, padding: '0 12px', fontSize: 12 }}
            onClick={() => void fetchFeed({ targetPage: 1, append: false, refresh: true })}
          >
            重试
          </button>
        </div>
      )}

      {/* 骨架屏 */}
      {loading && items.length === 0 ? (
        <div className="ghf-masonry" aria-busy="true">
          {Array.from({ length: 12 }).map((_, i) => (
            <div key={i} className="ghf-skel">
              <div className="ghf-skel-block" style={{ aspectRatio: ASPECT_RATIOS[i % ASPECT_RATIOS.length] }} />
              <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div className="ghf-skel-block" style={{ height: 14, width: '72%', borderRadius: 6 }} />
                <div className="ghf-skel-block" style={{ height: 12, width: '92%', borderRadius: 6 }} />
                <div className="ghf-skel-block" style={{ height: 12, width: '48%', borderRadius: 6 }} />
              </div>
            </div>
          ))}
        </div>
      ) : displayedItems.length === 0 ? (
        <div className="ghf-empty">
          <strong>{category === 'saved' ? '还没有收藏任何项目' : '暂无匹配的 GitHub 项目'}</strong>
          <span>
            {category === 'saved'
              ? '刷到喜欢的项目点右下角爱心，就会收入这里。'
              : '换个关键词、时间范围或频道试试。'}
          </span>
        </div>
      ) : (
        <div className="ghf-masonry">
          {displayedItems.map((repo, idx) => (
            <RepoWaterfallCard
              key={repo.id}
              repo={repo}
              saved={savedIdSet.has(repo.id)}
              focused={idx === kbdIndex}
              seen={seenIdSet.has(repo.id)}
              compared={compareIdSet.has(repo.id)}
              velocity={velocityById.get(repo.id)}
              libraryMatch={libraryMatches[String(repo.id)]}
              savedMeta={proState.savedMeta[String(repo.id)]}
              onOpen={setSelected}
              onOpenAuthor={openAuthorProfile}
              onToggleSave={toggleSave}
              onAskLingshu={handleAskLingshuRepo}
              onMuteRepo={category !== 'saved' ? handleMuteRepo : undefined}
              onToggleCompare={handleToggleCompare}
            />
          ))}
        </div>
      )}

      {/* 无限滚动触底锚点 */}
      {category !== 'saved' && displayedItems.length > 0 && (
        <div ref={sentinelRef} className="ghf-footer">
          {hasMore ? (
            <button
              type="button"
              className="ghf-more-btn"
              disabled={loadingMore}
              onClick={() => void fetchFeed({ targetPage: page + 1, append: true })}
            >
              {loadingMore ? '正在加载更多项目…' : '加载更多'}
            </button>
          ) : (
            <span>已经刷到底啦 · 共 {displayedItems.length} 个项目</span>
          )}
        </div>
      )}
        </>
      )}

      {/* 授权自己的 GitHub 账号弹窗 */}
      {authModalOpen && (
        <div className="ghf-modal-backdrop" onClick={() => setAuthModalOpen(false)}>
          <form
            className="ghf-auth-modal"
            role="dialog"
            aria-modal="true"
            aria-label="授权 GitHub 账号"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => void handleSaveAuthToken(e)}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <GitHubMark size={20} />
                <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>授权 GitHub 账号</h2>
              </div>
              <button
                type="button"
                className="ghf-modal-close"
                aria-label="关闭"
                onClick={() => setAuthModalOpen(false)}
              >
                <Icon name="x" size={16} />
              </button>
            </div>
            <p className="ghf-auth-modal-desc">
              绑定后右上角显示你的头像，可一键查看「我的仓库」与「我的 Star」，并将 GitHub 接口额度从 <strong>60 次/小时</strong> 提升至 <strong>5,000 次/小时</strong>。Token 仅保存在你本机 ReadX 数据库中。
            </p>
            <label className="ghf-auth-field">
              <span>Personal Access Token</span>
              <input
                type="password"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder="ghp_... 或 github_pat_..."
                autoFocus
              />
            </label>
            <a
              className="ghf-auth-link"
              href="https://github.com/settings/tokens/new?scopes=read:user,public_repo,user:follow&description=ReadX"
              target="_blank"
              rel="noopener noreferrer"
            >
              前往 GitHub 生成 Token（建议勾选 read:user、public_repo、user:follow 以支持一键 Star/关注）↗
            </a>
            {authError && <div className="ghf-banner is-error">{authError}</div>}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
              <button
                type="button"
                className="ghf-action-btn"
                onClick={() => setAuthModalOpen(false)}
              >
                取消
              </button>
              <button
                type="submit"
                className="ghf-action-btn is-primary"
                disabled={authBusy}
              >
                {authBusy ? '验证中…' : '验证并绑定'}
              </button>
            </div>
          </form>
        </div>
      )}

      {prefsModalTab && (
        <FeedPrefsModal
          prefs={prefs}
          initialTab={prefsModalTab}
          onSave={savePrefs}
          onClose={() => setPrefsModalTab(null)}
        />
      )}

      {/* 小红书双栏详情弹窗 */}
      {selected && (
        <div
          className="ghf-modal-backdrop"
          onClick={() => setSelected(null)}
        >
          <div
            className="ghf-modal"
            role="dialog"
            aria-modal="true"
            aria-label={selected.fullName}
            onClick={(e) => e.stopPropagation()}
          >
            <aside className="ghf-modal-left">
              <ModalImageCarousel
                images={readmeImages}
                activeIdx={carouselIdx}
                onChangeIdx={setCarouselIdx}
                repoName={selected.fullName}
                fallback={<RepoCover repo={selected} ratio="16 / 10" showBadge={false} />}
              />

              <div className="ghf-stats-grid">
                <div className="ghf-stat">
                  <strong>{formatCount(selected.stars)}</strong>
                  <span>Stars</span>
                </div>
                <div className="ghf-stat">
                  <strong>{formatCount(selected.forks)}</strong>
                  <span>Forks</span>
                </div>
                <div className="ghf-stat">
                  <strong>{formatCount(selected.openIssues)}</strong>
                  <span>Issues</span>
                </div>
              </div>

              {/* #8 真实一键 Star & Follow 同步 GitHub 账号 */}
              <div className="ghf-social-row">
                <button
                  type="button"
                  className={`ghf-action-btn ${socialStarred ? 'is-primary' : ''}`}
                  disabled={socialBusy}
                  title="实时同步到你的 GitHub Star（快捷键 G）"
                  onClick={() => void handleToggleGitHubStar(selected)}
                >
                  <span>{socialStarred ? '★ 已 Star' : '☆ Star'}</span>
                </button>
                <button
                  type="button"
                  className={`ghf-action-btn ${socialFollowing ? 'is-primary' : ''}`}
                  disabled={socialBusy}
                  title={`关注 GitHub 作者 @${selected.owner}`}
                  onClick={() => void handleToggleGitHubFollow(selected.owner, false)}
                >
                  <span>{socialFollowing ? '✓ 已关注' : '+ 关注作者'}</span>
                </button>
              </div>
              {socialError && <div className="ghf-inline-err">{socialError}</div>}

              {/* #10 项目健康度、12 周提交脉冲与最新 Release */}
              <RepoHealthCard health={health} loading={healthLoading} />

              <div className="ghf-modal-meta">
                {selected.language && <span>主语言：{selected.language}</span>}
                {selected.license && <span>开源协议：{selected.license}</span>}
                {selected.pushedAt && <span>最近更新：{shortDate(selected.pushedAt)}</span>}
              </div>

              {selected.topics.length > 0 && (
                <div className="ghf-card-tags">
                  {selected.topics.map((t) => (
                    <span key={t} className="ghf-tag">#{t}</span>
                  ))}
                </div>
              )}

              <div className="ghf-modal-actions">
                <button
                  type="button"
                  className="ghf-action-btn is-primary"
                  onClick={() => handleOpenDispatchLab(selected)}
                >
                  <Icon name="flask" size={14} />
                  <span>派发给 ReadX Lab</span>
                </button>
                <button
                  type="button"
                  className="ghf-action-btn"
                  onClick={() => handleAskLingshuRepo(selected)}
                >
                  <Icon name="sparkles" size={14} />
                  <span>灵枢读仓评估 / 转想法</span>
                </button>
                <button
                  type="button"
                  className={`ghf-action-btn ${compareIdSet.has(selected.id) ? 'is-primary' : ''}`}
                  onClick={() => handleToggleCompare(selected)}
                >
                  <Icon name="compare" size={14} />
                  <span>{compareIdSet.has(selected.id) ? '已在对比篮中' : '加入横向对比篮'}</span>
                </button>
                <button
                  type="button"
                  className={`ghf-action-btn ${savedIdSet.has(selected.id) ? 'is-primary' : ''}`}
                  onClick={() => toggleSave(selected)}
                >
                  <HeartIcon filled={savedIdSet.has(selected.id)} />
                  <span>{savedIdSet.has(selected.id) ? '已收藏到清单' : '收藏项目'}</span>
                </button>
                <button
                  type="button"
                  className="ghf-action-btn"
                  onClick={() => {
                    const cmd = `git clone https://github.com/${selected.fullName}.git`;
                    void navigator.clipboard
                      ?.writeText(cmd)
                      .then(() => {
                        setCopiedClone(true);
                        if (copiedCloneTimerRef.current !== null) {
                          window.clearTimeout(copiedCloneTimerRef.current);
                        }
                        copiedCloneTimerRef.current = window.setTimeout(() => {
                          copiedCloneTimerRef.current = null;
                          setCopiedClone(false);
                        }, 1800);
                      })
                      .catch(() => {});
                  }}
                >
                  <Icon name="copy" size={14} />
                  <span>{copiedClone ? '已复制 clone 命令' : '复制 git clone'}</span>
                </button>
                <button
                  type="button"
                  className="ghf-action-btn"
                  onClick={() => handleAddTodo(selected)}
                >
                  <Icon name="check" size={14} />
                  <span>{todoAdded ? '已加入工作台待办' : '加入工作台待办'}</span>
                </button>
                {isSafeHttpUrl(selected.htmlUrl) && (
                  <a
                    className="ghf-action-btn"
                    href={selected.htmlUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <Icon name="ext" size={14} />
                    <span>打开 GitHub</span>
                  </a>
                )}
              </div>
            </aside>

            <section className="ghf-modal-right">
              <header className="ghf-modal-header">
                <button
                  type="button"
                  className="ghf-modal-author ghf-author-btn"
                  title={`点击查看 ${selected.owner} 的所有仓库`}
                  onClick={() => openAuthorProfile(selected.owner, selected.ownerAvatar)}
                >
                  <RepoAvatar src={selected.ownerAvatar} name={selected.owner} size={34} />
                  <div style={{ minWidth: 0, textAlign: 'left' }}>
                    <div style={{ fontSize: 15, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {selected.fullName}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--color-ink-muted, #71717a)' }}>
                      点击头像查看 @{selected.owner} 的仓库
                    </div>
                  </div>
                </button>
                <button
                  type="button"
                  className="ghf-modal-close"
                  aria-label="关闭详情"
                  onClick={() => setSelected(null)}
                >
                  <Icon name="x" size={18} />
                </button>
              </header>

              <div className="ghf-modal-scroll">
                {libraryMatches[String(selected.id)] && (
                  <div className="ghf-lib-match-banner">
                    <span>
                      📚 已匹配到本地书库论文：<strong>{libraryMatches[String(selected.id)]!.title}</strong>
                      {libraryMatches[String(selected.id)]!.year ? ` (${libraryMatches[String(selected.id)]!.year})` : ''}
                      {libraryMatches[String(selected.id)]!.hasReading ? ' · 已读' : ''}
                      {libraryMatches[String(selected.id)]!.hasAnnotation ? ' · 有批注' : ''}
                    </span>
                  </div>
                )}

                {savedIdSet.has(selected.id) && (
                  <SavedMetaEditor
                    key={selected.id}
                    meta={proState.savedMeta[String(selected.id)] || { tags: [], note: '' }}
                    onSave={(nextMeta) => handleSaveRepoMeta(selected.id, nextMeta)}
                  />
                )}

                {/* #1 发现关联论文 · 一键导入书架 */}
                <RepoPapersBar papers={readmePapers} />

                {/* #2 规则复现标签 + AI 中文种草速读 */}
                <RepoDigestPanel
                  badges={repoBadges}
                  digest={digest}
                  loading={digestLoading}
                  error={digestError}
                  onGenerate={(force) => void handleGenerateDigest(force)}
                />

                {/* 零 Clone 复现环境体检与关键源码在线预览 */}
                <RepoInspectPanel
                  repo={selected}
                  inspect={inspectData}
                  loading={inspectLoading}
                />

                {/* #2 README 多语言切换（原生变体 + AI 多语互译） */}
                {readme && (
                  <ReadmeLangBar
                    nativeLanguages={readmeLangs}
                    activeFile={readmeFile}
                    aiLang={aiLang}
                    translating={translatingReadme}
                    translateError={translateError}
                    detectedLang={readmeDetectedLang}
                    onSelectNativeFile={(file) => {
                      if (selected) void loadRepoReadme(selected, file);
                    }}
                    onTranslateTo={(code) => void handleTranslateReadme(code)}
                    onClearAiTranslation={() => {
                      setAiTranslatedMd(null);
                      setAiLang(null);
                      setTranslateError('');
                    }}
                  />
                )}

                {readmeLoading ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 6 }}>
                    <div className="ghf-skel-block" style={{ height: 22, width: '50%', borderRadius: 6 }} />
                    <div className="ghf-skel-block" style={{ height: 14, width: '92%', borderRadius: 6 }} />
                    <div className="ghf-skel-block" style={{ height: 14, width: '84%', borderRadius: 6 }} />
                    <div className="ghf-skel-block" style={{ height: 14, width: '76%', borderRadius: 6 }} />
                  </div>
                ) : aiTranslatedMd || readme ? (
                  <ReadmeMarkdown
                    content={aiTranslatedMd || readme}
                    fullName={selected.fullName}
                    branch={readmeBranch}
                  />
                ) : (
                  <div className="ghf-empty">
                    <strong>{readmeError ? 'README 加载失败' : '该仓库暂无可预览的 README'}</strong>
                    <span>{readmeError || '可点击左下角「打开 GitHub」查看详情。'}</span>
                  </div>
                )}

                {/* #7 相似项目推荐 */}
                <SimilarReposStrip
                  items={similarRepos}
                  loading={similarLoading}
                  onSelectRepo={(repo) => setSelected(repo)}
                />
              </div>
            </section>
          </div>
        </div>
      )}

      <RepoCompareTray
        repos={compareRepos}
        onRemove={(id) => setCompareRepos((prev) => prev.filter((r) => r.id !== id))}
        onClear={() => setCompareRepos([])}
        onOpenCompare={() => setCompareModalOpen(true)}
      />

      {compareModalOpen && compareRepos.length >= 2 && (
        <RepoCompareModal
          repos={compareRepos}
          starHistory={proState.starHistory}
          onClose={() => setCompareModalOpen(false)}
          onDispatchLab={(repo, repoInspect) => {
            setCompareModalOpen(false);
            handleOpenDispatchLab(repo, repoInspect);
          }}
        />
      )}

      <DispatchToLabModal
        open={Boolean(dispatchCtx)}
        context={dispatchCtx}
        onClose={() => setDispatchCtx(null)}
      />
    </div>
  );
}
