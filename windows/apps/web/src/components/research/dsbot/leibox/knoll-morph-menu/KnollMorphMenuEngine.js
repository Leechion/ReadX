import { createSurface } from "./motion-runtime";

/**
 * KnollMorphMenuEngine — framework-agnostic core adapted from LeiBox `knoll-morph-menu`.
 * MIT-compatible vector & spring implementation with zero remote network assets.
 */

const BUILTIN_ARTWORK = {
  home: `<svg viewBox="0 0 320 440" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid slice"><defs><linearGradient id="k-g1" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#191d24"/><stop offset="55%" stop-color="#273244"/><stop offset="100%" stop-color="#11151b"/></linearGradient><radialGradient id="k-r1" cx="72%" cy="28%" r="55%"><stop offset="0%" stop-color="#818cf8" stop-opacity="0.46"/><stop offset="100%" stop-color="#818cf8" stop-opacity="0"/></radialGradient></defs><rect width="320" height="440" fill="url(#k-g1)"/><rect width="320" height="440" fill="url(#k-r1)"/><rect x="34" y="68" width="128" height="170" rx="16" fill="none" stroke="rgba(255,255,255,0.22)" stroke-width="1.2"/><rect x="110" y="130" width="174" height="190" rx="18" fill="rgba(255,255,255,0.06)" stroke="rgba(255,255,255,0.28)" stroke-width="1.2"/><circle cx="198" cy="186" r="46" fill="rgba(129,140,248,0.26)" stroke="rgba(255,255,255,0.45)" stroke-width="1.2"/><path d="M52 290 H266" stroke="rgba(255,255,255,0.18)" stroke-dasharray="4 5"/></svg>`,
  studio: `<svg viewBox="0 0 320 440" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid slice"><defs><linearGradient id="k-g2" x1="0" y1="1" x2="1" y2="0"><stop offset="0%" stop-color="#12161c"/><stop offset="100%" stop-color="#282f3a"/></linearGradient></defs><rect width="320" height="440" fill="url(#k-g2)"/><g stroke="rgba(255,255,255,0.14)" fill="none"><circle cx="160" cy="180" r="108"/><circle cx="160" cy="180" r="76"/><circle cx="160" cy="180" r="44"/><line x1="20" y1="180" x2="300" y2="180"/><line x1="160" y1="40" x2="160" y2="320"/></g><circle cx="214" cy="126" r="10" fill="#a5b4fc"/></svg>`,
  projects: `<svg viewBox="0 0 320 440" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid slice"><defs><linearGradient id="k-g3" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#1e2430"/><stop offset="100%" stop-color="#0f1217"/></linearGradient></defs><rect width="320" height="440" fill="url(#k-g3)"/><rect x="38" y="64" width="244" height="62" rx="12" fill="rgba(255,255,255,0.08)" stroke="rgba(255,255,255,0.16)"/><rect x="38" y="142" width="244" height="62" rx="12" fill="rgba(129,140,248,0.18)" stroke="rgba(165,180,252,0.45)"/><rect x="38" y="220" width="244" height="62" rx="12" fill="rgba(255,255,255,0.06)" stroke="rgba(255,255,255,0.14)"/><circle cx="66" cy="173" r="9" fill="#818cf8"/></svg>`,
  services: `<svg viewBox="0 0 320 440" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid slice"><rect width="320" height="440" fill="#17191f"/><path d="M24 280 C90 120, 220 310, 296 96" fill="none" stroke="#818cf8" stroke-width="3" opacity="0.8"/><path d="M24 316 C110 170, 210 330, 296 150" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="1.5"/><circle cx="152" cy="202" r="24" fill="rgba(129,140,248,0.22)" stroke="#c7d2fe"/></svg>`,
  journal: `<svg viewBox="0 0 320 440" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid slice"><rect width="320" height="440" fill="#181b20"/><rect x="48" y="60" width="224" height="260" rx="14" fill="rgba(255,255,255,0.05)" stroke="rgba(255,255,255,0.16)"/><line x1="76" y1="106" x2="220" y2="106" stroke="rgba(255,255,255,0.65)" stroke-width="3" stroke-linecap="round"/><line x1="76" y1="138" x2="244" y2="138" stroke="rgba(255,255,255,0.28)" stroke-width="2" stroke-linecap="round"/><line x1="76" y1="164" x2="196" y2="164" stroke="rgba(255,255,255,0.28)" stroke-width="2" stroke-linecap="round"/><rect x="76" y="196" width="168" height="88" rx="10" fill="rgba(129,140,248,0.18)" stroke="rgba(129,140,248,0.4)"/></svg>`,
  contact: `<svg viewBox="0 0 320 440" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid slice"><rect width="320" height="440" fill="#14171c"/><polygon points="40,250 160,90 280,250" fill="rgba(129,140,248,0.16)" stroke="rgba(255,255,255,0.34)" stroke-width="1.4"/><circle cx="160" cy="188" r="22" fill="#818cf8" opacity="0.85"/><line x1="40" y1="286" x2="280" y2="286" stroke="rgba(255,255,255,0.2)"/></svg>`,
};

