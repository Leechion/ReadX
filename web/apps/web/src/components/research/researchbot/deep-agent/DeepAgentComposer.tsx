/*!
 * DeepAgentComposer — React UI entry (shared by all framework adapters).
 * Implements the composer surface, model / permission menus, context
 * indicator and the standalone EffortSlider on top of the engine in
 * DeepAgentComposerEngine.js and the lifecycle in motion-runtime.ts.
 */
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import * as Slider from '@radix-ui/react-slider';
import { CircularProgressbar, buildStyles } from 'react-circular-progressbar';
import 'react-circular-progressbar/dist/styles.css';
import {
  ArrowUp,
  AtSign,
  Brain,
  Check,
  ChevronDown,
  Eye,
  Feather,
  FileText,
  FileUp,
  ImagePlus,
  Lightbulb,
  LoaderCircle,
  Paperclip,
  Search,
  ShieldCheck,
  Square,
  Unlock,
  X,
} from 'lucide-react';
import { LabThinkingOrb } from '../leibox/LabLeiBoxKit';
import {
  createEffortMotion,
  createMorphController,
  EFFORT_VALUES,
} from './DeepAgentComposerEngine';
import type { EffortMotion, EffortValue, MorphController } from './DeepAgentComposerEngine';
import { createMotionRuntime } from './motion-runtime';
import type { MotionRuntime } from './motion-runtime';
import { UploadTray } from '../leibox/upload-tile/UploadTray';
import type { RemoveReason, UploadFile, UploadFn } from '../leibox/upload-tile/UploadTray';
import './DeepAgentComposer.css';
import { ModelBrandIcon } from '../../../ModelBrandIcon';
import type { ModelBrand } from '../../../../modelCatalog';
import {
  detectSlashTrigger,
  filterSlashCommands,
  type SlashCommandItem,
  type SlashTab,
  type SlashTriggerState,
} from '../useSlashCommands';
import { SlashCommandMenu } from '../SlashCommandMenu';

export type { EffortValue };
export type PermissionValue = 'ask' | 'auto' | 'full';

export interface ComposerAttachment {
  id: string;
  name: string;
  kind: 'image' | 'file' | 'paper';
  refId?: string;
  mime?: string;
  size?: number;
  url?: string;
  dataUrl?: string;
  excerpt?: string;
  paperTitle?: string;
  file?: File;
  uploadStatus?: 'uploading' | 'ready' | 'error';
}

export interface ComposerDocument {
  id: string;
  title: string;
}

export interface ComposerExtraAction {
  id: string;
  label: string;
  icon?: React.ReactNode;
  onSelect: () => void;
  disabled?: boolean;
}

export interface MentionTarget {
  id: string;
  name: string;
  description?: string;
}

export interface ComposerModel {
  id: string;
  label?: string;
  icon?: 'feather' | 'lightbulb' | 'brain';
  brand?: ModelBrand;
  contextLabel?: string;
  free?: boolean;
  /** 该模型自身支持的推理档位；为空时回退旧版简单/中度/深度三档。 */
  efforts?: string[];
}

export interface ComposerSubmitPayload {
  text: string;
  model: string;
  thinking: EffortValue;
  attachments: ComposerAttachment[];
  skills: string[];
  mentions: Array<{ id: string; name: string }>;
  permission: PermissionValue;
}

export interface DeepAgentComposerProps {
  models?: ComposerModel[];
  selectedModel?: string;
  onModelChange?: (model: string) => void;
  onModelSelect?: (model: string) => void;
  thinking?: EffortValue;
  defaultThinking?: EffortValue;
  onThinkingChange?: (value: EffortValue) => void;
  permission?: PermissionValue;
  defaultPermission?: PermissionValue;
  permissionScopeKey?: string;
  showPermission?: boolean;
  onPermissionChange?: (permission: PermissionValue) => void;
  onSubmit: (payload: ComposerSubmitPayload) => void | Promise<void>;
  busy?: boolean;
  stopping?: boolean;
  onStop?: () => void;
  disabled?: boolean;
  placeholder?: string;
  height?: number;
  reducedMotion?: boolean;
  enterToSend?: boolean;
  mentions?: MentionTarget[];
  slashCommands?: SlashCommandItem[];
  documents?: ComposerDocument[];
  onImportLocalPaper?: (
    file: File,
    onProgress: (pct: number) => void,
    signal: AbortSignal,
  ) => Promise<{ key: string; title: string; existing?: boolean }>;
  extraActions?: ComposerExtraAction[];
  skills?: string[];
  contextUsed?: number;
  contextLimit?: number;
  className?: string;
  autoFocus?: boolean;
  externalDraft?: { text: string; seq: number } | null;
}

