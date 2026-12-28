import { Activity, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
const loadReaderScreen = () => import('./components/ReaderScreen').then((module) => ({ default: module.ReaderScreen }));
let readerPreloadPromise: Promise<unknown> | null = null;
const preloadReaderScreen = () => {
  readerPreloadPromise ??= loadReaderScreen().catch(() => {
    readerPreloadPromise = null;
  });
  return readerPreloadPromise;
};
const ReaderScreen = lazy(loadReaderScreen);
const ReproductionSection = lazy(() => import('./components/ReproductionSection').then((module) => ({ default: module.ReproductionSection })));
import { LibraryScreen } from './components/LibraryScreen';
import type { DocumentSummary, LauncherOpenRequest, LauncherTarget, LauncherWorkspace, PetSettings } from '@cbct/shared';
const ReadingCalendarSection = lazy(() => import('./components/ReadingCalendarSection').then((module) => ({ default: module.ReadingCalendarSection })));
import { useAnnotations } from './hooks/useAnnotations';
import { useDocument } from './hooks/useDocument';
import { useLibraryMeta } from './hooks/useLibraryMeta';
import { useTheme } from './hooks/useTheme';
import { useWorkspace } from './hooks/useWorkspace';
import { ActivityRail, RAIL_ITEMS, type ScreenId } from './components/ActivityRail';
import { CommandPalette } from './components/CommandPalette';
import { OnboardingGuide } from './components/OnboardingGuide';
import { WindowTitlebar } from './components/WindowTitlebar';
import { DsBotOpeningIntro } from './components/DsBotOpeningIntro';
import { Icon } from './components/ui/Icon';
import {
  GlassStyles,
  LiquidAmbientBackdrop,
  RxBorderBeam,
  WorkspaceBurnOverlay,
  setGlassTempo,
  sweepPage,
  warmSweep,
  type WorkspaceBurnDirection,
} from './components/leibox';
import type { SettingsTab } from './components/AISettingsDialog';
const ImportDialog = lazy(() => import('./components/ImportDialog').then((module) => ({ default: module.ImportDialog })));
const TranslatePackGate = lazy(() => import('./components/TranslatePackGate').then((module) => ({ default: module.TranslatePackGate })));
import { StartupSelfCheckGate } from './components/StartupSelfCheckGate';
import { GlobalUpdateAnnouncement } from './components/GlobalUpdateAnnouncement';
const RetranslateDialog = lazy(() => import('./components/RetranslateDialog').then((module) => ({ default: module.RetranslateDialog })));
const DocumentJobDialog = lazy(() => import('./components/DocumentJobDialog').then((module) => ({ default: module.DocumentJobDialog })));
const AISettingsDialog = lazy(() => import('./components/AISettingsDialog').then((module) => ({ default: module.AISettingsDialog })));
const PresentationWorkspace = lazy(() => import('./components/PresentationWorkspace').then((module) => ({ default: module.PresentationWorkspace })));
const CompareWorkspace = lazy(() => import('./components/CompareWorkspace').then((module) => ({ default: module.CompareWorkspace })));
const LatexStudio = lazy(() => import('./components/latex/LatexStudio').then((module) => ({ default: module.LatexStudio })));
const ReadXLabWorkspace = lazy(() =>
  import('./components/research/researchbot/ReadXLabWorkspace').then((module) => ({
    default: module.ReadXLabWorkspace,
  })),
);
const MailWorkspace = lazy(() =>
  import('./components/mail/MailWorkspace').then((module) => ({
    default: module.MailWorkspace,
  })),
);
const SkydiveWorkspace = lazy(() =>
  import('./components/skydive/SkydiveWorkspace').then((module) => ({
    default: module.SkydiveWorkspace,
  })),
);
const EvidenceMatrixModal = lazy(() =>
  import('./components/research/EvidenceMatrixModal').then((module) => ({
    default: module.EvidenceMatrixModal,
  })),
);
const CalendarWeeklyReportModal = lazy(() =>
  import('./components/CalendarWeeklyReportModal').then((module) => ({
    default: module.CalendarWeeklyReportModal,
  })),
);
const ReviewRebuttalModal = lazy(() =>
  import('./components/research/ReviewRebuttalModal').then((module) => ({
    default: module.ReviewRebuttalModal,
  })),
);
const loadSlackWorkspace = () => import('./components/slack/SlackWorkspace');
const SlackWorkspace = lazy(() => loadSlackWorkspace().then((module) => ({ default: module.SlackWorkspace })));
import { ModePendant, type WorkspaceMode } from './components/slack/ModePendant';
import './styles/screens/pendant.css';
import { readString, STORAGE_KEYS, writeString } from './lib/storage';
import { ResearchWorkbench } from './components/ResearchWorkbench';
import { FocusPendant } from './components/research/FocusPendant';
import { useResearchWorkbench } from './hooks/useResearchWorkbench';
import { finishFocusSession, focusSeconds, formatFocusClock, isFocusRunning, startFocusSession, toggleFocusSession } from './lib/researchWorkbench';
import { useLauncherCatalog } from './hooks/useLauncherCatalog';
import { api } from './api/client';
const ReadXSetupGate = lazy(() =>
  import('./components/onboarding/ReadXSetupGate').then((m) => ({ default: m.ReadXSetupGate })),
);

type Screen = ScreenId;

const MODE_KEY = STORAGE_KEYS.workspaceMode;

function readReaderPopupTarget(): { documentId: string; page: number | null } | null {
  const params = new URLSearchParams(window.location.search);
  if (params.get('readxWindow') !== 'reader') return null;
  const documentId = params.get('documentId') ?? '';
  if (!/^[\w-]{1,128}$/.test(documentId)) return null;
  const pageValue = params.get('page');
  const page = pageValue && /^\d{1,5}$/.test(pageValue) && Number(pageValue) > 0 ? Number(pageValue) : null;
  return { documentId, page };
}

function readInitialOpenDocId(): string | null {
  const params = new URLSearchParams(window.location.search);
  if (params.get('readxWindow')) return null;
  const raw = params.get('openDoc') ?? '';
  return /^[\w-]{1,128}$/.test(raw) ? raw : null;
}

function readWorkbenchPopupTarget(): boolean {
  return new URLSearchParams(window.location.search).get('readxWindow') === 'workbench';
}

function readWorkspaceMode(): WorkspaceMode {
  try {
    return localStorage.getItem(MODE_KEY) === 'slack' ? 'slack' : 'research';
  } catch {
    return 'research';
  }
}

export default function App() {
  const researchWorkbench = useResearchWorkbench();
  useEffect(() => {
    setGlassTempo('quick');
    const stopWarm = warmSweep();
    return () => stopWarm();
  }, []);
  const lastPointerRef = useRef<{ x: number; y: number; ts: number } | null>(null);
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      lastPointerRef.current = { x: event.clientX, y: event.clientY, ts: performance.now() };
    };
    window.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, []);
  const popupTarget = useMemo(readReaderPopupTarget, []);
  const initialOpenDocId = useMemo(readInitialOpenDocId, []);
  const workbenchPopup = useMemo(readWorkbenchPopupTarget, []);
  const anyPopup = Boolean(popupTarget) || workbenchPopup;
  const [showSetupGate, setShowSetupGate] = useState(() => {
    if (typeof window === 'undefined') return false;
    const params = new URLSearchParams(window.location.search);
    if (params.get('readxWindow') || params.get('openDoc')) return false;
    if (params.get('setup') === '1') return true;
    try {
      return localStorage.getItem(STORAGE_KEYS.setupWizardDone) !== '1';
    } catch {
      return false;
    }
  });
  useEffect(() => {
    if (workbenchPopup) document.title = 'ReadX · 研究工作台';
  }, [workbenchPopup]);
  const {
    phase,
    allDocuments,
    filters,
    setFilters,
    reload,
  } = useWorkspace();
  const [screen, commitScreen] = useState<Screen>(() =>
    popupTarget || initialOpenDocId ? 'reader' : workbenchPopup ? 'research' : 'library',
  );
  const [readerActivated, setReaderActivated] = useState(() => Boolean(popupTarget || initialOpenDocId));
  const [readerOpenNonce, setReaderOpenNonce] = useState(0);
  const [latexActivated, setLatexActivated] = useState(false);
  const [labActivated, setLabActivated] = useState(false);
  const [mailActivated, setMailActivated] = useState(false);
  const [skydiveActivated, setSkydiveActivated] = useState(false);
  const currentScreen = useRef(screen);
  currentScreen.current = screen;
  useEffect(() => {
    if (screen === 'reader') setReaderActivated(true);
    else if (screen === 'latex') setLatexActivated(true);
    else if (screen === 'lab') setLabActivated(true);
    else if (screen === 'mail') setMailActivated(true);
    else if (screen === 'skydive') setSkydiveActivated(true);
  }, [screen]);
  const latexBeforeLeave = useRef<(() => Promise<boolean>) | null>(null);
  const registerLatexBeforeLeave = useCallback((guard: (() => Promise<boolean>) | null) => {
    latexBeforeLeave.current = guard;
  }, []);
  const setScreen = useCallback((next: Screen) => {
    const guard = latexBeforeLeave.current;
    if (currentScreen.current === 'latex' && next !== 'latex' && guard) {
      void guard().then((saved) => { if (saved) commitScreen(next); });
    } else {
      commitScreen(next);
    }
  }, []);
  const [selectedId, setSelectedId] = useState<string | null>(() => popupTarget?.documentId ?? initialOpenDocId ?? null);
  const [transientOpenedDoc, setTransientOpenedDoc] = useState<DocumentSummary | null>(null);
  const browserOpenInputRef = useRef<HTMLInputElement | null>(null);
  const [importFiles, setImportFiles] = useState<File[] | null>(null);
  const [dragHover, setDragHover] = useState(false);
  const dragDepth = useRef(0);
  const [retranslateDocument, setRetranslateDocument] = useState<DocumentSummary | null>(null);
  const [processingDocument, setProcessingDocument] = useState<DocumentSummary | null>(null);
  const [settingsTarget, setSettingsTarget] = useState<{ tab: SettingsTab; focusSection?: 'ocr' } | null>(null);
  const [onboardingReopenNonce, setOnboardingReopenNonce] = useState(0);
  const [commandOpen, setCommandOpen] = useState(false);
  const [evidenceMatrixOpen, setEvidenceMatrixOpen] = useState(false);
  const [weeklyReportOpen, setWeeklyReportOpen] = useState(false);
  const [weeklyPresentationPayload, setWeeklyPresentationPayload] = useState<{
    nonce: number;
    title: string;
    markdown: string;
    slidesOutline: unknown;
    paperKeys: string[];
  } | null>(null);
  const [mailComposePrefill, setMailComposePrefill] = useState<{
    nonce: number;
    subject: string;
    body: string;
    to?: string;
    cc?: string;
  } | null>(null);
  const [reviewRebuttalState, setReviewRebuttalState] = useState<{
    open: boolean;
    mode: 'review' | 'rebuttal';
    projectId?: string;
    file?: string;
    mailId?: string;
    reviewText?: string;
  }>({ open: false, mode: 'review' });
  const [weeklySlidesModal, setWeeklySlidesModal] = useState<{
    title: string;
    slides: Array<{ id: string; kind: string; title: string; subtitle?: string; bullets: string[] }>;
  } | null>(null);
  const [captureToast, setCaptureToast] = useState('');
  const [openingIntroOpen, setOpeningIntroOpen] = useState(false);
  const [activeJobCount, setActiveJobCount] = useState(0);
  const [launcherRequest, setLauncherRequest] = useState<LauncherOpenRequest | null>(null);
  const [launcherError, setLauncherError] = useState('');
  const [launcherEnabled, setLauncherEnabled] = useState<boolean>(() => readString(STORAGE_KEYS.launcherWheelEnabled, '1') !== '0');
  const [petSettings, setPetSettings] = useState<PetSettings | null>(null);
  const [libraryView, setLibraryView] = useState<'all' | 'favorite' | 'trash' | 'shelves'>('all');
  const [mode, setMode] = useState<WorkspaceMode>(() => (workbenchPopup ? 'research' : readWorkspaceMode()));
  const [slackActivated, setSlackActivated] = useState(() => !workbenchPopup && readWorkspaceMode() === 'slack');
  const [burnTransition, setBurnTransition] = useState<{
    id: number;
    direction: WorkspaceBurnDirection;
    ready: boolean;
    committed: boolean;
    origin?: { x: number; y: number } | null;
  } | null>(null);
  const slackStageRef = useRef<HTMLDivElement | null>(null);
  const burnIdRef = useRef(0);
  const changingMode = useRef(false);

  useEffect(() => {
    if (mode === 'slack') setSlackActivated(true);
  }, [mode]);

  const preloadSlackWorkspace = useCallback(() => {
    void loadSlackWorkspace();
  }, []);

  const switchMode = useCallback((next: WorkspaceMode, origin?: { x: number; y: number }) => {
    if (changingMode.current || next === mode) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      if (next === 'slack') setSlackActivated(true);
      setBurnTransition(null);
      setMode(next);
      return;
    }
    const id = ++burnIdRef.current;
    changingMode.current = true;
    if (next === 'slack') {
      setSlackActivated(true);
      setBurnTransition({ id, direction: 'to-slack', ready: false, committed: false, origin: origin ?? null });
      void loadSlackWorkspace().then(() => {
        setBurnTransition((current) => (current && current.id === id ? { ...current, ready: true } : current));
      }).catch(() => {
        changingMode.current = false;
        setBurnTransition((current) => (current && current.id === id ? null : current));
        setMode('slack');
      });
    } else {
      setBurnTransition({ id, direction: 'to-research', ready: true, committed: false, origin: origin ?? null });
    }
  }, [mode]);

  const returnToResearch = useCallback(() => {
    burnIdRef.current += 1;
    changingMode.current = false;
    setBurnTransition(null);
    setMode('research');
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(MODE_KEY, mode);
    } catch {
      /* 隐私模式下写不了 localStorage：本次会话仍然生效。 */
    }
    document.documentElement.dataset.workspace = mode;
  }, [mode]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && changingMode.current) {
        event.preventDefault();
        returnToResearch();
        return;
      }
      if (anyPopup) return;
      if (event.ctrlKey && event.shiftKey && (event.key === 'M' || event.key === 'm')) {
        event.preventDefault();
        switchMode(mode === 'slack' ? 'research' : 'slack');
        return;
      }
      if (mode !== 'research') return;
      const mod = event.ctrlKey || event.metaKey;
      if (mod && !event.shiftKey && !event.altKey) {
        const lower = event.key.toLowerCase();
        if (lower === 'k') {
          event.preventDefault();
          setCommandOpen((open) => !open);
          return;
        }
        if (lower === 'o') {
          event.preventDefault();
          window.dispatchEvent(new CustomEvent('readx:open-local-document'));
          return;
        }
        if (lower === 'n') {
          const activeTag = document.activeElement?.tagName;
          const isEditingField =
            activeTag === 'INPUT' ||
            activeTag === 'TEXTAREA' ||
            (document.activeElement instanceof HTMLElement && document.activeElement.isContentEditable);
          if (!isEditingField && currentScreen.current !== 'latex') {
            event.preventDefault();
            window.dispatchEvent(new CustomEvent('readx:create-markdown-document'));
            return;
          }
        }
        if (lower === 'e') {
          event.preventDefault();
          setScreen('mail');
          return;
        }
        if (event.key === '\\') {
          event.preventDefault();
          window.dispatchEvent(new CustomEvent('readx-toggle-sidebar'));
          return;
        }
        if (event.key === '.') {
          event.preventDefault();
          window.dispatchEvent(new CustomEvent('readx-toggle-inspector'));
          return;
        }
        if (/^[0-9]$/.test(event.key)) {
          const idx = event.key === '0' ? 9 : Number(event.key) - 1;
          const target = RAIL_ITEMS[idx];
          if (target) {
            event.preventDefault();
            setScreen(target.id);
          }
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [anyPopup, mode, returnToResearch, setScreen, switchMode]);

  const documents = phase.kind === 'ready' ? phase.documents.documents : [];
  const navigationDocuments = useMemo(
    () => (allDocuments.length ? allDocuments : documents),
    [allDocuments, documents],
  );
  const selected = useMemo(
    () =>
      navigationDocuments.find((doc) => doc.id === selectedId) ??
      (transientOpenedDoc && transientOpenedDoc.id === selectedId ? transientOpenedDoc : null),
    [navigationDocuments, selectedId, transientOpenedDoc],
  );
  const readerDocumentKey = (screen === 'reader' || readerActivated) ? (selected?.key ?? null) : null;
  const detail = useDocument(readerDocumentKey);
  const annotations = useAnnotations(readerDocumentKey);
  const libraryMeta = useLibraryMeta();
  const theme = useTheme();
  const [page, setPage] = useState<number | null>(() => popupTarget?.page ?? null);
  const [cite, setCite] = useState<{ page: number; nonce: number } | null>(
    () => popupTarget?.page != null ? { page: popupTarget.page, nonce: 1 } : null,
  );
  const [focusedAnnotationId, setFocusedAnnotationId] = useState<string | null>(null);
  const [pendingFind, setPendingFind] = useState<{
    query: string;
    page: number;
    nonce: number;
  } | null>(null);
  const lastScreen = useRef<string>('library');

  useEffect(() => {
    if (popupTarget || typeof api.documentJobs !== 'function') return;
    const controller = new AbortController();
    let timer: number | undefined;
    const poll = async () => {
      try {
        const res = await api.documentJobs(controller.signal);
        if (controller.signal.aborted) return;
        const count = res.jobs.filter((job) => job.status === 'running' || job.stages?.some((s) => s.status === 'running')).length;
        setActiveJobCount(count);
      } catch {
        /* ignore background polling errors */
      }
      if (!controller.signal.aborted) timer = window.setTimeout(poll, 5000);
    };
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [popupTarget]);

  useEffect(() => {
    if (popupTarget) return;
    let running = false;
    const syncIfConfigured = async () => {
      if (running || document.visibilityState !== 'visible') return;
      running = true;
      try {
        const settings = await api.syncSettings();
        if (!settings.enabled) return;
        const password = settings.provider === 'jianguoyun' ? await window.__READX_SYNC__?.getNutstorePassword() : '';
        if (settings.provider === 'jianguoyun' && !password) return;
        await api.syncNow({ password });
        window.dispatchEvent(new Event('readx-sync-complete'));
        reload();
      } catch {
        // Temporary cloud-folder delay is retried on next focus/interval.
      } finally {
        running = false;
      }
    };
    void syncIfConfigured();
    const timer = window.setInterval(() => { void syncIfConfigured(); }, 120_000);
    window.addEventListener('focus', syncIfConfigured);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', syncIfConfigured);
    };
  }, [popupTarget, reload]);

  const pages =
    detail.phase.kind === 'ready'
      ? detail.phase.detail.pages.map((item) => item.page)
      : [];

  useEffect(() => {
    if (pages.length) setPage((current) => current ?? pages[0] ?? null);
  }, [pages.join(',')]);

  useEffect(() => {
    if (screen !== 'reader' && lastScreen.current === 'reader') setCite(null);
    lastScreen.current = screen;
  }, [screen]);

  const citePage = useCallback((target: number) => {
    setPage(target);
    setCite((current) => ({ page: target, nonce: (current?.nonce ?? 0) + 1 }));
  }, []);

  const citeInDocument = useCallback(
    (target: { key: string; page: number }) => {
      const doc = navigationDocuments.find((item) => item.key === target.key);
      if (doc) setSelectedId(doc.id);
      setPage(target.page);
      setCite((current) => ({ page: target.page, nonce: (current?.nonce ?? 0) + 1 }));
      setScreen('reader');
    },
    [navigationDocuments, setScreen],
  );

  const focusAnnotation = useCallback(
    (id: string, targetPage: number | null) => {
      setFocusedAnnotationId(id);
      if (targetPage != null) citePage(targetPage);
    },
    [citePage],
  );

  const screenRef = useRef(screen);
  screenRef.current = screen;

  const sweepIntoReader = useCallback(
    (commitReaderState: () => void) => {
      const commit = () => {
        setReaderActivated(true);
        commitReaderState();
      };
      // Already in reader or dedicated popup window: switch immediately without full-screen sweep.
      if (popupTarget || screenRef.current === 'reader') {
        commit();
        return;
      }
      const now = performance.now();
      const recent = lastPointerRef.current && now - lastPointerRef.current.ts < 850 ? lastPointerRef.current : null;
      const at = recent
        ? { x: recent.x, y: recent.y }
        : { x: Math.round(window.innerWidth * 0.5), y: 0 };
      const from = recent ? 'center' : 'top';
      const isDark =
        document.documentElement.getAttribute('data-theme') === 'dark' ||
        document.documentElement.classList.contains('dark');
      const monochromePalette = isDark
        ? {
            a: [0.62, 0.62, 0.66] as [number, number, number],
            b: [0.22, 0.22, 0.24] as [number, number, number],
            c: [0.5, 0.5, 0.5] as [number, number, number],
            d: [0.0, 0.0, 0.0] as [number, number, number],
          }
        : {
            a: [0.36, 0.36, 0.4] as [number, number, number],
            b: [0.24, 0.24, 0.26] as [number, number, number],
            c: [0.5, 0.5, 0.5] as [number, number, number],
            d: [0.5, 0.5, 0.5] as [number, number, number],
          };

      const work = preloadReaderScreen();
      const change = () => {
        flushSync(() => {
          commit();
        });
      };
      // 使用与黑白主题切换同款的 GPU `band` 通道 + 完整 `gather/snap` 画面扭曲收拢前奏，
      // 避免 `wave` 双全屏快照在 WebView2 上造成的掉帧与卡顿。
      const started = sweepPage({
        at,
        from,
        under: null,
        colors: null,
        work,
        change,
        tune: {
          look: 'band',
          gather: 420,
          hold: 1.15,
          strike: 1.35,
          snap: 260,
          release: 260,
          run: 1050,
          ripple: 1,
          rippleRun: 760,
          tight: 24,
          curve: 0.14,
          alpha: 1.1,
          brightness: 1.15,
          dim: 1.15,
          swell: 0.22,
          tones: 0,
          soft: 1.2,
          dusk: 0.09,
          wake: 0,
          palette: monochromePalette,
        },
      });
      if (!started) {
        commit();
      }
    },
    [popupTarget],
  );

  const openDocument = useCallback((id: string) => {
    sweepIntoReader(() => {
      setPage(null);
      setCite(null);
      setFocusedAnnotationId(null);
      setPendingFind(null);
      setSelectedId(id);
      setReaderOpenNonce((n) => n + 1);
      setScreen('reader');
    });
  }, [setScreen, sweepIntoReader]);

  const openDocumentByKey = useCallback(
    (key: string) => {
      const doc = navigationDocuments.find((item) => item.key === key);
      if (doc) openDocument(doc.id);
    },
    [navigationDocuments, openDocument],
  );

  const openSearchHit = useCallback(
    (key: string, target: number, query: string) => {
      const doc = navigationDocuments.find((item) => item.key === key);
      sweepIntoReader(() => {
        if (doc) setSelectedId(doc.id);
        setCite(null);
        setFocusedAnnotationId(null);
        setPage(target);
        setPendingFind((current) => ({
          query,
          page: target,
          nonce: (current?.nonce ?? 0) + 1,
        }));
        setScreen('reader');
      });
    },
    [navigationDocuments, setScreen, sweepIntoReader],
  );

  const openReproduction = useCallback(
    (key: string) => {
      const target = navigationDocuments.find((doc) => doc.key === key);
      if (target) setSelectedId(target.id);
      setScreen('reproduction');
    },
    [navigationDocuments, setScreen],
  );

  const pickForReproduction = useCallback(
    (key: string) => {
      const target = navigationDocuments.find((doc) => doc.key === key);
      if (target) setSelectedId(target.id);
    },
    [navigationDocuments],
  );

  const launcherDocuments = useMemo(() => navigationDocuments.filter(doc => !libraryMeta.items[doc.key]?.deleted), [navigationDocuments, libraryMeta.items]);
  const navigateFromLauncher = useCallback((target: LauncherTarget) => {
    void (async () => {
      try {
        if (currentScreen.current === 'latex' && latexBeforeLeave.current && !await latexBeforeLeave.current()) return;
        setLauncherError('');
        setLauncherRequest(current => ({ ...target, nonce: (current?.nonce ?? 0) + 1 }));
        burnIdRef.current += 1;
        changingMode.current = false;
        setBurnTransition(null);
        if (target.workspace === 'slack') { setSlackActivated(true); setMode('slack'); return; }
        setMode('research');
        if (target.workspace === 'library') {
          if (target.id) openDocument(target.id);
          else { setLibraryView('all'); commitScreen('library'); }
        } else if (target.workspace === 'research') {
          const tab = target.id?.startsWith('tab:') ? target.id.slice(4) : 'daily';
          if (tab === 'auto') {
            commitScreen('lab');
          } else {
            const nextTab =
              tab === 'experiments' ||
              tab === 'ideas' ||
              tab === 'deadlines' ||
              tab === 'news' ||
              tab === 'automation'
                ? tab
                : 'daily';
            researchWorkbench.setData(current => ({ ...current, activeTab: nextTab }));
            commitScreen('research');
          }
        } else commitScreen(target.workspace);
      } catch (error) { setLauncherError(error instanceof Error ? error.message : '打开工作区失败'); }
    })();
  }, [openDocument, researchWorkbench.setData]);
  useEffect(() => {
    if (anyPopup) return;
    const bridge = window.__READX_LAUNCHER__;
    if (!bridge?.getEnabled) return;
    let disposed = false;
    void bridge.getEnabled().then((enabled) => {
      if (disposed) return;
      setLauncherEnabled(enabled);
      writeString(STORAGE_KEYS.launcherWheelEnabled, enabled ? '1' : '0');
    }).catch(() => {});
    return () => { disposed = true; };
  }, [anyPopup]);

  const toggleLauncherEnabled = useCallback((next: boolean) => {
    setLauncherEnabled(next);
    writeString(STORAGE_KEYS.launcherWheelEnabled, next ? '1' : '0');
    const bridge = window.__READX_LAUNCHER__;
    if (bridge?.setEnabled) {
      void bridge.setEnabled(next).then((confirmed) => {
        setLauncherEnabled(confirmed);
        writeString(STORAGE_KEYS.launcherWheelEnabled, confirmed ? '1' : '0');
      }).catch((error) => {
        setLauncherError(error instanceof Error ? error.message : '更新轮盘设置失败');
      });
    }
  }, []);

  useLauncherCatalog({
    current: mode === 'slack' ? 'slack' : screen === 'lab' ? 'research' : (['library', 'research', 'presentation', 'latex'].includes(screen) ? screen as LauncherWorkspace : 'library'),
    documents: launcherDocuments, workbench: researchWorkbench.data, onNavigate: navigateFromLauncher,
    enabled: !anyPopup && launcherEnabled,
  });

  useEffect(() => {
    if (anyPopup) return;
    const petBridge = window.__READX_PET__;
    if (!petBridge) return;
    let disposed = false;
    void petBridge.getSettings().then((loaded) => {
      if (!disposed) setPetSettings(loaded);
    }).catch(() => {});
    const offSettings = petBridge.onSettingsChanged((next) => setPetSettings(next));
    const offLibrary = petBridge.onLibraryUpdated(() => {
      reload();
      void libraryMeta.reload();
      window.dispatchEvent(new Event('readx-sync-complete'));
    });
    const offNavigate = petBridge.onNavigateMain((target) => {
      if (target.kind === 'focus') {
        const now = Date.now();
        researchWorkbench.setData((current) => {
          if (target.action === 'start25') {
            return { ...current, focusMode: 'countdown', focusSession: startFocusSession('countdown', 25, '', now) };
          }
          if (target.action === 'start45') {
            return { ...current, focusMode: 'countdown', focusSession: startFocusSession('countdown', 45, '', now) };
          }
          if (target.action === 'toggle') {
            return current.focusSession
              ? toggleFocusSession(current, now)
              : { ...current, focusMode: 'countdown', focusSession: startFocusSession('countdown', 25, '', now) };
          }
          return finishFocusSession(current, now, true);
        });
        return;
      }
      void (async () => {
        if (currentScreen.current === 'latex' && latexBeforeLeave.current && !await latexBeforeLeave.current()) return;
        burnIdRef.current += 1;
        changingMode.current = false;
        setBurnTransition(null);
        if (target.kind === 'mode') {
          if (target.mode === 'slack') setSlackActivated(true);
          setMode(target.mode);
          return;
        }
        setMode('research');
        if (target.kind === 'import') {
          commitScreen('library');
          setImportFiles([]);
        } else if (target.kind === 'document') {
          if (target.id) openDocument(target.id);
          else if (target.key) openDocumentByKey(target.key);
          else commitScreen('library');
        } else if (target.kind === 'screen') {
          if (target.screen === 'library') setLibraryView('all');
          commitScreen(target.screen);
        }
      })();
    });
    return () => {
      disposed = true;
      offSettings();
      offLibrary();
      offNavigate();
    };
  }, [libraryMeta.reload, openDocument, openDocumentByKey, popupTarget, reload, researchWorkbench.setData]);

  // 全局监听后端 SSE（无论是否处于 ReadX Lab 页面，都能实时同步邮件/灵枢/Agent 执行的书架、论文、工作台、LaTeX 与配置变更）
  useEffect(() => {
    if (popupTarget) return;
    const ctrl = new AbortController();
    let stopped = false;
    let retryTimer: number | null = null;

    const refreshLibraryAll = (payload?: Record<string, unknown>) => {
      reload();
      void libraryMeta.reload();
      window.dispatchEvent(new Event('readx-sync-complete'));
      window.dispatchEvent(new CustomEvent('readx:library-updated', { detail: payload }));
    };

    const connectLoop = async () => {
      while (!stopped && !ctrl.signal.aborted) {
        try {
          await api.researchbotSubscribe((ev) => {
            const payload = ev.payload as Record<string, unknown> | undefined;
            if (ev.type === 'workbench.updated' && payload) {
              window.dispatchEvent(new CustomEvent('readx:workbench-updated', { detail: payload }));
            } else if (ev.type === 'ideas.updated' && payload) {
              window.dispatchEvent(new CustomEvent('readx:ideas-updated', { detail: payload }));
            } else if (ev.type === 'github.saved.updated' && payload) {
              window.dispatchEvent(new CustomEvent('readx:github-saved-updated', { detail: payload }));
            } else if (ev.type === 'library.updated') {
              refreshLibraryAll(payload);
            } else if (ev.type === 'latex.updated') {
              window.dispatchEvent(new CustomEvent('readx:latex-updated', { detail: payload }));
            } else if (ev.type === 'mail.synced') {
              window.dispatchEvent(new CustomEvent('readx:mail-synced', { detail: payload }));
            } else if (ev.type === 'experiment_logs.updated') {
              window.dispatchEvent(new CustomEvent('readx:experiment-logs-updated', { detail: payload }));
            } else if (ev.type === 'app.action' && payload) {
              window.dispatchEvent(new CustomEvent('readx:app-action', { detail: payload }));
              const actPath = typeof payload.path === 'string' ? payload.path : '';
              if (actPath.startsWith('/ai/') || actPath.startsWith('/themes')) {
                window.dispatchEvent(new Event('cbct-ai-settings'));
              }
            }
          }, ctrl.signal);
        } catch {
          if (stopped || ctrl.signal.aborted) break;
          await new Promise<void>((resolve) => {
            retryTimer = window.setTimeout(resolve, 3500);
          });
        }
      }
    };
    void connectLoop();
    return () => {
      stopped = true;
      if (retryTimer != null) window.clearTimeout(retryTimer);
      ctrl.abort();
    };
  }, [libraryMeta.reload, popupTarget, reload]);

  const handleOpenLocalDocument = useCallback(() => {
    void (async () => {
      const bridge = window.__READX_FILE_EDITOR__;
      if (bridge?.openDialog) {
        try {
          const picked = await bridge.openDialog({ multiple: true, filter: 'all' });
          if (!picked || picked.length === 0) return;
          const res = await api.openLocalDocuments({ paths: picked });
          const firstDoc = res.documents?.[0] ?? null;
          if (firstDoc) {
            setTransientOpenedDoc(firstDoc);
          }
          reload();
          if (res.primaryId) {
            openDocument(res.primaryId);
          }
        } catch (err) {
          setCaptureToast(`打开文档失败：${err instanceof Error ? err.message : String(err)}`);
          window.setTimeout(() => setCaptureToast(''), 4200);
        }
        return;
      }
      browserOpenInputRef.current?.click();
    })();
  }, [openDocument, reload]);

  const handleCreateMarkdownDocument = useCallback(
    (category?: string) => {
      void (async () => {
        try {
          const res = await api.createMarkdownDocument({ category });
          if (res.document) {
            setTransientOpenedDoc(res.document);
            reload();
            openDocument(res.document.id);
          }
        } catch (err) {
          setCaptureToast(`新建 Markdown 失败：${err instanceof Error ? err.message : String(err)}`);
          window.setTimeout(() => setCaptureToast(''), 4200);
        }
      })();
    },
    [openDocument, reload],
  );

  useEffect(() => {
    const onOpenLocalEv = () => handleOpenLocalDocument();
    const onCreateMdEv = () => handleCreateMarkdownDocument();
    window.addEventListener('readx:open-local-document', onOpenLocalEv);
    window.addEventListener('readx:create-markdown-document', onCreateMdEv);
    return () => {
      window.removeEventListener('readx:open-local-document', onOpenLocalEv);
      window.removeEventListener('readx:create-markdown-document', onCreateMdEv);
    };
  }, [handleCreateMarkdownDocument, handleOpenLocalDocument]);

  // 响应后台桌面唤醒、顶部灵动岛提醒点击跳转、系统文件关联打开文档，以及研究工作台「交给灵枢 / 立项跳转」
  useEffect(() => {
    if (anyPopup) return;
    const jumpToTarget = (nav?: {
      screen?: string;
      chatId?: string;
      chatKind?: 'bot' | 'group';
      prefill?: string;
      openDocumentId?: string;
      openDocumentKey?: string;
    }) => {
      setMode('research');
      const openDocTarget = nav?.openDocumentKey || nav?.openDocumentId;
      if (openDocTarget) {
        reload();
        void api
          .document(openDocTarget)
          .then((d) => {
            setTransientOpenedDoc(d.document);
            openDocument(d.document.id);
          })
          .catch(() => {
            if (nav?.openDocumentId) openDocument(nav.openDocumentId);
          });
        return;
      }
      const targetScreen = (nav?.screen || 'lab') as ScreenId;
      if (targetScreen === 'lab') {
        setLabActivated(true);
        commitScreen('lab');
        const cid = nav?.chatId || 'butler';
        const ckind = nav?.chatKind || 'bot';
        const prefill = nav?.prefill;
        window.setTimeout(() => {
          window.dispatchEvent(
            new CustomEvent('readx:open-lab-chat', {
              detail: { kind: ckind, id: cid, prefill },
            }),
          );
        }, 80);
      } else if (['mail', 'research', 'library', 'latex', 'reader'].includes(targetScreen)) {
        commitScreen(targetScreen);
      }
    };

    const onAskLingshu = (ev: Event) => {
      const detail = (ev as CustomEvent<{ prompt?: string }>).detail;
      jumpToTarget({ screen: 'lab', chatKind: 'bot', chatId: 'butler', prefill: detail?.prompt });
    };
    const onOpenLabGroup = (ev: Event) => {
      const detail = (ev as CustomEvent<{ groupId?: string; prefill?: string }>).detail;
      if (detail?.groupId) {
        jumpToTarget({ screen: 'lab', chatKind: 'group', chatId: detail.groupId, prefill: detail.prefill });
      }
    };
    const onReplayOpening = () => {
      setOpeningIntroOpen(true);
    };
    window.addEventListener('readx:ask-lingshu', onAskLingshu);
    window.addEventListener('readx:open-lab-group', onOpenLabGroup);
    window.addEventListener('readx:replay-opening', onReplayOpening);

    const appBridge = (window as unknown as {
      __READX_APP__?: {
        onNavigate?: (cb: (nav: { screen?: string; chatId?: string }) => void) => () => void;
        onSpotlight?: (cb: () => void) => () => void;
      };
    }).__READX_APP__;
    const offAppNav = appBridge?.onNavigate ? appBridge.onNavigate(jumpToTarget) : undefined;
    const offSpotlight = appBridge?.onSpotlight
      ? appBridge.onSpotlight(() => {
          setMode('research');
          setCommandOpen(true);
        })
      : undefined;

    const islandBridge = (window as unknown as {
      __READX_ISLAND__?: {
        onCommand?: (
          cb: (cmd: {
            type?: string;
            action?: { action?: string; screen?: string; chatId?: string };
            payload?: { url?: string; kind?: string; label?: string; action?: 'import_translate' | 'bookmark_github' };
          }) => void,
        ) => () => void;
      };
    }).__READX_ISLAND__;
    const offIsland = islandBridge?.onCommand
      ? islandBridge.onCommand((cmd) => {
          if (cmd?.type === 'focus' && cmd.action?.action === 'navigate') {
            jumpToTarget({ screen: cmd.action.screen, chatId: cmd.action.chatId });
          } else if (cmd?.type === 'smart-capture' && cmd.payload?.url) {
            const p = cmd.payload;
            const targetUrl = p.url ?? '';
            if (!targetUrl) return;
            setCaptureToast(`正在处理 ${p.label || targetUrl}…`);
            void api
              .captureSmartUrl({ url: targetUrl, action: p.action })
              .then(() => {
                if (p.kind === 'github' || p.action === 'bookmark_github') {
                  researchWorkbench.setData((cur) => ({ ...cur, activeTab: 'news' }));
                  setScreen('research');
                  setCaptureToast(`已收藏仓库 ${p.label || ''} 到 GitHub 刷刷`);
                } else {
                  setScreen('library');
                  setCaptureToast(`已导入论文 ${p.label || ''} 并开始后台处理`);
                }
                window.setTimeout(() => setCaptureToast(''), 4200);
              })
              .catch((err) => {
                setCaptureToast(`捕获失败：${err instanceof Error ? err.message : String(err)}`);
                window.setTimeout(() => setCaptureToast(''), 4500);
              });
          }
        })
      : undefined;

    const onOpenMatrix = () => setEvidenceMatrixOpen(true);
    const onOpenRebuttal = (ev: Event) => {
      const detail = (ev as CustomEvent<{ mailId?: string; reviewText?: string }>).detail;
      setReviewRebuttalState({
        open: true,
        mode: 'rebuttal',
        mailId: detail?.mailId,
        reviewText: detail?.reviewText,
      });
    };
    const onOpenSimReview = (ev: Event) => {
      const detail = (ev as CustomEvent<{ projectId?: string; file?: string }>).detail;
      setReviewRebuttalState({
        open: true,
        mode: 'review',
        projectId: detail?.projectId,
        file: detail?.file,
      });
    };
    const onOpenWbTab = (ev: Event) => {
      const detail = (ev as CustomEvent<{ tab?: 'daily' | 'experiments' | 'ideas' | 'deadlines' | 'news' | 'automation' }>).detail;
      if (detail?.tab) {
        researchWorkbench.setData((cur) => ({ ...cur, activeTab: detail.tab! }));
      }
    };
    const onOpenWeeklySlides = (ev: Event) => {
      const detail = (ev as CustomEvent<{
        title: string;
        slides: Array<{ id: string; kind: string; title: string; subtitle?: string; bullets: string[] }>;
      }>).detail;
      if (detail?.slides?.length) {
        setWeeklySlidesModal(detail);
      }
    };

    window.addEventListener('readx:open-evidence-matrix', onOpenMatrix);
    window.addEventListener('readx:open-rebuttal', onOpenRebuttal);
    window.addEventListener('readx:open-simulated-review', onOpenSimReview);
    window.addEventListener('readx:open-workbench-tab', onOpenWbTab);
    window.addEventListener('readx:open-weekly-slides', onOpenWeeklySlides);

    return () => {
      window.removeEventListener('readx:ask-lingshu', onAskLingshu);
      window.removeEventListener('readx:open-lab-group', onOpenLabGroup);
      window.removeEventListener('readx:replay-opening', onReplayOpening);
      window.removeEventListener('readx:open-evidence-matrix', onOpenMatrix);
      window.removeEventListener('readx:open-rebuttal', onOpenRebuttal);
      window.removeEventListener('readx:open-simulated-review', onOpenSimReview);
      window.removeEventListener('readx:open-workbench-tab', onOpenWbTab);
      window.removeEventListener('readx:open-weekly-slides', onOpenWeeklySlides);
      offAppNav?.();
      offSpotlight?.();
      offIsland?.();
    };
  }, [anyPopup]);

  // 同步当前浅/深色外观至右侧贴边灵枢快捷聊天坞
  useEffect(() => {
    if (anyPopup) return;
    const dockBridge = (window as unknown as {
      __READX_DOCK__?: { setTheme?: (t: string) => void };
    }).__READX_DOCK__;
    dockBridge?.setTheme?.(theme.resolved);
  }, [anyPopup, theme.resolved]);

  const petRecentDocs = useMemo(() => {
    const rank = (status: string) => (status === 'reading' ? 0 : status === 'queue' ? 1 : 2);
    return [...launcherDocuments]
      .sort((a, b) => rank(a.status) - rank(b.status) || b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 5)
      .map((doc) => ({ id: doc.id, key: doc.key, title: doc.translatedTitle || doc.title, status: doc.status }));
  }, [launcherDocuments]);

  useEffect(() => {
    if (popupTarget) return;
    const petBridge = window.__READX_PET__;
    if (!petBridge) return;
    const session = researchWorkbench.data.focusSession;
    const push = () => {
      const running = isFocusRunning(session);
      const clock = session ? formatFocusClock(focusSeconds(session, Date.now())) : undefined;
      petBridge.publishAppState({
        theme: theme.resolved,
        skin: theme.skin,
        focusRunning: running,
        focusClock: clock,
        workspaceMode: mode,
        recentDocs: petRecentDocs,
      });
    };
    push();
    if (!isFocusRunning(session)) return;
    const timer = window.setInterval(push, 1000);
    return () => window.clearInterval(timer);
  }, [mode, petRecentDocs, popupTarget, researchWorkbench.data.focusSession, theme.resolved, theme.skin]);

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      onDragEnter={(event) => {
        if (mode !== 'research') return;
        if (event.dataTransfer.types.includes('Files')) {
          event.preventDefault();
          dragDepth.current += 1;
          setDragHover(true);
        }
      }}
      onDragOver={(event) => {
        if (mode !== 'research') return;
        if (event.dataTransfer.types.includes('Files')) event.preventDefault();
      }}
      onDragLeave={() => {
        if (mode !== 'research') return;
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragHover(false);
      }}
      onDrop={(event) => {
        if (mode !== 'research') return;
        dragDepth.current = 0;
        setDragHover(false);
        if (event.dataTransfer.files.length) {
          event.preventDefault();
          const dropped = Array.from(event.dataTransfer.files);
          const nativePaths = dropped
            .map((f) => (f as File & { path?: string }).path)
            .filter((p): p is string => Boolean(p && p.trim()));
          if (nativePaths.length === dropped.length && nativePaths.length > 0) {
            void api
              .openLocalDocuments({ paths: nativePaths })
              .then((res) => {
                if (res.documents?.[0]) setTransientOpenedDoc(res.documents[0]);
                reload();
                if (res.primaryId) openDocument(res.primaryId);
              })
              .catch(() => setImportFiles(dropped));
            return;
          }
          if (dropped.length === 1 && /\.(md|markdown|mdown|mkd)$/i.test(dropped[0]!.name)) {
            const mdFile = dropped[0]!;
            const stem = mdFile.name.replace(/\.(md|markdown|mdown|mkd)$/i, '') || '未命名笔记';
            void mdFile
              .text()
              .then((txt) => api.createMarkdownDocument({ title: stem, content: txt }))
              .then((res) => {
                if (res.document) {
                  setTransientOpenedDoc(res.document);
                  reload();
                  openDocument(res.document.id);
                }
              })
              .catch(() => setImportFiles(dropped));
            return;
          }
          setImportFiles(dropped);
        }
      }}
    >
      <GlassStyles />
      {!anyPopup ? (
        <WindowTitlebar
          screen={screen}
          mode={mode}
          themeChoice={theme.choice}
          resolvedTheme={theme.resolved}
          onScreen={setScreen}
          onMode={(next) => switchMode(next)}
          onThemeChange={theme.setTheme}
          onImport={() => setImportFiles([])}
          onCommandPalette={() => setCommandOpen(true)}
          onSettings={() => setSettingsTarget({ tab: 'ai' })}
          onReload={reload}
        />
      ) : null}
      <LiquidAmbientBackdrop
        fluted={mode === 'research' && screen !== 'reader' && screen !== 'latex' && screen !== 'lab' && screen !== 'mail' && theme.skin === 'none'}
      />
      <Activity mode={mode === 'research' || (burnTransition !== null && !burnTransition.committed) ? 'visible' : 'hidden'}>
        <div className="rx-shell">
          {!anyPopup ? (
            <ActivityRail
              screen={screen}
              onScreen={setScreen}
              onImport={() => setImportFiles([])}
              onSettings={() => setSettingsTarget({ tab: 'ai' })}
              onReload={reload}
              onToggleCommandPalette={() => setCommandOpen(true)}
              theme={theme.choice}
              onThemeChange={theme.setTheme}
              skin={theme.skin}
              onSkinChange={theme.setSkin}
              connected={phase.kind === 'ready'}
              activeJobCount={activeJobCount}
              onOpenJobs={() => {
                setLibraryView('all');
                setScreen('library');
                window.dispatchEvent(new CustomEvent('readx-open-jobs'));
              }}
            />
          ) : null}

          <div className="rx-workspace-slot">
            {!anyPopup ? (
              <Activity mode={screen === 'library' ? 'visible' : 'hidden'}>
                <LibraryScreen
                  phase={phase}
                  allDocuments={navigationDocuments}
                  filters={filters}
                  setFilters={setFilters}
                  selectedId={selectedId}
                  onOpenDocument={openDocument}
                  onOpenDocumentByKey={openDocumentByKey}
                  onOpenLatexProject={(projectId) => navigateFromLauncher({ workspace: 'latex', id: projectId })}
                  onRetranslate={setRetranslateDocument}
                  onOpenProcessing={setProcessingDocument}
                  onOpenImport={() => setImportFiles([])}
                  onOpenLocalDocument={handleOpenLocalDocument}
                  onCreateMarkdown={handleCreateMarkdownDocument}
                  onOpenAcademic={() => setScreen('research')}
                  onOpenSettings={() => setSettingsTarget({ tab: 'ai' })}
                  meta={libraryMeta}
                  view={libraryView}
                  onViewChange={(view) => {
                    if (view === 'all' || view === 'favorite' || view === 'trash' || view === 'shelves')
                      setLibraryView(view);
                    setScreen(
                      view === 'calendar'
                        ? 'calendar'
                        : view === 'compare'
                          ? 'compare'
                          : 'library',
                    );
                  }}
                  onOpenReproduction={openReproduction}
                  onTrashEmptied={() => { setSelectedId(null); reload(); }}
                  onReload={reload}
                  onOpenAtPage={openSearchHit}
                  skin={theme.skin}
                />
              </Activity>
            ) : null}

            {(readerActivated || screen === 'reader') ? (
              <Activity mode={screen === 'reader' ? 'visible' : 'hidden'}>
                <Suspense fallback={<p className="p-6 text-sm text-ink-soft" role="status">加载中…</p>}>
                  <ReaderScreen
                    key={selected?.id ?? 'empty'}
                    detail={detail.phase}
                    selected={selected}
                    page={page}
                    onPage={setPage}
                    onBack={() => setScreen('library')}
                    onPopout={() => {
                      if (!selected) return;
                      const params = new URLSearchParams({ readxWindow: 'reader', documentId: selected.id });
                      if (page != null) params.set('page', String(page));
                      window.open(`${window.location.origin}/?${params.toString()}`, '_blank');
                    }}
                    cite={cite}
                    onCite={citePage}
                    annotations={annotations}
                    onFocusAnnotation={focusAnnotation}
                    focusedAnnotationId={focusedAnnotationId}
                    pendingFind={pendingFind}
                    onOpenDocument={openDocumentByKey}
                    onRefreshDocument={() => {
                      detail.refresh();
                      reload();
                    }}
                    documents={navigationDocuments.filter((doc) => !libraryMeta.items[doc.key]?.deleted)}
                    openNonce={readerOpenNonce}
                  />
                </Suspense>
              </Activity>
            ) : null}

            {(latexActivated || screen === 'latex') ? (
              <Activity mode={screen === 'latex' ? 'visible' : 'hidden'}>
                <Suspense fallback={<p className="p-6 text-sm text-ink-soft" role="status">加载中…</p>}>
                  <LatexStudio
                    documents={launcherDocuments}
                    registerBeforeLeave={registerLatexBeforeLeave}
                    launchRequest={launcherRequest?.workspace === 'latex' ? launcherRequest : null}
                  />
                </Suspense>
              </Activity>
            ) : null}

            {(labActivated || screen === 'lab') ? (
              <Activity mode={screen === 'lab' ? 'visible' : 'hidden'}>
                <Suspense fallback={<p className="p-6 text-sm text-ink-soft" role="status">正在连接自动科研引擎…</p>}>
                  <div className="rw-desk-scroll rw-desk-scroll--auto">
                    <ReadXLabWorkspace
                      documents={launcherDocuments}
                      onOpenLatexProject={(projectId) => navigateFromLauncher({ workspace: 'latex', id: projectId })}
                      onReloadDocuments={reload}
                    />
                  </div>
                </Suspense>
              </Activity>
            ) : null}

            {(mailActivated || screen === 'mail') ? (
              <Activity mode={screen === 'mail' ? 'visible' : 'hidden'}>
                <Suspense fallback={<p className="p-6 text-sm text-ink-soft" role="status">正在加载邮箱工作区…</p>}>
                  <MailWorkspace
                    onOpenWorkbench={() => setScreen('research')}
                    onLibraryChanged={reload}
                    composePrefill={mailComposePrefill}
                    onOpenLabButler={(prefillPrompt) => {
                      setLabActivated(true);
                      setScreen('lab');
                      window.setTimeout(() => {
                        window.dispatchEvent(
                          new CustomEvent('readx:open-lab-chat', {
                            detail: { kind: 'bot', id: 'butler', prefill: prefillPrompt },
                          }),
                        );
                      }, 80);
                    }}
                  />
                </Suspense>
              </Activity>
            ) : null}

            {(skydiveActivated || screen === 'skydive') ? (
              <Activity mode={screen === 'skydive' ? 'visible' : 'hidden'}>
                <Suspense fallback={<p className="p-6 text-sm text-ink-soft" role="status">正在加载 openSkydive 工作区…</p>}>
                  <SkydiveWorkspace
                    active={screen === 'skydive'}
                    onOpenAISettings={() => setSettingsTarget({ tab: 'ai' })}
                  />
                </Suspense>
              </Activity>
            ) : null}

            <Suspense fallback={<p className="p-6 text-sm text-ink-soft" role="status">加载中…</p>}>
              {screen === 'presentation' ? (
                <PresentationWorkspace
                  documents={launcherDocuments}
                  onBack={() => setScreen('library')}
                  launchRequest={launcherRequest?.workspace === 'presentation' ? launcherRequest : null}
                  weeklyReport={weeklyPresentationPayload}
                />
              ) : screen === 'compare' ? (
                <CompareWorkspace
                  documents={navigationDocuments.filter((doc) => !libraryMeta.items[doc.key]?.deleted)}
                  categories={libraryMeta.categories}
                  metaItems={libraryMeta.items}
                  onBack={() => setScreen('library')}
                  onOpenAtPage={openSearchHit}
                  onOpenDocument={openDocument}
                />
              ) : screen === 'calendar' ? (
                <ReadingCalendarSection
                  phase={phase}
                  documents={navigationDocuments}
                  onBack={() => setScreen('library')}
                  onOpenDocument={openDocument}
                  onOpenWeeklyReport={() => setWeeklyReportOpen(true)}
                />
              ) : screen === 'research' ? (
                <ResearchWorkbench
                  controller={researchWorkbench}
                  documents={launcherDocuments}
                  onOpenDocument={(docId) => {
                    if (workbenchPopup) {
                      const params = new URLSearchParams({ readxWindow: 'reader', documentId: docId });
                      window.open(`${window.location.origin}/?${params.toString()}`, '_blank');
                      return;
                    }
                    openDocument(docId);
                  }}
                  onOpenAtPage={openSearchHit}
                  onReload={reload}
                  onOpenLibrary={() => {
                    if (workbenchPopup) {
                      window.open(window.location.origin, '_blank');
                      return;
                    }
                    setScreen('library');
                  }}
                  onOpenLatexProject={(projectId) => navigateFromLauncher({ workspace: 'latex', id: projectId })}
                  onOpenAutoResearch={workbenchPopup ? undefined : () => setScreen('lab')}
                  standalone={workbenchPopup}
                  onPopout={() => {
                    window.open(
                      `${window.location.origin}/?readxWindow=workbench`,
                      '_blank',
                      'width=1320,height=860',
                    );
                  }}
                  launchRequest={launcherRequest?.workspace === 'research' ? launcherRequest : null}
                />
              ) : screen === 'reproduction' ? (
                <ReproductionSection
                  document={selected}
                  documents={navigationDocuments}
                  onPick={pickForReproduction}
                  onBack={() => setScreen('library')}
                />
              ) : null}
            </Suspense>

            {phase.kind === 'error' ? (
              <footer className="absolute inset-x-0 bottom-0 z-[var(--z-floating)] border-t border-bad/30 bg-bad-soft px-5 py-2">
                <p className="text-xs leading-relaxed text-bad">
                  {phase.message}
                  <span className="mx-2 text-line-strong">|</span>
                  {phase.hint}
                </p>
              </footer>
            ) : null}
          </div>
        </div>

        {importFiles !== null && (
          <Suspense fallback={null}>
            <ImportDialog
              files={importFiles}
              onClose={() => setImportFiles(null)}
              onImported={reload}
              onOpenDocument={openDocument}
            />
          </Suspense>
        )}
        {retranslateDocument ? (
          <Suspense fallback={null}>
            <RetranslateDialog
              document={retranslateDocument}
              onClose={() => setRetranslateDocument(null)}
              onComplete={reload}
              onOpenReader={() => {
                const id = retranslateDocument.id;
                setRetranslateDocument(null);
                openDocument(id);
              }}
            />
          </Suspense>
        ) : null}
        {processingDocument ? (
          <Suspense fallback={null}>
            <DocumentJobDialog
              document={processingDocument}
              jobKey={processingDocument.key}
              importing={false}
              pending={false}
              onClose={() => {
                setProcessingDocument(null);
                reload();
              }}
              onOpenReader={() => {
                const id = processingDocument.id;
                setProcessingDocument(null);
                openDocument(id);
              }}
            />
          </Suspense>
        ) : null}
        {settingsTarget && (
          <Suspense fallback={null}>
            <AISettingsDialog
              initialTab={settingsTarget.tab}
              focusSection={settingsTarget.focusSection}
              onClose={() => setSettingsTarget(null)}
              appearance={{
                theme: theme.choice,
                onThemeChange: theme.setTheme,
                skin: theme.skin,
                onSkinChange: theme.setSkin,
                density: theme.density,
                readingFont: theme.readingFont,
                readingSize: theme.readingSize,
                onAppearanceChange: theme.setAppearance,
              }}
              launcherWheel={{
                enabled: launcherEnabled,
                onToggle: toggleLauncherEnabled,
              }}
              desktopPet={petSettings ? {
                enabled: petSettings.enabled,
                onToggle: (next) => {
                  void window.__READX_PET__?.updateSettings({ enabled: next }).then(setPetSettings);
                },
              } : undefined}
            />
          </Suspense>
        )}
        <input
          ref={browserOpenInputRef}
          type="file"
          accept=".md,.markdown,.txt,.pdf,.epub"
          multiple
          style={{ display: 'none' }}
          onChange={(e) => {
            const files = e.target.files ? Array.from(e.target.files) : [];
            e.target.value = '';
            if (files.length === 1 && /\.(md|markdown|mdown|mkd)$/i.test(files[0]!.name)) {
              const mdFile = files[0]!;
              const stem = mdFile.name.replace(/\.(md|markdown|mdown|mkd)$/i, '') || '未命名笔记';
              void mdFile
                .text()
                .then((txt) => api.createMarkdownDocument({ title: stem, content: txt }))
                .then((res) => {
                  if (res.document) {
                    setTransientOpenedDoc(res.document);
                    reload();
                    openDocument(res.document.id);
                  }
                })
                .catch(() => setImportFiles(files));
              return;
            }
            if (files.length > 0) {
              setImportFiles(files);
            }
          }}
        />
        {commandOpen && !popupTarget ? (
          <CommandPalette
            open={commandOpen}
            onClose={() => setCommandOpen(false)}
            documents={launcherDocuments}
            onOpenDocument={openDocument}
            onOpenDocumentAtPage={(docKey, targetPage) => citeInDocument({ key: docKey, page: targetPage })}
            onScreen={setScreen}
            onImport={() => setImportFiles([])}
            onOpenLocalDocument={handleOpenLocalDocument}
            onCreateMarkdown={() => handleCreateMarkdownDocument()}
            onSettings={() => setSettingsTarget({ tab: 'ai' })}
            onOpenEvidenceMatrix={() => setEvidenceMatrixOpen(true)}
            onOpenReviewRebuttal={() => setReviewRebuttalState({ open: true, mode: 'review' })}
            onOpenOnboarding={() => {
              if (screen === 'reader' || screen === 'latex' || screen === 'lab') setScreen('library');
              setOnboardingReopenNonce((n) => n + 1);
            }}
            onThemeChange={theme.setTheme}
            onSkinChange={theme.setSkin}
          />
        ) : null}
        {evidenceMatrixOpen ? (
          <Suspense fallback={null}>
            <EvidenceMatrixModal
              open={evidenceMatrixOpen}
              onClose={() => setEvidenceMatrixOpen(false)}
              documents={launcherDocuments}
              onJumpToDocumentPage={(docKey, targetPage) => {
                setEvidenceMatrixOpen(false);
                citeInDocument({ key: docKey, page: targetPage || 1 });
              }}
              onJumpToPaperPage={(docKey, targetPage, excerpt) => {
                setEvidenceMatrixOpen(false);
                if (excerpt) openSearchHit(docKey, targetPage, excerpt);
                else citeInDocument({ key: docKey, page: targetPage });
              }}
              onOpenLatexProject={(projectId) => {
                setEvidenceMatrixOpen(false);
                navigateFromLauncher({ workspace: 'latex', id: projectId });
              }}
            />
          </Suspense>
        ) : null}
        {weeklyReportOpen ? (
          <Suspense fallback={null}>
            <CalendarWeeklyReportModal
              open={weeklyReportOpen}
              onClose={() => setWeeklyReportOpen(false)}
              onLaunchSlides={(payload) => {
                setWeeklyReportOpen(false);
                setWeeklyPresentationPayload({
                  nonce: Date.now(),
                  title: payload.title,
                  markdown: payload.markdown,
                  slidesOutline: payload.slidesOutline,
                  paperKeys: payload.paperKeys,
                });
                setScreen('presentation');
              }}
              onOpenMailDraft={(draft) => {
                setWeeklyReportOpen(false);
                setMailActivated(true);
                setMailComposePrefill({
                  nonce: Date.now(),
                  subject: draft.subject,
                  body: draft.body,
                });
                setScreen('mail');
              }}
            />
          </Suspense>
        ) : null}
        {reviewRebuttalState.open ? (
          <Suspense fallback={null}>
            <ReviewRebuttalModal
              open={reviewRebuttalState.open}
              onClose={() => setReviewRebuttalState((s) => ({ ...s, open: false }))}
              initialMode={reviewRebuttalState.mode}
              latexProjectId={reviewRebuttalState.projectId}
              latexFile={reviewRebuttalState.file}
              initialMailId={reviewRebuttalState.mailId}
              initialReviewText={reviewRebuttalState.reviewText}
            />
          </Suspense>
        ) : null}
        {weeklySlidesModal ? (
          <div className="rx-sp-modal-backdrop" role="dialog" aria-modal="true" aria-label="组会周报幻灯片预览" onMouseDown={(e) => { if (e.target === e.currentTarget) setWeeklySlidesModal(null); }}>
            <div className="rx-sp-card rx-sp-modal" onMouseDown={(e) => e.stopPropagation()}>
              <div className="rx-sp-modal-head">
                <div>
                  <strong style={{ fontSize: 15 }}>{weeklySlidesModal.title}</strong>
                  <div style={{ fontSize: 12, opacity: 0.7 }}>已生成 {weeklySlidesModal.slides.length} 页组会汇报幻灯片大纲</div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="rx-sp-btn is-primary"
                    onClick={() => {
                      setWeeklySlidesModal(null);
                      setScreen('presentation');
                    }}
                  >
                    进入汇报工作台精修
                  </button>
                  <button type="button" className="rx-sp-btn" onClick={() => setWeeklySlidesModal(null)}>关闭</button>
                </div>
              </div>
              <div className="rx-sp-modal-body" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 14 }}>
                {weeklySlidesModal.slides.map((sl, idx) => (
                  <div key={sl.id} className="rx-sp-card" style={{ padding: 16, minHeight: 190, display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div style={{ fontSize: 11, opacity: 0.6 }}>SLIDE {idx + 1}</div>
                    <strong style={{ fontSize: 15 }}>{sl.title}</strong>
                    {sl.subtitle ? <div style={{ fontSize: 12, opacity: 0.75 }}>{sl.subtitle}</div> : null}
                    <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, lineHeight: 1.6 }}>
                      {sl.bullets.map((b, bi) => <li key={bi}>{b}</li>)}
                    </ul>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : null}
        {captureToast ? (
          <div className="rx-sp-card" style={{ position: 'fixed', left: '50%', bottom: 26, transform: 'translateX(-50%)', zIndex: 1300, padding: '8px 16px', fontSize: 13 }}>
            {captureToast}
          </div>
        ) : null}
        {!anyPopup && phase.kind === 'ready' ? (
          <OnboardingGuide
            documentCount={launcherDocuments.length}
            hidden={
              mode !== 'research'
              || screen === 'reader'
              || screen === 'latex'
              || screen === 'lab'
              || screen === 'presentation'
              || screen === 'mail'
              || screen === 'skydive'
              || Boolean(settingsTarget || commandOpen || importFiles !== null || retranslateDocument || processingDocument || dragHover)
            }
            reopenNonce={onboardingReopenNonce}
            onOpenSettings={(tab, focusSection) => setSettingsTarget({ tab, focusSection })}
            onOpenImport={() => setImportFiles([])}
            onOpenResearch={(tab) => {
              researchWorkbench.setData((current) => ({ ...current, activeTab: tab }));
              setScreen('research');
            }}
            onOpenCompare={() => setScreen('compare')}
            onOpenLatex={() => setScreen('latex')}
          />
        ) : null}
      </Activity>

      {dragHover && mode === 'research' ? (
        <div className="rx-drop-overlay" aria-hidden="true">
          <RxBorderBeam active borderRadius={24} strength={0.85}>
            <div className="rx-drop-overlay-box">
              <Icon name="import" size={28} className="text-accent" />
              <strong>松开以导入 PDF / EPUB</strong>
              <span>支持拖入多篇论文，自动加入书库处理队列</span>
            </div>
          </RxBorderBeam>
        </div>
      ) : null}

      {researchWorkbench.data.focusSession && !workbenchPopup && (screen !== 'research' || mode !== 'research') && (
        <FocusPendant controller={researchWorkbench} onOpenWorkbench={() => {
          researchWorkbench.setData(current => ({ ...current, activeTab: 'daily' }));
          returnToResearch();
          setScreen('research');
        }} />
      )}
      {slackActivated ? (
        <Activity mode={mode === 'slack' || (burnTransition !== null && !burnTransition.committed) ? 'visible' : 'hidden'}>
          <div
            ref={slackStageRef}
            className={`rx-slack-stage${
              burnTransition && !burnTransition.committed
                ? burnTransition.direction === 'to-slack'
                  ? ' rx-slack-stage--burn-entering'
                  : ' rx-slack-stage--burn-leaving'
                : ''
            }`}
          >
            <Suspense fallback={<p className="p-6" role="status">加载中…</p>}>
              <SlackWorkspace
                active={mode === 'slack' && (!burnTransition || burnTransition.committed)}
                onExit={() => switchMode('research')}
                theme={theme.choice}
                onThemeChange={theme.setTheme}
                skin={theme.skin}
                onSkinChange={theme.setSkin}
                launchRequest={launcherRequest?.workspace === 'slack' ? launcherRequest : null}
              />
            </Suspense>
          </div>
        </Activity>
      ) : null}

      {!anyPopup ? <ModePendant mode={mode} onMode={switchMode} onPreload={preloadSlackWorkspace} /> : null}
      {launcherError && (
        <div role="alert" className="fixed bottom-5 left-1/2 z-[var(--z-toast)] flex -translate-x-1/2 items-center gap-4 rounded-xl border border-bad/30 bg-surface-raised px-4 py-3 text-sm text-bad shadow-lg">
          {launcherError}
          <button type="button" onClick={() => setLauncherError('')} aria-label="关闭提示">×</button>
        </div>
      )}
      {burnTransition ? (
        <WorkspaceBurnOverlay
          key={burnTransition.id}
          direction={burnTransition.direction}
          clipTargetRef={slackStageRef}
          origin={burnTransition.origin}
          ready={burnTransition.ready}
          onCommit={() => {
            const committedId = burnTransition.id;
            const nextMode: WorkspaceMode = burnTransition.direction === 'to-slack' ? 'slack' : 'research';
            changingMode.current = false;
            setMode(nextMode);
            setBurnTransition((current) =>
              current && current.id === committedId ? { ...current, committed: true } : current,
            );
          }}
          onComplete={() => {
            const doneId = burnTransition.id;
            setBurnTransition((current) => (current && current.id === doneId ? null : current));
          }}
        />
      ) : null}
      <Suspense fallback={null}>
        <TranslatePackGate />
      </Suspense>
      {!anyPopup ? (
        <StartupSelfCheckGate
          onReady={reload}
          onPlayOpening={() => setOpeningIntroOpen(true)}
        />
      ) : null}
      {!anyPopup ? (
        <DsBotOpeningIntro
          open={openingIntroOpen}
          onEnterLibrary={() => {
            setMode('research');
            setScreen('library');
          }}
          onDone={() => setOpeningIntroOpen(false)}
        />
      ) : null}
      {!anyPopup ? <GlobalUpdateAnnouncement /> : null}
      {!anyPopup && showSetupGate ? (
        <Suspense fallback={null}>
          <ReadXSetupGate
            theme={theme.resolved === 'dark' ? 'dark' : 'light'}
            onComplete={() => {
              try {
                localStorage.setItem(STORAGE_KEYS.setupWizardDone, '1');
              } catch {
                /* ignore */
              }
              setShowSetupGate(false);
            }}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
