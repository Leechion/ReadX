import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  isDSResearchGroup,
  type ResearchBot,
  type DSChatKind,
  type DSGroup,
  type DSMessage,
  type DSMessageAttachment,
  type DSRosterSnapshot,
  type DocumentSummary,
} from '@cbct/shared';
import type { DrawerTargetTab } from './autoresearch-ui/PipelineStageBar';
import { BotMark } from './CharacterMark';
import { DeepViewCard, ToolActivityGroup } from './DeepViewRenderer';
import { api } from '../../../api/client';
import { MathText } from '../../FormulaContent';
import { inkCssText } from './tokens';
import { type ActiveChatRef, parseScopedBotChatId, scopedBotChatId } from './useResearchBotStore';
import {
  LabBorderBeam,
  LabMatrixPulse,
  LabThinkingBadge,
  LabThinkingOrb,
} from './leibox/LabLeiBoxKit';
import { resolveProviderModel } from '../../../modelCatalog';
import { getEffectiveProviderModels } from './modelSelection';
import { modelRefContextLength } from './modelEfforts';
import { permissionPresetForValue, permissionValueForPreset } from './permission-presets';
import { DEFAULT_MODELS, DeepAgentComposer } from './deep-agent/DeepAgentComposer';
import type {
  ComposerExtraAction,
  ComposerModel,
  ComposerSubmitPayload,
} from './deep-agent/DeepAgentComposer';

function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

function dayDividerLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const today = d.toDateString() === now.toDateString();
  const time = d.toLocaleTimeString('zh-CN', { hour: 'numeric', minute: '2-digit' });
  if (today) return `今天 ${time}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${time}`;
}

function MentionBadge({ bot }: { bot: ResearchBot }) {
  return (
    <span className="dsb-inline-mention" style={{ color: inkCssText(bot.color) }}>
      <BotMark bot={bot} size={15} badge={false} />
      <span>{bot.name}</span>
    </span>
  );
}

