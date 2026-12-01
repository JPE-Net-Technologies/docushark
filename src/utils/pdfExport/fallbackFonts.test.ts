import { describe, it, expect, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { jsPDF } from 'jspdf';
import { setFontBytesSource } from '../../fonts/fontLoader';
import {
  FALLBACK_FONTS,
  collectStrings,
  fallbackFontFor,
  fallbackFontsNeeded,
  isIgnorable,
  leftOutLabel,
  leftOutNotice,
  registerFallbackFonts,
} from './fallbackFonts';

const cp = (ch: string): number => ch.codePointAt(0)!;
const families = (fonts: ReadonlyArray<{ family: string }>): string[] => fonts.map((font) => font.family);

describe('fallback fonts (DSK-247)', () => {
  it('falls back to Noto Sans SC for Chinese and Japanese, and Noto Sans KR for Korean', () => {
    expect(families(FALLBACK_FONTS)).toEqual(['NotoSansSC', 'NotoSansKR']);
    expect(fallbackFontFor(cp('中'))?.family).toBe('NotoSansSC');
    expect(fallbackFontFor(cp('の'))?.family).toBe('NotoSansSC');
    expect(fallbackFontFor(cp('カ'))?.family).toBe('NotoSansSC');
    expect(fallbackFontFor(cp('한'))?.family).toBe('NotoSansKR');
  });

  it('has nothing for emoji or the scripts it leaves for later', () => {
    for (const ch of ['😀', 'ع', 'ש', 'क', 'ก']) expect(fallbackFontFor(cp(ch)), ch).toBeUndefined();
  });

  it('measures from the generated table: a Han character is one em', () => {
    const sc = FALLBACK_FONTS[0]!;
    expect(sc.widthOf(cp('中'))).toBe(1000);
    expect(sc.widthOf(cp('한'))).toBeUndefined();
    expect(FALLBACK_FONTS[1]!.widthOf(cp('中')), 'KR keeps only what SC lacks').toBeUndefined();
  });

  it('fetches a font only for text that needs it', () => {
    const coveredByInter = (c: number): boolean => c < 0x2e80;
    expect(fallbackFontsNeeded(['Plain English, Ελληνικά, Кириллица'], coveredByInter)).toEqual([]);
    expect(fallbackFontsNeeded(['Emoji 😀 and Arabic عربي'], coveredByInter), 'nothing could draw them').toEqual([]);
    expect(families(fallbackFontsNeeded(['中文'], coveredByInter))).toEqual(['NotoSansSC']);
    expect(families(fallbackFontsNeeded(['한국어'], coveredByInter))).toEqual(['NotoSansKR']);
    expect(families(fallbackFontsNeeded(['한국어', '日本語'], coveredByInter))).toEqual(['NotoSansSC', 'NotoSansKR']);
  });

  it('fetches nothing for a character every face already has', () => {
    expect(fallbackFontsNeeded(['中文'], () => true)).toEqual([]);
  });

  it('registers the fonts that load, and leaves out one that doesn’t', async () => {
    // As src/test/setup.ts reads fonts, but with Korean's failing, as offline.
    const fromDisk = async (url: string): Promise<ArrayBuffer> => {
      const bytes = await readFile(path.join(process.cwd(), url.replace(/^\//, '').replace(/\?.*$/, '')));
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    };
    setFontBytesSource(async (url) => {
      if (url.includes('NotoSansKR')) throw new Error('offline');
      return fromDisk(url);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const loaded = await registerFallbackFonts(new jsPDF({ unit: 'mm' }), FALLBACK_FONTS);
      expect([...loaded]).toEqual(['NotoSansSC']);
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
      setFontBytesSource(fromDisk);
    }
  }, 30_000);

  it('gathers every string the export may draw, however deep', () => {
    expect(collectStrings({ a: 'x', b: [{ c: 'y' }, 3, null], d: { e: 'z' } })).toEqual(['x', 'y', 'z']);
  });

  it('never counts a joiner or a variation selector as text', () => {
    for (const c of [0x200d, 0xfe0f, 0x200b, 0x0009, 0xfeff]) expect(isIgnorable(c)).toBe(true);
    expect(isIgnorable(cp('中'))).toBe(false);
  });

  it('names what it leaves out by script', () => {
    expect(leftOutLabel(cp('😀'))).toBe('emoji');
    expect(leftOutLabel(cp('ع'))).toBe('Arabic text');
    expect(leftOutLabel(cp('ש'))).toBe('Hebrew text');
    expect(leftOutLabel(cp('क'))).toBe('text in Indic scripts');
    expect(leftOutLabel(cp('ก'))).toBe('Thai text');
    expect(leftOutLabel(0x20000)).toBe('rare Chinese characters');
  });

  it('words the export notice, and says when the cause may pass', () => {
    expect(leftOutNotice([])).toBeNull();
    expect(leftOutNotice(['emoji'])).toEqual({
      message: "This PDF leaves out emoji, which PDF exports can't include yet.",
      temporary: false,
    });
    expect(leftOutNotice(['emoji', 'Arabic text', 'Thai text'])?.message).toBe(
      "This PDF leaves out emoji, Arabic text and Thai text, which PDF exports can't include yet.",
    );
    expect(leftOutNotice(['Korean text'])).toEqual({
      message: "This PDF leaves out Korean text: its font couldn't be downloaded. Export again when you're online.",
      temporary: true,
    });
    expect(leftOutNotice(['Chinese and Japanese text', 'emoji'])).toEqual({
      message:
        "This PDF leaves out Chinese and Japanese text: its font couldn't be downloaded. Export again when you're online." +
        " It also leaves out emoji, which PDF exports can't include yet.",
      temporary: true,
    });
  });
});
