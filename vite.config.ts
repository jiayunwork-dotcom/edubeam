import { sentryVitePlugin } from '@sentry/vite-plugin';
// Plugins
import vue from '@vitejs/plugin-vue';
import vuetify, { transformAssetUrls } from 'vite-plugin-vuetify';
import VueI18nPlugin from '@intlify/unplugin-vue-i18n/vite';
import { VitePWA } from 'vite-plugin-pwa';

import { resolve, dirname } from 'node:path';
import packageJson from './package.json';

// Utilities
import { defineConfig } from 'vite';
import { fileURLToPath, URL } from 'node:url';
import { execSync } from 'child_process';

const commitDate = execSync('git log -1 --format=%cI').toString().trimEnd();
const commitHash = execSync('git rev-parse HEAD').toString().trimEnd();

// https://vitejs.dev/config/
/*
 * Where the app is served from.
 *
 * The release has a domain to itself, so everything can be absolute from the root. A copy under a
 * path - a university server, a preview build - has to say so, or every absolute URL points at the
 * root of that host instead of at the app: the assets, the manifest, the service worker and the
 * scope it registers with. An installed copy then opens the host's root rather than the app, and
 * the worker never finds the one it is meant to replace.
 *
 *   VITE_BASE=/edubeam/ npm run build
 */
const base = process.env.VITE_BASE ?? '/';

export default defineConfig({
  base,
  plugins: [
    vue({
      template: { transformAssetUrls },
    }), // https://github.com/vuetifyjs/vuetify-loader/tree/next/packages/vite-plugin
    vuetify({
      autoImport: true,
    }),
    VueI18nPlugin({
      include: resolve(dirname(fileURLToPath(import.meta.url)), './src/locales/**'),
      runtimeOnly: false,
      strictMessage: false,
    }),
    VitePWA({
      /*
       * A hand-written worker (src/sw.ts) owns the routing via injectManifest.
       * The generated generateSW worker registered one all-navigations
       * NavigationRoute with no denylist: opening `/lab/blue/sw.js.map?audit=1`
       * offline answered with the cached index.html, and a deep link with an
       * extra path segment (`draft.map/review`) resolved the shell's relative
       * `./assets/...` under that segment. src/sw.ts 404s real `.map` paths and
       * rewrites the shell with a `<base>` pinned to the worker's own mount
       * root, so one relative build copied to /lab/blue and /lab/green keeps
       * each mount's scope and assets.
       *
       * The update prompt owns the registration.
       *
       * `injectRegister: 'script'` used to emit registerSW.js and register the worker from
       * index.html, while ReloadPrompt registered it a second time through workbox-window. The
       * update button then messaged a registration that was not the one holding the waiting
       * worker, so SKIP_WAITING never arrived, `controllerchange` never fired, and the spinner
       * ran forever - a hard reload was the only way out. One registration, and it is the one the
       * prompt can talk to.
       */
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      injectRegister: null,
      injectManifest: {
        // The app bundle is a single chunk slightly over workbox's 2 MiB default; without
        // this it would be dropped from the precache and the app would stop working offline.
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        // The worker ships no map; the app chunk maps are uploaded by the Sentry
        // plugin and removed from dist by the postbuild hygiene step.
        sourcemap: false,
      },
      manifest: {
        name: 'EduBeam',
        short_name: 'EduBeam',
        description:
          'Explore 2D structural analysis directly in your web browser – tailored for students and educators alike. Solve beam and truss structures.',
        theme_color: '#111133',
        background_color: '#111133',
        // Installed, it opens in its own window with no address bar - the drawing needs the height.
        display: 'standalone',
        // Both follow the base: an installed app opens where the app actually is.
        start_url: base,
        scope: base,
        /*
         * Without these a browser will not treat the app as installable: it offers a plain
         * shortcut instead, which opens in a tab and keeps the address bar whatever the manifest
         * asks for. The maskable one is padded to the safe zone so Android can crop it to
         * whatever shape the launcher uses without eating the mark.
         */
        icons: [
          { src: 'pwa-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'pwa-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'pwa-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
    }),
    sentryVitePlugin({
      org: 'ctu-prague',
      project: 'edubeam-app',
      // Upload settings are intentionally not hard-coded. With no
      // SENTRY_AUTH_TOKEN the plugin warns and uploads nothing (the ordinary
      // and VITE_BASE builds both succeed and never touch a receiver); set
      // SENTRY_AUTH_TOKEN plus SENTRY_URL (e.g. a local Sentry-compatible
      // receiver) to upload this build's maps.
      telemetry: false,
      release: {
        name: `edubeam-${packageJson.version}-${commitHash.slice(0, 7)}`,
      },
      sourcemaps: {
        // The maps Vite emits for the app chunks. The upload runs in the
        // plugin's writeBundle hook; npm's postbuild hygiene then deletes the
        // maps from dist, so the release never serves them.
        assets: ['dist/assets/**/*.js', 'dist/assets/**/*.js.map'],
      },
    }),
  ],

  define: {
    'process.env': {},
    APP_VERSION: JSON.stringify(packageJson.version),
    APP_RELEASED: JSON.stringify(commitDate),
    APP_COMMIT: JSON.stringify(commitHash),
  },

  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
    // One solver and one Vue, whichever package imports them
    dedupe: ['@edubeam/fem', 'vue'],
    extensions: ['.js', '.json', '.jsx', '.mjs', '.ts', '.tsx', '.vue'],
  },

  server: {
    port: 3000,
  },

  build: {
    /*
     * Maps are generated for the Sentry upload only.
     *
     * "hidden" writes the `.map` files for the plugin's upload but leaves the
     * `sourceMappingURL` comment out of every chunk: a browser with devtools
     * open must not go looking for a file that was never meant to be public.
     * The maps themselves still land in dist during the build; the Sentry
     * plugin uploads them from its writeBundle hook, and the `postbuild` step
     * (`scripts/sourcemap-hygiene.mjs`) deletes every `*.map` and strips any
     * residual mapping comment before dist is published. With no Sentry
     * token the plugin uploads nothing and the same hygiene step still leaves
     * a map-free release.
     */
    sourcemap: 'hidden',
  },
});
