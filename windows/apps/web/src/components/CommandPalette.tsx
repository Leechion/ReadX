import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import { AppDialog } from './AppDialog';
import { RAIL_ITEMS, type ScreenId } from './ActivityRail';
import { Icon } from './ui/Icon';
import type { SkinChoice, ThemeChoice } from '../hooks/useTheme';

interface PaletteAction {
  id: string;
  group: string;
  label: string;
  meta?: string;
  onSelect: () => void;
}

const GROUP_ORDER = ['工作区', '论文', '操作', '主题'] as const;

export function CommandPalette({
  open,
  onClose,
  documents,
  onOpenDocument,
  onScreen,
  onImport,
  onSettings,
  onOpenOnboarding,
  onThemeChange,
  onSkinChange,
}: {
  open: boolean;
  onClose: () => void;
  documents: DocumentSummary[];
  onOpenDocument: (id: string) => void;
  onScreen: (screen: ScreenId) => void;
  onImport: () => void;
  onSettings: () => void;
  onOpenOnboarding?: () => void;
  onThemeChange: (next: ThemeChoice) => void;
  onSkinChange: (next: SkinChoice) => void;
}) {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();

  useEffect(() => {
    if (open) {
      setQuery('');
      setCursor(0);
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);

  const actions = useMemo<PaletteAction[]>(() => {
    const q = query.trim().toLowerCase();
    const list: PaletteAction[] = [];

    for (const item of RAIL_ITEMS) {
      list.push({
        id: `nav-${item.id}`,
        group: '工作区',
        label: `切换到 ${item.label}`,
        meta: item.shortcut,
        onSelect: () => { onScreen(item.id); onClose(); },
      });
    }

    const matchedDocs = q
      ? documents.filter((doc) => `${doc.title} ${doc.translatedTitle ?? ''} ${(doc.authors ?? []).join(' ')}`.toLowerCase().includes(q)).slice(0, 12)
      : documents.slice(0, 6);

    for (const doc of matchedDocs) {
      list.push({
        id: `doc-${doc.id}`,
        group: '论文',
        label: doc.title || doc.key,
        meta: [(doc.authors ?? [])[0], doc.year ? String(doc.year) : ''].filter(Boolean).join(' · ') || '打开阅读',
        onSelect: () => { onOpenDocument(doc.id); onClose(); },
      });
    }

    list.push(
      { id: 'cmd-import', group: '操作', label: '导入 PDF / EPUB 论文', onSelect: () => { onImport(); onClose(); } },
      { id: 'cmd-settings', group: '操作', label: '打开设置（AI / 同步 / 外观）', onSelect: () => { onSettings(); onClose(); } },
      ...(onOpenOnboarding ? [{ id: 'cmd-onboarding', group: '操作', label: '打开新手配置引导', onSelect: () => { onOpenOnboarding(); onClose(); } }] : []),
      { id: 'theme-light', group: '主题', label: '切换主题：浅色', onSelect: () => { onThemeChange('light'); onClose(); } },
      { id: 'theme-dark', group: '主题', label: '切换主题：深色', onSelect: () => { onThemeChange('dark'); onClose(); } },
      { id: 'theme-paper', group: '主题', label: '切换主题：纸张', onSelect: () => { onThemeChange('paper'); onClose(); } },
      { id: 'theme-system', group: '主题', label: '切换主题：跟随系统', onSelect: () => { onThemeChange('system'); onClose(); } },
      { id: 'skin-none', group: '主题', label: '角色主题：默认', onSelect: () => { onSkinChange('none'); onClose(); } },
      { id: 'skin-naiwa', group: '主题', label: '角色主题：像素奶娃', onSelect: () => { onSkinChange('naiwa'); onClose(); } },
      { id: 'skin-ggbond', group: '主题', label: '角色主题：猪猪侠', onSelect: () => { onSkinChange('ggbond'); onClose(); } },
    );

    if (!q) return list;
    return list.filter((item) => `${item.group} ${item.label} ${item.meta ?? ''}`.toLowerCase().includes(q));
  }, [documents, onClose, onImport, onOpenDocument, onOpenOnboarding, onScreen, onSettings, onSkinChange, onThemeChange, query]);

  const groupedSections = useMemo(() => {
    const byGroup = new Map<string, Array<{ item: PaletteAction; idx: number }>>();
    actions.forEach((item, idx) => {
      const bucket = byGroup.get(item.group) ?? [];
      bucket.push({ item, idx });
      byGroup.set(item.group, bucket);
    });
    const ordered: Array<{ group: string; entries: Array<{ item: PaletteAction; idx: number }> }> = [];
    for (const g of GROUP_ORDER) {
      const entries = byGroup.get(g);
      if (entries?.length) {
        ordered.push({ group: g, entries });
        byGroup.delete(g);
      }
    }
    for (const [group, entries] of byGroup.entries()) {
      if (entries.length) ordered.push({ group, entries });
    }
    return ordered;
  }, [actions]);

  useEffect(() => {
    setCursor(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>(`[data-idx="${cursor}"]`);
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [cursor, open]);

  if (!open) return null;

  const activeAction = actions[cursor];
  const activeOptionId = activeAction ? `${listboxId}-${activeAction.id}` : undefined;

  return (
    <AppDialog open onClose={onClose} closeOnBackdrop className="rx-dialog-md p-0 overflow-hidden" aria-label="命令面板">
      <div className="flex flex-col max-h-[70vh]">
        <div className="flex items-center gap-2.5 px-4 py-3 border-b border-line bg-surface">
          <Icon name="search" size={16} className="text-ink-faint" />
          <input
            ref={inputRef}
            role="combobox"
            aria-expanded="true"
            aria-controls={listboxId}
            aria-autocomplete="list"
            aria-activedescendant={activeOptionId}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                if (actions.length > 0) setCursor((i) => (i + 1) % actions.length);
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                if (actions.length > 0) setCursor((i) => (i - 1 + actions.length) % actions.length);
              } else if (e.key === 'Enter' && actions[cursor]) {
                e.preventDefault();
                actions[cursor].onSelect();
              }
            }}
            placeholder="搜索论文标题、切换工作区或执行命令…"
            className="flex-1 min-w-0 bg-transparent border-0 outline-0 text-sm text-ink placeholder:text-ink-faint"
          />
          <span className="rx-kbd">Esc</span>
        </div>
        <div ref={listRef} id={listboxId} role="listbox" aria-label="命令列表" className="overflow-y-auto p-2 flex-1">
          {actions.length === 0 ? (
            <p className="p-6 text-center text-xs text-ink-faint">没有匹配的论文或命令</p>
          ) : (
            groupedSections.map((section, sectionIdx) => (
              <div key={section.group} role="group" aria-label={section.group} className={sectionIdx > 0 ? 'mt-2' : undefined}>
                <div className="px-3 py-1 text-[11px] font-semibold tracking-wider text-ink-faint select-none">
                  {section.group}
                </div>
                {section.entries.map(({ item, idx }) => {
                  const isActive = idx === cursor;
                  return (
                    <button
                      key={item.id}
                      id={`${listboxId}-${item.id}`}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      data-idx={idx}
                      onClick={item.onSelect}
                      onMouseEnter={() => setCursor(idx)}
                      className={`flex items-center justify-between gap-3 w-full px-3 py-2 rounded-md text-left text-sm transition-colors ${
                        isActive ? 'bg-accent-soft text-accent' : 'text-ink hover:bg-surface-hover'
                      }`}
                    >
                      <span className="truncate font-medium min-w-0">{item.label}</span>
                      {item.meta ? <span className="text-xs text-ink-faint shrink-0 num">{item.meta}</span> : null}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>
      </div>
    </AppDialog>
  );
}
