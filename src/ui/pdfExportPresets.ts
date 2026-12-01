/**
 * PDF export presets (DSK-245): one click to the settings a kind of document
 * usually wants. A preset sets the margins, the page furniture (cover,
 * contents, page numbers, outline) and the image quality. It leaves the page
 * size and orientation alone: A4 or Letter is a regional choice, not a kind
 * of document, and both are the document's page setup, which Paper Mode
 * shares.
 */

import type { PDFMargins, PDFPageNumberFormat, PDFQuality } from '../types/PDFExport';

export type PdfPresetId = 'report' | 'paper' | 'handout';

/** What a preset sets. */
export interface PdfPresetValues {
  margins: PDFMargins;
  quality: PDFQuality;
  showPageNumbers: boolean;
  pageNumberFormat: PDFPageNumberFormat;
  includeTableOfContents: boolean;
  includePdfOutline: boolean;
  coverPageEnabled: boolean;
}

export interface PdfPreset {
  id: PdfPresetId;
  label: string;
  /** One line under the preset's name. */
  description: string;
  values: PdfPresetValues;
}

const all = (mm: number): PDFMargins => ({ top: mm, right: mm, bottom: mm, left: mm });

export const PDF_PRESETS: readonly PdfPreset[] = [
  {
    id: 'report',
    label: 'Report',
    description: 'Contents, page numbers and bookmarks',
    // The dialog's defaults: it opens on Report. A cover page needs a title
    // and an author, so it stays an advanced choice.
    values: {
      margins: all(20),
      quality: 'high',
      showPageNumbers: true,
      pageNumberFormat: 'x-of-y',
      includeTableOfContents: true,
      includePdfOutline: true,
      coverPageEnabled: false,
    },
  },
  {
    id: 'paper',
    label: 'Paper',
    description: 'Wide margins, page numbers, print-quality images',
    values: {
      margins: all(25),
      quality: 'print',
      showPageNumbers: true,
      pageNumberFormat: 'numeric',
      includeTableOfContents: false,
      includePdfOutline: true,
      coverPageEnabled: false,
    },
  },
  {
    id: 'handout',
    label: 'Handout',
    description: 'Narrow margins, nothing extra, smaller file',
    values: {
      margins: all(12),
      quality: 'standard',
      showPageNumbers: false,
      pageNumberFormat: 'numeric',
      includeTableOfContents: false,
      includePdfOutline: false,
      coverPageEnabled: false,
    },
  },
];

/** The preset `values` match, or null when they're a custom mix. */
export function matchingPreset(values: PdfPresetValues): PdfPresetId | null {
  const same = (a: PdfPresetValues, b: PdfPresetValues): boolean =>
    a.margins.top === b.margins.top &&
    a.margins.right === b.margins.right &&
    a.margins.bottom === b.margins.bottom &&
    a.margins.left === b.margins.left &&
    a.quality === b.quality &&
    a.showPageNumbers === b.showPageNumbers &&
    // The format only matters while page numbers show.
    (!a.showPageNumbers || a.pageNumberFormat === b.pageNumberFormat) &&
    a.includeTableOfContents === b.includeTableOfContents &&
    a.includePdfOutline === b.includePdfOutline &&
    a.coverPageEnabled === b.coverPageEnabled;
  return PDF_PRESETS.find((preset) => same(values, preset.values))?.id ?? null;
}
