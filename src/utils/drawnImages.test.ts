/**
 * What is drawn once has its icons and file previews, even when nothing had
 * asked for them before. Images here arrive when a test says so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Files that are on this device, by hash, and those asked for. */
const h = vi.hoisted(() => ({ here: new Set<string>(), asked: [] as string[] }));
vi.mock('../storage/blobResolver', async (original) => ({
  ...(await original<typeof import('../storage/blobResolver')>()),
  peekBlobObjectUrl: (hash: string) => (h.here.has(hash) ? `blob:${hash}` : undefined),
  requestBlobThumbnail: (hash: string) => void h.asked.push(hash),
}));

import { resetFileThumbnailCaches } from '../shapes/FileShape';
import '../shapes/Rectangle';
import { DEFAULT_FILE_SHAPE, type FileShape, type Shape } from '../shapes/Shape';
import { markBlobMissing } from '../storage/blobResolver';
import type { MissingImage } from './drawnImages';
import { exportToPng, getExportBounds, imagesForDrawing, type ExportOptions } from './exportUtils';
import { clearAllIconCache } from './iconCache';

class LateImage {
  static waiting: LateImage[] = [];
  complete = false;
  naturalWidth = 0;
  naturalHeight = 0;
  dataset: Record<string, string> = {};
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  set src(_url: string) {
    LateImage.waiting.push(this);
  }
}
const arrive = () =>
  LateImage.waiting.splice(0).forEach((image) => {
    Object.assign(image, { complete: true, naturalWidth: 10, naturalHeight: 10 });
    image.onload?.();
  });
const fail = () =>
  LateImage.waiting.splice(0).forEach((image) => {
    image.complete = true;
    image.onerror?.();
  });

const file = (preview?: object): Record<string, Shape> => {
  const shape = { ...DEFAULT_FILE_SHAPE, id: 'f', type: 'file', x: 0, y: 0, rotation: 0, opacity: 1, locked: false, visible: true, fileName: 'manual.pdf', mimeType: 'application/pdf', fileSize: 1, fileCategory: 'pdf', blobRef: 'blob://file', preview };
  return { f: shape as unknown as FileShape };
};
const plain = { id: 'r', type: 'rectangle', x: 0, y: 0, width: 10, height: 10, rotation: 0, opacity: 1, locked: false, visible: true } as unknown as Shape;
const options: ExportOptions = { format: 'png', scope: 'all', scale: 1, background: null, padding: 0, filename: 'x' };
const dataOf = (shapes: Record<string, Shape>) => ({ shapes, shapeOrder: Object.keys(shapes), selectedIds: [] });
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** The images on the canvas now, and those in the PNG made of it. */
let onCanvas: unknown[];
let inPicture: unknown[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('Image', LateImage);
  LateImage.waiting = [];
  h.here.clear();
  h.asked = [];
  clearAllIconCache();
  resetFileThumbnailCaches();
  onCanvas = [];
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (target, key: string) => {
      if (key in target) return target[key];
      if (key === 'measureText') return () => ({ width: 10 });
      if (key === 'clearRect') return () => void (onCanvas = []);
      if (key === 'drawImage') return (image: unknown) => void onCanvas.push(image);
      return () => {};
    },
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => {
    inPicture = onCanvas;
    done(new Blob(['png']));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('an export', () => {
  it('waits for an icon nothing had loaded, and has it', async () => {
    const shapes = file();
    const done = vi.fn();
    void exportToPng(dataOf(shapes), options).then(done);
    await pass(1000);
    expect(done).not.toHaveBeenCalled();
    arrive();
    await pass(20);
    expect(done).toHaveBeenCalled();
    expect(inPicture).not.toEqual([]);
  });

  it('goes without one that takes too long, and doesn’t wait for one that failed', async () => {
    const late = vi.fn();
    const wait = { leftMs: 100 };
    void exportToPng(dataOf(file()), { ...options, imagesWait: wait }).then(late);
    await pass(99);
    expect(late).not.toHaveBeenCalled();
    await pass(21);
    expect(late).toHaveBeenCalled();
    expect(inPicture).toEqual([]);

    // Another that shares the wait has none left.
    const shares = vi.fn();
    void exportToPng(dataOf(file()), { ...options, imagesWait: wait }).then(shares);
    await pass(0);
    expect(shares).toHaveBeenCalled();

    fail();
    const next = vi.fn();
    void exportToPng(dataOf(file()), options).then(next);
    await pass(0);
    expect(next).toHaveBeenCalled();
  });

  it('that can’t draw twice asks for what it shows before it draws', async () => {
    const shapes = file();
    const ready = vi.fn();
    void imagesForDrawing(dataOf(shapes), options, getExportBounds(dataOf(shapes), 'all')!).then(ready);
    await pass(1000);
    expect(ready).not.toHaveBeenCalled();
    arrive();
    await pass(20);
    expect(ready).toHaveBeenCalled();
  });
});

describe('what an export waits for', () => {
  /** Export, and say when it's done and what it went without. */
  function start(shapes: Record<string, Shape>, extra: Partial<ExportOptions> = {}, selectedIds: string[] = []) {
    const run = { done: false, missing: [] as MissingImage[] };
    const told = { onImagesMissing: (images: MissingImage[]) => (run.missing = images) };
    void exportToPng({ ...dataOf(shapes), selectedIds }, { ...options, ...told, ...extra }).then(() => (run.done = true));
    return run;
  }

  /** Have the icons it draws around the preview already. */
  async function withIcons(shapes: Record<string, Shape>) {
    start(shapes);
    await pass(0);
    arrive();
  }

  it('includes a file’s preview, until it’s decoded', async () => {
    await withIcons(file());
    const run = start(file({ thumbnail: 'data:image/png;base64,AA==' }));
    await pass(1000);
    expect(run.done).toBe(false);
    arrive();
    await pass(20);
    expect(run.done).toBe(true);
    expect(run.missing).toEqual([]);
  });

  it('is nothing it doesn’t show: another shape’s icon or preview is no concern of its own', async () => {
    const shapes = { ...file({ thumbnail: 'data:image/png;base64,AA==' }), r: plain };
    const run = start(shapes, { scope: 'selection' }, ['r']);
    await pass(0);
    expect(run.done).toBe(true);
    // It didn't even ask for them.
    expect(LateImage.waiting).toEqual([]);

    // Nor when something else has asked, and they're on their way.
    start(shapes);
    await pass(0);
    expect(LateImage.waiting).not.toEqual([]);
    const next = start(shapes, { scope: 'selection' }, ['r']);
    await pass(0);
    expect(next.done).toBe(true);
  });

  it('is never a preview whose file is missing, which it says it went without, and which may come later', async () => {
    markBlobMissing('gone');
    await withIcons(file({ thumbnail: 'blob://gone' }));
    const run = start(file({ thumbnail: 'blob://gone' }));
    await pass(0);
    expect(run.done).toBe(true);
    expect(run.missing).toHaveLength(1);
    h.asked = [];
    expect(run.missing[0]!.ready()).toBe(false);
    expect(run.missing[0]!.loading()).toBe(false);
    // Looking asks: it's the resolver that keeps a file nobody has from being tried without end.
    expect(h.asked).toEqual(['gone', 'gone']);
    h.here.add('gone');
    expect(run.missing[0]!.ready()).toBe(false);
    arrive();
    expect(run.missing[0]!.ready()).toBe(true);
  });
});
