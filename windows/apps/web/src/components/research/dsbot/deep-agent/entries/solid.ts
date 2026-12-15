import { mountDeepAgentComposer } from './mount-core';
import type { ComposerInstanceHandle, DeepAgentComposerProps } from './mount-core';

/**
 * Solid entry (requires Solid + React + React DOM as peer deps). Create the
 * instance in onMount, push option updates through update() and call destroy()
 * in onCleanup.
 */
export function mountSolidComposer(
  target: Element | string,
  options: DeepAgentComposerProps,
): ComposerInstanceHandle {
  return mountDeepAgentComposer(target, options);
}

export function createSolidComposer(
  target: Element | string,
  options: DeepAgentComposerProps,
): ComposerInstanceHandle {
  return mountDeepAgentComposer(target, options);
}

export const mount = mountSolidComposer;
export default { mount: mountSolidComposer, create: createSolidComposer };
