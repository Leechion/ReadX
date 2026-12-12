import fs from 'node:fs';
import path from 'node:path';

export const APP_SCHEME = 'readx';
export const APP_HOST = 'app';
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;

/** Must match Go server's staticCSP in internal/httpapi/server.go. */
export const STATIC_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob: https://www.gutenberg.org; font-src 'self' data:; worker-src 'self' blob:; " +
  "media-src 'self' blob:; " +
  "connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:*; " +
  "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.icc': 'application/octet-stream',
  '.properties': 'application/octet-stream',
};

export function mimeTypeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? 'application/octet-stream';
}

export type StaticResolution =
  | { ok: true; status: 200; filePath: string; headers: Record<string, string> }
  | { ok: false; status: 400 | 403 | 404; message: string };

/**
 * Resolves a `readx://app/...` URL safely inside `webDist` using the exact same
 * path-traversal guard, extension-missing 404 rule, and SPA index.html fallback
 * as Go's `handleStatic`.
 */
export function resolveStaticAsset(
  webDist: string,
  requestUrl: string,
): StaticResolution {
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return { ok: false, status: 400, message: '非法请求地址' };
  }
  if (url.protocol !== `${APP_SCHEME}:` || url.host !== APP_HOST) {
    return { ok: false, status: 404, message: '未知应用协议或主机' };
  }
  if (url.pathname.startsWith('/v1/')) {
    return { ok: false, status: 404, message: 'API 请求请直连本地后端地址' };
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(url.pathname);
  } catch {
    return { ok: false, status: 400, message: '非法路径编码' };
  }

  const normalized = path.posix.normalize('/' + decoded.replace(/^\/+/, ''));
  const relative = normalized.replace(/^\/+/, '') || 'index.html';
  const root = path.resolve(webDist);
  let candidate = path.resolve(root, ...relative.split('/').filter(Boolean));
  const inside = path.relative(root, candidate);
  if (
    inside === '..' ||
    inside.startsWith('..' + path.sep) ||
    path.isAbsolute(inside)
  ) {
    return { ok: false, status: 403, message: '非法路径' };
  }

  let serveIndexFallback = false;
  try {
    const stat = fs.statSync(candidate);
    if (stat.isDirectory()) serveIndexFallback = true;
  } catch {
    serveIndexFallback = true;
  }

  if (serveIndexFallback) {
    if (path.basename(relative).includes('.')) {
      return { ok: false, status: 404, message: '资源不存在' };
    }
    candidate = path.join(root, 'index.html');
    if (!fs.existsSync(candidate)) {
      return {
        ok: false,
        status: 404,
        message: '前端尚未构建（npm run build -w @cbct/web）',
      };
    }
  }

  const headers: Record<string, string> = {
    'Content-Type': mimeTypeFor(candidate),
    'X-Content-Type-Options': 'nosniff',
  };
  if (path.extname(candidate).toLowerCase() === '.html') {
    headers['Content-Security-Policy'] = STATIC_CSP;
    headers['Cache-Control'] = 'no-cache';
  }
  return { ok: true, status: 200, filePath: candidate, headers };
}

export function createAppProtocolHandler(webDist: string) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(JSON.stringify({ error: '只允许 GET' }), {
        status: 405,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }
    const resolved = resolveStaticAsset(webDist, request.url);
    if (!resolved.ok) {
      return new Response(JSON.stringify({ error: resolved.message }), {
        status: resolved.status,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }
    try {
      const body = await fs.promises.readFile(resolved.filePath);
      const headers = {
        ...resolved.headers,
        'Content-Length': String(body.byteLength),
      };
      return new Response(
        request.method === 'HEAD' ? null : new Uint8Array(body),
        { status: 200, headers },
      );
    } catch {
      return new Response(JSON.stringify({ error: '读取前端资源失败' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }
  };
}
