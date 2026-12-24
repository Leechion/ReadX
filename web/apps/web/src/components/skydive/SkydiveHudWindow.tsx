import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../ui/Icon';
import {
  getSkydiveBridge,
  isPreviewDataUrl,
  skydiveApi,
  type SkydiveCompanionState,
  type SkydiveMode,
  type SkydiveSessionSnapshot,
  type SteerState,
} from '../../api/skydive';
import { stepMeta } from './openskydive-core/format';
import { useSkydiveVoice } from './useSkydiveVoice';
import './skydive.css';

const STATE_LABELS: Record<SkydiveCompanionState, string> = {
  idle: '待命',
  listening: '聆听中',
  thinking: '思考中',
  working: '执行中',
  paused: '已暂停',
  error: '失败',
  done: '已完成',
};

const MODE_LABELS: Record<SkydiveMode, string> = {
  act: 'Act',
  background: 'Bg',
  dry: 'Dry',
  guide: 'Guide',
};

const STEER_LABELS: Record<SteerState, string> = {
  taken: '已改向',
  read: '已读入',
  not_taken: '未接管',
};

function safeParseMs(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

export function SkydiveHudWindow() {
  const [heardText, setHeardText] = useState('');
  const [mode, setMode] = useState<SkydiveMode>('act');
  const [session, setSession] = useState<SkydiveSessionSnapshot | null>(null);
  const [starting, setStarting] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const lastEscRef = useRef(0);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const revRef = useRef<number | undefined>(undefined);
  const sessionActiveRef = useRef(false);
  const sessionRef = useRef<SkydiveSessionSnapshot | null>(null);
  sessionRef.current = session;
  const pollEpochRef = useRef(0);
  const pollWakeRef = useRef<((delayMs?: number) => void) | null>(null);

  useEffect(() => {
    getSkydiveBridge()?.ready();
  }, []);

  useEffect(() => {
    let alive = true;
    let timerId: number | null = null;
    let inFlight = false;

    const scheduleNext = (overrideMs?: number) => {
      if (!alive) return;
      if (timerId !== null) window.clearTimeout(timerId);
      const delay = overrideMs ?? (sessionActiveRef.current ? 300 : 2500);
      timerId = window.setTimeout(() => {
        timerId = null;
        void poll();
      }, delay);
    };

    const poll = async () => {
      if (!alive || inFlight) return;
      inFlight = true;
      const myEpoch = pollEpochRef.current;
      try {
        const res = await skydiveApi.activeSession({
          sinceRev: revRef.current,
          lite: true,
        });
        if (!alive || myEpoch !== pollEpochRef.current) return;
        if (typeof res.rev === 'number') revRef.current = res.rev;
        if (!res.unchanged) {
          const next = res.session ?? null;
          sessionActiveRef.current = Boolean(next?.active);
          setSession(next);
          if (next?.mode) setMode(next.mode);
        }
      } catch {
        /* ignore */
      } finally {
        inFlight = false;
        if (alive) scheduleNext();
      }
    };

    pollWakeRef.current = (delayMs = 250) => {
      if (!alive) return;
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
      if (!inFlight) {
        scheduleNext(delayMs);
      }
    };

    void poll();
    return () => {
      alive = false;
      pollWakeRef.current = null;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, []);

  // Dynamically resize OS HUD window to fit content (including confirm preview) without clipping
  useEffect(() => {
    const bridge = getSkydiveBridge();
    const el = cardRef.current;
    if (!bridge || !el) return;
    const syncSize = () => {
      const hasConfirm = Boolean(session?.pendingConfirm);
      const targetW = hasConfirm ? 620 : 590;
      const measured = Math.ceil(el.scrollHeight + 18);
      const maxH = hasConfirm ? 460 : 268;
      const targetH = Math.max(96, Math.min(maxH, measured));
      bridge.resizeHud(targetW, targetH);
    };
    syncSize();
    const ro = new ResizeObserver(syncSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [session?.pendingConfirm, session?.active, session?.message, session?.steps.length, err, heardText]);

  const handleStop = useCallback(async () => {
    try {
      await skydiveApi.stopSession(sessionRef.current?.id || 'active');
      pollWakeRef.current?.(200);
    } catch {
      /* ignore */
    }
  }, []);

  const handlePause = useCallback(async () => {
    try {
      await skydiveApi.pauseSession(sessionRef.current?.id || 'active');
      pollWakeRef.current?.(200);
    } catch {
      /* ignore */
    }
  }, []);

  const handleResume = useCallback(async () => {
    try {
      await skydiveApi.resumeSession(sessionRef.current?.id || 'active');
      pollWakeRef.current?.(200);
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      const now = Date.now();
      if (now - lastEscRef.current < 1000) {
        lastEscRef.current = 0;
        void handleStop();
      } else {
        lastEscRef.current = now;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleStop]);

  const handleStart = useCallback(
    async (spokenPrompt: string) => {
      const text = spokenPrompt.trim();
      if (!text) return;
      setErr(null);
      setStarting(true);
      try {
        const snap = await skydiveApi.startSession({
          goal: text,
          mode,
          useDemo: false,
          confirmationsEnabled: true,
          language: 'zh-CN',
        });
        pollEpochRef.current += 1;
        revRef.current = undefined;
        sessionActiveRef.current = Boolean(snap.active);
        setSession(snap);
        pollWakeRef.current?.(250);
      } catch (e) {
        setErr(e instanceof Error ? e.message : '启动失败');
      } finally {
        setStarting(false);
      }
    },
    [mode],
  );

  const handleSteer = useCallback(async (spokenSteer: string) => {
    const cur = sessionRef.current;
    const text = spokenSteer.trim();
    if (!cur?.active || !text) return;
    setErr(null);
    try {
      const res = await skydiveApi.followUp(cur.id, { text, steer: true });
      if (res.session) {
        setSession(res.session);
      }
      pollWakeRef.current?.(200);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '改向指令发送失败');
    }
  }, []);

  const handleConfirm = useCallback(async (approve: boolean) => {
    const cur = sessionRef.current;
    const confirm = cur?.pendingConfirm;
    if (!cur || !confirm) return;
    setErr(null);
    try {
      await skydiveApi.confirmSession(cur.id, approve, confirm.id);
      pollWakeRef.current?.(200);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '确认操作失败');
    }
  }, []);

  const isRunning = Boolean(session?.active);
  const isPaused = isRunning && session?.phase === 'paused';

  const voice = useSkydiveVoice({
    lang: 'zh-CN',
    windowId: 'hud',
    busy: isRunning || starting,
    onInterim: (t) => setHeardText(t),
    onCommand: (spoken) => {
      setHeardText(spoken);
      void handleStart(spoken);
    },
    onSteerCommand: (spoken) => {
      setHeardText(spoken);
      void handleSteer(spoken);
    },
    onPauseCommand: () => void handlePause(),
    onResumeCommand: () => void handleResume(),
    onStopCommand: () => void handleStop(),
    onError: (msg) => setErr(msg),
  });

  const voiceRef = useRef(voice);
  voiceRef.current = voice;

  useEffect(() => {
    const onVisibility = (ev: Event) => {
      const detail = (ev as CustomEvent<{ visible?: boolean; handoffVoice?: boolean }>).detail;
      if (!detail) return;
      if (detail.visible === false) {
        voiceRef.current.stop();
      } else if (detail.visible === true) {
        if (detail.handoffVoice === true) {
          voiceRef.current.start();
        }
        pollWakeRef.current?.(360);
      }
    };
    window.addEventListener('readx:skydive-hud-visibility', onVisibility);
    return () => window.removeEventListener('readx:skydive-hud-visibility', onVisibility);
  }, []);

  const voiceStatusText = voice.recognizing
    ? `${voice.modelLabel} 识别中…`
    : voice.speaking
      ? '正在收音…'
      : voice.armed && isPaused
        ? '已暂停 · 说“继续”或直接改向'
        : voice.armed && isRunning
          ? '执行中 · 语音保持开启（可说话改向 / 急停）'
          : voice.armed
            ? '语音已开启 · 请直接说出指令'
            : '点击「开启语音」开始';

  const cState: SkydiveCompanionState = session?.active
    ? session.companionState
    : voice.listening || voice.recognizing
      ? 'listening'
      : session?.companionState ?? 'idle';

  const pendingConfirm = session?.pendingConfirm ?? null;
  const confirmPreviewBroken = pendingConfirm !== null && pendingConfirm.preview === '';
  const confirmPreviewUrl =
    pendingConfirm && isPreviewDataUrl(pendingConfirm.preview) ? pendingConfirm.preview : null;

  const latestStep =
    session && session.steps.length > 0 ? session.steps[session.steps.length - 1] : undefined;
  const latestStepText = (() => {
    if (!latestStep || !session) return '';
    const startMs = safeParseMs(session.startedAt);
    const atMs = safeParseMs(latestStep.at);
    const deltaMs = startMs > 0 && atMs >= startMs ? atMs - startMs : 0;
    return `${latestStep.title} (${stepMeta(latestStep.n, deltaMs)})`;
  })();

  return (
    <div className="rx-sd-hud-shell">
      <div ref={cardRef} className={`rx-sd-hud-card${voice.armed ? ' is-voice-armed' : ''}`}>
        <div className="rx-sd-hud-head">
          <div className="rx-sd-hud-status">
            <span
              className="rx-sd-companion-orb"
              style={{ width: 20, height: 20 }}
              data-state={cState}
            />
            <strong>openSkydive</strong>
            <span className="rx-sd-badge">
              {voice.recognizing ? '识别中' : STATE_LABELS[cState]}
              {session && session.stepCount > 0 ? ` · #${session.stepCount}` : ''}
            </span>
            {session?.steerState ? (
              <span
                className={`rx-sd-badge ${
                  session.steerState === 'not_taken' ? 'is-warn' : 'is-ok'
                }`}
              >
                {STEER_LABELS[session.steerState]}
              </span>
            ) : null}
            {voice.engine === 'local-whisper' ? (
              <span className="rx-sd-badge">{voice.modelLabel}</span>
            ) : null}
          </div>

          <div className="rx-sd-hud-actions">
            {isRunning ? (
              <span className="rx-sd-badge is-ok">{MODE_LABELS[session?.mode ?? mode]}</span>
            ) : (
              <select
                className="rx-sd-select"
                style={{ height: 24, fontSize: 11, padding: '0 6px' }}
                aria-label="运行模式"
                value={mode}
                onChange={(e) => setMode(e.target.value as SkydiveMode)}
              >
                <option value="act">Act</option>
                <option value="background">Bg</option>
                <option value="dry">Dry</option>
                <option value="guide">Guide</option>
              </select>
            )}
            <button
              type="button"
              className="rx-sd-chip-btn"
              onClick={() => getSkydiveBridge()?.focusMain({ closeHud: false })}
              title="回到 ReadX openSkydive 工作台"
            >
              主窗
            </button>
            <button
              type="button"
              className="rx-sd-chip-btn"
              onClick={() => {
                voice.stop();
                getSkydiveBridge()?.closeHud();
              }}
              title="关闭悬浮 HUD"
            >
              <Icon name="x" size={12} />
            </button>
          </div>
        </div>

        {/* Native openSkydive Confirmation Block */}
        {pendingConfirm ? (
          <div className="rx-sd-confirm-card is-hud" role="alertdialog" aria-label="操作确认">
            <div className="rx-sd-confirm-top">
              <div className="rx-sd-confirm-text">
                <strong>{pendingConfirm.question}</strong>
                {pendingConfirm.target ? (
                  <span className="rx-sd-confirm-target">目标：{pendingConfirm.target}</span>
                ) : null}
              </div>
              <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                <button
                  type="button"
                  className="rx-sd-btn"
                  onClick={() => void handleConfirm(false)}
                >
                  Skip
                </button>
                <button
                  type="button"
                  className="rx-sd-btn is-primary"
                  disabled={confirmPreviewBroken}
                  onClick={() => void handleConfirm(true)}
                >
                  {pendingConfirm.allow || 'Allow'}
                </button>
              </div>
            </div>

            {confirmPreviewUrl ? (
              <div className="rx-sd-confirm-img-wrap">
                <img
                  className="rx-sd-confirm-img"
                  src={confirmPreviewUrl}
                  alt="操作目标预览"
                />
              </div>
            ) : confirmPreviewBroken ? (
              <div className="rx-sd-hud-msg" style={{ color: '#dc2626' }}>
                预览图未通过安全校验，已禁止放行。
              </div>
            ) : null}

            {pendingConfirm.screenText && pendingConfirm.screenText.length > 0 ? (
              <pre className="rx-sd-confirm-screen-text">
                {pendingConfirm.screenText.join('\n')}
              </pre>
            ) : null}
          </div>
        ) : null}

        {/* Voice-Only Control Bar */}
        <div className="rx-sd-voice-bar is-hud">
          {voice.armed ? (
            <button
              type="button"
              className="rx-sd-btn is-voice-stop"
              onClick={voice.stopAll}
              title="关闭麦克风并退出语音监听"
            >
              <Icon name="stop" size={11} />
              关闭语音
            </button>
          ) : (
            <button
              type="button"
              className="rx-sd-btn is-primary is-voice-start"
              disabled={!voice.supported}
              onClick={voice.start}
              title={`开启语音输入 (${voice.modelLabel})`}
            >
              <Icon name="microphone" size={13} />
              开启语音
            </button>
          )}

          <div
            className={`rx-sd-voice-status-box is-hud${voice.armed ? ' is-armed' : ''}${
              voice.speaking ? ' is-speaking' : ''
            }${voice.recognizing ? ' is-recognizing' : ''}`}
            aria-live="polite"
          >
            <span
              className={`rx-sd-voice-dot${voice.armed ? ' is-armed' : ''}${
                voice.speaking ? ' is-speaking' : ''
              }${voice.recognizing ? ' is-recognizing' : ''}`}
            />
            <span className="rx-sd-voice-status-text">{voiceStatusText}</span>
          </div>

          {isRunning ? (
            <>
              {isPaused ? (
                <button
                  type="button"
                  className="rx-sd-btn is-primary"
                  disabled={session?.resumable === false}
                  onClick={() => void handleResume()}
                  title="继续当前任务"
                >
                  继续
                </button>
              ) : (
                <button
                  type="button"
                  className="rx-sd-btn is-warn"
                  onClick={() => void handlePause()}
                  title="暂停当前任务"
                >
                  暂停
                </button>
              )}
              <button
                type="button"
                className="rx-sd-btn is-danger"
                onClick={() => void handleStop()}
                title="立即停止当前任务（语音保持开启）"
              >
                急停
              </button>
            </>
          ) : null}
        </div>

        {heardText ? (
          <div className="rx-sd-voice-transcript is-hud" title={heardText}>
            「{heardText}」
          </div>
        ) : null}

        {err || session?.error || latestStepText || session?.message ? (
          <div
            className="rx-sd-hud-msg"
            style={err || session?.error ? { color: '#dc2626' } : undefined}
          >
            {err || session?.error || latestStepText || session?.message}
          </div>
        ) : null}
      </div>
    </div>
  );
}
