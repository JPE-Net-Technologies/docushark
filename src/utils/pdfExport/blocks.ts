/**
 * Renderers for block nodes in PDF export: headings, paragraphs, lists, code,
 * quotes, rules, task lists, callouts and the bibliography.
 */

import type { JSONContent } from '@tiptap/core';
import { PDF_FONT_MONO } from './fonts';
import { checkPageBreak, newPage, pageContentHeight, spaceLeft, type PDFRenderContext, type TextSegment } from './context';
import { withBlockId } from './pager';
import { leadAfter } from './keep';
import { renderChildren } from './registry';
import { PDF_STYLE } from './style';
import {
  extractSegments,
  extractText,
  heightOfLines,
  layoutLines,
  lineHeightOf,
  renderSegmentedText,
  type TextLine,
} from './text';

/**
 * Render a heading node with inline formatting and alignment.
 */
export async function renderHeading(ctx: PDFRenderContext, node: JSONContent, listLevel = 0): Promise<void> {
  const level = (node.attrs?.['level'] as number | undefined) || 1;
  const fontSize = PDF_STYLE.headingSizes[level] || 12;
  const textAlign = (node.attrs?.['textAlign'] as string | undefined) || 'left';
  const topSpacing = PDF_STYLE.headingTopSpacing[level] ?? 3;

  // Suppress top spacing if heading is the first thing on the page
  if (ctx.y > ctx.marginTop) {
    ctx.y += topSpacing;
  }

  // Keep the heading with the start of what follows (DSK-252): it moves to the
  // next page unless this one also holds that start. Not when the two together
  // wouldn't fit on a page anyway. The room asked for before stays the least.
  const segments = extractSegments(node);
  const lines = layoutLines(ctx, segments, fontSize, 'bold', ctx.contentWidth);
  const leastRoom = Math.max(fontSize * PDF_STYLE.lineHeight, heightOfLines(lines.slice(0, 1), fontSize));
  const ownHeight = (lines.length === 0 ? lineHeightOf(fontSize) : heightOfLines(lines, fontSize)) + PDF_STYLE.headingBottomSpacing;
  const lead = await leadAfter(ctx, ctx.y + ownHeight, listLevel);
  const withLead = ownHeight + lead;
  checkPageBreak(ctx, lead > 0 && withLead <= pageContentHeight(ctx) ? Math.max(leastRoom, withLead) : leastRoom);

  // Capture heading metadata for ToC + outline (text and the page where it lands).
  // Stamp pageId + within-page index so heading-targeted internal links can resolve.
  const headingText = extractText(node).trim();
  const headingIndexInPage = ctx.currentPageHeadingIndex;
  ctx.currentPageHeadingIndex++;
  if (headingText) {
    const headingId = node.attrs?.['id'];
    ctx.collectedHeadings.push({
      level,
      text: headingText,
      pdfPage: ctx.pageNumber,
      pageId: ctx.currentPageId,
      pageHeadingIndex: headingIndexInPage,
      headingId: typeof headingId === 'string' && headingId.length > 0 ? headingId : undefined,
    });
  }

  renderSegmentedText(ctx, segments, fontSize, 'bold', ctx.marginLeft, ctx.contentWidth, textAlign);

  ctx.y += PDF_STYLE.headingBottomSpacing;
}

/**
 * Render a paragraph node with inline formatting and alignment.
 */
/**
 * Extract bibliography entry strings from cached citeproc HTML (JP-89). citeproc
 * wraps each reference in a `.csl-entry`; fall back to the whole text when the
 * structure is unexpected (e.g. the empty-state placeholder).
 */