const DEFAULT_ITEMS = [
  { key: "home", label: "Home", desc: "Start here and see what we do", svgArtwork: BUILTIN_ARTWORK.home },
  { key: "studio", label: "Studio", desc: "Get to know our studio and practice", svgArtwork: BUILTIN_ARTWORK.studio },
  { key: "projects", label: "Projects", desc: "Selected work built with care", svgArtwork: BUILTIN_ARTWORK.projects },
  { key: "services", label: "Services", desc: "Strategy design and motion systems", svgArtwork: BUILTIN_ARTWORK.services },
  { key: "journal", label: "Journal", desc: "Notes on craft and visual systems", svgArtwork: BUILTIN_ARTWORK.journal },
  { key: "contact", label: "Contact", desc: "Tell us about your site and your plans", svgArtwork: BUILTIN_ARTWORK.contact },
];

const DEFAULT_LEGAL = [
  { key: "privacy", label: "Privacy Policy" },
  { key: "terms", label: "Terms & Conditions" },
];

const KNOLL_CSS = `
:root {
  --bg-sky: #707574;
  --shell-bg: #1b1d1d;
  --shell-border: rgba(255, 255, 255, 0.14);
  --panel-bg: #303030;
  --panel-bg-hover: #3d3d3d;
  --preview-bg: #101010;
  --text-primary: #f5f5f5;
  --text-muted: #9a9a9a;
  --text-dim: #9a9a9a;
  --watermark: rgba(255, 255, 255, 0.24);
  --copyright: #a0a0a0;
  --outer-radius: 18px;
  --inner-radius: 11px;
  --shell-pad: 9px;
  --ease-text: cubic-bezier(0.22, 1, 0.36, 1);
}
.stage {
  position: relative;
  width: 100%;
  height: var(--motion-height, 540px);
  min-height: 480px;
  container-type: inline-size;
  font-family: Inter, system-ui, -apple-system, sans-serif;
  -webkit-font-smoothing: antialiased;
  user-select: none;
  background: radial-gradient(120% 90% at 50% 0%, #767b7a 0%, #707574 58%, #696e6d 100%);
}
.menu-anchor {
  position: absolute;
  top: 23px;
  left: clamp(12px, 4cqi, 42px);
  z-index: 50;
  --brand-width: 118;
  --menu-height: 436;
  --preview-height: 436;
}
.morph-shell {
  position: relative;
  display: flex;
  align-items: stretch;
  width: 188px;
  height: 70px;
  padding: var(--shell-pad);
  border-radius: var(--outer-radius);
  background-color: var(--shell-bg);
  border: 1px solid var(--shell-border);
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.14);
  overflow: hidden;
  will-change: width, height;
}
.brand-col {
  flex: 0 0 calc(var(--brand-width) * 1px);
  display: flex;
  align-items: flex-start;
  padding: 13px 0 0 11px;
}
.brand-link {
  display: inline-flex;
  align-items: baseline;
  color: var(--text-primary);
  font-size: 20px;
  font-weight: 400;
  letter-spacing: -0.025em;
  line-height: 1.2;
  cursor: pointer;
  background: none;
  border: none;
  padding: 0;
  font-family: inherit;
}
.nav-surface {
  position: relative;
  flex: 0 0 auto;
  width: 50px;
  height: 50px;
  border-radius: var(--inner-radius);
  background-color: var(--panel-bg);
  overflow: hidden;
  display: flex;
  flex-direction: column;
  transition: background-color 240ms ease;
  will-change: width, height;
}
.nav-surface.is-hover-bg {
  background-color: var(--panel-bg-hover);
}
.menu-toggle {
  position: relative;
  flex: 0 0 50px;
  width: 100%;
  height: 50px;
  display: flex;
  align-items: center;
  background: transparent;
  border: none;
  color: var(--text-primary);
  font-family: inherit;
  cursor: pointer;
  outline: none;
}
.menu-toggle:focus-visible {
  box-shadow: inset 0 0 0 1.5px rgba(255, 255, 255, 0.5);
  border-radius: var(--inner-radius);
}
.toggle-label {
  position: absolute;
  left: 22px;
  top: 50%;
  font-size: 19px;
  font-weight: 400;
  letter-spacing: -0.02em;
  color: var(--text-primary);
  opacity: 0;
  transform: translate3d(-8px, -50%, 0);
  pointer-events: none;
  white-space: nowrap;
  will-change: transform, opacity;
  transition: color 220ms ease;
}
.morph-shell.is-expanded-ui .toggle-label {
  color: var(--text-muted);
  font-size: 18px;
}
.toggle-icon-wrap {
  position: absolute;
  left: 0;
  top: 0;
  width: 50px;
  height: 50px;
  display: flex;
  align-items: center;
  justify-content: center;
  will-change: transform;
  pointer-events: none;
}
.toggle-icon {
  position: relative;
  width: 14px;
  height: 14px;
  display: block;
  color: var(--text-primary);
  will-change: transform;
  transition: color 220ms ease;
}
.morph-shell.is-expanded-ui .toggle-icon { color: var(--text-muted); }
.morph-shell.is-expanded-ui .menu-toggle:hover .toggle-label,
.morph-shell.is-expanded-ui .menu-toggle:hover .toggle-icon { color: var(--text-primary); }
.toggle-icon::before, .toggle-icon::after {
  content: "";
  position: absolute;
  top: 50%;
  left: 50%;
  width: 12px;
  height: 1.5px;
  border-radius: 1px;
  background: currentColor;
  transform: translate(-50%, -50%);
}
.toggle-icon::after { transform: translate(-50%, -50%) rotate(90deg); }
.nav-body {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  padding: 6px 22px 22px 22px;
  opacity: 0;
  transform: translate3d(0, 10px, 0);
  pointer-events: none;
  will-change: transform, opacity;
}
.nav-body.is-interactive { pointer-events: auto; }
.nav-list {
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
}
.nav-item-btn {
  display: block;
  width: 100%;
  text-align: left;
  background: none;
  border: none;
  padding: 4px 0;
  font-family: inherit;
  font-size: 22px;
  font-weight: 400;
  line-height: 1.42;
  letter-spacing: -0.02em;
  color: var(--text-primary);
  cursor: pointer;
  transition: color 240ms var(--ease-text);
}
.nav-list.has-hover .nav-item-btn { color: var(--text-dim); }
.nav-list.has-hover .nav-item-btn.is-hovered { color: #ffffff; }
.nav-item-btn:focus-visible {
  outline: 1.5px solid rgba(255, 255, 255, 0.5);
  outline-offset: 2px;
  border-radius: 4px;
}
.legal-links { display: flex; flex-direction: column; gap: 4px; padding-top: 16px; }
.legal-btn {
  display: inline-block;
  width: fit-content;
  background: none;
  border: none;
  padding: 1px 0;
  font-family: inherit;
  font-size: 13.5px;
  color: var(--text-muted);
  cursor: pointer;
  transition: color 180ms ease;
}
.legal-btn:hover, .legal-btn:focus-visible { color: var(--text-primary); }
.preview-panel {
  position: relative;
  flex: 0 0 auto;
  width: 0;
  height: calc(var(--preview-height) * 1px);
  margin-left: 0;
  border-radius: var(--inner-radius);
  background-color: var(--preview-bg);
  overflow: hidden;
  opacity: 0;
  will-change: width, margin-left, opacity;
}
.preview-default {
  position: absolute;
  inset: 0;
  width: var(--preview-content-width, 291px);
  height: calc(var(--preview-height) * 1px);
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  padding: 12px 18px 18px 18px;
  background-color: var(--preview-bg);
  z-index: 1;
}
.preview-watermark {
  font-size: 46px;
  font-weight: 400;
  letter-spacing: -0.035em;
  line-height: 1.05;
  color: var(--watermark);
  white-space: nowrap;
}
.preview-copyright {
  font-size: 13.5px;
  line-height: 1.42;
  letter-spacing: -0.01em;
  color: var(--copyright);
  white-space: nowrap;
}
.preview-cards {
  position: absolute;
  inset: 0;
  width: var(--preview-content-width, 291px);
  height: calc(var(--preview-height) * 1px);
  z-index: 2;
  pointer-events: none;
}
.preview-card {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  border-radius: var(--inner-radius);
  overflow: hidden;
  transform: translate3d(0, 102%, 0);
  will-change: transform;
  background-color: #161616;
}
.preview-card-art {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  transform: scale(1.06);
  will-change: transform;
}
.preview-card-art svg {
  width: 100%;
  height: 100%;
  display: block;
}
.preview-card::after {
  content: "";
  position: absolute;
  inset: 0;
  background: linear-gradient(to top, rgba(8,9,10,0.86) 0%, rgba(8,9,10,0.48) 32%, rgba(8,9,10,0.08) 58%, rgba(8,9,10,0) 100%);
  pointer-events: none;
}
.card-caption {
  position: absolute;
  left: 16px;
  right: 16px;
  bottom: 16px;
  z-index: 3;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.card-kicker {
  font-size: 14.5px;
  line-height: 1.3;
  color: rgba(255, 255, 255, 0.56);
  opacity: 0;
  transform: translate3d(0, 6px, 0);
  filter: blur(2.5px);
  transition: opacity 340ms var(--ease-text), transform 400ms var(--ease-text), filter 340ms ease;
}
.preview-card.is-text-on .card-kicker {
  opacity: 1;
  transform: translate3d(0, 0, 0);
  filter: blur(0);
  transition-delay: 80ms;
}
.card-desc {
  font-size: 17px;
  line-height: 1.32;
  letter-spacing: -0.02em;
  color: #f7f7f7;
}
.card-desc .word {
  display: inline-block;
  opacity: 0;
  transform: translate3d(0, 7px, 0);
  filter: blur(3px);
  transition: opacity 340ms var(--ease-text), transform 420ms var(--ease-text), filter 340ms ease;
  margin-right: 0.26em;
}
.preview-card.is-text-on .card-desc .word {
  opacity: 1;
  transform: translate3d(0, 0, 0);
  filter: blur(0);
}
.nav-toast {
  position: absolute;
  left: clamp(12px, 4cqi, 42px);
  bottom: 14px;
  max-width: calc(100% - 24px);
  z-index: 60;
  padding: 10px 16px;
  border-radius: 12px;
  background: rgba(27, 29, 29, 0.92);
  border: 1px solid rgba(255, 255, 255, 0.14);
  color: var(--text-primary);
  font-size: 13.5px;
  backdrop-filter: blur(8px);
  opacity: 0;
  transform: translate3d(0, 10px, 0);
  pointer-events: none;
  transition: opacity 240ms ease, transform 300ms var(--ease-text);
}
.nav-toast.is-visible { opacity: 1; transform: translate3d(0, 0, 0); }
.brand-link:focus-visible, .legal-btn:focus-visible {
  outline: 2px solid #bdbdbd;
  outline-offset: 3px;
  border-radius: 3px;
}
@container (max-width: 670px) {
  .menu-anchor { top: 14px; --brand-width: 82; --menu-height: 330; --preview-height: 140; }
  .brand-col { padding-left: 4px; }
  .nav-body { padding: 3px 12px 0; }
  .nav-list { gap: 0; }
  .nav-item-btn { min-height: 36px; padding: 0; font-size: 17px; }
  .legal-links { gap: 0; padding-top: 8px; }
  .legal-btn { min-height: 26px; }
  .preview-panel { position: absolute; left: 9px; margin-left: 0; }
  .preview-watermark { font-size: 34px; }
  .preview-copyright { font-size: 12px; }
  .card-caption { left: 12px; right: 12px; bottom: 12px; }
  .card-desc { font-size: 15px; }
}
:host([data-reduced-motion=true]) .card-desc .word { transition-delay: 0s !important; }
`;

