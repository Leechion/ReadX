import { memo, useMemo } from 'react';
import type { RefObject } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import type { ReadingMode } from '../../hooks/useReaderLayout';
import type { AssistantTab } from '../AssistantPanels';
import { ReaderToolbarMenus, type ReaderToolGroup } from '../ReaderToolbarMenus';
import { ReaderFocusTimer } from './ReaderFocusTimer';
import { Icon } from '../ui/Icon';
import { IconButton, Segmented } from '../ui/Primitives';
import {
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  RxNotesColorBar,
} from '../leibox';

const INK_COLORS = [
  { id: 'rose', hex: '#f43f5e', label: '玫瑰红' },
  { id: 'sky', hex: '#38bdf8', label: '天青蓝' },
  { id: 'amber', hex: '#f59e0b', label: '琥珀金' },
  { id: 'green', hex: '#14b8a6', label: '青碧绿' },
  { id: 'violet', hex: '#8b5cf6', label: '鸢尾紫' },
] as const;

export interface ReaderToolbarProps {
  toolbarRef: RefObject<HTMLElement | null>;
  selected: DocumentSummary | null;
  documentKey: string | null;
  epub: boolean;
  hasPdfDocument: boolean;
  count: number;
  mode: ReadingMode;
  onSwitchMode: (mode: ReadingMode) => void;
  toolMode: 'select' | 'snip' | 'ink';
  onToggleSnip: () => void;
  onToggleInk: () => void;
  inkColor: 'rose' | 'sky' | 'amber' | 'green' | 'violet';
  onInkColorChange: (color: 'rose' | 'sky' | 'amber' | 'green' | 'violet') => void;
  actualLeftOpen: boolean;
  actualRightOpen: boolean;
  focusMode: boolean;
  splitOpen: boolean;
  findOpen: boolean;
  tab: AssistantTab;
  onBack: () => void;
  onPopout: () => void;
  onToggleLeftSidebar: () => void;
  onToggleRightSidebar: () => void;
  onToggleFocus: () => void;
  onToggleSplit: () => void;
  onToggleFind: () => void;
  onOpenCitation: () => void;
  onOpenNetwork: () => void;
  onOpenGlossary: () => void;
  onOpenExport: () => void;
  onOpenPdfEditor?: () => void;
  onDispatchToLab?: () => void;
  onOpenListening: () => void;
  onTogglePodcast: () => void;
  onOpenFlashcards: () => void;
  onToggleAssistant: (next: AssistantTab) => void;
  onFocusTimerRunningChange?: (running: boolean) => void;
}

