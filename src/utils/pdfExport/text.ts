/**
 * Text layout for PDF export: inline segments with their marks, colour parsing,
 * measuring, word breaking, and drawing wrapped, styled text.
 */

import type { JSONContent } from '@tiptap/core';
import { PDF_FONT_MONO } from './fonts';
import { formatFileSize } from '../byteSize';
import { parseHeadingHref } from '../headingLinks';
import { NAMED_COLORS } from '../color';
import { KATEX_SETTINGS } from '../equationPicture';
import { checkPageBreak, pageContentHeight, type PDFRenderContext, type TextSegment } from './context';
import { EQUATIONS } from './fallbackFonts';
import { type BreakAt, type InlinePosition, withBlockId } from './pager';
import { PDF_STYLE } from './style';
import { breakOversizedWord, breakTokens, breaksBesideEquation } from './lineBreaks';

export { breakOversizedWord } from './lineBreaks';

const LINK_BLUE: [number, number, number] = [37, 99, 235];

/**
 * Extract styled text segments from a node's content.
 * Walks inline children and collects marks (bold, italic, color, etc).
 */
/** Exported for unit testing — builds inline TextSegments from a block node. */
export function extractSegments(node: JSONContent): TextSegment[] {
  const segments: TextSegment[] = [];
  if (!node.content) return segments;

  for (let source = 0; source < node.content.length; source++) {
    const child = node.content[source]!;
    if (child.type === 'text' || child.type === 'mathInline') {
      const equation = child.type === 'mathInline';
      const marks = child.marks || [];
      const seg: TextSegment = {
        source,
        text: equation ? latexText(child) : child.text || '',
        bold: marks.some((m) => m.type === 'bold'),
        italic: marks.some((m) => m.type === 'italic'),
        underline: marks.some((m) => m.type === 'underline'),
        strike: marks.some((m) => m.type === 'strike'),
        code: marks.some((m) => m.type === 'code'),
        color: null,
        highlight: null,
        fontSizeScale: 1,
        yOffset: 0,
      };

      const colorMark = marks.find((m) => m.type === 'textStyle');
      if (colorMark?.attrs?.['color']) {
        seg.color = colorMark.attrs['color'] as string;
      }

      const highlightMark = marks.find((m) => m.type === 'highlight');
      if (highlightMark?.attrs?.['color']) {
        seg.highlight = highlightMark.attrs['color'] as string;
      }

      if (marks.some((m) => m.type === 'superscript')) {
        seg.fontSizeScale = 0.7;
        seg.yOffset = -1.5;
      } else if (marks.some((m) => m.type === 'subscript')) {
        seg.fontSizeScale = 0.7;
        seg.yOffset = 1.5;
      }

      const linkMark = marks.find((m) => m.type === 'link');
      if (linkMark?.attrs?.['href']) {
        seg.link = linkMark.attrs['href'] as string;
      }

      if (equation) {
        if (!seg.text) continue;
        seg.equation = child;
      }
      segments.push(seg);
    } else if (child.type === 'hardBreak') {
      segments.push({
        source,
        text: '\n',
        bold: false, italic: false, underline: false, strike: false, code: false,
        color: null, highlight: null, fontSizeScale: 1, yOffset: 0,
      });
    } else if (child.type === 'citationInline') {
      // Inline citation: render the cached formatted label (JP-89). Empty when a
      // doc was never opened in the editor (no label cached yet) — skip then.
      const label = (child.attrs?.['label'] as string | undefined) || '';
      if (label) {
        segments.push({
          source,
          text: label,
          bold: false, italic: false, underline: false, strike: false, code: false,
          color: null, highlight: null, fontSizeScale: 1, yOffset: 0,
        });
      }
    } else if (child.type === 'fieldRef') {
      // Inline field: render the cached resolved value (Phase 3). Empty when a
      // doc was never opened in the editor (no label cached) — skip then.
      const label = (child.attrs?.['label'] as string | undefined) || '';
      if (label) {
        segments.push({
          source,
          text: label,
          bold: false, italic: false, underline: false, strike: false, code: false,
          color: null, highlight: null, fontSizeScale: 1, yOffset: 0,
        });
      }
    } else if (child.type === 'fileRef') {
      // Inline file chip (JP-495). A PDF can't carry the attachment, but it must
      // not silently drop the fact that one is referenced — a reader of the
      // export would have no idea a file was ever there. Name + size is the
      // honest static rendering, matching how the other inline atoms degrade.
      const name = (child.attrs?.['fileName'] as string | undefined) || 'Attachment';
      const rawSize = Number(child.attrs?.['fileSize'] ?? 0);
      const size = Number.isFinite(rawSize) && rawSize > 0 ? ` (${formatFileSize(rawSize)})` : '';
      segments.push({
        source,
        text: `${name}${size}`,
        bold: false, italic: true, underline: false, strike: false, code: false,
        color: null, highlight: null, fontSizeScale: 1, yOffset: 0,
      });
    }
    // Skip other non-text inline nodes
  }

  return segments;
}

