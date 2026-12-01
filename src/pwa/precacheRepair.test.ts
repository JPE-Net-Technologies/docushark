/**
 * Repairing a precache that a release window wrote pages into (DSK-297): a
 * script or stylesheet cached as the SPA's HTML is deleted, so the service
 * worker fetches the real file. Everything else stays.
 */
import { describe, expect, it } from 'vitest';
import { dropPagesCachedAsCode } from './precacheRepair';

const ORIGIN = 'https://app.docushark.app';

/** One cache: URL → content type. */
type Entries = Record<string, string>;

/** Cache storage holding `caches` (name → entries), recording what's deleted. */
function storage(caches: Record<string, Entries>, options: { failOpen?: boolean } = {}) {
  const deleted: string[] = [];
  const open = async (name: string) => {
    if (options.failOpen) throw new Error('SecurityError');
    const entries = caches[name]!;
    return {
      keys: async () => Object.keys(entries).map((url) => ({ url }) as Request),
      match: async (request: Request) =>
        entries[request.url] === undefined
          ? undefined
          : ({ headers: new Headers({ 'content-type': entries[request.url]! }) } as Response),
      delete: async (request: Request) => {
        if (entries[request.url] === undefined) return false;
        delete entries[request.url];
        deleted.push(request.url);
        return true;
      },
    } as unknown as Cache;
  };
  const store = { keys: async () => Object.keys(caches), open } as unknown as CacheStorage;
  return { store, deleted, caches };
}

describe('dropPagesCachedAsCode (DSK-297)', () => {
  it('deletes a script or stylesheet cached as a page, wherever it is', async () => {
    const { store, deleted } = storage({
      'workbox-precache-v2-https://app.docushark.app/': {
        [`${ORIGIN}/assets/index-ByC6ET2p.js`]: 'text/html; charset=utf-8',
        [`${ORIGIN}/assets/format-1a2b3c4d.mjs`]: 'text/html',
        [`${ORIGIN}/assets/index-DB4mcvvA.css`]: 'TEXT/HTML',
        [`${ORIGIN}/assets/vendor-9z8y7x6w.js`]: 'application/javascript',
      },
      'docushark-runtime': {
        [`${ORIGIN}/assets/lazy-5e6f7a8b.js`]: 'text/html',
      },
    });
    expect(await dropPagesCachedAsCode(store)).toBe(4);
    expect(deleted.sort()).toEqual(
      [
        `${ORIGIN}/assets/format-1a2b3c4d.mjs`,
        `${ORIGIN}/assets/index-ByC6ET2p.js`,
        `${ORIGIN}/assets/index-DB4mcvvA.css`,
        `${ORIGIN}/assets/lazy-5e6f7a8b.js`,
      ].sort(),
    );
  });

  it('keeps real code, the page itself, and every other file', async () => {
    const { store, deleted } = storage({
      'workbox-precache-v2-https://app.docushark.app/': {
        [`${ORIGIN}/assets/index-ByC6ET2p.js`]: 'application/javascript',
        [`${ORIGIN}/assets/index-DB4mcvvA.css`]: 'text/css',
        [`${ORIGIN}/index.html?__WB_REVISION__=abc123`]: 'text/html',
        [`${ORIGIN}/assets/Inter-Regular-abc.woff2`]: 'font/woff2',
        [`${ORIGIN}/manifest.webmanifest?__WB_REVISION__=def`]: 'application/manifest+json',
      },
    });
    expect(await dropPagesCachedAsCode(store)).toBe(0);
    expect(deleted).toEqual([]);
  });

  it('judges the file by its path, not its query', async () => {
    const { store, deleted } = storage({
      precache: { [`${ORIGIN}/assets/index-ByC6ET2p.js?__WB_REVISION__=1`]: 'text/html' },
    });
    expect(await dropPagesCachedAsCode(store)).toBe(1);
    expect(deleted).toHaveLength(1);
  });

  it('does nothing without cache storage, and never throws when storage refuses', async () => {
    expect(await dropPagesCachedAsCode(undefined)).toBe(0);
    const { store } = storage({ precache: { [`${ORIGIN}/assets/a.js`]: 'text/html' } }, { failOpen: true });
    await expect(dropPagesCachedAsCode(store)).resolves.toBe(0);
  });
});
