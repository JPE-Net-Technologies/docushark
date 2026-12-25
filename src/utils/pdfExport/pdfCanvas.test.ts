/**
 * Shapes drawn as PDF vectors through their own handlers (DSK-44). jsdom has
 * no canvas, but jsPDF's context2d needs none: it writes PDF operators,
 * which these tests read back from the page's content.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { jsPDF } from 'jspdf';
import { pdfCanvasContext, type PdfCanvasContext } from './pdfCanvas';
import { prepareVectorFonts } from './diagramVectors';
import { registerPDFFonts } from './fonts';
import { RecordedPath, withPathRecording } from '../../shapes/path/RecordedPath';
import { shapeRegistry } from '../../shapes/ShapeRegistry';
import type { Shape } from '../../shapes/Shape';
import '../../shapes/Rectangle';
import '../../shapes/Ellipse';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A document with the PDF fonts, and the context over it, its fonts matched as a diagram's are. */
async function fontDoc(unit: 'pt' | 'mm' = 'pt', imageDpi?: number): Promise<{ doc: jsPDF; ctx: PdfCanvasContext }> {
  const doc = new jsPDF({ unit });
  await registerPDFFonts(doc);
  (doc as unknown as { context2d: { fontFaces: unknown } }).context2d.fontFaces = await prepareVectorFonts(doc, []);
  return { doc, ctx: pdfCanvasContext(doc, { imageDpi }) };
}

interface TextCall {
  text: string;
  x: number;
  y: number;
  options: Record<string, unknown>;
  size: number;
}

/** Every `doc.text` call jsPDF's context makes, with the font size at the time. */
function spyText(doc: jsPDF): TextCall[] {
  const calls: TextCall[] = [];
  const original = doc.text.bind(doc);
  vi.spyOn(doc, 'text').mockImplementation(((text: string, x: number, y: number, options?: Record<string, unknown>) => {
    calls.push({ text: String(text), x, y, options: options ?? {}, size: doc.getFontSize() });
    return original(text, x, y, options);
  }) as unknown as typeof doc.text);
  return calls;
}

/** The em box of the current font, as fractions of the size (its typographic ascent and descent, scaled to one em). */
function emBoxOf(doc: jsPDF): { ascent: number; descent: number } {
  const os2 = (doc.getFont() as unknown as { metadata: { os2: { ascent: number; descent: number } } }).metadata.os2;
  const total = os2.ascent - os2.descent;
  return { ascent: os2.ascent / total, descent: -os2.descent / total };
}

/** The numbers of every operator `op` on the page, in order. */
function operands(doc: jsPDF, op: string): number[][] {
  return content(doc)
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts[parts.length - 1] === op)
    .map((parts) => parts.slice(0, -1).map(Number));
}

function rect(overrides: Record<string, unknown> = {}): Shape {
  return {
    id: 'r',
    type: 'rectangle',
    x: 50,
    y: 40,
    width: 60,
    height: 30,
    rotation: 0,
    opacity: 1,
    locked: false,
    visible: true,
    fill: '#3366cc',
    stroke: '#000000',
    strokeWidth: 1,
    cornerRadius: 0,
    ...overrides,
  } as unknown as Shape;
}

/** The page's content stream, as jsPDF has it. */
function content(doc: jsPDF): string {
  return (doc.internal as unknown as { pages: string[][] }).pages[1]!.join('\n');
}

/** How many times a PDF operator appears at the end of a line. */
function ops(doc: jsPDF, op: string): number {
  return content(doc).split('\n').filter((line) => line.trim().endsWith(` ${op}`) || line.trim() === op).length;
}

function draw(shape: Shape, before?: (ctx: CanvasRenderingContext2D) => void): jsPDF {
  const doc = new jsPDF({ unit: 'pt' });
  const ctx = pdfCanvasContext(doc);
  withPathRecording(() => {
    before?.(ctx);
    shapeRegistry.getHandler(shape.type).render(ctx, shape);
  });
  return doc;
}