/** An equation's LaTeX as KaTeX reads it. */
export function latexOf(node: JSONContent): string {
  const latex = node.attrs?.['latex'] as unknown;
  return typeof latex === 'string' ? latex : '';
}

/** An equation's LaTeX as text: on one line, and '' when there's nothing to print. */
export function latexText(node: JSONContent): string {
  return latexOf(node).replace(/\s+/g, ' ').trim();
}

/** An equation on its own line, as a segment; none when it's empty. */
export function displaySegments(node: JSONContent): TextSegment[] {
  const text = latexText(node);
  if (!text) return [];
  return [{
    text, equation: node,
    bold: false, italic: false, underline: false, strike: false, code: false,
    color: null, highlight: null, fontSizeScale: 1, yOffset: 0,
  }];
}

/** A caption's segments, in the caption's grey where they have no colour of their own. */
export function captionSegments(node: JSONContent): TextSegment[] {
  return extractSegments(node).map((seg) => (seg.color || seg.link ? seg : { ...seg, color: PDF_STYLE.captionColor }));
}

/** The colour an equation is printed in: its text's, as CSS. */
export function equationColor(seg: TextSegment): string {
  const [r, g, b] = (seg.color ? parseColor(seg.color) : seg.link ? LINK_BLUE : null) ?? [0, 0, 0];
  return `rgb(${r}, ${g}, ${b})`;
}

/**
 * Parse a CSS color string into [r, g, b].
 * Handles: #rgb, #rrggbb, rgb(r,g,b), rgba(r,g,b,a), and common named colors.
 * Returns null for unparseable values.
 */
export function parseColor(color: string): [number, number, number] | null {
  const trimmed = color.trim();

  // #rrggbb or #rgb
  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    if (hex.length === 3 && /^[0-9a-fA-F]{3}$/.test(hex)) {
      const r = parseInt(hex[0]! + hex[0]!, 16);
      const g = parseInt(hex[1]! + hex[1]!, 16);
      const b = parseInt(hex[2]! + hex[2]!, 16);
      return [r, g, b];
    }
    if (hex.length === 6 && /^[0-9a-fA-F]{6}$/.test(hex)) {
      const r = parseInt(hex.substring(0, 2), 16);
      const g = parseInt(hex.substring(2, 4), 16);
      const b = parseInt(hex.substring(4, 6), 16);
      return [r, g, b];
    }
    return null;
  }

  // rgb(r, g, b) or rgba(r, g, b, a)
  const rgbMatch = trimmed.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/);
  if (rgbMatch) {
    return [
      Math.min(255, parseInt(rgbMatch[1]!, 10)),
      Math.min(255, parseInt(rgbMatch[2]!, 10)),
      Math.min(255, parseInt(rgbMatch[3]!, 10)),
    ];
  }

  // Named CSS colors — shared with the editor's color input so the two
  // grammars cannot drift (see utils/color.ts NAMED_COLORS).
  const named = NAMED_COLORS[trimmed.toLowerCase()];
  if (named) return [named.r, named.g, named.b];

  return null;
}

/**
 * Measure a text string's width in mm after applying a segment's font style.
 * The `text` parameter is the actual string to measure (e.g. a single word),
 * while `seg` provides the font styling (bold, italic, code, size scale).
 */