export const DEFAULT_MODELS: ComposerModel[] = [
  { id: 'deepseek-chat', label: 'DeepSeek Chat', icon: 'feather', brand: 'deepseek' },
  { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner', icon: 'lightbulb', brand: 'deepseek' },
];

const PERMISSIONS: Array<{ value: PermissionValue; label: string; desc: string; Icon: typeof ShieldCheck }> = [
  { value: 'ask', label: '请求批准', desc: '改写/删除文件与执行命令前均需审批', Icon: ShieldCheck },
  { value: 'auto', label: '自动审查', desc: '工作区内改写放行，删文件与执行命令需审批', Icon: Eye },
  { value: 'full', label: '完全访问', desc: '全部工具自动放行', Icon: Unlock },
];

const EFFORT_ICONS = [Feather, Lightbulb, Brain] as const;
const EFFORT_VALUE_LABELS: Record<string, string> = {
  simple: '简单',
  medium: '中度',
  deep: '深度',
  none: '关闭',
  minimal: '最低',
  low: '低',
  high: '高',
  xhigh: '超高',
  max: '最高',
  ultra: 'Ultra',
};

export function composerEffortLabel(value: string): string {
  return EFFORT_VALUE_LABELS[value.toLowerCase()] ?? value;
}

function effortIconIndex(value: string): number {
  const lower = value.toLowerCase();
  if (['simple', 'none', 'minimal', 'low'].includes(lower)) return 0;
  if (lower === 'medium') return 1;
  return 2;
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

function EffortIcon({ value, size = 14 }: { value: EffortValue; size?: number }) {
  const Icon = EFFORT_ICONS[effortIconIndex(value)] ?? Lightbulb;
  return <Icon size={size} strokeWidth={1.8} aria-hidden="true" />;
}

function ModelIcon({ icon, size = 14 }: { icon?: ComposerModel['icon']; size?: number }) {
  const Icon = icon === 'brain' ? Brain : icon === 'lightbulb' ? Lightbulb : Feather;
  return <Icon size={size} strokeWidth={1.8} aria-hidden="true" />;
}

/* ------------------------------------------------------------------ */
/* EffortSlider                                                        */
/* ------------------------------------------------------------------ */

export interface EffortSliderProps {
  value?: EffortValue;
  onValueChange?: (value: EffortValue) => void;
  disabled?: boolean;
  height?: number;
  reducedMotion?: boolean;
  className?: string;
  ariaLabel?: string;
  /** 当前模型自身支持的档位；为空时使用旧版三档。 */
  levels?: string[];
}

export function EffortSlider({
  value,
  onValueChange,
  disabled = false,
  height,
  reducedMotion,
  className = '',
  ariaLabel = '推理强度',
  levels: levelsProp,
}: EffortSliderProps) {
  const levelList = levelsProp && levelsProp.length > 0 ? levelsProp : EFFORT_VALUES;
  const levelsKey = levelList.join('|');
  const initialValue: EffortValue = value && levelList.includes(value)
    ? value
    : (levelList.includes('medium') ? 'medium' : (levelList[0] ?? 'medium'));
  const max = Math.max(0, levelList.length - 1);
  const initialIdx = Math.max(0, levelList.indexOf(initialValue));
  const [committed, setCommitted] = useState<EffortValue>(initialValue);
  const committedRef = useRef<EffortValue>(initialValue);
  const [preview, setPreview] = useState<number>(initialIdx);
  const previewRef = useRef<number>(initialIdx);
  const [dragging, setDragging] = useState(false);
  const draggingRef = useRef(false);
  const gestureRef = useRef<{
    id: number;
    startX: number;
    lastX: number;
    time: number;
    moved: boolean;
  } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const motionRef = useRef<EffortMotion | null>(null);
  const [systemReduced, setSystemReduced] = useState(
    () =>
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  const reduced = reducedMotion ?? systemReduced;
  const callbacksRef = useRef({ onValueChange });
  callbacksRef.current.onValueChange = onValueChange;

  const active = Math.max(0, levelList.indexOf(committed));
  const selected = Math.min(max, Math.max(0, Math.round(preview)));
  const ratio = max ? preview / max : 0;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setSystemReduced(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  const updatePreview = useCallback(
    (next: number) => {
      const clamped = Math.max(0, Math.min(max, next));
      previewRef.current = clamped;
      setPreview(clamped);
    },
    [max],
  );

  const commit = useCallback(
    (next: number) => {
      const index = Math.max(0, Math.min(max, Math.round(next)));
      updatePreview(index);
      const nextValue = levelList[index] ?? EFFORT_VALUES[index];
      if (!nextValue) return;
      if (committedRef.current !== nextValue) {
        committedRef.current = nextValue;
        setCommitted(nextValue);
        callbacksRef.current.onValueChange?.(nextValue);
        const root = rootRef.current;
        if (root) {
          root.dispatchEvent(
            new CustomEvent('thinking-change', {
              detail: { value: nextValue },
              bubbles: true,
            }),
          );
        }
      }
    },
    [max, updatePreview],
  );

  const cancel = useCallback(() => {
    draggingRef.current = false;
    gestureRef.current = null;
    setDragging(false);
    const activeIdx = Math.max(0, levelList.indexOf(committedRef.current));
    updatePreview(activeIdx);
    motionRef.current?.release();
  }, [updatePreview]);

  // Controlled value updates / rollback.
  useEffect(() => {
    if (!value || !levelList.includes(value)) return;
    if (committedRef.current !== value) {
      committedRef.current = value;
      setCommitted(value);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, levelsKey]);

  // 切换模型后档位列表变化：若当前值不再受支持，回到该模型的中档/首档。
  useEffect(() => {
    if (levelList.includes(committedRef.current)) return;
    const fallback = levelList.includes('medium') ? 'medium' : (levelList[0] ?? 'medium');
    committedRef.current = fallback;
    setCommitted(fallback);
    callbacksRef.current.onValueChange?.(fallback);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [levelsKey]);

  // Sync preview from the committed value unless the user is dragging.
  useEffect(() => {
    if (!draggingRef.current) {
      previewRef.current = active;
      setPreview(active);
    }
  }, [active]);

  // Original mount lifecycle: motion controller owns GSAP ticker, canvas field
  // ResizeObserver and CSS custom properties on the slider root.
  useLayoutEffect(() => {
    const root = rootRef.current;
    const canvas = canvasRef.current;
    if (!root || !canvas) return;
    const currentRatio = max ? previewRef.current / max : 0;
    const controller = createEffortMotion(root, canvas, currentRatio, reduced);
    motionRef.current = controller;
    return () => {
      controller.dispose();
      motionRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLayoutEffect(() => {
    motionRef.current?.moveTo(ratio, dragging);
  }, [ratio, dragging]);

  useLayoutEffect(() => {
    motionRef.current?.setReducedMotion(reduced);
  }, [reduced]);

  return (
    <div
      ref={rootRef}
      className={`da-effort reasoning-effort ${className}`}
      data-dragging={dragging || undefined}
      data-maximum={selected === max || undefined}
      data-disabled={disabled || undefined}
      data-value={committed}
      data-preview={levelList[selected]}
      style={height != null ? { minHeight: height } : undefined}
    >
      <p className="da-effort-title">{ariaLabel}</p>
      <Slider.Root
        className="reasoning-effort-input"
        min={0}
        max={Math.max(1, max)}
        step={1e-3}
        value={[preview]}
        disabled={disabled || max === 0}
        onValueChange={([next]) => {
          if (typeof next === 'number') updatePreview(next);
        }}
        onValueCommit={([next]) => {
          if (typeof next === 'number') commit(next);
        }}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) event.preventDefault();
        }}
        onPointerDownCapture={(event) => {
          if (disabled || max === 0 || !event.isPrimary || event.button !== 0) return;
          gestureRef.current = {
            id: event.pointerId,
            startX: event.clientX,
            lastX: event.clientX,
            time: event.timeStamp,
            moved: false,
          };
          motionRef.current?.press();
        }}
        onPointerMoveCapture={(event) => {
          const current = gestureRef.current;
          if (!current || event.pointerId !== current.id) return;
          if (!current.moved && Math.abs(event.clientX - current.startX) < 4) return;
          current.moved = true;
          draggingRef.current = true;
          setDragging(true);
          const velocity =
            (event.clientX - current.lastX) / Math.max(8, event.timeStamp - current.time);
          motionRef.current?.drag(velocity);
          current.lastX = event.clientX;
          current.time = event.timeStamp;
        }}
        onPointerUpCapture={(event) => {
          if (event.pointerId !== gestureRef.current?.id) return;
          gestureRef.current = null;
          draggingRef.current = false;
          setDragging(false);
          updatePreview(Math.round(previewRef.current));
          motionRef.current?.release();
        }}
        onPointerCancel={cancel}
        onLostPointerCapture={() => {
          if (gestureRef.current) cancel();
        }}
        onKeyDownCapture={(event) => {
          let next = selected;
          if (['ArrowRight', 'ArrowUp', 'PageUp'].includes(event.key)) next++;
          else if (['ArrowLeft', 'ArrowDown', 'PageDown'].includes(event.key)) next--;
          else if (event.key === 'Home') next = 0;
          else if (event.key === 'End') next = max;
          else return;
          event.preventDefault();
          event.stopPropagation();
          if (!disabled) commit(next);
        }}
      >
        <Slider.Track className="reasoning-effort-track">
          <Slider.Range className="reasoning-effort-range sr-only" />
          <div className="reasoning-effort-fill" aria-hidden="true">
            <canvas ref={canvasRef} />
          </div>
          <div className="reasoning-effort-dots" aria-hidden="true">
            {levelList.map((stop) => (
              <span key={stop} />
            ))}
          </div>
          <span className="reasoning-effort-thumb" aria-hidden="true" />
        </Slider.Track>
        <Slider.Thumb
          className="reasoning-effort-input-thumb"
          aria-label={ariaLabel}
          aria-valuenow={selected}
          aria-valuetext={composerEffortLabel(levelList[selected] ?? '')}
        />
      </Slider.Root>
      <div
        className="reasoning-effort-stops"
        style={{ gridTemplateColumns: `repeat(${levelList.length}, minmax(0, 1fr))` }}
      >
        {levelList.map((stopValue, index) => (
          <button
            key={stopValue}
            type="button"
            disabled={disabled}
            aria-pressed={index === selected}
            className="reasoning-effort-stop"
            onClick={() => commit(index)}
          >
            {composerEffortLabel(stopValue)}
          </button>
        ))}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* MorphingMenuShell                                                   */
/* ------------------------------------------------------------------ */

export function MorphingMenuShell({
  open,
  runtime,
  reducedMotion,
  onClosed,
  children,
}: {
  open: boolean;
  runtime: MotionRuntime;
  reducedMotion: boolean;
  onClosed: () => void;
  children: React.ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<MorphController | null>(null);
  const onClosedRef = useRef(onClosed);
  onClosedRef.current = onClosed;

  useEffect(() => {
    const controller = createMorphController({
      panelEl: panelRef.current,
      runtime,
      reducedMotion,
      onClosed: () => onClosedRef.current(),
    });
    controllerRef.current = controller;
    return () => {
      controller.dispose();
      controllerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtime]);

  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    controller.setReducedMotion(reducedMotion);
    if (open) controller.open();
    else controller.close();
  }, [open, reducedMotion]);

  return (
    <div className="da-morph-shell">
      <div ref={panelRef} className="da-morph-panel">
        {children}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* InputSurface                                                        */
/* ------------------------------------------------------------------ */

export function InputSurface({
  value,
  onChange,
  onKeyDown,
  onCompositionStart,
  onCompositionEnd,
  placeholder,
  disabled,
  textareaRef,
  autoFocus,
  onPaste,
}: {
  value: string;
  onChange: (next: string) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onCompositionStart: () => void;
  onCompositionEnd: (e: React.CompositionEvent<HTMLTextAreaElement>) => void;
  placeholder: string;
  disabled?: boolean;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  autoFocus?: boolean;
  onPaste?: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
}) {
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const next = Math.min(Math.max(el.scrollHeight, 60), 180);
    el.style.height = `${next}px`;
  }, [value, textareaRef]);

  return (
    <div className="da-input-surface">
      <textarea
        ref={textareaRef}
        className="da-textarea"
        rows={1}
        value={value}
        disabled={disabled}
        autoFocus={autoFocus}
        placeholder={placeholder}
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={onCompositionEnd}
        onPaste={onPaste}
      />
      <div className="da-mirror" aria-hidden="true">
        {value}
        {'\n'}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* AnchoredPortal                                                      */
/* ------------------------------------------------------------------ */

function AnchoredPortal({
  anchorRef,
  name,
  zIndex = 1000,
  children,
}: {
  anchorRef: React.RefObject<HTMLElement | null>;
  name: string;
  zIndex?: number;
  children: React.ReactNode;
}) {
  const [rect, setRect] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const [darkTheme, setDarkTheme] = useState(false);
  const [measureTick, setMeasureTick] = useState(0);

  useLayoutEffect(() => {
    const el = anchorRef.current;
    if (!el) {
      // Child layout effects run before the parent host element's ref is
      // attached, so the anchor can be missing on the first pass. Retry before
      // paint instead of leaving the layer unmeasured.
      if (measureTick < 3) setMeasureTick(measureTick + 1);
      return;
    }
    const update = () => {
      setDarkTheme(Boolean(el.closest('.dsb-root')?.hasAttribute('data-ds-dark-theme')));
      const r = el.getBoundingClientRect();
      setRect((prev) =>
        prev &&
        Math.abs(prev.left - r.left) < 0.5 &&
        Math.abs(prev.top - r.top) < 0.5 &&
        Math.abs(prev.width - r.width) < 0.5 &&
        Math.abs(prev.height - r.height) < 0.5
          ? prev
          : { left: r.left, top: r.top, width: r.width, height: r.height },
      );
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(update);
      ro.observe(el);
    }
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
      ro?.disconnect();
    };
  }, [anchorRef, measureTick]);

  if (!rect || typeof document === 'undefined') return null;
  return createPortal(
    <div
      className="da-portal-layer"
      data-portal-anchor={name}
      data-ds-dark-theme={darkTheme ? '' : undefined}
      style={{
        position: 'fixed',
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        zIndex,
      }}
    >
      {children}
    </div>,
    document.body,
  );
}

function isInsideAnchor(
  anchor: HTMLElement | null,
  portalName: string,
  target: EventTarget | null,
): boolean {
  if (anchor && target instanceof Node && anchor.contains(target)) return true;
  return target instanceof Element && Boolean(target.closest(`[data-portal-anchor="${portalName}"]`));
}

/* ------------------------------------------------------------------ */
/* ModelMenu                                                           */
/* ------------------------------------------------------------------ */

function ModelMenu({
  open,
  onRequestClose,
  models,
  selectedModel,
  onSelectModel,
  thinking,
  onThinkingChange,
  reducedMotion,
  anchorRef,
  levels,
}: {
  open: boolean;
  onRequestClose: () => void;
  models: ComposerModel[];
  selectedModel: string;
  onSelectModel: (id: string) => void;
  thinking: EffortValue;
  onThinkingChange: (value: EffortValue) => void;
  reducedMotion: boolean;
  anchorRef: React.RefObject<HTMLDivElement | null>;
  levels?: string[];
}) {
  const panelContentRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const [scrollHints, setScrollHints] = useState<{ top: boolean; bottom: boolean }>({
    top: false,
    bottom: false,
  });

  const filteredModels = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return models;
    return models.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        (m.label ?? '').toLowerCase().includes(q) ||
        (m.contextLabel ?? '').toLowerCase().includes(q),
    );
  }, [models, query]);

  const selectedIndex = useMemo(
    () => filteredModels.findIndex((m) => m.id === selectedModel),
    [filteredModels, selectedModel],
  );

  const syncScrollHints = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const top = el.scrollTop > 2;
    const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 2;
    setScrollHints((prev) =>
      prev.top === top && prev.bottom === bottom ? prev : { top, bottom },
    );
  }, []);

  useEffect(() => {
    if (!open) {
      setQuery('');
      return;
    }
    const listEl = listRef.current;
    if (listEl) {
      const idx = models.findIndex((m) => m.id === selectedModel);
      if (idx >= 0) {
        const viewH = listEl.clientHeight || 172;
        const targetTop = Math.max(0, idx * 34 - viewH / 2 + 16);
        listEl.scrollTop = targetTop;
      } else {
        listEl.scrollTop = 0;
      }
      syncScrollHints();
    }
    const focusTimer = window.setTimeout(() => {
      syncScrollHints();
      const active = panelContentRef.current?.querySelector<HTMLElement>(
        '[role="menuitemradio"][aria-checked="true"]',
      );
      // preventScroll keeps the clipped morphing panel from scrolling itself
      // mid-animation, which showed up as a visible twitch on open.
      active?.focus({ preventScroll: true });
    }, 60);
    return () => window.clearTimeout(focusTimer);
  }, [open, models, selectedModel, syncScrollHints]);

  useEffect(() => {
    if (!open) return;
    syncScrollHints();
  }, [open, filteredModels.length, syncScrollHints]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (panelContentRef.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest('[data-portal-anchor="model"]')) return;
      onRequestClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onRequestClose();
        const trigger = anchorRef.current?.querySelector<HTMLElement>('button');
        trigger?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onRequestClose, anchorRef]);

  const handleTab = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab') return;
    const root = panelContentRef.current;
    if (!root) return;
    const focusables = Array.from(
      root.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [role="slider"], [tabindex]:not([tabindex="-1"])',
      ),
    );
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (!first || !last) return;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const handleListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const rows = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [],
    );
    if (rows.length === 0) return;
    e.preventDefault();
    const cur = rows.findIndex((el) => el === document.activeElement);
    let next = cur;
    if (e.key === 'ArrowDown') next = cur < rows.length - 1 ? cur + 1 : 0;
    else if (e.key === 'ArrowUp') next = cur > 0 ? cur - 1 : rows.length - 1;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = rows.length - 1;
    const targetRow = rows[next];
    targetRow?.focus();
    targetRow?.scrollIntoView({ block: 'nearest' });
  };

  return (
    <div ref={panelContentRef} onKeyDown={handleTab} aria-hidden={!open}>
      <div className="da-model-menu-inner">
        <div className="da-model-head">
          <div className="da-model-title-row">
            <LabThinkingOrb state="breathing" size={20} paused={!open} />
            <p className="da-model-title">模型</p>
          </div>
          <span className="da-model-count">
            {query.trim() ? `${filteredModels.length}/${models.length}` : `${models.length} 个`}
          </span>
        </div>

        {models.length > 5 && (
          <div className="da-model-search-wrap">
            <Search size={13} strokeWidth={1.9} className="da-model-search-ico" aria-hidden="true" />
            <input
              type="text"
              className="da-model-search"
              placeholder="筛选模型…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="筛选模型"
            />
            {query && (
              <button
                type="button"
                className="da-model-search-clear"
                onClick={() => setQuery('')}
                aria-label="清空筛选"
              >
                <X size={12} strokeWidth={2} />
              </button>
            )}
          </div>
        )}

        <div
          className={`da-model-scroll-wrap ${scrollHints.top ? 'has-top' : ''} ${scrollHints.bottom ? 'has-bottom' : ''}`}
        >
          <div
            ref={listRef}
            className="da-model-list"
            role="menu"
            aria-label="模型"
            onScroll={syncScrollHints}
            onKeyDown={handleListKeyDown}
          >
            <span
              className="da-model-row-bg"
              aria-hidden="true"
              style={{
                opacity: selectedIndex >= 0 ? 1 : 0,
                transform: `translateY(${Math.max(0, selectedIndex) * 34}px)`,
              }}
            />
            {filteredModels.length === 0 ? (
              <div className="da-model-empty">无匹配模型</div>
            ) : (
              filteredModels.map((model) => {
                const checked = model.id === selectedModel;
                return (
                  <button
                    key={model.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={checked}
                    className="da-model-row"
                    onClick={() => onSelectModel(model.id)}
                  >
                    {model.brand && model.brand !== 'generic' ? (
                      <ModelBrandIcon modelId={model.id} displayName={model.label} brand={model.brand} size={16} />
                    ) : (
                      <ModelIcon icon={model.icon} size={14} />
                    )}
                    <span className="da-model-row-label">{model.label ?? model.id}</span>
                    {model.contextLabel ? <span className="da-model-row-context">{model.contextLabel}</span> : null}
                    <span className="da-model-row-check" aria-hidden="true">
                      <Check size={14} strokeWidth={2.2} />
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
        <div className="da-model-sep" />
        <EffortSlider
          value={thinking}
          onValueChange={onThinkingChange}
          reducedMotion={reducedMotion}
          levels={levels}
        />
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* DeepAgentComposer                                                   */
/* ------------------------------------------------------------------ */

function formatCompact(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(Math.round(n));
}

const LOCAL_PUBLICATION_RE = /\.(pdf|epub)$/i;
const LOCAL_TEXT_FILE_RE = /\.(txt|md|markdown|json|yaml|yml|toml|csv|tsv|tex|bib|py|ts|tsx|js|jsx|rs|c|cc|cpp|h|hpp|sh|log|ini|cfg|xml|html|css|sql)$/i;

function isLocalPublicationFile(file: File): boolean {
  return (
    LOCAL_PUBLICATION_RE.test(file.name) ||
    file.type === 'application/pdf' ||
    file.type === 'application/epub+zip'
  );
}

function readFileAsTextSnippet(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('读取文本失败'));
    reader.readAsText(file);
  });
}

function readFileAsDataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

let attachmentSeq = 0;

export function DeepAgentComposer({
  models = DEFAULT_MODELS,
  selectedModel,
  onModelChange,
  onModelSelect,
  thinking,
  defaultThinking = 'medium',
  onThinkingChange,
  permission,
  defaultPermission = 'full',
  permissionScopeKey = '',
  showPermission = true,
  onPermissionChange,
  onSubmit,
  busy = false,
  stopping = false,
  onStop,
  disabled = false,
  placeholder = '尽管问...',
  height,
  reducedMotion,
  enterToSend = true,
  mentions = [],
  slashCommands = [],
  documents = [],
  onImportLocalPaper,
  extraActions = [],
  skills = [],
  contextUsed = 0,
  contextLimit = 128000,
  className = '',
  autoFocus = false,
  externalDraft = null,
}: DeepAgentComposerProps) {
  const [text, setText] = useState('');
  const lastDraftSeqRef = useRef(0);
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [internalModel, setInternalModel] = useState<string>(
    selectedModel ?? models[0]?.id ?? 'deepseek-chat',
  );
  const [internalThinking, setInternalThinking] = useState<EffortValue>(defaultThinking);
  const [internalPermission, setInternalPermission] = useState<PermissionValue>(defaultPermission);
  const [submitting, setSubmitting] = useState(false);
  const [status, setStatus] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [permissionOpen, setPermissionOpen] = useState(false);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [docsOpen, setDocsOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [mentionState, setMentionState] = useState<{ start: number; query: string } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [slashState, setSlashState] = useState<SlashTriggerState | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashTab, setSlashTab] = useState<SlashTab>('all');
  const [systemReduced, setSystemReduced] = useState(false);
  const reduced = reducedMotion ?? systemReduced;

  const composerRootRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!externalDraft || !externalDraft.text || externalDraft.seq === lastDraftSeqRef.current) return;
    lastDraftSeqRef.current = externalDraft.seq;
    setText(externalDraft.text);
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (ta) {
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      }
    });
  }, [externalDraft]);
  const paperInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const onImportLocalPaperRef = useRef(onImportLocalPaper);
  onImportLocalPaperRef.current = onImportLocalPaper;
  const modelAnchorRef = useRef<HTMLDivElement>(null);
  const permissionAnchorRef = useRef<HTMLDivElement>(null);
  const attachAnchorRef = useRef<HTMLDivElement>(null);
  const contextAnchorRef = useRef<HTMLDivElement>(null);
  const statusTimerRef = useRef<number | null>(null);
  const objectUrlsRef = useRef<string[]>([]);
  const composingRef = useRef(false);
  const textRef = useRef(text);
  textRef.current = text;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;

  const runtimeRef = useRef<MotionRuntime | null>(null);
  const getRuntime = useCallback((): MotionRuntime => {
    if (!runtimeRef.current || runtimeRef.current.disposed) {
      runtimeRef.current = createMotionRuntime({ reducedMotion });
    }
    return runtimeRef.current;
  }, [reducedMotion]);

  useEffect(() => {
    const runtime = getRuntime();
    runtime.setReducedMotion(reducedMotion);
    setSystemReduced(runtime.isReducedMotion());
    return runtime.onReducedMotionChange((next) => setSystemReduced(next));
  }, [reducedMotion, getRuntime]);

  useEffect(() => {
    return () => {
      runtimeRef.current?.dispose();
      runtimeRef.current = null;
      if (statusTimerRef.current !== null) window.clearTimeout(statusTimerRef.current);
      for (const url of objectUrlsRef.current) URL.revokeObjectURL(url);
      objectUrlsRef.current = [];
    };
  }, []);

  const runtime = getRuntime();
  const currentModel = selectedModel ?? internalModel;
  const currentModelOption = models.find((m) => m.id === currentModel);
  const currentModelEfforts = currentModelOption?.efforts?.length ? currentModelOption.efforts : undefined;
  const currentEffortLevels = currentModelEfforts ?? EFFORT_VALUES;
  const currentEffortKey = currentEffortLevels.join('|');
  const rawThinking: EffortValue = thinking ?? internalThinking;
  const currentThinking: EffortValue = rawThinking && currentEffortLevels.includes(rawThinking)
    ? rawThinking
    : (currentEffortLevels.includes('medium') ? 'medium' : (currentEffortLevels[0] ?? 'medium'));
  const currentPermission: PermissionValue = permission ?? internalPermission;

  useEffect(() => {
    if (permission === undefined) setInternalPermission(defaultPermission);
  }, [defaultPermission, permissionScopeKey, permission]);

  useEffect(() => {
    if (!showPermission) setPermissionOpen(false);
  }, [showPermission]);

  // Keep the selected model valid when the available model list changes.
  useEffect(() => {
    if (models.length === 0) return;
    if (models.some((m) => m.id === currentModel)) return;
    const first = models[0];
    if (!first) return;
    if (selectedModel === undefined) setInternalModel(first.id);
    onModelChange?.(first.id);
  }, [models, currentModel, selectedModel, onModelChange]);

  // 模型切换后若原推理档位不在新模型支持列表中，回落到该模型支持的中档/首档。
  useEffect(() => {
    if (!currentModelEfforts?.length) return;
    if (rawThinking && currentModelEfforts.includes(rawThinking)) return;
    const fallback = currentModelEfforts.includes('medium')
      ? 'medium'
      : (currentModelEfforts[0] ?? 'medium');
    if (thinking === undefined) setInternalThinking(fallback);
    onThinkingChange?.(fallback);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentModel, currentEffortKey]);

  const showStatus = useCallback((type: 'success' | 'error', message: string) => {
    setStatus({ type, message });
    if (statusTimerRef.current !== null) window.clearTimeout(statusTimerRef.current);
    statusTimerRef.current = window.setTimeout(
      () => {
        statusTimerRef.current = null;
        setStatus(null);
      },
      type === 'error' ? 4000 : 1600,
    );
  }, []);

  // Close popovers on outside click.
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (
        permissionOpen &&
        !isInsideAnchor(permissionAnchorRef.current, 'permission', target)
      ) {
        setPermissionOpen(false);
      }
      if (contextOpen && !isInsideAnchor(contextAnchorRef.current, 'context', target)) {
        setContextOpen(false);
      }
      if (attachMenuOpen && !isInsideAnchor(attachAnchorRef.current, 'attach', target)) {
        setAttachMenuOpen(false);
        setDocsOpen(false);
      }
      if (slashState && !isInsideAnchor(composerRootRef.current, 'slash', target)) {
        setSlashState(null);
      }
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [permissionOpen, contextOpen, attachMenuOpen, slashState]);

  // Escape closes permission/context/attach menus.
  useEffect(() => {
    if (!permissionOpen && !contextOpen && !attachMenuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setPermissionOpen(false);
      setContextOpen(false);
      setAttachMenuOpen(false);
      setDocsOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [permissionOpen, contextOpen, attachMenuOpen]);

  const mentionCandidates = useMemo(() => {
    if (!mentionState) return [];
    const q = mentionState.query.toLowerCase();
    return mentions.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        (m.description ?? '').toLowerCase().includes(q),
    );
  }, [mentionState, mentions]);

  useEffect(() => {
    setMentionIndex(0);
  }, [mentionState?.query]);

  const slashCandidates = useMemo(
    () => (slashState ? filterSlashCommands(slashCommands, slashState.query, slashTab) : []),
    [slashState, slashCommands, slashTab],
  );

  const slashOpen = Boolean(
    slashState &&
      slashCommands.length > 0 &&
      (slashCandidates.length > 0 || (slashState.query === '' && slashTab !== 'all')),
  );

  useEffect(() => {
    setSlashIndex(0);
  }, [slashState?.query, slashTab]);

  useEffect(() => {
    if (!slashState) setSlashTab('all');
  }, [slashState]);

  const updateTriggerStates = useCallback(
    (nextText: string, caret: number) => {
      const before = nextText.slice(0, caret);
      const match = /(?:^|\s)@([^\s@]*)$/.exec(before);
      if (match) {
        const query = match[1] ?? '';
        const atIndex = before.lastIndexOf('@');
        setMentionState({ start: atIndex, query });
        setSlashState(null);
        return;
      }
      setMentionState(null);
      if (slashCommands.length > 0) {
        setSlashState(detectSlashTrigger(nextText, caret));
      } else {
        setSlashState(null);
      }
    },
    [slashCommands.length],
  );

  const insertMention = useCallback(
    (target: MentionTarget) => {
      if (!mentionState) return;
      const el = textareaRef.current;
      const current = textRef.current;
      const caret = el?.selectionStart ?? current.length;
      const before = current.slice(0, mentionState.start);
      const after = current.slice(caret);
      const inserted = `@${target.name} `;
      const next = `${before}${inserted}${after}`;
      setText(next);
      setMentionState(null);
      const nextCaret = before.length + inserted.length;
      requestAnimationFrame(() => {
        const node = textareaRef.current;
        if (!node) return;
        node.focus();
        node.setSelectionRange(nextCaret, nextCaret);
      });
    },
    [mentionState],
  );

  const insertSlashCommand = useCallback(
    (item: SlashCommandItem) => {
      if (!slashState) return;
      const el = textareaRef.current;
      const current = textRef.current;
      const caret = el?.selectionStart ?? current.length;
      const before = current.slice(0, slashState.start);
      const after = current.slice(caret);
      const inserted = `${item.command} `;
      const next = `${before}${inserted}${after}`;
      setText(next);
      setSlashState(null);
      const nextCaret = before.length + inserted.length;
      requestAnimationFrame(() => {
        const node = textareaRef.current;
        if (!node) return;
        node.focus();
        node.setSelectionRange(nextCaret, nextCaret);
      });
    },
    [slashState],
  );

  const handleTextareaChange = (next: string) => {
    setText(next);
    const caret = textareaRef.current?.selectionStart ?? next.length;
    updateTriggerStates(next, caret);
  };

  const handleFilePick = (files: FileList | File[] | null) => {
    if (!files || files.length === 0) return;
    if (disabled) return;
    const incoming = Array.from(files);
    const existingImages = attachments.filter((a) => a.kind === 'image').length;
    const incomingImages = incoming.filter((f) => f.type.startsWith('image/')).length;
    if (existingImages + incomingImages > 4) {
      showStatus('error', '每条消息最多上传 4 张图片');
      return;
    }
    const next: ComposerAttachment[] = [];
    for (const file of incoming) {
      attachmentSeq += 1;
      const isImage = file.type.startsWith('image/');
      let url: string | undefined;
      if (isImage && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        url = URL.createObjectURL(file);
        objectUrlsRef.current.push(url);
      }
      next.push({
        id: `att-${attachmentSeq}`,
        name: file.name,
        kind: isImage ? 'image' : 'file',
        mime: file.type || undefined,
        size: file.size,
        url,
        file,
        uploadStatus: 'uploading',
      });
    }
    setAttachments((prev) => [...prev, ...next]);
  };

  const revokeAttachmentUrl = (target?: ComposerAttachment) => {
    if (!target?.url) return;
    URL.revokeObjectURL(target.url);
    objectUrlsRef.current = objectUrlsRef.current.filter((u) => u !== target.url);
  };

  const handleTrayRemove = useCallback(
    (file: UploadFile, reason: RemoveReason) => {
      const target = attachmentsRef.current.find((a) => a.id === file.id);
      revokeAttachmentUrl(target);
      setAttachments((prev) => prev.filter((a) => a.id !== file.id));
      if (reason === 'rejected') {
        showStatus('error', `附件处理失败：${file.name}`);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [showStatus],
  );

  const uploadAttachment = useCallback<UploadFn>(async (file, onProgress, signal) => {
    const att = attachmentsRef.current.find((a) => a.id === file.id);
    if (!att) throw new Error('附件不存在');
    const abortError = () => new DOMException('Aborted', 'AbortError');
    const wait = (ms: number) =>
      new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(abortError());
          return;
        }
        const onAbort = () => {
          window.clearTimeout(timer);
          reject(abortError());
        };
        const timer = window.setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    const advance = async () => {
      const steps = [0.14, 0.34, 0.56, 0.78, 0.94];
      for (const step of steps) {
        if (signal.aborted) throw abortError();
        onProgress(step);
        await wait(90);
      }
    };
    if (att.file && isLocalPublicationFile(att.file) && onImportLocalPaperRef.current) {
      onProgress(0.08);
      const imported = await onImportLocalPaperRef.current(
        att.file,
        (pct) => onProgress(clamp(pct, 0.08, 0.96)),
        signal,
      );
      if (signal.aborted) throw abortError();
      setAttachments((prev) =>
        prev.map((a) =>
          a.id === att.id
            ? {
                ...a,
                kind: 'paper',
                refId: imported.key,
                paperTitle: imported.title || a.name.replace(LOCAL_PUBLICATION_RE, ''),
              }
            : a,
        ),
      );
      showStatus(
        'success',
        imported.existing
          ? `已关联文献库：《${imported.title}》`
          : `已导入 ReadX 文献库：《${imported.title}》`,
      );
      onProgress(1);
      return;
    }
    let dataUrl = att.dataUrl;
    let excerpt = att.excerpt;
    if (att.kind === 'image' && att.file && !dataUrl) {
      try {
        dataUrl = await readFileAsDataURL(att.file);
      } catch {
        throw new Error(`读取图片失败：${att.name}`);
      }
      if (signal.aborted) throw abortError();
    } else if (
      att.kind === 'file' &&
      att.file &&
      !excerpt &&
      att.file.size > 0 &&
      att.file.size <= 256 * 1024 &&
      (att.file.type.startsWith('text/') || LOCAL_TEXT_FILE_RE.test(att.file.name))
    ) {
      try {
        const txt = (await readFileAsTextSnippet(att.file)).trim();
        if (txt) {
          excerpt = txt.length > 3500 ? `${txt.slice(0, 3500)}\n…(已截断)` : txt;
        }
      } catch {
        /* ignore text preview failure */
      }
      if (signal.aborted) throw abortError();
    }
    await advance();
    if (signal.aborted) throw abortError();
    setAttachments((prev) =>
      prev.map((a) => (a.id === att.id ? { ...a, dataUrl, excerpt } : a)),
    );
    onProgress(1);
  }, []);

  const handleTrayDone = useCallback((file: UploadFile) => {
    setAttachments((prev) =>
      prev.map((a) =>
        a.id === file.id ? { ...a, uploadStatus: 'ready' as const } : a,
      ),
    );
  }, []);

  const addPaperAttachment = (doc: ComposerDocument) => {
    setAttachments((prev) => {
      if (prev.some((a) => a.kind === 'paper' && a.refId === doc.id)) return prev;
      attachmentSeq += 1;
      return [
        ...prev,
        {
          id: `att-${attachmentSeq}`,
          name: doc.title,
          kind: 'paper',
          refId: doc.id,
          uploadStatus: 'uploading',
        },
      ];
    });
  };

  const resolveMentions = (value: string): Array<{ id: string; name: string }> => {
    const out: Array<{ id: string; name: string }> = [];
    for (const target of mentions) {
      const re = new RegExp(`@${target.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|$)`, 'i');
      if (re.test(value)) out.push({ id: target.id, name: target.name });
    }
    return out;
  };

  const handleSubmit = async () => {
    if (disabled || submitting) return;
    if (attachments.some((a) => a.uploadStatus === 'uploading')) return;
    const readyAttachments = attachments.filter(
      (a) => a.uploadStatus !== 'uploading' && a.uploadStatus !== 'error',
    );
    const trimmed = text.trim();
    if (!trimmed && readyAttachments.length === 0) return;
    setSubmitting(true);
    try {
      const prepared = await Promise.all(
        readyAttachments.map(async (att) => {
          if (att.kind === 'image' && att.file && !att.dataUrl) {
            let dataUrl: string;
            try {
              dataUrl = await readFileAsDataURL(att.file);
            } catch {
              throw new Error(`读取图片失败：${att.name}`);
            }
            return { ...att, dataUrl };
          }
          if (att.kind === 'paper' && att.paperTitle) {
            return { ...att, name: att.paperTitle };
          }
          return { ...att };
        }),
      );
      const payload: ComposerSubmitPayload = {
        text: trimmed,
        model: currentModel,
        thinking: currentThinking,
        attachments: prepared,
        skills: [...skills],
        mentions: resolveMentions(trimmed),
        permission: currentPermission,
      };
      await onSubmit(payload);
      setText('');
      setMentionState(null);
      setSlashState(null);
      for (const a of attachments) {
        if (a.url) {
          URL.revokeObjectURL(a.url);
          objectUrlsRef.current = objectUrlsRef.current.filter((u) => u !== a.url);
        }
      }
      setAttachments([]);
      showStatus('success', '已发送');
    } catch (error) {
      showStatus('error', error instanceof Error && error.message ? error.message : '发送失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (composingRef.current || e.nativeEvent.isComposing) return;
    if (mentionState && mentionCandidates.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionIndex((i) => (i + 1) % mentionCandidates.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionIndex((i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const target = mentionCandidates[mentionIndex] ?? mentionCandidates[0];
        if (target) insertMention(target);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMentionState(null);
        return;
      }
    }
    if (slashOpen) {
      if (slashCandidates.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setSlashIndex((i) => (i + 1) % slashCandidates.length);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          setSlashIndex((i) => (i - 1 + slashCandidates.length) % slashCandidates.length);
          return;
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault();
          const target = slashCandidates[slashIndex] ?? slashCandidates[0];
          if (target) insertSlashCommand(target);
          return;
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setSlashState(null);
        return;
      }
    }
    if (e.key === 'Enter' && enterToSend && !e.shiftKey) {
      e.preventDefault();
      void handleSubmit();
    }
  };

  const selectModel = (id: string) => {
    if (selectedModel === undefined) setInternalModel(id);
    if (id !== currentModel) {
      onModelChange?.(id);
      onModelSelect?.(id);
    }
  };

  const selectThinking = (next: EffortValue) => {
    if (thinking === undefined) setInternalThinking(next);
    onThinkingChange?.(next);
  };

  const selectPermission = (next: PermissionValue) => {
    if (permission === undefined) setInternalPermission(next);
    onPermissionChange?.(next);
    setPermissionOpen(false);
  };

  const closeModelMenu = useCallback(() => setModelMenuOpen(false), []);
  const activePermission = PERMISSIONS.find((p) => p.value === currentPermission) ?? PERMISSIONS[0]!;
  const PermissionIcon = activePermission.Icon;

  const hasUploading = attachments.some((a) => a.uploadStatus === 'uploading');
  const readyCount = attachments.filter(
    (a) => a.uploadStatus !== 'uploading' && a.uploadStatus !== 'error',
  ).length;
  const isEmpty = !text.trim() && readyCount === 0;
  const trayFiles = useMemo<(UploadFile & { id: string })[]>(
    () =>
      attachments.map((att) => ({
        id: att.id,
        name:
          att.kind === 'paper' && !LOCAL_PUBLICATION_RE.test(att.name)
            ? `${att.name}.pdf`
            : att.name,
        size: att.size ?? 0,
        uri: att.kind === 'image' ? att.url : undefined,
      })),
    [attachments],
  );
  const contextPct = contextLimit > 0 ? clamp((contextUsed / contextLimit) * 100, 0, 100) : 0;

  return (
    <div
      ref={composerRootRef}
      className={`da-root ${reduced ? 'is-reduced' : ''} ${className}`}
      style={height != null ? { minHeight: height } : undefined}
    >
      {status ? (
        <AnchoredPortal anchorRef={composerRootRef} name="status" zIndex={1002}>
          <div
            className={`da-status ${status.type === 'error' ? 'is-error' : ''}`}
            role={status.type === 'error' ? 'alert' : 'status'}
            aria-live={status.type === 'error' ? 'assertive' : 'polite'}
          >
            {status.message}
          </div>
        </AnchoredPortal>
      ) : null}

      <form
        className={`da-composer-card ${disabled ? 'is-disabled' : ''}`}
        onSubmit={(e) => {
          e.preventDefault();
          void handleSubmit();
        }}
        onDragOver={(e) => {
          e.preventDefault();
        }}
        onDrop={(e) => {
          if (e.dataTransfer?.files?.length) {
            e.preventDefault();
            handleFilePick(e.dataTransfer.files);
          }
        }}
      >
        <UploadTray
          className={`da-att-tray ${attachments.length === 0 ? 'is-empty' : ''}`}
          files={trayFiles}
          upload={uploadAttachment}
          maxSize={150 * 1024 * 1024}
          size={72}
          haptics={false}
          locale="zh"
          reducedMotion={reduced}
          onDone={handleTrayDone}
          onRemove={handleTrayRemove}
        />

        <InputSurface
          value={text}
          onChange={handleTextareaChange}
          onKeyDown={handleKeyDown}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            const el = e.currentTarget;
            updateTriggerStates(el.value, el.selectionStart ?? el.value.length);
          }}
          placeholder={placeholder}
          disabled={disabled}
          textareaRef={textareaRef}
          autoFocus={autoFocus}
          onPaste={(e) => {
            const clipboard = e.clipboardData;
            if (!clipboard) return;
            const files = clipboard.files;
            if (files && files.length > 0) {
              e.preventDefault();
              handleFilePick(files);
              return;
            }
            const fromItems: File[] = [];
            for (const item of Array.from(clipboard.items ?? [])) {
              if (item.kind === 'file') {
                const file = item.getAsFile();
                if (file) fromItems.push(file);
              }
            }
            if (fromItems.length > 0) {
              e.preventDefault();
              handleFilePick(fromItems);
            }
          }}
        />

        <div className="da-composer-footer">
          <div className="da-footer-side">
            <input
              ref={paperInputRef}
              type="file"
              accept=".pdf,.epub,application/pdf,application/epub+zip"
              multiple
              hidden
              onChange={(e) => {
                handleFilePick(e.target.files);
                e.target.value = '';
              }}
            />
            <input
              ref={imageInputRef}
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={(e) => {
                handleFilePick(e.target.files);
                e.target.value = '';
              }}
            />
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                handleFilePick(e.target.files);
                e.target.value = '';
              }}
            />
            <div ref={attachAnchorRef} className="da-anchor">
              <button
                type="button"
                className={`da-icon-btn ${attachMenuOpen ? 'is-active' : ''}`}
                aria-label="添加附件与快捷操作"
                title="添加附件与快捷操作"
                aria-haspopup="menu"
                aria-expanded={attachMenuOpen}
                disabled={disabled}
                onClick={() => {
                  setAttachMenuOpen((v) => !v);
                  setDocsOpen(false);
                  setPermissionOpen(false);
                  setContextOpen(false);
                  setModelMenuOpen(false);
                }}
              >
                <Paperclip size={18} strokeWidth={1.9} />
              </button>
              {attachMenuOpen ? (
                <AnchoredPortal anchorRef={attachAnchorRef} name="attach" zIndex={1001}>
                <div className="da-popover da-attach-menu is-left" role="menu" aria-label="附件与快捷操作">
                  <button
                    type="button"
                    role="menuitem"
                    className="da-menu-item"
                    onClick={() => {
                      setAttachMenuOpen(false);
                      paperInputRef.current?.click();
                    }}
                  >
                    <FileText size={15} strokeWidth={1.8} aria-hidden="true" />
                    <span>导入本地论文 (PDF / EPUB)</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="da-menu-item"
                    onClick={() => {
                      setAttachMenuOpen(false);
                      imageInputRef.current?.click();
                    }}
                  >
                    <ImagePlus size={15} strokeWidth={1.8} aria-hidden="true" />
                    <span>上传图片</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="da-menu-item"
                    onClick={() => {
                      setAttachMenuOpen(false);
                      fileInputRef.current?.click();
                    }}
                  >
                    <FileUp size={15} strokeWidth={1.8} aria-hidden="true" />
                    <span>上传文件</span>
                  </button>
                  {mentions.length > 0 ? (
                    <button
                      type="button"
                      role="menuitem"
                      className="da-menu-item"
                      onClick={() => {
                        setAttachMenuOpen(false);
                        setText((prev) => (prev.endsWith('@') ? prev : `${prev}${prev && !/\s$/.test(prev) ? ' ' : ''}@`));
                        requestAnimationFrame(() => textareaRef.current?.focus());
                      }}
                    >
                      <AtSign size={15} strokeWidth={1.8} aria-hidden="true" />
                      <span>@ 呼叫成员</span>
                    </button>
                  ) : null}
                  {documents.length > 0 ? (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        className="da-menu-item"
                        aria-expanded={docsOpen}
                        onClick={() => setDocsOpen((v) => !v)}
                      >
                        <FileText size={15} strokeWidth={1.8} aria-hidden="true" />
                        <span>引用 ReadX 文献库 ({documents.length})</span>
                        <span className={`da-menu-check${docsOpen ? ' is-open' : ''}`} aria-hidden="true">
                          <ChevronDown size={13} strokeWidth={2} />
                        </span>
                      </button>
                      {docsOpen ? (
                        <div className="da-attach-docs">
                          {documents.map((doc) => (
                            <button
                              key={doc.id}
                              type="button"
                              role="menuitem"
                              className="da-attach-doc"
                              title={doc.title}
                              onClick={() => {
                                addPaperAttachment(doc);
                                setAttachMenuOpen(false);
                                setDocsOpen(false);
                              }}
                            >
                              {doc.title}
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </>
                  ) : null}
                  {extraActions.length > 0 ? (
                    <>
                      <div className="da-menu-sep" />
                      {extraActions.map((action) => (
                        <button
                          key={action.id}
                          type="button"
                          role="menuitem"
                          className="da-menu-item"
                          disabled={action.disabled}
                          onClick={() => {
                            setAttachMenuOpen(false);
                            setDocsOpen(false);
                            action.onSelect();
                          }}
                        >
                          {action.icon ? (
                            <span className="da-menu-icon" aria-hidden="true">
                              {action.icon}
                            </span>
                          ) : null}
                          <span>{action.label}</span>
                        </button>
                      ))}
                    </>
                  ) : null}
                </div>
                </AnchoredPortal>
              ) : null}
            </div>

            {showPermission ? (
              <div ref={permissionAnchorRef} className="da-anchor">
                <button
                  type="button"
                  className={`da-pill ${permissionOpen ? 'is-active' : ''}`}
                  aria-haspopup="menu"
                  aria-expanded={permissionOpen}
                  disabled={disabled}
                  onClick={() => {
                    setPermissionOpen((v) => !v);
                    setContextOpen(false);
                    setModelMenuOpen(false);
                  }}
                >
                  <PermissionIcon size={14} strokeWidth={1.9} aria-hidden="true" />
                  <span className="da-pill-label">{activePermission.label}</span>
                  <ChevronDown size={13} strokeWidth={2} className="da-chevron" aria-hidden="true" />
                </button>
                {permissionOpen ? (
                  <AnchoredPortal anchorRef={permissionAnchorRef} name="permission" zIndex={1001}>
                    <div className="da-popover da-permission-menu is-left" role="menu" aria-label="权限">
                      {PERMISSIONS.map((perm) => {
                        const Icon = perm.Icon;
                        const active = perm.value === currentPermission;
                        return (
                          <button
                            key={perm.value}
                            type="button"
                            role="menuitemradio"
                            aria-checked={active}
                            title={perm.desc}
                            className="da-menu-item"
                            onClick={() => selectPermission(perm.value)}
                          >
                            <Icon size={15} strokeWidth={1.8} aria-hidden="true" />
                            <span>{perm.label}</span>
                            {active ? (
                              <span className="da-menu-check" aria-hidden="true">
                                <Check size={14} strokeWidth={2} />
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  </AnchoredPortal>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="da-footer-side">
            <div ref={contextAnchorRef} className="da-anchor">
              <button
                type="button"
                className={`da-pill da-context-ring ${contextOpen ? 'is-active' : ''}`}
                aria-label={`上下文容量 ${Math.round(contextPct)}%`}
                title="上下文容量"
                aria-expanded={contextOpen}
                onClick={() => {
                  setContextOpen((v) => !v);
                  setPermissionOpen(false);
                  setModelMenuOpen(false);
                }}
              >
                <CircularProgressbar
                  value={contextPct}
                  strokeWidth={11}
                  styles={buildStyles({
                    pathColor: '#6c63e6',
                    trailColor: '#e6e8ec',
                    strokeLinecap: 'round',
                  })}
                />
              </button>
              {contextOpen ? (
                <AnchoredPortal anchorRef={contextAnchorRef} name="context" zIndex={1001}>
                  <div className="da-popover da-context-popover" role="dialog" aria-label="上下文容量">
                    <p className="da-context-title">上下文容量</p>
                    <p className="da-context-value">
                      {formatCompact(contextUsed)} / {formatCompact(contextLimit)}
                    </p>
                    <div className="da-context-bar">
                      <div className="da-context-bar-fill" style={{ width: `${contextPct}%` }} />
                    </div>
                    <div className="da-context-meta">
                      <span>已使用 {Math.round(contextPct)}%</span>
                      <span>剩余 {formatCompact(Math.max(0, contextLimit - contextUsed))}</span>
                    </div>
                  </div>
                </AnchoredPortal>
              ) : null}
            </div>

            <div ref={modelAnchorRef} className="da-anchor">
              <button
                type="button"
                className={`da-pill ${modelMenuOpen ? 'is-active' : ''}`}
                aria-haspopup="menu"
                aria-expanded={modelMenuOpen}
                disabled={disabled}
                onClick={() => {
                  setPermissionOpen(false);
                  setContextOpen(false);
                  setAttachMenuOpen(false);
                  setDocsOpen(false);
                  setModelMenuOpen((v) => !v);
                }}
              >
                {currentModelOption?.brand && currentModelOption.brand !== 'generic' ? (
                  <ModelBrandIcon modelId={currentModelOption.id} displayName={currentModelOption.label} brand={currentModelOption.brand} size={16} />
                ) : (
                  <ModelIcon icon={currentModelOption?.icon} size={14} />
                )}
                <span className="da-pill-label">
                  {currentModelOption?.label ?? currentModel}
                </span>
                <span className="da-pill-divider" aria-hidden="true" />
                <span className="da-pill-effort" title={`推理强度：${composerEffortLabel(currentThinking)}`}>
                  <EffortIcon value={currentThinking} size={14} />
                </span>
                <ChevronDown size={13} strokeWidth={2} className="da-chevron" aria-hidden="true" />
              </button>

              <AnchoredPortal anchorRef={modelAnchorRef} name="model" zIndex={1001}>
                <MorphingMenuShell
                  open={modelMenuOpen}
                  runtime={runtime}
                  reducedMotion={reduced}
                  onClosed={() => undefined}
                >
                  <ModelMenu
                    open={modelMenuOpen}
                    onRequestClose={closeModelMenu}
                    models={models}
                    selectedModel={currentModel}
                    onSelectModel={selectModel}
                    thinking={currentThinking}
                    onThinkingChange={selectThinking}
                    reducedMotion={reduced}
                    anchorRef={modelAnchorRef}
                    levels={currentModelEfforts}
                  />
                </MorphingMenuShell>
              </AnchoredPortal>
            </div>

            {busy && (
              <button
                type="button"
                className="da-send-btn is-stop"
                aria-label={stopping ? '正在中断' : '立即中断当前任务'}
                title={stopping ? '正在中断…' : '立即中断当前任务'}
                disabled={stopping || !onStop}
                onClick={() => onStop?.()}
              >
                {stopping ? (
                  <LoaderCircle size={15} strokeWidth={2} className="da-spin" />
                ) : (
                  <Square size={13} strokeWidth={2} fill="currentColor" />
                )}
              </button>
            )}

            {(!busy || !isEmpty) && (
              <button
                type="submit"
                className="da-send-btn"
                aria-label={busy ? '发送并插话转向' : '发送'}
                title={busy ? '发送消息（自动中断旧轮次并按新指令推进）' : '发送'}
                disabled={disabled || isEmpty || submitting || hasUploading}
              >
                {submitting ? (
                  <LoaderCircle size={15} strokeWidth={2} className="da-spin" />
                ) : (
                  <ArrowUp size={17} strokeWidth={2.1} />
                )}
              </button>
            )}
          </div>
        </div>
      </form>

      {mentionState && mentionCandidates.length > 0 ? (
        <AnchoredPortal anchorRef={composerRootRef} name="mention" zIndex={1001}>
          <div className="da-popover da-mention-pop" role="listbox" aria-label="提及成员">
            {mentionCandidates.map((target, idx) => (
              <button
                key={target.id}
                type="button"
                role="option"
                aria-selected={idx === mentionIndex}
                className={`da-mention-row ${idx === mentionIndex ? 'is-active' : ''}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  insertMention(target);
                }}
              >
                <AtSign size={14} strokeWidth={1.9} aria-hidden="true" />
                <span>{target.name}</span>
                {target.description ? (
                  <span className="da-mention-hint">{target.description}</span>
                ) : null}
              </button>
            ))}
          </div>
        </AnchoredPortal>
      ) : null}

      {slashOpen ? (
        <AnchoredPortal anchorRef={composerRootRef} name="slash" zIndex={1001}>
          <SlashCommandMenu
            items={slashCandidates}
            activeIndex={slashIndex}
            tab={slashTab}
            onTabChange={setSlashTab}
            onSelect={insertSlashCommand}
            onHoverIndex={setSlashIndex}
          />
        </AnchoredPortal>
      ) : null}

    </div>
  );
}

export default DeepAgentComposer;
