// @ts-check

/**
 * Framework-agnostic StatusPicker core engine.
 * Icons: speech-bubble / concentric-rings / bell-off vectors adapted from Lucide (ISC/MIT).
 * Portrait: self-contained inline SVG illustration (no remote requests).
 */

const VALID_STATUSES = /** @type {const} */ (['online', 'focus', 'dnd']);

const STATUS_META = {
  online: {
    id: 'online',
    label: 'Online',
    ariaLabel: 'Set status to Online',
    color: '#22d44a',
    expandedLeft: 9,
    minTooltipWidth: 88,
  },
  focus: {
    id: 'focus',
    label: 'Focus',
    ariaLabel: 'Set status to Focus',
    color: '#f7c508',
    expandedLeft: 95,
    minTooltipWidth: 88,
  },
  dnd: {
    id: 'dnd',
    label: 'Do Not Disturb',
    ariaLabel: 'Set status to Do Not Disturb',
    color: '#f26f14',
    expandedLeft: 181,
    minTooltipWidth: 164,
  },
};

const CLOSED_X = -2;
const CLOSED_Y = -2;
const EXPANDED_Y = 9;
const CLOSED_SIZE = 72;
const DOT_DIAMETER = 48;
const OPTION_SIZE = 76;
const SHELL_TARGET_WIDTH = 266;
const SHELL_TARGET_HEIGHT = 94;
const SHELL_CENTER_X = SHELL_TARGET_WIDTH / 2;

const STYLE_ELEMENT_ID = 'sp-status-picker-core-styles';

const CORE_CSS = `
.sp-stage {
  position: relative;
  width: 100%;
  max-width: 720px;
  background: #f5f5f5;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  box-sizing: border-box;
  font-family: Inter, -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  user-select: none;
  -webkit-tap-highlight-color: transparent;
}

.sp-cluster {
  position: relative;
  width: 180px;
  height: 180px;
  flex: 0 0 auto;
  transform-origin: center center;
  will-change: transform;
}

.sp-avatar {
  position: relative;
  width: 180px;
  height: 180px;
  border-radius: 50%;
  background: #e6ebe3;
  overflow: hidden;
  box-shadow: 0 18px 38px #00000017, 0 4px 12px #0000000a;
  transform-origin: center center;
  will-change: transform;
}

.sp-avatar svg {
  display: block;
  width: 100%;
  height: 100%;
}

.sp-anchor {
  position: absolute;
  left: 114px;
  top: -6px;
  z-index: 20;
  will-change: transform;
}

.sp-shell {
  position: relative;
  width: 72px;
  height: 72px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.50);
  backdrop-filter: blur(14px) saturate(160%);
  -webkit-backdrop-filter: blur(14px) saturate(160%);
  box-shadow:
    inset 0 1.5px 1px rgba(255, 255, 255, 0.92),
    inset 0 -1.5px 2px rgba(255, 255, 255, 0.55),
    0 6px 20px rgba(0, 0, 0, 0.045);
  box-sizing: border-box;
  transform-origin: center center;
  will-change: width, height, transform;
}

.sp-shell::before {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: 999px;
  padding: 1.35px;
  background: linear-gradient(
    90deg,
    rgba(110, 116, 124, 0.48) 0%,
    rgba(235, 238, 242, 0.78) 18%,
    rgba(255, 255, 255, 0.94) 50%,
    rgba(235, 238, 242, 0.78) 82%,
    rgba(110, 116, 124, 0.48) 100%
  );
  -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
  -webkit-mask-composite: xor;
  mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
  mask-composite: exclude;
  pointer-events: none;
  z-index: 5;
}

.sp-trigger {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  cursor: pointer;
  z-index: 6;
  appearance: none;
  -webkit-appearance: none;
}

.sp-trigger:focus-visible,
.sp-option:focus-visible {
  outline: 3px solid #3a3a3c;
  outline-offset: 3px;
}

.sp-option {
  position: absolute;
  left: 0;
  top: 0;
  width: 76px;
  height: 76px;
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 50%;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transform-origin: center center;
  will-change: transform, opacity, filter;
  appearance: none;
  -webkit-appearance: none;
  box-shadow: none;
  background-image: none;
}

.sp-option-icon {
  position: relative;
  z-index: 2;
  width: 38px;
  height: 38px;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  transform-origin: center center;
  will-change: opacity, transform;
}

.sp-option-icon svg {
  display: block;
  width: 38px;
  height: 38px;
}

.sp-shine {
  position: absolute;
  inset: -50%;
  pointer-events: none;
  z-index: 3;
  background: linear-gradient(
    130deg,
    transparent 24%,
    rgba(255, 255, 255, 0.72) 50%,
    transparent 76%
  );
  opacity: 0;
  transform: translate(-105%, -105%);
}

.sp-shine.is-sweeping {
  animation: sp-shine-sweep 640ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
}

@keyframes sp-shine-sweep {
  0% {
    transform: translate(-105%, -105%);
    opacity: 0;
  }
  18% {
    opacity: 1;
  }
  82% {
    opacity: 1;
  }
  100% {
    transform: translate(105%, 105%);
    opacity: 0;
  }
}

.sp-tooltip {
  position: absolute;
  left: 0;
  top: -58px;
  height: 44px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.88);
  backdrop-filter: blur(18px) saturate(165%);
  -webkit-backdrop-filter: blur(18px) saturate(165%);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.96),
    0 0 0 1px rgba(0, 0, 0, 0.075),
    0 6px 18px rgba(0, 0, 0, 0.055);
  box-sizing: border-box;
  pointer-events: none;
  z-index: 25;
  overflow: hidden;
  transform-origin: center center;
  will-change: transform, width, opacity, filter;
}

.sp-tooltip::before {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: 999px;
  padding: 1.25px;
  background: linear-gradient(
    90deg,
    rgba(120, 126, 134, 0.42) 0%,
    rgba(255, 255, 255, 0.92) 22%,
    rgba(255, 255, 255, 0.92) 78%,
    rgba(120, 126, 134, 0.42) 100%
  );
  -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
  -webkit-mask-composite: xor;
  mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
  mask-composite: exclude;
  pointer-events: none;
  z-index: 3;
}

.sp-tooltip-text-layer {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0 20px;
  font-size: 16.5px;
  font-weight: 500;
  letter-spacing: -0.02em;
  color: #1c1c1e;
  white-space: nowrap;
  box-sizing: border-box;
  transition:
    opacity 240ms cubic-bezier(0.22, 1, 0.36, 1),
    filter 240ms cubic-bezier(0.22, 1, 0.36, 1),
    transform 240ms cubic-bezier(0.22, 1, 0.36, 1);
}

.sp-tooltip-text-layer.is-entering {
  opacity: 0;
  filter: blur(4px);
  transform: scale(0.92);
}

.sp-tooltip-text-layer.is-active {
  opacity: 1;
  filter: blur(0px);
  transform: scale(1);
}

.sp-tooltip-text-layer.is-exiting {
  opacity: 0;
  filter: blur(4px);
  transform: scale(0.92);
  transition:
    opacity 220ms cubic-bezier(0.22, 1, 0.36, 1),
    filter 220ms cubic-bezier(0.22, 1, 0.36, 1),
    transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
}

.sp-measure {
  position: absolute;
  left: -9999px;
  top: -9999px;
  visibility: hidden;
  pointer-events: none;
  white-space: nowrap;
  font-family: Inter, -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
  font-size: 16.5px;
  font-weight: 500;
  letter-spacing: -0.02em;
  padding: 0 22px;
  box-sizing: border-box;
}
`;

