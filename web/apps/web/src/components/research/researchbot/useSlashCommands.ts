import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import type { DSInstalledSkill, DSMcpServer, DSMcpToolSpec } from '@cbct/shared';
import { api } from '../../../api/client';

export interface SlashCommandItem {
  id: string;
  kind: 'mcp' | 'mcp-tool' | 'skill';
  command: string;      // e.g. "/mcp genoffice", "/mcp genoffice:create_pptx", "/skill paper-summary"
  label: string;        // e.g. "genoffice", "genoffice:create_pptx", "paper-summary"
  description?: string;
  badge?: string;       // e.g. "MCP · 36" | "TOOL" | "SKILL"
  keywords?: string;
}

export type SlashTab = 'all' | 'mcp' | 'skill';

export interface SlashTriggerState {
  start: number;
  query: string;
}

export interface UseSlashCommandsOptions {
  botMcpServerIds?: string[];
  botSkillIds?: string[];
  enabled?: boolean;
}

export const SLASH_COMMANDS_REFRESH_EVENT = 'readx:slash-commands-refresh';

const CACHE_TTL_MS = 30_000;
const MAX_VISIBLE_ITEMS = 30;

interface SlashCacheState {
  servers: DSMcpServer[];
  skills: DSInstalledSkill[];
  fetchedAt: number;
  loaded: boolean;
  inFlight: Promise<void> | null;
}

const cache: SlashCacheState = {
  servers: [],
  skills: [],
  fetchedAt: 0,
  loaded: false,
  inFlight: null,
};

const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* ignore subscriber error */
    }
  }
}

async function fetchSlashCatalog(force = false): Promise<void> {
  const now = Date.now();
  if (!force && cache.loaded && now - cache.fetchedAt < CACHE_TTL_MS) {
    return;
  }
  if (cache.inFlight) {
    return cache.inFlight;
  }

  const task = (async () => {
    const [mcpRes, skillRes] = await Promise.allSettled([
      api.researchbotMcpServers(),
      api.researchbotSkills(),
    ]);
    let changed = false;
    if (mcpRes.status === 'fulfilled' && Array.isArray(mcpRes.value?.servers)) {
      cache.servers = mcpRes.value.servers;
      changed = true;
    }
    if (skillRes.status === 'fulfilled' && Array.isArray(skillRes.value?.skills)) {
      cache.skills = skillRes.value.skills;
      changed = true;
    }
    cache.fetchedAt = Date.now();
    if (changed || !cache.loaded) {
      cache.loaded = true;
      notifyListeners();
    }
  })().finally(() => {
    cache.inFlight = null;
  });

  cache.inFlight = task;
  return task;
}

export function invalidateSlashCommandsCache(): void {
  cache.fetchedAt = 0;
  void fetchSlashCatalog(true);
}

function normalizeIdList(ids?: string[]): { mode: 'all' | 'none' | 'subset'; set: Set<string> } {
  if (!ids || ids.length === 0) {
    return { mode: 'all', set: new Set() };
  }
  const normalized = ids
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (normalized.length === 0) {
    return { mode: 'all', set: new Set() };
  }
  if (normalized.includes('__none__')) {
    return { mode: 'none', set: new Set() };
  }
  return { mode: 'subset', set: new Set(normalized) };
}

function getServerTools(srv: DSMcpServer): DSMcpToolSpec[] {
  const withLegacy = srv as DSMcpServer & { cachedTools?: DSMcpToolSpec[] };
  if (Array.isArray(srv.tools) && srv.tools.length > 0) return srv.tools;
  if (Array.isArray(withLegacy.cachedTools) && withLegacy.cachedTools.length > 0) {
    return withLegacy.cachedTools;
  }
  return Array.isArray(srv.tools) ? srv.tools : [];
}