const KNOLL_MARKUP = `
<div class="stage">
  <nav class="menu-anchor" aria-label="Knoll navigation">
    <div class="morph-shell" data-ref="morphShell" data-state="collapsed">
      <div class="brand-col">
        <button type="button" class="brand-link" data-ref="brandBtn">Knoll®</button>
      </div>
      <div class="nav-surface" data-ref="navSurface">
        <button type="button" class="menu-toggle" data-ref="menuToggle" aria-expanded="false" aria-label="Toggle navigation menu">
          <span class="toggle-label" data-ref="toggleLabel">Menu</span>
          <span class="toggle-icon-wrap" data-ref="toggleIconWrap" aria-hidden="true">
            <span class="toggle-icon" data-ref="toggleIcon"></span>
          </span>
        </button>
        <div class="nav-body" data-ref="navBody" aria-hidden="true" inert>
          <ul class="nav-list" data-ref="navList" role="list"></ul>
          <div class="legal-links" data-ref="legalLinks"></div>
        </div>
      </div>
      <div class="preview-panel" data-ref="previewPanel" aria-hidden="true">
        <div class="preview-default">
          <div class="preview-watermark" data-ref="watermark">Knoll©</div>
          <div class="preview-copyright">© 2026 Knoll.<br />All Rights Reserved.</div>
        </div>
        <div class="preview-cards" data-ref="previewCards"></div>
      </div>
    </div>
  </nav>
  <div class="nav-toast" data-ref="navToast" role="status" aria-live="polite"></div>
</div>
`;

