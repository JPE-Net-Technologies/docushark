import { describe, it, expect } from 'vitest';
import { jsPDF } from 'jspdf';
import { FallbackDoc, coveredByFaces, faceInfoOf, type FaceInfo } from './fallbackDoc';
import { MeasureDoc, type PdfDoc } from './doc';
import { FALLBACK_FONTS, registerFallbackFonts } from './fallbackFonts';
import { registerPDFFonts } from './fonts';

/** Records every call; a character is one unit wide. */
class RecordingDoc extends MeasureDoc {
  readonly calls: unknown[][] = [];
  constructor(measuring = false) {
    super({
      setFont: () => undefined,
      setFontSize: () => undefined,
      getTextWidth: (text: string) => [...text].length,
      splitTextToSize: (text: string) => [`inner:${text}`],
    });
    if (!measuring) Object.defineProperty(this, 'measuring', { value: false });
  }
  override setFont(name: string, style?: string): void {
    this.calls.push(['setFont', name, style]);
  }
  override text(text: string | string[], x: number, y: number, options?: object): void {
    this.calls.push(['text', text, x, y, options]);
  }
  override addImage(options: object): void {
    this.calls.push(['addImage', options]);
  }
}

/** A face with Latin, Greek and Cyrillic (everything below Hebrew), at size 10, 1 pt per unit. */
const info: FaceInfo = {
  face: () => ({ name: 'Inter', style: 'bold' }),
  covers: (cp) => cp < 0x0590,
  fontSize: () => 10,
  scaleFactor: () => 1,
  lineHeightFactor: () => 1.15,
};

/** The width `n` Han characters measure at size 10: one em each. */
const han = (n: number): number => n * 10;

describe('FallbackDoc (DSK-247)', () => {
  it('passes text its face can draw straight through, unchanged', () => {
    const inner = new RecordingDoc();
    const doc = new FallbackDoc(inner, info, new Set(['NotoSansSC']));
    doc.text('Hello, wörld', 5, 7, { align: 'center' });
    expect(inner.calls).toEqual([['text', 'Hello, wörld', 5, 7, { align: 'center' }]]);
    expect(doc.getTextWidth('Hello')).toBe(5);
    expect(doc.splitTextToSize('Hello there', 3)).toEqual(['inner:Hello there']);
  });

  it('draws each run in the font that has it, then goes back to the face', () => {
    const inner = new RecordingDoc();
    const doc = new FallbackDoc(inner, info, new Set(['NotoSansSC', 'NotoSansKR']));
    doc.text('Hi 中文 한', 0, 2);
    expect(inner.calls).toEqual([
      ['text', 'Hi ', 0, 2, {}],
      ['setFont', 'NotoSansSC', 'normal'],
      ['text', '中文', 3, 2, {}],
      ['setFont', 'Inter', 'bold'],
      ['text', ' ', 3 + han(2), 2, {}],
      ['setFont', 'NotoSansKR', 'normal'],
      ['text', '한', 4 + han(2), 2, {}],
      ['setFont', 'Inter', 'bold'],
    ]);
    expect(doc.leftOut()).toEqual([]);
  });

  it('measures a fallback run from the fonts’ metrics', () => {
    const doc = new FallbackDoc(new RecordingDoc(), info);
    expect(doc.getTextWidth('Hi 中文')).toBe(3 + han(2));
  });

  it('centres a mixed line on its whole width', () => {
    const inner = new RecordingDoc();
    const doc = new FallbackDoc(inner, info, new Set(['NotoSansSC']));
    doc.text('ab中', 100, 0, { align: 'center' });
    const start = 100 - (2 + han(1)) / 2;
    expect(inner.calls[0]).toEqual(['text', 'ab', start, 0, {}]);
    expect(inner.calls[2]).toEqual(['text', '中', start + 2, 0, {}]);
  });

  it('spaces the lines of an array as jsPDF does', () => {
    const inner = new RecordingDoc();
    const doc = new FallbackDoc(inner, info, new Set(['NotoSansSC']));
    doc.text(['one', '中'], 0, 0);
    expect(inner.calls[0]).toEqual(['text', 'one', 0, 0, undefined]);
    expect(inner.calls[2]).toEqual(['text', '中', 0, 10 * 1.15, {}]);
  });

  it('keeps the space of text whose font didn’t load, and reports it', () => {
    const inner = new RecordingDoc();
    const doc = new FallbackDoc(inner, info, new Set());
    doc.text('a中文b', 0, 0);
    expect(inner.calls).toEqual([
      ['text', 'a', 0, 0, {}],
      ['text', 'b', 1 + han(2), 0, {}],
    ]);
    expect(doc.leftOut()).toEqual(['Chinese and Japanese text']);
  });

  it('reports what no font has, most first, and draws it as before', () => {
    const inner = new RecordingDoc();
    const doc = new FallbackDoc(inner, info, new Set(['NotoSansSC']));
    doc.text('ok عربي עב', 0, 0);
    expect(inner.calls).toEqual([['text', 'ok عربي עב', 0, 0, undefined]]);
    expect(doc.leftOut()).toEqual(['Arabic text', 'Hebrew text']);
  });

  describe('emoji, as pictures', () => {
    const em = 10; // size 10, 1 pt per unit
    const advance = em * 1.2;

    it('draws each emoji, joiners and all, as its picture on the baseline', () => {
      const inner = new RecordingDoc();
      const emoji = new Map([
        ['😀', 'data:image/png;base64,AAA'],
        ['👨‍👩‍👧', 'data:image/png;base64,BBB'],
      ]);
      const doc = new FallbackDoc(inner, info, new Set(), { emoji });
      doc.text('Hi 😀👨‍👩‍👧!', 0, 20);
      expect(inner.calls).toEqual([
        ['text', 'Hi ', 0, 20, {}],
        ['addImage', { imageData: 'data:image/png;base64,AAA', format: 'PNG', x: 3 + (advance - em) / 2, y: 20 - em * 0.8, width: em, height: em, alias: 'emoji:😀' }],
        ['addImage', { imageData: 'data:image/png;base64,BBB', format: 'PNG', x: 3 + advance + (advance - em) / 2, y: 20 - em * 0.8, width: em, height: em, alias: 'emoji:👨‍👩‍👧' }],
        ['text', '!', 3 + 2 * advance, 20, {}],
      ]);
      expect(doc.leftOut()).toEqual([]);
    });

    it('measures every emoji at the same width, whatever it is', () => {
      const doc = new FallbackDoc(new RecordingDoc(), info);
      expect(doc.getTextWidth('😀🇨🇦1️⃣')).toBeCloseTo(3 * advance, 9);
      expect(doc.getTextWidth('a😀')).toBeCloseTo(1 + advance, 9);
    });

    it('keeps the space of an emoji without a picture, and reports it', () => {
      const inner = new RecordingDoc();
      const doc = new FallbackDoc(inner, info);
      doc.text('a😀b', 0, 0);
      expect(inner.calls).toEqual([
        ['text', 'a', 0, 0, {}],
        ['text', 'b', 1 + advance, 0, {}],
      ]);
      expect(doc.leftOut()).toEqual(['emoji']);
    });

    it('leaves a symbol the font has, such as ©, as text', () => {
      const inner = new RecordingDoc();
      const doc = new FallbackDoc(inner, info, new Set(), { emoji: new Map([['©', 'data:x']]) });
      doc.text('© 2026', 0, 0);
      expect(inner.calls).toEqual([['text', '© 2026', 0, 0, undefined]]);
    });

    it('draws nothing while only measuring', () => {
      const inner = new RecordingDoc(true);
      const doc = new FallbackDoc(inner, info, new Set(), { emoji: new Map([['😀', 'data:x']]) });
      doc.text('😀', 0, 0);
      expect(doc.leftOut()).toEqual([]);
    });
  });

  it('reports nothing while only measuring', () => {
    const doc = new FallbackDoc(new RecordingDoc(true), info);
    doc.text('中文 😀', 0, 0);
    expect(doc.measuring).toBe(true);
    expect(doc.leftOut()).toEqual([]);
  });

  it('wraps CJK text itself, between characters', () => {
    const doc = new FallbackDoc(new RecordingDoc(), info);
    expect(doc.splitTextToSize('中文排版测试', han(4))).toEqual(['中文排版', '测试']);
    expect(doc.splitTextToSize('一行\n二行', han(4))).toEqual(['一行', '二行']);
  });
});

