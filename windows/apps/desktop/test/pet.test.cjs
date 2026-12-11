const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

function loadPetModule(t, opts = {}) {
  const origLoad = Module._load;
  let hookStarts = 0;
  let hookStops = 0;
  const listeners = new Map();
  const hostEvents = [];
  let cursor = { x: 200, y: 200 };
  let displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }];
  let winBounds = { x: 100, y: 100, width: 192, height: 208 };
  let trustedAccessibility = opts.trustedAccessibility ?? true;
  const fakeWindow = {
    setAlwaysOnTop() {},
    setVisibleOnAllWorkspaces() {},
    setMenu() {},
    setIgnoreMouseEvents() {},
    on() {},
    once() {},
    loadURL: () => Promise.resolve(),
    isVisible: () => true,
    isDestroyed: () => false,
    setBounds(b) { winBounds = { ...winBounds, ...b }; },
    setPosition(x, y) { winBounds = { ...winBounds, x, y }; },
    getBounds: () => ({ ...winBounds }),
    showInactive() {},
    focus() {},
    destroy() {},
    webContents: { send(_ch, ev) { hostEvents.push(ev); }, on() {} },
  };
  const ipcHandlers = new Map();
  const ipcListeners = new Map();
  let menuPopups = 0;
  const fakeElectron = {
    BrowserWindow: function () { return fakeWindow; },
    clipboard: { readText: () => 'https://arxiv.org/abs/2401.00001' },
    Menu: {
      buildFromTemplate: () => ({ popup() { menuPopups++; } }),
    },
    ipcMain: {
      handle(ch, fn) { ipcHandlers.set(ch, fn); },
      removeHandler(ch) { ipcHandlers.delete(ch); },
      on(ch, fn) { ipcListeners.set(ch, fn); },
      removeListener(ch) { ipcListeners.delete(ch); },
    },
    screen: {
      getCursorScreenPoint: () => ({ ...cursor }),
      getPrimaryDisplay: () => displays[0],
      getAllDisplays: () => displays,
    },
    systemPreferences: { isTrustedAccessibilityClient: () => trustedAccessibility },
  };
  const fakeUiohook = {
    UiohookKey: { Alt: 56, AltRight: 3640, Ctrl: 29, CtrlRight: 3613, Shift: 42, ShiftRight: 54, Meta: 3675, MetaRight: 3676 },
    uIOhook: {
      on(ev, fn) { listeners.set(ev, fn); },
      removeListener(ev) { listeners.delete(ev); },
      start() { hookStarts++; },
      stop() { hookStops++; },
    },
  };
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    if (request === 'uiohook-napi') return fakeUiohook;
    return origLoad.apply(this, arguments);
  };
  t.after(() => { Module._load = origLoad; });
  delete require.cache[require.resolve('../dist/hook-manager.js')];
  delete require.cache[require.resolve('../dist/pet.js')];
  const petMod = require('../dist/pet.js');
  return {
    petMod,
    listeners,
    hostEvents,
    ipcHandlers,
    setCursor: (next) => { cursor = { ...next }; },
    setDisplays: (next) => { displays = next.map((workArea) => ({ workArea })); },
    setTrustedAccessibility: (next) => { trustedAccessibility = Boolean(next); },
    getBounds: () => ({ ...winBounds }),
    stats: () => ({ hookStarts, hookStops, menuPopups, ipcHandlers: ipcHandlers.size, ipcListeners: ipcListeners.size }),
  };
}

