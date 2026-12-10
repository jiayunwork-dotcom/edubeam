/// <reference lib="webworker" />
import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { isSourceMapPath, mountBasePath, withMountBase } from '@/utils/swMapGuard';

/**
 * EduBeam's service worker, built with vite-plugin-pwa's `injectManifest`
 * strategy so the routing below is ours rather than Workbox's all-navigations
 * fallback.
 *
 * One relative-base build is copied verbatim into several mount directories
 * (`/lab/blue/`, `/lab/green/`, ...). Every path decision below is derived from
 * the worker's own URL, so scope, precache keys and the shell base all follow
 * the mount the worker was served from.
 */

declare const self: ServiceWorkerGlobalScope & {
  // vite-plugin-pwa replaces this injection point with the precache manifest.
  __WB_MANIFEST: Parameters<typeof precacheAndRoute>[0];
};

/*
 * The update prompt owns the update flow (see ReloadPrompt.vue): it posts
 * SKIP_WAITING to the registration's waiting worker and reloads once
 * `controllerchange` fires. Keep the same message contract the generated
 * worker used.
 */
self.addEventListener('message', (event: MessageEvent) => {
  const data = event.data as { type?: unknown } | null;
  if (data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST);

const serveShell = createHandlerBoundToURL('index.html');
const shellBase = mountBasePath(self.location.href);
const mapUnavailable = () =>
  new Response('Source maps are build-time only and are not published with the site.', {
    status: 404,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });

/*
 * Navigation requests are the app's (client-side) routes. Serve the precached
 * shell for all of them, except requests for real `.map` files: those must
 * never receive the cached homepage - not when opened directly as
 * `sw.js.map?audit=1`, and not when the entry's `.map` address is probed.
 *
 * The shell is rewritten with a `<base>` pinned to this worker's mount root so
 * `./assets/...` resolves correctly even for a deep link with an extra path
 * segment (`/lab/blue/draft.map/review`).
 */
registerRoute(
  new NavigationRoute(async (context) => {
    if (isSourceMapPath(context.url.pathname)) {
      return mapUnavailable();
    }

    const response = await serveShell(context);
    const shell = await response.text();
    return new Response(withMountBase(shell, shellBase), {
      status: response.status,
      headers: {
        'Content-Type': response.headers.get('Content-Type') ?? 'text/html; charset=utf-8',
        'Cache-Control': response.headers.get('Cache-Control') ?? 'no-cache',
      },
    });
  })
);

/*
 * Non-navigation map requests (a browser's devtools, a manual fetch) get a
 * hard 404 as well. The map files are removed from the release after the
 * Sentry upload, and a host SPA fallback must not answer them with HTML.
 */
registerRoute(
  ({ url }) => isSourceMapPath(url.pathname),
  () => mapUnavailable()
);
