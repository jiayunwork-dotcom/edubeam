#!/usr/bin/env node
/**
 * Release hygiene for the built site.
 *
 * Source maps are a build-time-only debugging artifact: the app chunk is built
 * with `build.sourcemap: 'hidden'` so the maps exist long enough for the Sentry
 * plugin to upload them, but nothing in the shipped site may reference or serve
 * them. `npm run build` runs this as its `postbuild` step (after the Vite build
 * and the Sentry `writeBundle` upload), which:
 *
 * 1. deletes every `*.map` file from `dist/`;
 * 2. strips `sourceMappingURL` comments from shipped JS/CSS/HTML/JSON,
 *    including inline `data:` maps (the whole comment is the map payload);
 * 3. fails if any `sourceMappingURL` reference survives in a delivered text
 *    file, so a future config change cannot silently ship a map pointer.
 *
 * The functions are exported for the terminal regression tests.
 */
import { readdir, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { join, extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.css', '.html', '.htm', '.json', '.webmanifest', '.svg']);

/**
 * A `//# sourceMappingURL=...` / `//@ sourceMappingURL=...` line comment,
 * including the optional inline data URI. Applied line-by-line globally.
 */
export const SOURCEMAP_LINE_COMMENT = /^[ \t]*\/\/[#@][ \t]*sourceMappingURL=[^\r\n]*\r?\n?/gm;

/** A CSS/JS block comment carrying a sourceMappingURL (e.g. `/*# ... *\/`),
 *  together with the line break and indentation that put it on its own line. */
export const SOURCEMAP_BLOCK_COMMENT = /(?:\r?\n[ \t]*)?\/\*[#@][ \t]*sourceMappingURL=[^*]*\*\//g;

/** Any residual mention, used by the final enforcement scan. */
export const SOURCEMAP_MENTION = /sourceMappingURL/i;

export function stripSourceMappingReferences(content) {
  return content.replace(SOURCEMAP_LINE_COMMENT, '').replace(SOURCEMAP_BLOCK_COMMENT, '');
}

async function walkFiles(dir) {
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walkFiles(full)));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Remove maps and map references from `distDir`.
 *
 * @returns {Promise<{ removedMaps: string[], strippedFiles: string[], residual: string[] }>}
 */
export async function sanitizeDist(distDir, { log = () => {} } = {}) {
  const root = resolve(distDir);
  const files = await walkFiles(root);
  const removedMaps = [];
  const strippedFiles = [];
  const residual = [];

  for (const file of files) {
    if (file.endsWith('.map')) {
      await rm(file, { force: true });
      removedMaps.push(file);
      log(`removed map ${file}`);
      continue;
    }

    if (!TEXT_EXTENSIONS.has(extname(file).toLowerCase())) continue;

    const original = await readFile(file, 'utf8');
    const cleaned = stripSourceMappingReferences(original);
    if (cleaned !== original) {
      await writeFile(file, cleaned, 'utf8');
      strippedFiles.push(file);
      log(`stripped sourceMappingURL from ${file}`);
    }
    if (SOURCEMAP_MENTION.test(cleaned)) {
      residual.push(file);
    }
  }

  if (residual.length > 0) {
    throw new Error(`sourceMappingURL reference still present after sanitizing: ${residual.join(', ')}`);
  }

  return { removedMaps, strippedFiles, residual };
}

async function main() {
  const distDir = process.argv[2] ?? 'dist';
  const result = await sanitizeDist(distDir, { log: (line) => console.log(`[sourcemap-hygiene] ${line}`) });
  console.log(
    `[sourcemap-hygiene] done: ${result.removedMaps.length} map file(s) removed, ${result.strippedFiles.length} file(s) stripped`,
  );
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  main().catch((err) => {
    console.error(`[sourcemap-hygiene] ${err.message}`);
    process.exit(1);
  });
}