/** @param {Document} doc */
function ensureStylesInjected(doc) {
  if (!doc || !doc.head) return;
  if (doc.getElementById(STYLE_ELEMENT_ID)) return;
  const styleEl = doc.createElement('style');
  styleEl.id = STYLE_ELEMENT_ID;
  styleEl.textContent = CORE_CSS;
  doc.head.appendChild(styleEl);
}

/** @param {number} val @param {number} min @param {number} max */
function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

/** @param {string} uid */
function createPortraitSvg(uid) {
  return `
<svg viewBox="0 0 180 180" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">
  <defs>
    <radialGradient id="${uid}-bg" cx="50%" cy="40%" r="70%">
      <stop offset="0%" stop-color="#e9f2e4"/>
      <stop offset="55%" stop-color="#cfe2c9"/>
      <stop offset="100%" stop-color="#b4cfb0"/>
    </radialGradient>
    <linearGradient id="${uid}-leaf-a" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#87c876"/>
      <stop offset="100%" stop-color="#4e944b"/>
    </linearGradient>
    <linearGradient id="${uid}-leaf-b" x1="15%" y1="0%" x2="85%" y2="100%">
      <stop offset="0%" stop-color="#70b765"/>
      <stop offset="100%" stop-color="#3c7d3c"/>
    </linearGradient>
    <linearGradient id="${uid}-skin" x1="30%" y1="10%" x2="70%" y2="95%">
      <stop offset="0%" stop-color="#f6ceb2"/>
      <stop offset="65%" stop-color="#e8b490"/>
      <stop offset="100%" stop-color="#d79b76"/>
    </linearGradient>
    <linearGradient id="${uid}-neck" x1="50%" y1="0%" x2="50%" y2="100%">
      <stop offset="0%" stop-color="#c98b68"/>
      <stop offset="100%" stop-color="#e6b28f"/>
    </linearGradient>
    <linearGradient id="${uid}-hair" x1="25%" y1="0%" x2="75%" y2="100%">
      <stop offset="0%" stop-color="#6c4632"/>
      <stop offset="50%" stop-color="#533322"/>
      <stop offset="100%" stop-color="#3d2317"/>
    </linearGradient>
    <linearGradient id="${uid}-shirt" x1="30%" y1="0%" x2="70%" y2="100%">
      <stop offset="0%" stop-color="#2a2b30"/>
      <stop offset="100%" stop-color="#141518"/>
    </linearGradient>
    <radialGradient id="${uid}-blush" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#e58e76" stop-opacity="0.34"/>
      <stop offset="100%" stop-color="#e58e76" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <!-- Soft distant pale green foliage -->
  <rect width="180" height="180" fill="url(#${uid}-bg)"/>
  <circle cx="32" cy="42" r="34" fill="#c7dec2" opacity="0.65"/>
  <circle cx="148" cy="36" r="30" fill="#c0d9ba" opacity="0.7"/>
  <circle cx="152" cy="112" r="38" fill="#b7d4b1" opacity="0.55"/>
  <circle cx="26" cy="110" r="36" fill="#bdd7b7" opacity="0.6"/>

  <!-- Broadleaf botanical plants -->
  <path d="M-8 92 C10 46, 48 34, 62 72 C46 92, 16 106, -8 92 Z" fill="url(#${uid}-leaf-a)" opacity="0.92"/>
  <path d="M4 86 C26 70, 44 68, 56 72" stroke="#9fd78e" stroke-width="1.3" fill="none" opacity="0.6"/>
  <path d="M12 36 C28 12, 62 12, 72 44 C52 58, 28 56, 12 36 Z" fill="url(#${uid}-leaf-b)" opacity="0.88"/>
  <path d="M112 40 C128 8, 162 10, 174 38 C154 54, 128 54, 112 40 Z" fill="url(#${uid}-leaf-a)" opacity="0.9"/>
  <path d="M122 86 C140 48, 178 44, 190 84 C166 104, 138 104, 122 86 Z" fill="url(#${uid}-leaf-b)" opacity="0.95"/>
  <path d="M126 84 C146 72, 164 72, 180 79" stroke="#8dcf80" stroke-width="1.3" fill="none" opacity="0.55"/>
  <path d="M-10 132 C12 106, 42 108, 52 132 C34 150, 8 152, -10 132 Z" fill="url(#${uid}-leaf-b)" opacity="0.86"/>
  <path d="M134 128 C148 104, 178 104, 190 128 C170 148, 146 146, 134 128 Z" fill="url(#${uid}-leaf-a)" opacity="0.88"/>

  <!-- Small pale pink blossoms -->
  <g transform="translate(26,56)">
    <circle cx="0" cy="-6.5" r="4.8" fill="#fbdce2"/>
    <circle cx="6.2" cy="-2" r="4.8" fill="#f7cfd7"/>
    <circle cx="3.8" cy="5.4" r="4.8" fill="#fbdce2"/>
    <circle cx="-3.8" cy="5.4" r="4.8" fill="#f7cfd7"/>
    <circle cx="-6.2" cy="-2" r="4.8" fill="#fde7ec"/>
    <circle cx="0" cy="0" r="2.8" fill="#f5d26b"/>
  </g>
  <g transform="translate(151,54) scale(0.86)">
    <circle cx="0" cy="-6.5" r="4.8" fill="#fde7ec"/>
    <circle cx="6.2" cy="-2" r="4.8" fill="#f6cdd6"/>
    <circle cx="3.8" cy="5.4" r="4.8" fill="#fbdce2"/>
    <circle cx="-3.8" cy="5.4" r="4.8" fill="#f6cdd6"/>
    <circle cx="-6.2" cy="-2" r="4.8" fill="#fbdce2"/>
    <circle cx="0" cy="0" r="2.8" fill="#f5d26b"/>
  </g>
  <g transform="translate(144,104) scale(0.75)">
    <circle cx="0" cy="-6" r="4.6" fill="#fbdce2"/>
    <circle cx="5.8" cy="-1.8" r="4.6" fill="#f6cdd6"/>
    <circle cx="3.5" cy="5" r="4.6" fill="#fde7ec"/>
    <circle cx="-3.5" cy="5" r="4.6" fill="#fbdce2"/>
    <circle cx="-5.8" cy="-1.8" r="4.6" fill="#f6cdd6"/>
    <circle cx="0" cy="0" r="2.5" fill="#f5d26b"/>
  </g>

  <!-- Shoulders & black crew neck top -->
  <path d="M10 184 C14 146, 36 126, 67 120 L113 120 C144 126, 166 146, 170 184 Z" fill="url(#${uid}-shirt)"/>
  <path d="M62 121 C72 138, 108 138, 118 121" fill="none" stroke="#34363d" stroke-width="4.2" stroke-linecap="round"/>

  <!-- Neck & Ears -->
  <path d="M74 104 L106 104 L109 124 C100 133, 80 133, 71 124 Z" fill="url(#${uid}-neck)"/>
  <ellipse cx="52" cy="79" rx="7.2" ry="11.5" fill="#dfaa87"/>
  <path d="M51 74 C49 77, 49 82, 52 84" stroke="#b97d5b" stroke-width="1.5" fill="none" stroke-linecap="round"/>
  <ellipse cx="128" cy="79" rx="7.2" ry="11.5" fill="#dfaa87"/>
  <path d="M129 74 C131 77, 131 82, 128 84" stroke="#b97d5b" stroke-width="1.5" fill="none" stroke-linecap="round"/>

  <!-- Face (upper-center, soft brushwork shading) -->
  <path d="M54 68 C54 42, 70 30, 90 30 C110 30, 126 42, 126 68 C126 94, 112 114, 90 116 C68 114, 54 94, 54 68 Z" fill="url(#${uid}-skin)"/>
  <ellipse cx="69" cy="83" rx="9" ry="5.5" fill="url(#${uid}-blush)"/>
  <ellipse cx="111" cy="83" rx="9" ry="5.5" fill="url(#${uid}-blush)"/>

  <!-- Short brown hair -->
  <path d="M52 70 C49 46, 61 24, 90 22 C119 24, 131 46, 128 70 C125 56, 119 48, 109 45 C98 42, 81 42, 70 46 C60 49, 55 57, 52 70 Z" fill="url(#${uid}-hair)"/>
  <path d="M62 39 C74 28, 102 27, 116 37 C106 32, 80 31, 62 39 Z" fill="#77503a" opacity="0.55"/>
  <path d="M74 44 C84 37, 102 36, 113 43" stroke="#6c4733" stroke-width="2.4" fill="none" stroke-linecap="round" opacity="0.65"/>

  <!-- Brown eyebrows & friendly eyes -->
  <path d="M65 65 Q73 61.5 81 64.5" stroke="#4c2e1f" stroke-width="2.7" fill="none" stroke-linecap="round"/>
  <path d="M99 64.5 Q107 61.5 115 65" stroke="#4c2e1f" stroke-width="2.7" fill="none" stroke-linecap="round"/>
  <ellipse cx="73.5" cy="72" rx="3.4" ry="3.7" fill="#2d201a"/>
  <circle cx="72.4" cy="70.8" r="1.15" fill="#ffffff"/>
  <ellipse cx="106.5" cy="72" rx="3.4" ry="3.7" fill="#2d201a"/>
  <circle cx="105.4" cy="70.8" r="1.15" fill="#ffffff"/>

  <!-- Nose -->
  <path d="M90 69 C91.5 76, 93 80, 90 83 C88.5 84, 87 83.6, 86.5 82.8" stroke="#c78865" stroke-width="2" fill="none" stroke-linecap="round"/>

  <!-- Short brown beard & mustache -->
  <path d="M55 79 C55 96, 68 117, 90 118 C112 117, 125 96, 125 79 C123 88, 118 93, 110 93 C103 93, 98 89, 90 89 C82 89, 77 93, 70 93 C62 93, 57 88, 55 79 Z" fill="url(#${uid}-hair)" opacity="0.94"/>
  <path d="M74 90 C81 86.5, 99 86.5, 106 90 C103 93, 97 94, 90 94 C83 94, 77 93, 74 90 Z" fill="#462a1d"/>

  <!-- Warm smile -->
  <path d="M79 94 C85 99.5, 95 99.5, 101 94 C95 95.8, 85 95.8, 79 94 Z" fill="#ffffff"/>
  <path d="M79 94 C85 99.8, 95 99.8, 101 94" stroke="#9f5140" stroke-width="1.5" fill="none" stroke-linecap="round"/>
</svg>`.trim();
}

