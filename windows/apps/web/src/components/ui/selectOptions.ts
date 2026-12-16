import { Children, Fragment, isValidElement, type ReactElement, type ReactNode } from 'react';

export interface ParsedSelectOption {
  kind: 'option';
  index: number;
  value: string;
  label: string;
  disabled: boolean;
  title?: string;
  group?: string;
  modelId?: string;
  modelName?: string;
  modelContext?: string;
  modelProvider?: string;
  modelBadge?: string;
  keywords?: string;
}

export interface ParsedSelectGroup {
  kind: 'group';
  label: string;
  disabled: boolean;
  options: ParsedSelectOption[];
}

export type ParsedSelectEntry = ParsedSelectOption | ParsedSelectGroup;

function extractText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractText(node.props.children);
  }
  return '';
}

function collectInto(
  nodes: ReactNode,
  entries: ParsedSelectEntry[],
  flatOptions: ParsedSelectOption[],
  groupContext?: { label: string; disabled: boolean; bucket: ParsedSelectOption[] },
): void {
  Children.forEach(nodes, (child) => {
    if (child == null || typeof child === 'boolean') return;
    if (Array.isArray(child)) {
      collectInto(child, entries, flatOptions, groupContext);
      return;
    }
    if (!isValidElement(child)) return;

    const el = child as ReactElement<Record<string, unknown>>;
    if (el.type === Fragment) {
      collectInto(el.props.children as ReactNode, entries, flatOptions, groupContext);
      return;
    }

    if (el.type === 'optgroup') {
      const groupLabel = typeof el.props.label === 'string' ? el.props.label : '';
      const groupDisabled = Boolean(el.props.disabled);
      const bucket: ParsedSelectOption[] = [];
      collectInto(el.props.children as ReactNode, entries, flatOptions, {
        label: groupLabel,
        disabled: groupDisabled,
        bucket,
      });
      entries.push({
        kind: 'group',
        label: groupLabel,
        disabled: groupDisabled,
        options: bucket,
      });
      return;
    }

    if (el.type === 'option') {
      const label = extractText(el.props.children as ReactNode).trim() ||
        (typeof el.props.label === 'string' ? el.props.label : '');
      const rawValue = el.props.value;
      const value = rawValue !== undefined && rawValue !== null ? String(rawValue) : label;
      const readData = (key: string): string | undefined => {
        const raw = el.props[key];
        return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
      };
      const modelId = readData('data-rx-model-id');
      const modelName = readData('data-rx-model-name');
      const modelContext = readData('data-rx-model-context');
      const modelProvider = readData('data-rx-model-provider');
      const modelBadge = readData('data-rx-model-badge');
      const keywords = readData('data-rx-model-keywords');
      const option: ParsedSelectOption = {
        kind: 'option',
        index: flatOptions.length,
        value,
        label: label || value,
        disabled: Boolean(el.props.disabled) || Boolean(groupContext?.disabled),
        title: typeof el.props.title === 'string' ? el.props.title : undefined,
        group: groupContext?.label,
        ...(modelId || modelName ? { modelId, modelName } : {}),
        ...(modelContext ? { modelContext } : {}),
        ...(modelProvider ? { modelProvider } : {}),
        ...(modelBadge ? { modelBadge } : {}),
        ...(keywords ? { keywords } : {}),
      };
      flatOptions.push(option);
      if (groupContext) {
        groupContext.bucket.push(option);
      } else {
        entries.push(option);
      }
      return;
    }

    if (el.props.children !== undefined) {
      collectInto(el.props.children as ReactNode, entries, flatOptions, groupContext);
    }
  });
}

export function parseSelectChildren(children: ReactNode): {
  entries: ParsedSelectEntry[];
  options: ParsedSelectOption[];
} {
  const entries: ParsedSelectEntry[] = [];
  const options: ParsedSelectOption[] = [];
  collectInto(children, entries, options);
  return { entries, options };
}

export function nextEnabledOptionIndex(
  options: readonly ParsedSelectOption[],
  currentIndex: number,
  direction: 1 | -1 | 'first' | 'last',
): number {
  if (!options.length) return -1;
  if (direction === 'first') {
    return options.findIndex((opt) => !opt.disabled);
  }
  if (direction === 'last') {
    for (let i = options.length - 1; i >= 0; i -= 1) {
      if (!options[i]?.disabled) return i;
    }
    return -1;
  }
  const len = options.length;
  const start = currentIndex < 0 ? (direction === 1 ? -1 : 0) : currentIndex;
  for (let step = 1; step <= len; step += 1) {
    const idx = (start + direction * step + len * 2) % len;
    if (!options[idx]?.disabled) return idx;
  }
  return currentIndex;
}

export function findTypeaheadOptionIndex(
  options: readonly ParsedSelectOption[],
  query: string,
  startAfterIndex = -1,
): number {
  const needle = query.trim().toLowerCase();
  if (!needle || !options.length) return -1;
  const len = options.length;
  const offset = startAfterIndex >= 0 ? startAfterIndex + 1 : 0;
  const searchText = (opt: ParsedSelectOption) => `${opt.label} ${opt.modelName ?? ''} ${opt.keywords ?? ''} ${opt.modelId ?? ''}`.toLowerCase();
  for (let step = 0; step < len; step += 1) {
    const idx = (offset + step) % len;
    const opt = options[idx];
    if (opt && !opt.disabled && searchText(opt).startsWith(needle)) {
      return idx;
    }
  }
  for (let step = 0; step < len; step += 1) {
    const idx = (offset + step) % len;
    const opt = options[idx];
    if (opt && !opt.disabled && searchText(opt).includes(needle)) {
      return idx;
    }
  }
  return -1;
}

export interface DropdownGeometry {
  top: number;
  left: number;
  minWidth: number;
  maxHeight: number;
  side: 'bottom' | 'top';
  align: 'start' | 'end';
}

export function computeSelectPopupGeometry(
  triggerRect: { top: number; bottom: number; left: number; right: number; width: number },
  viewport: { width: number; height: number },
  preferredMaxHeight = 280,
  gap = 6,
  margin = 10,
): DropdownGeometry {
  const spaceBelow = Math.max(0, viewport.height - triggerRect.bottom - gap - margin);
  const spaceAbove = Math.max(0, triggerRect.top - gap - margin);
  const openAbove = spaceBelow < 168 && spaceAbove > spaceBelow;
  const availableY = openAbove ? spaceAbove : spaceBelow;
  const maxHeight = Math.max(120, Math.min(preferredMaxHeight, availableY));
  const minWidth = Math.max(Math.round(triggerRect.width), 132);
  const rightOverflow = triggerRect.left + Math.max(minWidth, 220) > viewport.width - margin;
  const align: 'start' | 'end' = rightOverflow && triggerRect.right - minWidth >= margin ? 'end' : 'start';
  const rawLeft = align === 'end' ? triggerRect.right - minWidth : triggerRect.left;
  const left = Math.max(margin, Math.min(rawLeft, viewport.width - minWidth - margin));
  const top = openAbove
    ? Math.max(margin, triggerRect.top - gap)
    : Math.min(viewport.height - margin - 40, triggerRect.bottom + gap);

  return {
    top: Math.round(top),
    left: Math.round(left),
    minWidth,
    maxHeight: Math.round(maxHeight),
    side: openAbove ? 'top' : 'bottom',
    align,
  };
}
