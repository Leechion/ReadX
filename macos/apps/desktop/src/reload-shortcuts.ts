import type { Event as ElectronEvent, Input, WebContents } from 'electron';

export type ReloadAction = 'reload' | 'forceReload';

/**
 * Determine whether a keyboard input event should trigger a page reload.
 * Non-macOS windows remove the native menu bar (`setMenu(null)`), which also
 * strips Electron's default Ctrl+R / Ctrl+Shift+R / F5 reload accelerators.
 */
export function resolveReloadAction(
  input: Pick<Input, 'type' | 'key' | 'control' | 'meta' | 'shift' | 'alt'>,
  platform: NodeJS.Platform = process.platform,
): ReloadAction | null {
  if (platform === 'darwin') return null;
  if (input.type !== 'keyDown' || input.alt || input.meta) return null;

  const key = input.key.toLowerCase();
  if (key === 'f5') {
    return input.control || input.shift ? 'forceReload' : 'reload';
  }
  if (key === 'r' && input.control) {
    return input.shift ? 'forceReload' : 'reload';
  }
  return null;
}

/**
 * Restore standard reload shortcuts (Ctrl+R, Ctrl+Shift+R, F5, Ctrl/Shift+F5)
 * for Electron windows without restoring the visible native menu bar.
 */
export function attachReloadShortcuts(
  contents: Pick<WebContents, 'on' | 'isDestroyed' | 'reload' | 'reloadIgnoringCache'>,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === 'darwin') return;
  contents.on('before-input-event', (event: ElectronEvent, input: Input) => {
    const action = resolveReloadAction(input, platform);
    if (!action || contents.isDestroyed()) return;
    event.preventDefault();
    if (action === 'forceReload') {
      contents.reloadIgnoringCache();
    } else {
      contents.reload();
    }
  });
}
