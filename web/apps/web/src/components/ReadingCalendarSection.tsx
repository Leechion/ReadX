import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatBadgeLabel, isSectionFormat } from '@cbct/shared';
import type { CalendarDay, CalendarPaper, CalendarResponse, StatsResponse, TrendsResponse } from '../api/client';
import { api, request } from '../api/client';
import type { WorkspacePhase } from '../hooks/useWorkspace';
import { usePdfCoverThumb } from '../lib/pdfCoverThumb';
import { LibraryStatsPanel } from './LibraryStatsPanel';
import { Icon } from './ui/Icon';
import './reading-calendar.css';

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'] as const;
const MONTHS_SHORT = ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'] as const;
const SPIRAL_RING_COUNT = 18;
const HEAT_LEVELS = [0, 1, 2, 3, 4] as const;
const GOAL_PRESETS = [15, 30, 45, 60] as const;

export interface CalendarGoalsSummary {
  dailyGoalMinutes: number;
  todaySeconds: number;
  currentStreakDays: number;
  longestStreakDays: number;
  thisWeekSeconds: number;
  lastWeekSeconds: number;
  weekDeltaPct: number | null;
}

type CalendarResponseWithGoals = CalendarResponse & {
  goals?: CalendarGoalsSummary;
};

function formatCompactMinutes(sec?: number): string {
  const s = Math.max(0, Math.round(sec ?? 0));
  if (s === 0) return '0m';
  const mins = Math.round(s / 60);
  if (mins === 0) return '<1m';
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

function GoalRingSvg({ pct, achieved }: { pct: number; achieved: boolean }) {
  const radius = 10.5;
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.max(0, Math.min(100, pct));
  const dashOffset = circumference * (1 - clamped / 100);
  return (
    <svg
      className={`rc-goal-ring${achieved ? ' is-achieved' : ''}`}
      width="26"
      height="26"
      viewBox="0 0 26 26"
      aria-hidden="true"
    >
      <circle className="rc-goal-ring-track" cx="13" cy="13" r={radius} strokeWidth="2.6" fill="none" />
      <circle
        className="rc-goal-ring-fill"
        cx="13"
        cy="13"
        r={radius}
        strokeWidth="2.6"
        fill="none"
        strokeDasharray={circumference}
        strokeDashoffset={dashOffset}
        strokeLinecap="round"
        transform="rotate(-90 13 13)"
      />
    </svg>
  );
}

function isArxivKey(key: string): boolean {
  return /^\d{4}\.\d{4,5}(v\d+)?$/i.test(key) || /arxiv/i.test(key);
}

function isPdfCoverCandidate(
  paper: Pick<CalendarPaper, 'format'>,
  hasPdf?: boolean,
): boolean {
  if (hasPdf === false) return false;
  if (isSectionFormat(paper.format)) return false;
  return true;
}

function fallbackTagForPaper(paper: Pick<CalendarPaper, 'key' | 'format'>): string {
  if (isSectionFormat(paper.format)) return formatBadgeLabel(paper.format);
  if (isArxivKey(paper.key)) return 'arXiv';
  return formatBadgeLabel(paper.format);
}

function PaperCoverThumb({
  paper,
  canLoadPdf,
}: {
  paper: Pick<CalendarPaper, 'key' | 'format'>;
  canLoadPdf: boolean;
}) {
  const { src, loading } = usePdfCoverThumb(paper.key, canLoadPdf);
  if (src) {
    return (
      <span className="rc-cover-card is-loaded">
        <img src={src} alt="" className="rc-cover-img" draggable={false} loading="lazy" />
      </span>
    );
  }
  const tag = fallbackTagForPaper(paper);
  const arxivTone = tag === 'arXiv';
  return (
    <span className={`rc-cover-card is-fallback${loading ? ' is-loading' : ''}${arxivTone ? ' is-arxiv' : ''}`}>
      <span className="rc-fallback-inner">
        <span className="rc-fallback-spine" aria-hidden="true" />
        <span className="rc-fallback-lines" aria-hidden="true">
          <span className="is-title" style={{ width: '86%' }} />
          <span className="is-title" style={{ width: '62%' }} />
          <span style={{ width: '76%', marginTop: 2 }} />
          <span style={{ width: '54%' }} />
        </span>
        <span className="rc-fallback-tag">{tag}</span>
      </span>
    </span>
  );
}

function DeepReadBadge({
  hasReading,
  hasAnnotation,
}: {
  hasReading?: boolean;
  hasAnnotation?: boolean;
}) {
  if (!hasReading && !hasAnnotation) return null;
  const title = hasReading && hasAnnotation ? '含精读与批注' : hasAnnotation ? '含批注' : '含精读';
  return (
    <span className="rc-deep-badge" title={title} aria-hidden="true">
      <Icon name={hasAnnotation ? 'pen' : 'sparkles'} size={9} />
    </span>
  );
}

function formatDuration(sec?: number, emptyLabel = '0 分钟'): string {
  const s = Math.max(0, Math.round(sec ?? 0));
  if (s === 0) return emptyLabel;
  if (s < 60) return `${s} 秒`;
  const totalMin = Math.floor(s / 60);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return `${m} 分钟`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

function dayKeyOf(year: number, monthIndex: number, day: number): string {
  return `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function dateToKey(d: Date): string {
  return dayKeyOf(d.getFullYear(), d.getMonth(), d.getDate());
}

function todayKey(): string {
  return dateToKey(new Date());
}

function addDays(date: Date, delta: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + delta);
  return next;
}

function isFutureDate(date: Date): boolean {
  const now = new Date();
  const a = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const b = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return a > b;
}

function buildHeatmapWeeks(): Date[][] {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const thisMonday = addDays(today, -((today.getDay() + 6) % 7));
  const start = addDays(thisMonday, -51 * 7);
  const end = addDays(thisMonday, 6);
  const weeks: Date[][] = [];
  for (let cursor = start; cursor <= end; cursor = addDays(cursor, 7)) {
    const week: Date[] = [];
    for (let d = 0; d < 7; d += 1) week.push(addDays(cursor, d));
    weeks.push(week);
  }
  return weeks;
}

function heatLevelOf(day?: CalendarDay): number {
  if (!day || (day.count <= 0 && (day.totalDurationSec ?? 0) <= 0)) return 0;
  const dur = day.totalDurationSec ?? 0;
  if (dur > 0) {
    if (dur < 10 * 60) return 1;
    if (dur < 30 * 60) return 2;
    if (dur < 75 * 60) return 3;
    return 4;
  }
  if (day.count === 1) return 1;
  if (day.count === 2) return 2;
  if (day.count === 3) return 3;
  return 4;
}

interface MonthCell {
  key: string;
  year: number;
  month: number;
  day: number;
  outside: boolean;
}

function buildMonthGrid(year: number, month: number): MonthCell[] {
  const first = new Date(year, month, 1);
  const startOffset = (first.getDay() + 6) % 7;
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const cellCount = startOffset + daysInMonth <= 35 ? 35 : 42;

  const cells: MonthCell[] = [];
  for (let i = 0; i < cellCount; i += 1) {
    const d = new Date(year, month, 1 - startOffset + i);
    const cy = d.getFullYear();
    const cm = d.getMonth();
    const cd = d.getDate();
    cells.push({
      key: dayKeyOf(cy, cm, cd),
      year: cy,
      month: cm,
      day: cd,
      outside: cy !== year || cm !== month,
    });
  }
  return cells;
}

function formatFriendlyDate(dateKey: string, updatedAt: string): string {
  const today = todayKey();
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(y!, m! - 1, d!);
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const yKey = dateToKey(yesterday);

  const hhmm = updatedAt
    ? new Date(updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
    : '';
  if (dateKey === today) return hhmm ? `今天 · ${hhmm}` : '今天';
  if (dateKey === yKey) return hhmm ? `昨天 · ${hhmm}` : '昨天';
  const wk = WEEKDAYS[(dt.getDay() + 6) % 7];
  return `周${wk} · ${m}月${d}日`;
}

function formatDayHeading(dateKey: string): string {
  const [, m, d] = dateKey.split('-').map(Number);
  return `${m}月${d}日 阅读`;
}

/** Smooth paper curl easing with natural release & settle */
function easePaperCurl(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return clamped < 0.5
    ? 2.2 * clamped * clamped * clamped
    : 1 - Math.pow(-2 * clamped + 2, 3) / 2;
}

interface MonthSheetProps {
  year: number;
  month: number;
  byDate: Map<string, CalendarDay>;
  hasPdfByKey: Map<string, boolean>;
  today: string;
  selectedDayKey: string | null;
  hoveredDayKey: string | null;
  interactive: boolean;
  isCurrentMonth: boolean;
  onPrevMonth: () => void;
  onNextMonth: () => void;
  onJumpToday: () => void;
  onSelectCell: (cell: MonthCell) => void;
}

function CalendarMonthSheet({
  year,
  month,
  byDate,
  hasPdfByKey,
  today,
  selectedDayKey,
  hoveredDayKey,
  interactive,
  isCurrentMonth,
  onPrevMonth,
  onNextMonth,
  onJumpToday,
  onSelectCell,
}: MonthSheetProps) {
  const cells = useMemo(() => buildMonthGrid(year, month), [year, month]);

  return (
    <>
      <div className="rc-sheet-head">
        <div className="rc-month-heading">
          <span className="rc-month-name">{month + 1}月</span>
          <span className="rc-month-year">{year}</span>
        </div>
        <div className="rc-sheet-nav">
          {!isCurrentMonth && interactive ? (
            <button type="button" className="rc-today-jump" onClick={onJumpToday}>
              本月
            </button>
          ) : null}
          <button
            type="button"
            className="rc-chev-btn"
            aria-label="上个月"
            disabled={!interactive}
            onClick={onPrevMonth}
          >
            <Icon name="left" size={15} />
          </button>
          <button
            type="button"
            className="rc-chev-btn"
            aria-label="下个月"
            disabled={!interactive}
            onClick={onNextMonth}
          >
            <Icon name="right" size={15} />
          </button>
        </div>
      </div>

      <div className="rc-weekdays" aria-hidden="true">
        {WEEKDAYS.map((w) => (
          <span key={w} className="rc-weekday">
            {w}
          </span>
        ))}
      </div>

      <div className="rc-grid" role="grid" aria-label={`${year}年${month + 1}月阅读日历`}>
        {cells.map((cell) => {
          const dayData = !cell.outside ? byDate.get(cell.key) : undefined;
          const primaryPaper = dayData?.papers?.[0];
          const hasPapers = Boolean(primaryPaper);
          const isToday = cell.key === today && !cell.outside;
          const isSelected = cell.key === selectedDayKey && !cell.outside;
          const isHovered = cell.key === hoveredDayKey && !cell.outside;
          const hasReadingSignal = Boolean(dayData?.papers?.some((p) => p.hasReading));
          const hasAnnotationSignal = Boolean(dayData?.papers?.some((p) => p.hasAnnotation));
          const canLoadPdf = Boolean(
            primaryPaper &&
              interactive &&
              isPdfCoverCandidate(primaryPaper, hasPdfByKey.get(primaryPaper.key)),
          );

          return (
            <button
              key={cell.key}
              type="button"
              disabled={!interactive}
              className={[
                'rc-day-cell',
                cell.outside ? 'is-outside' : '',
                isToday ? 'is-today' : '',
                isSelected ? 'is-selected' : '',
                isHovered ? 'is-hovered' : '',
                hasPapers ? 'has-papers' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              aria-label={
                hasPapers
                  ? `${cell.key}，阅读 ${dayData!.count} 篇，${formatDuration(dayData!.totalDurationSec)}`
                  : cell.key
              }
              aria-pressed={isSelected}
              title={
                hasPapers
                  ? `${cell.key} · ${formatDuration(dayData!.totalDurationSec, '已读')} · ${dayData!.count} 篇（${primaryPaper!.title}）`
                  : cell.key
              }
              onClick={() => onSelectCell(cell)}
            >
              {hasPapers && primaryPaper ? (
                <span className="rc-day-icon-wrap">
                  {dayData!.count >= 3 ? (
                    <span className="rc-day-stack-lip-2" aria-hidden="true" />
                  ) : null}
                  {dayData!.count >= 2 ? (
                    <span className="rc-day-stack-lip" aria-hidden="true" />
                  ) : null}
                  <PaperCoverThumb paper={primaryPaper} canLoadPdf={canLoadPdf} />
                  <DeepReadBadge
                    hasReading={hasReadingSignal}
                    hasAnnotation={hasAnnotationSignal}
                  />
                  <span className="rc-day-corner-num">{cell.day}</span>
                </span>
              ) : (
                <span className="rc-day-num">{cell.day}</span>
              )}
            </button>
          );
        })}
      </div>
    </>
  );
}

export interface ReadingCalendarSectionProps {
  phase: WorkspacePhase;
  onBack?: () => void;
  onOpenDocument: (id: string) => void;
  documents: { id: string; key: string; title: string; hasPdf?: boolean }[];
  onOpenWeeklyReport?: () => void;
}

type SortMode = 'duration' | 'date' | 'page';

interface PeelState {
  dir: 'next' | 'prev';
  /** Top sheet being peeled/unrolled */
  peelSheet: { year: number; month: number };
  /** Bottom sheet revealed underneath */
  underSheet: { year: number; month: number };
  /** 0 = fully covering bottom, 1 = completely peeled past spiral rings */
  progress: number;
  dragging: boolean;
}

export function ReadingCalendarSection({
  phase,
  onBack,
  onOpenDocument,
  documents,
  onOpenWeeklyReport,
}: ReadingCalendarSectionProps) {
  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth();
  const today = todayKey();

  const [data, setData] = useState<CalendarResponseWithGoals | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [goalEditorOpen, setGoalEditorOpen] = useState(false);
  const [goalSaving, setGoalSaving] = useState(false);
  const [goalDraft, setGoalDraft] = useState('30');
  const [goalMinutesOverride, setGoalMinutesOverride] = useState<number | null>(null);
  const goalWrapRef = useRef<HTMLDivElement | null>(null);

  const [view, setView] = useState<{ year: number; month: number }>({
    year: currentYear,
    month: currentMonth,
  });
  const [peel, setPeel] = useState<PeelState | null>(null);
  const rafRef = useRef<number | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startY: number;
    height: number;
    active: boolean;
    dir: 'next' | 'prev' | null;
    progress: number;
    baseView: { year: number; month: number };
  } | null>(null);

  const [selectedDayKey, setSelectedDayKey] = useState<string | null>(null);
  const [hoveredDayKey, setHoveredDayKey] = useState<string | null>(null);
  const [sortMode, setSortMode] = useState<SortMode>('duration');

  const [statsOpen, setStatsOpen] = useState(false);
  const [stats, setStats] = useState<StatsResponse | null>(null);
  const [trends, setTrends] = useState<TrendsResponse | null>(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const [statsError, setStatsError] = useState('');

  const load = useCallback(async () => {
    try {
      const result = (await api.calendar()) as CalendarResponseWithGoals;
      setData(result);
      if (result.goals?.dailyGoalMinutes) {
        setGoalMinutesOverride(result.goals.dailyGoalMinutes);
      }
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const onLogged = () => {
      void load();
    };
    window.addEventListener('readx:reading-logged', onLogged);
    return () => window.removeEventListener('readx:reading-logged', onLogged);
  }, [load]);

  useEffect(() => {
    if (!goalEditorOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !goalWrapRef.current?.contains(event.target)) {
        setGoalEditorOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setGoalEditorOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [goalEditorOpen]);

  useEffect(() => {
    if (!statsOpen || stats) return;
    const controller = new AbortController();
    setStatsLoading(true);
    setStatsError('');
    Promise.all([
      api.stats(controller.signal),
      api.trends(controller.signal).catch(() => null),
    ])
      .then(([value, trendValue]) => {
        setStats(value);
        setTrends(trendValue);
      })
      .catch((cause: unknown) => {
        if (cause instanceof DOMException && cause.name === 'AbortError') return;
        setStatsError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setStatsLoading(false);
      });
    return () => controller.abort();
  }, [statsOpen, stats]);

  const stopRaf = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  useEffect(() => () => stopRaf(), [stopRaf]);

  const byDate = useMemo(() => {
    const map = new Map<string, CalendarDay>();
    for (const day of data?.days ?? []) map.set(day.date, day);
    return map;
  }, [data]);

  /** Fluid 60fps RAF cylindrical paper-curl animation */
  const animatePeel = useCallback(
    (
      dir: 'next' | 'prev',
      peelSheet: { year: number; month: number },
      underSheet: { year: number; month: number },
      fromProgress: number,
      toProgress: number,
      finalView: { year: number; month: number },
      durationMs = 560,
    ) => {
      stopRaf();
      const reduced =
        typeof window !== 'undefined' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (reduced) {
        setView(finalView);
        setPeel(null);
        return;
      }
      const startTime = performance.now();
      const step = (nowTs: number) => {
        const raw = Math.min(1, (nowTs - startTime) / durationMs);
        const eased = easePaperCurl(raw);
        const cur = fromProgress + (toProgress - fromProgress) * eased;
        setPeel({
          dir,
          peelSheet,
          underSheet,
          progress: cur,
          dragging: false,
        });
        if (raw < 1) {
          rafRef.current = requestAnimationFrame(step);
        } else {
          rafRef.current = null;
          setView(finalView);
          setPeel(null);
        }
      };
      rafRef.current = requestAnimationFrame(step);
    },
    [stopRaf],
  );

  const navigateMonth = useCallback(
    (delta: number, keepSelectedDay: string | null = null) => {
      if (delta === 0) {
        if (keepSelectedDay !== null) setSelectedDayKey(keepSelectedDay);
        return;
      }
      const targetDate = new Date(view.year, view.month + delta, 1);
      const next = { year: targetDate.getFullYear(), month: targetDate.getMonth() };
      const dir: 'next' | 'prev' = delta > 0 ? 'next' : 'prev';

      setSelectedDayKey(keepSelectedDay);
      setHoveredDayKey(null);
      setView(next);

      if (dir === 'next') {
        // Outgoing sheet peels smoothly from bottom (0) up past spiral rings (1), revealing `next` underneath
        animatePeel('next', view, next, 0, 1, next, 580);
      } else {
        // Earlier month unrolls smoothly from top spiral rings (1) down onto `view` (0)
        animatePeel('prev', next, view, 1, 0, next, 560);
      }
    },
    [view, animatePeel],
  );

  const jumpToCurrentMonth = useCallback(() => {
    const curTotal = currentYear * 12 + currentMonth;
    const viewTotal = view.year * 12 + view.month;
    const diff = curTotal - viewTotal;
    if (diff !== 0) navigateMonth(diff, null);
    else setSelectedDayKey(null);
  }, [currentYear, currentMonth, view.year, view.month, navigateMonth]);

  // Interactive mouse/touch vertical drag-to-peel directly on the calendar sheet
  const onStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement)?.closest?.('button')) return;
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect || rect.height < 80) return;
    stopRaf();
    dragRef.current = {
      pointerId: e.pointerId,
      startY: e.clientY,
      height: rect.height,
      active: false,
      dir: null,
      progress: 0,
      baseView: view,
    };
  };

  const onStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const dr = dragRef.current;
    if (!dr || dr.pointerId !== e.pointerId) return;
    const dy = dr.startY - e.clientY; // positive = dragging upward (peel to next month)
    if (!dr.active && Math.abs(dy) < 12) return;
    dr.active = true;
    if (!dr.dir) {
      dr.dir = dy >= 0 ? 'next' : 'prev';
    }
    const base = dr.baseView;
    if (dr.dir === 'next') {
      const nextDate = new Date(base.year, base.month + 1, 1);
      const next = { year: nextDate.getFullYear(), month: nextDate.getMonth() };
      const p = Math.max(0, Math.min(1, dy / (dr.height * 0.78)));
      dr.progress = p;
      setPeel({ dir: 'next', peelSheet: base, underSheet: next, progress: p, dragging: true });
    } else {
      const prevDate = new Date(base.year, base.month - 1, 1);
      const prev = { year: prevDate.getFullYear(), month: prevDate.getMonth() };
      const p = Math.max(0, Math.min(1, 1 - (-dy) / (dr.height * 0.78)));
      dr.progress = p;
      setPeel({ dir: 'prev', peelSheet: prev, underSheet: base, progress: p, dragging: true });
    }
  };

  const finishStageDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const dr = dragRef.current;
    if (!dr || dr.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (!dr.active || !dr.dir) return;
    const base = dr.baseView;
    if (dr.dir === 'next') {
      const nextDate = new Date(base.year, base.month + 1, 1);
      const next = { year: nextDate.getFullYear(), month: nextDate.getMonth() };
      if (dr.progress >= 0.24) {
        setSelectedDayKey(null);
        setView(next);
        animatePeel('next', base, next, dr.progress, 1, next, 380);
      } else {
        animatePeel('next', base, next, dr.progress, 0, base, 280);
      }
    } else {
      const prevDate = new Date(base.year, base.month - 1, 1);
      const prev = { year: prevDate.getFullYear(), month: prevDate.getMonth() };
      if (dr.progress <= 0.76) {
        setSelectedDayKey(null);
        setView(prev);
        animatePeel('prev', prev, base, dr.progress, 0, prev, 380);
      } else {
        animatePeel('prev', prev, base, dr.progress, 1, base, 280);
      }
    }
  };

  // Keyboard month flip
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        navigateMonth(-1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        navigateMonth(1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navigateMonth]);

  const monthPrefix = `${view.year}-${String(view.month + 1).padStart(2, '0')}-`;
  const monthDays = useMemo(
    () => (data?.days ?? []).filter((d) => d.date.startsWith(monthPrefix)),
    [data, monthPrefix],
  );
  const monthDurationSec = useMemo(
    () =>
      monthDays.reduce(
        (sum, d) =>
          sum +
          (d.totalDurationSec ??
            d.papers.reduce((ps, p) => ps + (p.durationSec ?? 0), 0)),
        0,
      ),
    [monthDays],
  );
  const allTimeDurationSec = useMemo(
    () =>
      data?.totalDurationSec ??
      (data?.days ?? []).reduce((sum, d) => sum + (d.totalDurationSec ?? 0), 0),
    [data],
  );
  const monthActiveDays = monthDays.length;

  const goalsSummary = useMemo<CalendarGoalsSummary>(() => {
    const serverGoals = data?.goals;
    if (serverGoals) {
      return {
        ...serverGoals,
        dailyGoalMinutes: goalMinutesOverride ?? serverGoals.dailyGoalMinutes,
      };
    }
    const todayRec = byDate.get(today);
    const todaySeconds = todayRec?.totalDurationSec ?? 0;
    const nowDate = new Date();
    const todayLocal = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
    const thisMonday = addDays(todayLocal, -((todayLocal.getDay() + 6) % 7));
    const lastMonday = addDays(thisMonday, -7);
    let thisWeekSeconds = 0;
    let lastWeekSeconds = 0;
    for (let i = 0; i < 7; i += 1) {
      const dThis = addDays(thisMonday, i);
      if (dThis <= todayLocal) {
        thisWeekSeconds += byDate.get(dateToKey(dThis))?.totalDurationSec ?? 0;
      }
      const dLast = addDays(lastMonday, i);
      lastWeekSeconds += byDate.get(dateToKey(dLast))?.totalDurationSec ?? 0;
    }
    const weekDeltaPct =
      lastWeekSeconds > 0
        ? Math.round(((thisWeekSeconds - lastWeekSeconds) / lastWeekSeconds) * 100)
        : thisWeekSeconds > 0
          ? null
          : 0;
    return {
      dailyGoalMinutes: goalMinutesOverride ?? 30,
      todaySeconds,
      currentStreakDays: 0,
      longestStreakDays: 0,
      thisWeekSeconds,
      lastWeekSeconds,
      weekDeltaPct,
    };
  }, [data, byDate, today, goalMinutesOverride]);

  const dailyGoalMinutes = goalsSummary.dailyGoalMinutes;
  const todayMinutes = Math.floor(goalsSummary.todaySeconds / 60);
  const todayGoalPct = Math.min(
    100,
    Math.round((goalsSummary.todaySeconds / Math.max(1, dailyGoalMinutes * 60)) * 100),
  );
  const todayGoalAchieved = goalsSummary.todaySeconds >= dailyGoalMinutes * 60;

  const saveDailyGoal = useCallback(async (minutes: number) => {
    const clamped = Math.max(5, Math.min(480, Math.round(minutes)));
    setGoalSaving(true);
    try {
      const res = await request<{ dailyGoalMinutes: number; saved?: boolean }>('/v1/calendar/goals', {
        method: 'PUT',
        body: { dailyGoalMinutes: clamped },
      });
      const savedMinutes = res?.dailyGoalMinutes ?? clamped;
      setGoalMinutesOverride(savedMinutes);
      setGoalDraft(String(savedMinutes));
      setGoalEditorOpen(false);
      void load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setGoalSaving(false);
    }
  }, [load]);

  const weekDeltaInfo = useMemo(() => {
    const pct = goalsSummary.weekDeltaPct;
    if (pct === null) {
      return goalsSummary.thisWeekSeconds > 0
        ? { label: '新增', tone: 'up' as const }
        : { label: '持平', tone: 'flat' as const };
    }
    if (pct > 0) return { label: `+${pct}%`, tone: 'up' as const };
    if (pct < 0) return { label: `${pct}%`, tone: 'down' as const };
    return { label: '持平', tone: 'flat' as const };
  }, [goalsSummary.weekDeltaPct, goalsSummary.thisWeekSeconds]);

  interface PaperDurationRow {
    key: string;
    title: string;
    format: string;
    page?: number;
    latestDate: string;
    latestUpdatedAt: string;
    durationSec: number;
    dayCount: number;
    hasReading: boolean;
    hasAnnotation: boolean;
  }

  const displayedPapers = useMemo<PaperDurationRow[]>(() => {
    if (selectedDayKey) {
      const day = byDate.get(selectedDayKey);
      if (!day) return [];
      return day.papers
        .map((p) => ({
          key: p.key,
          title: p.title,
          format: p.format,
          page: p.page,
          latestDate: day.date,
          latestUpdatedAt: p.updatedAt,
          durationSec: p.durationSec ?? 0,
          dayCount: 1,
          hasReading: Boolean(p.hasReading),
          hasAnnotation: Boolean(p.hasAnnotation),
        }))
        .sort((a, b) => {
          if (sortMode === 'duration') {
            return b.durationSec - a.durationSec || b.latestUpdatedAt.localeCompare(a.latestUpdatedAt);
          }
          if (sortMode === 'page') return (b.page ?? 0) - (a.page ?? 0);
          return b.latestUpdatedAt.localeCompare(a.latestUpdatedAt);
        });
    }

    // Aggregate per paper across the displayed month so each paper shows its total reading duration this month
    const agg = new Map<string, PaperDurationRow>();
    for (const day of monthDays) {
      for (const p of day.papers) {
        const prev = agg.get(p.key);
        if (!prev) {
          agg.set(p.key, {
            key: p.key,
            title: p.title,
            format: p.format,
            page: p.page,
            latestDate: day.date,
            latestUpdatedAt: p.updatedAt,
            durationSec: p.durationSec ?? 0,
            dayCount: 1,
            hasReading: Boolean(p.hasReading),
            hasAnnotation: Boolean(p.hasAnnotation),
          });
        } else {
          prev.durationSec += p.durationSec ?? 0;
          prev.dayCount += 1;
          prev.hasReading = prev.hasReading || Boolean(p.hasReading);
          prev.hasAnnotation = prev.hasAnnotation || Boolean(p.hasAnnotation);
          if ((p.updatedAt || day.date) > (prev.latestUpdatedAt || prev.latestDate)) {
            prev.latestDate = day.date;
            prev.latestUpdatedAt = p.updatedAt;
            if (p.page) prev.page = p.page;
          }
        }
      }
    }
    return Array.from(agg.values()).sort((a, b) => {
      if (sortMode === 'duration') {
        return b.durationSec - a.durationSec || b.latestUpdatedAt.localeCompare(a.latestUpdatedAt);
      }
      if (sortMode === 'page') return (b.page ?? 0) - (a.page ?? 0);
      return b.latestUpdatedAt.localeCompare(a.latestUpdatedAt);
    });
  }, [selectedDayKey, byDate, monthDays, sortMode]);

  const maxRowDuration = useMemo(
    () => Math.max(1, ...displayedPapers.map((p) => p.durationSec)),
    [displayedPapers],
  );
  const monthUniquePaperCount = useMemo(() => {
    const s = new Set<string>();
    for (const d of monthDays) for (const p of d.papers) s.add(p.key);
    return s.size;
  }, [monthDays]);

  // Bottom 52-week heatmap data
  const heatmapWeeks = useMemo(() => buildHeatmapWeeks(), []);
  const heatmapMonthLabels = useMemo(() => {
    const out: Array<{ col: number; label: string }> = [];
    heatmapWeeks.forEach((wk, idx) => {
      const first = wk.find((d) => d.getDate() === 1);
      if (first) out.push({ col: idx + 1, label: MONTHS_SHORT[first.getMonth()]! });
    });
    return out;
  }, [heatmapWeeks]);
  const heatmapStats = useMemo(() => {
    let activeDays = 0;
    let totalSec = 0;
    let totalReads = 0;
    for (const wk of heatmapWeeks) {
      for (const d of wk) {
        if (isFutureDate(d)) continue;
        const rec = byDate.get(dateToKey(d));
        if (rec && (rec.count > 0 || (rec.totalDurationSec ?? 0) > 0)) {
          activeDays += 1;
          totalSec += rec.totalDurationSec ?? 0;
          totalReads += rec.count;
        }
      }
    }
    return { activeDays, totalSec, totalReads };
  }, [heatmapWeeks, byDate]);

  const idByKey = useMemo(() => new Map(documents.map((doc) => [doc.key, doc.id])), [documents]);
  const hasPdfByKey = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const doc of documents) {
      if (typeof doc.hasPdf === 'boolean') map.set(doc.key, doc.hasPdf);
    }
    return map;
  }, [documents]);
  const openPaperByKey = (key: string) => {
    const id = idByKey.get(key);
    if (id) onOpenDocument(id);
  };

  const handleSelectCell = (cell: MonthCell) => {
    if (cell.outside) {
      const targetTotal = cell.year * 12 + cell.month;
      const curTotal = view.year * 12 + view.month;
      navigateMonth(targetTotal - curTotal, cell.key);
      return;
    }
    setSelectedDayKey((prev) => (prev === cell.key ? null : cell.key));
  };

  const handleHeatmapClick = (date: Date) => {
    const k = dateToKey(date);
    const targetTotal = date.getFullYear() * 12 + date.getMonth();
    const curTotal = view.year * 12 + view.month;
    if (targetTotal !== curTotal) {
      navigateMonth(targetTotal - curTotal, k);
    } else {
      setSelectedDayKey((prev) => (prev === k ? null : k));
    }
  };

  const cycleSort = () => {
    setSortMode((prev) => (prev === 'duration' ? 'date' : prev === 'date' ? 'page' : 'duration'));
  };

  const sortLabel = sortMode === 'duration' ? '按时长' : sortMode === 'date' ? '按日期' : '按页码';
  const isCurrentMonth = view.year === currentYear && view.month === currentMonth;

  // Peel visual geometry (0 = flat at bottom, 1 = completely peeled past spiral rings)
  const underSheet = peel ? peel.underSheet : view;
  const peelP = peel ? peel.progress : 0;
  const curlArc = Math.sin(peelP * Math.PI);
  const curlHeightPx = Math.max(0, Math.pow(curlArc, 0.78) * 76);
  const peelPct = peelP * 100;
  const shadowHeightPx = Math.max(0, curlArc * 68 + 14);

  return (
    <div className="rc-shell">
      <header className="rc-topbar">
        <div className="rc-topbar-left">
          {onBack ? (
            <button
              type="button"
              className="rc-nav-icon-btn"
              onClick={onBack}
              aria-label="返回书库"
              title="返回书库"
            >
              <Icon name="left" size={18} />
            </button>
          ) : null}
        </div>

        <h1 className="rc-topbar-title">阅读日历</h1>

        <div className="rc-topbar-right">
          {onOpenWeeklyReport ? (
            <button
              type="button"
              className="rc-top-pill"
              onClick={onOpenWeeklyReport}
            >
              <Icon name="sparkles" size={13} />
              <span>生成周报</span>
            </button>
          ) : null}
          <button
            type="button"
            className={`rc-top-pill${statsOpen ? ' is-active' : ''}`}
            onClick={() => setStatsOpen((v) => !v)}
          >
            <span>{statsOpen ? '收起统计' : '书库统计'}</span>
          </button>
        </div>
      </header>

      <div className="rc-scroll">
        <div className="rc-stage">
          {error ? <p className="rc-error-banner">{error}</p> : null}

          {/* Top Hero: Total Reading Duration + Goals / Streak / Weekly Trend */}
          <div className="rc-hero-bar">
            <div className="rc-hero-left">
              <div className={`rc-hero-value${peel ? ' is-changing' : ''}`}>
                {data ? formatDuration(monthDurationSec) : '—'}
              </div>
              <div className="rc-hero-sub">
                {isCurrentMonth ? '本月阅读时长' : `${view.year}年${view.month + 1}月阅读时长`}
                {' · '}读过 {monthUniquePaperCount} 篇 · 活跃 {monthActiveDays} 天
              </div>
            </div>

            <div className="rc-hero-metrics">
              <div className="rc-goal-wrap" ref={goalWrapRef}>
                <button
                  type="button"
                  className={`rc-metric-pill rc-goal-pill${todayGoalAchieved ? ' is-achieved' : ''}${goalEditorOpen ? ' is-open' : ''}`}
                  aria-haspopup="dialog"
                  aria-expanded={goalEditorOpen}
                  title="点击调整每日阅读目标"
                  onClick={() => {
                    setGoalDraft(String(dailyGoalMinutes));
                    setGoalEditorOpen((v) => !v);
                  }}
                >
                  <GoalRingSvg pct={todayGoalPct} achieved={todayGoalAchieved} />
                  <span className="rc-metric-text">
                    <span className="rc-metric-label">今日目标</span>
                    <strong>
                      {todayMinutes} / {dailyGoalMinutes}m
                    </strong>
                  </span>
                </button>

                {goalEditorOpen ? (
                  <div className="rc-goal-popover" role="dialog" aria-label="每日阅读目标">
                    <div className="rc-goal-popover-head">
                      <span>每日目标</span>
                      <span>5–480 分钟</span>
                    </div>
                    <div className="rc-goal-presets">
                      {GOAL_PRESETS.map((mins) => (
                        <button
                          key={mins}
                          type="button"
                          disabled={goalSaving}
                          className={`rc-goal-chip${dailyGoalMinutes === mins ? ' is-selected' : ''}`}
                          onClick={() => void saveDailyGoal(mins)}
                        >
                          {mins}m
                        </button>
                      ))}
                    </div>
                    <form
                      className="rc-goal-custom-row"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const parsed = Number(goalDraft);
                        if (Number.isFinite(parsed) && parsed > 0) {
                          void saveDailyGoal(parsed);
                        }
                      }}
                    >
                      <input
                        type="number"
                        min={5}
                        max={480}
                        step={5}
                        aria-label="自定义目标分钟数"
                        className="rc-goal-input"
                        value={goalDraft}
                        onChange={(e) => setGoalDraft(e.target.value)}
                      />
                      <span className="rc-goal-unit">分钟</span>
                      <button
                        type="submit"
                        disabled={goalSaving}
                        className="rc-goal-save-btn"
                      >
                        保存
                      </button>
                    </form>
                  </div>
                ) : null}
              </div>

              <div
                className={`rc-metric-pill rc-streak-pill${goalsSummary.currentStreakDays > 0 ? ' is-active' : ''}`}
                title={`当前连续 ${goalsSummary.currentStreakDays} 天，历史最长 ${goalsSummary.longestStreakDays} 天`}
              >
                <Icon name="lightning" size={13} className="rc-streak-icon" />
                <span>
                  连续 <strong>{goalsSummary.currentStreakDays}</strong> 天 · 最长{' '}
                  {goalsSummary.longestStreakDays} 天
                </span>
              </div>

              <div
                className="rc-metric-pill rc-week-pill"
                title={`本周 ${formatDuration(goalsSummary.thisWeekSeconds)} · 上周 ${formatDuration(goalsSummary.lastWeekSeconds)}`}
              >
                <span>
                  本周 <strong>{formatCompactMinutes(goalsSummary.thisWeekSeconds)}</strong>
                </span>
                <span className={`rc-week-delta is-${weekDeltaInfo.tone}`}>
                  {weekDeltaInfo.label}
                </span>
              </div>

              <div className="rc-hero-total-pill">
                <span>总计</span>
                <strong>{data ? formatDuration(allTimeDurationSec) : '—'}</strong>
                <span>· {data?.totalPapers ?? 0} 篇</span>
              </div>
            </div>
          </div>

          <div className="rc-main-split">
            {/* Left Column: Flexible Spiral-Bound Desk Calendar */}
            <div className="rc-cal-col">
              <div className="rc-spiral-deck">
                <div className="rc-rings-row" aria-hidden="true">
                  {Array.from({ length: SPIRAL_RING_COUNT }).map((_, i) => (
                    <span key={i} className="rc-ring-unit">
                      <span className="rc-ring-wire" />
                      <span className="rc-ring-hole" />
                    </span>
                  ))}
                </div>

                <div
                  ref={stageRef}
                  className={`rc-card-stage${peel?.dragging ? ' is-dragging' : ''}`}
                  onPointerDown={onStagePointerDown}
                  onPointerMove={onStagePointerMove}
                  onPointerUp={finishStageDrag}
                  onPointerCancel={finishStageDrag}
                >
                  <div className="rc-sheet rc-sheet-under">
                    <CalendarMonthSheet
                      year={underSheet.year}
                      month={underSheet.month}
                      byDate={byDate}
                      hasPdfByKey={hasPdfByKey}
                      today={today}
                      selectedDayKey={selectedDayKey}
                      hoveredDayKey={hoveredDayKey}
                      interactive={!peel}
                      isCurrentMonth={
                        underSheet.year === currentYear && underSheet.month === currentMonth
                      }
                      onPrevMonth={() => navigateMonth(-1)}
                      onNextMonth={() => navigateMonth(1)}
                      onJumpToday={jumpToCurrentMonth}
                      onSelectCell={handleSelectCell}
                    />
                  </div>

                  {peel ? (
                    <>
                      {/* Dynamic feathered shadow cast onto the revealed under-sheet */}
                      <div
                        className="rc-curl-shadow"
                        aria-hidden="true"
                        style={{
                          top: `${Math.max(0, 100 - peelPct)}%`,
                          height: `${shadowHeightPx}px`,
                          opacity: Math.min(1, curlArc * 1.15),
                        }}
                      />

                      {/* Peeling top sheet progressively clipped from bottom upward */}
                      <div
                        className="rc-sheet rc-sheet-peel"
                        aria-hidden="true"
                        style={{
                          clipPath: `inset(0 0 ${peelPct.toFixed(2)}% 0 round 22px)`,
                        }}
                      >
                        <CalendarMonthSheet
                          year={peel.peelSheet.year}
                          month={peel.peelSheet.month}
                          byDate={byDate}
                          hasPdfByKey={hasPdfByKey}
                          today={today}
                          selectedDayKey={null}
                          hoveredDayKey={null}
                          interactive={false}
                          isCurrentMonth={
                            peel.peelSheet.year === currentYear &&
                            peel.peelSheet.month === currentMonth
                          }
                          onPrevMonth={() => {}}
                          onNextMonth={() => {}}
                          onJumpToday={() => {}}
                          onSelectCell={() => {}}
                        />
                      </div>

                      {/* Flexible cylindrical rolled-paper curl band gliding along the peel line */}
                      {curlHeightPx > 1 ? (
                        <div
                          className="rc-curl-roll"
                          aria-hidden="true"
                          style={{
                            bottom: `${Math.min(98, peelPct).toFixed(2)}%`,
                            height: `${curlHeightPx.toFixed(1)}px`,
                            opacity: Math.min(1, curlArc * 2.2),
                            transform: `scaleX(${(1 + curlArc * 0.012).toFixed(4)}) translateY(${(curlArc * 3).toFixed(1)}px)`,
                          }}
                        />
                      ) : null}
                    </>
                  ) : null}
                </div>
              </div>
            </div>

            {/* Right Column: Per-Paper Reading Duration List */}
            <div className="rc-feed-col">
              <section className="rc-list-section" aria-label="论文阅读时长">
                <div className="rc-list-head">
                  <div className="rc-list-title-wrap">
                    <h2 className="rc-list-title">
                      {selectedDayKey ? formatDayHeading(selectedDayKey) : '论文阅读时长'}
                    </h2>
                    {selectedDayKey ? (
                      <button
                        type="button"
                        className="rc-clear-day-btn"
                        onClick={() => setSelectedDayKey(null)}
                      >
                        查看全月
                      </button>
                    ) : null}
                  </div>

                  <button
                    type="button"
                    className="rc-sort-pill"
                    onClick={cycleSort}
                    title="切换排序方式"
                  >
                    <span>{sortLabel}</span>
                    <Icon name="down" size={12} />
                  </button>
                </div>

                {displayedPapers.length > 0 ? (
                  <ul className="rc-list">
                    {displayedPapers.map((item) => {
                      const canOpen = Boolean(idByKey.get(item.key));
                      const canLoadPdf = isPdfCoverCandidate(item, hasPdfByKey.get(item.key));
                      const barPct =
                        item.durationSec > 0
                          ? Math.max(6, Math.round((item.durationSec / maxRowDuration) * 100))
                          : 0;
                      return (
                        <li key={`${item.latestDate}:${item.key}`}>
                          <button
                            type="button"
                            className="rc-paper-row"
                            disabled={!canOpen}
                            onClick={() => openPaperByKey(item.key)}
                            onMouseEnter={() => setHoveredDayKey(item.latestDate)}
                            onMouseLeave={() => setHoveredDayKey(null)}
                          >
                            <span className="rc-row-icon-wrap">
                              <PaperCoverThumb paper={item} canLoadPdf={canLoadPdf} />
                              <DeepReadBadge
                                hasReading={item.hasReading}
                                hasAnnotation={item.hasAnnotation}
                              />
                            </span>

                            <span className="rc-row-body">
                              <span className="rc-row-title">{item.title || item.key}</span>
                              <span className="rc-row-meta">
                                <span>{formatFriendlyDate(item.latestDate, item.latestUpdatedAt)}</span>
                                {!selectedDayKey && item.dayCount > 1 ? (
                                  <span>· {item.dayCount} 天</span>
                                ) : null}
                                {item.hasReading ? <span>· 精读</span> : null}
                                {item.hasAnnotation ? <span>· 批注</span> : null}
                              </span>
                              {barPct > 0 ? (
                                <span className="rc-row-dur-bar" aria-hidden="true">
                                  <span className="rc-row-dur-fill" style={{ width: `${barPct}%` }} />
                                </span>
                              ) : null}
                            </span>

                            <span className="rc-row-right">
                              <span className="rc-row-dur">
                                {formatDuration(item.durationSec, '已打开')}
                              </span>
                              <span className="rc-row-page">
                                {isSectionFormat(item.format)
                                  ? formatBadgeLabel(item.format)
                                  : `第 ${item.page || 1} 页`}
                              </span>
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <div className="rc-empty-state">
                    {phase.kind !== 'ready'
                      ? '书库加载中…'
                      : selectedDayKey
                        ? '这一天暂无阅读记录'
                        : `${view.year}年${view.month + 1}月暂无阅读记录`}
                  </div>
                )}
              </section>
            </div>
          </div>

          {/* Bottom Full-Width Daily Reading Heatmap */}
          <section className="rc-heatmap-card" aria-label="每日阅读热力图">
            <div className="rc-heatmap-head">
              <div className="rc-heatmap-title-group">
                <h2 className="rc-heatmap-title">每日阅读热力图</h2>
                <span className="rc-heatmap-summary">
                  近一年活跃 {heatmapStats.activeDays} 天 · {formatDuration(heatmapStats.totalSec)} · {heatmapStats.totalReads} 次阅读
                </span>
              </div>
              <div className="rc-heatmap-legend" aria-hidden="true">
                <span>少</span>
                {HEAT_LEVELS.map((lvl) => (
                  <span key={lvl} className={`rc-hm-cell l${lvl} is-static`} />
                ))}
                <span>多</span>
              </div>
            </div>

            <div className="rc-hm-scroll">
              <div className="rc-hm-inner">
                <div
                  className="rc-hm-months"
                  style={{ gridTemplateColumns: `repeat(${heatmapWeeks.length}, minmax(0, 1fr))` }}
                >
                  {heatmapMonthLabels.map((m) => (
                    <span
                      key={`${m.col}-${m.label}`}
                      className="rc-hm-month-label"
                      style={{ gridColumn: m.col }}
                    >
                      {m.label}
                    </span>
                  ))}
                </div>

                <div className="rc-hm-body">
                  <div className="rc-hm-weekdays" aria-hidden="true">
                    {WEEKDAYS.map((w, idx) => (
                      <span key={w}>{idx % 2 === 0 ? w : ''}</span>
                    ))}
                  </div>
                  <div
                    className="rc-hm-grid"
                    style={{ gridTemplateColumns: `repeat(${heatmapWeeks.length}, minmax(0, 1fr))` }}
                  >
                    {heatmapWeeks.map((week, wIdx) =>
                      week.map((date, dIdx) => {
                        const k = dateToKey(date);
                        const future = isFutureDate(date);
                        const rec = !future ? byDate.get(k) : undefined;
                        const lvl = future ? 0 : heatLevelOf(rec);
                        const isSel = selectedDayKey === k;
                        const durLabel = rec ? formatDuration(rec.totalDurationSec, '已读') : '0 分钟';
                        return (
                          <button
                            key={k}
                            type="button"
                            disabled={future}
                            className={[
                              'rc-hm-cell',
                              `l${lvl}`,
                              future ? 'is-future' : '',
                              isSel ? 'is-selected' : '',
                            ]
                              .filter(Boolean)
                              .join(' ')}
                            style={{ gridColumn: wIdx + 1, gridRow: dIdx + 1 }}
                            title={
                              future
                                ? k
                                : `${k} · ${durLabel} · ${rec?.count ?? 0} 篇`
                            }
                            aria-label={`${k}，${durLabel}，${rec?.count ?? 0} 篇`}
                            onClick={() => handleHeatmapClick(date)}
                          />
                        );
                      }),
                    )}
                  </div>
                </div>
              </div>
            </div>
          </section>

          {statsOpen ? (
            <div className="rc-stats-wrap">
              <LibraryStatsPanel
                stats={stats}
                trends={trends}
                loading={statsLoading}
                error={statsError}
              />
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
