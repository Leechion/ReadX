import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  buildSessionKey,
  type ResearchBot,
  type ResearchBotActivity,
  type DSChatKind,
  type DSGroup,
  type DSMessage,
  type DSMessageAttachment,
  type DSRosterSnapshot,
  type DSTeamPrefs,
  type DSUsageSummary,
} from '@cbct/shared';
import { api, request } from '../../../api/client';

export interface DocxRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  color?: string;
  ins?: boolean;
  del?: boolean;
}

export interface DocxBlock {
  id: string;
  kind: 'heading' | 'paragraph' | 'table' | 'image';
  level?: number;
  align?: string;
  listKind?: string;
  text: string;
  runs?: DocxRun[];
  rows?: string[][];
  imageDataUrl?: string;
}

export interface DocxPreview {
  blocks: DocxBlock[];
  blockCount: number;
  truncated?: boolean;
}

export interface PptxRun {
  text: string;
  fontSizePt?: number;
  bold?: boolean;
  italic?: boolean;
  color?: string;
}

export interface PptxParagraph {
  align?: string;
  bullet?: boolean;
  runs: PptxRun[];
}

export interface PptxElement {
  id: string;
  kind: 'text' | 'shape' | 'table' | 'image';
  xPct: number;
  yPct: number;
  wPct: number;
  hPct: number;
  fillColor?: string;
  borderColor?: string;
  paragraphs?: PptxParagraph[];
  tableRows?: string[][];
  imageDataUrl?: string;
}

export interface PptxSlide {
  index: number;
  bgColor?: string;
  elements: PptxElement[];
  plainText: string;
}

export interface PptxPreview {
  widthIn: number;
  heightIn: number;
  slideCount: number;
  slides: PptxSlide[];
  truncated?: boolean;
}

export interface XlsxSheetPreview {
  name: string;
  headers: string[];
  rows: string[][];
  truncated?: boolean;
  totalRows?: number;
  totalCols?: number;
}

export interface XlsxPreview {
  sheetCount: number;
  sheets: XlsxSheetPreview[];
}

export interface OfficePreviewPayload {
  kind: 'docx' | 'pptx' | 'xlsx';
  filePath: string;
  fileName: string;
  fileSizeBytes?: number;
  modifiedMs?: number;
  docx?: DocxPreview;
  pptx?: PptxPreview;
  xlsx?: XlsxPreview;
}

export interface OfficePreviewSseEvent {
  phase: 'editing' | 'updated' | 'error';
  ok?: boolean;
  filePath: string;
  fileName: string;
  ext: 'docx' | 'pptx' | 'xlsx';
  toolName: string;
  serverName?: string;
  botId?: string;
  opSummary?: string;
  revision?: number;
  error?: string;
  timestamp: string;
  preview?: OfficePreviewPayload | null;
}

export interface OfficeLiveHistoryStep {
  revision: number;
  toolName: string;
  opSummary?: string;
  phase: 'editing' | 'updated' | 'error';
  timestamp: string;
}

export interface OfficeLiveSession {
  filePath: string;
  fileName: string;
  ext: 'docx' | 'pptx' | 'xlsx';
  phase: 'editing' | 'updated' | 'error';
  toolName: string;
  serverName?: string;
  botId?: string;
  opSummary?: string;
  revision: number;
  error?: string;
  updatedAt: string;
  preview: OfficePreviewPayload | null;
  prevPreview: OfficePreviewPayload | null;
  history: OfficeLiveHistoryStep[];
}

function officePreviewEquals(
  a: OfficePreviewPayload | null | undefined,
  b: OfficePreviewPayload | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind || a.filePath !== b.filePath) return false;
  if (
    a.modifiedMs !== undefined &&
    b.modifiedMs !== undefined &&
    a.modifiedMs !== b.modifiedMs
  ) {
    return false;
  }
  if (
    a.fileSizeBytes !== undefined &&
    b.fileSizeBytes !== undefined &&
    a.fileSizeBytes !== b.fileSizeBytes
  ) {
    return false;
  }
  try {
    return (
      JSON.stringify(a.docx ?? null) === JSON.stringify(b.docx ?? null) &&
      JSON.stringify(a.pptx ?? null) === JSON.stringify(b.pptx ?? null) &&
      JSON.stringify(a.xlsx ?? null) === JSON.stringify(b.xlsx ?? null)
    );
  } catch {
    return false;
  }
}

function inferOfficeExt(
  rawExt: string | undefined,
  filePath: string,
  previewKind?: OfficePreviewPayload['kind'],
): 'docx' | 'pptx' | 'xlsx' {
  const norm = (rawExt || previewKind || '').toLowerCase().replace(/^\./, '');
  if (norm === 'docx' || norm === 'pptx' || norm === 'xlsx') return norm;
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.pptx')) return 'pptx';
  if (lower.endsWith('.xlsx')) return 'xlsx';
  return 'docx';
}

