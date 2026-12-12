const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

// translate-pack.ts 只在 darwin 分支用到 app.getPath；win32 走 LOCALAPPDATA。
// 沿用 pet.test.cjs 的 Module._load 钩子模式伪造 electron。
function loadTranslatePackModule() {
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return { app: { getPath: () => os.tmpdir() }, dialog: {} };
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    return require('../dist/translate-pack.js');
  } finally {
    Module._load = origLoad;
  }
}

function makeMarker(root) {
  fs.mkdirSync(path.join(root, 'rendering-engine', 'engine', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'rendering-engine', 'engine', 'bin', 'rpr-retain.js'), 'stub');
}

test('bundled root wins when it contains the engine marker', () => {
  const mod = loadTranslatePackModule();
  const bundled = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-bundled-'));
  process.env.LOCALAPPDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-local-'));
  makeMarker(bundled);
  const ctx = { bundledRoot: bundled, devRoot: path.join(bundled, 'unused'), version: '9.9.9' };
  const resolved = mod.resolveTranslatePackRoot(ctx);
  assert.equal(resolved.root, bundled);
  assert.equal(resolved.source, 'bundled');
  const status = mod.translatePackStatus(ctx);
  assert.equal(status.installed, true);
  assert.equal(status.version, '9.9.9');
  assert.equal(status.bundledWithApp, true);
});

test('falls back to the installed pack dir with manifest version', () => {
  const mod = loadTranslatePackModule();
  const bundled = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-bundled-'));
  const local = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-local-'));
  process.env.LOCALAPPDATA = local;
  const packDir = path.join(local, 'CBCTReading', 'runtime', 'translate-pack');
  makeMarker(packDir);
  fs.writeFileSync(path.join(packDir, 'manifest.json'), JSON.stringify({ version: '2.1.1', sha256: 'abc' }));
  const ctx = { bundledRoot: bundled, devRoot: path.join(bundled, 'unused'), version: '9.9.9' };
  const resolved = mod.resolveTranslatePackRoot(ctx);
  assert.equal(resolved.root, packDir);
  assert.equal(resolved.source, 'pack');
  const status = mod.translatePackStatus(ctx);
  assert.equal(status.installed, true);
  assert.equal(status.version, '2.1.1');
  assert.equal(status.bundledWithApp, false);
});

test('returns not-installed when no candidate has the marker', () => {
  const mod = loadTranslatePackModule();
  const bundled = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-bundled-'));
  process.env.LOCALAPPDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-local-'));
  const ctx = { bundledRoot: bundled, devRoot: path.join(bundled, 'unused'), version: '9.9.9' };
  assert.equal(mod.resolveTranslatePackRoot(ctx), null);
  const status = mod.translatePackStatus(ctx);
  assert.deepEqual(status, { installed: false, version: null, root: null, bundledWithApp: false });
});
