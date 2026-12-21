import { useEffect, useMemo, useRef, useState } from 'react';
import type { DSGroup, DSRosterSnapshot, ResearchBot } from '@cbct/shared';
import { BotMark } from './CharacterMark';
import { LabThinkingOrb } from './leibox/LabLeiBoxKit';
import { Icon } from '../../ui/Icon';
import { type ActiveChatRef, parseScopedBotChatId } from './useResearchBotStore';

interface LabLiveDynamicIslandProps {
  snapshot: DSRosterSnapshot;
  botsById: Record<string, ResearchBot>;
  activeChat: ActiveChatRef;
  activePartId: string;
  activeSessionKey: string;
  activeBot: ResearchBot | null;
  activeGroup: DSGroup | null;
  onStopBot: (
    botId: string,
    scope?: { chatKind?: 'bot' | 'group'; chatId?: string; partId?: string; runId?: string },
  ) => Promise<void>;
  onVisibilityChange?: (visible: boolean) => void;
  onOpenDetails?: () => void;
}

export function LabLiveDynamicIsland({
  snapshot,
  botsById,
  activeChat,
  activePartId,
  activeSessionKey,
  activeBot,
  activeGroup,
  onStopBot,
  onVisibilityChange,
  onOpenDetails,
}: LabLiveDynamicIslandProps) {
  const [expanded, setExpanded] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [doneFlash, setDoneFlash] = useState<{ bot: ResearchBot | null; label: string } | null>(null);
  const wasWorkingRef = useRef(false);
  const lastPrimaryRef = useRef<{ bot: ResearchBot | null; label: string }>({ bot: null, label: '' });
  const doneTimerRef = useRef<number | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const activeSessionActivities = useMemo(() => {
    const acts = (snapshot.activities ?? []).filter((a) => a.state === 'work');
    if (activeBot) {
      const { groupId: scopedGroupId } = parseScopedBotChatId(activeChat.id);
      return acts.filter((a) => {
        if (a.botId !== activeBot.id) return false;
        if (activeSessionKey && a.sessionKey) return a.sessionKey === activeSessionKey;
        if (a.chatKind) return a.chatKind === 'bot' && a.chatId === activeChat.id;
        if (scopedGroupId) return a.roomId === scopedGroupId;
        return !a.roomId && !a.workId;
      });
    }
    if (activeGroup) {
      const scopedPrefix = `${activeGroup.id}::`;
      return acts.filter((a) => {
        if (a.roomId === activeGroup.id) return true;
        if (activeSessionKey && a.sessionKey === activeSessionKey) return true;
        if (a.chatKind === 'bot' && a.chatId?.startsWith(scopedPrefix)) return true;
        return a.chatKind === 'group' && a.chatId === activeGroup.id;
      });
    }
    return [];
  }, [snapshot.activities, activeBot, activeGroup, activeChat.id, activeSessionKey]);

  const activeGroupWorks = useMemo(() => {
    if (!activeGroup) return [];
    return (snapshot.works ?? []).filter(
      (w) => w.roomId === activeGroup.id && (w.status === 'working' || w.status === 'queued'),
    );
  }, [snapshot.works, activeGroup]);

  const isAnyWorking = activeSessionActivities.length > 0 || activeGroupWorks.length > 0;

  const primaryBot = useMemo(() => {
    if (activeSessionActivities.length > 0) {
      return botsById[activeSessionActivities[0]!.botId] ?? activeBot ?? null;
    }
    if (activeGroupWorks.length > 0) {
      return botsById[activeGroupWorks[0]!.botId] ?? activeBot ?? null;
    }
    return activeBot ?? (activeGroup ? botsById[activeGroup.adminBotId] ?? null : null);
  }, [activeSessionActivities, activeGroupWorks, botsById, activeBot, activeGroup]);

  const clipIslandLabel = (raw: string | undefined, maxLen: number): string => {
    const clean = (raw || '').replace(/\s+/g, ' ').trim();
    if (clean.length <= maxLen) return clean;
    return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
  };

  const summaryText = useMemo(() => {
    if (activeSessionActivities.length > 0) {
      const act = activeSessionActivities[0]!;
      const bName = botsById[act.botId]?.name ?? act.botId;
      const doing = clipIslandLabel(act.doing, 32);
      return `${bName}${doing ? ` · ${doing}` : ' · 思考中'}`;
    }
    if (activeGroupWorks.length > 0) {
      const w = activeGroupWorks[0]!;
      const bName = botsById[w.botId]?.name ?? w.botId;
      const goal = clipIslandLabel(w.goal, 30);
      return `${bName}${goal ? ` · ${goal}` : ' · 推进中'}`;
    }
    return '';
  }, [activeSessionActivities, activeGroupWorks, botsById]);

  useEffect(() => {
    if (isAnyWorking) {
      if (doneTimerRef.current !== null) {
        window.clearTimeout(doneTimerRef.current);
        doneTimerRef.current = null;
      }
      setDoneFlash(null);
      lastPrimaryRef.current = { bot: primaryBot, label: summaryText };
      wasWorkingRef.current = true;
      return;
    }
    if (wasWorkingRef.current) {
      wasWorkingRef.current = false;
      setExpanded(false);
      setDoneFlash({
        bot: lastPrimaryRef.current.bot ?? primaryBot,
        label: lastPrimaryRef.current.label || '本轮任务已完成',
      });
      doneTimerRef.current = window.setTimeout(() => {
        setDoneFlash(null);
        doneTimerRef.current = null;
      }, 3600);
    }
  }, [isAnyWorking, primaryBot, summaryText]);

  useEffect(() => {
    return () => {
      if (doneTimerRef.current !== null) window.clearTimeout(doneTimerRef.current);
    };
  }, []);

  const nativeIsland =
    typeof window !== 'undefined'
      ? (window as unknown as {
          __READX_ISLAND__?: {
            publish: (s: Record<string, unknown>) => void;
            onCommand: (cb: (cmd: { type: string; scope?: Record<string, unknown> }) => void) => () => void;
          };
        }).__READX_ISLAND__
      : undefined;

  const visible = isAnyWorking || Boolean(doneFlash);

  useEffect(() => {
    onVisibilityChange?.(nativeIsland ? false : visible);
  }, [nativeIsland, visible, onVisibilityChange]);

  useEffect(() => {
    if (!nativeIsland) return;
    const tasks = [
      ...activeSessionActivities.map((act, idx) => {
        const b = botsById[act.botId];
        return {
          id: `${act.botId}-${act.runId || idx}`,
          botId: act.botId,
          botName: b?.name ?? act.botId,
          doing: clipIslandLabel(act.doing, 46) || '思考中',
          bot: b ?? null,
        };
      }),
      ...activeGroupWorks.map((w) => {
        const b = botsById[w.botId];
        return {
          id: w.workId,
          botId: w.botId,
          botName: b?.name ?? w.botId,
          doing: clipIslandLabel(w.goal, 46) || '推进中',
          bot: b ?? null,
        };
      }),
    ];
    nativeIsland.publish({
      visible,
      working: isAnyWorking,
      done: !isAnyWorking && Boolean(doneFlash),
      summary: isAnyWorking ? summaryText || '团队成员执行中' : '已完成',
      count: activeSessionActivities.length + activeGroupWorks.length,
      primaryBot: isAnyWorking ? primaryBot : doneFlash?.bot ?? primaryBot,
      primaryBotName: (isAnyWorking ? primaryBot : doneFlash?.bot ?? primaryBot)?.name ?? '',
      tasks,
      stopScope: activeBot
        ? {
            botId: activeBot.id,
            chatKind: 'bot',
            chatId: activeChat.id,
            partId: activePartId || undefined,
            runId: activeSessionActivities[0]?.runId || undefined,
          }
        : activeGroup
          ? { botId: '__group__', chatKind: 'group', chatId: activeGroup.id }
          : undefined,
    });
  }, [
    nativeIsland,
    visible,
    isAnyWorking,
    doneFlash,
    summaryText,
    primaryBot,
    activeSessionActivities,
    activeGroupWorks,
    botsById,
    activeBot,
    activeGroup,
    activeChat.id,
    activePartId,
  ]);

  useEffect(() => {
    if (!nativeIsland) return;
    return nativeIsland.onCommand((cmd) => {
      if (cmd?.type === 'stop') {
        const sc = cmd.scope ?? {};
        const botId = typeof sc.botId === 'string' && sc.botId ? sc.botId : activeBot?.id ?? '__group__';
        void onStopBot(botId, {
          chatKind: (sc.chatKind === 'group' ? 'group' : 'bot') as 'bot' | 'group',
          chatId: typeof sc.chatId === 'string' ? sc.chatId : activeChat.id,
          partId: typeof sc.partId === 'string' ? sc.partId : activePartId || undefined,
          runId: typeof sc.runId === 'string' ? sc.runId : undefined,
        });
      } else if (cmd?.type === 'focus') {
        onOpenDetails?.();
      }
    });
  }, [nativeIsland, onStopBot, onOpenDetails, activeBot?.id, activeChat.id, activePartId]);

  useEffect(() => {
    if (!expanded) return;
    const onDocDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setExpanded(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExpanded(false);
    };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [expanded]);

  const handleStop = async () => {
    if (stopping) return;
    setStopping(true);
    try {
      if (activeBot) {
        await onStopBot(activeBot.id, {
          chatKind: 'bot',
          chatId: activeChat.id,
          partId: activePartId || undefined,
          runId: activeSessionActivities[0]?.runId || undefined,
        });
      } else if (activeGroup) {
        await onStopBot('__group__', {
          chatKind: 'group',
          chatId: activeGroup.id,
        });
      }
      setExpanded(false);
    } finally {
      setStopping(false);
    }
  };

  const activeBotToShow = isAnyWorking ? primaryBot : doneFlash?.bot ?? primaryBot;
  const activeCount = activeSessionActivities.length + activeGroupWorks.length;

  // 在 ReadX-Rust 桌面端中，由独立置顶透明窗口渲染在「整个电脑屏幕的顶部」，窗口内不再重复渲染。
  if (nativeIsland) return null;

  return (
    <div
      ref={rootRef}
      className={`dsb-live-island-anchor${visible ? ' is-visible' : ''}${expanded ? ' is-expanded' : ''}${!isAnyWorking && doneFlash ? ' is-done' : ''}`}
      aria-live="polite"
      aria-hidden={!visible}
    >
      <div className="dsb-live-island-shell" role="status">
        <button
          type="button"
          className="dsb-live-island-pill"
          onClick={() => {
            if (isAnyWorking) setExpanded((v) => !v);
            else {
              setDoneFlash(null);
              onOpenDetails?.();
            }
          }}
          aria-expanded={isAnyWorking ? expanded : undefined}
          title={isAnyWorking ? (expanded ? '收起实时动态' : '展开查看实时任务与中断按钮') : '本轮已完成'}
        >
          <span className="dsb-live-island-avatar">
            {activeBotToShow ? (
              <BotMark bot={activeBotToShow} size={22} badge={false} />
            ) : (
              <span className="dsb-live-island-avatar-dot" />
            )}
          </span>

          <span className="dsb-live-island-label">
            {isAnyWorking ? summaryText || '团队成员执行中' : '已完成'}
          </span>

          <span className="dsb-live-island-right">
            {isAnyWorking ? (
              <>
                {activeCount > 1 && (
                  <span className="dsb-live-island-count">{activeCount}</span>
                )}
                <LabThinkingOrb state="working" size={20} color="#ffffff" />
              </>
            ) : (
              <span className="dsb-live-island-wave" aria-hidden="true">
                <Icon name="hand" size={13} />
              </span>
            )}
          </span>
        </button>

        {isAnyWorking && expanded && (
          <div className="dsb-live-island-panel">
            <div className="dsb-live-island-meta">
              <span className="dsb-live-island-kicker">正在推进</span>
              <span className="dsb-live-island-hint">可直接发消息插话转向</span>
            </div>

            <div className="dsb-live-island-tasks">
              {activeSessionActivities.map((act, idx) => {
                const b = botsById[act.botId];
                return (
                  <div key={`${act.botId}-${act.runId || idx}`} className="dsb-live-island-task-row">
                    {b && <BotMark bot={b} size={18} badge={false} />}
                    <span className="dsb-live-island-task-name">{b?.name ?? act.botId}</span>
                    <span className="dsb-live-island-task-doing">{act.doing || '思考中'}</span>
                  </div>
                );
              })}
              {activeGroupWorks.map((w) => {
                const b = botsById[w.botId];
                return (
                  <div key={w.workId} className="dsb-live-island-task-row">
                    {b && <BotMark bot={b} size={18} badge={false} />}
                    <span className="dsb-live-island-task-name">{b?.name ?? w.botId}</span>
                    <span className="dsb-live-island-task-doing">{w.goal || '执行中'}</span>
                  </div>
                );
              })}
            </div>

            <div className="dsb-live-island-actions">
              {onOpenDetails && (
                <button
                  type="button"
                  className="dsb-live-island-ghost-btn"
                  onClick={() => {
                    setExpanded(false);
                    onOpenDetails();
                  }}
                >
                  查看详情
                </button>
              )}
              <button
                type="button"
                className="dsb-live-island-stop-btn"
                disabled={stopping}
                onClick={() => void handleStop()}
                title="立即停止当前正在运行的任务与自动接力"
              >
                <span className="dsb-live-island-stop-sq" aria-hidden="true" />
                <span>{stopping ? '正在中断…' : '立即中断'}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
