import { createReducedMotionWatcher, createVisibilityGuard } from './motion-runtime';

export function clampNum(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

export function easeInOutCubic(t) {
  const x = clampNum(t, 0, 1);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

/**
 * Exact 11-path inline SVG sailing ship (viewBox 0 0 100 88).
 * Paths #2, #3, and #11 are stroke-only; the rest use fill + stroke.
 */
export const SHIP_SVG_PATHS = [
  { d: 'M7 65C29 75 66 73 93 57L92 64C72 83 32 88 14 73Z', strokeOnly: false },
  { d: 'M8 65C32 72 65 69 93 57M14 73C36 80 70 76 92 64', strokeOnly: true },
  { d: 'M29 13V71M56 3V69M79 12V64', strokeOnly: true },
  { d: 'M29 17C19 14 14 19 18 28L29 32Z', strokeOnly: false },
  { d: 'M29 34C16 28 11 38 18 47L29 51Z', strokeOnly: false },
  { d: 'M29 53C19 47 15 56 23 66L29 70Z', strokeOnly: false },
  { d: 'M56 8C46 3 39 9 42 20L56 25Z', strokeOnly: false },
  { d: 'M56 29C40 22 35 32 43 44L56 49Z', strokeOnly: false },
  { d: 'M56 51C41 44 37 54 46 65L56 69Z', strokeOnly: false },
  { d: 'M80 16Q92 30 95 48L80 56Z', strokeOnly: false },
  { d: 'M1 61L29 48M8 65L29 58M29 69L56 38M56 68L79 42M29 13L34 12V16H29M56 3H62V7H56', strokeOnly: true },
];

/**
 * Builds the vertical dashed route path curving smoothly to the right around the ship center `c`.
 * For the 1200x918 reference layout:
 * M22 58 L22 (c-54) C22 (c-30) 48 (c-30) 48 c C48 (c+30) 22 (c+30) 22 (c+54) L22 813
 */
export function buildSailingRoutePath(centerY, geom) {
  const { baseX, bendX, bendHalf, ctrlHalf, topY, bottomY, minC, maxC } = geom;
  const lo = Math.min(minC, maxC);
  const hi = Math.max(minC, maxC);
  const c = clampNum(centerY, lo, hi);
  if (bottomY - topY < bendHalf * 2 + 4) {
    return `M${baseX} ${topY.toFixed(2)} L${baseX} ${bottomY.toFixed(2)}`;
  }
  const y0 = Math.max(topY, c - bendHalf);
  const y1 = Math.max(topY, c - ctrlHalf);
  const y2 = Math.min(bottomY, c + ctrlHalf);
  const y3 = Math.min(bottomY, c + bendHalf);
  return (
    `M${baseX} ${topY.toFixed(2)} ` +
    `L${baseX} ${y0.toFixed(2)} ` +
    `C${baseX} ${y1.toFixed(2)} ${bendX} ${y1.toFixed(2)} ${bendX} ${c.toFixed(2)} ` +
    `C${bendX} ${y2.toFixed(2)} ${baseX} ${y2.toFixed(2)} ${baseX} ${y3.toFixed(2)} ` +
    `L${baseX} ${bottomY.toFixed(2)}`
  );
}

/**
 * Shared physics, steering, wave-ripple, reduced-motion, and visibility controller.
 * Used both by standalone `<SailingToc />` and ReadX's live `<ReaderSailingOutline />`.
 */
export function createSailingShipController({
  container,
  routePathEl,
  shipWrapEl,
  rippleEls,
  getScrollTop,
  getGeometry,
  reducedMotion,
}) {
  let y = 0;
  let targetY = 0;
  let velocity = 0;
  let scrollSpeed = 0;
  let prevScrollTop = getScrollTop();
  let roll = 0;
  let yaw = 0;
  let phase = 0;
  let lastTime = 0;
  let rafId = 0;
  let initialized = false;
  let destroyed = false;

  const setRipplesHidden = (hidden) => {
    for (const el of rippleEls) {
      if (!el) continue;
      if (hidden) {
        el.setAttribute('opacity', '0');
        el.style.display = 'none';
      } else {
        el.style.display = '';
      }
    }
  };

  const renderFrame = (centerY, curRoll, curYaw, showRipples) => {
    const geom = getGeometry();
    const lo = Math.min(geom.minC, geom.maxC);
    const hi = Math.max(geom.minC, geom.maxC);
    const c = clampNum(centerY, lo, hi);
    routePathEl.setAttribute('d', buildSailingRoutePath(c, geom));
    const half = geom.shipSize / 2;
    shipWrapEl.style.transform =
      `translateY(${(c - half).toFixed(2)}px) perspective(300px) rotateY(${curYaw.toFixed(2)}deg) rotateZ(${curRoll.toFixed(2)}deg)`;

    if (!showRipples) {
      setRipplesHidden(true);
      return;
    }
    setRipplesHidden(false);
    for (let i = 0; i < 2; i++) {
      const el = rippleEls[i];
      if (!el) continue;
      const p = (phase / 2.4 + i / 2) % 1;
      const rx = 24 + 42 * p;
      const ry = 6 + 13 * p;
      const sinP = Math.sin(p * Math.PI);
      const opacity = sinP * sinP * 0.24;
      el.setAttribute('rx', rx.toFixed(2));
      el.setAttribute('ry', ry.toFixed(2));
      el.setAttribute('opacity', opacity.toFixed(4));
    }
  };

  const stopLoop = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    lastTime = 0;
  };

  const snapStatic = () => {
    stopLoop();
    y = targetY;
    velocity = 0;
    scrollSpeed = 0;
    roll = 0;
    yaw = 0;
    prevScrollTop = getScrollTop();
    renderFrame(y, 0, 0, false);
  };

  const motion = createReducedMotionWatcher(reducedMotion, (isReduced) => {
    if (destroyed) return;
    if (isReduced) {
      snapStatic();
    } else {
      prevScrollTop = getScrollTop();
      lastTime = 0;
      ensureLoop();
    }
  });

  const visibility = createVisibilityGuard(container, (isVisible) => {
    if (destroyed) return;
    if (!isVisible) {
      stopLoop();
    } else if (!motion.reduced) {
      prevScrollTop = getScrollTop();
      lastTime = 0;
      ensureLoop();
    }
  });

  const tick = (now) => {
    rafId = 0;
    if (destroyed || motion.reduced || !visibility.visible) return;

    if (!lastTime) {
      lastTime = now;
      prevScrollTop = getScrollTop();
    }
    const rawDt = (now - lastTime) / 1000;
    lastTime = now;
    const dt = clampNum(rawDt > 0 ? rawDt : 1 / 60, 0.001, 0.032);

    // Semi-implicit Euler spring integration
    const diff = targetY - y;
    if (Math.abs(diff) < 0.1 && Math.abs(velocity) < 0.2) {
      y = targetY;
      velocity = 0;
    } else {
      const acc = 180 * diff - 24 * velocity;
      velocity += acc * dt;
      y += velocity * dt;
      if (Math.abs(targetY - y) < 0.1 && Math.abs(velocity) < 0.2) {
        y = targetY;
        velocity = 0;
      }
    }

    // Real-time scroll speed (steers even within the same long section)
    const curScrollTop = getScrollTop();
    const rawSpeed = clampNum((curScrollTop - prevScrollTop) / dt, -16000, 16000);
    prevScrollTop = curScrollTop;
    const speedAlpha = 1 - Math.exp(-dt * 10);
    scrollSpeed += (rawSpeed - scrollSpeed) * speedAlpha;

    // Gentle ocean phase advances only while visible
    phase += dt;

    const targetRoll =
      clampNum(velocity * 0.035 + scrollSpeed * 0.012, -20, 20) + Math.sin(phase * 1.8) * 1.4;
    const targetYaw =
      clampNum(velocity * 0.05 + scrollSpeed * 0.06, -48, 48) + Math.sin(phase * 0.9) * 3;
    const attAlpha = 1 - Math.exp(-dt * 12);
    roll += (targetRoll - roll) * attAlpha;
    yaw += (targetYaw - yaw) * attAlpha;

    const bob = Math.sin(phase * 2.2) * 0.85;
    renderFrame(y + bob, roll, yaw, true);

    rafId = requestAnimationFrame(tick);
  };

  function ensureLoop() {
    if (destroyed || motion.reduced || !visibility.visible) return;
    if (!rafId) {
      lastTime = 0;
      rafId = requestAnimationFrame(tick);
    }
  }

  return {
    setTargetY(nextY, immediate = false) {
      if (destroyed) return;
      const geom = getGeometry();
      const lo = Math.min(geom.minC, geom.maxC);
      const hi = Math.max(geom.minC, geom.maxC);
      targetY = clampNum(nextY, lo, hi);
      if (!initialized || immediate || motion.reduced) {
        initialized = true;
        y = targetY;
        velocity = 0;
        if (motion.reduced) {
          snapStatic();
          return;
        }
        renderFrame(y, roll, yaw, true);
      }
      ensureLoop();
    },
    setReducedMotion(nextOverride) {
      motion.setOverride(nextOverride);
    },
    syncNow(nextTargetY) {
      if (destroyed) return;
      if (typeof nextTargetY === 'number') {
        const geom = getGeometry();
        const lo = Math.min(geom.minC, geom.maxC);
        const hi = Math.max(geom.minC, geom.maxC);
        targetY = clampNum(nextTargetY, lo, hi);
      }
      if (!initialized || motion.reduced) {
        initialized = true;
        y = targetY;
        velocity = 0;
      }
      if (motion.reduced) {
        snapStatic();
      } else {
        renderFrame(y + Math.sin(phase * 2.2) * 0.85, roll, yaw, true);
        ensureLoop();
      }
    },
    notifyScroll() {
      if (destroyed || motion.reduced) return;
      ensureLoop();
    },
    destroy() {
      destroyed = true;
      stopLoop();
      motion.destroy();
      visibility.destroy();
    },
  };
}

export const DEFAULT_SAILING_SECTIONS = [
  {
    title: 'Acceptance of These Terms of Service',
    paragraphs: [
      'Welcome to this reading example. The document demonstrates how a quiet table of contents can help people move through a long page. The same navigation can be used for a guide, a handbook, or a collection of product notes. Read any section in the order that works for you.',
      'Each heading has a matching entry in the contents. Scroll naturally to keep reading, or choose a heading to move directly to a subject. The small sailing ship marks your current place without covering the words. The route bends gently around the ship as it moves.',
      'THIS IS DEMONSTRATION CONTENT. The paragraphs describe an example interface and do not set the terms for an account, a purchase, or a real service. Replace this copy with the document appropriate to your own product.',
    ],
  },
  {
    title: 'Access and Use of the Service',
    paragraphs: [
      'The reading surface works with a mouse, a trackpad, touch, or a keyboard. A wheel moves the article while the contents remains in place. Touch the article and swipe vertically to explore it. Focusing the reading area also makes ordinary keyboard scrolling available.',
      'Navigation stays inside this example. Choosing a heading changes the reading position and the highlighted entry. It does not open a new page, submit a form, or change any information outside the document.',
    ],
    items: [
      'Keep the text readable at the size used by the host page.',
      'Give each section a useful heading and a stable position in the contents.',
      'Let a new scroll gesture interrupt an unfinished jump.',
      'Preserve the reader’s place when the example is resized.',
    ],
  },
  {
    title: 'Privacy Notice.',
    paragraphs: [
      'This demonstration keeps its reading position in memory for the current instance. It does not send the selected heading or the scroll position to a server. Two examples placed on the same page keep separate positions.',
      'The words in this panel are sample reading material. They are separate from the privacy policy of the website that contains the example. Use the host website’s own privacy information when you need to understand its actual practices.',
    ],
  },
  {
    title: 'Who May Use the Services?',
    paragraphs: [
      'Use the example when you can manage the reading controls, understand the headings, and choose the parts of the document that are useful to you.',
    ],
  },
  {
    title: 'Conditions of Access and Use',
    paragraphs: [
      'A long document should remain easy to explore without turning its navigation into a second task. The contents gives a steady overview, while the article provides enough space for continuous reading. The moving marker adds a small amount of character to an otherwise simple page.',
      'The following examples describe the behavior of this reading surface. They are interface notes for this local demonstration, and can be adapted to the needs of another document.',
    ],
    items: [
      'Scroll the article to move between sections without changing pages or opening another view.',
      'Choose a contents entry to travel to its matching heading. The current entry becomes darker and makes room for the ship.',
      'Let the ship move along the dashed route. The route bends around the marker instead of passing through its sails.',
      'Reverse the scroll direction at any time. The marker should slow, turn, and continue toward the new position.',
      'Use the keyboard to focus a heading in the contents. Press Enter or Space to activate the focused entry.',
      'Press the arrow keys while a contents entry is focused to move focus to another entry. Home and End reach the first and last items.',
      'Keep the current section visible to assistive technology by using a current-location attribute on its navigation control.',
      'Allow direct wheel, touch, or keyboard input to interrupt a smooth jump so that the document follows the reader’s latest action.',
      'Keep the two endpoint circles and the complete route visible. Changing the marker position should not shift the surrounding layout.',
      'When the reader requests reduced motion, move directly to the chosen heading and update the marker without spring travel.',
      'Use distinct labels for repeated sections. A contents entry should make sense without requiring the reader to inspect nearby paragraphs.',
      'Do not run an idle animation forever. When the marker settles, the example should wait for the next interaction.',
      'Support more than one reading example on a page. Moving one instance must not change the others.',
      'Remove scroll listeners, observers, and pending animation frames when the example is no longer shown.',
    ],
  },
  {
    title: 'About the Services.',
    paragraphs: [
      'This example combines a document and its contents in one reading surface. The article contains paragraphs, numbered points, and headings of different lengths. Its navigation follows the current section and also lets the reader jump directly to a chosen subject.',
    ],
    items: [
      'Document layout. The contents stays to the left of the article, with a narrow dashed route beside the labels.',
      'Reading position. The active section is selected from the headings that have reached the upper part of the reading area.',
      'Marker movement. A spring carries the ship between labels. The amount and direction of its lean follow its vertical movement.',
      'Interruption. Choosing another heading replaces the current destination using the article’s actual position as the new starting point.',
      'Access is discretionary in this sample document. Its sentences exist to demonstrate line wrapping, paragraph rhythm, and a useful range of section lengths. They do not describe a financial, account, or subscription service.',
      'A reader can stop a jump with a direct scroll gesture. The example then returns to following the visible headings. The route and ship settle beside the new active label rather than continuing toward an outdated destination.',
    ],
  },
  {
    title: 'Intellectual Property Rights',
    paragraphs: [
      'A component example should distinguish its own implementation from the design that inspired it. A source link can help readers identify the designer, while the interactive demonstration explains how the local implementation behaves.',
    ],
    items: [
      'Reading content. These paragraphs are independent sample copy written for this example. They provide a realistic amount of text for scrolling without reproducing another website’s complete document.',
      'Illustration. The ship is drawn with inline vector paths. Its hull, rigging, masts, and sails remain sharp when the reading surface is scaled.',
      'Page labels. The headings make up the visible contents. Each one has a corresponding article section and can be reached through the same local navigation.',
      'Customization. Replace the words and vector drawing when applying the component to a different product. Preserve the relationship between the active heading, the marker, and the article position.',
    ],
  },
  {
    title: 'Third-Party Services',
    paragraphs: [
      'The reading demonstration does not need an external service to animate its marker. Its styles, vector drawing, and interaction code travel together with the component. The host application only needs to mount the example into an available element.',
      'If an application adds external links, keep their purpose clear and preserve normal browser behavior. A link to another page should remain distinct from a control that only changes the reading position inside this article.',
    ],
  },
  {
    title: 'Termination.',
    paragraphs: [
      'Closing the example ends its current interaction. Any pending navigation and marker travel are cancelled, and the component releases the listeners and observers it created. A newly mounted instance begins with its own independent reading state.',
      'Removing an example must not remove content or controls owned by the page around it. The reading surface stays inside the element chosen by the host application.',
    ],
  },
  {
    title: 'Indemnification',
    paragraphs: [
      'This heading is included to provide another position along a long document. The sample text is a layout fixture: its length gives the scroll interaction enough room to demonstrate changes in direction, interrupted jumps, and steady reading.',
      'Keep the distinction between a visual example and a real document clear when adapting the component. Use your own reviewed text for any page that describes actual responsibilities or obligations.',
    ],
  },
  {
    title: 'Warranty Disclaimers',
    paragraphs: [
      'THIS IS AN INTERFACE DEMONSTRATION. THE TEXT IS SAMPLE COPY FOR A READING SURFACE, WITH PARAGRAPH LENGTHS CHOSEN TO SHOW SCROLLING AND NAVIGATION. IT DOES NOT CREATE A WARRANTY OR DESCRIBE AN ACTUAL PRODUCT AGREEMENT.',
      'A reader should be able to move through the document without losing the current place. The contents keeps a consistent position while the article moves. The ship follows the active section with a short settling motion rather than stopping abruptly at every change.',
      'When applying this interaction to a real page, test both quick navigation and slow continuous scrolling. Long headings should wrap naturally, selected labels should stay readable, and the marker should remain beside the route rather than crossing through the text.',
    ],
  },
  {
    title: 'Limitation of Liability',
    paragraphs: [
      'THE PURPOSE OF THIS SECTION IS TO SHOW A LONG UPPERCASE TEXT BLOCK IN THE ARTICLE. ITS WORDS DESCRIBE A COMPONENT EXAMPLE AND ARE NOT A LIMITATION THAT APPLIES TO A REAL ACCOUNT, PURCHASE, OR SERVICE. REPLACE THE SAMPLE WITH THE DOCUMENT REQUIRED BY YOUR OWN APPLICATION.',
      'A long paragraph should still align with the surrounding text and keep a comfortable line height. Moving to another section must not change the size of the article or the width of the contents. Layout remains stable while the ship, active label, and reading position change.',
      'IF THE HOST APPLICATION CHANGES THE AVAILABLE SPACE, THE EXAMPLE RECOMPUTES ITS MEASUREMENTS. THE READER CAN THEN CONTINUE FROM THE CURRENT SECTION USING THE SAME INPUTS.',
    ],
  },
  {
    title: 'Governing Law and Forum Choice.',
    paragraphs: [
      'These are local demonstration paragraphs for a scrolling document. They do not select a jurisdiction or a forum. The heading provides a longer wrapped label in the contents, showing how the marker aligns with entries that span more than one line.',
    ],
  },
  {
    title: 'Dispute Resolution by Binding Arbitration',
    paragraphs: [
      'This section supplies a second long heading and a numbered list. It helps demonstrate a jump between distant parts of the article while keeping the surrounding navigation stationary.',
    ],
    items: [
      'Local navigation. Choosing this entry moves the article to the matching heading, updates the current-location state, and sends the ship toward the center of the wrapped label.',
      'Interruptions. A second selection begins from the actual reading position. It does not finish the old jump before responding to the new one.',
      'Keyboard access. Focus remains on the navigation control that was activated. Arrow keys move among entries, and Enter or Space starts a jump.',
      'Reduced motion. The article and marker update directly when reduced motion is requested. All headings remain reachable and the selected entry is still clearly identified.',
    ],
  },
  {
    title: 'General',
    paragraphs: [
      'The example keeps one active heading and one moving marker. Its small number of visual parts makes the relationship between reading position and navigation easy to follow. The same interaction can accompany many kinds of long-form content.',
      'Change the section labels and paragraphs together so that the contents remains an accurate map of the article.',
    ],
  },
  {
    title: 'Contact.',
    paragraphs: [
      'You have reached the last section of the local reading example. Choose another heading to travel back through the article, or scroll upward at your own pace. The ship will turn and follow the next active position.',
      'This sample does not send a message or collect contact information. Use the host website’s own contact controls when you want to reach its owner.',
    ],
  },
];

const STANDALONE_STYLE_ID = 'sailing-toc-standalone-styles';
const SVG_NS = 'http://www.w3.org/2000/svg';

function ensureStandaloneStyles() {
  if (typeof document === 'undefined' || document.getElementById(STANDALONE_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STANDALONE_STYLE_ID;
  style.textContent = `
.stoc-host{position:relative;width:100%;max-width:1200px;overflow:hidden;background:#fff;color:#222;font-family:Inter,Arial,Helvetica,sans-serif;}
.stoc-stage{position:relative;width:1200px;height:918px;transform-origin:top left;background:#fff;opacity:0;}
.stoc-stage[data-ready="true"]{opacity:1;}
.stoc-route{position:absolute;left:206px;top:0;width:64px;height:918px;pointer-events:none;overflow:visible;}
.stoc-ship-wrap{position:absolute;left:218px;top:0;width:64px;height:64px;pointer-events:none;will-change:transform;}
.stoc-ship-svg{display:block;width:64px;height:64px;overflow:visible;}
.stoc-nav{position:absolute;left:276px;top:48px;width:288px;}
.stoc-heading{margin:0 0 42px;font-size:16px;line-height:24px;font-weight:400;color:#222;}
.stoc-list{display:flex;flex-direction:column;gap:14.5px;margin:0;padding:0;list-style:none;}
.stoc-btn{display:block;width:254px;padding:0;border:0;background:transparent;text-align:left;font-family:inherit;font-size:16px;line-height:23px;font-weight:400;color:#949494;cursor:pointer;transform:translateX(0);transition:transform 320ms cubic-bezier(.22,1,.36,1),color 220ms ease;word-break:break-word;}
.stoc-btn[aria-current="location"]{color:#222;transform:translateX(28px);}
.stoc-btn:focus-visible{outline:1px solid #444;outline-offset:3px;border-radius:2px;}
.stoc-stage[data-reduced="true"] .stoc-btn{transition:none;}
.stoc-article{position:absolute;left:684px;top:0;width:516px;height:918px;padding:92px 36px 240px 0;box-sizing:border-box;overflow-y:auto;overflow-x:hidden;scrollbar-width:none;-ms-overflow-style:none;outline:none;}
.stoc-article::-webkit-scrollbar{display:none;}
.stoc-sec{width:480px;margin-bottom:72px;}
.stoc-sec:last-child{margin-bottom:0;}
.stoc-sec h2{margin:0 0 24px;font-size:32px;line-height:40px;letter-spacing:-1px;font-weight:500;color:#222;}
.stoc-sec p{margin:0 0 24px;font-size:20px;line-height:31px;color:#424242;}
.stoc-sec p:last-child{margin-bottom:0;}
.stoc-sec ol{margin:24px 0 0;padding-left:30px;font-size:20px;line-height:31px;color:#424242;}
.stoc-sec li{margin-bottom:16px;}
.stoc-sec li:last-child{margin-bottom:0;}
`;
  document.head.appendChild(style);
}

/**
 * Framework-agnostic standalone mount for the 1200x918 editorial SailingToc component.
 */
export function mountSailingToc(container, options = {}) {
  ensureStandaloneStyles();
  const sections = options.sections?.length ? options.sections : DEFAULT_SAILING_SECTIONS;
  let desiredHeight = options.height ?? 918;
  let reducedOverride = options.reducedMotion;
  let destroyed = false;

  const host = document.createElement('div');
  host.className = 'stoc-host';

  const stage = document.createElement('div');
  stage.className = 'stoc-stage';

  // Route SVG at x=206, local baseline x=22, top y=58, bottom y=813
  const routeSvg = document.createElementNS(SVG_NS, 'svg');
  routeSvg.setAttribute('class', 'stoc-route');
  routeSvg.setAttribute('viewBox', '0 0 64 918');
  routeSvg.setAttribute('aria-hidden', 'true');

  const routePath = document.createElementNS(SVG_NS, 'path');
  routePath.setAttribute('fill', 'none');
  routePath.setAttribute('stroke', '#aaa');
  routePath.setAttribute('stroke-width', '1.1');
  routePath.setAttribute('stroke-dasharray', '3 3');
  routeSvg.appendChild(routePath);

  for (const cy of [58, 813]) {
    const outer = document.createElementNS(SVG_NS, 'circle');
    outer.setAttribute('cx', '22');
    outer.setAttribute('cy', String(cy));
    outer.setAttribute('r', '3.5');
    outer.setAttribute('fill', '#fff');
    outer.setAttribute('stroke', '#aaa');
    outer.setAttribute('stroke-width', '1.1');
    const dot = document.createElementNS(SVG_NS, 'circle');
    dot.setAttribute('cx', '22');
    dot.setAttribute('cy', String(cy));
    dot.setAttribute('r', '1');
    dot.setAttribute('fill', '#aaa');
    routeSvg.appendChild(outer);
    routeSvg.appendChild(dot);
  }

  // Ship SVG (64x64, viewBox 0 0 100 88)
  const shipWrap = document.createElement('div');
  shipWrap.className = 'stoc-ship-wrap';
  shipWrap.setAttribute('aria-hidden', 'true');

  const shipSvg = document.createElementNS(SVG_NS, 'svg');
  shipSvg.setAttribute('class', 'stoc-ship-svg');
  shipSvg.setAttribute('viewBox', '0 0 100 88');

  const rippleEls = [null, null];
  for (let i = 0; i < 2; i++) {
    const el = document.createElementNS(SVG_NS, 'ellipse');
    el.setAttribute('cx', '51');
    el.setAttribute('cy', '79');
    el.setAttribute('rx', '24');
    el.setAttribute('ry', '6');
    el.setAttribute('fill', 'none');
    el.setAttribute('stroke', '#9b9b9b');
    el.setAttribute('stroke-width', '0.65');
    el.setAttribute('opacity', '0');
    shipSvg.appendChild(el);
    rippleEls[i] = el;
  }

  for (const spec of SHIP_SVG_PATHS) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', spec.d);
    p.setAttribute('fill', spec.strokeOnly ? 'none' : '#fff');
    p.setAttribute('stroke', '#454545');
    p.setAttribute('stroke-width', '1.1');
    p.setAttribute('stroke-linecap', 'round');
    p.setAttribute('stroke-linejoin', 'round');
    shipSvg.appendChild(p);
  }
  shipWrap.appendChild(shipSvg);

  // Left fixed contents nav
  const nav = document.createElement('nav');
  nav.className = 'stoc-nav';
  nav.setAttribute('aria-label', 'Table of contents');
  const heading = document.createElement('h1');
  heading.className = 'stoc-heading';
  heading.textContent = 'Contents';
  nav.appendChild(heading);

  const list = document.createElement('ul');
  list.className = 'stoc-list';
  const buttons = [];
  const sectionEls = [];

  const article = document.createElement('div');
  article.className = 'stoc-article';
  article.tabIndex = 0;
  article.setAttribute('role', 'region');
  article.setAttribute('aria-label', 'Article reading surface');

  sections.forEach((sec, idx) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'stoc-btn';
    btn.textContent = sec.title;
    li.appendChild(btn);
    list.appendChild(li);
    buttons.push(btn);

    const secEl = document.createElement('section');
    secEl.className = 'stoc-sec';
    const h2 = document.createElement('h2');
    h2.textContent = sec.title;
    secEl.appendChild(h2);
    for (const para of sec.paragraphs) {
      const p = document.createElement('p');
      p.textContent = para;
      secEl.appendChild(p);
    }
    if (sec.items?.length) {
      const ol = document.createElement('ol');
      for (const item of sec.items) {
        const oli = document.createElement('li');
        oli.textContent = item;
        ol.appendChild(oli);
      }
      secEl.appendChild(ol);
    }
    article.appendChild(secEl);
    sectionEls.push(secEl);
  });

  nav.appendChild(list);
  stage.appendChild(routeSvg);
  stage.appendChild(shipWrap);
  stage.appendChild(nav);
  stage.appendChild(article);
  host.appendChild(stage);
  container.appendChild(host);

  const geom = {
    baseX: 22,
    bendX: 48,
    bendHalf: 54,
    ctrlHalf: 30,
    topY: 58,
    bottomY: 813,
    minC: 112,
    maxC: 759,
    shipSize: 64,
  };

  let activeIndex = Math.min(3, Math.max(0, sections.length - 1));
  let jumpRaf = 0;
  let jumpLockedIndex = -1;

  const isReducedNow = () => {
    if (typeof reducedOverride === 'boolean') return reducedOverride;
    return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  };

  const buttonCenterY = (index) => {
    const btn = buttons[index];
    if (!btn) return 114;
    // Unscaled coordinate inside 1200x918 stage
    return nav.offsetTop + list.offsetTop + btn.offsetTop + btn.offsetHeight / 2;
  };

  const shipController = createSailingShipController({
    container: host,
    routePathEl: routePath,
    shipWrapEl: shipWrap,
    rippleEls,
    getScrollTop: () => article.scrollTop,
    getGeometry: () => geom,
    reducedMotion: reducedOverride,
  });

  const setActive = (index, immediate = false) => {
    activeIndex = clampNum(index, 0, sections.length - 1);
    buttons.forEach((btn, i) => {
      if (i === activeIndex) btn.setAttribute('aria-current', 'location');
      else btn.removeAttribute('aria-current');
    });
    shipController.setTargetY(buttonCenterY(activeIndex), immediate);
  };

  const cancelJump = () => {
    if (jumpRaf) {
      cancelAnimationFrame(jumpRaf);
      jumpRaf = 0;
    }
    jumpLockedIndex = -1;
  };

  const scrollToSection = (index) => {
    const secEl = sectionEls[index];
    if (!secEl) return;
    cancelJump();
    setActive(index, isReducedNow());
    const targetTop = Math.max(0, secEl.offsetTop - 92);
    if (isReducedNow()) {
      article.scrollTop = targetTop;
      return;
    }
    const startTop = article.scrollTop;
    const dist = Math.abs(targetTop - startTop);
    if (dist < 1) return;
    const durMs = clampNum(0.65 + dist / 4200, 0.65, 1.45) * 1000;
    const t0 = performance.now();
    jumpLockedIndex = index;
    const step = (now) => {
      if (destroyed || jumpLockedIndex !== index) return;
      const p = clampNum((now - t0) / durMs, 0, 1);
      article.scrollTop = startTop + (targetTop - startTop) * easeInOutCubic(p);
      shipController.notifyScroll();
      if (p < 1) {
        jumpRaf = requestAnimationFrame(step);
      } else {
        jumpRaf = 0;
        jumpLockedIndex = -1;
      }
    };
    jumpRaf = requestAnimationFrame(step);
  };

  const detectActiveFromScroll = () => {
    shipController.notifyScroll();
    if (jumpLockedIndex >= 0) return;
    const maxScroll = Math.max(0, article.scrollHeight - article.clientHeight);
    if (maxScroll > 0 && article.scrollTop >= maxScroll - 2) {
      if (activeIndex !== sections.length - 1) setActive(sections.length - 1);
      return;
    }
    const anchorY = article.scrollTop + 180;
    let found = 0;
    for (let i = 0; i < sectionEls.length; i++) {
      if (sectionEls[i].offsetTop <= anchorY) found = i;
      else break;
    }
    if (found !== activeIndex) setActive(found);
  };

  const onInterrupt = () => {
    if (jumpLockedIndex >= 0) {
      cancelJump();
      detectActiveFromScroll();
    }
  };
  const onArticleKey = (e) => {
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(e.key)) {
      onInterrupt();
    }
  };

  article.addEventListener('scroll', detectActiveFromScroll, { passive: true });
  article.addEventListener('wheel', onInterrupt, { passive: true });
  article.addEventListener('touchstart', onInterrupt, { passive: true });
  article.addEventListener('keydown', onArticleKey);

  buttons.forEach((btn, idx) => {
    btn.addEventListener('click', () => {
      scrollToSection(idx);
      btn.focus({ preventScroll: true });
    });
    btn.addEventListener('keydown', (e) => {
      let next = -1;
      if (e.key === 'ArrowDown') next = Math.min(buttons.length - 1, idx + 1);
      else if (e.key === 'ArrowUp') next = Math.max(0, idx - 1);
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = buttons.length - 1;
      if (next >= 0) {
        e.preventDefault();
        buttons[next]?.focus();
      }
    });
  });

  const applyScale = () => {
    const availW = host.clientWidth || 1200;
    const scaleW = Math.min(1, availW / 1200);
    const scaleH = Math.min(1, desiredHeight / 918);
    const scale = Math.min(scaleW, scaleH);
    stage.style.transform = `scale(${scale})`;
    host.style.height = `${Math.round(918 * scale)}px`;
    stage.setAttribute('data-reduced', isReducedNow() ? 'true' : 'false');
    shipController.syncNow(buttonCenterY(activeIndex));
  };

  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(applyScale) : null;
  ro?.observe(host);

  const boot = () => {
    if (destroyed) return;
    requestAnimationFrame(() => {
      if (destroyed) return;
      requestAnimationFrame(() => {
        if (destroyed) return;
        applyScale();
        const initialSec = sectionEls[activeIndex];
        if (initialSec) article.scrollTop = Math.max(0, initialSec.offsetTop - 92);
        setActive(activeIndex, true);
        stage.setAttribute('data-ready', 'true');
      });
    });
  };
  if (typeof document !== 'undefined' && document.fonts?.ready) {
    document.fonts.ready.then(boot, boot);
  } else {
    boot();
  }

  return {
    update(nextOpts = {}) {
      if (destroyed) return;
      if (typeof nextOpts.height === 'number') desiredHeight = nextOpts.height;
      if ('reducedMotion' in nextOpts) {
        reducedOverride = nextOpts.reducedMotion;
        shipController.setReducedMotion(reducedOverride);
      }
      applyScale();
    },
    destroy() {
      destroyed = true;
      cancelJump();
      ro?.disconnect();
      article.removeEventListener('scroll', detectActiveFromScroll);
      article.removeEventListener('wheel', onInterrupt);
      article.removeEventListener('touchstart', onInterrupt);
      article.removeEventListener('keydown', onArticleKey);
      shipController.destroy();
      host.remove();
    },
  };
}
