/**
 * Diagrams in an exported PDF are vectors drawn by the shapes' own handlers
 * (DSK-44): their labels come back out as text, the page holds paths rather
 * than a picture, and a label's font is embedded.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { jsPDF } from 'jspdf';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import 'pdfjs-dist/legacy/build/pdf.worker.mjs';
import { exportToPdfWithLayout } from '../pdfExportUtils';
import { getExportBounds } from '../exportUtils';
import { DEFAULT_DIAGRAM_EMBED, DEFAULT_PDF_OPTIONS } from '../../types/PDFExport';
import { CAVEAT, CODE_FONT, DEFAULT_DOCUMENT_FONT, SOURCE_SERIF } from '../../fonts/catalogue';
import { shapeRegistry } from '../../shapes/ShapeRegistry';
import type { Shape } from '../../shapes/Shape';
import type { PDFCanvasPage } from './context';
import { drawShapesAsVectors, prepareVectorFonts } from './diagramVectors';
import { registerCatalogueFont, registerPDFFonts } from './fonts';
import { fontsReady } from '../../fonts/fontLoader';
import { Vec2 } from '../../math/Vec2';
import { useDocumentStore } from '../../store/documentStore';
import '../../shapes/registerBuiltInShapes';

// The browser's fonts: a no-op without a FontFaceSet (jsdom), watched here.
vi.mock('../../fonts/fontLoader', async (original) => {
  const actual = await original<typeof import('../../fonts/fontLoader')>();
  return { ...actual, fontsReady: vi.fn(actual.fontsReady) };
});

afterEach(() => vi.restoreAllMocks());

function shape(id: string, type: 'rectangle' | 'ellipse', x: number, label: string, extra: Record<string, unknown> = {}): Shape {
  return {
    id,
    type,
    x,
    y: 60,
    width: 120,
    height: 60,
    rotation: 0,
    opacity: 1,
    locked: false,
    visible: true,
    fill: '#dbeafe',
    stroke: '#1e3a8a',
    strokeWidth: 2,
    cornerRadius: 8,
    label,
    ...extra,
  } as unknown as Shape;
}

interface Item {
  str: string;
  fontName: string;
}

async function exportDiagram(shapes: Shape[]): Promise<{ text: string; raw: string; pages: number; items: Item[] }> {
  const page: PDFCanvasPage = {
    name: 'Diagram',
    shapes: Object.fromEntries(shapes.map((s) => [s.id, s])),
    shapeOrder: shapes.map((s) => s.id),
  };
  const options = {
    ...DEFAULT_PDF_OPTIONS,
    coverPage: { ...DEFAULT_PDF_OPTIONS.coverPage, enabled: false },
    includeTableOfContents: false,
    showPageNumbers: false,
    diagramEmbed: { ...DEFAULT_DIAGRAM_EMBED, enabled: true, useThemeBackground: false },
  };
  const content = { content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Before the diagram.' }] }] }, version: 1 };
  const { blob } = await exportToPdfWithLayout(options, content, undefined, undefined, [page]);
  // jsdom's Blob: read it as the golden harness does.
  const bytes = new Uint8Array(
    await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(blob);
    }),
  );
  const raw = Buffer.from(bytes).toString('latin1');
  const pdf = await pdfjs.getDocument({ data: bytes.slice() }).promise;
  let text = '';
  const all: Item[] = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const items = (await (await pdf.getPage(n)).getTextContent()).items.filter((i): i is Item & typeof i => 'str' in i);
    all.push(...items);
    text += items.map((i) => i.str).join(' ') + '\n';
  }
  return { text, raw, pages: pdf.numPages, items: all };
}

/** A diagram's data, its bounds, and the fonts it draws in, on `doc`. */
async function diagramOn(doc: jsPDF, shapes: Shape[]) {
  const data = { shapes: Object.fromEntries(shapes.map((s) => [s.id, s])), shapeOrder: shapes.map((s) => s.id), selectedIds: [] };
  return { data, bounds: getExportBounds(data, 'all')!, faces: await prepareVectorFonts(doc, shapes) };
}

