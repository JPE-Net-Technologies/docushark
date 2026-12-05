/**
 * One measure of what DocuShark keeps on this device (DSK-310): the browser's
 * estimate plus localStorage, which the estimate leaves out and where personal
 * documents, the Trash and settings live. The parts always add up to the total.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BlobMetadata } from './BlobTypes';

const h = vi.hoisted(() => ({
  images: [] as BlobMetadata[],
  listFails: false,
}));

vi.mock('./BlobStorage', () => ({
  blobStorage: {
    listAllBlobs: async () => {
      if (h.listFails) throw new Error('blocked');
      return [...h.images];
    },
  },
}));

import { localStorageBytes, measureDeviceStorage } from './deviceStorage';

function image(id: string, size: number): BlobMetadata {
  return { id, name: id, size, type: 'image/png', createdAt: 1, usageCount: 1 };
}

/** The browser's estimate, as `navigator.storage.estimate()` returns it; `null` takes the API away. */
function estimateReturns(value: StorageEstimate | Error | null) {
  const storage =
    value === null
      ? undefined
      : {
          estimate: async () => {
            if (value instanceof Error) throw value;
            return value;
          },
        };
  vi.stubGlobal('navigator', { ...globalThis.navigator, storage });
}

beforeEach(() => {
  h.images = [];
  h.listFails = false;
});

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('what DocuShark keeps on this device (DSK-310)', () => {
  it('counts localStorage keys and values at two bytes a character', () => {
    localStorage.setItem('doc-a', '12345');
    localStorage.setItem('trash', 'xy');
    expect(localStorageBytes()).toBe((5 + 5 + 5 + 2) * 2);
  });

  it("adds localStorage to the browser's estimate, and splits the estimate into images and the rest", async () => {
    estimateReturns({ usage: 1000, quota: 50_000 });
    h.images = [image('a', 300), image('b', 100)];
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

  it('reports no allowance when the browser gives none', async () => {
    estimateReturns({ usage: 300, quota: 0 });
    expect((await measureDeviceStorage()).allowance).toBeNull();
  });

  it('still counts the images where the browser reports nothing, as the desktop app does', async () => {
    estimateReturns({ usage: 0, quota: 0 });
    h.images = [image('a', 700)];

    const device = await measureDeviceStorage();
    expect(device).toMatchObject({ allowance: null, imageBytes: 700, otherBytes: 0, total: 700 });
  });

  it('never reports less than its parts when the estimate is below the images', async () => {
    estimateReturns({ usage: 500, quota: 10_000 });
    h.images = [image('a', 800)];

    const device = await measureDeviceStorage();
    expect(device.otherBytes).toBe(0);
    expect(device.total).toBe(device.localBytes + device.imageBytes + device.otherBytes);
    expect(device.total).toBe(800);
  });

  it('counts nothing for what it cannot read, and never throws', async () => {
    estimateReturns(new Error('denied'));
    h.listFails = true;
    expect(await measureDeviceStorage()).toEqual({
      allowance: null,
      localBytes: 0,
      imageBytes: 0,
      imageCount: 0,
      otherBytes: 0,
      total: 0,
    });
  });

  it('works without the storage API at all', async () => {
    estimateReturns(null);
    h.images = [image('a', 50)];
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
});
