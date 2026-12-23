/**
 * Canvas label renderer — the single replacement for the per-handler label
 * blocks that were duplicated across Rectangle/Ellipse/Library/Line and
 * Connector/Group/File.
 *
 * Two anchoring modes:
 *
 * - **Box-anchored** (default): the caller has transformed `ctx` so the shape
 *   *center* is at the origin; text is aligned within a `boxWidth × boxHeight`
 *   inset region (rectangles, ellipses, library shapes, line midpoints).
 * - **Point-anchored** (`input.anchor` present): the origin *is* the text
 *   anchor, drawn with the given `textAlign`/`textBaseline` (connector mid-path,
 *   group 9-grid). The background pill follows the anchor.
 *
 * A label starting with `=` is LaTeX. It's drawn as a picture of the equation,
 * placed and backed as text is, or as its source while there's no picture.
 */

import { extractLatex, isLatexText } from '../../utils/textUtils';
import { labelEquation } from '../../utils/equationLabel';
import { KATEX_SETTINGS, drawPicture, type EquationPicture } from '../../utils/equationPicture';
import { getMeasurer } from './measureCache';
import { layoutLabel } from './layoutLabel';
import type { LabelSpec, LabelOverflow } from './LabelSpec';
import { canvasFont } from '../../fonts/canvasFont';

export interface LabelRenderInput {
  /** The label text. */
  text: string;
  /** Declarative label behavior. */
  spec: LabelSpec;
  /** Per-instance overflow override (shape's `labelOverflow`); falls back to the spec. */
  overflow?: LabelOverflow | undefined;
  /** Shape box width in world units (before inset). */
  boxWidth: number;
  /** Shape box height in world units (before inset). */
  boxHeight: number;
  /** Resolved font size (shape's `labelFontSize` or the spec default). */
  fontSize: number;
  /** The shape's own label font (`labelFontFamily`); absent follows the document font (DSK-246). */
  fontFamily?: string | undefined;
  /** Resolved text color (AUTO already resolved by the caller). */
  color: string;
  /** Optional outline drawn around the glyphs (legibility on busy backgrounds). */
  textStroke?: { color: string; width: number } | undefined;
  /** Optional background pill color. */
  background?: string | undefined;
  /** Draw a subtle 1px border around the pill (the connector default pill). */
  backgroundBorder?: boolean | undefined;
  /** Draw the pill with rounded corners (groups). */
  backgroundRound?: boolean | undefined;
  /** Corner radius when `backgroundRound`. Default 4. */
  backgroundRadius?: number | undefined;
  /** Total horizontal pill padding (added to text width). Default 12. */
  backgroundPadX?: number | undefined;
  /** Total vertical pill padding (added to text height). Default 8. */
  backgroundPadY?: number | undefined;
  /**
   * Point-anchored mode. When set, the origin is the text anchor drawn with
   * these canvas alignment values (instead of box-edge alignment).
   */
  anchor?: { textAlign: CanvasTextAlign; textBaseline: CanvasTextBaseline } | undefined;
  /** Label offset from the anchor origin. */
  offsetX: number;
  offsetY: number;
}

/** Default padding around the background pill, matching the historical values. */
const BG_PAD_X = 12;
const BG_PAD_Y = 8;
const BG_BORDER_COLOR = 'rgba(0, 0, 0, 0.2)';

/**
 * Compute the top-left corner of the background pill, or of an equation.
 * Box-anchored pills are centered; point-anchored pills follow the text
 * align/baseline so the pill hugs the drawn text.
 */
function pillCorner(
  anchor: { textAlign: CanvasTextAlign; textBaseline: CanvasTextBaseline } | undefined,
  w: number,
  h: number,
  padX: number,
  padY: number
): { x: number; y: number } {
  if (!anchor) {
    return { x: -w / 2, y: -h / 2 };
  }
  let x: number;
  switch (anchor.textAlign) {
    case 'left':
    case 'start':
      x = -padX / 2;
      break;
    case 'right':
    case 'end':
      x = -(w - padX / 2);
      break;
    default:
      x = -w / 2;
  }
  let y: number;
  switch (anchor.textBaseline) {
    case 'top':
    case 'hanging':
      y = -padY / 2;
      break;
    case 'bottom':
    case 'alphabetic':
    case 'ideographic':
      y = -(h - padY / 2);
      break;
    default:
      y = -h / 2;
  }
  return { x, y };
}

/** The pill behind the label, when it has one, for content `width` by `height`. */
function drawPill(ctx: CanvasRenderingContext2D, input: LabelRenderInput, width: number, height: number): void {
  if (!input.spec.background || !input.background) return;
  const padX = input.backgroundPadX ?? BG_PAD_X;
  const padY = input.backgroundPadY ?? BG_PAD_Y;
  const bgWidth = width + padX;
  const bgHeight = height + padY;
  const { x: bgX, y: bgY } = pillCorner(input.anchor, bgWidth, bgHeight, padX, padY);

  ctx.fillStyle = input.background;
  if (input.backgroundRound) {
    ctx.beginPath();
    ctx.roundRect(bgX, bgY, bgWidth, bgHeight, input.backgroundRadius ?? 4);
    ctx.fill();
  } else {
    ctx.fillRect(bgX, bgY, bgWidth, bgHeight);
  }
  if (input.backgroundBorder) {
    ctx.strokeStyle = BG_BORDER_COLOR;
    ctx.lineWidth = 1;
    ctx.strokeRect(bgX, bgY, bgWidth, bgHeight);
  }
}

