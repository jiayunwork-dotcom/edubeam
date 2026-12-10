#!/usr/bin/env node
/**
 * A tiny local Sentry-compatible receiver for the terminal regression.
 *
 * It implements just enough of the Sentry API that @sentry/vite-plugin's
 * sentry-cli upload (release creation, commit association, the chunk-upload
 * capability probe and the legacy release-files multipart upload) completes
 * against `SENTRY_URL=http://127.0.0.1:<port>`, and it stores every received
 * artifact together with an index so the regression can resolve positions
 * with the exact maps the build uploaded.
 *
 * Zero dependencies. Exported for the orchestrator; runnable standalone:
 *   node scripts/lab/sentry-receiver.mjs [port] [storeDir]
 */
import { createServer } from 'node:http';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

export function parseMultipart(body, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType ?? '');
  if (!match) return [];
  const boundary = `--${(match[1] || match[2]).trim()}`;
  const parts = [];
  let start = body.indexOf(boundary);
  while (start !== -1) {
    const next = body.indexOf(boundary, start + boundary.length);
    if (next === -1) break;
    let part = body.subarray(start + boundary.length, next);
    if (part.subarray(0, 2).toString('latin1') === '\r\n') part = part.subarray(2);
    if (part.subarray(part.length - 2).toString('latin1') === '\r\n') part = part.subarray(0, part.length - 2);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd !== -1) {
      const headers = part.subarray(0, headerEnd).toString('utf8');
      const data = part.subarray(headerEnd + 4);
      const name = /name="([^"]*)"/i.exec(headers)?.[1] ?? null;
      const filename = /filename="([^"]*)"/i.exec(headers)?.[1] ?? null;
      const contentTypePart = /Content-Type:\s*([^\r\n]+)/i.exec(headers)?.[1]?.trim() ?? null;
      parts.push({ name, filename, contentType: contentTypePart, data });
    }
    start = next;
  }
  return parts;
}

