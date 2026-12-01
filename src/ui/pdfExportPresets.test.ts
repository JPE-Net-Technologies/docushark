import { describe, it, expect } from 'vitest';
import { PDF_PRESETS, matchingPreset, type PdfPresetValues } from './pdfExportPresets';

const preset = (id: string): PdfPresetValues => PDF_PRESETS.find((p) => p.id === id)!.values;

describe('PDF export presets (DSK-245)', () => {
  it('offers report, paper and handout', () => {
    expect(PDF_PRESETS.map((p) => p.id)).toEqual(['report', 'paper', 'handout']);
  });

  it('report: contents, page X of Y, bookmarks, high-quality images, the dialog\'s defaults', () => {
    expect(preset('report')).toEqual({
      margins: { top: 20, right: 20, bottom: 20, left: 20 },
      quality: 'high',
      showPageNumbers: true,
      pageNumberFormat: 'x-of-y',
      includeTableOfContents: true,
      includePdfOutline: true,
      coverPageEnabled: false,
    });
  });

  it('paper: wide margins, plain page numbers, bookmarks, print-quality images, no cover or contents', () => {
    expect(preset('paper')).toEqual({
      margins: { top: 25, right: 25, bottom: 25, left: 25 },
      quality: 'print',
      showPageNumbers: true,
      pageNumberFormat: 'numeric',
      includeTableOfContents: false,
      includePdfOutline: true,
      coverPageEnabled: false,
    });
  });

  it('handout: narrow margins, nothing extra, standard images', () => {
    const handout = preset('handout');
    expect(handout.margins).toEqual({ top: 12, right: 12, bottom: 12, left: 12 });
    expect(handout.quality).toBe('standard');
    expect([handout.showPageNumbers, handout.includeTableOfContents, handout.includePdfOutline, handout.coverPageEnabled]).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });

  it('recognises each preset from its values', () => {
    for (const p of PDF_PRESETS) expect(matchingPreset(p.values)).toBe(p.id);
  });

  it('calls a changed mix custom', () => {
    expect(matchingPreset({ ...preset('report'), quality: 'print' })).toBeNull();
    expect(matchingPreset({ ...preset('paper'), margins: { top: 25, right: 25, bottom: 25, left: 20 } })).toBeNull();
  });

  it('ignores the page number format while page numbers are off', () => {
    expect(matchingPreset({ ...preset('handout'), pageNumberFormat: 'x-of-y' })).toBe('handout');
  });
});
