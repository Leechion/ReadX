import { useEffect, useMemo, useRef, useState } from 'react';
import {
  isDSResearchGroup,
  type ResearchBot,
  type ResearchBotActivity,
  type DSChatKind,
  type DSGroup,
  type DSRosterSnapshot,
  type DSSection,
} from '@cbct/shared';
import { BotMark, RoomCluster } from './CharacterMark';
import { StatusPicker, type StatusValue } from './status-picker/StatusPicker';
import { DropdownPresence } from '../../ui/DropdownMotion';
import { type ActiveChatRef, parseScopedBotChatId } from './useResearchBotStore';

const DIRECT_BOT_CHATS_STORAGE_KEY = 'readx.lab.directBotChats.v1';

function readStoredDirectBots(): string[] {
  try {
    const raw = localStorage.getItem(DIRECT_BOT_CHATS_STORAGE_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
  } catch {
    return [];
  }
}

function writeStoredDirectBots(ids: string[]): void {
  try {
    localStorage.setItem(DIRECT_BOT_CHATS_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    /* ignore storage quota */
  }
}
import { LabElasticResizer, LabThinkingOrb } from './leibox/LabLeiBoxKit';

const BOT_STATUS_META: Record<StatusValue, { label: string; desc: string; color: string }> = {
  online: { label: '空闲', desc: '空闲在线（正常响应私聊 / 群广播 / 定时）', color: '#22d44a' },
  focus: { label: '工作中', desc: '工作 / 专注模式（执行中自动亮黄 · 手动开启则屏蔽群泛广播与定时）', color: '#f7c508' },
  dnd: { label: '下线', desc: '下线勿扰（消息入静默收件箱 · 切回空闲后自动处理）', color: '#ef4444' },
};

function resolveBotStatus(b?: Partial<ResearchBot> | null): StatusValue {
  const s = b?.presenceStatus;
  if (s === 'focus' || s === 'dnd') return s;
  return 'online';
}

function resolveEffectiveBotStatus(b?: Partial<ResearchBot> | null, working = false): StatusValue {
  const s = resolveBotStatus(b);
  if (s === 'dnd') return 'dnd';
  if (working || s === 'focus') return 'focus';
  return 'online';
}

export type SettingsPageId =
  | 'overview'
  | 'general'
  | 'appearance'
  | 'skills'
  | 'mcp'
  | 'models'
  | 'compute'
  | 'bots'
  | 'groups'
  | 'schedules'
  | 'secrets'
  | 'usage'
  | 'about';

export function ReadXBrandIcon({ size = 18 }: { size?: number }) {
  return (
    <img
      src="/icon.svg"
      alt=""
      width={size}
      height={size}
      className="dsb-brand-icon"
      draggable={false}
    />
  );
}

function BotStatusPopoverContent({
  bot,
  status,
  onStatusChange,
}: {
  bot: ResearchBot;
  status: StatusValue;
  onStatusChange: (next: StatusValue) => void;
}) {
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setExpanded(false);
    const id = requestAnimationFrame(() => setExpanded(true));
    return () => cancelAnimationFrame(id);
  }, [bot.id]);

  return (
    <StatusPicker
      key={bot.id}
      status={status}
      open={expanded}
      avatar={<BotMark bot={bot} size={180} main={bot.isMain} badge={false} />}
      height={360}
      onStatusChange={onStatusChange}
    />
  );
}

