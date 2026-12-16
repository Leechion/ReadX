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
import { BotMark, RoomCluster, renderBotAvatarSvg } from './CharacterMark';
import { StatusPicker, type StatusValue } from './status-picker/StatusPicker';
import { DropdownPresence } from '../../ui/DropdownMotion';
import type { ActiveChatRef } from './useResearchBotStore';
import { LabBorderBeam, LabElasticResizer, LabThinkingOrb } from './leibox/LabLeiBoxKit';

const BOT_STATUS_META: Record<StatusValue, { label: string; desc: string; color: string }> = {
  online: { label: 'Online', desc: '在线协同（正常响应私聊 / 群广播 / 定时）', color: '#22d44a' },
  focus: { label: 'Focus', desc: '专注模式（高深度推理 · 屏蔽群泛广播与定时）', color: '#f7c508' },
  dnd: { label: 'Do Not Disturb', desc: '勿扰模式（入静默收件箱 · 切回 Online 自动处理）', color: '#f26f14' },
};

function resolveBotStatus(b?: Partial<ResearchBot> | null): StatusValue {
  const s = b?.presenceStatus;
  if (s === 'focus' || s === 'dnd') return s;
  return 'online';
}

export type SettingsPageId =
  | 'overview'
  | 'general'
  | 'appearance'
  | 'skills'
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
      avatarSvg={renderBotAvatarSvg(bot)}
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
  onToggleSection,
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
  const statusPopoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (plusMenuOpen && plusRef.current && !plusRef.current.contains(e.target as Node)) {
        setPlusMenuOpen(false);
      }
      if (ctxMenu) setCtxMenu(null);
    };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [plusMenuOpen, ctxMenu]);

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
  const otherBots = snapshot.bots.filter((b) => b.id !== mainBot?.id && !b.hidden);
  const groups = snapshot.groups.filter((g) => !g.hidden);

  const sectionIds = new Set(snapshot.sections.map((s) => s.id));
  const ungroupedGroups = groups.filter((g) => !g.sectionId || !sectionIds.has(g.sectionId));
  const ungroupedBots = otherBots.filter((b) => !b.sectionId || !sectionIds.has(b.sectionId));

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
    const preview =
      workingMember && botsById[workingMember.botId]
        ? `${botsById[workingMember.botId]!.name}: ${workingMember.doing || '工作中…'}`
        : previewsByKey[`group:${g.id}`] || g.notice || `${g.members.length} 位成员`;
    const isRes = isDSResearchGroup(g, botsById);
    const stageBadge = (() => {
      if (!isRes) return '';
      switch (g.pipelineStage) {
        case 'topic_scoping':
          return '1/5';
        case 'literature_survey':
          return '2/5';
        case 'experiment_plan':
        case 'experiment_exec':
          return '3/5';
        case 'result_synthesis':
          return '4/5';
        case 'manuscript_draft':
          return '5/5';
        case 'completed':
          return '✓';
        default:
          return '1/5';
      }
    })();

    return (
      <button
        key={g.id}
        type="button"
        className="bt-row"
        aria-current={selected ? 'page' : undefined}
        title={railMode ? g.name : undefined}
        onClick={() => onSelectChat('group', g.id)}
        onContextMenu={(e) => {
          e.preventDefault();
          setCtxMenu({ kind: 'group', id: g.id, x: e.clientX, y: e.clientY });
        }}
      >
        <RoomCluster group={g} botsById={botsById} size={railMode ? 42 : 36} />
        {!railMode && (
          <span className="bt-row-body">
            <span className="bt-row-name">
              <span className="bt-row-title">{g.name}</span>
              {stageBadge && <span className="dsb-stage-mini-badge">{stageBadge}</span>}
              {workingMember && <LabThinkingOrb state="working" size={20} />}
              {g.pinned && <span className="bt-pin-dot" title="已置顶" />}
            </span>
            <span className="bt-row-preview">{preview}</span>
          </span>
        )}
        {unread && !selected ? <span className={railMode ? 'bt-dot' : 'bt-unread'} /> : null}
      </button>
    );
  };

  const renderBotRow = (b: ResearchBot) => {
    const selected = activeChat.kind === 'bot' && activeChat.id === b.id;
    const unread = Boolean(unreadByKey[`bot:${b.id}`]);
    const botActs = activitiesByBot[b.id] ?? [];
    const dmWorking = botActs.find(
      (a) => a.state === 'work' && (a.chatKind === 'bot' || (!a.roomId && !a.workId)),
    );
    const anyWorking = dmWorking ?? botActs.find((a) => a.state === 'work');
    const anyAsk = botActs.find((a) => a.state === 'ask');
    const markState = anyWorking ? 'work' : anyAsk ? 'alert' : 'idle';
    const preview =
      dmWorking
        ? dmWorking.doing || '工作中…'
        : anyWorking
          ? `后台工单：${anyWorking.doing || '执行中…'}`
          : previewsByKey[`bot:${b.id}`] || b.instructions || b.role || '待命';

    const statusVal: StatusValue = resolveBotStatus(b);
    const statusMeta = BOT_STATUS_META[statusVal];
    const isStatusOpen = pickerPopover?.botId === b.id;
    const effectiveUnread = unread && !selected && statusVal !== 'dnd';

    return (
      <div key={b.id} className={`dsb-bot-row-wrap ${railMode ? 'is-rail' : ''}`}>
        <button
          type="button"
          className="bt-row"
          aria-current={selected ? 'page' : undefined}
          title={railMode ? `${b.name} (${statusMeta.label})` : undefined}
          onClick={() => onSelectChat('bot', b.id)}
          onContextMenu={(e) => {
            e.preventDefault();
            setCtxMenu({ kind: 'bot', id: b.id, x: e.clientX, y: e.clientY });
          }}
        >
          <BotMark bot={b} size={railMode ? 42 : 36} state={markState} main={b.isMain} />
          {!railMode && (
            <span className="bt-row-body">
              <span className="bt-row-name">
                <span className="bt-row-title">{b.name}</span>
                {markState === 'work' && <LabThinkingOrb state="working" size={20} />}
                {b.id === 'runner' ? (
                  <span className="dsb-zero-tok-badge" title="强制零 Token 本地命令执行器">0-TOK</span>
                ) : b.role ? (
                  <span className="bt-tag">{b.role}</span>
                ) : null}
                {b.id === 'critic' && snapshot.heterogeneousCheck?.sameFamily && (
                  <span
                    className="dsb-het-dot"
                    title={snapshot.heterogeneousCheck.warningMessage}
                  >
                    ⚠
                  </span>
                )}
                {b.pinned && !b.isMain ? <span className="bt-pin-dot" title="已置顶" /> : null}
              </span>
              <span className="bt-row-preview">{preview}</span>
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
            {mainBot ? (() => {
              const mainStatus: StatusValue = resolveBotStatus(mainBot);
              const mainMeta = BOT_STATUS_META[mainStatus];
              const isMainOpen = pickerPopover?.botId === mainBot.id;
              return (
                <div className="dsb-bot-row-wrap is-rail">
                  <button
                    type="button"
                    className="bt-row"
                    aria-current={activeChat.kind === 'bot' && activeChat.id === mainBot.id ? 'page' : undefined}
                    onClick={() => onSelectChat('bot', mainBot.id)}
                    title={`${mainBot.name} (${mainMeta.label})`}
                  >
                    <BotMark
                      bot={mainBot}
                      size={42}
                      main
                      state={(activitiesByBot[mainBot.id] ?? []).some((a) => a.state === 'work') ? 'work' : 'idle'}
                    />
                  </button>
                  <button
                    type="button"
                    className={`dsb-bot-status-btn is-rail-pos ${isMainOpen ? 'is-open' : ''}`}
                    aria-label={`${mainBot.name} 状态：${mainMeta.label}`}
                    aria-expanded={isMainOpen}
                    aria-haspopup="dialog"
                    title={`${mainBot.name} · ${mainMeta.desc}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      openBotStatusPicker(mainBot.id, e.currentTarget);
                    }}
                  >
                    <span className="dsb-bot-status-dot" style={{ background: mainMeta.color }} />
                  </button>
                </div>
              );
            })() : null}
            <span className="bt-rail-sep" />
          </div>
        ) : (
          <div className="bt-side-top">
            <span className="bt-brand" onClick={() => mainBot && onSelectChat('bot', mainBot.id)}>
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
                      <span>新建课题群（锁定课题·算力·路径）</span>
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

        {/* Featured Main Bot Card (Chief) */}
        {!railMode && mainBot && (() => {
          const mainStatus: StatusValue = resolveBotStatus(mainBot);
          const mainMeta = BOT_STATUS_META[mainStatus];
          const isMainOpen = pickerPopover?.botId === mainBot.id;
          return (
            <div className="bt-tile-wrap dsb-tile-anchor">
              <LabBorderBeam
                active={(activitiesByBot[mainBot.id] ?? []).some((a) => a.state === 'work')}
                size="sm"
                colorVariant="forest"
                borderRadius={16}
              >
                <button
                  type="button"
                  className="bt-tile"
                  aria-current={activeChat.kind === 'bot' && activeChat.id === mainBot.id ? 'page' : undefined}
                  onClick={() => onSelectChat('bot', mainBot.id)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setCtxMenu({ kind: 'bot', id: mainBot.id, x: e.clientX, y: e.clientY });
                  }}
                >
                  <BotMark
                    bot={mainBot}
                    size={58}
                    main
                    pokeable
                    state={(activitiesByBot[mainBot.id] ?? []).some((a) => a.state === 'work') ? 'work' : 'idle'}
                  />
                  <span className="bt-tile-name">{mainBot.name}</span>
                  <span className="bt-chip">{mainBot.role || '总管'}</span>
                </button>
              </LabBorderBeam>
              <button
                type="button"
                className={`dsb-bot-status-btn is-tile-pos ${isMainOpen ? 'is-open' : ''}`}
                aria-label={`${mainBot.name} 状态：${mainMeta.label}`}
                aria-expanded={isMainOpen}
                aria-haspopup="dialog"
                title={`${mainBot.name} · ${mainMeta.desc}`}
                onClick={(e) => {
                  e.stopPropagation();
                  openBotStatusPicker(mainBot.id, e.currentTarget);
                }}
              >
                <span className="dsb-bot-status-dot" style={{ background: mainMeta.color }} />
              </button>
            </div>
          );
        })()}

        {/* Scrollable Roster: Groups + Bots + Sections */}
        <div className="bt-list" role="region" aria-label="团队列表">
          {ungroupedGroups.map(renderGroupRow)}
          {ungroupedBots.map(renderBotRow)}

          {!railMode &&
            snapshot.sections.map((sec) => {
              const secGroups = groups.filter((g) => g.sectionId === sec.id);
              const secBots = otherBots.filter((b) => b.sectionId === sec.id);
              return (
                <div key={sec.id} className="dsb-section">
                  <button type="button" className="bt-sec-head" onClick={() => onToggleSection(sec)}>
                    <span className={`bt-sec-chev ${sec.collapsed ? 'is-collapsed' : ''}`}>▾</span>
                    <span>{sec.name}</span>
                    <span className="bt-sec-count">{secGroups.length + secBots.length}</span>
                  </button>
                  {!sec.collapsed && (
                    <div className="dsb-section-body">
                      {secGroups.map(renderGroupRow)}
                      {secBots.map(renderBotRow)}
                    </div>
                  )}
                </div>
              );
            })}

          {!railMode && ungroupedGroups.length === 0 && ungroupedBots.length === 0 && (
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
            <ReadXBrandIcon size={22} />
          </button>
          {!railMode && (
            <button
              type="button"
              className="bt-plugins-btn"
              onClick={() => onOpenSettings('skills')}
              title="管理科研 Skill"
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" aria-hidden="true">
                <path d="M6 2.5h4M7 2.5v3.1l-3.4 6a1.3 1.3 0 0 0 1.14 1.9h6.52a1.3 1.3 0 0 0 1.14-1.9L9 5.6V2.5" strokeLinecap="round" strokeLinejoin="round" />
                <path d="M5.2 9.5h5.6" strokeLinecap="round" />
              </svg>
              <span>科研 Skill</span>
              <span className="dsb-skill-badge">{activeSkillCount}</span>
            </button>
          )}
        </div>
      </div>

      {!railMode && (
        <LabElasticResizer
          onPointerDown={startResize}
          onDoubleClick={() => onResizeWidth(264)}
        />
      )}

      {pickerPopover && botsById[pickerPopover.botId] && (
        <div
          ref={statusPopoverRef}
          className="dsb-sidebar-status-popover"
          style={{ top: `${pickerPopover.top}px`, left: `${pickerPopover.left}px` }}
          role="dialog"
          aria-label={`${botsById[pickerPopover.botId]!.name} 头像状态选择器`}
        >
          <BotStatusPopoverContent
            bot={botsById[pickerPopover.botId]!}
            status={resolveBotStatus(botsById[pickerPopover.botId])}
            onStatusChange={(next) => onChangeBotStatus(pickerPopover.botId, next)}
          />
        </div>
      )}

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
                      群聊设置
                    </button>
                    <div className="bt-menu-sep" />
                    <button type="button" className="is-danger" onClick={() => { onDeleteGroup(g); setCtxMenu(null); }}>
                      删除群聊
                    </button>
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