describe('pdfCanvasContext (DSK-44)', () => {
  it('draws a rectangle as a filled and stroked path', () => {
    const doc = draw(rect());
    expect(ops(doc, 'm')).toBeGreaterThan(0);
    expect(ops(doc, 'l')).toBeGreaterThanOrEqual(3);
    expect(content(doc)).toMatch(/\b(f|B|f\*|B\*)\s*$/m);
    expect(content(doc)).toMatch(/\bS\s*$/m);
  });

  it('draws rounded corners as curves', () => {
    const doc = draw(rect({ cornerRadius: 8 }));
    expect(ops(doc, 'c')).toBeGreaterThanOrEqual(4);
  });

  it('draws an ellipse as curves', () => {
    const doc = draw({ ...rect(), type: 'ellipse', radiusX: 30, radiusY: 15 } as unknown as Shape);
    expect(ops(doc, 'c')).toBeGreaterThanOrEqual(4);
  });

  it('draws translucency through the PDF graphics state', () => {
    const doc = new jsPDF({ unit: 'pt' });
    const ctx = pdfCanvasContext(doc);
    withPathRecording(() => {
      ctx.globalAlpha = 0.5;
      ctx.fillStyle = '#ff0000';
      ctx.fillRect(10, 10, 20, 20);
      ctx.globalAlpha = 1;
      ctx.fillRect(40, 10, 20, 20);
    });
    const output = doc.output();
    expect(output).toMatch(/\/ca 0\.5/);
    expect(output).toMatch(/\/ca 1\b/);
  });

  it('keeps a translucent shape translucent', () => {
    const output = draw(rect({ opacity: 0.4 }), (ctx) => {
      ctx.globalAlpha = 0.4;
    }).output();
    expect(output).toMatch(/\/ca 0\.4/);
  });

  it('skips shadows rather than failing', () => {
    expect(() =>
      draw(rect(), (ctx) => {
        ctx.shadowColor = 'rgba(0,0,0,0.3)';
        ctx.shadowBlur = 4;
      }),
    ).not.toThrow();
  });

  it('draws roundRect and arcTo from the current point', () => {
    const doc = new jsPDF({ unit: 'pt' });
    const ctx = pdfCanvasContext(doc);
    withPathRecording(() => {
      ctx.beginPath();
      ctx.roundRect(10, 10, 80, 40, 6);
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(100, 10);
      ctx.arcTo(140, 10, 140, 50, 10);
      ctx.stroke();
    });
    expect(ops(doc, 'c')).toBeGreaterThanOrEqual(5);
  });
});

describe('text, as a canvas sets it (DSK-44)', () => {
  const FONT = "'Inter', sans-serif";

  it('sets the exact size, where jsPDF rounds down to whole points', async () => {
    const { doc, ctx } = await fontDoc('mm');
    ctx.font = `13px ${FONT}`;
    expect(doc.getFontSize()).toBeCloseTo(13 * doc.internal.scaleFactor, 9);
    ctx.save();
    ctx.font = `20px ${FONT}`;
    ctx.restore();
    // jsPDF sets the restored font again, rounded down.
    expect(doc.getFontSize()).toBeCloseTo(13 * doc.internal.scaleFactor, 9);
  });

  it("measures a width in the canvas's units, so labels wrap where they do on the canvas", async () => {
    const { doc, ctx } = await fontDoc('mm');
    ctx.font = `20px ${FONT}`;
    // jsPDF's own is k·96/72 times this: about 3.8 in millimetres.
    expect(ctx.measureText('Start here').width).toBeCloseTo(doc.getStringUnitWidth('Start here') * 20, 6);
  });

  it('measures text the PDF font lacks as the browser draws it, so a CJK label wraps as on the canvas', async () => {
    // The browser's canvas, measuring ten units a character.
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext() {
          return { font: '', measureText: (text: string) => ({ width: [...text].length * 10 }) };
        }
      },
    );
    const { doc, ctx } = await fontDoc();
    ctx.font = `20px ${FONT}`;
    expect(ctx.measureText('数据库').width).toBe(30);
    // Text the font has keeps the PDF font's own widths, which are what it draws.
    expect(ctx.measureText('Data').width).toBeCloseTo(doc.getStringUnitWidth('Data') * 20, 6);
  });

  it.each([
    ['alphabetic', () => 0],
    ['top', (box: { ascent: number }) => box.ascent],
    ['middle', (box: { ascent: number; descent: number }) => (box.ascent - box.descent) / 2],
    ['bottom', (box: { descent: number }) => -box.descent],
  ] as const)('sets the %s baseline on the em box', async (baseline, shift) => {
    const { doc, ctx } = await fontDoc();
    const calls = spyText(doc);
    ctx.font = `20px ${FONT}`;
    ctx.textBaseline = baseline;
    ctx.fillText('Hg', 100, 100);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.y).toBeCloseTo(100 + shift(emBoxOf(doc) as never) * 20, 6);
    // The context's baseline is the canvas's again after.
    expect(ctx.textBaseline).toBe(baseline);
  });

  it('centres along a rotated baseline, not across the page', async () => {
    const { doc, ctx } = await fontDoc();
    const calls = spyText(doc);
    ctx.font = `20px ${FONT}`;
    ctx.textAlign = 'center';
    const width = ctx.measureText('Hello').width;
    ctx.translate(200, 200);
    ctx.rotate(Math.PI / 2);
    ctx.fillText('Hello', 0, 0);
    // Its start is half its width back along the rotated baseline: straight up.
    expect(calls[0]!.x).toBeCloseTo(200, 6);
    expect(calls[0]!.y).toBeCloseTo(200 - width / 2, 6);
    expect(calls[0]!.options['align']).toBe('left');
    expect(ctx.textAlign).toBe('center');
  });

  it('sets text wider than maxWidth smaller to fit, on one line', async () => {
    const { doc, ctx } = await fontDoc();
    const calls = spyText(doc);
    ctx.font = `20px ${FONT}`;
    const width = ctx.measureText('A long class name').width;
    ctx.fillText('A long class name', 0, 50, width / 2);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.text).toBe('A long class name');
    expect(calls[0]!.size).toBeCloseTo(10, 6);
    expect(doc.getFontSize()).toBeCloseTo(20, 6);
  });
});

