import { useCallback, useEffect, useState } from 'react';
import type { DSMcpMarketItem, DSMcpServer } from '@cbct/shared';
import { api } from '../../../api/client';
import { LabTactileButton } from './leibox/LabLeiBoxKit';
import './market-panels.css';

function formatStars(n: number): string {
  if (!n) return '';
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k`;
  return String(n);
}

function initialsOf(name: string): string {
  const clean = name.replace(/^@[^/]+\//, '').replace(/[^a-zA-Z0-9\u4e00-\u9fa5]/g, '');
  return (clean.slice(0, 2) || 'MC').toUpperCase();
}

const MCP_BRAND_AVATARS: Record<string, string[]> = {
  // 官方参考
  filesystem: ['https://github.com/modelcontextprotocol.png?size=96'],
  fetch: ['https://github.com/modelcontextprotocol.png?size=96'],
  'sequential-thinking': ['https://github.com/anthropics.png?size=96', 'https://github.com/modelcontextprotocol.png?size=96'],
  memory: ['https://github.com/modelcontextprotocol.png?size=96'],
  git: ['https://cdn.simpleicons.org/git/F05032', 'https://github.com/git.png?size=96'],
  time: ['https://github.com/modelcontextprotocol.png?size=96'],
  everything: ['https://github.com/modelcontextprotocol.png?size=96'],
  // 搜索与网页
  context7: ['https://github.com/upstash.png?size=96'],
  'brave-search': ['https://github.com/brave.png?size=96', 'https://cdn.simpleicons.org/brave/FB542B'],
  tavily: ['https://github.com/tavily-ai.png?size=96'],
  exa: ['https://github.com/exa-labs.png?size=96'],
  firecrawl: ['https://github.com/mendableai.png?size=96'],
  duckduckgo: ['https://github.com/duckduckgo.png?size=96', 'https://cdn.simpleicons.org/duckduckgo/DE5833'],
  'jina-reader': ['https://github.com/jina-ai.png?size=96'],
  perplexity: ['https://github.com/ppl-ai.png?size=96', 'https://cdn.simpleicons.org/perplexity/1FB8CD'],
  // 浏览器与自动化
  playwright: ['https://playwright.dev/img/playwright-logo.svg', 'https://github.com/microsoft.png?size=96'],
  'chrome-devtools': ['https://cdn.simpleicons.org/googlechrome/4285F4', 'https://github.com/ChromeDevTools.png?size=96'],
  puppeteer: ['https://cdn.simpleicons.org/puppeteer/40B5A4', 'https://github.com/puppeteer.png?size=96'],
  'desktop-commander': ['https://github.com/wonderwhy-er.png?size=96'],
  // 科研与学术
  'arxiv-mcp': ['https://cdn.simpleicons.org/arxiv/B31B1B', 'https://github.com/arXiv.png?size=96'],
  'pubmed-mcp': ['https://cdn.simpleicons.org/pubmed/326599', 'https://github.com/ncbi.png?size=96'],
  'zotero-mcp': ['https://cdn.simpleicons.org/zotero/CC2936', 'https://github.com/zotero.png?size=96'],
  'semantic-scholar': ['https://cdn.simpleicons.org/semanticscholar/1857B6', 'https://github.com/allenai.png?size=96'],
  'jupyter-mcp': ['https://cdn.simpleicons.org/jupyter/F37626', 'https://github.com/jupyter.png?size=96'],
  'biorxiv-mcp': ['https://github.com/JackKuo666.png?size=96'],
  // 代码与开发
  github: ['https://github.com/github.png?size=96'],
  gitlab: ['https://cdn.simpleicons.org/gitlab/FC6D26', 'https://github.com/gitlabhq.png?size=96'],
  linear: ['https://github.com/linear.png?size=96', 'https://cdn.simpleicons.org/linear/5E6AD2'],
  sentry: ['https://github.com/getsentry.png?size=96', 'https://cdn.simpleicons.org/sentry/362D59'],
  docker: ['https://cdn.simpleicons.org/docker/2496ED', 'https://github.com/docker.png?size=96'],
  kubernetes: ['https://cdn.simpleicons.org/kubernetes/326CE5', 'https://github.com/kubernetes.png?size=96'],
  e2b: ['https://github.com/e2b-dev.png?size=96'],
  // 数据库与向量库
  postgres: ['https://cdn.simpleicons.org/postgresql/4169E1', 'https://github.com/postgres.png?size=96'],
  sqlite: ['https://cdn.simpleicons.org/sqlite/003B57', 'https://github.com/sqlite.png?size=96'],
  mysql: ['https://cdn.simpleicons.org/mysql/4479A1', 'https://github.com/mysql.png?size=96'],
  redis: ['https://cdn.simpleicons.org/redis/FF4438', 'https://github.com/redis.png?size=96'],
  mongodb: ['https://cdn.simpleicons.org/mongodb/47A248', 'https://github.com/mongodb-js.png?size=96'],
  supabase: ['https://github.com/supabase.png?size=96', 'https://cdn.simpleicons.org/supabase/3ECF8E'],
  qdrant: ['https://github.com/qdrant.png?size=96'],
  neo4j: ['https://github.com/neo4j.png?size=96', 'https://cdn.simpleicons.org/neo4j/4581C3'],
  // 效率与知识库
  notion: ['https://github.com/makenotion.png?size=96', 'https://cdn.simpleicons.org/notion/000000'],
  obsidian: ['https://github.com/obsidianmd.png?size=96', 'https://cdn.simpleicons.org/obsidian/7C3AED'],
  slack: ['https://cdn.simpleicons.org/slack/4A154B', 'https://github.com/slackapi.png?size=96'],
  'google-calendar': ['https://cdn.simpleicons.org/googlecalendar/4285F4', 'https://github.com/nspady.png?size=96'],
  atlassian: ['https://cdn.simpleicons.org/atlassian/0052CC', 'https://github.com/atlassian.png?size=96'],
  figma: ['https://cdn.simpleicons.org/figma/F24E1E', 'https://github.com/figma.png?size=96'],
  // 云与部署
  'cloudflare-docs': ['https://github.com/cloudflare.png?size=96', 'https://cdn.simpleicons.org/cloudflare/F38020'],
  'aws-docs': ['https://github.com/awslabs.png?size=96'],
  stripe: ['https://github.com/stripe.png?size=96', 'https://cdn.simpleicons.org/stripe/635BFF'],
  huggingface: ['https://github.com/huggingface.png?size=96', 'https://cdn.simpleicons.org/huggingface/FFD21E'],
  // 多媒体与 3D
  'youtube-transcript': ['https://cdn.simpleicons.org/youtube/FF0000'],
  blender: ['https://cdn.simpleicons.org/blender/E87D0D', 'https://github.com/blender.png?size=96'],
  elevenlabs: ['https://github.com/elevenlabs.png?size=96', 'https://cdn.simpleicons.org/elevenlabs/000000'],
};

function resolveMcpAvatarCandidates(item: DSMcpMarketItem): string[] {
  const out: string[] = [];
  const push = (u?: string) => {
    if (u && !out.includes(u)) out.push(u);
  };
  const key = item.id.toLowerCase();
  const byId = MCP_BRAND_AVATARS[key] ?? MCP_BRAND_AVATARS[item.name.toLowerCase()];
  if (byId) byId.forEach(push);

  // 从 GitHub 仓库地址自动提取真实组织/作者头像（适配官方 Registry 与 GitHub 实时搜索）
  const ghMatch = item.repoUrl.match(/github\.com\/([A-Za-z0-9._-]+)\//i);
  if (ghMatch?.[1]) {
    push(`https://github.com/${ghMatch[1]}.png?size=96`);
  }
  if (item.source === 'github' && item.author) {
    push(`https://github.com/${item.author}.png?size=96`);
  }
  if (item.official) {
    push('https://github.com/modelcontextprotocol.png?size=96');
  }
  return out;
}

