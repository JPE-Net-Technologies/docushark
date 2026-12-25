/**
 * Equations in the PDF's writing: in a line of text, on a line of their own,
 * and in tables.
 *
 * jsdom lays nothing out, so each equation here has the size its LaTeX names
 * ("w5a1d2" is 5 ems wide, 1 above its baseline and 2 below). The document
 * records what is drawn on it, with a real jsPDF's metrics.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { jsPDF, type ImageOptions, type TextOptionsLight } from 'jspdf';
import type { JSONContent } from '@tiptap/core';
import type { SetEquation } from '../equationPicture';

const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const h = vi.hoisted(() => ({ realPng: false, asked: [] as string[], limits: [] as Array<number | undefined>, scales: [] as number[], slow: new Set<string>(), drawn: [] as Array<{ latex: string; color: string; numbered: number; across: number | undefined }>, fails: new Set<string>() }));

vi.mock('../equationPicture', async (original) => {
  const real = await original<typeof import('../equationPicture')>();
  return {
    ...real,
    setEquation: async (latex: string, _display: boolean, limitMs?: number): Promise<SetEquation | null> => {
      h.asked.push(latex);
      h.limits.push(limitMs);
      if (h.slow.has(latex)) throw new real.EquationTimeout('too slow');
      if (h.fails.has(latex)) throw new Error('offline');
      if (latex.startsWith('\\bad')) return null;
      const size = /w([\d.]+)a([\d.]+)d([\d.]+)(?:t([\d.]+))?(?:n(\d+))?/.exec(latex);
      const [width, ascent, depth, tag, numbers] = (size?.slice(1) ?? ['1', '0.5', '0.1']).map((n) => Number(n ?? 0));
      return { html: latex, width, ascent, depth, tag: tag ?? 0, numbers: numbers ?? 0 } as SetEquation;
    },
    pictureSource: (set: SetEquation, color: string, numbered = 0, across?: number) => {
      h.drawn.push({ latex: set.html, color, numbered, across });
      return { src: set.html, texts: [], pictureWidth: across ?? set.width, pictureHeight: set.ascent + set.depth, aside: 0, baseline: set.ascent };
    },
    loadPicture: async ({ src }: { src: string }) => ({ src }),
  };
});
vi.mock('./images', async (original) => ({
  ...(await original<typeof import('./images')>()),
  imageToPng: ({ src }: HTMLImageElement, scale: number) => {
    h.scales.push(scale);
    if (src.includes('noPicture')) throw new Error('no canvas');
    return h.realPng ? PIXEL : `${PIXEL}#${src}`;
  },
}));

const { DEFAULT_PDF_OPTIONS } = await import('../../types/PDFExport');
const { exportToPdfWithLayout } = await import('../pdfExportUtils');
const { paginate, relayoutFrom } = await import('./paginate');
const { MeasureDoc } = await import('./doc');
const { FallbackDoc, faceInfoOf } = await import('./fallbackDoc');
const { leftOutNotice } = await import('./fallbackFonts');
const { pdfFontFor, registerPDFFonts } = await import('./fonts');
const { layOut } = await import('./layout');
const { PICTURE_EM } = await import('../equationPicture');
const { PDF_STYLE } = await import('./style');
const { lineHeightOf } = await import('./text');

/** What was drawn: text and equations in order, and the marks beside them. */
interface Drawn { page: number; what: string; x: number; y: number; width: number; top: number; bottom: number; color: string }
class DrawingDoc extends MeasureDoc {
  override readonly measuring: boolean = false;
  readonly drawn: Drawn[] = [];
  readonly boxes: Array<{ page: number; x: number; y: number; width: number; height: number; style: string }> = [];
  readonly bullets: Array<{ page: number; y: number }> = [];
  readonly links: Array<{ x: number; y: number; w: number; h: number }> = [];
  readonly rules: Array<{ from: number; to: number }> = [];
  readonly names: string[] = [];
  private page = 1;
  private color = '';
  constructor(private readonly pdf: jsPDF) {
    super(pdf);
  }
  override addPage(): void {
    super.addPage();
    this.page = this.getNumberOfPages();
  }
  override setTextColor(r: string | number, g?: number, b?: number): void {
    this.color = `rgb(${r}, ${g}, ${b})`;
  }
  override text(text: string | string[], x: number, y: number, _options?: TextOptionsLight): void {
    const em = this.pdf.getFontSize() * 0.352778;
    const line = String(text);
    this.drawn.push({ page: this.page, what: line, x, y, width: this.getTextWidth(line), top: y - 0.75 * em, bottom: y + 0.22 * em, color: this.color });
  }
  /** An equation's picture is drawn at its very box here, `ascent` above its baseline. */
  override addImage({ imageData, x, y, width, height, alias }: ImageOptions): void {
    this.names.push(alias!);
    const latex = String(imageData).split('#')[1]!;
    const size = /a([\d.]+)d([\d.]+)/.exec(latex);
    const [a, d] = size ? [Number(size[1]), Number(size[2])] : [0.5, 0.1];
    this.drawn.push({ page: this.page, what: `<${latex}>`, x, y: y + (height! * a) / (a + d), width: width!, top: y, bottom: y + height!, color: '' });
  }
  override rect(x: number, y: number, width: number, height: number, style = 'S'): void {
    this.boxes.push({ page: this.page, x, y, width, height, style });
  }
  override circle(_x: number, y: number): void {
    this.bullets.push({ page: this.page, y });
  }
  override link(x: number, y: number, w: number, h: number): void {
    this.links.push({ x, y, w, h });
  }
  override line(from: number, _y: number, to: number): void {
    this.rules.push({ from, to });
  }
}

