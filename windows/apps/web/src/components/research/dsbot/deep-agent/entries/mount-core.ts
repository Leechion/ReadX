import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import {
  DeepAgentComposer,
  type DeepAgentComposerProps,
} from '../DeepAgentComposer';

export interface ComposerInstanceHandle {
  /** Replace options while keeping component state. */
  update(next: Partial<DeepAgentComposerProps>): void;
  /** Unmount React tree and clean up every animation / listener. */
  destroy(): void;
  readonly element: Element;
}

function resolveContainer(target: Element | string): Element {
  if (typeof target === 'string') {
    if (typeof document === 'undefined') throw new Error('DeepAgentComposer requires a DOM document');
    const el = document.querySelector(target);
    if (!el) throw new Error(`DeepAgentComposer container not found: ${target}`);
    return el;
  }
  return target;
}

/**
 * Shared native-lifecycle mount used by the React / Vue / Svelte / Solid /
 * Preact / Vanilla entries: the same React UI core is mounted with React DOM,
 * state survives update() calls and destroy() removes every resource.
 */
export function mountDeepAgentComposer(
  target: Element | string,
  initialOptions: DeepAgentComposerProps,
): ComposerInstanceHandle {
  const element = resolveContainer(target);
  // A fresh host node per instance keeps multiple instances isolated.
  const host = (typeof document !== 'undefined' ? document.createElement('div') : element);
  host.setAttribute('data-deep-agent-composer', '');
  if (host !== element) element.appendChild(host);

  const root = createRoot(host);
  let props: DeepAgentComposerProps = { ...initialOptions };
  root.render(createElement(DeepAgentComposer, props));

  let destroyed = false;
  return {
    element,
    update(next) {
      if (destroyed) return;
      props = { ...props, ...next };
      root.render(createElement(DeepAgentComposer, props));
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      root.unmount();
      if (host !== element && host.parentNode) host.parentNode.removeChild(host);
    },
  };
}

export type { DeepAgentComposerProps };