export async function startSentryReceiver({ port = 0, storeDir, log = () => {} } = {}) {
  await mkdir(join(storeDir, 'artifacts'), { recursive: true });
  const uploads = [];
  const requests = [];
  const releases = new Map();

  const server = createServer(async (req, res) => {
    const id = requests.length + 1;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = Buffer.concat(chunks);
    if (req.headers['content-encoding'] === 'gzip') {
      try {
        body = gunzipSync(body);
      } catch {
        /* keep raw body */
      }
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const record = {
      id,
      method: req.method,
      path: url.pathname,
      query: url.search,
      contentType: req.headers['content-type'] ?? null,
      bytes: body.length,
      at: new Date().toISOString(),
    };
    requests.push(record);
    log(`[sentry-receiver] ${req.method} ${url.pathname}${url.search} (${body.length} bytes)`);
    await writeFile(join(storeDir, `request-${id}.body`), body).catch(() => {});

    const json = (obj, status = 200) => {
      const payload = JSON.stringify(obj);
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(payload) });
      res.end(payload);
    };

    try {
      // sentry-cli probes chunked upload capabilities first.
      if (req.method === 'GET' && url.pathname.endsWith('/chunk-upload/')) {
        return json({
          url: `http://127.0.0.1:${server.address().port}/api/0/organizations/ctu-prague/chunk-upload/`,
          chunkSize: 8 * 1024 * 1024,
          chunk_size: 8 * 1024 * 1024,
          chunksPerRequest: 64,
          chunks_per_request: 64,
          maxRequestSize: 64 * 1024 * 1024,
          max_request_size: 64 * 1024 * 1024,
          concurrency: 4,
          hashAlgorithm: 'sha1',
          compression: ['gzip'],
          accept: ['application/json'],
        });
      }

      // Release creation (the plugin and/or the CLI may POST twice for one release).
      if (req.method === 'POST' && /\/releases\/?$/.test(url.pathname)) {
        let payload = {};
        try {
          payload = JSON.parse(body.toString('utf8') || '{}');
        } catch {
          /* non-JSON */
        }
        const version = payload.version ?? payload.name ?? `release-${id}`;
        if (!releases.has(version)) {
          releases.set(version, { id: randomUUID(), version, dateCreated: new Date().toISOString() });
        }
        return json(releases.get(version));
      }

      // `sentry-cli releases finalize` issues PUT .../releases/<version> and
      // deserializes a Release object; `version` is the required field.
      if (req.method === 'PUT' && /\/releases\/[^/]+\/?$/.test(url.pathname)) {
        const version = decodeURIComponent(url.pathname.split('/').filter(Boolean).pop());
        const existing = releases.get(version) ?? { id: randomUUID(), version, dateCreated: new Date().toISOString() };
        existing.dateReleased = new Date().toISOString();
        releases.set(version, existing);
        return json({ ...existing, dateReleased: existing.dateReleased, projects: [], lastCommit: null });
      }

      // Commit association from `sentry-cli releases set-commits --auto`.
      if (req.method === 'POST' && /\/releases\/[^/]+\/commits\/?$/.test(url.pathname)) {
        return json({ id: randomUUID(), commits: [], errors: [] });
      }
      if (req.method === 'GET' && /\/releases\/[^/]+\/commits\/?$/.test(url.pathname)) {
        return json([]);
      }

      // `set-commits --auto` looks up the organization's repositories.
      if (req.method === 'GET' && /\/organizations\/[^/]+\/repos\/?$/.test(url.pathname)) {
        return json([]);
      }

      // Existing release files listing (pagination cursor is ignored).
      if (req.method === 'GET' && /\/releases\/[^/]+\/files\/?$/.test(url.pathname)) {
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end('[]');
      }

      // Legacy release-files upload: one multipart request per file (or batch).
      if (req.method === 'POST' && /\/releases\/[^/]+\/files\/?$/.test(url.pathname)) {
        const releaseMatch = url.pathname.match(/\/releases\/([^/]+)\/files\/?$/);
        const release = releaseMatch ? decodeURIComponent(releaseMatch[1]) : 'unknown';
        const parts = parseMultipart(body, req.headers['content-type']);
        const files = [];
        for (const part of parts) {
          if (!part.filename) continue;
          const safeName = `${id}-${part.filename}`.replace(/[^\w.\-]+/g, '_');
          const storedPath = join(storeDir, 'artifacts', safeName);
          await writeFile(storedPath, part.data);
          const fileRecord = {
            filename: part.filename,
            storedName: safeName,
            storedPath,
            size: part.data.length,
            sha1: createHash('sha1').update(part.data).digest('hex'),
          };
          files.push(fileRecord);
          uploads.push({ requestId: id, release, ...fileRecord, at: record.at });
        }
        await writeFile(join(storeDir, 'uploads.json'), JSON.stringify(uploads, null, 2));
        const first = files[0] ?? { filename: 'file', sha1: createHash('sha1').update(body).digest('hex'), size: body.length };
        return json({
          id: randomUUID(),
          sha1: first.sha1,
          name: first.filename,
          size: first.size,
          dateCreated: new Date().toISOString(),
          headers: {},
        });
      }

      // Artifact-bundle / chunk endpoints (used by newer upload paths): accept
      // and store whatever multipart or JSON bundle arrives.
      if (req.method === 'POST' && /\/(artifact-bundles|chunk-upload)\/?$/.test(url.pathname)) {
        const contentType = req.headers['content-type'] ?? '';
        if (contentType.includes('multipart')) {
          for (const part of parseMultipart(body, contentType)) {
            if (part.filename) {
              const safeName = `${id}-${part.filename}`.replace(/[^\w.\-]+/g, '_');
              const storedPath = join(storeDir, 'artifacts', safeName);
              await writeFile(storedPath, part.data);
              uploads.push({
                requestId: id,
                release: null,
                filename: part.filename,
                storedName: safeName,
                storedPath,
                size: part.data.length,
                sha1: createHash('sha1').update(part.data).digest('hex'),
                at: record.at,
              });
            }
          }
          await writeFile(join(storeDir, 'uploads.json'), JSON.stringify(uploads, null, 2));
        }
        return json({ id: randomUUID(), state: 'created', missingChunks: [], missing_chunks: [] });
      }

      // Organization/project lookups and anything else the CLI may probe.
      if (req.method === 'GET') {
        return json({ id: randomUUID(), slug: 'ctu-prague', name: 'ctu-prague', status: { id: 0 } });
      }
      return json({ id: randomUUID(), status: 'ok' });
    } catch (err) {
      log(`[sentry-receiver] handler error: ${String(err)}`);
      return json({ error: String(err) }, 500);
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, '127.0.0.1', resolveListen);
  });

  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  log(`[sentry-receiver] listening on ${baseUrl}, store=${storeDir}`);

  return {
    baseUrl,
    port: address.port,
    storeDir,
    uploads,
    requests,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
    async loadUploads() {
      try {
        return JSON.parse(await readFile(join(storeDir, 'uploads.json'), 'utf8'));
      } catch {
        return [];
      }
    },
  };
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const port = Number(process.argv[2] ?? 18099);
  const storeDir = process.argv[3] ?? join(process.cwd(), '.lab-sentry-store');
  const receiver = await startSentryReceiver({ port, storeDir, log: console.log });
  const shutdown = async () => {
    await receiver.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
