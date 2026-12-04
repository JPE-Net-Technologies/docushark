/**
 * Paper Mode's layout helpers (DSK-48): the options, which breaks fall in the
 * page being edited, their footers, and fitting the sheets on screen.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { sharedProseExtensions } from '../ui/TiptapEditor';
import { DEFAULT_PDF_OPTIONS, type PDFExportOptions } from '../types/PDFExport';
import type { PdfLayout } from '../utils/pdfExport/paginate';
import {
  PAPER_BAND_PX,
  firstChangedBlock,
  fitPages,
  footerText,
  paperCssVariables,
  paperGeometry,
  paperOptions,
  paperPagesFor,
  printedPageNumber,
  prosePageSpan,
  type PaperGeometry,
  nextPaperZoom,
  paperWidthPx,
  PAPER_MIN_ZOOM,
  roomAcross,
  watchPaperZoom,
  zoomScalesBoxes,
} from './paperLayout';

const base: PDFExportOptions = { ...DEFAULT_PDF_OPTIONS, showPageNumbers: true, pageNumberFormat: 'x-of-y' };
const withCover: PDFExportOptions = { ...base, coverPage: { ...base.coverPage, enabled: true } };

let editor: Editor | null = null;
afterEach(() => {
  editor?.destroy();
  editor = null;
});
const docOf = (html: string) => {
  editor = new Editor({ extensions: [StarterKit.configure({ codeBlock: false }), ...sharedProseExtensions], content: html });
  return editor.state.doc;
};

describe('paperOptions', () => {
  it("lays out with the document's page setup and without embedded diagrams", () => {
    const options = paperOptions(
      { ...base, diagramEmbed: { enabled: true, position: 'before-content', scale: 1, useThemeBackground: false } },
      { size: 'letter', orientation: 'landscape', margins: { top: 10, right: 11, bottom: 12, left: 13 } }
    );
    expect(options.pageSize).toBe('letter');
    expect(options.orientation).toBe('landscape');
    expect(options.margins).toEqual({ top: 10, right: 11, bottom: 12, left: 13 });
    expect(options.diagramEmbed?.enabled).toBe(false);
    expect(options.showPageNumbers).toBe(true);
  });
});

describe('firstChangedBlock', () => {
  it('finds the first top-level block that is a different node', () => {
    // StarterKit alone: the shared extensions stamp block ids on the first edit.
    editor = new Editor({ extensions: [StarterKit], content: '<p>One</p><p>Two</p><p>Three</p>' });
    const before = editor.state.doc;
    editor!.commands.insertContentAt(before.child(0).nodeSize + 1, 'X');
    const after = editor!.state.doc;
    expect(firstChangedBlock(before, after)).toBe(1);
    expect(firstChangedBlock(after, after)).toBe(3);
  });
});

describe('page numbers', () => {
  const layout: PdfLayout = { pages: 4, contentsPages: 2, breaks: [], starts: [] };

  it('numbers content pages after the contents, the cover first', () => {
    expect(printedPageNumber(1, layout, base)).toBe(3);
    expect(printedPageNumber(1, layout, withCover)).toBe(1);
    expect(printedPageNumber(2, layout, withCover)).toBe(4);
  });

  it('prints the footer the export prints', () => {
    expect(footerText(3, 6, base)).toBe('Page 3 of 6');
    expect(footerText(3, 6, { ...base, pageNumberFormat: 'numeric' })).toBe('3');
    expect(footerText(3, 6, { ...base, showPageNumbers: false })).toBe('');
  });
});

describe('paperPagesFor', () => {
  const layout: PdfLayout = {
    pages: 4,
    contentsPages: 1,
    breaks: [
      { page: 2, pageId: 'a', at: { kind: 'block', path: [1] } },
      { page: 3, pageId: 'b', at: { kind: 'section', section: 'prose', index: 1 } },
      { page: 4, pageId: 'b', at: { kind: 'block', path: [2] } },
    ],
    starts: [],
  };

  it('spans each prose page from its start to the next', () => {
    expect(prosePageSpan(layout, 0, base)).toEqual({ first: 1, last: 2 });
    expect(prosePageSpan(layout, 1, base)).toEqual({ first: 3, last: 4 });
  });

  it("shows only the edited page's breaks, each with the footer of the page it ends", () => {
    const doc = docOf('<p>One</p><p>Two</p><p>Three</p>');
    const a = paperPagesFor(layout, 'a', 0, doc, base);
    expect(a.ends).toEqual([{ at: { kind: 'block', pos: doc.child(0).nodeSize }, footer: 'Page 2 of 5' }]);
    expect(a.lastFooter).toBe('Page 3 of 5');
    const b = paperPagesFor(layout, 'b', 1, doc, base);
    expect(b.ends.map((end) => end.footer)).toEqual(['Page 4 of 5']);
    expect(b.lastFooter).toBe('Page 5 of 5');
  });

  it('keeps a row taller than a page whole, on the page it starts', () => {
    const doc = docOf('<table><tr><th><p>Head</p></th></tr><tr><td><p>Tall</p></td></tr></table><p>After</p>');
    const tall: PdfLayout = {
      pages: 3,
      contentsPages: 0,
      breaks: [
        { page: 2, pageId: 'a', at: { kind: 'row', path: [0], row: 1, header: 1 } },
        { page: 3, pageId: 'a', at: { kind: 'row', path: [0], row: 1, header: 1 } },
      ],
      starts: [],
    };
    const pages = paperPagesFor(tall, 'a', 0, doc, base);
    expect(pages.ends.map((end) => [end.at.kind, end.footer])).toEqual([['row', 'Page 1 of 3']]);
    expect(pages.lastFooter).toBe('Page 3 of 3');
  });

  it('prints nothing when the export prints no page numbers', () => {
    const doc = docOf('<p>One</p><p>Two</p>');
    const pages = paperPagesFor(layout, 'a', 0, doc, { ...base, showPageNumbers: false });
    expect(pages.ends.map((end) => end.footer)).toEqual(['']);
    expect(pages.lastFooter).toBe('');
  });
});

describe('page geometry', () => {
  it('gives the page in true mm, and its parts in CSS px', () => {
    const options: PDFExportOptions = { ...base, pageSize: 'a4', orientation: 'portrait', margins: { top: 20, right: 20, bottom: 20, left: 20 } };
    const variables = paperCssVariables(options);
    expect(variables['--paper-width']).toBe('210mm');
    expect(variables['--paper-height']).toBe('297mm');
    expect(variables['--paper-footer-space']).toBe('10mm');
    const geometry = paperGeometry(options);
    const mm = 96 / 25.4;
    expect(geometry.content).toBeCloseTo((297 - 20 - 20 - 10) * mm, 6);
    expect(geometry.foot).toBeCloseTo(30 * mm, 6);
    expect(geometry.head).toBeCloseTo(20 * mm, 6);
    expect(geometry.band).toBe(PAPER_BAND_PX);
    expect(paperGeometry({ ...options, showPageNumbers: false }).content).toBeCloseTo(257 * mm, 6);
  });
});

describe('fitPages', () => {
  const geometry: PaperGeometry = { content: 500, foot: 50, band: 24, head: 40, marginBottom: 40 };

  /** Give an element a box at `top` (jsdom lays nothing out). */
  const place = (element: HTMLElement, top: () => number) => {
    element.getBoundingClientRect = () => ({ top: top(), bottom: top(), left: 0, right: 0, width: 0, height: 0, x: 0, y: top(), toJSON: () => ({}) });
    element.getClientRects = () => [element.getBoundingClientRect()] as unknown as DOMRectList;
  };

  /** A column with a widget end, a row end and the last end, at tops that move with the room set before them. */
  const build = () => {
    const column = document.createElement('div');
    const root = document.createElement('div');
    root.style.paddingTop = '40px';
    const overlay = document.createElement('div');
    column.append(root, overlay);
    const room = (index: string) => parseFloat(column.style.getPropertyValue(`--paper-space-${index}`)) || 0;
    const widget = document.createElement('span');
    widget.className = 'paper-gap';
    widget.dataset['paperIndex'] = '0';
    widget.dataset['paperFoot'] = 'Page 1 of 3';
    const table = document.createElement('table');
    const row = document.createElement('tr');
    row.className = 'paper-row-break';
    row.dataset['paperIndex'] = '1';
    row.dataset['paperFoot'] = 'Page 2 of 3';
    table.append(row);
    const last = document.createElement('span');
    last.className = 'paper-gap paper-gap-last';
    last.dataset['paperIndex'] = 'last';
    last.dataset['paperFoot'] = 'Page 3 of 3';
    root.append(widget, table, last);
    place(column, () => 0);
    place(root, () => 0);
    place(widget, () => 500);
    place(row, () => 900 + room('0'));
    place(last, () => 1300 + room('0') + room('1'));
    return { column, root, overlay };
  };

  it("gives each page's end the room its page has left, and draws the gaps and footers", () => {
    const { column, root, overlay } = build();
    fitPages(root, overlay, geometry);
    // Page 1 holds 460 of 500; page 2 starts below the first end's margins and gap.
    expect(column.style.getPropertyValue('--paper-space-0')).toBe('40px');
    expect(column.style.getPropertyValue('--paper-space-1')).toBe('214px');
    expect(column.style.getPropertyValue('--paper-space-last')).toBe('214px');
    const drawn = [...overlay.children].map((child) => [child.className, (child as HTMLElement).style.top, child.textContent]);
    expect(drawn).toEqual([
      ['paper-footer', '570px', 'Page 1 of 3'],
      ['paper-band', '590px', ''],
      ['paper-footer', '1184px', 'Page 2 of 3'],
      ['paper-band', '1204px', ''],
      ['paper-footer', '1798px', 'Page 3 of 3'],
    ]);
  });

  it('lets a page whose text runs past the page on screen grow, and keeps the next sheets after it', () => {
    const column = document.createElement('div');
    const root = document.createElement('div');
    root.style.paddingTop = '40px';
    const overlay = document.createElement('div');
    column.append(root, overlay);
    const end = document.createElement('span');
    end.className = 'paper-gap';
    end.dataset['paperIndex'] = '0';
    end.dataset['paperFoot'] = '1';
    const last = document.createElement('span');
    last.className = 'paper-gap paper-gap-last';
    last.dataset['paperIndex'] = 'last';
    last.dataset['paperFoot'] = '2';
    root.append(end, last);
    place(column, () => 0);
    place(root, () => 0);
    place(end, () => 600);
    place(last, () => 900);
    fitPages(root, overlay, geometry);
    // Page 1's text takes 560 of 500: no room (unset is none), and its sheet ends below its text.
    expect(column.style.getPropertyValue('--paper-space-0')).toBe('');
    expect((overlay.children[1] as HTMLElement).style.top).toBe('650px');
    expect(column.style.getPropertyValue('--paper-space-last')).toBe('314px');
    expect((overlay.children[2] as HTMLElement).style.top).toBe(`${1264 - 20}px`);
  });

  it('writes nothing once the pages fit', () => {
    const { column, root, overlay } = build();
    fitPages(root, overlay, geometry);
    const set = vi.spyOn(column.style, 'setProperty');
    fitPages(root, overlay, geometry);
    expect(set).not.toHaveBeenCalled();
    expect(overlay.children[2]?.getAttribute('style')).toContain('1184px');
  });
});

