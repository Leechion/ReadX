const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

function loadTranslatePackModule(mockUserData) {
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: { getPath: () => mockUserData || os.tmpdir() },
        dialog: {},
        net: { fetch: globalThis.fetch },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };
  delete require.cache[require.resolve('../dist/translate-pack.js')];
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

function makeCompletePack(root) {
  makeMarker(root);
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts', 'render-translated-pdf.cjs'), 'stub');
  fs.mkdirSync(path.join(root, 'fonts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'fonts', 'SourceHanSerifSC-Regular.otf'), 'stub');
  fs.mkdirSync(path.join(root, 'typst'), { recursive: true });
  fs.writeFileSync(path.join(root, 'typst', process.platform === 'win32' ? 'typst.exe' : 'typst'), 'stub');
  fs.mkdirSync(path.join(root, 'python', ...(process.platform === 'win32' ? [] : ['bin'])), { recursive: true });
  fs.writeFileSync(path.join(root, 'python', ...(process.platform === 'win32' ? ['python.exe'] : ['bin', 'python3'])), 'stub');
  fs.mkdirSync(path.join(root, 'vendor', 'retainpdf', 'backend', 'pipeline', 'retainpdf_pipeline', 'entrypoints'), { recursive: true });
  fs.writeFileSync(path.join(root, 'vendor', 'retainpdf', 'backend', 'pipeline', 'retainpdf_pipeline', 'entrypoints', 'console.py'), 'stub');
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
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

test('falls back to the installed pack dir only when complete', () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-userdata-'));
  const mod = loadTranslatePackModule(userData);
  const bundled = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-bundled-'));
  const local = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-local-'));
  process.env.LOCALAPPDATA = local;
  const packDir = process.platform === 'win32'
    ? path.join(local, 'CBCTReading', 'runtime', 'translate-pack')
    : path.join(userData, 'translate-pack');
  makeMarker(packDir);
  const ctx = { bundledRoot: bundled, devRoot: path.join(bundled, 'unused'), version: '9.9.9' };
  // Partial pack containing only rpr-retain.js must not report installed.
  assert.equal(mod.resolveTranslatePackRoot(ctx), null);

  makeCompletePack(packDir);
  fs.writeFileSync(path.join(packDir, 'manifest.json'), JSON.stringify({ version: '2.1.2', sha256: 'abc' }));
  const resolved = mod.resolveTranslatePackRoot(ctx);
  assert.equal(resolved.root, packDir);
  assert.equal(resolved.source, 'pack');
  const status = mod.translatePackStatus(ctx);
  assert.equal(status.installed, true);
  assert.equal(status.version, '2.1.2');
  assert.equal(status.bundledWithApp, false);
});

test('returns not-installed when no candidate has the marker', () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-userdata-'));
  const mod = loadTranslatePackModule(userData);
  const bundled = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-bundled-'));
  process.env.LOCALAPPDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-local-'));
  const ctx = { bundledRoot: bundled, devRoot: path.join(bundled, 'unused'), version: '9.9.9' };
  assert.equal(mod.resolveTranslatePackRoot(ctx), null);
  const status = mod.translatePackStatus(ctx);
  assert.deepEqual(status, { installed: false, version: null, root: null, bundledWithApp: false });
});

test('installTranslatePack fails closed on missing or invalid sha256 and verifies complete archive', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-install-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userData = path.join(root, 'userData');
  const local = path.join(root, 'local');
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(local, { recursive: true });
  process.env.LOCALAPPDATA = local;
  const mod = loadTranslatePackModule(userData);

  // Build real valid and incomplete .tar.gz archives.
  const validStage = path.join(root, 'valid-stage');
  makeCompletePack(path.join(validStage, 'translate-pack'));
  const validArchive = path.join(root, 'valid.tar.gz');
  const tarValid = spawnSync('tar', ['-czf', validArchive, '-C', validStage, 'translate-pack']);
  assert.equal(tarValid.status, 0);
  const validBytes = fs.readFileSync(validArchive);
  const validSha = createHash('sha256').update(validBytes).digest('hex');

  const partialStage = path.join(root, 'partial-stage');
  makeMarker(path.join(partialStage, 'translate-pack'));
  const partialArchive = path.join(root, 'partial.tar.gz');
  const tarPartial = spawnSync('tar', ['-czf', partialArchive, '-C', partialStage, 'translate-pack']);
  assert.equal(tarPartial.status, 0);
  const partialBytes = fs.readFileSync(partialArchive);
  const partialSha = createHash('sha256').update(partialBytes).digest('hex');

  const baseCtx = { bundledRoot: path.join(root, 'none'), devRoot: path.join(root, 'none2'), version: '2.1.2' };

  // 1. Missing .sha256 HTTP 404 must fail closed before downloading archive.
  await assert.rejects(
    mod.installTranslatePack({
      ...baseCtx,
      fetcher: async () => new Response('not found', { status: 404 }),
    }, () => {}),
    /SHA-256/,
  );

  // 2. Malformed .sha256 must fail closed.
  await assert.rejects(
    mod.installTranslatePack({
      ...baseCtx,
      fetcher: async () => new Response('not-a-hex-digest', { status: 200 }),
    }, () => {}),
    /格式无效/,
  );

  // 3. Digest mismatch must reject.
  await assert.rejects(
    mod.installTranslatePack({
      ...baseCtx,
      fetcher: async (url) => url.endsWith('.tar.gz.sha256')
        ? new Response('0'.repeat(64) + '\n', { status: 200 })
        : url.endsWith('.tar.gz')
          ? new Response(validBytes, { status: 200, headers: { 'Content-Length': String(validBytes.length) } })
          : new Response('unexpected url', { status: 404 }),
    }, () => {}),
    /SHA-256 不匹配/,
  );

  // 4. Valid archive + valid .tar.gz.sha256 installs cleanly and passes completeness check.
  await mod.installTranslatePack({
    ...baseCtx,
    fetcher: async (url) => url.endsWith('.tar.gz.sha256')
      ? new Response(`${validSha}  pack.tar.gz\n`, { status: 200 })
      : url.endsWith('.tar.gz')
        ? new Response(validBytes, { status: 200, headers: { 'Content-Length': String(validBytes.length) } })
        : new Response('unexpected url', { status: 404 }),
  }, () => {});
  assert.equal(mod.translatePackStatus(baseCtx).installed, true);

  // 5. Partial archive (even with valid sha256) is rejected without removing existing valid install.
  await assert.rejects(
    mod.installTranslatePack({
      ...baseCtx,
      fetcher: async (url) => url.endsWith('.tar.gz.sha256')
        ? new Response(`${partialSha}\n`, { status: 200 })
        : url.endsWith('.tar.gz')
          ? new Response(partialBytes, { status: 200, headers: { 'Content-Length': String(partialBytes.length) } })
          : new Response('unexpected url', { status: 404 }),
    }, () => {}),
    /安装包内容不完整/,
  );
  assert.equal(mod.translatePackStatus(baseCtx).installed, true);
});
