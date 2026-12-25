/**
 * Pictures in the PDF are drawn at the export's DPI (DSK-42). Diagrams,
 * embedded groups and SVG images get enough pixels for the quality chosen, at
 * the size they have always been placed at, so page breaks don't move; while
 * only measuring, none is drawn.
 *
 * jsdom has no canvas, so the PNG export is stubbed (it records the scale it
 * was asked for), and so are images and canvases for the SVG path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jsPDF, type ImageOptions } from 'jspdf';
import {
  DEFAULT_PDF_OPTIONS,
  PDF_QUALITY_DPI,
  type PDFExportOptions,
  type PDFQuality,
} from '../../types/PDFExport';
import type { RichTextContent } from '../../types/RichText';
import type { RectangleShape, Shape } from '../../shapes/Shape';
import '../../shapes/Rectangle';
import { getExportBounds } from '../exportUtils';
import { MeasureDoc } from './doc';
import { MAX_RASTER_PIXELS, MAX_RASTER_SIDE, MM_PER_CSS_PX, imageToPng, rasterScale } from './images';
import { layOut } from './layout';

const png = vi.hoisted(() => ({ scales: [] as number[] }));
vi.mock('../exportUtils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../exportUtils')>();
  return {
    ...actual,
    exportToPng: vi.fn(async (_data: unknown, options: { scale: number }) => {
      png.scales.push(options.scale);
      return new Blob(['png'], { type: 'image/png' });
    }),
  };
});

/** A jsPDF stand-in that draws: it keeps every image it's given. */
class DrawingDoc extends MeasureDoc {
  override readonly measuring: boolean = false;
  readonly images: ImageOptions[] = [];
  override addImage(options: ImageOptions): void {
    this.images.push(options);
  }
}

const metrics = () => new jsPDF({ unit: 'mm' });

function rect(id: string, x: number, y: number): RectangleShape {
  return {
    id, type: 'rectangle', x, y, width: 100, height: 60, rotation: 0, opacity: 1,
    locked: false, visible: true, fill: '#4a90d9', stroke: '#2c5282', strokeWidth: 2, cornerRadius: 0,
  };
}

const prose = (content: RichTextContent['content']['content'] = [{ type: 'paragraph' }]): RichTextContent => ({
  content: { type: 'doc', content },
  version: 1,
});

function input(
  quality: PDFQuality,
  shapes: Record<string, Shape>,
  page: RichTextContent = prose(),
  diagramScale: 1 | 2 | 3 = 2,
) {
  const options: PDFExportOptions = {
    ...DEFAULT_PDF_OPTIONS,
    quality,
    diagramEmbed: { enabled: Object.keys(shapes).length > 0, position: 'before-content', scale: diagramScale, useThemeBackground: false },
  };
  return {
    options,
    richTextContent: prose(),
    themeBackground: undefined,
    richTextPages: [{ name: 'P', content: page }],
    canvasPages: [{ name: 'D', shapes, shapeOrder: Object.keys(shapes) }],
  };
}

/** A diagram's width at scale 1 (shapes plus their 20px padding), and where the PDF places it. */
function diagramSize(shapes: Record<string, Shape>, scale: number) {
  const bounds = getExportBounds({ shapes, shapeOrder: Object.keys(shapes), selectedIds: [] }, 'all')!;
  const cssWidth = bounds.width + 40;
  return { cssWidth, placedMm: Math.ceil(cssWidth * scale) * MM_PER_CSS_PX };
}

beforeEach(() => {
  png.scales.length = 0;
});

describe('rasterScale', () => {
  it('gives enough pixels for the DPI at the width a picture is placed at', () => {
    expect(rasterScale(400, 300, 100, 150)).toBeCloseTo((150 * 100) / 25.4 / 400, 9);
  });

  it('never goes below the minimum scale', () => {
    expect(rasterScale(400, 300, 100, 72, 2)).toBe(2);
  });

  it('stays within the canvas limits', () => {
    const big = rasterScale(4000, 3000, 380, 300, 2);
    expect(4000 * big * 3000 * big).toBeLessThanOrEqual(MAX_RASTER_PIXELS * (1 + 1e-9));
    const tall = rasterScale(100, 8000, 20, 300, 2);
    expect(8000 * tall).toBeLessThanOrEqual(MAX_RASTER_SIDE + 1e-9);
  });

  it('falls back to the minimum for a picture with no size', () => {
    expect(rasterScale(0, 10, 50, 300, 2)).toBe(2);
  });
});

