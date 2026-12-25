/**
 * Text in more than one font (DSK-247).
 *
 * A `FallbackDoc` stands in front of the document the layout draws on (a
 * jsPDF, or a `MeasureDoc`) and splits each string into runs by which font has
 * its characters: the current face where it can, else the first fallback font
 * that has them (`fallbackFonts.ts`). It measures a fallback run from the
 * fonts' generated metrics, and draws it in that font where the export loaded
 * it, leaving the space blank where it didn't.
 *
 * Text the current face can draw all of goes straight through, as before, so
 * a document in the scripts its font covers comes out byte for byte as it did.
 * So does text with characters no font here has: they come out as they always
 * did, and the export reports them (`leftOut`).
 */

import type { jsPDF, ImageOptions, TextOptionsLight } from 'jspdf';
import type { PdfDoc } from './doc';
import { FALLBACK_FONTS, isIgnorable, leftOutLabel, type FallbackFont } from './fallbackFonts';
import { wrapTokens } from './lineBreaks';
import { EMOJI_ADVANCE_EM, graphemes, isPictureEmoji, mayHaveEmoji } from './emoji';

/**
 * What a `FallbackDoc` needs to know about the face and size in use: those of
 * the jsPDF behind it, which every `setFont` and `setFontSize` reaches.
 */
export interface FaceInfo {
  /** The current face. */
  face(): { name: string; style: string };
  /** Whether the current face has `cp`. A face jsPDF doesn't parse claims everything. */
  covers(cp: number): boolean;
  /** The font size in points. */
  fontSize(): number;
  /** Points per user unit (jsPDF's `internal.scaleFactor`). */
  scaleFactor(): number;
  /** jsPDF's line height factor, for the lines of a `string[]`. */
  lineHeightFactor(): number;
}

interface PdfFont {
  fontName: string;
  fontStyle: string;
  metadata?: { cmap?: { unicode?: { codeMap?: Record<number, number> } | null } };
}

/** `FaceInfo` read from a jsPDF with the fonts registered. */
export function faceInfoOf(pdf: jsPDF): FaceInfo {
  const current = (): PdfFont => pdf.getFont() as unknown as PdfFont;
  const codeMaps = new WeakMap<PdfFont, Record<number, number> | null>();
  return {
    face() {
      const font = current();
      return { name: font.fontName, style: font.fontStyle };
    },
    covers(cp) {
      const font = current();
      let map = codeMaps.get(font);
      if (map === undefined) {
        map = font.metadata?.cmap?.unicode?.codeMap ?? null;
        codeMaps.set(font, map);
      }
      return map === null || (map[cp] ?? 0) !== 0;
    },
    fontSize: () => pdf.getFontSize(),
    scaleFactor: () => pdf.internal.scaleFactor,
    lineHeightFactor: () => pdf.getLineHeightFactor(),
  };
}

/**
 * Whether every one of `faces` (registered with `pdf`) has `cp`. Where one
 * hasn't, text in that face falls back, so the export fetches the font for it.
 */
export function coveredByFaces(pdf: jsPDF, faces: ReadonlyArray<readonly [string, string]>): (cp: number) => boolean {
  // jsPDF's types leave out getFont's name and style, which it takes.
  const fonts = pdf as unknown as { getFont(name: string, style: string): PdfFont };
  const maps = faces.map(([name, style]) => fonts.getFont(name, style).metadata?.cmap?.unicode?.codeMap ?? null);
  return (cp) => maps.every((map) => map === null || (map[cp] ?? 0) !== 0);
}

/**
 * A stretch of text drawn one way: in the current face (no `font`), in a
 * fallback font, or as emoji pictures (`emoji`).
 */
interface Run {
  text: string;
  font?: FallbackFont;
  emoji?: true;
}

/** How a character or cluster is drawn: the current face (undefined), a fallback font, or a picture. */
type Kind = FallbackFont | 'emoji' | undefined;

export interface FallbackDocOptions {
  /** The fallback fonts, in order (default `FALLBACK_FONTS`). */
  fonts?: readonly FallbackFont[];
  /** Each emoji cluster's picture, as a PNG data URL (`rasterizeEmoji`); drawing only. */
  emoji?: ReadonlyMap<string, string>;
  /** The jsPDF diagrams are drawn on as vectors (DSK-44); drawing only. */
  vectors?: jsPDF;
}

export class FallbackDoc implements PdfDoc {
  /** Widths here depend on the fallback fonts' metrics: the layout's width cache keys on it. */
  readonly fallbackFonts = true;
  /** What drawing left out, by label, with a count of characters. */
  private readonly missing = new Map<string, number>();

