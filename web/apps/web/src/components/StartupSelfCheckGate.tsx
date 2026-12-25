import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { api, type RuntimeSelfCheckItem, type RuntimeSelfCheckSnapshot } from '../api/client';
import {
  DissolveThinkingOrb,
  GlassButton,
  GlassSwap,
  RxBorderBeam,
  sweepFrom,
  sweepPage,
  useAppDarkTheme,
  type DissolveThinkingOrbOptions,
} from './leibox';
import { Icon } from './ui/Icon';
import './startupSelfCheck.css';

interface StartupSelfCheckGateProps {
  onReady?: () => void;
}

const SWEEP_GREEN: [string, string, string, string] = [
  '#009646',
  '#35ba00',
  '#8ceb5a',
  '#c4ff78',
];

function statusMeta(item: RuntimeSelfCheckItem) {
  switch (item.status) {
    case 'ok':
      return {
        label: '已就绪',
        icon: 'checkCircle' as const,
        tone: 'text-good',
        pill: 'bg-good/12 text-good border-good/25',
      };
    case 'installing':
      return {
        label: '自动安装中',
        icon: 'loader' as const,
        tone: 'text-accent animate-spin',
        pill: 'bg-accent/14 text-accent border-accent/30',
      };
    case 'optional_missing':
      return {
        label: '可选',
        icon: 'checkCircle' as const,
        tone: 'text-ink-faint',
        pill: 'bg-surface/80 text-ink-faint border-border',
      };
    case 'error':
      return {
        label: '待修复',
        icon: 'xCircle' as const,
        tone: 'text-bad',
        pill: 'bg-bad/12 text-bad border-bad/30',
      };
    default:
      return {
        label: '待安装',
        icon: 'warning' as const,
        tone: 'text-warn',
        pill: 'bg-warn/12 text-warn border-warn/30',
      };
  }
}

/**
 * 基于 LeiBox（Dissolve ThinkingOrb + RxBorderBeam + GlassButton + GlassSwap + sweepPage）
 * 构建的 ReadX 启动前环境自检与自动补齐门禁：
 * - 每次启动自动检查旧版 Go 书库映射、内置资源、Node.js、mathjax-full/fontkit/pdf-lib、Python 管线环境；
 * - 全部就绪时以 180 粒子球从扫描环丝滑变形为完成对勾后自然切入主界面；
 * - 检测到缺失依赖时自动展开液态玻璃安装面板并触发后台补齐，完成后可随波浪转场进入 ReadX。
 */