/** @param {import('./StatusPickerEngine').StatusValue} statusId */
function createStatusIconSvg(statusId) {
  if (statusId === 'online') {
    // Solid speech bubble (Lucide message-circle silhouette filled white)
    return `
<svg viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">
  <path fill="#ffffff" d="M19 6.2c-7.35 0-13.3 5.45-13.3 12.18 0 2.9 1.12 5.58 2.98 7.68L6.8 31.6a1.1 1.1 0 0 0 1.4 1.38l5.86-2.02c1.54.52 3.2.8 4.94.8 7.35 0 13.3-5.45 13.3-12.18S26.35 6.2 19 6.2Z"/>
</svg>`.trim();
  }
  if (statusId === 'focus') {
    // Three concentric circles
    return `
<svg viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">
  <circle cx="19" cy="19" r="13.5" fill="none" stroke="#ffffff" stroke-width="2.7"/>
  <circle cx="19" cy="19" r="8.3" fill="none" stroke="#ffffff" stroke-width="2.7"/>
  <circle cx="19" cy="19" r="3.2" fill="#ffffff"/>
</svg>`.trim();
  }
  // Do Not Disturb: bell with diagonal slash (Lucide bell-off adapted)
  return `
<svg viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">
  <path fill="none" stroke="#ffffff" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round" d="M13.9 9.1A8.8 8.8 0 0 1 27.8 16.3c0 5.6 1.9 8.1 3.2 9.4"/>
  <path fill="none" stroke="#ffffff" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round" d="M10.2 13.8c-.2.8-.2 1.7-.2 2.5 0 6-2.4 8.5-3.6 9.8-.6.6-.2 1.6.7 1.6H25"/>
  <path fill="none" stroke="#ffffff" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round" d="M16.1 31.4a3.2 3.2 0 0 0 5.8 0"/>
  <line x1="6.8" y1="6.8" x2="31.2" y2="31.2" stroke="#ffffff" stroke-width="2.8" stroke-linecap="round"/>
</svg>`.trim();
}

