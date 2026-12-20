import { useEffect, useState } from 'react';
import type { ResearchBot } from '@cbct/shared';
import { BotMark } from './CharacterMark';
import './desktop-island.css';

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

interface IslandBridge {
  ready: () => void;
  publish: (state: IslandSnapshotState) => void;
  resize: (width: number, height: number) => void;
  stop: (scope: Record<string, unknown>) => void;
  focusMain: (action: Record<string, unknown>) => void;
  onState: (cb: (state: IslandSnapshotState) => void) => () => void;
  onCommand: (cb: (cmd: { type: string; scope?: IslandSnapshotState['stopScope']; action?: Record<string, unknown> }) => void) => () => void;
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
  const [expanded, setExpanded] = useState(false);
  const [stopping, setStopping] = useState(false);

  useEffect(() => {
    document.documentElement.classList.add('readx-island-window');
    const bridge = getIslandBridge();
    if (!bridge) return;
    const unsub = bridge.onState((next) => {
      if (next) {
        setState(next);
        if (!next.working) {
          setExpanded(false);
          setStopping(false);
        }
      }
    });
    bridge.ready();
    return () => {
      unsub();
      document.documentElement.classList.remove('readx-island-window');
    };
  }, []);

  useEffect(() => {
    const bridge = getIslandBridge();
    if (!bridge) return;
    if (expanded && state.working) {
      const h = Math.min(276, 136 + Math.max(1, state.tasks.length) * 36);
      bridge.resize(468, h);
    } else if (state.done && !state.working) {
      bridge.resize(240, 48);
    } else {
      bridge.resize(340, 48);
    }
  }, [expanded, state.working, state.done, state.tasks.length]);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [expanded]);

  const bridge = getIslandBridge();
  const initial = (state.primaryBotName || state.primaryBot?.name || 'R').slice(0, 1).toUpperCase();

  return (
    <div className="rx-os-island-wrap">
      <div
        className={`rx-os-island${expanded && state.working ? ' is-expanded' : ''}${state.done && !state.working ? ' is-done' : ''}`}
        role="status"
        aria-live="polite"
      >
        <button
          type="button"
          className="rx-os-island-pill"
          onClick={() => {
            if (state.working) setExpanded((v) => !v);
            else bridge?.focusMain({ action: 'open-details' });
          }}
        >
          <span className="rx-os-island-avatar">
            {state.primaryBot ? <BotMark bot={state.primaryBot} size={22} badge={false} /> : initial}
          </span>
          <span className="rx-os-island-label">
            {state.working ? state.summary || '团队成员执行中' : '已完成'}
          </span>
          <span className="rx-os-island-right">
            {state.working ? (
              <>
                {state.count > 1 && <span className="rx-os-island-count">{state.count}</span>}
                <span className="rx-os-island-dot" aria-hidden="true" />
              </>
            ) : (
              <span className="rx-os-island-wave" aria-hidden="true">👋</span>
            )}
          </span>
        </button>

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
                  <span className="rx-os-island-task-doing">{t.doing}</span>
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
