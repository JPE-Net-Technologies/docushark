/**
 * Fonts for the text a document's font can't draw (DSK-247).
 *
 * The document fonts cover Latin, Greek and Cyrillic. Chinese and Japanese
 * text falls back to Noto Sans SC, which has the Han characters and kana, and
 * Korean to Noto Sans KR. Each font comes into an export only when its text
 * does: the files run to megabytes, so they're fetched when an export needs
 * them, never precached, and the service worker keeps them once fetched.
 *
 * Measuring never needs the files. `fallbackMetrics.json`, generated from the
 * fonts with jsPDF's own parser, gives each character's width exactly as jsPDF
 * would measure it, so a layout (the export's, and Paper Mode's, which runs
 * the same layout) comes out the same whether or not a font has loaded. Only
 * drawing waits on the file.
 *
 * jsPDF can't draw a character outside the Basic Multilingual Plane, whatever
 * the font: it reads only BMP cmaps and encodes text 16 bits at a time. Most
 * emoji are out there, so they and anything else no font here has are left
 * out of the PDF, and the export says which kinds of text it left out.
 */

import type { jsPDF } from 'jspdf';
import scTtf from '../../assets/fonts/noto-sans-sc/NotoSansSC-Regular.ttf?url';
import krTtf from '../../assets/fonts/noto-sans-kr/NotoSansKR-Regular.ttf?url';
import metrics from './fallbackMetrics.json';
import { loadFontBytes } from '../../fonts/fontLoader';
import { base64Of } from './fonts';

export interface FallbackFont {
  /** The jsPDF family it's registered under; it has one face, `normal`. */
  readonly family: string;
  /** Where its TTF is fetched from. */
  readonly url: string;
  /** What the export notice calls its text when the font couldn't be loaded. */
  readonly label: string;
  /** The width of `cp` in thousandths of the font size, or undefined when the font hasn't it. */
  widthOf(cp: number): number | undefined;
}

const FONT_FILES: Readonly<Record<string, { url: string; label: string }>> = {
  NotoSansSC: { url: scTtf, label: 'Chinese and Japanese text' },
  NotoSansKR: { url: krTtf, label: 'Korean text' },
};

/** A font's characters, as `[first, count, width, ...]` runs (see the generator). */
class RunTable {
  constructor(private readonly runs: readonly number[]) {}

  widthOf(cp: number): number | undefined {
    let lo = 0;
    let hi = this.runs.length / 3 - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const first = this.runs[mid * 3]!;
      if (cp < first) hi = mid - 1;
      else if (cp >= first + this.runs[mid * 3 + 1]!) lo = mid + 1;
      else return this.runs[mid * 3 + 2]!;
    }
    return undefined;
  }
}

/** The fallback fonts, in the order text falls back to them. */
export const FALLBACK_FONTS: readonly FallbackFont[] = metrics.fonts.map((font) => {
  const file = FONT_FILES[font.family];
  if (!file) throw new Error(`fallbackMetrics.json names ${font.family}, which has no font file`);
  const table = new RunTable(font.runs);
  return { family: font.family, url: file.url, label: file.label, widthOf: (cp: number) => table.widthOf(cp) };
});

/** The first fallback font that has `cp`, if any. */
export function fallbackFontFor(cp: number, fonts: readonly FallbackFont[] = FALLBACK_FONTS): FallbackFont | undefined {
  return fonts.find((font) => font.widthOf(cp) !== undefined);
}

/**
 * Control and formatting characters (joiners, variation selectors, direction
 * marks). They draw nothing, so they never switch fonts and are never
 * reported as left out.
 */
export function isIgnorable(cp: number): boolean {
  return (
    cp < 0x20 ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0xad ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x2028 && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff ||
    (cp >= 0xe0000 && cp <= 0xe01ef)
  );
}

/**
 * What the export notice calls a character no font has: its script, where
 * people will recognise the name.
 */
