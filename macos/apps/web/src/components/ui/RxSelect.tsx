import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type SelectHTMLAttributes,
} from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon';
import { ModelBrandIcon } from '../ModelBrandIcon';
import { DROPDOWN_CLOSE_MS, useAnimatedDisclosure } from './DropdownMotion';
import {
  computeSelectPopupGeometry,
  findTypeaheadOptionIndex,
  nextEnabledOptionIndex,
  parseSelectChildren,
  type DropdownGeometry,
  type ParsedSelectEntry,
  type ParsedSelectOption,
} from './selectOptions';

type RxSelectProps = SelectHTMLAttributes<HTMLSelectElement>;

function createSyntheticSelectChange(
  nextValue: string,
  nextIndex: number,
  name?: string,
  id?: string,
  triggerEl?: HTMLButtonElement | null,
): ChangeEvent<HTMLSelectElement> {
  const target = {
    value: nextValue,
    name: name ?? '',
    id: id ?? '',
    selectedIndex: nextIndex,
    getBoundingClientRect: () => triggerEl?.getBoundingClientRect() ?? new DOMRect(),
  } as unknown as HTMLSelectElement;

  return {
    target,
    currentTarget: target,
    type: 'change',
    bubbles: true,
    cancelable: false,
    defaultPrevented: false,
    isTrusted: false,
    nativeEvent: new Event('change'),
    timeStamp: Date.now(),
    isDefaultPrevented: () => false,
    isPropagationStopped: () => false,
    persist: () => {},
    preventDefault: () => {},
    stopPropagation: () => {},
  } as ChangeEvent<HTMLSelectElement>;
}

