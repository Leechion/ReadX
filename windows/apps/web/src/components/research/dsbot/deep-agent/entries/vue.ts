import { mountDeepAgentComposer } from './mount-core';
import type { ComposerInstanceHandle, DeepAgentComposerProps } from './mount-core';

/**
 * Vue entry (requires Vue + React + React DOM as peer deps). Shares the exact
 * React UI core; call mount in onMounted and destroy in onBeforeUnmount, and
 * forward reactive options through update().
 */
export function mountVueComposer(
  target: Element | string,
  options: DeepAgentComposerProps,
): ComposerInstanceHandle {
  return mountDeepAgentComposer(target, options);
}

export function createVueComposer(options: {
  container: Element | string;
  props: DeepAgentComposerProps;
}): ComposerInstanceHandle {
  return mountDeepAgentComposer(options.container, options.props);
}

export const mount = mountVueComposer;
export default { mount: mountVueComposer, create: createVueComposer };
