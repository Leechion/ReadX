import { createElement, memo, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { DesktopUpdateStatus } from '@cbct/shared';
import type { useLibraryMeta } from '../../hooks/useLibraryMeta';
import type { SkinChoice } from '../../hooks/useTheme';
import { CATEGORY_COLORS, categoryDot, categoryLabel } from '../../categories';
import { AppDialog } from '../AppDialog';
import { ResizeHandle } from '../ResizeHandle';
import { SkinMascot } from '../skin/SkinMascot';
import { Icon } from '../ui/Icon';
import { Button, IconButton } from '../ui/Primitives';
import type { StatusFilter, ViewId } from './types';

const RELEASE_NOTE_TAGS = new Set([
  'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'div', 'span',
  'ul', 'ol', 'li', 'strong', 'b', 'em', 'i', 'del', 's',
  'code', 'pre', 'blockquote', 'a',
]);
const RELEASE_NOTE_DROP_TAGS = new Set(['script', 'style', 'iframe', 'object', 'embed', 'svg', 'math']);

function releaseNoteNode(node: Node, key: string): ReactNode {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent;
  if (node.nodeType !== Node.ELEMENT_NODE) return null;
  const element = node as HTMLElement;
  const tag = element.tagName.toLowerCase();
  if (RELEASE_NOTE_DROP_TAGS.has(tag)) return null;
  const children = Array.from(element.childNodes).map((child, index) => releaseNoteNode(child, `${key}-${index}`));
  if (!RELEASE_NOTE_TAGS.has(tag)) return children;
  if (tag === 'br' || tag === 'hr') return createElement(tag, { key });
  if (tag === 'a') {
    const rawHref = element.getAttribute('href');
    if (!rawHref) return createElement('span', { key }, children);
    try {
      const href = new URL(rawHref, window.location.href);
      if (!['http:', 'https:', 'mailto:'].includes(href.protocol)) return createElement('span', { key }, children);
      return createElement('a', { key, href: href.href, target: '_blank', rel: 'noopener noreferrer' }, children);
    } catch {
      return createElement('span', { key }, children);
    }
  }
  return createElement(tag, { key }, children);
}

export function ReleaseNotesContent({ value }: { value: string }) {
  let source = value.replace(/\\(?=<\/?[a-z][^>]*>)/gi, '');
  for (
    let pass = 0;
    pass < 2 && !/<\/?[a-z][^>]*>/i.test(source) && /(?:&lt;|&#0*60;|&#x0*3c;)\s*\/?[a-z]/i.test(source);
    pass += 1
  ) {
    const decoder = document.createElement('textarea');
    decoder.innerHTML = source;
    source = decoder.value;
  }
  const template = document.createElement('template');
  template.innerHTML = source;
  const isHtml = /<\/?[a-z][^>]*>/i.test(source);
  return (
    <div className={`update-release-notes-content${isHtml ? ' is-html' : ''}`}>
      {Array.from(template.content.childNodes).map((node, index) => releaseNoteNode(node, `release-note-${index}`))}
    </div>
  );
}

export function UpdateControl() {
  const [status, setStatus] = useState<DesktopUpdateStatus>(() => (
    window.__READX_DESKTOP_UPDATES__
      ? { state: 'idle' }
      : { state: 'unsupported', message: '应用内更新仅在桌面安装版中提供。' }
  ));
  const [confirmingUpdate, setConfirmingUpdate] = useState(false);
  const dismissedVersion = useRef<string | null>(null);
  const bridge = window.__READX_DESKTOP_UPDATES__;

  useEffect(() => {
    if (!bridge) return;
    let active = true;
    let receivedStatus = false;
    const unsubscribe = bridge.onStatus((next) => {
      receivedStatus = true;
      if (active) setStatus(next);
    });
    void bridge.getStatus().then((next) => {
      if (active && !receivedStatus) setStatus(next);
    }).catch(() => {
      if (active && !receivedStatus) setStatus({ state: 'error', message: '无法读取更新状态，请重试或重新启动 ReadX。' });
    });
    return () => { active = false; unsubscribe(); };
  }, [bridge]);

  useEffect(() => {
    if (status.state !== 'available') {
      setConfirmingUpdate(false);
      return;
    }
    if (status.state === 'available' && status.version && dismissedVersion.current !== status.version) {
      setConfirmingUpdate(true);
    }
  }, [status.state, status.version]);

  const postpone = () => {
    if (status.version) dismissedVersion.current = status.version;
    setConfirmingUpdate(false);
  };

  const run = async () => {
    if (!bridge) return;
    try {
      if (status.state === 'available' || (status.state === 'error' && status.operation === 'download')) {
        setConfirmingUpdate(false);
        setStatus({ ...status, state: 'downloading', percent: 0 });
        setStatus(await bridge.download());
      } else if (status.state === 'downloaded' || (status.state === 'error' && status.operation === 'install')) {
        setStatus(await bridge.install());
      } else {
        setStatus({ ...status, state: 'checking' });
        setStatus(await bridge.check());
      }
    } catch {
      setStatus({ ...status, state: 'error', operation: 'check', message: '无法完成更新操作，请重试或重新启动 ReadX。' });
    }
  };

  const busy = status.state === 'checking' || status.state === 'downloading';
  const isNewerLocal = status.state === 'current' && Boolean(status.currentVersion && status.version && status.currentVersion !== status.version);
  const label = status.state === 'checking' ? '正在检查更新…'
    : status.state === 'current'
      ? (isNewerLocal ? `更新源 · v${status.version}` : `已是最新 · v${status.version ?? status.currentVersion}`)
      : status.state === 'available' ? `下载更新 · v${status.version}`
        : status.state === 'downloading' ? `正在下载 · ${Math.round(status.percent ?? 0)}%`
          : status.state === 'downloaded' ? `${status.installMode === 'manual-dmg' ? '打开安装包' : '重启并安装'}`
            : status.state === 'error' ? '更新失败 · 重试'
              : status.state === 'unavailable' && status.version ? `最新发布 · v${status.version}`
                : status.state === 'unavailable' ? '检查更新'
                  : status.state === 'unsupported' ? '桌面版更新'
                    : '检查更新';
  const detail = status.installMode === 'manual-dmg' && status.message
    ? status.message
    : isNewerLocal
      ? `当前版本 v${status.currentVersion}，更新源最新版本 v${status.version}`
      : status.state === 'unavailable' && status.currentVersion
        ? `${status.message ? `${status.message} ` : ''}当前版本 v${status.currentVersion}`
        : status.state === 'error' || status.state === 'unsupported' ? status.message : undefined;
  const disabled = !bridge || busy;

  return (
    <>
      <div className={`sidebar-update${busy ? ' is-busy' : ''}`}>
        <button
          type="button"
          className="rx-ctx-item sidebar-update-button"
          onClick={() => void run()}
          disabled={disabled}
          title={detail ?? label}
        >
          <Icon name="sync" size={15} />
          <span>{label}</span>
        </button>
        {status.state === 'downloading' ? (
          <div className="sidebar-update-progress" role="progressbar" aria-valuenow={Math.round(status.percent ?? 0)} aria-valuemin={0} aria-valuemax={100}>
            <span style={{ width: `${Math.round(status.percent ?? 0)}%` }} />
          </div>
        ) : null}
      </div>
      <AppDialog open={confirmingUpdate} onClose={postpone} className="update-confirm-dialog" aria-labelledby="update-confirm-title">
        <header>
          <div>
            <p className="section-eyebrow">READX UPDATE</p>
            <h2 id="update-confirm-title">发现新版本</h2>
          </div>
          {status.version ? <span className="update-version-chip">v{status.version}</span> : null}
        </header>
        <section className="update-release-notes" aria-label="本次更新功能说明">
          <h3>本次更新</h3>
          <ReleaseNotesContent value={status.releaseNotes || '此版本暂未附更新说明。'} />
        </section>
        {status.installMode === 'manual-dmg' ? <p role="note">下载并校验安装包后，退出 ReadX，将 DMG 中的新版 ReadX 拖入 Applications 覆盖，再重新打开。</p> : null}
        <footer>
          <button type="button" className="update-later-button" onClick={postpone}>暂不更新</button>
          <button type="button" className="update-primary-button" onClick={() => void run()}>{status.installMode === 'manual-dmg' ? '下载安装包' : '立即更新'}</button>
        </footer>
      </AppDialog>
    </>
  );
}

function CategoryManager({ meta, onDone }: { meta: ReturnType<typeof useLibraryMeta>; onDone: () => void }) {
  const [name, setName] = useState('');
  const [color, setColor] = useState<string>(CATEGORY_COLORS[0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    if (!name.trim()) return;
    setBusy(true);
    try {
      await meta.upsertCategory(name.trim(), color);
      setName('');
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-2 rounded-lg border border-line bg-surface p-2.5">
      <div className="flex items-center gap-1.5">
        <input
          value={name}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') void create(); }}
          placeholder="书架名称"
          className="rx-field-control h-7 min-w-0 flex-1 text-xs"
        />
        <Button size="sm" variant="primary" onClick={() => void create()} disabled={busy || !name.trim()}>添加</Button>
      </div>
      <div className="mt-2 flex items-center gap-1">
        {CATEGORY_COLORS.map((value) => (
          <button
            key={value}
            type="button"
            onClick={() => setColor(value)}
            aria-label={categoryLabel(value)}
            title={categoryLabel(value)}
            className={`ann-color-choice${color === value ? ' ann-color-current' : ''}`}
          >
            <span className="ann-color-dot" style={{ background: categoryDot(value) }} />
          </button>
        ))}
      </div>
      {meta.categories.length ? (
        <ul className="mt-2 space-y-1">
          {meta.categories.map((item) => (
            <li key={item.name} className="flex items-center gap-1.5 text-xs">
              <span className="ann-color-dot" style={{ background: categoryDot(item.color) }} />
              <span className="min-w-0 flex-1 truncate">{item.name}</span>
              <button type="button" disabled={busy} onClick={() => void meta.deleteCategory(item.name).catch(() => undefined)} className="text-ink-faint hover:text-bad">
                删除
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {error ? <p className="mt-1 text-xs text-bad">{error}</p> : null}
      <button type="button" onClick={onDone} className="mt-2 text-xs text-ink-faint underline">完成</button>
    </div>
  );
}

export interface LibrarySidebarProps {
  collapsed: boolean;
  sidebarWidth: number;
  minWidth: number;
  maxWidth: number;
  defaultWidth: number;
  onResize: (width: number) => void;
  view: ViewId;
  onViewChange: (view: ViewId) => void;
  categoryFilter: string;
  onCategoryFilterChange: (value: string) => void;
  statusFilter: StatusFilter;
  onStatusFilterChange: (value: StatusFilter) => void;
  onClearTagFilter: () => void;
  total: number;
  trashCount: number;
  readingCount: number;
  favoriteCount: number;
  countInShelf: (name: string) => number;
  meta: ReturnType<typeof useLibraryMeta>;
  skin: SkinChoice;
  onOpenImport: () => void;
}

export const LibrarySidebar = memo(function LibrarySidebar({
  collapsed,
  sidebarWidth,
  minWidth,
  maxWidth,
  defaultWidth,
  onResize,
  view,
  onViewChange,
  categoryFilter,
  onCategoryFilterChange,
  statusFilter,
  onStatusFilterChange,
  onClearTagFilter,
  total,
  trashCount,
  readingCount,
  favoriteCount,
  countInShelf,
  meta,
  skin,
  onOpenImport,
}: LibrarySidebarProps) {
  const [managingCategories, setManagingCategories] = useState(false);
  const [cheer, setCheer] = useState(0);

  return (
    <>
      <aside className={`rx-ctx${collapsed ? ' collapsed' : ''}`} style={{ width: collapsed ? 0 : sidebarWidth }} aria-label="书库上下文侧栏">
        <div className="rx-ctx-head">
          <span>个人书库</span>
          <IconButton
            size="sm"
            icon="plus"
            label="管理书架"
            onClick={() => setManagingCategories((v) => !v)}
          />
        </div>

        <div className="rx-ctx-group">
          <button
            type="button"
            className="rx-ctx-item"
            aria-current={view === 'all' && !categoryFilter && statusFilter === '' ? 'true' : undefined}
            onClick={() => { onCategoryFilterChange(''); onClearTagFilter(); onStatusFilterChange(''); onViewChange('all'); }}
          >
            <Icon name="file" size={15} />
            <span>全部文档</span>
            <span className="rx-count">{Math.max(0, total - trashCount)}</span>
          </button>
          <button
            type="button"
            className="rx-ctx-item"
            aria-current={view === 'all' && statusFilter === 'reading' ? 'true' : undefined}
            onClick={() => { onCategoryFilterChange(''); onStatusFilterChange(statusFilter === 'reading' ? '' : 'reading'); onViewChange('all'); }}
          >
            <Icon name="book" size={15} />
            <span>在读</span>
            <span className="rx-count">{readingCount}</span>
          </button>
          <button
            type="button"
            className="rx-ctx-item"
            aria-current={view === 'favorite' ? 'true' : undefined}
            onClick={() => { onCategoryFilterChange(''); onStatusFilterChange(''); onViewChange('favorite'); }}
          >
            <Icon name="star" size={15} />
            <span>收藏</span>
            <span className="rx-count">{favoriteCount}</span>
          </button>
          <button
            type="button"
            className="rx-ctx-item"
            aria-current={view === 'shelves' ? 'true' : undefined}
            onClick={() => { onCategoryFilterChange(''); onClearTagFilter(); onViewChange('shelves'); }}
          >
            <Icon name="folder" size={15} />
            <span>书架总览</span>
            <span className="rx-count">{meta.categories.length}</span>
          </button>
        </div>

        <div className="rx-ctx-group">
          <div className="rx-ctx-label">书架</div>
          {meta.categories.map((item) => (
            <button
              key={item.name}
              type="button"
              className="rx-ctx-item"
              aria-current={categoryFilter === item.name ? 'true' : undefined}
              onClick={() => { onCategoryFilterChange(categoryFilter === item.name ? '' : item.name); onViewChange('all'); }}
            >
              <span className="rx-dot" style={{ background: categoryDot(item.color) }} />
              <span className="min-w-0 flex-1 truncate">{item.name}</span>
              {countInShelf(item.name) > 0 ? <span className="rx-count">{countInShelf(item.name)}</span> : null}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setManagingCategories((value) => !value)}
            className="rx-ctx-item text-ink-faint"
          >
            <Icon name="plus" size={14} />
            <span>{managingCategories ? '收起管理' : '管理书架'}</span>
          </button>
        </div>

        {managingCategories ? <CategoryManager meta={meta} onDone={() => setManagingCategories(false)} /> : null}

        {skin !== 'none' ? (
          <button
            type="button"
            className="rx-ctx-skin"
            onClick={() => setCheer((n) => n + 1)}
            aria-label="角色形象，点击打招呼"
            title="点我打个招呼"
          >
            <SkinMascot skin={skin} size={128} cheer={cheer} />
          </button>
        ) : null}

        <div className="rx-ctx-foot">
          <button type="button" className="rx-ctx-item" onClick={onOpenImport}>
            <Icon name="import" size={15} />
            <span>Zotero / 链接导入</span>
          </button>
          <button
            type="button"
            className="rx-ctx-item"
            aria-current={view === 'trash' ? 'true' : undefined}
            onClick={() => { onCategoryFilterChange(''); onViewChange('trash'); }}
          >
            <Icon name="trash" size={15} />
            <span>回收站</span>
            <span className="rx-count">{trashCount}</span>
          </button>
          <UpdateControl />
          {meta.error ? <p className="px-2 py-1 text-xs text-bad">{meta.error}</p> : null}
        </div>
      </aside>

      {!collapsed ? (
        <ResizeHandle
          label="书架侧栏宽度"
          value={sidebarWidth}
          onStart={() => {
            const start = sidebarWidth;
            return (delta) => onResize(Math.min(maxWidth, Math.max(minWidth, start + delta)));
          }}
          onStep={(delta) => onResize(Math.min(maxWidth, Math.max(minWidth, sidebarWidth + delta)))}
          onReset={() => onResize(defaultWidth)}
        />
      ) : null}
    </>
  );
});