describe('fitPages on a zoomed column (DSK-303)', () => {
  const geometry: PaperGeometry = { content: 500, foot: 50, band: 24, head: 40, marginBottom: 40 };

  /** The first test's column, `width` CSS px wide, with every box measured on screen at `zoom`. */
  const build = (zoom: number, width = 816) => {
    const column = document.createElement('div');
    const root = document.createElement('div');
    root.style.paddingTop = '40px';
    const overlay = document.createElement('div');
    column.append(root, overlay);
    const room = (index: string) => parseFloat(column.style.getPropertyValue(`--paper-space-${index}`)) || 0;
    const end = (className: string, index: string, foot: string) => {
      const element = document.createElement('span');
      element.className = className;
      element.dataset['paperIndex'] = index;
      element.dataset['paperFoot'] = foot;
      return element;
    };
    const widget = end('paper-gap', '0', 'Page 1 of 2');
    const last = end('paper-gap paper-gap-last', 'last', 'Page 2 of 2');
    root.append(widget, last);
    const box = (element: HTMLElement, top: () => number, width = 0) => {
      element.getBoundingClientRect = () => ({ top: top() * zoom + 100, bottom: 0, left: 0, right: 0, width: width * zoom, height: 0, x: 0, y: 0, toJSON: () => ({}) });
      element.getClientRects = () => [element.getBoundingClientRect()] as unknown as DOMRectList;
    };
    // offsetWidth rounds to whole pixels; the column's CSS width doesn't.
    column.style.width = `${width}px`;
    Object.defineProperty(column, 'offsetWidth', { value: Math.round(width) });
    box(column, () => 0, width);
    box(root, () => 0);
    box(widget, () => 500);
    box(last, () => 900 + room('0'));
    return { column, root, overlay };
  };

  it('sets the same room and draws the same gaps as unzoomed: the column scales them', () => {
    const plain = build(1);
    fitPages(plain.root, plain.overlay, geometry);
    const zoomed = build(0.8);
    fitPages(zoomed.root, zoomed.overlay, geometry);
    expect(zoomed.column.style.getPropertyValue('--paper-space-0')).toBe('40px');
    expect(zoomed.column.style.getPropertyValue('--paper-space-0')).toBe(plain.column.style.getPropertyValue('--paper-space-0'));
    expect(zoomed.column.style.getPropertyValue('--paper-space-last')).toBe(plain.column.style.getPropertyValue('--paper-space-last'));
    const tops = (overlay: HTMLElement) => [...overlay.children].map((child) => (child as HTMLElement).style.top);
    expect(tops(zoomed.overlay)).toEqual(tops(plain.overlay));
  });

  it("measures an A4 sheet by its CSS width, not offsetWidth's whole pixels, zoomed or not", () => {
    const a4 = 793.7007874015749; // 210 mm
    for (const zoom of [1, 0.8]) {
      const plain = build(1);
      fitPages(plain.root, plain.overlay, geometry);
      const sheet = build(zoom, a4);
      fitPages(sheet.root, sheet.overlay, geometry);
      expect(sheet.column.style.getPropertyValue('--paper-space-0')).toBe(plain.column.style.getPropertyValue('--paper-space-0'));
      expect(sheet.column.style.getPropertyValue('--paper-space-last')).toBe(plain.column.style.getPropertyValue('--paper-space-last'));
    }
  });
});

