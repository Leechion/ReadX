import { useCallback, useEffect, useMemo } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import { RAIL_ITEMS, type ScreenId } from './ActivityRail';
import { Icon } from './ui/Icon';
import { GlassSearch, type GlassSearchItem, type GlassSearchLayer } from './leibox';
import type { SkinChoice, ThemeChoice } from '../hooks/useTheme';

export function CommandPalette({
  open,
  onClose,
  documents,
  onOpenDocument,
  onScreen,
  onImport,
  onSettings,
  onOpenOnboarding,
  onThemeChange,
  onSkinChange,
}: {
  open: boolean;
  onClose: () => void;
  documents: DocumentSummary[];
  onOpenDocument: (id: string) => void;
  onScreen: (screen: ScreenId) => void;
  onImport: () => void;
  onSettings: () => void;
  onOpenOnboarding?: () => void;
  onThemeChange: (next: ThemeChoice) => void;
  onSkinChange: (next: SkinChoice) => void;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && document.activeElement?.tagName !== 'INPUT') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const layers = useMemo<GlassSearchLayer[]>(() => {
    const workspaceItems: GlassSearchItem[] = RAIL_ITEMS.map((item) => ({
      value: item.id,
      label: `切换到 ${item.label}`,
      description: item.shortcut ? `快捷键 ${item.shortcut}` : '工作区视图',
      keywords: [item.label, item.id, item.shortcut ?? ''].filter(Boolean),
    }));

    const paperItems: GlassSearchItem[] = documents.map((doc) => ({
      value: doc.id,
      label: doc.title || doc.key,
      description:
        [(doc.authors ?? [])[0], doc.year ? String(doc.year) : '', doc.venue].filter(Boolean).join(' · ') || '打开阅读',
      keywords: [doc.key, doc.translatedTitle ?? '', ...(doc.authors ?? []), doc.venue ?? ''].filter(Boolean),
    }));

    const actionItems: GlassSearchItem[] = [
      { value: 'cmd-import', label: '导入 PDF / EPUB 论文', description: '添加新文献至书库', keywords: ['import', 'pdf', 'epub', '上传'] },
      { value: 'cmd-settings', label: '打开设置（AI / 同步 / 外观）', description: '配置模型服务商、快捷键与偏好', keywords: ['settings', 'ai', '配置'] },
      ...(onOpenOnboarding
        ? [{ value: 'cmd-onboarding', label: '打开新手配置引导', description: '快速完成模型与数据目录配置', keywords: ['onboarding', 'guide'] }]
        : []),
    ];

    const themeItems: GlassSearchItem[] = [
      { value: 'theme:light', label: '切换主题：极简纯白', description: '浅色高对比液态玻璃', keywords: ['light', '浅色', '白'] },
      { value: 'theme:dark', label: '切换主题：极简曜黑', description: '深色高对比液态玻璃', keywords: ['dark', '深色', '黑'] },
      { value: 'theme:paper', label: '切换主题：纸张护眼', description: '柔和纸质阅读模式', keywords: ['paper', '纸张'] },
      { value: 'theme:system', label: '切换主题：跟随系统', description: '自动同步系统外观', keywords: ['system', '自动'] },
      { value: 'skin:none', label: '角色主题：默认', description: '恢复标准黑白极简外观', keywords: ['skin', '默认'] },
      { value: 'skin:naiwa', label: '角色主题：像素奶娃', description: '启用像素奶娃装饰皮肤', keywords: ['skin', '奶娃'] },
      { value: 'skin:ggbond', label: '角色主题：猪猪侠', description: '启用猪猪侠装饰皮肤', keywords: ['skin', '猪猪侠'] },
    ];

    return [
      { value: 'workspaces', label: '工作区', icon: <Icon name="grid" size={18} />, items: workspaceItems },
      { value: 'papers', label: '论文', icon: <Icon name="file" size={18} />, items: paperItems },
      { value: 'actions', label: '操作', icon: <Icon name="lightning" size={18} />, items: actionItems },
      { value: 'themes', label: '主题', icon: <Icon name="sun" size={18} />, items: themeItems },
    ];
  }, [documents, onOpenOnboarding]);

  const handleAction = useCallback(
    (item: GlassSearchItem, layer: GlassSearchLayer) => {
      if (layer.value === 'workspaces') {
        onScreen(item.value as ScreenId);
      } else if (layer.value === 'papers') {
        onOpenDocument(item.value);
      } else if (layer.value === 'actions') {
        if (item.value === 'cmd-import') onImport();
        else if (item.value === 'cmd-settings') onSettings();
        else if (item.value === 'cmd-onboarding') onOpenOnboarding?.();
      } else if (layer.value === 'themes') {
        if (item.value.startsWith('theme:')) onThemeChange(item.value.slice(6) as ThemeChoice);
        else if (item.value.startsWith('skin:')) onSkinChange(item.value.slice(5) as SkinChoice);
      }
      onClose();
    },
    [onClose, onImport, onOpenDocument, onOpenOnboarding, onScreen, onSettings, onSkinChange, onThemeChange],
  );

  if (!open) return null;

  return (
    <div
      className="rx-glass-palette-mask"
      role="dialog"
      aria-modal="true"
      aria-label="命令面板"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="rx-glass-palette-shell" onMouseDown={(e) => e.stopPropagation()}>
        <GlassSearch
          label="全局命令与论文搜索"
          placeholder="搜索论文标题、切换工作区、执行命令或切换主题…"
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
          empty="没有匹配的论文或命令"
          className="w-full"
        />
        <div className="rx-glass-palette-hint">
          <span>点按液滴按分类筛选</span>
          <span>·</span>
          <span>Tab 补全</span>
          <span>·</span>
          <span>Enter 执行</span>
          <span>·</span>
          <span>Esc 关闭</span>
        </div>
      </div>
    </div>
  );
}
