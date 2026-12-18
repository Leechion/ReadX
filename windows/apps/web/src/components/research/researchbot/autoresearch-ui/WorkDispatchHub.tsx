import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ResearchBot,
  ResearchBotActivity,
  DSChatKind,
  DSGroup,
  DSMessage,
  DSRosterSnapshot,
  DSToolCallTrace,
  DSWork,
} from '@cbct/shared';
import { api } from '../../../../api/client';
import { BotMark } from '../CharacterMark';
import { scopedBotChatId } from '../useResearchBotStore';
import {
  LabBorderBeam,
  LabTactileButton,
  LabThinkingOrb,
  useLabDarkTheme,
} from '../leibox/LabLeiBoxKit';
import { StackedMetadata } from '../leibox/stacked-metadata/StackedMetadata';
import { BlisterDropdown } from '../leibox/blister-dropdown/BlisterDropdown';

type WorkFilterValue = 'all' | 'open' | 'closed';

const WORK_STATUS_META: Record<
  string,
  { label: string; tone: 'working' | 'paused' | 'done' | 'failed' | 'stopped'; priority: string }
> = {
  working: { label: '执行中', tone: 'working', priority: 'high' },
  queued: { label: '排队中', tone: 'working', priority: 'high' },
  paused: { label: '已暂停', tone: 'paused', priority: 'medium' },
  done: { label: '已完成', tone: 'done', priority: 'low' },
  failed: { label: '失败', tone: 'failed', priority: 'urgent' },
  stopped: { label: '已取消', tone: 'stopped', priority: 'low' },
};

function workStatusMeta(status?: string) {
  return WORK_STATUS_META[status || ''] ?? { label: status || '未知', tone: 'done' as const, priority: 'medium' };
}

function isWorkOpen(status?: string): boolean {
  return status === 'working' || status === 'queued' || status === 'paused';
}

