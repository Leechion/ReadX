import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DocumentSummary, PDFLayout } from '@cbct/shared';
import { isSectionFormat, pageParagraphs, statusLabel } from '@cbct/shared';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { api, ApiError, type Annotation, type AnnotationStroke, type DocumentJob, type EPUBSection, type TranslationPreview } from '../api/client';
import { loadPDFParagraphLayout } from '../api/pdfParagraphs';
import type { useAnnotations } from '../hooks/useAnnotations';
import type { DocumentPhase } from '../hooks/useDocument';
import { useListeningHighlight, type ReaderSpeakingPosition } from '../hooks/useListeningHighlight';
import { useReaderLayout, type ReadingMode } from '../hooks/useReaderLayout';
import { listeningMatchChar, type ListeningBlock, type ListeningCue, type ListeningPane, type ListeningSource } from '../lib/listening';
import type { AssistantTab } from './AssistantPanels';
import { initialMarginRect } from './MarginNote';
import type { ParagraphQuestion, SelectedParagraph } from './ParagraphActions';
import { textFromPDF, usePDF, usePDFData, type PDFFindReport, type PDFFindState, type PendingSelection } from './PDFView';
import { ReaderPodcastBar } from './ReaderPodcastBar';
import { ReaderCanvas } from './reader/ReaderCanvas';
import { ReaderModals, type ActiveListeningState, type IdeaDraft, type MarginDraft, type SnipDraft } from './reader/ReaderModals';
import { ReaderSmartOverlays } from './reader/ReaderSmartOverlays';
import { PaperToCodeModal } from './research/PaperToCodeModal';
import { DispatchToLabModal, type DispatchToLabContext } from './reader/DispatchToLabModal';
import { PdfDocumentEditorModal } from './reader/PdfDocumentEditorModal';
import { ReaderToolbar } from './reader/ReaderToolbar';
import { Icon } from './ui/Icon';
interface Props {
  detail: DocumentPhase;
  selected: DocumentSummary | null;
  page: number | null;
  onPage: (page: number) => void;
  onBack: () => void;
  onPopout: () => void;
  cite: { page: number; nonce: number } | null;
  onCite: (page: number) => void;
  annotations: ReturnType<typeof useAnnotations>;
  onFocusAnnotation: (id: string, page: number | null) => void;
  focusedAnnotationId: string | null;
  /** 从全文检索结果进来时带的关键词与目标页：打开查找栏并定位到那一页的命中。 */
  pendingFind?: { query: string; page: number; nonce: number } | null;
  /** 按论文键打开另一篇（引用关系里跳转用）。 */
  onOpenDocument?: (key: string) => void;
  /** 文档保存（Markdown 或 PDF 原地修改）后刷新详情与书库列表。 */
  onRefreshDocument?: () => void;
  /** 书库可用文献列表，供双论文分屏对照使用。 */
  documents?: DocumentSummary[];
  /** 每次从书库显式点开论文时递增，确保同一篇论文再次打开时也固定回到第 1 页顶部。 */
  openNonce?: number;
}

