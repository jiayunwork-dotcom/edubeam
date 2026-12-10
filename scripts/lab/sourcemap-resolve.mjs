/**
 * Resolve a position in the actually-served entry script back to the exact
 * repository file / line / column using a source map received by the local
 * Sentry receiver (the "current upload", not the map left in the build tree).
 *
 * Uses @jridgewell/trace-mapping (already in node_modules via Vite). The
 * chooser picks the first mapping that can be independently verified against
 * the repo source: the identifier/string at the generated position in the
 * served bundle and at the mapped original position in the repo file agree.
 * That keeps the regression honest about exact file, line and column rather
 * than trusting the map blindly.
 */
import { TraceMap, eachMapping, originalPositionFor } from '@jridgewell/trace-mapping';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, join, normalize } from 'node:path';

export function tokenAt(lineText, column) {
  if (!lineText) return null;
  const re = /[A-Za-z_$][\w$]*/g;
  let match;
  while ((match = re.exec(lineText)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (column >= start && column <= end) return match[0];
    if (start > column) break;
  }
  return null;
}

/**
 * Map a source entry's `sources` string to an existing file under the repo.
 * Rollup maps use paths relative to the map's directory (`dist/assets`).
 */
export function resolveSourceFile(source, { repoRoot, mapDir }) {
  if (!source) return null;
  if (source.startsWith('file://')) {
    const p = new URL(source).pathname;
    return existsSync(p) ? normalize(p) : null;
  }
  if (source.startsWith('/')) {
    return existsSync(source) ? normalize(source) : null;
  }

  const candidates = [];
  if (mapDir) candidates.push(resolve(mapDir, source));
  // e.g. ../../src/utils/x.ts from dist/assets -> <repo>/src/utils/x.ts
  candidates.push(resolve(repoRoot, source.replace(/^(?:\.\.\/)+/, '')));
  candidates.push(resolve(repoRoot, source));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return normalize(candidate);
  }
  return null;
}

/**
 * Choose one verifiable generated position from `servedCode` and resolve it
 * through `mapJson`.
 *
 * @returns {{
 *   generated: { line: number, column: number },
 *   resolved: { file: string, line: number, column: number },
 *   source: string,
 *   token: string | null,
 *   viaConsumer: { source: string|null, line: number|null, column: number|null }
 * }}
 */
export function chooseAndResolvePosition(servedCode, mapJson, options = {}) {
  const repoRoot = resolve(options.repoRoot ?? process.cwd());
  const mapDir = options.mapDir ?? join(repoRoot, 'dist', 'assets');
  // The release requirement is resolution to the repository's own sources
  // (src/), not the bundled node_modules.
  const includeDirs = options.includeDirs ?? [join(repoRoot, 'src')];
  const trace = new TraceMap(mapJson);
  const generatedLines = servedCode.split('\n');
  const repoLineCache = new Map();
  const readRepoLines = (file) => {
    if (!repoLineCache.has(file)) repoLineCache.set(file, readFileSync(file, 'utf8').split('\n'));
    return repoLineCache.get(file);
  };

  let chosen = null;

  // Note: @jridgewell/trace-mapping reports lines as 1-based and columns as
  // 0-based (matching originalPositionFor's API).
  eachMapping(trace, (mapping) => {
    if (chosen || mapping.originalLine == null || mapping.originalColumn == null || !mapping.source) return;
    const repoFile = resolveSourceFile(mapping.source, { repoRoot, mapDir });
    if (!repoFile || !includeDirs.some((dir) => repoFile.startsWith(dir))) return;

    const repoLines = readRepoLines(repoFile);
    const originalLineText = repoLines[mapping.originalLine - 1] ?? '';
    const generatedLineText = generatedLines[mapping.generatedLine - 1] ?? '';
    if (!originalLineText || !generatedLineText) return;

    const genToken = tokenAt(generatedLineText, mapping.generatedColumn);
    const origToken = tokenAt(originalLineText, mapping.originalColumn);
    const originalSnippet = originalLineText.trim();

    // Verify the mapping points at real source: either the same (unmangled or
    // preserved property) token sits at both columns, or a distinctive token
    // from the generated spot appears on the mapped source line (string
    // literals and property names survive minification).
    const verified =
      (genToken && origToken && genToken === origToken && genToken.length >= 3) ||
      (genToken && genToken.length >= 4 && originalSnippet.includes(genToken));
    if (!verified) return;

    const viaConsumer = originalPositionFor(trace, {
      line: mapping.generatedLine,
      column: mapping.generatedColumn,
    });

    chosen = {
      generated: { line: mapping.generatedLine, column: mapping.generatedColumn },
      resolved: { file: repoFile, line: mapping.originalLine, column: mapping.originalColumn },
      source: mapping.source,
      token: genToken,
      viaConsumer,
    };
  });

  if (!chosen) {
    throw new Error('No verifiable mapping into the repository sources found in the received map');
  }

  // The TraceMap consumer API must agree with the per-mapping position.
  const expected = chosen.resolved;
  if (
    chosen.viaConsumer.source == null ||
    chosen.viaConsumer.line !== expected.line ||
    chosen.viaConsumer.column !== expected.column
  ) {
    throw new Error(
      `Resolution mismatch: mapping says ${JSON.stringify(expected)} but originalPositionFor says ${JSON.stringify(chosen.viaConsumer)}`,
    );
  }
  return chosen;
}

/** Find the received upload record + map JSON that corresponds to an entry file. */
export function findReceivedEntryMap(uploads, entryFilename, readArtifact) {
  const mapRecords = uploads.filter((u) => u.filename?.endsWith('.map'));
  for (const record of mapRecords) {
    const mapJson = JSON.parse(readArtifact(record.storedPath, 'utf8'));
    if (mapJson.file === entryFilename) return { record, mapJson };
  }
  // Fallback: the app map is the largest map whose sources mention src/.
  for (const record of mapRecords) {
    const mapJson = JSON.parse(readArtifact(record.storedPath, 'utf8'));
    if (Array.isArray(mapJson.sources) && mapJson.sources.some((s) => /\/src\/|^(\.\.\/)+src\//.test(s))) {
      return { record, mapJson };
    }
  }
  throw new Error(`No received source map for entry ${entryFilename}; received maps: ${mapRecords.map((u) => u.filename).join(', ')}`);
}
