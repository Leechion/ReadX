import { memo, useCallback, useEffect, useId, useRef, useState } from 'react';
import { api } from '../../api/client';
import { DropdownPresence } from '../ui/DropdownMotion';
import { Icon } from '../ui/Icon';

type FocusPreset = '15m' | '25m' | '45m' | 'stopwatch';
type TimerStatus = 'idle' | 'running' | 'paused';

const PRESETS: readonly { id: FocusPreset; label: string; seconds: number | null }[] = [
  { id: '15m', label: '15m', seconds: 15 * 60 },
  { id: '25m', label: '25m', seconds: 25 * 60 },
  { id: '45m', label: '45m', seconds: 45 * 60 },
  { id: 'stopwatch', label: '正向计时', seconds: null },
];

const MIN_LOG_SECONDS = 10;

function formatClock(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatLoggedShort(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m >= 60) {
    const h = Math.floor(m / 60);
    const rm = m % 60;
    return rm > 0 ? `${h}h ${rm}m` : `${h}h`;
  }
  return rem >= 30 ? `${m + 1}m` : `${m}m`;
}

export interface ReaderFocusTimerProps {
  docKey: string | null;
  onRunningChange?: (running: boolean) => void;
}

export const ReaderFocusTimer = memo(function ReaderFocusTimer({
  docKey,
  onRunningChange,
}: ReaderFocusTimerProps) {
  const [open, setOpen] = useState(false);
  const [preset, setPreset] = useState<FocusPreset>('25m');
  const [status, setStatus] = useState<TimerStatus>('idle');
  const [elapsedSec, setElapsedSec] = useState(0);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ text: string; tone: 'ok' | 'muted' } | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const elapsedRef = useRef(0);
  const docKeyRef = useRef<string | null>(docKey);
  const flushedRef = useRef(false);
  const id = useId();

  const currentPreset = PRESETS.find((p) => p.id === preset) ?? PRESETS[1]!;
  const targetSec = currentPreset.seconds;
  const displaySec = targetSec !== null ? Math.max(0, targetSec - elapsedSec) : elapsedSec;
  const progressPct =
    targetSec && targetSec > 0 ? Math.min(100, Math.round((elapsedSec / targetSec) * 100)) : 0;

  useEffect(() => {
    elapsedRef.current = elapsedSec;
  }, [elapsedSec]);

  useEffect(() => {
    onRunningChange?.(status === 'running');
  }, [status, onRunningChange]);

  useEffect(() => {
    return () => {
      onRunningChange?.(false);
    };
  }, [onRunningChange]);

  const showNotice = useCallback((text: string, tone: 'ok' | 'muted' = 'ok') => {
    setNotice({ text, tone });
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(() => {
      setNotice(null);
      noticeTimerRef.current = null;
    }, 3600);
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  const postFocusSeconds = useCallback(
    async (key: string | null, seconds: number, silent = false) => {
      const rounded = Math.round(seconds);
      if (!key || rounded < MIN_LOG_SECONDS) {
        if (!silent && rounded > 0 && rounded < MIN_LOG_SECONDS) {
          showNotice('不足 10 秒未计入', 'muted');
        }
        return;
      }
      setSaving(true);
      try {
        await api.recordReadingHeartbeat(key, rounded);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(
            new CustomEvent('readx:reading-logged', {
              detail: { docKey: key, seconds: rounded },
            }),
          );
        }
        if (!silent) {
          showNotice(`已记录 +${formatLoggedShort(rounded)}`, 'ok');
        }
      } catch {
        if (!silent) {
          showNotice('记录失败', 'muted');
        }
      } finally {
        setSaving(false);
      }
    },
    [showNotice],
  );

  // Flush any in-progress session (>=10s) if user switches document or unmounts
  useEffect(() => {
    const prevKey = docKeyRef.current;
    if (prevKey && prevKey !== docKey) {
      const pending = elapsedRef.current;
      if (pending >= MIN_LOG_SECONDS && !flushedRef.current) {
        flushedRef.current = true;
        void api.recordReadingHeartbeat(prevKey, Math.round(pending)).catch(() => {});
      }
      setStatus('idle');
      setElapsedSec(0);
      elapsedRef.current = 0;
      flushedRef.current = false;
    }
    docKeyRef.current = docKey;
  }, [docKey]);

  useEffect(() => {
    return () => {
      const pending = elapsedRef.current;
      const key = docKeyRef.current;
      if (key && pending >= MIN_LOG_SECONDS && !flushedRef.current) {
        flushedRef.current = true;
        void api.recordReadingHeartbeat(key, Math.round(pending)).catch(() => {});
      }
    };
  }, []);

  // Tick interval while running
  useEffect(() => {
    if (status !== 'running') return;
    flushedRef.current = false;
    const interval = window.setInterval(() => {
      setElapsedSec((prev) => {
        const next = prev + 1;
        if (targetSec !== null && next >= targetSec) {
          window.clearInterval(interval);
          elapsedRef.current = 0;
          flushedRef.current = true;
          setStatus('idle');
          void postFocusSeconds(docKeyRef.current, targetSec);
          return 0;
        }
        return next;
      });
    }, 1000);
    return () => window.clearInterval(interval);
  }, [status, targetSec, postFocusSeconds]);

  // Dismiss popover on outside click or Escape
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const handleSelectPreset = (nextPreset: FocusPreset) => {
    if (status === 'running') return;
    setPreset(nextPreset);
    setElapsedSec(0);
    elapsedRef.current = 0;
    setStatus('idle');
  };

  const handleStartOrResume = () => {
    if (!docKey) return;
    flushedRef.current = false;
    setStatus('running');
  };

  const handlePause = () => {
    setStatus('paused');
  };

  const handleFinishAndLog = () => {
    const secs = elapsedRef.current;
    flushedRef.current = true;
    setStatus('idle');
    setElapsedSec(0);
    elapsedRef.current = 0;
    void postFocusSeconds(docKey, secs);
  };

  const handleReset = () => {
    setStatus('idle');
    setElapsedSec(0);
    elapsedRef.current = 0;
    flushedRef.current = false;
  };

  const isActive = status === 'running' || status === 'paused';
  const menuId = `${id}-focus-menu`;
  const triggerId = `${id}-focus-trigger`;

  return (
    <div
      ref={rootRef}
      className="reader-tool-category"
      style={{ position: 'relative', flex: 'none' }}
    >
      <button
        id={triggerId}
        type="button"
        disabled={!docKey}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        title={isActive ? `专注计时 ${formatClock(displaySec)}` : '专注计时器'}
        onClick={() => setOpen((v) => !v)}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          height: 'var(--ctl-height, 30px)',
          padding: '0 11px',
          borderRadius: 'var(--radius-pill, 999px)',
          border: `1px solid ${
            isActive || open
              ? 'var(--color-accent)'
              : notice?.tone === 'ok'
                ? 'rgba(34, 197, 94, 0.45)'
                : 'var(--color-line)'
          }`,
          background:
            isActive || open
              ? 'var(--color-accent-soft)'
              : notice?.tone === 'ok'
                ? 'rgba(34, 197, 94, 0.1)'
                : 'var(--color-surface-raised)',
          color:
            isActive || open
              ? 'var(--color-accent)'
              : notice?.tone === 'ok'
                ? '#16a34a'
                : 'var(--color-ink)',
          fontSize: 'var(--type-sm, 12.5px)',
          fontWeight: isActive ? 600 : 500,
          fontVariantNumeric: 'tabular-nums',
          cursor: docKey ? 'pointer' : 'not-allowed',
          opacity: docKey ? 1 : 0.5,
          transition: 'border-color 140ms ease, background 140ms ease, color 140ms ease',
          whiteSpace: 'nowrap',
        }}
      >
        {status === 'running' ? (
          <span
            aria-hidden="true"
            style={{
              width: 6,
              height: 6,
              borderRadius: '50%',
              background: 'currentColor',
              flex: 'none',
            }}
          />
        ) : notice?.tone === 'ok' && !isActive ? (
          <Icon name="check" size={13} />
        ) : (
          <Icon name="timer" size={14} />
        )}
        <span>
          {isActive
            ? formatClock(displaySec)
            : notice
              ? notice.text
              : '专注'}
        </span>
      </button>

      <DropdownPresence open={open}>
        {(menuState) => (
          <div
            id={menuId}
            role="dialog"
            aria-label="专注计时器"
            className="reader-tool-menu"
            data-dropdown-state={menuState}
            style={{
              width: 248,
              padding: 12,
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 12.5,
                  fontWeight: 600,
                  color: 'var(--color-ink)',
                }}
              >
                <Icon name="timer" size={14} />
                <span>专注计时</span>
              </span>
              {status !== 'idle' ? (
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 550,
                    padding: '2px 7px',
                    borderRadius: 999,
                    background:
                      status === 'running' ? 'var(--color-accent-soft)' : 'var(--color-surface)',
                    color: status === 'running' ? 'var(--color-accent)' : 'var(--color-ink-soft)',
                  }}
                >
                  {status === 'running' ? '进行中' : '已暂停'}
                </span>
              ) : null}
            </div>

            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 6,
                padding: '8px 0 4px',
              }}
            >
              <div
                style={{
                  fontSize: 32,
                  lineHeight: 1.05,
                  fontWeight: 700,
                  letterSpacing: '-0.03em',
                  fontVariantNumeric: 'tabular-nums',
                  color: 'var(--color-ink)',
                }}
              >
                {formatClock(displaySec)}
              </div>
              {targetSec !== null ? (
                <div
                  aria-hidden="true"
                  style={{
                    width: '100%',
                    height: 3,
                    borderRadius: 999,
                    background: 'var(--color-line)',
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      width: `${progressPct}%`,
                      height: '100%',
                      borderRadius: 999,
                      background: 'var(--color-accent)',
                      transition: 'width 300ms linear',
                    }}
                  />
                </div>
              ) : null}
            </div>

            <div
              role="group"
              aria-label="计时模式"
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
                gap: 4,
              }}
            >
              {PRESETS.map((item) => {
                const selected = preset === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    disabled={status === 'running'}
                    onClick={() => handleSelectPreset(item.id)}
                    style={{
                      height: 26,
                      padding: '0 4px',
                      borderRadius: 8,
                      border: `1px solid ${selected ? 'var(--color-accent)' : 'var(--color-line)'}`,
                      background: selected ? 'var(--color-accent-soft)' : 'transparent',
                      color: selected ? 'var(--color-accent)' : 'var(--color-ink-soft)',
                      fontSize: 11.5,
                      fontWeight: selected ? 600 : 500,
                      cursor: status === 'running' ? 'not-allowed' : 'pointer',
                      opacity: status === 'running' && !selected ? 0.5 : 1,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              {status === 'idle' ? (
                <button
                  type="button"
                  disabled={!docKey || saving}
                  onClick={handleStartOrResume}
                  style={{
                    flex: 1,
                    height: 32,
                    border: 0,
                    borderRadius: 999,
                    background: 'var(--color-accent)',
                    color: '#ffffff',
                    fontSize: 12.5,
                    fontWeight: 600,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 5,
                    cursor: docKey ? 'pointer' : 'not-allowed',
                  }}
                >
                  <Icon name="play" size={13} />
                  <span>开始</span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={status === 'running' ? handlePause : handleStartOrResume}
                    style={{
                      flex: 1,
                      height: 32,
                      border: '1px solid var(--color-line)',
                      borderRadius: 999,
                      background: 'var(--color-surface-raised)',
                      color: 'var(--color-ink)',
                      fontSize: 12.5,
                      fontWeight: 550,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 5,
                      cursor: 'pointer',
                    }}
                  >
                    <Icon name={status === 'running' ? 'pause' : 'play'} size={13} />
                    <span>{status === 'running' ? '暂停' : '继续'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={handleFinishAndLog}
                    style={{
                      flex: 1.25,
                      height: 32,
                      border: 0,
                      borderRadius: 999,
                      background: 'var(--color-accent)',
                      color: '#ffffff',
                      fontSize: 12.5,
                      fontWeight: 600,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 5,
                      cursor: 'pointer',
                    }}
                  >
                    <Icon name="check" size={13} />
                    <span>结束并记录</span>
                  </button>
                  {status === 'paused' ? (
                    <button
                      type="button"
                      aria-label="重置计时"
                      title="重置计时"
                      onClick={handleReset}
                      style={{
                        width: 32,
                        height: 32,
                        flex: 'none',
                        border: '1px solid var(--color-line)',
                        borderRadius: 999,
                        background: 'transparent',
                        color: 'var(--color-ink-soft)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        cursor: 'pointer',
                      }}
                    >
                      <Icon name="reset" size={13} />
                    </button>
                  ) : null}
                </>
              )}
            </div>

            {notice ? (
              <div
                role="status"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 5,
                  padding: '4px 8px',
                  borderRadius: 8,
                  background:
                    notice.tone === 'ok' ? 'rgba(34, 197, 94, 0.12)' : 'var(--color-surface)',
                  color: notice.tone === 'ok' ? '#16a34a' : 'var(--color-ink-soft)',
                  fontSize: 11.5,
                  fontWeight: 550,
                }}
              >
                {notice.tone === 'ok' ? <Icon name="check" size={12} /> : null}
                <span>{notice.text}</span>
              </div>
            ) : null}
          </div>
        )}
      </DropdownPresence>
    </div>
  );
});
