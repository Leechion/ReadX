import { BrowserWindow, ipcMain } from 'electron';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { BrowserDump, DatabaseDump, StoreDump } from '@cbct/shared';

const LEVELDB_ORIGIN_DIR = /^http_127\.0\.0\.1_(\d+)\.indexeddb\.leveldb$/;
const STAMP_NAME = 'origin-migration-v1.json';
const SNAPSHOT_NAME = 'readx-origin-migration.json';

export interface OriginMigrationStamp {
  version: 1;
  completedAt: string;
  migratedPorts: number[];
  deferredPorts: number[];
}

export function writeFileAtomic(
  target: string,
  content: string,
  mode = 0o600,
): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
  fs.renameSync(tmp, target);
}

export function preferredPortFile(dataRoot: string): string {
  return path.join(dataRoot, 'app', 'server-port.json');
}

export function readPreferredPort(dataRoot: string): number {
  try {
    const raw = fs.readFileSync(preferredPortFile(dataRoot), 'utf8');
    const parsed = JSON.parse(raw) as { port?: unknown };
    const port = typeof parsed.port === 'number' ? parsed.port : Number(parsed.port);
    return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 0;
  } catch {
    return 0;
  }
}

export function migrationStampFile(userData: string): string {
  return path.join(userData, STAMP_NAME);
}

export function migrationSnapshotFile(userData: string): string {
  return path.join(userData, SNAPSHOT_NAME);
}

export function readOriginMigrationStamp(userData: string): OriginMigrationStamp | null {
  try {
    const raw = fs.readFileSync(migrationStampFile(userData), 'utf8');
    const parsed = JSON.parse(raw) as Partial<OriginMigrationStamp>;
    if (
      parsed.version !== 1 ||
      !Array.isArray(parsed.migratedPorts) ||
      !Array.isArray(parsed.deferredPorts)
    ) {
      return null;
    }
    return parsed as OriginMigrationStamp;
  } catch {
    return null;
  }
}

/**
 * Discovers historical `http://127.0.0.1:<port>` ports from IndexedDB LevelDB
 * directories (sorted oldest-to-newest mtime) plus `<dataRoot>/app/server-port.json`
 * (ranked last = highest priority on key collisions).
 */
export function discoverLegacyPorts(userData: string, dataRoot: string): number[] {
  const candidates: Array<{ port: number; mtimeMs: number }> = [];
  const idbDir = path.join(userData, 'IndexedDB');
  if (fs.existsSync(idbDir)) {
    try {
      for (const entry of fs.readdirSync(idbDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const match = LEVELDB_ORIGIN_DIR.exec(entry.name);
        if (!match) continue;
        const port = Number(match[1]);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) continue;
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(path.join(idbDir, entry.name)).mtimeMs;
        } catch {
          mtimeMs = 0;
        }
        candidates.push({ port, mtimeMs });
      }
    } catch {
      // Ignore unreadable IndexedDB directory and rely on server-port.json if available.
    }
  }
  candidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.port - b.port);

  const ordered = candidates.map((c) => c.port);
  const preferred = readPreferredPort(dataRoot);
  if (preferred > 0) ordered.push(preferred);

  // Deduplicate keeping the LAST occurrence so higher-priority ports win.
  const seen = new Set<number>();
  const dedupedReverse: number[] = [];
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const port = ordered[i]!;
    if (seen.has(port)) continue;
    seen.add(port);
    dedupedReverse.push(port);
  }
  return dedupedReverse.reverse();
}

/**
 * Merges snapshots from oldest port to newest port: later dumps overwrite
 * conflicting keys/records while preserving unique older keys and IndexedDB records.
 */
