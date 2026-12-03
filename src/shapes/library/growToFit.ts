/**
 * Classes and entities grow to fit their members (DSK-300). An edit to a class's
 * or an entity's content in the Properties panel writes the content and, when
 * it no longer fits, the size it needs in the same update: one undo step and
 * one write to a shared document. A box is never shrunk, so a size someone
 * chose stands. Shapes written by an agent keep the size it gave until their
 * next edit in the editor.
 */
import type { LibraryShape } from '../Shape';
import { measureFontText, type FontMeasurer } from '../label/fontMeasure';
import { classContentOf, fitClassBox } from './umlClassLayout';
import { fitEntityBox } from './erdEntityLayout';

/** The size a class or an entity needs to show all of its content; null for other shapes. */
export function contentFit(
  shape: { type: string; label?: string; customProperties?: unknown },
  measure: FontMeasurer = measureFontText,
): { width: number; height: number } | null {
  const content = classContentOf(shape);
  if (content) return fitClassBox(content, measure);
  return fitEntityBox(shape, measure);
}

/**
 * The update that gives `shape` these custom properties and, if its content no
 * longer fits, the size it needs. The box grows from its top-left corner, which
 * stays where it is however the shape is turned.
 */
export function withGrowToFit(
  shape: LibraryShape,
  customProperties: Record<string, unknown>,
  measure: FontMeasurer = measureFontText,
): Partial<LibraryShape> {
  const update: Partial<LibraryShape> = { customProperties };
  const fit = contentFit({ type: shape.type, ...(shape.label ? { label: shape.label } : {}), customProperties }, measure);
  if (!fit) return update;
  const width = Math.max(shape.width, fit.width);
  const height = Math.max(shape.height, fit.height);
  if (width === shape.width && height === shape.height) return update;
  // x and y are the centre: it moves by half the growth, turned with the shape.
  const dx = (width - shape.width) / 2;
  const dy = (height - shape.height) / 2;
  const cos = Math.cos(shape.rotation || 0);
  const sin = Math.sin(shape.rotation || 0);
  return {
    ...update,
    width,
    height,
    x: shape.x + dx * cos - dy * sin,
    y: shape.y + dx * sin + dy * cos,
  };
}
