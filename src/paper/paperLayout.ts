/**
 * Paper Mode's layout (DSK-48): the options it lays out with, which of the
 * layout's breaks fall in the prose page being edited and the footers of their
 * pages, and (`fitPages`) the sheets on screen.
 *
 * All but `fitPages` are pure functions over the paginator's layout.
 */

import type { Node as PMNode } from '@tiptap/pm/model';
import type { PageEnd, PaperPages } from '../tiptap/PaperModeExtension';
import { getPageDimensions, type PDFExportOptions } from '../types/PDFExport';
import type { PdfLayout } from '../utils/pdfExport/paginate';
import { PDF_STYLE } from '../utils/pdfExport/style';
import { positionOfBreak } from './breakPositions';
import type { PageSetup } from './pageSetup';

/**
 * The export's options as Paper Mode lays out with them: the document's page
 * setup, and no embedded diagrams (they aren't laid out in the view; see the
 * guide).
 */
export function paperOptions(exportOptions: PDFExportOptions, setup: PageSetup): PDFExportOptions {
  return {
    ...exportOptions,
    pageSize: setup.size,
    orientation: setup.orientation,
    margins: { ...setup.margins },
    ...(exportOptions.diagramEmbed ? { diagramEmbed: { ...exportOptions.diagramEmbed, enabled: false } } : {}),
  };
}

/** The first top-level block that differs between two versions of a page (unchanged nodes are shared). */
export function firstChangedBlock(previous: PMNode, next: PMNode): number {
  const count = Math.min(previous.childCount, next.childCount);
  for (let i = 0; i < count; i++) {
    if (previous.child(i) !== next.child(i)) return i;
  }
  return count;
}

/** The number the PDF prints on content page `page` (1-based, counting the cover). */
export function printedPageNumber(page: number, layout: PdfLayout, options: PDFExportOptions): number {
  // The contents pages go in after the cover, or at the very front.
  return options.coverPage.enabled && page === 1 ? 1 : page + layout.contentsPages;
}

/** The footer the PDF prints on a page, or '' when it prints none. */
export function footerText(printed: number, total: number, options: PDFExportOptions): string {
  if (!options.showPageNumbers) return '';
  return options.pageNumberFormat === 'x-of-y' ? `Page ${printed} of ${total}` : `${printed}`;
}

/** The content pages prose page `index` occupies, first and last. */
export function prosePageSpan(layout: PdfLayout, index: number, options: PDFExportOptions): { first: number; last: number } {
  const startOf = (i: number): number | undefined =>
    layout.breaks.find((b) => b.at.kind === 'section' && b.at.section === 'prose' && b.at.index === i)?.page;
  const first = index === 0 ? (options.coverPage.enabled ? 2 : 1) : startOf(index) ?? layout.pages;
  const next = startOf(index + 1);
  return { first, last: next !== undefined ? next - 1 : layout.pages };
}

/**
 * The page ends to show in prose page `pageId` (its `doc` in the editor), each
 * with the footer of the page it ends, and the footer of its last page.
 */
export function paperPagesFor(
  layout: PdfLayout,
  pageId: string | undefined,
  proseIndex: number,
  doc: PMNode,
  options: PDFExportOptions
): PaperPages {
  const total = layout.pages + layout.contentsPages;
  const footerOf = (page: number) => footerText(printedPageNumber(page, layout, options), total, options);
  const ends: PageEnd[] = [];
  // A row taller than a page breaks again inside itself, which the view can't
  // show: it keeps the row whole, on the page it starts.
  const rows = new Set<string>();
  for (const b of layout.breaks) {
    if (b.pageId !== pageId || b.at.kind === 'section') continue;
    if (b.at.kind === 'row') {
      const row = `${b.at.path.join(',')}:${b.at.row}`;
      if (rows.has(row)) continue;
      rows.add(row);
    }
    const at = positionOfBreak(doc, b.at);
    if (at) ends.push({ at, footer: footerOf(b.page - 1) });
  }
  return { ends, lastFooter: footerOf(prosePageSpan(layout, proseIndex, options).last) };
}

/** CSS px per mm (96 per inch). */
const PX_PER_MM = 96 / 25.4;

/** The gap between two sheets on screen, in CSS px (`--paper-band`). */
export const PAPER_BAND_PX = 24;

/** A page's parts on screen, in CSS px. */
export interface PaperGeometry {
  /** The height a page gives its content. */
  content: number;
  /** Below the content: the footer's space and the bottom margin (`--paper-foot`). */
  foot: number;
  /** Between two sheets. */
  band: number;
  /** Above the content: the top margin. */
  head: number;
  /** The bottom margin, where the footer sits half way down. */
  marginBottom: number;
}

export function paperGeometry(options: PDFExportOptions): PaperGeometry {
  const { height } = getPageDimensions(options.pageSize, options.orientation);
  const footer = options.showPageNumbers ? PDF_STYLE.pageNumberFooterHeight : 0;
  const { top, bottom } = options.margins;
  return {
    content: (height - top - bottom - footer) * PX_PER_MM,
    foot: (bottom + footer) * PX_PER_MM,
    band: PAPER_BAND_PX,
    head: top * PX_PER_MM,
    marginBottom: bottom * PX_PER_MM,
  };
}

