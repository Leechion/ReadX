import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  DocumentSummary,
  DSGroup,
  DSMessage,
  DSMessageAttachment,
  DSRosterSnapshot,
  ResearchBot,
} from '@cbct/shared';
import { BotMark } from './CharacterMark';
import { ToolActivityGroup } from './DeepViewRenderer';
import { RichMarkdownBody } from './ConversationStage';
import { Icon } from '../../ui/Icon';
import { api } from '../../../api/client';
import {
  ThinkingParticleIcon,
  inferShapeForThinkingText,
  inferShapeForTraces,
} from './thinking-particles/ThinkingParticles';
import { scopedBotChatId } from './useResearchBotStore';
import { useSlashCommands, useSlashMenuController } from './useSlashCommands';
import { SlashCommandMenu } from './SlashCommandMenu';

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
    reader.readAsText(file);
  });
}

const TEXT_FILE_EXT_RE = /\.(txt|md|markdown|json|yaml|yml|toml|csv|tsv|tex|bib|py|ts|tsx|js|jsx|rs|c|cc|cpp|h|hpp|sh|log|ini|cfg|xml|html|css|sql)$/i;
const LOCAL_PUB_EXT_RE = /\.(pdf|epub)$/i;

async function fileToAttachment(
  file: File,
  onDocumentsChanged?: () => void,
): Promise<DSMessageAttachment> {
  if (
    LOCAL_PUB_EXT_RE.test(file.name) ||
    file.type === 'application/pdf' ||
    file.type === 'application/epub+zip'
  ) {
    const res = await api.upload([file]);
    const first = res.results?.[0];
    if (first?.document?.key && !first.error) {
      onDocumentsChanged?.();
      return {
        name: first.document.title || file.name.replace(LOCAL_PUB_EXT_RE, ''),
        kind: 'paper',
        refId: first.document.key,
        excerpt: `论文 key=${first.document.key}（可使用 read_library_paper 读取全文）`,
      };
    }
    throw new Error(first?.error || `导入本地论文失败：${file.name}`);
  }
  const isImage = file.type.startsWith('image/');
  if (isImage) {
    const dataUrl = await readFileAsDataUrl(file);
    return {
      name: file.name || `image-${Date.now()}.png`,
      kind: 'image',
      mime: file.type || 'image/png',
      size: file.size,
      dataUrl,
      excerpt: `${file.type || 'image/png'} · ${file.size} B`,
    };
  }
  let excerpt = file.type ? `${file.type} · ${file.size} B` : `${file.size} B`;
  if (
    file.size > 0 &&
    file.size <= 256 * 1024 &&
    (file.type.startsWith('text/') || TEXT_FILE_EXT_RE.test(file.name))
  ) {
    try {
      const txt = (await readFileAsText(file)).trim();
      if (txt) {
        excerpt = txt.length > 3500 ? `${txt.slice(0, 3500)}\n…(已截断)` : txt;
      }
    } catch {
      /* keep metadata excerpt */
    }
  }
  return {
    name: file.name || 'attachment',
    kind: 'file',
    mime: file.type || 'application/octet-stream',
    size: file.size,
    excerpt,
  };
}

export interface GroupBotWorkflowSheetProps {
  group: DSGroup;
  bot: ResearchBot;
  groupMembers: ResearchBot[];
  snapshot: DSRosterSnapshot;
  groupMessages: DSMessage[];
  scopedMessages: DSMessage[];
  documents?: DocumentSummary[];
  onDocumentsChanged?: () => void;
  width: number;
  onResizeWidth: (next: number) => void;
  onSelectBot: (botId: string) => void;
  onOpenDirectChat: (botId: string) => void;
  onSendMessage: (text: string, attachments?: DSMessageAttachment[]) => Promise<void>;
  onStopBot: () => Promise<void>;
  onAnswerWidget: (msgId: string, widgetId: string, answer: string) => Promise<void>;
  onClose: () => void;
}

