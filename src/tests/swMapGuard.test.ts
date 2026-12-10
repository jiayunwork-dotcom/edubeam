import { describe, expect, it } from 'vitest';
import { isSourceMapPath, mountBasePath, withMountBase } from '@/utils/swMapGuard';

/**
 * Regression for the /lab/blue + /lab/green deployment:
 *
 * - `sw.js.map?audit=1` and the entry chunk's `.map` must be recognized as map
 *   requests and must never be answered with the cached homepage.
 * - The two deliberately tricky deep links (`draft?template=beam.map` and
 *   `draft.map/review`) are app navigations and must keep the shell.
 */
describe('isSourceMapPath', () => {
  it.each([
    ['/sw.js.map'],
    ['/lab/blue/sw.js.map'],
    ['/lab/green/sw.js.map'],
    ['/lab/blue/assets/index-CheRgpNF.js.map'],
    ['/assets/workbox-2178cfdb.js.map'],
    ['/lab/blue/assets/WEBFONT.MAP'],
  ])('flags the map file path %s', (pathname) => {
    expect(isSourceMapPath(pathname)).toBe(true);
  });

  it.each([
    ['/'],
    ['/index.html'],
    ['/lab/blue/'],
    ['/lab/blue/index.html'],
    ['/lab/blue/assets/index-CheRgpNF.js'],
    ['/lab/blue/assets/index-CAbzK2i5.css'],
    // `?template=beam.map` is query data; pathname never includes the search.
    [new URL('http://host/lab/blue/draft?template=beam.map').pathname],
    // A `.map` path segment followed by another segment is a deep app route.
    ['/lab/blue/draft.map/review'],
    ['/lab/green/draft.map/review'],
  ])('does not flag the app navigation path %s', (pathname) => {
    expect(isSourceMapPath(pathname)).toBe(false);
  });

  it('distinguishes the full probed URLs the way the worker sees them', () => {
    const mapProbe = new URL('http://127.0.0.1:8123/lab/blue/sw.js.map?audit=1');
    expect(isSourceMapPath(mapProbe.pathname)).toBe(true);

    const queryRoute = new URL('http://127.0.0.1:8123/lab/blue/draft?template=beam.map');
    expect(queryRoute.pathname).toBe('/lab/blue/draft');
    expect(isSourceMapPath(queryRoute.pathname)).toBe(false);

    const segmentRoute = new URL('http://127.0.0.1:8123/lab/green/draft.map/review');
    expect(isSourceMapPath(segmentRoute.pathname)).toBe(false);
  });
});

describe('mountBasePath', () => {
  it('derives the trailing-slash mount directory from the worker URL', () => {
    expect(mountBasePath('http://127.0.0.1:8123/lab/blue/sw.js')).toBe('/lab/blue/');
    expect(mountBasePath('http://127.0.0.1:8123/lab/green/sw.js')).toBe('/lab/green/');
    expect(mountBasePath('https://run.edubeam.app/sw.js')).toBe('/');
  });
});

describe('withMountBase', () => {
  const shell =
    '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>EduBeam</title></head><body><div id="app"></div></body></html>';

  it('inserts the mount base as the first child of head', () => {
    const out = withMountBase(shell, '/lab/blue/');
    expect(out).toContain('<head><base href="/lab/blue/">');
    // The base must precede every relative asset reference.
    expect(out.indexOf('<base href="/lab/blue/">')).toBeLessThan(out.indexOf('<title>'));
  });

  it('uses each mount when the same worker bytes are served elsewhere', () => {
    expect(withMountBase(shell, '/lab/green/')).toContain('<base href="/lab/green/">');
    expect(withMountBase(shell, '/')).toContain('<base href="/">');
  });

  it('prepends a base when the shell has no head tag', () => {
    expect(withMountBase('<html><body>x</body></html>', '/lab/blue/').startsWith('<base href="/lab/blue/">')).toBe(
      true
    );
  });
});