function measureTextWidth(ctx: PDFRenderContext, seg: TextSegment, text: string, fontSize: number, defaultStyle: string): number {
  const { name, style } = segmentFont(ctx, seg, defaultStyle);
  // Text in a fallback font measures differently behind a FallbackDoc (DSK-247).
  const fallback = ctx.doc.fallbackFonts ? 'f' : '';
  const key = `${name}\u0000${style}\u0000${fontSize * seg.fontSizeScale}\u0000${fallback}\u0000${text}`;
  const cached = widthCache.get(key);
  if (cached !== undefined) return cached;
  applySegmentFont(ctx, seg, fontSize, defaultStyle);
  const width = ctx.doc.getTextWidth(text);
  if (widthCache.size >= WIDTH_CACHE_LIMIT) widthCache.clear();
  widthCache.set(key, width);
  return width;
}

/**
 * Measured widths, by font, style, size and text (DSK-252). A width depends on
 * nothing else, and a layout measures the same words over and over, so the
 * export and every re-layout share it. Cleared when it gets large.
 */
const widthCache = new Map<string, number>();
const WIDTH_CACHE_LIMIT = 50_000;

/** The font a segment is set in: its family name and style. */
function segmentFont(ctx: PDFRenderContext, seg: TextSegment, defaultStyle: string): { name: string; style: string } {
  if (seg.code) return { name: PDF_FONT_MONO, style: 'normal' };
  let style = defaultStyle;
  if (seg.bold && seg.italic) style = 'bolditalic';
  else if (seg.bold) style = 'bold';
  else if (seg.italic) style = 'italic';
  return { name: ctx.textFont, style };
}

/**
 * Apply a segment's font style to jsPDF.
 */
function applySegmentFont(ctx: PDFRenderContext, seg: TextSegment, fontSize: number, defaultStyle: string): void {
  ctx.doc.setFontSize(fontSize * seg.fontSizeScale);
  const { name, style } = segmentFont(ctx, seg, defaultStyle);
  ctx.doc.setFont(name, style);
}

/**
 * Whether two words are drawn alike, so they can go out as one text run.
 * Linked words stay separate: each keeps its own link area, as before.
 */
function sameRunStyle(a: TextSegment, b: TextSegment): boolean {
  return a.link === undefined && b.link === undefined
    && a.bold === b.bold && a.italic === b.italic && a.code === b.code
    && a.underline === b.underline && a.strike === b.strike
    && a.color === b.color && a.highlight === b.highlight
    && a.fontSizeScale === b.fontSizeScale && a.yOffset === b.yOffset;
}

/**
 * Render styled text segments with word-wrapping, alignment, and inline marks.
 * Handles bold, italic, underline, strikethrough, color, highlight, code,
 * subscript, superscript, and text alignment.
 */
export function renderSegmentedText(
  ctx: PDFRenderContext,
  segments: TextSegment[],
  fontSize: number,
  defaultStyle: string,
  startX: number,
  availableWidth: number,
  textAlign: string,
  lineAt: (line: number, inline: InlinePosition | undefined) => BreakAt = blockLineAt(ctx)
): void {
  if (segments.length === 0) {
    ctx.y += fontSize * 0.352778 * PDF_STYLE.lineHeight;
    return;
  }
  const lines = layoutLines(ctx, segments, fontSize, defaultStyle, availableWidth);
  drawLines(ctx, lines, fontSize, defaultStyle, startX, availableWidth, textAlign, lineAt);
}

/** An equation in a line, at the size it's printed: in mm, from its baseline. */
interface LineEquation {
  node: JSONContent;
  em: number;
  width: number;
  ascent: number;
  depth: number;
}

/** A word (or a run of spaces, or an equation) of a laid-out line, and where in its segment it starts. */
interface WordChunk { text: string; seg: TextSegment; offset: number; equation?: LineEquation; }

/** One laid-out line: its words, its width, and the room its equations need above and below a line of text. */
export interface TextLine { chunks: WordChunk[]; width: number; above: number; below: number; }

/** The height of one line of text at `fontSize` (pt), in mm. */
export function lineHeightOf(fontSize: number): number {
  return fontSize * 0.352778 * PDF_STYLE.lineHeight;
}