/** The page's size and margins as CSS custom properties, for the sheet and its gaps. */
export function paperCssVariables(options: PDFExportOptions): Record<string, string> {
  const { width, height } = getPageDimensions(options.pageSize, options.orientation);
  const footer = options.showPageNumbers ? PDF_STYLE.pageNumberFooterHeight : 0;
  return {
    '--paper-width': `${width}mm`,
    '--paper-height': `${height}mm`,
    '--paper-margin-top': `${options.margins.top}mm`,
    '--paper-margin-right': `${options.margins.right}mm`,
    '--paper-margin-bottom': `${options.margins.bottom}mm`,
    '--paper-margin-left': `${options.margins.left}mm`,
    '--paper-footer-space': `${footer}mm`,
    '--paper-band': `${PAPER_BAND_PX}px`,
  };
}

/** A sheet's gap below it and its footer, in the sheet column's coordinates. */
interface SheetEnd {
  /** Where the sheet ends. */
  bottom: number;
  footer: string;
  /** Whether a gap to the next sheet follows. */
  gap: boolean;
}

/**
 * Make every page exactly one page tall on screen, and draw the gaps between
 * the sheets and their footers over the text.
 *
 * `root` is the editor (its parent the sheet column, which holds the page
 * variables); each page end in it (a `.paper-gap` widget or a
 * `tr.paper-row-break`) gets the room its page has left as
 * `--paper-space-<index>` on the column. A page's content height doesn't depend
 * on that room, so one measuring pass finds every page's: the room only moves
 * what follows. The variables are written only when they change, so typing
 * that doesn't change a page's lines costs no second layout.
 */
export function fitPages(root: HTMLElement, overlay: HTMLElement, geometry: PaperGeometry): void {
  const column = root.parentElement;
  if (!column) return;
  const box = column.getBoundingClientRect();
  const origin = box.top;
  // Boxes are measured in screen pixels, while the room and the overlay are
  // set in the column's own. They differ when the sheets are zoomed to fit a
  // narrow screen (DSK-303), by the zoom. The column's own width is its CSS
  // width: offsetWidth rounds to whole pixels, which an A4 sheet isn't, and
  // the error would add up page by page.
  const own = parseFloat(getComputedStyle(column).width);
  const scale = box.width > 0 && own > 0 ? box.width / own : 1;
  const style = getComputedStyle(root);
  // Where page 1's content starts, then each next page's, as laid out now.
  let start = (root.getBoundingClientRect().top - origin) / scale + (parseFloat(style.paddingTop) || 0);
  // How far what follows moves once the new room is set.
  let shift = 0;
  const ends: SheetEnd[] = [];
  const writes: Array<[string, number]> = [];

  for (const end of root.querySelectorAll<HTMLElement>('.paper-gap, tr.paper-row-break')) {
    if (end.getClientRects().length === 0) continue;
    const index = end.dataset['paperIndex'];
    if (index === undefined) continue;
    const variable = `--paper-space-${index}`;
    const current = parseFloat(column.style.getPropertyValue(variable)) || 0;
    const top = (end.getBoundingClientRect().top - origin) / scale;
    const used = top - start;
    const room = Math.max(0, geometry.content - used);
    if (Math.abs(room - current) > 0.01) writes.push([variable, room]);
    const contentEnd = start + shift + Math.max(geometry.content, used);
    const last = index === 'last';
    ends.push({ bottom: contentEnd + geometry.foot, footer: end.dataset['paperFoot'] ?? '', gap: !last });
    // The next page starts below this end's room, margins and gap.
    start = top + current + geometry.foot + geometry.band + geometry.head;
    shift += room - current;
    if (last) break;
  }

  for (const [variable, room] of writes) column.style.setProperty(variable, `${room}px`);
  drawSheetEnds(overlay, ends, geometry);
}

/** The smallest the sheets are zoomed to on a narrow screen. */
export const PAPER_MIN_ZOOM = 0.5;

/** The page's width in CSS px. */
export function paperWidthPx(options: PDFExportOptions): number {
  return getPageDimensions(options.pageSize, options.orientation).width * PX_PER_MM;
}

/**
 * The zoom to set on the sheets so a page fits `available` px across, or
 * null to keep `current` (DSK-303). The sheets are scaled rather than
 * narrowed, so lines still wrap where the PDF's do. Where the page fits the
 * zoom is 1, so a desktop never changes; it never goes below PAPER_MIN_ZOOM.
 * Only a tiny growth is let pass (it would just jitter during a resize): a
 * shrink always applies, so the sheets never stay wider than the room, and a
 * page that fits always gets back to full size.
 */
export function nextPaperZoom(available: number, pageWidth: number, current: number): number | null {
  const zoom = available > 0 && pageWidth > 0 && available < pageWidth ? Math.max(PAPER_MIN_ZOOM, available / pageWidth) : 1;
  if (zoom === current) return null;
  if (zoom === 1 || zoom < current) return zoom;
  return zoom - current < 0.005 ? null : zoom;
}

