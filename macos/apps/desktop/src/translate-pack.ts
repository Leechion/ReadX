import { app, dialog, type BrowserWindow } from 'electron';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TranslatePackStatus } from '@cbct/shared';

/**
 * 翻译排版引擎包（Python + typst + 字体 + RPR 引擎）独立于安装包按需分发。
 * 安装器里没有这些资源时，桌面壳负责从 GitHub Release 下载校验解压，或导入
 * 离线安装包；Go server 只认 READX_RESOURCES_DIR 指向的目录。
 */

const PACK_MARKER = path.join('rendering-engine', 'engine', 'bin', 'rpr-retain.js');
const DOWNLOAD_HOST = 'https://github.com/Leechion/ReadX/releases/download';
const MANIFEST_FILE = 'manifest.json';

export interface TranslatePackContext {
  bundledRoot: string;
  devRoot: string;
  version: string;
}

function packMarkerExists(root: string): boolean {
  try {
    return fs.statSync(path.join(root, PACK_MARKER)).isFile();
  } catch {
    return false;
  }
}

export function translatePackDir(): string {
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(local, 'CBCTReading', 'runtime', 'translate-pack');
  }
  return path.join(app.getPath('userData'), 'translate-pack');
}

export type TranslatePackSource = 'bundled' | 'pack' | 'dev';

export function resolveTranslatePackRoot(
  ctx: TranslatePackContext,
): { root: string; source: TranslatePackSource } | null {
  const candidates: Array<[string, TranslatePackSource]> = [
    [ctx.bundledRoot, 'bundled'],
    [translatePackDir(), 'pack'],
    [ctx.devRoot, 'dev'],
  ];
  for (const [root, source] of candidates) {
    if (root && packMarkerExists(root)) return { root, source };
  }
  return null;
}

function readManifestVersion(root: string): string | null {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, MANIFEST_FILE), 'utf8')) as { version?: unknown };
    return typeof manifest.version === 'string' ? manifest.version : null;
  } catch {
    return null;
  }
}

export function translatePackStatus(ctx: TranslatePackContext): TranslatePackStatus {
  const resolved = resolveTranslatePackRoot(ctx);
  if (!resolved) return { installed: false, version: null, root: null, bundledWithApp: false };
  const version = resolved.source === 'pack' ? readManifestVersion(resolved.root) ?? ctx.version : ctx.version;
  return { installed: true, version, root: resolved.root, bundledWithApp: resolved.source !== 'pack' };
}

async function downloadToFile(
  url: string,
  target: string,
  onProgress: (percent: number) => void,
): Promise<void> {
  const response = await fetch(url, { signal: AbortSignal.timeout(600_000) });
  if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}（${path.basename(url)}）`);
  const total = Number(response.headers.get('content-length') ?? 0);
  const body = response.body;
  if (!body) throw new Error('下载失败：响应没有内容');
  const reader = body.getReader();
  const handle = fs.openSync(target, 'w');
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      fs.writeSync(handle, value);
      received += value.byteLength;
      if (total > 0) onProgress(Math.min(100, Math.round((received / total) * 100)));
    }
  } finally {
    fs.closeSync(handle);
  }
}

function sha256File(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function extractArchive(archive: string, into: string): Promise<void> {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(into, { recursive: true });
    const child = spawn('tar', ['-xzf', archive, '-C', into], { stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`解压翻译排版引擎包失败（tar exit ${code}）`));
    });
  });
}

async function installArchive(
  archive: string,
  expectedSha256: string | null,
  version: string,
  onProgress: (percent: number) => void,
): Promise<void> {
  const workDir = path.join(path.dirname(translatePackDir()), `translate-pack-install-${process.pid}`);
  const staging = path.join(workDir, 'extract');
  try {
    onProgress(0);
    await extractArchive(archive, staging);
    const extracted = path.join(staging, 'translate-pack');
    if (!packMarkerExists(extracted)) throw new Error('安装包内容不完整：缺少渲染引擎（rendering-engine）');
    const finalDir = translatePackDir();
    fs.mkdirSync(path.dirname(finalDir), { recursive: true });
    const stale = `${finalDir}.old-${process.pid}`;
    let hadStale = false;
    if (fs.existsSync(finalDir)) {
      fs.renameSync(finalDir, stale);
      hadStale = true;
    }
    try {
      fs.renameSync(extracted, finalDir);
    } catch (error) {
      if (hadStale) fs.renameSync(stale, finalDir);
      throw error;
    }
    if (hadStale) fs.rmSync(stale, { recursive: true, force: true });
    fs.writeFileSync(
      path.join(finalDir, MANIFEST_FILE),
      JSON.stringify({ version, sha256: expectedSha256 ?? sha256File(archive), installedAt: new Date().toISOString() }, null, 2),
      'utf8',
    );
    onProgress(100);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

export async function installTranslatePack(
  ctx: TranslatePackContext,
  onProgress: (percent: number) => void,
): Promise<void> {
  const platform = process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : process.platform;
  const base = `${DOWNLOAD_HOST}/v${ctx.version}/ReadX-Translate-Pack-${platform}-${process.arch}-${ctx.version}`;
  const workDir = path.join(path.dirname(translatePackDir()), `translate-pack-download-${process.pid}`);
  fs.mkdirSync(workDir, { recursive: true });
  try {
    const archive = path.join(workDir, path.basename(`${base}.tar.gz`));
    onProgress(0);
    await downloadToFile(`${base}.tar.gz`, archive, onProgress);
    let expected: string | null = null;
    try {
      const sidecarResponse = await fetch(`${base}.sha256`, { signal: AbortSignal.timeout(30_000) });
      if (sidecarResponse.ok) {
        expected = (await sidecarResponse.text()).trim().split(/\s+/)[0]?.toLowerCase() ?? null;
      }
    } catch {
      // Sidecar unavailable; fall back to recording what we downloaded.
    }
    if (expected) {
      onProgress(0);
      const actual = sha256File(archive);
      if (actual !== expected) throw new Error('翻译排版引擎包校验失败：SHA-256 不匹配，请重试或改用离线安装包');
    }
    await installArchive(archive, expected, ctx.version, onProgress);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

export async function chooseTranslatePackArchive(
  window: BrowserWindow | null,
): Promise<string | null> {
  const options = {
    title: '选择翻译排版引擎安装包',
    properties: ['openFile' as const],
    filters: [{ name: 'ReadX Translate Pack', extensions: ['gz'] }],
  };
  const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
  return result.canceled ? null : result.filePaths[0] ?? null;
}

export async function installTranslatePackFromFile(
  archive: string,
  version: string,
  onProgress: (percent: number) => void,
): Promise<void> {
  await installArchive(archive, null, version, onProgress);
}