/** The height of `lines`, or of those from `from` to `to`, in mm. */
export function heightOfLines(lines: readonly TextLine[], fontSize: number, from = 0, to = lines.length): number {
  let extra = 0;
  for (let i = from; i < to; i++) extra += lines[i]!.above + lines[i]!.below;
  return (to - from) * lineHeightOf(fontSize) + extra;
}

/**
 * `segments` with their LaTeX in place of the equations that can't be drawn:
 * in red when KaTeX can't read it, as the editor shows it, and reported when
 * what draws it didn't load.
 */
function withSources(ctx: PDFRenderContext, segments: TextSegment[]): TextSegment[] {
  if (!segments.some((seg) => seg.equation)) return segments;
  return segments.map((seg) => {
    const { equation, ...source } = seg;
    const size = equation && ctx.equations.sizeOf(equation);
    if (!equation || size) return seg;
    if (size === null) return { ...source, color: KATEX_SETTINGS.errorColor };
    ctx.doc.noteLeftOut?.(EQUATIONS);
    return source;
  });
}

/** An equation at its text's size, shrunk only if it's wider than the line or taller than half a page. */
function inLine(ctx: PDFRenderContext, node: JSONContent, seg: TextSegment, fontSize: number, availableWidth: number): LineEquation {
  const size = ctx.equations.sizeOf(node)!;
  const em = fontSize * seg.fontSizeScale * 0.352778;
  const height = (size.ascent + size.depth) * em;
  const scale = Math.min(1, Math.max(1, availableWidth) / (size.width * em), pageContentHeight(ctx) / 2 / height);
  return { node, em: em * scale, width: size.width * em * scale, ascent: size.ascent * em * scale, depth: size.depth * em * scale };
}

/** The room a line of `chunks` needs above and below a line of text, for its equations to keep `clear` mm from what's there. */
export function roomFor(chunks: WordChunk[], fontSize: number, clear = 0): { above: number; below: number } {
  let above = 0;
  let below = 0;
  for (const { equation, seg } of chunks) {
    if (!equation) continue;
    const space = clear + (equation.node.type === 'mathBlock' ? PDF_STYLE.mathClearance : 0);
    above = Math.max(above, space + equation.ascent - seg.yOffset - PDF_STYLE.lineAscent * lineHeightOf(fontSize));
    below = Math.max(below, space + equation.depth + seg.yOffset - PDF_STYLE.lineDescent * lineHeightOf(fontSize));
  }
  return { above, below };
}

/** Whether a line may break between two neighbouring words. */
function mayBreakBetween(a: WordChunk, b: WordChunk): boolean {
  if (a.equation && b.equation) return true;
  if (a.equation) return breaksBesideEquation(b.text, 'after');
  if (b.equation) return breaksBesideEquation(a.text, 'before');
  return true;
}

/**
 * Wrap styled segments into lines at `availableWidth`: the measuring half of
 * `renderSegmentedText`, which the paginator's rules reuse (DSK-252).
 */
