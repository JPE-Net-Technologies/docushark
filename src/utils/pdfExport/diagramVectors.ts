/**
 * Diagrams as PDF vectors (DSK-44): the shapes drawn by their own handlers
 * onto jsPDF, through `pdfCanvasContext`, in the box the picture route would
 * have filled. Their text stays text and they stay sharp at any zoom.
 */

import type { jsPDF } from 'jspdf';
import type { Box } from '../../math/Box';
import { drawExport, type ExportData } from '../exportUtils';
import { CODE_FONT, type CatalogueFont } from '../../fonts/catalogue';
import { fontsOf } from '../../fonts/canvasFont';
import { currentDocumentFont } from '../../fonts/currentDocumentFont';
import { firstFamily } from '../../fonts/fontFamily';
import { fontsReady } from '../../fonts/fontLoader';
import { withPathRecording } from '../../shapes/path/RecordedPath';
import { cssFacesOf, pdfFontFor, registerCatalogueFont } from './fonts';
import { pdfCanvasContext } from './pdfCanvas';

type FontFace = ReturnType<typeof cssFacesOf>[number];

/**
 * Register the fonts the shapes draw in, the document's included, and say
 * which jsPDF font each CSS family list the shapes use is: the font the PDF
 * embeds for it (`pdfFontFor`: the bundled font it names, else the stand-in
 * for its generic family), under its first family, which jsPDF's context
 * matches first.
 *
 * jsPDF's context falls back to its built-in Times, Helvetica and Courier
 * for a generic family and for a list it can't match. Those draw Latin-1
 * only, so here they are the document's font and the code font.
 *
 * A label drawn as a picture (characters no PDF font has) is drawn by the
 * browser in its own fonts, which a canvas only asks for as it draws, so
 * this waits for them as the picture route does.
 */
export async function prepareVectorFonts(doc: jsPDF, shapes: Iterable<object>): Promise<FontFace[]> {
  const families = fontsOf(shapes);
  await fontsReady(families);
  const faces: FontFace[] = [];
  const add = async (family: string, font: CatalogueFont): Promise<void> => {
    await registerCatalogueFont(doc, font);
    faces.push(...cssFacesOf(font, family));
  };
  const documentFont = pdfFontFor(currentDocumentFont());
  await add('times', documentFont);
  await add('helvetica', documentFont);
  await add('courier', CODE_FONT);
  for (const css of families) await add(firstFamily(css), pdfFontFor(css));
  return faces;
}

interface JsPdfState {
  font: { fontName: string; fontStyle: string };
  size: number;
  text: string;
  draw: string;
  fill: string;
  line: number;
}

function stateOf(doc: jsPDF): JsPdfState {
  const font = doc.getFont() as unknown as { fontName: string; fontStyle: string };
  return {
    font: { fontName: font.fontName, fontStyle: font.fontStyle },
    size: doc.getFontSize(),
    text: doc.getTextColor(),
    draw: doc.getDrawColor(),
    fill: doc.getFillColor(),
    line: doc.getLineWidth(),
  };
}

function restore(doc: jsPDF, s: JsPdfState): void {
  doc.setFont(s.font.fontName, s.font.fontStyle);
  doc.setFontSize(s.size);
  doc.setTextColor(s.text);
  doc.setDrawColor(s.draw);
  doc.setFillColor(s.fill);
  doc.setLineWidth(s.line);
}

/**
 * Draw `data`'s shapes as vectors into `box` (user units), scaled from export
 * units: the shapes' `bounds` with `padding` on every side. The document's
 * font, size, colours and line width are as they were after. If drawing
 * fails part-way, everything it wrote is taken back before the error goes
 * on, so the caller can place a picture instead.
 */
export function drawShapesAsVectors(
  doc: jsPDF,
  data: ExportData,
  scope: 'all' | 'selection',
  padding: number,
  background: string | null,
  bounds: Box,
  box: { x: number; y: number; width: number; height: number },
  fontFaces: FontFace[],
  imageDpi?: number,
): void {
  const saved = stateOf(doc);
  const context2d = (doc as unknown as { context2d: { fontFaces: FontFace[] | null } }).context2d;
  const previousFaces = context2d.fontFaces;
  // How much each page holds now (jsPDF's context writes to every page).
  const pages = (doc.internal as unknown as { pages: Array<string[] | undefined> }).pages;
  const marks = pages.map((page) => page?.length ?? 0);
  context2d.fontFaces = fontFaces;
  const ctx = pdfCanvasContext(doc, { imageDpi });
  const extent = { width: bounds.width + padding * 2, height: bounds.height + padding * 2 };
  const k = box.width / extent.width;
  try {
    ctx.save();
    ctx.translate(box.x, box.y);
    ctx.scale(k, k);
    // Only the box, as the picture shows: a label past the shapes' padding
    // would otherwise land on the margin or the writing around the diagram.
    ctx.beginPath();
    ctx.rect(0, 0, extent.width, extent.height);
    ctx.clip();
    ctx.beginPath();
    withPathRecording(() =>
      drawExport(ctx, data, { format: 'png', scope, scale: 1, padding, background, filename: 'diagram' }, bounds, extent),
    );
    ctx.restore();
  } catch (error) {
    ctx.unwind();
    ctx.beginPath();
    // jsPDF's record of the state as it was, then each page as it was.
    restore(doc, saved);
    pages.forEach((page, i) => {
      if (page) page.length = marks[i] ?? 0;
    });
    throw error;
  } finally {
    context2d.fontFaces = previousFaces;
  }
  restore(doc, saved);
}
