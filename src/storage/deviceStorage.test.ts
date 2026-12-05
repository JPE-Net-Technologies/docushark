/**
 * One measure of what DocuShark keeps on this device (DSK-310): the browser's
 * estimate, with localStorage added where the estimate leaves it out
 * (Chromium) and taken out of the rest where it counts it (Firefox). The parts
 * always add up to the total, and the desktop app states no allowance.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BlobMetadata } from './BlobTypes';

const h = vi.hoisted(() => ({
  files: [] as BlobMetadata[],
  listing: 'ok' as 'ok' | 'fails' | 'hangs',
}));

vi.mock('./BlobStorage', () => ({
  blobStorage: {
    listAllBlobs: () => {
      if (h.listing === 'fails') return Promise.reject(new Error('blocked'));
      if (h.listing === 'hangs') return new Promise(() => undefined);
      return Promise.resolve([...h.files]);
    },
  },
}));

import {
  FILES_LIST_TIMEOUT_MS,
  isFirefox,
  localStorageBytes,
  localStorageChars,
  measureDeviceStorage,
} from './deviceStorage';

const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36';
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:160.0) Gecko/20100101 Firefox/160.0';

function file(id: string, size: number): BlobMetadata {
  return { id, name: id, size, type: 'image/png', createdAt: 1, usageCount: 1 };
}

/** The browser: its user agent, and what `estimate()` returns (`null` takes the API away; 'hangs' never answers). */
function browser(userAgent: string, estimate: StorageEstimate | Error | null | 'hangs') {
  const storage =
    estimate === null
      ? undefined
      : {
          estimate: async () => {
            if (estimate === 'hangs') return new Promise<StorageEstimate>(() => undefined);
            if (estimate instanceof Error) throw estimate;
            return estimate;
          },
        };
  vi.stubGlobal('navigator', { ...globalThis.navigator, userAgent, storage });
}

beforeEach(() => {
  h.files = [];
  h.listing = 'ok';
});

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'];
});

describe('what DocuShark keeps on this device (DSK-310)', () => {
  it('counts localStorage keys and values, at two bytes a character', () => {
    localStorage.setItem('doc-a', '12345');
    localStorage.setItem('trash', 'xy');
    expect(localStorageChars()).toBe(5 + 5 + 5 + 2);
    expect(localStorageBytes()).toBe((5 + 5 + 5 + 2) * 2);
  });

  it("adds localStorage to Chromium's estimate, which leaves it out, and splits the rest into files and the remainder", async () => {
    browser(CHROME, { usage: 1000, quota: 50_000 });
    h.files = [file('a', 300), file('b', 100)];
    localStorage.setItem('k', 'vvvv');

    expect(await measureDeviceStorage()).toEqual({
      allowance: 50_000,
      localBytes: 10,
      imageBytes: 400,
      imageCount: 2,
      otherBytes: 600,
      total: 1010,
    });
  });

  it("doesn't count localStorage twice in Firefox, whose estimate holds it, a byte a character", async () => {
    // Firefox's figure for 1,000 characters of localStorage and a 4,000-byte file.
    localStorage.setItem('k', 'v'.repeat(999));
    browser(FIREFOX, { usage: 16_384 + 1_000 + 4_000, quota: 10_000_000 });
    h.files = [file('a', 4_000)];

    const device = await measureDeviceStorage();
    expect(device.localBytes).toBe(2_000);
    expect(device.imageBytes).toBe(4_000);
    expect(device.otherBytes).toBe(16_384);
    expect(device.total).toBe(2_000 + 4_000 + 16_384);
  });

  it('reports no allowance when the browser gives none', async () => {
    browser(CHROME, { usage: 300, quota: 0 });
    expect((await measureDeviceStorage()).allowance).toBeNull();
  });

  it("states no allowance in the desktop app, even where its web view reports one (WebView2)", async () => {
    (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'] = {};
    browser(CHROME, { usage: 300, quota: 4_000_000_000 });
    expect((await measureDeviceStorage()).allowance).toBeNull();
  });

  it('still counts the files where the browser reports nothing, as the desktop app on Linux does', async () => {
    browser(CHROME, { usage: 0, quota: 0 });
    h.files = [file('a', 700)];
    expect(await measureDeviceStorage()).toMatchObject({ allowance: null, imageBytes: 700, otherBytes: 0, total: 700 });
  });

  it('never reports less than its parts when the estimate is below the files', async () => {
    browser(CHROME, { usage: 500, quota: 10_000 });
    h.files = [file('a', 800)];
    const device = await measureDeviceStorage();
    expect(device.otherBytes).toBe(0);
    expect(device.total).toBe(device.localBytes + device.imageBytes + device.otherBytes);
  });

  it('counts nothing for what it cannot read, and never throws', async () => {
    browser(CHROME, new Error('denied'));
    h.listing = 'fails';
    expect(await measureDeviceStorage()).toEqual({
      allowance: null,
      localBytes: 0,
      imageBytes: 0,
      imageCount: 0,
      otherBytes: 0,
      total: 0,
    });
  });

  it("stops waiting for a file list that never comes (a blocked database), so nothing calculates for ever", async () => {
    vi.useFakeTimers();
    browser(CHROME, { usage: 900, quota: 10_000 });
    h.listing = 'hangs';
    let device: Awaited<ReturnType<typeof measureDeviceStorage>> | undefined;
    void measureDeviceStorage().then((d) => {
      device = d;
    });

    await vi.advanceTimersByTimeAsync(FILES_LIST_TIMEOUT_MS - 1);
    expect(device).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(device).toMatchObject({ imageCount: 0, otherBytes: 900, total: 900 });
  });

  it('stops waiting for an estimate that never comes, too', async () => {
    vi.useFakeTimers();
    browser(CHROME, 'hangs');
    h.files = [file('a', 70)];
    let device: Awaited<ReturnType<typeof measureDeviceStorage>> | undefined;
    void measureDeviceStorage().then((d) => {
      device = d;
    });

    await vi.advanceTimersByTimeAsync(FILES_LIST_TIMEOUT_MS);
    expect(device).toMatchObject({ allowance: null, imageBytes: 70, otherBytes: 0, total: 70 });
  });

  it('works without the storage API at all', async () => {
    browser(CHROME, null);
    h.files = [file('a', 50)];
    expect((await measureDeviceStorage()).total).toBe(50);
  });

  it('counts nothing for localStorage it cannot read', () => {
    const broken = {
      get length(): number {
        throw new Error('denied');
      },
    } as unknown as Storage;
    expect(localStorageBytes(broken)).toBe(0);
  });

  it('tells Firefox from Chromium', () => {
    expect(isFirefox(FIREFOX)).toBe(true);
    expect(isFirefox(CHROME)).toBe(false);
  });
});
