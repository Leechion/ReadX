import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { request } from '../api/client';
import { readJSON, STORAGE_KEYS, writeJSON } from '../lib/storage';
import {
  addReadingTasks,
  finishFocusSession,
  isFocusRunning,
  normalizeWorkbench,
  type FocusSession,
  type ReadingCandidate,
  type WorkbenchData,
} from '../lib/researchWorkbench';

export type ResearchWorkbenchController = {
  data: WorkbenchData;
  setData: Dispatch<SetStateAction<WorkbenchData>>;
};

function mergeById<T extends { id: string }>(primary: T[], secondary: T[]): T[] {
  const out: T[] = [];
  const seen = new Set<string>();
  for (const item of primary) {
    if (item?.id) seen.add(item.id);
    out.push(item);
  }
  for (const item of secondary) {
    if (item?.id && !seen.has(item.id)) {
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

function mergeServerAndLocal(serverRaw: Partial<WorkbenchData>, local: WorkbenchData): WorkbenchData {
  const srv = normalizeWorkbench(serverRaw);
  return normalizeWorkbench({
    ...local,
    ...srv,
    enrollment: local.enrollment || srv.enrollment,
    programYears: local.programYears || srv.programYears,
    publicationTarget: local.publicationTarget || srv.publicationTarget,
    publicationBaseline: Math.max(local.publicationBaseline, srv.publicationBaseline),
    focusSession: local.focusSession ?? srv.focusSession,
    activeTab: local.activeTab ?? srv.activeTab,
    // 服务端置于前部以保留后台「灵枢」或邮箱一键转入的最新待办与截止日
    todos: mergeById(srv.todos, local.todos),
    logs: mergeById(local.logs, srv.logs),
    papers: mergeById(srv.papers, local.papers),
    requirementItems: mergeById(local.requirementItems, srv.requirementItems),
    customDeadlines: mergeById(srv.customDeadlines, local.customDeadlines),
  });
}

/** The application owns the session so completion & backend sync run across all screens. */
export function useResearchWorkbench(): ResearchWorkbenchController {
  const [data, setData] = useState(() =>
    finishFocusSession(normalizeWorkbench(readJSON(STORAGE_KEYS.researchWorkbench, {})), Date.now()),
  );
  const hydratedRef = useRef(false);
  const suppressNextPushRef = useRef(false);

  // 1. 本地缓存即时落盘
  useEffect(() => {
    writeJSON(STORAGE_KEYS.researchWorkbench, data);
  }, [data]);

  // 2. 启动时与服务端 `/v1/workbench/state` 双向对齐（吸收后台驻留期间「灵枢」或邮件转入的新待办）
  useEffect(() => {
    let cancelled = false;
    request<{ ok: boolean; initialized: boolean; state: Partial<WorkbenchData> }>('/v1/workbench/state')
      .then((res) => {
        if (cancelled) return;
        if (res.initialized && res.state) {
          suppressNextPushRef.current = true;
          setData((local) => {
            const merged = mergeServerAndLocal(res.state, local);
            void request('/v1/workbench/state', {
              method: 'PUT',
              body: { state: merged, merge: true, source: 'web-hydrate' },
            }).catch(() => {});
            return merged;
          });
        } else {
          // 首次将浏览器已有工作台数据同步上云端 SQLite
          setData((local) => {
            void request('/v1/workbench/state', {
              method: 'PUT',
              body: { state: local, merge: false, source: 'web-init' },
            }).catch(() => {});
            return local;
          });
        }
        hydratedRef.current = true;
      })
      .catch(() => {
        hydratedRef.current = true;
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 3. 本地修改防抖回写服务端 SQLite，供个人助理「灵枢」与后台到期提醒随时读取最新状态
  useEffect(() => {
    if (!hydratedRef.current) return;
    if (suppressNextPushRef.current) {
      suppressNextPushRef.current = false;
      return;
    }
    const timer = window.setTimeout(() => {
      void request('/v1/workbench/state', {
        method: 'PUT',
        body: { state: data, merge: false, source: 'web' },
      }).catch(() => {});
    }, 360);
    return () => window.clearTimeout(timer);
  }, [data]);

  // 4. 监听来自邮件一键转待办或「灵枢」SSE `workbench.updated` 的实时推送
  useEffect(() => {
    const onRemoteSync = (event: Event) => {
      const detail = (event as CustomEvent<{ state?: Partial<WorkbenchData>; source?: string }>).detail;
      if (!detail?.state) return;
      if (detail.source === 'web' || detail.source === 'web-init' || detail.source === 'web-hydrate') {
        return;
      }
      suppressNextPushRef.current = true;
      setData((current) => {
        const hasRemoteFocusKey = Object.prototype.hasOwnProperty.call(detail.state, 'focusSession');
        const nextFocus =
          detail.source === 'butler' && hasRemoteFocusKey
            ? (detail.state?.focusSession ?? null)
            : (current.focusSession ?? detail.state?.focusSession ?? null);
        return normalizeWorkbench({
          ...detail.state,
          activeTab: current.activeTab,
          focusSession: nextFocus,
        });
      });
    };
    window.addEventListener('readx:workbench-updated', onRemoteSync);
    return () => window.removeEventListener('readx:workbench-updated', onRemoteSync);
  }, []);

  useEffect(() => {
    const receive = (event: Event) => {
      const papers = (event as CustomEvent<ReadingCandidate[]>).detail;
      if (Array.isArray(papers)) setData((current) => addReadingTasks(current, papers));
    };
    window.addEventListener('readx:reading-candidates', receive);
    return () => window.removeEventListener('readx:reading-candidates', receive);
  }, []);

  const end = data.focusSession?.endsAt;
  useEffect(() => {
    if (end == null) return;
    const complete = () => setData((current) => finishFocusSession(current, Date.now()));
    const timeout = window.setTimeout(complete, Math.max(0, end - Date.now()));
    window.addEventListener('focus', complete);
    document.addEventListener('visibilitychange', complete);
    return () => {
      window.clearTimeout(timeout);
      window.removeEventListener('focus', complete);
      document.removeEventListener('visibilitychange', complete);
    };
  }, [end]);

  return { data, setData };
}

/** Only timer views repaint each second; document readers keep their own render cadence. */
export function useFocusClock(session: FocusSession | null): number {
  const [now, setNow] = useState(Date.now);
  const running = isFocusRunning(session);
  useEffect(() => {
    const sync = () => setNow(Date.now());
    sync();
    const timer = window.setInterval(sync, running ? 1000 : 60000);
    window.addEventListener('focus', sync);
    document.addEventListener('visibilitychange', sync);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', sync);
      document.removeEventListener('visibilitychange', sync);
    };
  }, [running, session?.id, session?.endsAt, session?.startedAt]);
  return now;
}