describe('FallbackDoc with jsPDF (DSK-247)', () => {
  it('measures from the table exactly what jsPDF measures with the font loaded', async () => {
    const pdf = new jsPDF({ unit: 'mm', compress: true });
    const textFont = await registerPDFFonts(pdf);
    const loaded = await registerFallbackFonts(pdf, FALLBACK_FONTS);
    expect([...loaded]).toEqual(['NotoSansSC', 'NotoSansKR']);

    pdf.setFont(textFont, 'normal');
    pdf.setFontSize(11);
    const doc = new FallbackDoc(pdf as unknown as PdfDoc, faceInfoOf(pdf), loaded);
    for (const [text, family] of [
      ['中文排版、日本語のテキスト。', 'NotoSansSC'],
      ['한국어 문장', 'NotoSansKR'],
    ] as const) {
      const fromTable = doc.getTextWidth(text.replace(/ /g, ''));
      pdf.setFont(family, 'normal');
      const fromFont = pdf.getTextWidth(text.replace(/ /g, ''));
      pdf.setFont(textFont, 'normal');
      expect(fromTable, text).toBeCloseTo(fromFont, 9);
    }
  }, 30_000);

  it('asks for a fallback font only where some face lacks the character', async () => {
    const pdf = new jsPDF({ unit: 'mm' });
    const textFont = await registerPDFFonts(pdf);
    const covered = coveredByFaces(pdf, [
      [textFont, 'normal'],
      [textFont, 'bold'],
    ]);
    expect(covered('A'.codePointAt(0)!)).toBe(true);
    expect(covered('Ж'.codePointAt(0)!)).toBe(true);
    expect(covered('中'.codePointAt(0)!)).toBe(false);
  });
});
