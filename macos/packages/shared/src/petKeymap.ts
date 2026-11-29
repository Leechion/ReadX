export type PetKeyHand = 'left' | 'right';

export interface PetKeySpec {
  code: number;
  keyId: string;
  label: string;
  hand: PetKeyHand;
  row: number;
  /** 0.0 (left edge) .. 1.0 (right edge) for paw targeting on the desk keyboard. */
  col: number;
}

export interface PetKeymapCell {
  keyId: string;
  label: string;
  widthU: number;
}

/**
 * 5-row compact 60% + arrows visual keymap (every row totals 11.5u for flush alignment).
 */
export const PET_KEYMAP_ROWS: readonly (readonly PetKeymapCell[])[] = [
  [
    { keyId: 'Digit1', label: '1', widthU: 1 },
    { keyId: 'Digit2', label: '2', widthU: 1 },
    { keyId: 'Digit3', label: '3', widthU: 1 },
    { keyId: 'Digit4', label: '4', widthU: 1 },
    { keyId: 'Digit5', label: '5', widthU: 1 },
    { keyId: 'Digit6', label: '6', widthU: 1 },
    { keyId: 'Digit7', label: '7', widthU: 1 },
    { keyId: 'Digit8', label: '8', widthU: 1 },
    { keyId: 'Digit9', label: '9', widthU: 1 },
    { keyId: 'Digit0', label: '0', widthU: 1 },
    { keyId: 'Backspace', label: '⌫', widthU: 1.5 },
  ],
  [
    { keyId: 'Tab', label: '⇥', widthU: 1.5 },
    { keyId: 'KeyQ', label: 'Q', widthU: 1 },
    { keyId: 'KeyW', label: 'W', widthU: 1 },
    { keyId: 'KeyE', label: 'E', widthU: 1 },
    { keyId: 'KeyR', label: 'R', widthU: 1 },
    { keyId: 'KeyT', label: 'T', widthU: 1 },
    { keyId: 'KeyY', label: 'Y', widthU: 1 },
    { keyId: 'KeyU', label: 'U', widthU: 1 },
    { keyId: 'KeyI', label: 'I', widthU: 1 },
    { keyId: 'KeyO', label: 'O', widthU: 1 },
    { keyId: 'KeyP', label: 'P', widthU: 1 },
  ],
  [
    { keyId: 'CapsLock', label: '⇪', widthU: 1.3 },
    { keyId: 'KeyA', label: 'A', widthU: 1 },
    { keyId: 'KeyS', label: 'S', widthU: 1 },
    { keyId: 'KeyD', label: 'D', widthU: 1 },
    { keyId: 'KeyF', label: 'F', widthU: 1 },
    { keyId: 'KeyG', label: 'G', widthU: 1 },
    { keyId: 'KeyH', label: 'H', widthU: 1 },
    { keyId: 'KeyJ', label: 'J', widthU: 1 },
    { keyId: 'KeyK', label: 'K', widthU: 1 },
    { keyId: 'KeyL', label: 'L', widthU: 1 },
    { keyId: 'Enter', label: '↵', widthU: 1.2 },
  ],
  [
    { keyId: 'ShiftLeft', label: '⇧', widthU: 1.5 },
    { keyId: 'KeyZ', label: 'Z', widthU: 1 },
    { keyId: 'KeyX', label: 'X', widthU: 1 },
    { keyId: 'KeyC', label: 'C', widthU: 1 },
    { keyId: 'KeyV', label: 'V', widthU: 1 },
    { keyId: 'KeyB', label: 'B', widthU: 1 },
    { keyId: 'KeyN', label: 'N', widthU: 1 },
    { keyId: 'KeyM', label: 'M', widthU: 1 },
    { keyId: 'Comma', label: ',', widthU: 1 },
    { keyId: 'Period', label: '.', widthU: 1 },
    { keyId: 'Slash', label: '/', widthU: 1 },
  ],
  [
    { keyId: 'ControlLeft', label: 'Ctrl', widthU: 1.5 },
    { keyId: 'MetaLeft', label: 'Win', widthU: 1.1 },
    { keyId: 'AltLeft', label: 'Alt', widthU: 1.3 },
    { keyId: 'Space', label: 'Space', widthU: 4.6 },
    { keyId: 'ArrowLeft', label: '←', widthU: 0.75 },
    { keyId: 'ArrowUp', label: '↑', widthU: 0.75 },
    { keyId: 'ArrowDown', label: '↓', widthU: 0.75 },
    { keyId: 'ArrowRight', label: '→', widthU: 0.75 },
  ],
];

