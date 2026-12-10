#!/usr/bin/env node
/**
 * Terminal end-to-end regression for the EduBeam source-map / dual-mount fix.
 *
 * It performs the exact workflow from the release task:
 *   1. starts a local Sentry-compatible receiver;
 *   2. runs `VITE_BASE=./ npm run build` with SENTRY_URL/SENTRY_AUTH_TOKEN
 *      pointing at the receiver (the build's postbuild step leaves dist
 *      map-free, while the receiver keeps the uploaded maps);
 *   3. copies the ONE build verbatim into <workdir>/lab-site/lab/{blue,green};
 *   4. serves the site and checks every required URL over HTTP;
 *   5. fetches the actual entry script from BOTH mounts and resolves one
 *      position per mount through the RECEIVED map to the exact repo file,
 *      line and column;
 *   6. drives real Chromium (when available) through SW registration,
 *      offline deep links and the map probes.
 *
 * Exit code is 0 only when every hard assertion passes. Browser launch
 * failure (e.g. missing system libraries in a minimal CI image) skips phase 6
 * with a warning instead of failing the Node-level regression.
 *
 * Options: --skip-build | --skip-browser | --keep | --workdir <dir>
 */
import { spawn } from 'node:child_process';
import { cp, rm, mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { startSentryReceiver } from './sentry-receiver.mjs';
import { startStaticServer } from './lab-static-server.mjs';
import { chooseAndResolvePosition } from './sourcemap-resolve.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');

const args = process.argv.slice(2);
const hasFlag = (name) => args.includes(name);
const optionValue = (name, fallback) => {
  const i = args.indexOf(name);
  return i !== -1 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};
const skipBuild = hasFlag('--skip-build');
const skipBrowser = hasFlag('--skip-browser');
const keep = hasFlag('--keep');
const workdir = optionValue('--workdir', join(tmpdir(), 'edubeam-lab-regression'));

const results = [];
const check = (name, condition, detail = '') => {
  results.push({ name, ok: Boolean(condition), detail: String(detail) });
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!condition) process.exitCode = 1;
};

async function walkFiles(dir) {
  const out = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walkFiles(full)));
    else out.push(full);
  }
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchText(url, options, attempt = 0) {
  try {
    const res = await fetch(url, options);
    const text = await res.text();
    return { status: res.status, contentType: res.headers.get('content-type') ?? '', text, headers: res.headers };
  } catch (err) {
    // Local keep-alive sockets can occasionally be reset; retry a few times.
    if (attempt < 4) {
      await sleep(150 * (attempt + 1));
      return fetchText(url, options, attempt + 1);
    }
    throw err;
  }
}

