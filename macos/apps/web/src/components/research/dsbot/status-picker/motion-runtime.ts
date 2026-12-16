import { createStatusPickerEngine } from './StatusPickerEngine.js';
import type {
  StatusPickerEngineInstance,
  StatusPickerOptions,
  StatusPickerSnapshot,
} from './StatusPickerEngine';

export interface StatusPickerRuntime {
  update(options?: StatusPickerOptions): void;
  destroy(): void;
  getSnapshot(): StatusPickerSnapshot | null;
}

/**
 * Bind and manage a single StatusPicker instance lifecycle after host mount.
 */
export function createStatusPickerRuntime(
  host: HTMLElement | null | undefined,
  initialOptions?: StatusPickerOptions,
): StatusPickerRuntime {
  let instance: StatusPickerEngineInstance | null = host
    ? createStatusPickerEngine(host, initialOptions)
    : null;
  let disposed = false;

  return {
    update(options?: StatusPickerOptions) {
      if (disposed || !instance) return;
      instance.update(options);
    },
    destroy() {
      if (disposed) return;
      disposed = true;
      instance?.destroy();
      instance = null;
    },
    getSnapshot() {
      return instance ? instance.getSnapshot() : null;
    },
  };
}
