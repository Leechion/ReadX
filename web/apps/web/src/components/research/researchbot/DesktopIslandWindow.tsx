import { useEffect, useState, type CSSProperties } from 'react';
import type { ResearchBot } from '@cbct/shared';
import { api } from '../../../api/client';
import { BotMark } from './CharacterMark';
import { Icon } from '../../ui/Icon';
import './desktop-island.css';

const LINGSHU_FALLBACK_BOT: Partial<ResearchBot> = {
  id: 'butler',
  name: '灵枢',
  role: '个人全域助理',
  shape: 'kitty',
  color: 'aurora',
  isMain: true,
  presenceStatus: 'online',
};

export interface IslandTaskItem {
  id: string;
  botId: string;
  botName: string;
  doing: string;
  bot?: ResearchBot;
}

export interface IslandSnapshotState {
  visible: boolean;
  working: boolean;
  done: boolean;
  alert?: boolean;
  alertTitle?: string;
  alertBody?: string;
  quickCapture?: {
    kind: string;
    normalizedUrl: string;
    pdfUrl?: string | null;
    label: string;
    identifier: string;
  };
  targetScreen?: string;
  chatId?: string;
  summary: string;
  count: number;
  primaryBot?: ResearchBot | null;
  primaryBotName?: string;
  tasks: IslandTaskItem[];
  stopScope?: {
    botId: string;
    chatKind?: 'bot' | 'group';
    chatId?: string;
    partId?: string;
    runId?: string;
  };
}

interface NotchMetrics {
  hasNotch: boolean;
  notchWidth: number;
  notchHeight: number;
}

interface IslandBridge {
  ready: () => void;
  publish: (state: IslandSnapshotState) => void;
  resize: (width: number, height: number) => void;
  stop: (scope: Record<string, unknown>) => void;
  focusMain: (action: Record<string, unknown>) => void;
  dismiss?: () => void;
  smartCapture?: (payload: Record<string, unknown>) => void;
  onState: (cb: (state: IslandSnapshotState) => void) => () => void;
  onMetrics?: (cb: (metrics: NotchMetrics) => void) => () => void;
  onCommand: (
    cb: (cmd: { type: string; scope?: IslandSnapshotState['stopScope']; action?: Record<string, unknown> }) => void,
  ) => () => void;
}

function getIslandBridge(): IslandBridge | undefined {
  return (window as unknown as { __READX_ISLAND__?: IslandBridge }).__READX_ISLAND__;
}