function McpRealAvatar({ item }: { item: DSMcpMarketItem }) {
  const candidates = resolveMcpAvatarCandidates(item);
  const [idx, setIdx] = useState(0);

  if (idx >= candidates.length) {
    return (
      <span className="rxm-avatar" aria-hidden="true">
        {initialsOf(item.name)}
      </span>
    );
  }
  const src = candidates[idx]!;
  const isSvgBrand = src.includes('simpleicons.org') || src.endsWith('.svg');

  return (
    <span className={`rxm-avatar rxm-avatar--real ${isSvgBrand ? 'is-brand-svg' : ''}`} aria-hidden="true">
      <img
        src={src}
        alt=""
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setIdx((n) => n + 1)}
      />
    </span>
  );
}

export function McpMarketPanel({
  onInstalled,
}: {
  onInstalled: (servers: DSMcpServer[], notice: string) => void;
}) {
  const [source, setSource] = useState<'curated' | 'registry' | 'github'>('curated');
  const [category, setCategory] = useState('all');
  const [queryInput, setQueryInput] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [categories, setCategories] = useState<Array<{ id: string; label: string }>>([
    { id: 'all', label: '全部收录' },
    { id: 'official', label: '官方参考' },
    { id: 'search', label: '搜索与网页' },
    { id: 'browser', label: '浏览器与自动化' },
    { id: 'academic', label: '科研与学术' },
    { id: 'dev', label: '代码与开发' },
    { id: 'database', label: '数据库与向量库' },
    { id: 'productivity', label: '效率与知识库' },
    { id: 'cloud', label: '云与部署' },
    { id: 'media', label: '多媒体与 3D' },
  ]);
  const [items, setItems] = useState<DSMcpMarketItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState('');

  // 安装配置弹窗状态
  const [modalItem, setModalItem] = useState<DSMcpMarketItem | null>(null);
  const [serverName, setServerName] = useState('');
  const [commandInput, setCommandInput] = useState('');
  const [argsInput, setArgsInput] = useState('');
  const [urlInput, setUrlInput] = useState('');
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [autoSync, setAutoSync] = useState(true);
  const [installingId, setInstallingId] = useState('');
  const [modalError, setModalError] = useState('');

  const loadMarket = useCallback(
    async (src: 'curated' | 'registry' | 'github', cat: string, q: string) => {
      setLoading(true);
      setNotice('');
      try {
        const res = await api.researchbotMcpMarket({
          source: src,
          category: src === 'curated' ? cat : 'all',
          q,
        });
        setItems(res.items ?? []);
        if (res.categories?.length) setCategories(res.categories);
        if (res.remoteNotice) setNotice(res.remoteNotice);
      } catch (e) {
        setNotice(e instanceof Error ? e.message : '加载 MCP Market 失败');
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    void loadMarket(source, category, activeQuery);
  }, [source, category, activeQuery, loadMarket]);

  const openInstallModal = (item: DSMcpMarketItem) => {
    setModalItem(item);
    setServerName(item.name);
    setCommandInput(item.command);
    setArgsInput(item.args.join(' '));
    setUrlInput(item.url);
    const initFields: Record<string, string> = {};
    for (const f of item.envFields) {
      initFields[f.key] = f.defaultValue || '';
    }
    setFieldValues(initFields);
    setAutoSync(true);
    setModalError('');
  };

  const executeInstall = async (
    item: DSMcpMarketItem,
    opts: {
      name: string;
      command: string;
      args: string[];
      url: string;
      values: Record<string, string>;
      syncAfter: boolean;
    },
  ) => {
    setInstallingId(item.id);
    setModalError('');
    try {
      const env: Record<string, string> = {};
      const headers: Record<string, string> = {};
      let finalArgs = [...opts.args];

      for (const f of item.envFields) {
        const val = (opts.values[f.key] ?? '').trim();
        if (f.required && !val) {
          throw new Error(`请填写必填项：${f.label}`);
        }
        if (f.target === 'arg') {
          const placeholder = `{{${f.key}}}`;
          finalArgs = finalArgs.map((a) => (a === placeholder ? val || f.defaultValue || '.' : a));
        } else if (f.target === 'header' && val) {
          headers[f.key] = val;
        } else if (f.target === 'env' && val) {
          env[f.key] = val;
        }
      }

      const saved = await api.researchbotSaveMcpServer({
        name: opts.name.trim() || item.name,
        transport: item.transport,
        command: item.transport === 'stdio' ? opts.command.trim() : '',
        args: item.transport === 'stdio' ? finalArgs.filter(Boolean) : [],
        env: item.transport === 'stdio' && Object.keys(env).length > 0 ? env : undefined,
        url: item.transport === 'http' ? opts.url.trim() : '',
        headers: item.transport === 'http' && Object.keys(headers).length > 0 ? headers : undefined,
        enabled: true,
      });

      let finalServers = saved.servers ?? [];
      let statusText = `已安装 MCP「${opts.name.trim() || item.name}」。`;

      if (opts.syncAfter && saved.id) {
        try {
          const synced = await api.researchbotSyncMcpServer(saved.id);
          finalServers = synced.servers ?? finalServers;
          statusText = `已安装并握手成功「${opts.name.trim() || item.name}」，共发现 ${synced.tools.length} 个工具（${synced.elapsedMs}ms）。`;
        } catch (syncErr) {
          statusText = `已安装「${opts.name.trim() || item.name}」，但首次握手探测未通过：${
            syncErr instanceof Error ? syncErr.message : String(syncErr)
          }（可在「已安装服务器」中重试同步）。`;
        }
      }

      setModalItem(null);
      setItems((prev) =>
        prev.map((it) =>
          it.id === item.id || it.name.toLowerCase() === (opts.name.trim() || item.name).toLowerCase()
            ? { ...it, installed: true }
            : it,
        ),
      );
      onInstalled(finalServers, statusText);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (modalItem) setModalError(msg);
      else setNotice(msg);
    } finally {
      setInstallingId('');
    }
  };

  const handleQuickClick = (item: DSMcpMarketItem) => {
    const needsConfig = item.envFields.some((f) => f.required) || item.source === 'github';
    if (needsConfig || item.envFields.length > 0) {
      openInstallModal(item);
      return;
    }
    void executeInstall(item, {
      name: item.name,
      command: item.command,
      args: item.args,
      url: item.url,
      values: {},
      syncAfter: true,
    });
  };

  return (
    <div className="rxm-wrap">
      <div className="rxm-subtabs">
        <div className="rxm-seg" role="group" aria-label="MCP 市场来源">
          <button
            type="button"
            className="rxm-seg-btn"
            aria-pressed={source === 'curated'}
            onClick={() => setSource('curated')}
          >
            精选主流收录
            <span className="rxm-count-pill">50+</span>
          </button>
          <button
            type="button"
            className="rxm-seg-btn"
            aria-pressed={source === 'registry'}
            onClick={() => setSource('registry')}
          >
            官方 MCP Registry
          </button>
          <button
            type="button"
            className="rxm-seg-btn"
            aria-pressed={source === 'github'}
            onClick={() => setSource('github')}
          >
            GitHub 全网实时
          </button>
        </div>

        <div className="rxm-toolbar" style={{ flex: 1, justifyContent: 'flex-end' }}>
          <input
            className="bt-input rxm-search"
            placeholder={
              source === 'curated'
                ? '搜索 MCP（如 arxiv / playwright / github / notion / postgres / context7）…'
                : source === 'registry'
                  ? '实时检索官方 MCP Registry 服务器…'
                  : '实时检索 GitHub 开源 MCP 仓库…'
            }
            value={queryInput}
            onChange={(e) => {
              const v = e.target.value;
              setQueryInput(v);
              if (source === 'curated') setActiveQuery(v);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') setActiveQuery(queryInput.trim());
            }}
          />
          {source !== 'curated' && (
            <LabTactileButton
              variant="primary"
              size="sm"
              disabled={loading}
              onClick={() => setActiveQuery(queryInput.trim())}
            >
              {loading ? '检索中…' : '搜索'}
            </LabTactileButton>
          )}
        </div>
      </div>

      {source === 'curated' && (
        <div className="rxm-cats">
          {categories.map((c) => (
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
      )}

      {notice && <div className="rxm-notice">{notice}</div>}

      {loading ? (
        <div className="rxm-empty">正在加载 MCP Market 目录…</div>
      ) : items.length === 0 ? (
        <div className="rxm-empty">
          未找到匹配的 MCP 服务器。可尝试切换「官方 MCP Registry」或「GitHub 全网实时」搜索更多开源 MCP。
        </div>
      ) : (
        <div className="rxm-grid">
          {items.map((item) => {
            const isBusy = installingId === item.id;
            const freeKey = item.envFields.every((f) => !f.required);
            const cmdPreview =
              item.transport === 'http'
                ? item.url
                : `${item.command} ${item.args.join(' ')}`.trim();
            return (
              <div key={item.id} className={`rxm-card ${item.installed ? 'is-installed' : ''}`}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div className="rxm-card-head">
                    <div className="rxm-card-title-wrap">
                      <McpRealAvatar item={item} />
                      <div style={{ minWidth: 0 }}>
                        <div className="rxm-card-title">{item.title}</div>
                        <div className="rxm-card-author">{item.author}</div>
                      </div>
                    </div>
                    {item.stars > 0 && (
                      <span className="rxm-badge rxm-badge--star">★ {formatStars(item.stars)}</span>
                    )}
                  </div>

                  <div className="rxm-card-desc" title={item.description}>
                    {item.description}
                  </div>

                  <div className="rxm-card-cmd" title={cmdPreview}>
                    {cmdPreview}
                  </div>

                  <div className="rxm-tags">
                    {item.official && <span className="rxm-badge rxm-badge--official">官方</span>}
                    {item.installed && <span className="rxm-badge rxm-badge--installed">已安装</span>}
                    <span className={`rxm-badge ${item.transport === 'http' ? 'rxm-badge--http' : ''}`}>
                      {item.transport}
                    </span>
                    {freeKey && item.source === 'curated' && (
                      <span className="rxm-badge rxm-badge--free">开箱即用</span>
                    )}
                    {item.tags.slice(0, 3).map((t) => (
                      <span key={t} className="rxm-badge">
                        {t}
                      </span>
                    ))}
                  </div>
                </div>

                <div className="rxm-card-foot">
                  <div className="rxm-card-links">
                    {item.repoUrl && (
                      <a
                        className="rxm-link"
                        href={item.repoUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        GitHub / 文档 ↗
                      </a>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="bt-more"
                      disabled={isBusy}
                      onClick={() => openInstallModal(item)}
                    >
                      配置
                    </button>
                    <LabTactileButton
                      variant={item.installed ? 'neutral' : 'primary'}
                      size="sm"
                      disabled={isBusy}
                      onClick={() => handleQuickClick(item)}
                    >
                      {isBusy ? '安装中…' : item.installed ? '重装' : '一键安装'}
                    </LabTactileButton>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {modalItem && (
        <div className="bt-ui-dialog-mask" onMouseDown={() => !installingId && setModalItem(null)}>
          <div
            className="rxm-modal"
            role="dialog"
            aria-modal="true"
            aria-label={`安装 ${modalItem.title}`}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="bt-set-head" style={{ padding: 0, border: 0 }}>
              <div>
                <strong style={{ fontSize: 15 }}>{modalItem.title}</strong>
                <div className="bt-set-hint" style={{ marginTop: 2 }}>
                  {modalItem.description}
                </div>
              </div>
              <button
                type="button"
                className="bt-icon-btn"
                aria-label="关闭"
                onClick={() => !installingId && setModalItem(null)}
              >
                ×
              </button>
            </div>

            <div className="rxm-field">
              <label>服务器名称</label>
              <input
                className="bt-input"
                value={serverName}
                onChange={(e) => setServerName(e.target.value)}
              />
            </div>

            {modalItem.transport === 'stdio' ? (
              <div className="dsb-grid2">
                <div className="rxm-field">
                  <label>启动命令</label>
                  <input
                    className="bt-input"
                    value={commandInput}
                    onChange={(e) => setCommandInput(e.target.value)}
                  />
                </div>
                <div className="rxm-field">
                  <label>命令参数</label>
                  <input
                    className="bt-input"
                    value={argsInput}
                    onChange={(e) => setArgsInput(e.target.value)}
                  />
                </div>
              </div>
            ) : (
              <div className="rxm-field">
                <label>Streamable HTTP / SSE Endpoint</label>
                <input
                  className="bt-input"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                />
              </div>
            )}

            {modalItem.envFields.map((f) => (
              <div key={f.key} className="rxm-field">
                <label>
                  {f.label}
                  {f.required && <span className="rxm-req">* 必填</span>}
                  <code style={{ fontSize: 10.5, opacity: 0.7 }}>{f.key}</code>
                </label>
                <input
                  className="bt-input"
                  type={f.secret ? 'password' : 'text'}
                  placeholder={f.placeholder}
                  value={fieldValues[f.key] ?? ''}
                  onChange={(e) =>
                    setFieldValues((prev) => ({ ...prev, [f.key]: e.target.value }))
                  }
                />
              </div>
            ))}

            <label className="rxm-check-line">
              <input
                type="checkbox"
                checked={autoSync}
                onChange={(e) => setAutoSync(e.target.checked)}
              />
              <span>安装后立即自动握手并探测 MCP 工具清单</span>
            </label>

            {modalError && (
              <div className="rxm-notice" style={{ borderColor: 'rgba(239,68,68,0.45)', color: '#ef4444' }}>
                {modalError}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
              <button
                type="button"
                className="bt-more"
                disabled={Boolean(installingId)}
                onClick={() => setModalItem(null)}
              >
                取消
              </button>
              <LabTactileButton
                variant="primary"
                size="sm"
                disabled={Boolean(installingId)}
                onClick={() => {
                  const splitArgs = argsInput
                    .trim()
                    .split(/\s+/)
                    .filter(Boolean);
                  void executeInstall(modalItem, {
                    name: serverName,
                    command: commandInput,
                    args: splitArgs,
                    url: urlInput,
                    values: fieldValues,
                    syncAfter: autoSync,
                  });
                }}
              >
                {installingId ? '正在安装并探测…' : '确认安装'}
              </LabTactileButton>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
