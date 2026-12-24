import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../ui/Icon';
import {
  getSkydiveBridge,
  skydiveApi,
  type SkydiveHistoryRun,
  type SkydiveMode,
  type SkydiveSessionSnapshot,
  type SkydiveStatus,
} from '../../api/skydive';
import { useSkydiveVoice } from './useSkydiveVoice';
import './skydive.css';

const MODE_OPTIONS: ReadonlyArray<{ id: SkydiveMode; label: string; desc: string }> = [
  { id: 'drive', label: 'Drive 实操', desc: '自主多轮观察并真实控制鼠标键盘（高危操作仍强拦截）' },
  { id: 'confirm', label: 'Confirm 确认', desc: '每一步真实操作前先由你确认，再控制电脑执行' },
  { id: 'guide', label: 'Guide 指引', desc: '只截屏规划并用准星标出目标，不接管键鼠' },
  { id: 'dry-run', label: 'Dry-run 模拟', desc: '仅模拟预演流程，不触发真实键鼠' },
];

const ACTION_LABELS: Record<string, string> = {
  click: '左键点击',
  double_click: '双击',
  triple_click: '三击选中',
  right_click: '右键点击',
  middle_click: '中键点击',
  drag: '拖拽',
  move: '移动鼠标',
  type: '输入文本',
  press: '按下快捷键',
  scroll: '滚动屏幕',
  open_app: '打开应用',
  open_url: '打开网址',
  click_element: '点击无障碍控件',
  bash: 'Bash 终端',
  clipboard_read: '读取剪贴板',
  clipboard_write: '写入剪贴板',
  cursor_position: '查询光标坐标',
  screenshot: '截屏观察',
  wait: '等待稳定',
  say: '说明',
};

const PHASE_LABELS: Record<string, string> = {
  starting: '准备接管桌面',
  observing: '截屏观察中',
  thinking: '视觉模型规划中',
  acting: '正在控制鼠标/键盘',
  awaiting_confirm: '等待人工确认',
  completed: '任务已完成',
  stopped: '已急停',
  failed: '执行出错',
};

const QUICK_CHIPS = [
  '打开 Safari 访问 github.com',
  'bash ls -la ~/Desktop',
  '打开 Calculator',
  '向下滚动',
];

function formatTime(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return iso;
  }
}

