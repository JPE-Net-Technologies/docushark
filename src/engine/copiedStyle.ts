/**
 * A shape's look, copied to put on others: **Copy style** and **Paste style**.
 *
 * It's the fill, outline, opacity and text style, and what a kind of shape adds,
 * such as a connector's arrowheads. Not the text, the size or the icon. All of
 * it goes across, defaults too, but only what both kinds of shape draw: a
 * connector has no fill, text is drawn with its own, and a frame or an actor is
 * only an outline. So no shape vanishes, or hides the ones inside it.
 *
 * A group stands for the shapes in it. A copied look is kept until another is
 * copied or the app closes.
 */

import { Vec2 } from '../math/Vec2';
import { PEN_STROKE_TYPE } from '../shapes/PenStroke';
import { isGroup, resolveArrowStyle, type ConnectorShape, type Shape } from '../shapes/Shape';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { isActiveDocReadOnly } from '../store/documentRegistry';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore } from '../store/historyStore';
import { useSessionStore } from '../store/sessionStore';
import { shapeSupportsLabel } from '../store/styleProfile/capabilities';
import { STYLE_FACETS } from '../store/styleProfile/facets';
import { AUTO_COLOR } from './ContrastResolver';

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

/** Whether a shape has a fill to set. A frame or an actor is an outline, unless it was given one. */
function isFillable(shape: Shape): boolean {
  return !!shape.fill || handlerOf(shape)?.create(new Vec2(0, 0), shape.id).fill !== null;
}

const handlerOf = ({ type }: Shape) => (shapeRegistry.hasHandler(type) ? shapeRegistry.getHandler(type) : undefined);
const isLabelOnFill = (shape: Shape) => handlerOf(shape)?.labelOnFill?.(shape) ?? false;

/** Whether a kind of shape has a text colour to set. A class or a table has, for its rows, without a label. */
const hasTextColor = (type: string) =>
  shapeSupportsLabel(type) || (shapeRegistry.getMetadata(type)?.properties ?? []).some(({ key }) => key === 'labelColor');

/** The colour a shape's text is drawn in while it has none of its own. */
const unsetTextColor = (shape: Shape) => handlerOf(shape)?.unsetLabelColor?.(shape) ?? (shape.stroke || '#000000');

/** Whether that colour is chosen to read on the shape's fill. Otherwise it's the outline's, and an Automatic outline suits the page. */
const suitsFill = (shape: Shape) => handlerOf(shape)?.unsetLabelColor?.({ ...shape, stroke: null }) === AUTO_COLOR;

/** Whether a line's ends and dashes are only its look. On a UML or ERD connector they say what it means. */
function isPlainLine(shape: Shape): boolean {
  if (drawnAs(shape.type) !== 'line') return false;
  const { connectorType, startCardinality, endCardinality, startUMLMarker, endUMLMarker } = shape as ConnectorShape;
  // An older document's has no type, and is known by its marks. The Connector tool writes 'none' for those.
  const marks = [startCardinality, endCardinality, startUMLMarker, endUMLMarker];
  return connectorType === 'default' || (!connectorType && marks.every((mark) => !mark || mark === 'none'));
}

/** The look of `from`, as far as `to` draws it. */
function lookFor(to: Shape, from: Shape): Partial<Shape> {
  const source = from as unknown as Fields;
  const look: Fields = {};
  const take = (...keys: string[]) => keys.forEach((key) => (look[key] = source[key]));
  const both = (test: (type: string) => boolean) => test(from.type) && test(to.type);
  const [kind, target] = [drawnAs(from.type), drawnAs(to.type)];

  take('opacity');
  const isDrawn = source['iconDisplayMode'] !== 'icon-only';
  const hasOutline = isDrawn && kind !== 'ink' && !!from.stroke && from.strokeWidth > 0;
  const hasFill = isDrawn && kind !== 'line' && !!from.fill;
  const isFillTaken =
    kind === target && (kind === 'ink' ? hasFill : kind === 'body' && (hasFill || hasOutline) && isFillable(from) && isFillable(to));
  if (isFillTaken) look['fill'] = from.fill || ''; // '' is No fill, which keeps its place in Properties
  if (hasOutline && target !== 'ink') take('stroke', 'strokeWidth');
  else if (isFillTaken && kind === 'body' && to.stroke) look['strokeWidth'] = 0; // having no outline is a look too

  if (both(shapeSupportsLabel)) take('labelFontSize', 'labelFontFamily');
  // A text colour is chosen for what's behind it: the fill, or what's behind the shape.
  const isSameBackdrop =
    kind === 'line' || ((isFillTaken || (!from.fill && !to.fill)) && isLabelOnFill(from) === isLabelOnFill(to));
  if (both(hasTextColor) && kind === target && isSameBackdrop) {
    take('labelBackground');
    const unset = unsetTextColor(from);
    const isSameUnset = suitsFill(from) === suitsFill(to) && unset === unsetTextColor({ ...to, ...look } as Shape);
    look['labelColor'] = source['labelColor'] || (isSameUnset ? undefined : unset);
  }
  if (both((type) => type === 'text')) take('fontSize', 'fontFamily');
  if (both((type) => type === 'rectangle')) take('cornerRadius');

  if (isPlainLine(from) && isPlainLine(to)) {
    const line = from as ConnectorShape;
    look['startArrow'] = resolveArrowStyle(line, 'start') !== 'none';
    look['endArrow'] = resolveArrowStyle(line, 'end') !== 'none';
    if (to.type === 'connector') take('startArrowStyle', 'endArrowStyle');
    if (both((type) => type === 'connector')) take('lineStyle');
  }
  if (both((type) => type === 'connector')) take('labelStrokeColor');

  // Table rows, swimlanes and the pen keep theirs among other settings. Not the
  // rows' padding: an entity is sized to it.
  const own = STYLE_FACETS.filter((facet) => (facet.id === 'erd' || facet.id === 'swimlane') && both(facet.appliesTo));
  const ownKeys: string[] = own.flatMap((facet) => facet.keys).filter((key) => !key.startsWith('attributePadding'));
  if (both((type) => type === PEN_STROKE_TYPE)) ownKeys.push('size');
  const settings = (source['customProperties'] ?? {}) as Fields;
  const present = ((to as unknown as Fields)['customProperties'] ?? {}) as Fields;
  if (ownKeys.some((key) => settings[key] !== present[key])) {
    look['customProperties'] = { ...present, ...Object.fromEntries(ownKeys.map((key) => [key, settings[key]])) };
  }

  if (kind === target) take('styleProfileId');
  return look as Partial<Shape>;
}
