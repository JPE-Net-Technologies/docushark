/**
 * Equations in PDF export.
 *
 * A layout needs an equation's size before it places anything, and drawing
 * happens mid-line, where nothing can be waited for. So a layout first sets
 * every equation of its pages (`prepareEquations`), and one that draws also
 * makes their pictures, as the export does for emoji. Paper Mode lays out with
 * the same sizes, so its pages break where the PDF's do.
 *
 * LaTeX that KaTeX can't read prints as it is, in red, as the editor shows it.
 * An equation that couldn't be set or drawn (KaTeX or a font didn't load)
 * prints as its LaTeX too, and the export says so.
 */

import type { JSONContent } from '@tiptap/core';
import {
  EquationTimeout,
  PICTURE_EM,
  frameOf,
  loadPicture,
  pictureBox,
  pictureSource,
  setEquation,
  type PictureFrame,
  type SetEquation,
} from '../equationPicture';
import { checkPageBreak, pageContentHeight, type PDFRenderContext } from './context';
import { EQUATIONS } from './fallbackFonts';
import { imageToPng, rasterScale } from './images';
import { PDF_STYLE } from './style';
import {
  captionSegments,
  displaySegments,
  equationColor,
  extractSegments,
  latexOf,
  lineHeightOf,
  renderSegmentedText,
} from './text';

/** An equation as it will be printed. */
interface Use {
  node: JSONContent;
  color: string;
  /** Its text's size, in points. */
  size: number;
  /** Whether it's drawn in a line of text, so that its picture must be there first. */
  inLine: boolean;
}

const isDisplay = (node: JSONContent): boolean => node.type === 'mathBlock';
const keyOf = (node: JSONContent): string => `${isDisplay(node) ? 'D' : 'I'}${latexOf(node)}`;

/** The equations of the pages being laid out. */
export class PdfEquations {
  /** By `keyOf`: null when KaTeX can't read it, missing when it couldn't be set. */
  private readonly sets = new Map<string, SetEquation | null>();
  /** How many rows KaTeX numbered by itself (`align`) before this equation on its page, as it counts them on screen. */
  private readonly numbered = new Map<JSONContent, number>();
  private readonly pictures = new Map<string, { data: string; frame: PictureFrame }>();

  /** @param dpi pixels to the inch in the pictures, or null when only laying out */
  constructor(private readonly dpi: number | null) {}

  /** An equation, set: null when KaTeX can't read it, undefined when it couldn't be set. Its LaTeX prints instead. */
  sizeOf(node: JSONContent): SetEquation | null | undefined {
    return this.sets.get(keyOf(node));
  }

  /** Set every equation of `pages`, each page's in order. */
  async set(pages: readonly Use[][]): Promise<void> {
    const distinct = new Map(pages.flat().map(({ node }) => [keyOf(node), node]));
    let limitMs: number | undefined;
    let error: unknown;
    await inBatches([...distinct], 20, async ([key, node]) => {
      try {
        this.sets.set(key, await setEquation(latexOf(node), isDisplay(node), limitMs));
      } catch (reason) {
        error ??= reason;
        // One wait is enough: what hasn't loaded by now isn't waited for again.
        if (reason instanceof EquationTimeout) limitMs = 0;
      }
    });
    if (error) console.warn('[PDF Export] Some equations print as their LaTeX:', error);

    for (const page of pages) {
      let numbers = 0;
      for (const { node } of page) {
        this.numbered.set(node, numbers);
        numbers += this.sizeOf(node)?.numbers ?? 0;
      }
    }
  }

  /**
   * Make an equation's picture, for text of `size` points; `across` sets a
   * numbered one that many ems wide. When it can't be made, the equation has
   * no size from then on, so that its LaTeX prints.
   */
  async makePicture(node: JSONContent, color: string, size: number, across?: number): Promise<void> {
    const set = this.sizeOf(node);
    if (this.dpi === null || !set?.width) return;
    const key = this.pictureKey(node, color, across);
    if (this.pictures.has(key)) return;
    try {
      const source = pictureSource(set, color, this.numbered.get(node), across);
      const { width, height } = pictureBox(source, 0, 0, PICTURE_EM);
      const scale = rasterScale(width, height, source.pictureWidth * size * 0.352778, this.dpi, 0);
      this.pictures.set(key, { data: imageToPng(await loadPicture(source), scale), frame: frameOf(source) });
    } catch (error) {
      console.warn('[PDF Export] An equation prints as its LaTeX:', latexOf(node), error);
      this.sets.delete(keyOf(node));
    }
  }

  /** Make the pictures of the equations drawn in lines, each once, for the largest text it's in. */
  async makePictures(uses: readonly Use[]): Promise<void> {
    const largest = new Map<string, Use>();
    for (const use of uses) {
      const key = this.pictureKey(use.node, use.color);
      if (use.inLine && use.size > (largest.get(key)?.size ?? 0)) largest.set(key, use);
    }
    await inBatches([...largest.values()], 8, ({ node, color, size }) => this.makePicture(node, color, size));
  }

