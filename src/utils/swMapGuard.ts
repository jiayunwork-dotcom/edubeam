/**
 * Routing guards for the release's service worker.
 *
 * The site is built once with a relative base (`VITE_BASE=./`) and the same
 * `dist/` is copied under several mount directories (`/lab/blue/`,
 * `/lab/green/`, ...). Everything in here is path-based and derives the mount
 * from the worker's own URL, so the identical bytes behave correctly in every
 * mount without a per-mount build.
 */

/**
 * Whether `pathname` names a published source-map file.
 *
 * Callers must pass `URL.pathname` (query and fragment already stripped): the
 * final segment has to end in `.map`. This is what keeps the two deliberately
 * tricky app links working:
 *
 * - `/lab/blue/draft?template=beam.map` has pathname `/lab/blue/draft` - the
 *   `.map` only occurs in the query string.
 * - `/lab/blue/draft.map/review` has a `.map` segment but does not end in
 *   `.map` - it is a deep app route.
 *
 * Workbox's `NavigationRoute` instead tests its denylist RegExps against
 * `pathname + search`, where `/\.map$/` misses `sw.js.map?audit=1` and a
 * pattern loose enough for the query suffix catches `?template=beam.map`.
 * The custom worker routes on the parsed pathname to avoid that ambiguity.
 */
export function isSourceMapPath(pathname: string): boolean {
  return /\.map$/i.test(pathname);
}

/**
 * The mount root directory of a service worker script URL, always with a
 * trailing slash: `https://host/lab/blue/sw.js` -> `/lab/blue/`, and
 * `https://host/sw.js` -> `/`.
 */
export function mountBasePath(swUrl: string): string {
  return new URL('./', swUrl).pathname;
}

/**
 * Insert a mount-root `<base>` as the first child of the shell's `<head>`.
 *
 * A relative `./assets/index.js` in the shell resolves against the document
 * URL, so opening a deep link with an extra path segment
 * (`/lab/blue/draft.map/review`) would resolve the entry script to
 * `/lab/blue/draft.map/assets/...` and the offline app could never boot. The
 * injected base pins every document-relative URL to the worker's mount root
 * while leaving the address-bar URL (and therefore the app's own query/path
 * handling) untouched. Module imports inside the bundle resolve relative to
 * the script URL and are unaffected.
 */
export function withMountBase(html: string, basePath: string): string {
  const baseTag = `<base href="${basePath}">`;
  const headOpen = /<head[^>]*>/i.exec(html);
  if (headOpen) {
    return (
      html.slice(0, headOpen.index + headOpen[0].length) + baseTag + html.slice(headOpen.index + headOpen[0].length)
    );
  }
  return `${baseTag}${html}`;
}