export function SkydiveWorkspace({
  active = true,
  onOpenAISettings,
}: {
  active?: boolean;
  onOpenAISettings?: () => void;
}) {
  const [mode, setMode] = useState<SkydiveMode>('drive');
  const [stepAside, setStepAside] = useState(true);
  const [enableBash, setEnableBash] = useState(true);
  const [useGrid, setUseGrid] = useState(true);
  const [useDemo, setUseDemo] = useState(false);
  const [handsFree, setHandsFree] = useState(false);

  const [status, setStatus] = useState<SkydiveStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [session, setSession] = useState<SkydiveSessionSnapshot | null>(null);
  const [manualShot, setManualShot] = useState<{ dataUrl: string; width: number; height: number } | null>(null);
  const [capturing, setCapturing] = useState(false);

  const [goal, setGoal] = useState('');
  const [starting, setStarting] = useState(false);
  const [selectedLogIdx, setSelectedLogIdx] = useState<number>(-1);
  const [tab, setTab] = useState<'steps' | 'doctor'>('steps');
  const [history, setHistory] = useState<SkydiveHistoryRun[]>([]);
  const [error, setError] = useState<string | null>(null);

  const [voiceLang, setVoiceLang] = useState<'zh-CN' | 'en-US'>('zh-CN');
  const lastEscRef = useRef(0);
  const prevActiveRef = useRef(false);

  const loadStatusAndHistory = useCallback(async () => {
    setStatusLoading(true);
    try {
      const [s, h, act] = await Promise.all([
        skydiveApi.status(),
        skydiveApi.history().catch(() => ({ runs: [] })),
        skydiveApi.activeSession().catch(() => ({ session: null })),
      ]);
      setStatus(s);
      setHistory(h.runs ?? []);
      if (act.session) setSession(act.session);
      if (!s.modelReady) setUseDemo(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取 Skydive 状态失败');
    } finally {
      setStatusLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void loadStatusAndHistory();
  }, [active, loadStatusAndHistory]);

  // 实时轮询后端自主控制会话状态
  useEffect(() => {
    if (!active) return;
    let alive = true;
    const interval = session?.active ? 350 : 2000;
    const timer = window.setInterval(async () => {
      try {
        const res = await skydiveApi.activeSession();
        if (!alive) return;
        if (res.session) {
          setSession(res.session);
          if (prevActiveRef.current && !res.session.active) {
            void skydiveApi.history().then((h) => alive && setHistory(h.runs ?? [])).catch(() => {});
          }
          prevActiveRef.current = res.session.active;
        }
      } catch {
        /* ignore */
      }
    }, interval);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [active, session?.active]);

  const emergencyStop = useCallback(async () => {
    try {
      await skydiveApi.stopSession(session?.id || 'active');
      const res = await skydiveApi.activeSession();
      if (res.session) setSession(res.session);
    } catch {
      /* ignore */
    }
  }, [session?.id]);

  // 双击 Esc 急停
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const now = Date.now();
      if (now - lastEscRef.current < 600) {
        lastEscRef.current = 0;
        event.preventDefault();
        void emergencyStop();
      } else {
        lastEscRef.current = now;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, emergencyStop]);

  const handleCapture = useCallback(async () => {
    setError(null);
    setCapturing(true);
    try {
      const res = await skydiveApi.capture();
      setManualShot({
        dataUrl: `data:image/png;base64,${res.imageBase64}`,
        width: res.screenWidth,
        height: res.screenHeight,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : '屏幕截图失败');
    } finally {
      setCapturing(false);
    }
  }, []);

  const handleOpenFloatingHud = useCallback((minimizeMain: boolean) => {
    const bridge = getSkydiveBridge();
    if (!bridge) {
      setError('当前不在桌面客户端内，无法弹出系统级悬浮控制条。');
      return;
    }
    setHandsFree(false);
    bridge.openHud({ minimizeMain, focusHud: true });
  }, []);

  const handleStart = useCallback(async (overrideGoal?: string, opts?: { forceDemo?: boolean }) => {
    const prompt = (overrideGoal ?? goal).trim();
    if (!prompt) {
      setError('请输入指令或使用语音说话');
      return;
    }
    if (overrideGoal !== undefined) setGoal(overrideGoal);
    const demo = opts?.forceDemo ?? useDemo;
    const willStepAside = stepAside && !demo && (mode === 'drive' || mode === 'confirm');
    setError(null);
    setStarting(true);
    setTab('steps');
    setSelectedLogIdx(-1);

    try {
      if (willStepAside) {
        getSkydiveBridge()?.openHud({ minimizeMain: true, focusHud: false });
      }
      const snap = await skydiveApi.startSession({
        goal: prompt,
        mode,
        maxSteps: 15,
        useDemo: demo,
        stepAside: willStepAside,
        enableBash,
        useGrid,
      });
      setSession(snap);
      prevActiveRef.current = snap.active;
    } catch (err) {
      setError(err instanceof Error ? err.message : '启动桌面控制失败');
    } finally {
      setStarting(false);
    }
  }, [enableBash, goal, mode, stepAside, useDemo, useGrid]);

  const handleConfirm = useCallback(async (approve: boolean) => {
    if (!session) return;
    try {
      await skydiveApi.confirmSession(session.id, approve);
      const res = await skydiveApi.activeSession();
      if (res.session) setSession(res.session);
    } catch (err) {
      setError(err instanceof Error ? err.message : '提交确认失败');
    }
  }, [session]);

  const voice = useSkydiveVoice({
    lang: voiceLang,
    handsFree: active && handsFree,
    busy: Boolean(session?.active) || starting,
    onInterim: (text) => setGoal(text),
    onCommand: (spoken) => {
      setGoal(spoken);
      void handleStart(spoken);
    },
    onStopCommand: () => {
      void emergencyStop();
    },
    onError: (msg) => setError(msg),
  });

  const handleClearHistory = useCallback(async () => {
    try {
      await skydiveApi.clearHistory();
      setHistory([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : '清空失败');
    }
  }, []);

  const stageImageUrl = useMemo(() => {
    if (session?.lastScreenshotBase64) {
      return `data:image/png;base64,${session.lastScreenshotBase64}`;
    }
    return manualShot?.dataUrl ?? null;
  }, [manualShot?.dataUrl, session?.lastScreenshotBase64]);

  const logs = session?.logs ?? [];
  const positionedLogs = useMemo(
    () =>
      logs
        .map((entry, idx) => ({ entry, idx }))
        .filter(({ entry }) => typeof entry.step.x === 'number' && typeof entry.step.y === 'number'),
    [logs],
  );

  const activeCrosshair = useMemo(() => {
    if (session?.currentStep && typeof session.currentStep.x === 'number' && typeof session.currentStep.y === 'number') {
      return {
        x: session.currentStep.x,
        y: session.currentStep.y,
        step: session.currentStep,
        label: `执行中 · ${ACTION_LABELS[session.currentStep.action] ?? session.currentStep.action}`,
      };
    }
    if (selectedLogIdx >= 0 && logs[selectedLogIdx]) {
      const s = logs[selectedLogIdx]!.step;
      if (typeof s.x === 'number' && typeof s.y === 'number') {
        return {
          x: s.x,
          y: s.y,
          step: s,
          label: `#${selectedLogIdx + 1} ${ACTION_LABELS[s.action] ?? s.action}`,
        };
      }
    }
    const last = positionedLogs[positionedLogs.length - 1];
    if (last) {
      return {
        x: last.entry.step.x!,
        y: last.entry.step.y!,
        step: last.entry.step,
        label: `#${last.idx + 1} ${ACTION_LABELS[last.entry.step.action] ?? last.entry.step.action}`,
      };
    }
    return null;
  }, [logs, positionedLogs, selectedLogIdx, session?.currentStep]);

  const polylinePoints = useMemo(
    () =>
      positionedLogs
        .map(({ entry }) => `${((entry.step.x ?? 0.5) * 100).toFixed(2)},${((entry.step.y ?? 0.5) * 100).toFixed(2)}`)
        .join(' '),
    [positionedLogs],
  );

  const isRunning = Boolean(session?.active);

  return (
    <div className="rx-sky" role="region" aria-label="ReadX Skydive 工作区">
      {/* Top Bar */}
      <header className="rx-sky-topbar">
        <div className="rx-sky-brand">
          <span className="rx-sky-brand-icon" aria-hidden="true">
            <Icon name="target" size={17} />
          </span>
          <div className="rx-sky-brand-text">
            <strong>ReadX Skydive · Computer Use</strong>
            <span>
              {status?.computerUseProtocol === 'anthropic-computer-use-2025-01-24'
                ? 'Anthropic Computer Use 协议'
                : '多模态 Tool-Calling Computer Use'}
              {' · SoM 网格 + AX 控件树 + Bash · '}
              {status?.nativeEngine ?? '原生引擎'}
            </span>
          </div>
        </div>

        <div className="rx-sky-modes" role="radiogroup" aria-label="桌面控制模式">
          {MODE_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={mode === opt.id}
              title={opt.desc}
              disabled={isRunning}
              className={`rx-sky-mode-btn${mode === opt.id ? ' is-active' : ''}${opt.id === 'drive' ? ' is-drive' : ''}`}
              onClick={() => setMode(opt.id)}
            >
              {opt.id === 'drive' && <Icon name="lightning" size={13} />}
              {opt.id === 'confirm' && <Icon name="hand" size={13} />}
              {opt.id === 'guide' && <Icon name="compass" size={13} />}
              {opt.id === 'dry-run' && <Icon name="shield" size={13} />}
              {opt.label}
            </button>
          ))}
        </div>

        <div className="rx-sky-top-actions">
          <button
            type="button"
            className="rx-sky-btn is-primary"
            onClick={() => handleOpenFloatingHud(true)}
            title="最小化 ReadX 并弹出置顶悬浮控制条，像 OpenAI Skydive 一样在任意应用上方直接操控电脑"
          >
            <Icon name="externalLink" size={13} />
            弹出桌面悬浮条
          </button>

          <button
            type="button"
            className={`rx-sky-pill is-toggle ${status?.accessibilityOk ? 'is-good' : 'is-warn'}`}
            onClick={() => setTab('doctor')}
            title={status?.accessibilityMessage ?? '点击查看权限自检'}
          >
            <Icon name={status?.accessibilityOk ? 'checkCircle' : 'warning'} size={12} />
            {status?.accessibilityOk ? '键鼠控制就绪' : '需开辅助功能'}
          </button>

          <button
            type="button"
            className="rx-sky-stop-btn"
            onClick={() => void emergencyStop()}
            title="立即终止当前桌面操控（也可随时双击 Esc 或手动拉动鼠标接管）"
          >
            <Icon name="stop" size={12} />
            急停 (Esc×2)
          </button>
        </div>
      </header>

      {/* Main Split */}
      <div className="rx-sky-body">
        {/* Left Live Desktop Stage */}
        <section className="rx-sky-stage-wrap">
          <div className="rx-sky-stage-toolbar">
            <div className="rx-sky-toolbar-group">
              <button type="button" className="rx-sky-btn" onClick={handleCapture} disabled={capturing || isRunning}>
                <Icon name="eye" size={14} />
                {capturing ? '截屏中…' : '刷新桌面预览'}
              </button>
              <label className="rx-sky-pill is-toggle" title="开始实操时自动最小化 ReadX 并弹出桌面底部悬浮条，防止 ReadX 挡住你要操作的应用">
                <input
                  type="checkbox"
                  checked={stepAside}
                  onChange={(e) => setStepAside(e.target.checked)}
                  style={{ margin: 0, accentColor: 'var(--color-accent)' }}
                />
                实操时自动让出桌面并弹悬浮条
              </label>
              <label className="rx-sky-pill is-toggle" title="在送给视觉模型的截图中叠加 10% 像素坐标网格与 AX 控件标记，显著提高点击准确率">
                <input
                  type="checkbox"
                  checked={useGrid}
                  onChange={(e) => setUseGrid(e.target.checked)}
                  style={{ margin: 0, accentColor: 'var(--color-accent)' }}
                />
                SoM 坐标网格
              </label>
              <label className="rx-sky-pill is-toggle" title="允许 Computer Use 调用 Bash 终端工具（危险命令强制高危门禁拦截确认）">
                <input
                  type="checkbox"
                  checked={enableBash}
                  onChange={(e) => setEnableBash(e.target.checked)}
                  style={{ margin: 0, accentColor: 'var(--color-accent)' }}
                />
                Bash 终端
              </label>
              <label className="rx-sky-pill is-toggle" title="开启后免点按钮，直接开口说话即自动执行">
                <input
                  type="checkbox"
                  checked={handsFree}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setHandsFree(next);
                    if (!next) voice.stop(true);
                  }}
                  style={{ margin: 0, accentColor: 'var(--color-accent)' }}
                />
                连续语音待命
              </label>
              <label className="rx-sky-pill is-toggle" title="仅测试界面流程，不调用模型、不操作真实电脑">
                <input
                  type="checkbox"
                  checked={useDemo}
                  onChange={(e) => setUseDemo(e.target.checked)}
                  style={{ margin: 0, accentColor: 'var(--color-accent)' }}
                />
                离线演示
              </label>
            </div>

            <div className="rx-sky-toolbar-group">
              {session ? (
                <span className={`rx-sky-pill ${isRunning ? 'is-warn' : session.phase === 'completed' ? 'is-good' : ''}`}>
                  <Icon name={isRunning ? 'lightning' : 'checkCircle'} size={12} />
                  {PHASE_LABELS[session.phase] ?? session.phase}
                  {session.turn > 0 ? ` · 第 ${session.turn}/${session.maxSteps} 轮` : ''}
                </span>
              ) : (
                <span className="rx-sky-pill">
                  <Icon name="shield" size={12} />
                  {MODE_OPTIONS.find((m) => m.id === mode)?.desc}
                </span>
              )}
            </div>
          </div>

          <div className="rx-sky-stage">
            <div className="rx-sky-viewport">
              {stageImageUrl ? (
                <div className="rx-sky-frame-box">
                  <img src={stageImageUrl} alt="实时桌面观察画面" draggable={false} />

                  {positionedLogs.length > 1 ? (
                    <svg className="rx-sky-svg-overlay" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                      <polyline
                        points={polylinePoints}
                        fill="none"
                        stroke="var(--color-accent)"
                        strokeWidth="0.45"
                        strokeDasharray="1.8 1.4"
                        opacity="0.82"
                      />
                    </svg>
                  ) : null}

                  {positionedLogs.map(({ entry, idx }) => (
                    <button
                      key={`${entry.id}-${idx}`}
                      type="button"
                      className={`rx-sky-marker${idx === selectedLogIdx ? ' is-active' : ''}${entry.step.risk === 'high' ? ' is-high' : ''}${entry.status === 'done' ? ' is-done' : ''}`}
                      style={{ left: `${(entry.step.x ?? 0.5) * 100}%`, top: `${(entry.step.y ?? 0.5) * 100}%` }}
                      onClick={() => setSelectedLogIdx(idx)}
                      title={`第 ${idx + 1} 步: ${entry.step.reason}`}
                    >
                      {idx + 1}
                    </button>
                  ))}

                  {activeCrosshair ? (
                    <div
                      className={`rx-sky-crosshair${activeCrosshair.step.risk === 'high' ? ' is-high' : ''}`}
                      style={{ left: `${activeCrosshair.x * 100}%`, top: `${activeCrosshair.y * 100}%` }}
                      aria-hidden="true"
                    >
                      <div className="rx-sky-crosshair-pulse" />
                      <div className="rx-sky-crosshair-ring" />
                      <div className="rx-sky-crosshair-label">
                        {activeCrosshair.label} ({Math.round(activeCrosshair.x * 100)}%, {Math.round(activeCrosshair.y * 100)}%)
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="rx-sky-demo-frame">
                  <div className="rx-sky-demo-empty">
                    <Icon name="lightning" size={30} className="text-accent" />
                    <h3>真正能控制电脑的自主视觉 Agent</h3>
                    <p>
                      下达目标后，ReadX 会自动让出桌面并弹出底部悬浮控制条，通过原生 {status?.nativeEngine ?? 'CoreGraphics'} 实时观察屏幕、平滑移动真实鼠标点击、输入文本、按快捷键、循环验证，直到完成。移动鼠标或双击 Esc 随时接管。
                    </p>
                    <div className="rx-sky-demo-actions">
                      <button
                        type="button"
                        className="rx-sky-btn is-primary"
                        onClick={() => handleOpenFloatingHud(true)}
                      >
                        <Icon name="externalLink" size={14} />
                        进入桌面悬浮操控
                      </button>
                      <button type="button" className="rx-sky-btn" onClick={handleCapture} disabled={capturing}>
                        <Icon name="eye" size={14} />
                        {capturing ? '截屏中…' : '预览当前桌面'}
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Command Composer */}
          <div className="rx-sky-composer">
            <div className="rx-sky-chips">
              {QUICK_CHIPS.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  className="rx-sky-chip"
                  onClick={() => void handleStart(chip)}
                  disabled={starting || isRunning}
                >
                  {chip}
                </button>
              ))}
            </div>
            <form
              className="rx-sky-input-row"
              onSubmit={(e) => {
                e.preventDefault();
                void handleStart();
              }}
            >
              <button
                type="button"
                className={`rx-sky-mic-btn${voice.listening ? ' is-listening' : ''}`}
                onClick={voice.toggle}
                title={voice.supported ? (voice.listening ? '正在聆听（说完自动执行），点击取消' : '点击说话，说完自动执行，无需再点按钮') : '当前内核不支持 Web Speech'}
              >
                <Icon name={voice.listening ? 'waveform' : 'microphone'} size={16} />
              </button>
              <button
                type="button"
                className="rx-sky-lang-btn"
                onClick={() => setVoiceLang((l) => (l === 'zh-CN' ? 'en-US' : 'zh-CN'))}
              >
                {voiceLang === 'zh-CN' ? '中' : 'EN'}
              </button>
              <input
                type="text"
                className="rx-sky-input"
                value={goal}
                onChange={(e) => setGoal(e.target.value)}
                placeholder={voice.listening ? '正在聆听… 说完自动执行，无需点击按钮（说「停止」可急停）' : '点麦克风直接说话即可自动执行，或输入指令按回车'}
                aria-label="Skydive 桌面控制指令"
              />
              {isRunning ? (
                <button type="button" className="rx-sky-stop-btn" style={{ height: 34 }} onClick={() => void emergencyStop()}>
                  <Icon name="stop" size={13} />
                  立即停止
                </button>
              ) : (
                <button type="submit" className="rx-sky-send-btn" disabled={starting || !goal.trim()}>
                  <Icon name="lightning" size={14} />
                  {starting ? '启动中…' : mode === 'drive' ? '接管执行' : mode === 'confirm' ? '确认式执行' : '开始预演'}
                </button>
              )}
            </form>
          </div>
        </section>

        {/* Right Live Timeline & Doctor */}
        <aside className="rx-sky-inspector">
          <div className="rx-sky-tabs" role="tablist" aria-label="Skydive 检查面板">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'steps'}
              className={`rx-sky-tab${tab === 'steps' ? ' is-active' : ''}`}
              onClick={() => setTab('steps')}
            >
              <Icon name="lightning" size={14} />
              实操轨迹 ({logs.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'doctor'}
              className={`rx-sky-tab${tab === 'doctor' ? ' is-active' : ''}`}
              onClick={() => setTab('doctor')}
            >
              <Icon name="shield" size={14} />
              权限与记录
            </button>
          </div>

          {tab === 'steps' ? (
            <div className="rx-sky-pane">
              {error ? (
                <div className="rx-sky-banner is-error" role="alert">
                  <Icon name="xCircle" size={15} />
                  <span>{error}</span>
                </div>
              ) : null}
              {session?.error ? (
                <div className="rx-sky-banner is-error" role="alert">
                  <Icon name="xCircle" size={15} />
                  <span>{session.error}</span>
                </div>
              ) : null}
              {session?.warning ? (
                <div className="rx-sky-banner is-warn" role="status">
                  <Icon name="warning" size={15} />
                  <span>{session.warning}</span>
                </div>
              ) : null}

              {/* High-Risk / Confirm Gate */}
              {session?.pendingConfirm ? (
                <div className="rx-sky-card" style={{ borderColor: 'var(--color-bad)' }}>
                  <div className="rx-sky-card-head" style={{ color: 'var(--color-bad)' }}>
                    <span>
                      <Icon name="warning" size={13} />{' '}
                      {session.pendingConfirm.risk === 'high' ? '高风险动作安全拦截' : '等待你确认执行'}
                    </span>
                  </div>
                  <p>{session.pendingConfirm.reason}</p>
                  <div className="rx-sky-step-actions">
                    <button type="button" className="rx-sky-btn is-danger" onClick={() => void handleConfirm(true)}>
                      确认允许执行
                    </button>
                    <button type="button" className="rx-sky-btn" onClick={() => void handleConfirm(false)}>
                      跳过此步
                    </button>
                  </div>
                </div>
              ) : null}

              {session ? (
                <>
                  <div className="rx-sky-card">
                    <div className="rx-sky-card-head">
                      <span>{PHASE_LABELS[session.phase] ?? session.phase}</span>
                      <span>{session.frontApp || session.mode}</span>
                    </div>
                    {session.thought ? <p>{session.thought}</p> : null}
                    {session.message ? (
                      <p style={{ color: 'var(--color-ink-soft)' }}>{session.message}</p>
                    ) : null}
                    <div className="rx-sky-timings">
                      <span><Icon name="clock" size={11} /> 截屏 {session.captureMs}ms</span>
                      <span>规划 {session.inferMs}ms</span>
                      <span>注入 {session.dispatchMs}ms</span>
                    </div>
                  </div>

                  <div className="rx-sky-steps">
                    {logs.map((entry, idx) => {
                      const s = entry.step;
                      const isHigh = s.risk === 'high';
                      const isDone = entry.status === 'done';
                      return (
                        <div
                          key={`${entry.id}-${idx}`}
                          className={`rx-sky-step${idx === selectedLogIdx ? ' is-active' : ''}${isHigh ? ' is-high' : ''}`}
                          onClick={() => setSelectedLogIdx(idx)}
                        >
                          <div className="rx-sky-step-top">
                            <div className="rx-sky-step-title">
                              <span className={`rx-sky-step-num${isHigh ? ' is-high' : ''}${isDone ? ' is-done' : ''}`}>
                                {isDone ? <Icon name="check" size={11} /> : idx + 1}
                              </span>
                              <span>{ACTION_LABELS[s.action] ?? s.action}</span>
                            </div>
                            <span className={`rx-sky-risk is-${s.risk}`}>
                              第{entry.turn}轮 · {entry.status === 'done' ? '已执行' : entry.status === 'simulated' ? '模拟' : entry.status === 'skipped' ? '已跳过' : entry.status}
                            </span>
                          </div>
                          <p className="rx-sky-step-reason">{s.reason}</p>
                          <div className="rx-sky-step-meta">
                            {typeof s.x === 'number' && typeof s.y === 'number'
                              ? `(${Math.round(s.x * 100)}%, ${Math.round(s.y * 100)}%) `
                              : ''}
                            {typeof s.elementId === 'number' ? `AX#${s.elementId} ` : ''}
                            {s.command ? `$ ${s.command} ` : ''}
                            {s.app ? `app=${s.app} ` : ''}
                            {s.url ? `url=${s.url} ` : ''}
                            {s.keys ? `keys=${s.keys} ` : ''}
                            {s.text ? `text="${s.text.slice(0, 50)}"` : ''}
                          </div>
                          {entry.output ? (
                            <pre className="rx-sky-tool-output">{entry.output}</pre>
                          ) : null}
                          <div className="rx-sky-step-note">
                            {entry.detail} · {entry.dispatchMs}ms
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              ) : (
                <div className="rx-sky-empty-note">
                  默认已就绪 <strong>Drive 实操模式</strong>。<br />
                  在下方输入或说出指令，点击「接管执行」或顶部「弹出桌面悬浮条」，Skydive 会自动多轮看屏幕并直接操控鼠标与键盘完成任务。
                </div>
              )}
            </div>
          ) : (
            <div className="rx-sky-pane">
              <div className="rx-sky-card">
                <div className="rx-sky-card-head">
                  <span>桌面控制权限自检（Doctor）</span>
                  <button
                    type="button"
                    className="rx-sky-btn"
                    style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                    onClick={() => void loadStatusAndHistory()}
                    disabled={statusLoading}
                  >
                    <Icon name="sync" size={11} />
                    刷新
                  </button>
                </div>

                <div className="rx-sky-perm-row">
                  <div className="rx-sky-perm-info">
                    <strong>辅助功能（键鼠控制）</strong>
                    <span>{status?.accessibilityMessage ?? '控制真实鼠标移动、点击、输入与快捷键'}</span>
                  </div>
                  <button type="button" className="rx-sky-btn" onClick={() => void skydiveApi.openSettings('accessibility')}>
                    <Icon name={status?.accessibilityOk ? 'checkCircle' : 'externalLink'} size={12} />
                    {status?.accessibilityOk ? '已就绪' : '去授权'}
                  </button>
                </div>

                <div className="rx-sky-perm-row">
                  <div className="rx-sky-perm-info">
                    <strong>屏幕录制（实时视觉）</strong>
                    <span>允许 ReadX 连续截取桌面画面供视觉模型观察</span>
                  </div>
                  <button type="button" className="rx-sky-btn" onClick={() => void skydiveApi.openSettings('screen')}>
                    <Icon name="externalLink" size={12} />
                    打开设置
                  </button>
                </div>

                <div className="rx-sky-perm-row">
                  <div className="rx-sky-perm-info">
                    <strong>麦克风（语音下达指令）</strong>
                    <span>{voice.supported ? '支持 Web Speech 语音识别（说完自动执行）' : '当前内核不支持 Web Speech，请用文字'}</span>
                  </div>
                  <button type="button" className="rx-sky-btn" onClick={() => void skydiveApi.openSettings('microphone')}>
                    <Icon name="externalLink" size={12} />
                    设置
                  </button>
                </div>

                <div className="rx-sky-perm-row">
                  <div className="rx-sky-perm-info">
                    <strong>视觉大模型</strong>
                    <span>
                      {status?.modelReady
                        ? `${status.provider || '已配置'} · ${status.model}`
                        : '未配置 API Key（请在 AI 设置中配置支持视觉的模型）'}
                    </span>
                  </div>
                  {onOpenAISettings ? (
                    <button type="button" className="rx-sky-btn" onClick={onOpenAISettings}>
                      配置
                    </button>
                  ) : null}
                </div>
              </div>

              <div className="rx-sky-card-head" style={{ padding: '0 2px' }}>
                <span>历史控制记录（{history.length}）</span>
                {history.length > 0 ? (
                  <button
                    type="button"
                    className="rx-sky-btn"
                    style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                    onClick={() => void handleClearHistory()}
                  >
                    <Icon name="trash" size={11} />
                    清空
                  </button>
                ) : null}
              </div>

              {history.length === 0 ? (
                <div className="rx-sky-empty-note">暂无历史记录</div>
              ) : (
                history.map((run) => (
                  <button
                    key={run.id}
                    type="button"
                    className="rx-sky-history-item"
                    onClick={() => {
                      setGoal(run.goal);
                      setTab('steps');
                    }}
                  >
                    <div className="rx-sky-history-top">
                      <span>{run.mode} · {run.source}</span>
                      <span>{formatTime(run.at)}</span>
                    </div>
                    <div className="rx-sky-history-goal">{run.goal}</div>
                    <div style={{ fontSize: 11, color: 'var(--color-ink-faint)' }}>
                      {run.steps?.length ?? 0} 步操作{run.timings ? ` · ${run.timings.totalMs}ms` : ''}
                    </div>
                  </button>
                ))
              )}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