export function RxSelect({
  children,
  value,
  defaultValue,
  onChange,
  disabled = false,
  className = '',
  style,
  id,
  name,
  title,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
  required,
}: RxSelectProps) {
  const generatedId = useId();
  const triggerId = id ?? `rx-sel-${generatedId}`;
  const listboxId = `${triggerId}-listbox`;

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const typeaheadRef = useRef({ query: '', timer: 0 });

  const { entries, options } = useMemo(() => parseSelectChildren(children), [children]);

  const isControlled = value !== undefined;
  const [uncontrolledValue, setUncontrolledValue] = useState<string>(() => {
    if (defaultValue !== undefined) return String(defaultValue);
    return options.find((opt) => !opt.disabled)?.value ?? options[0]?.value ?? '';
  });

  const currentValue = isControlled
    ? (Array.isArray(value) ? String(value[0] ?? '') : String(value ?? ''))
    : uncontrolledValue;

  const selectedIndex = useMemo(
    () => options.findIndex((opt) => opt.value === currentValue),
    [options, currentValue],
  );
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : options[0];

  const [open, setOpen] = useState(false);
  const { present, state } = useAnimatedDisclosure(open, DROPDOWN_CLOSE_MS);
  const [activeIndex, setActiveIndex] = useState<number>(() => Math.max(0, selectedIndex));
  const [geometry, setGeometry] = useState<DropdownGeometry | null>(null);
  const [pillRect, setPillRect] = useState<{ top: number; height: number } | null>(null);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);
  const [popupLeft, setPopupLeft] = useState<number | null>(null);

  const updateGeometry = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) return;
    setGeometry(
      computeSelectPopupGeometry(
        rect,
        { width: window.innerWidth, height: window.innerHeight },
      ),
    );
    const parentDialog = el.closest('dialog');
    setPortalTarget(parentDialog ?? document.body);
  }, []);

  useLayoutEffect(() => {
    if (!present) return;
    updateGeometry();
  }, [present, updateGeometry, options.length]);

  useEffect(() => {
    if (!open) return;
    const initial = selectedIndex >= 0 && !options[selectedIndex]?.disabled
      ? selectedIndex
      : nextEnabledOptionIndex(options, -1, 'first');
    setActiveIndex(initial);
  }, [open, selectedIndex, options]);

  useLayoutEffect(() => {
    if (!open || activeIndex < 0) {
      setPillRect(null);
      return;
    }
    const listEl = listRef.current;
    const optEl = optionRefs.current[activeIndex];
    if (!listEl || !optEl) {
      setPillRect(null);
      return;
    }
    const listRect = listEl.getBoundingClientRect();
    const optRect = optEl.getBoundingClientRect();
    setPillRect({
      top: optRect.top - listRect.top,
      height: optRect.height,
    });
  }, [open, activeIndex, present, options.length]);

  useEffect(() => {
    if (!open) return;
    const activeBtn = optionRefs.current[activeIndex];
    activeBtn?.scrollIntoView({ block: 'nearest' });
  }, [open, activeIndex]);

  // 面板实际宽度由内容决定，可能比触发器宽（最宽 360px）；渲染后按真实宽度校正 left，
  // 避免在右侧抽屉等窄容器里右边缘溢出视口。
  useLayoutEffect(() => {
    if (!present || !geometry) {
      setPopupLeft(null);
      return;
    }
    const el = popupRef.current;
    if (!el) {
      setPopupLeft(null);
      return;
    }
    const rect = el.getBoundingClientRect();
    const margin = 10;
    const maxLeft = Math.max(margin, window.innerWidth - margin - rect.width);
    const nextLeft = Math.min(Math.max(geometry.left, margin), maxLeft);
    setPopupLeft((prev) => (prev === nextLeft ? prev : nextLeft));
  }, [present, geometry, options.length, state]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || popupRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    const onViewportChange = () => updateGeometry();
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onViewportChange, { passive: true });
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [open, updateGeometry]);

  const commitOption = useCallback(
    (index: number) => {
      const opt = options[index];
      if (!opt || opt.disabled) return;
      if (!isControlled) setUncontrolledValue(opt.value);
      if (opt.value !== currentValue) {
        onChange?.(createSyntheticSelectChange(opt.value, index, name, id, triggerRef.current));
      }
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    },
    [options, isControlled, currentValue, onChange, name, id],
  );

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (disabled) return;

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        updateGeometry();
        setOpen(true);
        return;
      }
      setActiveIndex((prev) =>
        nextEnabledOptionIndex(options, prev, event.key === 'ArrowDown' ? 1 : -1),
      );
      return;
    }

    if (event.key === 'Home' || event.key === 'End') {
      if (!open) return;
      event.preventDefault();
      setActiveIndex(nextEnabledOptionIndex(options, activeIndex, event.key === 'Home' ? 'first' : 'last'));
      return;
    }

    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (!open) {
        updateGeometry();
        setOpen(true);
      } else if (activeIndex >= 0) {
        commitOption(activeIndex);
      }
      return;
    }

    if (event.key === 'Tab' && open) {
      setOpen(false);
      return;
    }

    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      window.clearTimeout(typeaheadRef.current.timer);
      const nextQuery = typeaheadRef.current.query + event.key;
      typeaheadRef.current.query = nextQuery;
      typeaheadRef.current.timer = window.setTimeout(() => {
        typeaheadRef.current.query = '';
      }, 450);

      const matched = findTypeaheadOptionIndex(options, nextQuery, open ? activeIndex : selectedIndex);
      if (matched >= 0) {
        if (open) {
          setActiveIndex(matched);
        } else {
          commitOption(matched);
        }
      }
    }
  };

  let runningRow = 0;

  const renderEntry = (entry: ParsedSelectEntry) => {
    if (entry.kind === 'group') {
      return (
        <div key={`g-${entry.label}`} className="rx-select-group" role="group" aria-label={entry.label}>
          {entry.label ? <div className="rx-select-group-label">{entry.label}</div> : null}
          {entry.options.map((opt) => renderOption(opt))}
        </div>
      );
    }
    return renderOption(entry);
  };

  const renderOption = (opt: ParsedSelectOption) => {
    const selected = opt.value === currentValue;
    const highlighted = opt.index === activeIndex;
    const rowIndex = runningRow++;
    return (
      <button
        key={`${opt.index}-${opt.value}`}
        ref={(el) => {
          optionRefs.current[opt.index] = el;
        }}
        type="button"
        role="option"
        aria-selected={selected}
        disabled={opt.disabled}
        title={opt.title}
        data-highlighted={highlighted ? 'true' : undefined}
        style={{ '--rx-i': Math.min(rowIndex, 10) } as CSSProperties}
        className={`rx-select-option${selected ? ' is-selected' : ''}${highlighted ? ' is-highlighted' : ''}`}
        onMouseEnter={() => {
          if (!opt.disabled) setActiveIndex(opt.index);
        }}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => commitOption(opt.index)}
      >
        <span className="rx-select-option-label">
          {opt.modelId || opt.modelName ? (
            <span className="rx-select-model">
              <ModelBrandIcon modelId={opt.modelId ?? opt.value} displayName={opt.modelName ?? opt.label} size={16} />
              <span className="rx-select-model-text">
                <span className="rx-select-model-name">{opt.modelName ?? opt.label}</span>
                {opt.modelProvider ? <span className="rx-select-model-provider">{opt.modelProvider}</span> : null}
              </span>
              {opt.modelBadge ? <span className="rx-select-model-badge">{opt.modelBadge}</span> : null}
              {opt.modelContext ? <span className="rx-select-model-context">{opt.modelContext}</span> : null}
            </span>
          ) : opt.label}
        </span>
        {selected ? <Icon name="check" size={13} className="rx-select-check" /> : null}
      </button>
    );
  };

  optionRefs.current.length = options.length;

  const popup =
    present && geometry && portalTarget
      ? createPortal(
          <div
            ref={popupRef}
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
            data-rx-dropdown=""
            data-dropdown-state={state}
            data-side={geometry.side}
            data-align={geometry.align}
            style={
              {
                position: 'fixed',
                top: geometry.side === 'bottom' ? `${geometry.top}px` : undefined,
                bottom: geometry.side === 'top' ? `${Math.max(10, window.innerHeight - geometry.top)}px` : undefined,
                left: `${popupLeft ?? geometry.left}px`,
                minWidth: `${Math.min(geometry.minWidth, Math.min(360, window.innerWidth - 20))}px`,
                maxWidth: 'min(360px, calc(100vw - 20px))',
                maxHeight: `${geometry.maxHeight}px`,
                zIndex: 9999,
              } as CSSProperties
            }
            className="rx-select-panel"
            onKeyDown={handleKeyDown}
          >
            <div ref={listRef} className="rx-select-list">
              {pillRect ? (
                <div
                  aria-hidden="true"
                  className="rx-select-pill"
                  style={{
                    transform: `translateY(${pillRect.top}px)`,
                    height: `${pillRect.height}px`,
                  }}
                />
              ) : null}
              {entries.length > 0 ? entries.map(renderEntry) : <div className="rx-select-empty">暂无选项</div>}
            </div>
          </div>,
          portalTarget,
        )
      : null;

  return (
    <>
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={present ? listboxId : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        aria-required={required || undefined}
        disabled={disabled}
        title={title ?? selectedOption?.title ?? selectedOption?.label}
        data-rx-select=""
        className={`rx-select-trigger${className ? ` ${className}` : ''}`}
        style={style}
        onClick={() => {
          if (disabled) return;
          if (!open) updateGeometry();
          setOpen((v) => !v);
        }}
        onKeyDown={handleKeyDown}
      >
        <span className={`rx-select-value${selectedOption && (selectedOption.modelId || selectedOption.modelName) ? ' has-model' : ''}`}>
          {selectedOption && (selectedOption.modelId || selectedOption.modelName) ? (
            <span className="rx-select-model rx-select-model-trigger">
              <ModelBrandIcon modelId={selectedOption.modelId ?? selectedOption.value} displayName={selectedOption.modelName ?? selectedOption.label} size={15} />
              <span className="rx-select-model-name">{selectedOption.modelName ?? selectedOption.label}</span>
              {selectedOption.modelBadge ? <span className="rx-select-model-badge">{selectedOption.modelBadge}</span> : null}
              {selectedOption.modelContext ? <span className="rx-select-model-context">{selectedOption.modelContext}</span> : null}
            </span>
          ) : (selectedOption?.label ?? '请选择')}
        </span>
        <Icon name="down" size={13} className="rx-select-chevron" />
      </button>
      {name ? <input type="hidden" name={name} value={currentValue} /> : null}
      {popup}
    </>
  );
}
