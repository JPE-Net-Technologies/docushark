/**
 * One page per frame (DSK-238): with the option on, a canvas page with frames
 * exports each frame, with what it holds, on a PDF page of its own, in
 * reading order; shapes outside every frame are left out. Off, or on a page
 * without frames, the canvas exports whole, as before.
 */
import { describe, expect, it } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import 'pdfjs-dist/legacy/build/pdf.worker.mjs';
import { exportToPdfWithLayout } from '../pdfExportUtils';
import { DEFAULT_DIAGRAM_EMBED, DEFAULT_PDF_OPTIONS } from '../../types/PDFExport';
import { shapeRegistry } from '../../shapes/ShapeRegistry';
import { FRAME_TYPE } from '../../shapes/library/frameShape';
import { Vec2 } from '../../math/Vec2';
import type { Shape } from '../../shapes/Shape';
import type { PDFCanvasPage } from './context';
import { framesInReadingOrder } from './canvas';
import '../../shapes/registerBuiltInShapes';

const box = (id: string, x: number, y: number, label: string): Shape =>
  ({
    id, type: 'rectangle', x, y, width: 120, height: 60, rotation: 0, opacity: 1, locked: false, visible: true,
    fill: '#dbeafe', stroke: '#1e3a8a', strokeWidth: 2, cornerRadius: 0, label,
  }) as unknown as Shape;

const frame = (id: string, x: number, y: number, label: string): Shape =>
  ({ ...shapeRegistry.getHandler(FRAME_TYPE).create(new Vec2(x, y), id), width: 400, height: 200, label }) as Shape;

/** The text on each page of the PDF made from one canvas page of `shapes`. */
async function pagesOf(shapes: Shape[], framesAsPages: boolean): Promise<string[]> {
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
    diagramEmbed: { ...DEFAULT_DIAGRAM_EMBED, enabled: true, useThemeBackground: false, framesAsPages },
  };
  const content = { content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Intro.' }] }] }, version: 1 };
  const { blob } = await exportToPdfWithLayout(options, content, undefined, undefined, [page]);
  const bytes = new Uint8Array(
    await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(blob);
    }),
  );
  const pdf = await pdfjs.getDocument({ data: bytes.slice() }).promise;
  const texts: string[] = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const items = (await (await pdf.getPage(n)).getTextContent()).items;
    texts.push(items.map((i) => ('str' in i ? i.str : '')).join(' '));
  }
  return texts;
}

// Two frames, the second above the first on the canvas, and a shape outside both.
const canvas = [
  frame('low', 0, 400, 'Checkout'),
  box('pay', 0, 400, 'Pay'),
  frame('high', 0, 0, 'Browse'),
  box('search', 0, 0, 'Search'),
  box('loose', 900, 900, 'Loose note'),
];

describe('one page per frame', () => {
  it('puts each frame, with what it holds, on a page of its own, in reading order', async () => {
    const pages = await pagesOf(canvas, true);
    const browse = pages.findIndex((t) => t.includes('Browse'));
    const checkout = pages.findIndex((t) => t.includes('Checkout'));
    expect(browse).toBeGreaterThanOrEqual(0);
    expect(checkout).toBe(browse + 1);
    expect(pages[browse]).toContain('Search');
    expect(pages[browse]).not.toContain('Pay');
    expect(pages[checkout]).toContain('Pay');
    expect(pages.join(' ')).not.toContain('Loose note');
  });

  it('is off by default: the canvas exports whole, on one page', async () => {
    const pages = await pagesOf(canvas, false);
    const all = pages.filter((t) => t.includes('Browse'));
    expect(all).toHaveLength(1);
    expect(all[0]).toContain('Checkout');
    expect(all[0]).toContain('Loose note');
  });

  it('exports a page without frames whole', async () => {
    const pages = await pagesOf([box('a', 0, 0, 'Alpha'), box('b', 300, 0, 'Beta')], true);
    expect(pages.filter((t) => t.includes('Alpha') && t.includes('Beta'))).toHaveLength(1);
  });

  it('orders frames top to bottom, then left to right', () => {
    const shapes = Object.fromEntries(
      [frame('c', 500, 0, 'C'), frame('b', 0, 300, 'B'), frame('a', 0, 0, 'A')].map((s) => [s.id, s]),
    );
    expect(framesInReadingOrder(shapes, ['c', 'b', 'a'])).toEqual(['a', 'c', 'b']);
  });
});