export function ReaderScreen({
  detail,
  selected,
  page,
  onPage,
  onBack,
  onPopout,
  cite,
  onCite,
  annotations,
  onFocusAnnotation,
  focusedAnnotationId,
  pendingFind = null,
  onOpenDocument,
  onRefreshDocument,
  documents = [],
  openNonce = 0,
}: Props) {
  const epub = isSectionFormat(selected?.format);
  const isEditableMarkdown = selected?.format === 'md' || selected?.format === 'txt';
  const documentKey = selected?.key ?? null;

  const readerRoot = useRef<HTMLDivElement>(null);
  const readerToolbar = useRef<HTMLElement>(null);
  const panelRoot = useRef<HTMLDivElement>(null);
  const panes = useRef<HTMLDivElement>(null);
  const selectionToolbar = useRef<HTMLDivElement>(null);
  const findInput = useRef<HTMLInputElement>(null);

  const layout = useReaderLayout({ epub, readerRoot, readerToolbar, panelRoot, panes });
  const {
    setLeftOpen,
    rightOpen,
    setRightOpen,
    splitOpen,
    setSplitOpen,
    swapped,
    setSwapped,
    divider,
    setDivider,
    sourceZoom,
    setSourceZoom,
    translatedZoom,
    setTranslatedZoom,
    focusMode,
    focusEdge,
    setFocusEdge,
    leaveFocus,
    toggleFocus,
    setLeftWidth,
    setRightWidth,
    setSplitWidth,
    actualLeftOpen,
    actualRightOpen,
    visibleLeft,
    visibleRight,
    visibleSplit,
    focusLeftWidth,
    focusRightWidth,
    pillIdle,
    resizeLeft,
    resizeRight,
    resizeSplit,
    startDividerDrag,
    handleFocusPointerMove,
  } = layout;

  const [mode, setMode] = useState<ReadingMode>('source');
  const [tab, setTab] = useState<AssistantTab>('chat');
  const [toolMode, setToolMode] = useState<'select' | 'snip' | 'ink'>('select');
  const [inkColor, setInkColor] = useState<'rose' | 'sky' | 'amber' | 'green' | 'violet'>('rose');

  // Modals & transient drafts
  const [marginDraft, setMarginDraft] = useState<MarginDraft | null>(null);
  const [marginBusy, setMarginBusy] = useState(false);
  const [paperToCodeOpen, setPaperToCodeOpen] = useState(false);
  const [dispatchLabCtx, setDispatchLabCtx] = useState<DispatchToLabContext | null>(null);
  const focusTimerRunningRef = useRef(false);
  const handleFocusTimerRunningChange = useCallback((running: boolean) => {
    focusTimerRunningRef.current = running;
  }, []);

  // Active reading duration tracker: flushes real visible reading seconds every 15s & on leave
  useEffect(() => {
    if (!documentKey) return;
    let lastActiveMs = Date.now();
    let pendingSec = 0;

    const markActive = () => {
      lastActiveMs = Date.now();
    };
    const flush = () => {
      if (pendingSec <= 0) return;
      const toSend = Math.min(120, Math.round(pendingSec));
      pendingSec = 0;
      if (toSend > 0) {
        void api.recordReadingHeartbeat(documentKey, toSend).catch(() => {});
      }
    };

    const tick = window.setInterval(() => {
      if (focusTimerRunningRef.current) return;
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastActiveMs > 120_000) return;
      pendingSec += 1;
      if (pendingSec >= 15) flush();
    }, 1000);

    const onVis = () => {
      if (document.visibilityState === 'hidden') {
        flush();
      } else {
        markActive();
      }
    };

    window.addEventListener('pointerdown', markActive, { passive: true });
    window.addEventListener('wheel', markActive, { passive: true });
    window.addEventListener('keydown', markActive, { passive: true });
    document.addEventListener('visibilitychange', onVis);

    return () => {
      window.clearInterval(tick);
      window.removeEventListener('pointerdown', markActive);
      window.removeEventListener('wheel', markActive);
      window.removeEventListener('keydown', markActive);
      document.removeEventListener('visibilitychange', onVis);
      flush();
    };
  }, [documentKey]);

  useEffect(() => {
    const onDispatch = (ev: Event) => {
      const detail = (ev as CustomEvent<Partial<DispatchToLabContext>>).detail;
      if (!detail && !documentKey) return;
      setDispatchLabCtx({
        docKey: detail?.docKey || documentKey || '',
        title: detail?.title || selected?.title || documentKey || '',
        authors: detail?.authors ?? selected?.authors ?? [],
        year: detail?.year ?? selected?.year ?? null,
        page: detail?.page ?? page ?? 1,
        excerpt: detail?.excerpt,
        formulaLatex: detail?.formulaLatex,
        annotationText: detail?.annotationText,
        repoUrl: detail?.repoUrl,
      });
    };
    window.addEventListener('readx:dispatch-to-lab', onDispatch);
    return () => window.removeEventListener('readx:dispatch-to-lab', onDispatch);
  }, [documentKey, selected, page]);
  const [marginError, setMarginError] = useState('');
  const [podcastOpen, setPodcastOpen] = useState(false);
  const [flashcardsOpen, setFlashcardsOpen] = useState(false);
  const [glossaryOpen, setGlossaryOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [pdfEditorOpen, setPdfEditorOpen] = useState(false);
  const [pdfReloadNonce, setPdfReloadNonce] = useState(0);
  const [citationOpen, setCitationOpen] = useState(false);
  const [networkOpen, setNetworkOpen] = useState(false);
  const [ideaDraft, setIdeaDraft] = useState<IdeaDraft | null>(null);
  const [snipDraft, setSnipDraft] = useState<SnipDraft | null>(null);

  // PDF / EPUB / live translation state
  const pdf = usePDF(!epub ? documentKey : null, false, pdfReloadNonce);
  const translatedPDF = usePDF(!epub ? documentKey : null, true);
  const [documentJob, setDocumentJob] = useState<DocumentJob | null>(null);
  const [liveRenderedPage, setLiveRenderedPage] = useState<{ key: string; page: number; bytes: ArrayBuffer } | null>(null);
  const [liveTranslationPreview, setLiveTranslationPreview] = useState<TranslationPreview | null>(null);
  const [liveTranslationProgress, setLiveTranslationProgress] = useState('等待本页译文…');

  const [sourceText, setSourceText] = useState('');
  const [pdfLayout, setPDFLayout] = useState<PDFLayout | null>(null);
  const [section, setSection] = useState<EPUBSection | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState<PendingSelection | null>(null);
  const [selectedParagraph, setSelectedParagraph] = useState<SelectedParagraph | null>(null);
  const [selectedNavigationIndex, setSelectedNavigationIndex] = useState<number | null>(null);
  const [paragraphQuestion, setParagraphQuestion] = useState<ParagraphQuestion | null>(null);
  const [note, setNote] = useState('');
  const [tags, setTags] = useState('');
  const [color, setColor] = useState('amber');
  const [saving, setSaving] = useState(false);
  const [flashing, setFlashing] = useState(false);

  // Find-in-document state
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findCase, setFindCase] = useState(false);
  const [findIndex, setFindIndex] = useState(0);
  const [findNonce, setFindNonce] = useState(0);
  const [findReport, setFindReport] = useState<PDFFindReport>({ pages: [], scanning: null, failed: 0 });

  // Listening state
  const [listening, setListening] = useState<ActiveListeningState | null>(null);
  const [speaking, setSpeaking] = useState<ReaderSpeakingPosition | null>(null);
  const listeningRequest = useRef(0);
  const listeningSync = useRef(0);
  const selectionPane = useRef<ListeningPane>('original');
  const lastPaneRef = useRef<ListeningPane>('original');

  const restored = useRef(false);
  const citeTakeover = useRef(false);
  const [locationReady, setLocationReady] = useState(false);
  const [savedLocationPage, setSavedLocationPage] = useState<number | null>(null);

  useEffect(() => {
    setMode('source');
    setMarginDraft(null);
    setSelectedNavigationIndex(null);
    setListening(null);
    setSpeaking(null);
    lastPaneRef.current = 'original';
  }, [documentKey]);

  const sections = detail.kind === 'ready' ? (detail.detail.sections ?? []) : [];
  const cachedPages = detail.kind === 'ready' ? detail.detail.pages.map((item) => item.page) : [];
  const count = epub ? sections.length : (pdf.document?.numPages ?? cachedPages.length);
  const current = Math.max(1, Math.min(page ?? 1, count || 1));
  const currentRef = useRef(current);
  currentRef.current = current;
  const readingPageRef = useRef(current);

  const liveRenderedPDF = usePDFData(
    liveRenderedPage?.key === documentKey && liveRenderedPage.page === current ? liveRenderedPage.bytes : null,
  );
  const activeListening = listening?.key === documentKey ? listening : null;
  useListeningHighlight(panes, activeListening ? speaking : null);

  const [pageDraft, setPageDraft] = useState(String(current));
  useEffect(() => setPageDraft(String(current)), [current]);

  const [navigationRequest, setNavigationRequest] = useState<{ page: number; y?: number; viewportOffset?: number; instant?: boolean; nonce: number }>(() => ({ page: page ?? 1, instant: true, nonce: 0 }));
  const [translationNavigationRequest, setTranslationNavigationRequest] = useState<{ page: number; y?: number; viewportOffset?: number; instant?: boolean; nonce: number }>(() => ({ page: page ?? 1, instant: true, nonce: 0 }));

  const navigatePage = useCallback((targetPage: number, y?: number, instant = false) => {
    const target = Math.max(1, Math.min(targetPage, count || targetPage));
    onPage(target);
    setNavigationRequest((previous) => ({ page: target, y, instant, nonce: previous.nonce + 1 }));
    setTranslationNavigationRequest((previous) => ({ page: target, y, instant, nonce: previous.nonce + 1 }));
  }, [count, onPage]);

  const navigateTranslationPage = useCallback((targetPage: number, y?: number, viewportOffset?: number) => {
    const target = Math.max(1, Math.min(targetPage, translatedPDF.document?.numPages ?? targetPage));
    onPage(target);
    setTranslationNavigationRequest((previous) => ({ page: target, y, viewportOffset, nonce: previous.nonce + 1 }));
  }, [onPage, translatedPDF.document?.numPages]);

  // 每次从书库显式点开论文时，将视口立即锁定回第 1 页顶部（避免 <Activity> 复用或旧位置残留）
  const lastOpenNonce = useRef(openNonce);
  useEffect(() => {
    if (openNonce === lastOpenNonce.current) return;
    lastOpenNonce.current = openNonce;
    citeTakeover.current = false;
    setNavigationRequest((previous) => ({ page: 1, y: 0, instant: true, nonce: previous.nonce + 1 }));
    setTranslationNavigationRequest((previous) => ({ page: 1, y: 0, instant: true, nonce: previous.nonce + 1 }));
  }, [openNonce]);

  const navigation = useMemo(
    () => (epub ? sections.map((item) => ({ title: item.title, page: item.index, depth: 0 })) : pdf.outline),
    [epub, sections, pdf.outline],
  );
  const activeNavigationIndex = selectedNavigationIndex !== null && navigation[selectedNavigationIndex]?.page === current
    ? selectedNavigationIndex
    : navigation.findIndex((item) => item.page === current);

  const paragraphs = useMemo(
    () =>
      epub && section
        ? section.blocks.filter((block) => block.text).map((block) => block.text!)
        : pdfLayout
          ? pdfLayout.blocks.map((block) => block.text)
          : pageParagraphs(sourceText),
    [epub, section, sourceText, pdfLayout],
  );

  // Document job & live translation polling
  useEffect(() => {
    setDocumentJob(null);
    if (!documentKey || epub) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const refresh = async () => {
      try {
        const response = await api.documentJob(documentKey, controller.signal);
        if (controller.signal.aborted) return;
        setDocumentJob(response.job ?? null);
        if (response.job?.status === 'running') timer = window.setTimeout(() => void refresh(), 1500);
      } catch { /* ignore */ }
    };
    void refresh();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [documentKey, epub]);

  useEffect(() => {
    setLiveTranslationPreview(null);
    setLiveTranslationProgress('等待本页译文…');
    if (epub || !documentKey || !pdf.document || translatedPDF.document) return;
    const controller = new AbortController();
    let cancelled = false;
    void (async () => {
      try {
        while (!cancelled) {
          const result = await api.translationPreview(documentKey, current, controller.signal);
          if (cancelled) return;
          setLiveTranslationPreview(result);
          const total = result.totalBlocks ?? 0;
          const translated = result.translatedBlocks ?? 0;
          setLiveTranslationProgress(!result.available
            ? '正在等待 LeePDF 完成本页识别…'
            : total === 0
              ? '本页没有可显示的译文'
              : `本页译文 ${translated} / ${total} 段${translated < total ? '，完成内容已实时显示' : ''}`);
          if (result.available && (total === 0 || translated >= total)) return;
          await new Promise<void>((resolve) => {
            const timer = window.setTimeout(resolve, 1500);
            controller.signal.addEventListener('abort', () => { window.clearTimeout(timer); resolve(); }, { once: true });
          });
        }
      } catch (cause) {
        if (!cancelled && !controller.signal.aborted) {
          setLiveTranslationProgress(`本页译文暂不可用：${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }
    })();
    return () => { cancelled = true; controller.abort(); };
  }, [documentKey, epub, current, pdf.document, translatedPDF.document]);

  useEffect(() => {
    setLiveRenderedPage(null);
    if (epub || !documentKey || !pdf.document || translatedPDF.document) return;
    const controller = new AbortController();
    void (async () => {
      while (!controller.signal.aborted) {
        try {
          const data = await api.translatedRenderFile(documentKey, current, controller.signal);
          if (!controller.signal.aborted) setLiveRenderedPage({ key: documentKey, page: current, bytes: data });
          return;
        } catch {
          if (controller.signal.aborted) return;
          await new Promise<void>((resolve) => {
            const timer = window.setTimeout(resolve, 1200);
            controller.signal.addEventListener('abort', () => { window.clearTimeout(timer); resolve(); }, { once: true });
          });
        }
      }
    })();
    return () => controller.abort();
  }, [documentKey, epub, current, pdf.document, translatedPDF.document]);

  // Find-in-document logic
  const findScope: 'source' | 'translated' =
    !epub && mode === 'translation' && translatedPDF.document ? 'translated' : 'source';
  const findTotal = findReport.pages.reduce((sum, item) => sum + item.count, 0);
  const findTarget = useMemo(() => {
    if (!findTotal) return null;
    let remaining = Math.min(Math.max(findIndex, 0), findTotal - 1);
    for (const item of findReport.pages) {
      if (remaining < item.count) return { page: item.page, occurrence: remaining + 1 };
      remaining -= item.count;
    }
    return null;
  }, [findReport.pages, findIndex, findTotal]);

  const findState: PDFFindState | null = useMemo(
    () =>
      findOpen && findQuery.trim().length >= 2
        ? {
            query: findQuery,
            caseSensitive: findCase,
            activePage: findTarget?.page,
            activeOccurrence: findTarget?.occurrence,
            nonce: findNonce,
          }
        : null,
    [findOpen, findQuery, findCase, findTarget, findNonce],
  );

  const findStatus = findQuery.trim().length < 2
    ? '输入至少 2 个字符'
    : findReport.scanning
      ? `正在查找 ${findReport.scanning.done}/${findReport.scanning.total} 页…`
      : findTotal
        ? `${Math.min(findIndex + 1, findTotal)} / ${findTotal}`
          + (findReport.failed ? ` · ${findReport.failed} 页取文本失败` : '')
        : `没有找到「${findQuery.trim()}」`
          + (findReport.failed ? `（其中 ${findReport.failed} 页取文本失败，未参与匹配）` : '');

  const stepFind = useCallback(
    (delta: number) => {
      if (!findTotal) return;
      setFindIndex((value) => (value + delta + findTotal) % findTotal);
      setFindNonce((value) => value + 1);
    },
    [findTotal],
  );

  useEffect(() => {
    setFindReport({ pages: [], scanning: null, failed: 0 });
  }, [findScope]);

  const findJumped = useRef('');
  useEffect(() => {
    if (!findOpen || !findTarget) return;
    const key = `${findNonce}:${findTarget.page}:${findTarget.occurrence}`;
    if (key === findJumped.current) return;
    findJumped.current = key;
    if (findScope === 'translated') navigateTranslationPage(findTarget.page);
    else navigatePage(findTarget.page);
  }, [findOpen, findTarget, findNonce, findScope, navigatePage, navigateTranslationPage]);

  useEffect(() => {
    if (!findOpen) return;
    findInput.current?.focus();
    findInput.current?.select();
  }, [findOpen]);

  useEffect(() => {
    if (epub) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLocaleLowerCase() !== 'f') return;
      event.preventDefault();
      setFindOpen(true);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [epub]);

  const pendingFindPage = useRef<number | null>(null);
  useEffect(() => {
    if (!pendingFind?.query) return;
    setFindQuery(pendingFind.query);
    setFindCase(false);
    setFindIndex(0);
    setFindOpen(true);
    pendingFindPage.current = pendingFind.page;
    setFindNonce((value) => value + 1);
  }, [pendingFind?.nonce, pendingFind?.query, pendingFind?.page]);

  useEffect(() => {
    const target = pendingFindPage.current;
    if (target == null || findReport.scanning || !findReport.pages.length) return;
    let index = 0;
    for (const item of findReport.pages) {
      if (item.page >= target) break;
      index += item.count;
    }
    pendingFindPage.current = null;
    setFindIndex(index);
    setFindNonce((value) => value + 1);
  }, [findReport]);

  // Reading location load (never auto-scroll away from Page 1 on open; offer manual resume button instead)
  useEffect(() => {
    if (!documentKey || restored.current) return;
    restored.current = true;
    setSavedLocationPage(null);
    if (citeTakeover.current) {
      setLocationReady(true);
      return;
    }
    let cancelled = false;
    void api
      .location(documentKey)
      .then((result) => {
        if (!cancelled && !citeTakeover.current && result.location) {
          const saved = result.location.kind === 'pdf'
            ? (result.location.page ?? 1)
            : (result.location.index ?? 1);
          if (saved > 1) setSavedLocationPage(saved);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLocationReady(true);
      });
    return () => {
      cancelled = true;
      restored.current = false;
    };
  }, [documentKey]);

  // 仅当用户主动翻离开第 1 页后才覆写保存进度，避免打开默认停在第 1 页时误覆盖上次续读记录
  const sectionHrefSig = sections.map((item) => item.href).join('|');
  useEffect(() => {
    if (!documentKey || !locationReady || count === 0) return;
    if (current <= 1 && savedLocationPage && savedLocationPage > 1) return;
    if (current > 1 && savedLocationPage !== null) setSavedLocationPage(null);
    const chapter = sections.find((item) => item.index === current);
    const timer = setTimeout(() => {
      void api
        .saveLocation(
          documentKey,
          epub
            ? { kind: 'epub', href: chapter?.href, index: current }
            : { kind: 'pdf', page: current },
        )
        .catch((cause) => setError(`保存阅读位置失败：${String(cause)}`));
    }, 600);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documentKey, current, epub, count, locationReady, sectionHrefSig]);

  useEffect(() => {
    if (!cite) return;
    citeTakeover.current = true;
    setMode((value) => (value === 'translation' ? 'source' : value));
    navigatePage(cite.page);
    setFlashing(true);
    const timer = setTimeout(() => setFlashing(false), 1200);
    return () => clearTimeout(timer);
  }, [cite?.nonce, cite?.page, navigatePage]);

  // Load page text / EPUB section / PDF paragraph layout
  useEffect(() => {
    setPending(null);
    setSelectedParagraph(null);
    setSourceText('');
    setPDFLayout(null);
    setSection(null);
    setError('');
    if (!documentKey) return;
    const controller = new AbortController();
    let cancelled = false;
    void (async () => {
      try {
        if (epub) {
          const chapter = await api.section(documentKey, current, controller.signal);
          if (!cancelled) {
            setSection(chapter);
            setSourceText(chapter.text);
          }
        } else if (pdf.document) {
          const retained = await loadPDFParagraphLayout(pdf.document, documentKey, current);
          if (!cancelled && retained) {
            setPDFLayout(retained);
            setSourceText(retained.blocks.map((block) => block.text).join('\n\n'));
          } else if (!cancelled) {
            setPDFLayout(null);
            setSourceText('');
          }
        } else {
          const result = await api.page(documentKey, current, controller.signal);
          if (!cancelled) setSourceText(result.text);
        }
      } catch (cause) {
        if (!cancelled && epub) setError(String(cause));
      }
    })();
    return () => { cancelled = true; controller.abort(); };
  }, [documentKey, current, epub, pdf.document]);

  // Global Escape & selection dismissal
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        if (findOpen) { setFindOpen(false); return; }
        if (focusMode && !pending && !selectedParagraph && !document.querySelector('dialog[open]')) leaveFocus();
        setPending(null);
        setSelectedParagraph(null);
      }
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [findOpen, focusMode, pending, selectedParagraph, leaveFocus]);

  useEffect(() => {
    if (!pending) return;
    const dismiss = (event: PointerEvent) => {
      const target = event.target;
      if (
        !(target instanceof Node)
        || selectionToolbar.current?.contains(target)
        || (target instanceof Element && target.closest('[data-keep-reader-selection]') && readerToolbar.current?.contains(target))
      ) return;
      setPending(null);
      window.getSelection()?.removeAllRanges();
    };
    document.addEventListener('pointerdown', dismiss, true);
    return () => document.removeEventListener('pointerdown', dismiss, true);
  }, [pending]);

  // Listening helpers
  const openListening = useCallback((quote?: string) => {
    if (!documentKey) return;
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    const start = range && (range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement);
    const origin = start?.closest<HTMLElement>('[data-listening-pane]');
    const withinReader = Boolean(origin && panes.current?.contains(origin));
    const domText = withinReader ? selection?.toString().trim() : '';
    const pendingVisible = Boolean(pending && (mode === 'parallel' || (mode === 'translation' ? selectionPane.current === 'translation' : selectionPane.current === 'original')));
    const snippet = (quote || (pendingVisible ? pending?.annotation.quote : '') || domText || '').trim();
    const pane = withinReader ? (origin?.dataset.listeningPane === 'translation' ? 'translation' : 'original') : selectionPane.current;
    const scope = withinReader ? start?.closest<HTMLElement>('.textLayer, .epub-chapter, .live-translation-preview') : null;
    let startOffset: number | undefined;
    if (snippet && domText === snippet && scope && range) {
      const preceding = document.createRange();
      preceding.selectNodeContents(scope);
      preceding.setEnd(range.startContainer, range.startOffset);
      startOffset = Array.from(preceding.toString(), listeningMatchChar).join('').length;
    }
    const pdfPage = Number(scope?.closest<HTMLElement>('.pdf-paper')?.dataset.renderedPage);
    const selectedPage = Number(origin?.dataset.listeningSinglePage ?? scope?.dataset.listeningPage)
      || (pane === 'translation' && liveRenderedPDF.document && !translatedPDF.document ? current : pending?.annotation.page)
      || pdfPage
      || current;
    if (snippet) {
      setPending(null);
      selection?.removeAllRanges();
    }
    setSpeaking(null);
    const defaultSource: ListeningSource = snippet
      ? 'selection'
      : !epub && (mode === 'translation' || (mode === 'parallel' && lastPaneRef.current === 'translation'))
        ? 'translation'
        : 'original';
    setListening({
      id: ++listeningRequest.current,
      key: documentKey,
      page: current,
      selection: { text: snippet, startOffset },
      selectionPage: selectedPage,
      selectionPane: pane,
      source: defaultSource,
    });
  }, [current, documentKey, epub, liveRenderedPDF.document, mode, pending, translatedPDF.document]);

  const readAloudText = useCallback(async (source: ListeningSource, signal: AbortSignal): Promise<ListeningBlock[]> => {
    if (!activeListening) return [];
    const { key } = activeListening;
    const readingPage = source === 'selection' ? activeListening.selectionPage : currentRef.current;
    readingPageRef.current = readingPage;
    const extract = async (doc: PDFDocumentProxy, number: number) => {
      const pdfPage = await doc.getPage(number);
      signal.throwIfAborted();
      return textFromPDF(await pdfPage.getTextContent());
    };
    if (epub) {
      const chapter = section?.index === readingPage ? section : await api.section(key, readingPage, signal);
      const blocks = chapter.blocks.flatMap(({ text }, block) => (text?.trim() ? [{ text, block }] : []));
      return blocks.length ? blocks : [{ text: chapter.text }];
    }
    if (source === 'translation') {
      if (translatedPDF.document && readingPage <= translatedPDF.document.numPages) {
        const text = await extract(translatedPDF.document, readingPage);
        if (text) return [{ text }];
      }
      if (liveRenderedPDF.document && liveRenderedPage?.page === readingPage) {
        const text = await extract(liveRenderedPDF.document, 1);
        if (text) return [{ text }];
      }
      const preview = liveTranslationPreview?.page === readingPage && liveTranslationPreview.blocks.length
        ? liveTranslationPreview
        : await api.translationPreview(key, readingPage, signal);
      return preview.blocks.flatMap(({ target }, block) => (target.trim() ? [{ text: target, block }] : []));
    }
    const paraResult = await api.paragraphs(key, readingPage, signal);
    const { width, height } = paraResult;
    const retained = paraResult.blocks?.flatMap(({ text, box: [left, top, right, bottom] }, block) => {
      if (!text.trim()) return [];
      const box = width > 0 && height > 0 && right > left && bottom > top
        ? { x: left / width, y: top / height, width: (right - left) / width, height: (bottom - top) / height }
        : undefined;
      return [{ text, block: box ? block : undefined, box }];
    });
    if (retained?.length) return retained;
    if (pdf.document) {
      const text = await extract(pdf.document, readingPage);
      if (text) return [{ text }];
    }
    try { return [{ text: (await api.page(key, readingPage, signal)).text }]; }
    catch (cause) { if (cause instanceof ApiError && cause.status === 404) return []; throw cause; }
  }, [activeListening, epub, liveRenderedPDF.document, liveRenderedPage?.page, liveTranslationPreview, pdf.document, section, translatedPDF.document]);

  // Selection, annotations, margin notes, OCR, ink
  const select = useCallback((value: PendingSelection, pane: ListeningPane = 'original') => {
    selectionPane.current = pane;
    setSelectedParagraph(null);
    setPending(value);
    setNote('');
    setTags('');
    setError('');
  }, []);

  const openParagraphTranslation = useCallback((paragraph: SelectedParagraph) => {
    setPending(null);
    if (paragraph.kind === 'pdf') {
      setSelectedParagraph(null);
      if (mode !== 'parallel') return;
      const targetPage = Math.min(paragraph.position, translatedPDF.document?.numPages ?? paragraph.position);
      navigateTranslationPage(targetPage, paragraph.targetY, paragraph.viewportOffset);
      return;
    }
    if (mode !== 'parallel') return;
    setSelectedParagraph(paragraph);
  }, [mode, navigateTranslationPage, translatedPDF.document?.numPages]);

  const openHighlightedTextActions = useCallback((annotation: Annotation, position: { top: number; left: number }) => {
    if (annotation.page == null) return;
    const sourceLayout = annotation.page === current ? pdfLayout : null;
    const quote = annotation.quote.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
    const index = sourceLayout?.blocks.findIndex((block) => {
      const text = block.text.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
      return quote && (text.includes(quote) || quote.includes(text));
    }) ?? -1;
    const block = index >= 0 ? sourceLayout?.blocks[index] : undefined;
    const rect = annotation.locator?.rects?.[0];
    const targetY = block && sourceLayout ? block.y / sourceLayout.height : rect?.y;
    const translationScroll = panes.current?.querySelectorAll<HTMLElement>('.publication-pane .pdf-document-scroll');
    const translationBounds = (translationScroll?.[1] ?? translationScroll?.[0])?.getBoundingClientRect();
    setPending(null);
    setSelectedParagraph({
      text: block?.text || annotation.quote || '公式',
      position: annotation.page,
      index: Math.max(0, index),
      targetY,
      viewportOffset: translationBounds ? position.top - translationBounds.top : undefined,
      top: position.top,
      left: position.left,
      kind: 'pdf',
    });
  }, [current, pdfLayout]);

  const createAnnotation = useCallback(async (kind: string) => {
    if (!pending || saving) return;
    setSaving(true);
    setError('');
    try {
      const result = await annotations.create({
        ...pending.annotation,
        kind,
        color,
        note,
        tags: tags.split(/[,，]/).map((value) => value.trim()).filter(Boolean),
      });
      setPending(null);
      window.getSelection()?.removeAllRanges();
      if (result) {
        onFocusAnnotation(result.id, result.page);
        if (focusMode) setFocusEdge('right'); else setRightOpen(true);
        setTab('notes');
      }
    } catch (cause) {
      setError(String(cause));
    } finally {
      setSaving(false);
    }
  }, [annotations, color, focusMode, note, onFocusAnnotation, pending, saving, setFocusEdge, setRightOpen, tags]);

  const focusAnnotation = useCallback((id: string, target: number | null) => {
    const item = annotations.items.find((value) => value.id === id);
    if (item?.locator?.kind === 'epub') {
      const chapter = sections.find((value) => value.href === item.locator?.href);
      if (chapter) navigatePage(chapter.index);
    } else if (item?.page && item.locator?.kind === 'pdf') {
      navigatePage(item.page);
    }
    onFocusAnnotation(id, target);
    setMode((value) => (value === 'translation' ? 'source' : value));
    panes.current?.querySelector(`[data-annotation-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [annotations.items, navigatePage, onFocusAnnotation, sections]);

  const saveMarginNote = useCallback(async () => {
    if (!marginDraft || marginBusy || !marginDraft.text.trim()) return;
    setMarginBusy(true);
    setMarginError('');
    try {
      if (marginDraft.id) await annotations.update(marginDraft.id, { note: marginDraft.text, color: marginDraft.color });
      else if (marginDraft.selection?.locator?.kind === 'pdf') {
        const selection = marginDraft.selection;
        const last = selection.locator!.rects!.at(-1)!;
        const noteRect = initialMarginRect(marginDraft.text, last.x + last.width + 0.015, last.y, marginDraft.pageAspect);
        await annotations.create({ ...selection, kind: 'margin', note: marginDraft.text, color: marginDraft.color, locator: { ...selection.locator!, noteRect } });
      }
      setMarginDraft(null);
    } catch (cause) {
      setMarginError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setMarginBusy(false);
    }
  }, [annotations, marginBusy, marginDraft]);

  const deleteMarginNote = useCallback(async () => {
    if (!marginDraft?.id || marginBusy) return;
    setMarginBusy(true);
    setMarginError('');
    try { await annotations.remove(marginDraft.id); setMarginDraft(null); }
    catch (cause) { setMarginError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setMarginBusy(false); }
  }, [annotations, marginBusy, marginDraft]);

  const runRegionOCR = useCallback(async (pageNum: number, imageBase64: string, target: 'auto' | 'formula' | 'table') => {
    setSnipDraft({ page: pageNum, imageBase64, target, busy: true, result: null, error: '' });
    try {
      const result = await api.ocrRegion(imageBase64, target);
      setSnipDraft((cur) => (cur && cur.imageBase64 === imageBase64 ? { ...cur, busy: false, result } : cur));
    } catch (cause) {
      setSnipDraft((cur) =>
        cur && cur.imageBase64 === imageBase64
          ? { ...cur, busy: false, error: cause instanceof Error ? cause.message : String(cause) }
          : cur,
      );
    }
  }, []);

  const handleInkCommit = useCallback(
    async ({ page: inkPage, strokes }: { page: number; strokes: AnnotationStroke[] }) => {
      if (!documentKey || !strokes.length) return;
      try {
        setError('');
        const created = await annotations.create({
          page: inkPage,
          kind: 'ink',
          quote: `手写墨迹（第 ${inkPage} 页）`,
          color: inkColor,
          locator: { kind: 'pdf', strokes },
        });
        if (created) onFocusAnnotation(created.id, created.page);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [annotations, documentKey, inkColor, onFocusAnnotation],
  );

  // Toolbar callbacks
  const toggleAssistant = useCallback((next: AssistantTab) => {
    const shouldOpen = !rightOpen || tab !== next;
    setTab(next);
    if (focusMode) setFocusEdge('right');
    else {
      setRightOpen(shouldOpen);
      if (shouldOpen && window.innerWidth < 1000) setLeftOpen(false);
    }
  }, [focusMode, rightOpen, setFocusEdge, setLeftOpen, setRightOpen, tab]);

  const switchMode = useCallback((next: ReadingMode) => {
    setMode(next);
    navigatePage(current);
    const targetPane: ListeningPane | null = next === 'translation' && !epub ? 'translation' : next === 'source' ? 'original' : null;
    if (!targetPane) return;
    lastPaneRef.current = targetPane;
    if (selectionPane.current !== targetPane) {
      setPending(null);
      window.getSelection()?.removeAllRanges();
    }
    if (activeListening && activeListening.source !== targetPane && !(activeListening.source === 'selection' && activeListening.selectionPane === targetPane)) {
      setSpeaking(null);
      const nonce = ++listeningSync.current;
      setListening((prev) => (prev && prev.id === activeListening.id ? {
        ...prev,
        page: current,
        selection: prev.selectionPane !== targetPane ? { text: '' } : prev.selection,
        source: targetPane,
        sync: { source: targetPane, nonce },
      } : prev));
    }
  }, [activeListening, current, epub, navigatePage]);

  const handleToggleLeftSidebar = useCallback(() => {
    if (focusMode) { setFocusEdge((prev) => (prev === 'left' ? null : 'left')); return; }
    setLeftOpen((value) => !value);
    if (window.innerWidth < 1000) setRightOpen(false);
  }, [focusMode, setFocusEdge, setLeftOpen, setRightOpen]);

  const handleToggleRightSidebar = useCallback(() => {
    if (focusMode) { setFocusEdge((prev) => (prev === 'right' ? null : 'right')); return; }
    setRightOpen((value) => !value);
    if (window.innerWidth < 1000) setLeftOpen(false);
  }, [focusMode, setFocusEdge, setLeftOpen, setRightOpen]);

  const handleMarginNoteEdit = useCallback((item: Annotation) => {
    if (item.page) {
      setMarginError('');
      setMarginDraft({ page: item.page, id: item.id, text: item.note, color: item.color, quote: item.quote });
    }
  }, []);

  const handleMarginNoteGeometry = useCallback(async (item: Annotation, noteRect: { x: number; y: number; width: number; height: number }) => {
    try {
      setError('');
      await annotations.update(item.id, { noteRect });
    } catch (cause) {
      setError(`保存笔记位置失败：${cause instanceof Error ? cause.message : String(cause)}`);
      throw cause;
    }
  }, [annotations]);

  const handleRegionSnip = useCallback(({ page: snipPage, imageBase64 }: { page: number; imageBase64: string }) => {
    setToolMode('select');
    void runRegionOCR(snipPage, imageBase64, 'auto');
  }, [runRegionOCR]);

  const handleSelectNavigation = useCallback((index: number, targetPage: number, y?: number) => {
    setSelectedNavigationIndex(index);
    navigatePage(targetPage, y);
  }, [navigatePage]);

  const handleFindQueryChange = useCallback((value: string) => {
    setFindQuery(value);
    setFindIndex(0);
    setFindNonce((n) => n + 1);
  }, []);

  const handleFindCaseChange = useCallback((value: boolean) => {
    setFindCase(value);
    setFindIndex(0);
    setFindNonce((n) => n + 1);
  }, []);

  const handleListeningStart = useCallback((src: ListeningSource) => {
    if (!activeListening) return;
    const nextPage = currentRef.current;
    readingPageRef.current = nextPage;
    setListening((prev) => (prev && prev.id === activeListening.id ? { ...prev, page: nextPage, source: src } : prev));
    const pane = src === 'selection' ? activeListening.selectionPane : src;
    if (mode !== 'parallel') setMode(pane === 'translation' ? 'translation' : 'source');
  }, [activeListening, mode]);

  const handleListeningCue = useCallback((src: ListeningSource, cue: ListeningCue | null) => {
    if (!activeListening) return;
    setSpeaking(cue ? {
      cue,
      page: src === 'selection' ? activeListening.selectionPage : readingPageRef.current,
      pane: src === 'selection' ? activeListening.selectionPane : src,
    } : null);
  }, [activeListening]);

  const handleAskParagraph = useCallback((paragraph: SelectedParagraph) => {
    if (focusMode) setFocusEdge('right'); else setRightOpen(true);
    setTab('chat');
    setParagraphQuestion((previous) => ({ text: paragraph.text, position: paragraph.position, kind: paragraph.kind, nonce: (previous?.nonce ?? 0) + 1 }));
    setSelectedParagraph(null);
  }, [focusMode, setFocusEdge, setRightOpen]);

  const handleOpenMarginFromPending = useCallback(() => {
    if (!pending?.annotation.page) return;
    setMarginError('');
    setMarginDraft({
      page: pending.annotation.page,
      text: note,
      color,
      pageAspect: pending.pageAspect,
      selection: { ...pending.annotation, tags: tags.split(/[,，]/).map((value) => value.trim()).filter(Boolean) },
    });
    setPending(null);
    window.getSelection()?.removeAllRanges();
  }, [color, note, pending, tags]);

  const handleOpenIdeaFromPending = useCallback(() => {
    if (!pending || !documentKey) return;
    setIdeaDraft({
      quote: pending.annotation.quote,
      page: pending.annotation.page ?? current,
      question: note.trim() || `围绕「${selected?.title || documentKey}」第 ${pending.annotation.page ?? current} 页的研究思考`,
      hypothesis: '',
      saving: false,
      error: '',
      saved: false,
    });
    setPending(null);
    window.getSelection()?.removeAllRanges();
  }, [current, documentKey, note, pending, selected?.title]);

  const handleAskAIFromPending = useCallback(() => {
    if (!pending) return;
    if (focusMode) setFocusEdge('right'); else setRightOpen(true);
    setTab('chat');
    window.dispatchEvent(
      new CustomEvent('cbct-quote', {
        detail: {
          key: documentKey,
          text: `请解释选段：\n${pending.annotation.quote}\n(${epub ? 'Chapter' : 'Page'} ${current})`,
        },
      }),
    );
    setPending(null);
  }, [current, documentKey, epub, focusMode, pending, setFocusEdge, setRightOpen]);

  // Status pill computed values
  const jobStages = Array.isArray(documentJob?.stages) ? documentJob.stages : [];
  const runningStage = jobStages.find((stage) => stage.status === 'running');
  const translationStage = jobStages.find((stage) => stage.key === 'translate');
  const translationStatus = epub ? '章节原文'
    : documentJob?.status === 'failed' ? '处理失败'
      : documentJob?.status === 'running' ? (runningStage?.key === 'translate' ? '翻译中' : `${runningStage?.label || '处理'}中`)
        : translatedPDF.document ? '已翻译'
          : liveRenderedPDF.document ? '本页已翻译'
            : liveTranslationPreview?.available && (liveTranslationPreview.translatedBlocks ?? 0) < (liveTranslationPreview.totalBlocks ?? 0) ? '翻译中'
              : liveTranslationPreview?.available && (liveTranslationPreview.totalBlocks ?? 0) > 0 ? '本页已翻译'
                : translationStage?.status === 'done' ? '已翻译'
                  : ['cancelled', 'interrupted'].includes(documentJob?.status ?? '') ? '处理已暂停'
                    : '暂无译文';
  const processingDetail = documentJob?.error || runningStage?.message || (translatedPDF.document ? '排版译文已准备好' : liveTranslationProgress);
  const readingPercent = count ? Math.round((current / count) * 100) : 0;

  return (
    <div
      ref={readerRoot}
      className={`workspace-reader${focusMode ? ' reader--focus' : ''}`}
      data-focus-edge={focusEdge ?? ''}
      onPointerMove={handleFocusPointerMove}
    >
      {focusMode ? (
        <div className="reader-focus-edges" aria-label="专注模式边缘工具">
          <button className="reader-focus-edge reader-focus-edge--top" aria-label="显示阅读工具栏" onPointerEnter={() => setFocusEdge('top')} onFocus={() => setFocusEdge('top')} onClick={() => setFocusEdge('top')} />
          <button className="reader-focus-edge reader-focus-edge--left" aria-label="显示目录" onPointerEnter={() => setFocusEdge('left')} onFocus={() => setFocusEdge('left')} onClick={() => setFocusEdge('left')} />
          <button className="reader-focus-edge reader-focus-edge--right" aria-label="显示助教" onPointerEnter={() => setFocusEdge('right')} onFocus={() => setFocusEdge('right')} onClick={() => setFocusEdge('right')} />
       </div>
      ) : null}

      <ReaderToolbar
        toolbarRef={readerToolbar}
        selected={selected}
        documentKey={documentKey}
        epub={epub}
        hasPdfDocument={Boolean(pdf.document)}
        count={count}
        mode={mode}
        onSwitchMode={switchMode}
        toolMode={toolMode}
        onToggleSnip={() => setToolMode((cur) => (cur === 'snip' ? 'select' : 'snip'))}
        onToggleInk={() => setToolMode((cur) => (cur === 'ink' ? 'select' : 'ink'))}
        inkColor={inkColor}
        onInkColorChange={setInkColor}
        actualLeftOpen={actualLeftOpen}
        actualRightOpen={actualRightOpen}
        focusMode={focusMode}
        splitOpen={splitOpen}
        findOpen={findOpen}
        tab={tab}
        onBack={onBack}
        onPopout={onPopout}
        onToggleLeftSidebar={handleToggleLeftSidebar}
        onToggleRightSidebar={handleToggleRightSidebar}
        onToggleFocus={toggleFocus}
        onToggleSplit={() => setSplitOpen((v) => !v)}
        onToggleFind={() => setFindOpen((v) => !v)}
        onOpenCitation={() => setCitationOpen(true)}
        onOpenNetwork={() => setNetworkOpen(true)}
        onOpenGlossary={() => setGlossaryOpen(true)}
        onOpenExport={() => setExportOpen(true)}
        onOpenPdfEditor={!epub ? () => setPdfEditorOpen(true) : undefined}
        onDispatchToLab={() => {
          if (!documentKey) return;
          setDispatchLabCtx({
            docKey: documentKey,
            title: selected?.title || documentKey,
            authors: selected?.authors ?? [],
            year: selected?.year ?? null,
            page: current,
            excerpt: pending?.annotation?.quote || undefined,
          });
        }}
        onOpenListening={() => openListening()}
        onTogglePodcast={() => setPodcastOpen((v) => !v)}
        onOpenFlashcards={() => setFlashcardsOpen(true)}
        onToggleAssistant={toggleAssistant}
        onFocusTimerRunningChange={handleFocusTimerRunningChange}
      />

      <ReaderCanvas
        panelRoot={panelRoot}
        panes={panes}
        findInput={findInput}
        epub={epub}
        documentKey={documentKey}
        selected={selected}
        documents={documents}
        mode={mode}
        swapped={swapped}
        onToggleSwap={() => setSwapped((v) => !v)}
        divider={divider}
        onDividerChange={setDivider}
        onStartDividerDrag={startDividerDrag}
        focusMode={focusMode}
        actualLeftOpen={actualLeftOpen}
        actualRightOpen={actualRightOpen}
        visibleLeft={visibleLeft}
        visibleRight={visibleRight}
        visibleSplit={visibleSplit}
        focusLeftWidth={focusLeftWidth}
        focusRightWidth={focusRightWidth}
        onResizeLeft={resizeLeft}
        onResetLeft={() => { setLeftWidth(268); setLeftOpen(true); }}
        onResizeRight={resizeRight}
        onResetRight={() => { setRightWidth(440); if (focusMode) setFocusEdge('right'); else setRightOpen(true); }}
        splitOpen={splitOpen}
        onCloseSplit={() => setSplitOpen(false)}
        onResizeSplit={resizeSplit}
        onResetSplit={() => setSplitWidth(480)}
        navigation={navigation}
        activeNavigationIndex={activeNavigationIndex}
        onSelectNavigation={handleSelectNavigation}
        count={count}
        current={current}
        onNavigatePage={navigatePage}
        onPage={onPage}
        pdfDocument={pdf.document as PDFDocumentProxy | null}
        pdfError={pdf.error}
        pdfIndexing={pdf.indexing}
        translatedPdfDocument={translatedPDF.document as PDFDocumentProxy | null}
        translatedPdfError={translatedPDF.error}
        liveRenderedPdfDocument={liveRenderedPDF.document as PDFDocumentProxy | null}
        liveRenderedPageNumber={liveRenderedPage?.page}
        liveTranslationPreview={liveTranslationPreview}
        liveTranslationProgress={liveTranslationProgress}
        section={section}
        error={error}
        paragraphs={paragraphs}
        pdfLayout={pdfLayout}
        sourceZoom={sourceZoom}
        onSourceZoomChange={setSourceZoom}
        translatedZoom={translatedZoom}
        onTranslatedZoomChange={setTranslatedZoom}
        navigationRequest={navigationRequest}
        translationNavigationRequest={translationNavigationRequest}
        annotations={annotations}
        focusedAnnotationId={focusedAnnotationId}
        onSelect={select}
        onParagraphEPUB={(paragraph) => { setPending(null); setSelectedParagraph(paragraph); }}
        onParagraphPDF={openParagraphTranslation}
        onAnnotationClick={openHighlightedTextActions}
        onMarginNoteEdit={handleMarginNoteEdit}
        onMarginNoteGeometry={handleMarginNoteGeometry}
        toolMode={toolMode}
        inkColor={inkColor}
        onRegionSnip={handleRegionSnip}
        onInkCommit={handleInkCommit}
        findOpen={findOpen}
        findScope={findScope}
        findQuery={findQuery}
        findCase={findCase}
        findTotal={findTotal}
        findStatus={findStatus}
        findState={findState}
        onFindQueryChange={handleFindQueryChange}
        onFindCaseChange={handleFindCaseChange}
        onStepFind={stepFind}
        onCloseFind={() => setFindOpen(false)}
        onFindReport={setFindReport}
        flashing={flashing}
        onLastPane={(pane) => { lastPaneRef.current = pane; }}
        onOpenDocument={onOpenDocument}
        onCite={onCite}
        onFocusAnnotation={focusAnnotation}
        tab={tab}
        onTabChange={setTab}
        paragraphQuestion={paragraphQuestion}
        onDocumentSaved={onRefreshDocument}
        paperOverlay={
          isEditableMarkdown ? null : (
          <>
            <div className={`rx-reader-pill-wrap${pillIdle && !podcastOpen && !focusMode ? ' idle' : ''}`}>
              {podcastOpen && documentKey ? (
                <ReaderPodcastBar
                  documentKey={documentKey}
                  documentTitle={selected?.title || documentKey}
                  currentPage={current}
                  currentPageText={epub ? (section?.text ?? '') : paragraphs.join('\n')}
                  onClose={() => setPodcastOpen(false)}
                />
              ) : null}
              <footer className="reader-statusbar rx-reader-pill" aria-label="阅读状态">
                <div className="reader-statusbar__pages">
                  <button type="button" aria-label={epub ? '上一章' : '上一页'} title={epub ? '上一章' : '上一页'} disabled={current <= 1 || !count} onClick={() => navigatePage(current - 1)}>‹</button>
                  <input
                    type="number" min={1} max={count || 1} disabled={!count}
                    aria-label={epub ? '章节序号' : '页码'} value={pageDraft}
                    onChange={(event) => setPageDraft(event.target.value)}
                    onBlur={() => {
                      const value = Number(pageDraft);
                      if (Number.isInteger(value) && value >= 1 && value <= count) { if (value !== current) navigatePage(value); }
                      else setPageDraft(String(current));
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); }
                      else if (event.key === 'Escape') { event.stopPropagation(); setPageDraft(String(current)); }
                    }}
                  />
                  <span>/ {count || '—'} {epub ? '章' : '页'}</span>
                  <button type="button" aria-label={epub ? '下一章' : '下一页'} title={epub ? '下一章' : '下一页'} disabled={current >= count || !count} onClick={() => navigatePage(current + 1)}>›</button>
                </div>
                <span className="rx-reader-pill-sep rx-reader-pill-sep--progress" aria-hidden="true" />
                <div className="reader-statusbar__progress"><progress value={count ? current : 0} max={count || 1} aria-label="阅读进度" /><span>{readingPercent}%</span></div>
                {savedLocationPage && savedLocationPage > 1 && (!count || savedLocationPage <= count) && current === 1 ? (
                  <>
                    <span className="rx-reader-pill-sep" aria-hidden="true" />
                    <button
                      type="button"
                      className="reader-statusbar__resume text-xs font-medium text-ink-soft hover:text-ink px-1.5 py-0.5 rounded-full transition-colors cursor-pointer"
                      title={`点击跳转到上次阅读的第 ${savedLocationPage} ${epub ? '章' : '页'}`}
                      onClick={() => {
                        const target = savedLocationPage;
                        setSavedLocationPage(null);
                        navigatePage(target, 0, true);
                      }}
                    >
                      续读第 {savedLocationPage} {epub ? '章' : '页'}
                    </button>
                  </>
                ) : null}
                {!epub ? (
                  <>
                    <span className="rx-reader-pill-sep" aria-hidden="true" />
                    <div className="rx-reader-zoom" role="group" aria-label="页面缩放">
                      <button
                        type="button"
                        aria-label="缩小"
                        onClick={() => {
                          const next = (v: number) => Math.max(0.5, Math.round((v - 0.15) * 100) / 100);
                          if (mode === 'translation') setTranslatedZoom(next);
                          else { setSourceZoom(next); if (mode === 'parallel') setTranslatedZoom(next); }
                        }}
                      >
                        <Icon name="minus" size={13} />
                      </button>
                      <button
                        type="button"
                        title="重置缩放至 100%"
                        onClick={() => { setSourceZoom(1); setTranslatedZoom(1); }}
                      >
                        {Math.round((mode === 'translation' ? translatedZoom : sourceZoom) * 100)}%
                      </button>
                      <button
                        type="button"
                        aria-label="放大"
                        onClick={() => {
                          const next = (v: number) => Math.min(3, Math.round((v + 0.15) * 100) / 100);
                          if (mode === 'translation') setTranslatedZoom(next);
                          else { setSourceZoom(next); if (mode === 'parallel') setTranslatedZoom(next); }
                        }}
                      >
                        <Icon name="plus" size={13} />
                      </button>
                    </div>
                  </>
                ) : null}
                <span className="rx-reader-pill-sep rx-reader-pill-sep--status" aria-hidden="true" />
                <span className="reader-statusbar__processing" title={[selected && statusLabel(selected.status), processingDetail].filter(Boolean).join(' · ')} role="status"><i data-busy={documentJob?.status === 'running' || translationStatus === '翻译中'} />{translationStatus}</span>
                {documentKey ? (
                  <button
                    type="button"
                    className={`rx-reader-pill-podcast${podcastOpen ? ' active' : ''}`}
                    aria-pressed={podcastOpen}
                    onClick={() => setPodcastOpen((v) => !v)}
                    title="展开语音速听与讲稿控制"
                  >
                    <Icon name={podcastOpen ? 'pause' : 'play'} size={12} />
                    <span>速听</span>
                  </button>
                ) : null}
                {focusMode ? <button type="button" className="reader-focus-exit" onClick={leaveFocus} title="退出专注（Ctrl+Shift+Enter / Esc）">退出专注</button> : null}
              </footer>
            </div>
            {!epub && documentKey ? (
              <ReaderSmartOverlays
                documentKey={documentKey}
                currentPage={current}
                onJumpPage={(p) => navigatePage(p)}
                onOpenPaperToCode={() => setPaperToCodeOpen(true)}
              />
            ) : null}
          </>
          )
        }
      />

      {error && !pending ? (
        <p className="reader-error" role="alert">
          {error}
        </p>
     ) : null}

      <ReaderModals
        documentKey={documentKey}
        selected={selected}
        epub={epub}
        current={current}
        pdfPageCount={pdf.document?.numPages ?? null}
        activeListening={activeListening}
        readAloudText={readAloudText}
        onListeningStart={handleListeningStart}
        onListeningCue={handleListeningCue}
        onCloseListening={() => { setSpeaking(null); setListening(null); }}
        selectedParagraph={selectedParagraph}
        onCloseParagraph={() => setSelectedParagraph(null)}
        onTranslateParagraph={openParagraphTranslation}
        onAskParagraph={handleAskParagraph}
        marginDraft={marginDraft}
        marginBusy={marginBusy}
        marginError={marginError}
        onMarginDraftChange={setMarginDraft}
        onSaveMarginNote={() => void saveMarginNote()}
        onDeleteMarginNote={() => void deleteMarginNote()}
        pending={pending}
        selectionToolbarRef={selectionToolbar}
        color={color}
        onColorChange={setColor}
        note={note}
        onNoteChange={setNote}
        tags={tags}
        onTagsChange={setTags}
        saving={saving}
        error={error}
        onOpenListeningQuote={(q) => openListening(q)}
        onCreateAnnotation={(kind) => void createAnnotation(kind)}
        onOpenMarginFromPending={handleOpenMarginFromPending}
        onOpenIdeaFromPending={handleOpenIdeaFromPending}
        onAskAIFromPending={handleAskAIFromPending}
        exportOpen={exportOpen}
        onCloseExport={() => setExportOpen(false)}
        citationOpen={citationOpen}
        onCloseCitation={() => setCitationOpen(false)}
        networkOpen={networkOpen}
        onCloseNetwork={() => setNetworkOpen(false)}
        onOpenDocument={onOpenDocument}
        flashcardsOpen={flashcardsOpen}
        onCloseFlashcards={() => setFlashcardsOpen(false)}
        onNavigatePage={navigatePage}
        glossaryOpen={glossaryOpen}
        onCloseGlossary={() => setGlossaryOpen(false)}
        ideaDraft={ideaDraft}
        onIdeaDraftChange={setIdeaDraft}
        snipDraft={snipDraft}
        onCloseSnip={() => setSnipDraft(null)}
        onRunRegionOCR={(pageNum, img, target) => void runRegionOCR(pageNum, img, target)}
      />
      {!epub && documentKey ? (
        <PaperToCodeModal
          open={paperToCodeOpen}
          onClose={() => setPaperToCodeOpen(false)}
          documentKey={documentKey}
          documentTitle={selected?.title || documentKey}
        />
      ) : null}
      {!epub && documentKey ? (
        <PdfDocumentEditorModal
          open={pdfEditorOpen}
          documentKey={documentKey}
          selected={selected}
          pdfDocument={pdf.document as PDFDocumentProxy | null}
          initialPage={current}
          onClose={() => setPdfEditorOpen(false)}
          onSaved={({ mode: savedMode, newDocumentKey }) => {
            onRefreshDocument?.();
            if (savedMode === 'in_place') {
              setPdfReloadNonce((n) => n + 1);
            } else if (savedMode === 'copy' && newDocumentKey && onOpenDocument) {
              onOpenDocument(newDocumentKey);
            }
          }}
        />
      ) : null}
      <DispatchToLabModal
        open={Boolean(dispatchLabCtx)}
        context={dispatchLabCtx}
        selectedDoc={selected}
        onClose={() => setDispatchLabCtx(null)}
      />
    </div>
  );
}