const k = (
  code: number,
  keyId: string,
  label: string,
  hand: PetKeyHand,
  row: number,
  col: number,
): PetKeySpec => ({ code, keyId, label, hand, row, col });

/** Numeric keycode table aligned with uiohook-napi `UiohookKey`. */
const KEY_SPECS: readonly PetKeySpec[] = [
  k(1, 'Escape', 'Esc', 'left', 0, 0.04),
  k(41, 'Backquote', '`', 'left', 0, 0.04),
  k(2, 'Digit1', '1', 'left', 0, 0.06),
  k(3, 'Digit2', '2', 'left', 0, 0.14),
  k(4, 'Digit3', '3', 'left', 0, 0.22),
  k(5, 'Digit4', '4', 'left', 0, 0.30),
  k(6, 'Digit5', '5', 'left', 0, 0.38),
  k(7, 'Digit6', '6', 'right', 0, 0.48),
  k(8, 'Digit7', '7', 'right', 0, 0.56),
  k(9, 'Digit8', '8', 'right', 0, 0.65),
  k(10, 'Digit9', '9', 'right', 0, 0.74),
  k(11, 'Digit0', '0', 'right', 0, 0.82),
  k(12, 'Backspace', '-', 'right', 0, 0.86),
  k(13, 'Backspace', '=', 'right', 0, 0.89),
  k(14, 'Backspace', '⌫', 'right', 0, 0.94),

  k(15, 'Tab', 'Tab', 'left', 1, 0.08),
  k(16, 'KeyQ', 'Q', 'left', 1, 0.17),
  k(17, 'KeyW', 'W', 'left', 1, 0.25),
  k(18, 'KeyE', 'E', 'left', 1, 0.33),
  k(19, 'KeyR', 'R', 'left', 1, 0.41),
  k(20, 'KeyT', 'T', 'left', 1, 0.48),
  k(21, 'KeyY', 'Y', 'right', 1, 0.57),
  k(22, 'KeyU', 'U', 'right', 1, 0.65),
  k(23, 'KeyI', 'I', 'right', 1, 0.74),
  k(24, 'KeyO', 'O', 'right', 1, 0.83),
  k(25, 'KeyP', 'P', 'right', 1, 0.92),
  k(26, 'KeyP', '[', 'right', 1, 0.94),
  k(27, 'KeyP', ']', 'right', 1, 0.96),

  k(58, 'CapsLock', 'Caps', 'left', 2, 0.07),
  k(30, 'KeyA', 'A', 'left', 2, 0.16),
  k(31, 'KeyS', 'S', 'left', 2, 0.24),
  k(32, 'KeyD', 'D', 'left', 2, 0.33),
  k(33, 'KeyF', 'F', 'left', 2, 0.41),
  k(34, 'KeyG', 'G', 'left', 2, 0.49),
  k(35, 'KeyH', 'H', 'right', 2, 0.58),
  k(36, 'KeyJ', 'J', 'right', 2, 0.66),
  k(37, 'KeyK', 'K', 'right', 2, 0.75),
  k(38, 'KeyL', 'L', 'right', 2, 0.84),
  k(39, 'KeyL', ';', 'right', 2, 0.88),
  k(40, 'KeyL', "'", 'right', 2, 0.91),
  k(43, 'Enter', '\\', 'right', 2, 0.94),
  k(28, 'Enter', 'Enter', 'right', 2, 0.95),

  k(42, 'ShiftLeft', 'Shift', 'left', 3, 0.08),
  k(44, 'KeyZ', 'Z', 'left', 3, 0.18),
  k(45, 'KeyX', 'X', 'left', 3, 0.27),
  k(46, 'KeyC', 'C', 'left', 3, 0.35),
  k(47, 'KeyV', 'V', 'left', 3, 0.43),
  k(48, 'KeyB', 'B', 'left', 3, 0.51),
  k(49, 'KeyN', 'N', 'right', 3, 0.60),
  k(50, 'KeyM', 'M', 'right', 3, 0.69),
  k(51, 'Comma', ',', 'right', 3, 0.78),
  k(52, 'Period', '.', 'right', 3, 0.86),
  k(53, 'Slash', '/', 'right', 3, 0.94),
  k(54, 'ShiftLeft', 'RShift', 'right', 3, 0.96),

  k(29, 'ControlLeft', 'Ctrl', 'left', 4, 0.07),
  k(3675, 'MetaLeft', 'Win', 'left', 4, 0.18),
  k(56, 'AltLeft', 'Alt', 'left', 4, 0.28),
  k(57, 'Space', 'Space', 'right', 4, 0.50),
  k(3640, 'AltLeft', 'RAlt', 'right', 4, 0.68),
  k(3676, 'MetaLeft', 'RWin', 'right', 4, 0.72),
  k(3613, 'ControlLeft', 'RCtrl', 'right', 4, 0.76),
  k(57419, 'ArrowLeft', '←', 'right', 4, 0.76),
  k(57416, 'ArrowUp', '↑', 'right', 4, 0.83),
  k(57424, 'ArrowDown', '↓', 'right', 4, 0.89),
  k(57421, 'ArrowRight', '→', 'right', 4, 0.96),

  // Function & editing keys mapped onto nearest visual rows
  k(59, 'Digit1', 'F1', 'left', 0, 0.08),
  k(60, 'Digit2', 'F2', 'left', 0, 0.16),
  k(61, 'Digit3', 'F3', 'left', 0, 0.24),
  k(62, 'Digit4', 'F4', 'left', 0, 0.32),
  k(63, 'Digit5', 'F5', 'left', 0, 0.40),
  k(64, 'Digit6', 'F6', 'right', 0, 0.48),
  k(65, 'Digit7', 'F7', 'right', 0, 0.56),
  k(66, 'Digit8', 'F8', 'right', 0, 0.64),
  k(67, 'Digit9', 'F9', 'right', 0, 0.72),
  k(68, 'Digit0', 'F10', 'right', 0, 0.80),
  k(87, 'Backspace', 'F11', 'right', 0, 0.88),
  k(88, 'Backspace', 'F12', 'right', 0, 0.94),
  k(3667, 'Backspace', 'Del', 'right', 0, 0.94),
  k(3612, 'Enter', 'Enter', 'right', 2, 0.95),
];

