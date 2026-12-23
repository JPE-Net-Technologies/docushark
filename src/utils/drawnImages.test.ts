/**
 * What is drawn once has its icons and file previews, even when nothing had
 * asked for them before. Images here arrive when a test says so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetFileThumbnailCaches } from '../shapes/FileShape';
import { DEFAULT_FILE_SHAPE, type FileShape, type Shape } from '../shapes/Shape';
import { markBlobMissing } from '../storage/blobResolver';
import { imagesLoading } from './drawnImages';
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
    void exportToPng(dataOf(file()), { ...options, imagesLimitMs: 100 }).then(late);
    await pass(99);
    expect(late).not.toHaveBeenCalled();
    await pass(21);
    expect(late).toHaveBeenCalled();
    expect(inPicture).toEqual([]);

    fail();
    const next = vi.fn();
    void exportToPng(dataOf(file()), options).then(next);
    await pass(0);
    expect(next).toHaveBeenCalled();
  });

  it('that can’t draw twice asks for what it shows before it draws', async () => {
    const shapes = file({ thumbnail: 'data:image/png;base64,AA==' });
    const ready = vi.fn();
    void imagesForDrawing(dataOf(shapes), options, getExportBounds(dataOf(shapes), 'all')!).then(ready);
    await pass(1000);
    expect(ready).not.toHaveBeenCalled();
    arrive();
    await pass(20);
    expect(ready).toHaveBeenCalled();
  });
});

describe('a file’s preview', () => {
  it('is on its way until it’s decoded', () => {
    const shapes = file({ thumbnail: 'data:image/png;base64,AA==' });
    expect(imagesLoading(shapes)).toBe(true);
    arrive();
    expect(imagesLoading(shapes)).toBe(false);
  });

  it('isn’t, when there is none or its file is missing', () => {
    expect(imagesLoading(file())).toBe(false);
    markBlobMissing('gone');
    expect(imagesLoading(file({ thumbnail: 'blob://gone' }))).toBe(false);
  });
});
