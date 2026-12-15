import { mountDeepAgentComposer } from './mount-core';
import type { ComposerInstanceHandle, DeepAgentComposerProps } from './mount-core';

/**
 * Preact entry (requires Preact + React + React DOM as peer deps). All UI comes
 * from the shared React core; DOM is touched only when mount is called.
 */
export function mountPreactComposer(
  target: Element | string,
  options: DeepAgentComposerProps,
): ComposerInstanceHandle {
  return mountDeepAgentComposer(target, options);
}

export function createPreactComposer(
  target: Element | string,
  options: DeepAgentComposerProps,
): ComposerInstanceHandle {
  return mountDeepAgentComposer(target, options);
}

export const mount = mountPreactComposer;
export default { mount: mountPreactComposer, create: createPreactComposer };
