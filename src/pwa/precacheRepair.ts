/**
 * Cached scripts and stylesheets that are really a page (DSK-297).
 *
 * During a release, for up to about a minute, the host can serve the new page
 * while part of its edge still answers the new files' URLs with the previous
 * page (the SPA's fallback, `200 text/html`). A service worker that installs in
 * that window precaches the page under a script's URL. The app can't run it,
 * and Workbox never fetches a URL it already holds, so the bad copy outlives
 * every later release that keeps the file's name: a lazy feature stays broken.
 *
 * Deleting such a copy repairs it. The service worker serves what it holds and
 * fetches anything missing from the network.
 */

/** A script or stylesheet: what the app loads as code or styles. */
const CODE_FILE = /\.(?:m?js|css)$/i;

/**
 * Delete every cached copy of a script or stylesheet that holds a page, from
 * every cache this origin keeps, and return how many went. Never throws: a
 * browser without cache storage, or one that refuses it, has nothing to repair.
 */
export async function dropPagesCachedAsCode(
  storage: CacheStorage | undefined = typeof caches === 'undefined' ? undefined : caches,
): Promise<number> {
  if (!storage) return 0;
  let dropped = 0;
  try {
    for (const name of await storage.keys()) {
      const cache = await storage.open(name);
      for (const request of await cache.keys()) {
        if (!CODE_FILE.test(new URL(request.url).pathname)) continue;
        const response = await cache.match(request);
        const type = response?.headers.get('content-type') ?? '';
        if (type.toLowerCase().includes('text/html') && (await cache.delete(request))) dropped += 1;
      }
    }
  } catch {
    // Refused or cleared mid-scan: what was deleted stays deleted.
  }
  return dropped;
}
