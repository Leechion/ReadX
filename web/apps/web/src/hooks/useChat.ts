import { useCallback, useEffect, useRef, useState } from 'react';
import { api, streamChat, type AgentTaskStep, type AgentToolTrace, type ChatChunk, type HarnessApprovalRequest, type HarnessUndoResult, type LatexAIEditProposal } from '../api/client';
import { STORAGE_KEYS } from '../lib/storage';

type ChatTransport = (
  request: { key: string; sessionId?: string; mode?: string; question: string; regenerate?: boolean; scope?: string; history?: Array<{ role: string; text: string }>; images?: string[]; agentMode?: string },
  onChunk: (chunk: ChatChunk) => void,
  signal?: AbortSignal,
) => Promise<void>;

export interface ChatEditRequest {
  proposal: LatexAIEditProposal;
  proposals?: LatexAIEditProposal[];
  status: 'pending' | 'applying' | 'applied' | 'rejected';
  notice?: string;
  autoApplied?: boolean;
  snapshotId?: string;
}

export interface HarnessPendingApproval extends HarnessApprovalRequest {
  status: 'pending' | 'approved' | 'rejected';
  grantedScope?: 'once' | 'session';
  resolving?: boolean;
  error?: string;
}

export type ChatTimelineSegment =
  | { id: string; kind: 'thinking'; text: string; active?: boolean }
  | { id: string; kind: 'tools'; traces: AgentToolTrace[] }
  | { id: string; kind: 'text'; text: string; intermediate?: boolean };

