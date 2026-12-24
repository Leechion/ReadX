import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../ui/Icon';
import {
  getSkydiveBridge,
  skydiveApi,
  type SkydiveMode,
  type SkydiveSessionSnapshot,
} from '../../api/skydive';
import { useSkydiveVoice } from './useSkydiveVoice';
import './skydive.css';

const PHASE_LABELS: Record<string, string> = {
  starting: '正在接管',
  observing: '截屏观察',
  thinking: '视觉规划',
  acting: '实操执行',
  awaiting_confirm: '等待确认',
  completed: '已完成',
  stopped: '已急停',
  failed: '执行失败',
};

export function SkydiveHudWindow() {
  const [goal, setGoal] = useState('');
  const [mode, setMode] = useState<SkydiveMode>('drive');
  const [handsFree, setHandsFree] = useState(true);
  const [session, setSession] = useState<SkydiveSessionSnapshot | null>(null);
  const [starting, setStarting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const lastEscRef = useRef(0);

  useEffect(() => {
    getSkydiveBridge()?.ready();
  }, []);

  // 实时同步后端活跃会话状态（350ms 轮询）
  useEffect(() => {
    let alive = true;
    const poll = async () => {
      try {
        const res = await skydiveApi.activeSession();
        if (!alive) return;
        setSession(res.session);
      } catch {
        /* ignore transient */
      }
    };
    void poll();
    const timer = window.setInterval(() => {
      void poll();
    }, 350);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  // 根据是否需要确认条动态调整浮窗高度
  useEffect(() => {
    const bridge = getSkydiveBridge();
    if (!bridge) return;
    if (session?.pendingConfirm) {
      bridge.resizeHud(640, 214);
    } else if (session?.active || session?.message || err) {
      bridge.resizeHud(620, 152);
    } else {
      bridge.resizeHud(600, 118);
    }
  }, [session?.pendingConfirm, session?.active, session?.message, err]);

  const handleStop = useCallback(async () => {
    try {
      await skydiveApi.stopSession(session?.id || 'active');
    } catch {
      /* ignore */
    }
  }, [session?.id]);

  // 双击 Esc 急停
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      const now = Date.now();
      if (now - lastEscRef.current < 600) {
        lastEscRef.current = 0;
        void handleStop();
      } else {
        lastEscRef.current = now;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleStop]);

  const handleStart = useCallback(async (overrideText?: string) => {
    const text = (overrideText ?? goal).trim();
    if (!text) return;
    setErr(null);
    setStarting(true);
    try {
      const snap = await skydiveApi.startSession({
        goal: text,
        mode,
        maxSteps: 15,
        useDemo: false,
        stepAside: false,
        enableBash: true,
        useGrid: true,
      });
      setSession(snap);
      setGoal('');
    } catch (e) {
      setErr(e instanceof Error ? e.message : '启动失败');
    } finally {
      setStarting(false);
    }
  }, [goal, mode]);

  const handleConfirm = useCallback(async (approve: boolean) => {
    if (!session) return;
    try {
      await skydiveApi.confirmSession(session.id, approve);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '确认操作失败');
    }
  }, [session]);

  const isRunning = Boolean(session?.active);

  const voice = useSkydiveVoice({
    lang: 'zh-CN',
    handsFree,
    busy: isRunning || starting,
    onInterim: (text) => setGoal(text),
    onCommand: (spoken) => {
      setGoal(spoken);
      void handleStart(spoken);
    },
    onStopCommand: () => {
      void handleStop();
    },
    onError: (msg) => setErr(msg),
  });

  const phaseLabel = session ? (PHASE_LABELS[session.phase] ?? session.phase) : voice.listening ? '语音聆听中' : '待命';

  return (
    <div className="rx-sky-hud-shell">
      <div className="rx-sky-hud-card">
        {/* Status Row */}
        <div className="rx-sky-hud-head">
          <div className="rx-sky-hud-status">
            <span className={`rx-sky-hud-dot${isRunning || voice.listening ? ' is-live' : session?.phase === 'failed' ? ' is-err' : ''}`} />
            <strong>ReadX Skydive</strong>
            <span className="rx-sky-hud-badge">
              {phaseLabel}
              {session && session.turn > 0 ? ` · 第 ${session.turn}/${session.maxSteps} 轮` : ''}
            </span>
            {session?.frontApp ? (
              <span className="rx-sky-hud-front" title={session.frontApp}>
                {session.frontApp}
              </span>
            ) : null}
          </div>

          <div className="rx-sky-hud-controls">
            <button
              type="button"
              className={`rx-sky-hud-handsfree${handsFree ? ' is-on' : ''}`}
              onClick={() => {
                const next = !handsFree;
                setHandsFree(next);
                if (!next) voice.stop(true);
              }}
              title="开启后直接说话即可自动执行，无需点击按钮；说「停止」可随时中断"
            >
              <Icon name={voice.listening ? 'waveform' : 'microphone'} size={11} />
              {handsFree ? '说完即执行' : '手动语音'}
            </button>

            <select
              className="rx-sky-hud-mode"
              value={mode}
              onChange={(e) => setMode(e.target.value as SkydiveMode)}
              disabled={isRunning}
              aria-label="控制模式"
            >
              <option value="drive">Drive 实操</option>
              <option value="confirm">Confirm 确认</option>
              <option value="guide">Guide 指引</option>
              <option value="dry-run">Dry-run 模拟</option>
            </select>

            {isRunning ? (
              <button type="button" className="rx-sky-hud-stop" onClick={() => void handleStop()}>
                <Icon name="stop" size={11} />
                停止
              </button>
            ) : null}

            <button
              type="button"
              className="rx-sky-hud-icon"
              title="返回 ReadX 主窗口"
              onClick={() => getSkydiveBridge()?.focusMain()}
            >
              <Icon name="expand" size={13} />
            </button>
            <button
              type="button"
              className="rx-sky-hud-icon"
              title="关闭悬浮条"
              onClick={() => {
                setHandsFree(false);
                voice.stop(true);
                getSkydiveBridge()?.closeHud();
              }}
            >
              <Icon name="x" size={13} />
            </button>
          </div>
        </div>

        {/* Live Caption / Error */}
        {(err || session?.message || session?.warning) ? (
          <div className={`rx-sky-hud-caption${err || session?.phase === 'failed' ? ' is-err' : ''}`}>
            {err || session?.error || session?.message || session?.warning}
          </div>
        ) : null}

        {/* Interactive Safety Gate Confirmation Bar */}
        {session?.pendingConfirm ? (
          <div className="rx-sky-hud-confirm">
            <div className="rx-sky-hud-confirm-text">
              <Icon name="warning" size={14} />
              <span>
                {session.pendingConfirm.risk === 'high' ? '高风险拦截：' : '等待确认：'}
                {session.pendingConfirm.reason}
              </span>
            </div>
            <div className="rx-sky-hud-confirm-btns">
              <button type="button" className="rx-sky-hud-approve" onClick={() => void handleConfirm(true)}>
                确认执行
              </button>
              <button type="button" className="rx-sky-hud-skip" onClick={() => void handleConfirm(false)}>
                跳过
              </button>
            </div>
          </div>
        ) : null}

        {/* Command Input Row */}
        <form
          className="rx-sky-hud-form"
          onSubmit={(e) => {
            e.preventDefault();
            void handleStart();
          }}
        >
          <button
            type="button"
            className={`rx-sky-hud-mic${voice.listening ? ' is-listening' : ''}`}
            onClick={voice.toggle}
            title={voice.listening ? '点击取消当前语音输入' : '点击说话，说完自动执行'}
          >
            <Icon name={voice.listening ? 'waveform' : 'microphone'} size={15} />
          </button>
          <input
            type="text"
            className="rx-sky-hud-input"
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            placeholder={
              voice.listening
                ? '正在聆听… 直接说话，说完自动执行（说「停止」可急停）'
                : isRunning
                  ? '执行中… 移动鼠标或说「停止」可随时接管'
                  : '点左侧麦克风说话即可自动执行，也可直接打字按回车'
            }
          />
          <button
            type="submit"
            className="rx-sky-hud-send"
            disabled={starting || !goal.trim()}
          >
            <Icon name="lightning" size={13} />
            {starting ? '启动中' : '执行'}
          </button>
        </form>
      </div>
    </div>
  );
}