/**
 * Whether this engine reports a zoomed element's boxes in screen pixels, as
 * current engines do. WebKit before Safari 26.4 reported them unzoomed, which
 * would put the caret, menus and taps off by the zoom: there the sheets
 * aren't zoomed (they scroll sideways instead). An engine with no layout to
 * measure (tests) counts as zooming.
 */
export function zoomScalesBoxes(): boolean {
  const probe = document.createElement('div');
  probe.style.cssText = 'position:absolute;top:-9999px;width:100px;height:10px;zoom:0.5;visibility:hidden';
  document.body.append(probe);
  const width = probe.getBoundingClientRect().width;
  probe.remove();
  return width === 0 || Math.abs(width - 50) < 1;
}

/**
 * The room across `scroller` for the sheets: its box less borders, padding
 * and a classic vertical scrollbar's width (0 where scrollbars overlay the
 * content, as on a tablet). Counting the scrollbar whether or not it shows
 * keeps the zoom from flipping as the sheets' height brings it and takes it
 * away.
 */
export function roomAcross(scroller: HTMLElement, scrollbar: number): number {
  const style = getComputedStyle(scroller);
  const sides = (a: string, b: string) => (parseFloat(a) || 0) + (parseFloat(b) || 0);
  return (
    scroller.offsetWidth -
    sides(style.borderLeftWidth, style.borderRightWidth) -
    sides(style.paddingLeft, style.paddingRight) -
    scrollbar
  );
}

/** The width a classic vertical scrollbar takes here: 0 where scrollbars overlay the content. */
export function classicScrollbarWidth(): number {
  const probe = document.createElement('div');
  probe.style.cssText = 'position:absolute;top:-9999px;width:100px;height:100px;overflow:scroll;visibility:hidden';
  document.body.append(probe);
  const width = Math.max(0, probe.offsetWidth - probe.clientWidth);
  probe.remove();
  return width;
}

/**
 * Keep the sheets in `column` zoomed to fit the room across `scroller` as it
 * resizes (`--paper-zoom`, which paper-mode.css applies as `zoom`), calling
 * `onChange` after each change (the pages are fitted again). Returns the
 * cleanup, which takes the zoom off.
 */
export function watchPaperZoom(column: HTMLElement, scroller: HTMLElement, pageWidth: number, onChange: () => void): () => void {
  if (!zoomScalesBoxes()) return () => {};
  const scrollbar = classicScrollbarWidth();
  let zoom = 1;
  const fit = () => {
    const next = nextPaperZoom(roomAcross(scroller, scrollbar), pageWidth, zoom);
    if (next === null) return;
    const applied = Math.round(next * 1000) / 1000;
    // Keep the reading position: the sheets rescale around the column's top,
    // so whatever is scrolled past moves by the same factor, in whole pixels
    // (WebKit truncates a fraction, and the place would creep up). A reader at
    // the end stays at the end.
    const top = column.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    const into = scroller.scrollTop - top;
    const bottom = scroller.scrollHeight - scroller.clientHeight;
    // A reader still at the top isn't at the end, even of a page that barely scrolls.
    const atEnd = bottom > 0 && scroller.scrollTop > 0 && scroller.scrollTop >= bottom - 1;
    const previous = zoom === 1 ? 1 : Math.round(zoom * 1000) / 1000;
    zoom = next;
    if (zoom === 1) column.style.removeProperty('--paper-zoom');
    else column.style.setProperty('--paper-zoom', String(applied));
    if (atEnd) scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
    else if (into > 0) scroller.scrollTop = Math.round(top + (into * (zoom === 1 ? 1 : applied)) / previous);
    onChange();
  };
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit);
  // The border box: a horizontal scrollbar the old zoom brings, and this fit
  // takes away, doesn't change it, so the observer doesn't loop.
  observer?.observe(scroller, { box: 'border-box' });
  fit();
  return () => {
    observer?.disconnect();
    column.style.removeProperty('--paper-zoom');
  };
}

/** The gaps and footers, reusing the overlay's elements. */
function drawSheetEnds(overlay: HTMLElement, ends: SheetEnd[], geometry: PaperGeometry): void {
  const bands = ends.filter((end) => end.gap).length;
  const want = bands + ends.length;
  while (overlay.childElementCount > want) overlay.lastElementChild!.remove();
  while (overlay.childElementCount < want) overlay.append(document.createElement('div'));
  let child = overlay.firstElementChild as HTMLElement | null;
  for (const end of ends) {
    const footer = child!;
    footer.className = 'paper-footer';
    // The PDF puts the footer's baseline half way down the bottom margin.
    footer.style.top = `${end.bottom - geometry.marginBottom / 2}px`;
    if (footer.textContent !== end.footer) footer.textContent = end.footer;
    child = footer.nextElementSibling as HTMLElement | null;
    if (!end.gap) continue;
    const band = child!;
    band.className = 'paper-band';
    band.style.top = `${end.bottom}px`;
    child = band.nextElementSibling as HTMLElement | null;
  }
}