async function runBrowserPhase({ siteBase, mounts, entryByMount, workdir }) {
  if (skipBrowser) {
    console.log('SKIP  browser phase (--skip-browser)');
    return { skipped: true, reason: 'flag' };
  }
  let chromium;
  let browserInstance = null;
  try {
    ({ chromium } = await import('playwright'));
    browserInstance = await chromium.launch({ headless: true });
  } catch (err) {
    console.log(`SKIP  browser phase (Chromium unavailable: ${String(err.message ?? err).split('\n')[0]})`);
    return { skipped: true, reason: String(err) };
  }

  const browserReport = {};
  try {
    for (const mount of mounts) {
      const base = `${siteBase}/lab/${mount}`;
      const context = await browserInstance.newContext({ viewport: { width: 1280, height: 900 } });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e.message ?? e)));

      await page.goto(`${base}/`, { waitUntil: 'load', timeout: 60000 }).catch(() => {});
      await page.waitForTimeout(4500);

      const swInfo = await page.evaluate(async () => {
        const reg = await navigator.serviceWorker?.getRegistration();
        const cacheNames = await caches.keys();
        const keys = [];
        for (const name of cacheNames) {
          const cache = await caches.open(name);
          for (const req of await cache.keys()) keys.push(new URL(req.url).pathname);
        }
        return { scope: reg?.scope ?? null, script: reg?.active?.scriptURL ?? null, keys };
      });
      check(`[browser:${mount}] SW scope is the mount directory`, swInfo.scope === `${base}/`, swInfo.scope);
      check(`[browser:${mount}] SW script served from mount`, swInfo.script === `${base}/sw.js`, swInfo.script);
      check(
        `[browser:${mount}] precache keys belong to the mount`,
        swInfo.keys.length >= 9 && swInfo.keys.every((k) => k.startsWith(`/lab/${mount}/`)),
        `${swInfo.keys.length} keys`,
      );

      await context.setOffline(true);
      await page.waitForTimeout(300);

      for (const deepPath of ['/draft?template=beam.map', '/draft.map/review']) {
        const probe = await context.newPage();
        let navError = null;
        try {
          const resp = await probe.goto(`${base}${deepPath}`, { waitUntil: 'load', timeout: 25000 });
          await probe.waitForTimeout(2500);
          const state = await probe.evaluate(() => ({
            appChildren: document.querySelector('#app')?.children.length ?? 0,
            vApp: Boolean(document.querySelector('.v-application')),
            edu: /edubeam/i.test(document.body.innerText),
            baseHref: document.querySelector('base')?.getAttribute('href') ?? null,
            scripts: Array.from(document.querySelectorAll('script[src]')).map((s) => s.src),
            styles: Array.from(document.querySelectorAll('link[rel="stylesheet"]')).map((l) => l.href),
          }));
          check(`[browser:${mount}] ${deepPath} navigation returns 200`, resp?.status() === 200, `status ${resp?.status()}`);
          check(`[browser:${mount}] ${deepPath} renders the mount homepage`, state.appChildren > 0 && state.vApp && state.edu, JSON.stringify({ appChildren: state.appChildren, vApp: state.vApp }));
          // The injected <base> is the path-only mount root the SW derived
          // from its own URL (getAttribute returns the attribute as written).
          check(`[browser:${mount}] ${deepPath} pins <base> to the mount`, state.baseHref === `/lab/${mount}/`, state.baseHref);
          check(
            `[browser:${mount}] ${deepPath} loads entry script from the mount`,
            state.scripts.some((u) => u === `${base}/${entryByMount[mount]}`),
            state.scripts.join(', '),
          );
          check(
            `[browser:${mount}] ${deepPath} loads styles from the mount`,
            state.styles.some((u) => u.startsWith(`${base}/assets/`) && u.endsWith('.css')),
            state.styles.join(', '),
          );
        } catch (err) {
          navError = String(err.message ?? err);
          check(`[browser:${mount}] ${deepPath} loads offline`, false, navError);
        } finally {
          await probe.close().catch(() => {});
        }
      }

      for (const mapPath of ['/sw.js.map?audit=1', `/${entryByMount[mount]}.map`]) {
        const probe = await context.newPage();
        try {
          const resp = await probe.goto(`${base}${mapPath}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
          await probe.waitForTimeout(600);
          const body = await probe.content().catch(() => '');
          const isHome = /<title>EduBeam/.test(body) || /id="app"/.test(body);
          check(`[browser:${mount}] ${mapPath} is refused (404)`, resp?.status() === 404, `status ${resp?.status()}`);
          check(`[browser:${mount}] ${mapPath} never returns the cached homepage`, !isHome);
        } catch (err) {
          // Offline + SW decline would also be acceptable, but our worker answers 404.
          check(`[browser:${mount}] ${mapPath} is not served as a map/homepage`, false, String(err.message ?? err));
        } finally {
          await probe.close().catch(() => {});
        }
      }

      browserReport[mount] = { swInfo, pageErrors: errors.slice(0, 5) };
      await context.close();
    }
  } finally {
    await browserInstance.close().catch(() => {});
  }
  return { skipped: false, report: browserReport };
}

async function main() {
  console.log(`\n=== EduBeam lab regression (repo=${repoRoot}) ===\n`);
  if (!keep) await rm(workdir, { recursive: true, force: true });
  await mkdir(workdir, { recursive: true });

  // 1) Local Sentry receiver.
  const receiver = await startSentryReceiver({
    port: 0,
    storeDir: join(workdir, 'sentry-store'),
    log: (line) => console.log(line),
  });
  console.log(`Receiver: ${receiver.baseUrl}`);

  // 2) The one relative build, uploading its maps to the receiver. The build
  // is spawned asynchronously: the receiver runs in this same event loop and a
  // blocking spawnSync would starve its HTTP handling for the whole build.
  let buildExit = 0;
  if (skipBuild) {
    console.log('SKIP  build (--skip-build); using existing dist/');
  } else {
    console.log('Running VITE_BASE=./ npm run build with Sentry upload to local receiver...');
    const started = Date.now();
    buildExit = await new Promise((resolvePromise) => {
      const child = spawn('npm', ['run', 'build'], {
        cwd: repoRoot,
        stdio: 'inherit',
        detached: true,
        env: {
          ...process.env,
          VITE_BASE: './',
          SENTRY_URL: receiver.baseUrl,
          SENTRY_AUTH_TOKEN: 'lab-local-token',
          SENTRY_ORG: 'ctu-prague',
          SENTRY_PROJECT: 'edubeam-app',
        },
      });
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
        resolvePromise(124);
      }, 300000);
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        console.error(String(err));
        resolvePromise(1);
      });
      child.on('exit', (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise(code ?? (signal ? 1 : 0));
      });
    });
    console.log(`Build finished in ${((Date.now() - started) / 1000).toFixed(1)}s (exit ${buildExit})`);
    check('relative build with local Sentry receiver succeeds', buildExit === 0, `exit ${buildExit}`);
  }

  const distDir = join(repoRoot, 'dist');
  const distExists = existsSync(join(distDir, 'index.html'));
  check('dist/index.html exists', distExists);

  // 3) dist hygiene assertions on the build output.
  const distFiles = await walkFiles(distDir);
  const mapFiles = distFiles.filter((f) => f.endsWith('.map'));
  check('dist contains no standalone .map files', mapFiles.length === 0, mapFiles.map((f) => f.replace(distDir, '')).join(', '));
  const mapRefs = [];
  for (const file of distFiles) {
    if (!/\.(js|mjs|css|html|json|webmanifest|svg)$/i.test(file)) continue;
    const content = await readFile(file, 'utf8').catch(() => '');
    if (/sourceMappingURL/i.test(content)) mapRefs.push(file.replace(distDir, ''));
  }
  check('delivered text assets contain no sourceMappingURL', mapRefs.length === 0, mapRefs.join(', '));
  for (const required of ['index.html', 'manifest.webmanifest', 'sw.js', 'favicon.ico', 'pwa-192.png', 'pwa-512.png', 'pwa-maskable-512.png']) {
    check(`dist/${required} is present`, existsSync(join(distDir, required)));
  }
  const indexHtml = await readFile(join(distDir, 'index.html'), 'utf8');
  const entryFilename = /src="\.(?:\/)?(assets\/index-[^"]+\.js)"/.exec(indexHtml)?.[1] ?? null;
  check('index.html references the relative entry chunk', Boolean(entryFilename), entryFilename ?? 'not found');
  const cssFilename = /href="\.(?:\/)?(assets\/index-[^"]+\.css)"/.exec(indexHtml)?.[1] ?? null;
  check('index.html references the relative stylesheet', Boolean(cssFilename), cssFilename ?? 'not found');

  // 4) Receiver received this build's maps.
  const uploads = await receiver.loadUploads();
  const receivedMaps = uploads.filter((u) => u.filename?.endsWith('.map'));
  check('local Sentry receiver received source-map uploads', receivedMaps.length > 0, receivedMaps.map((u) => u.filename).join(', '));

  // 5) Copy the SAME build verbatim into both mounts.
  const siteRoot = join(workdir, 'lab-site');
  for (const mount of ['blue', 'green']) {
    const dest = join(siteRoot, 'lab', mount);
    await rm(dest, { recursive: true, force: true });
    await cp(distDir, dest, { recursive: true });
  }
  const site = await startStaticServer({ root: siteRoot, port: 0, log: (line) => console.log(line) });
  console.log(`Site: ${site.baseUrl} (${siteRoot})`);

  const mounts = ['blue', 'green'];
  const entryByMount = {};
  const resolutions = {};

  // 6) HTTP availability + 404 for map addresses, and per-mount resolution.
  for (const mount of mounts) {
   try {
    const base = `${site.baseUrl}/lab/${mount}`;
    const home = await fetchText(`${base}/`);
    check(`[${mount}] homepage 200 and is the EduBeam shell`, home.status === 200 && home.text.includes('id="app"') && home.text.includes('./assets/'), `status ${home.status}`);
    const entry = /src="\.(?:\/)?(assets\/index-[^"]+\.js)"/.exec(home.text)?.[1] ?? entryFilename;
    entryByMount[mount] = entry;

    const entryResp = await fetchText(`${base}/${entry}`);
    check(`[${mount}] entry script accessible`, entryResp.status === 200 && entryResp.text.length > 1_000_000, `${entryResp.status}, ${entryResp.text.length} bytes`);
    check(`[${mount}] served entry has no mapping address`, !/sourceMappingURL/i.test(entryResp.text));

    const cssResp = await fetchText(`${base}/${cssFilename}`);
    check(`[${mount}] stylesheet accessible`, cssResp.status === 200 && cssResp.contentType.includes('text/css'), `${cssResp.status} ${cssResp.contentType}`);

    const manifestResp = await fetchText(`${base}/manifest.webmanifest`);
    check(`[${mount}] manifest.webmanifest accessible`, manifestResp.status === 200 && manifestResp.contentType.includes('manifest+json'), `${manifestResp.status} ${manifestResp.contentType}`);
    const manifestJson = JSON.parse(manifestResp.text);
    check(`[${mount}] manifest start_url/scope stay relative`, manifestJson.start_url === './' && manifestJson.scope === './', `start_url=${manifestJson.start_url} scope=${manifestJson.scope}`);

    for (const icon of ['pwa-192.png', 'pwa-512.png', 'pwa-maskable-512.png', 'favicon.ico', 'apple-touch-icon.png']) {
      const iconResp = await fetchText(`${base}/${icon}`);
      check(`[${mount}] icon ${icon} accessible`, iconResp.status === 200, `status ${iconResp.status}`);
    }

    const swResp = await fetchText(`${base}/sw.js`);
    check(`[${mount}] sw.js accessible and carries the guard`, swResp.status === 200 && swResp.text.includes('Source maps are build-time only') && swResp.text.includes('SKIP_WAITING'), `status ${swResp.status}`);

    const swMapProbe = await fetchText(`${base}/sw.js.map?audit=1`);
    check(`[${mount}] sw.js.map?audit=1 is a 404 (no map, no homepage)`, swMapProbe.status === 404 && !swMapProbe.text.includes('id="app"'), `status ${swMapProbe.status}`);
    const entryMapProbe = await fetchText(`${base}/${entry}.map`);
    check(`[${mount}] entry .map is a 404`, entryMapProbe.status === 404 && !entryMapProbe.text.includes('id="app"'), `status ${entryMapProbe.status}`);

    // 7) Resolve a position from the ACTUALLY SERVED entry using the RECEIVED map.
    try {
      const entryBase = entry.split('/').pop();
      let matched = null;
      const mapRecords = uploads.filter((u) => u.filename?.endsWith('.map') || u.storedName?.endsWith('.map'));
      // Prefer the received map whose `file` names the exact served chunk.
      for (const record of mapRecords) {
        const mapJson = JSON.parse(readFileSync(record.storedPath, 'utf8'));
        if (mapJson.file === entryBase) {
          matched = { record, mapJson };
          break;
        }
      }
      // The debug-id prepare step can rename the upload; fall back to the map
      // that actually resolves the served bundle into repository sources.
      let anchor = null;
      if (matched) {
        anchor = chooseAndResolvePosition(entryResp.text, matched.mapJson, { repoRoot });
      } else {
        for (const record of mapRecords) {
          const mapJson = JSON.parse(readFileSync(record.storedPath, 'utf8'));
          try {
            anchor = chooseAndResolvePosition(entryResp.text, mapJson, { repoRoot });
            matched = { record, mapJson };
            break;
          } catch {
            /* try the next received map */
          }
        }
      }
      if (!anchor || !matched) throw new Error(`No received map resolves entry ${entryBase}; received maps: ${mapRecords.map((u) => u.filename).join(', ')}`);

      resolutions[mount] = { upload: matched.record.filename, anchor };
      const relFile = anchor.resolved.file.replace(`${repoRoot}/`, '');
      check(
        `[${mount}] served entry position resolves via received ${matched.record.filename} to repo ${relFile}:${anchor.resolved.line}:${anchor.resolved.column}`,
        existsSync(anchor.resolved.file) && anchor.resolved.line > 0 && anchor.resolved.column >= 0,
        `generated ${anchor.generated.line}:${anchor.generated.column} token=${anchor.token}`,
      );
    } catch (err) {
      check(`[${mount}] source-map resolution from receiver artifacts`, false, String(err.message ?? err));
    }
   } catch (err) {
     check(`[${mount}] HTTP/deployment phase completed`, false, String(err.message ?? err));
   }
  }

  // 8) Real browser offline matrix.
  const browser = await runBrowserPhase({ siteBase: site.baseUrl, mounts, entryByMount, workdir });

  const report = {
    at: new Date().toISOString(),
    repoRoot,
    buildExit,
    receiverBaseUrl: receiver.baseUrl,
    siteBaseUrl: site.baseUrl,
    entryFilename,
    uploads,
    resolutions,
    browser,
    checks: results,
  };
  await writeFile(join(workdir, 'report.json'), JSON.stringify(report, null, 2));

  await site.close();
  await receiver.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== ${results.length - failed.length}/${results.length} checks passed ===`);
  console.log(`Report: ${join(workdir, 'report.json')}`);
  if (failed.length > 0) {
    console.error(`LAB REGRESSION FAILED: ${failed.length} check(s)`);
    process.exit(1);
  }
  console.log('LAB REGRESSION OK');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