/** Each label jsPDF sets, and the font it's set in. */
function spyFonts(doc: jsPDF): Map<string, string> {
  const fonts = new Map<string, string>();
  const original = doc.text.bind(doc);
  vi.spyOn(doc, 'text').mockImplementation(((text: string, x: number, y: number, options?: unknown) => {
    fonts.set(String(text), (doc.getFont() as unknown as { fontName: string }).fontName);
    return original(text, x, y, options as never);
  }) as unknown as typeof doc.text);
  return fonts;
}

describe('diagrams as vectors (DSK-44)', () => {
  it('keeps every label as text, each on the one line it has on the canvas, and draws no picture', async () => {
    const { items, raw } = await exportDiagram([
      shape('a', 'rectangle', 100, 'Start here'),
      shape('b', 'ellipse', 300, 'Finish', { radiusX: 60, radiusY: 30 }),
    ]);
    const strings = items.map((i) => i.str);
    expect(strings).toContain('Start here');
    expect(strings).toContain('Finish');
    expect(raw).not.toMatch(/\/Subtype\s*\/Image/);
  }, 30_000);

  it('sets a label in its own font, embedded', async () => {
    const { items, raw } = await exportDiagram([
      shape('a', 'rectangle', 100, 'Sans label'),
      shape('b', 'rectangle', 300, 'Serif label', { labelFontFamily: "'Source Serif 4', serif" }),
    ]);
    const fontOf = (str: string) => items.find((i) => i.str === str)?.fontName;
    expect(fontOf('Serif label')).toBeDefined();
    expect(fontOf('Serif label')).not.toBe(fontOf('Sans label'));
    expect(raw).toMatch(/\/BaseFont \/SourceSerif4/);
  }, 30_000);
});

