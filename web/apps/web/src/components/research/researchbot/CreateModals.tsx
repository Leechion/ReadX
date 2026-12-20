import { useEffect, useState } from 'react';
import type {
  DSChatKind,
  ResearchBot,
  DSMemoryEntry,
  DSMemorySnapshot,
  DSRosterSnapshot,
} from '@cbct/shared';
import { BotMark } from './CharacterMark';
import { PICKER_SHAPES } from './characters';
import { CHARACTER_COLORS, paintCss } from './tokens';
import { api } from '../../../api/client';
import { RxSelect } from '../../ui/Primitives';
import { ModelSelect } from '../../ui/ModelSelect';
import { resolveModel } from '../../../modelCatalog';
import { getCuratedBatchModelGroups, hasUserCuratedModels } from './modelSelection';
import {
  BOT_PERMISSION_OPTIONS,
  permissionPresetForValue,
  permissionValueForPreset,
  type BotPermissionValue,
} from './permission-presets';
import { LabTactileButton } from './leibox/LabLeiBoxKit';

export function CharacterLookGrid({
  shape,
  color,
  onShape,
  onColor,
}: {
  shape: string;
  color: string;
  onShape: (s: string) => void;
  onColor: (c: string) => void;
}) {
  return (
    <div className="bt-create-looks">
      <div className="bt-shapes">
        {PICKER_SHAPES.map((s) => (
          <button
            key={s}
            type="button"
            className="bt-shape"
            aria-pressed={shape === s}
            onClick={() => onShape(s)}
            title={s}
          >
            <BotMark shape={s} color={color} size={30} badge={false} />
          </button>
        ))}
      </div>
      <div className="bt-colors">
        {CHARACTER_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            className="bt-color"
            aria-pressed={color === c}
            onClick={() => onColor(c)}
            title={c}
          >
            <span style={{ background: paintCss(c) }} />
          </button>
        ))}
      </div>
    </div>
  );
}