function buildSlashCommandItems(
  servers: DSMcpServer[],
  skills: DSInstalledSkill[],
  botMcpServerIds?: string[],
  botSkillIds?: string[],
): SlashCommandItem[] {
  const items: SlashCommandItem[] = [];

  const mcpFilter = normalizeIdList(botMcpServerIds);
  if (mcpFilter.mode !== 'none') {
    for (const srv of servers) {
      if (!srv || !srv.enabled) continue;
      const srvName = (srv.name || '').trim();
      if (!srvName) continue;
      const srvIdLower = (srv.id || '').trim().toLowerCase();
      const srvNameLower = srvName.toLowerCase();
      if (
        mcpFilter.mode === 'subset' &&
        !mcpFilter.set.has(srvIdLower) &&
        !mcpFilter.set.has(srvNameLower)
      ) {
        continue;
      }

      const tools = getServerTools(srv);
      const toolCount = tools.length || srv.toolCount || 0;
      const srvDesc =
        srv.transport === 'http'
          ? (srv.url || '').trim()
          : (srv.command || '').trim();

      items.push({
        id: `mcp:${srv.id || srvName}`,
        kind: 'mcp',
        command: `/mcp ${srvName}`,
        label: srvName,
        badge: toolCount > 0 ? `MCP · ${toolCount}` : 'MCP',
        description: srvDesc || undefined,
        keywords: [srv.id, srvName, srv.transport, srv.url, srv.command, 'mcp']
          .filter(Boolean)
          .join(' '),
      });

      for (const tool of tools) {
        const toolName = (tool?.name || '').trim();
        if (!toolName) continue;
        const toolLabel = `${srvName}:${toolName}`;
        items.push({
          id: `mcp-tool:${srv.id || srvName}:${toolName}`,
          kind: 'mcp-tool',
          command: `/mcp ${toolLabel}`,
          label: toolLabel,
          badge: 'TOOL',
          description: (tool.description || '').trim() || undefined,
          keywords: [srvName, srv.id, toolName, tool.description, 'mcp', 'tool']
            .filter(Boolean)
            .join(' '),
        });
      }
    }
  }

  const skillFilter = normalizeIdList(botSkillIds);
  if (skillFilter.mode !== 'none') {
    for (const sk of skills) {
      if (!sk || !sk.enabled) continue;
      const skIdLower = (sk.id || '').trim().toLowerCase();
      const skNameLower = (sk.name || '').trim().toLowerCase();
      if (
        skillFilter.mode === 'subset' &&
        !sk.pinned &&
        !skillFilter.set.has(skIdLower) &&
        !skillFilter.set.has(skNameLower)
      ) {
        continue;
      }

      const withSlug = sk as DSInstalledSkill & { slug?: string };
      const rawRef = (withSlug.slug || sk.name || sk.id || '').trim();
      if (!rawRef) continue;
      const skillRef =
        /\s/.test(rawRef) && sk.id && !/\s/.test(sk.id) ? sk.id.trim() : rawRef;
      const label = (sk.name || sk.id || skillRef).trim();

      items.push({
        id: `skill:${sk.id || skillRef}`,
        kind: 'skill',
        command: `/skill ${skillRef}`,
        label,
        badge: 'SKILL',
        description: (sk.description || '').trim() || undefined,
        keywords: [sk.id, sk.name, withSlug.slug, sk.pack, sk.description, 'skill']
          .filter(Boolean)
          .join(' '),
      });
    }
  }

  return items;
}

export function useSlashCommands(opts?: UseSlashCommandsOptions): SlashCommandItem[] {
  const enabled = opts?.enabled ?? true;
  const [version, setVersion] = useState(0);

  const mcpIdsKey = useMemo(
    () => (opts?.botMcpServerIds ? opts.botMcpServerIds.join('\u0000') : ''),
    [opts?.botMcpServerIds],
  );
  const skillIdsKey = useMemo(
    () => (opts?.botSkillIds ? opts.botSkillIds.join('\u0000') : ''),
    [opts?.botSkillIds],
  );

  useEffect(() => {
    if (!enabled) return;

    const bump = () => setVersion((v) => v + 1);
    listeners.add(bump);

    void fetchSlashCatalog(false);

    const onFocus = () => {
      if (Date.now() - cache.fetchedAt >= CACHE_TTL_MS) {
        void fetchSlashCatalog(false);
      }
    };
    const onRefresh = () => {
      void fetchSlashCatalog(true);
    };

    window.addEventListener('focus', onFocus);
    window.addEventListener(SLASH_COMMANDS_REFRESH_EVENT, onRefresh);
    return () => {
      listeners.delete(bump);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener(SLASH_COMMANDS_REFRESH_EVENT, onRefresh);
    };
  }, [enabled]);

  return useMemo(() => {
    void version;
    if (!enabled) return [];
    const mcpIds = mcpIdsKey ? mcpIdsKey.split('\u0000') : undefined;
    const skillIds = skillIdsKey ? skillIdsKey.split('\u0000') : undefined;
    return buildSlashCommandItems(cache.servers, cache.skills, mcpIds, skillIds);
  }, [enabled, mcpIdsKey, skillIdsKey, version]);
}

