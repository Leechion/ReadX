import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { Icon } from '../../ui/Icon';
import { api, type CuaStatus, type CuaWindowInfo } from '../../../api/client';
import { MathText } from '../../FormulaContent';
import { inkCssText } from './tokens';
import { type ActiveChatRef, parseScopedBotChatId, scopedBotChatId } from './useResearchBotStore';
import { useSmoothStream } from './useSmoothStream';
import {
  ThinkingParticleIcon,
  inferShapeForThinkingText,
  inferShapeForTraces,
} from './thinking-particles/ThinkingParticles';
import { ConversationTurnRail, type TurnRailItem } from './ConversationTurnRail';
import {
  LabBorderBeam,
  LabMatrixPulse,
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
import { useSlashCommands } from './useSlashCommands';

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
    return (
      <span className="dsb-att-chip" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
        <Icon name="image" size={13} />
        <span>{att.name}</span>
      </span>
    );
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

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') && !trimmed.includes('-')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function parseTableAlignments(line: string): Array<'left' | 'center' | 'right' | undefined> {
  return splitTableRow(line).map((c) => {
    const left = c.startsWith(':');
    const right = c.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return undefined;
  });
}

function isSafeMarkdownHref(raw: string): boolean {
  return /^(https?:|mailto:|tel:)/i.test(raw.trim());
}

function resolveTimelineThinkingShape(
  timeline: NonNullable<DSMessage['timeline']>,
  segIdx: number,
  isStreaming: boolean,
): number {
  const seg = timeline[segIdx];
  if (!seg || seg.kind !== 'thinking') return 1;

  // 1) 优先看紧随其后的工具段（本段思考正是为了触发接下来的工具任务）
  for (let j = segIdx + 1; j < Math.min(timeline.length, segIdx + 3); j++) {
    const next = timeline[j];
    if (!next) continue;
    if (next.kind === 'thinking') break;
    if (next.kind === 'tools' && next.traces && next.traces.length > 0) {
      return inferShapeForTraces(next.traces);
    }
  }

  // 2) 判断之前是否已调用过工具、后面是否不再调工具（即最终收尾思考段）
  let hasPriorTools = false;
  for (let j = 0; j < segIdx; j++) {
    const prev = timeline[j];
    if (prev && prev.kind === 'tools' && prev.traces && prev.traces.length > 0) {
      hasPriorTools = true;
      break;
    }
  }
  let hasLaterTools = false;
  let hasLaterText = false;
  for (let j = segIdx + 1; j < timeline.length; j++) {
    const later = timeline[j];
    if (!later) continue;
    if (later.kind === 'tools' && later.traces && later.traces.length > 0) {
      hasLaterTools = true;
      break;
    }
    if (later.kind === 'text' && later.text.trim()) {
      hasLaterText = true;
    }
  }
  const isFinalBeforeAnswer = !hasLaterTools && (hasLaterText || !isStreaming);
  return inferShapeForThinkingText(seg.text, hasPriorTools, isFinalBeforeAnswer);
}

function resolveMessageShapeIndex(msg: DSMessage): number {
  if (Array.isArray(msg.timeline) && msg.timeline.length > 0) {
    for (let i = msg.timeline.length - 1; i >= 0; i--) {
      const seg = msg.timeline[i];
      if (!seg) continue;
      if (seg.kind === 'tools' && seg.traces && seg.traces.length > 0) {
        return inferShapeForTraces(seg.traces);
      }
      if (seg.kind === 'thinking') {
        return resolveTimelineThinkingShape(msg.timeline, i, msg.status === 'streaming');
      }
    }
  }
  if (msg.toolCalls && msg.toolCalls.length > 0) {
    return inferShapeForTraces(msg.toolCalls);
  }
  if (msg.thinking) {
    return inferShapeForThinkingText(msg.thinking, false, msg.status !== 'streaming' && Boolean(msg.content));
  }
  return msg.status === 'streaming' ? 1 : 4;
}

const SmoothThinkingBody = memo(function SmoothThinkingBody({
  text,
  active,
}: {
  text: string;
  active: boolean;
}) {
  const { text: shown, isAnimating } = useSmoothStream(text, active);
  return (
    <div className="dsb-thinking-body">
      {shown}
      {isAnimating ? <span className="dsb-stream-caret is-subtle" aria-hidden="true" /> : null}
    </div>
  );
});