export function layoutLines(
  ctx: PDFRenderContext,
  segments: TextSegment[],
  fontSize: number,
  defaultStyle: string,
  availableWidth: number
): TextLine[] {
  // Break segments into words, preserving which segment each word belongs to,
  // and where in it the word starts (for page-break positions, DSK-252)
  const words: WordChunk[] = [];
  for (const seg of withSources(ctx, segments)) {
    if (seg.text === '\n') {
      words.push({ text: '\n', seg, offset: 0 });
      continue;
    }
    if (seg.equation) {
      words.push({ text: seg.text, seg, offset: 0, equation: inLine(ctx, seg.equation, seg, fontSize, availableWidth) });
      continue;
    }
    // Split on word boundaries but keep leading/trailing spaces with the word,
    // and between CJK characters (DSK-247)
    const parts = breakTokens(seg.text);
    let offset = 0;
    for (const part of parts) {
      if (part.length > 0) {
        words.push({ text: part, seg, offset });
      }
      offset += part.length;
    }
  }

  // Build lines by wrapping words
  const lines: TextLine[] = [];
  let currentLine: WordChunk[] = [];
  let currentLineWidth = 0;
  const endLine = (): void => {
    lines.push({ chunks: currentLine, width: currentLineWidth, ...roomFor(currentLine, fontSize) });
    currentLine = [];
    currentLineWidth = 0;
  };
  const widthOf = (word: WordChunk): number =>
    word.equation ? word.equation.width : measureTextWidth(ctx, word.seg, word.text, fontSize, defaultStyle);

  for (let w = 0; w < words.length; w++) {
    const word = words[w]!;
    if (word.text === '\n') {
      endLine();
      continue;
    }

    const wordWidth = widthOf(word);

    // Single token wider than the entire line — fall back to character-level
    // breaking so the text can't overflow the column / page. Whitespace-only
    // tokens skip this path; they collapse naturally at line boundaries. An
    // equation never is: it's shrunk to the line.
    if (wordWidth > availableWidth && !word.equation && !/^ +$/.test(word.text)) {
      if (currentLine.length > 0) endLine();
      applySegmentFont(ctx, word.seg, fontSize, defaultStyle);
      const pieces = breakOversizedWord(
        word.text,
        availableWidth,
        (s) => ctx.doc.getTextWidth(s),
      );
      let pieceOffset = word.offset;
      for (let i = 0; i < pieces.length - 1; i++) {
        const pieceText = pieces[i]!;
        const pieceWidth = measureTextWidth(ctx, word.seg, pieceText, fontSize, defaultStyle);
        lines.push({ chunks: [{ text: pieceText, seg: word.seg, offset: pieceOffset }], width: pieceWidth, above: 0, below: 0 });
        pieceOffset += pieceText.length;
      }
      const lastPiece = pieces[pieces.length - 1]!;
      currentLine = [{ text: lastPiece, seg: word.seg, offset: pieceOffset }];
      currentLineWidth = measureTextWidth(ctx, word.seg, lastPiece, fontSize, defaultStyle);
      continue;
    }

    // What must stay with this word: an equation and the text touching it, as far as a line goes.
    let together = wordWidth;
    for (let n = w + 1; n < words.length && together <= availableWidth; n++) {
      if (words[n]!.text === '\n' || mayBreakBetween(words[n - 1]!, words[n]!)) break;
      together += widthOf(words[n]!);
    }
    // Too wide for any line, they break where they must.
    const needed = together > availableWidth ? wordWidth : together;

    if (currentLineWidth + needed > availableWidth && currentLine.length > 0) {
      endLine();
      // A space that doesn't fit ends the line instead of opening the next.
      // CJK text, filling lines a character at a time, meets this all the time
      // (DSK-247).
      if (/^ +$/.test(word.text)) continue;
    }

    currentLine.push(word);
    currentLineWidth += wordWidth;
  }
  if (currentLine.length > 0) endLine();
  return lines;
}

/**
 * Draw laid-out lines from `ctx.y`, one line height apart (and further where
 * an equation needs the room), breaking the page before any line that doesn't
 * fit. `from` and `to` draw part of them.
 */
