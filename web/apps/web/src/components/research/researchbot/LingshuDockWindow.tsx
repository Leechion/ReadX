import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  buildSessionKey,
  type DSChatPart,
  type DSMessage,
  type DSMessageAttachment,
  type DSRosterSnapshot,
  type ResearchBot,
  type ResearchBotActivity,
} from '@cbct/shared';
import { api } from '../../../api/client';
import { BotMark } from './CharacterMark';
import { useSmoothStream } from './useSmoothStream';
import { useSlashCommands, useSlashMenuController } from './useSlashCommands';
import { SlashCommandMenu } from './SlashCommandMenu';
import {
  ThinkingParticleIcon,
  inferShapeForThinkingText,
  inferShapeForTraces,
} from './thinking-particles/ThinkingParticles';
import {
  COLLAPSED_WINDOW_W,
  EXPANDED_WINDOW_H,
  EXPANDED_WINDOW_W,
  HANDLE_STROKE,
  PICKER_WINDOW_W,
  addCenterY,
  collapsedWindowHeight,
  dockHandlePath,
  dockHeight,
  dockPath,
  dockTopInStage,
  neckCenterInBand,
  neckPath,
  seatCenterY,
} from './dock-motion';
import './agent-dock.css';

interface DockBridge {
  ready: () => void;
  resize: (width: number, height: number, expanded?: boolean) => void;
  setExpanded: (expanded: boolean) => void;
  setPinned: (pinned: boolean) => void;
  setVisible: (visible: boolean) => Promise<{ enabled: boolean } | null>;
  setSeats?: (seats: string[]) => Promise<{ seats?: string[] } | null>;
  getSettings: () => Promise<{ enabled: boolean; yOffset: number; theme?: string; seats?: string[] } | null>;
  setTheme: (theme: string) => void;
  focusMain: (action: Record<string, unknown>) => void;
  beginDragY: (screenY?: number) => Promise<{ yOffset: number } | null>;
  stepDragY: (screenY?: number) => Promise<{ yOffset: number } | null>;
  endDragY: () => Promise<{ yOffset: number } | null>;
  captureScreen?: () => Promise<{ imageBase64?: string | null } | null>;
  onSnip?: (cb: (payload: { imageBase64?: string; source?: string }) => void) => () => void;
  onCommand: (cb: (cmd: { type?: string }) => void) => () => void;
  onTheme: (cb: (theme: string) => void) => () => void;
  onSeats?: (cb: (seats: string[]) => void) => () => void;
  onSettingsChanged?: (cb: (s: { enabled?: boolean }) => void) => () => void;
}

function getDockBridge(): DockBridge | undefined {
  return (window as unknown as { __READX_DOCK__?: DockBridge }).__READX_DOCK__;
}

const SEATS_STORAGE_KEY = 'readx.dock.seats';
const PINNED_STORAGE_KEY = 'readx.dock.pinned';
const DEFAULT_BOT_ID = 'butler';

function loadSeatIds(): string[] {
  try {
    const raw = localStorage.getItem(SEATS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const clean = parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
        if (clean.length > 0) return Array.from(new Set(clean));
      }
    }
  } catch {
    /* ignore */
  }
  return [DEFAULT_BOT_ID];
}