  /**
   * @param loaded the fallback families registered with `inner` (only drawing
   *   needs them; a `MeasureDoc` has none).
   */
  private readonly fonts: readonly FallbackFont[];
  private readonly emoji: ReadonlyMap<string, string>;
  readonly vectors?: jsPDF;

  constructor(
    private readonly inner: PdfDoc,
    private readonly info: FaceInfo,
    private readonly loaded: ReadonlySet<string> = new Set(),
    options: FallbackDocOptions = {},
  ) {
    this.fonts = options.fonts ?? FALLBACK_FONTS;
    this.emoji = options.emoji ?? new Map();
    if (options.vectors) this.vectors = options.vectors;
  }

  get measuring(): boolean {
    return this.inner.measuring === true;
  }

  /** What drawing left out, by label (`leftOutLabel`, or a font's label), most first. */
  leftOut(): string[] {
    return [...this.missing.entries()].sort((a, b) => b[1] - a[1]).map(([label]) => label);
  }

  noteLeftOut(label: string): void {
    this.count(label, 1);
  }

  // ─── Fonts and metrics ────────────────────────────────────────────────────

  setFont(fontName: string, fontStyle?: string): unknown {
    return this.inner.setFont(fontName, fontStyle);
  }

  setFontSize(size: number): unknown {
    return this.inner.setFontSize(size);
  }

  getTextWidth(text: string): number {
    const runs = this.runs(text);
    if (!runs) return this.inner.getTextWidth(text);
    let width = 0;
    for (const run of runs) width += this.widthOf(run);
    return width;
  }

  splitTextToSize(text: string, maxLength: number): string[] {
    if (!this.runs(text)) return this.inner.splitTextToSize(text, maxLength);
    return text.split(/\r?\n/).flatMap((paragraph) => wrapTokens(paragraph, maxLength, (s) => this.getTextWidth(s)));
  }

  /**
   * `text` split by font, or null when the current face draws all of it, or
   * no fallback font has any of what it can't.
   */
  private runs(text: string): Run[] | null {
    if (mayHaveEmoji(text)) return this.clusterRuns(text);
    let runs: Run[] | null = null;
    let start = 0;
    let current: FallbackFont | undefined;
    let i = 0;
    for (const ch of text) {
      const font = this.fontFor(ch.codePointAt(0)!);
      if (font !== current) {
        if (!runs) runs = [];
        if (i > start) runs.push({ text: text.slice(start, i), ...(current && { font: current }) });
        start = i;
        current = font;
      }
      i += ch.length;
    }
    if (!runs) return null;
    if (i > start) runs.push({ text: text.slice(start, i), ...(current && { font: current }) });
    return runs;
  }

  /**
   * `runs` for text that may hold emoji: split by what a reader sees as one
   * character, so an emoji with its joiners and modifiers stays whole.
   */
  private clusterRuns(text: string): Run[] | null {
    const covered = (cp: number): boolean =>
      this.info.covers(cp) || this.fonts.some((font) => font.widthOf(cp) !== undefined);
    const runs: Run[] = [];
    let special = false;
    let current: Kind = undefined;
    let buffer = '';
    const flush = (): void => {
      if (buffer === '') return;
      runs.push({ text: buffer, ...(current === 'emoji' ? { emoji: true as const } : current ? { font: current } : {}) });
      buffer = '';
    };
    for (const cluster of graphemes(text)) {
      const kind: Kind = isPictureEmoji(cluster, covered) ? 'emoji' : this.fontFor(cluster.codePointAt(0)!);
      if (kind !== undefined) special = true;
      if (kind !== current) {
        flush();
        current = kind;
      }
      buffer += cluster;
    }
    flush();
    return special ? runs : null;
  }

  /** The fallback font for `cp`, or undefined to draw it in the current face. */
  private fontFor(cp: number): FallbackFont | undefined {
    if (cp < 0x0370 || isIgnorable(cp) || this.info.covers(cp)) return undefined;
    return this.fonts.find((font) => font.widthOf(cp) !== undefined);
  }

  private widthOf(run: Run): number {
    if (run.emoji) {
      return (graphemes(run.text).length * EMOJI_ADVANCE_EM * this.info.fontSize()) / this.info.scaleFactor();
    }
    const font = run.font;
    if (!font) return this.inner.getTextWidth(run.text);
    let thousandths = 0;
    for (const ch of run.text) thousandths += font.widthOf(ch.codePointAt(0)!) ?? 0;
    return ((thousandths / 1000) * this.info.fontSize()) / this.info.scaleFactor();
  }

  // ─── Drawing ──────────────────────────────────────────────────────────────

