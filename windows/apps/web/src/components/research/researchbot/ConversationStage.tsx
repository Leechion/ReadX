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
    // Support **bold**, `code`, and @BotName badges
    const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`|@[A-Za-z0-9_\-\u4e00-\u9fa5]+)/g;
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
      return acts.filter((a) => {
        if (a.roomId === activeGroup.id) return true;
        if (activeSessionKey && a.sessionKey === activeSessionKey) return true;
        return a.chatKind === 'group' && a.chatId === activeGroup.id;
      });
    }
    return [];
  }, [snapshot.activities, activeBot, activeGroup, activeChat.id, activeSessionKey]);

  const isAnyWorking = activeSessionActivities.length > 0;

  const lastMsg = messages[messages.length - 1];
  const lastMsgId = lastMsg?.id ?? '';
  const lastMsgStreamSig = lastMsg
    ? `${lastMsg.id}:${lastMsg.content?.length ?? 0}:${lastMsg.toolCalls?.length ?? 0}:${lastMsg.widgets?.length ?? 0}:${lastMsg.status ?? ''}`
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
      const permissionMap: Record<string, string> = {
        ask: 'workspace',
        auto: 'standard',
        full: 'full',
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
        permissionPreset: permissionMap[payload.permission] ?? payload.permission,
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

  const stopTargetId = activeBot?.id ?? activeGroup?.adminBotId;

  const handleStop = async () => {
    if (stopping) return;
    setStopping(true);
    try {
      if (activeBot) {
        await onStopBot(activeBot.id, {
          chatKind: 'bot',
          chatId: activeBot.id,
          partId: activePartId || undefined,
          runId: activeSessionActivities[0]?.runId || undefined,
        });
      } else if (activeGroup) {
        if (activeSessionActivities.length > 0) {
          await Promise.all(
            activeSessionActivities.map((act) =>
              onStopBot(act.botId, {
                chatKind: act.chatKind,
                chatId: act.chatId,
                partId: act.partId || undefined,
                runId: act.runId || undefined,
              }),
            ),
          );
        } else if (stopTargetId) {
          await onStopBot(stopTargetId, {
            chatKind: 'group',
            chatId: activeGroup.id,
            partId: activePartId || undefined,
          });
        }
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
                        {msg.status === 'streaming' && !msg.content ? (
                          <div className="dsb-stream-orb-row">
                            <LabThinkingOrb state="composing" size={20} />
                            <span className="dsb-stream-orb-text">正在组织思路…</span>
                          </div>
                        ) : (
                          <RichMarkdownBody content={msg.content} botsByName={botsByName} />
                        )}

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

                        {msg.widgets?.length ? (
                          <div className="dsb-widgets-stack">
                            {msg.widgets.map((w) => (
                              <DeepViewCard
                                key={w.id}
                                messageId={msg.id}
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
                    一句话启动 7-Bot 全自动科研闭环（确立选题 → 调研文献 → 实验方案 → 结果汇总 → 论文初稿）
                  </p>
                  <p className="dsb-empty-research-sub">
                    直接说出你的研究想法、参考论文或本地代码仓路径，Chief 将自动探测算力并驱动团队接力推进。
                  </p>
                  <div className="dsb-starter-pills">
                    <button
                      type="button"
                      className="dsb-starter-pill"
                      onClick={() =>
                        onPrefillDraft?.(
                          '帮我围绕低剂量 CBCT 金属伪影去除找一个轻量创新点，基于本地代码仓 /path/to/repo 跑完基线和 2 组消融实验，汇总对比表并写出英文顶会初稿。',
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
                          '暂不绑定本地代码仓（轨道 B），请先调研我书库和近期稀疏视角 CBCT 重建文献，确立可证伪创新方案与预注册实验协议，并产出带占位符的初稿。',
                        )
                      }
                    >
                      📚 仅文献综述 + 预注册实验方案（轨道 B）
                    </button>
                    <button
                      type="button"
                      className="dsb-starter-pill"
                      onClick={() =>
                        onPrefillDraft?.(
                          '基于我当前的基线代码仓 /path/to/repo，帮我设计 2 组消融实验验证核心模块贡献，运行零 Token 实验后直接生成 LaTeX booktabs 三线表与结果分析。',
                        )
                      }
                    >
                      🧪 已有基线 · 补跑消融并汇总三线表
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
      {/* Bottom Composer Capsule */}
      <div className="dsb-composer-outer">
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
            busy={isAnyWorking || sending}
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
              activeBot?.presenceStatus === 'dnd'
                ? `${targetName} 处于勿扰模式（消息将存入静默收件箱，切回 Online 后自动处理）`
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
