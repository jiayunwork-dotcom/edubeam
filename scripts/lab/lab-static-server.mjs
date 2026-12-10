#!/usr/bin/env node
/**
 * Static server that hosts the regression site exactly like the lab site:
 * a root directory containing `lab/blue/` and `lab/green/` mounts, so the
 * served URLs keep the real `/lab/<mount>/...` path prefixes (which is what
 * determines each service worker's scope and relative URL resolution).
 *
 * Plain file serving with correct MIME types and no SPA fallback: missing
 * files are real 404s, so a `.map` URL can never be answered with index.html
 * by the host. The service worker is what provides offline shell navigation.
 */
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, normalize, extname } from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontobject',
  '.txt': 'text/plain; charset=utf-8',
};

export async function startStaticServer({ root, port = 0, log = () => {} } = {}) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(url.pathname);
      const safePath = normalize(join(root, pathname));
      if (!safePath.startsWith(normalize(root))) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('forbidden');
        return;
      }
      const info = await stat(safePath).catch(() => null);
      const filePath = info?.isDirectory() ? join(safePath, 'index.html') : safePath;
      const data = await readFile(filePath);
      res.writeHead(200, {
        'Content-Type': MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(data);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, '127.0.0.1', resolveListen);
  });

  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  log(`[lab-static] serving ${root} on ${baseUrl}`);

  return {
    baseUrl,
    port: address.port,
    root,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const root = process.argv[2] ?? '/tmp/edubeam-lab/lab-site';
  const port = Number(process.argv[3] ?? 8123);
  const server = await startStaticServer({ root, port, log: console.log });
  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