const BY_CODE = new Map<number, PetKeySpec>(KEY_SPECS.map((item) => [item.code, item]));
const BY_KEY_ID = new Map<string, PetKeySpec>();
for (const item of KEY_SPECS) {
  if (!BY_KEY_ID.has(item.keyId)) BY_KEY_ID.set(item.keyId, item);
}

/** Resolves a uiohook numeric keycode into normalized keyboard map metadata. */
export function resolvePetKeyByCode(code: number): PetKeySpec {
  const hit = BY_CODE.get(code);
  if (hit) return hit;
  return {
    code,
    keyId: code % 2 === 0 ? 'Space' : 'KeyG',
    label: `K${code}`,
    hand: code % 2 === 0 ? 'left' : 'right',
    row: 2,
    col: code % 2 === 0 ? 0.32 : 0.68,
  };
}

/** Resolves a DOM KeyboardEvent `code` into normalized keyboard map metadata (renderer fallback). */
export function resolvePetKeyByDom(domCode: string, fallbackKey?: string): PetKeySpec {
  const normalized =
    domCode === 'ShiftRight' ? 'ShiftLeft'
      : domCode === 'ControlRight' ? 'ControlLeft'
        : domCode === 'AltRight' ? 'AltLeft'
          : domCode === 'MetaRight' ? 'MetaLeft'
            : domCode;
  const hit = BY_KEY_ID.get(normalized);
  if (hit) return hit;
  const label = fallbackKey && fallbackKey.length === 1 ? fallbackKey.toUpperCase() : domCode || 'Key';
  return {
    code: 0,
    keyId: normalized || 'Space',
    label,
    hand: 'right',
    row: 2,
    col: 0.55,
  };
}
