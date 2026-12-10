#!/usr/bin/env node
/**
 * Deploy ONE `VITE_BASE=./ npm run build` output verbatim to the two lab
 * mounts on the same site:
 *
 *   /lab/blue/  <- dist/
 *   /lab/green/ <- dist/
 *
 * The build is relative-base, so the identical bytes keep each mount's SW
 * scope, precache keys and `<base>` pinned to its own directory at runtime
 * (see src/sw.ts). Run with a user that can write the lab root:
 *
 *   node scripts/lab/deploy-to-lab.mjs [distDir] [labRoot]
 *
 * Defaults: distDir=<repo>/dist, labRoot=/lab. Override LAB_ROOT for a local
 * dry run (e.g. LAB_ROOT=/tmp/lab-site node scripts/lab/deploy-to-lab.mjs).
 */
import { cp, rm, mkdir, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const distDir = resolve(process.argv[2] ?? join(repoRoot, 'dist'));
const labRoot = resolve(process.env.LAB_ROOT ?? process.argv[3] ?? '/lab');

if (!existsSync(join(distDir, 'index.html'))) {
  console.error(`No built site at ${distDir} (missing index.html). Run VITE_BASE=./ npm run build first.`);
  process.exit(1);
}

for (const mount of ['blue', 'green']) {
  const target = join(labRoot, mount);
  await mkdir(target, { recursive: true });
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  await cp(distDir, target, { recursive: true });
  const entries = await readdir(target);
  console.log(`deployed ${distDir} -> ${target} (${entries.length} top-level entries)`);
}

console.log(`Lab mounts ready under ${labRoot}/blue and ${labRoot}/green`);
