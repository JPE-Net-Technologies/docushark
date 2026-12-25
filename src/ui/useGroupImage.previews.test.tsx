/**
 * A diagram in the writing with a file in it, on a canvas page nobody has
 * opened: nothing else asks for the file's preview, so the picture has to. The
 * export and the blob resolver are the real ones; storage and images are not.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';

const h = vi.hoisted(() => ({ here: false, looks: 0, takes: {} as Record<string, number> }));
vi.mock('../storage/BlobStorage', () => ({
  blobStorage: {
    loadBlob: async (hash: string) => {
      h.looks++;
      if (hash in h.takes) return new Promise((resolve) => setTimeout(() => resolve(new Blob(['png'], { type: 'image/png' })), h.takes[hash]));
      return h.here ? new Blob(['png'], { type: 'image/png' }) : null;
    },
  },
}));

import '../shapes/Group';
import { resetFileThumbnailCaches } from '../shapes/FileShape';
import { DEFAULT_FILE_SHAPE, type GroupShape, type Shape } from '../shapes/Shape';
import { resetBlobCache } from '../storage/blobResolver';
import type { GroupSource } from '../store/diagramSources';
import { clearAllIconCache } from '../utils/iconCache';
import { useGroupImage } from './useGroupImage';

/** An image that decodes at once. */
class QuickImage {
  complete = true;
  naturalWidth = 10;
  naturalHeight = 10;
  dataset: Record<string, string> = {};
  onload: (() => void) | null = null;
  src = '';
}

const base = { rotation: 0, opacity: 1, locked: false, visible: true };
const file = {
  ...DEFAULT_FILE_SHAPE, ...base, id: 'f', type: 'file', x: 0, y: 0, fileName: 'plan.pdf', mimeType: 'application/pdf',
  fileSize: 1, fileCategory: 'pdf', blobRef: 'blob://plan', preview: { thumbnail: `blob://${'a'.repeat(64)}` },
} as unknown as Shape;
const group = { ...base, id: 'g', type: 'group', x: 0, y: 0, childIds: ['f'] } as unknown as GroupShape;
const source: GroupSource = { pageId: 'p', group, shapes: { f: file, g: group }, shapeOrder: ['g'], selectedIds: ['g'] };

let previewsDrawn: number;
/** How many previews each finished picture shows. */
let pictures: number[];
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('Image', QuickImage);
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:url', revokeObjectURL: () => {} }));
  Object.assign(h, { here: false, looks: 0, takes: {} });
  previewsDrawn = 0;
  pictures = [];
  let shown = 0;
  clearAllIconCache();
  resetFileThumbnailCaches();
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (target, key: string) => {
      if (key in target) return target[key];
      if (key === 'measureText') return () => ({ width: 10 });
      if (key === 'clearRect') return () => void (shown = 0);
      if (key === 'drawImage') {
        return ({ src }: { src: string }) => {
          if (src !== 'blob:url') return;
          previewsDrawn++;
          shown++;
        };
      }
      return () => {};
    },
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => {
    pictures.push(shown);
    done(new Blob(['png']));
  });
});

afterEach(async () => {
  cleanup();
  resetBlobCache();
  // Drawings take turns: one left half done would keep the next test's waiting.
  await vi.advanceTimersByTimeAsync(10_000);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('asks again for a preview that wasn’t there, and has it once it is', async () => {
  const { result } = renderHook(() => useGroupImage(source));
  await pass(1000);
  expect(result.current.url).toBe('blob:url');
  expect(previewsDrawn).toBe(0);

  // It turns up on this device, and nobody says so.
  h.here = true;
  await pass(2000);
  expect(previewsDrawn).toBeGreaterThan(0);
});

it('asks less and less often for one that never comes, and not at all once the writing is closed', async () => {
  const view = renderHook(() => useGroupImage(source));
  await pass(5 * 60_000);
  expect(h.looks).toBeGreaterThan(5);
  expect(h.looks).toBeLessThan(15);

  view.unmount();
  const looks = h.looks;
  await pass(5 * 60_000);
  expect(h.looks).toBe(looks);
});

it('shows each of several within a second of its coming, whatever is still on its way', async () => {
  const hashes = ['b', 'c', 'd', 'e'].map((letter) => letter.repeat(64));
  h.takes = { [hashes[0]!]: 2000, [hashes[1]!]: 6000, [hashes[2]!]: 12_000, [hashes[3]!]: 10 * 60_000 };
  const files = hashes.map((hash, i) => ({ ...file, id: `f${i}`, x: 200 * i, preview: { thumbnail: `blob://${hash}` } }) as unknown as Shape);
  const several: GroupSource = {
    ...source,
    group: { ...group, childIds: files.map((shape) => shape.id) } as GroupShape,
    shapes: { g: { ...group, childIds: files.map((shape) => shape.id) } as unknown as Shape, ...Object.fromEntries(files.map((shape) => [shape.id, shape])) },
  };
  renderHook(() => useGroupImage(several));
  let now = 0;
  for (const [at, shown] of [[1000, 0], [3000, 1], [7000, 2], [13_000, 3]] as const) {
    // In small steps: React takes in what changed at the end of each.
    for (; now < at; now += 50) await pass(50);
    expect(pictures[pictures.length - 1], `after ${at} ms`).toBe(shown);
  }
});
