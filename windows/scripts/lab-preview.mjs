// Browser-preview launcher: vite dev only (no Electron shell).
// The Go server is expected to be running with dev-info written
// (scripts/dev.mjs equivalent minus the shell), so the vite proxy
// can attach auth server-side.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.CBCT_VITE_PORT = process.env.CBCT_VITE_PORT || '5183';
const logPath = path.join(os.tmpdir(), 'readx-lab-preview.log');
const log = fs.createWriteStream(logPath, { flags: 'a' });
log.write(`\n==== lab-preview start ${new Date().toISOString()} cwd=${root} ====\n`);

const child = spawn('npm', ['run', 'dev', '-w', '@cbct/web'], {
  cwd: root,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: process.env,
  shell: process.platform === 'win32',
});
child.stdout.on('data', (c) => { log.write(c); process.stdout.write(c); });
child.stderr.on('data', (c) => { log.write(c); process.stderr.write(c); });
child.on('exit', (code, sig) => {
  log.write(`\n==== vite exited code=${code} sig=${sig} ====\n`);
  process.exit(code ?? 0);
});
child.on('error', (err) => {
  log.write(`\n==== spawn error: ${err} ====\n`);
  process.exit(1);
});

// Never exit on stdin EOF — the preview host closes our stdin.
process.stdin.resume();
process.stdin.on('end', () => { /* keep alive */ });
