/**
 * A shape's look, copied to put on others: **Copy style** and **Paste style**.
 *
 * It's the fill, outline, opacity and text style, and what a kind of shape adds,
 * such as a connector's arrowheads. Not the text, the size or the icon. All of
 * it goes across, defaults too, but only what both kinds of shape draw: a
 * connector has no fill, and text is drawn with its own. So no shape vanishes.
 *
 * A group stands for the shapes in it. A copied look is kept until another is
 * copied or the app closes.
 */

import { PEN_STROKE_TYPE } from '../shapes/PenStroke';
import { isGroup, resolveArrowStyle, type ConnectorShape, type Shape } from '../shapes/Shape';
import { isActiveDocReadOnly } from '../store/documentRegistry';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore } from '../store/historyStore';
import { useSessionStore } from '../store/sessionStore';
import { shapeSupportsLabel } from '../store/styleProfile/capabilities';
import { STYLE_FACETS } from '../store/styleProfile/facets';

type Fields = Record<string, unknown>;

let copied: Shape | null = null;

/** The selected shapes, with those in a group instead of the group. */
function selectedShapes(): Shape[] {
  const { shapes } = useDocumentStore.getState();
  const within = (id: string): Shape[] => {
    const shape = shapes[id];
    if (!shape) return [];
    return isGroup(shape) ? shape.childIds.flatMap(within) : [shape];
  };
  return useSessionStore.getState().getSelectedIds().flatMap(within);
}

export const canCopyStyle = () => selectedShapes().length > 0;

/** Copy the look of the selected shape, the first one when there are several. */
export function copyStyle(): void {
  copied = selectedShapes()[0] ?? copied;
}

export const canPasteStyle = () => copied !== null && canCopyStyle() && !isActiveDocReadOnly();

/** Give every selected shape the copied look. */
export function pasteStyle(): void {
  if (!canPasteStyle()) return;
  const changes = selectedShapes().flatMap((shape) => {
    const updates = lookFor(shape, copied!) as Fields;
    const differs = Object.keys(updates).some((key) => JSON.stringify(updates[key]) !== JSON.stringify((shape as unknown as Fields)[key]));
    return differs ? [{ id: shape.id, updates: updates as Partial<Shape> }] : [];
  });
  if (changes.length === 0) return;
  useHistoryStore.getState().push('Paste style');
  useDocumentStore.getState().updateShapes(changes);
}

/** What a kind of shape is drawn as: a line, ink in the colour of its fill, or a body with an outline. */
function drawnAs(type: string): 'line' | 'ink' | 'body' {
  if (type === 'line' || type === 'connector') return 'line';
  return type === 'text' || type === PEN_STROKE_TYPE ? 'ink' : 'body';
}

/** The look of `from`, as far as `to` draws it. */
function lookFor(to: Shape, from: Shape): Partial<Shape> {
  const source = from as unknown as Fields;
  const look: Fields = {};
  const take = (...keys: string[]) => keys.forEach((key) => (look[key] = source[key]));
  const both = (test: (type: string) => boolean) => test(from.type) && test(to.type);
  const [kind, target] = [drawnAs(from.type), drawnAs(to.type)];

  take('opacity');
  const hasOutline = kind !== 'ink' && from.stroke !== null && from.strokeWidth > 0;
  const hasFill = kind !== 'line' && from.fill !== null;
  if (kind === target && kind !== 'line' && (hasFill || hasOutline)) take('fill');
  // Without an outline is a look too, for a shape that then has a fill.
  if (target !== 'ink' && (hasOutline || (hasFill && kind === 'body' && target === 'body'))) take('stroke', 'strokeWidth');

  if (both(shapeSupportsLabel)) take('labelFontSize', 'labelFontFamily');
  // A text colour is chosen for what's behind it.
  if (both(shapeSupportsLabel) && kind === target) take('labelColor', 'labelBackground');
  if (both((type) => type === 'text')) take('fontSize', 'fontFamily');
  if (both((type) => type === 'rectangle')) take('cornerRadius');

  if (both((type) => drawnAs(type) === 'line')) {
    const line = from as ConnectorShape;
    look['startArrow'] = resolveArrowStyle(line, 'start') !== 'none';
    look['endArrow'] = resolveArrowStyle(line, 'end') !== 'none';
    if (to.type === 'connector') take('startArrowStyle', 'endArrowStyle');
    if (both((type) => type === 'connector')) take('lineStyle', 'labelStrokeColor');
  }

  // Table rows and swimlanes keep theirs among other settings.
  const own = STYLE_FACETS.filter((facet) => (facet.id === 'erd' || facet.id === 'swimlane') && both(facet.appliesTo));
  const ownKeys = own.flatMap((facet) => facet.keys);
  if (ownKeys.length > 0) {
    const settings = (source['customProperties'] ?? {}) as Fields;
    look['customProperties'] = {
      ...((to as unknown as Fields)['customProperties'] as Fields | undefined),
      ...Object.fromEntries(ownKeys.map((key) => [key, settings[key]])),
    };
  }

  if (kind === target) take('styleProfileId');
  return look as Partial<Shape>;
}