  text(text: string | string[], x: number, y: number, options?: TextOptionsLight): unknown {
    if (Array.isArray(text)) {
      if (text.every((line) => !this.runs(line))) {
        for (const line of text) this.noteMissing(line);
        return this.inner.text(text, x, y, options);
      }
      // jsPDF's own spacing for the lines of an array.
      const step = (this.info.fontSize() * this.info.lineHeightFactor()) / this.info.scaleFactor();
      text.forEach((line, i) => this.text(line, x, y + i * step, options));
      return this;
    }

    const runs = this.runs(text);
    if (!runs) {
      this.noteMissing(text);
      return this.inner.text(text, x, y, options);
    }

    const widths = runs.map((run) => this.widthOf(run));
    const total = widths.reduce((a, b) => a + b, 0);
    const { align, ...rest } = options ?? {};
    const face = this.info.face();
    let cursor = align === 'center' ? x - total / 2 : align === 'right' ? x - total : x;
    runs.forEach((run, i) => {
      const font = run.font;
      if (run.emoji) {
        this.drawEmoji(run.text, cursor, y);
      } else if (!font) {
        this.noteMissing(run.text);
        this.inner.text(run.text, cursor, y, rest);
      } else if (this.loaded.has(font.family)) {
        this.inner.setFont(font.family, 'normal');
        this.inner.text(run.text, cursor, y, rest);
        this.inner.setFont(face.name, face.style);
      } else {
        // Its font didn't load: keep the space, so the rest stays where it was laid out.
        this.count(font.label, [...run.text].length);
      }
      cursor += widths[i]!;
    });
    return this;
  }

  /**
   * Draw each emoji of `text` as its picture, one em square, centred in its
   * advance and sitting on the baseline as a glyph would. One without a
   * picture (no canvas to make it) keeps its space and is reported.
   */
  private drawEmoji(text: string, x: number, baseline: number): void {
    const em = this.info.fontSize() / this.info.scaleFactor();
    const advance = em * EMOJI_ADVANCE_EM;
    graphemes(text).forEach((cluster, i) => {
      const picture = this.emoji.get(cluster);
      if (!picture) {
        this.count('emoji', 1);
        return;
      }
      this.inner.addImage({
        imageData: picture,
        format: 'PNG',
        x: x + i * advance + (advance - em) / 2,
        y: baseline - em * 0.8,
        width: em,
        height: em,
        // One copy of each emoji's picture in the file, however often it's used.
        alias: `emoji:${cluster}`,
      });
    });
  }

  /** Record the characters of `text` the current face can't draw and no fallback font has. */
  private noteMissing(text: string): void {
    if (this.inner.measuring) return;
    for (const ch of text) {
      const cp = ch.codePointAt(0)!;
      if (cp < 0x0370 || isIgnorable(cp) || this.info.covers(cp)) continue;
      if (this.fonts.some((font) => font.widthOf(cp) !== undefined)) continue;
      this.count(leftOutLabel(cp), 1);
    }
  }

  private count(label: string, n: number): void {
    if (this.inner.measuring) return;
    this.missing.set(label, (this.missing.get(label) ?? 0) + n);
  }

  // ─── Everything else goes straight through ────────────────────────────────

  addPage(): unknown {
    return this.inner.addPage();
  }

  setPage(pageNumber: number): unknown {
    return this.inner.setPage(pageNumber);
  }

  getNumberOfPages(): number {
    return this.inner.getNumberOfPages();
  }

  setTextColor(ch1: string | number, ch2?: number, ch3?: number): unknown {
    return this.inner.setTextColor(ch1, ch2, ch3);
  }

  setFillColor(ch1: string | number, ch2?: number, ch3?: number): unknown {
    return this.inner.setFillColor(ch1, ch2, ch3);
  }

  setDrawColor(ch1: string | number, ch2?: number, ch3?: number): unknown {
    return this.inner.setDrawColor(ch1, ch2, ch3);
  }

  setLineWidth(width: number): unknown {
    return this.inner.setLineWidth(width);
  }

  rect(x: number, y: number, w: number, h: number, style?: string | null): unknown {
    return this.inner.rect(x, y, w, h, style);
  }

  line(x1: number, y1: number, x2: number, y2: number, style?: string | null): unknown {
    return this.inner.line(x1, y1, x2, y2, style);
  }

  circle(x: number, y: number, r: number, style?: string | null): unknown {
    return this.inner.circle(x, y, r, style);
  }

  addImage(options: ImageOptions): unknown {
    return this.inner.addImage(options);
  }

  link(x: number, y: number, w: number, h: number, options: { url: string } | { pageNumber: number }): unknown {
    return this.inner.link(x, y, w, h, options);
  }
}