export function ResearchBotSidebar({
  snapshot,
  botsById,
  activeChat,
  previewsByKey,
  unreadByKey,
  railMode,
  width,
  onChangeBotStatus,
  onToggleRail,
  onResizeWidth,
  onSelectChat,
  onOpenSearch,
  onOpenCreateBot,
  onOpenCreateGroup,
  onOpenSettings,
  onTogglePinBot,
  onTogglePinGroup,
  onNewPart,
  onDeleteBot,
  onDeleteGroup,
}: {
  snapshot: DSRosterSnapshot;
  botsById: Record<string, ResearchBot>;
  activeChat: ActiveChatRef;
  previewsByKey: Record<string, string>;
  unreadByKey: Record<string, boolean>;
  railMode: boolean;
  width: number;
  onChangeBotStatus: (botId: string, next: StatusValue) => void;
  onToggleRail: () => void;
  onResizeWidth: (w: number) => void;
  onSelectChat: (kind: DSChatKind, id: string) => void;
  onOpenSearch: () => void;
  onOpenCreateBot: () => void;
  onOpenCreateGroup: () => void;
  onOpenSettings: (page?: SettingsPageId, targetId?: string) => void;
  onTogglePinBot: (bot: ResearchBot) => void;
  onTogglePinGroup: (group: DSGroup) => void;
  onNewPart: (kind: DSChatKind, id: string) => void;
  onDeleteBot: (bot: ResearchBot) => void;
  onDeleteGroup: (group: DSGroup) => void;
  onToggleSection: (sec: DSSection) => void;
  onSeedResearchTeam?: () => void;
}) {
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [dmPickerOpen, setDmPickerOpen] = useState(false);
  const [directBotIds, setDirectBotIds] = useState<string[]>(readStoredDirectBots);
  const [hiddenDirectBotIds, setHiddenDirectBotIds] = useState<string[]>([]);
  const [selectedTopicId, setSelectedTopicId] = useState<string>('');
  const [confirmDeleteRowId, setConfirmDeleteRowId] = useState<string | null>(null);
  const [confirmCtxDeleteId, setConfirmCtxDeleteId] = useState<string | null>(null);
  const [deletingGroupId, setDeletingGroupId] = useState<string | null>(null);
  const [pickerPopover, setPickerPopover] = useState<{ botId: string; top: number; left: number } | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{
    kind: 'bot' | 'group';
    id: string;
    x: number;
    y: number;
  } | null>(null);
  const lastCtxMenuRef = useRef(ctxMenu);
  if (ctxMenu) lastCtxMenuRef.current = ctxMenu;
  const plusRef = useRef<HTMLDivElement>(null);
  const dmPickerRef = useRef<HTMLDivElement>(null);
  const statusPopoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (plusMenuOpen && plusRef.current && !plusRef.current.contains(e.target as Node)) {
        setPlusMenuOpen(false);
      }
      if (dmPickerOpen && dmPickerRef.current && !dmPickerRef.current.contains(e.target as Node)) {
        setDmPickerOpen(false);
      }
      if (ctxMenu) {
        setCtxMenu(null);
        setConfirmCtxDeleteId(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPlusMenuOpen(false);
        setDmPickerOpen(false);
        setConfirmDeleteRowId(null);
        setConfirmCtxDeleteId(null);
      }
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [plusMenuOpen, dmPickerOpen, ctxMenu]);

  useEffect(() => {
    if (!pickerPopover) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (statusPopoverRef.current?.contains(target) || target?.closest?.('.dsb-bot-status-btn')) {
        return;
      }
      setPickerPopover(null);
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [pickerPopover]);

  const openBotStatusPicker = (botId: string, anchorEl: HTMLButtonElement) => {
    if (pickerPopover?.botId === botId) {
      setPickerPopover(null);
      return;
    }
    const rect = anchorEl.getBoundingClientRect();
    const top = Math.min(Math.max(12, window.innerHeight - 380), Math.max(12, rect.top - 52));
    const left = Math.min(Math.max(12, window.innerWidth - 472), rect.right + 14);
    setPickerPopover({ botId, top, left });
  };

  const activitiesByBot = useMemo<Record<string, ResearchBotActivity[]>>(() => {
    const m: Record<string, ResearchBotActivity[]> = {};
    for (const a of snapshot.activities ?? []) {
      (m[a.botId] ??= []).push(a);
    }
    return m;
  }, [snapshot.activities]);

  const mainBot = snapshot.bots.find((b) => b.id === (snapshot.mainBotIds?.[0] ?? 'chief')) ?? snapshot.bots.find((b) => b.isMain) ?? snapshot.bots[0];
  const groups = useMemo(() => snapshot.groups.filter((g) => !g.hidden), [snapshot.groups]);

  useEffect(() => {
    if (groups.length === 0) {
      if (selectedTopicId) setSelectedTopicId('');
      if (confirmDeleteRowId) setConfirmDeleteRowId(null);
      return;
    }
    if (activeChat.kind === 'group' && groups.some((g) => g.id === activeChat.id)) {
      setSelectedTopicId(activeChat.id);
      return;
    }
    if (activeChat.kind === 'bot') {
      const { groupId } = parseScopedBotChatId(activeChat.id);
      if (groupId && groups.some((g) => g.id === groupId)) {
        setSelectedTopicId(groupId);
        return;
      }
    }
    if (!selectedTopicId || !groups.some((g) => g.id === selectedTopicId)) {
      const preferred = groups.find((g) => isDSResearchGroup(g, botsById)) ?? groups[0];
      if (preferred) setSelectedTopicId(preferred.id);
    }
  }, [activeChat.kind, activeChat.id, groups, selectedTopicId, confirmDeleteRowId, botsById]);

  const executeDeleteGroup = async (g: DSGroup) => {
    if (deletingGroupId) return;
    setDeletingGroupId(g.id);
    try {
      await onDeleteGroup(g);
      setConfirmDeleteRowId(null);
      setConfirmCtxDeleteId(null);
    } finally {
      setDeletingGroupId(null);
    }
  };

  const currentTopic = useMemo<DSGroup | null>(() => {
    if (groups.length === 0) return null;
    return groups.find((g) => g.id === selectedTopicId) ?? groups[0] ?? null;
  }, [groups, selectedTopicId]);

  const butlerBot = useMemo<ResearchBot | null>(() => {
    return botsById['butler'] ?? snapshot.bots.find((b) => b.id === 'butler') ?? null;
  }, [botsById, snapshot.bots]);

  const availableDmBots = useMemo<ResearchBot[]>(
    () => snapshot.bots.filter((b) => !b.hidden && b.id !== 'butler'),
    [snapshot.bots],
  );

  // Auto-record any standalone Bot DM (bare botId without groupId:: prefix) when opened
  useEffect(() => {
    if (activeChat.kind === 'bot' && !activeChat.id.includes('::') && activeChat.id !== 'butler') {
      const bid = activeChat.id;
      setHiddenDirectBotIds((prev) => (prev.includes(bid) ? prev.filter((x) => x !== bid) : prev));
      setDirectBotIds((prev) => {
        if (prev.includes(bid)) return prev;
        const next = [bid, ...prev];
        writeStoredDirectBots(next);
        return next;
      });
    }
  }, [activeChat.kind, activeChat.id]);

  const openDirectBotChat = (botId: string) => {
    setDmPickerOpen(false);
    setPlusMenuOpen(false);
    if (botId !== 'butler') {
      setHiddenDirectBotIds((prev) => prev.filter((x) => x !== botId));
      setDirectBotIds((prev) => {
        const next = [botId, ...prev.filter((x) => x !== botId)];
        writeStoredDirectBots(next);
        return next;
      });
    }
    onSelectChat('bot', botId);
  };

  const removeDirectBotChat = (botId: string) => {
    setDirectBotIds((prev) => {
      const next = prev.filter((x) => x !== botId);
      writeStoredDirectBots(next);
      return next;
    });
    setHiddenDirectBotIds((prev) => (prev.includes(botId) ? prev : [...prev, botId]));
    if (activeChat.kind === 'bot' && activeChat.id === botId) {
      if (groups[0]) {
        onSelectChat('group', groups[0].id);
      } else if (butlerBot) {
        onSelectChat('bot', butlerBot.id);
      }
    }
  };

  const directChatBots = useMemo<ResearchBot[]>(() => {
    const hiddenSet = new Set(hiddenDirectBotIds);
    const idOrder: string[] = [];
    const add = (id: string) => {
      if (!id || id === 'butler' || hiddenSet.has(id) || idOrder.includes(id)) return;
      if (botsById[id] && !botsById[id]!.hidden) idOrder.push(id);
    };
    if (activeChat.kind === 'bot' && !activeChat.id.includes('::')) {
      add(activeChat.id);
    }
    for (const id of directBotIds) add(id);
    for (const b of availableDmBots) {
      const bareKey = `bot:${b.id}`;
      const hasStandaloneActivity = (activitiesByBot[b.id] ?? []).some(
        (a) => !a.roomId && a.chatId === b.id,
      );
      if (unreadByKey[bareKey] || hasStandaloneActivity) {
        add(b.id);
      }
    }
    return idOrder
      .map((id) => botsById[id])
      .filter((b): b is ResearchBot => Boolean(b));
  }, [
    activeChat.kind,
    activeChat.id,
    directBotIds,
    hiddenDirectBotIds,
    availableDmBots,
    botsById,
    unreadByKey,
    activitiesByBot,
  ]);

  useEffect(() => {
    const onOpenChat = (ev: Event) => {
      const detail = (ev as CustomEvent<{ kind?: 'bot' | 'group'; id?: string; prefill?: string }>).detail;
      if (detail?.id) {
        onSelectChat(detail.kind ?? 'bot', detail.id);
      }
    };
    window.addEventListener('readx:open-lab-chat', onOpenChat);
    return () => window.removeEventListener('readx:open-lab-chat', onOpenChat);
  }, [onSelectChat]);

  const activeSkillCount = (snapshot.installedSkills ?? []).filter((sk) => sk.enabled).length;

  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || railMode) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    const onMove = (ev: PointerEvent) => {
      const next = Math.max(236, Math.min(360, startW + (ev.clientX - startX)));
      onResizeWidth(next);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const renderGroupRow = (g: DSGroup) => {
    const selected = activeChat.kind === 'group' && activeChat.id === g.id;
    const unread = Boolean(unreadByKey[`group:${g.id}`]);
    const workingMember = (snapshot.activities ?? []).find(
      (a) => a.roomId === g.id && a.state === 'work',
    );
    const isRes = isDSResearchGroup(g, botsById);
    const stageBadge = (() => {
      if (!isRes) return '';
      switch (g.pipelineStage) {
        case 'topic_scoping':
          return '1/6';
        case 'literature_survey':
          return '2/6';
        case 'hypothesis_ideation':
          return '3/6';
        case 'experiment_plan':
        case 'experiment_exec':
          return '4/6';
        case 'result_synthesis':
          return '5/6';
        case 'manuscript_draft':
          return '6/6';
        case 'completed':
          return '✓';
        default:
          return '1/6';
      }
    })();

    const confirmingRow = !railMode && confirmDeleteRowId === g.id;
    const isDeleting = deletingGroupId === g.id;

    return (
      <div key={g.id} className="dsb-group-row-wrap">
        <button
          type="button"
          className="bt-row dsb-topic-group-row"
          aria-current={selected ? 'page' : undefined}
          title={railMode ? g.name : undefined}
          onClick={() => onSelectChat('group', g.id)}
          onContextMenu={(e) => {
            e.preventDefault();
            setConfirmCtxDeleteId(null);
            setCtxMenu({ kind: 'group', id: g.id, x: e.clientX, y: e.clientY });
          }}
        >
          <RoomCluster group={g} botsById={botsById} size={railMode ? 36 : 36} />
          {!railMode && (
            <span className="bt-row-body">
              <span className="bt-row-name">
                <span className="bt-row-title">{g.name}</span>
                <span className="dsb-group-pill-tag">群聊</span>
                {stageBadge && <span className="dsb-stage-mini-badge">{stageBadge}</span>}
                {workingMember && <LabThinkingOrb state="working" size={20} />}
                {g.pinned && <span className="bt-pin-dot" title="已置顶" />}
              </span>
            </span>
          )}
          {unread && !selected ? <span className={railMode ? 'bt-dot' : 'bt-unread'} /> : null}
        </button>
        {!railMode && (
          <button
            type="button"
            className={`dsb-group-row-del-btn ${confirmingRow ? 'is-active' : ''}`}
            title="删除当前课题群"
            aria-label={`删除课题群 ${g.name}`}
            onClick={(e) => {
              e.stopPropagation();
              setConfirmDeleteRowId((prev) => (prev === g.id ? null : g.id));
            }}
          >
            <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M2.8 4.2h10.4M6.2 4.2V2.9c0-.4.3-.7.7-.7h2.2c.4 0 .7.3.7.7v1.3M4.3 4.2l.6 8.6c.04.6.54 1 1.14 1h3.92c.6 0 1.1-.4 1.14-1l.6-8.6" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M6.7 7v4.2M9.3 7v4.2" strokeLinecap="round" />
            </svg>
          </button>
        )}
        {confirmingRow && (
          <div className="dsb-group-del-inline" role="alertdialog" aria-label="确认删除课题群">
            <div className="dsb-group-del-inline-text">
              确认删除课题群「{g.name}」？
              <small>仅移除该群对话与实验记录，本地或远端绑定的代码仓不会被删除。</small>
            </div>
            <div className="dsb-group-del-inline-actions">
              <button
                type="button"
                className="dsb-del-cancel-btn"
                disabled={isDeleting}
                onClick={() => setConfirmDeleteRowId(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="dsb-del-confirm-btn"
                disabled={isDeleting}
                onClick={() => void executeDeleteGroup(g)}
              >
                {isDeleting ? '删除中…' : '确认删除'}
              </button>
            </div>
          </div>
        )}
      </div>
    );
  };

  const renderBotRow = (b: ResearchBot) => {
    const memberChatId = b.id;
    const selected = activeChat.kind === 'bot' && activeChat.id === memberChatId;
    const unread = Boolean(unreadByKey[`bot:${memberChatId}`]);
    const botActs = activitiesByBot[b.id] ?? [];
    const scopedActs = botActs.filter((a) => !a.roomId || a.chatId === memberChatId);
    const anyWorking = scopedActs.find((a) => a.state === 'work');
    const anyAsk = scopedActs.find((a) => a.state === 'ask');
    const botWorks = (snapshot.works ?? []).filter(
      (w) => w.botId === b.id && !w.roomId,
    );
    const activeWork = botWorks.find((w) => w.status === 'working' || w.status === 'queued' || w.status === 'paused');
    const latestWork = activeWork ?? botWorks[0];
    const markState = anyWorking || activeWork?.status === 'working' ? 'work' : anyAsk || activeWork?.status === 'paused' ? 'alert' : 'idle';

    const progressState: 'working' | 'paused' | 'done' | 'idle' =
      markState === 'work'
        ? 'working'
        : markState === 'alert'
          ? 'paused'
          : latestWork?.status === 'done'
            ? 'done'
            : 'idle';

    const progressLabel =
      progressState === 'working'
        ? '工作中'
        : progressState === 'paused'
          ? '待确认'
          : progressState === 'done'
            ? '已完成'
            : '待命';

    const preview =
      anyWorking
        ? anyWorking.doing || activeWork?.goal || '工作中…'
        : activeWork?.status === 'paused'
          ? activeWork.goal || '等待确认…'
          : previewsByKey[`bot:${memberChatId}`] || latestWork?.goal || b.instructions || b.role || '点击单独对话修正方向';

    const statusVal: StatusValue = resolveBotStatus(b);
    const effectiveStatus: StatusValue = resolveEffectiveBotStatus(b, markState === 'work');
    const statusMeta = BOT_STATUS_META[effectiveStatus];
    const isStatusOpen = pickerPopover?.botId === b.id;
    const effectiveUnread = unread && !selected && statusVal !== 'dnd';

    return (
      <div key={b.id} className={`dsb-bot-row-wrap ${railMode ? 'is-rail' : ''}`}>
        <button
          type="button"
          className={`bt-row dsb-member-row is-${progressState}`}
          aria-current={selected ? 'page' : undefined}
          title={railMode ? `${b.name} (${progressLabel})` : undefined}
          onClick={() => onSelectChat('bot', memberChatId)}
          onContextMenu={(e) => {
            e.preventDefault();
            setCtxMenu({ kind: 'bot', id: b.id, x: e.clientX, y: e.clientY });
          }}
        >
          <BotMark bot={b} size={railMode ? 36 : 36} state={markState} main={b.isMain} />
          {!railMode && (
            <span className="bt-row-body">
              <span className="bt-row-name">
                <span className="bt-row-title">{b.name}</span>
                {b.id === 'runner' ? (
                  <span className="dsb-zero-tok-badge" title="强制零 Token 本地命令执行器">0-TOK</span>
                ) : b.role && b.role !== b.name ? (
                  <span className="bt-tag" title={b.role}>{b.role}</span>
                ) : null}
                <span className={`dsb-member-state-pill is-${progressState}`}>
                  {progressState === 'working' && <LabThinkingOrb state="working" size={20} />}
                  <span>{progressLabel}</span>
                </span>
              </span>
              <span className="bt-row-preview">{preview}</span>
              {progressState === 'working' && (
                <span className="dsb-member-progress-track" aria-hidden="true">
                  <span className="dsb-member-progress-bar" />
                </span>
              )}
            </span>
          )}
          {effectiveUnread ? <span className={railMode ? 'bt-dot' : 'bt-unread'} /> : null}
        </button>
        <button
          type="button"
          className={`dsb-bot-status-btn ${railMode ? 'is-rail-pos' : 'is-row-pos'} ${isStatusOpen ? 'is-open' : ''}`}
          aria-label={`${b.name} 状态：${statusMeta.label}`}
          aria-expanded={isStatusOpen}
          aria-haspopup="dialog"
          title={`${b.name} · ${statusMeta.desc}`}
          onClick={(e) => {
            e.stopPropagation();
            openBotStatusPicker(b.id, e.currentTarget);
          }}
        >
          <span className="dsb-bot-status-dot" style={{ background: statusMeta.color }} />
        </button>
      </div>
    );
  };

  return (
    <aside
      className={`dsb-leftcol ${railMode ? 'is-rail' : ''}`}
      style={{ width: railMode ? '72px' : `${width}px` }}
    >
      <div className="bt-side">
        {/* Top Brand + Controls */}
        {railMode ? (
          <div className="bt-rail-top">
            <button type="button" className="bt-round" onClick={onToggleRail} title="展开侧栏" aria-label="展开侧栏">
              ◧
            </button>
            {!currentTopic && (
              <button
                type="button"
                className="bt-round"
                onClick={onOpenCreateGroup}
                title="新建课题群"
                aria-label="新建课题群"
              >
                +
              </button>
            )}
            <span className="bt-rail-sep" />
          </div>
        ) : (
          <div className="bt-side-top">
            <span
              className="bt-brand"
              onClick={() => (currentTopic ? onSelectChat('group', currentTopic.id) : mainBot && onSelectChat('bot', mainBot.id))}
            >
              <span className="bt-brand-whale">
                <ReadXBrandIcon size={20} />
              </span>
              <span>ReadX Lab</span>
            </span>
            <button
              type="button"
              className="bt-round"
              onClick={onOpenSearch}
              title="搜索对话与设置 (Ctrl+K)"
              aria-label="搜索"
            >
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                <circle cx="7" cy="7" r="4.5" />
                <path d="m10.5 10.5 3 3" strokeLinecap="round" />
              </svg>
            </button>
            <div ref={plusRef} className="dsb-plus-anchor">
              <button
                type="button"
                className="bt-round"
                onClick={() => setPlusMenuOpen((v) => !v)}
                title="新建 Bot 或群聊"
                aria-label="新建"
              >
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
                  <path d="M8 3v10M3 8h10" strokeLinecap="round" />
                </svg>
              </button>
              <DropdownPresence open={plusMenuOpen}>
                {(menuState) => (
                  <div className="bt-menu dsb-plus-menu" role="menu" data-dropdown-state={menuState}>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setPlusMenuOpen(false);
                        setDmPickerOpen(true);
                      }}
                    >
                      <span>发起 Bot 私聊</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setPlusMenuOpen(false);
                        onOpenCreateGroup();
                      }}
                    >
                      <span>新建课题群</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setPlusMenuOpen(false);
                        onOpenCreateBot();
                      }}
                    >
                      <span>创建新 Bot</span>
                    </button>
                  </div>
                )}
              </DropdownPresence>
            </div>
            <button
              type="button"
              className="bt-round"
              onClick={onToggleRail}
              title="收起为图标栏"
              aria-label="收起侧栏"
            >
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
                <rect x="2" y="2.5" width="12" height="11" rx="2" />
                <path d="M6 2.5v11" />
              </svg>
            </button>
          </div>
        )}

        {/* Pinned Personal Butler Agent (灵枢 · 全域助理) */}
        {butlerBot && (
          <div
            style={{
              padding: railMode ? '4px 6px 2px' : '0 0 8px',
            }}
          >
            {!railMode && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 6,
                  minWidth: 0,
                  padding: '2px 4px 8px',
                  fontSize: 11,
                  fontWeight: 600,
                  color: 'var(--color-ink-faint, #71717a)',
                }}
              >
                <span
                  title="个人全域助理 · 后台常驻"
                  style={{
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  个人全域助理
                </span>
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    flexShrink: 0,
                    whiteSpace: 'nowrap',
                  }}
                >
                  <span style={{ fontSize: 10, color: '#10b981', whiteSpace: 'nowrap' }}>● 值守中</span>
                  {typeof window !== 'undefined' && (window as unknown as { __READX_DOCK__?: { setVisible?: (v: boolean) => void } }).__READX_DOCK__?.setVisible && (
                    <button
                      type="button"
                      title="唤出右侧灵枢贴边小窗"
                      onClick={(e) => {
                        e.stopPropagation();
                        (window as unknown as { __READX_DOCK__?: { setVisible?: (v: boolean) => void } }).__READX_DOCK__?.setVisible?.(true);
                      }}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        color: 'var(--color-ink-faint, #71717a)',
                        fontSize: 10,
                        padding: '0 3px',
                        borderRadius: 4,
                        cursor: 'pointer',
                        lineHeight: 1.4,
                        whiteSpace: 'nowrap',
                        flexShrink: 0,
                      }}
                    >
                      小窗
                    </button>
                  )}
                </span>
              </div>
            )}
            <div style={{ marginTop: railMode ? 0 : 2 }}>
              {renderBotRow(butlerBot)}
            </div>
          </div>
        )}

        {/* Scrollable Roster: Group Chats + Standalone Direct Bot Chats only */}
        <div className="bt-list" role="region" aria-label="群聊与私聊列表">
          {!railMode && groups.length > 0 && (
            <div className="dsb-roster-divider">
              <span>课题群聊</span>
              <span>{groups.length}</span>
            </div>
          )}
          {groups.map(renderGroupRow)}

          {!railMode && (
            <div className={`dsb-roster-divider dsb-dm-divider${dmPickerOpen ? ' is-open' : ''}`} ref={dmPickerRef}>
              <span>私聊</span>
              <span className="dsb-dm-divider-right">
                {directChatBots.length > 0 ? <span>{directChatBots.length}</span> : null}
                <button
                  type="button"
                  className="dsb-dm-add-btn"
                  title="选择 Bot 发起单独私聊"
                  aria-label="选择 Bot 发起单独私聊"
                  onClick={() => setDmPickerOpen((v) => !v)}
                >
                  <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                    <path d="M6 2v8M2 6h8" strokeLinecap="round" />
                  </svg>
                </button>
              </span>
              {dmPickerOpen && (
                <div className="bt-menu dsb-dm-picker-menu" role="menu" aria-label="选择私聊 Bot">
                  <div className="dsb-dm-picker-head">选择 Bot 发起私聊</div>
                  {availableDmBots.length === 0 ? (
                    <div className="dsb-dm-picker-empty">暂无可选 Bot</div>
                  ) : (
                    availableDmBots.map((b) => (
                      <button
                        key={b.id}
                        type="button"
                        role="menuitem"
                        className="dsb-dm-picker-item"
                        onClick={() => openDirectBotChat(b.id)}
                      >
                        <BotMark bot={b} size={20} badge={false} />
                        <span className="dsb-dm-picker-name">{b.name}</span>
                        {b.role ? <span className="dsb-dm-picker-role">{b.role}</span> : null}
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>
          )}
          {directChatBots.map(renderBotRow)}

          {!railMode && groups.length === 0 && directChatBots.length === 0 && (
            <div className="dsb-side-empty">
              <button type="button" className="bt-soft bt-soft-sm" onClick={onOpenCreateGroup}>
                + 新建课题群
              </button>
            </div>
          )}
        </div>

        {/* Bottom Footer: ReadX Settings & Research Skills */}
        <div className={`bt-leftcol-foot ${railMode ? 'bt-leftcol-foot-rail' : ''}`}>
          <button
            type="button"
            className="bt-account"
            onClick={() => onOpenSettings('overview')}
            title="ReadX Lab 设置总控台"
            aria-label="ReadX Lab 设置"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
          </button>
          {!railMode && (
            <>
              <button
                type="button"
                className="bt-plugins-btn"
                onClick={() => onOpenSettings('skills')}
                title="科研 Skill 与 GitHub 技能下载"
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" aria-hidden="true">
                  <path d="M6 2.5h4M7 2.5v3.1l-3.4 6a1.3 1.3 0 0 0 1.14 1.9h6.52a1.3 1.3 0 0 0 1.14-1.9L9 5.6V2.5" strokeLinecap="round" strokeLinejoin="round" />
                  <path d="M5.2 9.5h5.6" strokeLinecap="round" />
                </svg>
                <span>Skill</span>
                <span className="dsb-skill-badge">{activeSkillCount}</span>
              </button>
              <button
                type="button"
                className="bt-plugins-btn"
                onClick={() => onOpenSettings('mcp')}
                title="MCP 市场与工具服务器"
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" aria-hidden="true">
                  <rect x="2" y="2.5" width="5" height="5" rx="1.2" />
                  <rect x="9" y="2.5" width="5" height="5" rx="1.2" />
                  <rect x="2" y="9" width="5" height="5" rx="1.2" />
                  <path d="M9.5 11.5h4M11.5 9.5v4" strokeLinecap="round" />
                </svg>
                <span>MCP</span>
              </button>
            </>
          )}
        </div>
      </div>

      {!railMode && (
        <LabElasticResizer
          onPointerDown={startResize}
          onDoubleClick={() => onResizeWidth(264)}
        />
      )}

      {pickerPopover && botsById[pickerPopover.botId] && (() => {
        const popBot = botsById[pickerPopover.botId]!;
        const popActs = activitiesByBot[popBot.id] ?? [];
        const popWorking =
          popActs.some((a) => a.state === 'work') ||
          (snapshot.works ?? []).some((w) => w.botId === popBot.id && w.status === 'working');
        return (
          <div
            ref={statusPopoverRef}
            className="dsb-sidebar-status-popover"
            style={{ top: `${pickerPopover.top}px`, left: `${pickerPopover.left}px` }}
            role="dialog"
            aria-label={`${popBot.name} 头像状态选择器`}
          >
            <BotStatusPopoverContent
              bot={popBot}
              status={resolveEffectiveBotStatus(popBot, popWorking)}
              onStatusChange={(next) => onChangeBotStatus(pickerPopover.botId, next)}
            />
          </div>
        );
      })()}

      {/* Context Menu */}
      <DropdownPresence open={Boolean(ctxMenu)}>
        {(menuState) => {
          const activeCtx = ctxMenu ?? lastCtxMenuRef.current;
          if (!activeCtx) return null;
          return (
            <div
              className="bt-menu dsb-ctx-menu"
              data-dropdown-state={menuState}
              style={{ left: `${activeCtx.x}px`, top: `${activeCtx.y}px`, position: 'fixed', zIndex: 90 }}
              onMouseDown={(e) => e.stopPropagation()}
            >
              {activeCtx.kind === 'bot' && botsById[activeCtx.id] && (() => {
                const b = botsById[activeCtx.id]!;
                return (
                  <>
                    <button type="button" onClick={() => { onTogglePinBot(b); setCtxMenu(null); }}>
                      {b.pinned ? '取消置顶' : '置顶'}
                    </button>
                    {typeof window !== 'undefined' && (window as unknown as { __READX_DOCK__?: { setVisible?: (v: boolean) => void; setSeats?: (s: string[]) => void } }).__READX_DOCK__?.setVisible && (
                      <button
                        type="button"
                        onClick={() => {
                          const dockBridge = (window as unknown as {
                            __READX_DOCK__?: { setVisible?: (v: boolean) => void; setSeats?: (s: string[]) => void };
                          }).__READX_DOCK__;
                          let list = ['butler'];
                          try {
                            const raw = localStorage.getItem('readx.dock.seats');
                            const arr = raw ? JSON.parse(raw) : ['butler'];
                            list = Array.isArray(arr) ? arr.filter((x: unknown): x is string => typeof x === 'string') : ['butler'];
                            if (!list.includes(b.id)) list.push(b.id);
                            localStorage.setItem('readx.dock.seats', JSON.stringify(list));
                          } catch {
                            if (!list.includes(b.id)) list.push(b.id);
                          }
                          dockBridge?.setSeats?.(list);
                          dockBridge?.setVisible?.(true);
                          setCtxMenu(null);
                        }}
                      >
                        添加到侧边小窗
                      </button>
                    )}
                    <button type="button" onClick={() => { onNewPart('bot', b.id); setCtxMenu(null); }}>
                      开启新段 (/new-part)
                    </button>
                    <button type="button" onClick={() => { onOpenSettings('bots', b.id); setCtxMenu(null); }}>
                      编辑设置
                    </button>
                    {b.id !== 'butler' && (
                      <button type="button" onClick={() => { removeDirectBotChat(b.id); setCtxMenu(null); }}>
                        移出私聊列表
                      </button>
                    )}
                    {!b.isMain && (
                      <>
                        <div className="bt-menu-sep" />
                        <button type="button" className="is-danger" onClick={() => { onDeleteBot(b); setCtxMenu(null); }}>
                          删除 Bot
                        </button>
                      </>
                    )}
                  </>
                );
              })()}
              {activeCtx.kind === 'group' && snapshot.groups.find((g) => g.id === activeCtx.id) && (() => {
                const g = snapshot.groups.find((x) => x.id === activeCtx.id)!;
                return (
                  <>
                    <button type="button" onClick={() => { onTogglePinGroup(g); setCtxMenu(null); }}>
                      {g.pinned ? '取消置顶' : '置顶'}
                    </button>
                    <button type="button" onClick={() => { onNewPart('group', g.id); setCtxMenu(null); }}>
                      开启新段 (/new-part)
                    </button>
                    <button type="button" onClick={() => { onOpenSettings('groups', g.id); setCtxMenu(null); }}>
                      课题群设置
                    </button>
                    <div className="bt-menu-sep" />
                    {confirmCtxDeleteId === g.id ? (
                      <button
                        type="button"
                        className="is-danger"
                        disabled={deletingGroupId === g.id}
                        onClick={async () => {
                          await executeDeleteGroup(g);
                          setCtxMenu(null);
                        }}
                      >
                        {deletingGroupId === g.id ? '删除中…' : '确认永久删除课题群'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="is-danger"
                        onClick={() => setConfirmCtxDeleteId(g.id)}
                      >
                        删除课题群
                      </button>
                    )}
                  </>
                );
              })()}
            </div>
          );
        }}
      </DropdownPresence>
    </aside>
  );
}
