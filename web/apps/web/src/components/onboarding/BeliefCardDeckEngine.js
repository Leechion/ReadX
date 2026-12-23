/**
 * BeliefCardDeckEngine — Framework-agnostic circular arc card deck with
 * symmetric 52x74 / 52x26 pixelated procedural ink canvases, mass-1 velocity-
 * preserving springs, drag/wheel/keyboard navigation, and full lifecycle cleanup.
 *
 * No remote assets, no iframes, no document access before mount.
 */

export const DEFAULT_QUESTIONS_EN = [
  'What belief holds our product back that we treat as a law of nature?',
  'Which decision would we reverse tomorrow if our customers owned the roadmap?',
  'What are we optimizing because it is easy to measure instead of what actually matters?',
  'Where does our taste disagree with our metrics, and which one deserves more trust?',
  'If a small team rebuilt our category from scratch, what would they refuse to copy?',
  'Which promise do we repeat in meetings that a newcomer cannot feel in five minutes?',
  'What friction have we normalized simply because we stopped noticing it?',
  'Which trade-off are we pretending not to make?',
  'What will remain true about the people we serve ten years from now?',
];

export const DEFAULT_QUESTIONS_ZH = [
  '我们把哪条行业惯例当成铁律，却一直阻碍产品向前？',
  '如果用户亲自接管路线图，明天最先推翻的决定是什么？',
  '我们正在优化什么「容易衡量」的指标，而不是真正重要的事？',
  '当审美判断与数据指标冲突时，此刻更应该相信哪一边？',
  '如果一支小团队从零重做这个品类，他们会坚决拒绝抄袭什么？',
  '我们在会议里反复强调哪句承诺，却让新用户在五分钟内感受不到？',
  '有哪些不必要的摩擦，仅仅因为习以为常而被我们忽略了？',
  '我们正在假装自己没有做哪一项关键取舍？',
  '十年之后，关于我们服务的这群人，依然不变的真相是什么？',
];

/**
 * Nine exact background & pixel-ink palettes:
 * 1. 淡黄 / 蓝黑黄   2. 薄荷 / 绿橙黑   3. 浅蓝 / 蓝黄黑
 * 4. 淡粉 / 橙黄黑   5. 浅蓝 / 蓝橙     6. 淡黄 / 绿黑
 * 7. 薄荷 / 蓝绿黑   8. 浅蓝 / 蓝绿     9. 淡粉 / 橙
 */
export const CARD_PALETTES = [
  { bg: '#f4ecc0', inks: ['#2a5caa', '#1b1d24', '#e5b822'], kind: 'standard' },
  { bg: '#cde8d8', inks: ['#1d7a4a', '#e86a24', '#1b1d24'], kind: 'standard' },
  { bg: '#cfe3f5', inks: ['#1e5aa8', '#e6b920', '#1d1f26'], kind: 'standard' },
  { bg: '#f6d4d8', inks: ['#eb6424', '#f0c430', '#1a1b20'], kind: 'pink-flame' },
  { bg: '#d2e4f7', inks: ['#225cb3', '#e86c28'], kind: 'standard' },
  { bg: '#f3ebc2', inks: ['#1b7a48', '#1c1e24'], kind: 'standard' },
  { bg: '#cbe7db', inks: ['#245ca8', '#1b7d4c', '#1a1c22'], kind: 'standard' },
  { bg: '#cee3f4', inks: ['#1f58a6', '#1c855a'], kind: 'standard' },
  { bg: '#f6d5da', inks: ['#e55d20'], kind: 'standard' },
];

const CARD_COUNT = 9;
const BACK_W = 52;
const BACK_H = 74;
const FRONT_W = 52;
const FRONT_H = 26;
const DESIGN_W = 1920;
const ARC_RADIUS = 1650;
const ARC_ANGLE_DEG = 15;
const CLOSED_W = 292;
const CLOSED_H = 408;
const OPEN_W = 538;
const OPEN_H = 754;
const ORBIT_STIFFNESS = 150;
const ORBIT_DAMPING = 24;
const OPEN_STIFFNESS = 240;
const OPEN_DAMPING = 29;
const MAX_STEP = 1 / 120;
const PIXEL_INTERVAL_SEC = 0.08;

function wrapMod(n, m) {
  return ((n % m) + m) % m;
}

function signedWrap(delta, m) {
  let d = wrapMod(delta, m);
  if (d > m / 2) d -= m;
  return d;
}

