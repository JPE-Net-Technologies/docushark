/**
 * Shapes grow to fit their content as it's edited. A class or an entity grows
 * to fit its members (DSK-300); a lifeline's header, a time constraint and a
 * continuation widen to fit their text instead of squeezing it. The edit in
 * the Properties panel writes the content and, when it no longer fits, the
 * size it needs in the same update: one undo step and one write to a shared
 * document. A box is never shrunk, so a size someone chose stands. Shapes
 * written by an agent keep the size it gave until their next edit in the
 * editor.
 */
import type { LibraryShape } from '../Shape';
import { measureFontText, type FontMeasurer } from '../label/fontMeasure';
import { classContentOf, fitClassBox } from './umlClassLayout';
import { fitEntityBox } from './erdEntityLayout';
import { sequenceTextWidth } from './sequenceTextFit';

/** The size a shape needs to show all of its content. */
export interface ContentFit {
  width: number;
  height: number;
  /** Only the width follows the content: the height is the shape's own (a lifeline's length). */
  widthOnly?: boolean;
  /** The shape resizes about its centre, where a lifeline's line runs, not from its top-left corner. */
  aboutCentre?: boolean;
}

/** The size `shape` needs to show all of its content; null for shapes that don't fit their content. */
export function contentFit(
  shape: { type: string; height?: number; label?: string; customProperties?: unknown },
  measure: FontMeasurer = measureFontText,
): ContentFit | null {
  const content = classContentOf(shape);
  if (content) return fitClassBox(content, measure);
  const entity = fitEntityBox(shape, measure);
  if (entity) return entity;
  const height = shape.height ?? 0;
  const width = sequenceTextWidth({ ...shape, height }, measure);
  return width === null ? null : { width, height, widthOnly: true, aboutCentre: true };
}

/**
 * `update` and, if the shape's content no longer fits once it's applied, the
 * size the content needs; nothing more for a shape whose size is locked. A class or an entity grows from its top-left
 * corner, which stays where it is however the shape is turned; a sequence
 * shape widens about its centre.
 */
export function withGrowToFitUpdate(
  shape: LibraryShape,
  update: Partial<LibraryShape>,
  measure: FontMeasurer = measureFontText,
): Partial<LibraryShape> {
  // A size someone locked stands, as it does for Fit to content.
  if (shape.lockedSize || shape.locked) return update;
  const fit = contentFit({ ...shape, ...update }, measure);
  if (!fit) return update;
  const width = Math.max(shape.width, fit.width);
  const height = fit.widthOnly ? shape.height : Math.max(shape.height, fit.height);
  if (width === shape.width && height === shape.height) return update;
  return { ...update, ...resized(shape, width, height, fit) };
}

/** The update that gives `shape` these custom properties and, if its content no longer fits, the size it needs. */
export function withGrowToFit(
  shape: LibraryShape,
  customProperties: Record<string, unknown>,
  measure: FontMeasurer = measureFontText,
): Partial<LibraryShape> {
  return withGrowToFitUpdate(shape, { customProperties }, measure);
}

/**
 * Fit to content, the command: `shape` at exactly the size its content needs,
 * never smaller than a new one from the palette (`minimum`). Unlike an edit,
 * it also shrinks a box larger than it needs. A sequence shape's width is
 * fitted and its height kept. Null for a shape that doesn't fit its content,
 * or is that size already.
 */
export function fittedToContent(
  shape: LibraryShape,
  minimum: { width: number; height: number },
  measure: FontMeasurer = measureFontText,
): Partial<LibraryShape> | null {
  const fit = contentFit(shape, measure);
  if (!fit) return null;
  const width = Math.max(minimum.width, fit.width);
  const height = fit.widthOnly ? shape.height : Math.max(minimum.height, fit.height);
  if (width === shape.width && height === shape.height) return null;
  return resized(shape, width, height, fit);
}

/** `shape` at `width` × `height`, about its centre or from its top-left corner, as `fit` says. */
function resized(shape: LibraryShape, width: number, height: number, fit: ContentFit): Partial<LibraryShape> {
  if (fit.aboutCentre) return height === shape.height ? { width } : { width, height };
  return resizedFromTopLeft(shape, width, height);
}

/** `shape` at `width` × `height` with its top-left corner where it is, however it's turned. */
function resizedFromTopLeft(shape: LibraryShape, width: number, height: number): Partial<LibraryShape> {
  // x and y are the centre: it moves by half the change in size, turned with the shape.
  const dx = (width - shape.width) / 2;
  const dy = (height - shape.height) / 2;
  const cos = Math.cos(shape.rotation || 0);
  const sin = Math.sin(shape.rotation || 0);
  return { width, height, x: shape.x + dx * cos - dy * sin, y: shape.y + dx * sin + dy * cos };
}