export function drawLines(
  ctx: PDFRenderContext,
  lines: TextLine[],
  fontSize: number,
  defaultStyle: string,
  startX: number,
  availableWidth: number,
  textAlign: string,
  lineAt: (line: number, inline: InlinePosition | undefined) => BreakAt,
  from = 0,
  to = lines.length
): void {
  const lineHeightMm = lineHeightOf(fontSize);

  // Render each line
  for (let lineIndex = from; lineIndex < to; lineIndex++) {
    const line = lines[lineIndex]!;
    const first = line.chunks[0];
    const inline = first && first.seg.source !== undefined
      ? { child: first.seg.source, offset: first.offset }
      : undefined;
    checkPageBreak(ctx, line.above + lineHeightMm + line.below, lineAt(lineIndex, inline));
    ctx.y += line.above;

    // Calculate x offset for alignment
    let lineX = startX;
    if (textAlign === 'center' || first?.equation?.node.type === 'mathBlock') {
      lineX = startX + (availableWidth - line.width) / 2;
    } else if (textAlign === 'right') {
      lineX = startX + availableWidth - line.width;
    }

    // Neighbouring words with the same style go out as one text run (DSK-252):
    // one font change, one colour and one text operator instead of one per
    // word and space. jsPDF doesn't kern, so the glyphs land where they did.
    const runs: Array<{ text: string; seg: TextSegment; equation?: LineEquation }> = [];
    for (const chunk of line.chunks) {
      const last = runs[runs.length - 1];
      if (chunk.equation) runs.push({ text: chunk.text, seg: chunk.seg, equation: chunk.equation });
      else if (last && !last.equation && sameRunStyle(last.seg, chunk.seg)) last.text += chunk.text;
      else runs.push({ text: chunk.text, seg: chunk.seg });
    }

    let cursorX = lineX;
    for (const chunk of runs) {
      const seg = chunk.seg;
      applySegmentFont(ctx, seg, fontSize, defaultStyle);

      // Set text color
      if (seg.color) {
        const rgb = parseColor(seg.color);
        if (rgb) ctx.doc.setTextColor(rgb[0], rgb[1], rgb[2]);
      } else if (seg.link) {
        ctx.doc.setTextColor(...LINK_BLUE);
      } else {
        ctx.doc.setTextColor(0, 0, 0);
      }

      const equation = chunk.equation;
      const chunkWidth = equation ? equation.width : ctx.doc.getTextWidth(chunk.text);
      const yPos = ctx.y + seg.yOffset;
      // What a highlight, a code background and a link cover: the text's
      // height, or all of a taller equation.
      const boxTop = yPos - Math.max(lineHeightMm * 0.7, equation?.ascent ?? 0);
      const boxHeight = equation
        ? yPos + Math.max(lineHeightMm * 0.2, equation.depth) - boxTop
        : lineHeightMm * 0.9;

      // Render highlight background
      if (seg.highlight) {
        const rgb = parseColor(seg.highlight);
        if (rgb) {
          ctx.doc.setFillColor(rgb[0], rgb[1], rgb[2]);
          ctx.doc.rect(cursorX, boxTop, chunkWidth, boxHeight, 'F');
        }
      }

      // Render inline code background
      if (seg.code) {
        ctx.doc.setFillColor(PDF_STYLE.codeBlockBg);
        ctx.doc.rect(cursorX - 0.5, boxTop, chunkWidth + 1, boxHeight, 'F');
        // Reset text color after fill
        if (seg.color) {
          const rgb = parseColor(seg.color);
          if (rgb) ctx.doc.setTextColor(rgb[0], rgb[1], rgb[2]);
        } else {
          ctx.doc.setTextColor(0, 0, 0);
        }
      }

      // Draw text
      if (equation) ctx.equations.draw(ctx, equation.node, equationColor(seg), cursorX, yPos, equation.em);
      else ctx.doc.text(chunk.text, cursorX, yPos);

      // Hyperlink + auto-underline for links
      if (seg.link) {
        const headingLink = parseHeadingHref(seg.link);
        if (headingLink) {
          // Defer — we don't know the target's PDF page until the whole doc
          // has rendered. Both grammar forms (durable id + legacy positional).
          ctx.deferredHeadingLinks.push({
            pdfPage: ctx.pageNumber,
            x: cursorX,
            y: boxTop,
            w: chunkWidth,
            h: boxHeight,
            targetPageId: headingLink.pageId,
            targetHeadingIndex: headingLink.index,
            targetHeadingId: headingLink.blockId,
          });
        } else if (seg.link.startsWith('docushark://page/')) {
          // Backwards compat: legacy page-level links
          const targetId = seg.link.slice('docushark://page/'.length);
          const targetPage = ctx.pageIdToPdfPage[targetId];
          if (targetPage !== undefined) {
            ctx.doc.link(cursorX, boxTop, chunkWidth, boxHeight, { pageNumber: targetPage });
          }
        } else {
          ctx.doc.link(cursorX, boxTop, chunkWidth, boxHeight, { url: seg.link });
        }
        if (!seg.underline && !equation) {
          const underY = yPos + 1;
          ctx.doc.setDrawColor(...LINK_BLUE);
          ctx.doc.setLineWidth(0.2);
          ctx.doc.line(cursorX, underY, cursorX + chunkWidth, underY);
        }
      }

      // Draw underline (on screen, no line goes under or through an equation)
      if (seg.underline && !equation) {
        const underY = yPos + 1;
        ctx.doc.setDrawColor(seg.color ? (parseColor(seg.color) || [0, 0, 0])[0] : 0,
                             seg.color ? (parseColor(seg.color) || [0, 0, 0])[1] : 0,
                             seg.color ? (parseColor(seg.color) || [0, 0, 0])[2] : 0);
        ctx.doc.setLineWidth(0.2);
        ctx.doc.line(cursorX, underY, cursorX + chunkWidth, underY);
      }

      // Draw strikethrough
      if (seg.strike && !equation) {
        const strikeY = yPos - lineHeightMm * 0.25;
        ctx.doc.setDrawColor(seg.color ? (parseColor(seg.color) || [0, 0, 0])[0] : 0,
                             seg.color ? (parseColor(seg.color) || [0, 0, 0])[1] : 0,
                             seg.color ? (parseColor(seg.color) || [0, 0, 0])[2] : 0);
        ctx.doc.setLineWidth(0.2);
        ctx.doc.line(cursorX, strikeY, cursorX + chunkWidth, strikeY);
      }

      cursorX += chunkWidth;
    }

    ctx.y += lineHeightMm + line.below;
  }

  // Reset defaults
  ctx.doc.setFont(ctx.textFont, 'normal');
  ctx.doc.setFontSize(PDF_STYLE.bodyFontSize);
  ctx.doc.setTextColor(0, 0, 0);
}

