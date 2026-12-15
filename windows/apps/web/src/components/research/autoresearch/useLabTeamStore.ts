import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BotEnvelope,
  BotRole,
  LabBotStatus,
  LabCoordinationSnapshot,
  LabEvent,
  LabProjectDetail,
  LabStreamChunk,
  LabToolCallTrace,
} from '@cbct/shared';
import { api, isTransportFailure } from '../../../api/client';

export interface ActiveStreamState {
  streamId: string;
  scope: string;
  role: BotRole;
  workId?: string;
  delta: string;
  toolCalls: LabToolCallTrace[];
}

export function channelToScope(channel: 'all' | BotRole): string {
  return channel === 'all' ? 'room' : `dm:${channel}`;
}

export function scopeToChannel(scope?: string): 'all' | BotRole {
  if (!scope || scope === 'room' || scope.startsWith('thread:')) return 'all';
  if (scope.startsWith('dm:')) {
    const role = scope.slice(3) as BotRole;
    if (role) return role;
  }
  return 'all';
}

const LIVE_COALESCE_MS = 150;
const RECONNECT_DELAYS_MS = [600, 1200, 2500, 5000];

/**
 * 复刻 DS-Bot team-core/store.js + team-core/feed.js：
 * - 单一项目实时协调快照 + 消息流 + 流式工具轨迹缓冲
 * - 游标断线续传（bootId + seq）与指数退避自动重连
 * - 150ms 合并刷新（防止高并发事件拉爆详情请求）
 * - 按频道独立维护未读角标
 */
