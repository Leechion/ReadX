const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const {
  APP_ORIGIN,
  STATIC_CSP,
  createAppProtocolHandler,
  mimeTypeFor,
  resolveStaticAsset,
} = require('../dist/app-protocol.js');

function loadOriginMigration() {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') {
      return {
        BrowserWindow: class {},
        ipcMain: { on: () => {}, removeListener: () => {} },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require('../dist/origin-migration.js');
  } finally {
    Module._load = originalLoad;
  }
}

const {
  discoverLegacyPorts,
  mergeBrowserDumps,
  readOriginMigrationStamp,
  writeFileAtomic,
} = loadOriginMigration();

test('resolveStaticAsset enforces traversal, 404 rules, SPA fallback and CSP headers', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'readx-proto-test-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  await fsp.mkdir(path.join(root, 'assets'), { recursive: true });
  await fsp.writeFile(path.join(root, 'index.html'), '<!doctype html><html></html>');
  await fsp.writeFile(path.join(root, 'assets', 'app.mjs'), 'export default 1;');
  await fsp.writeFile(path.join(root, 'assets', 'pdf.worker.wasm'), Buffer.from([0, 97, 115, 109]));

  assert.equal(APP_ORIGIN, 'readx://app');

  const rootRes = resolveStaticAsset(root, 'readx://app/');
  assert.equal(rootRes.ok, true);
  assert.equal(path.basename(rootRes.filePath), 'index.html');
  assert.equal(rootRes.headers['Content-Security-Policy'], STATIC_CSP);
  assert.equal(rootRes.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(rootRes.headers['Cache-Control'], 'no-cache');

  const spaRes = resolveStaticAsset(root, 'readx://app/documents/doc-123');
  assert.equal(spaRes.ok, true);
  assert.equal(path.basename(spaRes.filePath), 'index.html');

  const moduleRes = resolveStaticAsset(root, 'readx://app/assets/app.mjs');
  assert.equal(moduleRes.ok, true);
  assert.equal(moduleRes.headers['Content-Type'], 'text/javascript; charset=utf-8');

  assert.equal(mimeTypeFor('worker.wasm'), 'application/wasm');
  assert.equal(mimeTypeFor('cmaps/UniGB.bcmap'), 'application/octet-stream');

  const missingAsset = resolveStaticAsset(root, 'readx://app/assets/missing.js');
  assert.equal(missingAsset.ok, false);
  assert.equal(missingAsset.status, 404);

  const apiLeak = resolveStaticAsset(root, 'readx://app/v1/documents');
  assert.equal(apiLeak.ok, false);
  assert.equal(apiLeak.status, 404);

  const wrongHost = resolveStaticAsset(root, 'readx://other/index.html');
  assert.equal(wrongHost.ok, false);
  assert.equal(wrongHost.status, 404);

  const handler = createAppProtocolHandler(root);
  const headRes = await handler(new Request('readx://app/assets/app.mjs', { method: 'HEAD' }));
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('Content-Type'), 'text/javascript; charset=utf-8');
  assert.equal(await headRes.text(), '');

  const getRes = await handler(new Request('readx://app/assets/app.mjs', { method: 'GET' }));
  assert.equal(getRes.status, 200);
  assert.equal(await getRes.text(), 'export default 1;');

  const postRes = await handler(new Request('readx://app/', { method: 'POST' }));
  assert.equal(postRes.status, 405);
});

test('discoverLegacyPorts orders by mtime and prioritizes server-port.json last', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'readx-ports-test-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const userData = path.join(root, 'userData');
  const dataRoot = path.join(root, 'dataRoot');
  const idbRoot = path.join(userData, 'IndexedDB');
  const dirA = path.join(idbRoot, 'http_127.0.0.1_50101.indexeddb.leveldb');
  const dirB = path.join(idbRoot, 'http_127.0.0.1_50202.indexeddb.leveldb');
  const dirIgnored = path.join(idbRoot, 'readx_app_0.indexeddb.leveldb');
  await fsp.mkdir(dirA, { recursive: true });
  await fsp.mkdir(dirB, { recursive: true });
  await fsp.mkdir(dirIgnored, { recursive: true });

  // dirB older than dirA, but dirB is also written in server-port.json so dirB moves to highest priority (end).
  const tOld = new Date('2026-01-01T00:00:00Z');
  const tNew = new Date('2026-02-01T00:00:00Z');
  fs.utimesSync(dirB, tOld, tOld);
  fs.utimesSync(dirA, tNew, tNew);

  writeFileAtomic(
    path.join(dataRoot, 'app', 'server-port.json'),
    JSON.stringify({ port: 50202 }),
  );

  const ports = discoverLegacyPorts(userData, dataRoot);
  assert.deepEqual(ports, [50101, 50202]);
});

test('mergeBrowserDumps merges older unique keys and lets newer ports win conflicts', () => {
  const older = {
    version: 1,
    local: { chat_old: 'from-old', shared_key: 'old-value' },
    databases: [
      {
        name: 'readx-slack',
        version: 2,
        stores: [
          {
            name: 'books',
            keyPath: 'id',
            autoIncrement: false,
            indexes: [],
            entries: [
              { key: 'b1', value: { id: 'b1', title: 'Old Only' } },
              { key: 'b2', value: { id: 'b2', title: 'Old Shared' } },
            ],
          },
        ],
      },
    ],
  };
  const newer = {
    version: 1,
    local: { shared_key: 'new-value', chat_new: 'from-new' },
    databases: [
      {
        name: 'readx-slack',
        version: 3,
        stores: [
          {
            name: 'books',
            keyPath: 'id',
            autoIncrement: false,
            indexes: [],
            entries: [{ key: 'b2', value: { id: 'b2', title: 'New Shared' } }],
          },
        ],
      },
    ],
  };

  const merged = mergeBrowserDumps([older, newer]);
  assert.deepEqual(merged.local, {
    chat_old: 'from-old',
    shared_key: 'new-value',
    chat_new: 'from-new',
  });
  assert.equal(merged.databases.length, 1);
  assert.equal(merged.databases[0].version, 3);
  const entries = merged.databases[0].stores[0].entries;
  const byKey = new Map(entries.map((e) => [e.key, e.value]));
  assert.deepEqual(byKey.get('b1'), { id: 'b1', title: 'Old Only' });
  assert.deepEqual(byKey.get('b2'), { id: 'b2', title: 'New Shared' });
});

test('readOriginMigrationStamp validates version and structure', async (t) => {
  const userData = await fsp.mkdtemp(path.join(os.tmpdir(), 'readx-stamp-test-'));
  t.after(() => fsp.rm(userData, { recursive: true, force: true }));
  assert.equal(readOriginMigrationStamp(userData), null);

  writeFileAtomic(
    path.join(userData, 'origin-migration-v1.json'),
    JSON.stringify({
      version: 1,
      completedAt: '2026-12-12T00:00:00Z',
      migratedPorts: [51234],
      deferredPorts: [],
    }),
  );
  const stamp = readOriginMigrationStamp(userData);
  assert.deepEqual(stamp, {
    version: 1,
    completedAt: '2026-12-12T00:00:00Z',
    migratedPorts: [51234],
    deferredPorts: [],
  });
});
