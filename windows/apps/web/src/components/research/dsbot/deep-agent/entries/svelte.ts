import { mountDeepAgentComposer } from './mount-core';
import type { ComposerInstanceHandle, DeepAgentComposerProps } from './mount-core';

/**
 * Svelte entry (requires Svelte + React + React DOM as peer deps). Mount inside
 * onMount, call update() from reactive statements and destroy in onDestroy.
 */
export function mountSvelteComposer(
  target: Element | string,
  options: DeepAgentComposerProps,
): ComposerInstanceHandle {
  return mountDeepAgentComposer(target, options);
}

export function createSvelteComposer(
  target: Element | string,
  options: DeepAgentComposerProps,
): ComposerInstanceHandle {
  return mountDeepAgentComposer(target, options);
}

export const mount = mountSvelteComposer;
export default { mount: mountSvelteComposer, create: createSvelteComposer };
