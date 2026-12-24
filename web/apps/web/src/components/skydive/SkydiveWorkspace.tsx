import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../ui/Icon';
import {
  getSkydiveBridge,
  isPreviewDataUrl,
  skydiveApi,
  type SkydiveAppEntry,
  type SkydiveCheckItem,
  type SkydiveCompanionState,
  type SkydiveDoctorResponse,
  type SkydiveHistoryItem,
  type SkydiveMode,
  type SkydiveNoteEntry,
  type SkydiveSessionSnapshot,
  type SkydiveStatusResponse,
  type SteerState,
} from '../../api/skydive';
import {
  elapsed,
  historyMeta,
  historyWhen,
  inSentenceCase,
  stepMeta,
} from './openskydive-core/format';
import { notifySkydiveTts, useSkydiveVoice } from './useSkydiveVoice';
import './skydive.css';

const COMPANION_LABELS: Record<SkydiveCompanionState, string> = {
  idle: '待命',
  listening: '聆听中',
  thinking: '思考中',
  working: '执行中',
  paused: '已暂停',
  error: '失败',
  done: '已完成',
};

const MODE_OPTIONS: ReadonlyArray<{ id: SkydiveMode; label: string; short: string }> = [
  { id: 'act', label: 'Act · 真实执行', short: 'Act' },
  { id: 'background', label: 'Background · 后台执行', short: 'Background' },
  { id: 'dry', label: 'Dry · 演练', short: 'Dry' },
  { id: 'guide', label: 'Guide · 引导', short: 'Guide' },
];

const STEER_LABELS: Record<SteerState, string> = {
  taken: '已接收语音改向',
  read: '已读入改向指令',
  not_taken: '当前步骤未接管改向',
};

type InspectorTab = 'doctor' | 'history' | 'notes';