export function GroupBotWorkflowSheet({
  group,
  bot,
  groupMembers,
  snapshot,
  groupMessages,
  scopedMessages,
  documents = [],
  onDocumentsChanged,
  width,
  onResizeWidth,
  onSelectBot,
  onOpenDirectChat,
  onSendMessage,
  onStopBot,
  onAnswerWidget,
  onClose,
}: GroupBotWorkflowSheetProps) {
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<DSMessageAttachment[]>([]);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [docsSubOpen, setDocsSubOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [openThinking, setOpenThinking] = useState<Record<string, boolean>>({});
  const logRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const composerWrapRef = useRef<HTMLDivElement | null>(null);
  const attachWrapRef = useRef<HTMLDivElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const slashCommands = useSlashCommands({
    botMcpServerIds: bot.mcpServerIds,
    botSkillIds: bot.skillIds,
  });

  const slashMenu = useSlashMenuController({
    commands: slashCommands,
    value: draft,
    setValue: setDraft,
    textareaRef: inputRef,
  });

  useEffect(() => {
    slashMenu.close();
  }, [bot.id, slashMenu.close]);

  useEffect(() => {
    if (!slashMenu.open) return;
    const onDown = (e: MouseEvent) => {
      if (composerWrapRef.current && !composerWrapRef.current.contains(e.target as Node)) {
        slashMenu.close();
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [slashMenu.open, slashMenu.close]);

  useEffect(() => {
    if (!attachMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (attachWrapRef.current && !attachWrapRef.current.contains(e.target as Node)) {
        setAttachMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAttachMenuOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [attachMenuOpen]);

  const paperInputRef = useRef<HTMLInputElement>(null);

  const appendFiles = async (files: FileList | File[]) => {
    const arr = Array.from(files);
    if (arr.length === 0) return;
    const built = await Promise.all(arr.map((f) => fileToAttachment(f, onDocumentsChanged)));
    setAttachments((prev) => [...prev, ...built]);
  };

  const togglePaperAttachment = (doc: DocumentSummary) => {
    setAttachments((prev) => {
      const exists = prev.some((a) => a.kind === 'paper' && a.refId === doc.key);
      if (exists) {
        return prev.filter((a) => !(a.kind === 'paper' && a.refId === doc.key));
      }
      return [
        ...prev,
        {
          name: doc.title || doc.key,
          kind: 'paper',
          refId: doc.key,
          excerpt: `论文 key=${doc.key}（可使用 readx_read_paper 读取全文）`,
        },
      ];
    });
  };

  const scopedId = scopedBotChatId(group.id, bot.id);

  const botsByName = useMemo<Record<string, ResearchBot>>(() => {
    const map: Record<string, ResearchBot> = {};
    for (const b of snapshot.bots ?? []) {
      map[b.name.toLowerCase()] = b;
      map[b.id.toLowerCase()] = b;
    }
    return map;
  }, [snapshot.bots]);

  // Live activities & works for this bot inside this group
  const activeActs = useMemo(
    () =>
      (snapshot.activities ?? []).filter(
        (a) => a.botId === bot.id && (a.roomId === group.id || a.chatId === scopedId || a.chatId === group.id),
      ),
    [snapshot.activities, bot.id, group.id, scopedId],
  );
  const workingAct = activeActs.find((a) => a.state === 'work');
  const askAct = activeActs.find((a) => a.state === 'ask');

  const botWorks = useMemo(
    () =>
      (snapshot.works ?? []).filter(
        (w) => w.botId === bot.id && w.roomId === group.id,
      ),
    [snapshot.works, bot.id, group.id],
  );

  const isWorking = Boolean(
    workingAct || botWorks.some((w) => w.status === 'working'),
  );
  const statusLabel = isWorking
    ? '工作中'
    : askAct || botWorks.some((w) => w.status === 'paused')
      ? '待确认'
      : botWorks.some((w) => w.status === 'done')
        ? '已完成'
        : '待命';
  const statusTone = isWorking
    ? 'working'
    : askAct || botWorks.some((w) => w.status === 'paused')
      ? 'paused'
      : botWorks.some((w) => w.status === 'done')
        ? 'done'
        : 'idle';

  // Merge group-posted bot turns + scoped side-channel turns chronologically.
  // When a bot's detailed workflow ran in scopedMessages (with workId / full traces),
  // suppress duplicate plain group ack/summary echoes that share the same workId or identical text.
  type WorkflowEntry = {
    source: 'group' | 'scoped' | 'work';
    msg: DSMessage;
  };
  const entries = useMemo<WorkflowEntry[]>(() => {
    const seen = new Set<string>();
    const scopedWorkIds = new Set<string>();
    const scopedContents = new Set<string>();
    const list: WorkflowEntry[] = [];

    for (const m of scopedMessages) {
      if (m.senderKind !== 'system' && !seen.has(m.id)) {
        seen.add(m.id);
        if (m.workId) scopedWorkIds.add(m.workId);
        const trimmed = (m.content || '').trim();
        if (trimmed) scopedContents.add(trimmed);
        list.push({
          source: m.senderKind === 'bot' && m.workId ? 'work' : 'scoped',
          msg: m,
        });
      }
    }
    for (const m of groupMessages) {
      if (m.senderKind === 'bot' && m.senderId === bot.id && !seen.has(m.id)) {
        const trimmed = (m.content || '').trim();
        const isDupByWork = Boolean(m.workId && scopedWorkIds.has(m.workId));
        const isDupByContent = Boolean(trimmed && scopedContents.has(trimmed));
        if (isDupByWork || isDupByContent) continue;
        seen.add(m.id);
        list.push({ source: 'group', msg: m });
      }
    }
    list.sort((a, b) => (a.msg.createdAt || '').localeCompare(b.msg.createdAt || ''));
    return list;
  }, [groupMessages, scopedMessages, bot.id]);

  // Auto-scroll to bottom when new entries or streaming content arrive
  const tailKey = entries.length
    ? `${entries[entries.length - 1]!.msg.id}:${entries[entries.length - 1]!.msg.content.length}:${entries[entries.length - 1]!.msg.toolCalls?.length ?? 0}:${entries[entries.length - 1]!.msg.timeline?.length ?? 0}`
    : '';
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [bot.id, tailKey]);

  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    const onMove = (ev: PointerEvent) => {
      const maxW = Math.min(720, Math.round(window.innerWidth * 0.54));
      const next = Math.max(340, Math.min(maxW, startW + (startX - ev.clientX)));
      onResizeWidth(next);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const handleSend = async () => {
    const text = draft.trim() || (attachments.length > 0 ? '请查看附件' : '');
    if (!text || sending) return;
    const outgoingAtts = attachments.length > 0 ? [...attachments] : undefined;
    slashMenu.close();
    setDraft('');
    setAttachments([]);
    setAttachMenuOpen(false);
    setSending(true);
    try {
      await onSendMessage(text, outgoingAtts);
    } finally {
      setSending(false);
      window.setTimeout(() => inputRef.current?.focus(), 20);
    }
  };

  const handleStop = async () => {
    if (stopping) return;
    setStopping(true);
    try {
      await onStopBot();
    } finally {
      setStopping(false);
    }
  };

  return (
    <aside
      className="dsb-side-drawer dsb-wf-drawer"
      style={{ width: `${width}px` }}
      aria-label={`${bot.name} 工作流明细`}
    >
      <div
        className="dsb-wf-resize-handle"
        onPointerDown={startResize}
        title="拖拽调整工作流面板宽度"
      />

      <div className="dsb-side-drawer-head dsb-wf-head">
        <div className="dsb-side-drawer-title">
          <BotMark bot={bot} size={24} badge={false} state={isWorking ? 'work' : 'idle'} />
          <div className="dsb-wf-title-stack">
            <div className="dsb-wf-title-row">
              <span>{bot.name}</span>
              {bot.role ? <span className="bt-tag">{bot.role}</span> : null}
              <span className={`dsb-member-state-pill is-${statusTone}`}>
                <span>{statusLabel}</span>
              </span>
            </div>
          </div>
        </div>
        <div className="dsb-side-drawer-head-acts">
          {isWorking ? (
            <button
              type="button"
              className="dsb-side-head-btn is-danger"
              disabled={stopping}
              onClick={() => void handleStop()}
              title="停止该成员当前任务"
            >
              {stopping ? '停止中…' : '停止'}
            </button>
          ) : null}
          <button
            type="button"
            className="dsb-side-head-btn"
            onClick={() => onOpenDirectChat(bot.id)}
            title={`打开与 ${bot.name} 的独立私聊`}
          >
            单独私聊
          </button>
          <button
            type="button"
            className="bt-icon-btn"
            onClick={onClose}
            aria-label="关闭工作流侧栏"
          >
            ×
          </button>
        </div>
      </div>

      {/* Group Member Quick-Switch Strip */}
      {groupMembers.length > 1 ? (
        <div className="dsb-wf-members-bar" role="tablist" aria-label="切换课题组成员工作流">
          {groupMembers.map((m) => {
            const active = m.id === bot.id;
            const mWorking = (snapshot.activities ?? []).some(
              (a) => a.botId === m.id && a.roomId === group.id && a.state === 'work',
            );
            return (
              <button
                key={m.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`dsb-wf-member-chip${active ? ' is-active' : ''}`}
                onClick={() => onSelectBot(m.id)}
                title={`${m.name}${m.role ? ` · ${m.role}` : ''}`}
              >
                <BotMark bot={m} size={18} badge={false} state={mWorking ? 'work' : 'idle'} />
                <span>{m.name}</span>
                {mWorking ? <span className="dsb-wf-member-live-dot" aria-hidden="true" /> : null}
              </button>
            );
          })}
        </div>
      ) : null}

      {/* Live Working Indicator / Assigned Works Summary */}
      {workingAct ? (
        <div className="dsb-wf-live-banner">
          <ThinkingParticleIcon
            active
            shapeIndex={inferShapeForThinkingText(workingAct.doing, false, false)}
          />
          <span className="dsb-wf-live-text">{workingAct.doing || '正在执行任务…'}</span>
        </div>
      ) : null}

      {botWorks.length > 0 ? (
        <div className="dsb-wf-works-strip">
          {botWorks.slice(0, 3).map((w) => (
            <div key={w.workId} className={`dsb-wf-work-item is-${w.status}`}>
              <span className="dsb-wf-work-dot" aria-hidden="true" />
              <span className="dsb-wf-work-goal" title={w.goal}>
                {w.goal}
              </span>
              <span className="dsb-wf-work-status">
                {w.status === 'working'
                  ? '进行中'
                  : w.status === 'done'
                    ? '已完成'
                    : w.status === 'paused'
                      ? '待确认'
                      : w.status === 'queued'
                        ? '排队'
                        : w.status}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {/* Chronological Workflow Log */}
      <div className="dsb-side-drawer-log dsb-wf-log" ref={logRef}>
        {entries.length === 0 ? (
          <div className="dsb-side-drawer-empty">
            <BotMark bot={bot} size={36} badge={false} />
            <div style={{ marginTop: 8 }}>
              {bot.name} 在当前课题群暂无工作明细
            </div>
            <div style={{ marginTop: 4, opacity: 0.72, fontSize: 12 }}>
              可在下方直接向 {bot.name} 追问或微调执行方向，不打断左侧群聊
            </div>
          </div>
        ) : (
          entries.map(({ source, msg }) => {
            if (msg.senderKind === 'user') {
              return (
                <div key={msg.id} className="dsb-wf-user-row">
                  <div className="dsb-user-bubble dsb-wf-user-bubble">
                    {msg.attachments && msg.attachments.length > 0 ? (
                      <div className="dsb-wf-msg-atts">
                        {msg.attachments.map((att, ai) =>
                          att.kind === 'image' && att.dataUrl ? (
                            <img
                              key={ai}
                              src={att.dataUrl}
                              alt={att.name}
                              className="dsb-wf-msg-att-img"
                            />
                          ) : (
                            <span key={ai} className="dsb-wf-msg-att-chip">
                              <Icon name={att.kind === 'paper' ? 'book' : 'file'} size={12} />
                              <span>{att.name}</span>
                            </span>
                          ),
                        )}
                      </div>
                    ) : null}
                    {msg.content}
                  </div>
                  <span className="dsb-wf-meta-time">{formatTime(msg.createdAt)}</span>
                </div>
              );
            }

            const timeline = Array.isArray(msg.timeline) && msg.timeline.length > 0 ? msg.timeline : null;
            const hasTools = Boolean(msg.toolCalls && msg.toolCalls.length > 0);
            const hasThinking = Boolean(msg.thinking && msg.thinking.trim());
            const widgets = Array.isArray(msg.widgets) ? msg.widgets : [];

            return (
              <div key={msg.id} className="dsb-wf-turn">
                <div className="dsb-wf-turn-meta">
                  <span className={`dsb-wf-source-tag is-${source}`}>
                    {source === 'work' ? '工作流明细' : source === 'group' ? '群内工作' : '侧边跟进'}
                  </span>
                  <span className="dsb-wf-meta-time">{formatTime(msg.createdAt)}</span>
                </div>

                {msg.status === 'streaming' && !msg.content && !hasTools && !hasThinking && !timeline ? (
                  <div className="dsb-thinking-toggle" style={{ cursor: 'default' }}>
                    <ThinkingParticleIcon active shapeIndex={1} />
                    <span>正在思考与准备调用工具…</span>
                  </div>
                ) : null}

                {timeline ? (
                  timeline.map((seg) => {
                    if (seg.kind === 'thinking') {
                      if (!seg.text?.trim()) return null;
                      const tKey = `${msg.id}:${seg.id}`;
                      const opened = Boolean(openThinking[tKey]);
                      const segActive = msg.status === 'streaming' && Boolean(seg.active);
                      return (
                        <div key={seg.id} className="dsb-thinking-wrap">
                          <button
                            type="button"
                            className="dsb-thinking-toggle"
                            onClick={() =>
                              setOpenThinking((prev) => ({ ...prev, [tKey]: !prev[tKey] }))
                            }
                          >
                            <ThinkingParticleIcon
                              active={segActive}
                              shapeIndex={inferShapeForThinkingText(seg.text, false, false)}
                            />
                            <span>{segActive ? '思考中' : '思考过程'}</span>
                            <span className={`dsb-think-chev ${opened ? 'is-open' : ''}`}>›</span>
                          </button>
                          {opened ? <div className="dsb-thinking-body">{seg.text}</div> : null}
                        </div>
                      );
                    }
                    if (seg.kind === 'tools' && seg.traces && seg.traces.length > 0) {
                      return (
                        <ToolActivityGroup
                          key={seg.id}
                          traces={seg.traces}
                          streaming={msg.status === 'streaming'}
                        />
                      );
                    }
                    if (seg.kind === 'text' && seg.text?.trim()) {
                      return (
                        <div key={seg.id} className="dsb-wf-md">
                          <RichMarkdownBody
                            content={seg.text}
                            botsByName={botsByName}
                            streaming={msg.status === 'streaming' && !seg.intermediate}
                          />
                        </div>
                      );
                    }
                    return null;
                  })
                ) : (
                  <>
                    {hasThinking ? (
                      <div className="dsb-thinking-wrap">
                        <button
                          type="button"
                          className="dsb-thinking-toggle"
                          onClick={() =>
                            setOpenThinking((prev) => ({ ...prev, [msg.id]: !prev[msg.id] }))
                          }
                        >
                          <ThinkingParticleIcon
                            active={msg.status === 'streaming' && !msg.content}
                            shapeIndex={
                              hasTools
                                ? inferShapeForTraces(msg.toolCalls)
                                : inferShapeForThinkingText(msg.thinking, false, Boolean(msg.content))
                            }
                          />
                          <span>思考过程</span>
                          <span className={`dsb-think-chev ${openThinking[msg.id] ? 'is-open' : ''}`}>›</span>
                        </button>
                        {openThinking[msg.id] ? (
                          <div className="dsb-thinking-body">{msg.thinking}</div>
                        ) : null}
                      </div>
                    ) : null}
                    {hasTools ? (
                      <ToolActivityGroup traces={msg.toolCalls!} streaming={msg.status === 'streaming'} />
                    ) : null}
                    {msg.content?.trim() ? (
                      <div className="dsb-wf-md">
                        <RichMarkdownBody
                          content={msg.content}
                          botsByName={botsByName}
                          streaming={msg.status === 'streaming'}
                        />
                      </div>
                    ) : null}
                  </>
                )}

                {widgets.length > 0 ? (
                  <div className="dsb-wf-widgets">
                    {widgets.map((w) => {
                      const answered = Boolean(w.answer && w.answer.trim());
                      return (
                        <div key={w.id} className="dsb-wf-widget-card">
                          <div className="dsb-wf-widget-title">{w.title || w.prompt}</div>
                          {w.prompt && w.title ? (
                            <div className="dsb-wf-widget-prompt">{w.prompt}</div>
                          ) : null}
                          {answered ? (
                            <div className="dsb-wf-widget-done">已处理：{w.answer}</div>
                          ) : w.options && w.options.length > 0 ? (
                            <div className="dsb-wf-widget-opts">
                              {w.options.map((opt) => (
                                <button
                                  key={opt.id}
                                  type="button"
                                  className="dsb-wf-widget-btn"
                                  onClick={() => void onAnswerWidget(msg.id, w.id, opt.id || opt.label)}
                                >
                                  {opt.label}
                                </button>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      {/* Bottom Auxiliary Steering Input */}
      <div className="dsb-side-drawer-foot dsb-wf-foot">
        <input
          ref={imageInputRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files?.length) void appendFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <input
          ref={paperInputRef}
          type="file"
          accept=".pdf,.epub,application/pdf,application/epub+zip"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files?.length) void appendFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files?.length) void appendFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <div
          ref={composerWrapRef}
          className={`dsb-wf-composer-wrap${dragOver ? ' is-drag-over' : ''}`}
          style={{ position: 'relative' }}
          onDragOver={(e) => {
            e.preventDefault();
            if (!dragOver) setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            if (e.dataTransfer?.files?.length) {
              void appendFiles(e.dataTransfer.files);
            }
          }}
        >
          {slashMenu.open ? (
            <SlashCommandMenu
              items={slashMenu.candidates}
              activeIndex={slashMenu.activeIndex}
              tab={slashMenu.tab}
              onTabChange={slashMenu.setTab}
              onSelect={slashMenu.selectItem}
              onHoverIndex={slashMenu.setActiveIndex}
              inline
              compact
            />
          ) : null}
          {attachments.length > 0 ? (
            <div className="dsb-wf-att-strip">
              {attachments.map((att, idx) => (
                <span key={`${att.name}-${idx}`} className="dsb-wf-att-chip" title={att.name}>
                  {att.kind === 'image' && att.dataUrl ? (
                    <img src={att.dataUrl} alt={att.name} className="dsb-wf-att-thumb" />
                  ) : (
                    <Icon name={att.kind === 'paper' ? 'book' : 'file'} size={12} />
                  )}
                  <span className="dsb-wf-att-name">{att.name}</span>
                  <button
                    type="button"
                    className="dsb-wf-att-rm"
                    aria-label={`移除附件 ${att.name}`}
                    onClick={() =>
                      setAttachments((prev) => prev.filter((_, i) => i !== idx))
                    }
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          ) : null}
          <div className="dsb-wf-composer">
            <div className="dsb-wf-attach-wrap" ref={attachWrapRef}>
              <button
                type="button"
                className={`dsb-wf-attach-btn${attachMenuOpen ? ' is-open' : ''}`}
                disabled={sending}
                aria-label="添加附件"
                aria-expanded={attachMenuOpen}
                title="添加图片、文件或引用文献"
                onClick={() => setAttachMenuOpen((v) => !v)}
              >
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7">
                  <path d="M8 3.2v9.6M3.2 8h9.6" strokeLinecap="round" />
                </svg>
              </button>
              {attachMenuOpen ? (
                <div className="bt-menu dsb-wf-attach-menu" role="menu" aria-label="添加附件">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAttachMenuOpen(false);
                      paperInputRef.current?.click();
                    }}
                  >
                    <span className="dsb-wf-attach-item-l">
                      <Icon name="book" size={14} />
                      <span>导入本地论文 (PDF / EPUB)</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAttachMenuOpen(false);
                      imageInputRef.current?.click();
                    }}
                  >
                    <span className="dsb-wf-attach-item-l">
                      <Icon name="image" size={14} />
                      <span>上传图片</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAttachMenuOpen(false);
                      fileInputRef.current?.click();
                    }}
                  >
                    <span className="dsb-wf-attach-item-l">
                      <Icon name="file" size={14} />
                      <span>上传文件</span>
                    </span>
                  </button>
                  {documents.length > 0 ? (
                    <>
                      <div className="bt-menu-sep" />
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => setDocsSubOpen((v) => !v)}
                      >
                        <span className="dsb-wf-attach-item-l">
                          <Icon name="book" size={14} />
                          <span>引用 ReadX 文献库 ({documents.length})</span>
                        </span>
                        <span style={{ opacity: 0.6 }}>{docsSubOpen ? '▾' : '▸'}</span>
                      </button>
                      {docsSubOpen ? (
                        <div className="dsb-wf-attach-docs">
                          {documents.map((doc) => {
                            const selected = attachments.some(
                              (a) => a.kind === 'paper' && a.refId === doc.key,
                            );
                            return (
                              <button
                                key={doc.key}
                                type="button"
                                className={`dsb-wf-attach-doc-item${selected ? ' is-selected' : ''}`}
                                onClick={() => togglePaperAttachment(doc)}
                                title={doc.title || doc.key}
                              >
                                <span className="dsb-wf-attach-doc-name">
                                  {doc.title || doc.key}
                                </span>
                                {selected ? <span className="dsb-wf-attach-doc-check">✓</span> : null}
                              </button>
                            );
                          })}
                        </div>
                      ) : null}
                    </>
                  ) : null}
                </div>
              ) : null}
            </div>
            <textarea
              ref={inputRef}
              rows={2}
              value={draft}
              disabled={sending}
              placeholder={`在侧边给 ${bot.name} 发补充指令或追问细节…`}
              onChange={(e) => {
                const next = e.target.value;
                setDraft(next);
                slashMenu.updateFromInput(next, e.target.selectionStart ?? next.length);
              }}
              onCompositionStart={slashMenu.handleCompositionStart}
              onCompositionEnd={(e) => slashMenu.handleCompositionEnd(e.currentTarget)}
              onPaste={(e) => {
                const items = e.clipboardData?.items;
                if (!items) return;
                const pastedFiles: File[] = [];
                for (let i = 0; i < items.length; i++) {
                  const it = items[i];
                  if (it && it.kind === 'file') {
                    const f = it.getAsFile();
                    if (f) pastedFiles.push(f);
                  }
                }
                if (pastedFiles.length > 0) {
                  e.preventDefault();
                  void appendFiles(pastedFiles);
                }
              }}
              onKeyDown={(e) => {
                if (slashMenu.handleKeyDown(e)) return;
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />
            <button
              type="button"
              className="dsb-wf-send-btn"
              disabled={sending || (!draft.trim() && attachments.length === 0)}
              onClick={() => void handleSend()}
              aria-label="发送给当前成员"
              title="发送 (Enter)"
            >
              <Icon name="send" size={14} />
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}