/**
 * Detect whether the cursor is currently inside an in-progress `/` slash command.
 * Closes automatically once a full `/mcp <ref> ` or `/skill <ref> ` is followed by prompt text.
 */
export function detectSlashTrigger(text: string, caret: number): SlashTriggerState | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);
  const match = /(?:^|\s)(\/[^\n]*)$/.exec(before);
  if (!match) return null;

  const raw = match[1] ?? '';
  const start = before.length - raw.length;
  const query = raw.slice(1);

  // Ignore standalone "/" followed immediately by space (e.g., "a / b")
  if (/^\s/.test(query)) return null;

  // Empty "/" or single token without whitespace ("/gen", "/mcp", "/skill", "/pptx")
  if (!/\s/.test(query)) {
    return { start, query };
  }

  // Two-token command in progress: "/mcp <srv[:tool]>" or "/skill <ref>" with no trailing space after arg
  if (/^(?:mcp|skill)\s+\S*$/i.test(query)) {
    return { start, query };
  }

  return null;
}

function isSubsequenceMatch(needle: string, haystack: string): boolean {
  if (!needle || needle.length > haystack.length) return false;
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (haystack[hi] === needle[ni]) ni += 1;
  }
  return ni === needle.length;
}

function scoreSlashItem(item: SlashCommandItem, term: string, preferTools: boolean): number {
  const cmdNoSlash = item.command.slice(1).toLowerCase();
  const label = item.label.toLowerCase();
  const colonIdx = item.kind === 'mcp-tool' ? label.indexOf(':') : -1;
  const toolPart = colonIdx >= 0 ? label.slice(colonIdx + 1) : '';
  const desc = (item.description ?? '').toLowerCase();
  const kw = (item.keywords ?? '').toLowerCase();

  let score = 0;
  if (label === term || cmdNoSlash === term || (toolPart && toolPart === term)) {
    score = 1000;
  } else if (label.startsWith(term) || cmdNoSlash.startsWith(term)) {
    score = 800;
  } else if (toolPart && toolPart.startsWith(term)) {
    score = 750;
  } else if (label.includes(term) || cmdNoSlash.includes(term)) {
    score = 500;
  } else if (desc.includes(term)) {
    score = 300;
  } else if (kw.includes(term)) {
    score = 200;
  } else if (term.length >= 2 && isSubsequenceMatch(term, label)) {
    score = 120;
  } else {
    return 0;
  }

  if (preferTools) {
    if (item.kind === 'mcp-tool') score += 20;
  } else if (item.kind !== 'mcp-tool') {
    score += 10;
  }

  return score;
}

/**
 * Filter and rank slash commands for the active query & tab.
 */
export function filterSlashCommands(
  items: SlashCommandItem[],
  rawQuery: string,
  tab: SlashTab,
): SlashCommandItem[] {
  if (items.length === 0) return [];

  const tabScoped = items.filter((item) => {
    if (tab === 'mcp') return item.kind === 'mcp' || item.kind === 'mcp-tool';
    if (tab === 'skill') return item.kind === 'skill';
    return true;
  });

  const trimmed = rawQuery.trim();
  const lower = trimmed.toLowerCase();

  // Empty query right after typing "/"
  if (!lower) {
    if (tab === 'all') {
      // Top view: show MCP servers + Skills only (don't flood with sub-tools)
      return tabScoped
        .filter((item) => item.kind !== 'mcp-tool')
        .slice(0, MAX_VISIBLE_ITEMS);
    }
    if (tab === 'mcp') {
      // MCP tab: servers first, then sub-tools
      const servers = tabScoped.filter((item) => item.kind === 'mcp');
      const tools = tabScoped.filter((item) => item.kind === 'mcp-tool');
      return [...servers, ...tools].slice(0, MAX_VISIBLE_ITEMS);
    }
    return tabScoped.slice(0, MAX_VISIBLE_ITEMS);
  }

  // Namespace-qualified query: "/mcp ...", "/skill ..."
  const mcpMatch = /^mcp(?:\s+(.*))?$/i.exec(rawQuery.trimStart());
  const skillMatch = /^skill(?:\s+(.*))?$/i.exec(rawQuery.trimStart());

  let scope = tabScoped;
  let term = lower;
  let namespaceOnly = false;

  if (mcpMatch && (rawQuery.includes(' ') || lower === 'mcp')) {
    const mcpOnly = tabScoped.filter((i) => i.kind === 'mcp' || i.kind === 'mcp-tool');
    if (mcpOnly.length > 0 || rawQuery.includes(' ')) {
      scope = mcpOnly;
      term = (mcpMatch[1] ?? '').trim().toLowerCase();
      namespaceOnly = term === '';
    }
  } else if (skillMatch && (rawQuery.includes(' ') || lower === 'skill')) {
    const skillOnly = tabScoped.filter((i) => i.kind === 'skill');
    if (skillOnly.length > 0 || rawQuery.includes(' ')) {
      scope = skillOnly;
      term = (skillMatch[1] ?? '').trim().toLowerCase();
      namespaceOnly = term === '';
    }
  }

  if (namespaceOnly) {
    const primary = scope.filter((item) => item.kind !== 'mcp-tool');
    const secondary = scope.filter((item) => item.kind === 'mcp-tool');
    return [...primary, ...secondary].slice(0, MAX_VISIBLE_ITEMS);
  }

  const preferTools = term.includes(':');
  const scored: Array<{ item: SlashCommandItem; score: number; index: number }> = [];

  for (let i = 0; i < scope.length; i++) {
    const item = scope[i]!;
    const score = scoreSlashItem(item, term, preferTools);
    if (score > 0) {
      scored.push({ item, score, index: i });
    }
  }

  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index));
  return scored.slice(0, MAX_VISIBLE_ITEMS).map((entry) => entry.item);
}