export function StartupSelfCheckGate({ onReady }: StartupSelfCheckGateProps) {
  const darkTheme = useAppDarkTheme();
  const [visible, setVisible] = useState(true);
  const [leaving, setLeaving] = useState(false);
  const [stage, setStage] = useState<'scanning' | 'panel' | 'passed'>('scanning');
  const [revealedCount, setRevealedCount] = useState(0);
  const [snapshot, setSnapshot] = useState<RuntimeSelfCheckSnapshot | null>(null);
  const [showLogs, setShowLogs] = useState(false);
  const [requestError, setRequestError] = useState('');

  const bootedRef = useRef(false);
  const autoRepairTriggeredRef = useRef(false);
  const repairedRef = useRef(false);
  const visibleRef = useRef(true);
  visibleRef.current = visible;
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const dismissTimerRef = useRef<number | null>(null);
  const leaveTimerRef = useRef<number | null>(null);
  const revealIntervalRef = useRef<number | null>(null);
  const enterBtnRef = useRef<HTMLDivElement | null>(null);
  const logEndRef = useRef<HTMLDivElement | null>(null);
  const scanStartedAtRef = useRef<number>(Date.now());

  const clearTimers = useCallback(() => {
    if (dismissTimerRef.current !== null) {
      window.clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
    if (leaveTimerRef.current !== null) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    if (revealIntervalRef.current !== null) {
      window.clearInterval(revealIntervalRef.current);
      revealIntervalRef.current = null;
    }
  }, []);

  const finishAndClose = useCallback(
    (useSweep = false) => {
      if (!visibleRef.current) return;
      clearTimers();
      const shouldReload = repairedRef.current;
      repairedRef.current = false;
      const closeNow = () => {
        visibleRef.current = false;
        setVisible(false);
        setLeaving(false);
        if (shouldReload) onReadyRef.current?.();
      };
      if (useSweep && enterBtnRef.current) {
        const played = sweepPage({
          ...sweepFrom(enterBtnRef.current),
          from: 'center',
          colors: SWEEP_GREEN,
          work: Promise.resolve(),
          change: () => {
            visibleRef.current = false;
            flushSync(() => {
              setVisible(false);
              setLeaving(false);
            });
            if (shouldReload) onReadyRef.current?.();
          },
        });
        if (played) return;
      }
      setLeaving(true);
      leaveTimerRef.current = window.setTimeout(closeNow, 520);
    },
    [clearTimers],
  );

  const schedulePassDismiss = useCallback(
    (delayMs: number) => {
      clearTimers();
      dismissTimerRef.current = window.setTimeout(() => {
        finishAndClose(false);
      }, delayMs);
    },
    [clearTimers, finishAndClose],
  );

  /** 逐项点亮 5 个必检胶囊（每项 ~240ms），点亮完毕后再把粒子球丝滑变形为对勾（done）并从容停留 1.8s 淡出。 */
  const playPassSequence = useCallback(
    (totalRequired: number) => {
      clearTimers();
      const count = Math.max(1, totalRequired);
      setRevealedCount(0);
      let step = 0;
      revealIntervalRef.current = window.setInterval(() => {
        step += 1;
        setRevealedCount(step);
        if (step >= count) {
          if (revealIntervalRef.current !== null) {
            window.clearInterval(revealIntervalRef.current);
            revealIntervalRef.current = null;
          }
          dismissTimerRef.current = window.setTimeout(() => {
            setStage('passed');
            schedulePassDismiss(1850);
          }, 260);
        }
      }, 240);
    },
    [clearTimers, schedulePassDismiss],
  );

  const triggerRepair = useCallback(async () => {
    repairedRef.current = true;
    setRequestError('');
    setShowLogs(true);
    setStage('panel');
    try {
      const next = await api.repairRuntimeSelfCheck();
      setSnapshot(next);
      if (next.ready && next.phase !== 'installing') {
        schedulePassDismiss(2200);
      }
    } catch (err) {
      setRequestError(err instanceof Error ? err.message : String(err));
    }
  }, [schedulePassDismiss]);

  const runCheck = useCallback(
    async (forceRecheck = false, autoRepair = true, keepPanel = false) => {
      clearTimers();
      setRequestError('');
      setLeaving(false);
      if (!keepPanel) {
        scanStartedAtRef.current = Date.now();
        setStage('scanning');
      }
      try {
        const snap = forceRecheck
          ? await api.recheckRuntimeSelfCheck()
          : await api.getRuntimeSelfCheck();
        setSnapshot(snap);
        if (snap.ready) {
          if (keepPanel) {
            setStage('panel');
            schedulePassDismiss(2200);
          } else {
            const reqCount = snap.items.filter((i) => i.required).length;
            const elapsed = Date.now() - scanStartedAtRef.current;
            const leadWait = Math.max(0, 380 - elapsed);
            dismissTimerRef.current = window.setTimeout(() => {
              playPassSequence(reqCount);
            }, leadWait);
          }
          return;
        }
        setStage('panel');
        if (
          autoRepair &&
          snap.phase !== 'installing' &&
          snap.autoInstallable &&
          !autoRepairTriggeredRef.current
        ) {
          autoRepairTriggeredRef.current = true;
          void triggerRepair();
        }
      } catch (err) {
        setRequestError(err instanceof Error ? err.message : String(err));
        setStage('panel');
      }
    },
    [clearTimers, playPassSequence, schedulePassDismiss, triggerRepair],
  );

  useEffect(() => {
    if (bootedRef.current) return;
    bootedRef.current = true;
    let cancelled = false;
    const boot = async () => {
      scanStartedAtRef.current = Date.now();
      for (let attempt = 0; attempt < 6; attempt += 1) {
        if (cancelled) return;
        try {
          const snap = await api.getRuntimeSelfCheck();
          if (cancelled) return;
          setSnapshot(snap);
          setRequestError('');
          if (snap.ready) {
            const reqCount = snap.items.filter((i) => i.required).length;
            const elapsed = Date.now() - scanStartedAtRef.current;
            const leadWait = Math.max(0, 380 - elapsed);
            dismissTimerRef.current = window.setTimeout(() => {
              if (cancelled) return;
              playPassSequence(reqCount);
            }, leadWait);
            return;
          }
          setStage('panel');
          if (snap.phase !== 'installing' && snap.autoInstallable && !autoRepairTriggeredRef.current) {
            autoRepairTriggeredRef.current = true;
            void triggerRepair();
          }
          return;
        } catch (err) {
          if (attempt === 5) {
            if (!cancelled) {
              setRequestError(err instanceof Error ? err.message : String(err));
              setStage('panel');
            }
            return;
          }
          await new Promise((r) => window.setTimeout(r, 420));
        }
      }
    };
    void boot();
    return () => {
      cancelled = true;
      clearTimers();
    };
    // 仅在首次挂载时执行一次启动自检，避免父组件重渲染重复触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!visible || snapshot?.phase === 'installing') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') finishAndClose(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [visible, snapshot?.phase, finishAndClose]);

  useEffect(() => {
    const reopen = () => {
      autoRepairTriggeredRef.current = false;
      setVisible(true);
      setLeaving(false);
      setStage('panel');
      void runCheck(true, true, true);
    };
    window.addEventListener('readx:translate-pack-missing', reopen);
    window.addEventListener('readx:open-selfcheck', reopen);
    return () => {
      window.removeEventListener('readx:translate-pack-missing', reopen);
      window.removeEventListener('readx:open-selfcheck', reopen);
    };
  }, [runCheck]);

  useEffect(() => {
    if (!visible || snapshot?.phase !== 'installing') return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void api
        .getRuntimeSelfCheck()
        .then((next) => {
          if (cancelled) return;
          setSnapshot(next);
          if (next.ready && next.phase !== 'installing') {
            schedulePassDismiss(2200);
          }
        })
        .catch(() => {
          /* ignore transient poll error */
        });
    }, 800);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [visible, snapshot?.phase, schedulePassDismiss]);

  useEffect(() => {
    if (showLogs && logEndRef.current) {
      logEndRef.current.scrollIntoView({ block: 'end' });
    }
  }, [showLogs, snapshot?.logs.length]);

  const isInstalling = snapshot?.phase === 'installing';
  const isReady = Boolean(snapshot?.ready) && !isInstalling;
  const hasError = Boolean(requestError || snapshot?.error || snapshot?.phase === 'error');
  const progress = isReady ? 100 : (snapshot?.progress ?? (stage === 'scanning' ? 28 : 12));

  const orbState: DissolveThinkingOrbOptions['state'] = useMemo(() => {
    if (stage === 'scanning') return 'searching';
    if (isInstalling) return 'thinking';
    if (stage === 'passed' || isReady) return 'done';
    if (hasError) return 'error';
    return 'searching';
  }, [stage, isInstalling, isReady, hasError]);

  const orbColor = useMemo(() => {
    if (orbState === 'done') return '#22c55e';
    if (orbState === 'error') return '#ef4444';
    return darkTheme === 'dark' ? '#93c5fd' : '#2563eb';
  }, [orbState, darkTheme]);

  const compactOrbOptions = useMemo<DissolveThinkingOrbOptions>(
    () => ({
      state: orbState,
      size: 92,
      interactive: true,
      showControls: false,
      color: orbColor,
      dots: 180,
      locale: 'zh',
    }),
    [orbState, orbColor],
  );

  const panelOrbOptions = useMemo<DissolveThinkingOrbOptions>(
    () => ({
      state: orbState,
      size: 76,
      interactive: true,
      showControls: false,
      color: orbColor,
      dots: 180,
      locale: 'zh',
    }),
    [orbState, orbColor],
  );

  const auraBackground =
    orbState === 'done'
      ? 'radial-gradient(circle at 50% 42%, rgba(34, 197, 94, 0.28), transparent 62%)'
      : orbState === 'error'
        ? 'radial-gradient(circle at 50% 42%, rgba(239, 68, 68, 0.26), transparent 62%)'
        : 'radial-gradient(circle at 50% 42%, rgba(59, 130, 246, 0.26), rgba(99, 102, 241, 0.14) 42%, transparent 66%)';

  if (!visible) return null;

  // 场景 1：正常启动极速扫描 & 全绿通过 — LeiBox 180 粒子球 + RxBorderBeam 液态玻璃胶囊
  if (stage === 'scanning' || stage === 'passed') {
    const reqItems = (snapshot?.items ?? []).filter((item) => item.required);
    return (
      <div
        className={`rx-selfcheck-backdrop fixed inset-0 z-[9998] flex items-center justify-center bg-canvas/72 p-4 backdrop-blur-xl ${leaving ? 'rx-selfcheck-backdrop--leaving' : ''}`}
        role="status"
        aria-live="polite"
        onClick={() => finishAndClose(false)}
      >
        <div className="rx-selfcheck-stage w-[min(92vw,440px)]">
          <RxBorderBeam
            active
            size="md"
            colorVariant={stage === 'passed' ? 'colorful' : 'ocean'}
            borderRadius={24}
            strength={0.78}
            duration={stage === 'passed' ? 2.8 : 3.4}
          >
            <div className="relative overflow-hidden rounded-[24px] border border-border/70 bg-surface-raised/88 px-6 py-6 shadow-2xl backdrop-blur-2xl">
              <div className="rx-selfcheck-aura" style={{ background: auraBackground }} />
              <div className="relative flex flex-col items-center text-center">
                <div className="mb-3 flex h-[104px] w-[104px] items-center justify-center">
                  <DissolveThinkingOrb options={compactOrbOptions} />
                </div>
                <div className="text-[15px] font-semibold tracking-tight text-ink">
                  <GlassSwap>
                    {stage === 'passed' ? 'ReadX 环境自检通过' : 'ReadX 启动自检中'}
                  </GlassSwap>
                </div>
                <div className="mt-1 text-xs text-ink-muted">
                  <GlassSwap>
                    {stage === 'passed'
                      ? snapshot?.mappedLegacyLibraries.length
                        ? `Typst 排版与 Python 环境已就绪 · 已映射 ${snapshot.mappedLegacyLibraries.length} 个旧版书库`
                        : 'Typst 排版引擎与 Python 翻译环境均已就绪'
                      : '正在逐项校验 Typst 排版引擎、Python 翻译环境与旧版书库映射…'}
                  </GlassSwap>
                </div>

                {reqItems.length > 0 ? (
                  <div className="mt-4 flex flex-wrap items-center justify-center gap-1.5">
                    {reqItems.map((item, idx) => {
                      const lit = stage === 'passed' || idx < revealedCount;
                      const activeNow = stage === 'scanning' && idx === revealedCount;
                      return (
                        <span
                          key={item.id}
                          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-all duration-300 ${
                            lit
                              ? 'border-good/30 bg-good/12 text-good scale-100 opacity-100'
                              : activeNow
                                ? 'border-accent/35 bg-accent/12 text-accent scale-100 opacity-100'
                                : 'border-border/70 bg-surface/60 text-ink-faint scale-95 opacity-60'
                          }`}
                        >
                          <Icon
                            name={lit ? 'check' : activeNow ? 'loader' : 'queue'}
                            size={11}
                            className={activeNow ? 'animate-spin' : undefined}
                          />
                          {item.id === 'library_mapping'
                            ? '书库映射'
                            : item.id === 'resources'
                              ? '内置资源'
                              : item.id === 'typst'
                                ? 'Typst'
                                : 'Python'}
                        </span>
                      );
                    })}
                  </div>
                ) : null}

                <p className="m-0 mt-4 text-[10px] text-ink-faint/80">
                  {stage === 'passed' ? '即将进入 ReadX · 点击任意处立即进入' : '点击任意处可跳过'}
                </p>
              </div>
            </div>
          </RxBorderBeam>
        </div>
      </div>
    );
  }

  // 场景 2：检测到缺失依赖 / 自动安装中 / 手动复检面板 — LeiBox 液态玻璃指挥舱
  return (
    <div
      className={`rx-selfcheck-backdrop fixed inset-0 z-[9998] flex items-center justify-center bg-canvas/78 p-4 backdrop-blur-xl ${leaving ? 'rx-selfcheck-backdrop--leaving' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label="ReadX 启动环境自检"
    >
      <div className="rx-selfcheck-stage w-[min(94vw,660px)]">
        <RxBorderBeam
          active={isInstalling || isReady}
          size="md"
          colorVariant={isReady ? 'colorful' : 'ocean'}
          borderRadius={24}
          strength={isInstalling ? 0.85 : 0.6}
          duration={isInstalling ? 2.4 : 3.6}
        >
          <div className="relative flex max-h-[88vh] flex-col overflow-hidden rounded-[24px] border border-border/75 bg-surface-raised/92 shadow-2xl backdrop-blur-2xl">
            <div className="rx-selfcheck-aura" style={{ background: auraBackground }} />

            {/* Header with live LeiBox ThinkingOrb */}
            <div className="relative flex items-center justify-between gap-4 border-b border-border/70 px-5 py-4">
              <div className="flex min-w-0 items-center gap-3.5">
                <div className="flex h-[76px] w-[76px] shrink-0 items-center justify-center rounded-2xl border border-border/60 bg-surface/65">
                  <DissolveThinkingOrb options={panelOrbOptions} />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-ink-faint">
                      READX · RUNTIME SELF-CHECK
                    </span>
                    <span className="rounded-full border border-border/80 bg-surface/80 px-2 py-0.5 font-mono text-[10px] tabular-nums text-ink-muted">
                      {progress}%
                    </span>
                  </div>
                  <h2 className="m-0 mt-1 text-base font-semibold text-ink">
                    <GlassSwap>
                      {isReady
                        ? '翻译与排版环境已就绪'
                        : isInstalling
                          ? '正在自动补齐翻译与排版环境…'
                          : '启动前环境自检'}
                    </GlassSwap>
                  </h2>
                  <p className="m-0 mt-0.5 truncate text-xs text-ink-muted">
                    <GlassSwap>
                      {snapshot?.currentStep || '检测 Typst 排版引擎、Python 翻译环境与内置字体资源'}
                    </GlassSwap>
                  </p>
                </div>
              </div>

              {!isInstalling ? (
                <button
                  type="button"
                  onClick={() => finishAndClose(false)}
                  aria-label="关闭"
                  className="shrink-0 rounded-xl p-2 text-ink-muted transition-colors hover:bg-surface hover:text-ink"
                >
                  <Icon name="x" size={16} />
                </button>
              ) : null}
            </div>

            {/* Shimmer Progress Bar */}
            <div className="relative h-1.5 w-full bg-surface/80">
              <div
                className={`h-full transition-all duration-500 ${isInstalling ? 'rx-selfcheck-bar-shimmer' : ''} ${
                  isReady ? 'bg-good' : hasError ? 'bg-bad' : 'bg-accent'
                }`}
                style={{ width: `${Math.max(8, Math.min(100, progress))}%` }}
              />
            </div>

            {/* Body */}
            <div className="relative flex flex-1 flex-col gap-3 overflow-y-auto px-5 py-4">
              {snapshot?.mappedLegacyLibraries.length ? (
                <div className="flex items-center gap-2.5 rounded-2xl border border-good/25 bg-good/8 px-3.5 py-2.5 text-xs">
                  <Icon name="folder" size={15} className="shrink-0 text-good" />
                  <span className="shrink-0 font-medium text-ink">已自动映射旧版 Go 文献库</span>
                  <span
                    className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-muted"
                    title={snapshot.mappedLegacyLibraries.join(' | ')}
                  >
                    {snapshot.mappedLegacyLibraries.join(' · ')}
                  </span>
                </div>
              ) : null}

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {(snapshot?.items ?? []).map((item, idx) => {
                  const meta = statusMeta(item);
                  return (
                    <div
                      key={item.id}
                      style={{ animationDelay: `${idx * 45}ms` }}
                      className="rx-selfcheck-item flex flex-col justify-between gap-1.5 rounded-2xl border border-border/75 bg-surface/65 px-3.5 py-2.5 backdrop-blur-md transition-colors"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <Icon name={meta.icon} size={15} className={`shrink-0 ${meta.tone}`} />
                          <span className="truncate text-xs font-semibold text-ink">{item.label}</span>
                        </div>
                        <span
                          className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium ${meta.pill}`}
                        >
                          {meta.label}
                        </span>
                      </div>
                      <p className="m-0 text-[11px] leading-relaxed text-ink-muted">
                        {item.detail}
                      </p>
                      {item.path ? (
                        <p
                          className="m-0 truncate font-mono text-[10px] text-ink-faint"
                          title={item.path}
                        >
                          {item.path}
                        </p>
                      ) : null}
                    </div>
                  );
                })}
              </div>

              {requestError || snapshot?.error ? (
                <div
                  className="rounded-2xl border border-bad/30 bg-bad/10 px-3.5 py-2.5 text-xs text-bad"
                  role="alert"
                >
                  {requestError || snapshot?.error}
                </div>
              ) : null}

              {snapshot?.logs && snapshot.logs.length > 0 ? (
                <div className="overflow-hidden rounded-2xl border border-border/75 bg-surface/75">
                  <button
                    type="button"
                    onClick={() => setShowLogs((v) => !v)}
                    className="flex w-full items-center justify-between px-3.5 py-2 text-xs font-medium text-ink-muted transition-colors hover:text-ink"
                  >
                    <span className="flex items-center gap-1.5">
                      <Icon name="code" size={14} />
                      实时安装日志（{snapshot.logs.length} 行）
                    </span>
                    <Icon name={showLogs ? 'up' : 'down'} size={14} />
                  </button>
                  {showLogs ? (
                    <div className="max-h-40 overflow-y-auto border-t border-border/60 px-3.5 py-2 font-mono text-[11px] leading-relaxed text-ink-muted">
                      {snapshot.logs.map((line, idx) => (
                        <div key={idx} className="whitespace-pre-wrap break-all">
                          {line}
                        </div>
                      ))}
                      <div ref={logEndRef} />
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>

            {/* Footer with LeiBox Liquid Glass Buttons */}
            <div className="relative flex flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-surface/55 px-5 py-3">
              <span
                className="max-w-[260px] truncate font-mono text-[10px] text-ink-faint"
                title={snapshot?.dataRoot || ''}
              >
                {snapshot?.dataRoot ? `数据目录: ${snapshot.dataRoot}` : ''}
              </span>
              <div className="flex shrink-0 items-center gap-2">
                {!isInstalling && !isReady ? (
                  <GlassButton
                    size="sm"
                    material="clear"
                    onClick={() => finishAndClose(false)}
                  >
                    暂时跳过
                  </GlassButton>
                ) : null}
                {!isInstalling && !isReady ? (
                  <GlassButton
                    size="sm"
                    material="clear"
                    icon={<Icon name="sync" size={13} />}
                    iconPosition="start"
                    onClick={() => {
                      void runCheck(true, false, true);
                    }}
                  >
                    重新检测
                  </GlassButton>
                ) : null}
                {!isInstalling && !isReady && snapshot?.autoInstallable ? (
                  <GlassButton
                    size="sm"
                    material="tinted"
                    className="bg-accent text-white"
                    onClick={() => {
                      void triggerRepair();
                    }}
                  >
                    一键自动安装
                  </GlassButton>
                ) : null}
                {isReady ? (
                  <div ref={enterBtnRef} className="inline-flex">
                    <GlassButton
                      size="sm"
                      material="tinted"
                      className="bg-[#22c55e] text-white"
                      icon={<Icon name="arrow" size={14} />}
                      onClick={() => finishAndClose(true)}
                    >
                      立即进入 ReadX
                    </GlassButton>
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        </RxBorderBeam>
      </div>
    </div>
  );
}