describe('zooming the sheets to fit (DSK-303)', () => {
  const letter = 816;

  it('gives the page in CSS px', () => {
    expect(paperWidthPx({ ...DEFAULT_PDF_OPTIONS, pageSize: 'letter', orientation: 'portrait' })).toBeCloseTo(letter, 0);
  });

  it('never zooms where the page fits, so a desktop never changes', () => {
    expect(nextPaperZoom(1200, letter, 1)).toBeNull();
    expect(nextPaperZoom(letter, letter, 1)).toBeNull();
  });

  it('shrinks the sheets to the room there is, and grows them back', () => {
    expect(nextPaperZoom(652, letter, 1)).toBeCloseTo(0.799, 3);
    expect(nextPaperZoom(1200, letter, 0.799)).toBe(1);
    expect(nextPaperZoom(700, letter, 0.799)).toBeCloseTo(0.858, 3);
  });

  it('never shrinks them below the floor', () => {
    expect(nextPaperZoom(100, letter, 1)).toBe(PAPER_MIN_ZOOM);
  });

  it('ignores only a tiny growth: a shrink always applies, and a page that fits snaps to full size', () => {
    expect(nextPaperZoom(653, letter, 0.8)).toBeNull();
    expect(nextPaperZoom(651, letter, 0.8)).toBeCloseTo(651 / letter, 4);
    expect(nextPaperZoom(1200, letter, 0.997)).toBe(1);
    expect(nextPaperZoom(816, letter, 0.999)).toBe(1);
  });

  it('measures the room across the desk whether or not a scrollbar shows', () => {
    const scroller = document.createElement('div');
    scroller.style.padding = '0 24px';
    scroller.style.borderLeft = '1px solid';
    scroller.style.borderRight = '1px solid';
    Object.defineProperty(scroller, 'offsetWidth', { value: 700 });
    Object.defineProperty(scroller, 'clientWidth', { value: 683, configurable: true });
    document.body.append(scroller);
    expect(roomAcross(scroller, 15)).toBe(700 - 2 - 48 - 15);
    Object.defineProperty(scroller, 'clientWidth', { value: 698 });
    expect(roomAcross(scroller, 15)).toBe(700 - 2 - 48 - 15);
    expect(roomAcross(scroller, 0)).toBe(650);
    scroller.remove();
  });
});

