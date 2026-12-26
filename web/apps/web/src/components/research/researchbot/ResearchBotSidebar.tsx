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
import { type ActiveChatRef, parseScopedBotChatId, scopedBotChatId } from './useResearchBotStore';
import { LabBorderBeam, LabElasticResizer, LabThinkingOrb } from './leibox/LabLeiBoxKit';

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
  onSeedResearchTeam,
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
  onSeedResearchTeam: () => void;
}) {
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [topicMenuOpen, setTopicMenuOpen] = useState(false);
  const [selectedTopicId, setSelectedTopicId] = useState<string>('');
  const [confirmDeleteMenuId, setConfirmDeleteMenuId] = useState<string | null>(null);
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
  const topicMenuRef = useRef<HTMLDivElement>(null);
  const statusPopoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (plusMenuOpen && plusRef.current && !plusRef.current.contains(e.target as Node)) {
        setPlusMenuOpen(false);
      }
      if (topicMenuOpen && topicMenuRef.current && !topicMenuRef.current.contains(e.target as Node)) {
        setTopicMenuOpen(false);
        setConfirmDeleteMenuId(null);
      }
      if (ctxMenu) {
        setCtxMenu(null);
        setConfirmCtxDeleteId(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setTopicMenuOpen(false);
        setPlusMenuOpen(false);
        setConfirmDeleteMenuId(null);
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
  }, [plusMenuOpen, topicMenuOpen, ctxMenu]);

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
      setConfirmDeleteMenuId(null);
      setConfirmDeleteRowId(null);
      setConfirmCtxDeleteId(null);
      if (groups.length <= 1) {
        setTopicMenuOpen(false);
      }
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

  const topicMembers = useMemo<ResearchBot[]>(() => {
    if (!currentTopic) {
      return snapshot.bots.filter((b) => !b.hidden && b.id !== 'butler');
    }
    const orderedIds = Array.from(
      new Set([
        ...(currentTopic.adminBotId ? [currentTopic.adminBotId] : []),
        ...(currentTopic.members ?? []),
      ]),
    );
    return orderedIds
      .map((id) => botsById[id])
      .filter((b): b is ResearchBot => Boolean(b && !b.hidden && b.id !== 'butler'));
  }, [currentTopic, botsById, snapshot.bots]);

  const stageLabelForGroup = (g: DSGroup): string => {
    if (!isDSResearchGroup(g, botsById)) return `${g.members.length} 成员`;
    if (g.pipelineStage === 'completed') return '已完成';
    const goal = (g.goalStage || '').toLowerCase();
    const total =
      goal === 'ideation' || goal === 'idea' || goal === 'ideas'
        ? 3
        : goal === 'survey' || goal === 'survey_and_plan' || goal === 'plan' || goal === 'experiment_plan'
          ? 4
          : goal === 'experiment_only' || goal === 'full' || goal === 'full_experiment' || goal === 'code' || goal === 'code_and_sanity' || goal === 'result_synthesis'
            ? 5
            : 6;
    switch (g.pipelineStage) {
      case 'topic_scoping': return `1/${total} 立项`;
      case 'literature_survey': return `2/${total} 文献`;
      case 'hypothesis_ideation': return `3/${total} 构思`;
      case 'experiment_plan':
        return total === 4 ? `4/4 方案` : `4/${total} 实验`;
      case 'experiment_exec': return `4/${total} 实验`;
      case 'result_synthesis': return `5/${total} 汇总`;
      case 'manuscript_draft': return `${total}/${total} 初稿`;
      default: return `1/${total} 立项`;
    }
  };

  const activeSkillCount = (snapshot.installedSkills ?? []).filter((sk) => sk.enabled).length;

  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || railMode) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    const onMove = (ev: PointerEvent) => {
      const next = Math.max(210, Math.min(360, startW + (ev.clientX - startX)));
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
    const memberChatId = scopedBotChatId(currentTopic?.id, b.id);
    const selected = activeChat.kind === 'bot' && activeChat.id === memberChatId;
    const unread = Boolean(unreadByKey[`bot:${memberChatId}`]);
    const botActs = activitiesByBot[b.id] ?? [];
    const scopedActs = currentTopic
      ? botActs.filter((a) => a.roomId === currentTopic.id || a.chatId === memberChatId)
      : botActs;
    const anyWorking = scopedActs.find((a) => a.state === 'work');
    const anyAsk = scopedActs.find((a) => a.state === 'ask');
    const botWorks = (snapshot.works ?? []).filter(
      (w) => w.botId === b.id && (currentTopic ? w.roomId === currentTopic.id : !w.roomId),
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
                ) : b.role ? (
                  <span className="bt-tag">{b.role}</span>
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
                        onOpenCreateBot();
                      }}
                    >
                      <span>创建新 Bot</span>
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
                    <div className="bt-menu-sep" />
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setPlusMenuOpen(false);
                        onSeedResearchTeam();
                      }}
                    >
                      <span>一键生成科研实验团队</span>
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
              padding: railMode ? '4px 6px 2px' : '0 10px 8px',
            }}
          >
            {!railMode && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '2px 4px 5px',
                  fontSize: 11,
                  fontWeight: 600,
                  color: 'var(--color-ink-faint, #71717a)',
                }}
              >
                <span>个人全域助理 · 后台常驻</span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ fontSize: 10, color: '#10b981' }}>● 值守中</span>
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
                      }}
                    >
                      小窗
                    </button>
                  )}
                </span>
              </div>
            )}
            {renderBotRow(butlerBot)}
          </div>
        )}

        {/* LeiBox Bouncy Topic Switcher (Non-Glass Solid White) */}
        {!railMode && (() => {
          const isTopicWorking = Boolean(
            currentTopic && (snapshot.activities ?? []).some((a) => a.roomId === currentTopic.id && a.state === 'work'),
          );
          const stackedAvatars = topicMembers;
          const denseAvatarStack = stackedAvatars.length > 3;
          return (
            <div ref={topicMenuRef} className={`dsb-topic-switcher ${topicMenuOpen ? 'is-open' : ''}`}>
              <LabBorderBeam active={isTopicWorking} size="sm" borderRadius={16}>
                <button
                  type="button"
                  className="dsb-topic-trigger"
                  aria-expanded={topicMenuOpen}
                  aria-haspopup="listbox"
                  onClick={() => {
                    if (groups.length === 0) onOpenCreateGroup();
                    else setTopicMenuOpen((v) => !v);
                  }}
                >
                  <span className={`dsb-topic-stack ${denseAvatarStack ? 'is-dense' : ''}`} aria-hidden="true">
                    {stackedAvatars.length > 0 ? (
                      stackedAvatars.map((member, idx) => (
                        <span key={member.id} className="dsb-topic-av" style={{ zIndex: idx + 1 }}>
                          <BotMark
                            bot={member}
                            size={denseAvatarStack ? 16 : 24}
                            badge={false}
                            state={(activitiesByBot[member.id] ?? []).some((a) => a.state === 'work') ? 'work' : 'idle'}
                          />
                        </span>
                      ))
                    ) : (
                      <span className="dsb-topic-av-empty">+</span>
                    )}
                  </span>
                  <span className="dsb-topic-meta">
                    <span className="dsb-topic-title">{currentTopic ? currentTopic.name : '新建研究课题'}</span>
                    <span className="dsb-topic-badges">
                      {currentTopic ? (
                        <>
                          <span className="dsb-topic-stage-chip">{stageLabelForGroup(currentTopic)}</span>
                          <span className="dsb-topic-count-chip">{topicMembers.length} 成员</span>
                        </>
                      ) : (
                        <span className="dsb-topic-stage-chip">点击立项</span>
                      )}
                    </span>
                  </span>
                  <span className={`dsb-topic-chev ${topicMenuOpen ? 'is-open' : ''}`} aria-hidden="true">
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7">
                      <path d="M4.5 6.5 8 10l3.5-3.5" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </span>
                </button>
              </LabBorderBeam>

              {topicMenuOpen && (
                <div className="dsb-topic-menu" role="listbox" aria-label="切换课题">
                  <div className="dsb-topic-menu-list">
                    {groups.map((group, idx) => {
                      const isCurrent = currentTopic?.id === group.id;
                      const groupWorking = (snapshot.activities ?? []).some(
                        (activity) => activity.roomId === group.id && activity.state === 'work',
                      );
                      const isConfirming = confirmDeleteMenuId === group.id;
                      const isDeleting = deletingGroupId === group.id;
                      return (
                        <div
                          key={group.id}
                          className={`dsb-topic-opt-row ${isCurrent ? 'is-current' : ''}`}
                        >
                          <button
                            type="button"
                            role="option"
                            aria-selected={isCurrent}
                            className={`dsb-topic-opt ${isCurrent ? 'is-current' : ''}`}
                            style={{ animationDelay: `${Math.min(idx, 6) * 28}ms` }}
                            onClick={() => {
                              setSelectedTopicId(group.id);
                              setConfirmDeleteMenuId(null);
                              setTopicMenuOpen(false);
                              onSelectChat('group', group.id);
                            }}
                          >
                            <RoomCluster group={group} botsById={botsById} size={26} />
                            <span className="dsb-topic-opt-body">
                              <span className="dsb-topic-opt-name">{group.name}</span>
                              <span className="dsb-topic-opt-meta">
                                <span>{stageLabelForGroup(group)}</span>
                                <span>·</span>
                                <span>{group.members.length} 成员</span>
                              </span>
                            </span>
                            {!isConfirming && (
                              groupWorking ? (
                                <LabThinkingOrb state="working" size={20} />
                              ) : isCurrent ? (
                                <span className="dsb-topic-opt-check" aria-hidden="true">✓</span>
                              ) : null
                            )}
                          </button>
                          {isConfirming ? (
                            <div
                              className="dsb-topic-del-confirm"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                className="dsb-del-cancel-btn"
                                disabled={isDeleting}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setConfirmDeleteMenuId(null);
                                }}
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                className="dsb-del-confirm-btn"
                                disabled={isDeleting}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void executeDeleteGroup(group);
                                }}
                              >
                                {isDeleting ? '删除中…' : '确认删除'}
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="dsb-topic-del-btn"
                              title="删除课题群"
                              aria-label={`删除课题群 ${group.name}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setConfirmDeleteMenuId(group.id);
                              }}
                            >
                              <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                                <path d="M2.8 4.2h10.4M6.2 4.2V2.9c0-.4.3-.7.7-.7h2.2c.4 0 .7.3.7.7v1.3M4.3 4.2l.6 8.6c.04.6.54 1 1.14 1h3.92c.6 0 1.1-.4 1.14-1l.6-8.6" strokeLinecap="round" strokeLinejoin="round" />
                                <path d="M6.7 7v4.2M9.3 7v4.2" strokeLinecap="round" />
                              </svg>
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          );
        })()}

        {/* Scrollable Roster: Row 1 = Current Topic Group Chat, Rows 2..N = Group Members */}
        <div className="bt-list" role="region" aria-label="课题群聊与成员列表">
          {currentTopic && renderGroupRow(currentTopic)}
          {!railMode && currentTopic && topicMembers.length > 0 && (
            <div className="dsb-roster-divider">
              <span>课题成员</span>
              <span>{topicMembers.length}</span>
            </div>
          )}
          {topicMembers.map(renderBotRow)}

          {!railMode && !currentTopic && topicMembers.length === 0 && (
            <div className="dsb-side-empty">
              <button type="button" className="bt-soft bt-soft-sm" onClick={onSeedResearchTeam}>
                + 一键配置科研团队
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
        const popMemberChatId = scopedBotChatId(currentTopic?.id, popBot.id);
        const popActs = activitiesByBot[popBot.id] ?? [];
        const popScopedActs = currentTopic
          ? popActs.filter((a) => a.roomId === currentTopic.id || a.chatId === popMemberChatId)
          : popActs;
        const popWorking =
          popScopedActs.some((a) => a.state === 'work') ||
          (snapshot.works ?? []).some(
            (w) =>
              w.botId === popBot.id &&
              (currentTopic ? w.roomId === currentTopic.id : !w.roomId) &&
              w.status === 'working',
          );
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
