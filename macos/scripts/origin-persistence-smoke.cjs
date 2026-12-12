// Real Electron verification for Scheme A:
// 1. Legacy 127.0.0.1:<port> localStorage + IndexedDB (with Blob) auto-migration into readx://app.
// 2. Origin stability & data persistence across cold restarts even when previous Go port is occupied.
// 3. Migration idempotency + retention of old LevelDB directories + non-destructive merge.
const { spawn } = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const mode = process.argv[2] || 'orchestrate';
const root = path.resolve(__dirname, '..');

async function seedLegacyOrigin({ userData, dataRoot, legacyPort }) {
  const { app, BrowserWindow } = require('electron');
  app.setPath('userData', userData);
  await app.whenReady();

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body>legacy-seed</body></html>');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(legacyPort, '127.0.0.1', resolve);
  });

  const win = new BrowserWindow({ show: false });
  await win.loadURL(`http://127.0.0.1:${legacyPort}/`);
  const ok = await win.webContents.executeJavaScript(`(async () => {
    localStorage.setItem('legacy-chat-key', JSON.stringify({ msgs: ['hello-from-legacy'] }));
    localStorage.setItem('shared-key', 'from-legacy');
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('readx-slack', 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('blobs')) {
          req.result.createObjectStore('blobs', { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction('blobs', 'readwrite');
      tx.objectStore('blobs').put({
        id: 'comic-page-1',
        blob: new Blob(['legacy-pixel-bytes'], { type: 'text/plain' }),
      });
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    return true;
  })()`);
  assert.equal(ok, true);
  await new Promise((resolve) => {
    win.once('closed', resolve);
    win.close();
  });
  await new Promise((resolve) => server.close(resolve));

  fs.mkdirSync(path.join(dataRoot, 'app'), { recursive: true });
  fs.writeFileSync(
    path.join(dataRoot, 'app', 'server-port.json'),
    JSON.stringify({ port: legacyPort }),
  );
  app.quit();
}

async function runRealAppProbe({ userData, dataRoot, stage }) {
  const { app, dialog } = require('electron');
  const errorDialogs = [];
  dialog.showMessageBox = async (opts) => {
    if (opts.type === 'error') errorDialogs.push(opts.message);
    return { response: 0 };
  };
  dialog.showErrorBox = (title, detail) => errorDialogs.push(`${title}: ${detail}`);

  process.env.CBCT_DATA_ROOT = dataRoot;
  app.setAppPath(path.join(root, 'apps', 'desktop'));
  app.setPath('userData', userData);

  const timeout = setTimeout(() => {
    console.error(`origin-persistence-smoke timed out in stage=${stage}`);
    app.exit(1);
  }, 45_000);

  let handled = false;
  app.on('browser-window-created', (_event, window) => {
    window.webContents.once('did-finish-load', async () => {
      const loadedUrl = window.webContents.getURL();
      if (handled || !loadedUrl.startsWith('readx://app/') || loadedUrl.includes('readxWindow=')) {
        return;
      }
      handled = true;
      try {
        const deadline = Date.now() + 20_000;
        let uiReady = false;
        while (Date.now() < deadline) {
          const ready = await window.webContents
            .executeJavaScript(
              'Boolean(window.__CBCT_V2__ && document.querySelector(".rx-ctx"))',
            )
            .catch(() => false);
          if (ready) {
            uiReady = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        assert.equal(uiReady, true, 'Expected .rx-ctx shell to render under readx://app');

        const state = await window.webContents.executeJavaScript(`(async () => {
          const origin = window.location.origin;
          const b = window.__CBCT_V2__;
          const apiBase = b.getApiBase ? b.getApiBase() : b.apiBase;
          const token = b.getToken ? b.getToken() : b.token;
          const metaRes = await fetch(apiBase + '/v1/meta', {
            headers: { Authorization: 'Bearer ' + token },
            credentials: 'omit',
          });
          if (!metaRes.ok) throw new Error('/v1/meta CORS fetch failed: ' + metaRes.status);
          const metaData = await metaRes.json();
          const unauthStatus = (await fetch(apiBase + '/v1/documents', { credentials: 'omit' })).status;
          const legacyChat = localStorage.getItem('legacy-chat-key');
          const sharedKey = localStorage.getItem('shared-key');
          const secondBootKey = localStorage.getItem('readx-app-only');

          const db = await new Promise((resolve, reject) => {
            const req = indexedDB.open('readx-slack');
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });
          let blobText = null;
          if (db.objectStoreNames.contains('blobs')) {
            const rec = await new Promise((resolve, reject) => {
              const tx = db.transaction('blobs', 'readonly');
              const g = tx.objectStore('blobs').get('comic-page-1');
              g.onsuccess = () => resolve(g.result);
              g.onerror = () => reject(g.error);
            });
            if (rec && rec.blob) blobText = await rec.blob.text();
          }
          db.close();

          if (${JSON.stringify(stage)} === 'first-boot') {
            localStorage.setItem('readx-app-only', 'persisted-on-readx-app');
            localStorage.setItem('shared-key', 'overwritten-on-readx-app');
          }
          return { origin, apiBase, serverPid: metaData.pid, unauthStatus, legacyChat, sharedKey, secondBootKey, blobText };
        })()`);

        assert.equal(errorDialogs.length, 0, JSON.stringify(errorDialogs));
        assert.equal(state.origin, 'readx://app');
        assert.equal(state.unauthStatus, 401);
        assert.equal(
          state.legacyChat,
          JSON.stringify({ msgs: ['hello-from-legacy'] }),
        );
        assert.equal(state.blobText, 'legacy-pixel-bytes');
        if (stage === 'first-boot') {
          assert.equal(state.sharedKey, 'from-legacy');
        } else {
          assert.equal(state.secondBootKey, 'persisted-on-readx-app');
          assert.equal(state.sharedKey, 'overwritten-on-readx-app');

          // Verify recoverServer + live endpoint-updated propagation in preload.
          process.kill(state.serverPid, 'SIGKILL');
          const recDeadline = Date.now() + 15_000;
          let recoveredPid = null;
          while (Date.now() < recDeadline) {
            const check = await window.webContents
              .executeJavaScript(`(async () => {
                const b = window.__CBCT_V2__;
                const base = b.getApiBase ? b.getApiBase() : b.apiBase;
                const tok = b.getToken ? b.getToken() : b.token;
                const res = await fetch(base + '/v1/meta', {
                  headers: { Authorization: 'Bearer ' + tok },
                  credentials: 'omit',
                });
                if (!res.ok) return null;
                return await res.json();
              })()`)
              .catch(() => null);
            if (check && check.pid && check.pid !== state.serverPid) {
              recoveredPid = check.pid;
              break;
            }
            await new Promise((r) => setTimeout(r, 150));
          }
          assert.ok(recoveredPid, 'Expected Go server to recover after SIGKILL');
        }

        console.log('PROBE_RESULT ' + JSON.stringify(state));
        clearTimeout(timeout);
        app.quit();
      } catch (error) {
        console.error(`Probe failed (${stage}):`, error);
        clearTimeout(timeout);
        app.once('will-quit', () => app.exit(1));
        app.quit();
      }
    });
  });

  require(path.join(root, 'apps', 'desktop', 'dist', 'main.js'));
}

async function runChild(electronBin, args) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return await new Promise((resolve, reject) => {
    const child = spawn(electronBin, [__filename, ...args], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else
        reject(
          new Error(
            `Child ${args.join(' ')} exited ${code}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`,
          ),
        );
    });
  });
}

