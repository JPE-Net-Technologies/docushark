/**
 * Label layout — turns a label-text + box + overflow mode into a concrete
 * `LabelLayout` (wrapped lines, final font size, dimensions, clip flag).
 *
 * Pure: takes an injected `Measurer`. The renderer (`renderLabel`) builds a
 * `LayoutRequest` from a shape + its `LabelSpec`, calls this, then paints.
 */

import type { LabelLayout, LabelOverflow, Measurer } from './LabelSpec';
import { LINE_HEIGHT_RATIO } from './LabelSpec';
import { wrapWord, wrapBreakWord, squeezeToFit, packIntoWidths } from './wrap';

export interface LayoutRequest {
  text: string;
  overflow: LabelOverflow;
  maxWidth: number;
  maxHeight: number;
  fontSize: number;
  fontFamily: string;
  /** Lower bound for `squeeze-into`. */
  minFontSize: number;
  /** Force a single line (no wrap); newlines collapse to spaces. */
  singleLine?: boolean;
  /** `diamond`: lines follow a diamond whose bounds are maxWidth × maxHeight. */
  fit?: 'box' | 'diamond';
}

/**
 * The widths `n` lines of `lineHeight` have in a diamond `width` × `height`,
 * stacked from its middle: each line's width at the end of its band nearer a
 * tip, less a margin of a quarter of the font size each side. Null when a line
 * would have no room (the stack reaches a tip).
 */
export function diamondLineWidths(
  n: number,
  width: number,
  height: number,
  lineHeight: number,
  fontPx: number
): number[] | null {
  const half = height / 2;
  const margin = fontPx * 0.25;
  const top = -(n * lineHeight) / 2;
  const widths: number[] = [];
  for (let k = 0; k < n; k++) {
    const y1 = top + k * lineHeight;
    const far = Math.max(Math.abs(y1), Math.abs(y1 + lineHeight));
    const w = width * (1 - far / half) - 2 * margin;
    if (w <= 0) return null;
    widths.push(w);
  }
  return widths;
}

/**
 * Fit `text` in a diamond at `fontPx`: the fewest lines whose widths take every
 * word, or null when no stack does.
 */
function fitDiamond(
  text: string,
  width: number,
  height: number,
  fontPx: number,
  fontFamily: string,
  measure: Measurer
): string[] | null {
  const lineHeight = fontPx * LINE_HEIGHT_RATIO;
  const most = Math.floor(height / lineHeight);
  for (let n = 1; n <= most; n++) {
    const widths = diamondLineWidths(n, width, height, lineHeight, fontPx);
    if (!widths) break;
    const lines = packIntoWidths(text, widths, fontPx, fontFamily, measure);
    if (lines) return lines;
  }
  return null;
}

/**
 * A label in a diamond (`fit: 'diamond'`): the lines follow its edges. With
 * `squeeze-into` the font shrinks, a size at a time down to the minimum, until
 * the text fits; otherwise it keeps its size. When nothing fits, the text wraps
 * to the diamond's middle width and clips at its height, as a box label would.
 */
function layoutDiamond(req: LayoutRequest, measure: Measurer): LabelLayout {
  const { text, maxWidth, maxHeight, fontFamily } = req;
  const largest = Math.max(1, Math.floor(req.fontSize));
  const smallest = req.overflow === 'squeeze-into' ? Math.max(1, Math.min(largest, Math.floor(req.minFontSize))) : largest;
  const result = (lines: string[], fontSize: number, clipped: boolean): LabelLayout => {
    const lineHeight = fontSize * LINE_HEIGHT_RATIO;
    return {
      lines,
      fontSize,
      lineHeight,
      totalWidth: measureMaxLineWidth(lines, fontSize, fontFamily, measure),
      totalHeight: lines.length * lineHeight,
      clipped,
    };
  };
  for (let fontSize = largest; fontSize >= smallest; fontSize--) {
    const lines = fitDiamond(text, maxWidth, maxHeight, fontSize, fontFamily, measure);
    if (lines) return result(lines, fontSize, false);
  }
  const lineHeight = smallest * LINE_HEIGHT_RATIO;
  const all = wrapWord(text, Math.max(1, maxWidth - smallest * 0.5), smallest, fontFamily, measure);
  const maxLines = Math.max(1, Math.floor(maxHeight / lineHeight));
  return result(all.slice(0, maxLines), smallest, true);
}

function measureMaxLineWidth(
  lines: string[],
  fontPx: number,
  fontFamily: string,
  measure: Measurer
): number {
  let max = 0;
  for (const line of lines) {
    const w = measure(line, fontPx, fontFamily);
    if (w > max) max = w;
  }
  return max;
}

/**
 * Lay out a label according to its overflow mode.
 */
export function layoutLabel(req: LayoutRequest, measure: Measurer): LabelLayout {
  const { text, maxWidth, maxHeight, fontFamily } = req;

  // Single-line shapes (connector/group defaults): one line, no wrap.
  if (req.singleLine) {
    const line = text.replace(/\n/g, ' ');
    const fontSize = req.fontSize;
    const lineHeight = fontSize * LINE_HEIGHT_RATIO;
    const width = measure(line, fontSize, fontFamily);
    return {
      lines: [line],
      fontSize,
      lineHeight,
      totalWidth: width,
      totalHeight: lineHeight,
      clipped: width > maxWidth,
    };
  }

  if (req.fit === 'diamond') return layoutDiamond(req, measure);

  if (req.overflow === 'squeeze-into') {
    const { fontSize, lines } = squeezeToFit(
      text,
      maxWidth,
      maxHeight,
      req.fontSize,
      req.minFontSize,
      fontFamily,
      measure
    );
    const lineHeight = fontSize * LINE_HEIGHT_RATIO;
    const maxLines = Math.max(1, Math.floor(maxHeight / lineHeight));
    const clipped = lines.length > maxLines;
    const visible = clipped ? lines.slice(0, maxLines) : lines;
    return {
      lines: visible,
      fontSize,
      lineHeight,
      totalWidth: measureMaxLineWidth(visible, fontSize, fontFamily, measure),
      totalHeight: visible.length * lineHeight,
      clipped,
    };
  }

  // 'overflow' and 'break-word' share the height-clip tail; they differ only in
  // how a too-wide token is handled.
  const fontSize = req.fontSize;
  const lineHeight = fontSize * LINE_HEIGHT_RATIO;
  const allLines =
    req.overflow === 'break-word'
      ? wrapBreakWord(text, maxWidth, fontSize, fontFamily, measure)
      : wrapWord(text, maxWidth, fontSize, fontFamily, measure);

  const maxLines = Math.max(1, Math.floor(maxHeight / lineHeight));
  const clipped = allLines.length > maxLines;
  const visible = clipped ? allLines.slice(0, maxLines) : allLines;

  return {
    lines: visible,
    fontSize,
    lineHeight,
    totalWidth: measureMaxLineWidth(visible, fontSize, fontFamily, measure),
    totalHeight: visible.length * lineHeight,
    clipped,
  };
}