export function mergeBrowserDumps(dumps: readonly BrowserDump[]): BrowserDump {
  const mergedLocal: Record<string, string> = {};
  const dbMap = new Map<
    string,
    {
      version: number;
      stores: Map<
        string,
        {
          meta: Omit<StoreDump, 'entries'>;
          entries: Map<string, StoreDump['entries'][number]>;
        }
      >;
    }
  >();

  for (const dump of dumps) {
    if (!dump || dump.version !== 1) continue;
    Object.assign(mergedLocal, dump.local ?? {});
    for (const db of dump.databases ?? []) {
      let dbBucket = dbMap.get(db.name);
      if (!dbBucket) {
        dbBucket = { version: db.version, stores: new Map() };
        dbMap.set(db.name, dbBucket);
      } else {
        dbBucket.version = Math.max(dbBucket.version, db.version);
      }
      for (const store of db.stores) {
        let storeBucket = dbBucket.stores.get(store.name);
        if (!storeBucket) {
          storeBucket = {
            meta: {
              name: store.name,
              keyPath: store.keyPath,
              autoIncrement: store.autoIncrement,
              indexes: store.indexes,
            },
            entries: new Map(),
          };
          dbBucket.stores.set(store.name, storeBucket);
        }
        for (const entry of store.entries) {
          storeBucket.entries.set(JSON.stringify(entry.key), entry);
        }
      }
    }
  }

  const databases: DatabaseDump[] = [];
  for (const [name, bucket] of dbMap) {
    const stores: StoreDump[] = [];
    for (const s of bucket.stores.values()) {
      stores.push({ ...s.meta, entries: [...s.entries.values()] });
    }
    databases.push({ name, version: bucket.version, stores });
  }
  return { version: 1, local: mergedLocal, databases };
}

function isEmptyDump(dump: BrowserDump): boolean {
  return (
    Object.keys(dump.local).length === 0 &&
    dump.databases.every((db) => db.stores.every((s) => s.entries.length === 0))
  );
}