/** Draw an equation where one line of text would go. */
function drawEquation(
  ctx: CanvasRenderingContext2D,
  input: LabelRenderInput,
  picture: EquationPicture,
  maxWidth: number,
  maxHeight: number
): void {
  const { anchor, spec, fontSize } = input;
  const width = picture.width * fontSize;
  const height = (picture.ascent + picture.depth) * fontSize;
  drawPill(ctx, input, width, height);

  let { x, y } = pillCorner(anchor, width, height, 0, 0);
  if (!anchor) {
    if (spec.align === 'left') x = -maxWidth / 2;
    else if (spec.align === 'right') x = maxWidth / 2 - width;
    if (spec.verticalAlign === 'top') y = -maxHeight / 2;
    else if (spec.verticalAlign === 'bottom') y = maxHeight / 2 - height;
  }
  drawPicture(ctx, picture, x, y + picture.ascent * fontSize, fontSize);
}

export function renderLabel(ctx: CanvasRenderingContext2D, input: LabelRenderInput): void {
  const { spec, boxWidth, boxHeight, fontSize, anchor } = input;
  let { text, color } = input;
  if (!text) return;

  const insetW = spec.insetRatio?.w ?? 1;
  const insetH = spec.insetRatio?.h ?? 1;
  const maxWidth = boxWidth * insetW;
  const maxHeight = boxHeight * insetH;
  const fontFamily = canvasFont(input.fontFamily ?? spec.fontFamily);

  ctx.save();
  ctx.translate(input.offsetX, input.offsetY);

  if (isLatexText(text)) {
    text = extractLatex(text);
    const { picture, state } = labelEquation(text, color);
    if (picture) {
      drawEquation(ctx, input, picture, maxWidth, maxHeight);
      ctx.restore();
      return;
    }
    // Until its picture is ready, or if it can't be made: its source, as text.
    if (state === 'unreadable') color = KATEX_SETTINGS.errorColor;
  }

  const layout = layoutLabel(
    {
      text,
      overflow: input.overflow ?? spec.overflow,
      maxWidth,
      maxHeight,
      fontSize,
      fontFamily,
      minFontSize: spec.minFontSize ?? 6,
      singleLine: spec.singleLine ?? false,
      fit: spec.fit ?? 'box',
    },
    getMeasurer(ctx)
  );

  // Background pill. Box-anchored pills clamp to the inset box; point-anchored pills don't.
  drawPill(
    ctx,
    input,
    anchor ? layout.totalWidth : Math.min(layout.totalWidth, maxWidth),
    anchor ? layout.totalHeight : Math.min(layout.totalHeight, maxHeight)
  );

  ctx.fillStyle = color;
  ctx.font = `${layout.fontSize}px ${fontFamily}`;
  const { lineHeight } = layout;

  // Optional glyph outline, drawn under the fill so it reads as a clean halo.
  const stroke = input.textStroke;
  if (stroke && stroke.width > 0) {
    ctx.strokeStyle = stroke.color;
    ctx.lineWidth = stroke.width;
    ctx.lineJoin = 'round';
    ctx.miterLimit = 2;
  }
  const drawLine = (line: string, x: number, y: number): void => {
    if (stroke && stroke.width > 0) ctx.strokeText(line, x, y);
    ctx.fillText(line, x, y);
  };

  if (anchor) {
    // Point-anchored: draw with the given canvas alignment. Multi-line stacks
    // are centered for a 'middle' baseline (connectors) and bottom-anchored for
    // a 'bottom' baseline, so wrapped text sits correctly within its pill.
    // Single-line labels are unaffected (startY = 0).
    ctx.textAlign = anchor.textAlign;
    ctx.textBaseline = anchor.textBaseline;
    const lineCount = layout.lines.length;
    let startY = 0;
    if (anchor.textBaseline === 'middle') {
      startY = -((lineCount - 1) * lineHeight) / 2;
    } else if (
      anchor.textBaseline === 'bottom' ||
      anchor.textBaseline === 'alphabetic' ||
      anchor.textBaseline === 'ideographic'
    ) {
      startY = -(lineCount - 1) * lineHeight;
    }
    layout.lines.forEach((line, i) => {
      drawLine(line, 0, startY + i * lineHeight);
    });
    ctx.restore();
    return;
  }

  // Box-anchored: align within the inset box.
  ctx.textBaseline = 'middle';
  const align = spec.align ?? 'center';
  let anchorX = 0;
  if (align === 'left') {
    anchorX = -maxWidth / 2;
    ctx.textAlign = 'left';
  } else if (align === 'right') {
    anchorX = maxWidth / 2;
    ctx.textAlign = 'right';
  } else {
    anchorX = 0;
    ctx.textAlign = 'center';
  }

  const vAlign = spec.verticalAlign ?? 'middle';
  const { totalHeight } = layout;
  let startY: number;
  if (vAlign === 'top') {
    startY = -maxHeight / 2 + lineHeight / 2;
  } else if (vAlign === 'bottom') {
    startY = maxHeight / 2 - totalHeight + lineHeight / 2;
  } else {
    startY = -totalHeight / 2 + lineHeight / 2;
  }

  layout.lines.forEach((line, i) => {
    drawLine(line, anchorX, startY + i * lineHeight);
  });

  // Underlines, after the text so they don't change the halo's stroke: under
  // each line, as wide as it. With a 'middle' baseline the glyphs' baseline
  // sits about 0.35em below the line's centre; the rule goes just under it.
  if (spec.underline) {
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(1, layout.fontSize / 14);
    layout.lines.forEach((line, i) => {
      const width = ctx.measureText(line).width;
      const left = align === 'left' ? anchorX : align === 'right' ? anchorX - width : anchorX - width / 2;
      const y = startY + i * lineHeight + layout.fontSize * 0.45;
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.lineTo(left + width, y);
      ctx.stroke();
    });
  }

  ctx.restore();
}
