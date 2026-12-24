/**
 * Exports of shapes labelled with equations. A picture isn't there yet the
 * first time a label asks for it, and an export draws only once: it drew
 * "Loading..." where the equation goes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectorShape, RectangleShape, Shape } from '../shapes/Shape';
import type { MissingImage } from './drawnImages';
import type { EquationPicture, SetEquation } from './equationPicture';
import type { ExportData } from './exportUtils';

const setEquation = vi.fn<(latex: string) => Promise<SetEquation | null>>();
const equationPicture = vi.fn<(set: SetEquation, color: string) => Promise<EquationPicture>>();
const sizes = new Map<string, { width: number; ascent: number; depth: number }>();
vi.mock('./equationPicture', async (original) => ({
  ...(await original<typeof import('./equationPicture')>()),
  setEquation,
  equationPicture,
  knownSize: (latex: string) => sizes.get(latex),
}));

const { exportToPng, exportToSvg, getExportBounds, imagesForDrawing } = await import('./exportUtils');
const { collectConnectorLabelGapBoxes } = await import('../shapes/Connector');
await import('../shapes/Rectangle');

const SOURCE = 'data:image/svg+xml;charset=utf-8,equation-baseline';
const common = { rotation: 0, opacity: 1, locked: false, visible: true, fill: '#ffffff', stroke: '#000000', strokeWidth: 0 } as const;
const rect = (id: string, label?: string, labelColor = '#112233'): RectangleShape => ({
  ...common, id, type: 'rectangle', x: 0, y: 0, width: 100, height: 60, cornerRadius: 0, labelColor, ...(label !== undefined ? { label } : {}),
});
const dataOf = (...shapes: Shape[]) => ({ shapes: Object.fromEntries(shapes.map((s) => [s.id, s])), shapeOrder: shapes.map((s) => s.id), selectedIds: [] });
const options = { format: 'png', scope: 'all', scale: 1, background: '#ffffff', padding: 0, filename: 'x' } as const;

/** Wait for what an export that draws only once shows, and return what it will go without. */
async function waitFor(data: ExportData, leftMs = 5000): Promise<MissingImage[]> {
  let missing: MissingImage[] = [];
  await imagesForDrawing(data, { ...options, imagesWait: { leftMs }, onImagesMissing: (images) => (missing = images) }, getExportBounds(data, 'all')!);
  return missing;
}

/** What each canvas had drawn on it, in order: text as itself, a picture as `<latex colour>`. */
let canvases: string[][];
/** What was on the canvas a PNG was saved from. */
let saved: string[] | undefined;

beforeEach(() => {
  canvases = [];
  saved = undefined;
  sizes.clear();
  setEquation.mockReset().mockImplementation(async (latex) => ({ html: latex }) as unknown as SetEquation);
  equationPicture.mockReset().mockImplementation(async (set, color) => {
    const image = document.createElement('img');
    Object.defineProperties(image, { src: { value: SOURCE }, naturalWidth: { value: 694 }, naturalHeight: { value: 260 } });
    image.title = `<${set.html} ${color}>`;
    return { image, width: 5, ascent: 1, depth: 0.5, pictureWidth: 5.6, pictureHeight: 2.1, aside: 0.3, baseline: 1.3 };
  });
  const drawnOn = new WeakMap<HTMLCanvasElement, string[]>();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    const drawn: string[] = [];
    canvases.push(drawn);
    drawnOn.set(this, drawn);
    const target: Record<string, unknown> = {
      measureText: (text: string) => ({ width: text.length * 5 }),
      clearRect: () => (drawn.length = 0),
      fillText: (text: string) => drawn.push(text),
      drawImage: (image: HTMLImageElement) => drawn.push(image.title),
    };
    return new Proxy(target, { get: (t, key: string) => (key in t ? t[key] : (t[key] = () => {})) }) as unknown as null;
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, done) {
    saved = drawnOn.get(this);
    done(new Blob(['x']));
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,UE5H');
});