export function CreateBotModal({
  snapshot,
  onClose,
  onCreated,
}: {
  snapshot: DSRosterSnapshot;
  onClose: () => void;
  onCreated: (bot: ResearchBot) => void;
}) {
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const [shape, setShape] = useState<string>(() => PICKER_SHAPES[Math.floor(Math.random() * PICKER_SHAPES.length)] ?? 'kitty');
  const [color, setColor] = useState<string>(() => {
    const pool = CHARACTER_COLORS.filter((c) => c !== 'black' && c !== 'gray' && c !== 'brown');
    return pool[Math.floor(Math.random() * pool.length)] ?? 'orange';
  });
  const [instructions, setInstructions] = useState('');
  const [modelRef, setModelRef] = useState('');
  const [permission, setPermission] = useState<BotPermissionValue>(() =>
    permissionValueForPreset(snapshot.prefs.defaultPermission),
  );
  const [workDir, setWorkDir] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const finalName = name.trim() || `Bot ${snapshot.bots.length + 1}`;
  const clash = snapshot.bots.some((b) => b.name.toLowerCase() === finalName.toLowerCase());

  const handleCreate = async () => {
    if (busy || clash) return;
    setBusy(true);
    setError('');
    try {
      const res = await api.researchbotCreateBot({
        name: finalName,
        role: role.trim(),
        shape,
        color,
        instructions: instructions.trim(),
        modelRef,
        permissionPreset: permissionPresetForValue(permission),
        workDir: workDir.trim(),
      });
      onCreated(res.bot);
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建失败');
      setBusy(false);
    }
  };

  return (
    <div className="bt-ui-dialog-mask" onMouseDown={onClose}>
      <div className="bt-create-dialog" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="创建 Bot">
        <div className="bt-create-head">
          <span className="bt-create-gap" />
          <span className="bt-create-title">创建新 Bot</span>
          <button type="button" className="bt-icon-btn" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>
        <div className="bt-create-body">
          <div className="bt-create-card">
            <div className="bt-create-preview">
              <div className="bt-create-pop" key={`${shape}:${color}`}>
                <BotMark shape={shape} color={color} size={84} badge={false} pokeable />
              </div>
              <span className="bt-create-name">{finalName}</span>
            </div>

            <CharacterLookGrid shape={shape} color={color} onShape={setShape} onColor={setColor} />

            <label className="bt-field">
              <span className="bt-field-label">名称</span>
              <input
                className="bt-input"
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：写手 / 程序员 / 研究员"
              />
              {clash && <span className="bt-note bt-danger">同名 Bot 已存在</span>}
            </label>

            <label className="bt-field">
              <span className="bt-field-label">职责标签</span>
              <input
                className="bt-input"
                value={role}
                onChange={(e) => setRole(e.target.value)}
                placeholder="例如：代码、写作、审稿"
              />
            </label>

            <label className="bt-field">
              <span className="bt-field-label">角色说明</span>
              <textarea
                className="bt-input bt-input-area"
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                placeholder="描述该 Bot 的专长、工作习惯与约束…"
              />
            </label>

            <label className="bt-field">
              <span className="bt-field-label">模型</span>
              <ModelSelect
                className="bt-input"
                value={modelRef}
                onChange={(e) => setModelRef(e.target.value)}
                emptyLabel="跟随团队 / ReadX 默认模型"
                groups={getCuratedBatchModelGroups(snapshot.providers, snapshot.prefs)}
                entries={
                  !hasUserCuratedModels(snapshot.providers, snapshot.prefs)
                    ? snapshot.localAgents
                        .filter((a) => a.available)
                        .flatMap((a) =>
                          (a.models ?? []).map((m) => {
                            const resolved = resolveModel(m, null);
                            return {
                              value: m,
                              modelId: m,
                              name: resolved.name,
                              contextLabel: resolved.contextLabel,
                              badge: resolved.free ? 'FREE' : undefined,
                              provider: a.name,
                              keywords: m,
                            };
                          }),
                        )
                    : undefined
                }
              />
            </label>

            <label className="bt-field">
              <span className="bt-field-label">权限预设</span>
              <RxSelect
                className="bt-input"
                value={permission}
                onChange={(e) => setPermission(e.target.value as BotPermissionValue)}
              >
                {BOT_PERMISSION_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </RxSelect>
            </label>

            <div className="bt-field">
              <span className="bt-field-label">工作文件夹（可选）</span>
              <div className="dsb-inline-row">
                <input
                  className="bt-input"
                  value={workDir}
                  onChange={(e) => setWorkDir(e.target.value)}
                  placeholder="留空则使用默认隔离工作区"
                />
                <button
                  type="button"
                  className="bt-soft bt-soft-sm"
                  onClick={async () => {
                    const bridge = (window as Window & { __READX_SYNC__?: { chooseFolder?: () => Promise<string | null> } }).__READX_SYNC__;
                    const picked = await bridge?.chooseFolder?.();
                    if (picked) setWorkDir(picked);
                  }}
                >
                  选择文件夹
                </button>
              </div>
            </div>

            {error && <div className="bt-error">{error}</div>}

            <div className="bt-create-foot">
              <button type="button" className="bt-soft" onClick={onClose}>
                取消
              </button>
              <LabTactileButton
                variant="primary"
                size="sm"
                className="bt-create-go"
                disabled={busy || clash}
                onClick={() => void handleCreate()}
              >
                {busy ? '创建中…' : '创建'}
              </LabTactileButton>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function CreateGroupModal({
  snapshot,
  onClose,
  onCreated,
}: {
  snapshot: DSRosterSnapshot;
  onClose: () => void;
  onCreated: (groupId: string) => void;
}) {
  const [name, setName] = useState('');
  const [notice, setNotice] = useState('');
  const [mode, setMode] = useState<'admin' | 'everyone'>('admin');
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    snapshot.bots.slice(0, 3).map((b) => b.id),
  );
  const [adminBotId, setAdminBotId] = useState(snapshot.mainBotIds?.[0] ?? snapshot.bots[0]?.id ?? '');
  const [workDir, setWorkDir] = useState('');
  const [busy, setBusy] = useState(false);

  const toggleMember = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const handleCreate = async () => {
    if (busy || selectedIds.length === 0) return;
    setBusy(true);
    try {
      const res = await api.researchbotCreateGroup({
        name: name.trim(),
        notice: notice.trim(),
        mode,
        adminBotId: selectedIds.includes(adminBotId) ? adminBotId : selectedIds[0],
        members: selectedIds,
        workDir: workDir.trim(),
      });
      onCreated(res.group.id);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bt-ui-dialog-mask" onMouseDown={onClose}>
      <div className="bt-create-dialog" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="创建群聊">
        <div className="bt-create-head">
          <span className="bt-create-gap" />
          <span className="bt-create-title">拉个群聊</span>
          <button type="button" className="bt-icon-btn" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>
        <div className="bt-create-body">
          <div className="bt-create-card">
            <label className="bt-field">
              <span className="bt-field-label">群聊名称</span>
              <input
                className="bt-input"
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：小团队 / 论文实验组"
              />
            </label>

            <div className="bt-field">
              <span className="bt-field-label">群成员</span>
              <div className="dsb-pick-chips">
                {snapshot.bots.map((b) => {
                  const on = selectedIds.includes(b.id);
                  return (
                    <button
                      key={b.id}
                      type="button"
                      className={`bt-main-pill ${on ? 'is-on' : ''}`}
                      aria-pressed={on}
                      onClick={() => toggleMember(b.id)}
                    >
                      <BotMark bot={b} size={20} badge={false} />
                      <span>{b.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <label className="bt-field">
              <span className="bt-field-label">管理员 Bot</span>
              <RxSelect
                className="bt-input"
                value={selectedIds.includes(adminBotId) ? adminBotId : selectedIds[0] ?? ''}
                onChange={(e) => setAdminBotId(e.target.value)}
              >
                {snapshot.bots
                  .filter((b) => selectedIds.includes(b.id))
                  .map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
              </RxSelect>
            </label>

            <label className="bt-field">
              <span className="bt-field-label">回复模式</span>
              <RxSelect
                className="bt-input"
                value={mode}
                onChange={(e) => setMode(e.target.value === 'everyone' ? 'everyone' : 'admin')}
              >
                <option value="admin">由管理员统筹分工（默认）</option>
                <option value="everyone">全体成员依次回应</option>
              </RxSelect>
            </label>

            <div className="bt-field">
              <span className="bt-field-label">群工作区（目录）</span>
              <div className="dsb-inline-row">
                <input
                  className="bt-input"
                  value={workDir}
                  onChange={(e) => setWorkDir(e.target.value)}
                  placeholder="留空则自动新建该群专属工作区"
                />
                <button
                  type="button"
                  className="bt-soft bt-soft-sm"
                  onClick={async () => {
                    const bridge = (window as Window & { __READX_SYNC__?: { chooseFolder?: () => Promise<string | null> } }).__READX_SYNC__;
                    const picked = await bridge?.chooseFolder?.();
                    if (picked) setWorkDir(picked);
                  }}
                >
                  选择文件夹
                </button>
              </div>
            </div>

            <label className="bt-field">
              <span className="bt-field-label">群公告（可选）</span>
              <textarea
                className="bt-input bt-input-area"
                value={notice}
                onChange={(e) => setNotice(e.target.value)}
                placeholder="群内共享的背景规则或目标…"
              />
            </label>

            <div className="bt-create-foot">
              <button type="button" className="bt-soft" onClick={onClose}>
                取消
              </button>
              <LabTactileButton
                variant="primary"
                size="sm"
                className="bt-create-go"
                disabled={busy || selectedIds.length === 0}
                onClick={() => void handleCreate()}
              >
                {busy ? '创建中…' : '创建群聊'}
              </LabTactileButton>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function MemoryManagerModal({
  scope,
  ownerId,
  title,
  onClose,
}: {
  scope: 'team' | 'group' | 'bot';
  ownerId: string;
  title: string;
  onClose: () => void;
}) {
  const [entries, setEntries] = useState<DSMemoryEntry[]>([]);
  const [snapshots, setSnapshots] = useState<DSMemorySnapshot[]>([]);
  const [markdown, setMarkdown] = useState('');
  const [tab, setTab] = useState<'entries' | 'markdown' | 'snapshots'>('entries');
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const res = await api.researchbotMemories(scope, ownerId);
    setEntries(res.entries ?? []);
    setMarkdown(res.markdown ?? '');
    setSnapshots(res.snapshots ?? []);
  };

  useEffect(() => {
    void load();
  }, [scope, ownerId]);

  return (
    <div className="bt-ui-dialog-mask" onMouseDown={onClose}>
      <div className="bt-create-dialog" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={title}>
        <div className="bt-create-head">
          <span className="bt-create-gap" />
          <span className="bt-create-title">{title}</span>
          <button type="button" className="bt-icon-btn" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>
        <div className="bt-create-body">
          <div className="bt-create-card dsb-mem-modal-card">
            <div className="bt-tabs">
              <button type="button" className="bt-tab" aria-selected={tab === 'entries'} onClick={() => setTab('entries')}>
                条目 ({entries.length})
              </button>
              <button type="button" className="bt-tab" aria-selected={tab === 'markdown'} onClick={() => setTab('markdown')}>
                Markdown 编辑
              </button>
              <button type="button" className="bt-tab" aria-selected={tab === 'snapshots'} onClick={() => setTab('snapshots')}>
                历史快照 ({snapshots.length})
              </button>
            </div>

            {tab === 'entries' && (
              <div className="dsb-mem-entries">
                {entries.length === 0 ? (
                  <div className="bt-empty">暂无记忆条目</div>
                ) : (
                  entries.map((entry) => (
                    <div key={entry.id} className="bt-set-row dsb-mem-row">
                      <label className="dsb-todo-item">
                        <input
                          type="checkbox"
                          checked={entry.enabled}
                          onChange={async (e) => {
                            await api.researchbotToggleMemory(entry.id, { enabled: e.target.checked });
                            void load();
                          }}
                        />
                        <span className={!entry.enabled ? 'bt-muted' : ''}>{entry.content}</span>
                      </label>
                      <button
                        type="button"
                        className="bt-more"
                        onClick={async () => {
                          await api.researchbotToggleMemory(entry.id, { delete: true });
                          void load();
                        }}
                      >
                        删除
                      </button>
                    </div>
                  ))
                )}
              </div>
            )}

            {tab === 'markdown' && (
              <div className="dsb-inline-box">
                <textarea
                  className="bt-input bt-input-area"
                  rows={8}
                  value={markdown}
                  onChange={(e) => setMarkdown(e.target.value)}
                  placeholder="- 每行一条记忆"
                />
                <div className="bt-create-foot">
                  <button
                    type="button"
                    className="bt-send bt-soft-sm"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        await api.researchbotSaveMemories(scope, ownerId, markdown);
                        await load();
                        setTab('entries');
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    {busy ? '保存中…' : '保存并生成快照'}
                  </button>
                </div>
              </div>
            )}

            {tab === 'snapshots' && (
              <div className="dsb-mem-entries">
                {snapshots.length === 0 ? (
                  <div className="bt-empty">暂无历史快照</div>
                ) : (
                  snapshots.map((snap) => (
                    <div key={snap.id} className="bt-set-card dsb-snap-card">
                      <div className="dsb-sec-between">
                        <span className="bt-note">{new Date(snap.createdAt).toLocaleString('zh-CN')}</span>
                        <button
                          type="button"
                          className="bt-soft bt-soft-sm"
                          onClick={async () => {
                            await api.researchbotRestoreMemorySnapshot(snap.id);
                            await load();
                            setTab('entries');
                          }}
                        >
                          恢复此版本
                        </button>
                      </div>
                      <pre className="dsb-pre">{snap.markdown}</pre>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function SideChatSheet({
  bot,
  chatKind = 'bot',
  chatId,
  partId = 'main',
  onClose,
}: {
  bot: ResearchBot;
  chatKind?: DSChatKind;
  chatId?: string;
  partId?: string;
  onClose: () => void;
}) {
  const [turns, setTurns] = useState<Array<{ id: string; question: string; answer: string; elapsedMs?: number; error?: string }>>([]);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);

  const send = async () => {
    const q = text.trim();
    if (!q || sending) return;
    const id = `sq_${Date.now()}`;
    const earlier = turns
      .filter((t) => t.answer && !t.error)
      .map((t) => ({ question: t.question, answer: t.answer }));
    setText('');
    setSending(true);
    setTurns((prev) => [...prev, { id, question: q, answer: '' }]);
    try {
      const res = await api.researchbotSideQuestion({
        question: q,
        chatKind,
        chatId: chatId || bot.id,
        partId,
        botId: bot.id,
        earlier,
      });
      setTurns((prev) =>
        prev.map((t) => (t.id === id ? { ...t, answer: res.answer, elapsedMs: res.elapsedMs } : t)),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : '旁路快问请求失败';
      setTurns((prev) => prev.map((t) => (t.id === id ? { ...t, error: msg } : t)));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="bt-ui-dialog-mask" onMouseDown={onClose}>
      <div className="bt-create-dialog" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="bt-create-head">
          <BotMark bot={bot} size={24} badge={false} />
          <span className="bt-create-title">{bot.name} · 旁路快问 (/side)</span>
          <button type="button" className="bt-icon-btn" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>
        <div className="dsb-sidechat-log">
          {turns.length === 0 ? (
            <div className="bt-empty">只读快照快问 · 基于当前会话最近 60 条消息，不写入主历史、不破坏缓存</div>
          ) : (
            turns.map((t) => (
              <div key={t.id} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div className="dsb-user-row">
                  <div className="dsb-user-bubble">{t.question}</div>
                </div>
                <div className="dsb-bot-msg-row">
                  <div className="bt-bubble">
                    {t.error ? `错误：${t.error}` : t.answer || '思考中…'}
                    {typeof t.elapsedMs === 'number' && !t.error ? (
                      <div style={{ marginTop: 4, fontSize: 11, opacity: 0.55 }}>
                        只读快问 · {(t.elapsedMs / 1000).toFixed(1)}s · 未写入主历史
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
        <div className="dsb-sidechat-foot">
          <input
            className="bt-input"
            autoFocus
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void send();
            }}
            placeholder={`基于当前上下文私下问 ${bot.name} 一句…`}
          />
          <button type="button" className="bt-send bt-soft-sm" disabled={!text.trim() || sending} onClick={() => void send()}>
            发送
          </button>
        </div>
      </div>
    </div>
  );
}
