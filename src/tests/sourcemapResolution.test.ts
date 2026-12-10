import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chooseAndResolvePosition, tokenAt } from '../../scripts/lab/sourcemap-resolve.mjs';

/**
 * Locks the position -> repo file/line/column resolution used by the terminal
 * lab regression: the map comes from the local Sentry receiver's upload and
 * the generated position is taken from the script actually served at a mount.
 */
describe('tokenAt', () => {
  it('returns the identifier covering a column', () => {
    expect(tokenAt('const update = 1;', 6)).toBe('update');
    expect(tokenAt('const update = 1;', 11)).toBe('update');
    expect(tokenAt('const update = 1;', 0)).toBe('const');
    expect(tokenAt('x = 1;', 2)).toBeNull();
  });
});

describe('chooseAndResolvePosition', () => {
  let root: string;

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('resolves a served-bundle position through the received map to exact repo coordinates', async () => {
    root = await mkdtemp(join(tmpdir(), 'edubeam-resolve-'));
    await mkdir(join(root, 'src', 'utils'), { recursive: true });
    await mkdir(join(root, 'dist', 'assets'), { recursive: true });

    const source = 'export function add(a: number, b: number): number {\n  return a + b;\n}\n';
    await writeFile(join(root, 'src', 'utils', 'sample.ts'), source);

    // Hand-encoded VLQ mapping: generated line 1 column 9 (`add` in
    // `function add(...)`) -> source 0, original line 1 column 16 (`add` in
    // `export function add(...)`).
    const mapJson = {
      version: 3,
      file: 'index-test.js',
      sources: ['../../src/utils/sample.ts'],
      sourcesContent: [source],
      names: [],
      mappings: 'SAAgB',
    };
    const servedCode = 'function add(a,b){return a+b}';

    const anchor = chooseAndResolvePosition(servedCode, mapJson, {
      repoRoot: root,
      mapDir: join(root, 'dist', 'assets'),
    });

    expect(anchor.generated).toEqual({ line: 1, column: 9 });
    expect(anchor.resolved.file).toBe(join(root, 'src', 'utils', 'sample.ts'));
    expect(anchor.resolved.line).toBe(1);
    expect(anchor.resolved.column).toBe(16);
    expect(anchor.token).toBe('add');
    // The TraceMap consumer API agrees with the mapping walk.
    expect(anchor.viaConsumer).toMatchObject({ source: '../../src/utils/sample.ts', line: 1, column: 16 });

    // The reported original coordinate really points at the same token in repo.
    const repoLine = source.split('\n')[anchor.resolved.line - 1];
    expect(tokenAt(repoLine, anchor.resolved.column)).toBe('add');
  });

  it('rejects a map with no mapping into the repository', async () => {
    root = await mkdtemp(join(tmpdir(), 'edubeam-resolve-bad-'));
    const mapJson = { version: 3, file: 'x.js', sources: ['node_modules/other/index.js'], mappings: 'AAAA' };
    expect(() => chooseAndResolvePosition('var x=1;', mapJson, { repoRoot: root })).toThrow(/No verifiable mapping/);
  });
});