function hexToRgb(hex) {
  const clean = hex.replace('#', '');
  const n = parseInt(clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function seededHash(x, y, seed) {
  let h = (x * 374761393 + y * 668265263 + seed * 1442695041) | 0;
  h = ((h ^ (h >> 13)) * 1274126177) | 0;
  return ((h ^ (h >> 16)) >>> 0) / 4294967296;
}

function stepSpring(state, target, stiffness, damping, dt) {
  let remaining = Math.min(Math.max(dt, 0), 0.1);
  while (remaining > 0) {
    const h = Math.min(remaining, MAX_STEP);
    const force = -stiffness * (state.x - target) - damping * state.v;
    state.v += force * h;
    state.x += state.v * h;
    remaining -= h;
  }
  const settled = Math.abs(state.x - target) < 0.0008 && Math.abs(state.v) < 0.0008;
  if (settled) {
    state.x = target;
    state.v = 0;
  }
  return !settled;
}

function createStyleElement(rootId) {
  const style = document.createElement('style');
  style.setAttribute('data-belief-deck-style', rootId);
  style.textContent = `
.${rootId} {
  position: relative;
  width: 100%;
  max-width: 100%;
  background-color: #cfcec6;
  overflow: hidden;
  user-select: none;
  -webkit-user-select: none;
  touch-action: pan-y;
  outline: none;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif;
}
.${rootId}:focus-visible {
  box-shadow: inset 0 0 0 2px #1e5aa8;
}
.${rootId}__grid {
  position: absolute;
  inset: 0;
  pointer-events: none;
  background-image:
    linear-gradient(to right, rgba(40, 39, 35, 0.085) 1px, transparent 1px),
    linear-gradient(to bottom, rgba(40, 39, 35, 0.085) 1px, transparent 1px);
  background-size: 38px 38px;
  transition: opacity 180ms ease;
}
.${rootId}__stage {
  position: absolute;
  inset: 0;
  perspective: 1800px;
  overflow: hidden;
}
.${rootId}__card {
  position: absolute;
  left: 50%;
  top: 50%;
  transform-style: preserve-3d;
  cursor: pointer;
  border: none;
  padding: 0;
  margin: 0;
  background: transparent;
  will-change: transform, filter, opacity;
  outline: none;
  text-align: left;
}
.${rootId}__card:focus-visible .${rootId}__card-inner {
  box-shadow: 0 0 0 3px #1e5aa8, 0 18px 40px rgba(24, 24, 20, 0.24);
}
.${rootId}__card-inner {
  position: relative;
  width: 100%;
  height: 100%;
  transform-style: preserve-3d;
  border-radius: 12px;
  box-shadow: 0 16px 38px rgba(28, 27, 22, 0.16), 0 2px 6px rgba(28, 27, 22, 0.08);
  transition: box-shadow 220ms ease;
}
.${rootId}__face {
  position: absolute;
  inset: 0;
  backface-visibility: hidden;
  -webkit-backface-visibility: hidden;
  overflow: clip;
  border-radius: inherit;
  box-sizing: border-box;
}
.${rootId}__back {
  background: #ffffff;
  padding: 14px;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
}
.${rootId}__back-art {
  position: relative;
  flex: 1;
  min-height: 0;
  border-radius: 6px;
  overflow: hidden;
}
.${rootId}__back-art canvas {
  width: 100%;
  height: 100%;
  display: block;
  image-rendering: pixelated;
  image-rendering: crisp-edges;
}
.${rootId}__back-meta {
  position: absolute;
  inset: auto 8px 8px 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  pointer-events: none;
}
.${rootId}__back-label {
  max-width: 70%;
  padding: 3px 8px;
  border-radius: 999px;
  background: rgba(250, 249, 246, 0.92);
  color: #1c1d21;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.2;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.12);
}
.${rootId}__back-badge {
  padding: 3px 7px;
  border-radius: 999px;
  background: rgba(20, 22, 26, 0.82);
  color: #faf9f6;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.01em;
  white-space: nowrap;
}
.${rootId}__back-badge.is-done {
  background: rgba(22, 130, 82, 0.92);
}
.${rootId}__back-badge.is-skip {
  background: rgba(90, 92, 98, 0.82);
}
.${rootId}__front {
  transform: rotateY(180deg);
  background: #faf9f6;
  display: flex;
  flex-direction: column;
  cursor: default;
}
.${rootId}__front-top {
  position: relative;
  flex: 0 0 64%;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  min-height: 0;
  background: #faf9f6;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  padding: 24px 24px 12px;
  overflow: clip;
}
.${rootId}__front-top.has-slot {
  flex: 0 0 74%;
}
.${rootId}__front-eyebrow {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: rgba(28, 28, 24, 0.48);
  margin-bottom: 12px;
  padding-right: 36px;
  flex-shrink: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.${rootId}__front-question {
  font-family: Georgia, "Times New Roman", "Songti SC", "Noto Serif SC", serif;
  color: #161614;
  line-height: 1.04;
  letter-spacing: -0.045em;
  margin: 0;
  font-weight: 400;
  overflow-wrap: break-word;
}
.${rootId}__front-slot {
  flex: 1;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  min-height: 0;
  box-sizing: border-box;
  overflow-y: auto;
  overflow-x: clip;
  -webkit-overflow-scrolling: touch;
}
.${rootId}__front-bottom {
  flex: 1;
  min-height: 0;
  position: relative;
  overflow: hidden;
}
.${rootId}__front-bottom canvas {
  width: 100%;
  height: 100%;
  display: block;
  image-rendering: pixelated;
  image-rendering: crisp-edges;
}
.${rootId}__close {
  position: absolute;
  top: 14px;
  right: 14px;
  width: 30px;
  height: 30px;
  border-radius: 999px;
  border: 1px solid rgba(28, 28, 24, 0.14);
  background: rgba(250, 249, 246, 0.92);
  color: #1c1c18;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  z-index: 6;
  padding: 0;
  transition: background 140ms ease, transform 140ms ease;
}
.${rootId}__close:hover {
  background: #eceae2;
}
.${rootId}__close:focus-visible {
  outline: 2px solid #1e5aa8;
  outline-offset: 2px;
}
.${rootId}__nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  width: 36px;
  height: 36px;
  border-radius: 999px;
  border: 1px solid rgba(28, 28, 24, 0.14);
  background: rgba(250, 249, 246, 0.78);
  color: #1c1c18;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  z-index: 5;
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  padding: 0;
  transition: opacity 180ms ease, background 140ms ease;
}
.${rootId}__nav:hover {
  background: rgba(250, 249, 246, 0.96);
}
.${rootId}__nav:focus-visible {
  outline: 2px solid #1e5aa8;
  outline-offset: 2px;
}
.${rootId}__nav--prev { left: 16px; }
.${rootId}__nav--next { right: 16px; }
.${rootId}__sr {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
@media (max-width: 520px) {
  .${rootId}__brand { top: 14px; left: 14px; }
  .${rootId}__corner { top: 16px; right: 14px; font-size: 11px; }
  .${rootId}__nav { width: 32px; height: 32px; }
  .${rootId}__nav--prev { left: 8px; }
  .${rootId}__nav--next { right: 8px; }
}
`;
  return style;
}

/** Integer-pixel drawing buffer with strict finite palette & symmetry helpers. */
function makePixelBuf(imgData, w, h, bgRgb) {
  const data = imgData.data;
  for (let i = 0; i < w * h; i++) {
    const p = i * 4;
    data[p] = bgRgb[0];
    data[p + 1] = bgRgb[1];
    data[p + 2] = bgRgb[2];
    data[p + 3] = 255;
  }
  const px = (x, y, rgb) => {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || ix >= w || iy < 0 || iy >= h) return;
    const p = (iy * w + ix) * 4;
    data[p] = rgb[0];
    data[p + 1] = rgb[1];
    data[p + 2] = rgb[2];
    data[p + 3] = 255;
  };
  const symX = (x, y, rgb) => {
    const ix = Math.round(x);
    const iy = Math.round(y);
    px(ix, iy, rgb);
    px(w - 1 - ix, iy, rgb);
  };
  const symXY = (x, y, rgb) => {
    const ix = Math.round(x);
    const iy = Math.round(y);
    px(ix, iy, rgb);
    px(w - 1 - ix, iy, rgb);
    px(ix, h - 1 - iy, rgb);
    px(w - 1 - ix, h - 1 - iy, rgb);
  };
  const rect = (x0, y0, rw, rh, rgb) => {
    for (let dy = 0; dy < rh; dy++) {
      for (let dx = 0; dx < rw; dx++) px(x0 + dx, y0 + dy, rgb);
    }
  };
  const diamond = (cx, cy, r, rgb) => {
    const ir = Math.round(r);
    for (let dy = -ir; dy <= ir; dy++) {
      const span = ir - Math.abs(dy);
      for (let dx = -span; dx <= span; dx++) px(cx + dx, cy + dy, rgb);
    }
  };
  const ring = (cx, cy, rIn, rOut, rgb) => {
    const o = Math.ceil(rOut);
    for (let dy = -o; dy <= o; dy++) {
      for (let dx = -o; dx <= o; dx++) {
        const d = Math.sqrt(dx * dx + dy * dy);
        if (d >= rIn && d <= rOut) px(cx + dx, cy + dy, rgb);
      }
    }
  };
  const disc = (cx, cy, r, rgb) => {
    const o = Math.ceil(r);
    for (let dy = -o; dy <= o; dy++) {
      for (let dx = -o; dx <= o; dx++) {
        if (dx * dx + dy * dy <= r * r) px(cx + dx, cy + dy, rgb);
      }
    }
  };
  const plus = (cx, cy, arm, rgb) => {
    px(cx, cy, rgb);
    for (let k = 1; k <= arm; k++) {
      px(cx + k, cy, rgb);
      px(cx - k, cy, rgb);
      px(cx, cy + k, rgb);
      px(cx, cy - k, rgb);
    }
  };
  return { px, symX, symXY, rect, diamond, ring, disc, plus };
}

/** Shared retro checkerboard frame border to unify all 9 card backs. */
function drawPixelBorderFrame(b, w, h, mainRgb, accentRgb) {
  for (let x = 2; x < w - 2; x++) {
    if (x % 2 === 0 || x < 6 || x >= w - 6) {
      b.px(x, 2, mainRgb);
      b.px(x, h - 3, mainRgb);
    }
  }
  for (let y = 2; y < h - 2; y++) {
    if (y % 2 === 0 || y < 6 || y >= h - 6) {
      b.px(2, y, mainRgb);
      b.px(w - 3, y, mainRgb);
    }
  }
  b.symXY(4, 4, accentRgb);
  b.symXY(5, 4, accentRgb);
  b.symXY(4, 5, accentRgb);
}

/** Draw hand-crafted symmetric 52x74 pixel-art emblem for each card back. */
function drawCardBackPixels(ctx, imgData, cardIndex, t) {
  const idx = cardIndex % CARD_PALETTES.length;
  const palette = CARD_PALETTES[idx];
  const bg = hexToRgb(palette.bg);
  const c0 = hexToRgb(palette.inks[0]);
  const c1 = hexToRgb(palette.inks[1] || palette.inks[0]);
  const c2 = hexToRgb(palette.inks[2] || palette.inks[1] || palette.inks[0]);
  const b = makePixelBuf(imgData, BACK_W, BACK_H, bg);
  const cx = 25.5;
  const cy = 36.5;
  const step = Math.floor(t * 4);
  const bob = Math.round(Math.sin(t * 2.2 + idx) * 1.2);

  drawPixelBorderFrame(b, BACK_W, BACK_H, c0, c2);

  if (idx === 0) {
    // OCR: pixel optical scanner eye + moving yellow scanline
    const scanY = 23 + Math.round((Math.sin(t * 2.4) * 0.5 + 0.5) * 26);
    for (let k = 0; k < 6; k++) {
      b.symXY(11 + k, 20, c1);
      b.symXY(11, 20 + k, c1);
    }
    b.ring(cx, cy, 9.2, 12.2, c0);
    b.disc(cx, cy, 6.5, c1);
    b.disc(cx, cy, 3.3, c2);
    b.px(23, 34, bg);
    b.px(24, 34, bg);
    for (let x = 13; x <= 38; x++) {
      if ((x + step) % 2 === 0 || x % 4 === 0) b.px(x, scanY, c2);
    }
    // Corner twinkle stars
    b.plus(10, 12 + (step % 2), step % 3 === 0 ? 2 : 1, c0);
    b.plus(41, 61 - (step % 2), step % 3 === 1 ? 2 : 1, c0);
  } else if (idx === 1) {
    // AI / Magpie: pixel microchip neural core + pulsing orange signal dots
    for (let k = 0; k < 5; k++) {
      const py = 27 + k * 5;
      b.symX(10, py, c0);
      b.symX(11, py, c0);
      b.symX(12, py, c0);
      const px = 16 + k * 5;
      b.rect(px, 16, 2, 4, c0);
      b.rect(px, 54, 2, 4, c0);
    }
    b.rect(14, 21, 24, 32, c2);
    b.rect(16, 23, 20, 28, bg);
    b.diamond(25.5, 36.5, 9 + (step % 2), c0);
    b.diamond(25.5, 36.5, 5, c1);
    b.diamond(25.5, 36.5, 2, c2);
    const pulse = step % 4;
    b.symXY(10 - pulse, 13, c1);
    b.plus(26, 10, pulse === 0 ? 2 : 1, c1);
    b.plus(26, 63, pulse === 2 ? 2 : 1, c1);
  } else if (idx === 2) {
    // Bot / Lingshu: pixel cute robot crest with blinking bulb & visor
    const by = 24 + bob;
    b.rect(25, by - 9, 2, 6, c2);
    b.disc(25.5, by - 10, step % 2 === 0 ? 2.8 : 2, c1);
    b.rect(13, by, 26, 22, c2);
    b.rect(15, by + 2, 22, 18, c0);
    b.rect(18, by + 7, 16, 8, c2);
    const blink = step % 12 === 0;
    if (blink) {
      b.rect(20, by + 11, 4, 1, c1);
      b.rect(28, by + 11, 4, 1, c1);
    } else {
      b.rect(20, by + 9, 4, 4, c1);
      b.rect(28, by + 9, 4, 4, c1);
      b.px(21, by + 10, bg);
      b.px(29, by + 10, bg);
    }
    b.rect(10, by + 7, 3, 8, c1);
    b.rect(39, by + 7, 3, 8, c1);
    b.rect(19, by + 24, 14, 7, c0);
    b.diamond(25.5, by + 27.5, 2, c1);
    b.plus(10, 58, step % 2 === 0 ? 2 : 1, c1);
    b.plus(41, 16, step % 2 === 1 ? 2 : 1, c1);
  } else if (idx === 3) {
    // Mail: winged pixel envelope with glowing wax-seal flame
    const ey = 26 + bob;
    // Pixel wings
    for (let k = 0; k < 4; k++) {
      b.symX(5 + k, ey + 4 + k, c0);
      b.symX(6 + k, ey + 3 + k, c1);
      b.symX(7 + k, ey + 5 + k, c2);
    }
    b.rect(12, ey, 28, 20, c2);
    b.rect(14, ey + 2, 24, 16, bg);
    for (let k = 0; k < 12; k++) {
      b.symX(14 + k, ey + 2 + Math.floor(k * 0.72), c2);
      b.symX(14 + k, ey + 3 + Math.floor(k * 0.72), c1);
    }
    // Pulsing wax seal diamond
    b.diamond(25.5, ey + 11, 4 + (step % 2 === 0 ? 1 : 0), c0);
    b.diamond(25.5, ey + 11, 2, c1);
    b.plus(26, 13, step % 3 === 0 ? 2 : 1, c0);
    b.plus(26, 60, step % 3 === 1 ? 2 : 1, c1);
  } else if (idx === 4) {
    // GitHub: symmetric pixel commit-branch tree with glowing orange nodes
    b.rect(25, 16, 2, 42, c0);
    for (let k = 0; k < 10; k++) {
      b.symX(24 - k, 32 - k, c0);
      b.symX(24 - k, 33 - k, c0);
      b.symX(24 - k, 46 - k, c0);
    }
    const rMain = 3.2 + (step % 2 === 0 ? 0.5 : 0);
    b.disc(25.5, 16, rMain, c1);
    b.disc(14.5, 22, 3, c1);
    b.disc(36.5, 22, 3, c1);
    b.disc(14.5, 36, 2.5, c1);
    b.disc(36.5, 36, 2.5, c1);
    b.disc(25.5, 58, 3.2, c0);
    b.px(25, 15, bg);
    b.plus(10, 50 + (step % 2), 1, c1);
    b.plus(41, 14 - (step % 2), 1, c1);
  } else if (idx === 5) {
    // Reading & Translation: classic symmetric pixel open book
    const by = 24 + bob;
    b.rect(10, by, 32, 24, c1);
    b.rect(12, by + 2, 13, 20, bg);
    b.rect(27, by + 2, 13, 20, bg);
    b.rect(25, by + 1, 2, 25, c0);
    for (let row = 0; row < 4; row++) {
      const ly = by + 6 + row * 4;
      const wL = row === 3 ? 6 : 9;
      b.rect(14, ly, wL, 2, c0);
      b.rect(29, ly, wL, 2, c0);
    }
    // Bookmark sparkle below
    b.symX(25, by + 26, c0);
    b.plus(26, 13 + (step % 2), step % 2 === 0 ? 2 : 1, c0);
    b.plus(26, 61 - (step % 2), 1, c1);
  } else if (idx === 6) {
    // LaTeX Studio: geometric pixel astrolabe / crystal compass
    b.ring(cx, cy, 13, 15.2, c2);
    b.ring(cx, cy, 7.5, 9.5, c0);
    b.diamond(cx, cy, 11, c1);
    b.diamond(cx, cy, 6, bg);
    b.diamond(cx, cy, 3 + (step % 2), c0);
    for (let k = 0; k < 18; k++) {
      if (k % 2 === 0) {
        b.px(25.5, 13 + k, c2);
        b.px(25.5, 60 - k, c2);
      }
    }
    b.symXY(11, 16 + (step % 2), c1);
    b.plus(26, 11, 1, c0);
    b.plus(26, 62, 1, c0);
  } else if (idx === 7) {
    // Research Workbench: symmetric pixel hourglass with falling green sand
    b.rect(14, 16, 24, 3, c0);
    b.rect(14, 55, 24, 3, c0);
    for (let y = 0; y < 18; y++) {
      const half = Math.max(1, 10 - Math.floor(y * 0.52));
      b.symX(25 - half, 19 + y, c0);
      b.symX(25 - half, 54 - y, c0);
      // Fill sand grains
      if (y > 6 + (step % 5)) {
        for (let dx = -half + 2; dx <= half - 2; dx++) b.px(25.5 + dx, 19 + y, c1);
      }
      if (y < 6 + (step % 5)) {
        for (let dx = -half + 2; dx <= half - 2; dx++) b.px(25.5 + dx, 54 - y, c1);
      }
    }
    // Falling pixel droplets
    for (let k = 0; k < 3; k++) {
      const sy = 36 + ((k * 4 + step * 2) % 12);
      b.px(25, sy, c1);
      b.px(26, sy, c1);
    }
  } else {
    // Ready / Launch: crisp pixel sunburst & diamond stars
    const r = 10 + (step % 2);
    b.disc(cx, cy, r, c0);
    b.disc(cx, cy, 5, bg);
    b.diamond(cx, cy, 3, c0);
    for (let a = 0; a < 8; a++) {
      const ang = (a * Math.PI) / 4 + t * 0.35;
      for (let d = 14; d <= 20; d += 2) {
        b.px(cx + Math.cos(ang) * d, cy + Math.sin(ang) * d, c0);
      }
    }
    b.plus(10, 14, step % 2 === 0 ? 2 : 1, c0);
    b.plus(41, 14, step % 2 === 1 ? 2 : 1, c0);
    b.plus(10, 59, step % 2 === 1 ? 2 : 1, c0);
    b.plus(41, 59, step % 2 === 0 ? 2 : 1, c0);
  }

  ctx.putImageData(imgData, 0, 0);
}

/** Draw bespoke 52x26 pixel-art scene for the bottom 36% of each opened card. */
function drawCardFrontPixels(ctx, imgData, _backImgData, cardIndex, t) {
  const idx = cardIndex % CARD_PALETTES.length;
  const palette = CARD_PALETTES[idx];
  const bg = hexToRgb(palette.bg);
  const c0 = hexToRgb(palette.inks[0]);
  const c1 = hexToRgb(palette.inks[1] || palette.inks[0]);
  const c2 = hexToRgb(palette.inks[2] || palette.inks[1] || palette.inks[0]);
  const b = makePixelBuf(imgData, FRONT_W, FRONT_H, bg);
  const step = Math.floor(t * 4);
  const cx = 25.5;

  // Subtle pixel horizon stripe along bottom
  for (let x = 0; x < FRONT_W; x++) {
    if ((x + Math.floor(t * 2)) % 4 !== 0) b.px(x, FRONT_H - 1, c0);
  }

  if (idx === 0) {
    // OCR: pixel scanner lens + sweeping yellow beam
    b.ring(cx, 13, 6.2, 8.6, c0);
    b.disc(cx, 13, 4.4, c1);
    b.disc(cx, 13, 2, c2);
    b.px(24, 11, bg);
    const beamY = 4 + Math.round((Math.sin(t * 2.5) * 0.5 + 0.5) * 18);
    for (let x = 6; x <= 45; x++) {
      if ((x + step) % 2 === 0) b.px(x, beamY, c2);
    }
    b.symX(10, 6 + (step % 2), c0);
    b.plus(9, 17, 1, c0);
    b.plus(42, 17, 1, c0);
  } else if (idx === 1) {
    // AI / Magpie: glowing neural horizon with circuit signal dots
    b.rect(0, 14, FRONT_W, 1, c0);
    b.rect(6, 10, 14, 1, c0);
    b.rect(32, 10, 14, 1, c0);
    b.diamond(cx, 14, 6.5 + (step % 2 === 0 ? 1 : 0), c2);
    b.diamond(cx, 14, 4.2, c0);
    b.diamond(cx, 14, 2, c1);
    const travel = (step * 3) % 22;
    b.symX(travel, 14, c1);
    b.plus(9, 6 + (step % 2), 1, c1);
    b.plus(42, 6 + ((step + 1) % 2), 1, c1);
  } else if (idx === 2) {
    // Bot / Lingshu: peeking pixel robot rising from bottom
    const by = 9 + Math.round(Math.sin(t * 2.6) * 0.8);
    b.rect(25, by - 5, 2, 5, c2);
    b.disc(cx, by - 6, step % 2 === 0 ? 2.4 : 1.8, c1);
    b.rect(14, by, 24, 17, c2);
    b.rect(16, by + 2, 20, 15, c0);
    b.rect(18, by + 6, 16, 7, c2);
    if (step % 10 === 0) {
      b.rect(20, by + 9, 4, 1, c1);
      b.rect(28, by + 9, 4, 1, c1);
    } else {
      b.rect(20, by + 7, 4, 4, c1);
      b.rect(28, by + 7, 4, 4, c1);
      b.px(21, by + 8, bg);
      b.px(29, by + 8, bg);
    }
    b.rect(11, by + 6, 3, 7, c1);
    b.rect(38, by + 6, 3, 7, c1);
    b.plus(7, 7 + (step % 2), 1, c1);
    b.plus(44, 10 - (step % 2), 1, c1);
  } else if (idx === 3) {
    // Pink card: symmetric black double lobes, yellow rim, orange flame rising from bottom
    const data = imgData.data;
    const phase = t * 1.3;
    for (let y = 0; y < FRONT_H; y++) {
      const ny = y / (FRONT_H - 1);
      for (let x = 0; x < FRONT_W; x++) {
        const dx = Math.abs(x - cx) / (FRONT_W / 2);
        const sx = Math.min(x, FRONT_W - 1 - x);
        const grain = (seededHash(sx, y, 409) - 0.5) * 0.08;
        const lobeX = (dx - 0.36) / 0.24;
        const lobeY = (ny - 0.42 + 0.04 * Math.sin(phase + dx * 2.2)) / 0.34;
        const lobeDist = Math.sqrt(lobeX * lobeX + lobeY * lobeY) + grain;
        const flicker = Math.sin(phase * 1.8 + ny * 4.5) * 0.05;
        const flameWidth = (0.12 + ny * 0.56) * (0.9 + 0.14 * Math.sin(phase * 1.1 - ny * 3.1));
        const flameField = flameWidth - dx + (ny - 0.18) * 0.25 + flicker + grain;
        let rgb = bg;
        if (lobeDist < 0.88) rgb = c2;
        else if (lobeDist < 1.12) rgb = c1;
        if (ny > 0.22 && flameField > 0.16) rgb = c0;
        else if (ny > 0.34 && flameField > 0.07 && rgb === bg) rgb = c1;
        const p = (y * FRONT_W + x) * 4;
        data[p] = rgb[0];
        data[p + 1] = rgb[1];
        data[p + 2] = rgb[2];
        data[p + 3] = 255;
      }
    }
  } else if (idx === 4) {
    // GitHub: pixel starry ridge + glowing commit nodes
    for (let x = 0; x < FRONT_W; x++) {
      const h1 = 15 + Math.round(Math.sin(x * 0.18) * 4 + Math.cos(x * 0.09) * 2);
      for (let y = h1; y < FRONT_H; y++) {
        b.px(x, y, y === h1 ? c1 : c0);
      }
    }
    const stars = [[10, 6], [19, 4], [26, 7], [34, 5], [42, 8]];
    stars.forEach(([sx, sy], k) => {
      b.plus(sx, sy, (step + k) % 3 === 0 ? 2 : 1, c1);
    });
  } else if (idx === 5) {
    // Reading: cozy pixel open book at bottom edge with floating dots
    b.rect(8, 10, 36, 15, c1);
    b.rect(10, 12, 15, 11, bg);
    b.rect(27, 12, 15, 11, bg);
    b.rect(25, 11, 2, 14, c0);
    for (let r = 0; r < 3; r++) {
      b.rect(12, 14 + r * 3, 10, 1, c0);
      b.rect(30, 14 + r * 3, 10, 1, c0);
    }
    b.plus(13, 5 + (step % 2), 1, c0);
    b.plus(38, 6 - (step % 2), 1, c0);
    b.plus(26, 4 + (step % 2), 1, c1);
  } else if (idx === 6) {
    // LaTeX Studio: live animated pixel sine waves & grid ticks
    for (let y = 4; y < FRONT_H; y += 6) {
      for (let x = 0; x < FRONT_W; x += 6) b.px(x, y, c2);
    }
    for (let x = 0; x < FRONT_W; x++) {
      const yA = 14 + Math.round(Math.sin(x * 0.24 + t * 2.2) * 5);
      const yB = 15 + Math.round(Math.cos(x * 0.16 - t * 1.6) * 4);
      b.px(x, yA, c0);
      b.px(x, yA + 1, c0);
      b.px(x, yB, c1);
    }
  } else if (idx === 7) {
    // Workbench: pixel ocean waves & stepping stones
    for (let x = 0; x < FRONT_W; x++) {
      const wy = 14 + Math.round(Math.sin(x * 0.3 + t * 2.6) * 2.5);
      for (let y = wy; y < FRONT_H; y++) {
        b.px(x, y, (y + x) % 5 === 0 ? c1 : c0);
      }
      if ((x + step) % 8 === 0) b.px(x, wy - 1, c1);
    }
    b.plus(14, 6 + (step % 2), 1, c1);
    b.plus(37, 7 - (step % 2), 1, c0);
  } else {
    // Ready / Launch: pixel rising sun arching up with rotating rays
    b.disc(cx, 25, 11 + (step % 2 === 0 ? 1 : 0), c0);
    b.disc(cx, 25, 6, bg);
    b.disc(cx, 25, 3, c0);
    for (let a = 0; a < 7; a++) {
      const ang = -Math.PI + (a + 0.5) * (Math.PI / 7) + Math.sin(t * 1.2) * 0.08;
      for (let d = 14; d <= 20; d += 2) {
        b.px(cx + Math.cos(ang) * d, 25 + Math.sin(ang) * d, c0);
      }
    }
  }

  ctx.putImageData(imgData, 0, 0);
}

let instanceCounter = 0;

export function createBeliefCardDeck(container, initialOptions = {}) {
  instanceCounter += 1;
  const rootId = `bcd-${instanceCounter}`;

  const styleEl = createStyleElement(rootId);
  container.appendChild(styleEl);

  const root = document.createElement('div');
  root.className = rootId;
  root.tabIndex = 0;
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', 'Card deck');

  const gridEl = document.createElement('div');
  gridEl.className = `${rootId}__grid`;
  root.appendChild(gridEl);

  const stageEl = document.createElement('div');
  stageEl.className = `${rootId}__stage`;
  root.appendChild(stageEl);

  const prevBtn = document.createElement('button');
  prevBtn.type = 'button';
  prevBtn.className = `${rootId}__nav ${rootId}__nav--prev`;
  prevBtn.setAttribute('aria-label', 'Previous card');
  prevBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>`;
  root.appendChild(prevBtn);

  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.className = `${rootId}__nav ${rootId}__nav--next`;
  nextBtn.setAttribute('aria-label', 'Next card');
  nextBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18l6-6-6-6"/></svg>`;
  root.appendChild(nextBtn);

  const liveEl = document.createElement('div');
  liveEl.className = `${rootId}__sr`;
  liveEl.setAttribute('aria-live', 'polite');
  liveEl.setAttribute('aria-atomic', 'true');
  root.appendChild(liveEl);

  container.appendChild(root);

  let opts = {
    height: 675,
    locale: 'en',
    eyebrow: 'Foundational Questions',
    cornerLabel: 'leibox.design',
    paused: false,
    ...initialOptions,
  };

  let targetIndex = typeof opts.index === 'number' ? wrapMod(Math.round(opts.index), CARD_COUNT) : 0;
  let activeIndex = typeof opts.active === 'number' ? wrapMod(Math.round(opts.active), CARD_COUNT) : null;
  let lastFocusedCard = null;
  let destroyed = false;

  const orbitSpring = { x: targetIndex, v: 0 };
  const openSprings = Array.from({ length: CARD_COUNT }, (_, i) => ({
    x: activeIndex === i ? 1 : 0,
    v: 0,
  }));

  let pixelTime = typeof opts.time === 'number' ? opts.time : 0;
  let pixelAccum = PIXEL_INTERVAL_SEC;
  let sceneW = 1200;
  let sceneH = 675;

  const getQuestions = () => {
    if (Array.isArray(opts.questions) && opts.questions.length > 0) return opts.questions;
    return opts.locale === 'zh' ? DEFAULT_QUESTIONS_ZH : DEFAULT_QUESTIONS_EN;
  };

  const applyHeight = () => {
    const h = opts.height;
    if (typeof h === 'number') {
      root.style.height = `${h}px`;
    } else if (typeof h === 'string' && h.trim()) {
      root.style.height = h;
    } else {
      root.style.height = '675px';
    }
  };

  const cards = [];
  for (let i = 0; i < CARD_COUNT; i++) {
    const btn = document.createElement('div');
    btn.className = `${rootId}__card`;
    btn.setAttribute('role', 'button');
    btn.setAttribute('tabindex', i === targetIndex ? '0' : '-1');
    btn.dataset.cardIndex = String(i);

    const inner = document.createElement('div');
    inner.className = `${rootId}__card-inner`;

    const back = document.createElement('div');
    back.className = `${rootId}__face ${rootId}__back`;
    const backArt = document.createElement('div');
    backArt.className = `${rootId}__back-art`;
    const backCanvas = document.createElement('canvas');
    backCanvas.width = BACK_W;
    backCanvas.height = BACK_H;
    const backCtx = backCanvas.getContext('2d');
    const backImg = backCtx.createImageData(BACK_W, BACK_H);
    backArt.appendChild(backCanvas);

    const backMeta = document.createElement('div');
    backMeta.className = `${rootId}__back-meta`;
    const backLabel = document.createElement('span');
    backLabel.className = `${rootId}__back-label`;
    const backBadge = document.createElement('span');
    backBadge.className = `${rootId}__back-badge`;
    backMeta.appendChild(backLabel);
    backMeta.appendChild(backBadge);
    backArt.appendChild(backMeta);
    back.appendChild(backArt);

    const front = document.createElement('div');
    front.className = `${rootId}__face ${rootId}__front`;

    const frontTop = document.createElement('div');
    frontTop.className = `${rootId}__front-top`;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = `${rootId}__close`;
    closeBtn.setAttribute('aria-label', opts.locale === 'zh' ? '关闭卡片' : 'Close card');
    closeBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg>`;

    const eyebrow = document.createElement('div');
    eyebrow.className = `${rootId}__front-eyebrow`;

    const qEl = document.createElement('p');
    qEl.className = `${rootId}__front-question`;

    const slotEl = document.createElement('div');
    slotEl.className = `${rootId}__front-slot`;
    slotEl.style.display = 'none';

    frontTop.appendChild(closeBtn);
    frontTop.appendChild(eyebrow);
    frontTop.appendChild(qEl);
    frontTop.appendChild(slotEl);

    const frontBottom = document.createElement('div');
    frontBottom.className = `${rootId}__front-bottom`;
    const frontCanvas = document.createElement('canvas');
    frontCanvas.width = FRONT_W;
    frontCanvas.height = FRONT_H;
    const frontCtx = frontCanvas.getContext('2d');
    const frontImg = frontCtx.createImageData(FRONT_W, FRONT_H);
    frontBottom.appendChild(frontCanvas);

    front.appendChild(frontTop);
    front.appendChild(frontBottom);

    inner.appendChild(back);
    inner.appendChild(front);
    btn.appendChild(inner);
    stageEl.appendChild(btn);

    const cardObj = {
      index: i,
      el: btn,
      inner,
      back,
      backCanvas,
      backCtx,
      backImg,
      backMeta,
      backLabel,
      backBadge,
      front,
      frontTop,
      closeBtn,
      eyebrow,
      qEl,
      slotEl,
      frontCanvas,
      frontCtx,
      frontImg,
    };
    cards.push(cardObj);

    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setActiveInternal(null, true);
    });

    if (opts.onFaceSlotMount) {
      opts.onFaceSlotMount(i, slotEl);
    }
  }

  const syncTextContent = () => {
    const qs = getQuestions();
    const hasCustomSlots = Boolean(opts.onFaceSlotMount);
    for (let i = 0; i < CARD_COUNT; i++) {
      const c = cards[i];
      const q = qs[i] ?? qs[i % qs.length] ?? '';
      const title = opts.cardTitles?.[i];
      const badge = opts.cardBadges?.[i];
      c.eyebrow.textContent = opts.eyebrow ?? (opts.locale === 'zh' ? '核心提问' : 'Foundational Questions');
      c.qEl.textContent = q;
      c.qEl.style.display = hasCustomSlots ? 'none' : '';
      c.slotEl.style.display = hasCustomSlots ? '' : 'none';
      c.frontTop.classList.toggle('has-slot', hasCustomSlots);
      c.closeBtn.setAttribute('aria-label', opts.locale === 'zh' ? '关闭卡片' : 'Close card');
      c.el.setAttribute('aria-label', title || q);
      c.backLabel.textContent = title || '';
      c.backLabel.style.display = title ? '' : 'none';
      c.backBadge.textContent = badge || '';
      c.backBadge.style.display = badge ? '' : 'none';
      c.backBadge.className = `${rootId}__back-badge`;
      if (badge && /已|完成|就绪|连接|授权/.test(badge)) {
        c.backBadge.classList.add('is-done');
      } else if (badge && /跳过/.test(badge)) {
        c.backBadge.classList.add('is-skip');
      }
      c.backMeta.style.display = title || badge ? 'flex' : 'none';
      c.el.setAttribute('tabindex', i === targetIndex ? '0' : '-1');
    }
  };

  const renderPixels = (t) => {
    const anyFullyOpen = activeIndex !== null && openSprings[activeIndex]?.x > 0.92;
    for (let i = 0; i < CARD_COUNT; i++) {
      const c = cards[i];
      if (anyFullyOpen) {
        if (i === activeIndex) {
          drawCardFrontPixels(c.frontCtx, c.frontImg, c.backImg, i, t);
        }
      } else {
        drawCardBackPixels(c.backCtx, c.backImg, i, t);
        if (openSprings[i].x > 0.25) {
          drawCardFrontPixels(c.frontCtx, c.frontImg, c.backImg, i, t);
        }
      }
    }
  };

  const computeGeometry = () => {
    const scaleClosed = Math.max(sceneW / DESIGN_W, 0.46);
    const maxClosedByH = sceneH * 0.64;
    let closedW = CLOSED_W * scaleClosed;
    let closedH = CLOSED_H * scaleClosed;
    if (closedH > maxClosedByH) {
      const r = maxClosedByH / closedH;
      closedW *= r;
      closedH *= r;
    }

    const scaleOpen = Math.max(sceneW / DESIGN_W, 0.56);
    let openW = Math.min(sceneW - 48, OPEN_W * scaleOpen);
    let openH = openW * (OPEN_H / OPEN_W);
    const maxOpenH = Math.max(320, sceneH - 48);
    if (openH > maxOpenH) {
      openH = maxOpenH;
      openW = openH * (OPEN_W / OPEN_H);
    }
    const radiusPx = ARC_RADIUS * (closedW / CLOSED_W);
    return { closedW, closedH, openW, openH, radiusPx };
  };

  const renderLayout = () => {
    const { closedW, closedH, openW, openH, radiusPx } = computeGeometry();
    const maxOpen = openSprings.reduce((acc, s) => Math.max(acc, s.x), 0);
    const maxBlur = 18 * Math.min(1, sceneW / DESIGN_W + 0.35);

    gridEl.style.opacity = String(Math.max(0, 1 - maxOpen * 1.15));
    const navOpacity = Math.max(0, 1 - maxOpen * 1.5);
    prevBtn.style.opacity = String(navOpacity);
    nextBtn.style.opacity = String(navOpacity);
    prevBtn.style.pointerEvents = maxOpen > 0.2 ? 'none' : 'auto';
    nextBtn.style.pointerEvents = maxOpen > 0.2 ? 'none' : 'auto';

    for (let i = 0; i < CARD_COUNT; i++) {
      const c = cards[i];
      const rel = signedWrap(i - orbitSpring.x, CARD_COUNT);
      const angleDeg = rel * ARC_ANGLE_DEG;
      const angleRad = (angleDeg * Math.PI) / 180;
      const arcX = Math.sin(angleRad) * radiusPx;
      const arcY = (1 - Math.cos(angleRad)) * radiusPx;

      const p = Math.max(0, Math.min(1, openSprings[i].x));
      const curW = closedW + (openW - closedW) * p;
      const curH = closedH + (openH - closedH) * p;
      const tx = arcX * (1 - p);
      const ty = arcY * (1 - p);
      const rotZ = angleDeg * (1 - p);
      const rotY = 180 * p;
      const borderR = 12 + (20 - 12) * p;

      const otherOpen = maxOpen > 0 && p < maxOpen ? Math.min(1, Math.max(0, maxOpen - p)) : 0;
      const blurPx = otherOpen * maxBlur;
      const zIndex = p > 0.02 ? 200 + Math.round(p * 100) : Math.round(100 - Math.abs(rel) * 10);

      c.el.style.width = `${curW.toFixed(1)}px`;
      c.el.style.height = `${curH.toFixed(1)}px`;
      c.el.style.zIndex = String(zIndex);
      c.el.style.transform = `translate(-50%, -50%) translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) rotate(${rotZ.toFixed(2)}deg)`;
      c.el.style.filter = blurPx > 0.1 ? `blur(${blurPx.toFixed(2)}px)` : '';
      c.el.style.opacity = Math.abs(rel) > 4.6 && p < 0.01 ? '0' : '1';
      c.el.style.pointerEvents = maxOpen > 0.35 && p < 0.2 ? 'none' : 'auto';
      c.el.setAttribute('aria-expanded', i === activeIndex ? 'true' : 'false');

      c.inner.style.transform = `rotateY(${rotY.toFixed(2)}deg)`;
      c.inner.style.borderRadius = `${borderR.toFixed(1)}px`;
      c.back.style.padding = `${(14 * (curW / CLOSED_W)).toFixed(1)}px`;

      // Keep horizontal inner padding fixed & uniform so form inputs never shift or clip in WKWebView
      const padX = 24;
      const padTop = 22;
      c.frontTop.style.padding = `${padTop}px ${padX}px 12px`;
      if (c.frontTop.scrollLeft !== 0) c.frontTop.scrollLeft = 0;
      if (c.slotEl.scrollLeft !== 0) c.slotEl.scrollLeft = 0;
      c.qEl.style.fontSize = `${Math.max(16, curW * 0.093).toFixed(1)}px`;
      c.closeBtn.style.visibility = p > 0.5 ? 'visible' : 'hidden';
      c.closeBtn.tabIndex = i === activeIndex ? 0 : -1;
    }
  };

  const isReducedMotion = () => {
    if (typeof opts.reducedMotion === 'boolean') return opts.reducedMotion;
    return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  };

  let rafId = 0;
  let lastTs = 0;
  let inViewport = true;
  let docVisible = typeof document !== 'undefined' ? !document.hidden : true;
  let dragging = false;

  const canRunLoop = () => !destroyed && !opts.paused && inViewport && docVisible;

  const needsAnimation = () => {
    if (isReducedMotion()) return false;
    if (typeof opts.time !== 'number') return true;
    const orbitMoving = Math.abs(orbitSpring.x - targetIndex) > 0.001 || Math.abs(orbitSpring.v) > 0.001;
    if (orbitMoving) return true;
    return openSprings.some((s, i) => {
      const t = activeIndex === i ? 1 : 0;
      return Math.abs(s.x - t) > 0.001 || Math.abs(s.v) > 0.001;
    });
  };

  const stopLoop = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    lastTs = 0;
  };

  const tick = (ts) => {
    rafId = 0;
    if (!canRunLoop()) return;
    if (lastTs === 0) lastTs = ts;
    const dt = Math.min(Math.max(0, (ts - lastTs) / 1000), 0.05);
    lastTs = ts;

    const reduced = isReducedMotion();
    let layoutMoved = false;
    if (!dragging) {
      if (reduced) {
        if (orbitSpring.x !== targetIndex || orbitSpring.v !== 0) {
          orbitSpring.x = targetIndex;
          orbitSpring.v = 0;
          layoutMoved = true;
        }
      } else {
        const prevX = orbitSpring.x;
        const diff = signedWrap(targetIndex - orbitSpring.x, CARD_COUNT);
        const moving = stepSpring(orbitSpring, orbitSpring.x + diff, ORBIT_STIFFNESS, ORBIT_DAMPING, dt);
        if (moving || orbitSpring.x !== prevX) layoutMoved = true;
      }
    }

    for (let i = 0; i < CARD_COUNT; i++) {
      const t = activeIndex === i ? 1 : 0;
      if (reduced) {
        if (openSprings[i].x !== t || openSprings[i].v !== 0) {
          openSprings[i].x = t;
          openSprings[i].v = 0;
          layoutMoved = true;
        }
      } else {
        const prevX = openSprings[i].x;
        const moving = stepSpring(openSprings[i], t, OPEN_STIFFNESS, OPEN_DAMPING, dt);
        if (moving || openSprings[i].x !== prevX) layoutMoved = true;
      }
    }

    if (layoutMoved) {
      renderLayout();
    }

    if (!reduced && typeof opts.time !== 'number') {
      pixelTime += dt;
      pixelAccum += dt;
      if (pixelAccum >= PIXEL_INTERVAL_SEC) {
        pixelAccum %= PIXEL_INTERVAL_SEC;
        renderPixels(pixelTime);
      }
    }

    if (canRunLoop() && needsAnimation()) {
      rafId = requestAnimationFrame(tick);
    }
  };

  const wake = () => {
    if (destroyed) return;
    if (isReducedMotion()) {
      orbitSpring.x = targetIndex;
      orbitSpring.v = 0;
      for (let i = 0; i < CARD_COUNT; i++) {
        openSprings[i].x = activeIndex === i ? 1 : 0;
        openSprings[i].v = 0;
      }
      renderLayout();
      return;
    }
    if (!canRunLoop() || rafId) return;
    lastTs = 0;
    rafId = requestAnimationFrame(tick);
  };

  const setIndexInternal = (nextRaw, emit, immediate = false) => {
    const next = wrapMod(nextRaw, CARD_COUNT);
    const changed = next !== targetIndex;
    targetIndex = next;
    for (let i = 0; i < CARD_COUNT; i++) {
      cards[i].el.setAttribute('tabindex', i === targetIndex ? '0' : '-1');
    }
    if (immediate || isReducedMotion()) {
      orbitSpring.x = targetIndex;
      orbitSpring.v = 0;
      renderLayout();
    } else {
      wake();
    }
    if (emit && changed) {
      opts.onIndexChange?.(targetIndex);
    }
  };

  const setActiveInternal = (next, emit, immediate = false) => {
    const normalized = typeof next === 'number' ? wrapMod(next, CARD_COUNT) : null;
    const prev = activeIndex;
    activeIndex = normalized;
    if (normalized !== null) {
      lastFocusedCard = cards[normalized].el;
      if (normalized !== targetIndex) {
        setIndexInternal(normalized, emit, immediate);
      }
      const q = getQuestions()[normalized] ?? '';
      const t = opts.cardTitles?.[normalized];
      liveEl.textContent = t ? `${t}: ${q}` : q;
    } else if (prev !== null && emit) {
      liveEl.textContent = opts.locale === 'zh' ? '已收起卡片' : 'Card closed';
      if (lastFocusedCard) {
        const elToFocus = lastFocusedCard;
        requestAnimationFrame(() => {
          if (!destroyed) elToFocus.focus({ preventScroll: true });
        });
      }
    }
    if (immediate || isReducedMotion()) {
      for (let i = 0; i < CARD_COUNT; i++) {
        openSprings[i].x = activeIndex === i ? 1 : 0;
        openSprings[i].v = 0;
      }
      renderLayout();
    } else {
      wake();
    }
    if (emit && normalized !== prev) {
      opts.onActiveChange?.(activeIndex);
    }
    if (normalized !== null && emit) {
      requestAnimationFrame(() => {
        if (!destroyed && activeIndex === normalized) {
          cards[normalized].closeBtn.focus({ preventScroll: true });
        }
      });
    }
  };

  // Drag & click interactions
  let dragStartX = 0;
  let dragStartOrbit = 0;
  let dragMoved = false;
  let activePointerId = null;
  let downCardIdx = null;

  const onPointerDown = (e) => {
    if (activeIndex !== null) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const cardTarget = e.target.closest?.(`.${rootId}__card`);
    if (e.target.closest?.(`.${rootId}__nav`)) return;
    dragging = true;
    dragMoved = false;
    activePointerId = e.pointerId;
    dragStartX = e.clientX;
    dragStartOrbit = orbitSpring.x;
    downCardIdx = cardTarget ? Number(cardTarget.dataset.cardIndex) : null;
    root.setPointerCapture?.(e.pointerId);
  };

  const onPointerMove = (e) => {
    if (!dragging || e.pointerId !== activePointerId) return;
    const dx = e.clientX - dragStartX;
    if (Math.abs(dx) > 6) dragMoved = true;
    if (dragMoved) {
      const stepPx = Math.max(120, sceneW * 0.16);
      const nextOrbit = dragStartOrbit - dx / stepPx;
      orbitSpring.v = (nextOrbit - orbitSpring.x) * 32;
      orbitSpring.x = nextOrbit;
      renderLayout();
    }
  };

  const finishDrag = (e) => {
    if (!dragging || (activePointerId !== null && e.pointerId !== activePointerId)) return;
    dragging = false;
    try {
      root.releasePointerCapture?.(e.pointerId);
    } catch {
      /* ignore */
    }
    activePointerId = null;

    if (!dragMoved && downCardIdx !== null) {
      setActiveInternal(downCardIdx, true);
    } else if (dragMoved) {
      const snapped = Math.round(orbitSpring.x);
      setIndexInternal(snapped, true);
      wake();
    }
    downCardIdx = null;
  };

  const onStageClick = (e) => {
    if (activeIndex === null) return;
    const insideCard = e.target.closest?.(`.${rootId}__card`);
    if (!insideCard) {
      setActiveInternal(null, true);
      return;
    }
    const clickedIdx = Number(insideCard.dataset.cardIndex);
    if (clickedIdx !== activeIndex) return;
    // Allow interacting with custom form slot controls without collapsing the card
    if (e.target.closest?.(`.${rootId}__front-slot`)) return;
    if (e.target.closest?.(`.${rootId}__close`)) return;
    setActiveInternal(null, true);
  };

  let wheelLock = false;
  const onWheel = (e) => {
    if (activeIndex !== null) return;
    const horizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) > 4;
    const shifted = e.shiftKey && Math.abs(e.deltaY) > 4;
    if (!horizontal && !shifted) return;
    e.preventDefault();
    if (wheelLock) return;
    wheelLock = true;
    const delta = horizontal ? e.deltaX : e.deltaY;
    setIndexInternal(targetIndex + (delta > 0 ? 1 : -1), true);
    setTimeout(() => {
      wheelLock = false;
    }, 240);
  };

  const onKeyDown = (e) => {
    if (e.key === 'Escape' && activeIndex !== null) {
      e.preventDefault();
      e.stopPropagation();
      setActiveInternal(null, true);
      return;
    }
    const inSlot = e.target.closest?.(`.${rootId}__front-slot`);
    if (inSlot) return;

    if (activeIndex === null) {
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setIndexInternal(targetIndex + 1, true);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setIndexInternal(targetIndex - 1, true);
      } else if (e.key === 'Home') {
        e.preventDefault();
        setIndexInternal(0, true);
      } else if (e.key === 'End') {
        e.preventDefault();
        setIndexInternal(CARD_COUNT - 1, true);
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        setActiveInternal(targetIndex, true);
      }
    }
  };

  const onPrevClick = (e) => {
    e.stopPropagation();
    setIndexInternal(targetIndex - 1, true);
  };
  const onNextClick = (e) => {
    e.stopPropagation();
    setIndexInternal(targetIndex + 1, true);
  };

  root.addEventListener('pointerdown', onPointerDown);
  root.addEventListener('pointermove', onPointerMove);
  root.addEventListener('pointerup', finishDrag);
  root.addEventListener('pointercancel', finishDrag);
  stageEl.addEventListener('click', onStageClick);
  root.addEventListener('wheel', onWheel, { passive: false });
  root.addEventListener('keydown', onKeyDown);
  prevBtn.addEventListener('click', onPrevClick);
  nextBtn.addEventListener('click', onNextClick);

  const measure = () => {
    const rect = root.getBoundingClientRect();
    sceneW = Math.max(280, rect.width || container.clientWidth || 1200);
    sceneH = Math.max(300, rect.height || 675);
    renderLayout();
  };

  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
  ro?.observe(root);

  const io =
    typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver(
          (entries) => {
            inViewport = entries[0]?.isIntersecting ?? true;
            if (canRunLoop()) wake();
            else stopLoop();
          },
          { threshold: 0 },
        )
      : null;
  io?.observe(root);

  const onVisibility = () => {
    docVisible = !document.hidden;
    if (canRunLoop()) wake();
    else stopLoop();
  };
  document.addEventListener('visibilitychange', onVisibility);

  applyHeight();
  syncTextContent();
  measure();
  renderPixels(pixelTime);
  wake();

  return {
    update(nextOpts = {}) {
      const prevTime = opts.time;
      const prevIndex = opts.index;
      const prevActive = opts.active;
      opts = { ...opts, ...nextOpts };
      applyHeight();
      syncTextContent();
      if (typeof nextOpts.index === 'number' && nextOpts.index !== prevIndex) {
        setIndexInternal(nextOpts.index, false);
      }
      if ('active' in nextOpts && nextOpts.active !== prevActive) {
        setActiveInternal(nextOpts.active ?? null, false);
      }
      if (typeof nextOpts.time === 'number' && nextOpts.time !== prevTime) {
        pixelTime = nextOpts.time;
        renderPixels(pixelTime);
      }
      if (opts.paused) stopLoop();
      else wake();
      measure();
    },
    setIndex(idx, immediate = false) {
      setIndexInternal(idx, false, immediate);
    },
    setActive(idx, immediate = false) {
      setActiveInternal(idx, false, immediate);
    },
    next() {
      setIndexInternal(targetIndex + 1, true);
    },
    prev() {
      setIndexInternal(targetIndex - 1, true);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      stopLoop();
      ro?.disconnect();
      io?.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      root.removeEventListener('pointerdown', onPointerDown);
      root.removeEventListener('pointermove', onPointerMove);
      root.removeEventListener('pointerup', finishDrag);
      root.removeEventListener('pointercancel', finishDrag);
      stageEl.removeEventListener('click', onStageClick);
      root.removeEventListener('wheel', onWheel);
      root.removeEventListener('keydown', onKeyDown);
      prevBtn.removeEventListener('click', onPrevClick);
      nextBtn.removeEventListener('click', onNextClick);
      if (opts.onFaceSlotMount) {
        for (let i = 0; i < CARD_COUNT; i++) {
          opts.onFaceSlotMount(i, null);
        }
      }
      root.remove();
      styleEl.remove();
    },
  };
}