let instanceCounter = 0;

/**
 * Create an independent StatusPicker instance inside `host`.
 * @param {HTMLElement} host
 * @param {import('./StatusPickerEngine').StatusPickerOptions} [initialOptions]
 */
export function createStatusPickerEngine(host, initialOptions = {}) {
  if (!host || typeof host.ownerDocument === 'undefined') {
    throw new Error('StatusPickerEngine requires a mounted DOM HTMLElement host.');
  }

  const doc = host.ownerDocument;
  const win = doc.defaultView || (typeof window !== 'undefined' ? window : null);
  ensureStylesInjected(doc);

  const uid = `sp-${++instanceCounter}`;

/** @param {unknown} val @returns {import('./StatusPickerEngine').StatusValue} */
  const normalizeStatus = (val) =>
    VALID_STATUSES.includes(/** @type {any} */ (val)) ? /** @type {import('./StatusPickerEngine').StatusValue} */ (val) : 'online';

  const getSystemReducedMotion = () => {
    try {
      return Boolean(win && win.matchMedia && win.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch {
      return false;
    }
  };

  /** @type {{ status: import('./StatusPickerEngine').StatusValue; open: boolean; height: number; reducedMotion: boolean | undefined; avatarSvg: string; onStatusChange: ((status: import('./StatusPickerEngine').StatusValue) => void) | undefined }} */
  let opts = {
    status: normalizeStatus(initialOptions.status),
    open: Boolean(initialOptions.open),
    height: typeof initialOptions.height === 'number' && initialOptions.height > 0 ? initialOptions.height : 540,
    reducedMotion: initialOptions.reducedMotion,
    avatarSvg: typeof initialOptions.avatarSvg === 'string' ? initialOptions.avatarSvg : '',
    onStatusChange: typeof initialOptions.onStatusChange === 'function' ? initialOptions.onStatusChange : undefined,
  };

  let destroyed = false;
  let sysReduced = getSystemReducedMotion();
  const isReducedMotion = () =>
    typeof opts.reducedMotion === 'boolean' ? opts.reducedMotion : sysReduced;

  // Build DOM hierarchy
  const stageEl = doc.createElement('div');
  stageEl.className = 'sp-stage';
  stageEl.style.height = `${opts.height}px`;

  const clusterEl = doc.createElement('div');
  clusterEl.className = 'sp-cluster';

  const avatarEl = doc.createElement('div');
  avatarEl.className = 'sp-avatar';
  avatarEl.innerHTML = opts.avatarSvg || createPortraitSvg(uid);

  const anchorEl = doc.createElement('div');
  anchorEl.className = 'sp-anchor';

  const tooltipEl = doc.createElement('div');
  tooltipEl.className = 'sp-tooltip';
  tooltipEl.setAttribute('aria-hidden', 'true');
  tooltipEl.style.display = 'none';

  const shellEl = doc.createElement('div');
  shellEl.className = 'sp-shell';

  const triggerBtn = doc.createElement('button');
  triggerBtn.type = 'button';
  triggerBtn.className = 'sp-trigger';
  triggerBtn.setAttribute('aria-label', 'Change status');
  triggerBtn.setAttribute('aria-expanded', opts.open ? 'true' : 'false');
  triggerBtn.setAttribute('aria-haspopup', 'true');

  const measureEl = doc.createElement('span');
  measureEl.className = 'sp-measure';
  measureEl.setAttribute('aria-hidden', 'true');

  /** @type {Record<'online' | 'focus' | 'dnd', { btn: HTMLButtonElement; icon: HTMLSpanElement; shine: HTMLSpanElement; spring: { value: number; target: number; v: number } }>} */
  const optionsMap = /** @type {any} */ ({});

  const initialP = opts.open ? 1 : 0;
  const openSpring = { value: initialP, target: initialP, v: 0 };
  const closedScaleSpring = { value: 1, target: 1, v: 0 };
  const tipOpacitySpring = { value: 0, target: 0, v: 0 };
  const tipYSpring = { value: 8, target: 8, v: 0 };
  const tipCxSpring = { value: SHELL_CENTER_X, target: SHELL_CENTER_X, v: 0 };
  const tipWSpring = { value: 88, target: 88, v: 0 };

  for (const id of VALID_STATUSES) {
    const meta = STATUS_META[id];
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'sp-option';
    btn.dataset.status = id;
    btn.style.backgroundColor = meta.color;
    btn.setAttribute('aria-label', meta.ariaLabel);
    btn.setAttribute('aria-pressed', opts.status === id ? 'true' : 'false');

    const icon = doc.createElement('span');
    icon.className = 'sp-option-icon';
    icon.innerHTML = createStatusIconSvg(id);

    const shine = doc.createElement('span');
    shine.className = 'sp-shine';

    btn.appendChild(icon);
    btn.appendChild(shine);
    shellEl.appendChild(btn);

    optionsMap[id] = {
      btn,
      icon,
      shine,
      spring: { value: 1, target: 1, v: 0 },
    };
  }

  shellEl.appendChild(triggerBtn);
  anchorEl.appendChild(tooltipEl);
  anchorEl.appendChild(shellEl);
  clusterEl.appendChild(avatarEl);
  clusterEl.appendChild(anchorEl);
  stageEl.appendChild(clusterEl);
  stageEl.appendChild(measureEl);

  host.textContent = '';
  host.appendChild(stageEl);

  // State tracking
  let rovingStatus = opts.status;
  let hoveredStatus = /** @type {'online' | 'focus' | 'dnd' | null} */ (null);
  let focusedStatus = /** @type {'online' | 'focus' | 'dnd' | null} */ (null);
  let activeTipStatus = /** @type {'online' | 'focus' | 'dnd' | null} */ (null);
  let activeTipLayer = /** @type {HTMLSpanElement | null} */ (null);
  /** @type {Set<ReturnType<typeof setTimeout>>} */
  const pendingTimers = new Set();
  /** @type {ReturnType<typeof setTimeout> | null} */
  let shineDelayTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let shineStopTimer = null;
  /** @type {number | ReturnType<typeof setTimeout> | null} */
  let rafId = null;
  /** @type {number | null} */
  let tipRafId = null;
  let lastFrameMs = /** @type {number | null} */ (null);
  let triggerDown = false;
  let triggerHover = false;
  let optionDownId = /** @type {'online' | 'focus' | 'dnd' | null} */ (null);

  /** @type {Record<'online' | 'focus' | 'dnd', number>} */
  const measuredWidths = {
    online: 88,
    focus: 88,
    dnd: 164,
  };

  function measureTooltipWidths() {
    if (destroyed || !measureEl.isConnected) return;
    for (const id of VALID_STATUSES) {
      const meta = STATUS_META[id];
      measureEl.textContent = meta.label;
      const w = Math.ceil(measureEl.offsetWidth) + 10;
      measuredWidths[id] = Math.max(meta.minTooltipWidth, w);
    }
    if (activeTipStatus) {
      syncTooltipTarget(activeTipStatus, false);
    }
  }

  function clearShine() {
    if (shineDelayTimer !== null) {
      clearTimeout(shineDelayTimer);
      pendingTimers.delete(shineDelayTimer);
      shineDelayTimer = null;
    }
    if (shineStopTimer !== null) {
      clearTimeout(shineStopTimer);
      pendingTimers.delete(shineStopTimer);
      shineStopTimer = null;
    }
    for (const id of VALID_STATUSES) {
      optionsMap[id].shine.classList.remove('is-sweeping');
    }
  }

/** @param {import('./StatusPickerEngine').StatusValue} statusId */
  function scheduleShine(statusId) {
    clearShine();
    if (isReducedMotion()) return;
    const t = setTimeout(() => {
      pendingTimers.delete(t);
      shineDelayTimer = null;
      if (destroyed || opts.open || opts.status !== statusId) return;
      const shineEl = optionsMap[statusId].shine;
      shineEl.classList.remove('is-sweeping');
      void shineEl.offsetWidth;
      shineEl.classList.add('is-sweeping');
      const stopT = setTimeout(() => {
        pendingTimers.delete(stopT);
        shineStopTimer = null;
        if (!destroyed) shineEl.classList.remove('is-sweeping');
      }, 660);
      shineStopTimer = stopT;
      pendingTimers.add(stopT);
    }, 180);
    shineDelayTimer = t;
    pendingTimers.add(t);
  }

  function syncClosedSpringTarget() {
    if (opts.open) {
      closedScaleSpring.target = 1;
    } else if (triggerDown) {
      closedScaleSpring.target = 0.94;
    } else if (triggerHover) {
      closedScaleSpring.target = 1.06;
    } else {
      closedScaleSpring.target = 1;
    }
    scheduleFrame();
  }

  function syncOptionSpringTargets() {
    for (const id of VALID_STATUSES) {
      const sp = optionsMap[id].spring;
      if (!opts.open) {
        sp.target = 1;
      } else if (optionDownId === id) {
        sp.target = 0.94;
      } else if (hoveredStatus === id || focusedStatus === id) {
        sp.target = 1.07;
      } else {
        sp.target = 1;
      }
    }
    scheduleFrame();
  }

/** @param {string} label */
  function setTooltipText(label) {
    const reduced = isReducedMotion();
    if (activeTipLayer) {
      const oldLayer = activeTipLayer;
      if (reduced) {
        oldLayer.remove();
      } else {
        oldLayer.classList.remove('is-active', 'is-entering');
        oldLayer.classList.add('is-exiting');
        const rmTimer = setTimeout(() => {
          pendingTimers.delete(rmTimer);
          if (!destroyed && oldLayer.parentNode === tooltipEl) {
            oldLayer.remove();
          }
        }, 250);
        pendingTimers.add(rmTimer);
      }
    }

    const nextLayer = doc.createElement('span');
    nextLayer.className = reduced
      ? 'sp-tooltip-text-layer is-active'
      : 'sp-tooltip-text-layer is-entering';
    nextLayer.textContent = label;
    tooltipEl.appendChild(nextLayer);
    activeTipLayer = nextLayer;

    if (!reduced) {
      void nextLayer.offsetWidth;
      if (tipRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(tipRafId);
      }
      if (typeof requestAnimationFrame === 'function') {
        tipRafId = requestAnimationFrame(() => {
          tipRafId = null;
          if (destroyed || !nextLayer.isConnected) return;
          nextLayer.classList.remove('is-entering');
          nextLayer.classList.add('is-active');
        });
      }
    }
  }

/** @param {import('./StatusPickerEngine').StatusValue} statusId @param {boolean} snapPositionOnFirstShow */
  function syncTooltipTarget(statusId, snapPositionOnFirstShow) {
    const meta = STATUS_META[statusId];
    const w = measuredWidths[statusId];
    const optCenter = meta.expandedLeft + OPTION_SIZE / 2;
    const rawCenter = optCenter * 0.65 + SHELL_CENTER_X * 0.35;
    const clampedCenter = clamp(rawCenter, w / 2 + 2, SHELL_TARGET_WIDTH - w / 2 - 2);

    if (snapPositionOnFirstShow) {
      tipCxSpring.value = clampedCenter;
      tipCxSpring.v = 0;
      tipWSpring.value = w;
      tipWSpring.v = 0;
    }
    tipCxSpring.target = clampedCenter;
    tipWSpring.target = w;
    tipOpacitySpring.target = 1;
    tipYSpring.target = 0;
  }

  function updateTooltipState() {
    const nextTip = opts.open ? (hoveredStatus || focusedStatus) : null;
    if (!nextTip) {
      tipOpacitySpring.target = 0;
      tipYSpring.target = 8;
      if (!opts.open) {
        activeTipStatus = null;
      }
      scheduleFrame();
      return;
    }

    const wasHidden = tipOpacitySpring.value < 0.02 && tipOpacitySpring.target === 0;
    const changedLabel = nextTip !== activeTipStatus;
    activeTipStatus = nextTip;

    if (changedLabel || !activeTipLayer) {
      setTooltipText(STATUS_META[nextTip].label);
    }
    syncTooltipTarget(nextTip, wasHidden);
    scheduleFrame();
  }

  function syncDomAriaAndFocusability() {
    triggerBtn.setAttribute('aria-expanded', opts.open ? 'true' : 'false');
    triggerBtn.tabIndex = opts.open ? -1 : 0;
    triggerBtn.style.pointerEvents = opts.open ? 'none' : 'auto';

    if (!VALID_STATUSES.includes(rovingStatus)) {
      rovingStatus = opts.status;
    }

    for (const id of VALID_STATUSES) {
      const btn = optionsMap[id].btn;
      btn.setAttribute('aria-pressed', opts.status === id ? 'true' : 'false');
      if (opts.open) {
        btn.tabIndex = rovingStatus === id ? 0 : -1;
        btn.removeAttribute('aria-hidden');
        btn.style.pointerEvents = 'auto';
      } else {
        btn.tabIndex = -1;
        btn.setAttribute('aria-hidden', 'true');
        btn.style.pointerEvents = 'none';
      }
    }
  }

/** @param {{ value: number; target: number; v: number }} sp @param {number} k @param {number} c @param {number} dt */
  function stepSpring(sp, k, c, dt) {
    if (isReducedMotion()) {
      sp.value = sp.target;
      sp.v = 0;
      return false;
    }
    const steps = dt > 0.012 ? 2 : 1;
    const subDt = dt / steps;
    for (let i = 0; i < steps; i++) {
      sp.v += (-k * (sp.value - sp.target) - c * sp.v) * subDt;
      sp.value += sp.v * subDt;
    }
    if (Math.abs(sp.value - sp.target) < 0.002 && Math.abs(sp.v) < 0.01) {
      sp.value = sp.target;
      sp.v = 0;
      return false;
    }
    return true;
  }

  function renderFrame() {
    const p = openSpring.value;
    const pClamped = clamp(p, 0, 1);
    const pSpeed = Math.abs(openSpring.v);

    const availW = stageEl.clientWidth || 720;
    const r = Math.min(1, Math.max(0.1, (availW - 36) / 440));

    clusterEl.style.transform = `translate3d(${(-74 * p * r).toFixed(3)}px, ${(14 * p * r).toFixed(3)}px, 0) scale(${r.toFixed(4)})`;
    avatarEl.style.transform = `scale(${(1 + 0.203 * p).toFixed(4)})`;
    anchorEl.style.transform = `translate3d(${(8 * p).toFixed(3)}px, ${(-36 * p).toFixed(3)}px, 0)`;

    const shellW = Math.max(CLOSED_SIZE * 0.92, CLOSED_SIZE + 194 * p);
    const shellH = Math.max(CLOSED_SIZE * 0.92, CLOSED_SIZE + 22 * p);
    const shellScale = 1 + (closedScaleSpring.value - 1) * (1 - pClamped);

    shellEl.style.width = `${shellW.toFixed(2)}px`;
    shellEl.style.height = `${shellH.toFixed(2)}px`;
    shellEl.style.transform = `scale(${shellScale.toFixed(4)})`;

    const motionFade = Math.min(0.18, pSpeed * 0.032);
    const motionBlur = Math.min(4.8, pSpeed * 0.85);
    const iconQ = clamp((pClamped - 0.25) / 0.65, 0, 1);
    const closedCompletely = p === 0 && openSpring.v === 0 && !opts.open;

    for (const id of VALID_STATUSES) {
      const meta = STATUS_META[id];
      const item = optionsMap[id];
      const isSelected = opts.status === id;

      const x = CLOSED_X + (meta.expandedLeft - CLOSED_X) * p;
      const y = CLOSED_Y + (EXPANDED_Y - CLOSED_Y) * p;
      const baseScale = DOT_DIAMETER / OPTION_SIZE + (1 - DOT_DIAMETER / OPTION_SIZE) * p;
      const finalScale = Math.max(0.2, baseScale * (1 + (item.spring.value - 1) * pClamped));

      item.btn.style.zIndex = isSelected ? '3' : '2';
      item.btn.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0) scale(${finalScale.toFixed(4)})`;

      if (closedCompletely) {
        item.btn.style.opacity = isSelected ? '1' : '0';
        item.btn.style.filter = 'none';
        item.btn.style.visibility = isSelected ? 'visible' : 'hidden';
      } else {
        item.btn.style.visibility = 'visible';
        const baseOpacity = isSelected ? 1 : clamp((pClamped - 0.04) * 1.45, 0, 1);
        const op = clamp(baseOpacity - motionFade, 0, 1);
        item.btn.style.opacity = op.toFixed(3);
        item.btn.style.filter = motionBlur > 0.02 ? `blur(${motionBlur.toFixed(2)}px)` : 'none';
      }

      if (closedCompletely) {
        item.icon.style.opacity = '0';
        item.icon.style.transform = 'scale(0.55)';
      } else {
        item.icon.style.opacity = iconQ.toFixed(3);
        item.icon.style.transform = `scale(${(0.55 + 0.45 * iconQ).toFixed(4)})`;
      }
    }

    // Tooltip render
    const tipOp = clamp(tipOpacitySpring.value, 0, 1);
    if (tipOp <= 0.002 && tipOpacitySpring.target === 0) {
      tooltipEl.style.display = 'none';
      tooltipEl.style.opacity = '0';
    } else {
      const tipW = tipWSpring.value;
      const tipCx = tipCxSpring.value;
      const tipY = tipYSpring.value;
      const tipBlur = (1 - tipOp) * 4;
      tooltipEl.style.display = 'block';
      tooltipEl.style.width = `${tipW.toFixed(2)}px`;
      tooltipEl.style.opacity = tipOp.toFixed(3);
      tooltipEl.style.transform = `translate3d(${(tipCx - tipW / 2).toFixed(2)}px, ${tipY.toFixed(2)}px, 0)`;
      tooltipEl.style.filter = tipBlur > 0.02 ? `blur(${tipBlur.toFixed(2)}px)` : 'none';
    }
  }

/** @param {number} nowMs */
  function tick(nowMs) {
    rafId = null;
    if (destroyed) return;

    const rawDt = lastFrameMs === null ? 0.016 : (nowMs - lastFrameMs) / 1000;
    lastFrameMs = nowMs;
    const dt = clamp(rawDt, 0.001, 0.05);

    let moving = false;
    if (stepSpring(openSpring, 320, 24, dt)) moving = true;
    if (stepSpring(closedScaleSpring, 420, 24, dt)) moving = true;
    for (const id of VALID_STATUSES) {
      if (stepSpring(optionsMap[id].spring, 460, 24, dt)) moving = true;
    }
    if (stepSpring(tipOpacitySpring, 320, 28, dt)) moving = true;
    if (stepSpring(tipYSpring, 320, 26, dt)) moving = true;
    if (stepSpring(tipCxSpring, 340, 26, dt)) moving = true;
    if (stepSpring(tipWSpring, 340, 26, dt)) moving = true;

    renderFrame();

    if (moving) {
      scheduleFrame();
    } else {
      lastFrameMs = null;
    }
  }

  function scheduleFrame() {
    if (destroyed || rafId !== null) return;
    if (isReducedMotion()) {
      stepSpring(openSpring, 320, 24, 0.016);
      stepSpring(closedScaleSpring, 420, 24, 0.016);
      for (const id of VALID_STATUSES) stepSpring(optionsMap[id].spring, 460, 24, 0.016);
      stepSpring(tipOpacitySpring, 320, 28, 0.016);
      stepSpring(tipYSpring, 320, 26, 0.016);
      stepSpring(tipCxSpring, 340, 26, 0.016);
      stepSpring(tipWSpring, 340, 26, 0.016);
      renderFrame();
      return;
    }
    rafId = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(tick)
      : setTimeout(() => tick(performance.now()), 16);
  }

  /** @param {boolean} nextOpen @param {string} [reason] */
  function setOpen(nextOpen, reason = 'pointer') {
    if (destroyed) return;
    const wantOpen = Boolean(nextOpen);
    if (wantOpen === opts.open) return;

    opts.open = wantOpen;
    openSpring.target = wantOpen ? 1 : 0;

    if (wantOpen) {
      clearShine();
      rovingStatus = opts.status;
      triggerHover = false;
      triggerDown = false;
      syncDomAriaAndFocusability();
      if (reason === 'keyboard') {
        focusedStatus = opts.status;
        optionsMap[opts.status].btn.focus();
      }
    } else {
      hoveredStatus = null;
      focusedStatus = null;
      optionDownId = null;
      syncDomAriaAndFocusability();
      if (reason === 'keyboard' || reason === 'select-keyboard') {
        triggerBtn.focus();
      }
    }

    syncClosedSpringTarget();
    syncOptionSpringTargets();
    updateTooltipState();
    scheduleFrame();
  }

/** @param {import('./StatusPickerEngine').StatusValue} nextId @param {boolean} [viaKeyboard] */
  function selectStatus(nextId, viaKeyboard = false) {
    if (destroyed || !VALID_STATUSES.includes(nextId)) return;
    const changed = nextId !== opts.status;
    opts.status = nextId;
    rovingStatus = nextId;
    setOpen(false, viaKeyboard ? 'select-keyboard' : 'select');
    scheduleShine(nextId);
    if (changed && typeof opts.onStatusChange === 'function') {
      opts.onStatusChange(nextId);
    }
  }

  // Event listeners (strictly scoped to this instance's stage)
  /** @param {PointerEvent} e */
  const onTriggerPointerEnter = (e) => {
    if (e.pointerType === 'touch') return;
    triggerHover = true;
    syncClosedSpringTarget();
  };
  const onTriggerPointerLeave = () => {
    triggerHover = false;
    triggerDown = false;
    syncClosedSpringTarget();
  };
  /** @param {PointerEvent} e */
  const onTriggerPointerDown = (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    triggerDown = true;
    syncClosedSpringTarget();
  };
  const onTriggerPointerUp = () => {
    triggerDown = false;
    syncClosedSpringTarget();
  };
  /** @param {MouseEvent} e */
  const onTriggerClick = (e) => {
    e.stopPropagation();
    const isKeyboardClick = e.detail === 0;
    setOpen(true, isKeyboardClick ? 'keyboard' : 'pointer');
  };
  /** @param {KeyboardEvent} e */
  const onTriggerKeyDown = (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      setOpen(true, 'keyboard');
    }
  };

  triggerBtn.addEventListener('pointerenter', onTriggerPointerEnter);
  triggerBtn.addEventListener('pointerleave', onTriggerPointerLeave);
  triggerBtn.addEventListener('pointerdown', onTriggerPointerDown);
  triggerBtn.addEventListener('pointerup', onTriggerPointerUp);
  triggerBtn.addEventListener('pointercancel', onTriggerPointerUp);
  triggerBtn.addEventListener('click', onTriggerClick);
  triggerBtn.addEventListener('keydown', onTriggerKeyDown);

  /** @type {Array<() => void>} */
  const cleanupListeners = [];

  for (const id of VALID_STATUSES) {
    const btn = optionsMap[id].btn;

    /** @param {PointerEvent} e */
    const onEnter = (e) => {
      if (e.pointerType === 'touch' || !opts.open) return;
      hoveredStatus = id;
      syncOptionSpringTargets();
      updateTooltipState();
    };
    const onLeave = () => {
      if (hoveredStatus === id) hoveredStatus = null;
      if (optionDownId === id) optionDownId = null;
      syncOptionSpringTargets();
      updateTooltipState();
    };
    /** @param {PointerEvent} e */
    const onDown = (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      if (!opts.open) return;
      optionDownId = id;
      syncOptionSpringTargets();
    };
    const onUp = () => {
      if (optionDownId === id) {
        optionDownId = null;
        syncOptionSpringTargets();
      }
    };
    const onFocus = () => {
      if (!opts.open) return;
      focusedStatus = id;
      rovingStatus = id;
      syncDomAriaAndFocusability();
      syncOptionSpringTargets();
      updateTooltipState();
    };
    const onBlur = () => {
      if (focusedStatus === id) focusedStatus = null;
      syncOptionSpringTargets();
      updateTooltipState();
    };
    /** @param {MouseEvent} e */
    const onClick = (e) => {
      e.stopPropagation();
      if (!opts.open) return;
      selectStatus(id, e.detail === 0);
    };
    /** @param {KeyboardEvent} e */
    const onKeyDown = (e) => {
      if (!opts.open) return;
      const idx = VALID_STATUSES.indexOf(id);
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        e.preventDefault();
        const nextId = VALID_STATUSES[(idx + 1) % VALID_STATUSES.length];
        rovingStatus = nextId;
        syncDomAriaAndFocusability();
        optionsMap[nextId].btn.focus();
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault();
        const prevId = VALID_STATUSES[(idx - 1 + VALID_STATUSES.length) % VALID_STATUSES.length];
        rovingStatus = prevId;
        syncDomAriaAndFocusability();
        optionsMap[prevId].btn.focus();
      } else if (e.key === 'Home') {
        e.preventDefault();
        rovingStatus = VALID_STATUSES[0];
        syncDomAriaAndFocusability();
        optionsMap[rovingStatus].btn.focus();
      } else if (e.key === 'End') {
        e.preventDefault();
        rovingStatus = VALID_STATUSES[VALID_STATUSES.length - 1];
        syncDomAriaAndFocusability();
        optionsMap[rovingStatus].btn.focus();
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        selectStatus(id, true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false, 'keyboard');
      } else if (e.key === 'Tab') {
        queueMicrotask(() => {
          if (!destroyed) setOpen(false, 'tab-out');
        });
      }
    };

    btn.addEventListener('pointerenter', onEnter);
    btn.addEventListener('pointerleave', onLeave);
    btn.addEventListener('pointerdown', onDown);
    btn.addEventListener('pointerup', onUp);
    btn.addEventListener('pointercancel', onUp);
    btn.addEventListener('focus', onFocus);
    btn.addEventListener('blur', onBlur);
    btn.addEventListener('click', onClick);
    btn.addEventListener('keydown', onKeyDown);

    cleanupListeners.push(() => {
      btn.removeEventListener('pointerenter', onEnter);
      btn.removeEventListener('pointerleave', onLeave);
      btn.removeEventListener('pointerdown', onDown);
      btn.removeEventListener('pointerup', onUp);
      btn.removeEventListener('pointercancel', onUp);
      btn.removeEventListener('focus', onFocus);
      btn.removeEventListener('blur', onBlur);
      btn.removeEventListener('click', onClick);
      btn.removeEventListener('keydown', onKeyDown);
    });
  }

  // Click outside selector inside this stage & Escape scoped to this stage
  /** @param {PointerEvent} e */
  const onStagePointerDown = (e) => {
    if (!opts.open) return;
    const target = /** @type {Node | null} */ (e.target);
    if (target && anchorEl.contains(target)) return;
    setOpen(false, 'outside');
  };

  /** @param {KeyboardEvent} e */
  const onStageKeyDown = (e) => {
    if (e.key === 'Escape' && opts.open) {
      e.preventDefault();
      setOpen(false, 'keyboard');
    }
  };

  /** @param {FocusEvent} e */
  const onAnchorFocusOut = (e) => {
    if (!opts.open) return;
    const nextTarget = /** @type {Node | null} */ (e.relatedTarget);
    if (nextTarget && anchorEl.contains(nextTarget)) return;
    if (nextTarget) {
      setOpen(false, 'focusout');
    }
  };

  stageEl.addEventListener('pointerdown', onStagePointerDown);
  stageEl.addEventListener('keydown', onStageKeyDown);
  anchorEl.addEventListener('focusout', onAnchorFocusOut);

  // ResizeObserver & window resize
  let resizeObserver = /** @type {ResizeObserver | null} */ (null);
  const onResize = () => {
    if (!destroyed) renderFrame();
  };
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(onResize);
    resizeObserver.observe(stageEl);
  }
  if (win) {
    win.addEventListener('resize', onResize);
  }

  // System reduced-motion watcher
  const motionMq = win && win.matchMedia ? win.matchMedia('(prefers-reduced-motion: reduce)') : null;
  /** @param {MediaQueryListEvent} e */
  const onMotionChange = (e) => {
    sysReduced = Boolean(e.matches);
    if (isReducedMotion()) {
      if (rafId !== null) {
        if (typeof rafId === 'number' && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
        else clearTimeout(rafId);
        rafId = null;
      }
      clearShine();
      scheduleFrame();
    }
  };
  if (motionMq) {
    if (typeof motionMq.addEventListener === 'function') {
      motionMq.addEventListener('change', onMotionChange);
    } else if (typeof motionMq.addListener === 'function') {
      motionMq.addListener(onMotionChange);
    }
  }

  // Initial measurement + remeasure on document.fonts.ready (guarded by `destroyed`)
  measureTooltipWidths();
  if (doc.fonts && doc.fonts.ready && typeof doc.fonts.ready.then === 'function') {
    doc.fonts.ready.then(() => {
      if (destroyed) return;
      measureTooltipWidths();
      renderFrame();
    });
  }

  syncDomAriaAndFocusability();
  renderFrame();

  return {
    /** @param {import('./StatusPickerEngine').StatusPickerOptions} [nextOptions] */
    update(nextOptions = {}) {
      if (destroyed || !nextOptions) return;

      if (typeof nextOptions.height === 'number' && nextOptions.height > 0 && nextOptions.height !== opts.height) {
        opts.height = nextOptions.height;
        stageEl.style.height = `${opts.height}px`;
      }

      if (typeof nextOptions.avatarSvg === 'string' && nextOptions.avatarSvg !== opts.avatarSvg) {
        opts.avatarSvg = nextOptions.avatarSvg;
        avatarEl.innerHTML = opts.avatarSvg || createPortraitSvg(uid);
      }

      if ('reducedMotion' in nextOptions) {
        opts.reducedMotion = nextOptions.reducedMotion;
        if (isReducedMotion()) {
          if (rafId !== null) {
            if (typeof rafId === 'number' && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
            else clearTimeout(rafId);
            rafId = null;
          }
          clearShine();
          scheduleFrame();
        }
      }

      if ('onStatusChange' in nextOptions) {
        opts.onStatusChange = typeof nextOptions.onStatusChange === 'function' ? nextOptions.onStatusChange : undefined;
      }

      if (typeof nextOptions.status === 'string') {
        const normalized = normalizeStatus(nextOptions.status);
        if (normalized !== opts.status) {
          opts.status = normalized;
          rovingStatus = normalized;
          syncDomAriaAndFocusability();
        }
      }

      if (typeof nextOptions.open === 'boolean' && nextOptions.open !== opts.open) {
        setOpen(nextOptions.open, 'external');
      } else {
        renderFrame();
      }
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;

      if (rafId !== null) {
        if (typeof rafId === 'number' && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
        else clearTimeout(rafId);
        rafId = null;
      }
      if (tipRafId !== null) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(tipRafId);
        tipRafId = null;
      }

      clearShine();
      for (const timerId of pendingTimers) {
        clearTimeout(timerId);
      }
      pendingTimers.clear();

      triggerBtn.removeEventListener('pointerenter', onTriggerPointerEnter);
      triggerBtn.removeEventListener('pointerleave', onTriggerPointerLeave);
      triggerBtn.removeEventListener('pointerdown', onTriggerPointerDown);
      triggerBtn.removeEventListener('pointerup', onTriggerPointerUp);
      triggerBtn.removeEventListener('pointercancel', onTriggerPointerUp);
      triggerBtn.removeEventListener('click', onTriggerClick);
      triggerBtn.removeEventListener('keydown', onTriggerKeyDown);

      for (const fn of cleanupListeners) fn();
      cleanupListeners.length = 0;

      stageEl.removeEventListener('pointerdown', onStagePointerDown);
      stageEl.removeEventListener('keydown', onStageKeyDown);
      anchorEl.removeEventListener('focusout', onAnchorFocusOut);

      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }
      if (win) {
        win.removeEventListener('resize', onResize);
      }
      if (motionMq) {
        if (typeof motionMq.removeEventListener === 'function') {
          motionMq.removeEventListener('change', onMotionChange);
        } else if (typeof motionMq.removeListener === 'function') {
          motionMq.removeListener(onMotionChange);
        }
      }

      if (stageEl.parentNode === host) {
        host.removeChild(stageEl);
      }
    },

    getSnapshot() {
      return {
        status: opts.status,
        open: opts.open,
        height: opts.height,
        reducedMotion: isReducedMotion(),
        isAnimating: rafId !== null,
        hoveredStatus,
      };
    },
  };
}