describe('what the handlers draw (DSK-44)', () => {
  it('draws a UML class, a labelled dashed connector and a group as vectors, every label as text', async () => {
    const make = (type: string, id: string, x: number, y: number, extra: Record<string, unknown>) =>
      ({ ...shapeRegistry.getHandler(type).create(new Vec2(x, y), id), ...extra }) as Shape;
    const shapes = [
      make('group', 'g', 0, 0, { childIds: ['a', 'b'], showBackground: true, backgroundColor: 'rgba(59,130,246,0.12)', borderWidth: 2, borderDashArray: [6, 4], label: 'Services' }),
      make('rectangle', 'a', 0, 0, { parentId: 'g', width: 160, height: 60, label: 'Gateway' }),
      make('rectangle', 'b', 260, 0, { parentId: 'g', width: 160, height: 60, label: 'Worker' }),
      make('uml-class', 'u', 0, 200, { label: 'OrderService', width: 160 }),
      make('connector', 'c', 80, 30, { x2: 80, y2: 200, label: 'calls', lineStyle: 'dashed' }),
    ];
    // A group finds its children in the document, as it does in the app.
    useDocumentStore.setState({ shapes: Object.fromEntries(shapes.map((s) => [s.id, s])) });
    const order = ['g', 'u', 'c'];
    const page: PDFCanvasPage = { name: 'Diagram', shapes: Object.fromEntries(shapes.map((s) => [s.id, s])), shapeOrder: order };
    const warn = vi.spyOn(console, 'warn');
    const options = {
      ...DEFAULT_PDF_OPTIONS,
      coverPage: { ...DEFAULT_PDF_OPTIONS.coverPage, enabled: false },
      includeTableOfContents: false,
      showPageNumbers: false,
      diagramEmbed: { ...DEFAULT_DIAGRAM_EMBED, enabled: true, useThemeBackground: false },
    };
    const content = { content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'After.' }] }] }, version: 1 };
    const { blob } = await exportToPdfWithLayout(options, content, undefined, undefined, [page]);
    const bytes = new Uint8Array(
      await new Promise<ArrayBuffer>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.readAsArrayBuffer(blob);
      }),
    );
    const pdf = await pdfjs.getDocument({ data: bytes.slice() }).promise;
    const strings = ((await (await pdf.getPage(1)).getTextContent()).items as Array<{ str?: string }>).map((i) => i.str);
    for (const label of ['Services', 'Gateway', 'Worker', 'OrderService', 'calls']) expect(strings).toContain(label);
    // No fallback to a picture.
    expect(warn.mock.calls.some((call) => String(call[0]).includes('as vectors'))).toBe(false);
    useDocumentStore.setState({ shapes: {} });
  }, 30_000);

  it('draws the basic shapes as vectors, every label as text (DSK-237)', async () => {
    const labels: Record<string, string> = {
      polygon: 'Hexagon', star: 'Rating', 'block-arrow': 'Next', callout: 'Hello', cylinder: 'Orders', cloud: 'Internet', 'sticky-note': 'Remember',
    };
    const shapes = Object.entries(labels).map(
      ([type, label], i) => ({ ...shapeRegistry.getHandler(type).create(new Vec2((i % 4) * 220, Math.floor(i / 4) * 220), `b${i}`), label }) as Shape,
    );
    const warn = vi.spyOn(console, 'warn');
    const { text } = await exportDiagram(shapes);
    for (const label of Object.values(labels)) expect(text).toContain(label);
    // No fallback to a picture.
    expect(warn.mock.calls.some((call) => String(call[0]).includes('as vectors'))).toBe(false);
  }, 30_000);

  it('clips the drawing to its box, as the picture is', async () => {
    const doc = new jsPDF({ unit: 'pt' });
    await registerPDFFonts(doc);
    const { data, bounds, faces } = await diagramOn(doc, [shape('a', 'rectangle', 100, 'Label')]);
    drawShapesAsVectors(doc, data, 'all', 20, '#ffffff', bounds, { x: 20, y: 30, width: 100, height: 50 }, faces);
    const H = doc.internal.pageSize.getHeight();
    const lines = (doc.internal as unknown as { pages: string[][] }).pages[1]!.map((l) => l.trim());
    const clipAt = lines.indexOf('W');
    expect(clipAt).toBeGreaterThan(-1);
    // The clip's path: the box's corners, before anything is drawn.
    const points = lines
      .slice(0, clipAt)
      .filter((l) => / [ml]$/.test(l))
      .map((l) => l.split(' ').slice(0, 2).map(Number));
    const xs = points.map((p) => p[0]!);
    const ys = points.map((p) => H - p[1]!);
    expect(Math.min(...xs)).toBeCloseTo(20, 3);
    expect(Math.max(...xs)).toBeCloseTo(120, 3);
    expect(Math.min(...ys)).toBeCloseTo(30, 3);
    expect(lines.slice(0, clipAt).some((l) => / (f|S|B)$/.test(l))).toBe(false);
  }, 30_000);
});

