// Static + API server for the Motion Exchange workbench and the runtime
// acceptance harness. Serves only files inside the repository (plus the
// pinned lottie-web bundle from node_modules) and binds to loopback.

import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function safeResolve(root, relPath) {
  const target = path.resolve(root, relPath);
  if (target !== root && !target.startsWith(root + path.sep)) return null;
  return target;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

async function serveFile(res, file, { cache = 'no-cache' } = {}) {
  let info;
  try {
    info = await stat(file);
  } catch {
    sendJson(res, 404, { error: 'not found', file });
    return;
  }
  if (!info.isFile()) {
    sendJson(res, 404, { error: 'not a file', file });
    return;
  }
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, {
    'content-type': MIME[ext] || 'application/octet-stream',
    'content-length': info.size,
    'cache-control': cache,
  });
  const data = await readFile(file);
  res.end(data);
}

const STATIC_PREFIXES = [
  { urlPrefix: '/src/', fsRoot: path.join(REPO_ROOT, 'src') },
  { urlPrefix: '/web/', fsRoot: path.join(REPO_ROOT, 'web') },
  { urlPrefix: '/test/', fsRoot: path.join(REPO_ROOT, 'test') },
  { urlPrefix: '/docs/', fsRoot: path.join(REPO_ROOT, 'docs') },
];

const EXACT_FILES = new Map([
  ['/vendor/lottie.js', path.join(REPO_ROOT, 'node_modules/lottie-web/build/player/lottie.min.js')],
  ['/vendor/lottie-package.json', path.join(REPO_ROOT, 'node_modules/lottie-web/package.json')],
]);

export function createRequestHandler() {
  return async function handler(req, res) {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(url.pathname);

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }

      if (pathname === '/api/health') {
        let lottieVersion = null;
        try {
          const pkg = JSON.parse(await readFile(path.join(REPO_ROOT, 'node_modules/lottie-web/package.json'), 'utf8'));
          lottieVersion = pkg.version;
        } catch { /* dependency not installed yet */ }
        sendJson(res, 200, {
          ok: true,
          service: 'motion-exchange',
          repoRoot: REPO_ROOT,
          lottieVersion,
          time: new Date().toISOString(),
        });
        return;
      }

      if (pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (pathname === '/' || pathname === '/index.html') {
        await serveFile(res, path.join(REPO_ROOT, 'web', 'index.html'));
        return;
      }

      const exact = EXACT_FILES.get(pathname);
      if (exact) {
        await serveFile(res, exact, { cache: 'public, max-age=300' });
        return;
      }

      for (const route of STATIC_PREFIXES) {
        if (pathname.startsWith(route.urlPrefix)) {
          const rel = pathname.slice(route.urlPrefix.length);
          const file = safeResolve(route.fsRoot, rel);
          if (!file) {
            sendJson(res, 403, { error: 'path escapes root' });
            return;
          }
          await serveFile(res, file);
          return;
        }
      }

      sendJson(res, 404, { error: `no route for ${pathname}` });
    } catch (err) {
      sendJson(res, 500, { error: String(err?.message || err) });
    }
  };
}

export function createApp() {
  return http.createServer(createRequestHandler());
}

export function startServer(options = {}) {
  const port = Number(options.port ?? process.env.MX_PORT ?? 4173);
  const host = options.host || process.env.MX_HOST || '127.0.0.1';
  const server = createApp();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve({
        server,
        host,
        port: address.port,
        url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${address.port}/`,
      });
    });
  });
}

export { existsSync };