async function freeLoopbackPort() {
  const srv = net.createServer();
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function orchestrate() {
  const electronBin = require('electron');
  const workspace = fs.mkdtempSync(
    path.join(os.tmpdir(), 'readx-origin-persist-'),
  );
  const userData = path.join(workspace, 'userData');
  const dataRoot = path.join(workspace, 'dataRoot');
  try {
    const legacyPort = await freeLoopbackPort();
    await runChild(electronBin, ['seed', userData, dataRoot, String(legacyPort)]);

    const legacyLevelDbDir = path.join(
      userData,
      'IndexedDB',
      `http_127.0.0.1_${legacyPort}.indexeddb.leveldb`,
    );
    assert.equal(fs.existsSync(legacyLevelDbDir), true);

    const boot1 = await runChild(electronBin, [
      'probe',
      'first-boot',
      userData,
      dataRoot,
    ]);
    const match1 = /PROBE_RESULT (\{.*\})/.exec(boot1.stdout);
    assert(match1, `Missing PROBE_RESULT in boot1:\nSTDOUT:\n${boot1.stdout}\nSTDERR:\n${boot1.stderr}`);
    const res1 = JSON.parse(match1[1]);
    const port1 = Number(new URL(res1.apiBase).port);
    assert(Number.isInteger(port1) && port1 > 0);

    const stamp = JSON.parse(
      fs.readFileSync(path.join(userData, 'origin-migration-v1.json'), 'utf8'),
    );
    assert.deepEqual(stamp.migratedPorts, [legacyPort]);
    assert.deepEqual(stamp.deferredPorts, []);
    // Old LevelDB directory must be retained for one release cycle.
    assert.equal(fs.existsSync(legacyLevelDbDir), true);
    // Snapshot file should have been acknowledged and removed by mount().
    assert.equal(
      fs.existsSync(path.join(userData, 'readx-origin-migration.json')),
      false,
    );

    // Hold port1 busy across the second cold start so Go must pick a different port.
    const blocker = net.createServer();
    await new Promise((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(port1, '127.0.0.1', resolve);
    });
    let port2 = 0;
    try {
      const boot2 = await runChild(electronBin, [
        'probe',
        'second-boot',
        userData,
        dataRoot,
      ]);
      const match2 = /PROBE_RESULT (\{.*\})/.exec(boot2.stdout);
      assert(match2, `Missing PROBE_RESULT in boot2:\n${boot2.stdout}`);
      const res2 = JSON.parse(match2[1]);
      port2 = Number(new URL(res2.apiBase).port);
      assert(Number.isInteger(port2) && port2 > 0);
      assert(port2 !== port1, `Expected new port (!=${port1}), got ${port2}`);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }

    console.log(
      `Origin persistence & migration smoke OK: legacyPort=${legacyPort} -> boot1 port=${port1} -> boot2 port=${port2}, origin=readx://app`,
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

(async () => {
  if (mode === 'seed') {
    await seedLegacyOrigin({
      userData: process.argv[3],
      dataRoot: process.argv[4],
      legacyPort: Number(process.argv[5]),
    });
  } else if (mode === 'probe') {
    await runRealAppProbe({
      stage: process.argv[3],
      userData: process.argv[4],
      dataRoot: process.argv[5],
    });
  } else {
    await orchestrate();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