describe('the fonts labels are set in (DSK-44)', () => {
  it("sets each label in its font: the document's, a bundled one, or the stand-in for a family the PDF lacks", async () => {
    const doc = new jsPDF({ unit: 'mm' });
    await registerPDFFonts(doc);
    const shapes = [
      shape('a', 'rectangle', 100, 'Document font'),
      shape('b', 'rectangle', 300, 'Bundled serif', { labelFontFamily: "'Source Serif 4', serif" }),
      shape('c', 'rectangle', 500, 'Not bundled', { labelFontFamily: "'Comic Sans MS', cursive" }),
    ];
    const { data, bounds, faces } = await diagramOn(doc, shapes);
    const fonts = spyFonts(doc);
    const context2d = (doc as unknown as { context2d: { fontFaces: unknown } }).context2d;
    const previous = context2d.fontFaces;
    drawShapesAsVectors(doc, data, 'all', 20, '#ffffff', bounds, { x: 20, y: 30, width: 170, height: 60 }, faces);
    // The context's font matching is as it was after.
    expect(context2d.fontFaces).toBe(previous);
    expect(Object.fromEntries(fonts)).toEqual({
      'Document font': DEFAULT_DOCUMENT_FONT.pdfName,
      'Bundled serif': SOURCE_SERIF.pdfName,
      // Never jsPDF's built-in Times, which draws Latin-1 only.
      'Not bundled': CAVEAT.pdfName,
    });
  }, 30_000);

  it("waits for the browser's fonts first, which labels drawn as pictures use", async () => {
    const doc = new jsPDF({ unit: 'mm' });
    await registerPDFFonts(doc);
    vi.mocked(fontsReady).mockClear();
    await prepareVectorFonts(doc, [shape('a', 'rectangle', 100, 'Label', { labelFontFamily: "'Source Serif 4', serif" })]);
    expect(fontsReady).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fontsReady).mock.calls[0]![0]).toContain("'Source Serif 4', serif");
  }, 30_000);

  it("matches jsPDF's own fallbacks to bundled fonts", async () => {
    const doc = new jsPDF({ unit: 'mm' });
    await registerPDFFonts(doc);
    const faces = await prepareVectorFonts(doc, []);
    const fontFor = (family: string) => faces.find((f) => f.family === family && f.weight === 'normal' && f.style === 'normal')?.ref.name;
    expect(fontFor('times')).toBe(DEFAULT_DOCUMENT_FONT.pdfName);
    expect(fontFor('helvetica')).toBe(DEFAULT_DOCUMENT_FONT.pdfName);
    expect(fontFor('courier')).toBe(CODE_FONT.pdfName);
  }, 30_000);

  it("registers a known font's missing styles: the code font comes in two", async () => {
    const doc = new jsPDF({ unit: 'mm' });
    await registerPDFFonts(doc);
    expect([...doc.getFontList()[CODE_FONT.pdfName]!].sort()).toEqual(['italic', 'normal']);
    await registerCatalogueFont(doc, CODE_FONT);
    expect([...doc.getFontList()[CODE_FONT.pdfName]!].sort()).toEqual(['bold', 'bolditalic', 'italic', 'normal']);
  }, 30_000);
});

describe('a diagram that fails part-way (DSK-44)', () => {
  it('takes back everything it drew, so a picture can go there instead, and the next one draws as usual', async () => {
    async function setUp() {
      const doc = new jsPDF({ unit: 'mm' });
      await registerPDFFonts(doc);
      doc.text('Before the diagram', 10, 10);
      return { doc, ...(await diagramOn(doc, [shape('a', 'rectangle', 100, 'Start here')])) };
    }
    const box = { x: 20, y: 30, width: 100, height: 50 };
    const pages = (doc: jsPDF) => (doc.internal as unknown as { pages: string[][] }).pages;

    const failing = await setUp();
    const before = [...pages(failing.doc)[1]!];
    const font = (failing.doc.getFont() as unknown as { fontName: string }).fontName;
    const render = vi.spyOn(shapeRegistry.getHandler('rectangle'), 'render').mockImplementation((ctx) => {
      ctx.save();
      ctx.fillRect(0, 0, 10, 10);
      throw new Error('a shape failed');
    });
    expect(() =>
      drawShapesAsVectors(failing.doc, failing.data, 'all', 20, '#ffffff', failing.bounds, box, failing.faces),
    ).toThrow('a shape failed');
    expect(pages(failing.doc)[1]).toEqual(before);
    expect((failing.doc.getFont() as unknown as { fontName: string }).fontName).toBe(font);

    render.mockRestore();
    drawShapesAsVectors(failing.doc, failing.data, 'all', 20, '#ffffff', failing.bounds, box, failing.faces);
    const fresh = await setUp();
    drawShapesAsVectors(fresh.doc, fresh.data, 'all', 20, '#ffffff', fresh.bounds, box, fresh.faces);
    expect(pages(failing.doc)[1]).toEqual(pages(fresh.doc)[1]);
  }, 30_000);
});
