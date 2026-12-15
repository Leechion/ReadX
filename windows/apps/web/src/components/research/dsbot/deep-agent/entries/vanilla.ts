import { mountDeepAgentComposer } from './mount-core';
import type { ComposerInstanceHandle, DeepAgentComposerProps } from './mount-core';

export type VanillaComposerOptions = DeepAgentComposerProps;

/**
 * Vanilla lifecycle entry: DOM is accessed only inside create() at mount time.
 * Returns { update, destroy } and supports multiple instances per page.
 */
export function createDeepAgentComposer(
  target: Element | string,
  options: VanillaComposerOptions,
): ComposerInstanceHandle {
  return mountDeepAgentComposer(target, options);
}

export const mount = createDeepAgentComposer;

export default { create: createDeepAgentComposer };