/** Line positions inside the block being laid out (a paragraph or heading). */
function blockLineAt(ctx: PDFRenderContext): (line: number, inline: InlinePosition | undefined) => BreakAt {
  const path = [...ctx.path];
  const ids = withBlockId(ctx.blocks[ctx.blocks.length - 1]);
  return (line, inline) => ({ kind: 'line', path, ...ids, line, ...(inline ? { inline } : {}) });
}

/**
 * Extract segments from a node recursively (for table cells which contain
 * paragraphs wrapping the text nodes).
 */
export function extractSegmentsDeep(node: JSONContent): TextSegment[] {
  if (node.type === 'text') {
    return extractSegments({ type: 'paragraph', content: [node] });
  }
  if (node.type === 'mathBlock') return displaySegments(node);

  // If this node has inline text (or inline citation / field) children directly, extract them
  if (
    node.content &&
    node.content.some(
      (c) =>
        c.type === 'text' ||
        c.type === 'mathInline' ||
        c.type === 'citationInline' ||
        c.type === 'fieldRef' ||
        // A paragraph holding ONLY a file chip still has content to render;
        // without this it is treated as empty and skipped entirely.
        c.type === 'fileRef',
    )
  ) {
    return extractSegments(node);
  }

  // Otherwise recurse into children (e.g. table cells contain paragraphs)
  const segments: TextSegment[] = [];
  if (node.content) {
    for (let i = 0; i < node.content.length; i++) {
      if (i > 0) {
        // Add line break between block children
        segments.push({
          text: '\n', bold: false, italic: false, underline: false, strike: false,
          code: false, color: null, highlight: null, fontSizeScale: 1, yOffset: 0,
        });
      }
      segments.push(...extractSegmentsDeep(node.content[i]!));
    }
  }
  return segments;
}

/**
 * Extract plain text from a node (recursive), an equation as its LaTeX: the
 * contents and the outline can't show a picture.
 */
export function extractText(node: JSONContent): string {
  if (node.type === 'text') {
    return node.text || '';
  }
  if (node.type === 'mathInline') return latexText(node);

  if (!node.content) {
    return '';
  }

  return node.content.map((child) => extractText(child)).join('');
}

/** Draw text centered in the content column; advances ctx.y. */
export function renderCenteredText(ctx: PDFRenderContext, text: string, sizePt: number): void {
  const lines = ctx.doc.splitTextToSize(text, ctx.contentWidth) as string[];
  const lineH = sizePt * 0.352778 * 1.3;
  checkPageBreak(ctx, lines.length * lineH + 2);
  for (const line of lines) {
    const w = ctx.doc.getTextWidth(line);
    ctx.doc.text(line, ctx.marginLeft + (ctx.contentWidth - w) / 2, ctx.y + lineH * 0.72);
    ctx.y += lineH;
  }
}
