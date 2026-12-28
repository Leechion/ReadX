import { memo, useMemo, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, ReactNode, RefObject } from 'react';
import type { DocumentSummary, PDFLayout } from '@cbct/shared';
import { segmentParagraph } from '@cbct/shared';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { Annotation, AnnotationStroke, EPUBSection, TranslationPreview } from '../../api/client';
import type { useAnnotations } from '../../hooks/useAnnotations';
import type { ReadingMode } from '../../hooks/useReaderLayout';
import type { ListeningPane } from '../../lib/listening';
import { AssistantSidebar, type AssistantTab } from '../AssistantPanels';
import { EPUBView } from '../EPUBView';
import { ReaderSailingOutline, type ReaderOutlineEntry } from '../leibox';
import type { ParagraphQuestion, SelectedParagraph } from '../ParagraphActions';
import { PDFDocumentView, type PDFFindReport, type PDFFindState, type PendingSelection } from '../PDFView';
import { ResizeHandle } from '../ResizeHandle';
import { SplitReaderPane } from '../SplitReaderPane';
import { MarkdownDocumentEditor } from './MarkdownDocumentEditor';

export interface NavigationItem {
  title: string;
  page: number;
  depth: number;
  y?: number;
}

export interface ReaderCanvasProps {
  panelRoot: RefObject<HTMLDivElement | null>;
  panes: RefObject<HTMLDivElement | null>;
  findInput: RefObject<HTMLInputElement | null>;
  epub: boolean;
  documentKey: string | null;
  selected: DocumentSummary | null;
  documents: DocumentSummary[];
  mode: ReadingMode;
  swapped: boolean;
  onToggleSwap: () => void;
  divider: number;
  onDividerChange: (value: number) => void;
  onStartDividerDrag: (event: ReactPointerEvent) => void;
  focusMode: boolean;
  actualLeftOpen: boolean;
  actualRightOpen: boolean;
  visibleLeft: number;
  visibleRight: number;
  visibleSplit: number;
  focusLeftWidth: number;
  focusRightWidth: number;
  onResizeLeft: (value: number) => void;
  onResetLeft: () => void;
  onResizeRight: (value: number) => void;
  onResetRight: () => void;
  splitOpen: boolean;
  onCloseSplit: () => void;
  onResizeSplit: (value: number) => void;
  onResetSplit: () => void;
  navigation: NavigationItem[];
  activeNavigationIndex: number;
  onSelectNavigation: (index: number, page: number, y?: number) => void;
  count: number;
  current: number;
  onNavigatePage: (page: number, y?: number) => void;
  onPage: (page: number) => void;
  pdfDocument: PDFDocumentProxy | null;
  pdfError: string | null;
  pdfIndexing: string | null;
  translatedPdfDocument: PDFDocumentProxy | null;
  translatedPdfError: string | null;
  liveRenderedPdfDocument: PDFDocumentProxy | null;
  liveRenderedPageNumber: number | undefined;
  liveTranslationPreview: TranslationPreview | null;
  liveTranslationProgress: string;
  section: EPUBSection | null;
  error: string;
  paragraphs: string[];
  pdfLayout: PDFLayout | null;
  sourceZoom: number;
  onSourceZoomChange: (zoom: number) => void;
  translatedZoom: number;
  onTranslatedZoomChange: (zoom: number) => void;
  navigationRequest: { page: number; y?: number; viewportOffset?: number; instant?: boolean; nonce: number };
  translationNavigationRequest: { page: number; y?: number; viewportOffset?: number; instant?: boolean; nonce: number };
  annotations: ReturnType<typeof useAnnotations>;
  focusedAnnotationId: string | null;
  onSelect: (value: PendingSelection, pane?: ListeningPane) => void;
  onParagraphEPUB: (paragraph: SelectedParagraph) => void;
  onParagraphPDF: (paragraph: SelectedParagraph) => void;
  onAnnotationClick: (annotation: Annotation, position: { top: number; left: number }) => void;
  onMarginNoteEdit: (item: Annotation) => void;
  onMarginNoteGeometry: (item: Annotation, noteRect: { x: number; y: number; width: number; height: number }) => Promise<void>;
  toolMode: 'select' | 'snip' | 'ink';
  inkColor: 'rose' | 'sky' | 'amber' | 'green' | 'violet';
  onRegionSnip: (payload: { page: number; imageBase64: string }) => void;
  onInkCommit: (payload: { page: number; strokes: AnnotationStroke[] }) => Promise<void>;
  findOpen: boolean;
  findScope: 'source' | 'translated';
  findQuery: string;
  findCase: boolean;
  findTotal: number;
  findStatus: string;
  findState: PDFFindState | null;
  onFindQueryChange: (value: string) => void;
  onFindCaseChange: (value: boolean) => void;
  onStepFind: (delta: number) => void;
  onCloseFind: () => void;
  onFindReport: (report: PDFFindReport) => void;
  flashing: boolean;
  onLastPane: (pane: ListeningPane) => void;
  onOpenDocument?: (key: string) => void;
  onCite: (page: number) => void;
  onFocusAnnotation: (id: string, page: number | null) => void;
  tab: AssistantTab;
  onTabChange: (tab: AssistantTab) => void;
  paragraphQuestion: ParagraphQuestion | null;
  onDocumentSaved?: () => void;
  paperOverlay?: ReactNode;
}

