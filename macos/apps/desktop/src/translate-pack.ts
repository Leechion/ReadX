import { app, dialog, net, type BrowserWindow } from 'electron';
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
const SHA256_HEX = /^[0-9a-f]{64}$/;

export type TranslatePackFetcher = (
  url: string,
  init?: { signal?: AbortSignal },
) => Promise<Response>;

export interface TranslatePackContext {
  bundledRoot: string;
  devRoot: string;
  version: string;
  fetcher?: TranslatePackFetcher;
}

function isFile(target: string): boolean {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function isDir(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function packMarkerExists(root: string): boolean {
  return isFile(path.join(root, PACK_MARKER));
}

/** 验证独立翻译排版引擎包内部的核心二进制、Python/Node 依赖、脚本与字体是否齐备。 */
export function isCompleteTranslatePack(root: string, platform: NodeJS.Platform = process.platform): boolean {
  const pythonBin = platform === 'win32'
    ? path.join('python', 'python.exe')
    : path.join('python', 'bin', 'python3');
  const typstBin = platform === 'win32'
    ? path.join('typst', 'typst.exe')
    : path.join('typst', 'typst');
  const requiredFiles = [
    PACK_MARKER,
    path.join('scripts', 'render-translated-pdf.cjs'),
    path.join('fonts', 'SourceHanSerifSC-Regular.otf'),
    pythonBin,
    typstBin,
    path.join('vendor', 'retainpdf', 'backend', 'pipeline', 'retainpdf_pipeline', 'entrypoints', 'console.py'),
  ];
  return (
    requiredFiles.every((rel) => isFile(path.join(root, rel))) &&
    isDir(path.join(root, 'node_modules'))
  );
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
  // 安装器内置时既可以铺在 resources 根（旧布局），也可以放在
  // resources/translate-pack（新布局）；优先后者，避免往 resources 根
  // 合并 node_modules/python 等重目录。
  if (ctx.bundledRoot) {
    for (const candidate of [path.join(ctx.bundledRoot, 'translate-pack'), ctx.bundledRoot]) {
      if (packMarkerExists(candidate)) {
        return { root: candidate, source: 'bundled' };
      }
    }
  }
  const installed = translatePackDir();
  if (isCompleteTranslatePack(installed)) {
    return { root: installed, source: 'pack' };
  }
  if (ctx.devRoot && packMarkerExists(ctx.devRoot)) {
    return { root: ctx.devRoot, source: 'dev' };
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
  fetcher: TranslatePackFetcher,
  url: string,
  target: string,
  onProgress: (percent: number) => void,
): Promise<void> {
  const response = await fetcher(url, { signal: AbortSignal.timeout(600_000) });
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

export function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function parseSha256Text(raw: string): string {
  const token = raw.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  if (!SHA256_HEX.test(token)) {
    throw new Error('翻译排版引擎包校验失败：SHA-256 校验文件格式无效');
  }
  return token;
}

function extractArchive(archive: string, into: string): Promise<void> {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(into, { recursive: true });
    const child = spawn('tar', ['-xzf', archive, '-C', into], { stdio: 'ignore', windowsHide: true });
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
  const parentDir = path.dirname(translatePackDir());
  fs.mkdirSync(parentDir, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(parentDir, 'translate-pack-install-'));
  const staging = path.join(workDir, 'extract');
  try {
    onProgress(0);
    await extractArchive(archive, staging);
    const extracted = path.join(staging, 'translate-pack');
    if (!isCompleteTranslatePack(extracted)) {
      throw new Error('安装包内容不完整：缺少 Python / Typst / 字体 / 渲染引擎等核心组件');
    }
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
    const recordedSha256 = expectedSha256 ?? (await sha256File(archive));
    fs.writeFileSync(
      path.join(finalDir, MANIFEST_FILE),
      JSON.stringify({ version, sha256: recordedSha256, installedAt: new Date().toISOString() }, null, 2),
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
  const archiveUrl = `${base}.tar.gz`;
  const sha256Url = `${archiveUrl}.sha256`;
  const fetcher: TranslatePackFetcher = ctx.fetcher ?? ((url, init) => net.fetch(url, init));
  const parentDir = path.dirname(translatePackDir());
  fs.mkdirSync(parentDir, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(parentDir, 'translate-pack-download-'));
  try {
    const archive = path.join(workDir, path.basename(archiveUrl));
    onProgress(0);
    // 先取并验证 SHA-256 sidecar（文件名与发版产物一致：*.tar.gz.sha256），缺失或无效时 fail-closed 中止安装。
    let sidecarResponse: Response;
    try {
      sidecarResponse = await fetcher(sha256Url, { signal: AbortSignal.timeout(30_000) });
    } catch (error) {
      throw new Error(`翻译排版引擎包校验失败：无法获取 SHA-256（${error instanceof Error ? error.message : String(error)}）`);
    }
    if (!sidecarResponse.ok) {
      throw new Error(`翻译排版引擎包校验失败：SHA-256 下载返回 HTTP ${sidecarResponse.status}`);
    }
    const expected = parseSha256Text(await sidecarResponse.text());

    await downloadToFile(fetcher, archiveUrl, archive, onProgress);
    onProgress(0);
    const actual = await sha256File(archive);
    if (actual !== expected) {
      throw new Error('翻译排版引擎包校验失败：SHA-256 不匹配，请重试或改用离线安装包');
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