function saveSeatIds(ids: string[]): void {
  try {
    localStorage.setItem(SEATS_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    /* ignore */
  }
}

function loadPinned(): boolean {
  try {
    return localStorage.getItem(PINNED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function resolveInitialTheme(): 'light' | 'dark' {
  try {
    const attr = document.documentElement.getAttribute('data-theme');
    if (attr === 'dark' || attr === 'light') return attr;
    if (window.matchMedia?.('(prefers-color-scheme: dark)').matches) return 'dark';
  } catch {
    /* ignore */
  }
  return 'light';
}

function resolveBotPartId(bot: ResearchBot | undefined, explicit = ''): string {
  if (explicit) return explicit;
  if (!bot) return 'main';
  return bot.currentPartId || bot.parts?.[bot.parts.length - 1]?.id || 'main';
}

function mergeMessages(existing: DSMessage[], incoming: DSMessage[]): DSMessage[] {
  if (incoming.length === 0) return existing;
  const map = new Map<string, DSMessage>();
  for (const m of existing) map.set(m.id, m);
  for (const m of incoming) {
    const prev = map.get(m.id);
    if (prev && prev.status === 'done' && m.status === 'streaming') continue;
    map.set(
      m.id,
      prev
        ? {
            ...prev,
            ...m,
            toolCalls: m.toolCalls?.length ? m.toolCalls : prev.toolCalls,
            timeline: m.timeline?.length ? m.timeline : prev.timeline,
          }
        : m,
    );
  }
  return Array.from(map.values()).sort((a, b) => {
    if (a.seq > 0 && b.seq > 0 && a.seq !== b.seq) return a.seq - b.seq;
    return (a.createdAt || '').localeCompare(b.createdAt || '');
  });
}

function isSafeHref(raw: string): boolean {
  return /^(https?:|mailto:|tel:)/i.test(raw.trim());
}

const SmoothDockThinking = memo(function SmoothDockThinking({
  text,
  active,
}: {
  text: string;
  active: boolean;
}) {
  const { text: shown, isAnimating } = useSmoothStream(text, active);
  return (
    <div className="rx-dock-think-body">
      {shown}
      {isAnimating ? <span className="rx-dock-stream-caret is-subtle" aria-hidden="true" /> : null}
    </div>
  );
});

const DockMarkdown = memo(function DockMarkdown({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  const { text: liveText, isAnimating } = useSmoothStream(text, streaming);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);

  const segments = useMemo(() => {
    const out: Array<{ kind: 'text' | 'code'; lang?: string; body: string }> = [];
    const fenceRe = /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)(?:```|$)/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = fenceRe.exec(liveText)) !== null) {
      if (m.index > last) out.push({ kind: 'text', body: liveText.slice(last, m.index) });
      out.push({ kind: 'code', lang: m[1] || '', body: (m[2] ?? '').replace(/\n$/, '') });
      last = m.index + m[0].length;
    }
    if (last < liveText.length) out.push({ kind: 'text', body: liveText.slice(last) });
    return out;
  }, [liveText]);

  const renderInline = (src: string): ReactNode[] => {
    const re = /(\*\*[^*\n]+\*\*|~~[^~\n]+~~|`[^`\n]+`|\[([^\]\n]+)\]\(([^)\s]+)\)|\*[^*\s](?:[^*\n]*[^*\s])?\*)/g;
    const nodes: ReactNode[] = [];
    let last = 0;
    let m: RegExpExecArray | null;
    let k = 0;
    while ((m = re.exec(src)) !== null) {
      if (m.index > last) nodes.push(src.slice(last, m.index));
      const tok = m[0];
      if (tok.startsWith('**') && tok.endsWith('**')) {
        nodes.push(<strong key={k++}>{renderInline(tok.slice(2, -2))}</strong>);
      } else if (tok.startsWith('~~') && tok.endsWith('~~')) {
        nodes.push(<del key={k++}>{renderInline(tok.slice(2, -2))}</del>);
      } else if (tok.startsWith('`') && tok.endsWith('`')) {
        nodes.push(<code key={k++} className="rx-dock-inline-code">{tok.slice(1, -1)}</code>);
      } else if (m[2] !== undefined && m[3] !== undefined && isSafeHref(m[3])) {
        nodes.push(
          <a key={k++} href={m[3]} target="_blank" rel="noopener noreferrer">
            {renderInline(m[2])}
          </a>,
        );
      } else if (tok.startsWith('*') && tok.endsWith('*') && tok.length > 2) {
        nodes.push(<em key={k++}>{renderInline(tok.slice(1, -1))}</em>);
      } else {
        nodes.push(tok);
      }
      last = m.index + tok.length;
    }
    if (last < src.length) nodes.push(src.slice(last));
    return nodes;
  };

  const renderTextBlock = (block: string, blockKey: number): ReactNode => {
    const lines = block.replace(/^\n+|\n+$/g, '').split('\n');
    const out: ReactNode[] = [];
    let listItems: string[] = [];
    let listType: 'ul' | 'ol' | null = null;
    let pLines: string[] = [];

    const flushP = () => {
      if (pLines.length === 0) return;
      out.push(
        <p key={`p-${blockKey}-${out.length}`}>
          {pLines.map((line, i) => (
            <span key={i}>
              {i > 0 && <br />}
              {renderInline(line)}
            </span>
          ))}
        </p>,
      );
      pLines = [];
    };

    const flushList = () => {
      if (!listType || listItems.length === 0) return;
      const Tag = listType;
      out.push(
        <Tag key={`l-${blockKey}-${out.length}`}>
          {listItems.map((it, i) => (
            <li key={i}>{renderInline(it)}</li>
          ))}
        </Tag>,
      );
      listItems = [];
      listType = null;
    };

    for (const raw of lines) {
      const trimmed = raw.trim();
      if (!trimmed) {
        flushP();
        flushList();
        continue;
      }
      const ulMatch = raw.match(/^\s*[-*•]\s+(.+)/);
      const olMatch = raw.match(/^\s*\d+[.)]\s+(.+)/);
      if (ulMatch?.[1]) {
        flushP();
        if (listType !== 'ul') {
          flushList();
          listType = 'ul';
        }
        listItems.push(ulMatch[1]);
      } else if (olMatch?.[1]) {
        flushP();
        if (listType !== 'ol') {
          flushList();
          listType = 'ol';
        }
        listItems.push(olMatch[1]);
      } else {
        flushList();
        const heading = trimmed.match(/^#{1,4}\s+(.+)/);
        if (heading?.[1]) {
          flushP();
          out.push(
            <p key={`h-${blockKey}-${out.length}`}>
              <strong>{renderInline(heading[1])}</strong>
            </p>,
          );
        } else {
          pLines.push(raw);
        }
      }
    }
    flushP();
    flushList();
    return <div key={blockKey}>{out}</div>;
  };

  return (
    <div className={isAnimating ? 'rx-dock-md-streaming' : undefined}>
      {segments.map((seg, i) => {
        const isLast = i === segments.length - 1;
        return seg.kind === 'code' ? (
          <div key={i} className="rx-dock-code-block">
            <button
              type="button"
              className="rx-dock-code-copy"
              onClick={() => {
                void navigator.clipboard?.writeText(seg.body).then(() => {
                  setCopiedIdx(i);
                  window.setTimeout(() => setCopiedIdx((cur) => (cur === i ? null : cur)), 1400);
                });
              }}
            >
              {copiedIdx === i ? '已复制' : '复制'}
            </button>
            <pre>
              <code>
                {seg.body}
                {isAnimating && isLast ? <span className="rx-dock-stream-caret" aria-hidden="true" /> : null}
              </code>
            </pre>
          </div>
        ) : (
          renderTextBlock(seg.body, i)
        );
      })}
      {isAnimating && segments.length === 0 ? (
        <span className="rx-dock-stream-caret" aria-hidden="true" />
      ) : null}
    </div>
  );
});

export function LingshuDockWindow() {
  const bridge = getDockBridge();
  const isNative = Boolean(bridge);

  const [theme, setTheme] = useState<'light' | 'dark'>(resolveInitialTheme);
  const [snapshot, setSnapshot] = useState<DSRosterSnapshot | null>(null);
  const [seatIds, setSeatIds] = useState<string[]>(loadSeatIds);
  const [activeBotId, setActiveBotId] = useState<string | null>(null);
  const [selectedPartByBot, setSelectedPartByBot] = useState<Record<string, string>>({});
  const [messagesBySession, setMessagesBySession] = useState<Record<string, DSMessage[]>>({});
  const [streams, setStreams] = useState<Record<string, { sessionKey: string; messageId: string; botId?: string; content: string }>>({});
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [errorText, setErrorText] = useState('');
  const [pinned, setPinned] = useState<boolean>(loadPinned);
  const [threadMenuOpen, setThreadMenuOpen] = useState(false);
  const [snipImage, setSnipImage] = useState<string | null>(null);
  const [snipBusy, setSnipBusy] = useState(false);
  const [replyTarget, setReplyTarget] = useState<{ msgId?: string; senderName: string; excerpt: string } | null>(null);
  const [dockSelectionPill, setDockSelectionPill] = useState<{ text: string; msgId?: string; senderName?: string; top: number; left: number } | null>(null);
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState('');
  const [editingBusy, setEditingBusy] = useState(false);
  const [copyFeedbackId, setCopyFeedbackId] = useState<string | null>(null);
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);

  // Feature #4: 监听全局 Alt+Shift+S 截屏事件，自动展开灵枢小窗并预览截图
  useEffect(() => {
    const offSnip = bridge?.onSnip?.((payload) => {
      if (payload?.imageBase64) {
        setSnipImage(payload.imageBase64);
        setActiveBotId((prev) => prev || DEFAULT_BOT_ID);
      }
    });
    return () => { offSnip?.(); };
  }, [bridge]);

  const handleTriggerScreenSnip = async () => {
    setErrorText('');
    const res = await bridge?.captureScreen?.();
    if (res?.imageBase64) {
      setSnipImage(res.imageBase64);
    } else {
      setErrorText('桌面截图仅在 Windows 客户端内可用');
    }
  };

  const handleAnalyzeSnip = async (mode: 'formula' | 'chart' | 'error' | 'general') => {
    if (!snipImage || !activeBot || snipBusy) return;
    setSnipBusy(true);
    setErrorText('');
    try {
      await api.desktopSnipAnalyze({
        imageBase64: snipImage,
        mode,
        prompt: draft.trim(),
        sendToLingshu: true,
        botId: activeBot.id,
      });
      setSnipImage(null);
      setDraft('');
      await loadMessages(activeBot.id, activePartId);
    } catch (e) {
      setErrorText(e instanceof Error ? e.message : String(e));
    } finally {
      setSnipBusy(false);
    }
  };
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [dockAttachments, setDockAttachments] = useState<DSMessageAttachment[]>([]);
  const [importingPaper, setImportingPaper] = useState(false);

  const dockPaperInputRef = useRef<HTMLInputElement | null>(null);
  const snapshotRef = useRef<DSRosterSnapshot | null>(null);
  const activeBotIdRef = useRef<string | null>(null);
  const selectedPartRef = useRef<Record<string, string>>({});
  const cursorRef = useRef<{ after: number; boot?: string }>({ after: 0 });
  const streamCacheRef = useRef<Record<string, { sessionKey: string; messageId: string; botId?: string; content: string }>>({});
  const flushTimerRef = useRef<number | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const composerWrapRef = useRef<HTMLDivElement | null>(null);
  const dragRafRef = useRef<number | null>(null);

  snapshotRef.current = snapshot;
  activeBotIdRef.current = activeBotId;
  selectedPartRef.current = selectedPartByBot;

  const botsById = useMemo(() => {
    const map: Record<string, ResearchBot> = {};
    for (const b of snapshot?.bots ?? []) map[b.id] = b;
    return map;
  }, [snapshot]);

  const availableSeats = useMemo(() => {
    const list: ResearchBot[] = [];
    for (const id of seatIds) {
      const bot = botsById[id];
      if (bot) list.push(bot);
    }
    if (list.length === 0 && snapshot?.bots?.length) {
      const butler = botsById[DEFAULT_BOT_ID] ?? snapshot.bots.find((b) => !b.hidden) ?? snapshot.bots[0];
      if (butler) list.push(butler);
    }
    return list;
  }, [seatIds, botsById, snapshot]);

  const visibleCount = Math.max(1, availableSeats.length);
  const expanded = Boolean(activeBotId);
  const activeBot = activeBotId ? botsById[activeBotId] ?? availableSeats[0] : undefined;
  const activeIndex = useMemo(() => {
    if (!activeBot) return 0;
    const idx = availableSeats.findIndex((b) => b.id === activeBot.id);
    return idx >= 0 ? idx : 0;
  }, [availableSeats, activeBot]);

  const activePartId = activeBot ? resolveBotPartId(activeBot, selectedPartByBot[activeBot.id]) : 'main';
  const activeSessionKey = activeBot ? buildSessionKey('bot', activeBot.id, activePartId) : '';

  const slashCommands = useSlashCommands({
    botMcpServerIds: activeBot?.mcpServerIds,
    botSkillIds: activeBot?.skillIds,
    enabled: Boolean(activeBot),
  });

  const resizeDockInput = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(104, el.scrollHeight)}px`;
  }, []);

  const slashMenu = useSlashMenuController({
    commands: slashCommands,
    value: draft,
    setValue: setDraft,
    textareaRef: inputRef,
    onInserted: resizeDockInput,
  });

  useEffect(() => {
    slashMenu.close();
  }, [activeBotId, slashMenu.close]);

  useEffect(() => {
    if (!slashMenu.open) return;
    const onDown = (e: MouseEvent) => {
      if (composerWrapRef.current && !composerWrapRef.current.contains(e.target as Node)) {
        slashMenu.close();
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [slashMenu.open, slashMenu.close]);

  const activeMessages = useMemo(() => {
    if (!activeSessionKey) return [];
    const base = messagesBySession[activeSessionKey] ?? [];
    const live = Object.values(streams).filter((s) => s.sessionKey === activeSessionKey);
    if (live.length === 0) return base;
    const next = [...base];
    for (const st of live) {
      const idx = next.findIndex((m) => m.id === st.messageId);
      const curMsg = idx >= 0 ? next[idx] : undefined;
      if (curMsg) {
        if (curMsg.status === 'streaming') {
          next[idx] = { ...curMsg, content: st.content };
        }
      } else {
        next.push({
          id: st.messageId,
          seq: Number.MAX_SAFE_INTEGER,
          chatKind: 'bot',
          chatId: activeBot?.id || DEFAULT_BOT_ID,
          partId: activePartId,
          senderKind: 'bot',
          senderId: st.botId || activeBot?.id,
          senderName: activeBot?.name,
          content: st.content,
          status: 'streaming',
          createdAt: new Date().toISOString(),
        });
      }
    }
    return next;
  }, [messagesBySession, streams, activeSessionKey, activeBot, activePartId]);

  const activeBotActivity = useMemo<ResearchBotActivity | undefined>(() => {
    if (!activeBot || !snapshot?.activities) return undefined;
    return snapshot.activities.find(
      (a) => a.botId === activeBot.id && a.state === 'work' && (!a.chatId || a.chatId === activeBot.id),
    );
  }, [snapshot, activeBot]);

  const isWorking = Boolean(
    activeBotActivity ||
      activeMessages.some((m) => m.status === 'streaming') ||
      Object.values(streams).some((s) => s.sessionKey === activeSessionKey),
  );

  // Dimensions of the SVG coordinate stage
  const stageW = expanded ? EXPANDED_WINDOW_W : pickerOpen ? PICKER_WINDOW_W : COLLAPSED_WINDOW_W;
  const stageH = expanded ? EXPANDED_WINDOW_H : pickerOpen ? Math.max(300, collapsedWindowHeight(visibleCount)) : collapsedWindowHeight(visibleCount);

  // Sync window size & expanded flag with native Rust host
  useEffect(() => {
    document.documentElement.classList.add('readx-dock-window');
    if (!bridge) return;
    bridge.resize(stageW, stageH, expanded);
  }, [bridge, stageW, stageH, expanded]);

  // Tell native host our ready state & initial pinned / theme / seats
  useEffect(() => {
    const applyIncomingSeats = (incoming: unknown) => {
      if (!Array.isArray(incoming)) return;
      const clean = Array.from(
        new Set(incoming.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)),
      );
      if (clean.length > 0) {
        saveSeatIds(clean);
        setSeatIds(clean);
      }
    };
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === SEATS_STORAGE_KEY) {
        setSeatIds(loadSeatIds());
      }
    };
    window.addEventListener('storage', onStorage);
    if (!bridge) return () => window.removeEventListener('storage', onStorage);
    bridge.setPinned(pinned);
    const offTheme = bridge.onTheme((t) => {
      setTheme(t === 'dark' ? 'dark' : 'light');
    });
    const offSeats = bridge.onSeats ? bridge.onSeats(applyIncomingSeats) : undefined;
    const offCmd = bridge.onCommand((rawCmd) => {
      const cmd = rawCmd as { type?: string; botId?: string; draft?: string; autoSend?: boolean };
      if (cmd?.type === 'collapse') {
        setActiveBotId(null);
        setThreadMenuOpen(false);
        setMoreMenuOpen(false);
        setPickerOpen(false);
      } else if (cmd?.type === 'open-chat') {
        const targetBot = (cmd.botId || DEFAULT_BOT_ID).trim() || DEFAULT_BOT_ID;
        setSeatIds((prev) => {
          if (prev.includes(targetBot)) return prev;
          const next = [targetBot, ...prev];
          saveSeatIds(next);
          return next;
        });
        setPickerOpen(false);
        setThreadMenuOpen(false);
        setMoreMenuOpen(false);
        setActiveBotId(targetBot);
        const incomingDraft = (cmd.draft || '').trim();
        if (incomingDraft) {
          if (cmd.autoSend) {
            const botObj = snapshotRef.current?.bots?.find((b) => b.id === targetBot);
            const pid = resolveBotPartId(botObj, selectedPartRef.current[targetBot] || '');
            const sk = buildSessionKey('bot', targetBot, pid);
            void api
              .researchbotSendMessage({
                chatKind: 'bot',
                chatId: targetBot,
                partId: pid,
                text: incomingDraft,
              })
              .then((res) => {
                if (res?.message) {
                  setMessagesBySession((prev) => ({
                    ...prev,
                    [sk]: mergeMessages(prev[sk] ?? [], [res.message]),
                  }));
                }
              })
              .catch(() => {
                setDraft(incomingDraft);
              });
          } else {
            setDraft(incomingDraft);
            window.setTimeout(() => {
              inputRef.current?.focus();
            }, 140);
          }
        }
      }
    });
    bridge.ready();
    void bridge.getSettings().then((st) => {
      if (st?.seats) applyIncomingSeats(st.seats);
      if (st?.theme === 'dark' || st?.theme === 'light') setTheme(st.theme);
    });
    return () => {
      window.removeEventListener('storage', onStorage);
      offTheme();
      offSeats?.();
      offCmd();
    };
  }, [bridge]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  // Load initial roster snapshot
  const refreshSnapshot = useCallback(async () => {
    try {
      const snap = await api.researchbotState();
      snapshotRef.current = snap;
      setSnapshot(snap);
      return snap;
    } catch {
      return null;
    }
  }, []);

  const loadMessages = useCallback(async (botId: string, explicitPartId = '') => {
    const bot = snapshotRef.current?.bots?.find((b) => b.id === botId);
    const partId = resolveBotPartId(bot, explicitPartId || selectedPartRef.current[botId] || '');
    const sk = buildSessionKey('bot', botId, partId);
    try {
      const res = await api.researchbotMessages('bot', botId, partId);
      const list = res.messages ?? [];
      setMessagesBySession((prev) => ({
        ...prev,
        [sk]: mergeMessages(prev[sk] ?? [], list),
      }));
    } catch {
      /* ignore transient fetch failure */
    }
  }, []);

  useEffect(() => {
    void refreshSnapshot();
  }, [refreshSnapshot]);

  // Load messages whenever active bot or thread changes
  useEffect(() => {
    if (!activeBotId) return;
    setErrorText('');
    void loadMessages(activeBotId, activePartId);
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
    }, 120);
    return () => window.clearTimeout(timer);
  }, [activeBotId, activePartId, loadMessages]);

  // Auto-scroll to bottom on new messages / streaming chunks / timeline segments
  useEffect(() => {
    if (!expanded) return;
    messagesEndRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
  }, [
    expanded,
    activeMessages.length,
    activeMessages[activeMessages.length - 1]?.content?.length,
    activeMessages[activeMessages.length - 1]?.timeline?.length,
  ]);

  // Real-time SSE subscription for live streaming, activity dots & roster updates
  useEffect(() => {
    let disposed = false;
    let ac = new AbortController();
    let retryTimer: number | null = null;

    const connectLoop = async () => {
      while (!disposed) {
        ac = new AbortController();
        try {
          await api.researchbotSubscribe(
            (ev) => {
              if (typeof ev.seq === 'number' && ev.seq > 0) cursorRef.current.after = ev.seq;
              if (ev.bootId) cursorRef.current.boot = ev.bootId;

              if (ev.type === 'resync_required') {
                void refreshSnapshot();
                const cur = activeBotIdRef.current;
                if (cur) void loadMessages(cur);
                return;
              }
              if (ev.type === 'roster' && ev.payload) {
                const nextSnap = ev.payload as DSRosterSnapshot;
                snapshotRef.current = nextSnap;
                setSnapshot(nextSnap);
                return;
              }
              if (ev.type === 'activity' && ev.payload) {
                const act = ev.payload as ResearchBotActivity;
                setSnapshot((prev) => {
                  if (!prev) return prev;
                  const rest = prev.activities.filter((a) => {
                    if (act.runId && a.runId) return a.runId !== act.runId;
                    if (act.sessionKey && a.sessionKey) return !(a.botId === act.botId && a.sessionKey === act.sessionKey);
                    return !(a.botId === act.botId && a.chatId === act.chatId);
                  });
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
                  chatKind?: string;
                  chatId?: string;
                  partId?: string;
                  runId?: string;
                  botId?: string;
                };
                if (p.messageId && p.delta) {
                  const sk =
                    p.sessionKey ||
                    ev.sessionKey ||
                    (p.chatKind && p.chatId
                      ? buildSessionKey(p.chatKind === 'group' ? 'group' : 'bot', p.chatId, p.partId)
                      : '');
                  const rKey = p.runId || ev.runId || p.messageId;
                  const prev = streamCacheRef.current[rKey];
                  streamCacheRef.current[rKey] = {
                    sessionKey: sk || prev?.sessionKey || '',
                    messageId: p.messageId,
                    botId: p.botId || ev.botId || prev?.botId,
                    content: (prev?.content ?? '') + p.delta,
                  };
                  if (flushTimerRef.current === null) {
                    flushTimerRef.current = window.requestAnimationFrame(() => {
                      flushTimerRef.current = null;
                      setStreams({ ...streamCacheRef.current });
                    });
                  }
                }
                return;
              }
              if (ev.type === 'messages.truncated' && ev.payload) {
                const p = ev.payload as {
                  chatKind?: string;
                  chatId?: string;
                  partId?: string;
                  afterSeq?: number;
                };
                if (p.chatKind === 'bot' && p.chatId && typeof p.afterSeq === 'number') {
                  const sk = buildSessionKey('bot', p.chatId, p.partId);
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
                if (msg.chatKind !== 'bot') return;
                const sk = buildSessionKey(msg.chatKind, msg.chatId, msg.partId);
                if (msg.status !== 'streaming') {
                  let changed = false;
                  for (const [k, v] of Object.entries(streamCacheRef.current)) {
                    if (v.messageId === msg.id) {
                      delete streamCacheRef.current[k];
                      changed = true;
                    }
                  }
                  if (changed) setStreams({ ...streamCacheRef.current });
                }
                setMessagesBySession((prev) => ({
                  ...prev,
                  [sk]: mergeMessages(prev[sk] ?? [], [msg]),
                }));
              }
            },
            ac.signal,
            cursorRef.current.after > 0 ? cursorRef.current : undefined,
          );
        } catch {
          if (disposed || ac.signal.aborted) break;
          await new Promise<void>((resolve) => {
            retryTimer = window.setTimeout(resolve, 3000);
          });
        }
      }
    };

    void connectLoop();
    return () => {
      disposed = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      if (flushTimerRef.current !== null) window.cancelAnimationFrame(flushTimerRef.current);
      ac.abort();
    };
  }, [refreshSnapshot, loadMessages]);

  // Close menus on outside click / Escape
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (slashMenu.open) {
          slashMenu.close();
        } else if (threadMenuOpen || moreMenuOpen || pickerOpen) {
          setThreadMenuOpen(false);
          setMoreMenuOpen(false);
          setPickerOpen(false);
        } else if (activeBotId) {
          setActiveBotId(null);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [slashMenu.open, slashMenu.close, threadMenuOpen, moreMenuOpen, pickerOpen, activeBotId]);

  const handleToggleSeat = (botId: string) => {
    setPickerOpen(false);
    setThreadMenuOpen(false);
    setMoreMenuOpen(false);
    if (activeBotId === botId) {
      setActiveBotId(null);
    } else {
      setActiveBotId(botId);
    }
  };

  const handleTogglePin = () => {
    setPinned((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(PINNED_STORAGE_KEY, next ? '1' : '0');
      } catch {
        /* ignore */
      }
      bridge?.setPinned(next);
      return next;
    });
  };

  const handleDockImportFiles = async (files: FileList | File[] | null) => {
    if (!files || files.length === 0 || importingPaper) return;
    const picked = Array.from(files);
    setErrorText('');
    setImportingPaper(true);
    try {
      const added: DSMessageAttachment[] = [];
      for (const file of picked) {
        if (
          /\.(pdf|epub)$/i.test(file.name) ||
          file.type === 'application/pdf' ||
          file.type === 'application/epub+zip'
        ) {
          const res = await api.upload([file]);
          const first = res.results?.[0];
          if (!first || first.error || !first.document?.key) {
            throw new Error(first?.error || `导入本地论文失败：${file.name}`);
          }
          added.push({
            name: first.document.title || file.name.replace(/\.(pdf|epub)$/i, ''),
            kind: 'paper',
            refId: first.document.key,
            excerpt: `论文 key=${first.document.key}（可使用 read_library_paper 读取全文）`,
          });
        } else {
          throw new Error('此处仅支持选择本地 PDF 或 EPUB 论文文件');
        }
      }
      if (added.length > 0) {
        setDockAttachments((prev) => {
          const next = [...prev];
          for (const item of added) {
            if (!next.some((x) => x.kind === 'paper' && x.refId === item.refId)) {
              next.push(item);
            }
          }
          return next;
        });
      }
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : '导入本地论文失败');
    } finally {
      setImportingPaper(false);
      inputRef.current?.focus();
    }
  };

  const handleSend = async () => {
    const text = draft.trim();
    if ((!text && dockAttachments.length === 0) || !activeBot || sending || importingPaper) return;
    const quoted = replyTarget;
    const pendingAtts = [...dockAttachments];
    slashMenu.close();
    setDraft('');
    setDockAttachments([]);
    setReplyTarget(null);
    setErrorText('');
    setSending(true);
    try {
      const mergedAtts: DSMessageAttachment[] = [
        ...(quoted?.excerpt
          ? [{ name: quoted.senderName, kind: 'quote' as const, refId: quoted.msgId, excerpt: quoted.excerpt }]
          : []),
        ...pendingAtts,
      ];
      const res = await api.researchbotSendMessage({
        chatKind: 'bot',
        chatId: activeBot.id,
        partId: activePartId,
        text,
        replyToMsgId: quoted?.msgId,
        replyQuote: quoted?.excerpt,
        attachments: mergedAtts.length > 0 ? mergedAtts : undefined,
      });
      if (res?.message) {
        setMessagesBySession((prev) => ({
          ...prev,
          [activeSessionKey]: mergeMessages(prev[activeSessionKey] ?? [], [res.message]),
        }));
      }
    } catch (err) {
      setDraft(text);
      if (pendingAtts.length > 0) setDockAttachments(pendingAtts);
      setErrorText(err instanceof Error ? err.message : '发送失败，请检查模型设置');
    } finally {
      setSending(false);
      inputRef.current?.focus();
    }
  };

  const handleCopyDockMessage = async (msg: DSMessage) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(msg.content);
      } else {
        throw new Error('clipboard unavailable');
      }
    } catch {
      const ta = document.createElement('textarea');
      ta.value = msg.content;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch { /* ignore */ }
      document.body.removeChild(ta);
    }
    setCopyFeedbackId(msg.id);
    window.setTimeout(() => {
      setCopyFeedbackId((cur) => (cur === msg.id ? null : cur));
    }, 1600);
  };

  const handleQuoteDockMessage = (msg: DSMessage, excerpt?: string) => {
    setReplyTarget({
      msgId: msg.id,
      senderName: msg.senderName || (msg.senderKind === 'bot' ? activeBot?.name || '智能体' : '用户'),
      excerpt: (excerpt ?? msg.content).trim(),
    });
    setDockSelectionPill(null);
    window.getSelection()?.removeAllRanges();
    window.setTimeout(() => inputRef.current?.focus(), 20);
  };

  const handleDockSelectionCheck = () => {
    window.requestAnimationFrame(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        setDockSelectionPill(null);
        return;
      }
      const selected = sel.toString().trim();
      if (!selected) {
        setDockSelectionPill(null);
        return;
      }
      const anchor = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement;
      if (!anchor || !anchor.closest('.rx-dock-messages') || anchor.closest('textarea, input, .rx-dock-editor')) {
        setDockSelectionPill(null);
        return;
      }
      const rowEl = anchor.closest('[data-dock-msg-id]') as HTMLElement | null;
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      setDockSelectionPill({
        text: selected,
        msgId: rowEl?.dataset.dockMsgId,
        senderName: rowEl?.dataset.dockSenderName,
        top: Math.min(window.innerHeight - 48, rect.bottom + 6),
        left: Math.max(12, Math.min(window.innerWidth - 130, rect.right - 60)),
      });
    });
  };

  const handleJumpDockMessage = (id: string) => {
    const el = document.getElementById(`rx-dock-msg-${id}`);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setHighlightedMsgId(id);
    window.setTimeout(() => {
      setHighlightedMsgId((cur) => (cur === id ? null : cur));
    }, 1600);
  };

  const handleSubmitDockEdit = async (msg: DSMessage, regenerate: boolean) => {
    const nextText = editingDraft.trim();
    if (!nextText || editingBusy) return;
    setEditingBusy(true);
    setErrorText('');
    try {
      const res = await api.researchbotEditMessage(msg.id, { text: nextText, regenerate });
      if (res?.message) {
        const updated = res.message;
        const cutoff = typeof res.truncatedAfterSeq === 'number' ? res.truncatedAfterSeq : null;
        setMessagesBySession((prev) => {
          const base = prev[activeSessionKey] ?? [];
          const pruned = cutoff !== null ? base.filter((m) => m.seq <= cutoff) : base;
          return {
            ...prev,
            [activeSessionKey]: mergeMessages(pruned, [updated]),
          };
        });
      }
      setEditingMsgId(null);
      setEditingDraft('');
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : '编辑消息失败');
    } finally {
      setEditingBusy(false);
    }
  };

  const handleStop = async () => {
    if (!activeBot || stopping) return;
    setStopping(true);
    try {
      await api.researchbotStopBot(activeBot.id, {
        chatKind: 'bot',
        chatId: activeBot.id,
        partId: activePartId,
      });
    } catch {
      /* ignore */
    } finally {
      setStopping(false);
    }
  };

  const handleNewThread = async () => {
    if (!activeBot) return;
    setThreadMenuOpen(false);
    try {
      const res = await api.researchbotNewPart('bot', activeBot.id, '');
      if (res?.snapshot) {
        snapshotRef.current = res.snapshot;
        setSnapshot(res.snapshot);
      } else {
        await refreshSnapshot();
      }
      if (res?.part?.id) {
        setSelectedPartByBot((prev) => ({ ...prev, [activeBot.id]: res.part!.id }));
      }
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : '新建对话失败');
    }
  };

  const handleOpenInMain = () => {
    setMoreMenuOpen(false);
    const botId = activeBot?.id || DEFAULT_BOT_ID;
    bridge?.focusMain({ action: 'navigate', screen: 'lab', chatId: botId });
  };

  const lastDragScreenYRef = useRef<number>(0);

  const handleToggleSeatInDock = (botId: string) => {
    setSeatIds((prev) => {
      const exists = prev.includes(botId);
      let next: string[];
      if (exists) {
        next = prev.length > 1 ? prev.filter((id) => id !== botId) : prev;
      } else {
        next = [...prev, botId];
      }
      saveSeatIds(next);
      void bridge?.setSeats?.(next);
      return next;
    });
  };

  // Vertical edge dragging via curved bottom handle arc (uses PointerEvent.screenY for macOS/Windows/Linux parity)
  const handleDragPointerDown = (e: React.PointerEvent<SVGPathElement>) => {
    if (e.button !== 0 || !bridge) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    lastDragScreenYRef.current = e.screenY;
    setDragging(true);
    void bridge.beginDragY(e.screenY);
  };

  const handleDragPointerMove = (e: React.PointerEvent<SVGPathElement>) => {
    if (!dragging || !bridge) return;
    lastDragScreenYRef.current = e.screenY;
    if (dragRafRef.current !== null) return;
    dragRafRef.current = window.requestAnimationFrame(() => {
      dragRafRef.current = null;
      void bridge.stepDragY(lastDragScreenYRef.current);
    });
  };

  const handleDragPointerUp = (e: React.PointerEvent<SVGPathElement>) => {
    if (!dragging) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    setDragging(false);
    if (dragRafRef.current !== null) {
      window.cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = null;
    }
    void bridge?.endDragY();
  };

  // Computed SVG paths
  const dPath = dockPath(visibleCount, stageW, stageH);
  const hPath = dockHandlePath(visibleCount, stageW, stageH);
  const rawSeatY = seatCenterY(activeIndex, visibleCount, stageH);
  const neckY = neckCenterInBand(rawSeatY, visibleCount, stageH);
  const nPath = expanded ? neckPath(neckY, stageW, 1) : '';
  const pillTop = dockTopInStage(visibleCount, stageH);
  const pillH = dockHeight(visibleCount);
  const addY = addCenterY(visibleCount, stageH);

  const botParts: DSChatPart[] = activeBot?.parts ?? [];
  const activePartTitle = useMemo(() => {
    const found = botParts.find((p) => p.id === activePartId);
    if (found?.title?.trim()) return found.title.trim();
    return activePartId === 'main' ? '主聊天' : `对话 ${activePartId.slice(-4)}`;
  }, [botParts, activePartId]);

  const dockableBots = useMemo(() => {
    const list = (snapshot?.bots ?? []).filter((b) => !b.hidden);
    // Keep butler first
    return [...list].sort((a, b) => {
      if (a.id === DEFAULT_BOT_ID) return -1;
      if (b.id === DEFAULT_BOT_ID) return 1;
      return (a.name || '').localeCompare(b.name || '');
    });
  }, [snapshot]);

  return (
    <div
      className={`rx-dock-stage ${!isNative ? 'rx-dock-browser-preview' : ''}`}
      data-theme={theme}
      data-dragging={dragging ? 'true' : undefined}
      onMouseDown={() => {
        if (threadMenuOpen) setThreadMenuOpen(false);
        if (moreMenuOpen) setMoreMenuOpen(false);
      }}
    >
      {/* Curved right-edge dock silhouette + gooey metaball neck bridge */}
      <svg
        className="rx-dock-svg"
        width={stageW}
        height={stageH}
        viewBox={`0 0 ${stageW} ${stageH}`}
        aria-hidden="true"
      >
        <path className="rx-dock-shape" d={dPath} />
        {expanded && nPath && <path className="rx-dock-neck" d={nPath} />}
        {isNative && (
          <g className="rx-dock-handle-group">
            <path className="rx-dock-handle-arc" d={hPath} strokeWidth={HANDLE_STROKE} />
            <path
              className="rx-dock-handle-hit"
              d={hPath}
              onPointerDown={handleDragPointerDown}
              onPointerMove={handleDragPointerMove}
              onPointerUp={handleDragPointerUp}
              onPointerCancel={handleDragPointerUp}
            />
          </g>
        )}
      </svg>

      {/* Transparent hit shield behind seats so dock pill captures clicks cleanly */}
      <div
        className="rx-dock-rail-hit"
        style={{ top: pillTop, height: pillH }}
        aria-hidden="true"
      />

      {/* Docked Avatar Seats */}
      {availableSeats.map((bot, idx) => {
        const y = seatCenterY(idx, visibleCount, stageH);
        const isActive = activeBot?.id === bot.id && expanded;
        const botWorking = Boolean(
          snapshot?.activities?.some((a) => a.botId === bot.id && a.state === 'work'),
        );
        return (
          <div key={bot.id} className="rx-dock-seat" style={{ top: y }}>
            <button
              type="button"
              className="rx-dock-seat-btn"
              data-active={isActive ? 'true' : undefined}
              title={`${bot.name}${botWorking ? ' · 工作中' : ''}`}
              aria-label={`打开 ${bot.name} 快捷聊天`}
              onClick={() => handleToggleSeat(bot.id)}
            >
              <BotMark bot={bot} size={36} state={botWorking ? 'work' : 'idle'} badge={false} />
              <span
                className={`rx-dock-seat-status ${botWorking ? 'is-work' : ''}`}
                aria-hidden="true"
              />
            </button>
          </div>
        );
      })}

      {/* Add / Manage Seats (+) Button */}
      <div className="rx-dock-seat" style={{ top: addY }}>
        <button
          type="button"
          className="rx-dock-seat-btn rx-dock-add-btn"
          title="添加或管理侧边助手"
          aria-label="添加或管理侧边助手"
          onClick={(e) => {
            e.stopPropagation();
            setThreadMenuOpen(false);
            setMoreMenuOpen(false);
            setPickerOpen((prev) => !prev);
          }}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M12 5v14M5 12h14" />
          </svg>
        </button>
      </div>

      {/* Add/Remove Bot Picker Menu */}
      {pickerOpen && (
        <div
          className="rx-dock-picker-wrap"
          style={{ top: Math.min(stageH - 140, Math.max(140, addY)) }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className="rx-dock-menu" role="menu">
            <div className="rx-dock-menu-label">侧边快捷助手</div>
            {dockableBots.map((bot) => {
              const checked = seatIds.includes(bot.id);
              return (
                <button
                  key={bot.id}
                  type="button"
                  className="rx-dock-menu-item"
                  data-active={checked ? 'true' : undefined}
                  onClick={() => handleToggleSeatInDock(bot.id)}
                >
                  <BotMark bot={bot} size={20} badge={false} />
                  <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {bot.name}
                  </span>
                  <span style={{ opacity: checked ? 1 : 0.25, fontSize: 12 }}>
                    {checked ? '✓' : '+'}
                  </span>
                </button>
              );
            })}
            <div className="rx-dock-menu-sep" />
            <button
              type="button"
              className="rx-dock-menu-item"
              onClick={() => {
                setPickerOpen(false);
                bridge?.setVisible(false);
              }}
            >
              隐藏侧边小窗
            </button>
          </div>
        </div>
      )}

      {/* Pop-out Quick-Chat Panel */}
      {expanded && activeBot && (
        <section
          className="rx-dock-panel"
          aria-label={`${activeBot.name} 快捷聊天`}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <header className="rx-dock-header">
            <div
              className="rx-dock-header-avatar"
              title="在 ReadX Lab 中打开"
              onClick={handleOpenInMain}
            >
              <BotMark bot={activeBot} size={34} state={isWorking ? 'work' : 'idle'} badge={false} />
            </div>

            <div className="rx-dock-title-col">
              <strong className="rx-dock-bot-name">{activeBot.name}</strong>
              <button
                type="button"
                className="rx-dock-thread-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  setMoreMenuOpen(false);
                  setThreadMenuOpen((prev) => !prev);
                }}
              >
                <span className="rx-dock-thread-label">{activePartTitle}</span>
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M6 9l6 6 6-6" />
                </svg>
              </button>
            </div>

            <div className="rx-dock-header-actions">
              <button
                type="button"
                className="rx-dock-icon-btn"
                data-active={pinned ? 'true' : undefined}
                title={pinned ? '已固定（点击取消固定）' : '固定窗口（失焦不自动收起）'}
                aria-label="固定窗口"
                aria-pressed={pinned}
                onClick={handleTogglePin}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill={pinned ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 17v5" />
                  <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
                </svg>
              </button>

              <button
                type="button"
                className="rx-dock-icon-btn"
                title="更多操作"
                aria-label="更多操作"
                onClick={(e) => {
                  e.stopPropagation();
                  setThreadMenuOpen(false);
                  setMoreMenuOpen((prev) => !prev);
                }}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                  <circle cx="5" cy="12" r="1.8" />
                  <circle cx="12" cy="12" r="1.8" />
                  <circle cx="19" cy="12" r="1.8" />
                </svg>
              </button>

              <button
                type="button"
                className="rx-dock-icon-btn"
                title="收起面板 (Esc)"
                aria-label="收起面板"
                onClick={() => {
                  setThreadMenuOpen(false);
                  setMoreMenuOpen(false);
                  setActiveBotId(null);
                }}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <path d="M18 6L6 18M6 6l12 12" />
                </svg>
              </button>
            </div>

            {/* Thread Switcher Dropdown */}
            {threadMenuOpen && (
              <div
                className="rx-dock-menu"
                style={{ top: 54, left: 54 }}
                onMouseDown={(e) => e.stopPropagation()}
              >
                <div className="rx-dock-menu-label">切换对话段</div>
                {(botParts.length > 0 ? botParts : [{ id: 'main', title: '主聊天', createdAt: '' }]).map((part) => (
                  <button
                    key={part.id}
                    type="button"
                    className="rx-dock-menu-item"
                    data-active={part.id === activePartId ? 'true' : undefined}
                    onClick={() => {
                      setSelectedPartByBot((prev) => ({ ...prev, [activeBot.id]: part.id }));
                      setThreadMenuOpen(false);
                    }}
                  >
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {part.title?.trim() || (part.id === 'main' ? '主聊天' : `对话 ${part.id.slice(-4)}`)}
                    </span>
                    {part.id === activePartId && <span style={{ fontSize: 12 }}>✓</span>}
                  </button>
                ))}
                <div className="rx-dock-menu-sep" />
                <button type="button" className="rx-dock-menu-item" onClick={() => void handleNewThread()}>
                  ＋ 新建对话段
                </button>
              </div>
            )}

            {/* More Actions Dropdown */}
            {moreMenuOpen && (
              <div
                className="rx-dock-menu"
                style={{ top: 50, right: 12 }}
                onMouseDown={(e) => e.stopPropagation()}
              >
                <button type="button" className="rx-dock-menu-item" onClick={handleOpenInMain}>
                  在 ReadX Lab 中打开
                </button>
                <button
                  type="button"
                  className="rx-dock-menu-item"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    void loadMessages(activeBot.id, activePartId);
                  }}
                >
                  刷新消息
                </button>
                <button
                  type="button"
                  className="rx-dock-menu-item"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    setTheme((t) => (t === 'dark' ? 'light' : 'dark'));
                  }}
                >
                  切换为{theme === 'dark' ? '浅色' : '深色'}外观
                </button>
                <div className="rx-dock-menu-sep" />
                <button
                  type="button"
                  className="rx-dock-menu-item is-danger"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    setActiveBotId(null);
                    bridge?.setVisible(false);
                  }}
                >
                  隐藏侧边小窗
                </button>
              </div>
            )}
          </header>

          {/* Messages */}
          <div
            className="rx-dock-messages"
            onMouseUp={handleDockSelectionCheck}
            onScroll={() => { if (dockSelectionPill) setDockSelectionPill(null); }}
          >
            {activeMessages.length === 0 ? (
              <div className="rx-dock-empty">
                <BotMark bot={activeBot} size={46} badge={false} />
                <strong>{activeBot.name}</strong>
                <span>
                  {activeBot.id === DEFAULT_BOT_ID
                    ? '全域个人助理已就绪，随时问我日程、邮箱摘要、文献或待办。'
                    : activeBot.role || '随时在这里快速发消息沟通。'}
                </span>
              </div>
            ) : (
              activeMessages.slice(-80).map((msg) => {
                if (msg.senderKind === 'system') {
                  if (!msg.content?.trim()) return null;
                  return (
                    <div key={msg.id} className="rx-dock-meta-sys">
                      {msg.content}
                    </div>
                  );
                }
                const isUser = msg.senderKind === 'user';
                const quoteAtt = (msg.attachments ?? []).find((a) => a.kind === 'quote');
                const fileAtts = (msg.attachments ?? []).filter((a) => a.kind !== 'quote');
                const quotedMsg = (quoteAtt?.refId ? activeMessages.find((m) => m.id === quoteAtt.refId) : undefined)
                  ?? (msg.replyToMsgId ? activeMessages.find((m) => m.id === msg.replyToMsgId) : undefined);
                const quoteAuthor = quoteAtt?.name || quotedMsg?.senderName || (quotedMsg?.senderKind === 'bot' ? activeBot.name : '用户');
                const quoteText = quoteAtt?.excerpt || quotedMsg?.content || '';
                const quoteTargetId = quoteAtt?.refId || quotedMsg?.id;
                const isEditing = isUser && editingMsgId === msg.id;
                return (
                  <div
                    key={msg.id}
                    id={`rx-dock-msg-${msg.id}`}
                    data-dock-msg-id={msg.id}
                    data-dock-sender-name={isUser ? '用户' : activeBot.name}
                    className={`rx-dock-row ${isUser ? 'is-user' : 'is-bot'}${highlightedMsgId === msg.id ? ' is-highlight' : ''}`}
                  >
                    {quoteText ? (
                      <button
                        type="button"
                        className="rx-dock-quote-card"
                        onClick={() => { if (quoteTargetId) handleJumpDockMessage(quoteTargetId); }}
                      >
                        <strong>引用 {quoteAuthor}</strong>
                        <span>{quoteText.replace(/\s+/g, ' ').slice(0, 72)}</span>
                      </button>
                    ) : null}
                    {fileAtts.length > 0 ? (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 4 }}>
                        {fileAtts.map((att, ai) => (
                          <span
                            key={`${att.refId || att.name}-${ai}`}
                            style={{ fontSize: 11, padding: '2px 7px', borderRadius: 8, background: 'rgba(128,128,136,0.14)', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                            title={att.name}
                          >
                            📄 {att.name}
                          </span>
                        ))}
                      </div>
                    ) : null}
                    {isEditing ? (
                      <div className="rx-dock-editor">
                        <textarea
                          className="rx-dock-editor-ta"
                          rows={Math.min(7, Math.max(2, editingDraft.split('\n').length))}
                          value={editingDraft}
                          autoFocus
                          disabled={editingBusy}
                          onChange={(e) => setEditingDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.preventDefault();
                              setEditingMsgId(null);
                              setEditingDraft('');
                            } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                              e.preventDefault();
                              void handleSubmitDockEdit(msg, true);
                            }
                          }}
                        />
                        <div className="rx-dock-editor-actions">
                          <button
                            type="button"
                            className="rx-dock-ed-btn"
                            disabled={editingBusy}
                            onClick={() => { setEditingMsgId(null); setEditingDraft(''); }}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            className="rx-dock-ed-btn"
                            disabled={editingBusy || !editingDraft.trim()}
                            onClick={() => void handleSubmitDockEdit(msg, false)}
                          >
                            仅保存
                          </button>
                          <button
                            type="button"
                            className="rx-dock-ed-btn is-primary"
                            disabled={editingBusy || !editingDraft.trim()}
                            onClick={() => void handleSubmitDockEdit(msg, true)}
                          >
                            {editingBusy ? '发送中…' : '撤回并重发'}
                          </button>
                        </div>
                      </div>
                    ) : isUser ? (
                      <div className="rx-dock-bubble-user">{msg.content}</div>
                    ) : (
                      <div className="rx-dock-bubble-bot">
                        {msg.timeline && msg.timeline.length > 0 ? (
                          <div className="rx-dock-timeline">
                            {msg.timeline.map((seg, si) => {
                              if (seg.kind === 'thinking') {
                                if (!seg.text) return null;
                                const activeThink = msg.status === 'streaming' && Boolean(seg.active);
                                const tl = msg.timeline ?? [];
                                const nextSeg = tl[si + 1];
                                const hasPriorTools = tl.slice(0, si).some((s) => s.kind === 'tools' && Boolean(s.traces?.length));
                                const hasLaterTools = tl.slice(si + 1).some((s) => s.kind === 'tools' && Boolean(s.traces?.length));
                                const dockShape =
                                  nextSeg && nextSeg.kind === 'tools' && nextSeg.traces?.length
                                    ? inferShapeForTraces(nextSeg.traces)
                                    : inferShapeForThinkingText(
                                        seg.text,
                                        hasPriorTools,
                                        !hasLaterTools && msg.status !== 'streaming',
                                      );
                                return (
                                  <details
                                    key={seg.id}
                                    className="rx-dock-think"
                                  >
                                    <summary className="rx-dock-think-sum">
                                      <ThinkingParticleIcon
                                        active={activeThink}
                                        shapeIndex={dockShape}
                                        size={18}
                                      />
                                      <span>{activeThink ? '继续思考中…' : '思考过程'}</span>
                                    </summary>
                                    <SmoothDockThinking text={seg.text} active={activeThink} />
                                  </details>
                                );
                              }
                              if (seg.kind === 'tools') {
                                if (!seg.traces?.length) return null;
                                return (
                                  <div key={seg.id} className="rx-dock-tools">
                                    {seg.traces.map((tc) => (
                                      <span
                                        key={tc.id}
                                        className={`rx-dock-tool-chip is-${tc.status}`}
                                        title={tc.summary || tc.tool}
                                      >
                                        <span className="rx-dock-tool-dot" />
                                        <span>{tc.label || tc.tool}</span>
                                      </span>
                                    ))}
                                  </div>
                                );
                              }
                              const isLiveSeg =
                                msg.status === 'streaming' && si === (msg.timeline?.length ?? 0) - 1;
                              return (
                                <div key={seg.id} className="rx-dock-tl-text">
                                  <DockMarkdown text={seg.text} streaming={isLiveSeg} />
                                </div>
                              );
                            })}
                          </div>
                        ) : msg.content ? (
                          <DockMarkdown text={msg.content} streaming={msg.status === 'streaming'} />
                        ) : msg.status === 'streaming' ? (
                          <span className="rx-dock-dots" aria-label="思考中">
                            <span /><span /><span />
                          </span>
                        ) : null}
                      </div>
                    )}
                    {!isEditing && msg.status !== 'streaming' && msg.content ? (
                      <div className={`rx-dock-msg-actions${copyFeedbackId === msg.id ? ' is-visible' : ''}`}>
                        <button type="button" onClick={() => void handleCopyDockMessage(msg)} title="复制">
                          {copyFeedbackId === msg.id ? '已复制' : '复制'}
                        </button>
                        {isUser ? (
                          <button
                            type="button"
                            title="撤回并编辑重发"
                            onClick={() => {
                              setEditingMsgId(msg.id);
                              setEditingDraft(msg.content);
                            }}
                          >
                            ↩
                          </button>
                        ) : (
                          <button type="button" onClick={() => handleQuoteDockMessage(msg)} title="引用回复">
                            引用
                          </button>
                        )}
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}

            {isWorking && activeMessages[activeMessages.length - 1]?.senderKind === 'user' && (
              <div className="rx-dock-status-line">
                <span className="rx-dock-dots"><span /><span /><span /></span>
                <span>{activeBotActivity?.doing || `${activeBot.name} 思考中…`}</span>
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>

          {errorText && <div className="rx-dock-error">{errorText}</div>}

          {/* Feature #4: 截屏问灵枢预览与快捷模式 */}
          {snipImage ? (
            <div style={{ margin: '0 12px 8px', padding: 8, borderRadius: 12, border: '1px solid rgba(128,128,136,0.24)', background: 'rgba(128,128,136,0.08)', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11.5 }}>
                <strong>已捕获屏幕截图（Alt+Shift+S）</strong>
                <button type="button" style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'inherit' }} onClick={() => setSnipImage(null)}>✕</button>
              </div>
              <img src={`data:image/png;base64,${snipImage}`} alt="截屏预览" style={{ width: '100%', maxHeight: 110, objectFit: 'cover', borderRadius: 8 }} />
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button type="button" className="rx-sp-btn is-primary" style={{ padding: '3px 9px', fontSize: 11 }} disabled={snipBusy} onClick={() => void handleAnalyzeSnip('formula')}>
                  {snipBusy ? '识别中…' : '公式转 LaTeX'}
                </button>
                <button type="button" className="rx-sp-btn" style={{ padding: '3px 9px', fontSize: 11 }} disabled={snipBusy} onClick={() => void handleAnalyzeSnip('chart')}>
                  图表解读
                </button>
                <button type="button" className="rx-sp-btn" style={{ padding: '3px 9px', fontSize: 11 }} disabled={snipBusy} onClick={() => void handleAnalyzeSnip('error')}>
                  报错诊断
                </button>
              </div>
            </div>
          ) : null}

          {dockSelectionPill ? (
            <div
              className="rx-dock-sel-pill"
              style={{ top: dockSelectionPill.top, left: dockSelectionPill.left }}
              onMouseDown={(e) => e.preventDefault()}
            >
              <button
                type="button"
                onClick={() => {
                  setReplyTarget({
                    msgId: dockSelectionPill.msgId,
                    senderName: dockSelectionPill.senderName || activeBot.name,
                    excerpt: dockSelectionPill.text,
                  });
                  setDockSelectionPill(null);
                  window.getSelection()?.removeAllRanges();
                  window.setTimeout(() => inputRef.current?.focus(), 20);
                }}
              >
                引用选段
              </button>
            </div>
          ) : null}

          {/* Pill Composer */}
          <input
            ref={dockPaperInputRef}
            type="file"
            accept=".pdf,.epub,application/pdf,application/epub+zip"
            multiple
            hidden
            onChange={(e) => {
              void handleDockImportFiles(e.target.files);
              e.target.value = '';
            }}
          />
          <div
            className="rx-dock-composer-wrap"
            ref={composerWrapRef}
            style={{ position: 'relative' }}
            onDragOver={(e) => {
              if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
            }}
            onDrop={(e) => {
              if (e.dataTransfer?.files?.length) {
                e.preventDefault();
                void handleDockImportFiles(e.dataTransfer.files);
              }
            }}
          >
            {slashMenu.open ? (
              <SlashCommandMenu
                items={slashMenu.candidates}
                activeIndex={slashMenu.activeIndex}
                tab={slashMenu.tab}
                onTabChange={slashMenu.setTab}
                onSelect={slashMenu.selectItem}
                onHoverIndex={slashMenu.setActiveIndex}
                inline
                compact
              />
            ) : null}
            {replyTarget ? (
              <div className="rx-dock-reply-bar">
                <div className="rx-dock-reply-bar-text">
                  <strong>引用 {replyTarget.senderName}</strong>
                  <span>{replyTarget.excerpt.replace(/\s+/g, ' ').slice(0, 68)}</span>
                </div>
                <button type="button" className="rx-dock-reply-bar-close" onClick={() => setReplyTarget(null)} title="取消引用">
                  ×
                </button>
              </div>
            ) : null}
            {(dockAttachments.length > 0 || importingPaper) ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, padding: '0 4px 6px' }}>
                {dockAttachments.map((att, idx) => (
                  <span
                    key={`${att.refId || att.name}-${idx}`}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, padding: '2px 8px', borderRadius: 999, background: 'rgba(128,128,136,0.14)', maxWidth: '100%' }}
                    title={att.name}
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 180 }}>
                      📄 {att.name}
                    </span>
                    <button
                      type="button"
                      style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'inherit', padding: 0, lineHeight: 1 }}
                      onClick={() => setDockAttachments((prev) => prev.filter((_, i) => i !== idx))}
                      title="移除论文"
                    >
                      ×
                    </button>
                  </span>
                ))}
                {importingPaper ? (
                  <span style={{ fontSize: 11, opacity: 0.72, padding: '2px 6px' }}>正在导入文献库…</span>
                ) : null}
              </div>
            ) : null}
            <div className={`rx-dock-composer ${draft.includes('\n') ? 'is-multiline' : ''}`}>
              <button
                type="button"
                className="rx-dock-send-btn"
                style={{ width: 28, height: 28, opacity: importingPaper ? 0.45 : 0.72, marginRight: 2 }}
                disabled={importingPaper || sending}
                title="导入本地论文 (PDF / EPUB) 到 ReadX 文献库并提问"
                aria-label="导入本地论文"
                onClick={() => dockPaperInputRef.current?.click()}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                  <polyline points="14 2 14 8 20 8" />
                  <line x1="12" y1="18" x2="12" y2="12" />
                  <line x1="9" y1="15" x2="15" y2="15" />
                </svg>
              </button>
              <button
                type="button"
                className="rx-dock-send-btn"
                style={{ width: 28, height: 28, opacity: 0.72, marginRight: 2 }}
                title="截屏问灵枢（全局热键 Alt+Shift+S）"
                aria-label="截屏问灵枢"
                onClick={() => void handleTriggerScreenSnip()}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                  <circle cx="12" cy="13" r="4" />
                </svg>
              </button>
              <textarea
                ref={inputRef}
                className="rx-dock-input"
                rows={1}
                value={draft}
                placeholder={`给 ${activeBot.name} 发消息`}
                onChange={(e) => {
                  const next = e.target.value;
                  setDraft(next);
                  slashMenu.updateFromInput(next, e.target.selectionStart ?? next.length);
                  e.target.style.height = 'auto';
                  e.target.style.height = `${Math.min(104, e.target.scrollHeight)}px`;
                }}
                onCompositionStart={slashMenu.handleCompositionStart}
                onCompositionEnd={(e) => slashMenu.handleCompositionEnd(e.currentTarget)}
                onKeyDown={(e) => {
                  if (slashMenu.handleKeyDown(e)) return;
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
              />
              {isWorking && !draft.trim() && dockAttachments.length === 0 ? (
                <button
                  type="button"
                  className="rx-dock-send-btn is-stop"
                  title="停止生成"
                  aria-label="停止生成"
                  disabled={stopping}
                  onClick={() => void handleStop()}
                >
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor">
                    <rect x="1" y="1" width="8" height="8" rx="1.8" />
                  </svg>
                </button>
              ) : (
                <button
                  type="button"
                  className={`rx-dock-send-btn ${(draft.trim() || dockAttachments.length > 0) && !sending && !importingPaper ? 'is-ready' : ''}`}
                  title="发送 (Enter)"
                  aria-label="发送"
                  disabled={(!draft.trim() && dockAttachments.length === 0) || sending || importingPaper}
                  onClick={() => void handleSend()}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 19V5M5 12l7-7 7 7" />
                  </svg>
                </button>
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