export const ReaderCanvas = memo(function ReaderCanvas({
  panelRoot,
  panes,
  findInput,
  epub,
  documentKey,
  selected,
  documents,
  mode,
  swapped,
  onToggleSwap,
  divider,
  onDividerChange,
  onStartDividerDrag,
  focusMode,
  actualLeftOpen,
  actualRightOpen,
  visibleLeft,
  visibleRight,
  visibleSplit,
  focusLeftWidth,
  focusRightWidth,
  onResizeLeft,
  onResetLeft,
  onResizeRight,
  onResetRight,
  splitOpen,
  onCloseSplit,
  onResizeSplit,
  onResetSplit,
  navigation,
  activeNavigationIndex,
  onSelectNavigation,
  count,
  current,
  onNavigatePage,
  onPage,
  pdfDocument,
  pdfError,
  pdfIndexing,
  translatedPdfDocument,
  translatedPdfError,
  liveRenderedPdfDocument,
  liveRenderedPageNumber,
  liveTranslationPreview,
  liveTranslationProgress,
  section,
  error,
  paragraphs,
  pdfLayout,
  sourceZoom,
  onSourceZoomChange,
  translatedZoom,
  onTranslatedZoomChange,
  navigationRequest,
  translationNavigationRequest,
  annotations,
  focusedAnnotationId,
  onSelect,
  onParagraphEPUB,
  onParagraphPDF,
  onAnnotationClick,
  onMarginNoteEdit,
  onMarginNoteGeometry,
  toolMode,
  inkColor,
  onRegionSnip,
  onInkCommit,
  findOpen,
  findScope,
  findQuery,
  findCase,
  findTotal,
  findStatus,
  findState,
  onFindQueryChange,
  onFindCaseChange,
  onStepFind,
  onCloseFind,
  onFindReport,
  flashing,
  onLastPane,
  onOpenDocument,
  onCite,
  onFocusAnnotation,
  tab,
  onTabChange,
  paragraphQuestion,
  onDocumentSaved,
  paperOverlay,
}: ReaderCanvasProps) {
  const [hoveredPreviewBlock, setHoveredPreviewBlock] = useState<number | null>(null);

  const sailingItems = useMemo<ReaderOutlineEntry[]>(
    () =>
      navigation.length > 0
        ? navigation
        : Array.from({ length: count }, (_, i) => ({
            title: `Page ${i + 1}`,
            page: i + 1,
            depth: 0,
          })),
    [navigation, count],
  );
  const resolvedActiveOutlineIndex = useMemo(() => {
    if (navigation.length > 0) {
      if (activeNavigationIndex >= 0) return activeNavigationIndex;
      let fallback = 0;
      for (let i = 0; i < navigation.length; i++) {
        if (navigation[i]!.page <= current) fallback = i;
      }
      return fallback;
    }
    return Math.max(0, Math.min(current - 1, Math.max(0, count - 1)));
  }, [navigation, activeNavigationIndex, current, count]);

  const isMarkdownOrTxt = selected?.format === 'md' || selected?.format === 'txt';

  const source = (
    <div
      className="publication-pane"
      data-listening-pane="original"
      onPointerDownCapture={() => onLastPane('original')}
      style={{ flex: mode === 'parallel' ? `0 0 calc((100% - 1px) * ${divider / 100})` : 1 }}
    >
      {isMarkdownOrTxt && documentKey ? (
        <MarkdownDocumentEditor
          documentKey={documentKey}
          selected={selected}
          activeSectionOrdinal={current}
          onSaved={onDocumentSaved}
        />
      ) : epub ? (
        section ? (
          <EPUBView
            documentKey={documentKey!}
            section={section}
            annotations={annotations.items}
            focusedId={focusedAnnotationId}
            onSelect={onSelect}
            paragraphMode
            onParagraph={onParagraphEPUB}
          />
        ) : (
          <p className="p-6">{error || '加载章节…'}</p>
        )
      ) : pdfDocument ? (
        <PDFDocumentView
          document={pdfDocument}
          documentKey={documentKey ?? undefined}
          zoom={sourceZoom}
          onZoomChange={onSourceZoomChange}
          page={current}
          onPage={(value) => onPage(Math.min(value, count || value))}
          navigationRequest={navigationRequest}
          annotations={annotations.items}
          focusedId={focusedAnnotationId}
          onSelect={(value) => onSelect({ ...value, marginAllowed: true })}
          onText={() => undefined}
          layout={pdfLayout}
          paragraphMode
          onParagraph={onParagraphPDF}
          onAnnotationClick={onAnnotationClick}
          onMarginNoteEdit={onMarginNoteEdit}
          onMarginNoteGeometry={onMarginNoteGeometry}
          toolMode={toolMode}
          inkColor={inkColor}
          onRegionSnip={onRegionSnip}
          onInkCommit={onInkCommit}
          find={findScope === 'source' ? findState : null}
          onFind={findScope === 'source' ? onFindReport : undefined}
        />
      ) : (
        <div className="translation-document">
          <p className="text-bad">{pdfError || '加载 PDF…'}</p>
          {paragraphs.map((text, index) => (
            <p key={index}>
              {segmentParagraph(
                text,
                annotations.items.filter((item) => item.page === current),
              ).map((part, n) =>
                part.annotationId ? (
                  <mark key={n} className={`ann-${part.kind}-${part.color}`}>
                    {part.text}
                  </mark>
                ) : (
                  part.text
                ),
              )}
            </p>
          ))}
        </div>
      )}
    </div>
  );

  const translated = (
    <div
      className="publication-pane"
      data-listening-pane="translation"
      data-listening-single-page={!translatedPdfDocument && liveRenderedPdfDocument ? liveRenderedPageNumber : undefined}
      onPointerDownCapture={() => onLastPane('translation')}
      style={{ flex: mode === 'parallel' ? `0 0 calc((100% - 1px) * ${(100 - divider) / 100})` : 1 }}
    >
      {epub ? (
        <div className="translation-document">
          <p>LeePDF 排版译文只适用于 PDF。章节型文档请阅读原文。</p>
        </div>
      ) : translatedPdfDocument ? (
        <PDFDocumentView
          document={translatedPdfDocument}
          isTranslated
          zoom={translatedZoom}
          onZoomChange={onTranslatedZoomChange}
          page={Math.min(current, translatedPdfDocument.numPages)}
          onPage={(value) => onPage(Math.min(value, count || value))}
          navigationRequest={translationNavigationRequest}
          annotations={annotations.items}
          focusedId={focusedAnnotationId}
          onSelect={(value) => onSelect(value, 'translation')}
          onText={() => undefined}
          onAnnotationClick={onAnnotationClick}
          find={findScope === 'translated' ? findState : null}
          onFind={findScope === 'translated' ? onFindReport : undefined}
        />
      ) : liveRenderedPdfDocument ? (
        <PDFDocumentView
          document={liveRenderedPdfDocument}
          isTranslated
          zoom={translatedZoom}
          onZoomChange={onTranslatedZoomChange}
          page={1}
          onPage={() => undefined}
          navigationRequest={{ page: 1, nonce: current }}
          annotations={[]}
          focusedId={null}
          onSelect={(value) => onSelect(value, 'translation')}
          onText={() => undefined}
          onAnnotationClick={onAnnotationClick}
        />
      ) : liveTranslationPreview?.blocks.length ? (
        <div className="translation-document live-translation-preview" data-listening-page={liveTranslationPreview.page} aria-live="polite">
          {liveTranslationPreview.blocks.map((block, index) => (
            <section
              className="live-translation-block"
              data-listening-block={index}
              data-hovered={hoveredPreviewBlock === index ? 'true' : undefined}
              onMouseEnter={() => setHoveredPreviewBlock(index)}
              onMouseLeave={() => setHoveredPreviewBlock((cur) => (cur === index ? null : cur))}
              key={`${index}-${block.source.slice(0, 32)}`}
            >
              <p>{block.target}</p>
            </section>
          ))}
        </div>
      ) : (
        <div className="translation-document">
          <p>{liveTranslationProgress || translatedPdfError || '正在等待 LeePDF 逐页翻译…'}</p>
        </div>
      )}
    </div>
  );

  return (
    <div className="reader-panels" ref={panelRoot}>
      <aside
        className="reader-sidebar"
        data-open={actualLeftOpen}
        aria-hidden={!actualLeftOpen}
        inert={!actualLeftOpen}
        style={{ width: focusMode ? (actualLeftOpen ? focusLeftWidth : 0) : visibleLeft, flexBasis: visibleLeft }}
      >
        <ReaderSailingOutline
          headingLabel={epub ? '章节目录' : 'Contents'}
          items={sailingItems}
          activeIndex={resolvedActiveOutlineIndex}
          panesRef={panes}
          open={actualLeftOpen}
          indexingStatus={!epub ? pdfIndexing : null}
          onSyncPage={(targetPage) => onPage(Math.min(targetPage, count || targetPage))}
          onSelectEntry={(index, item) => {
            if (navigation.length > 0) {
              onSelectNavigation(index, item.page, typeof item.y === 'number' ? item.y : undefined);
            } else {
              onNavigatePage(item.page);
            }
          }}
        />
      </aside>

      <ResizeHandle
        label="调整目录宽度"
        value={visibleLeft}
        onStart={() => {
          const start = visibleLeft;
          return (delta) => onResizeLeft(start + delta);
        }}
        onStep={(delta) => onResizeLeft(visibleLeft + delta)}
        onReset={onResetLeft}
      />

      <div ref={panes} className={`translation-panes${flashing ? ' cite-flash' : ''}`}>
        {findOpen && !epub ? (
          <div className="reader-find-bar" role="search">
            <input
              ref={findInput}
              type="text"
              value={findQuery}
              onChange={(event) => onFindQueryChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  onStepFind(event.shiftKey ? -1 : 1);
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  onCloseFind();
                }
              }}
              placeholder={findScope === 'translated' ? '在译文中查找' : '在原文中查找'}
              aria-label="查找内容"
            />
            <span className="reader-find-count" aria-live="polite">{findStatus}</span>
            <button type="button" onClick={() => onStepFind(-1)} disabled={!findTotal} title="上一处（Shift+Enter）" aria-label="上一处">↑</button>
            <button type="button" onClick={() => onStepFind(1)} disabled={!findTotal} title="下一处（Enter）" aria-label="下一处">↓</button>
            <label className="reader-find-option">
              <input
                type="checkbox"
                checked={findCase}
                onChange={(event) => onFindCaseChange(event.target.checked)}
              />
              区分大小写
            </label>
            <button type="button" onClick={onCloseFind} aria-label="关闭查找" title="关闭查找（Esc）">×</button>
          </div>
        ) : null}

        {mode === 'source' ? (
          source
        ) : mode === 'translation' ? (
          translated
        ) : (
          <>
            {swapped ? translated : source}
            <div
              className="translation-divider"
              role="separator"
              aria-orientation="vertical"
              aria-valuemin={5}
              aria-valuemax={95}
              aria-valuenow={divider}
              aria-label="调整原文和译文宽度"
              tabIndex={0}
              onPointerDown={onStartDividerDrag}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                event.preventDefault();
                const direction = event.key === 'ArrowRight' ? 2 : -2;
                onDividerChange(Math.min(95, Math.max(5, divider + (swapped ? -direction : direction))));
              }}
            />
            {swapped ? source : translated}
            <button
              className="translation-swap"
              style={{ left: `clamp(18px, ${swapped ? 100 - divider : divider}%, calc(100% - 18px))` }}
              onClick={onToggleSwap}
              aria-label="交换原文和译文"
            >
              ⇄
            </button>
          </>
        )}
        {paperOverlay}
      </div>

      {splitOpen && !epub && documentKey ? (
        <>
          <ResizeHandle
            label="调整双篇对照宽度"
            value={visibleSplit}
            onStart={() => {
              const start = visibleSplit;
              return (delta) => onResizeSplit(start - delta);
            }}
            onStep={(delta) => onResizeSplit(visibleSplit - delta)}
            onReset={onResetSplit}
          />
          <SplitReaderPane
            documents={documents}
            primaryKey={documentKey}
            width={visibleSplit}
            onOpenDocument={onOpenDocument}
            onClose={onCloseSplit}
          />
        </>
      ) : null}

      <ResizeHandle
        label="调整 AI 助教侧栏宽度"
        value={visibleRight}
        onStart={() => {
          const start = visibleRight;
          return (delta) => onResizeRight(start - delta);
        }}
        onStep={(delta) => onResizeRight(visibleRight + delta)}
        onReset={onResetRight}
      />

      <aside
        className="assistant-sidebar"
        data-open={actualRightOpen}
        aria-hidden={!actualRightOpen}
        inert={!actualRightOpen}
        style={{ width: focusMode ? (actualRightOpen ? focusRightWidth : 0) : visibleRight, flexBasis: visibleRight }}
      >
        <AssistantSidebar
          key={documentKey}
          apiKey={documentKey}
          document={selected}
          pdfDocument={pdfDocument}
          format={epub ? 'epub' : 'pdf'}
          onCite={onCite}
          annotations={annotations}
          onFocusAnnotation={onFocusAnnotation}
          tab={tab}
          onTabChange={onTabChange}
          paragraphQuestion={paragraphQuestion}
        />
      </aside>
    </div>
  );
});
