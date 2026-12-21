import { memo } from 'react';
import type { RefObject } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import { api, type NewAnnotation, type OCRRegionResult } from '../../api/client';
import type { ReaderSpeakingPosition } from '../../hooks/useListeningHighlight';
import type { ListeningBlock, ListeningCue, ListeningPane, ListeningSource } from '../../lib/listening';
import { buildQuickIdeaEvidence } from '../../lib/researchIdeas';
import { AppDialog } from '../AppDialog';
import { CitationExportDialog } from '../CitationExportDialog';
import { CitationNetworkDialog } from '../CitationNetworkDialog';
import { ExportPDFDialog } from '../ExportPDFDialog';
import { FlashcardsDialog } from '../FlashcardsDialog';
import { GlossaryDialog } from '../GlossaryDialog';
import { ListeningDialog } from '../ListeningDialog';
import { ParagraphActions, type SelectedParagraph } from '../ParagraphActions';
import { Icon } from '../ui/Icon';
import type { PendingSelection } from '../PDFView';
import { Button, IconButton } from '../ui/Primitives';

export interface MarginDraft {
  page: number;
  id?: string;
  text: string;
  color: string;
  quote?: string;
  selection?: NewAnnotation;
  pageAspect?: number;
}

export interface IdeaDraft {
  quote: string;
  page: number | null;
  question: string;
  hypothesis: string;
  saving: boolean;
  error: string;
  saved: boolean;
}

export interface SnipDraft {
  page: number;
  imageBase64: string;
  target: 'auto' | 'formula' | 'table';
  busy: boolean;
  result: OCRRegionResult | null;
  error: string;
}

export interface ActiveListeningState {
  id: number;
  key: string;
  page: number;
  selection: ListeningBlock;
  selectionPage: number;
  selectionPane: ListeningPane;
  source: ListeningSource;
  sync?: { source: ListeningSource; nonce: number };
}

export interface ReaderModalsProps {
  documentKey: string | null;
  selected: DocumentSummary | null;
  epub: boolean;
  current: number;
  pdfPageCount: number | null;
  // Listening
  activeListening: ActiveListeningState | null;
  readAloudText: (source: ListeningSource, signal: AbortSignal) => Promise<ListeningBlock[]>;
  onListeningStart: (source: ListeningSource) => void;
  onListeningCue: (source: ListeningSource, cue: ListeningCue | null) => void;
  onCloseListening: () => void;
  // ParagraphActions
  selectedParagraph: SelectedParagraph | null;
  onCloseParagraph: () => void;
  onTranslateParagraph: (paragraph: SelectedParagraph) => void;
  onAskParagraph: (paragraph: SelectedParagraph) => void;
  // Margin note
  marginDraft: MarginDraft | null;
  marginBusy: boolean;
  marginError: string;
  onMarginDraftChange: (draft: MarginDraft | null) => void;
  onSaveMarginNote: () => void;
  onDeleteMarginNote: () => void;
  // Selection toolbar
  pending: PendingSelection | null;
  selectionToolbarRef: RefObject<HTMLDivElement | null>;
  color: string;
  onColorChange: (color: string) => void;
  note: string;
  onNoteChange: (value: string) => void;
  tags: string;
  onTagsChange: (value: string) => void;
  saving: boolean;
  error: string;
  onOpenListeningQuote: (quote: string) => void;
  onCreateAnnotation: (kind: string) => void;
  onOpenMarginFromPending: () => void;
  onOpenIdeaFromPending: () => void;
  onAskAIFromPending: () => void;
  // Dialogs
  exportOpen: boolean;
  onCloseExport: () => void;
  citationOpen: boolean;
  onCloseCitation: () => void;
  networkOpen: boolean;
  onCloseNetwork: () => void;
  onOpenDocument?: (key: string) => void;
  flashcardsOpen: boolean;
  onCloseFlashcards: () => void;
  onNavigatePage: (page: number) => void;
  glossaryOpen: boolean;
  onCloseGlossary: () => void;
  // Quick idea
  ideaDraft: IdeaDraft | null;
  onIdeaDraftChange: (updater: IdeaDraft | null | ((cur: IdeaDraft | null) => IdeaDraft | null)) => void;
  // Region OCR snip
  snipDraft: SnipDraft | null;
  onCloseSnip: () => void;
  onRunRegionOCR: (pageNum: number, imageBase64: string, target: 'auto' | 'formula' | 'table') => void;
}