function ArtifactImage({ groupId, att }: { groupId?: string; att: DSMessageAttachment }) {
  const [src, setSrc] = useState<string>(() => (att.dataUrl?.startsWith('data:') ? att.dataUrl : ''));

  useEffect(() => {
    if (att.dataUrl?.startsWith('data:')) {
      setSrc(att.dataUrl);
      return;
    }
    const artifactPath = att.path || '';
    if (!groupId || !artifactPath) return;
    const ac = new AbortController();
    let objectUrl = '';
    api
      .researchbotGroupArtifactBlob(groupId, artifactPath, ac.signal)
      .then((blob) => {
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
      })
      .catch(() => {});
    return () => {
      ac.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [groupId, att.dataUrl, att.path]);

  if (!src) {
    return <span className="dsb-att-chip">🖼 {att.name}</span>;
  }
  return (
    <figure style={{ margin: '6px 0 0', display: 'inline-flex', flexDirection: 'column', gap: 4, maxWidth: 360 }}>
      <img
        src={src}
        alt={att.name}
        style={{ maxWidth: '100%', maxHeight: 260, borderRadius: 8, border: '1px solid rgba(128,128,128,0.2)', objectFit: 'contain' }}
      />
      <figcaption style={{ fontSize: 11, opacity: 0.7 }}>{att.name}</figcaption>
    </figure>
  );
}

const RichMarkdownBody = memo(function RichMarkdownBody({
  content,
  botsByName,
}: {
  content: string;
  botsByName: Record<string, ResearchBot>;
}) {
  // Split fenced code blocks first so inline formatting & mentions don't touch code
  const segments = useMemo(() => {
    const out: Array<{ type: 'text' | 'code'; lang?: string; body: string }> = [];
    const fenceRe = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = fenceRe.exec(content)) !== null) {
      if (m.index > last) out.push({ type: 'text', body: content.slice(last, m.index) });
      out.push({ type: 'code', lang: m[1] || '', body: m[2] ?? '' });
      last = m.index + m[0].length;
    }
    if (last < content.length) out.push({ type: 'text', body: content.slice(last) });
    return out;
  }, [content]);

  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);

  const renderInline = (text: string) => {
    // Support **bold**, `code`, @BotName badges, and friendly pills for internal Critic verdict tokens
    const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`|\[(?:APPROVE|REVISE|IDEA_READY|RETHINK_IDEAS|EXP_PASS|FIX_BUG|PIVOT_IDEA)\]|@[A-Za-z0-9_\-\u4e00-\u9fa5]+)/g;
    const verdictBadgeMap: Record<string, { label: string; tone: string }> = {
      '[APPROVE]': { label: '审稿通过', tone: 'green' },
      '[REVISE]': { label: '待修订', tone: 'amber' },
      '[IDEA_READY]': { label: '预审通过', tone: 'green' },
      '[RETHINK_IDEAS]': { label: '换切口重想', tone: 'red' },
      '[EXP_PASS]': { label: '实验复核通过', tone: 'green' },
      '[FIX_BUG]': { label: '需修代码 Bug', tone: 'amber' },
      '[PIVOT_IDEA]': { label: '假设证伪 · 切备选', tone: 'violet' },
    };
    const parts: React.ReactNode[] = [];
    let last = 0;
    let match: RegExpExecArray | null;
    let k = 0;
    while ((match = tokenRe.exec(text)) !== null) {
      if (match.index > last) {
        parts.push(<MathText key={k++} text={text.slice(last, match.index)} />);
      }
      const tok = match[0];
      if (tok.startsWith('**') && tok.endsWith('**')) {
        parts.push(<strong key={k++}>{tok.slice(2, -2)}</strong>);
      } else if (tok.startsWith('`') && tok.endsWith('`')) {
        parts.push(<code key={k++} className="dsb-inline-code">{tok.slice(1, -1)}</code>);
      } else if (verdictBadgeMap[tok]) {
        const meta = verdictBadgeMap[tok];
        parts.push(
          <span key={k++} className={`dsb-verdict-chip is-${meta.tone}`}>
            {meta.label}
          </span>,
        );
      } else if (tok.startsWith('@')) {
        const name = tok.slice(1).toLowerCase();
        const bot = botsByName[name];
        if (bot) {
          parts.push(<MentionBadge key={k++} bot={bot} />);
        } else {
          parts.push(<span key={k++} className="dsb-mention-plain">{tok}</span>);
        }
      }
      last = match.index + tok.length;
    }
    if (last < text.length) parts.push(<MathText key={k++} text={text.slice(last)} />);
    return parts;
  };

  return (
    <div className="bt-md">
      {segments.map((seg, idx) => {
        if (seg.type === 'code') {
          return (
            <div key={idx} className="dsb-code-block">
              <div className="dsb-code-head">
                <span>{seg.lang || 'code'}</span>
                <button
                  type="button"
                  className="dsb-copy-btn"
                  onClick={() => {
                    void navigator.clipboard?.writeText(seg.body);
                    setCopiedIdx(idx);
                    window.setTimeout(() => setCopiedIdx(null), 1500);
                  }}
                >
                  {copiedIdx === idx ? '已复制' : '复制'}
                </button>
              </div>
              <pre>
                <code>{seg.body}</code>
              </pre>
            </div>
          );
        }
        const blocks = seg.body.split(/\n{2,}/).filter((b) => b.trim() !== '');
        return blocks.map((blk, bi) => {
          const lines = blk.split('\n');
          if (lines.every((l) => /^\s*[-*]\s+/.test(l))) {
            return (
              <ul key={`${idx}-${bi}`}>
                {lines.map((l, li) => (
                  <li key={li}>{renderInline(l.replace(/^\s*[-*]\s+/, ''))}</li>
                ))}
              </ul>
            );
          }
          if (lines.every((l) => /^\s*\d+\.\s+/.test(l))) {
            return (
              <ol key={`${idx}-${bi}`}>
                {lines.map((l, li) => (
                  <li key={li}>{renderInline(l.replace(/^\s*\d+\.\s+/, ''))}</li>
                ))}
              </ol>
            );
          }
          return (
            <p key={`${idx}-${bi}`}>
              {lines.map((l, li) => (
                <span key={li}>
                  {li > 0 && <br />}
                  {renderInline(l)}
                </span>
              ))}
            </p>
          );
        });
      })}
    </div>
  );
});


const QUICK_EMOJIS = ['👍', '❤️', '🎉', '🔥', '👀'];

export function ConversationStage({
  snapshot,
  botsById,
  activeChat,
  activePartId,
  activeSessionKey,
  activeBot,
  activeGroup,
  messages,
  documents,
  flatLayout,
  showThinking,
  enterToSend,
  externalDraft,
  onSendMessage,
  onUpdateBotModel,
  onUpdateBotPermission,
  onStopBot,
  onAnswerWidget,
  onReaction,
  onNewPart,
  onSeedResearchTeam,
  onOpenSideChat,
  onSelectChat,
  onOpenDrawerTab,
  onOpenLatexProject,
  onPrefillDraft,
  onRefresh,
}: {
  snapshot: DSRosterSnapshot;
  botsById: Record<string, ResearchBot>;
  activeChat: ActiveChatRef;
  activePartId?: string;
  activeSessionKey?: string;
  activeBot: ResearchBot | null;
  activeGroup: DSGroup | null;
  messages: DSMessage[];
  documents: DocumentSummary[];
  flatLayout: boolean;
  showThinking: boolean;
  enterToSend: boolean;
  externalDraft?: { text: string; seq: number } | null;
  onSendMessage: (
    text: string,
    opts?: {
      replyToMsgId?: string;
      attachments?: DSMessageAttachment[];
      model?: string;
      effort?: string;
      permissionPreset?: string;
    },
  ) => Promise<void>;
  onUpdateBotModel?: (botId: string, modelRef: string) => void | Promise<void>;
  onUpdateBotPermission?: (botId: string, permissionPreset: string) => void | Promise<void>;
  onStopBot: (
    botId: string,
    scope?: { chatKind?: DSChatKind; chatId?: string; partId?: string; runId?: string },
  ) => void | Promise<void>;
  onAnswerWidget: (msgId: string, widgetId: string, answer: string) => Promise<void>;
  onReaction: (msgId: string, emoji: string) => void;
  onNewPart: () => void;
  onSeedResearchTeam: () => void;
  onOpenSideChat: () => void;
  onSelectChat: (kind: DSChatKind, id: string) => void;
  onOpenDrawerTab?: (tab: DrawerTargetTab, filePath?: string) => void;
  onOpenLatexProject?: (projectId: string) => void;
  onPrefillDraft?: (text: string) => void;
  onRefresh?: () => void;
}) {
  const isResearchGrp = isDSResearchGroup(activeGroup, botsById);
  const composerPermission = permissionValueForPreset(activeBot?.permissionPreset);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [replyTarget, setReplyTarget] = useState<DSMessage | null>(null);
  const [openThinkingIds, setOpenThinkingIds] = useState<Record<string, boolean>>({});
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<{ id: string; ok: boolean } | null>(null);

  const feedRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<number | null>(null);

  const botsByName = useMemo(() => {
    const map: Record<string, ResearchBot> = {};
    for (const b of snapshot.bots) map[b.name.toLowerCase()] = b;
    return map;
  }, [snapshot.bots]);

  const activeSessionActivities = useMemo(() => {
    const acts = (snapshot.activities ?? []).filter((a) => a.state === 'work');
    if (activeBot) {
      const { groupId: scopedGroupId } = parseScopedBotChatId(activeChat.id);
      return acts.filter((a) => {
        if (a.botId !== activeBot.id) return false;
        if (activeSessionKey && a.sessionKey) return a.sessionKey === activeSessionKey;
        if (a.chatKind) return a.chatKind === 'bot' && a.chatId === activeChat.id;
        if (scopedGroupId) return a.roomId === scopedGroupId;
        return !a.roomId && !a.workId;
      });
    }
    if (activeGroup) {
      const scopedPrefix = `${activeGroup.id}::`;
      return acts.filter((a) => {
        if (a.roomId === activeGroup.id) return true;
        if (activeSessionKey && a.sessionKey === activeSessionKey) return true;
        if (a.chatKind === 'bot' && a.chatId?.startsWith(scopedPrefix)) return true;
        return a.chatKind === 'group' && a.chatId === activeGroup.id;
      });
    }
    return [];
  }, [snapshot.activities, activeBot, activeGroup, activeChat.id, activeSessionKey]);

  const activeGroupWorks = useMemo(() => {
    if (!activeGroup) return [];
    return (snapshot.works ?? []).filter(
      (w) => w.roomId === activeGroup.id && (w.status === 'working' || w.status === 'queued'),
    );
  }, [snapshot.works, activeGroup]);

  const isAnyWorking = activeSessionActivities.length > 0 || activeGroupWorks.length > 0;

  const { workingSummaryLabel, workingFullLabel } = useMemo(() => {
    const normalizeOneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
    const clip = (s: string, max = 42) => (s.length > max ? `${s.slice(0, max)}…` : s);
    if (activeSessionActivities.length > 0) {
      const act = activeSessionActivities[0]!;
      const bName = botsById[act.botId]?.name ?? act.botId;
      const doing = act.doing ? normalizeOneLine(act.doing) : '思考中';
      const full = `${bName} · ${doing}`;
      return { workingSummaryLabel: `${bName} · ${clip(doing, 36)}`, workingFullLabel: full };
    }
    if (activeGroupWorks.length > 0) {
      const w = activeGroupWorks[0]!;
      const bName = botsById[w.botId]?.name ?? w.botId;
      const goal = w.goal ? normalizeOneLine(w.goal) : '执行中';
      const full = `${bName} · ${goal}`;
      return { workingSummaryLabel: `${bName} · ${clip(goal, 34)}`, workingFullLabel: full };
    }
    return { workingSummaryLabel: '', workingFullLabel: '' };
  }, [activeSessionActivities, activeGroupWorks, botsById]);

  const lastMsg = messages[messages.length - 1];
  const lastMsgId = lastMsg?.id ?? '';
  const lastMsgStreamSig = lastMsg
    ? `${lastMsg.id}:${lastMsg.content?.length ?? 0}:${lastMsg.toolCalls?.length ?? 0}:${(lastMsg.widgets ?? []).map((w) => `${w.id}:${w.status}:${w.rawJson?.length ?? 0}`).join(',')}:${lastMsg.status ?? ''}`
    : '';
  const prevMsgCountRef = useRef(0);
  const prevLastMsgIdRef = useRef('');
  const prevSessionKeyRef = useRef(activeSessionKey);
  const autoScrollingRef = useRef(false);

  const scrollFeedToBottom = () => {
    const el = feedRef.current;
    if (!el) return;
    autoScrollingRef.current = true;
    el.scrollTop = el.scrollHeight;
    requestAnimationFrame(() => {
      if (feedRef.current) {
        feedRef.current.scrollTop = feedRef.current.scrollHeight;
      }
      autoScrollingRef.current = false;
    });
  };

  useEffect(() => {
    const sessionChanged = prevSessionKeyRef.current !== activeSessionKey;
    const hasNewMessage =
      messages.length > prevMsgCountRef.current ||
      (lastMsgId !== '' && lastMsgId !== prevLastMsgIdRef.current);

    prevSessionKeyRef.current = activeSessionKey;
    prevMsgCountRef.current = messages.length;
    prevLastMsgIdRef.current = lastMsgId;

    if (sessionChanged || hasNewMessage) {
      setShowScrollBottom(false);
      scrollFeedToBottom();
      return;
    }
    if (!showScrollBottom) {
      scrollFeedToBottom();
    }
  }, [activeSessionKey, messages.length, lastMsgId, lastMsgStreamSig, showScrollBottom]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleScroll = () => {
    if (autoScrollingRef.current) return;
    const el = feedRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShowScrollBottom(dist > 140);
  };

  const copyMessage = async (msg: DSMessage) => {
    let ok = false;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(msg.content);
      ok = true;
    } catch {
      ok = false;
    }
    setCopyFeedback({ id: msg.id, ok });
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopyFeedback(null);
    }, 1800);
  };

  const handleComposerSubmit = async (payload: ComposerSubmitPayload) => {
    if (sending) return;
    setSending(true);
    try {
      const mapped: DSMessageAttachment[] = payload.attachments.map((att) => {
        if (att.kind === 'paper') {
          return {
            name: att.name,
            kind: 'paper',
            refId: att.refId,
            excerpt: `论文 key=${att.refId ?? ''}（可使用 readx_read_paper 读取全文）`,
          };
        }
        return {
          name: att.name,
          kind: att.kind,
          mime: att.mime,
          size: att.size,
          dataUrl: att.kind === 'image' ? att.dataUrl : undefined,
          excerpt: att.mime
            ? `${att.mime}${att.size ? ` · ${att.size} B` : ''}`
            : att.size
              ? `${att.size} B`
              : undefined,
        };
      });
      const effortMap: Record<string, string> = {
        simple: 'low',
        medium: 'medium',
        deep: 'high',
      };
      await onSendMessage(payload.text, {
        replyToMsgId: replyTarget?.id,
        attachments: mapped.length > 0 ? mapped : undefined,
        // 群聊中每个 Bot 使用各自在设置里配置的模型/推理档位，不把输入框当前模型强加给所有成员。
        ...(activeGroup
          ? {}
          : {
              model: payload.model,
              effort: effortMap[payload.thinking] ?? payload.thinking,
            }),
        ...(activeBot
          ? { permissionPreset: permissionPresetForValue(payload.permission) }
          : {}),
      });
      setReplyTarget(null);
      setShowScrollBottom(false);
    } finally {
      setSending(false);
    }
  };

  const mentionTargets = useMemo(
    () =>
      (activeGroup
        ? activeGroup.members
            .map((id) => botsById[id])
            .filter((b): b is ResearchBot => Boolean(b))
        : snapshot.bots
      ).map((b) => ({ id: b.id, name: b.name, description: b.role })),
    [activeGroup, botsById, snapshot.bots],
  );

  const handleStop = async () => {
    if (stopping) return;
    setStopping(true);
    try {
      if (activeBot) {
        await onStopBot(activeBot.id, {
          chatKind: 'bot',
          chatId: activeChat.id,
          partId: activePartId || undefined,
          runId: activeSessionActivities[0]?.runId || undefined,
        });
      } else if (activeGroup) {
        // Atomic group-wide stop: cancels group chat, group::bot specialist turns, Runner jobs, and relay chain.
        await onStopBot('__group__', {
          chatKind: 'group',
          chatId: activeGroup.id,
        });
      }
    } finally {
      setStopping(false);
    }
  };

  const composerTargetBot = activeBot ?? (activeGroup ? botsById[activeGroup.adminBotId] ?? null : null);
  const fallbackDefaultModelRef = useMemo(() => {
    const providers = snapshot.providers ?? [];
    const defaultProvider = providers.find((p) => p.id === 'readx-default' && p.enabled)
      ?? providers.find((p) => p.enabled);
    if (defaultProvider?.defaultModel) return `${defaultProvider.id}/${defaultProvider.defaultModel}`;
    return '';
  }, [snapshot.providers]);
  const composerModels = useMemo<ComposerModel[]>(() => {
    const list: ComposerModel[] = [];
    for (const provider of snapshot.providers ?? []) {
      if (!provider.enabled) continue;
      for (const model of getEffectiveProviderModels(provider, snapshot.prefs, snapshot.providers)) {
        const resolved = resolveProviderModel(model);
        list.push({
          id: `${provider.id}/${model.id}`,
          label: resolved.name,
          icon: /reason|think|r1|o1|o3|qwq|deep/i.test(model.id) ? 'lightbulb' : 'feather',
          brand: resolved.brand,
          contextLabel: resolved.contextLabel,
          free: resolved.free,
          efforts: resolved.reasoningLevels?.length ? resolved.reasoningLevels : undefined,
        });
      }
    }
    return list.length > 0 ? list.slice(0, 60) : DEFAULT_MODELS;
  }, [snapshot.providers]);

  const configuredComposerModel = (composerTargetBot?.modelRef || '').trim()
    || (snapshot.prefs?.defaultBotModel || '').trim()
    || fallbackDefaultModelRef;
  const composerSelectedModel = configuredComposerModel || composerModels[0]?.id || '';

  const composerDocuments = useMemo(
    () => documents.map((doc) => ({ id: doc.key, title: doc.title || doc.key })),
    [documents],
  );

  const composerActions = useMemo<ComposerExtraAction[]>(
    () => [
      { id: 'new-part', label: '开启新段落 (/new-part)', onSelect: () => onNewPart() },
      { id: 'side-chat', label: '打开侧边快问 (/side)', onSelect: () => onOpenSideChat() },
      { id: 'seed-team', label: '一键创建科研实验团队', onSelect: () => onSeedResearchTeam() },
    ],
    [onNewPart, onOpenSideChat, onSeedResearchTeam],
  );

  const targetName = activeGroup ? activeGroup.name : activeBot?.name ?? 'Chief';

  return (
    <main className="dsb-main">
      <div className="dsb-feed" ref={feedRef} onScroll={handleScroll}>
        <div className="dsb-feed-inner">
          {messages.map((msg, idx) => {
            const prev = idx > 0 ? messages[idx - 1] : null;
            const gapMs = prev
              ? new Date(msg.createdAt).getTime() - new Date(prev.createdAt).getTime()
              : Infinity;
            const showSep = !prev || gapMs > 10 * 60 * 1000;
            const showPartSep = prev && prev.partId !== msg.partId;

            if (msg.senderKind === 'system') {
              const createdBot = botsById[msg.senderId ?? ''];
              return (
                <div key={msg.id}>
                  {showPartSep && <div className="dsb-part-sep"><span>新段落</span></div>}
                  <div className="dsb-sys-row">
                    {createdBot && <BotMark bot={createdBot} size={18} badge={false} />}
                    <span>{msg.content}</span>
                  </div>
                </div>
              );
            }

            if (msg.senderKind === 'user') {
              return (
                <div key={msg.id}>
                  {showPartSep && <div className="dsb-part-sep"><span>新段落</span></div>}
                  {showSep && <span className="bt-time">{dayDividerLabel(msg.createdAt)}</span>}
                  <div className="dsb-user-row">
                    {msg.attachments?.length ? (
                      <div className="dsb-att-chips">
                        {msg.attachments.map((att, ai) => (
                          <span key={ai} className="dsb-att-chip">
                            {att.kind === 'image' ? '🖼 ' : ''}
                            {att.name}
                          </span>
                        ))}
                      </div>
                    ) : null}
                    <div className="dsb-user-bubble">
                      {renderUserText(msg.content, botsByName)}
                    </div>
                  </div>
                </div>
              );
            }

            const sender = botsById[msg.senderId ?? ''] ?? activeBot;
            const isAdmin = Boolean(activeGroup && sender && activeGroup.adminBotId === sender.id);
            const isThinkingOpen = Boolean(openThinkingIds[msg.id]);
            const planWidgets = (msg.widgets ?? []).filter((w) => w.kind === 'execution_plan');
            const otherWidgets = (msg.widgets ?? []).filter((w) => w.kind !== 'execution_plan');

            return (
              <div key={msg.id} className="dsb-bot-turn">
                {showPartSep && <div className="dsb-part-sep"><span>新段落</span></div>}
                {showSep && <span className="bt-time">{dayDividerLabel(msg.createdAt)}</span>}

                {/* Collapsible Thinking Row (思考过程) */}
                {showThinking && msg.thinking ? (
                  <div className="dsb-thinking-wrap">
                    <button
                      type="button"
                      className="dsb-thinking-toggle"
                      onClick={() =>
                        setOpenThinkingIds((p) => ({ ...p, [msg.id]: !p[msg.id] }))
                      }
                    >
                      <LabThinkingBadge active={msg.status === 'streaming'} />
                      <span>思考过程</span>
                      {msg.durationMs ? (
                        <span className="dsb-think-ms">
                          {Math.max(1, Math.round(msg.durationMs / 1000))}s
                        </span>
                      ) : null}
                      <span className={`dsb-think-chev ${isThinkingOpen ? 'is-open' : ''}`}>›</span>
                    </button>
                    {isThinkingOpen && <div className="dsb-thinking-body">{msg.thinking}</div>}
                  </div>
                ) : null}

                {/* Compact Tool Activity Group (Antigravity-style embedded) */}
                {msg.toolCalls?.length ? (
                  <ToolActivityGroup
                    traces={msg.toolCalls}
                    streaming={msg.status === 'streaming'}
                  />
                ) : null}

                {/* Group speaker header */}
                {activeChat.kind === 'group' && sender ? (
                  <div className="bt-group-name">
                    <button
                      type="button"
                      className="bt-lead"
                      onClick={() => onSelectChat('bot', scopedBotChatId(activeGroup?.id, sender.id))}
                      title={`打开 ${sender.name} 的私聊`}
                    >
                      <BotMark bot={sender} size={22} badge={false} />
                    </button>
                    <span style={{ color: inkCssText(sender.color) }}>{sender.name}</span>
                    {isAdmin && <span className="bt-tag">管理员</span>}
                    <span className="bt-group-time">{formatClock(msg.createdAt)}</span>
                  </div>
                ) : null}

                {/* Assistant Bubble */}
                <div className="dsb-bot-msg-row">
                  {activeChat.kind === 'group' && <div className="dsb-bot-lead-spacer" />}
                  <div className="dsb-bot-col">
                    <LabBorderBeam
                      active={msg.status === 'streaming'}
                      size="sm"
                      borderRadius={16}
                      className="dsb-bubble-beam"
                    >
                      <div
                        className={`bt-bubble ${flatLayout ? 'is-flat' : ''} ${msg.status === 'error' ? 'is-error' : ''}`}
                      >
                        {planWidgets.length > 0 ? (
                          <div className="dsb-widgets-stack" style={{ marginBottom: msg.content ? 10 : 0 }}>
                            {planWidgets.map((w) => (
                              <DeepViewCard
                                key={w.id}
                                messageId={msg.id}
                                messageStatus={msg.status}
                                widget={w}
                                groupId={activeGroup?.id}
                                botsById={botsById}
                                onAnswer={onAnswerWidget}
                                onOpenDrawerTab={onOpenDrawerTab}
                                onOpenLatexProject={onOpenLatexProject}
                                onPrefillDraft={onPrefillDraft}
                                onRefresh={onRefresh}
                              />
                            ))}
                          </div>
                        ) : null}

                        {msg.status === 'streaming' && !msg.content ? (
                          msg.widgets?.some((w) => w.kind === 'approval' && w.status === 'pending') ? (
                            <div className="dsb-stream-orb-row">
                              <LabThinkingOrb state="listening" size={20} color="#f59e0b" />
                              <span className="dsb-stream-orb-text">等待你批准操作…</span>
                            </div>
                          ) : planWidgets.length === 0 ? (
                            <div className="dsb-stream-orb-row">
                              <LabThinkingOrb state="composing" size={20} />
                              <span className="dsb-stream-orb-text">正在组织思路…</span>
                            </div>
                          ) : null
                        ) : msg.content ? (
                          <RichMarkdownBody content={msg.content} botsByName={botsByName} />
                        ) : null}

                        {msg.attachments?.length ? (
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                            {msg.attachments.map((att, ai) =>
                              att.kind === 'image' ? (
                                <ArtifactImage key={ai} groupId={activeGroup?.id} att={att} />
                              ) : (
                                <span key={ai} className="dsb-att-chip">
                                  📄 {att.name}
                                </span>
                              ),
                            )}
                          </div>
                        ) : null}

                        {otherWidgets.length > 0 ? (
                          <div className="dsb-widgets-stack">
                            {otherWidgets.map((w) => (
                              <DeepViewCard
                                key={w.id}
                                messageId={msg.id}
                                messageStatus={msg.status}
                                widget={w}
                                groupId={activeGroup?.id}
                                botsById={botsById}
                                onAnswer={onAnswerWidget}
                                onOpenDrawerTab={onOpenDrawerTab}
                                onOpenLatexProject={onOpenLatexProject}
                                onPrefillDraft={onPrefillDraft}
                                onRefresh={onRefresh}
                              />
                            ))}
                          </div>
                        ) : null}
                      </div>
                    </LabBorderBeam>

                    {/* Reactions + Hover Tools */}
                    <div className="dsb-msg-foot">
                      {msg.reactions?.length ? (
                        <div className="dsb-reacts">
                          {msg.reactions.map((r) => (
                            <button
                              key={r.emoji}
                              type="button"
                              className="dsb-react-pill"
                              onClick={() => onReaction(msg.id, r.emoji)}
                            >
                              {r.emoji} {r.users.length}
                            </button>
                          ))}
                        </div>
                      ) : null}
                      <div className="dsb-msg-tools">
                        <button
                          type="button"
                          onClick={() => void copyMessage(msg)}
                          title="复制全文"
                        >
                          {copyFeedback?.id === msg.id ? (copyFeedback.ok ? '已复制' : '复制失败') : '复制'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setReplyTarget(msg)}
                          title="引用回复"
                        >
                          引用
                        </button>
                        {QUICK_EMOJIS.map((em) => (
                          <button
                            key={em}
                            type="button"
                            onClick={() => onReaction(msg.id, em)}
                            title={em}
                          >
                            {em}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}

          {messages.length === 0 && (
            <div className="dsb-empty-chat">
              <LabMatrixPulse size={96} active />
              {isResearchGrp && activeGroup ? (
                <>
                  <p className="dsb-empty-research-title">
                    直接聊你的课题方向——只脑暴创新点、出实验方案，还是一路跑完实验写初稿都行
                  </p>
                  <p className="dsb-empty-research-sub">
                    说清你想攻克的问题（顺带可以丢种子论文或本地仓库路径），小队会先深挖痛点、正交出点子、反查撞车并过审稿预审。
                  </p>
                  <div className="dsb-starter-pills">
                    <button
                      type="button"
                      className="dsb-starter-pill"
                      onClick={() =>
                        onPrefillDraft?.(
                          '先别写代码和论文，帮我围绕低剂量 CBCT 金属伪影去除这个方向深挖近两年论文痛点，想 3 个不缝合、能单卡跑起来的靠谱创新点，做完撞车查重和审稿预审后发提案卡让我选。',
                        )
                      }
                    >
                      💡 只构思高价值创新点（含查重 + 审稿预审）
                    </button>
                    <button
                      type="button"
                      className="dsb-starter-pill"
                      onClick={() =>
                        onPrefillDraft?.(
                          '帮我围绕低剂量 CBCT 金属伪影去除找一个轻量创新点，基于本地代码仓 /path/to/repo 先跑最小探针再跑基线和 2 组消融实验，汇总三线表并写出英文顶会初稿。',
                        )
                      }
                    >
                      ⚡ 找创新点 + 本地仓库真跑 + 写初稿
                    </button>
                    <button
                      type="button"
                      className="dsb-starter-pill"
                      onClick={() =>
                        onPrefillDraft?.(
                          '暂不绑定本地代码仓，请先调研我书库和近期稀疏视角 CBCT 重建文献的失效边界，构思查重创新点并输出完整预注册实验方案。',
                        )
                      }
                    >
                      📚 痛点调研 + 创新点 + 预注册实验方案
                    </button>
                  </div>
                </>
              ) : activeGroup ? (
                <p>在群聊 {activeGroup.name} 中发消息，@ 成员或直接告诉管理员你的需求。</p>
              ) : (
                <p>与 {targetName} 开始对话，直接输入任务即可。</p>
              )}
            </div>
          )}
          <div ref={endRef} />
        </div>
      </div>

      {showScrollBottom && (
        <button
          type="button"
          className="dsb-scroll-pill"
          onClick={() => {
            setShowScrollBottom(false);
            endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
          }}
        >
          ↓ 回到底部
        </button>
      )}

      {/* Bottom Composer Capsule */}
      <div className="dsb-composer-outer">
        {isAnyWorking && (
          <div className="dsb-live-run-bar" role="status" aria-live="polite" title={workingFullLabel || undefined}>
            <div className="dsb-live-run-left">
              <LabThinkingOrb state="working" size={20} />
              <span className="dsb-live-run-text">
                <strong>正在推进：</strong>
                <span className="dsb-live-run-summary">{workingSummaryLabel || '团队成员执行中'}</span>
                <span className="dsb-live-run-hint">· 可发消息插话</span>
              </span>
            </div>
            <button
              type="button"
              className="dsb-live-stop-btn"
              disabled={stopping}
              onClick={() => void handleStop()}
              title="立即停止当前正在运行的任务与自动接力"
            >
              <span className="dsb-pipe-stop-sq" aria-hidden="true" />
              <span>{stopping ? '正在中断…' : '立即中断'}</span>
            </button>
          </div>
        )}
        {replyTarget && (
          <div className="dsb-reply-bar">
            <span>
              引用 {replyTarget.senderName || '消息'}: {replyTarget.content.slice(0, 60)}
            </span>
            <button type="button" onClick={() => setReplyTarget(null)}>
              ×
            </button>
          </div>
        )}
        <LabBorderBeam
          active={isAnyWorking || sending}
          size="sm"
          borderRadius={24}
          className="dsb-composer-beam"
        >
          <DeepAgentComposer
            onSubmit={handleComposerSubmit}
            permission={composerPermission}
            defaultPermission={composerPermission}
            permissionScopeKey={activeBot?.id ?? activeGroup?.id ?? activeChat.id}
            showPermission={Boolean(activeBot)}
            onPermissionChange={(nextPermission) => {
              if (!activeBot) return;
              const nextPreset = permissionPresetForValue(nextPermission);
              if (nextPreset === permissionPresetForValue(composerPermission)) return;
              void onUpdateBotPermission?.(activeBot.id, nextPreset);
            }}
            busy={isAnyWorking}
            stopping={stopping}
            onStop={handleStop}
            enterToSend={enterToSend}
            externalDraft={externalDraft}
            mentions={mentionTargets}
            models={composerModels}
            selectedModel={composerSelectedModel}
            onModelSelect={(nextModel) => {
              if (!composerTargetBot) return;
              if (nextModel === (composerTargetBot.modelRef || '')) return;
              void onUpdateBotModel?.(composerTargetBot.id, nextModel);
            }}
            documents={composerDocuments}
            extraActions={composerActions}
            contextUsed={(() => {
              for (let i = messages.length - 1; i >= 0; i--) {
                const u = messages[i]?.usage;
                if (u && (u.inputTokens > 0 || u.cacheReadTokens > 0 || u.outputTokens > 0)) {
                  return u.inputTokens + u.cacheReadTokens + u.outputTokens;
                }
              }
              return Math.round(
                messages.reduce(
                  (sum, m) =>
                    sum +
                    (m.content?.length ?? 0) +
                    (m.toolCalls ?? []).reduce((ts, tc) => ts + (tc.args?.length ?? 0) + (tc.summary?.length ?? 0), 0),
                  0,
                ) / 3,
              );
            })()}
            contextLimit={modelRefContextLength(
              snapshot,
              composerSelectedModel || composerTargetBot?.modelRef,
              snapshot.prefs?.defaultBotModel,
            )}
            placeholder={
              isAnyWorking
                ? activeGroup
                  ? '任务进行中：直接输入发消息即可插话转向，或点击「立即中断」随时停下…'
                  : `${targetName} 正在执行：直接发消息即可打断转向，或点右侧 ■ 停止…`
                : activeBot?.presenceStatus === 'dnd'
                  ? `${targetName} 已下线（勿扰模式：消息将存入静默收件箱，切回空闲后自动处理）`
                  : activeBot?.presenceStatus === 'focus'
                    ? `给 ${targetName} 发消息（专注模式 · 启用高深度推理）`
                    : '尽管问...'
            }
          />
        </LabBorderBeam>
      </div>
    </main>
  );
}

function renderUserText(text: string, botsByName: Record<string, ResearchBot>) {
  const tokenRe = /(@[A-Za-z0-9_\-\u4e00-\u9fa5]+)/g;
  const parts: React.ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = tokenRe.exec(text)) !== null) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    const tok = m[1] ?? m[0];
    const bot = botsByName[tok.slice(1).toLowerCase()];
    if (bot) {
      parts.push(<MentionBadge key={k++} bot={bot} />);
    } else {
      parts.push(tok);
    }
    last = m.index + tok.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}
