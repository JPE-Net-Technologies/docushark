/**
 * Where the PDF's pages break, without writing a PDF (DSK-252).
 *
 * This runs the export's own layout on a `MeasureDoc`: the same renderers and
 * the same font metrics, with drawing switched off. So the breaks it returns
 * are the PDF's own, which is what Paper Mode (DSK-48) shows.
 */

import { jsPDF } from 'jspdf';
import type { RichTextContent } from '../../types/RichText';
import type { PDFExportOptions } from '../../types/PDFExport';
import type { PDFCanvasPage, PDFRichTextPage } from './context';
import { MeasureDoc } from './doc';
import { FallbackDoc, faceInfoOf } from './fallbackDoc';
import { pdfFontFor, registerPDFFonts } from './fonts';
import { layOut, layoutOf, type PdfLayout, type ResumeFrom } from './layout';

export type { PdfLayout } from './layout';
export type { BlockStart, BreakAt, InlinePosition, PageBreak } from './pager';

interface Metrics {
  pdf: jsPDF;
  textFont: string;
}

/**
 * One measuring jsPDF per document font. Registering the fonts is most of a
 * layout's fixed cost, so it happens once per font, not once per layout.
 */
const metricsByFont = new Map<string, Promise<Metrics>>();

function metricsFor(fontFamily: string | undefined): Promise<Metrics> {
  const font = pdfFontFor(fontFamily);
  let metrics = metricsByFont.get(font.id);
  if (!metrics) {
    const pdf = new jsPDF({ unit: 'mm', compress: true });
    metrics = registerPDFFonts(pdf, font).then((textFont) => ({ pdf, textFont }));
    // A failed font load must not stick: the next layout tries again.
    metrics.catch(() => metricsByFont.delete(font.id));
    metricsByFont.set(font.id, metrics);
  }
  return metrics;
}

/**
 * Layouts run one after another: a measuring jsPDF holds the current font and
 * size, and an image load inside one layout would otherwise let another change
 * them between a font change and a measurement.
 */
let queue: Promise<unknown> = Promise.resolve();

/**
 * Lay the document out as `exportToPdf` would, with the same arguments, and
 * return where its pages break. Nothing is drawn and no PDF is written.
 */
export function paginate(
  options: PDFExportOptions,
  richTextContent: RichTextContent,
  themeBackground?: string,
  richTextPages?: PDFRichTextPage[],
  canvasPages?: PDFCanvasPage[]
): Promise<PdfLayout> {
  return measure(options, richTextContent, themeBackground, richTextPages, canvasPages);
}

/** The first top-level block an edit changed: in a prose page, by id, or the only one. */
export interface EditStart {
  pageId?: string;
  block: number;
}

/**
 * Lay the document out again after an edit, from the first block it changed:
 * the pages before it don't move, so they're taken from `previous` (a layout
 * of the document before the edit, with the same options). A heading's rule
 * looks ahead, so the headings just before the edited block are laid out
 * again too. Gives exactly what `paginate` would.
 */
export function relayoutFrom(
  previous: PdfLayout,
  edit: EditStart,
  options: PDFExportOptions,
  richTextContent: RichTextContent,
  themeBackground?: string,
  richTextPages?: PDFRichTextPage[],
  canvasPages?: PDFCanvasPage[]
): Promise<PdfLayout> {
  const pages = richTextPages && richTextPages.length > 0 ? richTextPages : [{ name: 'Document', content: richTextContent }];
  const prosePage = edit.pageId === undefined ? 0 : pages.findIndex((page) => page.id === edit.pageId);
  const blocks = pages[prosePage]?.content.content.content ?? [];
  let block = Math.min(edit.block, blocks.length);
  while (block > 0 && blocks[block - 1]?.type === 'heading') block--;

  // The last block start at or before the edit that the previous layout saw.
  let start: ResumeFrom['start'] | undefined;
  for (const s of previous.starts) {
    if (s.prosePage === prosePage && s.block <= block && (!start || s.block > start.block)) start = s;
  }
  const resume: ResumeFrom | undefined = start && { start, breaks: previous.breaks, starts: previous.starts };
  return measure(options, richTextContent, themeBackground, richTextPages, canvasPages, resume);
}

function measure(
  options: PDFExportOptions,
  richTextContent: RichTextContent,
  themeBackground: string | undefined,
  richTextPages: PDFRichTextPage[] | undefined,
  canvasPages: PDFCanvasPage[] | undefined,
  resume?: ResumeFrom
): Promise<PdfLayout> {
  const run = async (): Promise<PdfLayout> => {
    const { pdf, textFont } = await metricsFor(options.fontFamily);
    // Measured as the export measures it, fallback fonts included, from their
    // metrics: Paper Mode never fetches a fallback font (DSK-247).
    const ctx = await layOut(new FallbackDoc(new MeasureDoc(pdf), faceInfoOf(pdf)), textFont, {
      options,
      richTextContent,
      themeBackground,
      richTextPages,
      canvasPages,
    }, resume);
    return layoutOf(options, ctx);
  };
  const result = queue.then(run, run);
  queue = result.catch(() => undefined);
  return result;
}
