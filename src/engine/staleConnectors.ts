/**
 * Connectors that leave a shape on the side facing away from the shape at their
 * other end (DSK-88).
 *
 * Moving a shape re-routes its connectors but keeps their anchor sides:
 * re-picking sides live could undo a side someone chose on purpose (JP-321). So
 * after a move a connector can leave its shape on the far side and loop round
 * it, until "Rebuild all connector routes" re-picks the sides
 * (`reseatConnectorAnchors`). This finds the connectors that rebuild would
 * clearly fix: an end whose side faces away from the other shape. A side that
 * merely differs from the one a rebuild would pick, such as a connector taken
 * out of a shape's top on purpose, is not flagged.
 */
import type { ConnectorShape, Shape } from '../shapes/Shape';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { reseatConnectorAnchors } from '../shapes/Connector';

type Side = 'top' | 'right' | 'bottom' | 'left';

const SIDES: readonly Side[] = ['top', 'right', 'bottom', 'left'];

const OUTWARD: Record<Side, readonly [number, number]> = {
  top: [0, -1],
  right: [1, 0],
  bottom: [0, 1],
  left: [-1, 0],
};

/**
 * Below this cosine an end counts as facing away. Zero would be exact, but a
 * turned shape's direction carries rounding (cos(π/2) is not quite 0), and a
 * side square to the other shape is a fair choice, not a fault.
 */
const FACING_AWAY_COSINE = -1e-6;

/**
 * The way an end leaves its shape through `anchor`, turned with the shape
 * (`rotation`, radians), or null for the centre or an anchor with no side.
 * Mirrors the router's `getAnchorDirection`, which also reads a custom
 * anchor's side from its suffix (`attr-0-left`).
 */
function outward(anchor: string | null | undefined, rotation: number): [number, number] | null {
  if (!anchor) return null;
  const side = SIDES.find((s) => anchor === s || anchor.endsWith(`-${s}`));
  if (!side) return null;
  const [dx, dy] = OUTWARD[side];
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  return [dx * cos - dy * sin, dx * sin + dy * cos];
}

/** Whether the editor places a connector end from this shape's anchors. */
function hasAnchors(shape: Shape): boolean {
  return shapeRegistry.hasHandler(shape.type) && !!shapeRegistry.getHandler(shape.type).getAnchors;
}

/** Whether the end at `shape`, leaving through `anchor`, faces away from `other`. */
function facesAway(shape: Shape, anchor: string | null | undefined, other: Shape): boolean {
  if (!hasAnchors(shape)) return false;
  const direction = outward(anchor, shape.rotation ?? 0);
  if (!direction) return false;
  const dx = other.x - shape.x;
  const dy = other.y - shape.y;
  const distance = Math.hypot(dx, dy);
  if (distance === 0) return false;
  return (direction[0] * dx + direction[1] * dy) / distance < FACING_AWAY_COSINE;
}

/**
 * Whether `connector` joins two shapes and an end faces away from the shape at
 * the other end in a way a rebuild changes. A rebuild picks sides from the
 * shapes' centres alone (`reseatConnectorAnchors`, which ignores a turn), so
 * an end it would leave on the same side isn't flagged: the dot must always
 * clear when the button is pressed.
 */
export function isConnectorStale(connector: ConnectorShape, shapes: Record<string, Shape>): boolean {
  const { startShapeId, endShapeId } = connector;
  if (!startShapeId || !endShapeId || startShapeId === endShapeId) return false;
  const start = shapes[startShapeId];
  const end = shapes[endShapeId];
  if (!start || !end) return false;
  const rebuilt = reseatConnectorAnchors(connector, start, end);
  if (!rebuilt) return false;
  return (
    (facesAway(start, connector.startAnchor, end) && rebuilt.startAnchor !== connector.startAnchor) ||
    (facesAway(end, connector.endAnchor, start) && rebuilt.endAnchor !== connector.endAnchor)
  );
}

/** How many connectors on the page `isConnectorStale` flags. */
export function countStaleConnectors(shapes: Record<string, Shape>): number {
  let count = 0;
  for (const shape of Object.values(shapes)) {
    if (shape.type === 'connector' && isConnectorStale(shape as ConnectorShape, shapes)) count++;
  }
  return count;
}