function baseFileName(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

export interface ActiveChatRef {
  kind: DSChatKind; // 'bot' | 'group'
  id: string;
}

export function scopedBotChatId(groupId: string | null | undefined, botId: string): string {
  const gid = (groupId ?? '').trim();
  const bid = (botId ?? '').trim();
  return gid && bid ? `${gid}::${bid}` : bid;
}

export function parseScopedBotChatId(chatId: string): { groupId: string; botId: string } {
  const idx = chatId.indexOf('::');
  if (idx > 0) {
    return { groupId: chatId.slice(0, idx), botId: chatId.slice(idx + 2) };
  }
  return { groupId: '', botId: chatId };
}

export interface DSStreamBuffer {
  runId: string;
  sessionKey: string;
  messageId: string;
  botId?: string;
  content: string;
}

function normalizeReactions(raw: DSMessage['reactions']): DSMessage['reactions'] {
  if (!Array.isArray(raw) || raw.length === 0) return raw;
  const byEmoji = new Map<string, string[]>();
  for (const item of raw as Array<{ emoji?: string; users?: string[]; by?: string }>) {
    const emoji = typeof item?.emoji === 'string' ? item.emoji.trim() : '';
    if (!emoji) continue;
    const users = Array.isArray(item.users)
      ? item.users.filter((u): u is string => typeof u === 'string' && u.length > 0)
      : [typeof item.by === 'string' && item.by.trim() ? item.by.trim() : 'user'];
    if (users.length === 0) continue;
    const prev = byEmoji.get(emoji) ?? [];
    for (const u of users) {
      if (!prev.includes(u)) prev.push(u);
    }
    byEmoji.set(emoji, prev);
  }
  return Array.from(byEmoji.entries()).map(([emoji, users]) => ({ emoji, users }));
}

/**
 * 幂等归并会话消息桶：按 message.id 去重更新，按 seq 升序（兜底 createdAt）排列；
 * 绝不用空数组或晚到达的过期片段覆盖已有完整历史。
 */
export function upsertMergeSessionMessages(existing: DSMessage[], incoming: DSMessage[]): DSMessage[] {
  if (incoming.length === 0) return existing;
  const byId = new Map<string, DSMessage>();
  for (const m of existing) {
    byId.set(m.id, m);
  }
  for (const rawNext of incoming) {
    const next: DSMessage = rawNext.reactions?.length
      ? { ...rawNext, reactions: normalizeReactions(rawNext.reactions) }
      : rawNext;
    const prev = byId.get(next.id);
    if (!prev) {
      byId.set(next.id, next);
      continue;
    }
    // Never downgrade a finalized message back to streaming
    if (prev.status === 'done' && next.status === 'streaming') {
      continue;
    }
    byId.set(next.id, {
      ...prev,
      ...next,
      toolCalls: next.toolCalls?.length ? next.toolCalls : prev.toolCalls,
      timeline: next.timeline?.length ? next.timeline : prev.timeline,
      widgets: next.widgets?.length ? next.widgets : prev.widgets,
      attachments: next.attachments?.length ? next.attachments : prev.attachments,
      reactions: next.reactions ?? prev.reactions,
    });
  }
  return Array.from(byId.values()).sort((a, b) => {
    if (a.seq !== b.seq && a.seq > 0 && b.seq > 0) return a.seq - b.seq;
    return (a.createdAt || '').localeCompare(b.createdAt || '');
  });
}

function resolvePartIdFromSnapshot(snap: DSRosterSnapshot | null, kind: DSChatKind, id: string, explicitPartId?: string): string {
  if (explicitPartId && explicitPartId.trim()) return explicitPartId.trim();
  if (kind === 'work') return 'main';
  if (snap) {
    if (kind === 'group') {
      const g = snap.groups.find((x) => x.id === id);
      if (g?.currentPartId) return g.currentPartId;
    } else {
      const { botId } = parseScopedBotChatId(id);
      const b = snap.bots.find((x) => x.id === botId);
      if (b?.currentPartId) return b.currentPartId;
    }
  }
  return 'part_1';
}

export function useResearchBotStore() {
  const [snapshot, setSnapshot] = useState<DSRosterSnapshot | null>(null);
  const [activeChat, setActiveChatState] = useState<ActiveChatRef>({ kind: 'bot', id: 'chief' });
  const [messagesBySession, setMessagesBySession] = useState<Record<string, DSMessage[]>>({});
  const [previewsByKey, setPreviewsByKey] = useState<Record<string, string>>({});
  const [unreadByKey, setUnreadByKey] = useState<Record<string, boolean>>({});
  const [streamsByRunId, setStreamsByRunId] = useState<Record<string, DSStreamBuffer>>({});
  const [connectionState, setConnectionState] = useState<'connecting' | 'connected' | 'reconnecting' | 'error'>('connecting');
  const [memoryBannerBotId, setMemoryBannerBotId] = useState<string>('');
  const [usageSummary, setUsageSummary] = useState<DSUsageSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [officePreviewSessions, setOfficePreviewSessions] = useState<Record<string, OfficeLiveSession>>({});
  const [activeOfficeFile, setActiveOfficeFile] = useState<string | null>(null);
  const [officePreviewAutoOpenSeq, setOfficePreviewAutoOpenSeq] = useState(0);

  const cursorRef = useRef<{ after?: number; boot?: string }>({});
  const activeChatRef = useRef(activeChat);
  activeChatRef.current = activeChat;
  const secondaryChatRef = useRef<ActiveChatRef | null>(null);
  const snapshotRef = useRef<DSRosterSnapshot | null>(null);
  snapshotRef.current = snapshot;
  const fetchGenerationRef = useRef<Record<string, number>>({});
  const streamCacheRef = useRef<Record<string, DSStreamBuffer>>({});
  const pendingFlushRef = useRef<number | null>(null);
  const usageTimerRef = useRef<number | null>(null);

  const previewKey = (kind: DSChatKind, id: string) => `${kind}:${id}`;

  const reconcileActiveChat = useCallback((snap: DSRosterSnapshot): ActiveChatRef | null => {
    const cur = activeChatRef.current;
    let nextChat: ActiveChatRef | null = null;
    if (cur.kind === 'bot') {
      const { groupId, botId } = parseScopedBotChatId(cur.id);
      const botMissing = !snap.bots.some((b) => b.id === botId);
      const groupMissing = Boolean(groupId) && !snap.groups.some((g) => g.id === groupId);
      if (botMissing || groupMissing) {
        const firstGroup = snap.groups.find((g) => !g.hidden);
        if (firstGroup) {
          nextChat = { kind: 'group', id: firstGroup.id };
        } else if (snap.bots[0]) {
          nextChat = { kind: 'bot', id: snap.bots[0].id };
        }
      }
    } else if (cur.kind === 'group' && !snap.groups.some((g) => g.id === cur.id)) {
      const firstGroup = snap.groups.find((g) => !g.hidden);
      if (firstGroup) {
        nextChat = { kind: 'group', id: firstGroup.id };
      } else if (snap.bots[0]) {
        nextChat = { kind: 'bot', id: snap.bots[0].id };
      }
    }
    if (nextChat) {
      activeChatRef.current = nextChat;
      setActiveChatState(nextChat);
    }
    return nextChat;
  }, []);

  const loadSnapshot = useCallback(async () => {
    try {
      const snap = await api.researchbotState();
      snapshotRef.current = snap;
      setSnapshot(snap);
      if (snap.previews) {
        setPreviewsByKey((prev) => ({ ...snap.previews, ...prev }));
      }
      setError('');
      setLoading(false);
      reconcileActiveChat(snap);
      return snap;
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载 ReadX Lab 状态失败');
      setLoading(false);
      return null;
    }
  }, [reconcileActiveChat]);

  const loadMessages = useCallback(async (kind: DSChatKind, id: string, explicitPartId = '') => {
    const partId = resolvePartIdFromSnapshot(snapshotRef.current, kind, id, explicitPartId);
    const sk = buildSessionKey(kind, id, partId);
    const gen = (fetchGenerationRef.current[sk] ?? 0) + 1;
    fetchGenerationRef.current[sk] = gen;
    try {
      const res = await api.researchbotMessages(kind, id, partId);
      // 丢弃过期竞态请求，防止切窗口后慢请求覆盖新会话
      if (fetchGenerationRef.current[sk] !== gen) return;
      const list = res.messages ?? [];
      setMessagesBySession((prev) => {
        const existing = prev[sk] ?? [];
        if (list.length === 0 && existing.length > 0) {
          return prev;
        }
        return { ...prev, [sk]: upsertMergeSessionMessages(existing, list) };
      });
      if (kind === 'bot' || kind === 'group') {
        const lastNonSys = [...list].reverse().find((m) => m.senderKind !== 'system' && m.content.trim());
        if (lastNonSys) {
          const line =
            (lastNonSys.senderKind === 'bot' && kind === 'group' ? `${lastNonSys.senderName}: ` : '') +
            lastNonSys.content.replace(/\s+/g, ' ').trim();
          setPreviewsByKey((prev) => ({ ...prev, [previewKey(kind, id)]: line }));
        }
      }
    } catch {
      /* ignore transient fetch failure */
    }
  }, []);

  const loadUsage = useCallback(async () => {
    try {
      const u = await api.researchbotUsage(7);
      setUsageSummary(u);
    } catch {
      /* ignore */
    }
  }, []);

  const selectChat = useCallback(
    (kind: DSChatKind, id: string) => {
      setActiveChatState({ kind, id });
      // Hydrate any live background stream buffers for the newly selected chat immediately.
      const nextPart = resolvePartIdFromSnapshot(snapshotRef.current, kind, id);
      const nextSk = buildSessionKey(kind, id, nextPart);
      const cached = streamCacheRef.current;
      const matching: Record<string, DSStreamBuffer> = {};
      for (const [k, v] of Object.entries(cached)) {
        if (v.sessionKey === nextSk) matching[k] = v;
      }
      if (Object.keys(matching).length > 0) {
        setStreamsByRunId((prev) => ({ ...prev, ...matching }));
      }
      setUnreadByKey((prev) => {
        const key = previewKey(kind, id);
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      void loadMessages(kind, id);
    },
    [loadMessages],
  );

  const setSecondaryChat = useCallback(
    (next: ActiveChatRef | null) => {
      secondaryChatRef.current = next;
      if (!next) return;
      const nextPart = resolvePartIdFromSnapshot(snapshotRef.current, next.kind, next.id);
      const nextSk = buildSessionKey(next.kind, next.id, nextPart);
      const cached = streamCacheRef.current;
      const matching: Record<string, DSStreamBuffer> = {};
      for (const [k, v] of Object.entries(cached)) {
        if (v.sessionKey === nextSk) matching[k] = v;
      }
      if (Object.keys(matching).length > 0) {
        setStreamsByRunId((prev) => ({ ...prev, ...matching }));
      }
      void loadMessages(next.kind, next.id);
    },
    [loadMessages],
  );

  // Initial load
  useEffect(() => {
    let alive = true;
    void (async () => {
      const snap = await loadSnapshot();
      if (!alive || !snap) return;
      void loadUsage();
      const cur = activeChatRef.current;
      void loadMessages(cur.kind, cur.id, resolvePartIdFromSnapshot(snap, cur.kind, cur.id));
    })();
    return () => {
      alive = false;
    };
  }, [loadSnapshot, loadMessages, loadUsage]);

  // Cursor-based SSE subscription with strict SessionKey + RunID isolation
  useEffect(() => {
    let disposed = false;
    let attempt = 0;
    let ac = new AbortController();

    const connect = async () => {
      while (!disposed) {
        ac = new AbortController();
        setConnectionState(attempt === 0 ? 'connecting' : 'reconnecting');
        try {
          await api.researchbotSubscribe(
            (ev) => {
              attempt = 0;
              setConnectionState('connected');
              if (typeof ev.seq === 'number' && ev.seq > 0) cursorRef.current.after = ev.seq;
              if (ev.bootId) cursorRef.current.boot = ev.bootId;

              if (ev.type === 'resync_required') {
                void loadSnapshot();
                const cur = activeChatRef.current;
                void loadMessages(cur.kind, cur.id);
                return;
              }
              if (ev.type === 'roster' && ev.payload) {
                const nextSnap = ev.payload as DSRosterSnapshot;
                snapshotRef.current = nextSnap;
                setSnapshot(nextSnap);
                if (nextSnap.previews) {
                  setPreviewsByKey((prev) => ({ ...nextSnap.previews, ...prev }));
                }
                const switched = reconcileActiveChat(nextSnap);
                if (switched) {
                  void loadMessages(
                    switched.kind,
                    switched.id,
                    resolvePartIdFromSnapshot(nextSnap, switched.kind, switched.id),
                  );
                }
                return;
              }
              if (ev.type === 'activity' && ev.payload) {
                const act = ev.payload as ResearchBotActivity;
                setSnapshot((prev) => {
                  if (!prev) return prev;
                  // Multi-slot isolation: match by runId (or sessionKey+botId), NEVER wipe other concurrent sessions of the same bot
                  const matchesSlot = (a: ResearchBotActivity) => {
                    if (act.runId && a.runId) return a.runId === act.runId;
                    if (act.sessionKey && a.sessionKey) return a.botId === act.botId && a.sessionKey === act.sessionKey;
                    return a.botId === act.botId && a.chatId === act.chatId;
                  };
                  const rest = prev.activities.filter((a) => !matchesSlot(a));
                  return {
                    ...prev,
                    activities: act.state === 'idle' ? rest : [...rest, act],
                  };
                });
                return;
              }
              if (ev.type === 'stream_delta' && ev.payload) {
                const p = ev.payload as {
                  delta?: string;
                  messageId?: string;
                  sessionKey?: string;
                  chatKind?: DSChatKind;
                  chatId?: string;
                  partId?: string;
                  runId?: string;
                  botId?: string;
                };
                if (p.messageId && p.delta) {
                  const sk =
                    p.sessionKey ||
                    ev.sessionKey ||
                    (p.chatKind && p.chatId ? buildSessionKey(p.chatKind, p.chatId, p.partId) : '');
                  const rKey = p.runId || ev.runId || p.messageId;
                  const existing = streamCacheRef.current[rKey];
                  const updated: DSStreamBuffer = {
                    runId: rKey,
                    sessionKey: sk || existing?.sessionKey || '',
                    messageId: p.messageId,
                    botId: p.botId || ev.botId || existing?.botId,
                    content: (existing?.content ?? '') + p.delta,
                  };
                  streamCacheRef.current[rKey] = updated;

                  // Schedule a React state flush when this delta belongs to the visible main chat OR open side workflow pane.
                  const cur = activeChatRef.current;
                  const curSk = buildSessionKey(
                    cur.kind,
                    cur.id,
                    resolvePartIdFromSnapshot(snapshotRef.current, cur.kind, cur.id),
                  );
                  const sec = secondaryChatRef.current;
                  const secSk = sec
                    ? buildSessionKey(
                        sec.kind,
                        sec.id,
                        resolvePartIdFromSnapshot(snapshotRef.current, sec.kind, sec.id),
                      )
                    : '';
                  if ((updated.sessionKey === curSk || (secSk && updated.sessionKey === secSk)) && pendingFlushRef.current === null) {
                    pendingFlushRef.current = window.requestAnimationFrame(() => {
                      pendingFlushRef.current = null;
                      const active = activeChatRef.current;
                      const activeSk = buildSessionKey(
                        active.kind,
                        active.id,
                        resolvePartIdFromSnapshot(snapshotRef.current, active.kind, active.id),
                      );
                      const side = secondaryChatRef.current;
                      const sideSk = side
                        ? buildSessionKey(
                            side.kind,
                            side.id,
                            resolvePartIdFromSnapshot(snapshotRef.current, side.kind, side.id),
                          )
                        : '';
                      const visible: Record<string, DSStreamBuffer> = {};
                      for (const [k, v] of Object.entries(streamCacheRef.current)) {
                        if (v.sessionKey === activeSk || (sideSk && v.sessionKey === sideSk)) {
                          visible[k] = v;
                        }
                      }
                      setStreamsByRunId(visible);
                    });
                  }
                }
                return;
              }
              if (ev.type === 'messages.truncated' && ev.payload) {
                const p = ev.payload as {
                  chatKind?: DSChatKind;
                  chatId?: string;
                  partId?: string;
                  afterSeq?: number;
                };
                if (p.chatKind && p.chatId && typeof p.afterSeq === 'number') {
                  const sk = buildSessionKey(p.chatKind, p.chatId, p.partId);
                  const cutoff = p.afterSeq;
                  setMessagesBySession((prev) => {
                    const list = prev[sk];
                    if (!list) return prev;
                    return { ...prev, [sk]: list.filter((m) => m.seq <= cutoff) };
                  });
                }
                return;
              }
              if ((ev.type === 'message' || ev.type === 'tool_call') && ev.payload) {
                const msg = ev.payload as DSMessage;
                const sk = buildSessionKey(msg.chatKind, msg.chatId, msg.partId);
                if (msg.status !== 'streaming') {
                  for (const [k, v] of Object.entries(streamCacheRef.current)) {
                    if (v.messageId === msg.id || (ev.runId && v.runId === ev.runId)) {
                      delete streamCacheRef.current[k];
                    }
                  }
                  setStreamsByRunId((prev) => {
                    let changed = false;
                    const next: Record<string, DSStreamBuffer> = {};
                    for (const [k, v] of Object.entries(prev)) {
                      if (v.messageId === msg.id || (ev.runId && v.runId === ev.runId)) {
                        changed = true;
                        continue;
                      }
                      next[k] = v;
                    }
                    return changed ? next : prev;
                  });
                }
                setMessagesBySession((prev) => ({
                  ...prev,
                  [sk]: upsertMergeSessionMessages(prev[sk] ?? [], [msg]),
                }));
                if ((msg.chatKind === 'bot' || msg.chatKind === 'group') && msg.senderKind !== 'system' && msg.content.trim()) {
                  const pKey = previewKey(msg.chatKind, msg.chatId);
                  const previewLine =
                    (msg.senderKind === 'bot' && msg.chatKind === 'group' ? `${msg.senderName}: ` : '') +
                    msg.content.replace(/\s+/g, ' ').trim();
                  setPreviewsByKey((prev) => ({ ...prev, [pKey]: previewLine }));
                  const cur = activeChatRef.current;
                  const senderBot = msg.senderId
                    ? snapshotRef.current?.bots.find((b) => b.id === msg.senderId)
                    : undefined;
                  if (
                    (cur.kind !== msg.chatKind || cur.id !== msg.chatId) &&
                    msg.status === 'done' &&
                    msg.senderKind === 'bot' &&
                    senderBot?.presenceStatus !== 'dnd'
                  ) {
                    setUnreadByKey((prev) => ({ ...prev, [pKey]: true }));
                  }
                }
                return;
              }
              if (ev.type === 'memory_updated') {
                if (ev.botId) {
                  setMemoryBannerBotId(ev.botId);
                  window.setTimeout(() => setMemoryBannerBotId(''), 3200);
                }
                return;
              }
              if (ev.type === 'office.preview' && ev.payload) {
                const p = ev.payload as OfficePreviewSseEvent;
                const filePath = typeof p?.filePath === 'string' ? p.filePath.trim() : '';
                if (!filePath) return;
                const ts = p.timestamp || ev.timestamp || new Date().toISOString();
                const ext = inferOfficeExt(p.ext, filePath, p.preview?.kind);
                const fileName = (p.fileName || p.preview?.fileName || baseFileName(filePath)).trim();
                const phase: 'editing' | 'updated' | 'error' =
                  p.phase === 'editing' || p.phase === 'error' ? p.phase : 'updated';

                setOfficePreviewSessions((prev) => {
                  const existing = prev[filePath];
                  const nextRev =
                    typeof p.revision === 'number' && p.revision > 0
                      ? p.revision
                      : existing
                        ? phase === 'updated'
                          ? existing.revision + 1
                          : Math.max(1, existing.revision)
                        : 1;

                  let nextPreview: OfficePreviewPayload | null = existing?.preview ?? null;
                  let nextPrevPreview: OfficePreviewPayload | null = existing?.prevPreview ?? null;

                  if (phase === 'updated' && p.preview) {
                    if (existing?.preview && !officePreviewEquals(existing.preview, p.preview)) {
                      nextPrevPreview = existing.preview;
                    }
                    nextPreview = p.preview;
                  } else if (p.preview) {
                    nextPreview = p.preview;
                  }

                  const prevHistory = existing?.history ?? [];
                  const step: OfficeLiveHistoryStep = {
                    revision: nextRev,
                    toolName: p.toolName || existing?.toolName || 'office',
                    opSummary: p.opSummary,
                    phase,
                    timestamp: ts,
                  };
                  const last = prevHistory[prevHistory.length - 1];
                  const isDupStep =
                    Boolean(last) &&
                    last!.revision === step.revision &&
                    last!.phase === step.phase &&
                    last!.toolName === step.toolName &&
                    (last!.opSummary ?? '') === (step.opSummary ?? '');
                  const nextHistory = isDupStep
                    ? prevHistory
                    : [...prevHistory, step].slice(-20);

                  return {
                    ...prev,
                    [filePath]: {
                      filePath,
                      fileName,
                      ext,
                      phase,
                      toolName: p.toolName || existing?.toolName || 'office',
                      serverName: p.serverName ?? existing?.serverName,
                      botId: p.botId ?? ev.botId ?? existing?.botId,
                      opSummary: p.opSummary ?? existing?.opSummary,
                      revision: nextRev,
                      error: phase === 'error' ? (p.error || '文档处理失败') : undefined,
                      updatedAt: ts,
                      preview: nextPreview,
                      prevPreview: nextPrevPreview,
                      history: nextHistory,
                    },
                  };
                });
                setActiveOfficeFile(filePath);
                setOfficePreviewAutoOpenSeq((n) => n + 1);
                return;
              }
              if (ev.type === 'usage') {
                if (usageTimerRef.current !== null) window.clearTimeout(usageTimerRef.current);
                usageTimerRef.current = window.setTimeout(() => {
                  usageTimerRef.current = null;
                  void loadUsage();
                }, 1500);
              }
            },
            ac.signal,
            cursorRef.current,
          );
        } catch {
          /* reconnect */
        }
        if (disposed) break;
        attempt += 1;
        setConnectionState(attempt > 3 ? 'error' : 'reconnecting');
        const delay = Math.min(8000, 600 * Math.pow(1.6, attempt));
        await new Promise((r) => window.setTimeout(r, delay));
      }
    };

    void connect();
    return () => {
      disposed = true;
      ac.abort();
      if (pendingFlushRef.current !== null) {
        window.cancelAnimationFrame(pendingFlushRef.current);
        pendingFlushRef.current = null;
      }
      if (usageTimerRef.current !== null) {
        window.clearTimeout(usageTimerRef.current);
        usageTimerRef.current = null;
      }
    };
  }, [loadSnapshot, loadMessages, loadUsage]);

  const botsById = useMemo<Record<string, ResearchBot>>(() => {
    const map: Record<string, ResearchBot> = {};
    for (const b of snapshot?.bots ?? []) map[b.id] = b;
    return map;
  }, [snapshot?.bots]);

  const groupsById = useMemo<Record<string, DSGroup>>(() => {
    const map: Record<string, DSGroup> = {};
    for (const g of snapshot?.groups ?? []) map[g.id] = g;
    return map;
  }, [snapshot?.groups]);

  const activeBot =
    activeChat.kind === 'bot' || activeChat.kind === 'side'
      ? botsById[parseScopedBotChatId(activeChat.id).botId] ?? null
      : null;
  const activeGroup = activeChat.kind === 'group' ? groupsById[activeChat.id] ?? null : null;
  const activePartId = useMemo(
    () => resolvePartIdFromSnapshot(snapshot, activeChat.kind, activeChat.id),
    [snapshot, activeChat.kind, activeChat.id],
  );
  const activeSessionKey = useMemo(
    () => buildSessionKey(activeChat.kind, activeChat.id, activePartId),
    [activeChat.kind, activeChat.id, activePartId],
  );

  // Strict session-key filter: ONLY apply stream deltas belonging to activeSessionKey
  const activeMessages = useMemo(() => {
    const raw = messagesBySession[activeSessionKey] ?? [];
    const streamByMsg: Record<string, string> = {};
    for (const buf of Object.values(streamsByRunId)) {
      if (buf.sessionKey === activeSessionKey) {
        streamByMsg[buf.messageId] = buf.content;
      }
    }
    return raw.map((m) => {
      const delta = streamByMsg[m.id];
      if (m.status === 'streaming' && delta) {
        return { ...m, content: delta };
      }
      return m;
    });
  }, [messagesBySession, activeSessionKey, streamsByRunId]);

  const sendMessage = useCallback(
    async (
      text: string,
      options?: {
        kind?: DSChatKind;
        chatId?: string;
        replyToMsgId?: string;
        replyQuote?: string;
        attachments?: DSMessageAttachment[];
        model?: string;
        effort?: string;
        permissionPreset?: string;
      },
    ) => {
      const k = options?.kind ?? activeChatRef.current.kind;
      const cid = options?.chatId ?? activeChatRef.current.id;
      const pid = resolvePartIdFromSnapshot(snapshotRef.current, k, cid);
      const res = await api.researchbotSendMessage({
        chatKind: k,
        chatId: cid,
        partId: pid,
        text,
        replyToMsgId: options?.replyToMsgId,
        replyQuote: options?.replyQuote,
        attachments: options?.attachments,
        model: options?.model,
        effort: options?.effort,
        permissionPreset: options?.permissionPreset,
      });
      if (res?.message) {
        const msg = res.message;
        const sk = buildSessionKey(msg.chatKind, msg.chatId, msg.partId || pid);
        setMessagesBySession((prev) => ({
          ...prev,
          [sk]: upsertMergeSessionMessages(prev[sk] ?? [], [msg]),
        }));
      }
    },
    [],
  );

  const editMessage = useCallback(
    async (msgId: string, text: string, regenerate = false) => {
      const res = await api.researchbotEditMessage(msgId, { text, regenerate });
      if (res?.message) {
        const msg = res.message;
        const sk = buildSessionKey(msg.chatKind, msg.chatId, msg.partId);
        const cutoff = typeof res.truncatedAfterSeq === 'number' ? res.truncatedAfterSeq : null;
        setMessagesBySession((prev) => {
          const base = prev[sk] ?? [];
          const pruned = cutoff !== null ? base.filter((m) => m.seq <= cutoff) : base;
          return {
            ...prev,
            [sk]: upsertMergeSessionMessages(pruned, [msg]),
          };
        });
      }
    },
    [],
  );

  const stopBotScoped = useCallback(
    async (botId: string, scope?: { chatKind?: DSChatKind; chatId?: string; partId?: string; runId?: string }) => {
      await api.researchbotStopBot(botId, scope);
      void loadSnapshot();
    },
    [loadSnapshot],
  );

  const savePrefs = useCallback(
    async (patch: Partial<DSTeamPrefs>) => {
      if (!snapshot) return;
      const next: DSTeamPrefs = {
        ...snapshot.prefs,
        ...patch,
        appearance: {
          ...snapshot.prefs.appearance,
          ...(patch.appearance ?? {}),
        },
      };
      setSnapshot((prev) => (prev ? { ...prev, prefs: next } : prev));
      await api.researchbotSavePrefs(next);
    },
    [snapshot],
  );

  const updateBotModel = useCallback(
    async (botId: string, modelRef: string) => {
      setSnapshot((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          bots: prev.bots.map((b) => (b.id === botId ? { ...b, modelRef } : b)),
        };
      });
      try {
        await api.researchbotUpdateBot(botId, { modelRef });
        void loadSnapshot();
      } catch {
        void loadSnapshot();
      }
    },
    [loadSnapshot],
  );

  const updateBotPermission = useCallback(
    async (botId: string, permissionPreset: string) => {
      setSnapshot((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          bots: prev.bots.map((b) => (b.id === botId ? { ...b, permissionPreset } : b)),
        };
      });
      try {
        await api.researchbotUpdateBot(botId, { permissionPreset });
        void loadSnapshot();
      } catch {
        void loadSnapshot();
      }
    },
    [loadSnapshot],
  );

  const updateBotStatus = useCallback(
    async (botId: string, nextStatus: 'online' | 'focus' | 'dnd') => {
      setSnapshot((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          bots: prev.bots.map((b) => (b.id === botId ? { ...b, presenceStatus: nextStatus } : b)),
        };
      });
      try {
        await api.researchbotUpdateBot(botId, { presenceStatus: nextStatus });
        void loadSnapshot();
      } catch {
        void loadSnapshot();
      }
    },
    [loadSnapshot],
  );

  const getSessionMessages = useCallback(
    (kind: DSChatKind, id: string): DSMessage[] => {
      const partId = resolvePartIdFromSnapshot(snapshot, kind, id);
      const sk = buildSessionKey(kind, id, partId);
      const raw = messagesBySession[sk] ?? [];
      const streamByMsg: Record<string, string> = {};
      for (const buf of Object.values(streamsByRunId)) {
        if (buf.sessionKey === sk) {
          streamByMsg[buf.messageId] = buf.content;
        }
      }
      return raw.map((m) => {
        const delta = streamByMsg[m.id];
        if (m.status === 'streaming' && delta) {
          return { ...m, content: delta };
        }
        return m;
      });
    },
    [snapshot, messagesBySession, streamsByRunId],
  );

  const refreshOfficePreview = useCallback(async (filePath: string) => {
    const trimmed = filePath.trim();
    if (!trimmed) return null;
    try {
      const res = await request<{
        ok?: boolean;
        preview?: OfficePreviewPayload | null;
        error?: string;
      }>('/v1/office/live-preview', {
        method: 'POST',
        body: { filePath: trimmed },
      });
      if (res?.preview) {
        const preview = res.preview;
        const ts = new Date().toISOString();
        setOfficePreviewSessions((prev) => {
          const existing = prev[trimmed];
          const changed = Boolean(existing?.preview && !officePreviewEquals(existing.preview, preview));
          const nextRev = existing
            ? changed
              ? existing.revision + 1
              : Math.max(1, existing.revision)
            : 1;
          const nextPrevPreview = changed
            ? (existing?.preview ?? null)
            : (existing?.prevPreview ?? null);
          const step: OfficeLiveHistoryStep = {
            revision: nextRev,
            toolName: 'refresh',
            opSummary: changed ? '手动刷新同步' : '已重新读取文档',
            phase: 'updated',
            timestamp: ts,
          };
          const nextHistory = [...(existing?.history ?? []), step].slice(-20);
          return {
            ...prev,
            [trimmed]: {
              filePath: trimmed,
              fileName: preview.fileName || existing?.fileName || baseFileName(trimmed),
              ext: inferOfficeExt(existing?.ext, trimmed, preview.kind),
              phase: 'updated',
              toolName: existing?.toolName || 'refresh',
              serverName: existing?.serverName,
              botId: existing?.botId,
              opSummary: changed ? '手动刷新同步' : existing?.opSummary,
              revision: nextRev,
              error: undefined,
              updatedAt: ts,
              preview,
              prevPreview: nextPrevPreview,
              history: nextHistory,
            },
          };
        });
        return res.preview;
      }
      if (res?.error) {
        setOfficePreviewSessions((prev) => {
          const existing = prev[trimmed];
          if (!existing) return prev;
          return {
            ...prev,
            [trimmed]: {
              ...existing,
              phase: 'error',
              error: res.error,
              updatedAt: new Date().toISOString(),
            },
          };
        });
      }
      return null;
    } catch (err) {
      const message = err instanceof Error ? err.message : '刷新预览失败';
      setOfficePreviewSessions((prev) => {
        const existing = prev[trimmed];
        if (!existing) return prev;
        return {
          ...prev,
          [trimmed]: {
            ...existing,
            phase: 'error',
            error: message,
            updatedAt: new Date().toISOString(),
          },
        };
      });
      return null;
    }
  }, []);

  return {
    snapshot,
    botsById,
    groupsById,
    activeChat,
    activePartId,
    activeSessionKey,
    activeBot,
    activeGroup,
    activeMessages,
    messagesBySession,
    previewsByKey,
    unreadByKey,
    streamsByRunId,
    connectionState,
    memoryBannerBotId,
    usageSummary,
    loading,
    error,
    setError,
    selectChat,
    setSecondaryChat,
    getSessionMessages,
    loadSnapshot,
    loadMessages,
    loadUsage,
    sendMessage,
    editMessage,
    stopBotScoped,
    savePrefs,
    updateBotModel,
    updateBotPermission,
    updateBotStatus,
    officePreviewSessions,
    activeOfficeFile,
    officePreviewAutoOpenSeq,
    setActiveOfficeFile,
    refreshOfficePreview,
  };
}