describe('transparency (DSK-44)', () => {
  it("paints with a fill colour's alpha", () => {
    const doc = new jsPDF({ unit: 'pt' });
    const ctx = pdfCanvasContext(doc);
    withPathRecording(() => {
      ctx.fillStyle = 'rgba(255, 0, 0, 0.25)';
      ctx.fillRect(10, 10, 20, 20);
    });
    expect(doc.output()).toMatch(/\/ca 0\.25/);
  });

  it("paints a stroke with its colour's alpha times globalAlpha", () => {
    const doc = new jsPDF({ unit: 'pt' });
    const ctx = pdfCanvasContext(doc);
    withPathRecording(() => {
      ctx.globalAlpha = 0.5;
      ctx.strokeStyle = 'rgba(0, 0, 255, 0.5)';
      ctx.strokeRect(10, 10, 20, 20);
    });
    expect(doc.output()).toMatch(/\/CA 0\.25/);
  });
});

describe('dashes (DSK-44)', () => {
  function stroke(setUp: (ctx: PdfCanvasContext) => void): jsPDF {
    const doc = new jsPDF({ unit: 'pt' });
    const ctx = pdfCanvasContext(doc);
    withPathRecording(() => {
      setUp(ctx);
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(100, 0);
      ctx.stroke();
    });
    return doc;
  }

  it('scales the dash with the transform, as the canvas does', () => {
    const doc = stroke((ctx) => {
      ctx.scale(0.5, 0.5);
      ctx.setLineDash([10, 4]);
      ctx.lineDashOffset = 2;
    });
    // The last dash before the stroke: jsPDF writes numbers with a trailing point.
    const dashes = content(doc).split('\n').filter((line) => / d$/.test(line.trim()));
    expect(dashes[dashes.length - 1]).toBe('[5. 2.] 1. d');
  });

  it("keeps the canvas's list, an odd one repeated", () => {
    const ctx = pdfCanvasContext(new jsPDF({ unit: 'pt' }));
    ctx.setLineDash([3]);
    expect(ctx.getLineDash()).toEqual([3, 3]);
    ctx.save();
    ctx.setLineDash([]);
    ctx.restore();
    expect(ctx.getLineDash()).toEqual([3, 3]);
  });
});