export const RichMarkdownBody = memo(function RichMarkdownBody({
  content,
  botsByName = {},
  streaming = false,
}: {
  content: string;
  botsByName?: Record<string, ResearchBot>;
  streaming?: boolean;
}) {
  const { text: liveContent, isAnimating } = useSmoothStream(content, streaming);
  // Split fenced code blocks first (handles unclosed trailing fence while streaming)
  const segments = useMemo(() => {
    const out: Array<{ type: 'text' | 'code'; lang?: string; body: string }> = [];
    const fenceRe = /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)(?:```|$)/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = fenceRe.exec(liveContent)) !== null) {
      if (m.index > last) out.push({ type: 'text', body: liveContent.slice(last, m.index) });
      out.push({ type: 'code', lang: m[1] || '', body: (m[2] ?? '').replace(/\n$/, '') });
      last = m.index + m[0].length;
    }
    if (last < liveContent.length) out.push({ type: 'text', body: liveContent.slice(last) });
    return out;
  }, [liveContent]);

  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);

  const renderInline = (text: string): React.ReactNode[] => {
    // Support **bold**, *italic*, ~~strike~~, `code`, [label](url), verdict pills, and @BotName badges
    const tokenRe =
      /(\*\*[^*\n]+\*\*|~~[^~\n]+~~|`[^`\n]+`|\[([^\]\n]+)\]\(([^)\s]+)\)|\*[^*\s](?:[^*\n]*[^*\s])?\*|\[(?:APPROVE|REVISE|IDEA_READY|RETHINK_IDEAS|EXP_PASS|FIX_BUG|PIVOT_IDEA)\]|@[A-Za-z0-9_\-\u4e00-\u9fa5]+)/g;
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
        parts.push(<strong key={k++}>{renderInline(tok.slice(2, -2))}</strong>);
      } else if (tok.startsWith('~~') && tok.endsWith('~~')) {
        parts.push(<del key={k++}>{renderInline(tok.slice(2, -2))}</del>);
      } else if (tok.startsWith('`') && tok.endsWith('`')) {
        parts.push(<code key={k++} className="dsb-inline-code">{tok.slice(1, -1)}</code>);
      } else if (match[2] !== undefined && match[3] !== undefined) {
        const label = match[2];
        const href = match[3];
        if (isSafeMarkdownHref(href)) {
          parts.push(
            <a key={k++} href={href} target="_blank" rel="noopener noreferrer">
              {renderInline(label)}
            </a>,
          );
        } else {
          parts.push(<span key={k++}>{tok}</span>);
        }
      } else if (tok.startsWith('*') && tok.endsWith('*') && tok.length > 2) {
        parts.push(<em key={k++}>{renderInline(tok.slice(1, -1))}</em>);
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

  const renderTextBlocks = (body: string, segIdx: number): React.ReactNode[] => {
    const lines = body.replace(/\r\n/g, '\n').split('\n');
    const nodes: React.ReactNode[] = [];
    let i = 0;
    let bi = 0;

    while (i < lines.length) {
      const line = lines[i] ?? '';
      if (!line.trim()) {
        i += 1;
        continue;
      }

      // Horizontal rule
      if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
        nodes.push(<hr key={`${segIdx}-${bi++}`} />);
        i += 1;
        continue;
      }

      // Headings (# .. ######)
      const hMatch = /^\s*(#{1,6})\s+(.+?)\s*#*$/.exec(line);
      if (hMatch) {
        const level = hMatch[1]!.length;
        const hText = hMatch[2]!;
        const key = `${segIdx}-${bi++}`;
        const children = renderInline(hText);
        if (level === 1) nodes.push(<h1 key={key}>{children}</h1>);
        else if (level === 2) nodes.push(<h2 key={key}>{children}</h2>);
        else if (level === 3) nodes.push(<h3 key={key}>{children}</h3>);
        else if (level === 4) nodes.push(<h4 key={key}>{children}</h4>);
        else if (level === 5) nodes.push(<h5 key={key}>{children}</h5>);
        else nodes.push(<h6 key={key}>{children}</h6>);
        i += 1;
        continue;
      }

      // GFM Table
      if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? '')) {
        const headers = splitTableRow(line);
        const aligns = parseTableAlignments(lines[i + 1] ?? '');
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length && (lines[i] ?? '').trim() && (lines[i] ?? '').includes('|')) {
          rows.push(splitTableRow(lines[i] ?? ''));
          i += 1;
        }
        nodes.push(
          <div key={`${segIdx}-${bi++}`} className="dsb-md-table-wrap">
            <table>
              <thead>
                <tr>
                  {headers.map((h, ci) => (
                    <th key={ci} style={aligns[ci] ? { textAlign: aligns[ci] } : undefined}>
                      {renderInline(h)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, ri) => (
                  <tr key={ri}>
                    {headers.map((_, ci) => (
                      <td key={ci} style={aligns[ci] ? { textAlign: aligns[ci] } : undefined}>
                        {renderInline(row[ci] ?? '')}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        );
        continue;
      }

      // Blockquote (> ...)
      if (/^\s*>\s?/.test(line)) {
        const quoteLines: string[] = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? '')) {
          quoteLines.push((lines[i] ?? '').replace(/^\s*>\s?/, ''));
          i += 1;
        }
        nodes.push(
          <blockquote key={`${segIdx}-${bi++}`}>
            {renderTextBlocks(quoteLines.join('\n'), segIdx * 1000 + bi)}
          </blockquote>,
        );
        continue;
      }

      // Unordered / Task list (- / * / +)
      if (/^\s*[-*+]\s+/.test(line)) {
        const items: string[] = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? '')) {
          items.push((lines[i] ?? '').replace(/^\s*[-*+]\s+/, ''));
          i += 1;
        }
        nodes.push(
          <ul key={`${segIdx}-${bi++}`}>
            {items.map((item, li) => {
              const task = /^\[([ xX])\]\s+(.*)$/.exec(item);
              if (task) {
                const done = task[1]!.toLowerCase() === 'x';
                return (
                  <li key={li} className="dsb-task-item">
                    <span className={`dsb-task-check${done ? ' is-done' : ''}`} aria-hidden="true">
                      {done ? <Icon name="check" size={10} /> : null}
                    </span>
                    <span>{renderInline(task[2]!)}</span>
                  </li>
                );
              }
              return <li key={li}>{renderInline(item)}</li>;
            })}
          </ul>,
        );
        continue;
      }

      // Ordered list (1. ...)
      if (/^\s*\d+[.)]\s+/.test(line)) {
        const items: string[] = [];
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i] ?? '')) {
          items.push((lines[i] ?? '').replace(/^\s*\d+[.)]\s+/, ''));
          i += 1;
        }
        nodes.push(
          <ol key={`${segIdx}-${bi++}`}>
            {items.map((item, li) => (
              <li key={li}>{renderInline(item)}</li>
            ))}
          </ol>,
        );
        continue;
      }

      // Paragraph (stops before next heading/list/quote/hr/table)
      const pLines: string[] = [];
      while (i < lines.length) {
        const cur = lines[i] ?? '';
        if (!cur.trim()) break;
        if (
          pLines.length > 0 &&
          (/^\s*(#{1,6})\s+/.test(cur) ||
            /^\s*[-*+]\s+/.test(cur) ||
            /^\s*\d+[.)]\s+/.test(cur) ||
            /^\s*>\s?/.test(cur) ||
            /^\s*(?:---+|\*\*\*+|___+)\s*$/.test(cur) ||
            (cur.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? '')))
        ) {
          break;
        }
        pLines.push(cur);
        i += 1;
      }
      nodes.push(
        <p key={`${segIdx}-${bi++}`}>
          {pLines.map((l, li) => (
            <span key={li}>
              {li > 0 && <br />}
              {renderInline(l)}
            </span>
          ))}
        </p>,
      );
    }

    return nodes;
  };

  return (
    <div className={`bt-md${isAnimating ? ' is-streaming' : ''}`}>
      {segments.map((seg, idx) => {
        const isLastSeg = idx === segments.length - 1;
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
                <code>
                  {seg.body}
                  {isAnimating && isLastSeg ? (
                    <span className="dsb-stream-caret" aria-hidden="true" />
                  ) : null}
                </code>
              </pre>
            </div>
          );
        }
        return renderTextBlocks(seg.body, idx);
      })}
      {isAnimating && segments.length === 0 ? (
        <span className="dsb-stream-caret" aria-hidden="true" />
      ) : null}
    </div>
  );
});


function formatRelativeAge(iso?: string): string {
  if (!iso) return '';
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  return formatClock(iso);
}

type ReplyQuoteTarget = {
  msgId?: string;
  senderName: string;
  excerpt: string;
  isExcerpt?: boolean;
};