const pdf = new jsPDF({ unit: 'mm' });
const textFont = await registerPDFFonts(pdf, pdfFontFor(undefined));
const options = { ...DEFAULT_PDF_OPTIONS, coverPage: { ...DEFAULT_PDF_OPTIONS.coverPage, enabled: false } };

const text = (words: string, ...marks: Array<string | JSONContent>): JSONContent =>
  ({ type: 'text', text: words, marks: marks.map((m) => (typeof m === 'string' ? { type: m } : m)) }) as JSONContent;
const eq = (latex: string, ...marks: JSONContent[]): JSONContent => ({ type: 'mathInline', attrs: { latex }, marks }) as JSONContent;
const p = (...content: JSONContent[]): JSONContent => ({ type: 'paragraph', content });
const display = (latex: string): JSONContent => ({ type: 'mathBlock', attrs: { latex } });
const cell = (...content: JSONContent[]): JSONContent => ({ type: 'tableCell', content });
const table = (...rows: JSONContent[][]): JSONContent => ({ type: 'table', content: rows.map((content) => ({ type: 'tableRow', content })) });
const words = (n: number): string => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');

async function print(first: JSONContent[], second: JSONContent[] = [], changed: Partial<typeof options> = {}) {
  const pages = second.length > 0 ? [first, second] : [first];
  const surface = new DrawingDoc(pdf);
  const doc = new FallbackDoc(surface, faceInfoOf(pdf));
  const richTextPages = pages.map((content, i) => ({ id: `p${i}`, name: `P${i}`, content: { content: { type: 'doc', content }, version: 1 } }));
  const ctx = await layOut(doc, textFont, { options: { ...options, ...changed }, richTextContent: richTextPages[0]!.content, themeBackground: undefined, richTextPages, canvasPages: [] });
  const equations = surface.drawn.filter((d) => d.what.startsWith('<'));
  return { surface, ctx, drawn: surface.drawn, equations, leftOut: doc.leftOut(), find: (what: string) => surface.drawn.find((d) => d.what.includes(what))! };
}

/** The lines' baselines, from the top. */
const baselinesOf = (drawn: Drawn[]): number[] => [...new Set(drawn.map((d) => Math.round(d.y * 1e6) / 1e6))].sort((a, b) => a - b);

const em = PDF_STYLE.bodyFontSize * 0.352778;
const line = lineHeightOf(PDF_STYLE.bodyFontSize);