export function useLabTeamStore({
  activeProjectId,
  activeChannel,
  onDetailLoaded,
  onTransportError,
}: {
  activeProjectId: string | null;
  activeChannel: 'all' | BotRole;
  onDetailLoaded?: (detail: LabProjectDetail) => void;
  onTransportError?: (message: string) => void;
}) {
  const [detail, setDetail] = useState<LabProjectDetail | null>(null);
  const [activeStreams, setActiveStreams] = useState<Record<string, ActiveStreamState>>({});
  const [unreadByChannel, setUnreadByChannel] = useState<Record<string, number>>({});
  const [connectionState, setConnectionState] = useState<'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error'>('idle');
  const [codeVersion, setCodeVersion] = useState(0);

  const cursorRef = useRef<{ after?: number; boot?: string }>({});
  const coalesceTimerRef = useRef<number | null>(null);
  const activeChannelRef = useRef(activeChannel);
  activeChannelRef.current = activeChannel;

  const onDetailLoadedRef = useRef(onDetailLoaded);
  onDetailLoadedRef.current = onDetailLoaded;
  const onTransportErrorRef = useRef(onTransportError);
  onTransportErrorRef.current = onTransportError;

  // 进入某频道时清零该频道未读数
  useEffect(() => {
    setUnreadByChannel((prev) => {
      if (!prev[activeChannel]) return prev;
      const next = { ...prev };
      delete next[activeChannel];
      return next;
    });
  }, [activeChannel]);

  const refreshDetail = useCallback(async (projectId: string, signal?: AbortSignal) => {
    const res = await api.labProjectDetail(projectId, signal);
    setDetail(res);
    onDetailLoadedRef.current?.(res);
    return res;
  }, []);

  const scheduleCoalescedRefresh = useCallback((projectId: string) => {
    if (coalesceTimerRef.current !== null) return;
    coalesceTimerRef.current = window.setTimeout(() => {
      coalesceTimerRef.current = null;
      void refreshDetail(projectId).catch(() => {});
    }, LIVE_COALESCE_MS);
  }, [refreshDetail]);

  useEffect(() => {
    if (!activeProjectId) {
      setDetail(null);
      setActiveStreams({});
      setUnreadByChannel({});
      setConnectionState('idle');
      return;
    }

    cursorRef.current = {};
    setActiveStreams({});
    setUnreadByChannel({});
    setConnectionState('connecting');

    const rootAc = new AbortController();
    let attempt = 0;

    void refreshDetail(activeProjectId, rootAc.signal).catch((err: unknown) => {
      if (!rootAc.signal.aborted) {
        const msg = isTransportFailure(err)
          ? '本地服务未响应：课题详情加载失败，请确认 ReadX 服务已启动。'
          : err instanceof Error
            ? err.message
            : String(err);
        onTransportErrorRef.current?.(msg);
      }
    });

    const handleEvent = (ev: LabEvent) => {
      if (typeof ev.seq === 'number' && ev.seq >= 0) {
        cursorRef.current = { after: ev.seq, boot: ev.bootId || cursorRef.current.boot };
      } else if (ev.bootId) {
        cursorRef.current.boot = ev.bootId;
      }

      if (ev.type === 'hello' || ev.type === 'ready') {
        attempt = 0;
        setConnectionState('connected');
        onTransportErrorRef.current?.('');
        return;
      }

      if (ev.type === 'resync_required') {
        scheduleCoalescedRefresh(activeProjectId);
        return;
      }

      if (ev.type === 'work_update' && ev.payload) {
        const snap = ev.payload as LabCoordinationSnapshot;
        setDetail((prev) => (prev && prev.project.id === activeProjectId ? { ...prev, coordination: snap } : prev));
        return;
      }

      if (ev.type === 'bot_status' && ev.payload) {
        const st = ev.payload as LabBotStatus;
        setDetail((prev) => {
          if (!prev || prev.project.id !== activeProjectId) return prev;
          const exists = prev.botStatuses.some((b) => b.role === st.role);
          const nextStatuses = exists
            ? prev.botStatuses.map((b) => (b.role === st.role ? st : b))
            : [...prev.botStatuses, st];
          return { ...prev, botStatuses: nextStatuses };
        });
        return;
      }

      if ((ev.type === 'stream' || ev.type === 'tool_call') && ev.payload) {
        const chunk = ev.payload as LabStreamChunk;
        const scope = chunk.scope || 'room';
        const key = `${scope}:${chunk.role}`;
        if (chunk.toolCall && (chunk.toolCall.tool === 'patch_file' || chunk.toolCall.tool === 'write_file') && chunk.toolCall.status === 'done') {
          setCodeVersion((v) => v + 1);
        }
        setActiveStreams((prev) => {
          if (chunk.phase === 'end') {
            if (!prev[key]) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          }
          const existing = prev[key] ?? {
            streamId: chunk.streamId,
            scope,
            role: chunk.role,
            workId: chunk.workId,
            delta: '',
            toolCalls: [],
          };
          const nextTools = chunk.toolCall
            ? existing.toolCalls.some((t) => t.id === chunk.toolCall!.id)
              ? existing.toolCalls.map((t) => (t.id === chunk.toolCall!.id ? chunk.toolCall! : t))
              : [...existing.toolCalls, chunk.toolCall]
            : existing.toolCalls;
          return {
            ...prev,
            [key]: {
              ...existing,
              streamId: chunk.streamId || existing.streamId,
              delta: chunk.delta ? existing.delta + chunk.delta : existing.delta,
              toolCalls: nextTools,
            },
          };
        });
        return;
      }

      if (ev.type === 'message' && ev.payload) {
        const env = ev.payload as BotEnvelope;
        const msgScope = env.scope || 'room';
        const targetChannel = scopeToChannel(msgScope);
        setActiveStreams((prev) => {
          const key = `${msgScope}:${env.sender}`;
          if (!prev[key]) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
        setDetail((prev) => {
          if (!prev || prev.project.id !== activeProjectId) return prev;
          if (prev.messages.some((m) => m.id === env.id)) return prev;
          return { ...prev, messages: [...prev.messages, env] };
        });
        if (env.sender !== 'human' && targetChannel !== activeChannelRef.current) {
          setUnreadByChannel((prev) => ({
            ...prev,
            [targetChannel]: (prev[targetChannel] ?? 0) + 1,
          }));
        }
        return;
      }

      if (ev.type === 'branch_update') {
        setCodeVersion((v) => v + 1);
        scheduleCoalescedRefresh(activeProjectId);
        return;
      }

      if (ev.type === 'project_status' || ev.type === 'run_recorded') {
        scheduleCoalescedRefresh(activeProjectId);
      }
    };

    const connectLoop = async () => {
      while (!rootAc.signal.aborted) {
        try {
          await api.labSubscribe(activeProjectId, handleEvent, rootAc.signal, cursorRef.current);
          if (rootAc.signal.aborted) break;
        } catch (err) {
          if (rootAc.signal.aborted) break;
          if (attempt >= RECONNECT_DELAYS_MS.length - 1) {
            setConnectionState('error');
            onTransportErrorRef.current?.(
              isTransportFailure(err)
                ? '实时事件流（SSE）连接中断，正在自动重连…'
                : err instanceof Error
                  ? err.message
                  : String(err),
            );
          }
        }
        if (rootAc.signal.aborted) break;
        setConnectionState('reconnecting');
        const delay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)] ?? 5000;
        attempt += 1;
        await new Promise((resolve) => {
          const timer = window.setTimeout(resolve, delay);
          rootAc.signal.addEventListener('abort', () => {
            window.clearTimeout(timer);
            resolve(undefined);
          }, { once: true });
        });
      }
    };

    void connectLoop();

    return () => {
      rootAc.abort();
      if (coalesceTimerRef.current !== null) {
        window.clearTimeout(coalesceTimerRef.current);
        coalesceTimerRef.current = null;
      }
    };
  }, [activeProjectId, refreshDetail, scheduleCoalescedRefresh]);

  return {
    detail,
    setDetail,
    activeStreams,
    unreadByChannel,
    connectionState,
    codeVersion,
    refreshDetail,
  };
}
