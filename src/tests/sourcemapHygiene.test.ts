import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sanitizeDist, stripSourceMappingReferences } from '../../scripts/sourcemap-hygiene.mjs';

/**
 * The release must contain no standalone maps and no mapping addresses or
 * inline maps in shipped JS/CSS/HTML. These tests lock the postbuild hygiene
 * step that `npm run build` runs after the Sentry upload.
 */
describe('stripSourceMappingReferences', () => {
  it('removes a trailing JS line comment, including an inline data map', () => {
    const js = 'const x = 1;\n//# sourceMappingURL=index-abc.js.map\n';
    expect(stripSourceMappingReferences(js)).toBe('const x = 1;\n');

    const inline = 'const y = 2;\n//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozfQ==\n';
    const out = stripSourceMappingReferences(inline);
    expect(out).not.toContain('sourceMappingURL');
    expect(out).toContain('const y = 2;');
  });

  it('removes a CSS block comment', () => {
    const css = '.a{color:red}\n/*# sourceMappingURL=index-def.css.map */\n';
    expect(stripSourceMappingReferences(css)).toBe('.a{color:red}\n');
  });

  it('leaves code without mapping comments untouched', () => {
    const code = "export const note = 'sourceMappingURL is just a string here';\n";
    expect(stripSourceMappingReferences(code)).toBe(code);
  });
});

describe('sanitizeDist', () => {
  let dir: string;

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('deletes every .map and strips references from delivered text files', async () => {
    dir = await mkdtemp(join(tmpdir(), 'edubeam-hygiene-'));
    await mkdir(join(dir, 'assets'), { recursive: true });

    await writeFile(join(dir, 'assets', 'index-abc.js'), 'const app = true;\n//# sourceMappingURL=index-abc.js.map\n');
    await writeFile(join(dir, 'assets', 'index-abc.js.map'), '{"version":3}');
    await writeFile(join(dir, 'assets', 'index.css'), '.x{}\n/*# sourceMappingURL=index.css.map */');
    await writeFile(join(dir, 'assets', 'index.css.map'), '{"version":3}');
    await writeFile(
      join(dir, 'sw.js'),
      'define(["./workbox"], function(e){});\n//# sourceMappingURL=sw.js.map\n//# sourceMappingURL=sw.js.map\n'
    );
    await writeFile(join(dir, 'sw.js.map'), '{"version":3}');
    await writeFile(join(dir, 'workbox.js'), 'self.workbox={};\n//# sourceMappingURL=workbox.js.map\n');
    await writeFile(join(dir, 'workbox.js.map'), '{"version":3}');
    await writeFile(join(dir, 'index.html'), '<script src="./assets/index-abc.js"></script>');
    await writeFile(join(dir, 'manifest.webmanifest'), '{"name":"EduBeam"}');
    await writeFile(join(dir, 'pwa-192.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const result = await sanitizeDist(dir);

    expect(result.removedMaps.sort()).toEqual(
      [
        join(dir, 'assets', 'index-abc.js.map'),
        join(dir, 'assets', 'index.css.map'),
        join(dir, 'sw.js.map'),
        join(dir, 'workbox.js.map'),
      ].sort()
    );
    await expect(readFile(join(dir, 'assets', 'index-abc.js.map'), 'utf8')).rejects.toThrow();
    await expect(readFile(join(dir, 'sw.js.map'), 'utf8')).rejects.toThrow();

    const js = await readFile(join(dir, 'assets', 'index-abc.js'), 'utf8');
    expect(js).toContain('const app = true;');
    expect(js).not.toContain('sourceMappingURL');

    const sw = await readFile(join(dir, 'sw.js'), 'utf8');
    expect(sw).toContain('define(["./workbox"]');
    expect(sw).not.toContain('sourceMappingURL');

    const css = await readFile(join(dir, 'assets', 'index.css'), 'utf8');
    expect(css).not.toContain('sourceMappingURL');

    // Binary assets and unrelated files are untouched.
    expect(await readFile(join(dir, 'pwa-192.png'))).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(await readFile(join(dir, 'manifest.webmanifest'), 'utf8')).toBe('{"name":"EduBeam"}');
  });

  it('throws when a mapping mention survives in a text file', async () => {
    dir = await mkdtemp(join(tmpdir(), 'edubeam-hygiene-'));
    // A block comment our stripper does not recognize is reported, not shipped.
    await writeFile(join(dir, 'weird.js'), '//# sourceURL=x\nvar a=1;');
    await expect(sanitizeDist(dir)).resolves.toBeDefined(); // sourceURL is not a map mention

    await writeFile(join(dir, 'bad.html'), '<script>//# sourceMappingURL=not-a-map</script>');
    // The line-comment regex removes the `//` comment only at line starts with
    // optional whitespace; here it is inline inside a script tag, so the
    // enforcement scan must catch the surviving mention.
    await expect(sanitizeDist(dir)).rejects.toThrow(/sourceMappingURL/);
  });
});