afterEach(() => vi.restoreAllMocks());

describe('an export of shapes labelled with equations', () => {
  it('PNG: draws the equation, not a placeholder, the first time it’s asked', async () => {
    await exportToPng(dataOf(rect('a', '=x^2')), options);
    expect(saved).toEqual(['<x^2 #112233>']);
  });

  it('waits for the colour an Automatic label comes out in', async () => {
    await exportToPng(dataOf({ ...rect('a', '=y^2', 'auto'), fill: '#111827' }), options);
    expect(equationPicture.mock.calls.map(([, color]) => color)).toEqual(['#ffffff']);
  });

  it('SVG: has the equation as pixels, which every program that opens an SVG can show', async () => {
    const data = dataOf(rect('a', '=z^2'));
    expect(await waitFor(data)).toEqual([]);
    const svg = exportToSvg(data, options);
    expect(svg).toContain('href="data:image/png;base64,UE5H"');
    expect(svg).not.toContain('equation-baseline');
    expect(svg).not.toContain('<text');
  });

  it.each([[20_000, 1500], [8000, 4000]])('SVG: keeps a picture of %i by %i pixels within what a browser’s canvas can hold', async (naturalWidth, naturalHeight) => {
    equationPicture.mockImplementation(async () => {
      const image = document.createElement('img');
      Object.defineProperties(image, { src: { value: SOURCE }, naturalWidth: { value: naturalWidth }, naturalHeight: { value: naturalHeight } });
      return { image, width: 5, ascent: 1, depth: 0.5, pictureWidth: 5.6, pictureHeight: 2.1, aside: 0.3, baseline: 1.3 };
    });
    const made: number[][] = [];
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (this: HTMLCanvasElement) {
      made.push([this.width, this.height]);
      return 'data:image/png;base64,UE5H';
    });
    const data = dataOf(rect('a', `=x_{${naturalWidth}}`));
    await waitFor(data);
    exportToSvg(data, options);
    const [[width, height]] = made as [[number, number]];
    expect(width / height, 'in proportion').toBeCloseTo(naturalWidth / naturalHeight, 1);
    expect(width).toBeLessThanOrEqual(8192);
    expect(width * height).toBeLessThanOrEqual(16_010_000);
    expect(Math.max(width / 8192, (width * height) / 16_000_000), 'and no smaller than it must be').toBeGreaterThan(0.99);
  });

  it('goes ahead with the source when an equation doesn’t arrive in time, and says so', async () => {
    setEquation.mockReturnValue(new Promise(() => {}));
    const data = dataOf(rect('a', '=slow'), rect('b', 'text'));
    expect(await waitFor(data, 20)).toEqual([expect.objectContaining({ equation: true })]);
    expect(exportToSvg(data, options)).toContain('>slow</text>');
  });
});

describe('a connector labelled with an equation', () => {
  const connector = (label: string): ConnectorShape =>
    ({ ...common, id: 'c', type: 'connector', x: 0, y: 0, x2: 200, y2: 0, label, labelFontSize: 10 }) as ConnectorShape;
  const gap = (label: string) => {
    const ctx = document.createElement('canvas').getContext('2d')!;
    const [box] = collectConnectorLabelGapBoxes(ctx, { c: connector(label) });
    return [box!.width, box!.height];
  };

  it('breaks its line around the equation, not around its source', () => {
    sizes.set('\\frac{a}{b}', { width: 1, ascent: 1.4, depth: 0.8 });
    expect(gap('=\\frac{a}{b}')).toEqual([10 + 12, 22 + 8]);
    // Not drawn yet: its source is what shows.
    expect(gap('=\\frac{c}{d}')).toEqual([12 * 5 + 12, 10 + 8]);
    // A flat one leaves the gap a line of text has.
    sizes.set('x', { width: 0.7, ascent: 0.5, depth: 0 });
    expect(gap('=x')).toEqual([7 + 12, 10 + 8]);
  });
});