function resolveSharedBrowserBackupJs(): string | null {
  const candidates = [
    path.join(__dirname, 'node_modules', '@cbct', 'shared', 'dist', 'browserBackup.js'),
    path.resolve(__dirname, '..', '..', '..', 'packages', 'shared', 'dist', 'browserBackup.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

type PortCaptureResult =
  | { status: 'ok'; dump: BrowserDump }
  | { status: 'deferred'; reason: string };

async function captureLegacyPortDump(
  port: number,
  sharedBackupJs: string,
  migratePreloadPath: string,
  timeoutMs = 10_000,
): Promise<PortCaptureResult> {
  const secret = randomBytes(16).toString('hex');
  const nonce = randomBytes(16).toString('hex');
  const scriptSource = fs.readFileSync(sharedBackupJs, 'utf8');

  const html =
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'nonce-${nonce}'; connect-src 'none';">` +
    `</head><body><script type="module" nonce="${nonce}">` +
    `import { captureBrowserBackup } from '/__readx_migrate_backup.mjs';` +
    `(async () => { try { const raw = await captureBrowserBackup(); window.__READX_MIGRATE__.submit(raw); } ` +
    `catch (e) { window.__READX_MIGRATE__.fail(e instanceof Error ? e.message : String(e)); } })();` +
    `</script></body></html>`;

  const httpServer = http.createServer((req, res) => {
    const reqPath = (req.url ?? '/').split('?')[0];
    if (reqPath === '/__readx_migrate') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }
    if (reqPath === '/__readx_migrate_backup.mjs') {
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(scriptSource);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const listening = await new Promise<boolean>((resolve) => {
    const onError = () => {
      httpServer.removeListener('listening', onListening);
      resolve(false);
    };
    const onListening = () => {
      httpServer.removeListener('error', onError);
      resolve(true);
    };
    httpServer.once('error', onError);
    httpServer.once('listening', onListening);
    httpServer.listen(port, '127.0.0.1');
  });

  if (!listening) {
    try {
      httpServer.close();
    } catch {
      /* ignore */
    }
    return { status: 'deferred', reason: `端口 ${port} 暂被占用` };
  }

  let win: BrowserWindow | null = null;
  try {
    win = new BrowserWindow({
      width: 320,
      height: 200,
      show: false,
      webPreferences: {
        preload: migratePreloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
        additionalArguments: [`--readx-migrate-secret=${secret}`],
      },
    });
    const migrationWindow = win;

    const rawJson = await new Promise<string>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`读取历史端口 ${port} 超时`));
      }, timeoutMs);

      const onDone = (_e: Electron.IpcMainEvent, s: unknown, payload: unknown) => {
        if (settled || s !== secret || typeof payload !== 'string') return;
        settled = true;
        cleanup();
        resolve(payload);
      };
      const onError = (_e: Electron.IpcMainEvent, s: unknown, message: unknown) => {
        if (settled || s !== secret) return;
        settled = true;
        cleanup();
        reject(new Error(typeof message === 'string' ? message : '迁移脚本异常'));
      };
      const cleanup = () => {
        clearTimeout(timer);
        ipcMain.removeListener('readx-migrate:done', onDone);
        ipcMain.removeListener('readx-migrate:error', onError);
      };

      ipcMain.on('readx-migrate:done', onDone);
      ipcMain.on('readx-migrate:error', onError);

      migrationWindow.once('closed', () => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error(`迁移窗口提前关闭（端口 ${port}）`));
        }
      });
      void migrationWindow
        .loadURL(`http://127.0.0.1:${port}/__readx_migrate`)
        .catch((err) => {
          if (!settled) {
            settled = true;
            cleanup();
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
    });

    const dump = JSON.parse(rawJson) as BrowserDump;
    return { status: 'ok', dump };
  } catch (error) {
    return {
      status: 'deferred',
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (win && !win.isDestroyed()) {
      win.destroy();
    }
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
}

/**
 * Runs automatic one-time extraction from historical `127.0.0.1:<port>`
 * origins into `<userData>/readx-origin-migration.json`, so `main.tsx` merges
 * them non-destructively into `readx://app` on startup.
 */
export async function runLegacyOriginMigration(opts: {
  userData: string;
  dataRoot: string;
  migratePreloadPath: string;
  log: (msg: string) => void;
}): Promise<void> {
  const { userData, dataRoot, migratePreloadPath, log } = opts;
  const existingStamp = readOriginMigrationStamp(userData);
  if (existingStamp && existingStamp.deferredPorts.length === 0) return;

  const portsToMigrate = existingStamp
    ? existingStamp.deferredPorts
    : discoverLegacyPorts(userData, dataRoot);

  if (portsToMigrate.length === 0) {
    writeFileAtomic(
      migrationStampFile(userData),
      JSON.stringify(
        {
          version: 1,
          completedAt: new Date().toISOString(),
          migratedPorts: [],
          deferredPorts: [],
        } satisfies OriginMigrationStamp,
        null,
        2,
      ) + '\n',
    );
    return;
  }

  const sharedBackupJs = resolveSharedBrowserBackupJs();
  if (!sharedBackupJs) {
    log('跳过历史端口数据迁移：未找到 @cbct/shared/dist/browserBackup.js');
    return;
  }

  const capturedDumps: BrowserDump[] = [];
  const snapshotPath = migrationSnapshotFile(userData);
  if (fs.existsSync(snapshotPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as BrowserDump;
      if (prev.version === 1) capturedDumps.push(prev);
    } catch {
      /* Ignore corrupt partial snapshot */
    }
  }

  const newlyMigrated: number[] = [];
  const stillDeferred: number[] = [];
  for (const port of portsToMigrate) {
    const result = await captureLegacyPortDump(port, sharedBackupJs, migratePreloadPath);
    if (result.status === 'ok') {
      newlyMigrated.push(port);
      if (!isEmptyDump(result.dump)) capturedDumps.push(result.dump);
    } else {
      log(`延迟迁移历史端口 ${port}：${result.reason}`);
      stillDeferred.push(port);
    }
  }

  if (capturedDumps.length > 0) {
    const merged = mergeBrowserDumps(capturedDumps);
    if (!isEmptyDump(merged)) {
      writeFileAtomic(snapshotPath, JSON.stringify(merged));
    }
  }

  const nextStamp: OriginMigrationStamp = {
    version: 1,
    completedAt: new Date().toISOString(),
    migratedPorts: [
      ...new Set([...(existingStamp?.migratedPorts ?? []), ...newlyMigrated]),
    ],
    deferredPorts: stillDeferred,
  };
  writeFileAtomic(migrationStampFile(userData), JSON.stringify(nextStamp, null, 2) + '\n');
  if (newlyMigrated.length > 0) {
    log(`已完成历史端口数据提取（ports=${newlyMigrated.join(',')}，deferred=${stillDeferred.length}）`);
  }
}
