/**
 * Laying out CJK text (DSK-247): lines break between its characters, and a
 * width measured behind a FallbackDoc never comes from the cache of one
 * measured without it.
 */
import { describe, it, expect } from 'vitest';
import { layoutLines } from './text';
import { MeasureDoc } from './doc';
import { FallbackDoc, type FaceInfo } from './fallbackDoc';
import type { PDFRenderContext, TextSegment } from './context';

const plain = (text: string): TextSegment => ({
  text,
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  code: false,
  color: null,
  highlight: null,
  fontSizeScale: 1,
  yOffset: 0,
});

/** A face with Latin only, measuring one unit a character (as the inner doc does). */
const info: FaceInfo = {
  face: () => ({ name: 'Plain', style: 'normal' }),
  covers: (cp) => cp < 0x0590,
  fontSize: () => 10,
  scaleFactor: () => 1,
  lineHeightFactor: () => 1.15,
};

const rawDoc = (): MeasureDoc =>
  new MeasureDoc({
    setFont: () => undefined,
    setFontSize: () => undefined,
    getTextWidth: (text: string) => [...text].length,
    splitTextToSize: (text: string) => [text],
  });

const linesOf = (ctx: PDFRenderContext, text: string, width: number): string[] =>
  layoutLines(ctx, [plain(text)], 10, 'normal', width).map((line) => line.chunks.map((c) => c.text).join(''));

describe('layoutLines with CJK text (DSK-247)', () => {
  it('breaks between characters, and never opens a line with a space', () => {
    const ctx = { doc: new FallbackDoc(rawDoc(), info), textFont: 'Plain' } as unknown as PDFRenderContext;
    // Each Han character is one em: 10 units at size 10.
    expect(linesOf(ctx, '中文排版测试', 40)).toEqual(['中文排版', '测试']);
    expect(linesOf(ctx, '中文 排版', 20)).toEqual(['中文', '排版']);
  });

  it('measures behind a FallbackDoc afresh, whatever a plain document measured before', () => {
    const text = '縦書きと横書き';
    // Through a plain document, every character is 1 unit: all on one line.
    const raw = { doc: rawDoc(), textFont: 'Plain' } as unknown as PDFRenderContext;
    expect(linesOf(raw, text, 30)).toEqual([text]);
    // Behind a FallbackDoc they are an em each, so 3 to a line.
    const fallback = { doc: new FallbackDoc(rawDoc(), info), textFont: 'Plain' } as unknown as PDFRenderContext;
    expect(linesOf(fallback, text, 30)).toEqual(['縦書き', 'と横書', 'き']);
  });

  it('measures afresh behind a MeasureDoc over a FallbackDoc, as a heading’s look-ahead does', () => {
    const text = '文字組みの規則';
    const raw = { doc: rawDoc(), textFont: 'Plain' } as unknown as PDFRenderContext;
    expect(linesOf(raw, text, 30)).toEqual([text]);
    const ahead = new MeasureDoc(new FallbackDoc(rawDoc(), info));
    expect(ahead.fallbackFonts).toBe(true);
    const lookAhead = { doc: ahead, textFont: 'Plain' } as unknown as PDFRenderContext;
    expect(linesOf(lookAhead, text, 30)).toEqual(['文字組', 'みの規', '則']);
  });
});
