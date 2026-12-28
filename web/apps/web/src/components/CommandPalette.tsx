import { useCallback, useEffect, useMemo, useState } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import { api } from '../api/client';
import { RAIL_ITEMS, type ScreenId } from './ActivityRail';
import { Icon } from './ui/Icon';
import { GlassSearch, type GlassSearchItem, type GlassSearchLayer } from './leibox';
import type { SkinChoice, ThemeChoice } from '../hooks/useTheme';

const SPOTLIGHT_KIND_LABEL: Record<string, string> = {
  paper: '论文正文',
  translation: '中文译文',
  annotation: '高亮批注',
  memory: '灵枢记忆',
  mail: '邮箱邮件',
  latex: 'LaTeX',
};

export function CommandPalette({
  open,
  onClose,
  documents,
  onOpenDocument,
  onOpenDocumentAtPage,
  onScreen,
  onImport,
  onOpenLocalDocument,
  onCreateMarkdown,
  onSettings,
  onOpenOnboarding,
  onOpenEvidenceMatrix,
  onOpenReviewRebuttal,
  onThemeChange,
  onSkinChange,
}: {
  open: boolean;
  onClose: () => void;
  documents: DocumentSummary[];
  onOpenDocument: (id: string) => void;
  onOpenDocumentAtPage?: (key: string, page: number) => void;
  onScreen: (screen: ScreenId) => void;
  onImport: () => void;
  onOpenLocalDocument?: () => void;
  onCreateMarkdown?: () => void;
  onSettings: () => void;
  onOpenOnboarding?: () => void;
  onOpenEvidenceMatrix?: () => void;
  onOpenReviewRebuttal?: () => void;
  onThemeChange: (next: ThemeChoice) => void;
  onSkinChange: (next: SkinChoice) => void;
}) {
  const [spotlightQuery, setSpotlightQuery] = useState('');
  const [spotlightHits, setSpotlightHits] = useState<Array<{
    kind: string; id: string; title: string; subtitle: string; snippet: string;
    documentKey?: string; page?: number; mailId?: string; projectId?: string;
  }>>([]);
  const [spotlightLoading, setSpotlightLoading] = useState(false);

  useEffect(() => {
    if (!open) {
      setSpotlightQuery('');
      setSpotlightHits([]);
      return;
    }
    const q = spotlightQuery.trim();
    if (q.length < 2) {
      setSpotlightHits([]);
      return;
    }
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => {
      setSpotlightLoading(true);
      void api
        .spotlightSearch(q, 24, undefined, ctrl.signal)
        .then((res) => setSpotlightHits(res.hits || []))
        .catch(() => {})
        .finally(() => setSpotlightLoading(false));
    }, 180);
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [open, spotlightQuery]);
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
      ...(onOpenLocalDocument
        ? [{ value: 'cmd-open-local', label: '打开本地 Markdown / PDF 文档 (Ctrl+O)', description: '直接打开本机 .md / .pdf 文档并进入编辑器', keywords: ['open', 'md', 'markdown', 'pdf', '打开', '编辑器'] }]
        : []),
      ...(onCreateMarkdown
        ? [{ value: 'cmd-new-md', label: '新建 Markdown 文档 (Ctrl+N)', description: '创建新 Markdown 笔记并进入分栏编辑器', keywords: ['new', 'md', 'markdown', '新建', '笔记'] }]
        : []),
      { value: 'cmd-import', label: '导入 PDF / EPUB 论文', description: '添加新文献至书库', keywords: ['import', 'pdf', 'epub', '上传'] },
      { value: 'cmd-matrix', label: '跨论文证据矩阵（Evidence Matrix）', description: 'AI 批量抽取对比指标并导出 LaTeX booktabs', keywords: ['matrix', '证据', '矩阵', 'table', '对比'] },
      { value: 'cmd-review', label: '模拟审稿 & Rebuttal 作战室', description: '3 位审稿人带行号诊断 / 审稿邮件逐条 Rebuttal', keywords: ['review', 'rebuttal', '审稿', 'latex'] },
      { value: 'cmd-automation', label: '周报生成 / 自动化规则 / .ics 订阅 / 离线模型', description: '打开研究工作台自动化与周报中心', keywords: ['weekly', '周报', 'automation', 'ics', 'ollama', '离线'] },
      { value: 'cmd-settings', label: '打开设置（AI / 离线本地模型 / 同步 / 外观）', description: '配置云端或本机 Ollama 模型与偏好', keywords: ['settings', 'ai', '配置', 'ollama'] },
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
  }, [documents, onCreateMarkdown, onOpenLocalDocument, onOpenOnboarding]);

  const handleAction = useCallback(
    (item: GlassSearchItem, layer: GlassSearchLayer) => {
      if (layer.value === 'workspaces') {
        onScreen(item.value as ScreenId);
      } else if (layer.value === 'papers') {
        onOpenDocument(item.value);
      } else if (layer.value === 'actions') {
        if (item.value === 'cmd-open-local') onOpenLocalDocument?.();
        else if (item.value === 'cmd-new-md') onCreateMarkdown?.();
        else if (item.value === 'cmd-import') onImport();
        else if (item.value === 'cmd-matrix') onOpenEvidenceMatrix?.();
        else if (item.value === 'cmd-review') onOpenReviewRebuttal?.();
        else if (item.value === 'cmd-automation') {
          window.dispatchEvent(new CustomEvent('readx:open-workbench-tab', { detail: { tab: 'automation' } }));
          onScreen('research');
        }
        else if (item.value === 'cmd-settings') onSettings();
        else if (item.value === 'cmd-onboarding') onOpenOnboarding?.();
      } else if (layer.value === 'themes') {
        if (item.value.startsWith('theme:')) onThemeChange(item.value.slice(6) as ThemeChoice);
        else if (item.value.startsWith('skin:')) onSkinChange(item.value.slice(5) as SkinChoice);
      }
      onClose();
    },
    [onClose, onCreateMarkdown, onImport, onOpenDocument, onOpenEvidenceMatrix, onOpenLocalDocument, onOpenOnboarding, onOpenReviewRebuttal, onScreen, onSettings, onSkinChange, onThemeChange],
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
        <div style={{ marginTop: 10 }}>
          <input
            className="rx-sp-card rx-sp-input"
            style={{ padding: '10px 14px', fontSize: 13.5 }}
            value={spotlightQuery}
            onChange={(e) => setSpotlightQuery(e.target.value)}
            placeholder="跨源混合 Spotlight：搜论文正文 / 中文译文 / 批注 / 灵枢记忆 / 邮件 / LaTeX（全局热键 Alt+Shift+K）…"
          />
          {spotlightLoading ? (
            <div style={{ fontSize: 12, opacity: 0.7, padding: '6px 4px' }}>正在检索全部本地知识库…</div>
          ) : null}
          {spotlightHits.length > 0 ? (
            <div className="rx-sp-card rx-spotlight-panel">
              {spotlightHits.map((hit) => (
                <button
                  key={hit.id}
                  type="button"
                  className="rx-spotlight-row"
                  onClick={() => {
                    if (hit.documentKey) {
                      if (onOpenDocumentAtPage) onOpenDocumentAtPage(hit.documentKey, hit.page || 1);
                      else onOpenDocument(hit.documentKey);
                    } else if (hit.kind === 'mail') {
                      onScreen('mail');
                    } else if (hit.kind === 'latex') {
                      onScreen('latex');
                    } else if (hit.kind === 'memory') {
                      onScreen('lab');
                    }
                    onClose();
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 2 }}>
                      <span className="rx-sp-chip">{SPOTLIGHT_KIND_LABEL[hit.kind] || hit.kind}</span>
                      <strong style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{hit.title}</strong>
                    </div>
                    <div style={{ fontSize: 12, opacity: 0.78, lineHeight: 1.45 }}>{hit.snippet}</div>
                  </div>
                  <span style={{ fontSize: 11.5, opacity: 0.6, whiteSpace: 'nowrap' }}>{hit.subtitle}</span>
                </button>
              ))}
            </div>
          ) : null}
        </div>
        <div className="rx-glass-palette-hint">
          <span>Alt+Shift+K 全局 Spotlight</span>
          <span>·</span>
          <span>Alt+Shift+S 截屏问灵枢</span>
          <span>·</span>
          <span>Enter 执行</span>
          <span>·</span>
          <span>Esc 关闭</span>
        </div>
      </div>
    </div>
  );
}
