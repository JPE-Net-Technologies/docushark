/**
 * The colour of text that a custom-drawn shape puts somewhere other than its
 * standard label: on its own fill, on a band it paints, or beside itself.
 *
 * UML classes, ERD entities, activity actions and the like draw their own
 * text, and drew it in `labelColor || stroke`. On the default fill that is
 * dark blue on blue, about 2.4:1. Text on a fill now takes that fill's
 * contrast, by the rule an Automatic label uses on its fill (DSK-30), unless
 * the shape has a label colour of its own. Lines keep the outline's colour.
 *
 * An Automatic label colour arrives resolved for the label on the shape's own
 * fill. Text elsewhere resolves where it sits instead, through the mark the
 * resolvers leave (`automaticLabelBehind`): against the band it's on, or
 * against what's behind the shape.
 */
import { automaticLabelBehind, contrastOnFill, isAutoColor } from '../../engine/ContrastResolver';

/**
 * Text colour on `background`, the fill the renderer painted behind the text:
 * the shape's label colour when it has one of its own; else black or white,
 * whichever reads on that fill; else, for an Automatic label colour, the
 * colour that reads on what's behind the shape; else the outline's colour, as
 * before (no fill, a see-through one, or a faint shape).
 */
export function textColorOn(
  shape: { stroke?: string | null; opacity?: number; labelColor?: string | undefined },
  background: string | null | undefined,
): string {
  const automatic = automaticLabelBehind(shape);
  if (!automatic && shape.labelColor && !isAutoColor(shape.labelColor)) return shape.labelColor;
  const contrast = (shape.opacity ?? 1) >= 0.5 ? contrastOnFill(background) : null;
  if (contrast) return contrast;
  if (automatic) return automatic();
  return shape.stroke && !isAutoColor(shape.stroke) ? shape.stroke : '#000000';
}

/**
 * Text colour beside a shape, off its fill: a time event's expression below
 * it, a pin's name, a decision's input note, a fork's join specification.
 * For an Automatic label colour, the colour that reads on what's behind the
 * shape; a label colour of its own is kept; with none, `fallback`, the colour
 * the renderer used before.
 */
export function textColorBeside(
  shape: { labelColor?: string | undefined },
  fallback: string | null | undefined,
): string {
  const automatic = automaticLabelBehind(shape);
  if (automatic) return automatic();
  if (shape.labelColor && !isAutoColor(shape.labelColor)) return shape.labelColor;
  return fallback && !isAutoColor(fallback) ? fallback : '#000000';
}