  /** Draw an equation with its left edge at `x` and its baseline at `y`, `em` mm to the em. */
  draw(ctx: PDFRenderContext, node: JSONContent, color: string, x: number, y: number, em: number, across?: number): void {
    if (this.dpi === null || !this.sizeOf(node)?.width) return;
    const key = this.pictureKey(node, color, across);
    const picture = this.pictures.get(key);
    if (!picture) {
      ctx.doc.noteLeftOut?.(EQUATIONS);
      return;
    }
    ctx.doc.addImage({
      imageData: picture.data,
      format: 'PNG',
      ...pictureBox(picture.frame, x, y, em),
      compression: ctx.imageCompression,
      // One copy of each picture in the file, however often it's used.
      alias: `equation:${key}`,
    });
  }

  private pictureKey(node: JSONContent, color: string, across?: number): string {
    const numbered = this.sizeOf(node)?.numbers ? this.numbered.get(node) : 0;
    return `${color} ${numbered} ${across ?? ''} ${keyOf(node)}`;
  }
}

/** Do `work` for each of `items`, `size` at a time, letting the page answer in between: a thesis holds thousands. */
async function inBatches<T>(items: readonly T[], size: number, work: (item: T) => Promise<void>): Promise<void> {
  let since = performance.now();
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map(work));
    if (performance.now() - since < 50) continue;
    await new Promise((resolve) => setTimeout(resolve));
    since = performance.now();
  }
}

/** Every equation in `node`, in order, in the colour and at the size its renderer prints it. */
function usesIn(node: JSONContent, around: number, inTable = false, out: Use[] = []): Use[] {
  if (isDisplay(node)) {
    for (const seg of displaySegments(node)) out.push({ node, color: equationColor(seg), size: around, inLine: inTable });
    return out;
  }
  const size =
    node.type === 'heading' ? PDF_STYLE.headingSizes[Number(node.attrs?.['level'])] ?? around
    : node.type === 'table' ? PDF_STYLE.tableFontSize
    : node.type === 'figcaption' ? PDF_STYLE.captionFontSize
    : around;
  const children = node.content ?? [];
  if (children.some((child) => child.type === 'mathInline')) {
    const segments = node.type === 'figcaption' ? captionSegments(node) : extractSegments(node);
    for (const seg of segments) {
      if (seg.equation) out.push({ node: seg.equation, color: equationColor(seg), size: size * seg.fontSizeScale, inLine: true });
    }
  }
  for (const child of children) usesIn(child, size, inTable || node.type === 'table', out);
  return out;
}

/**
 * Set every equation in `pages` (the prose pages' root nodes). With `dpi` (an
 * export that draws), also make the pictures of those in lines of text.
 */
export async function prepareEquations(pages: readonly JSONContent[], dpi: number | null): Promise<PdfEquations> {
  const equations = new PdfEquations(dpi);
  const uses = pages.map((page) => usesIn(page, PDF_STYLE.bodyFontSize));
  if (uses.every((page) => page.length === 0)) return equations;
  await equations.set(uses);
  if (dpi !== null) await equations.makePictures(uses.flat());
  return equations;
}

/**
 * Render an equation on its own line: centred, at the text's size, shrunk only
 * when it's wider than the text or taller than the page. Its number, if it has
 * one, goes at the text's right edge.
 */
export async function renderMathBlock(ctx: PDFRenderContext, node: JSONContent, listLevel: number): Promise<void> {
  const segments = displaySegments(node);
  if (segments.length === 0) return;
  const fontSize = PDF_STYLE.bodyFontSize;
  const color = equationColor(segments[0]!);
  const indentMm = listLevel * PDF_STYLE.listIndent;
  const startX = ctx.marginLeft + indentMm;
  const availableWidth = ctx.contentWidth - indentMm;
  const after = PDF_STYLE.mathBlockSpaceAfter;

  let em = fontSize * 0.352778;
  let across: number | undefined;
  const set = ctx.equations.sizeOf(node);
  if (set) {
    em *= Math.min(
      1,
      availableWidth / ((set.width - set.tag) * em),
      // A hair less than a page: rounding mustn't make it miss one it fills.
      (pageContentHeight(ctx) - after - 0.01) / ((set.ascent + set.depth) * em),
    );
    if (set.tag > 0) across = availableWidth / em;
    await ctx.equations.makePicture(node, color, fontSize, across);
  }
  const size = ctx.equations.sizeOf(node);
  if (!size) {
    // Its LaTeX, which `layoutLines` puts in its place.
    renderSegmentedText(ctx, segments, fontSize, 'normal', startX, availableWidth, 'center');
    ctx.y += 2;
    return;
  }

  const width = (across ?? size.width) * em;
  const height = (size.ascent + size.depth) * em;
  // None at the top of a page, which the check below may start.
  const before = (): number => (ctx.y > ctx.marginTop ? PDF_STYLE.mathBlockSpaceBefore : 0);
  checkPageBreak(ctx, before() + height + after);
  ctx.y += before();
  // `ctx.y` is the next line's baseline: the equation starts where that line's text would.
  const top = ctx.y - PDF_STYLE.lineAscent * lineHeightOf(fontSize);
  ctx.equations.draw(ctx, node, color, startX + (availableWidth - width) / 2, top + size.ascent * em, em, across);
  ctx.y += height + after;
}