export const ReaderModals = memo(function ReaderModals({
  documentKey,
  selected,
  epub,
  current,
  pdfPageCount,
  activeListening,
  readAloudText,
  onListeningStart,
  onListeningCue,
  onCloseListening,
  selectedParagraph,
  onCloseParagraph,
  onTranslateParagraph,
  onAskParagraph,
  marginDraft,
  marginBusy,
  marginError,
  onMarginDraftChange,
  onSaveMarginNote,
  onDeleteMarginNote,
  pending,
  selectionToolbarRef,
  color,
  onColorChange,
  note,
  onNoteChange,
  tags,
  onTagsChange,
  saving,
  error,
  onOpenListeningQuote,
  onCreateAnnotation,
  onOpenMarginFromPending,
  onOpenIdeaFromPending,
  onAskAIFromPending,
  exportOpen,
  onCloseExport,
  citationOpen,
  onCloseCitation,
  networkOpen,
  onCloseNetwork,
  onOpenDocument,
  flashcardsOpen,
  onCloseFlashcards,
  onNavigatePage,
  glossaryOpen,
  onCloseGlossary,
  ideaDraft,
  onIdeaDraftChange,
  snipDraft,
  onCloseSnip,
  onRunRegionOCR,
}: ReaderModalsProps) {
  return (
    <>
      {activeListening ? (
        <ListeningDialog
          key={activeListening.id}
          sourceLabel={epub ? '本章' : '本页'}
          selection={activeListening.selection}
          hasTranslation={!epub}
          initialSource={activeListening.source}
          syncSource={activeListening.sync}
          readText={readAloudText}
          onStart={onListeningStart}
          onCue={onListeningCue}
          onClose={onCloseListening}
        />
      ) : null}

      {selectedParagraph && documentKey ? (
        <ParagraphActions
          key={`${current}-${selectedParagraph.index}-${selectedParagraph.text}`}
          paragraph={selectedParagraph}
          onClose={onCloseParagraph}
          onTranslate={() => onTranslateParagraph(selectedParagraph)}
          onAsk={() => onAskParagraph(selectedParagraph)}
        />
      ) : null}

      {marginDraft ? (
        <AppDialog open onClose={() => onMarginDraftChange(null)} busy={marginBusy} className="margin-note-dialog" aria-labelledby="margin-note-title">
          <header className="margin-note-dialog-head">
            <div>
              <span className="margin-note-page">页边笔记 <i /> 第 {marginDraft.page} 页</span>
              <h2 id="margin-note-title">{marginDraft.id ? '编辑笔记' : '写在页边'}</h2>
              <p>把读到这里的想法，留在原文旁边。</p>
            </div>
            <button type="button" className="margin-note-close" aria-label="关闭" disabled={marginBusy} onClick={() => onMarginDraftChange(null)}>×</button>
          </header>
          {(marginDraft.quote || marginDraft.selection?.quote) ? (
            <div className="margin-note-quote">
              <span>原文选段</span>
              <p>{marginDraft.quote || marginDraft.selection?.quote}</p>
            </div>
          ) : null}
          <div className="margin-note-writing" data-color={marginDraft.color}>
            <label htmlFor="margin-note-input">你的笔记</label>
            <textarea
              id="margin-note-input"
              autoFocus
              aria-label="页边笔记内容"
              maxLength={8000}
              rows={5}
              value={marginDraft.text}
              onChange={(event) => onMarginDraftChange({ ...marginDraft, text: event.target.value })}
              placeholder="在这里写下你的想法…"
            />
          </div>
          <div className="margin-note-options">
            <fieldset>
              <legend>墨迹颜色</legend>
              <div className="margin-note-colors">
                {([
                  { id: 'sky', label: '蓝色' },
                  { id: 'amber', label: '棕色' },
                  { id: 'rose', label: '红色' },
                  { id: 'green', label: '绿色' },
                  { id: 'violet', label: '紫色' },
                ] as const).map((item) => (
                  <button
                    type="button"
                    key={item.id}
                    className={`margin-note-color margin-note-color--${item.id}`}
                    aria-label={item.label}
                    title={item.label}
                    aria-pressed={marginDraft.color === item.id}
                    disabled={marginBusy}
                    onClick={() => onMarginDraftChange({ ...marginDraft, color: item.id })}
                  >
                    <span />
                  </button>
                ))}
              </div>
            </fieldset>
            <p>保存后可拖动笔记，调整位置和大小。</p>
          </div>
          {marginError ? <p role="alert" className="margin-note-error">{marginError}</p> : null}
          <footer className="margin-note-dialog-actions">
            {marginDraft.id ? (
              <button type="button" className="margin-note-delete" disabled={marginBusy} onClick={onDeleteMarginNote}>删除笔记</button>
            ) : <span />}
            <button type="button" className="margin-note-cancel" disabled={marginBusy} onClick={() => onMarginDraftChange(null)}>取消</button>
            <button type="button" className="margin-note-save" disabled={marginBusy || !marginDraft.text.trim()} onClick={onSaveMarginNote}>
              {marginBusy ? '保存中…' : '保存笔记'}
            </button>
          </footer>
        </AppDialog>
      ) : null}

      {pending ? (
        <div
          ref={selectionToolbarRef}
          role="dialog"
          aria-label="选区批注"
          className="selection-toolbar"
          style={{
            top: Math.min(pending.top + 8, window.innerHeight - 245),
            left: Math.max(8, Math.min(pending.left, window.innerWidth - 360)),
          }}
        >
          <div className="selection-colors" role="radiogroup" aria-label="批注颜色">
            {([
              { id: 'amber', label: '琥珀' },
              { id: 'rose', label: '玫红' },
              { id: 'sky', label: '天蓝' },
              { id: 'green', label: '青绿' },
              { id: 'violet', label: '紫色' },
            ] as const).map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={color === item.id}
                aria-label={item.label}
                title={item.label}
                className={`selection-color-dot ${item.id}${color === item.id ? ' active' : ''}`}
                onClick={() => onColorChange(item.id)}
              />
            ))}
          </div>
          <p className="selection-quote">{pending.annotation.quote.slice(0, 100)}</p>
          <textarea
            aria-label="批注或问题"
            placeholder="批注或问题（可选）"
            value={note}
            onChange={(event) => onNoteChange(event.target.value)}
          />
          <input
            aria-label="批注标签"
            placeholder="标签，用逗号分隔"
            value={tags}
            onChange={(event) => onTagsChange(event.target.value)}
          />
          <div className="selection-actions">
            <button type="button" onClick={() => onOpenListeningQuote(pending.annotation.quote)}>朗读选区</button>
            {(['highlight', 'underline', 'question'] as const).map((kind) => (
              <button key={kind} disabled={saving} onClick={() => onCreateAnnotation(kind)}>
                {{ highlight: '高亮', underline: '下划线', question: '问题批注' }[kind]}
              </button>
            ))}
            {pending.marginAllowed && pending.annotation.page && pending.annotation.locator?.kind === 'pdf' && pending.annotation.locator.rects?.length ? (
              <button type="button" disabled={saving} onClick={onOpenMarginFromPending} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <Icon name="pen" size={12} />
                <span>写笔记</span>
              </button>
            ) : null}
            <button type="button" disabled={saving || !documentKey} onClick={onOpenIdeaFromPending} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <Icon name="lightbulb" size={12} />
              <span>存为想法</span>
            </button>
            <button onClick={onAskAIFromPending}>问 AI</button>
          </div>
          {error ? <p role="alert" className="text-bad">{error}</p> : null}
        </div>
      ) : null}

      {exportOpen && !epub && pdfPageCount && documentKey ? (
        <ExportPDFDialog documentKey={documentKey} pageCount={pdfPageCount} onClose={onCloseExport} />
      ) : null}

      {citationOpen && documentKey ? (
        <CitationExportDialog keys={[documentKey]} scopeLabel={selected?.title || documentKey} onClose={onCloseCitation} />
      ) : null}

      {networkOpen && documentKey ? (
        <CitationNetworkDialog documentKey={documentKey} onOpenDocument={onOpenDocument} onClose={onCloseNetwork} />
      ) : null}

      {flashcardsOpen && documentKey ? (
        <FlashcardsDialog
          open={flashcardsOpen}
          documentKey={documentKey}
          documentTitle={selected?.title}
          onClose={onCloseFlashcards}
          onOpenAtPage={(_k, targetPage) => onNavigatePage(targetPage)}
        />
      ) : null}

      {glossaryOpen ? <GlossaryDialog open={glossaryOpen} onClose={onCloseGlossary} /> : null}

      {ideaDraft && documentKey ? (
        <AppDialog open onClose={() => onIdeaDraftChange(null)} busy={ideaDraft.saving} closeOnBackdrop>
          <div className="flex flex-col gap-3">
            <header className="flex items-start justify-between gap-2">
              <div>
                <p className="text-xs uppercase tracking-wider text-ink-faint m-0">QUICK IDEA CAPTURE</p>
                <h2 className="text-base font-semibold text-ink m-0 mt-0.5">沉淀为研究想法</h2>
              </div>
              <IconButton size="sm" icon="x" label="关闭" onClick={() => onIdeaDraftChange(null)} />
            </header>
            <div className="rounded-lg bg-surface-soft border border-line p-2.5 text-xs text-ink-muted">
              <strong className="text-ink">关联原文（P{ideaDraft.page ?? current}）：</strong>
              “{ideaDraft.quote}”
            </div>
            <input
              type="text"
              className="rx-input"
              placeholder="核心研究问题 (Question)"
              value={ideaDraft.question}
              onChange={(e) => onIdeaDraftChange((c) => (c ? { ...c, question: e.target.value } : c))}
            />
            <textarea
              rows={2}
              className="rx-input"
              placeholder="研究假设或改进思路 (Hypothesis，可选)"
              value={ideaDraft.hypothesis}
              onChange={(e) => onIdeaDraftChange((c) => (c ? { ...c, hypothesis: e.target.value } : c))}
            />
            {ideaDraft.error ? <p role="alert" className="text-xs text-bad m-0">{ideaDraft.error}</p> : null}
            <div className="flex items-center justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => onIdeaDraftChange(null)}>取消</Button>
              <Button
                variant="primary"
                size="sm"
                disabled={ideaDraft.saving}
                onClick={() => {
                  const snap = ideaDraft;
                  onIdeaDraftChange((c) => (c ? { ...c, saving: true, error: '' } : c));
                  const evidence = buildQuickIdeaEvidence({
                    paperKey: documentKey,
                    paperTitle: selected?.title || documentKey,
                    page: snap.page,
                    excerpt: snap.quote,
                  });
                  void api.createIdea({
                    question: snap.question.trim() || snap.quote.slice(0, 80),
                    observation: snap.quote,
                    hypothesis: snap.hypothesis.trim(),
                    status: 'Idea',
                    evidence: [evidence],
                  }).then(() => {
                    onIdeaDraftChange(null);
                  }).catch((cause) => {
                    onIdeaDraftChange((c) => (c ? { ...c, saving: false, error: cause instanceof Error ? cause.message : String(cause) } : c));
                  });
                }}
              >
                {ideaDraft.saving ? '保存中…' : '保存到研究想法画布'}
              </Button>
            </div>
          </div>
        </AppDialog>
      ) : null}

      {snipDraft ? (
        <AppDialog
          open
          onClose={onCloseSnip}
          busy={snipDraft.busy}
          closeOnBackdrop
          className="ocr-region-dialog"
          aria-labelledby="ocr-region-title"
        >
          <div className="ocr-region-body">
            <header className="ocr-region-head">
              <div>
                <h2 id="ocr-region-title">局部区域识别 → LaTeX / Markdown（第 {snipDraft.page} 页）</h2>
                <p>截取选中区域送入视觉模型转写公式或三线表。</p>
              </div>
              <button type="button" disabled={snipDraft.busy} onClick={onCloseSnip} aria-label="关闭">
                ×
              </button>
            </header>
            <div className="ocr-region-preview">
              <img src={snipDraft.imageBase64} alt="选中截图预览" />
              <div className="ocr-region-modes" role="group" aria-label="识别模式">
                {([
                  { id: 'auto', label: '自动识别' },
                  { id: 'formula', label: '数学公式' },
                  { id: 'table', label: '表格' },
                ] as const).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={snipDraft.target === item.id ? 'active' : ''}
                    disabled={snipDraft.busy}
                    onClick={() => onRunRegionOCR(snipDraft.page, snipDraft.imageBase64, item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
            {snipDraft.busy ? (
              <p className="ocr-region-status" role="status">正在识别截图内容…</p>
            ) : snipDraft.error ? (
              <p className="latex-alert error" role="alert">{snipDraft.error}</p>
            ) : snipDraft.result ? (
              <div className="ocr-region-results">
                <div className="ocr-region-block">
                  <div className="ocr-region-block-head">
                    <strong>LaTeX 代码（{snipDraft.result.detectedKind}）</strong>
                    <button
                      type="button"
                      onClick={() => void navigator.clipboard?.writeText(snipDraft.result!.latex)}
                    >
                      复制 LaTeX
                    </button>
                  </div>
                  <pre>{snipDraft.result.latex}</pre>
                </div>
                <div className="ocr-region-block">
                  <div className="ocr-region-block-head">
                    <strong>Markdown</strong>
                    <button
                      type="button"
                      onClick={() => void navigator.clipboard?.writeText(snipDraft.result!.markdown)}
                    >
                      复制 Markdown
                    </button>
                  </div>
                  <pre>{snipDraft.result.markdown}</pre>
                </div>
              </div>
            ) : null}
          </div>
        </AppDialog>
      ) : null}
    </>
  );
});

export type { ReaderSpeakingPosition };
