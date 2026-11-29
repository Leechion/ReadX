const assert = require('node:assert/strict');
const { test } = require('node:test');

const { resolveReloadAction, attachReloadShortcuts } = require('../dist/reload-shortcuts.js');

function keyInput(overrides = {}) {
  return {
    type: 'keyDown',
    key: 'r',
    control: false,
    meta: false,
    shift: false,
    alt: false,
    ...overrides,
  };
}

test('resolveReloadAction handles Ctrl+R, Ctrl+Shift+R, and F5 variants on Windows/Linux', () => {
  assert.equal(resolveReloadAction(keyInput({ control: true }), 'win32'), 'reload');
  assert.equal(resolveReloadAction(keyInput({ key: 'R', control: true }), 'linux'), 'reload');
  assert.equal(resolveReloadAction(keyInput({ control: true, shift: true }), 'win32'), 'forceReload');
  assert.equal(resolveReloadAction(keyInput({ key: 'F5' }), 'win32'), 'reload');
  assert.equal(resolveReloadAction(keyInput({ key: 'F5', control: true }), 'win32'), 'forceReload');
  assert.equal(resolveReloadAction(keyInput({ key: 'F5', shift: true }), 'win32'), 'forceReload');

  // Non-reload inputs or keyUp/Alt/darwin must be ignored.
  assert.equal(resolveReloadAction(keyInput({ type: 'keyUp', control: true }), 'win32'), null);
  assert.equal(resolveReloadAction(keyInput({ control: true, alt: true }), 'win32'), null);
  assert.equal(resolveReloadAction(keyInput({ control: true, meta: true }), 'win32'), null);
  assert.equal(resolveReloadAction(keyInput({ key: 'k', control: true }), 'win32'), null);
  assert.equal(resolveReloadAction(keyInput({ control: true }), 'darwin'), null);
});

test('attachReloadShortcuts triggers reload and reloadIgnoringCache and calls preventDefault', () => {
  let handler = null;
  let reloads = 0;
  let forceReloads = 0;
  let prevented = 0;

  const fakeContents = {
    on(event, fn) {
      if (event === 'before-input-event') handler = fn;
    },
    isDestroyed: () => false,
    reload() { reloads += 1; },
    reloadIgnoringCache() { forceReloads += 1; },
  };

  attachReloadShortcuts(fakeContents, 'win32');
  assert.equal(typeof handler, 'function');

  handler({ preventDefault() { prevented += 1; } }, keyInput({ control: true }));
  handler({ preventDefault() { prevented += 1; } }, keyInput({ control: true, shift: true }));
  handler({ preventDefault() { prevented += 1; } }, keyInput({ key: 'k', control: true }));

  assert.equal(reloads, 1);
  assert.equal(forceReloads, 1);
  assert.equal(prevented, 2);
});