export interface ChatTurn {
  id: string;
  role: 'user' | 'ai';
  text: string;
  createdAt?: string;
  durationMs?: number;
  error?: string;
  completed?: boolean;
  scope?: { included: number; total: number; unit?: string };
  provider?: string;
  model?: string;
  reasoningEffort?: string;
  edit?: ChatEditRequest;
  pendingApproval?: HarnessPendingApproval | null;
  workspaceRoot?: string;
  undoAvailable?: number;
  mutated?: boolean;
  agentMode?: string;
  agentRole?: string;
  thinking?: string;
  taskPlan?: AgentTaskStep[];
  toolCalls?: AgentToolTrace[];
  timeline?: ChatTimelineSegment[];
}
interface Conversation {
  id: string;
  title: string;
  updatedAt: string;
  turns: ChatTurn[];
  harnessSessionId?: string;
  alwaysAllow?: Record<string, boolean>;
}
const fresh = (): Conversation => ({
  id: crypto.randomUUID(),
  title: '新对话',
  updatedAt: new Date().toISOString(),
  turns: [],
  harnessSessionId: `hs-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
});
const storageKey = (key: string) => STORAGE_KEYS.chatSessions(key);
function load(key: string | null): { conversations: Conversation[]; active: string } {
  try {
    const parsed = key ? JSON.parse(localStorage.getItem(storageKey(key)) ?? 'null') : null;
    if (parsed && Array.isArray(parsed.conversations)) {
      const conversations = parsed.conversations.filter((c: Conversation) => c && typeof c.id === 'string' && typeof c.title === 'string' && Array.isArray(c.turns) && c.turns.every((t) => t && typeof t.id === 'string' && ['user', 'ai'].includes(t.role) && typeof t.text === 'string')) as Conversation[];
      if (conversations.length) return { conversations, active: conversations.some((c) => c.id === parsed.active) ? parsed.active : conversations[0]!.id };
    }
  } catch { /* A damaged local record must not prevent reading a paper. */ }
  const conversation = fresh();
  return { conversations: [conversation], active: conversation.id };
}

export function useChat(key: string | null, transport: ChatTransport = streamChat, trackDocumentStatus = true) {
  const [data, setData] = useState(() => load(key));
  const [dataKey, setDataKey] = useState(key);
  const dataRef = useRef(data);
  const [busy, setBusy] = useState(false);
  const [storageError, setStorageError] = useState('');
  const [deleted, setDeleted] = useState<Conversation | null>(null);
  const controller = useRef<AbortController | null>(null);
  const epoch = useRef(0);
  const documentRef = useRef(key);
  const commit = useCallback((next: typeof data) => { dataRef.current = next; setData(next); }, []);
  const flush = useCallback(() => {
    const currentKey = documentRef.current;
    if (!currentKey) return;
    const snapshot = { ...dataRef.current, conversations: dataRef.current.conversations.map(c => ({ ...c,
      turns: c.turns.map(turn => turn.role === 'ai' && !turn.completed && !turn.error
        ? { ...turn, completed: false, error: '已停止；这条回答不进入后续上下文。', pendingApproval: null }
        : { ...turn, pendingApproval: null }),
    })) };
    try { localStorage.setItem(storageKey(currentKey), JSON.stringify(snapshot)); }
    catch { console.warn('本机聊天历史保存失败，请检查存储空间。'); }
  }, []);
  useEffect(() => {
    documentRef.current = key;
    ++epoch.current;
    controller.current?.abort(); controller.current = null;
    commit(load(key)); setDataKey(key); setBusy(false); setStorageError(''); setDeleted(null);
    return () => { flush(); ++epoch.current; controller.current?.abort(); controller.current = null; };
  }, [key, commit, flush]);
  const hasConversationHistory = data.conversations.some((conversation) =>
    conversation.turns.some((turn) => turn.role === 'user' && !!turn.text.trim()),
  );
  useEffect(() => {
    if (!trackDocumentStatus || !key || dataKey !== key) return;
    void api.setStatus(key, hasConversationHistory ? 'reading' : 'queue').catch(() => {});
  }, [key, dataKey, hasConversationHistory, trackDocumentStatus]);
  useEffect(() => {
    if (!key || dataKey !== key || documentRef.current !== key || busy) return;
    try { localStorage.setItem(storageKey(key), JSON.stringify(data)); setStorageError(''); }
    catch { setStorageError('本机历史保存失败；请及时复制需要保留的回答。'); }
  }, [data, dataKey, busy, key]);

  const send = useCallback(async (
    question: string,
    mode = '',
    regenerate = false,
    images: string[] = [],
    agentMode?: string,
    truncateBeforeTurnId?: string,
  ) => {
    if (!key || controller.current || !question.trim()) return;
    const snapshot = dataRef.current;
    const conversation = snapshot.conversations.find((c) => c.id === snapshot.active)!;
    let previous = conversation.turns;
    if (truncateBeforeTurnId) {
      const cut = previous.findIndex((t) => t.id === truncateBeforeTurnId);
      if (cut >= 0) previous = previous.slice(0, cut);
    } else if (regenerate) {
      const lastUser = previous.map((t) => t.role).lastIndexOf('user');
      if (lastUser < 0) return;
      question = previous[lastUser]!.text;
      previous = previous.slice(0, lastUser);
    }
    const history = previous.flatMap((turn, i) => turn.role === 'user' && previous[i + 1]?.role === 'ai' && previous[i + 1]?.completed && !previous[i + 1]?.error
      ? [{ role: 'user', text: turn.text }, { role: 'ai', text: previous[i + 1]!.text }] : []);
    const requestEpoch = epoch.current;
    const requestID = crypto.randomUUID();
    const startedAtMs = Date.now();
    const nowIso = new Date().toISOString();
    const abort = new AbortController();
    controller.current = abort; setBusy(true);
    const update = (turns: ChatTurn[]) => {
      if (epoch.current !== requestEpoch) return;
      const current = dataRef.current;
      commit({ ...current, conversations: current.conversations.map((c) => c.id === conversation.id ? { ...c, turns, title: c.turns.length > 0 ? c.title : question.replace(/\s+/g, ' ').slice(0, 48), updatedAt: new Date().toISOString() } : c) });
    };
    let turns: ChatTurn[] = [
      ...previous,
      { id: crypto.randomUUID(), role: 'user', text: question, createdAt: nowIso },
      { id: requestID, role: 'ai', text: '', createdAt: nowIso, timeline: [] },
    ];
    const patch = (changes: Partial<ChatTurn>) => { turns = turns.map((t) => t.id === requestID ? { ...t, ...changes } : t); update(turns); };
    update(turns);
    let streaming = '';
    let thinkingFull = '';
    let finished = false;
    let hasEdit = false;
    let hasError = false;
    let toolCalls: AgentToolTrace[] = [];
    let timeline: ChatTimelineSegment[] = [];
    let segCounter = 0;
    const nextSegId = (prefix: string) => `${prefix}-${++segCounter}`;

    const closeActiveThinking = () => {
      timeline = timeline.map((seg) =>
        seg.kind === 'thinking' && seg.active ? { ...seg, active: false } : seg,
      );
    };
    const appendThinkingDelta = (deltaText: string, replace = false) => {
      if (!deltaText) return;
      const last = timeline[timeline.length - 1];
      if (last && last.kind === 'thinking' && last.active) {
        const nextText = replace ? deltaText : last.text + deltaText;
        timeline = [...timeline.slice(0, -1), { ...last, text: nextText }];
      } else {
        closeActiveThinking();
        timeline = [...timeline, { id: nextSegId('think'), kind: 'thinking', text: deltaText, active: true }];
      }
      thinkingFull = timeline
        .filter((s): s is Extract<ChatTimelineSegment, { kind: 'thinking' }> => s.kind === 'thinking')
        .map((s) => s.text)
        .join('\n\n');
    };
    const appendTextDelta = (deltaText: string) => {
      if (!deltaText) return;
      closeActiveThinking();
      const last = timeline[timeline.length - 1];
      if (last && last.kind === 'text' && !last.intermediate) {
        timeline = [...timeline.slice(0, -1), { ...last, text: last.text + deltaText }];
      } else {
        timeline = [...timeline, { id: nextSegId('text'), kind: 'text', text: deltaText, intermediate: false }];
      }
    };
    const markStepBoundary = () => {
      closeActiveThinking();
      const last = timeline[timeline.length - 1];
      if (last && last.kind === 'text' && !last.intermediate) {
        timeline = [...timeline.slice(0, -1), { ...last, intermediate: true }];
      }
    };
    const upsertTimelineTool = (incoming: AgentToolTrace) => {
      closeActiveThinking();
      // 若此前有正在流的文本段，先将其定格为中间汇报，防止后续步骤覆盖
      const lastBefore = timeline[timeline.length - 1];
      if (lastBefore && lastBefore.kind === 'text' && !lastBefore.intermediate) {
        timeline = [...timeline.slice(0, -1), { ...lastBefore, intermediate: true }];
      }
      // 先找已有工具段中是否已含该 id
      for (let i = timeline.length - 1; i >= 0; i--) {
        const seg = timeline[i];
        if (seg && seg.kind === 'tools') {
          const hitIdx = seg.traces.findIndex((t) => t.id === incoming.id);
          if (hitIdx >= 0) {
            const nextTraces = seg.traces.map((t, idx) => (idx === hitIdx ? incoming : t));
            timeline = timeline.map((s, idx) => (idx === i ? { ...seg, traces: nextTraces } : s));
            return;
          }
        }
      }
      const last = timeline[timeline.length - 1];
      if (last && last.kind === 'tools') {
        timeline = [...timeline.slice(0, -1), { ...last, traces: [...last.traces, incoming] }];
      } else {
        timeline = [...timeline, { id: nextSegId('tools'), kind: 'tools', traces: [incoming] }];
      }
    };
    const combineTimelineText = () =>
      timeline
        .filter((s): s is Extract<ChatTimelineSegment, { kind: 'text' }> => s.kind === 'text' && Boolean(s.text.trim()))
        .map((s) => s.text)
        .join('\n\n');

    const sessionId = conversation.harnessSessionId || `hs-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    if (!conversation.harnessSessionId) {
      const current = dataRef.current;
      commit({
        ...current,
        conversations: current.conversations.map((c) => (c.id === conversation.id ? { ...c, harnessSessionId: sessionId } : c)),
      });
    }
    const patchConversationMeta = (changes: Partial<Pick<Conversation, 'harnessSessionId' | 'alwaysAllow'>>) => {
      if (epoch.current !== requestEpoch) return;
      const current = dataRef.current;
      commit({
        ...current,
        conversations: current.conversations.map((c) => (c.id === conversation.id ? { ...c, ...changes } : c)),
      });
    };
    try {
      await transport({ key, sessionId, question, regenerate: regenerate || undefined, mode, history, images: images.length ? images : undefined, agentMode }, (chunk) => {
        if (epoch.current !== requestEpoch) return;
        const incomingSess = chunk.meta?.sessionId || chunk.sessionId;
        if (incomingSess || chunk.alwaysAllow) {
          patchConversationMeta({
            ...(incomingSess ? { harnessSessionId: incomingSess } : {}),
            ...(chunk.alwaysAllow ? { alwaysAllow: chunk.alwaysAllow } : {}),
          });
        }
        if (chunk.meta) patch({ scope: chunk.meta.included ? { included: chunk.meta.included, total: chunk.meta.total, unit: chunk.meta.unit } : undefined, provider: chunk.meta.provider, model: chunk.meta.model, reasoningEffort: chunk.meta.reasoningEffort, ...(chunk.meta.workspaceRoot ? { workspaceRoot: chunk.meta.workspaceRoot } : {}) });
        if (chunk.agentMode || chunk.agentRole || chunk.workspaceRoot || chunk.undoAvailable !== undefined) {
          const nextMeta: Partial<ChatTurn> = {};
          if (chunk.agentMode) nextMeta.agentMode = chunk.agentMode;
          if (chunk.agentRole) nextMeta.agentRole = chunk.agentRole;
          if (chunk.workspaceRoot) nextMeta.workspaceRoot = chunk.workspaceRoot;
          if (chunk.undoAvailable !== undefined) nextMeta.undoAvailable = chunk.undoAvailable;
          patch(nextMeta);
        }
        if (chunk.taskPlan) {
          patch({ taskPlan: chunk.taskPlan });
        }
        if (chunk.reasoning) {
          appendThinkingDelta(chunk.reasoning, false);
          patch({ thinking: thinkingFull, timeline: [...timeline] });
        }
        if (chunk.thinking) {
          appendThinkingDelta(chunk.thinking, true);
          patch({ thinking: thinkingFull, timeline: [...timeline] });
        }
        if (chunk.stepBoundary) {
          markStepBoundary();
          patch({ timeline: [...timeline] });
        }
        if (chunk.toolCall) {
          const incoming = chunk.toolCall;
          const idx = toolCalls.findIndex((item) => item.id === incoming.id);
          if (idx >= 0) {
            toolCalls = toolCalls.map((item, i) => (i === idx ? incoming : item));
          } else {
            toolCalls = [...toolCalls, incoming];
          }
          upsertTimelineTool(incoming);
          patch({ toolCalls, timeline: [...timeline] });
        } else if (chunk.tool_call) {
          const tc = chunk.tool_call;
          const incoming: AgentToolTrace = {
            id: tc.id,
            toolName: tc.toolName,
            label: tc.step ? `Step ${tc.step} · ${tc.toolName}` : tc.toolName,
            status: 'running',
            inputPreview: tc.inputPreview,
          };
          const idx = toolCalls.findIndex((item) => item.id === incoming.id);
          toolCalls = idx >= 0 ? toolCalls.map((item, i) => (i === idx ? incoming : item)) : [...toolCalls, incoming];
          upsertTimelineTool(incoming);
          patch({ toolCalls, timeline: [...timeline] });
        } else if (chunk.tool_output) {
          const to = chunk.tool_output;
          const existing = toolCalls.find((item) => item.id === to.id);
          const incoming: AgentToolTrace = {
            id: to.id,
            toolName: to.toolName,
            label: existing?.label || to.toolName,
            status: 'running',
            inputPreview: existing?.inputPreview,
            outputPreview: to.output,
          };
          const idx = toolCalls.findIndex((item) => item.id === incoming.id);
          toolCalls = idx >= 0 ? toolCalls.map((item, i) => (i === idx ? incoming : item)) : [...toolCalls, incoming];
          upsertTimelineTool(incoming);
          patch({ toolCalls, timeline: [...timeline] });
        } else if (chunk.tool_result) {
          const tr = chunk.tool_result;
          const existing = toolCalls.find((item) => item.id === tr.id);
          const incoming: AgentToolTrace = {
            id: tr.id,
            toolName: tr.toolName,
            label: existing?.label || tr.toolName,
            status: tr.status || (tr.isError ? 'failed' : 'completed'),
            inputPreview: existing?.inputPreview,
            outputPreview: tr.outputPreview,
            locations: tr.locations,
            isError: tr.isError,
          };
          const idx = toolCalls.findIndex((item) => item.id === incoming.id);
          toolCalls = idx >= 0 ? toolCalls.map((item, i) => (i === idx ? incoming : item)) : [...toolCalls, incoming];
          upsertTimelineTool(incoming);
          patch({ toolCalls, timeline: [...timeline], pendingApproval: null });
        }
        if (chunk.approval_request) {
          patch({ pendingApproval: { ...chunk.approval_request, status: 'pending' } });
        }
        if (chunk.delta) {
          appendTextDelta(chunk.delta);
          streaming = combineTimelineText() || (streaming + chunk.delta);
          patch({ text: streaming, timeline: [...timeline] });
        }
        if (chunk.done) {
          finished = true;
          closeActiveThinking();
          const combined = combineTimelineText();
          if (chunk.text && !combined) {
            appendTextDelta(chunk.text);
          }
          streaming = combineTimelineText() || chunk.text || streaming;
          const proposals = chunk.edits && chunk.edits.length > 0 ? chunk.edits : chunk.edit ? [chunk.edit] : undefined;
          const primaryProposal = chunk.edit ?? proposals?.[0];
          const editReq: ChatEditRequest | undefined = primaryProposal
            ? {
                proposal: primaryProposal,
                proposals,
                status: chunk.autoApplied ? 'applied' : 'pending',
                autoApplied: chunk.autoApplied,
                snapshotId: chunk.snapshotId,
                notice: chunk.autoApplied
                  ? `智能体已直接写入并保存 ${proposals?.length ?? 1} 个文件（写前快照已自动保存）`
                  : undefined,
              }
            : undefined;
          if (editReq) hasEdit = true;
          patch({
            text: streaming,
            completed: !!streaming || Boolean(editReq),
            durationMs: Math.max(1, Date.now() - startedAtMs),
            timeline: [...timeline],
            edit: editReq,
            pendingApproval: null,
            ...(chunk.agentMode ? { agentMode: chunk.agentMode } : {}),
            ...(chunk.workspaceRoot ? { workspaceRoot: chunk.workspaceRoot } : {}),
            ...(chunk.undoAvailable !== undefined ? { undoAvailable: chunk.undoAvailable } : {}),
            ...(chunk.mutated !== undefined ? { mutated: chunk.mutated } : {}),
          });
        }
        if (chunk.error) {
          finished = true;
          hasError = true;
          closeActiveThinking();
          patch({
            text: chunk.partial ?? streaming,
            error: chunk.error,
            completed: false,
            durationMs: Math.max(1, Date.now() - startedAtMs),
            timeline: [...timeline],
            pendingApproval: null,
          });
        }
      }, abort.signal);
      if (!hasError && (!finished || (!streaming && !hasEdit))) patch({ error: '连接结束，未收到完整回答。可重新回答。', completed: false });
    } catch (cause) {
      closeActiveThinking();
      patch({
        error: abort.signal.aborted ? '已停止；这条回答不进入后续上下文。' : cause instanceof Error ? cause.message : String(cause),
        completed: false,
        timeline: [...timeline],
        pendingApproval: null,
      });
    } finally {
      if (epoch.current === requestEpoch) { controller.current = null; setBusy(false); }
    }
  }, [key, commit, transport]);

  const editUserTurn = useCallback((turnId: string, nextText: string, regenerate: boolean, agentMode?: string) => {
    const trimmed = nextText.trim();
    if (!trimmed || controller.current) return;
    if (!regenerate) {
      const current = dataRef.current;
      commit({
        ...current,
        conversations: current.conversations.map((c) =>
          c.id === current.active
            ? {
                ...c,
                updatedAt: new Date().toISOString(),
                turns: c.turns.map((t) => (t.id === turnId && t.role === 'user' ? { ...t, text: trimmed } : t)),
              }
            : c,
        ),
      });
      return;
    }
    void send(trimmed, '', false, [], agentMode, turnId);
  }, [commit, send]);
  const approveEdit = useCallback(async (
    turnID: string,
    apply: (proposal: LatexAIEditProposal, signal?: AbortSignal) => Promise<string>,
  ) => {
    if (controller.current) return;
    const snapshot = dataRef.current;
    const conversation = snapshot.conversations.find((item) => item.id === snapshot.active);
    const turn = conversation?.turns.find((item) => item.id === turnID);
    if (!conversation || !turn?.edit || turn.edit.status !== 'pending') return;
    const requestEpoch = epoch.current;
    const abort = new AbortController();
    controller.current = abort;
    setBusy(true);
    const updateEdit = (edit: ChatEditRequest, receipt = '') => {
      if (epoch.current !== requestEpoch) return;
      const current = dataRef.current;
      commit({ ...current, conversations: current.conversations.map((item) => item.id === conversation.id
        ? { ...item, updatedAt: new Date().toISOString(), turns: item.turns.map((candidate) => candidate.id === turnID
          ? { ...candidate, edit, text: receipt ? `${turn.text}\n\n${receipt}` : candidate.text }
          : candidate) }
        : item) });
    };
    updateEdit({ ...turn.edit, status: 'applying', notice: '' });
    try {
      const targets = turn.edit.proposals && turn.edit.proposals.length > 0 ? turn.edit.proposals : [turn.edit.proposal];
      const notices: string[] = [];
      let allSaved = true;
      for (const proposal of targets) {
        const notice = await apply(proposal, abort.signal);
        notices.push(notice);
        if (!notice.startsWith('已应用并保存')) {
          allSaved = false;
          break;
        }
      }
      const combinedNotice = notices.join('；');
      updateEdit({ ...turn.edit, status: allSaved ? 'applied' : 'pending', notice: combinedNotice }, allSaved ? combinedNotice : '');
    } catch (cause) {
      updateEdit({ ...turn.edit, status: 'pending', notice: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      if (epoch.current === requestEpoch) { controller.current = null; setBusy(false); }
    }
  }, [commit]);
  const rejectEdit = useCallback((turnID: string) => {
    if (controller.current) return;
    const current = dataRef.current;
    commit({ ...current, conversations: current.conversations.map((conversation) => conversation.id === current.active
      ? { ...conversation, turns: conversation.turns.map((turn) => turn.id === turnID && turn.edit?.status === 'pending'
        ? { ...turn, text: `${turn.text}\n\n用户已取消本次修改，文件未保存。`, edit: { ...turn.edit, status: 'rejected' as const, notice: '' } }
        : turn) }
      : conversation) });
  }, [commit]);
  const resolveApproval = useCallback(async (turnID: string, approved: boolean, scope: 'once' | 'session' = 'once', reason = '') => {
    const snapshot = dataRef.current;
    const conversation = snapshot.conversations.find((item) => item.id === snapshot.active);
    const turn = conversation?.turns.find((item) => item.id === turnID);
    const pending = turn?.pendingApproval;
    if (!conversation || !pending || pending.status !== 'pending' || pending.resolving) return;
    const patchApproval = (next: Partial<HarnessPendingApproval> | null, alwaysAllow?: Record<string, boolean>) => {
      const current = dataRef.current;
      commit({
        ...current,
        conversations: current.conversations.map((item) =>
          item.id === conversation.id
            ? {
                ...item,
                ...(alwaysAllow ? { alwaysAllow } : {}),
                turns: item.turns.map((candidate) =>
                  candidate.id === turnID
                    ? {
                        ...candidate,
                        pendingApproval: next === null
                          ? null
                          : candidate.pendingApproval
                            ? { ...candidate.pendingApproval, ...next }
                            : null,
                      }
                    : candidate,
                ),
              }
            : item,
        ),
      });
    };
    patchApproval({ resolving: true, error: undefined });
    try {
      const res = await api.harnessApprove({ approvalId: pending.id, approved, scope, reason: reason || undefined });
      patchApproval(null, res.alwaysAllow);
    } catch (cause) {
      patchApproval({ resolving: false, error: cause instanceof Error ? cause.message : String(cause) });
    }
  }, [commit]);

  const undoHarness = useCallback(async (target: { projectId?: string; workspaceDir?: string }): Promise<HarnessUndoResult> => {
    const result = await api.harnessUndo(target);
    const current = dataRef.current;
    commit({
      ...current,
      conversations: current.conversations.map((item) =>
        item.id === current.active
          ? {
              ...item,
              turns: item.turns.map((turn, idx) =>
                idx === item.turns.length - 1 && turn.role === 'ai'
                  ? { ...turn, undoAvailable: result.remaining }
                  : turn,
              ),
            }
          : item,
      ),
    });
    return result;
  }, [commit]);

  const stop = useCallback(() => { flush(); controller.current?.abort(); }, [flush]);
  const newConversation = () => {
    if (controller.current) return;
    const current = dataRef.current;
    const existing = current.conversations.find((c) => !c.turns.length);
    const next = existing ?? fresh();
    commit({ active: next.id, conversations: existing ? current.conversations : [next, ...current.conversations] });
  };
  const selectConversation = (id: string) => {
    if (!controller.current && dataRef.current.conversations.some((c) => c.id === id)) commit({ ...dataRef.current, active: id });
  };
  const deleteConversation = (id: string) => {
    if (controller.current) return;
    if (deleted?.harnessSessionId && deleted.harnessSessionId !== id) {
      void api.deleteHarnessSession(deleted.harnessSessionId).catch(() => {});
    }
    const target = dataRef.current.conversations.find((c) => c.id === id) ?? null;
    setDeleted(target);
    let conversations = dataRef.current.conversations.filter((c) => c.id !== id);
    if (!conversations.length) conversations = [fresh()];
    commit({ conversations, active: dataRef.current.active === id ? conversations[0]!.id : dataRef.current.active });
  };
  const undoDelete = () => {
    if (!deleted || controller.current) return;
    const current = dataRef.current;
    commit({ conversations: [deleted, ...current.conversations.filter((c) => c.id !== deleted.id)], active: deleted.id }); setDeleted(null);
  };
  const activeConversation = data.conversations.find((c) => c.id === data.active) ?? data.conversations[0]!;
  return {
    turns: activeConversation?.turns ?? [],
    conversations: data.conversations,
    active: data.active,
    activeAlwaysAllow: activeConversation?.alwaysAllow ?? {},
    activeHarnessSessionId: activeConversation?.harnessSessionId ?? '',
    busy,
    send,
    editUserTurn,
    stop,
    approveEdit,
    rejectEdit,
    resolveApproval,
    undoHarness,
    newConversation,
    selectConversation,
    deleteConversation,
    undoDelete,
    canUndo: !!deleted,
    storageError,
  };
}