export function extractBibliographyEntries(contentHtml: string): string[] {
  if (!contentHtml.trim()) return [];
  const doc = new DOMParser().parseFromString(contentHtml, 'text/html');
  const entries = Array.from(doc.querySelectorAll('.csl-entry'))
    .map((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim())
    .filter((t) => t.length > 0);
  if (entries.length > 0) return entries;
  const whole = (doc.body.textContent ?? '').replace(/\s+/g, ' ').trim();
  return whole ? [whole] : [];
}

/**
 * Render a bibliography block — each cached entry as a body-text paragraph.
 */
export function renderBibliography(ctx: PDFRenderContext, node: JSONContent): void {
  const content = (node.attrs?.['bibHtml'] as string | undefined) || '';
  const entries = extractBibliographyEntries(content);
  if (entries.length === 0) return;
  const fontSize = PDF_STYLE.bodyFontSize;
  for (const entry of entries) {
    checkPageBreak(ctx, fontSize * PDF_STYLE.lineHeight);
    const seg: TextSegment = {
      text: entry,
      bold: false, italic: false, underline: false, strike: false, code: false,
      color: null, highlight: null, fontSizeScale: 1, yOffset: 0,
    };
    renderSegmentedText(ctx, [seg], fontSize, 'normal', ctx.marginLeft, ctx.contentWidth, 'left');
    ctx.y += 2;
  }
}

export function renderParagraph(ctx: PDFRenderContext, node: JSONContent, indent: number): void {
  const fontSize = PDF_STYLE.bodyFontSize;
  const textAlign = (node.attrs?.['textAlign'] as string | undefined) || 'left';
  checkPageBreak(ctx, fontSize * PDF_STYLE.lineHeight);

  const segments = extractSegments(node);
  const plainText = segments.map((s) => s.text).join('');

  if (!plainText.trim()) {
    // Empty paragraph - add some space
    ctx.y += fontSize * 0.352778 * PDF_STYLE.lineHeight;
    return;
  }

  const indentMm = indent * PDF_STYLE.listIndent;
  const availableWidth = ctx.contentWidth - indentMm;

  renderSegmentedText(ctx, segments, fontSize, 'normal', ctx.marginLeft + indentMm, availableWidth, textAlign);

  ctx.y += 2;
}

/**
 * Render a bullet list.
 */
export async function renderBulletList(
  ctx: PDFRenderContext,
  node: JSONContent,
  listLevel: number
): Promise<void> {
  if (!node.content) return;

  await renderChildren(ctx, node, listLevel + 1);

  ctx.y += 2;
}

/**
 * Render an ordered list.
 */
export async function renderOrderedList(
  ctx: PDFRenderContext,
  node: JSONContent,
  listLevel: number
): Promise<void> {
  if (!node.content) return;

  const counter = { value: (node.attrs?.['start'] as number | undefined) || 1 };

  await renderChildren(ctx, node, listLevel + 1, counter);

  ctx.y += 2;
}

/**
 * The first line of what's in a list item or a callout, when an equation in it
 * may make it taller than a line of text: what's drawn beside or above that
 * line goes by it. Undefined otherwise.
 */
function firstLineWithEquation(ctx: PDFRenderContext, node: JSONContent, listLevel: number): TextLine | undefined {
  const first = node.content?.[0];
  if (first?.type !== 'paragraph' || !first.content?.some((child) => child.type === 'mathInline')) return undefined;
  const width = ctx.contentWidth - listLevel * PDF_STYLE.listIndent;
  return layoutLines(ctx, extractSegments(first), PDF_STYLE.bodyFontSize, 'normal', width)[0];
}

/**
 * Render a list item.
 */
export async function renderListItem(
  ctx: PDFRenderContext,
  node: JSONContent,
  listLevel: number,
  listCounter?: { value: number }
): Promise<void> {
  if (!node.content) return;

  const fontSize = PDF_STYLE.bodyFontSize;
  const firstLine = firstLineWithEquation(ctx, node, listLevel);
  checkPageBreak(ctx, Math.max(fontSize * PDF_STYLE.lineHeight, firstLine ? heightOfLines([firstLine], fontSize) : 0));

  ctx.doc.setFont(ctx.textFont, 'normal');
  ctx.doc.setFontSize(fontSize);

  const indentMm = listLevel * PDF_STYLE.listIndent;

  // Draw bullet or number, on the first line's baseline
  const bulletX = ctx.marginLeft + indentMm - 4;
  const baseline = ctx.y + (firstLine?.above ?? 0);

  if (listCounter) {
    // Ordered list
    ctx.doc.text(`${listCounter.value}.`, bulletX, baseline);
    listCounter.value++;
  } else {
    // Bullet list
    ctx.doc.setFillColor(0, 0, 0);
    ctx.doc.circle(bulletX, baseline - 1.5, 1, 'F');
  }

  // Render list item content
  await renderChildren(ctx, node, listLevel);
}

/**
 * Render a code block.
 */
export function renderCodeBlock(ctx: PDFRenderContext, node: JSONContent): void {
  const text = extractText(node);
  const fontSize = 10;
  const lineHeightMm = fontSize * 0.352778 * PDF_STYLE.lineHeight;

  ctx.doc.setFont(PDF_FONT_MONO, 'normal');
  ctx.doc.setFontSize(fontSize);

  // Preserve indentation: split on \n manually, then wrap each line individually
  // and re-prepend the line's leading whitespace to wrapped continuations.
  const innerWidth = ctx.contentWidth - PDF_STYLE.codeBlockPadding * 2;
  const wrappedLines: string[] = [];
  // Where each wrapped line starts in the code's text, for page breaks (DSK-48).
  const lineStarts: number[] = [];
  let rawStart = 0;
  for (const rawLine of text.split('\n')) {
    if (rawLine.length === 0) {
      wrappedLines.push('');
      lineStarts.push(rawStart);
      rawStart += 1;
      continue;
    }
    const indentMatch = rawLine.match(/^[\t ]*/);
    const indent = indentMatch ? indentMatch[0] : '';
    const segments = ctx.doc.splitTextToSize(rawLine, innerWidth) as string[];
    if (segments.length <= 1) {
      wrappedLines.push(rawLine);
      lineStarts.push(rawStart);
    } else {
      wrappedLines.push(segments[0] ?? rawLine);
      lineStarts.push(rawStart);
      let searchFrom = (segments[0] ?? '').length;
      for (let i = 1; i < segments.length; i++) {
        wrappedLines.push(indent + (segments[i] ?? ''));
        // A continuation is a later piece of the same line: find where it starts.
        const piece = (segments[i] ?? '').trimStart();
        const found = piece.length > 0 ? rawLine.indexOf(piece, searchFrom) : -1;
        const at = found >= 0 ? found : Math.min(searchFrom, rawLine.length);
        lineStarts.push(rawStart + at);
        searchFrom = at + piece.length;
      }
    }
    rawStart += rawLine.length + 1;
  }

  const blockHeight = wrappedLines.length * lineHeightMm + PDF_STYLE.codeBlockPadding * 2;

  if (blockHeight <= pageContentHeight(ctx)) {
    // Fits on a page: kept together, on the next page if need be.
    checkPageBreak(ctx, blockHeight);
    drawCodeLines(ctx, wrappedLines, lineHeightMm);
  } else {
    // Taller than a page: split across pages, starting where it stands. Drawn
    // in one piece it ran off the page and lost its end (DSK-251).
    checkPageBreak(ctx, CODE_BLOCK_MIN_LINES * lineHeightMm + PDF_STYLE.codeBlockPadding * 2);
    const path = [...ctx.path];
    const ids = withBlockId(node);
    let remaining = wrappedLines;
    let drawn = 0;
    while (remaining.length > 0) {
      const room = Math.floor((spaceLeft(ctx) - PDF_STYLE.codeBlockPadding * 2) / lineHeightMm);
      const part = remaining.slice(0, Math.max(1, room));
      remaining = remaining.slice(part.length);
      drawCodeLines(ctx, part, lineHeightMm);
      drawn += part.length;
      if (remaining.length > 0) {
        newPage(ctx, { kind: 'codeLine', path, ...ids, line: drawn, offset: lineStarts[drawn] ?? text.length });
      }
    }
  }

  ctx.doc.setFont(ctx.textFont, 'normal');
}

/** Fewest lines of a split code block worth starting at the foot of a page. */
const CODE_BLOCK_MIN_LINES = 3;

/** Draw code lines on their shaded background at the current position. */
function drawCodeLines(ctx: PDFRenderContext, lines: string[], lineHeightMm: number): void {
  const height = lines.length * lineHeightMm + PDF_STYLE.codeBlockPadding * 2;

  ctx.doc.setFillColor(PDF_STYLE.codeBlockBg);
  ctx.doc.rect(
    ctx.marginLeft,
    ctx.y - 3,
    ctx.contentWidth,
    height,
    'F'
  );

  ctx.doc.setTextColor(0, 0, 0);
  // Space the lines as the background is sized: jsPDF's own default (1.15)
  // left the bottom fifth of every block empty.
  ctx.doc.text(lines, ctx.marginLeft + PDF_STYLE.codeBlockPadding, ctx.y + PDF_STYLE.codeBlockPadding, {
    lineHeightFactor: PDF_STYLE.lineHeight,
  });

  ctx.y += height + 4;
}

/**
 * Render a blockquote.
 */
export async function renderBlockquote(ctx: PDFRenderContext, node: JSONContent): Promise<void> {
  if (!node.content) return;

  const pad = PDF_STYLE.blockquoteVerticalPadding;
  const startY = ctx.y;
  const startPage = ctx.pageNumber;

  ctx.y += pad;
  ctx.doc.setFont(ctx.textFont, 'italic');

  await renderChildren(ctx, node, 1);

  // Last child added trailing 2mm; reduce so internal bottom pad reads symmetric with top
  ctx.y += pad - 2;

  ctx.doc.setDrawColor(150, 150, 150);
  ctx.doc.setLineWidth(1);
  drawBarAcrossPages(ctx, ctx.marginLeft + 2, startPage, startY);

  ctx.doc.setFont(ctx.textFont, 'normal');
  ctx.y += 2;
}

/**
 * Draw a block's left bar from where it started to where it ended, on every
 * page in between too: a quote or callout can run over several pages
 * (DSK-252; the middle pages used to get none).
 */
function drawBarAcrossPages(ctx: PDFRenderContext, x: number, startPage: number, startY: number): void {
  const footerSpace = ctx.showPageNumbers ? PDF_STYLE.pageNumberFooterHeight : 0;
  const pageBottom = ctx.pageHeight - ctx.marginBottom - footerSpace;
  for (let page = startPage; page < ctx.pageNumber; page++) {
    ctx.doc.setPage(page);
    ctx.doc.line(x, page === startPage ? startY : ctx.marginTop, x, pageBottom);
  }
  if (startPage !== ctx.pageNumber) ctx.doc.setPage(ctx.pageNumber);
  ctx.doc.line(x, startPage === ctx.pageNumber ? startY : ctx.marginTop, x, ctx.y);
}

/**
 * Render a horizontal rule.
 */
export function renderHorizontalRule(ctx: PDFRenderContext): void {
  checkPageBreak(ctx, 10);

  ctx.y += 4;
  ctx.doc.setDrawColor(200, 200, 200);
  ctx.doc.setLineWidth(0.5);
  ctx.doc.line(ctx.marginLeft, ctx.y, ctx.marginLeft + ctx.contentWidth, ctx.y);
  ctx.y += 6;
}

/**
 * Render a task list (checkable items).
 */
export async function renderTaskList(
  ctx: PDFRenderContext,
  node: JSONContent,
  listLevel: number
): Promise<void> {
  if (!node.content) return;

  await renderChildren(ctx, node, listLevel + 1);
  ctx.y += 2;
}

/**
 * Render a task list item with checkbox.
 */
export async function renderTaskItem(
  ctx: PDFRenderContext,
  node: JSONContent,
  listLevel: number
): Promise<void> {
  if (!node.content) return;

  const checked = !!(node.attrs?.['checked']);
  const fontSize = PDF_STYLE.bodyFontSize;
  const firstLine = firstLineWithEquation(ctx, node, listLevel);
  checkPageBreak(ctx, Math.max(fontSize * PDF_STYLE.lineHeight, firstLine ? heightOfLines([firstLine], fontSize) : 0));

  const indentMm = listLevel * PDF_STYLE.listIndent;
  const checkboxX = ctx.marginLeft + indentMm - 5;
  const checkboxY = ctx.y + (firstLine?.above ?? 0) - 3;
  const boxSize = 3;

  // Draw checkbox outline
  ctx.doc.setDrawColor(100, 100, 100);
  ctx.doc.setLineWidth(0.3);
  ctx.doc.rect(checkboxX, checkboxY, boxSize, boxSize, 'S');

  // Draw checkmark if checked
  if (checked) {
    ctx.doc.setDrawColor(0, 120, 0);
    ctx.doc.setLineWidth(0.5);
    ctx.doc.line(checkboxX + 0.5, checkboxY + 1.5, checkboxX + 1.2, checkboxY + 2.5);
    ctx.doc.line(checkboxX + 1.2, checkboxY + 2.5, checkboxX + 2.5, checkboxY + 0.5);
  }

  // Render task item content
  await renderChildren(ctx, node, listLevel);
}

const PDF_CALLOUT_COLORS: Record<string, [number, number, number]> = {
  note: [74, 134, 232],
  tip: [46, 158, 91],
  warning: [217, 154, 0],
  danger: [214, 69, 69],
};

/** Callout / admonition — coloured left border + variant label + content. */
export async function renderCallout(ctx: PDFRenderContext, node: JSONContent): Promise<void> {
  if (!node.content) return;
  const variant = (node.attrs?.['variant'] as string) ?? 'note';
  const color = PDF_CALLOUT_COLORS[variant] ?? PDF_CALLOUT_COLORS['note']!;
  const startY = ctx.y;
  const startPage = ctx.pageNumber;

  ctx.y += 3;
  const labelLineH = 8 * 0.352778 * 1.3;
  const bodyAscent = PDF_STYLE.bodyFontSize * 0.352778 * PDF_STYLE.lineHeight * 0.75;
  const firstLine = firstLineWithEquation(ctx, node, 1);
  const firstRoom = firstLine ? heightOfLines([firstLine], PDF_STYLE.bodyFontSize) + PDF_STYLE.mathClearance : 0;
  checkPageBreak(ctx, labelLineH + bodyAscent + Math.max(4, firstRoom));
  ctx.doc.setFont(ctx.textFont, 'bold');
  ctx.doc.setFontSize(8);
  ctx.doc.setTextColor(color[0], color[1], color[2]);
  ctx.doc.text(variant.toUpperCase(), ctx.marginLeft + 4, ctx.y + labelLineH * 0.72);
  // Advance below the label AND the first body line's ascent — renderSegmentedText
  // draws each baseline at ctx.y, so text rises above it; without this the body's
  // first line overlaps the label.
  ctx.y += labelLineH + bodyAscent + (firstLine && firstLine.above > 0 ? PDF_STYLE.mathClearance : 0);
  ctx.doc.setTextColor(0, 0, 0);
  ctx.doc.setFont(ctx.textFont, 'normal');

  await renderChildren(ctx, node, 1);
  ctx.y += 1;

  // Coloured left border (handles page spill like blockquote).
  ctx.doc.setDrawColor(color[0], color[1], color[2]);
  ctx.doc.setLineWidth(1.5);
  drawBarAcrossPages(ctx, ctx.marginLeft + 1.5, startPage, startY);
  ctx.doc.setDrawColor(0, 0, 0);
  ctx.y += 3;
}