describe('arcs (DSK-44)', () => {
  const H = new jsPDF({ unit: 'pt' }).internal.pageSize.getHeight();

  it('turns an arc with a rotation', () => {
    const doc = new jsPDF({ unit: 'pt' });
    const ctx = pdfCanvasContext(doc);
    withPathRecording(() => {
      ctx.translate(100, 100);
      ctx.rotate(Math.PI / 2);
      ctx.beginPath();
      ctx.arc(0, 0, 50, 0, Math.PI / 2);
      ctx.stroke();
    });
    // From angle 0, turned a quarter: (100, 150); to (50, 100). jsPDF alone starts at (150, 100).
    const [start] = operands(doc, 'm');
    expect(start![0]).toBeCloseTo(100, 1);
    expect(start![1]).toBeCloseTo(H - 150, 1);
    const curves = operands(doc, 'c');
    expect(curves).toHaveLength(1);
    expect(curves[0]![4]).toBeCloseTo(50, 1);
    expect(curves[0]![5]).toBeCloseTo(H - 100, 1);
  });

  it('stretches an arc with an uneven scale', () => {
    const doc = new jsPDF({ unit: 'pt' });
    const ctx = pdfCanvasContext(doc);
    withPathRecording(() => {
      ctx.translate(100, 100);
      ctx.scale(2, 1);
      ctx.beginPath();
      ctx.arc(0, 0, 10, 0, Math.PI * 2);
      ctx.fill();
    });
    const ends = operands(doc, 'c').map((c) => [Math.round(c[4]!), Math.round(H - c[5]!)]);
    expect(ends).toEqual([
      [100, 110],
      [80, 100],
      [100, 90],
      [120, 100],
    ]);
  });
});

describe('paths (DSK-44)', () => {
  it('fills a path of its own, leaving the current path for a later stroke', () => {
    const doc = new jsPDF({ unit: 'pt' });
    const ctx = pdfCanvasContext(doc);
    withPathRecording(() => {
      const other = new RecordedPath();
      other.rect(300, 300, 10, 10);
      ctx.beginPath();
      ctx.moveTo(10, 10);
      ctx.lineTo(60, 10);
      ctx.fill(other);
      ctx.stroke();
    });
    const lines = content(doc).split('\n');
    const strokeAt = lines.findIndex((line) => line.trim() === 'S');
    const fillAt = lines.findIndex((line) => line.trim() === 'f');
    expect(fillAt).toBeGreaterThan(-1);
    expect(strokeAt).toBeGreaterThan(fillAt);
    const stroked = lines.slice(fillAt + 1, strokeAt).join(' ');
    expect(stroked).toMatch(/\b10\.? /);
    expect(stroked).not.toMatch(/\b300\.? /);
  });

  it('leaves the current path through fillRect', () => {
    const doc = new jsPDF({ unit: 'pt' });
    const ctx = pdfCanvasContext(doc);
    withPathRecording(() => {
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(50, 50);
      ctx.fillRect(200, 200, 10, 10);
      ctx.stroke();
    });
    const lines = content(doc).split('\n');
    const stroked = lines.slice(lines.findIndex((line) => line.trim() === 'f') + 1, lines.findIndex((line) => line.trim() === 'S'));
    expect(stroked.some((line) => / l$/.test(line.trim()))).toBe(true);
  });

  it("refuses a path that recorded nothing, rather than drawing what's left in the context", () => {
    const ctx = pdfCanvasContext(new jsPDF({ unit: 'pt' }));
    const unrecorded = new RecordedPath();
    unrecorded.rect(0, 0, 10, 10);
    expect(() => withPathRecording(() => ctx.fill(unrecorded))).toThrow(/recorded nothing/);
  });
});

describe('save and restore (DSK-44)', () => {
  const count = (doc: jsPDF, op: string) => content(doc).split('\n').filter((line) => line.trim() === op).length;

  it('restores nothing when nothing is saved, as a canvas does', () => {
    const doc = new jsPDF({ unit: 'pt' });
    pdfCanvasContext(doc).restore();
    expect(count(doc, 'Q')).toBe(0);
  });

  it('closes every save still open when unwound', () => {
    const doc = new jsPDF({ unit: 'pt' });
    const ctx = pdfCanvasContext(doc);
    ctx.save();
    ctx.save();
    ctx.unwind();
    expect(count(doc, 'q')).toBe(2);
    expect(count(doc, 'Q')).toBe(2);
  });

  it("gives no pattern, so a pattern fill keeps its base colour", () => {
    const ctx = pdfCanvasContext(new jsPDF({ unit: 'pt' }));
    expect(ctx.createPattern({} as CanvasImageSource, 'repeat')).toBeNull();
  });
});