test('clampPetPosition enforces screen bounds while allowing edge-peek margins', t => {
  const { petMod } = loadPetModule(t);
  const { clampPetPosition } = petMod;
  const displays = [{ x: 0, y: 0, width: 1920, height: 1080 }];

  const normal = clampPetPosition(1000, 600, 280, 300, displays);
  assert.deepEqual(normal, { x: 1000, y: 600, peekEdge: 'none' });

  const leftPeek = clampPetPosition(-300, 300, 280, 300, displays);
  assert.equal(leftPeek.x, -67);
  assert.equal(leftPeek.peekEdge, 'left');

  const rightPeek = clampPetPosition(2500, 300, 280, 300, displays);
  assert.equal(rightPeek.x, 1920 - 280 + 67);
  assert.equal(rightPeek.peekEdge, 'right');

  const topClamp = clampPetPosition(400, -200, 280, 300, displays);
  assert.equal(topClamp.y, -42);

  const bottomClamp = clampPetPosition(400, 1200, 280, 300, displays);
  assert.equal(bottomClamp.y, 1080 - 168);

  // Mismatched / DPI-gapped dual monitors must never strand the pet in dead void below the shorter display.
  const dualDisplays = [
    { x: 0, y: 0, width: 2048, height: 1152 },
    { x: 2560, y: 0, width: 1440, height: 2560 },
  ];
  const recovered = clampPetPosition(1920, 2467, 154, 166, dualDisplays);
  assert.ok(recovered.x >= 2560 - Math.round(154 * 0.24));
  assert.ok(recovered.y <= 2560 - Math.round(166 * 0.56));
});

test('clampPetScale, petWindowDimensions, normalizeSkin and target validation work properly', t => {
  const { petMod } = loadPetModule(t);
  assert.equal(petMod.clampPetScale(0.2), 0.55);
  assert.equal(petMod.clampPetScale(2.5), 1.4);
  assert.equal(petMod.clampPetScale(Number.NaN), 1);
  assert.deepEqual(petMod.petWindowDimensions(1.2), { width: 230, height: 250 });
  assert.equal(petMod.normalizeSkin('qwen'), 'kuro');
  assert.equal(petMod.normalizeSkin('mochi'), 'mochi');
  assert.equal(petMod.normalizeSkin('ggbond'), 'ggbond');
  assert.equal(petMod.normalizeSkin('naiwa'), 'naiwa');
  assert.equal(petMod.normalizeSkin('unknown'), 'kuro');

  assert.equal(petMod.isValidPetNavigateTarget({ kind: 'screen', screen: 'latex' }), true);
  assert.equal(petMod.isValidPetNavigateTarget({ kind: 'document', key: 'doc-1' }), true);
  assert.equal(petMod.isValidPetNavigateTarget({ kind: 'focus', action: 'start25' }), true);
  assert.equal(petMod.isValidPetNavigateTarget({ kind: 'focus', action: 'invalid' }), false);
  assert.equal(petMod.isValidPetNavigateTarget({ kind: 'screen', screen: 'evil' }), false);
  assert.equal(petMod.isValidPetNavigateTarget(null), false);
  assert.equal(petMod.clampPetOpacity(0.1), 0.45);
  assert.equal(petMod.normalizeAccessory('gradcap'), 'gradcap');
  assert.equal(petMod.normalizeAccessory('fruitcap'), 'fruitcap');
  assert.equal(petMod.normalizeAccessory('unknown'), 'bowtie');
  assert.equal(petMod.normalizeWaterReminder(45), 45);
  assert.equal(petMod.normalizeWaterReminder(99), 0);
});

test('DesktopPet persists settings and manages hook lifecycle cleanly', t => {
  const { petMod, stats } = loadPetModule(t);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readx-pet-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const settingsFile = path.join(tmpDir, 'pet-settings.json');

  const pet = new petMod.DesktopPet({
    url: 'http://127.0.0.1:3000/',
    preload: 'preload.js',
    apiBase: 'http://127.0.0.1:3000',
    token: 'test-token',
    settingsFile,
    main: () => null,
    restore: () => {},
    showLauncher: () => {},
    log: () => {},
  });

  assert.equal(pet.isEnabled(), true);
  assert.equal(stats().hookStarts, 1);

  pet.updateSettings({ clickThrough: true, scale: 1.2 });
  assert.equal(pet.getSettings().skin, 'kuro');
  assert.equal(pet.getSettings().clickThrough, true);

  pet.updateSettings({ skin: 'ggbond' });
  assert.equal(pet.getSettings().skin, 'ggbond');
  pet.updateSettings({ skin: 'naiwa' });
  assert.equal(pet.getSettings().skin, 'naiwa');
  pet.updateSettings({ skin: 'kuro' });
  assert.equal(pet.getSettings().skin, 'kuro');

  pet.showContextMenu();
  assert.equal(stats().menuPopups, 1);

  pet.setEnabled(false);
  assert.equal(pet.isEnabled(), false);
  assert.equal(stats().hookStops, 1);

  pet.dispose();
  assert.equal(stats().ipcHandlers, 0);
  assert.equal(stats().ipcListeners, 0);
  const saved = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(saved.skin, 'kuro');
  assert.equal(saved.enabled, false);
  assert.equal(saved.showKeymap, true);
});