function formatClockShort(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function ExpandableToolRow({ trace }: { trace: DSToolCallTrace }) {
  const [open, setOpen] = useState(false);
  const dotTone =
    trace.status === 'error' ? 'danger' : trace.status === 'running' ? 'green' : 'muted';
  return (
    <div className="dsb-tool-row">
      <button
        type="button"
        className="dsb-tool-head"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        {trace.status === 'running' ? (
          <LabThinkingOrb state="searching" size={20} />
        ) : (
          <span className={`dsb-tool-dot is-${dotTone}`} />
        )}
        <span className="dsb-tool-label">{trace.label || trace.tool}</span>
        {trace.summary ? <span className="dsb-tool-summary">{trace.summary}</span> : null}
        {trace.elapsedMs ? <span className="dsb-tool-time">{trace.elapsedMs}ms</span> : null}
      </button>
      {open && (trace.detail || trace.args) && (
        <div className="dsb-tool-body">
          {trace.args ? <pre className="dsb-pre">{trace.args}</pre> : null}
          {trace.detail ? <pre className="dsb-pre">{trace.detail}</pre> : null}
        </div>
      )}
    </div>
  );
}

/**
 * Live isolated `chat_kind = 'work'` execution trace panel.
 * Auto-refreshes while the work is active without polluting private DM or group history.
 */
export function WorkTraceStream({
  work,
  botsById,
  activities,
  onSelectChat,
  onRefresh,
  compact = false,
}: {
  work: DSWork;
  botsById: Record<string, ResearchBot>;
  activities: ResearchBotActivity[];
  onSelectChat?: (kind: DSChatKind, id: string) => void;
  onRefresh?: () => void;
  compact?: boolean;
}) {
  const [messages, setMessages] = useState<DSMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [acting, setActing] = useState(false);
  const bot = botsById[work.botId];
  const meta = workStatusMeta(work.status);
  const liveAct = activities.find(
    (a) => (a.workId === work.workId || (a.chatKind === 'work' && a.chatId === work.workId)) && a.state === 'work',
  );
  const isRunning = work.status === 'working' || work.status === 'queued';

  const fetchTrace = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await api.researchbotMessages('work', work.workId, 'main');
      setMessages(res.messages ?? []);
    } catch {
      /* ignore */
    } finally {
      if (!silent) setLoading(false);
    }
  }, [work.workId]);

  useEffect(() => {
    void fetchTrace(false);
  }, [fetchTrace, work.updatedAt, work.status]);

  useEffect(() => {
    if (!isRunning) return;
    const timer = window.setInterval(() => {
      void fetchTrace(true);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [isRunning, fetchTrace]);

  const runAction = async (action: 'resume' | 'cancel') => {
    if (acting) return;
    setActing(true);
    try {
      await api.researchbotWorkAction(work.workId, action);
      onRefresh?.();
      await fetchTrace(true);
    } finally {
      setActing(false);
    }
  };

  return (
    <div className={`dsb-wt-wrap ${compact ? 'is-compact' : ''}`}>
      <div className="dsb-wt-head">
        <div className="dsb-wt-head-left">
          {bot && <BotMark bot={bot} size={22} badge={false} state={isRunning ? 'work' : 'idle'} />}
          <span className="dsb-wt-ref">#{work.workRef}</span>
          <span className="dsb-wt-bot">{bot?.name ?? work.botId}</span>
          <span className={`dsb-wt-pill is-${meta.tone}`}>{meta.label}</span>
          {liveAct?.doing ? <span className="dsb-wt-doing">· {liveAct.doing}</span> : null}
        </div>
        <div className="dsb-wt-head-acts">
          <button
            type="button"
            className="bt-more"
            onClick={() => void fetchTrace(false)}
            title="立即刷新独立工单轨迹"
          >
            刷新
          </button>
          {work.status === 'paused' && (
            <button
              type="button"
              className="bt-more"
              disabled={acting}
              onClick={() => void runAction('resume')}
            >
              继续
            </button>
          )}
          {isWorkOpen(work.status) && (
            <button
              type="button"
              className="bt-more dsb-btn-danger"
              disabled={acting}
              onClick={() => void runAction('cancel')}
            >
              终止
            </button>
          )}
          {onSelectChat && bot && (
            <button
              type="button"
              className="bt-more"
              onClick={() => onSelectChat('bot', scopedBotChatId(work.roomId, bot.id))}
              title={`切换到 ${bot.name} 1v1 私聊（与工单轨道完全隔离）`}
            >
              私聊 ›
            </button>
          )}
        </div>
      </div>

      <div className="dsb-wt-goal" title={work.goal}>
        <span className="dsb-wt-track-badge">work 隔离轨</span>
        <span>{work.goal}</span>
      </div>

      {work.errorMessage && (
        <div className="dsb-wt-err">异常：{work.errorMessage}</div>
      )}

      <div className="dsb-wt-stream">
        {loading && messages.length === 0 ? (
          <div className="dsb-wt-empty">
            <LabThinkingOrb state="searching" size={20} />
            <span>正在读取 #{work.workRef} 执行轨迹…</span>
          </div>
        ) : messages.length === 0 ? (
          <div className="dsb-wt-empty">
            {isRunning ? (
              <>
                <LabThinkingOrb state="working" size={20} />
                <span>{bot?.name ?? work.botId} 已接单，正在准备首轮执行…</span>
              </>
            ) : work.resultSummary ? (
              <div className="dsb-wt-msg-text">{work.resultSummary}</div>
            ) : (
              <span>暂无工单轨迹记录</span>
            )}
          </div>
        ) : (
          messages.map((m) => (
            <div key={m.id} className={`dsb-wt-msg is-${m.senderKind}`}>
              <div className="dsb-wt-msg-meta">
                <strong>
                  {m.senderName || (m.senderKind === 'user' ? '派单指令' : bot?.name || m.senderKind)}
                </strong>
                <span>{formatClockShort(m.createdAt)}</span>
                {m.status === 'streaming' && <span className="dsb-wt-live-dot">LIVE</span>}
              </div>
              {m.toolCalls?.length ? (
                <div className="dsb-wt-tools">
                  {m.toolCalls.map((tc) => (
                    <ExpandableToolRow key={tc.id} trace={tc} />
                  ))}
                </div>
              ) : null}
              {m.content ? <div className="dsb-wt-msg-text">{m.content}</div> : null}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

const QUICK_DISPATCH_TEMPLATES: Array<{ label: string; botHint: string; prompt: string }> = [
  { label: '文献调研', botHint: 'scout', prompt: '检索书库与近期相关文献，梳理 SOTA 基线与差异点并写入 survey/ 目录。' },
  { label: '实验方案', botHint: 'architect', prompt: '基于当前调研结果设计可证伪的基线与 2 组消融实验矩阵，写入 plan/ 目录。' },
  { label: '代码实现', botHint: 'engineer', prompt: '在独立 git worktree 分支实现实验方案并完成理智自检，不改动冻结评测区。' },
  { label: '零Token真跑', botHint: 'runner', prompt: '执行当前分支的真实训练与评测命令，记录实测指标并回传结果图。' },
  { label: '对抗审稿', botHint: 'critic', prompt: '审查最新分支 diff、冻结区完整度与实测结果记录，排查数据泄露或指标异常。' },
  { label: '论文执笔', botHint: 'writer', prompt: '基于已核实的实验结果记录与引用白名单，在 manuscript/ 中撰写对应章节并运行防幻觉核验。' },
];

function ManualDispatchForm({
  bots,
  defaultBotId,
  roomId,
  activities,
  onDispatched,
  onCancel,
}: {
  bots: ResearchBot[];
  defaultBotId?: string;
  roomId?: string;
  activities: ResearchBotActivity[];
  onDispatched: (work: DSWork) => void;
  onCancel: () => void;
}) {
  const [targetBotId, setTargetBotId] = useState<string>(
    defaultBotId || bots.find((b) => b.id !== 'chief')?.id || bots[0]?.id || 'chief',
  );
  const [goal, setGoal] = useState('');
  const [deliverTo, setDeliverTo] = useState<'user' | 'silent'>(roomId ? 'user' : 'silent');
  const [submitting, setSubmitting] = useState(false);
  const [errMsg, setErrMsg] = useState('');

  useEffect(() => {
    if (defaultBotId && bots.some((b) => b.id === defaultBotId)) {
      setTargetBotId(defaultBotId);
    }
  }, [defaultBotId, bots]);

  const handleSubmit = async () => {
    if (!goal.trim() || !targetBotId || submitting) return;
    setSubmitting(true);
    setErrMsg('');
    try {
      const res = await api.researchbotDispatchWork({
        botId: targetBotId,
        roomId: roomId || undefined,
        goal: goal.trim(),
        deliverTo,
      });
      setGoal('');
      onDispatched(res.work);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : '派单失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="dsb-dispatch-form">
      <div className="dsb-dispatch-form-row">
        <span className="dsb-dispatch-form-lbl">接单成员</span>
        <div className="dsb-dispatch-bot-chips">
          {bots.map((b) => {
            const busy = activities.some((a) => a.botId === b.id && a.state === 'work');
            const selected = targetBotId === b.id;
            return (
              <button
                key={b.id}
                type="button"
                className={`dsb-dispatch-bot-chip ${selected ? 'is-selected' : ''}`}
                onClick={() => setTargetBotId(b.id)}
                title={`${b.name}${b.role ? ` · ${b.role}` : ''}${busy ? '（后台执行中，支持并发接单）' : ''}`}
              >
                <BotMark bot={b} size={18} badge={false} state={busy ? 'work' : 'idle'} />
                <span>{b.name}</span>
                {b.id === 'runner' && <span className="dsb-zero-tok-badge">0-TOK</span>}
              </button>
            );
          })}
        </div>
      </div>

      <div className="dsb-dispatch-presets">
        {QUICK_DISPATCH_TEMPLATES.map((tpl) => {
          const matchedBot = bots.find((b) => b.id === tpl.botHint);
          return (
            <button
              key={tpl.label}
              type="button"
              className="dsb-dispatch-preset"
              onClick={() => {
                if (matchedBot) setTargetBotId(matchedBot.id);
                setGoal(tpl.prompt);
              }}
            >
              {tpl.label}
            </button>
          );
        })}
      </div>

      <textarea
        className="bt-input bt-input-area dsb-dispatch-textarea"
        rows={2}
        placeholder="输入后台工单指令（在独立 work 轨道运行，零污染私聊历史）…"
        value={goal}
        onChange={(e) => setGoal(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault();
            void handleSubmit();
          }
        }}
      />

      <div className="dsb-dispatch-form-foot">
        <div className="dsb-dispatch-deliver-seg">
          {roomId && (
            <button
              type="button"
              className={deliverTo === 'user' ? 'is-on' : ''}
              onClick={() => setDeliverTo('user')}
            >
              完成后汇报群聊
            </button>
          )}
          <button
            type="button"
            className={deliverTo === 'silent' ? 'is-on' : ''}
            onClick={() => setDeliverTo('silent')}
          >
            后台静默执行
          </button>
        </div>
        <div className="dsb-dispatch-form-btns">
          <button type="button" className="bt-more" onClick={onCancel}>
            取消
          </button>
          <LabTactileButton
            variant="primary"
            size="sm"
            disabled={!goal.trim() || submitting}
            onClick={() => void handleSubmit()}
          >
            {submitting ? '派单中…' : '立即派单'}
          </LabTactileButton>
        </div>
      </div>
      {errMsg && <div className="dsb-wt-err">{errMsg}</div>}
    </div>
  );
}

/**
 * Shared LeiBox Work Dispatch Board:
 * - Real LeiBox `BlisterDropdown` tactile capsule filter (all / open / closed)
 * - Real LeiBox `StackedMetadata` spring-expanding overlapping metadata rows
 * - Inline `ManualDispatchForm` + live `WorkTraceStream` audit card
 */
export function WorkDispatchBoard({
  works,
  bots,
  botsById,
  activities,
  roomId,
  defaultBotId,
  heading = '派单队列',
  initialCreateOpen = false,
  onSelectChat,
  onRefresh,
}: {
  works: DSWork[];
  bots: ResearchBot[];
  botsById: Record<string, ResearchBot>;
  activities: ResearchBotActivity[];
  roomId?: string;
  defaultBotId?: string;
  heading?: string;
  initialCreateOpen?: boolean;
  onSelectChat?: (kind: DSChatKind, id: string) => void;
  onRefresh?: () => void;
}) {
  const theme = useLabDarkTheme();
  const [filter, setFilter] = useState<WorkFilterValue>('all');
  const [filterOpen, setFilterOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(initialCreateOpen);
  const [selectedWorkId, setSelectedWorkId] = useState<string | null>(null);
  const filterAnchorRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (initialCreateOpen) setCreateOpen(true);
  }, [initialCreateOpen]);

  useEffect(() => {
    if (!filterOpen) return;
    const onDown = (e: MouseEvent) => {
      if (filterAnchorRef.current && !filterAnchorRef.current.contains(e.target as Node)) {
        setFilterOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [filterOpen]);

  const counts = useMemo(() => {
    let open = 0;
    let closed = 0;
    for (const w of works) {
      if (isWorkOpen(w.status)) open++;
      else closed++;
    }
    return { all: works.length, open, closed };
  }, [works]);

  const filteredWorks = useMemo(() => {
    const list = works.filter((w) => {
      if (filter === 'open') return isWorkOpen(w.status);
      if (filter === 'closed') return !isWorkOpen(w.status);
      return true;
    });
    return list.slice(0, 12);
  }, [works, filter]);

  const selectedIndex = useMemo(() => {
    if (!selectedWorkId) return -1;
    return filteredWorks.findIndex((w) => w.workId === selectedWorkId);
  }, [filteredWorks, selectedWorkId]);

  const selectedWork = selectedIndex >= 0 ? filteredWorks[selectedIndex] : null;

  const blisterOptions = useMemo(
    () => ({
      value: filter,
      expanded: true,
      autoClose: false,
      sound: false,
      counts,
      onValueChange: (next: WorkFilterValue) => {
        setFilter(next);
        window.setTimeout(() => setFilterOpen(false), 380);
      },
    }),
    [filter, counts],
  );

  const stackedOptions = useMemo(
    () => ({
      heading: `${heading} · ${filteredWorks.length} 单`,
      theme,
      height: Math.max(150, filteredWorks.length * 64 + 82),
      expanded: selectedIndex >= 0 ? selectedIndex : undefined,
      items: filteredWorks.map((w) => {
        const meta = workStatusMeta(w.status);
        const assigneeName = botsById[w.botId]?.name ?? w.botId;
        return {
          title: w.goal || `工单 #${w.workRef}`,
          priority: meta.priority,
          date: `#${w.workRef} · ${meta.label}`,
          assignee: assigneeName,
          team: isWorkOpen(w.status),
        };
      }),
      onExpandChange: (idx: number) => {
        const target = filteredWorks[idx];
        if (!target) {
          setSelectedWorkId(null);
          return;
        }
        setSelectedWorkId((prev) => (prev === target.workId ? null : target.workId));
      },
    }),
    [heading, theme, filteredWorks, selectedIndex, botsById],
  );

  const filterLabels: Record<WorkFilterValue, string> = {
    all: `全部 (${counts.all})`,
    open: `进行中 (${counts.open})`,
    closed: `已结束 (${counts.closed})`,
  };

  return (
    <div className="dsb-dispatch-board">
      <div className="dsb-dispatch-toolbar">
        <div className="dsb-dispatch-filter-wrap" ref={filterAnchorRef}>
          <button
            type="button"
            className={`dsb-dispatch-filter-btn ${filterOpen ? 'is-open' : ''}`}
            onClick={() => setFilterOpen((v) => !v)}
            aria-expanded={filterOpen}
            title="使用 LeiBox 药板胶囊筛选工单状态"
          >
            <span className={`dsb-dispatch-filter-dot is-${filter}`} />
            <span>{filterLabels[filter]}</span>
            <span className="dsb-dispatch-chev">▾</span>
          </button>
          {filterOpen && (
            <div className="dsb-dispatch-blister-pop">
              <BlisterDropdown className="dsb-blister-host" options={blisterOptions} />
            </div>
          )}
        </div>

        <button
          type="button"
          className={`dsb-dispatch-new-btn ${createOpen ? 'is-active' : ''}`}
          onClick={() => setCreateOpen((v) => !v)}
        >
          {createOpen ? '收起派单' : '+ 手动派单'}
        </button>
      </div>

      {createOpen && (
        <ManualDispatchForm
          bots={bots}
          defaultBotId={defaultBotId}
          roomId={roomId}
          activities={activities}
          onDispatched={(w) => {
            setCreateOpen(false);
            setFilter('all');
            setSelectedWorkId(w.workId);
            onRefresh?.();
          }}
          onCancel={() => setCreateOpen(false)}
        />
      )}

      {filteredWorks.length === 0 ? (
        <div className="dsb-dispatch-empty">
          <span>{filter === 'open' ? '当前没有运行中的后台派单' : '暂无派单记录，点击上方「+ 手动派单」即可向任意 Bot 派发隔离任务'}</span>
        </div>
      ) : (
        <div className="dsb-stacked-stage">
          <div className="dsb-stacked-scroll">
            <StackedMetadata className="dsb-stacked-host" options={stackedOptions} />
          </div>
          <div className="dsb-dispatch-quick-pills" role="tablist" aria-label="快速切换工单轨迹">
            {filteredWorks.map((w) => {
              const b = botsById[w.botId];
              const meta = workStatusMeta(w.status);
              const isSel = selectedWorkId === w.workId;
              return (
                <button
                  key={w.workId}
                  type="button"
                  role="tab"
                  aria-selected={isSel}
                  className={`dsb-dispatch-qpill is-${meta.tone} ${isSel ? 'is-selected' : ''}`}
                  onClick={() => setSelectedWorkId((prev) => (prev === w.workId ? null : w.workId))}
                  title={`${b?.name ?? w.botId} · #${w.workRef} · ${w.goal}`}
                >
                  {b && <BotMark bot={b} size={16} badge={false} state={w.status === 'working' ? 'work' : 'idle'} />}
                  <span className="dsb-dispatch-qpill-ref">#{w.workRef}</span>
                  <span>{b?.name ?? w.botId}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {selectedWork && (
        <WorkTraceStream
          work={selectedWork}
          botsById={botsById}
          activities={activities}
          onSelectChat={onSelectChat}
          onRefresh={onRefresh}
        />
      )}
    </div>
  );
}

/**
 * Top Header Morphing Dispatch Island (`bouncy-access` stacked-avatar spring capsule).
 * Replaces stacked flat work banners with one elastic capsule that expands into the full Dispatch Board.
 */
export function DispatchCommandIsland({
  snapshot,
  botsById,
  activeBot,
  activeGroup,
  onSelectChat,
  onRefresh,
}: {
  snapshot: DSRosterSnapshot;
  botsById: Record<string, ResearchBot>;
  activeBot: ResearchBot | null;
  activeGroup: DSGroup | null;
  onSelectChat?: (kind: DSChatKind, id: string) => void;
  onRefresh: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [openCreate, setOpenCreate] = useState(false);
  const islandRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!expanded) return;
    const onDown = (e: MouseEvent) => {
      if (islandRef.current && !islandRef.current.contains(e.target as Node)) {
        setExpanded(false);
        setOpenCreate(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setExpanded(false);
        setOpenCreate(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [expanded]);

  const scopedWorks = useMemo(() => {
    const all = snapshot.works ?? [];
    if (activeGroup) {
      const members = new Set(activeGroup.members ?? []);
      return all.filter((w) => w.roomId === activeGroup.id || (!w.roomId && members.has(w.botId)));
    }
    if (activeBot) {
      if (activeBot.isMain || activeBot.id === 'chief') return all;
      return all.filter((w) => w.botId === activeBot.id);
    }
    return all;
  }, [snapshot.works, activeGroup, activeBot]);

  const activeWorks = useMemo(
    () => scopedWorks.filter((w) => isWorkOpen(w.status)),
    [scopedWorks],
  );

  const scopedBots = useMemo(() => {
    if (activeGroup) {
      return (activeGroup.members ?? [])
        .map((id) => botsById[id])
        .filter((b): b is ResearchBot => Boolean(b));
    }
    if (activeBot && !(activeBot.isMain || activeBot.id === 'chief')) return [activeBot];
    return snapshot.bots ?? [];
  }, [activeGroup, activeBot, botsById, snapshot.bots]);

  const stackBots = (
    activeWorks.length > 0
      ? Array.from(new Set(activeWorks.map((w) => w.botId)))
          .map((id) => botsById[id])
          .filter((b): b is ResearchBot => Boolean(b))
      : scopedBots.slice(0, 4)
  ).slice(0, 5);

  const leadWork = activeWorks[0];
  const leadBot = leadWork ? botsById[leadWork.botId] : null;
  const leadAct = leadWork
    ? (snapshot.activities ?? []).find((a) => a.workId === leadWork.workId && a.state === 'work')
    : null;

  return (
    <div ref={islandRef} className={`dsb-bouncy-dispatch ${expanded ? 'is-open' : ''}`}>
      <LabBorderBeam
        active={activeWorks.length > 0}
        size="sm"
        borderRadius={expanded ? 18 : 999}
      >
        <div className="dsb-bouncy-shell">
          <div className="dsb-bouncy-head">
            <button
              type="button"
              className="dsb-bouncy-trigger"
              aria-expanded={expanded}
              onClick={() => {
                setExpanded((v) => {
                  const next = !v;
                  if (!next) setOpenCreate(false);
                  return next;
                });
              }}
            >
              <span className="dsb-bouncy-avatars" aria-hidden="true">
                {stackBots.map((b, i) => (
                  <span
                    key={b.id}
                    className="dsb-bouncy-av"
                    style={{ zIndex: stackBots.length - i }}
                  >
                    <BotMark
                      bot={b}
                      size={22}
                      badge={false}
                      state={activeWorks.some((w) => w.botId === b.id && w.status === 'working') ? 'work' : 'idle'}
                    />
                  </span>
                ))}
              </span>
              {activeWorks.length > 0 ? (
                <>
                  <LabThinkingOrb
                    state={activeWorks.some((w) => w.status === 'working') ? 'working' : 'breathing'}
                    size={20}
                    color={activeWorks.every((w) => w.status === 'paused') ? '#f59e0b' : undefined}
                  />
                  <span className="dsb-bouncy-title">
                    {activeWorks.length} 个派单进行中
                  </span>
                  <span className="dsb-bouncy-sub">
                    {leadBot?.name ?? leadWork?.botId} · #{leadWork?.workRef}
                    {leadAct?.doing ? ` · ${leadAct.doing}` : leadWork?.goal ? ` · ${leadWork.goal}` : ''}
                  </span>
                </>
              ) : (
                <>
                  <span className="dsb-bouncy-title">派单中枢</span>
                  <span className="dsb-bouncy-sub">
                    {scopedWorks.length > 0 ? `共 ${scopedWorks.length} 条历史工单 · 点击审计` : '独立 work 轨并发派单'}
                  </span>
                </>
              )}
              <span className={`dsb-bouncy-chev ${expanded ? 'is-open' : ''}`}>▾</span>
            </button>

            <button
              type="button"
              className="dsb-bouncy-quick-add"
              onClick={(e) => {
                e.stopPropagation();
                setExpanded(true);
                setOpenCreate(true);
              }}
              title="向成员派发独立后台工单"
            >
              + 派单
            </button>
          </div>

          <div className={`dsb-bouncy-body-wrap ${expanded ? 'is-open' : ''}`}>
            <div className="dsb-bouncy-body-inner">
              {expanded && (
                <WorkDispatchBoard
                  works={scopedWorks}
                  bots={scopedBots}
                  botsById={botsById}
                  activities={snapshot.activities ?? []}
                  roomId={activeGroup?.id}
                  defaultBotId={activeBot?.id}
                  heading={activeGroup ? `${activeGroup.name} · 派单队列` : `${activeBot?.name ?? 'Bot'} · 后台工单`}
                  initialCreateOpen={openCreate}
                  onSelectChat={onSelectChat}
                  onRefresh={onRefresh}
                />
              )}
            </div>
          </div>
        </div>
      </LabBorderBeam>
    </div>
  );
}

/**
 * In-Chat LeiBox Dispatch Receipt Card:
 * Upgrades `delegate_work` tool calls inside chat turns from plain text rows
 * into interactive `LabBorderBeam` cards with live status & expandable `work` trace.
 */
export function WorkDispatchCard({
  trace,
  callerBot,
  botsById,
  works,
  activities,
  onSelectChat,
  onRefresh,
}: {
  trace: DSToolCallTrace;
  callerBot?: ResearchBot | null;
  botsById: Record<string, ResearchBot>;
  works: DSWork[];
  activities: ResearchBotActivity[];
  onSelectChat?: (kind: DSChatKind, id: string) => void;
  onRefresh?: () => void;
}) {
  const [traceOpen, setTraceOpen] = useState(false);

  const parsed = useMemo(() => {
    let to = '';
    let goal = '';
    let deliverTo = 'caller';
    if (trace.args) {
      try {
        const obj = JSON.parse(trace.args) as Record<string, unknown>;
        if (typeof obj.to === 'string') to = obj.to;
        if (typeof obj.goal === 'string') goal = obj.goal;
        if (typeof obj.deliver_to === 'string') deliverTo = obj.deliver_to;
      } catch {
        /* ignore */
      }
    }
    const textHay = `${trace.summary || ''} ${trace.detail || ''}`;
    const refMatch = textHay.match(/#(W\d+)/i);
    const workRef = refMatch?.[1]?.toUpperCase() || '';
    return { to, goal, deliverTo, workRef };
  }, [trace.args, trace.summary, trace.detail]);

  const targetBot = useMemo(() => {
    const ref = parsed.to.trim().toLowerCase();
    if (!ref) return null;
    if (botsById[ref]) return botsById[ref]!;
    return (
      Object.values(botsById).find(
        (b) => b.id.toLowerCase() === ref || b.name.toLowerCase() === ref,
      ) ?? null
    );
  }, [parsed.to, botsById]);

  const matchedWork = useMemo(() => {
    if (parsed.workRef) {
      const exact = works.find((w) => w.workRef.toUpperCase() === parsed.workRef);
      if (exact) return exact;
    }
    if (parsed.goal) {
      return works.find(
        (w) =>
          (!targetBot || w.botId === targetBot.id) &&
          (w.goal === parsed.goal || w.goal.includes(parsed.goal.slice(0, 24))),
      );
    }
    return undefined;
  }, [works, parsed.workRef, parsed.goal, targetBot]);

  const effectiveStatus = matchedWork?.status ?? (trace.status === 'running' ? 'working' : trace.status === 'error' ? 'failed' : 'done');
  const meta = workStatusMeta(effectiveStatus);
  const isLive = isWorkOpen(effectiveStatus);

  return (
    <LabBorderBeam
      active={isLive}
      size="sm"
      borderRadius={14}
      className="dsb-dispatch-card-beam"
    >
      <div className={`dsb-dispatch-card is-${meta.tone}`}>
        <div className="dsb-dispatch-card-top">
          <div className="dsb-dispatch-relay">
            {callerBot && <BotMark bot={callerBot} size={20} badge={false} />}
            <span className="dsb-dispatch-arrow" aria-hidden="true">→</span>
            {targetBot ? (
              <BotMark bot={targetBot} size={22} badge={false} state={isLive ? 'work' : 'idle'} />
            ) : (
              <span className="dsb-dispatch-fallback-av">{(parsed.to || 'B').slice(0, 1).toUpperCase()}</span>
            )}
            <div className="dsb-dispatch-who">
              <strong>
                派单给 {targetBot?.name || parsed.to || '成员'}
                {matchedWork?.workRef || parsed.workRef ? (
                  <span className="dsb-dispatch-ref-tag">#{matchedWork?.workRef || parsed.workRef}</span>
                ) : null}
              </strong>
              <span>
                {parsed.deliverTo === 'user' ? '异步后台执行 · 汇报群主屏' : '独立 work 轨道协同 · 零污染私聊'}
              </span>
            </div>
          </div>

          <div className="dsb-dispatch-meta-stack">
            <span className={`dsb-dispatch-tag is-status is-${meta.tone}`}>
              {isLive ? <LabThinkingOrb state="working" size={20} /> : null}
              <span>{meta.label}</span>
            </span>
            {trace.elapsedMs ? (
              <span className="dsb-dispatch-tag is-time">
                {trace.elapsedMs >= 1000 ? `${(trace.elapsedMs / 1000).toFixed(1)}s` : `${trace.elapsedMs}ms`}
              </span>
            ) : null}
            <button
              type="button"
              className="dsb-dispatch-trace-btn"
              onClick={() => setTraceOpen((v) => !v)}
              aria-expanded={traceOpen}
            >
              {traceOpen ? '收起轨迹' : '查看轨迹'}
            </button>
          </div>
        </div>

        <div className="dsb-dispatch-card-goal">
          {parsed.goal || trace.summary || '已委派子任务'}
        </div>

        {traceOpen && (
          <div className="dsb-dispatch-card-expand">
            {matchedWork ? (
              <WorkTraceStream
                work={matchedWork}
                botsById={botsById}
                activities={activities}
                onSelectChat={onSelectChat}
                onRefresh={onRefresh}
                compact
              />
            ) : (
              <div className="dsb-tool-body">
                {trace.args ? <pre className="dsb-pre">{trace.args}</pre> : null}
                {trace.detail ? <pre className="dsb-pre">{trace.detail}</pre> : null}
              </div>
            )}
          </div>
        )}
      </div>
    </LabBorderBeam>
  );
}