function safeParseMs(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

export function SkydiveWorkspace({
  active,
  onOpenAISettings,
}: {
  active: boolean;
  onOpenAISettings?: () => void;
}) {
  const [status, setStatus] = useState<SkydiveStatusResponse | null>(null);
  const [doctor, setDoctor] = useState<SkydiveDoctorResponse | null>(null);
  const [doctorLoading, setDoctorLoading] = useState(false);
  const [apps, setApps] = useState<SkydiveAppEntry[]>([]);
  const [mode, setMode] = useState<SkydiveMode>('act');
  const [privateApp, setPrivateApp] = useState<string>('');
  const [heardText, setHeardText] = useState('');
  const [stepAside, setStepAside] = useState(true);
  const [speakReplies, setSpeakReplies] = useState(false);
  const [confirmationsEnabled, setConfirmationsEnabled] = useState(true);

  const [session, setSession] = useState<SkydiveSessionSnapshot | null>(null);
  const [starting, setStarting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [tab, setTab] = useState<InspectorTab>('doctor');
  const [notes, setNotes] = useState<SkydiveNoteEntry[]>([]);
  const [noteApp, setNoteApp] = useState('');
  const [noteText, setNoteText] = useState('');
  const [history, setHistory] = useState<SkydiveHistoryItem[]>([]);

  const lastEscRef = useRef(0);
  const lastSpokenRef = useRef('');
  const voiceArmedRef = useRef(false);
  const revRef = useRef<number | undefined>(undefined);
  const sessionActiveRef = useRef(false);
  const sessionRef = useRef<SkydiveSessionSnapshot | null>(null);
  sessionRef.current = session;
  const pollEpochRef = useRef(0);
  const pollWakeRef = useRef<(() => void) | null>(null);

  const runDoctor = useCallback(async (ping = false) => {
    setDoctorLoading(true);
    try {
      const res = await skydiveApi.doctor(ping);
      setDoctor(res);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Doctor 诊断失败');
    } finally {
      setDoctorLoading(false);
    }
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [st, ns, hs] = await Promise.all([
        skydiveApi.status(),
        skydiveApi.notes(),
        skydiveApi.history(),
      ]);
      setStatus(st);
      setApps(st.runningApps ?? []);
      setNotes(ns.notes ?? []);
      setHistory(hs.history ?? []);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '读取 openSkydive 状态失败');
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void refreshAll();
    void runDoctor(false);
  }, [active, refreshAll, runDoctor]);

  useEffect(() => {
    if (!active || tab !== 'doctor') return;
    void runDoctor(false);
  }, [active, tab, runDoctor]);

  // Optional TTS readout on done/summary/error with echo cooldown
  useEffect(() => {
    if (!speakReplies || !active) return;
    const txt = session?.summary || (session?.phase === 'failed' ? session.error : '') || '';
    const key = `${session?.id || ''}:${session?.phase || ''}:${txt}`;
    if (!txt || key === lastSpokenRef.current || typeof window === 'undefined' || !('speechSynthesis' in window)) {
      return;
    }
    lastSpokenRef.current = key;
    try {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(txt.slice(0, 160));
      u.lang = 'zh-CN';
      u.rate = 1.08;
      u.onstart = () => notifySkydiveTts(true);
      u.onend = () => notifySkydiveTts(false, 1400);
      u.onerror = () => notifySkydiveTts(false, 1400);
      notifySkydiveTts(true);
      window.speechSynthesis.speak(u);
    } catch {
      notifySkydiveTts(false, 600);
    }
  }, [speakReplies, active, session?.id, session?.phase, session?.summary, session?.error]);

  // Elapsed clock ticker while a session is active
  useEffect(() => {
    if (!active || !session?.active) return;
    setNowMs(Date.now());
    const t = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(t);
  }, [active, session?.active]);

  // Non-overlapping delta polling of active openSkydive session while visible
  useEffect(() => {
    if (!active) return;
    let alive = true;
    let timerId: number | null = null;
    let inFlight = false;

    const scheduleNext = () => {
      if (!alive) return;
      if (timerId !== null) window.clearTimeout(timerId);
      const delay = sessionActiveRef.current ? 300 : 2500;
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
        const res = await skydiveApi.activeSession({ sinceRev: revRef.current });
        if (!alive || myEpoch !== pollEpochRef.current) return;
        if (typeof res.rev === 'number') revRef.current = res.rev;
        if (!res.unchanged) {
          const next = res.session ?? null;
          const wasActive = sessionActiveRef.current;
          const nowActive = Boolean(next?.active);
          sessionActiveRef.current = nowActive;
          setSession(next);
          if (wasActive && !nowActive) {
            void skydiveApi.history().then((hs) => {
              if (alive) setHistory(hs.history ?? []);
            }).catch(() => undefined);
          }
        }
      } catch {
        /* ignore transient */
      } finally {
        inFlight = false;
        if (alive) scheduleNext();
      }
    };

    pollWakeRef.current = () => {
      if (!alive) return;
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
      if (!inFlight) {
        timerId = window.setTimeout(() => {
          timerId = null;
          void poll();
        }, 250);
      }
    };

    void poll();
    return () => {
      alive = false;
      pollWakeRef.current = null;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [active]);

  const handleStop = useCallback(async () => {
    try {
      await skydiveApi.stopSession(sessionRef.current?.id || 'active');
      pollWakeRef.current?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '急停失败');
    }
  }, []);

  const handlePause = useCallback(async () => {
    try {
      await skydiveApi.pauseSession(sessionRef.current?.id || 'active');
      pollWakeRef.current?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '暂停失败');
    }
  }, []);

  const handleResume = useCallback(async () => {
    try {
      await skydiveApi.resumeSession(sessionRef.current?.id || 'active');
      pollWakeRef.current?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '继续失败');
    }
  }, []);

  // Double-Esc kill-switch inside workspace
  useEffect(() => {
    if (!active) return;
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
  }, [active, handleStop]);

  const handleStart = useCallback(
    async (spokenPrompt: string) => {
      const text = spokenPrompt.trim();
      if (!text) return;
      setErr(null);
      setStarting(true);
      try {
        const bridge = getSkydiveBridge();
        if (bridge && stepAside && mode !== 'background' && privateApp.toLowerCase() !== 'readx') {
          bridge.openHud({
            minimizeMain: true,
            focusHud: false,
            handoffVoice: voiceArmedRef.current,
          });
          await new Promise((r) => window.setTimeout(r, 320));
        }
        const snap = await skydiveApi.startSession({
          goal: text,
          mode,
          privateApp: privateApp || null,
          useDemo: false,
          confirmationsEnabled,
          language: 'zh-CN',
        });
        pollEpochRef.current += 1;
        revRef.current = undefined;
        sessionActiveRef.current = Boolean(snap.active);
        setSession(snap);
        pollWakeRef.current?.();
      } catch (e) {
        setErr(e instanceof Error ? e.message : '启动 openSkydive 会话失败');
      } finally {
        setStarting(false);
      }
    },
    [mode, privateApp, stepAside, confirmationsEnabled],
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
      pollWakeRef.current?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '发送中途改向指令失败');
    }
  }, []);

  const handleConfirm = useCallback(async (approve: boolean) => {
    const cur = sessionRef.current;
    const confirm = cur?.pendingConfirm;
    if (!cur || !confirm) return;
    setErr(null);
    try {
      await skydiveApi.confirmSession(cur.id, approve, confirm.id);
      pollWakeRef.current?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '提交确认决定失败');
    }
  }, []);

  const handleAddNote = useCallback(async () => {
    const app = (noteApp || privateApp).trim();
    const txt = noteText.trim();
    if (!app || !txt) return;
    try {
      const res = await skydiveApi.addNote(app, txt);
      setNotes(res.notes);
      setNoteText('');
    } catch (e) {
      setErr(e instanceof Error ? e.message : '保存应用笔记失败');
    }
  }, [noteApp, privateApp, noteText]);

  const handleDeleteNote = useCallback(async (app: string, idx?: number) => {
    try {
      const res = await skydiveApi.deleteNote(app, idx);
      setNotes(res.notes);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '删除应用笔记失败');
    }
  }, []);

  const isRunning = Boolean(session?.active);
  const isPaused = isRunning && session?.phase === 'paused';

  const voice = useSkydiveVoice({
    lang: 'zh-CN',
    windowId: 'workspace',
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
    onPauseCommand: () => {
      void handlePause();
    },
    onResumeCommand: () => {
      void handleResume();
    },
    onStopCommand: () => {
      void handleStop();
    },
    onError: (msg) => setErr(msg),
  });
  voiceArmedRef.current = voice.armed;

  const voiceStatusText = voice.recognizing
    ? `${voice.modelLabel} 识别中…`
    : voice.speaking
      ? '正在收音…'
      : voice.armed && isPaused
        ? '已暂停 · 说“继续”恢复，或直接说出修改指令'
        : voice.armed && isRunning
          ? '执行中 · 语音保持开启（可随时说话改向 / 说“暂停”或“停止”）'
          : voice.armed
            ? '语音已开启 · 请直接说出任务指令'
            : '点击左侧「开启语音」开始';

  const companionState: SkydiveCompanionState = useMemo(() => {
    if (session?.active) return session.companionState;
    if (voice.listening || voice.recognizing) return 'listening';
    if (session) return session.companionState;
    return 'idle';
  }, [voice.listening, voice.recognizing, session]);

  const sessionStartMs = useMemo(() => safeParseMs(session?.startedAt), [session?.startedAt]);
  const sessionElapsedMs = useMemo(() => {
    if (!sessionStartMs) return 0;
    const endMs = session?.active ? nowMs : safeParseMs(session?.updatedAt) || nowMs;
    return Math.max(0, endMs - sessionStartMs);
  }, [sessionStartMs, session?.active, session?.updatedAt, nowMs]);

  const doctorChecks: SkydiveCheckItem[] = doctor?.checks ?? status?.checks ?? [];
  const pendingConfirm = session?.pendingConfirm ?? null;
  const confirmPreviewBroken = pendingConfirm !== null && pendingConfirm.preview === '';
  const confirmPreviewUrl =
    pendingConfirm && isPreviewDataUrl(pendingConfirm.preview) ? pendingConfirm.preview : null;

  return (
    <div className="rx-sd">
      {/* Top Bar */}
      <header className="rx-sd-topbar">
        <div className="rx-sd-brand">
          <span
            className="rx-sd-companion-orb"
            data-state={companionState}
            title={COMPANION_LABELS[companionState]}
          />
          <div className="rx-sd-brand-text">
            <strong>openSkydive</strong>
            <span>
              {status
                ? `${status.engine} ${status.version} · ${COMPANION_LABELS[companionState]}`
                : '正在连接 openSkydive 桥接…'}
              {status?.activeModel ? ` · ${status.activeModel}` : ''}
              {voice.engine === 'local-whisper' ? ` · ${voice.modelLabel}` : ''}
            </span>
          </div>
        </div>

        {/* 4-Mode Switcher */}
        <div className="rx-sd-modes" role="radiogroup" aria-label="运行模式">
          {MODE_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={mode === opt.id}
              disabled={isRunning}
              className={`rx-sd-mode-btn${mode === opt.id ? ' is-active' : ''}`}
              onClick={() => setMode(opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        {/* Target App + HUD + Running Controls */}
        <div className="rx-sd-top-actions">
          <select
            className="rx-sd-select"
            aria-label="目标窗口范围"
            value={privateApp}
            disabled={isRunning}
            onChange={(e) => setPrivateApp(e.target.value)}
          >
            <option value="">全屏</option>
            {apps.map((a) => (
              <option key={`${a.name}-${a.pid}`} value={a.name}>
                {a.name}
                {a.title ? ` · ${a.title.slice(0, 22)}` : ''}
              </option>
            ))}
          </select>

          <button
            type="button"
            className="rx-sd-btn"
            onClick={() => {
              void refreshAll();
              void runDoctor(false);
            }}
            title="刷新应用列表与状态"
          >
            <Icon name="sync" size={14} />
          </button>

          {getSkydiveBridge() ? (
            <button
              type="button"
              className="rx-sd-btn"
              onClick={() =>
                getSkydiveBridge()?.openHud({
                  minimizeMain: false,
                  focusHud: true,
                  handoffVoice: voice.armed,
                })
              }
              title="打开置顶悬浮 HUD"
            >
              <Icon name="sparkles" size={14} />
              悬浮 HUD
            </button>
          ) : null}

          {status && !status.aiReady && onOpenAISettings ? (
            <button type="button" className="rx-sd-btn" onClick={onOpenAISettings}>
              配置 AI 密钥
            </button>
          ) : null}

          {isRunning ? (
            <>
              {isPaused ? (
                <button
                  type="button"
                  className="rx-sd-btn is-primary"
                  disabled={session?.resumable === false}
                  onClick={() => void handleResume()}
                >
                  <Icon name="play" size={13} />
                  继续
                </button>
              ) : (
                <button
                  type="button"
                  className="rx-sd-btn is-warn"
                  onClick={() => void handlePause()}
                >
                  <Icon name="pause" size={13} />
                  暂停
                </button>
              )}
              <button
                type="button"
                className="rx-sd-btn is-danger"
                onClick={() => void handleStop()}
              >
                <Icon name="x" size={14} />
                急停
              </button>
            </>
          ) : null}
        </div>
      </header>

      {/* Main Split Body */}
      <div className="rx-sd-body">
        {/* Left: Confirm Dialog + Live Step Timeline + Voice-Only Control Bar */}
        <section className="rx-sd-left">
          <div className="rx-sd-stage-wrap">
            {err ? <div className="rx-sd-alert is-err">{err}</div> : null}
            {session?.error ? (
              <div className="rx-sd-alert is-err">
                {session.error}
                {session.detail ? ` — ${session.detail}` : ''}
              </div>
            ) : null}
            {session?.warning ? <div className="rx-sd-alert">{session.warning}</div> : null}

            {/* Native openSkydive Confirmation Dialog */}
            {pendingConfirm ? (
              <div className="rx-sd-confirm-card" role="alertdialog" aria-label="操作确认">
                <div className="rx-sd-confirm-top">
                  <div className="rx-sd-confirm-text">
                    <strong>{pendingConfirm.question}</strong>
                    {pendingConfirm.target ? (
                      <span className="rx-sd-confirm-target">目标：{pendingConfirm.target}</span>
                    ) : null}
                  </div>
                  <span className="rx-sd-badge is-warn">需确认</span>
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
                  <div className="rx-sd-alert is-err">
                    预览截图未通过安全校验，已禁止放行该操作。
                  </div>
                ) : null}

                {pendingConfirm.screenText && pendingConfirm.screenText.length > 0 ? (
                  <pre className="rx-sd-confirm-screen-text">
                    {pendingConfirm.screenText.join('\n')}
                  </pre>
                ) : null}

                <div className="rx-sd-confirm-actions">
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
            ) : null}

            {/* Live Step Timeline / Active Session */}
            {session ? (
              <div className="rx-sd-session-card">
                <div className="rx-sd-session-head">
                  <div className="rx-sd-session-goal">{inSentenceCase(session.goal)}</div>
                  <div className="rx-sd-session-meta">
                    <span className="rx-sd-badge is-accent">{session.mode}</span>
                    {session.privateApp ? (
                      <span className="rx-sd-badge">{session.privateApp}</span>
                    ) : null}
                    {session.taskModel ? (
                      <span className="rx-sd-badge">
                        {session.isLiveBrain ? 'Live · ' : ''}
                        {session.taskModel}
                      </span>
                    ) : null}
                    <span className="rx-sd-badge">
                      {session.stepCount} 步 · {elapsed(sessionElapsedMs)}
                    </span>
                    {session.steerState ? (
                      <span
                        className={`rx-sd-badge ${
                          session.steerState === 'not_taken' ? 'is-warn' : 'is-ok'
                        }`}
                      >
                        {STEER_LABELS[session.steerState]}
                      </span>
                    ) : null}
                  </div>
                </div>

                {session.steps.length > 0 ? (
                  <div className="rx-sd-steps">
                    {session.steps.map((step) => {
                      const atMs = safeParseMs(step.at);
                      const deltaMs =
                        sessionStartMs > 0 && atMs >= sessionStartMs
                          ? atMs - sessionStartMs
                          : 0;
                      return (
                        <div key={`${step.n}-${step.at}`} className="rx-sd-step-row">
                          <div className="rx-sd-step-left">
                            <span className="rx-sd-step-num">{step.n}</span>
                            <span className="rx-sd-step-title">{step.title}</span>
                            {step.dry ? <span className="rx-sd-badge">dry</span> : null}
                          </div>
                          <span className="rx-sd-step-meta">{stepMeta(step.n, deltaMs)}</span>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="rx-sd-muted">
                    {session.message || (session.active ? '正在规划下一步…' : '暂无步骤记录')}
                  </div>
                )}

                {session.guides.length > 0 ? (
                  <div className="rx-sd-guides">
                    {session.guides.map((g) => (
                      <div key={`guide-${g.n}-${g.label}`} className="rx-sd-guide-item">
                        <div className="rx-sd-item-head">
                          <strong>
                            引导 {g.n}/{g.total} · {g.title}
                          </strong>
                          <span className="rx-sd-badge is-warn">
                            {g.shape} ({g.x},{g.y} {g.w}×{g.h})
                          </span>
                        </div>
                        {g.label ? <div className="rx-sd-muted">{g.label}</div> : null}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="rx-sd-idle-box">
                <span
                  className="rx-sd-companion-orb"
                  style={{ width: 34, height: 34 }}
                  data-state={companionState}
                />
                <strong>{COMPANION_LABELS[companionState]}</strong>
                <span>
                  模式：{MODE_OPTIONS.find((m) => m.id === mode)?.label} · 范围：
                  {privateApp || '全屏'}
                </span>
              </div>
            )}

            {session?.summary ? (
              <div className="rx-sd-summary-card">
                <div className="rx-sd-summary-head">
                  <span>任务结果</span>
                  <span>
                    {session.stepCount} 步 · {elapsed(sessionElapsedMs)}
                  </span>
                </div>
                {session.summary}
              </div>
            ) : null}
          </div>

          {/* Voice-Only Control Bar */}
          <div className="rx-sd-composer">
            <div className="rx-sd-voice-bar">
              {voice.armed ? (
                <button
                  type="button"
                  className="rx-sd-btn is-voice-stop"
                  onClick={voice.stopAll}
                  title="关闭麦克风并退出语音监听"
                >
                  <Icon name="stop" size={12} />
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
                  <Icon name="microphone" size={14} />
                  开启语音
                </button>
              )}

              <div
                className={`rx-sd-voice-status-box${voice.armed ? ' is-armed' : ''}${
                  voice.speaking ? ' is-speaking' : ''
                }${voice.recognizing ? ' is-recognizing' : ''}`}
                aria-live="polite"
              >
                <div className="rx-sd-voice-status-line">
                  <span
                    className={`rx-sd-voice-dot${voice.armed ? ' is-armed' : ''}${
                      voice.speaking ? ' is-speaking' : ''
                    }${voice.recognizing ? ' is-recognizing' : ''}`}
                  />
                  <span className="rx-sd-voice-status-text">{voiceStatusText}</span>
                </div>
                {heardText ? (
                  <div className="rx-sd-voice-transcript" title={heardText}>
                    「{heardText}」
                  </div>
                ) : null}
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
                      <Icon name="play" size={13} />
                      继续
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="rx-sd-btn is-warn"
                      onClick={() => void handlePause()}
                      title="暂停当前任务（语音保持开启）"
                    >
                      <Icon name="pause" size={13} />
                      暂停
                    </button>
                  )}
                  <button
                    type="button"
                    className="rx-sd-btn is-danger"
                    onClick={() => void handleStop()}
                    title="立即停止当前任务（语音保持开启）"
                  >
                    <Icon name="x" size={14} />
                    急停
                  </button>
                </>
              ) : null}
            </div>

            <div className="rx-sd-composer-meta">
              <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                <label className="rx-sd-check-label">
                  <input
                    type="checkbox"
                    checked={stepAside}
                    onChange={(e) => setStepAside(e.target.checked)}
                  />
                  执行时最小化主窗并弹出悬浮 HUD
                </label>
                <label className="rx-sd-check-label">
                  <input
                    type="checkbox"
                    checked={speakReplies}
                    onChange={(e) => setSpeakReplies(e.target.checked)}
                  />
                  语音播报结果
                </label>
                <label className="rx-sd-check-label">
                  <input
                    type="checkbox"
                    checked={confirmationsEnabled}
                    onChange={(e) => setConfirmationsEnabled(e.target.checked)}
                  />
                  高危动作确认
                </label>
              </div>
              <span>{session?.message || '双击 Esc 全局急停'}</span>
            </div>
          </div>
        </section>

        {/* Right Inspector: Doctor / History / App Notes */}
        <aside className="rx-sd-right">
          <div className="rx-sd-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'doctor'}
              className={`rx-sd-tab${tab === 'doctor' ? ' is-active' : ''}`}
              onClick={() => setTab('doctor')}
            >
              Doctor
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'history'}
              className={`rx-sd-tab${tab === 'history' ? ' is-active' : ''}`}
              onClick={() => setTab('history')}
            >
              历史 ({history.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'notes'}
              className={`rx-sd-tab${tab === 'notes' ? ' is-active' : ''}`}
              onClick={() => setTab('notes')}
            >
              应用笔记 ({notes.reduce((acc, n) => acc + n.notes.length, 0)})
            </button>
          </div>

          <div className="rx-sd-panel">
            {tab === 'doctor' ? (
              <>
                <div className="rx-sd-item">
                  <div className="rx-sd-item-head">
                    <strong>openSkydive Bridge &amp; CUA 健康</strong>
                    <div style={{ display: 'flex', gap: 4 }}>
                      <button
                        type="button"
                        className="rx-sd-chip-btn"
                        disabled={doctorLoading}
                        onClick={() => void runDoctor(false)}
                      >
                        {doctorLoading ? '检测中…' : '刷新'}
                      </button>
                      <button
                        type="button"
                        className="rx-sd-chip-btn"
                        disabled={doctorLoading}
                        onClick={() => void runDoctor(true)}
                      >
                        Ping 桥接
                      </button>
                    </div>
                  </div>
                  <div className="rx-sd-session-meta" style={{ marginTop: 4 }}>
                    <span
                      className={`rx-sd-badge ${
                        (doctor?.bridgeReady ?? status?.bridgeReady) ? 'is-ok' : 'is-error'
                      }`}
                    >
                      Bridge {(doctor?.bridgeReady ?? status?.bridgeReady) ? '就绪' : '未就绪'}
                    </span>
                    <span
                      className={`rx-sd-badge ${
                        (doctor?.bridgeAlive ?? status?.bridgeAlive) ? 'is-ok' : 'is-warn'
                      }`}
                    >
                      进程 {(doctor?.bridgeAlive ?? status?.bridgeAlive) ? '运行中' : '按需拉起'}
                    </span>
                    <span
                      className={`rx-sd-badge ${
                        (doctor?.aiReady ?? status?.aiReady) ? 'is-ok' : 'is-error'
                      }`}
                    >
                      模型 {(doctor?.aiReady ?? status?.aiReady) ? '已配置' : '待配置'}
                    </span>
                    {typeof status?.sttReady === 'boolean' ? (
                      <span className={`rx-sd-badge ${status.sttReady ? 'is-ok' : 'is-warn'}`}>
                        STT {status.sttReady ? status.sttModel || '本地就绪' : '浏览器回退'}
                      </span>
                    ) : null}
                    {typeof doctor?.pingMs === 'number' ? (
                      <span className="rx-sd-badge is-ok">Ping {doctor.pingMs}ms</span>
                    ) : null}
                  </div>
                  {doctor?.detail ? <div className="rx-sd-muted">{doctor.detail}</div> : null}
                </div>

                {doctorChecks.map((c) => (
                  <div key={c.id} className="rx-sd-item">
                    <div className="rx-sd-item-head">
                      <strong>{c.label}</strong>
                      <span className={`rx-sd-badge ${c.ok ? 'is-ok' : 'is-error'}`}>
                        {c.ok ? '就绪' : '待处理'}
                      </span>
                    </div>
                    <div className="rx-sd-muted">{c.detail}</div>
                  </div>
                ))}

                <div className="rx-sd-item">
                  <div className="rx-sd-item-head">
                    <strong>系统权限</strong>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 2 }}>
                    <button
                      type="button"
                      className="rx-sd-chip-btn"
                      onClick={() => void skydiveApi.openSettings('microphone')}
                    >
                      麦克风设置
                    </button>
                    <button
                      type="button"
                      className="rx-sd-chip-btn"
                      onClick={() => void skydiveApi.openSettings('screen')}
                    >
                      屏幕录制
                    </button>
                    <button
                      type="button"
                      className="rx-sd-chip-btn"
                      onClick={() => void skydiveApi.openSettings('accessibility')}
                    >
                      辅助功能
                    </button>
                  </div>
                </div>
              </>
            ) : null}

            {tab === 'history' ? (
              <>
                <div className="rx-sd-item-head">
                  <strong>最近运行记录</strong>
                  {history.length > 0 ? (
                    <button
                      type="button"
                      className="rx-sd-chip-btn"
                      onClick={() => {
                        void skydiveApi.clearHistory().then(() => setHistory([]));
                      }}
                    >
                      清空
                    </button>
                  ) : null}
                </div>

                {history.length > 0 ? (
                  history.map((h) => {
                    const atMs = safeParseMs(h.finishedAt || h.startedAt);
                    const stepTotal = h.stepCount ?? h.steps ?? 0;
                    return (
                      <div key={h.id} className="rx-sd-item">
                        <div className="rx-sd-item-head">
                          <strong>{inSentenceCase(h.goal).slice(0, 56)}</strong>
                          <span
                            className={`rx-sd-badge ${
                              h.phase === 'done' || h.phase === 'completed'
                                ? 'is-ok'
                                : h.phase === 'failed'
                                  ? 'is-error'
                                  : 'is-accent'
                            }`}
                          >
                            {h.mode} · {h.phase}
                          </span>
                        </div>
                        <div className="rx-sd-muted">
                          {h.summary || h.error || '无摘要'}
                        </div>
                        <div className="rx-sd-muted">
                          {historyMeta(stepTotal, h.durationMs, true)}
                          {atMs > 0 ? ` · ${historyWhen(atMs, Date.now(), true)}` : ''}
                        </div>
                      </div>
                    );
                  })
                ) : (
                  <div className="rx-sd-muted">暂无历史记录。</div>
                )}
              </>
            ) : null}

            {tab === 'notes' ? (
              <>
                <div className="rx-sd-item" style={{ gap: 8 }}>
                  <input
                    className="rx-sd-input"
                    value={noteApp}
                    onChange={(e) => setNoteApp(e.target.value)}
                    placeholder={privateApp ? `应用名（默认 ${privateApp}）` : '应用名（如 chrome / notepad）'}
                  />
                  <input
                    className="rx-sd-input"
                    value={noteText}
                    onChange={(e) => setNoteText(e.target.value)}
                    placeholder="给该应用的专属规则"
                  />
                  <button
                    type="button"
                    className="rx-sd-btn is-primary"
                    onClick={() => void handleAddNote()}
                  >
                    添加应用笔记
                  </button>
                </div>

                {notes.map((entry) => (
                  <div key={entry.app} className="rx-sd-item">
                    <div className="rx-sd-item-head">
                      <strong>{entry.app}</strong>
                      <button
                        type="button"
                        className="rx-sd-chip-btn"
                        onClick={() => void handleDeleteNote(entry.app)}
                      >
                        清除全部
                      </button>
                    </div>
                    {entry.notes.map((n, idx) => (
                      <div key={idx} className="rx-sd-item-head">
                        <span className="rx-sd-muted">• {n}</span>
                        <button
                          type="button"
                          className="rx-sd-chip-btn"
                          onClick={() => void handleDeleteNote(entry.app, idx)}
                        >
                          删除
                        </button>
                      </div>
                    ))}
                  </div>
                ))}
              </>
            ) : null}
          </div>
        </aside>
      </div>
    </div>
  );
}