test('DesktopPet global key hook emits mapped keyPulse and keyRelease events', t => {
  const { petMod, listeners, hostEvents } = loadPetModule(t);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readx-pet-keys-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const pet = new petMod.DesktopPet({
    url: 'http://127.0.0.1:3000/',
    preload: 'preload.js',
    apiBase: 'http://127.0.0.1:3000',
    token: 'test-token',
    settingsFile: path.join(tmpDir, 'pet-settings.json'),
    main: () => null,
    restore: () => {},
    showLauncher: () => {},
    log: () => {},
  });

  // Trigger renderer ready so sendHost flushes to webContents.send
  const readyHandler = pet.onReady;
  readyHandler({ sender: pet.window.webContents });

  const keydown = listeners.get('keydown');
  const keyup = listeners.get('keyup');
  assert.equal(typeof keydown, 'function');
  assert.equal(typeof keyup, 'function');

  // Ctrl + S (repeated Ctrl keydown while held should not re-pulse Ctrl)
  keydown({ keycode: 29 }); // Ctrl
  keydown({ keycode: 29 }); // Ctrl auto-repeat while held
  keydown({ keycode: 31 }); // S
  keyup({ keycode: 31 });
  keyup({ keycode: 29 });

  const ctrlPulses = hostEvents.filter((e) => e.type === 'keyPulse' && e.keyId === 'ControlLeft');
  assert.equal(ctrlPulses.length, 1);

  const sPulse = hostEvents.find((e) => e.type === 'keyPulse' && e.keyId === 'KeyS');
  assert.ok(sPulse);
  assert.equal(sPulse.label, 'S');
  assert.equal(sPulse.hand, 'left');
  assert.deepEqual(sPulse.mods, ['Ctrl']);

  const sRelease = hostEvents.find((e) => e.type === 'keyRelease' && e.keyId === 'KeyS');
  assert.ok(sRelease);

  pet.dispose();
});

test('dual-monitor drag crosses screens freely and mouseup terminates drag globally', t => {
  const { petMod, listeners, hostEvents, ipcHandlers, setCursor, setDisplays, getBounds } = loadPetModule(t);
  const { clampPetDragPosition, clampPetDropPosition } = petMod;
  const dual = [
    { x: 0, y: 0, width: 1920, height: 1080 },
    { x: 1920, y: 0, width: 1920, height: 1080 },
  ];

  // Crossing internal seam at x=1820 must NOT trap pet back on monitor 1 or set peekEdge
  const seam = clampPetDragPosition(1820, 400, 192, 208, dual, { x: 1910, y: 500 });
  assert.equal(seam.x, 1820);
  assert.equal(seam.peekEdge, 'none');

  // Dropping while straddling seam stays straddling cleanly without snapping
  const dropSeam = clampPetDropPosition(1820, 400, 192, 208, dual, { x: 1925, y: 500 });
  assert.equal(dropSeam.x, 1820);
  assert.equal(dropSeam.peekEdge, 'none');

  // Dropping in DPI gap between monitors snaps onto the cursor's display safely
  const gapped = [
    { x: 0, y: 0, width: 2048, height: 1152 },
    { x: 2560, y: 0, width: 1440, height: 2560 },
  ];
  const dropGap = clampPetDropPosition(2250, 1600, 192, 208, gapped, { x: 2450, y: 1600 });
  assert.ok(dropGap.x >= 2560 - Math.round(192 * 0.24));

  // End-to-end DesktopPet drag across two displays via uIOhook + beginDrag/mouseup
  setDisplays(dual);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readx-pet-drag-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const pet = new petMod.DesktopPet({
    url: 'http://127.0.0.1:3000/',
    preload: 'preload.js',
    apiBase: 'http://127.0.0.1:3000',
    token: 'test-token',
    settingsFile: path.join(tmpDir, 'pet-settings.json'),
    main: () => null,
    restore: () => {},
    showLauncher: () => {},
    log: () => {},
  });
  pet.onReady({ sender: pet.window.webContents });
  pet.updateSettings({ x: 1700, y: 500 });

  setCursor({ x: 1750, y: 520 });
  ipcHandlers.get('readx-pet:begin-drag')({ sender: pet.window.webContents });

  // Move mouse onto second display (x=2400) -> 1700 + (2400 - 1750) = 2350 > 1920
  setCursor({ x: 2400, y: 540 });
  listeners.get('mousemove')({});
  assert.ok(getBounds().x > 1920, `expected pet on second monitor, got x=${getBounds().x}`);

  // Global mouseup must end drag and emit dragEnded
  listeners.get('mouseup')({});
  const ended = hostEvents.find((e) => e.type === 'dragEnded');
  assert.ok(ended);
  assert.ok(ended.x > 1920);

  // Subsequent mousemove without beginDrag must NEVER drag the window
  const settledX = getBounds().x;
  setCursor({ x: 300, y: 300 });
  listeners.get('mousemove')({});
  assert.equal(getBounds().x, settledX);

  pet.dispose();
});