export function mountKnollMorphMenu(target, initialOptions = {}) {
  let opts = {
    brand: "Knoll®",
    toggleLabel: "Menu",
    items: DEFAULT_ITEMS,
    legalItems: DEFAULT_LEGAL,
    ...initialOptions,
  };
  const surface = createSurface(
    target,
    { markup: KNOLL_MARKUP, css: KNOLL_CSS, width: 720, height: opts.height ?? 540, responsive: true },
    opts,
  );
  const { root, on, reduced, requestAnimationFrame: requestFrame, cancelAnimationFrame: cancelFrame, setTimeout, clearTimeout, ResizeObserver } = surface;
  const view = target.ownerDocument.defaultView;
  const ref = (name) => root.querySelector(`[data-ref="${name}"]`);

  const shell = ref("morphShell");
  const anchor = shell.parentElement;
  const stage = anchor.parentElement;
  const brandBtn = ref("brandBtn");
  const navSurface = ref("navSurface");
  const toggle = ref("menuToggle");
  const labelEl = ref("toggleLabel");
  const iconWrap = ref("toggleIconWrap");
  const icon = ref("toggleIcon");
  const body = ref("navBody");
  const list = ref("navList");
  const legalLinks = ref("legalLinks");
  const watermark = ref("watermark");
  const panel = ref("previewPanel");
  const cards = ref("previewCards");
  const toast = ref("navToast");

  const spring = (value, stiffness, damping) => ({ value, target: value, velocity: 0, stiffness, damping });
  const navWidth = spring(50, 320, 36);
  const navHeight = spring(50, 320, 36);
  const panelProgress = spring(0, 320, 36);
  const labelProgress = spring(0, 340, 36);
  const bodyProgress = spring(0, 280, 32);
  const iconX = spring(0, 320, 36);
  const iconAngle = spring(0, 300, 32);
  const baseSprings = [navWidth, navHeight, panelProgress, labelProgress, bodyProgress, iconX, iconAngle];
  const cardData = new Map();
  let springs = [...baseSprings];
  let buttons = [];

  let layout;
  let state = "collapsed";
  let overToggle = false;
  let pointerItem = null;
  let touchItem = null;
  let activeItem = null;
  let layer = 0;
  let stageTimer;
  let toastTimer;
  let frame = null;
  let lastTime = 0;

  function buildItems() {
    const items = opts.items?.length ? opts.items : DEFAULT_ITEMS;
    const legal = opts.legalItems?.length ? opts.legalItems : DEFAULT_LEGAL;
    brandBtn.textContent = opts.brand || "Knoll®";
    watermark.textContent = (opts.brand || "Knoll").replace(/®$/, "") + "©";
    labelEl.textContent = opts.toggleLabel || "Menu";

    list.innerHTML = "";
    cards.innerHTML = "";
    cardData.clear();
    springs = [...baseSprings];
    buttons = [];

    for (const item of items) {
      const li = surface.document.createElement("li");
      const btn = surface.document.createElement("button");
      btn.type = "button";
      btn.className = "nav-item-btn";
      btn.dataset.key = item.key;
      btn.textContent = item.label;
      btn.setAttribute("aria-description", item.desc);
      li.appendChild(btn);
      list.appendChild(li);
      buttons.push(btn);

      const card = surface.document.createElement("div");
      card.className = "preview-card";
      card.dataset.key = item.key;
      const art = surface.document.createElement("div");
      art.className = "preview-card-art";
      art.innerHTML = item.svgArtwork || BUILTIN_ARTWORK[item.key] || BUILTIN_ARTWORK.home;

      const caption = surface.document.createElement("div");
      caption.className = "card-caption";
      const kicker = surface.document.createElement("div");
      kicker.className = "card-kicker";
      kicker.textContent = item.kicker || item.label;
      const description = surface.document.createElement("div");
      description.className = "card-desc";
      for (const [idx, word] of item.desc.split(" ").entries()) {
        const span = surface.document.createElement("span");
        span.className = "word";
        span.textContent = word;
        span.style.transitionDelay = (115 + idx * 62) + "ms";
        description.appendChild(span);
      }
      caption.append(kicker, description);
      card.append(art, caption);
      cards.appendChild(card);

      const position = spring(102, 260, 32);
      springs.push(position);
      cardData.set(item.key, { card, art, position, item });

      btn.addEventListener("pointerenter", (ev) => {
        if (ev.pointerType === "touch") return;
        pointerItem = item.key;
        preview(item.key);
      });
      btn.addEventListener("focus", () => {
        if (btn.matches(":focus-visible")) preview(item.key);
      });
      btn.addEventListener("click", (ev) => {
        if (ev.pointerType === "touch" && touchItem !== item.key) {
          touchItem = item.key;
          preview(item.key);
        } else {
          opts.onSelect?.(item);
          closeMenu();
          showToast(`${item.label} — ${item.desc}`);
        }
      });
    }

    legalLinks.innerHTML = "";
    for (const lItem of legal) {
      const lBtn = surface.document.createElement("button");
      lBtn.type = "button";
      lBtn.className = "legal-btn";
      lBtn.textContent = lItem.label;
      lBtn.addEventListener("click", () => {
        opts.onLegalClick?.(lItem);
        closeMenu();
        showToast(lItem.label);
      });
      legalLinks.appendChild(lBtn);
    }
  }

  function render() {
    if (!layout) return;
    const { brand, previewWidth, previewHeight, stacked } = layout;
    const w = Math.max(50, navWidth.value);
    const h = Math.max(50, navHeight.value);
    const p = Math.max(0, Math.min(1, panelProgress.value));
    const sideWidth = previewWidth * p;
    const gap = 9 * Math.min(1, sideWidth / 24);
    shell.style.width = brand + w + 20 + (stacked ? 0 : sideWidth + gap) + "px";
    shell.style.height = h + 20 + (stacked ? (previewHeight + 9) * p : 0) + "px";
    navSurface.style.width = w + "px";
    navSurface.style.height = h + "px";
    panel.style.width = (stacked ? previewWidth : sideWidth) + "px";
    panel.style.top = stacked ? h + 18 + "px" : "";
    panel.style.marginLeft = stacked ? "0px" : gap + "px";
    panel.style.opacity = String(Math.min(1, p * 1.6));
    panel.style.setProperty("--preview-content-width", previewWidth + "px");

    labelEl.style.opacity = String(labelProgress.value);
    labelEl.style.transform = `translate3d(${-8 * (1 - labelProgress.value)}px, -50%, 0)`;
    iconWrap.style.transform = `translate3d(${iconX.value}px, 0, 0)`;
    icon.style.transform = `rotate(${iconAngle.value}deg)`;
    body.style.opacity = String(bodyProgress.value);
    body.style.transform = `translate3d(0, ${10 * (1 - bodyProgress.value)}px, 0)`;

    for (const [key, { card, art, position }] of cardData) {
      if (activeItem && activeItem !== key && position.target === 0 && cardData.get(activeItem).position.value < 0.6) {
        position.value = position.target = 102;
        position.velocity = 0;
      }
      card.style.transform = `translate3d(0, ${position.value}%, 0)`;
      art.style.transform = `scale(${1 + 0.055 * Math.max(0, Math.min(1, position.value / 102))})`;
    }
  }

  function animate(immediate = false) {
    if (immediate || reduced()) {
      if (frame !== null) cancelFrame(frame);
      frame = null;
      for (const item of springs) {
        item.value = item.target;
        item.velocity = 0;
      }
      render();
    } else if (frame === null) {
      lastTime = view.performance.now();
      frame = requestFrame(tick);
    }
  }

  function tick(now) {
    frame = null;
    if (reduced()) {
      animate(true);
      return;
    }
    const elapsed = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
    const steps = Math.ceil(elapsed / 0.008);
    const dt = elapsed / steps;
    lastTime = now;
    let moving = false;
    for (const item of springs) {
      for (let i = 0; i < steps; i++) {
        const force = item.stiffness * (item.target - item.value) - item.damping * item.velocity;
        item.velocity += force * dt;
        item.value += item.velocity * dt;
      }
      if (Math.abs(item.target - item.value) < 0.04 && Math.abs(item.velocity) < 0.08) {
        item.value = item.target;
        item.velocity = 0;
      } else {
        moving = true;
      }
    }
    render();
    if (moving) frame = requestFrame(tick);
  }

  function applyTargets(immediate = false) {
    if (!layout) return;
    const expanded = state !== "collapsed";
    const hint = !expanded && (overToggle || toggle.matches(":focus-visible"));
    shell.dataset.state = state;
    shell.classList.toggle("is-expanded-ui", expanded);
    navSurface.classList.toggle("is-hover-bg", hint);
    navWidth.target = expanded ? layout.width : hint ? 143 : 50;
    navHeight.target = expanded ? layout.height : 50;
    panelProgress.target = Number(state === "open");
    labelProgress.target = Number(expanded || hint);
    bodyProgress.target = Number(expanded);
    iconX.target = expanded ? 76 : hint ? 93 : 0;
    iconAngle.target = expanded ? 45 : 0;
    animate(immediate);
  }

  function measure() {
    const style = view.getComputedStyle(anchor);
    const brand = Number(style.getPropertyValue("--brand-width")) || 118;
    const height = Number(style.getPropertyValue("--menu-height")) || 436;
    const previewHeight = Number(style.getPropertyValue("--preview-height")) || 436;
    const stacked = height !== previewHeight;
    const available = stage.clientWidth - 2 * anchor.offsetLeft - 20;
    const width = Math.max(50, Math.min(271, available - brand));
    const previewWidth = stacked ? brand + width : Math.min(291, available - brand - width - 9);
    if (layout?.width === width && layout.height === height && layout.previewWidth === previewWidth) return;
    layout = { brand, width, height, previewWidth, previewHeight, stacked };
    applyTargets(true);
  }

  function preview(key) {
    if (state !== "open" || activeItem === key) return;
    activeItem = key;
    opts.onPreviewChange?.(key ?? null);
    list.classList.toggle("has-hover", Boolean(key));
    for (const btn of buttons) btn.classList.toggle("is-hovered", btn.dataset.key === key);
    for (const [id, { card, position }] of cardData) {
      const active = id === key;
      card.classList.toggle("is-text-on", active);
      if (active) {
        card.style.zIndex = String(++layer);
        position.target = 0;
      } else if (!key) {
        position.target = 102;
      }
    }
    animate();
  }

  function focusedItem() {
    const focused = root.activeElement;
    return focused?.matches(".nav-item-btn:focus-visible") ? focused.dataset.key : null;
  }

  function openMenu() {
    clearTimeout(stageTimer);
    state = "opening-v";
    opts.onOpenChange?.(true);
    toggle.setAttribute("aria-expanded", "true");
    body.setAttribute("aria-hidden", "false");
    body.inert = false;
    body.classList.add("is-interactive");
    applyTargets();
    const showPanel = () => {
      state = "open";
      applyTargets();
      preview(touchItem ?? pointerItem ?? opts.activeKey ?? focusedItem());
    };
    if (reduced()) showPanel();
    else stageTimer = setTimeout(showPanel, 460);
  }

  function closeMenu() {
    if (state === "collapsed" || state === "closing-h") return;
    clearTimeout(stageTimer);
    if (body.contains(root.activeElement)) toggle.focus();
    toggle.setAttribute("aria-expanded", "false");
    body.setAttribute("aria-hidden", "true");
    body.inert = true;
    body.classList.remove("is-interactive");
    preview(null);
    pointerItem = touchItem = null;
    const finish = () => {
      state = "collapsed";
      opts.onOpenChange?.(false);
      applyTargets();
    };
    if (state === "open" && !reduced()) {
      state = "closing-h";
      applyTargets();
      stageTimer = setTimeout(finish, 360);
    } else {
      finish();
    }
  }

  function showToast(message) {
    toast.textContent = message;
    toast.classList.add("is-visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("is-visible"), 2200);
  }

  on(navSurface, "pointerenter", (ev) => {
    if (ev.pointerType === "touch") return;
    overToggle = true;
    if (state === "collapsed") applyTargets();
  });
  on(navSurface, "pointerleave", () => {
    overToggle = false;
    if (state === "collapsed") applyTargets();
  });
  for (const type of ["focus", "blur"]) {
    on(toggle, type, () => {
      if (state === "collapsed") applyTargets();
    });
  }
  on(toggle, "click", () => {
    if (state === "collapsed" || state === "closing-h") openMenu();
    else closeMenu();
  });
  on(list, "pointerleave", (ev) => {
    if (ev.pointerType === "touch") return;
    pointerItem = null;
    preview(focusedItem());
  });
  on(list, "focusout", (ev) => {
    if (!list.contains(ev.relatedTarget)) preview(touchItem ?? pointerItem);
  });
  on(brandBtn, "click", () => {
    opts.onBrandClick?.();
    closeMenu();
    showToast(`${opts.brand || "Knoll®"}`);
  });
  on(target.ownerDocument, "click", (ev) => {
    if (!ev.composedPath().includes(shell)) closeMenu();
  });
  on(target.ownerDocument, "keydown", (ev) => {
    if (ev.key === "Escape" && ev.composedPath().includes(shell) && !body.inert) {
      closeMenu();
      toggle.focus();
    }
  });

  const ro = new ResizeObserver(measure);
  ro.observe(stage);
  const mq = surface.matchMedia("(prefers-reduced-motion: reduce)");
  mq.addEventListener("change", () => {
    if (reduced()) animate(true);
  });

  buildItems();
  measure();
  if (opts.open || opts.defaultOpen) openMenu();

  return {
    ...surface.controller,
    open: openMenu,
    close: closeMenu,
    toggle: () => (state === "collapsed" || state === "closing-h" ? openMenu() : closeMenu()),
    getState: () => ({ state, activeKey: activeItem }),
    update(next = {}) {
      const itemsChanged = next.items !== undefined && next.items !== opts.items;
      const openChanged = next.open !== undefined && next.open !== opts.open;
      opts = { ...opts, ...next };
      surface.controller.update(next);
      if (itemsChanged || next.brand !== undefined || next.toggleLabel !== undefined) buildItems();
      if (openChanged) {
        if (next.open) openMenu();
        else closeMenu();
      }
      if (reduced()) animate(true);
    },
  };
}