describe('images (DSK-44)', () => {
  /** A real 1x1 PNG with an alpha channel. */
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

  /** Canvases that record the size they're drawn at, and give the PNG. */
  function stubCanvas(): Array<{ width: number; height: number }> {
    const sizes: Array<{ width: number; height: number }> = [];
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      return { drawImage: () => sizes.push({ width: this.width, height: this.height }) } as unknown as CanvasRenderingContext2D;
    } as never);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(PNG);
    return sizes;
  }

  function image(src: string, natural: number): HTMLImageElement {
    const img = document.createElement('img');
    img.src = src;
    Object.defineProperty(img, 'naturalWidth', { value: natural });
    Object.defineProperty(img, 'naturalHeight', { value: natural });
    return img;
  }

  it("draws an SVG icon as a PNG at the export's resolution, keeping its transparency", () => {
    const sizes = stubCanvas();
    const doc = new jsPDF({ unit: 'pt' });
    const ctx = pdfCanvasContext(doc, { imageDpi: 144 });
    ctx.scale(2, 2);
    ctx.drawImage(image('data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg"/>', 24), 10, 10, 24, 24);
    // 24 units, doubled, at 144 to the inch (2 pixels to the point).
    expect(sizes).toEqual([{ width: 96, height: 96 }]);
    const output = doc.output();
    expect(output).toMatch(/\/Subtype \/Image/);
    expect(output).toMatch(/\/SMask/);
  });

  /** Where the page's only picture is: its corners in the document's unit, clockwise from its own top left. */
  function cornersOf(doc: jsPDF): Array<[number, number]> {
    const lines = content(doc).split('\n').map((line) => line.trim());
    const end = lines.findIndex((line) => line.endsWith(' Do'));
    const matrices = lines
      .slice(lines.lastIndexOf('q', end), end)
      .filter((line) => line.endsWith(' cm'))
      .map((line) => line.split(/\s+/).slice(0, 6).map(Number) as [number, number, number, number, number, number]);
    const k = doc.internal.scaleFactor;
    // A picture fills the unit square, which the last matrix set moves first.
    return ([[0, 1], [1, 1], [1, 0], [0, 0]] as Array<[number, number]>).map((corner) => {
      const [x, y] = matrices.reduceRight(([u, v], [a, b, c, d, e, f]): [number, number] => [u * a + v * c + e, u * b + v * d + f], corner);
      return [x / k, doc.internal.pageSize.getHeight() - y / k];
    });
  }

  /** The same corners as a canvas puts them, for a box `w` by `h` at (x, y) in a context moved to (100, 120), turned and doubled. */
  function cornersOnCanvas(degrees: number, x: number, y: number, w: number, h: number): Array<[number, number]> {
    const [cos, sin] = [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)];
    return ([[x, y], [x + w, y], [x + w, y + h], [x, y + h]] as Array<[number, number]>).map(([u, v]) => [
      100 + 2 * (u * cos - v * sin),
      120 + 2 * (u * sin + v * cos),
    ]);
  }

  function expectCorners(actual: Array<[number, number]>, expected: Array<[number, number]>): void {
    actual.forEach(([x, y], i) => {
      expect(x).toBeCloseTo(expected[i]![0], 1);
      expect(y).toBeCloseTo(expected[i]![1], 1);
    });
  }

  it.each([0, 30, 90, 180, 315])('turns a picture by %i degrees with its shape, about the same point', (degrees) => {
    stubCanvas();
    const doc = new jsPDF({ unit: 'mm' });
    const ctx = pdfCanvasContext(doc);
    ctx.translate(100, 120);
    ctx.rotate((degrees * Math.PI) / 180);
    ctx.scale(2, 2);
    ctx.drawImage(image('data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg"/>', 24), -10, -4, 20, 8);
    expectCorners(cornersOf(doc), cornersOnCanvas(degrees, -10, -4, 20, 8));
  });

  it('turns a label drawn as a picture with its shape too', async () => {
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() {
        return { font: '', measureText: () => ({ width: 30 }) };
      }
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      measureText: () => ({ width: 30, fontBoundingBoxAscent: 9, fontBoundingBoxDescent: 3 }), scale() {}, fillText() {},
    } as never);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(PNG);
    const { doc, ctx } = await fontDoc('mm');
    ctx.font = '10px "Inter"';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.translate(100, 120);
    ctx.rotate(Math.PI / 3);
    ctx.scale(2, 2);
    ctx.fillText('数据库', 0, 0);
    expectCorners(cornersOf(doc), cornersOnCanvas(60, -15, -6, 30, 12));
  });

  it('gives a picture no more pixels than it has', () => {
    const sizes = stubCanvas();
    const ctx = pdfCanvasContext(new jsPDF({ unit: 'pt' }), { imageDpi: 144 });
    ctx.scale(2, 2);
    ctx.drawImage(image('blob:thumbnail', 10), 10, 10, 24, 24);
    expect(sizes).toEqual([{ width: 10, height: 10 }]);
  });
});

