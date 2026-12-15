import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DSBot,
  DSBotActivity,
  DSChatKind,
  DSGroup,
  DSMessage,
  DSMessageAttachment,
  DSRosterSnapshot,
  DSTeamPrefs,
  DSUsageSummary,
} from '@cbct/shared';
import { api } from '../../../api/client';

export interface ActiveChatRef {
  kind: DSChatKind; // 'bot' | 'group'
  id: string;
}

export function useDSBotStore() {
  const [snapshot, setSnapshot] = useState<DSRosterSnapshot | null>(null);
  const [activeChat, setActiveChatState] = useState<ActiveChatRef>({ kind: 'bot', id: 'chief' });
  const [messagesByKey, setMessagesByKey] = useState<Record<string, DSMessage[]>>({});
  const [previewsByKey, setPreviewsByKey] = useState<Record<string, string>>({});
  const [unreadByKey, setUnreadByKey] = useState<Record<string, boolean>>({});
  const [streamingByMsgId, setStreamingByMsgId] = useState<Record<string, string>>({});
  const [connectionState, setConnectionState] = useState<'connecting' | 'connected' | 'reconnecting' | 'error'>('connecting');
  const [memoryBannerBotId, setMemoryBannerBotId] = useState<string>('');
  const [usageSummary, setUsageSummary] = useState<DSUsageSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const cursorRef = useRef<{ after?: number; boot?: string }>({});
  const activeChatRef = useRef(activeChat);
  activeChatRef.current = activeChat;
  const snapshotRef = useRef<DSRosterSnapshot | null>(null);
  snapshotRef.current = snapshot;

  const chatKey = (kind: DSChatKind, id: string) => `${kind}:${id}`;

  const loadSnapshot = useCallback(async () => {
    try {
      const snap = await api.dsbotState();
      setSnapshot(snap);
      setError('');
      setLoading(false);
      // Ensure active chat still exists
      const cur = activeChatRef.current;
      if (cur.kind === 'bot' && !snap.bots.some((b) => b.id === cur.id)) {
        const first = snap.bots[0];
        if (first) setActiveChatState({ kind: 'bot', id: first.id });
      } else if (cur.kind === 'group' && !snap.groups.some((g) => g.id === cur.id)) {
        const first = snap.bots[0];
        if (first) setActiveChatState({ kind: 'bot', id: first.id });
      }
      return snap;
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载 ReadX Lab 状态失败');
      setLoading(false);
      return null;
    }
  }, []);

  const loadMessages = useCallback(async (kind: DSChatKind, id: string, partId = '') => {
    try {
      const res = await api.dsbotMessages(kind, id, partId);
      const list = res.messages ?? [];
      const key = chatKey(kind, id);
      setMessagesByKey((prev) => ({ ...prev, [key]: list }));
      const lastNonSys = [...list].reverse().find((m) => m.senderKind !== 'system' && m.content.trim());
      if (lastNonSys) {
        const line = (lastNonSys.senderKind === 'bot' && kind === 'group' ? `${lastNonSys.senderName}: ` : '') + lastNonSys.content.replace(/\s+/g, ' ').trim();
        setPreviewsByKey((prev) => ({ ...prev, [key]: line }));
      }
    } catch {
      /* ignore transient fetch failure */
    }
  }, []);

  const loadUsage = useCallback(async () => {
    try {
      const u = await api.dsbotUsage(7);
      setUsageSummary(u);
    } catch {
      /* ignore */
    }
  }, []);

  const selectChat = useCallback((kind: DSChatKind, id: string) => {
    setActiveChatState({ kind, id });
    setUnreadByKey((prev) => {
      const key = chatKey(kind, id);
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    void loadMessages(kind, id);
  }, [loadMessages]);

  // Initial load + previews for all chats
  useEffect(() => {
    let alive = true;
    void (async () => {
      const snap = await loadSnapshot();
      if (!alive || !snap) return;
      void loadUsage();
      void loadMessages('bot', activeChatRef.current.id);
      for (const b of snap.bots.slice(0, 8)) {
        if (b.id !== activeChatRef.current.id) void loadMessages('bot', b.id);
      }
      for (const g of snap.groups.slice(0, 8)) {
        void loadMessages('group', g.id);
      }
    })();
    return () => {
      alive = false;
    };
  }, [loadSnapshot, loadMessages, loadUsage]);

  // Cursor-based SSE subscription
  useEffect(() => {
    let disposed = false;
    let attempt = 0;
    let ac = new AbortController();

    const connect = async () => {
      while (!disposed) {
        ac = new AbortController();
        setConnectionState(attempt === 0 ? 'connecting' : 'reconnecting');
        try {
          await api.dsbotSubscribe(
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
                setSnapshot(ev.payload as DSRosterSnapshot);
                return;
              }
              if (ev.type === 'activity' && ev.payload) {
                const act = ev.payload as DSBotActivity;
                setSnapshot((prev) => {
                  if (!prev) return prev;
                  const filtered = prev.activities.filter((a) => a.botId !== act.botId);
                  return { ...prev, activities: [...filtered, act] };
                });
                return;
              }
              if (ev.type === 'stream_delta' && ev.payload) {
                const p = ev.payload as { delta?: string; messageId?: string };
                if (p.messageId && p.delta) {
                  setStreamingByMsgId((prev) => ({
                    ...prev,
                    [p.messageId!]: (prev[p.messageId!] ?? '') + p.delta,
                  }));
                }
                return;
              }
              if ((ev.type === 'message' || ev.type === 'tool_call') && ev.payload) {
                const msg = ev.payload as DSMessage;
                const key = chatKey(msg.chatKind, msg.chatId);
                if (msg.status !== 'streaming') {
                  setStreamingByMsgId((prev) => {
                    if (!prev[msg.id]) return prev;
                    const next = { ...prev };
                    delete next[msg.id];
                    return next;
                  });
                }
                setMessagesByKey((prev) => {
                  const existing = prev[key] ?? [];
                  const idx = existing.findIndex((m) => m.id === msg.id);
                  const updated =
                    idx >= 0
                      ? existing.map((m, i) => (i === idx ? msg : m))
                      : [...existing, msg];
                  return { ...prev, [key]: updated };
                });
                if (msg.senderKind !== 'system' && msg.content.trim()) {
                  const previewLine =
                    (msg.senderKind === 'bot' && msg.chatKind === 'group' ? `${msg.senderName}: ` : '') +
                    msg.content.replace(/\s+/g, ' ').trim();
                  setPreviewsByKey((prev) => ({ ...prev, [key]: previewLine }));
                }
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
                  setUnreadByKey((prev) => ({ ...prev, [key]: true }));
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
              if (ev.type === 'usage') {
                void loadUsage();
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
    };
  }, [loadSnapshot, loadMessages, loadUsage]);

  const botsById = useMemo<Record<string, DSBot>>(() => {
    const map: Record<string, DSBot> = {};
    for (const b of snapshot?.bots ?? []) map[b.id] = b;
    return map;
  }, [snapshot?.bots]);

  const groupsById = useMemo<Record<string, DSGroup>>(() => {
    const map: Record<string, DSGroup> = {};
    for (const g of snapshot?.groups ?? []) map[g.id] = g;
    return map;
  }, [snapshot?.groups]);

  const activeBot = activeChat.kind === 'bot' || activeChat.kind === 'side' ? botsById[activeChat.id] ?? null : null;
  const activeGroup = activeChat.kind === 'group' ? groupsById[activeChat.id] ?? null : null;

  const activeMessages = useMemo(() => {
    const raw = messagesByKey[chatKey(activeChat.kind, activeChat.id)] ?? [];
    return raw.map((m) => {
      const delta = streamingByMsgId[m.id];
      if (m.status === 'streaming' && delta) {
        return { ...m, content: delta };
      }
      return m;
    });
  }, [messagesByKey, activeChat, streamingByMsgId]);

  const sendMessage = useCallback(
    async (text: string, options?: { kind?: DSChatKind; chatId?: string; replyToMsgId?: string; attachments?: DSMessageAttachment[]; model?: string; effort?: string; permissionPreset?: string }) => {
      const k = options?.kind ?? activeChatRef.current.kind;
      const cid = options?.chatId ?? activeChatRef.current.id;
      await api.dsbotSendMessage({
        chatKind: k,
        chatId: cid,
        text,
        replyToMsgId: options?.replyToMsgId,
        attachments: options?.attachments,
        model: options?.model,
        effort: options?.effort,
        permissionPreset: options?.permissionPreset,
      });
    },
    [],
  );

  const savePrefs = useCallback(async (patch: Partial<DSTeamPrefs>) => {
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
    await api.dsbotSavePrefs(next);
  }, [snapshot]);

  const updateBotStatus = useCallback(async (botId: string, nextStatus: 'online' | 'focus' | 'dnd') => {
    setSnapshot((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        bots: prev.bots.map((b) => (b.id === botId ? { ...b, presenceStatus: nextStatus } : b)),
      };
    });
    try {
      await api.dsbotUpdateBot(botId, { presenceStatus: nextStatus });
      void loadSnapshot();
    } catch {
      void loadSnapshot();
    }
  }, [loadSnapshot]);

  return {
    snapshot,
    botsById,
    groupsById,
    activeChat,
    activeBot,
    activeGroup,
    activeMessages,
    messagesByKey,
    previewsByKey,
    unreadByKey,
    streamingByMsgId,
    connectionState,
    memoryBannerBotId,
    usageSummary,
    loading,
    error,
    setError,
    selectChat,
    loadSnapshot,
    loadMessages,
    loadUsage,
    sendMessage,
    savePrefs,
    updateBotStatus,
  };
}
