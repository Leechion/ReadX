import { useCallback, useEffect, useMemo } from 'react';
import type { DSChatKind, DSRosterSnapshot } from '@cbct/shared';
import { BotMark } from './CharacterMark';
import { api } from '../../../api/client';
import { Icon } from '../../ui/Icon';
import { GlassSearch, type GlassSearchItem, type GlassSearchLayer } from '../../leibox';
import type { SettingsPageId } from './ResearchBotSidebar';

const SETTINGS_HITS: Array<{ page: SettingsPageId; label: string; group: string }> = [
  { page: 'overview', label: '概览总控台', group: '设置' },
  { page: 'general', label: '通用与快捷键', group: '设置' },
  { page: 'appearance', label: '外观、主题与字号', group: '设置' },
  { page: 'skills', label: '科研 Skill 与工作流规范', group: '科研' },
  { page: 'mcp', label: 'MCP 服务器与外部工具协议', group: '科研' },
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
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && document.activeElement?.tagName !== 'INPUT') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const layers = useMemo<GlassSearchLayer[]>(() => {
    const botItems: GlassSearchItem[] = snapshot.bots.map((b) => ({
      value: b.id,
      label: b.name,
      description: b.role || '科研智能体',
      icon: <BotMark bot={b} size={22} badge={false} />,
      keywords: [b.id, b.role || '', b.modelRef || ''].filter(Boolean),
    }));

    const groupItems: GlassSearchItem[] = snapshot.groups.map((g) => ({
      value: g.id,
      label: g.name,
      description: `${g.members.length} 位成员协作群聊`,
      keywords: [g.id, ...g.members],
    }));

    const settingItems: GlassSearchItem[] = [
      ...SETTINGS_HITS.map((s) => ({
        value: `page:${s.page}`,
        label: s.label,
        description: s.group,
        keywords: [s.page, s.group, s.label],
      })),
      ...(snapshot.installedSkills ?? []).map((sk) => ({
        value: `skill:${sk.name}`,
        label: sk.name,
        description: `${sk.pack} · ${sk.description}`,
        icon: <Icon name="sparkles" size={16} />,
        keywords: [sk.pack, sk.description, 'skill', '技能'],
      })),
    ];

    return [
      { value: 'bots', label: '成员', icon: <Icon name="flask" size={18} />, items: botItems },
      { value: 'groups', label: '群聊', icon: <Icon name="chat" size={18} />, items: groupItems },
      {
        value: 'messages',
        label: '消息',
        icon: <Icon name="search" size={18} />,
        search: async (q, signal) => {
          const trimmed = q.trim();
          if (!trimmed) return [];
          const res = await api.researchbotSearchMessages(trimmed, undefined, undefined, signal);
          return (res.messages ?? []).slice(0, 14).map((m) => ({
            value: `${m.chatKind === 'group' ? 'group' : 'bot'}::${m.chatId}::${m.id}`,
            label: m.content.replace(/\s+/g, ' ').trim().slice(0, 80) || '（无正文）',
            description: `${m.senderName} · ${m.chatKind === 'group' ? '群聊记录' : '私聊记录'}`,
          }));
        },
      },
      { value: 'settings', label: '设置', icon: <Icon name="settings" size={18} />, items: settingItems },
    ];
  }, [snapshot]);

  const handleAction = useCallback(
    (item: GlassSearchItem, layer: GlassSearchLayer) => {
      if (layer.value === 'bots') {
        onSelectChat('bot', item.value);
      } else if (layer.value === 'groups') {
        onSelectChat('group', item.value);
      } else if (layer.value === 'messages') {
        const [kind, chatId] = item.value.split('::');
        if (chatId) onSelectChat(kind === 'group' ? 'group' : 'bot', chatId);
      } else if (layer.value === 'settings') {
        if (item.value.startsWith('page:')) {
          onOpenSettings(item.value.slice(5) as SettingsPageId);
        } else if (item.value.startsWith('skill:')) {
          onOpenSettings('skills', item.value.slice(6));
        }
      }
      onClose();
    },
    [onClose, onOpenSettings, onSelectChat],
  );

  return (
    <div
      className="rx-glass-palette-mask"
      role="dialog"
      aria-modal="true"
      aria-label="ReadX Lab 搜索"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="rx-glass-palette-shell" onMouseDown={(e) => e.stopPropagation()}>
        <GlassSearch
          label="搜索 Bot、群聊、设置或历史消息"
          placeholder="搜索 Bot 成员、科研群聊、历史消息或 Skill…"
          layers={layers}
          onAction={handleAction}
          onEscapeEmpty={onClose}
          arrive
          autoFocus
          clearable
          size="md"
          tempo="quick"
          layersAfter={280}
          limit={12}
          empty="没有匹配的成员、群聊或历史消息"
          className="w-full"
        />
        <div className="rx-glass-palette-hint">
          <span>点按液滴按范围筛选</span>
          <span>·</span>
          <span>Tab 补全</span>
          <span>·</span>
          <span>Enter 跳转</span>
          <span>·</span>
          <span>Esc 关闭</span>
        </div>
      </div>
    </div>
  );
}
