/**
 * The colour of text that a custom-drawn shape puts on its own fill.
 *
 * UML classes, ERD entities, activity actions and the like draw their own
 * text, and drew it in `labelColor || stroke`. On the default fill that is
 * dark blue on blue, about 2.4:1. Text on a fill now takes that fill's
 * contrast, by the rule an Automatic label uses on its fill (DSK-30), unless
 * the shape has a label colour of its own. Lines keep the outline's colour.
 */
import { contrastOnFill, isAutoColor } from '../../engine/ContrastResolver';

/**
 * Text colour on `background`, the fill the renderer painted behind the text:
 * the shape's label colour when it has one; else black or white, whichever
 * reads on that fill; else the outline's colour, as before (no fill, a
 * see-through one, or a faint shape).
 */
export function textColorOn(
  shape: { stroke?: string | null; opacity?: number; labelColor?: string | undefined },
  background: string | null | undefined,
): string {
  if (shape.labelColor && !isAutoColor(shape.labelColor)) return shape.labelColor;
  const contrast = (shape.opacity ?? 1) >= 0.5 ? contrastOnFill(background) : null;
  if (contrast) return contrast;
  return shape.stroke && !isAutoColor(shape.stroke) ? shape.stroke : '#000000';
}