beforeEach(() => {
  for (const list of [h.asked, h.limits, h.scales, h.drawn]) list.length = 0;
  h.fails.clear();
  h.slow.clear();
  h.realPng = false;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('an equation in a line of text', () => {
  it('prints between its words, on their baseline, at their size', async () => {
    const { drawn, leftOut } = await print([p(text('Mass and energy are one: '), eq('E=mc^2 w4a0.9d0'), text(' holds in every frame.'))]);
    expect(drawn.map((d) => d.what)).toEqual(['Mass and energy are one: ', '<E=mc^2 w4a0.9d0>', ' holds in every frame.']);
    const [before, equation, after] = drawn as [Drawn, Drawn, Drawn];
    expect(equation.x).toBeCloseTo(before.x + before.width, 5);
    expect(after.x).toBeCloseTo(equation.x + equation.width, 5);
    expect(equation.width).toBeCloseTo(4 * em, 5);
    expect([equation.y, after.y]).toEqual([expect.closeTo(before.y, 5), before.y]);
    expect(leftOut).toEqual([]);
  });

  it('prints in every kind of block, at the block’s text size', async () => {
    const heading = { type: 'heading', attrs: { level: 1 }, content: [text('On '), eq('h w1a0.5d0')] };
    const list = (type: string, item: string, latex: string) => ({ type, content: [{ type: item, content: [p(eq(latex), text(' first'))] }] });
    const { equations, leftOut, ctx } = await print([
      heading,
      p(eq('p w1a0.5d0')),
      list('bulletList', 'listItem', 'b w1a0.5d0'),
      list('orderedList', 'listItem', 'o w1a0.5d0'),
      list('taskList', 'taskItem', 't w1a0.5d0'),
      { type: 'blockquote', content: [p(eq('q w1a0.5d0'))] },
      { type: 'callout', attrs: { variant: 'tip' }, content: [p(eq('c w1a0.5d0'))] },
      table([{ ...cell(p(eq('th w1a0.5d0'))), type: 'tableHeader' }], [cell(p(text('a')), p(eq('td w1a0.5d0')))]),
      { type: 'figure', content: [{ type: 'figcaption', content: [text('Shows '), eq('f w1a0.5d0')] }] },
    ]);
    expect(equations.map((e) => e.what[1])).toEqual(['h', 'p', 'b', 'o', 't', 'q', 'c', 't', 't', 'f']);
    const sizes = equations.map((e) => Math.round(e.width / 0.352778));
    expect(sizes).toEqual([24, 12, 12, 12, 12, 12, 12, 11, 11, 9]);
    expect(leftOut).toEqual([]);
    // The contents and the outline can't show a picture.
    expect(ctx.collectedHeadings[0]!.text).toBe('On h w1a0.5d0');
  });

  it('takes its text’s colour: its own, a link’s, a caption’s', async () => {
    const color = { type: 'textStyle', attrs: { color: '#b91c1c' } } as JSONContent;
    const link = { type: 'link', attrs: { href: 'https://example.com' } } as JSONContent;
    const caption = { type: 'figure', content: [{ type: 'figcaption', content: [eq('w1a1d0 e')] }] };
    await print([p(eq('w1a1d0 a'), eq('w1a1d0 b', color), eq('w1a1d0 c', link)), caption]);
    expect(Object.fromEntries(h.drawn.map((d) => [d.latex.slice(-1), d.color]))).toEqual({
      a: 'rgb(0, 0, 0)', b: 'rgb(185, 28, 28)', c: 'rgb(37, 99, 235)', e: 'rgb(120, 120, 120)',
    });
  });

  it('wraps with the words, and keeps the punctuation it touches', async () => {
    const { drawn } = await print([p(text(`${words(11)} (`), eq('w9a0.5d0'), text('), and on'))]);
    const equation = drawn.find((d) => d.what.startsWith('<'))!;
    expect(drawn[0]!.what).toBe(`${words(11)} `);
    expect(drawn[0]!.width + drawn[1]!.width, 'there was room for the bracket alone').toBeLessThan(170);
    expect(equation.y, 'it goes to the second line').toBeCloseTo(drawn[0]!.y + line, 5);
    expect(drawn.filter((d) => Math.abs(d.y - equation.y) < 1e-6).map((d) => d.what)).toEqual(['(', '<w9a0.5d0>', '), and on']);
  });

  it('goes to the next line with the punctuation after it, when only the equation fits', async () => {
    const before = `${words(10)} `;
    const [first] = (await print([p(text(before))])).drawn as [Drawn];
    const room = (await print([])).ctx.contentWidth - first.width;
    expect(room, 'there is room for an equation').toBeGreaterThan(2 * em);
    const { drawn } = await print([p(text(before), eq(`w${room / em - 0.05}a0.5d0`), text('), and on'))]);
    expect(drawn.map((d) => d.y)).toEqual([first.y, first.y + line, first.y + line].map((y) => expect.closeTo(y, 5)));
  });

  it('fills its lines when what touches goes on for longer than a line', async () => {
    const { ctx, drawn } = await print([p(...Array.from({ length: 60 }, (_, i) => [eq(`w2a0.5d0 n${i}`), text('x')]).flat())]);
    const lines = drawn.reduce((sum, d) => sum + d.width, 0) / ctx.contentWidth;
    expect(lines).toBeGreaterThan(3);
    expect(baselinesOf(drawn).length).toBeLessThanOrEqual(Math.ceil(lines) + 1);
  });

  it('stays on its line when a line break follows, whatever comes after that', async () => {
    const { drawn } = await print([p(text(`${words(10)} `), eq('w2a0.5d0'), { type: 'hardBreak' }, eq('w30a0.5d0'))]);
    expect(drawn.map((d) => d.y)).toEqual([0, 0, line].map((down) => expect.closeTo(drawn[0]!.y + down, 5)));
  });

  it('makes room for a tall one, so that nothing overlaps', async () => {
    const { drawn, equations } = await print([p(text(`${words(17)} `), eq('w3a3d2'), text(` ${words(30)}`))]);
    const [tall] = equations as [Drawn];
    const baselines = baselinesOf(drawn);
    const at = baselines.findIndex((y) => Math.abs(y - tall.y) < 1e-5);
    expect(at).toBeGreaterThan(0);
    for (const d of drawn) {
      if (d.y < tall.y - 1e-6) expect(d.bottom, d.what).toBeLessThan(tall.top);
      if (d.y > tall.y + 1e-6) expect(d.top, d.what).toBeGreaterThan(tall.bottom);
    }
    // Lines of text alone stay a line apart.
    expect(baselines[at + 2]! - baselines[at + 1]!).toBeCloseTo(line, 5);
    // A small one moves nothing.
    const small = await print([p(text(`${words(17)} `), eq('w3a0.9d0.3'), text(` ${words(30)}`))]);
    const ys = baselinesOf(small.drawn);
    expect(ys.length).toBeGreaterThan(2);
    ys.slice(1).forEach((y, i) => expect(y - ys[i]!).toBeCloseTo(line, 5));
  });

  it('takes its item’s bullet, number and checkbox to its own baseline', async () => {
    const list = (type: string, item: string) => ({ type, content: [{ type: item, content: [p(eq('w2a3d2'), text(' tall'))] }] });
    const { surface, drawn, equations } = await print([list('bulletList', 'listItem'), list('orderedList', 'listItem'), list('taskList', 'taskItem')]);
    const [bullet, number, task] = equations as [Drawn, Drawn, Drawn];
    expect(surface.bullets[0]!.y).toBeCloseTo(bullet.y - 1.5, 5);
    expect(drawn.find((d) => d.what === '1.')!.y).toBeCloseTo(number.y, 5);
    expect(surface.boxes.find((b) => b.width === 3)!.y).toBeCloseTo(task.y - 3, 5);
  });

  it('goes to the next page with its line, and its bullet, when it doesn’t fit', async () => {
    const filler = Array.from({ length: 27 }, (_, i) => p(text(`Line ${i}`)));
    const item = { type: 'bulletList', content: [{ type: 'listItem', content: [p(eq('w2a5d5'), text(' tall'))] }] };
    const { surface, equations, ctx } = await print([...filler, item]);
    expect(equations[0]!.page).toBe(2);
    expect(surface.bullets).toEqual([{ page: 2, y: expect.closeTo(equations[0]!.y - 1.5, 5) }]);
    expect(equations[0]!.bottom).toBeLessThan(ctx.pageHeight - ctx.marginBottom);
  });

  it('takes its line to the next page when only the text of it fits', async () => {
    const filler = Array.from({ length: 27 }, (_, i) => p(text(`Line ${i}`)));
    const { ctx, equations, find } = await print([...filler, p(text('Beside '), eq('w2a5d5'))]);
    expect([find('Line 26').page, find('Beside').page, equations[0]!.page]).toEqual([1, 2, 2]);
    expect(equations[0]!.top).toBeCloseTo(ctx.marginTop - PDF_STYLE.lineAscent * line, 5);
  });

  it('is shrunk only when it’s wider than its line, or taller than half a page', async () => {
    const { ctx, equations } = await print([p(text('a '), eq('w100a1d0'), text(' b')), p(eq('w2a60d60'))]);
    expect(equations[0]!.width).toBeCloseTo(ctx.contentWidth, 5);
    expect(equations[0]!.x).toBeCloseTo(ctx.marginLeft, 5);
    expect(equations[1]!.bottom - equations[1]!.top).toBeCloseTo((ctx.pageHeight - ctx.marginTop - ctx.marginBottom - PDF_STYLE.pageNumberFooterHeight) / 2, 5);
  });

  it('has its highlight and its link behind all of it, and no line under or through it', async () => {
    const mark = { type: 'highlight', attrs: { color: '#ffff00' } } as JSONContent;
    const link = { type: 'link', attrs: { href: 'https://example.com' } } as JSONContent;
    const underline = { type: 'underline' } as JSONContent;
    const strike = { type: 'strike' } as JSONContent;
    const { surface, equations } = await print([p(eq('w2a3d2', mark, link, underline, strike), text(' '), eq('w2a3d2', link)), p(text('a word', underline))]);
    const [equation] = equations as [Drawn, Drawn];
    const highlight = surface.boxes.find((b) => b.style === 'F')!;
    for (const box of [highlight, { ...surface.links[0]!, width: surface.links[0]!.w, height: surface.links[0]!.h }]) {
      expect([box.x, box.y, box.width, box.height]).toEqual([equation.x, equation.top, equation.width, equation.bottom - equation.top].map((n) => expect.closeTo(n, 5)));
    }
    expect(surface.rules.filter((rule) => Math.abs(rule.to - rule.from - equation.width) < 0.01)).toEqual([]);
    expect(surface.rules.length, 'the word has its line').toBeGreaterThan(0);
  });

  it('keeps a heading with the text after it, however tall it makes the heading', async () => {
    let alone = 0;
    let moved = 0;
    for (let n = 10; n < 30; n++) {
      const filler = Array.from({ length: n }, (_, i) => p(text(`Line ${i}`)));
      const { find, equations } = await print([...filler, { type: 'heading', attrs: { level: 2 }, content: [eq('w2a4d4')] }, p(text('Under it'))]);
      if (equations[0]!.page !== find('Under it').page) alone++;
      if (equations[0]!.page > find(`Line ${n - 1}`).page) moved++;
    }
    expect([alone, moved > 0]).toEqual([0, true]);
  });

  it('stays clear of its callout’s label, as text does, and on its page', async () => {
    const callout = { type: 'callout', attrs: { variant: 'tip' }, content: [p(eq('w2a4d4'))] };
    const plain = await print([{ ...callout, content: [p(text('Text'))] }]);
    const clear = plain.find('Text').top - plain.find('TIP').bottom;
    for (let n = 14; n < 30; n++) {
      const { equations, find } = await print([...Array.from({ length: n }, (_, i) => p(text(`Line ${i}`))), callout]);
      const label = find('TIP');
      expect(equations[0]!.page, `after ${n} lines`).toBe(label.page);
      expect(equations[0]!.top - label.bottom).toBeGreaterThan(clear - 0.5);
    }
  });

  it('is centred in a caption, clear of what follows', async () => {
    const { ctx, equations, find } = await print([{ type: 'figure', content: [{ type: 'figcaption', content: [eq('w5a3d3')] }] }, p(text('After'))]);
    const [equation] = equations as [Drawn];
    expect(equation.x + equation.width / 2).toBeCloseTo(ctx.marginLeft + ctx.contentWidth / 2, 5);
    expect(equation.top).toBeGreaterThanOrEqual(ctx.marginTop - 0.001);
    expect(find('After').top).toBeGreaterThan(equation.bottom);
  });
});

describe('an equation on its own line', () => {
  it('prints once, centred, at the text’s size, clear of the text around it', async () => {
    const { ctx, drawn, equations } = await print([p(text('Before')), display('w10a2d1'), p(text('After'))]);
    expect(equations).toHaveLength(1);
    const [equation] = equations as [Drawn];
    expect(equation.width).toBeCloseTo(10 * em, 5);
    expect(equation.x + equation.width / 2).toBeCloseTo(ctx.marginLeft + ctx.contentWidth / 2, 5);
    const [before, , after] = drawn as [Drawn, Drawn, Drawn];
    expect(equation.top - before.bottom).toBeGreaterThan(3);
    expect(after.top - equation.bottom).toBeGreaterThan(3);
  });

  it('shrinks only to fit the text’s width, and moves aside for its number before that', async () => {
    const { ctx, equations } = await print([display('w100a1d1'), display('w20a1d0t3'), display('w42a1d0t3')]);
    const across = ctx.contentWidth / em;
    expect(equations[0]!.width).toBeCloseTo(ctx.contentWidth, 5);
    // With a number it takes the text's whole width, so the number is at the edge.
    expect(h.drawn[1]).toMatchObject({ latex: 'w20a1d0t3', across: expect.closeTo(across, 5) });
    // 42 ems, with room for the number on both sides, is too wide; with it on one side it isn't.
    expect(across).toBeLessThan(42);
    expect(across).toBeGreaterThan(39);
    expect(h.drawn[2]!.across).toBeCloseTo(across, 5);
    expect(equations.slice(1).map((e) => e.width)).toEqual([expect.closeTo(ctx.contentWidth, 5), expect.closeTo(ctx.contentWidth, 5)]);
  });

  it('numbers KaTeX’s own rows through a page of writing, and afresh on the next', async () => {
    await print(
      [display('w5a1d1t2n2 a'), { type: 'blockquote', content: [display('w5a1d1t2n1 b')] }, display('w5a1d1 c'), display('w5a1d1t2n1 d')],
      [display('w5a1d1t2n1 e')],
    );
    expect(Object.fromEntries(h.drawn.map((d) => [d.latex.slice(-1), d.numbered]))).toMatchObject({ a: 0, b: 2, d: 3, e: 0 });
  });

  it('has a number of its own each time, though the same is on the page twice', async () => {
    await print([display('w5a1d2n1'), display('w5a1d2n1')]);
    expect(h.drawn.map((d) => d.numbered)).toEqual([0, 1]);
  });

  it('starts a page at the top, and moves to one it fits on', async () => {
    const filler = Array.from({ length: 27 }, (_, i) => p(text(`Line ${i}`)));
    const { ctx, equations } = await print([...filler, display('w5a5d5')]);
    expect(equations[0]!.page).toBe(2);
    // Where the first line's text would start.
    expect(equations[0]!.top).toBeCloseTo(ctx.marginTop - PDF_STYLE.lineAscent * line, 5);
    // One taller than a page is shrunk to it.
    const huge = await print([display('w5a50d50')]);
    expect(huge.equations[0]!.page).toBe(1);
    expect(huge.equations[0]!.bottom).toBeLessThan(huge.ctx.pageHeight - huge.ctx.marginBottom);
  });
});

describe('equations in a table', () => {
  /** The frames of each row's cells, from the top. */
  const rows = (surface: DrawingDoc) => {
    const frames = surface.boxes.filter((b) => b.style === 'S');
    return [...new Set(frames.map((b) => `${b.page} ${b.y}`))].map((at) => frames.filter((b) => `${b.page} ${b.y}` === at));
  };

  it('make their row as tall as what’s drawn in it', async () => {
    const { surface, equations, find } = await print([
      table([cell(p(eq('w2a3d2'), text(' tall'))), cell(display('w4a2d2'), p(text('below')))], [cell(p(text('next'))), cell(p(text('row')))]),
    ]);
    const [first, second] = rows(surface);
    for (const drawn of [...equations, find('below')]) {
      expect(drawn.top, drawn.what).toBeGreaterThan(first![0]!.y + 0.9);
      expect(drawn.bottom, drawn.what).toBeLessThan(second![0]!.y);
    }
    // On its own line in a cell, it's centred there, above the next paragraph.
    const own = equations.find((e) => e.what.includes('w4'))!;
    expect(own.x + own.width / 2).toBeCloseTo(first![1]!.x + first![1]!.width / 2, 5);
    expect(find('below').top).toBeGreaterThan(own.bottom);
  });

  it('keep clear of the cell’s border, even those hardly taller than its text', async () => {
    for (const ascent of [0.8, 0.9, 1, 1.05, 1.5]) {
      const { surface, equations } = await print([table([cell(p(eq(`w1a${ascent}d0.3`), text(' half')))])]);
      expect(equations[0]!.top - rows(surface)[0]![0]!.y, `${ascent} em above its baseline`).toBeGreaterThan(0.95);
    }
  });

  it('are as tall as all of a cell’s paragraphs, with or without equations', async () => {
    const { surface, find } = await print([table([cell(p(text('one')), p(text('two')), p(text('three')))], [cell(p(text('next')))])]);
    const [, second] = rows(surface);
    expect(find('three').bottom).toBeLessThan(second![0]!.y);
    expect(find('next').y).toBeGreaterThan(find('three').y + lineHeightOf(PDF_STYLE.tableFontSize));
  });

  it.each(['bold', 'code'])('are as tall as %s text takes, which is wider than plain', async (mark) => {
    // Plain, each of these takes a line less.
    for (const n of [34, 44, 54]) {
      const { surface, drawn } = await print([table([cell(p(text(words(n), mark)))], [cell(p(text('next')))])]);
      const last = drawn.filter((d) => d.what.includes('word')).pop()!;
      expect(last.bottom, `${n} words`).toBeLessThan(rows(surface)[1]![0]!.y);
    }
  });

  it('are each drawn once in a row that runs over pages', async () => {
    const many = Array.from({ length: 30 }, (_, i) => p(text(`${i}: `), eq(`w2a2d2 n${i}`)));
    const { surface, equations, ctx } = await print([table([cell(...many), cell(p(text('short')))])]);
    expect(equations.map((e) => e.what)).toEqual(many.map((_, i) => `<w2a2d2 n${i}>`));
    expect(new Set(equations.map((e) => e.page)).size).toBeGreaterThan(1);
    for (const e of equations) expect(e.bottom).toBeLessThan(ctx.pageHeight - ctx.marginBottom - PDF_STYLE.pageNumberFooterHeight + 0.01);
    equations.slice(1).forEach((e, i) => {
      if (e.page === equations[i]!.page) expect(e.top).toBeGreaterThan(equations[i]!.bottom);
    });
    // Each page's part of the row has its own frame around what's in it.
    for (const e of equations) {
      const frame = rows(surface).flat().find((b) => b.page === e.page && b.x < e.x && e.x < b.x + b.width)!;
      expect(e.top, e.what).toBeGreaterThan(frame.y);
      expect(e.bottom, e.what).toBeLessThan(frame.y + frame.height);
    }
  });

  it('start such a row on the next page when its first line has no room', async () => {
    const filler = Array.from({ length: 26 }, (_, i) => p(text(`Line ${i}`)));
    const tall = cell(p(eq('w2a6d6')), ...Array.from({ length: 50 }, (_, i) => p(text(`${i}`))));
    const { surface, equations, find } = await print([...filler, table([cell(p(text('First row')))], [tall])]);
    expect([find('First row').page, equations[0]!.page]).toEqual([1, 2]);
    expect(surface.boxes.filter((b) => b.style === 'S').map((b) => b.page), 'no empty frame is left behind').toEqual([1, 2, 3]);
  });
});

describe('an equation that can’t be drawn', () => {
  it('prints as its LaTeX in red when KaTeX can’t read it, as in the editor', async () => {
    const { drawn, equations, leftOut } = await print([p(text('See '), eq('\\bad{x'), text(' there')), display('\\bad\n{y')]);
    expect(equations).toEqual([]);
    expect(drawn.map((d) => [d.what, d.color])).toEqual([
      ['See ', 'rgb(0, 0, 0)'], ['\\bad{x', 'rgb(204, 0, 0)'], [' there', 'rgb(0, 0, 0)'], ['\\bad {y', 'rgb(204, 0, 0)'],
    ]);
    expect(leftOut, 'the writer sees it on screen already').toEqual([]);
  });

  it('prints as its LaTeX, and is reported, when KaTeX or a font didn’t load', async () => {
    h.fails.add('a+b');
    h.fails.add('c+d');
    const { drawn, leftOut } = await print([p(text('See '), eq('a+b'), text(' there')), display('c+d'), table([cell(p(eq('a+b')))])]);
    expect(drawn.map((d) => d.what)).toEqual(['See a+b there', 'c+d', 'a+b']);
    expect(leftOut).toEqual(['equations']);
    expect(leftOutNotice(leftOut)).toEqual({
      message: "This PDF shows equations as LaTeX: their fonts couldn't be downloaded. Export again when you're online.",
      temporary: true,
    });
  });

  it('prints as its LaTeX, and is reported, when its picture can’t be made', async () => {
    const { drawn, leftOut } = await print([p(eq('noPicture w3a1d0')), display('noPicture w9a1d0')]);
    expect(drawn.map((d) => d.what)).toEqual(['noPicture w3a1d0', 'noPicture w9a1d0']);
    expect(leftOut).toEqual(['equations']);
  });

  it('is waited for once: after one that takes too long, what hasn’t loaded isn’t', async () => {
    h.slow.add('w1a1d0 n0');
    const { drawn } = await print(Array.from({ length: 30 }, (_, i) => p(eq(`w1a1d0 n${i}`))));
    // 20 at a time: the second lot starts after the first has been waited for.
    expect([...new Set(h.limits.slice(0, 20)), ...new Set(h.limits.slice(20))]).toEqual([undefined, 0]);
    expect(drawn.map((d) => d.what).slice(0, 2)).toEqual(['w1a1d0 n0', '<w1a1d0 n1>']);
  });

  it('is nothing at all when it’s empty', async () => {
    const { drawn } = await print([p(text('a '), eq('  '), text('b')), display('')]);
    expect(drawn.map((d) => d.what)).toEqual(['a b']);
    expect(h.asked).toEqual([]);
  });
});

it('sets each equation once, and makes one picture for each colour, for its largest text', async () => {
  const red = { type: 'textStyle', attrs: { color: 'red' } } as JSONContent;
  const latex = 'w4a0.9d0.1';
  const { surface } = await print([p(eq(latex), text(' '), eq(latex), text(' '), eq(latex, red)), { type: 'heading', attrs: { level: 1 }, content: [eq(latex)] }]);
  expect(h.asked).toEqual([latex]);
  expect(h.drawn.map((d) => d.color).sort()).toEqual(['rgb(0, 0, 0)', 'rgb(255, 0, 0)']);
  // jsPDF writes one copy for each name.
  const [first, second, other, heading] = surface.names;
  expect([second, heading]).toEqual([first, first]);
  expect(other).not.toBe(first);
  // 4 ems at 24 points are 4/3 of an inch, and at 12 points 2/3.
  expect(h.scales.map((scale) => scale * 4 * PICTURE_EM).sort((a, b) => a - b)).toEqual([expect.closeTo((400 * 2) / 3, 3), expect.closeTo((400 * 4) / 3, 3)]);
});

it('draws them finer than photos, up to 400 pixels to the inch', async () => {
  const inch = 6; // ems, at 12 points
  for (const quality of ['standard', 'high', 'print'] as const) await print([p(eq(`w${inch}a1d0`))], [], { quality });
  expect(h.scales.map((scale) => Math.round(scale * inch * PICTURE_EM))).toEqual([300, 400, 400]);
});

describe('Paper Mode', () => {
  /** Lines, lists, tables and equations of their own, tall enough to move every page break. */
  const writing = (tall: boolean): JSONContent[] =>
    Array.from({ length: 40 }, (_, i) => {
      const equation = eq(tall ? `w3a${1 + (i % 3)}d1.5` : 'w3a0.5d0.1');
      if (i % 7 === 3) return display(tall ? 'w9a3d2' : 'w9a0.5d0.1');
      if (i % 7 === 5) return table([cell(p(text(words(9)), equation)), cell(p(text('short')))]);
      if (i % 7 === 6) return { type: 'bulletList', content: [{ type: 'listItem', content: [p(equation, text(` ${words(25)}`))] }] };
      return { type: 'paragraph', attrs: { id: `b${i}` }, content: [text(`${words(12)} `), equation, text(` ${words(20)}`)] };
    });
  const page = (content: JSONContent[]) => [{ id: 'p', name: 'P', content: { content: { type: 'doc', content }, version: 1 as const } }];

  it('breaks its pages where the PDF’s break, after an edit too', async () => {
    h.realPng = true;
    const pages = page(writing(true));
    const { layout } = await exportToPdfWithLayout(options, pages[0]!.content, undefined, pages);
    h.drawn.length = 0;
    const paper = await paginate(options, pages[0]!.content, undefined, pages);
    expect(paper.breaks).toEqual(layout.breaks);
    expect(h.drawn, 'it only measures').toEqual([]);
    expect(paper.breaks.length).toBeGreaterThan(3);
    // The equations decide them: small ones leave other breaks.
    const small = page(writing(false));
    expect((await paginate(options, small[0]!.content, undefined, small)).breaks).not.toEqual(paper.breaks);

    // Half-way through, one line's equation grows: only what follows is laid out again.
    const edited = writing(true);
    edited[22] = p(text(`${words(12)} `), eq('w3a6d6'), text(` ${words(20)}`));
    const after = page(edited);
    const full = await paginate(options, after[0]!.content, undefined, after);
    expect(full.breaks).not.toEqual(paper.breaks);
    expect(await relayoutFrom(paper, { pageId: 'p', block: 22 }, options, after[0]!.content, undefined, after)).toEqual(full);
  });
});