describe('diagrams in the PDF', () => {
  const shapes = { r1: rect('r1', 50, 30) };

  it('are drawn with enough pixels for each quality, at the size they were always placed at', async () => {
    const { cssWidth, placedMm } = diagramSize(shapes, 2);
    expect(placedMm).toBeLessThan(170); // not shrunk to the page: placed by its own pixels

    for (const quality of ['standard', 'high', 'print'] as const) {
      png.scales.length = 0;
      const doc = new DrawingDoc(metrics());
      await layOut(doc, 'helvetica', input(quality, shapes));

      expect(doc.images).toHaveLength(1);
      expect(doc.images[0]!.width).toBeCloseTo(placedMm, 6);
      expect(png.scales).toHaveLength(1);
      const pixels = Math.ceil(cssWidth * png.scales[0]!);
      const dpi = pixels / (placedMm / 25.4);
      expect(dpi).toBeGreaterThanOrEqual(PDF_QUALITY_DPI[quality]);
      expect(dpi).toBeLessThan(PDF_QUALITY_DPI[quality] + 2);
    }
  });

  it('never get fewer pixels than the diagram scale gives', async () => {
    // Twenty shapes side by side: far wider than the page, so it's shrunk to fit.
    const wide: Record<string, Shape> = {};
    for (let i = 0; i < 20; i++) wide[`w${i}`] = rect(`w${i}`, 50 + i * 110, 30);
    await layOut(new DrawingDoc(metrics()), 'helvetica', input('standard', wide, prose(), 2));
    expect(png.scales).toEqual([2]);
  });

  it('are placed but not drawn while only measuring', async () => {
    const measured = await layOut(new MeasureDoc(metrics()), 'helvetica', input('high', shapes));
    expect(png.scales).toHaveLength(0);

    const drawn = await layOut(new DrawingDoc(metrics()), 'helvetica', input('high', shapes));
    expect(measured.y).toBeCloseTo(drawn.y, 9);
    expect(measured.pager.breaks).toEqual(drawn.pager.breaks);
  });
});

describe('SVG images in the PDF', () => {
  const SVG = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"></svg>');
  const OriginalImage = globalThis.Image;
  let canvases: Array<{ width: number; height: number }>;
  let drawnOn: HTMLCanvasElement[];

  beforeEach(() => {
    canvases = [];
    drawnOn = [];
    // Images report the size an SVG declares, or the size a stub canvas wrote.
    class FakeImage {
      naturalWidth = 0;
      naturalHeight = 0;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(value: string) {
        const svg = /width="(\d+)" height="(\d+)"/.exec(decodeURIComponent(value));
        const drawn = value.startsWith('data:image/png;base64,') ? /^(\d+)x(\d+)$/.exec(atob(value.slice(22))) : null;
        const size = svg ?? drawn;
        queueMicrotask(() => {
          if (!size) return this.onerror?.();
          this.naturalWidth = Number(size[1]);
          this.naturalHeight = Number(size[2]);
          this.onload?.();
        });
      }
    }
    globalThis.Image = FakeImage as unknown as typeof Image;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () => ({ scale() {}, drawImage() {} }) as unknown as CanvasRenderingContext2D,
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (this: HTMLCanvasElement) {
      canvases.push({ width: this.width, height: this.height });
      drawnOn.push(this);
      return 'data:image/png;base64,' + btoa(`${this.width}x${this.height}`);
    });
  });

  afterEach(() => {
    globalThis.Image = OriginalImage;
    vi.restoreAllMocks();
  });

  const page = () => prose([{ type: 'image', attrs: { src: SVG } }]);

  it('are drawn with enough pixels for the quality, at the size they were always placed at', async () => {
    const doc = new DrawingDoc(metrics());
    await layOut(doc, 'helvetica', input('print', {}, page()));

    // Placed as its pixels at 2x (200 px, 52.9 mm), as before; drawn for 300 DPI there.
    const placedMm = 200 * MM_PER_CSS_PX;
    expect(doc.images).toHaveLength(1);
    expect(doc.images[0]!.width).toBeCloseTo(placedMm, 6);
    expect(canvases).toEqual([{ width: 625, height: 313 }]);
    expect(doc.images[0]!.imageData).toBe('data:image/png;base64,' + btoa('625x313'));
  });

  it('have a pixel each way at least, however extreme their shape', () => {
    // A canvas without pixels gives "data:,", on which jsPDF throws and nothing is exported.
    for (const [naturalWidth, naturalHeight] of [[800_000, 20], [20, 2_400_000], [100, 50]]) {
      imageToPng({ naturalWidth, naturalHeight } as HTMLImageElement, rasterScale(naturalWidth!, naturalHeight!, 170, 300));
    }
    expect(canvases).toEqual([{ width: MAX_RASTER_SIDE, height: 1 }, { width: 1, height: MAX_RASTER_SIDE }, { width: 2008, height: 1004 }]);
  });

  it('leave no canvas behind in memory', async () => {
    await layOut(new DrawingDoc(metrics()), 'helvetica', input('print', {}, page()));
    expect(drawnOn.map(({ width, height }) => [width, height])).toEqual([[0, 0]]);
  });

  it('are placed but not drawn while only measuring', async () => {
    const measured = await layOut(new MeasureDoc(metrics()), 'helvetica', input('print', {}, page()));
    expect(canvases).toHaveLength(0);

    const drawn = await layOut(new DrawingDoc(metrics()), 'helvetica', input('print', {}, page()));
    expect(measured.y).toBeCloseTo(drawn.y, 9);
  });
});
