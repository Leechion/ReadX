import { useEffect, useState } from 'react';
import type { DSChatKind, DSMessage, DSRosterSnapshot } from '@cbct/shared';
import { BotMark } from './CharacterMark';
import { api } from '../../../api/client';
import type { SettingsPageId } from './ResearchBotSidebar';

const SETTINGS_HITS: Array<{ page: SettingsPageId; label: string; group: string }> = [
  { page: 'overview', label: '概览总控台', group: '设置' },
  { page: 'general', label: '通用与快捷键', group: '设置' },
  { page: 'appearance', label: '外观、主题与字号', group: '设置' },
  { page: 'skills', label: '科研 Skill 与工作流规范', group: '科研' },
  { page: 'models', label: '模型服务商与本地智能体', group: '设置' },
  { page: 'bots', label: 'Bot 团队成员', group: '团队' },
  { page: 'groups', label: '群聊与协作', group: '团队' },
  { page: 'schedules', label: '定时任务', group: '团队' },
  { page: 'secrets', label: '密钥与凭据管理', group: '工具' },
  { page: 'usage', label: '用量与缓存命中统计', group: '统计' },
];

export function SearchPalette({
  snapshot,
  onClose,
  onSelectChat,
  onOpenSettings,
}: {
  snapshot: DSRosterSnapshot;
  onClose: () => void;
  onSelectChat: (kind: DSChatKind, id: string) => void;
  onOpenSettings: (page: SettingsPageId, targetId?: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [msgHits, setMsgHits] = useState<DSMessage[]>([]);

  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setMsgHits([]);
      return;
    }
    const timer = window.setTimeout(() => {
      void api
        .researchbotSearchMessages(q)
        .then((res) => setMsgHits(res.messages ?? []))
        .catch(() => {});
    }, 180);
    return () => window.clearTimeout(timer);
  }, [query]);

  const q = query.trim().toLowerCase();
  const botHits = snapshot.bots.filter(
    (b) => !q || b.name.toLowerCase().includes(q) || b.role.toLowerCase().includes(q),
  );
  const groupHits = snapshot.groups.filter(
    (g) => !q || g.name.toLowerCase().includes(q),
  );
  const settingHits = SETTINGS_HITS.filter(
    (s) => !q || s.label.toLowerCase().includes(q) || s.group.toLowerCase().includes(q),
  );
  const skillHits = q
    ? (snapshot.installedSkills ?? [])
        .filter(
          (sk) =>
            sk.name.toLowerCase().includes(q) ||
            sk.pack.toLowerCase().includes(q) ||
            sk.description.toLowerCase().includes(q),
        )
        .slice(0, 8)
    : [];

  return (
    <div className="bt-ui-dialog-mask dsb-palette-mask" onMouseDown={onClose}>
      <div className="bt-set-palette" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="搜索">
        <div className="bt-set-palette-head">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
            <circle cx="7" cy="7" r="4.5" />
            <path d="m10.5 10.5 3 3" strokeLinecap="round" />
          </svg>
          <input
            className="bt-set-search-input"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose();
            }}
            placeholder="搜索 Bot、群聊、设置或历史消息…"
          />
          <kbd className="bt-set-kbd">ESC</kbd>
        </div>

        <div className="bt-set-search-list">
          {botHits.length > 0 && (
            <>
              <div className="bt-set-palette-group">Bot 成员</div>
              {botHits.map((b) => (
                <button
                  key={b.id}
                  type="button"
                  className="bt-set-search-hit"
                  onClick={() => {
                    onSelectChat('bot', b.id);
                    onClose();
                  }}
                >
                  <BotMark bot={b} size={22} badge={false} />
                  <span className="bt-set-search-title">{b.name}</span>
                  <span className="bt-set-search-meta">{b.role || 'Bot'}</span>
                </button>
              ))}
            </>
          )}

          {groupHits.length > 0 && (
            <>
              <div className="bt-set-palette-group">群聊</div>
              {groupHits.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  className="bt-set-search-hit"
                  onClick={() => {
                    onSelectChat('group', g.id);
                    onClose();
                  }}
                >
                  <span className="bt-set-hit-icon">👥</span>
                  <span className="bt-set-search-title">{g.name}</span>
                  <span className="bt-set-search-meta">{g.members.length} 人</span>
                </button>
              ))}
            </>
          )}

          {skillHits.length > 0 && (
            <>
              <div className="bt-set-palette-group">科研 Skill ({skillHits.length})</div>
              {skillHits.map((sk) => (
                <button
                  key={sk.id}
                  type="button"
                  className="bt-set-search-hit"
                  onClick={() => {
                    onOpenSettings('skills', sk.name);
                    onClose();
                  }}
                >
                  <span className="bt-set-hit-icon">✦</span>
                  <span className="bt-set-search-title">{sk.name}</span>
                  <span className="bt-set-search-meta">{sk.pack}</span>
                </button>
              ))}
            </>
          )}

          {settingHits.length > 0 && (
            <>
              <div className="bt-set-palette-group">设置页面</div>
              {settingHits.map((s) => (
                <button
                  key={s.page}
                  type="button"
                  className="bt-set-search-hit"
                  onClick={() => {
                    onOpenSettings(s.page);
                    onClose();
                  }}
                >
                  <span className="bt-set-hit-icon">⚙</span>
                  <span className="bt-set-search-title">{s.label}</span>
                  <span className="bt-set-search-meta">{s.group}</span>
                </button>
              ))}
            </>
          )}

          {msgHits.length > 0 && (
            <>
              <div className="bt-set-palette-group">消息记录 ({msgHits.length})</div>
              {msgHits.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className="bt-set-search-hit"
                  onClick={() => {
                    onSelectChat(m.chatKind === 'group' ? 'group' : 'bot', m.chatId);
                    onClose();
                  }}
                >
                  <span className="bt-set-hit-icon">💬</span>
                  <span className="bt-set-search-title">{m.content}</span>
                  <span className="bt-set-search-meta">{m.senderName}</span>
                </button>
              ))}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
