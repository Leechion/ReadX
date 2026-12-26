import { createElement, memo, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { DesktopUpdateStatus } from '@cbct/shared';
import type { useLibraryMeta } from '../../hooks/useLibraryMeta';
import type { SkinChoice } from '../../hooks/useTheme';
import { CATEGORY_COLORS, categoryDot, categoryLabel } from '../../categories';
import { OPEN_UPDATE_ANNOUNCEMENT_EVENT } from '../GlobalUpdateAnnouncement';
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

const RELEASE_NOTE_HTML_TAG_RE =
  /<\/?(?:p|div|h[1-6]|ul|ol|li|br|hr|strong|b|em|i|del|s|code|pre|blockquote|a)\b[^>]*>/i;

function safeExternalHref(rawHref: string): string | null {
  try {
    const href = new URL(rawHref.trim(), window.location.href);
    return ['http:', 'https:', 'mailto:'].includes(href.protocol) ? href.href : null;
  } catch {
    return null;
  }
}

function renderReleaseNoteInline(text: string, keyPrefix: string): ReactNode[] {
  const tokenRe =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\[([^\]\n]+)\]\(([^)\s]+)\)|\*[^*\s](?:[^*\n]*[^*\s])?\*)/g;
  const parts: ReactNode[] = [];
  let last = 0;
  let idx = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > last) {
      parts.push(text.slice(last, match.index));
    }
    const tok = match[0];
    const key = `${keyPrefix}-i${idx++}`;
    if (tok.startsWith('`') && tok.endsWith('`')) {
      parts.push(createElement('code', { key }, tok.slice(1, -1)));
    } else if ((tok.startsWith('**') && tok.endsWith('**')) || (tok.startsWith('__') && tok.endsWith('__'))) {
      parts.push(createElement('strong', { key }, renderReleaseNoteInline(tok.slice(2, -2), key)));
    } else if (tok.startsWith('~~') && tok.endsWith('~~')) {
      parts.push(createElement('del', { key }, renderReleaseNoteInline(tok.slice(2, -2), key)));
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const safeHref = safeExternalHref(match[3]);
      if (safeHref) {
        parts.push(
          createElement(
            'a',
            { key, href: safeHref, target: '_blank', rel: 'noopener noreferrer' },
            renderReleaseNoteInline(match[2], key),
          ),
        );
      } else {
        parts.push(tok);
      }
    } else if (tok.startsWith('*') && tok.endsWith('*') && tok.length > 2) {
      parts.push(createElement('em', { key }, renderReleaseNoteInline(tok.slice(1, -1), key)));
    } else {
      parts.push(tok);
    }
    last = match.index + tok.length;
  }
  if (last < text.length) {
    parts.push(text.slice(last));
  }
  return parts;
}

