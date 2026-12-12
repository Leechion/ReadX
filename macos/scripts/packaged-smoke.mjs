// Validate the actual app bundle with an ephemeral local DevTools connection.
// Uses an isolated library/profile, even with the ordinary app running. Never exports the API bearer token.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appPath = path.resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) || path.join(root, 'release', process.arch === 'arm64' ? 'mac-arm64' : 'mac', 'ReadX.app'));
const signature = spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath], { encoding: 'utf8' });
if (signature.error || signature.status !== 0) {
  throw new Error(`Packaged app signature/resource verification failed: ${signature.error?.message || signature.stderr}`);
}
const updateConfig = path.join(appPath, 'Contents', 'Resources', 'app-update.yml');
if (!fs.existsSync(updateConfig)) {
  throw new Error('Packaged app is missing app-update.yml. Build DMG/ZIP targets (not --dir) before validating updates.');
}
const workspace = path.join(root, '.tmp-smoke', `packaged-${process.pid}`);
fs.mkdirSync(workspace, { recursive: true });
const userDataDir = path.join(workspace, 'electron');
const bundledEngine = path.join(appPath, 'Contents', 'Resources', 'rendering-engine', 'engine', 'bin', 'rpr-retain.js');
if (!fs.existsSync(bundledEngine)) {
  const desktopPkg = JSON.parse(fs.readFileSync(path.join(root, 'apps', 'desktop', 'package.json'), 'utf8'));
  const packArchive = path.join(root, 'release', `ReadX-Translate-Pack-darwin-${process.arch}-${desktopPkg.version}.tar.gz`);
  const packShaFile = `${packArchive}.sha256`;
  assert.ok(fs.existsSync(packArchive), `Expected split translate pack archive: ${packArchive}`);
  assert.ok(fs.existsSync(packShaFile), `Expected split translate pack SHA-256: ${packShaFile}`);
  const expectedSha = fs.readFileSync(packShaFile, 'utf8').trim().split(/\s+/)[0]?.toLowerCase();
  const { createHash } = await import('node:crypto');
  const actualSha = createHash('sha256').update(fs.readFileSync(packArchive)).digest('hex');
  assert.equal(actualSha, expectedSha, 'Translate pack SHA-256 mismatch');
  const stageDir = path.join(workspace, 'pack-stage');
  fs.mkdirSync(stageDir, { recursive: true });
  const untar = spawnSync('tar', ['-xzf', packArchive, '-C', stageDir], { encoding: 'utf8' });
  assert.equal(untar.status, 0, untar.stderr || untar.error?.message);
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.renameSync(path.join(stageDir, 'translate-pack'), path.join(userDataDir, 'translate-pack'));
  fs.writeFileSync(path.join(userDataDir, 'translate-pack', 'manifest.json'), JSON.stringify({ version: desktopPkg.version, sha256: actualSha }));
}
const listener = net.createServer();
await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
const port = listener.address().port;
await new Promise(resolve => listener.close(resolve));
// Spawn the exact executable under test. Launch Services may route a duplicate
// bundle ID to a different running installation and hides startup diagnostics.
const launchEnv = { ...process.env, CBCT_DATA_ROOT: workspace };
delete launchEnv.ELECTRON_RUN_AS_NODE;
const launched = spawn(path.join(appPath, 'Contents', 'MacOS', 'ReadX'), [
  `--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`,
], { env: launchEnv, stdio: ['ignore', 'pipe', 'pipe'] });
let startupError = '';
launched.on('error', error => { startupError = error.message; });
launched.stderr.on('data', chunk => { startupError = (startupError + chunk).slice(-4000); });
let ws;
let id = 0;
const pending = new Map();
function cdp(method, params, timeoutMs = 15000) {
  const request = ++id;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(request); reject(new Error(`${method} timed out`)); }, timeoutMs);
    pending.set(request, { resolve, reject, timer });
    ws.send(JSON.stringify({ id: request, method, params }));
  });
}
try {
  let target;
  for (let i = 0; i < 120; i++) {
    try {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) })).json();
      target = pages.find(page => page.type === 'page' && !page.url.includes('readxWindow=') && (page.url.startsWith('readx://app/') || page.url.startsWith('http://127.0.0.1:')));
      if (target) break;
    } catch { /* Chromium is still starting. */ }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  if (!target) throw new Error(`Isolated packaged reader did not open. ${startupError}`);
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = event => {
    const message = JSON.parse(event.data);
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id); clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(message.error.message)); else entry.resolve(message);
  };
  const reply = await cdp('Runtime.evaluate', { expression: `(async()=>{
    const b=window.__CBCT_V2__; if(!b)throw new Error('Missing preload credentials');
    const apiBase=b.getApiBase?b.getApiBase():b.apiBase;
    const token=b.getToken?b.getToken():b.token;
    async function get(route){const r=await fetch(apiBase+route,{headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(10000)});if(!r.ok)throw new Error(route+' HTTP '+r.status);return r.json();}
    const [ocr,render,leeRuntime,meta]=await Promise.all([get('/v1/ocr/settings'),get('/v1/render/status'),get('/v1/lee/runtime'),get('/v1/meta')]);
    return {ocrConfigured:ocr.configured,ocrModel:ocr.model,renderAvailable:render.available,renderMessage:render.error,leeRuntimeReady:leeRuntime.ready,dataRoot:meta.dataRoot,pid:meta.pid};
  })()`, awaitPromise: true, returnByValue: true });
  if (reply.result.exceptionDetails) throw new Error(reply.result.exceptionDetails.exception.description);
  const status = reply.result.result.value;
  assert.equal(path.resolve(status.dataRoot), workspace, 'Packaged tests must use an isolated data root');
  console.log(JSON.stringify(status));
  const updateReply = await cdp('Runtime.evaluate', {
    expression: 'window.__READX_DESKTOP_UPDATES__.getStatus()', awaitPromise: true, returnByValue: true,
  });
  if (updateReply.result.exceptionDetails) throw new Error(updateReply.result.exceptionDetails.exception.description);
  assert.equal(updateReply.result.result.value.state, 'idle');
  status.updateBridge = true;
  if (process.argv.includes('--check-updates')) {
    const checkReply = await cdp('Runtime.evaluate', {
      expression: 'Promise.all([window.__READX_DESKTOP_UPDATES__.check(), window.__READX_DESKTOP_UPDATES__.check()])',
      awaitPromise: true, returnByValue: true,
    }, 40000);
    if (checkReply.result.exceptionDetails) throw new Error(checkReply.result.exceptionDetails.exception.description);
    const [first, second] = checkReply.result.result.value;
    assert.deepEqual(first, second, 'Concurrent IPC checks must agree');
    assert(['current', 'available', 'unavailable'].includes(first.state), JSON.stringify(first));
    assert(first.version, 'Live check must return a published version');
    status.liveUpdateCheck = { state: first.state, version: first.version, currentVersion: first.currentVersion };
    console.log(JSON.stringify({ liveUpdateCheck: status.liveUpdateCheck }));
  }
  if (!status.renderAvailable) throw new Error('Packaged rendering dependencies are unavailable.');
  if (!status.leeRuntimeReady) throw new Error('Packaged Lee translate runtime is not ready.');
  // Verify the packaged main process also survives a backend crash, using the
  // same origin and preload token. Do not retry any application mutation.
  process.kill(status.pid, 'SIGKILL');
  let recovered = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 300));
    const health = await cdp('Runtime.evaluate', { expression: `(async()=>{try{const b=window.__CBCT_V2__;const apiBase=b.getApiBase?b.getApiBase():b.apiBase;const token=b.getToken?b.getToken():b.token;const r=await fetch(apiBase+'/v1/meta',{headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(1500)});return r.ok?(await r.json()).pid:0;}catch{return 0;}})()`, awaitPromise: true, returnByValue: true });
    const pid = health.result?.result?.value;
    if (pid && pid !== status.pid) { recovered = true; break; }
  }
  if (!recovered) throw new Error('Packaged backend did not recover after SIGKILL.');
  status.backendRecovery = true;
  const afterLaunchSignature = spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath], { encoding: 'utf8' });
  if (afterLaunchSignature.error || afterLaunchSignature.status !== 0) {
    throw new Error(`Launching the packaged app changed signed resources: ${afterLaunchSignature.error?.message || afterLaunchSignature.stderr}`);
  }
  status.signatureVerified = true;
  const screenshot = await cdp('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(workspace, 'app.png'), Buffer.from(screenshot.result.data, 'base64'));
  fs.writeFileSync(path.join(workspace, 'status.json'), JSON.stringify(status, null, 2));
  console.log(`Packaged UI, preload, backend and resources OK. Evidence: ${workspace}`);
} finally {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ id: ++id, method: 'Browser.close' }));
    await new Promise(resolve => setTimeout(resolve, 500));
    ws.close();
  }
  for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('Packaged test closed')); }
  pending.clear();
  if (launched.exitCode === null && launched.signalCode === null) launched.kill('SIGTERM');
  const matches = spawnSync('/usr/bin/pgrep', ['-f', '--', `--user-data-dir=${userDataDir}`], { encoding: 'utf8' });
  for (const pid of (matches.stdout || '').trim().split(/\s+/).filter(Boolean)) {
    if (/^\d+$/.test(pid)) process.kill(Number(pid), 'SIGTERM');
  }
}