export interface UseSlashMenuControllerOptions {
  commands: SlashCommandItem[];
  value: string;
  setValue: (next: string) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onInserted?: (nextValue: string) => void;
}

export function useSlashMenuController({
  commands,
  value,
  setValue,
  textareaRef,
  onInserted,
}: UseSlashMenuControllerOptions) {
  const [slashState, setSlashState] = useState<SlashTriggerState | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [tab, setTab] = useState<SlashTab>('all');
  const composingRef = useRef(false);
  const valueRef = useRef(value);
  valueRef.current = value;

  const candidates = useMemo(
    () => (slashState ? filterSlashCommands(commands, slashState.query, tab) : []),
    [slashState, commands, tab],
  );

  const open = Boolean(
    slashState &&
      commands.length > 0 &&
      (candidates.length > 0 || (slashState.query === '' && tab !== 'all')),
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [slashState?.query, tab]);

  useEffect(() => {
    if (!slashState) setTab('all');
  }, [slashState]);

  const close = useCallback(() => {
    setSlashState(null);
  }, []);

  const updateFromInput = useCallback(
    (nextText: string, caret?: number) => {
      if (commands.length === 0) {
        setSlashState(null);
        return;
      }
      const pos = caret ?? textareaRef.current?.selectionStart ?? nextText.length;
      setSlashState(detectSlashTrigger(nextText, pos));
    },
    [commands.length, textareaRef],
  );

  const selectItem = useCallback(
    (item: SlashCommandItem) => {
      if (!slashState) return;
      const el = textareaRef.current;
      const current = valueRef.current;
      const caret = el?.selectionStart ?? current.length;
      const before = current.slice(0, slashState.start);
      const after = current.slice(caret);
      const inserted = `${item.command} `;
      const next = `${before}${inserted}${after}`;
      setValue(next);
      setSlashState(null);
      const nextCaret = before.length + inserted.length;
      requestAnimationFrame(() => {
        const node = textareaRef.current;
        if (!node) return;
        node.focus();
        node.setSelectionRange(nextCaret, nextCaret);
        onInserted?.(next);
      });
    },
    [slashState, setValue, textareaRef, onInserted],
  );

  const handleKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (composingRef.current || e.nativeEvent.isComposing) return false;
      if (!open) return false;

      if (candidates.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setActiveIndex((i) => (i + 1) % candidates.length);
          return true;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          setActiveIndex((i) => (i - 1 + candidates.length) % candidates.length);
          return true;
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault();
          const target = candidates[activeIndex] ?? candidates[0];
          if (target) selectItem(target);
          return true;
        }
      }

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setSlashState(null);
        return true;
      }

      return false;
    },
    [open, candidates, activeIndex, selectItem],
  );

  const handleCompositionStart = useCallback(() => {
    composingRef.current = true;
  }, []);

  const handleCompositionEnd = useCallback(
    (el: HTMLTextAreaElement) => {
      composingRef.current = false;
      updateFromInput(el.value, el.selectionStart ?? el.value.length);
    },
    [updateFromInput],
  );

  return {
    slashState,
    open,
    candidates,
    activeIndex,
    setActiveIndex,
    tab,
    setTab,
    close,
    updateFromInput,
    selectItem,
    handleKeyDown,
    handleCompositionStart,
    handleCompositionEnd,
  };
}