export function DesktopIslandWindow() {
  const [state, setState] = useState<IslandSnapshotState>({
    visible: false,
    working: false,
    done: false,
    summary: '',
    count: 0,
    tasks: [],
  });
  const [notch, setNotch] = useState<NotchMetrics>({
    hasNotch: false,
    notchWidth: 0,
    notchHeight: 0,
  });
  const [expanded, setExpanded] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [butlerBot, setButlerBot] = useState<Partial<ResearchBot>>(LINGSHU_FALLBACK_BOT);

  useEffect(() => {
    let active = true;
    void api
      .researchbotState()
      .then((snap) => {
        if (!active || !snap?.bots?.length) return;
        const found = snap.bots.find((b) => b.id === 'butler' || b.name === '灵枢');
        if (found) setButlerBot(found);
      })
      .catch(() => {
        /* fallback to default Lingshu character */
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    document.documentElement.classList.add('readx-island-window');
    const bridge = getIslandBridge();
    if (!bridge) return;
    const unsub = bridge.onState((next) => {
      if (next) {
        setState(next);
        if (next.quickCapture) {
          setExpanded(true);
        } else if (!next.working && !next.alert) {
          setExpanded(false);
          setStopping(false);
        }
      }
    });
    const unsubMetrics = bridge.onMetrics?.((m) => {
      if (m && typeof m.hasNotch === 'boolean') {
        setNotch(m);
      }
    });
    bridge.ready();
    return () => {
      unsub();
      unsubMetrics?.();
      document.documentElement.classList.remove('readx-island-window');
    };
  }, []);

  useEffect(() => {
    const bridge = getIslandBridge();
    if (!bridge) return;
    const topH = notch.hasNotch ? notch.notchHeight : 0;
    const earW = 46;
    if (expanded && state.working) {
      const h = Math.min(300, 144 + topH + Math.max(1, state.tasks.length) * 38);
      bridge.resize(notch.hasNotch ? Math.max(440, notch.notchWidth + 240) : 448, h);
    } else if (expanded && state.alert) {
      bridge.resize(notch.hasNotch ? Math.max(440, notch.notchWidth + 240) : 436, 162 + topH);
    } else if (notch.hasNotch) {
      // Compact symmetric ears flanking the physical camera notch + sleek LED ticker chin underneath
      bridge.resize(notch.notchWidth + earW * 2, notch.notchHeight + 24);
    } else if (state.alert) {
      bridge.resize(360, 36);
    } else if (state.done && !state.working) {
      bridge.resize(220, 36);
    } else {
      bridge.resize(320, 36);
    }
  }, [expanded, state.working, state.alert, state.done, state.tasks.length, notch]);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [expanded]);

  const bridge = getIslandBridge();
  const isLingshuContext =
    Boolean(state.alert) || state.chatId === 'butler' || state.primaryBotName === '灵枢';
  const resolvedBot = state.primaryBot ?? (isLingshuContext ? butlerBot : null);
  const initial = (state.primaryBotName || state.primaryBot?.name || 'R').slice(0, 1).toUpperCase();
  const clipLabel = (s: string | undefined, max: number) => {
    const clean = (s || '').replace(/\s+/g, ' ').trim();
    return clean.length <= max ? clean : `${clean.slice(0, Math.max(1, max - 1))}…`;
  };

  const pillText = state.working
    ? clipLabel(state.summary, 34) || '团队成员执行中'
    : state.alert
      ? clipLabel(state.alertTitle || state.summary, 32) || '灵枢后台新提醒'
      : '已完成';

  const tickerText = state.working
    ? (state.tasks.length > 0
        ? state.tasks.map((t) => `${t.botName} · ${(t.doing || '执行中').replace(/\s+/g, ' ').trim()}`).join('   ◆   ')
        : (state.summary || '团队成员执行中').replace(/\s+/g, ' ').trim())
    : state.alert
      ? `${state.alertTitle || '灵枢提醒'} · ${(state.alertBody || state.summary || '').replace(/\s+/g, ' ').trim()}`
      : '当前任务已完成';
  const tickerDuration = `${Math.max(8, Math.min(28, tickerText.length * 0.28))}s`;

  const isExpanded = expanded && (state.working || state.alert);

  return (
    <div
      className={`rx-os-island-wrap${notch.hasNotch ? ' is-notch' : ''}`}
      onMouseLeave={() => {
        if (notch.hasNotch && expanded) setExpanded(false);
      }}
    >
      <div
        className={`rx-os-island${notch.hasNotch ? ' is-notch' : ''}${isExpanded ? ' is-expanded' : ''}${state.done && !state.working && !state.alert ? ' is-done' : ''}${state.working ? ' is-working' : ''}`}
        style={
          notch.hasNotch
            ? ({
                '--notch-w': `${notch.notchWidth}px`,
                '--notch-h': `${notch.notchHeight}px`,
                '--ticker-dur': tickerDuration,
              } as CSSProperties)
            : ({
                '--ticker-dur': tickerDuration,
              } as CSSProperties)
        }
        role="status"
        aria-live="polite"
      >
        <button
          type="button"
          className="rx-os-island-pill"
          onMouseEnter={() => {
            if (notch.hasNotch && (state.working || state.alert) && !expanded) {
              setExpanded(true);
            }
          }}
          onClick={() => {
            if (state.working || state.alert) setExpanded((v) => !v);
            else bridge?.focusMain({ action: 'open-details' });
          }}
        >
          <span
            className={`rx-os-island-avatar${state.working ? ' is-working' : ''}`}
          >
            {resolvedBot ? (
              <BotMark
                bot={resolvedBot}
                size={notch.hasNotch ? 20 : 22}
                badge={false}
                state={state.working ? 'work' : 'idle'}
              />
            ) : (
              initial
            )}
          </span>
          {notch.hasNotch && !isExpanded ? (
            <span className="rx-os-island-notch-gap" aria-hidden="true" />
          ) : (
            <span className="rx-os-island-label" title={state.summary}>
              {pillText}
            </span>
          )}
          <span className="rx-os-island-right">
            {state.working ? (
              <>
                {state.count > 1 && <span className="rx-os-island-count">{state.count}</span>}
                <span className="rx-os-island-dot" aria-hidden="true" />
              </>
            ) : state.alert ? (
              <span className="rx-os-island-dot" style={{ background: '#34d399' }} aria-hidden="true" />
            ) : (
              <span className="rx-os-island-wave" aria-hidden="true">
                <Icon name="hand" size={13} />
              </span>
            )}
          </span>
        </button>

        {notch.hasNotch && !isExpanded && (
          <div
            className={`rx-os-led-ticker${state.alert ? ' is-alert' : ''}${state.done && !state.working && !state.alert ? ' is-done' : ''}`}
            title={tickerText}
            onClick={() => {
              if (state.working || state.alert) setExpanded(true);
              else bridge?.focusMain({ action: 'open-details' });
            }}
          >
            <div className="rx-os-led-track">
              <span className="rx-os-led-text">{tickerText}</span>
              <span className="rx-os-led-sep" aria-hidden="true">◆</span>
              <span className="rx-os-led-text" aria-hidden="true">{tickerText}</span>
              <span className="rx-os-led-sep" aria-hidden="true">◆</span>
            </div>
          </div>
        )}

        {state.alert && expanded && !state.working && (
          <div className="rx-os-island-panel">
            <div className="rx-os-island-meta">
              <span className="rx-os-island-kicker" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <Icon name="bell" size={12} />
                <span>{state.alertTitle || '灵枢个人助理提醒'}</span>
              </span>
              <span className="rx-os-island-hint">后台常驻值守</span>
            </div>
            <div
              style={{
                fontSize: 12,
                lineHeight: 1.5,
                color: 'rgba(255,255,255,0.84)',
                maxHeight: 74,
                overflowY: 'auto',
                whiteSpace: 'pre-line',
              }}
            >
              {state.alertBody || state.summary}
            </div>
            <div className="rx-os-island-actions">
              {state.quickCapture ? (
                <>
                  <button
                    type="button"
                    className="rx-os-island-ghost-btn"
                    style={{ background: '#ffffff', color: '#111113', fontWeight: 600 }}
                    onClick={() => {
                      const qc = state.quickCapture!;
                      setExpanded(false);
                      bridge?.smartCapture?.({
                        url: qc.normalizedUrl,
                        kind: qc.kind,
                        label: qc.label,
                        action: qc.kind === 'github' ? 'bookmark_github' : 'import_translate',
                      });
                    }}
                  >
                    {state.quickCapture.kind === 'github' ? '收藏到 GitHub 刷刷' : '一键入库并翻译'}
                  </button>
                  <button
                    type="button"
                    className="rx-os-island-ghost-btn"
                    onClick={() => {
                      setExpanded(false);
                      bridge?.dismiss?.();
                    }}
                  >
                    忽略
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="rx-os-island-ghost-btn"
                  onClick={() => {
                    setExpanded(false);
                    bridge?.focusMain({
                      action: 'navigate',
                      screen: state.targetScreen || 'lab',
                      chatId: state.chatId || 'butler',
                      dismissAlert: true,
                    });
                  }}
                >
                  唤醒窗口查看
                </button>
              )}
            </div>
          </div>
        )}

        {state.working && expanded && (
          <div className="rx-os-island-panel">
            <div className="rx-os-island-meta">
              <span className="rx-os-island-kicker">正在推进</span>
              <span className="rx-os-island-hint">切回 ReadX 可直接插话转向</span>
            </div>
            <div className="rx-os-island-tasks">
              {state.tasks.map((t) => (
                <div key={t.id} className="rx-os-island-task-row">
                  {t.bot && <BotMark bot={t.bot} size={18} badge={false} />}
                  <span className="rx-os-island-task-name">{t.botName}</span>
                  <span className="rx-os-island-task-doing" title={t.doing}>
                    {clipLabel(t.doing, 46)}
                  </span>
                </div>
              ))}
            </div>
            <div className="rx-os-island-actions">
              <button
                type="button"
                className="rx-os-island-ghost-btn"
                onClick={() => {
                  setExpanded(false);
                  bridge?.focusMain({ action: 'open-details' });
                }}
              >
                切回 ReadX
              </button>
              <button
                type="button"
                className="rx-os-island-stop-btn"
                disabled={stopping}
                onClick={() => {
                  setStopping(true);
                  bridge?.stop((state.stopScope ?? {}) as Record<string, unknown>);
                  setExpanded(false);
                }}
              >
                <span className="rx-os-island-stop-sq" aria-hidden="true" />
                <span>{stopping ? '正在中断…' : '立即中断'}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