export const ReaderToolbar = memo(function ReaderToolbar({
  toolbarRef,
  selected,
  documentKey,
  epub,
  hasPdfDocument,
  count,
  mode,
  onSwitchMode,
  toolMode,
  onToggleSnip,
  onToggleInk,
  inkColor,
  onInkColorChange,
  actualLeftOpen,
  actualRightOpen,
  focusMode,
  splitOpen,
  findOpen,
  tab,
  onBack,
  onPopout,
  onToggleLeftSidebar,
  onToggleRightSidebar,
  onToggleFocus,
  onToggleSplit,
  onToggleFind,
  onOpenCitation,
  onOpenNetwork,
  onOpenGlossary,
  onOpenExport,
  onOpenPdfEditor,
  onDispatchToLab,
  onOpenListening,
  onTogglePodcast,
  onOpenFlashcards,
  onToggleAssistant,
  onFocusTimerRunningChange,
}: ReaderToolbarProps) {
  const isMarkdownOrTxt = selected?.format === 'md' || selected?.format === 'txt';

  const toolGroups = useMemo<ReaderToolGroup[]>(() => {
    const groups: ReaderToolGroup[] = [
      {
        id: 'reading',
        label: '视图',
        sections: [
          {
            tools: [
              { id: 'toc', label: '目录', checked: actualLeftOpen, onSelect: onToggleLeftSidebar },
              { id: 'focus', label: focusMode ? '退出专注' : '专注', shortcut: 'Ctrl+Shift+Enter', onSelect: onToggleFocus },
              {
                id: 'split',
                label: splitOpen ? '关闭分屏对照' : '双篇分屏对照',
                checked: splitOpen,
                title: '并排打开第二篇论文原文进行跨篇对比阅读',
                disabled: epub || !hasPdfDocument,
                onSelect: onToggleSplit,
              },
              {
                id: 'popout',
                label: '弹出阅读窗口',
                title: '在独立窗口中打开当前文档',
                disabled: !selected,
                onSelect: onPopout,
              },
            ],
          },
        ],
      },
    ];

    if (!epub) {
      groups.push({
        id: 'document',
        label: '文献工具',
        sections: [
          {
            tools: [
              ...(onOpenPdfEditor
                ? [
                    {
                      id: 'edit-pdf',
                      label: '编辑 PDF 文档',
                      title: '旋转/重排/增删页面、白底改字、添加文本框与高亮标记',
                      disabled: !hasPdfDocument || !documentKey,
                      onSelect: onOpenPdfEditor,
                    },
                  ]
                : []),
              { id: 'find', label: '查找', shortcut: 'Ctrl+F', checked: findOpen, disabled: !hasPdfDocument, onSelect: onToggleFind },
              { id: 'citation', label: '引用', title: '导出这篇论文的 BibTeX / RIS 条目', disabled: !hasPdfDocument || !documentKey, onSelect: onOpenCitation },
              { id: 'network', label: '引用网络', title: '查看这篇论文与本库其它论文的引用关系', disabled: !hasPdfDocument || !documentKey, onSelect: onOpenNetwork },
              ...(onDispatchToLab
                ? [{ id: 'dispatch-lab', label: '派发给 ReadX Lab', title: '打包本文上下文一键派发给 ReadX Lab 课题群复现或对比', disabled: !documentKey, onSelect: onDispatchToLab }]
                : []),
              { id: 'glossary', label: '学科术语库', title: '维护翻译与精读保护术语表', onSelect: onOpenGlossary },
              { id: 'export', label: '导出译文 PDF', title: '交给 LeePDF 重新生成整本译文 PDF', disabled: !hasPdfDocument || !documentKey, onSelect: onOpenExport },
              {
                id: 'snip',
                label: toolMode === 'snip' ? '取消框选' : '框选转 LaTeX',
                checked: toolMode === 'snip',
                title: '框选页面中的公式或表格区域，识别为 LaTeX / Markdown',
                disabled: !hasPdfDocument || !documentKey,
                onSelect: onToggleSnip,
              },
              {
                id: 'ink',
                label: toolMode === 'ink' ? '结束手写' : '手写墨迹',
                checked: toolMode === 'ink',
                title: '在 PDF 原文页上自由手写墨迹批注',
                disabled: !hasPdfDocument || !documentKey,
                onSelect: onToggleInk,
              },
            ],
          },
        ],
      });
    }

    const assistantTools: ReaderToolGroup['sections'][number]['tools'] = [
      { id: 'listening', label: '语音速听', disabled: !documentKey || !count, onSelect: onOpenListening },
      { id: 'podcast', label: '速听讲稿', title: '用 AI 生成 2 分钟速听讲稿', disabled: !documentKey, onSelect: onTogglePodcast },
      { id: 'flashcards', label: '闪卡复习', title: '复习这篇论文的批注、精读与术语闪卡', disabled: !documentKey, onSelect: onOpenFlashcards },
      { id: 'chat', label: 'AI 助教', checked: actualRightOpen && tab === 'chat', onSelect: () => onToggleAssistant('chat') },
    ];
    if (!epub) {
      assistantTools.push({
        id: 'close-reading',
        label: '精读五重奏',
        checked: actualRightOpen && tab === 'reading',
        onSelect: () => onToggleAssistant('reading'),
      });
    }
    groups.push({ id: 'assistant', label: '阅读辅助', sections: [{ tools: assistantTools }] });
    return groups;
  }, [
    actualLeftOpen,
    actualRightOpen,
    count,
    documentKey,
    epub,
    findOpen,
    focusMode,
    hasPdfDocument,
    onOpenCitation,
    onOpenExport,
    onOpenPdfEditor,
    onDispatchToLab,
    onOpenFlashcards,
    onOpenGlossary,
    onOpenListening,
    onOpenNetwork,
    onPopout,
    onToggleAssistant,
    onToggleFind,
    onToggleFocus,
    onToggleInk,
    onToggleLeftSidebar,
    onTogglePodcast,
    onToggleSnip,
    onToggleSplit,
    selected,
    splitOpen,
    tab,
    toolMode,
  ]);

  return (
    <header className="reader-toolbar" ref={toolbarRef}>
      <div className="reader-title-group">
        <GlassButtonGroup size="sm" material="clear" tint={0.62} aria-label="阅读器导航">
          <GlassButtonGroupItem
            aria-label="开关左侧目录 (Ctrl+\)"
            aria-pressed={actualLeftOpen}
            title="开关左侧目录 (Ctrl+\)"
            onClick={onToggleLeftSidebar}
          >
            <Icon name="sidebar" size={14} />
          </GlassButtonGroupItem>
          <GlassButtonGroupSeparator />
          <GlassButtonGroupItem onClick={onBack} reveal="书库" aria-label="返回书库">
            <Icon name="left" size={14} />
          </GlassButtonGroupItem>
        </GlassButtonGroup>
        <span className="reader-title" title={[selected?.title, selected?.translatedTitle].filter(Boolean).join('\n')}>
          {selected?.title ?? '未选择文档'}
        </span>
      </div>
      {!isMarkdownOrTxt ? (
        <Segmented
          ariaLabel="阅读模式"
          value={mode}
          onChange={onSwitchMode}
          options={[
            { value: 'parallel', label: '双语' },
            { value: 'source', label: '原文' },
            { value: 'translation', label: '译文', disabled: epub },
          ]}
        />
      ) : null}
      {!epub && onOpenPdfEditor ? (
        <button
          type="button"
          className="rx-btn secondary sm"
          disabled={!hasPdfDocument || !documentKey}
          onClick={onOpenPdfEditor}
          title="旋转/重排/删插 PDF 页面，或添加白底改字框、自由文本框与高亮标记"
        >
          <Icon name="pen" size={13} />
          <span style={{ marginLeft: 4 }}>编辑 PDF</span>
        </button>
      ) : null}
      {toolMode === 'ink' ? (
        <RxNotesColorBar
          value={inkColor}
          colors={INK_COLORS}
          onChange={(c) => onInkColorChange(c as 'rose' | 'sky' | 'amber' | 'green' | 'violet')}
        />
      ) : null}
      <ReaderFocusTimer
        docKey={documentKey}
        onRunningChange={onFocusTimerRunningChange}
      />
      <ReaderToolbarMenus groups={toolGroups} />
      <IconButton
        size="sm"
        icon="panel"
        label="开关右侧助教栏 (Ctrl+.)"
        active={actualRightOpen}
        onClick={onToggleRightSidebar}
      />
    </header>
  );
});