describe('watchPaperZoom (DSK-303)', () => {
  let resized: (() => void) | null = null;
  let observed: Element | null = null;
  let observedBox: string | undefined;
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resized = callback;
        }
        observe(target: Element, options?: { box?: string }) {
          observed = target;
          observedBox = options?.box;
        }
        disconnect() {
          resized = null;
        }
      }
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const setup = (width: number) => {
    const scroller = document.createElement('div');
    const column = document.createElement('div');
    scroller.append(column);
    let current = width;
    Object.defineProperty(scroller, 'offsetWidth', { get: () => current });
    const onChange = vi.fn();
    return { scroller, column, onChange, resize: (next: number) => { current = next; resized?.(); } };
  };

  it('zooms the sheets on a narrow screen, follows a resize, and fits the pages again each time', () => {
    const { scroller, column, onChange, resize } = setup(652);
    const stop = watchPaperZoom(column, scroller, 816, onChange);
    expect(observed).toBe(scroller);
    // The border box: an overflow scrollbar the zoom then removes doesn't re-trigger it.
    expect(observedBox).toBe('border-box');
    expect(column.style.getPropertyValue('--paper-zoom')).toBe('0.799');
    resize(1200);
    expect(column.style.getPropertyValue('--paper-zoom')).toBe('');
    expect(onChange).toHaveBeenCalledTimes(2);
    resize(1300);
    expect(onChange).toHaveBeenCalledTimes(2);
    stop();
  });

  it("doesn't zoom where the engine reports a zoomed element's boxes unscaled (WebKit before Safari 26.4)", () => {
    const real = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      return { top: 0, bottom: 0, left: 0, right: 0, width: 100, height: 10, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    };
    try {
      expect(zoomScalesBoxes()).toBe(false);
      const { scroller, column, onChange } = setup(652);
      const stop = watchPaperZoom(column, scroller, 816, onChange);
      expect(column.style.getPropertyValue('--paper-zoom')).toBe('');
      expect(onChange).not.toHaveBeenCalled();
      stop();
    } finally {
      HTMLElement.prototype.getBoundingClientRect = real;
    }
    expect(zoomScalesBoxes()).toBe(true);
  });

  it('keeps the reading position: what was scrolled past rescales with the sheets', () => {
    const { scroller, column, onChange, resize } = setup(1200);
    let scrolled = 0;
    Object.defineProperty(scroller, 'scrollTop', { get: () => scrolled, set: (v: number) => (scrolled = v) });
    const rect = (top: number) => ({ top, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    scroller.getBoundingClientRect = () => rect(0);
    column.getBoundingClientRect = () => rect(24 - scrolled); // the column starts 24 px into the scroller
    const stop = watchPaperZoom(column, scroller, 816, onChange);
    scrolled = 24 + 1000; // 1,000 px into the sheets at full size
    resize(652); // zoom 0.799
    expect(scrolled).toBeCloseTo(24 + 1000 * 0.799, 0);
    resize(1200); // back to full size
    expect(scrolled).toBeCloseTo(24 + 1000, 0);
    scrolled = 10; // above the sheets: left alone
    resize(652);
    expect(scrolled).toBe(10);
    stop();
  });

  it('sets whole pixels (WebKit truncates a fraction, and the place would creep up)', () => {
    const { scroller, column, onChange, resize } = setup(1200);
    let scrolled = 0;
    Object.defineProperty(scroller, 'scrollTop', { get: () => scrolled, set: (v: number) => (scrolled = v) });
    const rect = (top: number) => ({ top, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    scroller.getBoundingClientRect = () => rect(0);
    column.getBoundingClientRect = () => rect(24 - scrolled);
    const stop = watchPaperZoom(column, scroller, 816, onChange);
    scrolled = 24 + 1001;
    resize(652);
    expect(Number.isInteger(scrolled)).toBe(true);
    expect(scrolled).toBe(Math.round(24 + 1001 * 0.799));
    stop();
  });

  it('leaves a reader at the top of a short document at the top', () => {
    const { scroller, column, onChange, resize } = setup(652);
    let scrolled = 0;
    let height = 901; // a range of 1 px: not really scrollable
    Object.defineProperty(scroller, 'scrollTop', { get: () => scrolled, set: (v: number) => (scrolled = Math.max(0, Math.min(v, height - 900))) });
    Object.defineProperty(scroller, 'scrollHeight', { get: () => height });
    Object.defineProperty(scroller, 'clientHeight', { get: () => 900 });
    const rect = (top: number) => ({ top, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    scroller.getBoundingClientRect = () => rect(0);
    column.getBoundingClientRect = () => rect(24 - scrolled);
    const stop = watchPaperZoom(column, scroller, 816, onChange);
    height = 1100; // widening makes it scrollable
    resize(1200);
    expect(scrolled).toBe(0);
    stop();
  });

  it('keeps a reader at the end at the end', () => {
    const { scroller, column, onChange, resize } = setup(652);
    let scrolled = 0;
    const zoomNow = () => parseFloat(column.style.getPropertyValue('--paper-zoom')) || 1;
    Object.defineProperty(scroller, 'scrollTop', { get: () => scrolled, set: (v: number) => (scrolled = Math.min(v, scroller.scrollHeight - 900)) });
    Object.defineProperty(scroller, 'scrollHeight', { get: () => Math.round(24 + 5000 * zoomNow()) });
    Object.defineProperty(scroller, 'clientHeight', { get: () => 900 });
    const rect = (top: number) => ({ top, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    scroller.getBoundingClientRect = () => rect(0);
    column.getBoundingClientRect = () => rect(24 - scrolled);
    const stop = watchPaperZoom(column, scroller, 816, onChange); // zoom 0.799
    scrolled = scroller.scrollHeight - 900; // at the end
    resize(1200); // back to full size: the sheets grow
    expect(scrolled).toBe(scroller.scrollHeight - 900);
    stop();
  });

  it('leaves a wide screen alone, and its cleanup takes the zoom off', () => {
    const wide = setup(1200);
    const stopWide = watchPaperZoom(wide.column, wide.scroller, 816, wide.onChange);
    expect(wide.column.style.getPropertyValue('--paper-zoom')).toBe('');
    expect(wide.onChange).not.toHaveBeenCalled();
    stopWide();
    const narrow = setup(652);
    const stop = watchPaperZoom(narrow.column, narrow.scroller, 816, narrow.onChange);
    stop();
    expect(narrow.column.style.getPropertyValue('--paper-zoom')).toBe('');
    expect(resized).toBeNull();
  });
});