test('DesktopPet falls back to in-app keyboard input until Accessibility hook recovers', t => {
  const { petMod, hostEvents, setTrustedAccessibility } = loadPetModule(t, { trustedAccessibility: false });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readx-pet-local-keys-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const logs = [];
  const pet = new petMod.DesktopPet({
    url: 'http://127.0.0.1:3000/',
    preload: 'preload.js',
    apiBase: 'http://127.0.0.1:3000',
    token: 'test-token',
    settingsFile: path.join(tmpDir, 'pet-settings.json'),
    main: () => null,
    restore: () => {},
    showLauncher: () => {},
    log: (msg) => logs.push(msg),
  });
  pet.onReady({ sender: pet.window.webContents });

  if (process.platform === 'darwin') {
    assert.equal(pet.isHookActive(), false);
    assert.ok(logs.some((m) => m.includes('辅助功能权限')));
  } else {
    pet.disableHook();
  }

  hostEvents.length = 0;

  // Empty/IME Process placeholder should be ignored cleanly
  pet.handleLocalKeyInput({ type: 'keyDown', code: '', key: 'Process' });
  assert.equal(hostEvents.length, 0);

  // Normal keyDown + autoRepeat + keyUp + blur release
  pet.handleLocalKeyInput({ type: 'keyDown', code: 'KeyA', key: 'a', isAutoRepeat: false, meta: true });
  pet.handleLocalKeyInput({ type: 'keyDown', code: 'KeyA', key: 'a', isAutoRepeat: true, meta: true });
  pet.handleLocalKeyInput({ type: 'keyDown', code: 'Space', key: ' ', isAutoRepeat: false });
  assert.equal(hostEvents.filter((e) => e.type === 'keyPulse').length, 2);
  assert.equal(hostEvents[0].keyId, 'KeyA');
  assert.deepEqual(hostEvents[0].mods, ['Win']);
  assert.equal(hostEvents[1].keyId, 'Space');

  pet.handleLocalKeyInput({ type: 'keyUp', code: 'KeyA', key: 'a' });
  assert.ok(hostEvents.some((e) => e.type === 'keyRelease' && e.keyId === 'KeyA'));

  pet.releaseLocalKeys();
  assert.ok(hostEvents.some((e) => e.type === 'keyRelease' && e.keyId === 'Space'));

  // Once Accessibility permission is granted, enableHook attaches global hook and local fallback yields
  setTrustedAccessibility(true);
  pet.enableHook();
  assert.equal(pet.isHookActive(), true);

  hostEvents.length = 0;
  pet.handleLocalKeyInput({ type: 'keyDown', code: 'KeyS', key: 's', isAutoRepeat: false });
  assert.equal(hostEvents.length, 0);

  pet.dispose();
});