export function leftOutLabel(cp: number): string {
  if ((cp >= 0x0590 && cp <= 0x05ff) || (cp >= 0xfb1d && cp <= 0xfb4f)) return 'Hebrew text';
  if (
    (cp >= 0x0600 && cp <= 0x06ff) ||
    (cp >= 0x0750 && cp <= 0x077f) ||
    (cp >= 0x08a0 && cp <= 0x08ff) ||
    (cp >= 0xfb50 && cp <= 0xfdff) ||
    (cp >= 0xfe70 && cp <= 0xfefe)
  ) {
    return 'Arabic text';
  }
  if (cp >= 0x0900 && cp <= 0x0dff) return 'text in Indic scripts';
  if (cp >= 0x0e00 && cp <= 0x0e7f) return 'Thai text';
  if ((cp >= 0x1f000 && cp <= 0x1faff) || (cp >= 0x2600 && cp <= 0x27bf)) return 'emoji';
  if (cp >= 0x20000 && cp <= 0x3ffff) return 'rare Chinese characters';
  return 'some other characters';
}

/** "a", "a and b", "a, b and c". */
function listOf(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** The label for equations that print as their LaTeX because what draws them didn't load. */
export const EQUATIONS = 'equations';

/**
 * The export's notice for what its PDF left out (`FallbackDoc.leftOut`), or
 * null when it left nothing out. A fallback font that didn't load is a matter
 * of being online, so `temporary`, and so are equations; the rest, exports
 * can't draw yet.
 */
export function leftOutNotice(
  leftOut: readonly string[],
  fonts: readonly FallbackFont[] = FALLBACK_FONTS,
): { message: string; temporary: boolean } | null {
  const fontLabels = new Set(fonts.map((font) => font.label));
  const unloaded = leftOut.filter((label) => fontLabels.has(label));
  const equations = leftOut.includes(EQUATIONS);
  const unsupported = leftOut.filter((label) => !fontLabels.has(label) && label !== EQUATIONS);
  const parts: string[] = [];
  if (unloaded.length > 0) {
    const its = unloaded.length === 1 ? 'its font' : 'their fonts';
    parts.push(`This PDF leaves out ${listOf(unloaded)}: ${its} couldn't be downloaded. Export again when you're online.`);
  }
  if (unsupported.length > 0) {
    parts.push(`${unloaded.length > 0 ? 'It also leaves' : 'This PDF leaves'} out ${listOf(unsupported)}, which PDF exports can't include yet.`);
  }
  if (equations) {
    parts.push(`${parts.length > 0 ? 'It also shows' : 'This PDF shows'} equations as LaTeX: their fonts couldn't be downloaded. Export again when you're online.`);
  }
  return parts.length > 0 ? { message: parts.join(' '), temporary: unloaded.length > 0 || equations } : null;
}

/**
 * Every string in `value`, however deep: what an export may draw, gathered
 * before it fetches fonts. It can name more than gets drawn (an attribute,
 * say), which at worst fetches a font the export didn't need.
 */
export function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out);
  else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) collectStrings(item, out);
  }
  return out;
}

/**
 * The fallback fonts `strings` need: those that have a character some face
 * in `covered` lacks. `covered(cp)` is true when every face the export draws
 * with has `cp`.
 */
export function fallbackFontsNeeded(
  strings: readonly string[],
  covered: (cp: number) => boolean,
  fonts: readonly FallbackFont[] = FALLBACK_FONTS,
): FallbackFont[] {
  const needed = new Set<FallbackFont>();
  const seen = new Set<number>();
  for (const text of strings) {
    for (const ch of text) {
      const cp = ch.codePointAt(0)!;
      if (cp < 0x0370 || seen.has(cp)) continue;
      seen.add(cp);
      if (isIgnorable(cp) || covered(cp)) continue;
      const font = fallbackFontFor(cp, fonts);
      if (font) needed.add(font);
    }
    if (needed.size === fonts.length) break;
  }
  return fonts.filter((font) => needed.has(font));
}

/**
 * Fetch `fonts` and register each with `doc` under its family, `normal` face.
 * Returns the families registered: a font that won't load (offline, say) is
 * left out, and the export leaves its text out and says so.
 */
export async function registerFallbackFonts(doc: jsPDF, fonts: readonly FallbackFont[]): Promise<Set<string>> {
  const loaded = new Set<string>();
  const files = await Promise.all(
    fonts.map(async (font) => {
      try {
        return { font, base64: base64Of(new Uint8Array(await loadFontBytes(font.url))) };
      } catch (err) {
        console.warn(`[pdf] fallback font ${font.family} didn't load; its text is left out`, err);
        return null;
      }
    }),
  );
  for (const file of files) {
    if (!file) continue;
    const name = `${file.font.family}.ttf`;
    doc.addFileToVFS(name, file.base64);
    doc.addFont(name, file.font.family, 'normal');
    loaded.add(file.font.family);
  }
  return loaded;
}