type SelectionPillState = {
  text: string;
  msgId?: string;
  senderName?: string;
  top: number;
  left: number;
};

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
  onEditMessage,
  onUpdateBotModel,
  onUpdateBotPermission,
  onStopBot,
  onAnswerWidget,
  onReaction,
  onNewPart,
  onOpenSideChat,
  onInspectGroupBot,
  onSelectChat,
  onOpenDrawerTab,
  onOpenLatexProject,
  onPrefillDraft,
  onDocumentsChanged,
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
      replyQuote?: string;
      attachments?: DSMessageAttachment[];
      model?: string;
      effort?: string;
      permissionPreset?: string;
    },
  ) => Promise<void>;
  onEditMessage?: (msgId: string, text: string, regenerate?: boolean) => Promise<void>;
  onUpdateBotModel?: (botId: string, modelRef: string) => void | Promise<void>;
  onUpdateBotPermission?: (botId: string, permissionPreset: string) => void | Promise<void>;
  onStopBot: (
    botId: string,
    scope?: { chatKind?: DSChatKind; chatId?: string; partId?: string; runId?: string },
  ) => void | Promise<void>;
  onAnswerWidget: (msgId: string, widgetId: string, answer: string) => Promise<void>;
  onReaction: (msgId: string, emoji: string) => void;
  onNewPart: () => void;
  onSeedResearchTeam?: () => void;
  onOpenSideChat: (quote?: { text: string; senderName?: string } | null) => void;
  onInspectGroupBot?: (groupId: string, botId: string) => void;
  onSelectChat: (kind: DSChatKind, id: string) => void;
  onOpenDrawerTab?: (tab: DrawerTargetTab, filePath?: string) => void;
  onOpenLatexProject?: (projectId: string) => void;
  onPrefillDraft?: (text: string) => void;
  onDocumentsChanged?: () => void;
  onRefresh?: () => void;
}) {
  const isResearchGrp = isDSResearchGroup(activeGroup, botsById);
  const composerPermission = permissionValueForPreset(activeBot?.permissionPreset);
  const slashCommands = useSlashCommands({
    botMcpServerIds: activeBot?.mcpServerIds,
    botSkillIds: activeBot?.skillIds,
  });
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [replyTarget, setReplyTarget] = useState<ReplyQuoteTarget | null>(null);
  const [selectionPill, setSelectionPill] = useState<SelectionPillState | null>(null);
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState('');
  const [editingBusy, setEditingBusy] = useState(false);
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);
  const [openThinkingIds, setOpenThinkingIds] = useState<Record<string, boolean>>({});
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<{ id: string; ok: boolean } | null>(null);

  const feedRef = useRef<HTMLDivElement>(null);
  const feedInnerRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const composerOuterRef = useRef<HTMLDivElement>(null);
  const highlightTimerRef = useRef<number | null>(null);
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

  const lastMsg = messages[messages.length - 1];
  const lastMsgId = lastMsg?.id ?? '';
  const lastMsgStreamSig = lastMsg
    ? `${lastMsg.id}:${lastMsg.thinking?.length ?? 0}:${lastMsg.content?.length ?? 0}:${lastMsg.toolCalls?.length ?? 0}:${lastMsg.timeline?.length ?? 0}:${(lastMsg.widgets ?? []).map((w) => `${w.id}:${w.status}:${w.rawJson?.length ?? 0}`).join(',')}:${lastMsg.status ?? ''}`
    : '';
  const prevMsgCountRef = useRef(0);
  const prevLastMsgIdRef = useRef('');
  const prevSessionKeyRef = useRef(activeSessionKey);
  const autoScrollingRef = useRef(false);
  const stickToBottomRef = useRef(true);
  const smoothScrollRafRef = useRef<number | null>(null);

  const scrollFeedToBottom = () => {
    const el = feedRef.current;
    if (!el) return;
    if (smoothScrollRafRef.current !== null) {
      window.cancelAnimationFrame(smoothScrollRafRef.current);
      smoothScrollRafRef.current = null;
    }
    autoScrollingRef.current = true;
    el.scrollTop = el.scrollHeight;
    stickToBottomRef.current = true;
    window.requestAnimationFrame(() => {
      autoScrollingRef.current = false;
    });
  };

  const glideFeedToBottom = () => {
    if (smoothScrollRafRef.current !== null) return;
    const tick = () => {
      smoothScrollRafRef.current = null;
      const el = feedRef.current;
      if (!el || !stickToBottomRef.current) return;
      const target = Math.max(0, el.scrollHeight - el.clientHeight);
      const diff = target - el.scrollTop;
      if (diff <= 1.5) {
        if (diff > 0) {
          autoScrollingRef.current = true;
          el.scrollTop = target;
          window.requestAnimationFrame(() => { autoScrollingRef.current = false; });
        }
        return;
      }
      autoScrollingRef.current = true;
      el.scrollTop = el.scrollTop + Math.max(2, diff * 0.32);
      smoothScrollRafRef.current = window.requestAnimationFrame(() => {
        autoScrollingRef.current = false;
        tick();
      });
    };
    smoothScrollRafRef.current = window.requestAnimationFrame(tick);
  };

  useEffect(() => {
    const sessionChanged = prevSessionKeyRef.current !== activeSessionKey;
    const prevCount = prevMsgCountRef.current;
    const hasNewMessage =
      messages.length > prevCount ||
      (lastMsgId !== '' && lastMsgId !== prevLastMsgIdRef.current);
    const isNewUserMessage = hasNewMessage && lastMsg?.senderKind === 'user';

    prevSessionKeyRef.current = activeSessionKey;
    prevMsgCountRef.current = messages.length;
    prevLastMsgIdRef.current = lastMsgId;

    if (sessionChanged || isNewUserMessage) {
      setShowScrollBottom(false);
      scrollFeedToBottom();
      return;
    }
    // 工具调用与流式增量更新期间：仅当用户当前本就在底部附近时才柔顺插值跟随，
    // 绝不在用户查看上方思考/工具流时强行拉回底部。
    if (stickToBottomRef.current && feedRef.current) {
      glideFeedToBottom();
    }
  }, [activeSessionKey, messages.length, lastMsgId, lastMsgStreamSig, lastMsg?.senderKind]);

  useEffect(() => {
    const inner = feedInnerRef.current;
    if (!inner || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (stickToBottomRef.current) glideFeedToBottom();
    });
    ro.observe(inner);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      if (smoothScrollRafRef.current !== null) window.cancelAnimationFrame(smoothScrollRafRef.current);
    };
  }, []);

  const messagesById = useMemo(() => {
    const map: Record<string, DSMessage> = {};
    for (const m of messages) map[m.id] = m;
    return map;
  }, [messages]);

  const jumpToMessage = useCallback((id: string) => {
    const el = document.getElementById(`dsb-msg-${id}`);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setHighlightedMsgId(id);
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => {
      highlightTimerRef.current = null;
      setHighlightedMsgId(null);
    }, 1800);
  }, []);

  const railAnchorSelector = useCallback((id: string) => `#dsb-msg-${CSS.escape(id)}`, []);

  const turnRailItems = useMemo<TurnRailItem[]>(() => {
    const out: TurnRailItem[] = [];
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (!m || m.senderKind !== 'user') continue;
      let answer = '';
      for (let j = i + 1; j < messages.length; j++) {
        const next = messages[j];
        if (!next) continue;
        if (next.senderKind === 'user') break;
        if (next.senderKind === 'bot' && next.content.trim()) {
          answer = next.content;
          break;
        }
      }
      const attCount = (m.attachments ?? []).filter((a) => a.kind !== 'quote').length;
      out.push({
        id: m.id,
        question: m.content,
        attachmentCount: attCount || undefined,
        answerPreview: answer,
        createdAt: m.createdAt,
      });
    }
    return out;
  }, [messages]);

  const focusMainComposer = () => {
    window.setTimeout(() => {
      const ta = composerOuterRef.current?.querySelector('textarea') as HTMLTextAreaElement | null;
      ta?.focus();
    }, 30);
  };

  const selectQuoteTarget = (msg: DSMessage, excerpt?: string) => {
    const cleanExcerpt = (excerpt ?? msg.content).trim();
    if (!cleanExcerpt) return;
    setReplyTarget({
      msgId: msg.id,
      senderName: msg.senderName || (msg.senderKind === 'bot' ? '智能体' : '用户'),
      excerpt: cleanExcerpt,
      isExcerpt: Boolean(excerpt),
    });
    setSelectionPill(null);
    window.getSelection()?.removeAllRanges();
    focusMainComposer();
  };

  const readCurrentFeedSelection = (): SelectionPillState | null => {
    const feed = feedRef.current;
    if (!feed) return null;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    const text = sel.toString().trim();
    if (!text) return null;
    const anchorNode = sel.anchorNode;
    if (!anchorNode) return null;
    const anchorEl = anchorNode instanceof Element ? anchorNode : anchorNode.parentElement;
    if (!anchorEl || !feed.contains(anchorEl)) return null;
    if (anchorEl.closest('input, textarea, .dsb-inline-editor, .dsb-sel-pill')) return null;

    const range = sel.getRangeAt(0);
    const rects = range.getClientRects();
    const rect = rects.length > 0 ? rects[rects.length - 1] : range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return null;

    const msgEl = anchorEl.closest('[data-msg-id]') as HTMLElement | null;
    const msgId = msgEl?.dataset.msgId;
    const senderName = msgEl?.dataset.senderName;

    const pillWidth = 286;
    const left = Math.max(16, Math.min(window.innerWidth - pillWidth - 16, rect.right - pillWidth * 0.4));
    const top = Math.min(window.innerHeight - 54, rect.bottom + 8);
    return { text, msgId, senderName, top, left };
  };

  const handleFeedSelectionCheck = () => {
    window.requestAnimationFrame(() => {
      setSelectionPill(readCurrentFeedSelection());
    });
  };

  const handleQuoteFromSelection = (pill?: SelectionPillState | null) => {
    const target = pill ?? selectionPill ?? readCurrentFeedSelection();
    if (!target || !target.text.trim()) return;
    setReplyTarget({
      msgId: target.msgId,
      senderName: target.senderName || '智能体',
      excerpt: target.text.trim(),
      isExcerpt: true,
    });
    setSelectionPill(null);
    window.getSelection()?.removeAllRanges();
    focusMainComposer();
  };

  const handleSideQuestionFromSelection = (pill?: SelectionPillState | null) => {
    const target = pill ?? selectionPill ?? readCurrentFeedSelection();
    setSelectionPill(null);
    window.getSelection()?.removeAllRanges();
    if (target?.text?.trim()) {
      onOpenSideChat({ text: target.text.trim(), senderName: target.senderName });
    } else {
      onOpenSideChat(null);
    }
  };

  useEffect(() => {
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) {
        setSelectionPill(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === 'l') {
        const cur = readCurrentFeedSelection();
        if (cur) {
          e.preventDefault();
          handleQuoteFromSelection(cur);
        }
      } else if (key === 'e' && !activeGroup) {
        const cur = readCurrentFeedSelection();
        if (cur || feedRef.current?.contains(document.activeElement) || composerOuterRef.current?.contains(document.activeElement)) {
          e.preventDefault();
          handleSideQuestionFromSelection(cur);
        }
      }
    };
    document.addEventListener('selectionchange', onSelectionChange);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange);
      window.removeEventListener('keydown', onKeyDown);
    };
  });

  const startEditMessage = (msg: DSMessage) => {
    setEditingMsgId(msg.id);
    setEditingDraft(msg.content);
  };

  const cancelEditMessage = () => {
    if (editingBusy) return;
    setEditingMsgId(null);
    setEditingDraft('');
  };

  const submitEditMessage = async (msg: DSMessage, regenerate: boolean) => {
    const nextText = editingDraft.trim();
    if (!nextText || !onEditMessage || editingBusy) return;
    setEditingBusy(true);
    try {
      await onEditMessage(msg.id, nextText, regenerate);
      setEditingMsgId(null);
      setEditingDraft('');
    } finally {
      setEditingBusy(false);
    }
  };

  const handleScroll = () => {
    if (autoScrollingRef.current) return;
    const el = feedRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = dist <= 48;
    setShowScrollBottom(dist > 140);
  };

  const copyMessage = async (msg: DSMessage) => {
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(msg.content);
        ok = true;
      } else {
        throw new Error('clipboard unavailable');
      }
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = msg.content;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch {
        ok = false;
      }
    }
    setCopyFeedback({ id: msg.id, ok });
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopyFeedback(null);
    }, 1800);
  };

  const handleImportLocalPaper = useCallback(
    async (
      file: File,
      onProgress: (pct: number) => void,
      signal: AbortSignal,
    ): Promise<{ key: string; title: string; existing?: boolean }> => {
      const res = await api.upload([file], signal, undefined, (ev) => {
        const p = ev.progress;
        if (!p) return;
        if (p.stage === 'upload' && p.total && p.total > 0) {
          onProgress(0.1 + 0.55 * Math.min(1, (p.completed ?? 0) / p.total));
        } else if (p.stage === 'ocr') {
          onProgress(0.75);
        } else if (p.stage === 'saving') {
          onProgress(0.95);
        }
      });
      const first = res.results?.[0];
      if (!first || first.error || !first.document?.key) {
        throw new Error(first?.error || '本地论文导入失败，请确认文件为有效的 PDF 或 EPUB');
      }
      onDocumentsChanged?.();
      return {
        key: first.document.key,
        title: first.document.title || file.name.replace(/\.(pdf|epub)$/i, ''),
        existing: first.existing,
      };
    },
    [onDocumentsChanged],
  );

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
            excerpt: `论文 key=${att.refId ?? ''}（可使用 read_library_paper 读取全文）`,
          };
        }
        return {
          name: att.name,
          kind: att.kind,
          mime: att.mime,
          size: att.size,
          dataUrl: att.kind === 'image' ? att.dataUrl : undefined,
          excerpt:
            att.excerpt ||
            (att.mime
              ? `${att.mime}${att.size ? ` · ${att.size} B` : ''}`
              : att.size
                ? `${att.size} B`
                : undefined),
        };
      });
      if (replyTarget?.excerpt) {
        mapped.unshift({
          name: replyTarget.senderName || '智能体',
          kind: 'quote',
          refId: replyTarget.msgId,
          excerpt: replyTarget.excerpt,
        });
      }
      const effortMap: Record<string, string> = {
        simple: 'low',
        medium: 'medium',
        deep: 'high',
      };
      await onSendMessage(payload.text, {
        replyToMsgId: replyTarget?.msgId,
        replyQuote: replyTarget?.excerpt,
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

  const [cuaPickerOpen, setCuaPickerOpen] = useState(false);
  const [cuaStatus, setCuaStatus] = useState<CuaStatus | null>(null);
  const [cuaWindows, setCuaWindows] = useState<CuaWindowInfo[]>([]);
  const [cuaLoading, setCuaLoading] = useState(false);
  const [cuaCapturingId, setCuaCapturingId] = useState<number | 'auto' | null>(null);
  const [cuaInstalling, setCuaInstalling] = useState(false);
  const [cuaError, setCuaError] = useState<string | null>(null);

  const loadCuaPicker = useCallback(async () => {
    setCuaLoading(true);
    setCuaError(null);
    try {
      const st = await api.getCuaStatus();
      setCuaStatus(st);
      if (st.installed) {
        const res = await api.listCuaWindows();
        const ordered = [
          ...(res.researchWindows ?? []),
          ...(res.windows ?? []).filter((w) => !w.isResearchRelevant),
        ];
        setCuaWindows(ordered.slice(0, 12));
      } else {
        setCuaWindows([]);
      }
    } catch (err) {
      setCuaError(err instanceof Error ? err.message : '读取桌面窗口失败');
    } finally {
      setCuaLoading(false);
    }
  }, []);

  const handleOpenCuaPicker = useCallback(() => {
    setCuaPickerOpen(true);
    void loadCuaPicker();
  }, [loadCuaPicker]);

  const handleInstallCua = useCallback(async () => {
    setCuaInstalling(true);
    setCuaError(null);
    try {
      await api.installCuaDriver();
      await loadCuaPicker();
    } catch (err) {
      setCuaError(err instanceof Error ? err.message : '安装 Cua Driver 失败');
    } finally {
      setCuaInstalling(false);
    }
  }, [loadCuaPicker]);

  const handleCaptureCuaWindow = useCallback(
    async (win?: CuaWindowInfo) => {
      setCuaCapturingId(win ? win.windowId : 'auto');
      setCuaError(null);
      try {
        const res = await api.captureCuaResearch(
          win
            ? { pid: win.pid, windowId: win.windowId, includeScreenshot: true, maxElements: 180 }
            : { includeScreenshot: true, maxElements: 180 },
        );
        const w = res.window;
        const label = w ? `${w.title || w.appName} (${w.appName || `pid:${w.pid}`})` : '桌面科研窗口';
        const excerpt = (res.treeExcerpt || '').trim().slice(0, 3200);
        const draft = [
          `已通过 Cua Driver 无焦点捕获桌面窗口「${label}」（pid=${w?.pid ?? '-'}, windowId=${w?.windowId ?? '-'}${res.snapshotId ? `, snapshot=${res.snapshotId}` : ''}）：`,
          '',
          '```text',
          excerpt || '(未提取到可见文本控件)',
          '```',
          '',
          '请分析以上科研窗口内容；如涉及审稿意见、实验指标、论文或待办，请直接帮我整理并同步到 ReadX 研究工作台或实验日志；如需继续后台操控该窗口，可直接调用 cua_driver。',
        ].join('\n');
        onPrefillDraft?.(draft);
        setCuaPickerOpen(false);
      } catch (err) {
        setCuaError(err instanceof Error ? err.message : '捕获桌面窗口失败');
      } finally {
        setCuaCapturingId(null);
      }
    },
    [onPrefillDraft],
  );

  const composerActions = useMemo<ComposerExtraAction[]>(
    () => [
      {
        id: 'cua-capture',
        label: '捕获桌面科研窗口 (Cua)',
        icon: <Icon name="desk" size={15} />,
        onSelect: handleOpenCuaPicker,
      },
      {
        id: 'new-part',
        label: '开启新段落 (/new-part)',
        icon: <Icon name="filePlus" size={15} />,
        onSelect: () => onNewPart(),
      },
      ...(!activeGroup
        ? [
            {
              id: 'side-chat',
              label: '打开侧边快问 (/side)',
              icon: <Icon name="panel" size={15} />,
              onSelect: () => onOpenSideChat(),
            },
          ]
        : []),
    ],
    [activeGroup, handleOpenCuaPicker, onNewPart, onOpenSideChat],
  );

  const targetName = activeGroup ? activeGroup.name : activeBot?.name ?? 'Chief';

  return (
    <main className="dsb-main">
      <div
        className="dsb-feed"
        ref={feedRef}
        onScroll={() => {
          handleScroll();
          if (selectionPill) setSelectionPill(null);
        }}
        onMouseUp={handleFeedSelectionCheck}
        onKeyUp={handleFeedSelectionCheck}
      >
        <div className="dsb-feed-inner" ref={feedInnerRef}>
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
              const quoteAtt = (msg.attachments ?? []).find((a) => a.kind === 'quote');
              const visibleAtts = (msg.attachments ?? []).filter((a) => a.kind !== 'quote');
              const quotedMsg = (quoteAtt?.refId ? messagesById[quoteAtt.refId] : undefined)
                ?? (msg.replyToMsgId ? messagesById[msg.replyToMsgId] : undefined);
              const quoteAuthor =
                quoteAtt?.name ||
                quotedMsg?.senderName ||
                (quotedMsg?.senderKind === 'bot' ? '智能体' : '用户');
              const quoteText = quoteAtt?.excerpt || quotedMsg?.content || '';
              const quoteTargetId = quoteAtt?.refId || quotedMsg?.id;
              const isEditingThis = editingMsgId === msg.id;
              return (
                <div
                  key={msg.id}
                  id={`dsb-msg-${msg.id}`}
                  data-msg-id={msg.id}
                  data-sender-name="用户"
                  className={highlightedMsgId === msg.id ? 'dsb-msg-highlight' : undefined}
                >
                  {showPartSep && <div className="dsb-part-sep"><span>新段落</span></div>}
                  {showSep && <span className="bt-time">{dayDividerLabel(msg.createdAt)}</span>}
                  <div className="dsb-user-row">
                    {quoteText ? (
                      <button
                        type="button"
                        className="dsb-quote-card"
                        onClick={() => { if (quoteTargetId) jumpToMessage(quoteTargetId); }}
                        title={quoteTargetId ? '定位到被引用的消息' : undefined}
                      >
                        <span className="dsb-quote-author">引用 {quoteAuthor}</span>
                        <span className="dsb-quote-preview">
                          {quoteText.replace(/\s+/g, ' ').slice(0, 110)}
                        </span>
                      </button>
                    ) : null}
                    {visibleAtts.length ? (
                      <div className="dsb-att-chips">
                        {visibleAtts.map((att, ai) => (
                          <span key={ai} className="dsb-att-chip" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            {att.kind === 'image' ? <Icon name="image" size={12} /> : null}
                            <span>{att.name}</span>
                          </span>
                        ))}
                      </div>
                    ) : null}
                    {isEditingThis ? (
                      <div className="dsb-inline-editor">
                        <textarea
                          className="dsb-inline-editor-ta"
                          rows={Math.min(8, Math.max(2, editingDraft.split('\n').length))}
                          value={editingDraft}
                          autoFocus
                          disabled={editingBusy}
                          onChange={(e) => setEditingDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.preventDefault();
                              cancelEditMessage();
                            } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                              e.preventDefault();
                              void submitEditMessage(msg, true);
                            }
                          }}
                        />
                        <div className="dsb-inline-editor-actions">
                          <button
                            type="button"
                            className="dsb-ie-btn"
                            disabled={editingBusy}
                            onClick={cancelEditMessage}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            className="dsb-ie-btn"
                            disabled={editingBusy || !editingDraft.trim()}
                            onClick={() => void submitEditMessage(msg, false)}
                          >
                            仅保存
                          </button>
                          <button
                            type="button"
                            className="dsb-ie-btn is-primary"
                            disabled={editingBusy || !editingDraft.trim()}
                            onClick={() => void submitEditMessage(msg, true)}
                          >
                            {editingBusy ? '发送中…' : '撤回并重发'}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="dsb-user-bubble">
                          {renderUserText(msg.content, botsByName)}
                        </div>
                        <div className={`dsb-user-meta-bar${copyFeedback?.id === msg.id ? ' is-visible' : ''}`}>
                          <span className="dsb-user-meta-time">{formatRelativeAge(msg.createdAt)}</span>
                          <button
                            type="button"
                            className="dsb-user-icon-btn"
                            onClick={() => void copyMessage(msg)}
                            title={copyFeedback?.id === msg.id ? (copyFeedback.ok ? '已复制' : '复制失败') : '复制'}
                            aria-label="复制"
                          >
                            {copyFeedback?.id === msg.id && copyFeedback.ok ? (
                              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
                              </svg>
                            ) : (
                              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                                <rect x="5.5" y="5.5" width="7.5" height="8" rx="1.4" />
                                <path d="M10.5 5.5V3.9A1.4 1.4 0 0 0 9.1 2.5H4.4A1.4 1.4 0 0 0 3 3.9v5.7A1.4 1.4 0 0 0 4.4 11h1.1" />
                              </svg>
                            )}
                          </button>
                          {onEditMessage ? (
                            <button
                              type="button"
                              className="dsb-user-icon-btn"
                              onClick={() => startEditMessage(msg)}
                              title="撤回并编辑重发"
                              aria-label="撤回并编辑重发"
                            >
                              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M5.5 4 2.5 7l3 3" />
                                <path d="M3 7h6.2a3.3 3.3 0 1 1 0 6.6H7" />
                              </svg>
                            </button>
                          ) : null}
                        </div>
                      </>
                    )}
                  </div>
                </div>
              );
            }

            const sender = botsById[msg.senderId ?? ''] ?? activeBot;
            const isGroupChat = activeChat.kind === 'group';
            const isAdmin = Boolean(activeGroup && sender && activeGroup.adminBotId === sender.id);
            const rawTimeline = Array.isArray(msg.timeline) && msg.timeline.length > 0 ? msg.timeline : null;
            // 群聊模式只展示最终结果，不展示思考过程、工具调用与中间进度，工作流明细在侧边栏展开查看
            const timelineSegments = (() => {
              if (!rawTimeline) return null;
              if (!isGroupChat) return rawTimeline;
              const nonInterTexts = rawTimeline.filter(
                (seg) => seg.kind === 'text' && !seg.intermediate && Boolean(seg.text?.trim()),
              );
              if (nonInterTexts.length > 0) return nonInterTexts;
              if (msg.status !== 'streaming') {
                const allTexts = rawTimeline.filter(
                  (seg) => seg.kind === 'text' && Boolean(seg.text?.trim()),
                );
                if (allTexts.length > 0) return [allTexts[allTexts.length - 1]!];
              }
              return [];
            })();
            const lastTextSegIdx = timelineSegments
              ? timelineSegments.reduce((acc, seg, si) => (seg.kind === 'text' ? si : acc), -1)
              : -1;
            const isThinkingOpen = Boolean(openThinkingIds[msg.id]);
            const planWidgets = (msg.widgets ?? []).filter((w) => w.kind === 'execution_plan');
            const otherWidgets = (msg.widgets ?? []).filter((w) => w.kind !== 'execution_plan');
            const hasPendingApproval = Boolean(
              msg.widgets?.some((w) => w.kind === 'approval' && w.status === 'pending'),
            );
            const hasTraceActivity = Boolean(
              (showThinking && msg.thinking) ||
                msg.toolCalls?.length ||
                (rawTimeline && rawTimeline.length > 0),
            );
            const msgShapeIdx = resolveMessageShapeIndex(msg);
            const showReplyBubble =
              Boolean(msg.content) ||
              planWidgets.length > 0 ||
              otherWidgets.length > 0 ||
              Boolean(msg.attachments?.length) ||
              hasPendingApproval ||
              msg.status === 'error';
            const showTimelineTailExtras =
              Boolean(timelineSegments) &&
              lastTextSegIdx < 0 &&
              (planWidgets.length > 0 ||
                otherWidgets.length > 0 ||
                Boolean(msg.attachments?.length) ||
                hasPendingApproval ||
                msg.status === 'error');
            const openSenderWorkflow = () => {
              if (activeGroup && sender && onInspectGroupBot) {
                onInspectGroupBot(activeGroup.id, sender.id);
              }
            };

            const renderMessageFoot = () => (
              <div className="dsb-msg-foot">
                {msg.reactions?.length ? (
                  <div className="dsb-reacts">
                    {msg.reactions.map((r, ri) => {
                      const count = Array.isArray(r.users) ? r.users.length : 1;
                      return (
                        <button
                          key={`${r.emoji}-${ri}`}
                          type="button"
                          className="dsb-react-pill"
                          onClick={() => onReaction(msg.id, r.emoji)}
                        >
                          {r.emoji} {count}
                        </button>
                      );
                    })}
                  </div>
                ) : null}
                <div className={`dsb-msg-tools${copyFeedback?.id === msg.id ? ' is-visible' : ''}`}>
                  <button
                    type="button"
                    onClick={() => void copyMessage(msg)}
                    title="复制全文"
                  >
                    {copyFeedback?.id === msg.id ? (copyFeedback.ok ? '已复制' : '复制失败') : '复制'}
                  </button>
                  <button
                    type="button"
                    onClick={() => selectQuoteTarget(msg)}
                    title="引用整条回复（划选文字可引用局部选段）"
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
            );

            return (
              <div
                key={msg.id}
                id={`dsb-msg-${msg.id}`}
                data-msg-id={msg.id}
                data-sender-name={sender?.name || msg.senderName || '智能体'}
                className={`dsb-bot-turn${highlightedMsgId === msg.id ? ' dsb-msg-highlight' : ''}`}
              >
                {showPartSep && <div className="dsb-part-sep"><span>新段落</span></div>}
                {showSep && <span className="bt-time">{dayDividerLabel(msg.createdAt)}</span>}

                {/* Group speaker header */}
                {activeChat.kind === 'group' && sender ? (
                  <div className="bt-group-name">
                    <button
                      type="button"
                      className="bt-lead"
                      onClick={() => {
                        if (activeGroup && onInspectGroupBot) {
                          onInspectGroupBot(activeGroup.id, sender.id);
                        } else {
                          onSelectChat('bot', scopedBotChatId(activeGroup?.id, sender.id));
                        }
                      }}
                      title={`在侧边展开 ${sender.name} 的工作流`}
                    >
                      <BotMark bot={sender} size={22} badge={false} />
                    </button>
                    <button
                      type="button"
                      className="dsb-group-speaker-name"
                      style={{ color: inkCssText(sender.color) }}
                      onClick={() => {
                        if (activeGroup && onInspectGroupBot) {
                          onInspectGroupBot(activeGroup.id, sender.id);
                        } else {
                          onSelectChat('bot', scopedBotChatId(activeGroup?.id, sender.id));
                        }
                      }}
                      title={`在侧边展开 ${sender.name} 的工作流`}
                    >
                      {sender.name}
                    </button>
                    {isAdmin && <span className="bt-tag">管理员</span>}
                    <span className="bt-group-time">{formatClock(msg.createdAt)}</span>
                  </div>
                ) : null}

                {/* Initial quiet progress line before first reply arrives */}
                {isGroupChat ? (
                  msg.status === 'streaming' &&
                  lastTextSegIdx < 0 &&
                  !msg.content &&
                  !hasPendingApproval &&
                  planWidgets.length === 0 ? (
                    <div className="dsb-bot-msg-row">
                      <div className="dsb-bot-lead-spacer" />
                      <button
                        type="button"
                        className="dsb-group-working-pill"
                        onClick={openSenderWorkflow}
                        title="在侧边展开该成员的完整工作流"
                      >
                        <ThinkingParticleIcon active shapeIndex={msgShapeIdx} />
                        <span>正在处理中 · 点击查看工作流</span>
                      </button>
                    </div>
                  ) : msg.status !== 'streaming' &&
                    lastTextSegIdx < 0 &&
                    !showReplyBubble &&
                    hasTraceActivity ? (
                    <div className="dsb-bot-msg-row">
                      <div className="dsb-bot-lead-spacer" />
                      <button
                        type="button"
                        className="dsb-group-working-pill is-done"
                        onClick={openSenderWorkflow}
                        title="在侧边展开该成员的完整工作流"
                      >
                        <span>已执行步骤 · 点击查看工作流</span>
                      </button>
                    </div>
                  ) : null
                ) : msg.status === 'streaming' && !msg.content && !hasTraceActivity && !hasPendingApproval && planWidgets.length === 0 ? (
                  <div className="dsb-thinking-wrap">
                    <div className="dsb-thinking-toggle" style={{ cursor: 'default' }}>
                      <ThinkingParticleIcon active shapeIndex={1} />
                      <span>正在思考与准备调用工具…</span>
                    </div>
                  </div>
                ) : null}

                {/* 1v1 交错时间线；群聊已在 timelineSegments 中仅保留最终结果 */}
                {timelineSegments ? (
                  <>
                    {timelineSegments.map((seg, si) => {
                      if (seg.kind === 'thinking') {
                        if (!showThinking || !seg.text) return null;
                        const tKey = `${msg.id}:${seg.id}`;
                        const segActive = msg.status === 'streaming' && Boolean(seg.active);
                        const segOpen = Boolean(openThinkingIds[tKey]);
                        const segShape = resolveTimelineThinkingShape(
                          timelineSegments,
                          si,
                          msg.status === 'streaming',
                        );
                        return (
                          <div key={seg.id} className="dsb-thinking-wrap">
                            <button
                              type="button"
                              className="dsb-thinking-toggle"
                              onClick={() =>
                                setOpenThinkingIds((p) => ({
                                  ...p,
                                  [tKey]: !p[tKey],
                                }))
                              }
                            >
                              <ThinkingParticleIcon active={segActive} shapeIndex={segShape} />
                              <span>{segActive ? '继续思考中' : '思考过程'}</span>
                              <span className={`dsb-think-chev ${segOpen ? 'is-open' : ''}`}>›</span>
                            </button>
                            {segOpen && <SmoothThinkingBody text={seg.text} active={segActive} />}
                          </div>
                        );
                      }

                      if (seg.kind === 'tools') {
                        if (!seg.traces?.length) return null;
                        const segRunning =
                          msg.status === 'streaming' &&
                          seg.traces.some((t) => t.status === 'running');
                        return (
                          <ToolActivityGroup
                            key={seg.id}
                            traces={seg.traces}
                            streaming={segRunning}
                          />
                        );
                      }

                      const isLastText = si === lastTextSegIdx;
                      const isActiveStreamSeg =
                        msg.status === 'streaming' && si === timelineSegments.length - 1;
                      return (
                        <div key={seg.id} className="dsb-bot-msg-row">
                          {activeChat.kind === 'group' && <div className="dsb-bot-lead-spacer" />}
                          <div className="dsb-bot-col">
                            <LabBorderBeam
                              active={isActiveStreamSeg}
                              size="sm"
                              borderRadius={16}
                              className="dsb-bubble-beam"
                            >
                              <div
                                className={`bt-bubble ${flatLayout ? 'is-flat' : ''} ${msg.status === 'error' && isLastText ? 'is-error' : ''}`}
                              >
                                {isLastText && planWidgets.length > 0 ? (
                                  <div className="dsb-widgets-stack" style={{ marginBottom: 10 }}>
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

                                <RichMarkdownBody
                                  content={seg.text}
                                  botsByName={botsByName}
                                  streaming={isActiveStreamSeg}
                                />

                                {isLastText && msg.attachments?.length ? (
                                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                                    {msg.attachments.map((att, ai) =>
                                      att.kind === 'image' ? (
                                        <ArtifactImage key={ai} groupId={activeGroup?.id} att={att} />
                                      ) : (
                                        <span key={ai} className="dsb-att-chip" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                                          <Icon name="file" size={13} />
                                          <span>{att.name}</span>
                                        </span>
                                      ),
                                    )}
                                  </div>
                                ) : null}

                                {isLastText && otherWidgets.length > 0 ? (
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
                            {isLastText && msg.status !== 'streaming' ? renderMessageFoot() : null}
                          </div>
                        </div>
                      );
                    })}

                    {/* 尚未产生正文段但已有待审批/卡片/附件时，兜底挂载到当前时间线末尾 */}
                    {showTimelineTailExtras ? (
                      <div className="dsb-bot-msg-row">
                        {activeChat.kind === 'group' && <div className="dsb-bot-lead-spacer" />}
                        <div className="dsb-bot-col">
                          <LabBorderBeam
                            active={msg.status === 'streaming'}
                            size="sm"
                            borderRadius={16}
                            className="dsb-bubble-beam"
                          >
                            <div className={`bt-bubble ${flatLayout ? 'is-flat' : ''} ${msg.status === 'error' ? 'is-error' : ''}`}>
                              {planWidgets.length > 0 ? (
                                <div className="dsb-widgets-stack">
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
                              {msg.status === 'streaming' && hasPendingApproval ? (
                                <div className="dsb-stream-orb-row">
                                  <LabThinkingOrb state="listening" size={20} color="#f59e0b" />
                                  <span className="dsb-stream-orb-text">等待你批准操作…</span>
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
                        </div>
                      </div>
                    ) : null}
                  </>
                ) : (
                  <>
                    {!isGroupChat && showThinking && msg.thinking ? (
                      <div className="dsb-thinking-wrap">
                        <button
                          type="button"
                          className="dsb-thinking-toggle"
                          onClick={() =>
                            setOpenThinkingIds((p) => ({ ...p, [msg.id]: !p[msg.id] }))
                          }
                        >
                          <ThinkingParticleIcon
                            active={msg.status === 'streaming'}
                            shapeIndex={msgShapeIdx}
                          />
                          <span>思考过程</span>
                          {msg.durationMs ? (
                            <span className="dsb-think-ms">
                              {Math.max(1, Math.round(msg.durationMs / 1000))}s
                            </span>
                          ) : null}
                          <span className={`dsb-think-chev ${isThinkingOpen ? 'is-open' : ''}`}>›</span>
                        </button>
                        {isThinkingOpen && (
                          <SmoothThinkingBody text={msg.thinking} active={msg.status === 'streaming'} />
                        )}
                      </div>
                    ) : null}

                    {!isGroupChat && msg.toolCalls?.length ? (
                      <ToolActivityGroup
                        traces={msg.toolCalls}
                        streaming={msg.status === 'streaming'}
                      />
                    ) : null}

                    {showReplyBubble ? (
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

                              {msg.status === 'streaming' && !msg.content && hasPendingApproval ? (
                                <div className="dsb-stream-orb-row">
                                  <LabThinkingOrb state="listening" size={20} color="#f59e0b" />
                                  <span className="dsb-stream-orb-text">等待你批准操作…</span>
                                </div>
                              ) : msg.content ? (
                                <RichMarkdownBody
                                  content={msg.content}
                                  botsByName={botsByName}
                                  streaming={msg.status === 'streaming'}
                                />
                              ) : null}

                              {msg.attachments?.length ? (
                                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                                  {msg.attachments.map((att, ai) =>
                                    att.kind === 'image' ? (
                                      <ArtifactImage key={ai} groupId={activeGroup?.id} att={att} />
                                    ) : (
                                      <span key={ai} className="dsb-att-chip" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                                        <Icon name="file" size={13} />
                                        <span>{att.name}</span>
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
                          {renderMessageFoot()}
                        </div>
                      </div>
                    ) : null}
                  </>
                )}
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
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <Icon name="lightbulb" size={13} />
                        <span>只构思高价值创新点（含查重 + 审稿预审）</span>
                      </span>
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
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <Icon name="lightning" size={13} />
                        <span>找创新点 + 本地仓库真跑 + 写初稿</span>
                      </span>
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
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <Icon name="book" size={13} />
                        <span>痛点调研 + 创新点 + 预注册实验方案</span>
                      </span>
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

          {activeChat.kind === 'bot' && activeChat.id === 'butler' && messages.length <= 1 && (
            <div className="dsb-starter-pills" style={{ marginTop: 12, paddingLeft: 4 }}>
              <button
                type="button"
                className="dsb-starter-pill"
                onClick={() =>
                  onPrefillDraft?.(
                    '帮我同步并检查所有已接入邮箱的最新未读邮件，挑出 arXiv 每日推送、审稿/返修通知或带 PDF 的学术邮件，汇总给我并把关键事项转入研究工作台待办。',
                  )
                }
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <Icon name="mail" size={13} />
                  <span>巡检未读邮件并转工作台待办</span>
                </span>
              </button>
              <button
                type="button"
                className="dsb-starter-pill"
                onClick={() =>
                  onPrefillDraft?.(
                    '查看我收件箱里最近的 arXiv 推送和 PDF 论文附件，帮我筛选最值得读的论文并一键导入 ReadX 文献库。',
                  )
                }
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <Icon name="file" size={13} />
                  <span>邮件 arXiv / PDF 一键入文献库</span>
                </span>
              </button>
              <button
                type="button"
                className="dsb-starter-pill"
                onClick={() =>
                  onPrefillDraft?.(
                    '盘点一下我当前的研究工作台待办、文献库在读论文、LaTeX 项目编译状态与各科研课题群进度，给我一份今日研究行动建议。',
                  )
                }
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <Icon name="compass" size={13} />
                  <span>全域进度盘点与今日规划</span>
                </span>
              </button>
              <button
                type="button"
                className="dsb-starter-pill"
                onClick={() =>
                  onPrefillDraft?.('请在 45 分钟后通过桌面通知和灵动岛提醒我：检查论文返修实验结果与邮箱回复。')
                }
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <Icon name="clock" size={13} />
                  <span>设置后台定时桌面提醒</span>
                </span>
              </button>
              <button
                type="button"
                className="dsb-starter-pill"
                onClick={() =>
                  onPrefillDraft?.(
                    '请调用 cua_driver 无焦点捕获我后台打开的科研窗口（浏览器里的 OpenReview / WandB / 论文页，或 IDE / Zotero / 终端），提取关键信息并同步整理到 ReadX 研究工作台。',
                  )
                }
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <Icon name="eye" size={13} />
                  <span>感知后台科研窗口（Cua）</span>
                </span>
              </button>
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

      <ConversationTurnRail
        items={turnRailItems}
        scrollContainerRef={feedRef}
        anchorSelector={railAnchorSelector}
        onJump={jumpToMessage}
        className="is-lab-stage"
      />

      {selectionPill ? (
        <div
          className="dsb-sel-pill"
          style={{ top: selectionPill.top, left: selectionPill.left }}
          onMouseDown={(e) => e.preventDefault()}
        >
          <button type="button" onClick={() => handleQuoteFromSelection(selectionPill)}>
            <span>Quote</span>
            <kbd>Ctrl+L</kbd>
          </button>
          {!activeGroup ? (
            <>
              <span className="dsb-sel-sep" />
              <button type="button" onClick={() => handleSideQuestionFromSelection(selectionPill)}>
                <span>Side Question</span>
                <kbd>Ctrl+E</kbd>
              </button>
            </>
          ) : null}
        </div>
      ) : null}

      {/* Bottom Composer Capsule */}
      <div className="dsb-composer-outer" ref={composerOuterRef}>
        {cuaPickerOpen && (
          <div className="dsb-cua-bar" role="region" aria-label="Cua 桌面科研窗口捕获">
            <div className="dsb-cua-bar-head">
              <div className="dsb-cua-bar-title">
                <span className={`dsb-cua-dot${cuaStatus?.installed ? ' is-ready' : ''}`} />
                <span>Cua 桌面科研捕获</span>
                {cuaStatus?.version && (
                  <span className="dsb-cua-ver">{cuaStatus.version.replace(/^cua-driver\s*/i, 'v')}</span>
                )}
              </div>
              <div className="dsb-cua-bar-actions">
                {cuaStatus?.installed && (
                  <>
                    <button
                      type="button"
                      className="dsb-cua-btn is-primary"
                      disabled={cuaCapturingId !== null}
                      onClick={() => void handleCaptureCuaWindow()}
                    >
                      {cuaCapturingId === 'auto' ? '捕获中…' : '自动捕获'}
                    </button>
                    <button
                      type="button"
                      className="dsb-cua-btn"
                      disabled={cuaLoading}
                      onClick={() => void loadCuaPicker()}
                    >
                      刷新
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="dsb-reply-bar-close"
                  onClick={() => setCuaPickerOpen(false)}
                  title="关闭"
                >
                  ×
                </button>
              </div>
            </div>
            {cuaError && <div className="dsb-cua-error">{cuaError}</div>}
            {!cuaLoading && cuaStatus && !cuaStatus.installed ? (
              <div className="dsb-cua-empty">
                <span>未检测到 Cua Driver</span>
                <button
                  type="button"
                  className="dsb-cua-btn is-primary"
                  disabled={cuaInstalling}
                  onClick={() => void handleInstallCua()}
                >
                  {cuaInstalling ? '下载安装中…' : '安装 Cua Driver'}
                </button>
              </div>
            ) : cuaLoading ? (
              <div className="dsb-cua-empty">正在扫描桌面窗口…</div>
            ) : cuaWindows.length === 0 ? (
              <div className="dsb-cua-empty">未发现外部窗口</div>
            ) : (
              <div className="dsb-cua-list">
                {cuaWindows.map((win) => {
                  const catLabel =
                    win.researchCategory === 'experiment'
                      ? '实验'
                      : win.researchCategory === 'paper'
                        ? '文献'
                        : win.researchCategory === 'writing'
                          ? '写作'
                          : win.researchCategory === 'ide'
                            ? 'IDE'
                            : win.researchCategory === 'terminal'
                              ? '终端'
                              : win.researchCategory === 'browser'
                                ? '浏览器'
                                : '窗口';
                  return (
                    <button
                      key={`${win.pid}-${win.windowId}`}
                      type="button"
                      className="dsb-cua-item"
                      disabled={cuaCapturingId !== null}
                      onClick={() => void handleCaptureCuaWindow(win)}
                      title={`${win.title} (${win.appName})`}
                    >
                      <span className={`dsb-cua-tag${win.isResearchRelevant ? ' is-research' : ''}`}>
                        {catLabel}
                      </span>
                      <span className="dsb-cua-win-title">{win.title}</span>
                      <span className="dsb-cua-win-app">
                        {cuaCapturingId === win.windowId ? '捕获中…' : win.appName}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
        {replyTarget && (
          <div className="dsb-reply-bar">
            <div className="dsb-reply-bar-body">
              <span className="dsb-reply-bar-tag">
                引用 {replyTarget.senderName}{replyTarget.isExcerpt ? ' 选段' : ''}
              </span>
              <span className="dsb-reply-bar-text">
                {replyTarget.excerpt.replace(/\s+/g, ' ').slice(0, 110)}
              </span>
            </div>
            <button type="button" className="dsb-reply-bar-close" onClick={() => setReplyTarget(null)} title="取消引用">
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
            slashCommands={slashCommands}
            models={composerModels}
            selectedModel={composerSelectedModel}
            onModelSelect={(nextModel) => {
              if (!composerTargetBot) return;
              if (nextModel === (composerTargetBot.modelRef || '')) return;
              void onUpdateBotModel?.(composerTargetBot.id, nextModel);
            }}
            documents={composerDocuments}
            onImportLocalPaper={handleImportLocalPaper}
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