function isReleaseNoteBlockStart(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  return (
    /^```/.test(trimmed) ||
    /^#{1,4}\s+/.test(trimmed) ||
    /^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed) ||
    /^>\s?/.test(trimmed) ||
    /^[-*+•]\s+/.test(trimmed) ||
    /^\d+[.)]\s+/.test(trimmed)
  );
}

function renderReleaseNoteMarkdown(markdown: string): ReactNode[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const nodes: ReactNode[] = [];
  let i = 0;
  let blockIdx = 0;

  while (i < lines.length) {
    const rawLine = lines[i] ?? '';
    const trimmed = rawLine.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    const key = `md-b${blockIdx++}`;

    // Fenced code block
    if (/^```/.test(trimmed)) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```/.test((lines[i] ?? '').trim())) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) i += 1;
      nodes.push(createElement('pre', { key }, createElement('code', null, codeLines.join('\n'))));
      continue;
    }

    // Heading (# .. ####)
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+?)(?:\s+#+)?$/);
    if (headingMatch) {
      const level = headingMatch[1]?.length ?? 2;
      const tag = level === 1 ? 'h1' : level === 2 ? 'h2' : level === 3 ? 'h3' : 'h4';
      nodes.push(createElement(tag, { key }, renderReleaseNoteInline(headingMatch[2] ?? '', key)));
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      nodes.push(createElement('hr', { key }));
      i += 1;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test((lines[i] ?? '').trim())) {
        quoteLines.push((lines[i] ?? '').trim().replace(/^>\s?/, ''));
        i += 1;
      }
      nodes.push(createElement('blockquote', { key }, renderReleaseNoteMarkdown(quoteLines.join('\n'))));
      continue;
    }

    // Unordered list
    if (/^\s*[-*+•]\s+/.test(rawLine)) {
      const items: string[] = [];
      while (i < lines.length) {
        const cur = lines[i] ?? '';
        const itemMatch = cur.match(/^\s*[-*+•]\s+(.+)$/);
        if (itemMatch) {
          items.push(itemMatch[1] ?? '');
          i += 1;
          continue;
        }
        if (/^\s{2,}\S/.test(cur) && items.length > 0 && !/^\s*\d+[.)]\s+/.test(cur)) {
          items[items.length - 1] = `${items[items.length - 1]} ${cur.trim()}`;
          i += 1;
          continue;
        }
        break;
      }
      nodes.push(
        createElement(
          'ul',
          { key },
          items.map((item, liIdx) =>
            createElement('li', { key: `${key}-li${liIdx}` }, renderReleaseNoteInline(item, `${key}-li${liIdx}`)),
          ),
        ),
      );
      continue;
    }

    // Ordered list
    if (/^\s*\d+[.)]\s+/.test(rawLine)) {
      const items: string[] = [];
      while (i < lines.length) {
        const cur = lines[i] ?? '';
        const itemMatch = cur.match(/^\s*\d+[.)]\s+(.+)$/);
        if (itemMatch) {
          items.push(itemMatch[1] ?? '');
          i += 1;
          continue;
        }
        if (/^\s{2,}\S/.test(cur) && items.length > 0 && !/^\s*[-*+•]\s+/.test(cur)) {
          items[items.length - 1] = `${items[items.length - 1]} ${cur.trim()}`;
          i += 1;
          continue;
        }
        break;
      }
      nodes.push(
        createElement(
          'ol',
          { key },
          items.map((item, liIdx) =>
            createElement('li', { key: `${key}-li${liIdx}` }, renderReleaseNoteInline(item, `${key}-li${liIdx}`)),
          ),
        ),
      );
      continue;
    }

    // Paragraph (preserve explicit single line breaks)
    const paraLines: string[] = [];
    while (i < lines.length && !isReleaseNoteBlockStart(lines[i] ?? '')) {
      paraLines.push((lines[i] ?? '').trim());
      i += 1;
    }
    const paraChildren: ReactNode[] = [];
    paraLines.forEach((pLine, pIdx) => {
      if (pIdx > 0) paraChildren.push(createElement('br', { key: `${key}-br${pIdx}` }));
      paraChildren.push(...renderReleaseNoteInline(pLine, `${key}-p${pIdx}`));
    });
    nodes.push(createElement('p', { key }, paraChildren));
  }

  return nodes;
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
  // Ignore backtick-wrapped inline/fenced code when detecting genuine HTML release notes
  const withoutCode = source.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]+`/g, '');
  const isHtml = RELEASE_NOTE_HTML_TAG_RE.test(withoutCode);
  if (isHtml) {
    const template = document.createElement('template');
    template.innerHTML = source;
    return (
      <div className="update-release-notes-content is-html">
        {Array.from(template.content.childNodes).map((node, index) => releaseNoteNode(node, `release-note-${index}`))}
      </div>
    );
  }
  return (
    <div className="update-release-notes-content is-markdown">
      {renderReleaseNoteMarkdown(source)}
    </div>
  );
}

export function UpdateControl() {
  const [status, setStatus] = useState<DesktopUpdateStatus>(() => (
    window.__READX_DESKTOP_UPDATES__
      ? { state: 'idle' }
      : { state: 'unsupported', message: '应用内更新仅在桌面安装版中提供。' }
  ));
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

  const run = async () => {
    if (!bridge) return;
    try {
      if (status.state === 'available') {
        window.dispatchEvent(new Event(OPEN_UPDATE_ANNOUNCEMENT_EVENT));
      } else if (status.state === 'error' && status.operation === 'download') {
        setStatus({ ...status, state: 'downloading', percent: 0 });
        setStatus(await bridge.download());
      } else if (status.state === 'downloaded' || (status.state === 'error' && status.operation === 'install')) {
        setStatus(await bridge.install());
      } else {
        setStatus({ ...status, state: 'checking' });
        const next = await bridge.check();
        setStatus(next);
        if (next.state === 'available') {
          window.dispatchEvent(new Event(OPEN_UPDATE_ANNOUNCEMENT_EVENT));
        }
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
      : status.state === 'available' ? `发现新版本 · v${status.version}`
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
