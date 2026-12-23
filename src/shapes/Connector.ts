import { Vec2 } from '../math/Vec2';
import { Box } from '../math/Box';
import { segmentBoxOverlap } from '../math/geometry';
import { ShapeHandler, shapeRegistry } from './ShapeRegistry';
import {
  ConnectorShape,
  Handle,
  Anchor,
  AnchorPosition,
  Shape,
  DEFAULT_CONNECTOR,
  ERDCardinality,
  UMLClassMarker,
  UMLSequenceMarker,
  ArrowStyle,
  resolveArrowStyle,
  isStandardAnchorPosition,
} from './Shape';
import { isAutoColor, type ColorRun } from '../engine/ContrastResolver';
import { getRenderContext, type RenderContext } from '../engine/RenderContext';
import { renderLabel } from './label/renderLabel';
import { CONNECTOR_LABEL_SPEC, CONNECTOR_LABEL_MAX_WIDTH } from './label/specs';
import type { LabelOverflow } from './label/LabelSpec';
import { canvasFont } from '../fonts/canvasFont';
import { knownSize } from '../utils/equationPicture';
import { extractLatex, isLatexText } from '../utils/textUtils';

/**
 * The colour runs along one leg of a connector: the whole leg in the stroke's
 * own colour, or, for the AUTO sentinel, runs that each contrast with what lies
 * beneath them (DSK-215), so a line crossing the canvas and a light shape reads
 * over both. Runs shorter than an arrowhead (or 12 units) fold into a neighbour.
 */
function resolveLegRuns(
  rawStroke: string,
  from: Vec2,
  to: Vec2,
  connectorId: string,
  strokeWidth: number
): ColorRun[] {
  if (!isAutoColor(rawStroke)) return [{ t0: 0, t1: 1, color: rawStroke }];
  const rc = getRenderContext();
  if (!rc) return [{ t0: 0, t1: 1, color: '#000000' }]; // safe fallback when AUTO leaks outside a frame
  return rc.contrastCache.resolveRuns(
    from,
    to,
    rc.shapes,
    rc.shapeOrder,
    rc.pageBackground,
    connectorId,
    Math.max(12, strokeWidth * 4)
  );
}

/**
 * Resolve a stroke colour at a single point. Used for arrow heads, markers,
 * and labels — anywhere on the connector that needs a concrete colour rather
 * than a per-segment one.
 */
function resolveStrokeAtPoint(
  rawStroke: string | null,
  point: { x: number; y: number },
  connectorId: string
): string | null {
  if (!rawStroke) return rawStroke;
  if (!isAutoColor(rawStroke)) return rawStroke;
  const rc = getRenderContext();
  if (!rc) return '#000000';
  return rc.contrastCache.resolve(
    point,
    rc.shapes,
    rc.shapeOrder,
    rc.pageBackground,
    connectorId
  );
}

/**
 * The anchor `position` on `shape`: one the shape lists, else one it resolves
 * by name (`ShapeHandler.resolveAnchor`, such as a point at a given height down
 * a sequence lifeline). Null when the shape has neither.
 */
export function anchorOnShape(handler: ShapeHandler, shape: Shape, position: AnchorPosition): Anchor | null {
  const listed = handler.getAnchors?.(shape).find((a) => a.position === position);
  return listed ?? handler.resolveAnchor?.(shape, position) ?? null;
}

/**
 * Get the resolved start point of a connector.
 * If connected to a shape, returns the anchor position.
 * Otherwise returns the stored x, y position.
 */
export function getConnectorStartPoint(
  connector: ConnectorShape,
  shapes: Record<string, Shape>
): Vec2 {
  if (connector.startShapeId) {
    const shape = shapes[connector.startShapeId];
    if (shape && shapeRegistry.hasHandler(shape.type)) {
      const anchor = anchorOnShape(shapeRegistry.getHandler(shape.type), shape, connector.startAnchor);
      if (anchor) {
        return new Vec2(anchor.x, anchor.y);
      }
    }
  }
  return new Vec2(connector.x, connector.y);
}

/**
 * Get the resolved end point of a connector.
 * If connected to a shape, returns the anchor position.
 * Otherwise returns the stored x2, y2 position.
 */
export function getConnectorEndPoint(
  connector: ConnectorShape,
  shapes: Record<string, Shape>
): Vec2 {
  if (connector.endShapeId) {
    const shape = shapes[connector.endShapeId];
    if (shape && shapeRegistry.hasHandler(shape.type)) {
      const anchor = anchorOnShape(shapeRegistry.getHandler(shape.type), shape, connector.endAnchor);
      if (anchor) {
        return new Vec2(anchor.x, anchor.y);
      }
    }
  }
  return new Vec2(connector.x2, connector.y2);
}

/**
 * Connection health status for a connector endpoint.
 */
export type ConnectionStatus = 'connected' | 'orphaned' | 'missing-anchor' | 'floating';

/**
 * Connection health info for a connector.
 */
export interface ConnectorHealthInfo {
  /** Status of the start connection */
  startStatus: ConnectionStatus;
  /** Status of the end connection */
  endStatus: ConnectionStatus;
  /** Whether the connector is fully healthy */
  isHealthy: boolean;
  /** Human-readable issues (if any) */
  issues: string[];
}

/**
 * Check the health of a connector's connections.
 * Returns info about whether the connector is properly connected.
 */
export function checkConnectorHealth(
  connector: ConnectorShape,
  shapes: Record<string, Shape>
): ConnectorHealthInfo {
  const issues: string[] = [];

  // Check start connection
  let startStatus: ConnectionStatus = 'floating';
  if (connector.startShapeId) {
    const shape = shapes[connector.startShapeId];
    if (!shape) {
      startStatus = 'orphaned';
      issues.push(`Start shape "${connector.startShapeId}" not found`);
    } else if (!shapeRegistry.hasHandler(shape.type)) {
      startStatus = 'connected'; // Handler not yet loaded — assume connected
    } else {
      const handler = shapeRegistry.getHandler(shape.type);
      if (handler.getAnchors || handler.resolveAnchor) {
        if (anchorOnShape(handler, shape, connector.startAnchor)) {
          startStatus = 'connected';
        } else {
          startStatus = 'missing-anchor';
          issues.push(`Start anchor "${connector.startAnchor}" not found on shape`);
        }
      } else {
        startStatus = 'connected'; // Shape exists but has no anchors (treat as connected)
      }
    }
  }

  // Check end connection
  let endStatus: ConnectionStatus = 'floating';
  if (connector.endShapeId) {
    const shape = shapes[connector.endShapeId];
    if (!shape) {
      endStatus = 'orphaned';
      issues.push(`End shape "${connector.endShapeId}" not found`);
    } else if (!shapeRegistry.hasHandler(shape.type)) {
      endStatus = 'connected'; // Handler not yet loaded — assume connected
    } else {
      const handler = shapeRegistry.getHandler(shape.type);
      if (handler.getAnchors || handler.resolveAnchor) {
        if (anchorOnShape(handler, shape, connector.endAnchor)) {
          endStatus = 'connected';
        } else {
          endStatus = 'missing-anchor';
          issues.push(`End anchor "${connector.endAnchor}" not found on shape`);
        }
      } else {
        endStatus = 'connected'; // Shape exists but has no anchors
      }
    }
  }

  const isHealthy = issues.length === 0;

  return { startStatus, endStatus, isHealthy, issues };
}

/**
 * Find all connectors with connection issues in a document.
 */
export function findOrphanedConnectors(
  shapes: Record<string, Shape>
): Array<{ connector: ConnectorShape; health: ConnectorHealthInfo }> {
  const orphaned: Array<{ connector: ConnectorShape; health: ConnectorHealthInfo }> = [];

  for (const shape of Object.values(shapes)) {
    if (shape.type === 'connector') {
      const connector = shape as ConnectorShape;
      const health = checkConnectorHealth(connector, shapes);
      if (!health.isHealthy) {
        orphaned.push({ connector, health });
      }
    }
  }

  return orphaned;
}

/**
 * Draw an arrow head at the given point in the requested style.
 *
 * `style === 'none'` is a no-op so callers can dispatch unconditionally.
 * Stroke/fill colours must be set on `ctx` before calling.
 */
function drawArrowHead(
  ctx: CanvasRenderingContext2D,
  point: Vec2,
  angle: number,
  size: number,
  style: ArrowStyle,
  strokeWidth: number,
): void {
  if (style === 'none') return;

  const arrowAngle = Math.PI / 6; // 30 degrees
  const cosL = Math.cos(angle - arrowAngle);
  const sinL = Math.sin(angle - arrowAngle);
  const cosR = Math.cos(angle + arrowAngle);
  const sinR = Math.sin(angle + arrowAngle);

  if (style === 'triangle') {
    ctx.beginPath();
    ctx.moveTo(point.x, point.y);
    ctx.lineTo(point.x - size * cosL, point.y - size * sinL);
    ctx.lineTo(point.x - size * cosR, point.y - size * sinR);
    ctx.closePath();
    ctx.fill();
    return;
  }

  if (style === 'open') {
    // Two unfilled strokes forming a "V" at the endpoint.
    const prevLineWidth = ctx.lineWidth;
    ctx.lineWidth = Math.max(1, strokeWidth);
    ctx.beginPath();
    ctx.moveTo(point.x - size * cosL, point.y - size * sinL);
    ctx.lineTo(point.x, point.y);
    ctx.lineTo(point.x - size * cosR, point.y - size * sinR);
    ctx.stroke();
    ctx.lineWidth = prevLineWidth;
    return;
  }

  if (style === 'diamond') {
    // Tip → side → tail → side → tip, where the tail sits 2× the side offset
    // back along the line so the diamond's long axis aligns with the angle.
    const midX = point.x - size * Math.cos(angle);
    const midY = point.y - size * Math.sin(angle);
    const tailX = point.x - 2 * size * Math.cos(angle);
    const tailY = point.y - 2 * size * Math.sin(angle);
    // Side offset perpendicular-ish: reuse the arrowAngle-derived points but
    // anchor them at the diamond midpoint instead of the tip.
    const sideAx = midX - (size * cosL - size * Math.cos(angle));
    const sideAy = midY - (size * sinL - size * Math.sin(angle));
    const sideBx = midX - (size * cosR - size * Math.cos(angle));
    const sideBy = midY - (size * sinR - size * Math.sin(angle));
    ctx.beginPath();
    ctx.moveTo(point.x, point.y);
    ctx.lineTo(sideAx, sideAy);
    ctx.lineTo(tailX, tailY);
    ctx.lineTo(sideBx, sideBy);
    ctx.closePath();
    ctx.fill();
    return;
  }
}

/**
 * Draw ERD cardinality symbol at a connector endpoint.
 * The symbol is drawn perpendicular to the line direction.
 *
 * @param ctx - Canvas context
 * @param point - The endpoint position
 * @param angle - The angle of the line approaching this point (in radians)
 * @param cardinality - The cardinality type to draw
 * @param strokeWidth - Base stroke width for scaling
 */
function drawCardinalitySymbol(
  ctx: CanvasRenderingContext2D,
  point: Vec2,
  angle: number,
  cardinality: ERDCardinality,
  strokeWidth: number
): void {
  if (cardinality === 'none') return;

  const size = Math.max(12, strokeWidth * 4);

  ctx.save();
  ctx.translate(point.x, point.y);
  ctx.rotate(angle);

  // All symbols drawn with line coming from the left, symbol at origin
  ctx.lineWidth = strokeWidth;
  ctx.lineCap = 'round';

  switch (cardinality) {
    case 'one': {
      // Single vertical line
      ctx.beginPath();
      ctx.moveTo(-4, -size / 2);
      ctx.lineTo(-4, size / 2);
      ctx.stroke();
      break;
    }

    case 'many': {
      // Crow's foot (three lines spreading out)
      ctx.beginPath();
      // Center line
      ctx.moveTo(-size, 0);
      ctx.lineTo(0, 0);
      // Top line
      ctx.moveTo(-size, 0);
      ctx.lineTo(0, -size / 2);
      // Bottom line
      ctx.moveTo(-size, 0);
      ctx.lineTo(0, size / 2);
      ctx.stroke();
      break;
    }

    case 'zero-one': {
      // Circle (zero) + vertical line (one)
      const circleRadius = size / 4;
      // Circle
      ctx.beginPath();
      ctx.arc(-size / 2, 0, circleRadius, 0, Math.PI * 2);
      ctx.stroke();
      // Vertical line
      ctx.beginPath();
      ctx.moveTo(-4, -size / 2);
      ctx.lineTo(-4, size / 2);
      ctx.stroke();
      break;
    }

    case 'zero-many': {
      // Circle (zero) + crow's foot (many)
      const circleRadius = size / 4;
      // Circle further back
      ctx.beginPath();
      ctx.arc(-size - circleRadius - 4, 0, circleRadius, 0, Math.PI * 2);
      ctx.stroke();
      // Crow's foot
      ctx.beginPath();
      ctx.moveTo(-size, 0);
      ctx.lineTo(0, 0);
      ctx.moveTo(-size, 0);
      ctx.lineTo(0, -size / 2);
      ctx.moveTo(-size, 0);
      ctx.lineTo(0, size / 2);
      ctx.stroke();
      break;
    }

    case 'one-many': {
      // Vertical line (one) + crow's foot (many)
      // Vertical line further back
      ctx.beginPath();
      ctx.moveTo(-size - 4, -size / 2);
      ctx.lineTo(-size - 4, size / 2);
      ctx.stroke();
      // Crow's foot
      ctx.beginPath();
      ctx.moveTo(-size, 0);
      ctx.lineTo(0, 0);
      ctx.moveTo(-size, 0);
      ctx.lineTo(0, -size / 2);
      ctx.moveTo(-size, 0);
      ctx.lineTo(0, size / 2);
      ctx.stroke();
      break;
    }
  }

  ctx.restore();
}

/**
 * Draw UML class marker at a connector endpoint.
 * The symbol is drawn aligned with the line direction.
 *
 * @param ctx - Canvas context
 * @param point - The endpoint position
 * @param angle - The angle of the line approaching this point (in radians)
 * @param marker - The UML marker type to draw
 * @param strokeWidth - Base stroke width for scaling
 * @param strokeColor - Stroke color for the marker
 * @param fillColor - Fill color for hollow markers (typically background color)
 */
function drawUMLClassMarker(
  ctx: CanvasRenderingContext2D,
  point: Vec2,
  angle: number,
  marker: UMLClassMarker,
  strokeWidth: number,
  strokeColor: string,
  fillColor: string | null
): void {
  if (marker === 'none') return;

  const size = Math.max(12, strokeWidth * 4);

  ctx.save();
  ctx.translate(point.x, point.y);
  ctx.rotate(angle);

  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = strokeWidth;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  switch (marker) {
    case 'arrow': {
      // Open arrow (V shape, not filled) - for navigable association
      const arrowAngle = Math.PI / 6; // 30 degrees
      ctx.beginPath();
      ctx.moveTo(-size * Math.cos(arrowAngle), -size * Math.sin(arrowAngle));
      ctx.lineTo(0, 0);
      ctx.lineTo(-size * Math.cos(arrowAngle), size * Math.sin(arrowAngle));
      ctx.stroke();
      break;
    }

    case 'triangle':
    case 'triangle-filled': {
      // Hollow or filled triangle - for inheritance/generalization
      const triHeight = size;
      const triWidth = size * 0.7;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(-triHeight, -triWidth / 2);
      ctx.lineTo(-triHeight, triWidth / 2);
      ctx.closePath();

      if (marker === 'triangle-filled') {
        ctx.fillStyle = strokeColor;
        ctx.fill();
      } else {
        // Hollow triangle - fill with background color
        ctx.fillStyle = fillColor || '#ffffff';
        ctx.fill();
        ctx.stroke();
      }
      break;
    }

    case 'diamond':
    case 'diamond-filled': {
      // Hollow or filled diamond - for aggregation/composition
      const diamondLength = size;
      const diamondWidth = size * 0.5;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(-diamondLength / 2, -diamondWidth / 2);
      ctx.lineTo(-diamondLength, 0);
      ctx.lineTo(-diamondLength / 2, diamondWidth / 2);
      ctx.closePath();

      if (marker === 'diamond-filled') {
        ctx.fillStyle = strokeColor;
        ctx.fill();
      } else {
        // Hollow diamond - fill with background color
        ctx.fillStyle = fillColor || '#ffffff';
        ctx.fill();
        ctx.stroke();
      }
      break;
    }

    case 'circle': {
      // Small circle - for interface ball notation
      const radius = size / 3;
      ctx.beginPath();
      ctx.arc(-radius - 2, 0, radius, 0, Math.PI * 2);
      ctx.fillStyle = fillColor || '#ffffff';
      ctx.fill();
      ctx.stroke();
      break;
    }

    case 'socket': {
      // Arc/socket - for interface socket notation (required interface)
      const radius = size / 2;
      ctx.beginPath();
      ctx.arc(-radius, 0, radius, Math.PI / 2, -Math.PI / 2);
      ctx.stroke();
      break;
    }
  }

  ctx.restore();
}

/**
 * Draw UML sequence marker at a connector endpoint.
 * The symbol is drawn aligned with the line direction.
 *
 * @param ctx - Canvas context
 * @param point - The endpoint position
 * @param angle - The angle of the line approaching this point (in radians)
 * @param marker - The UML sequence marker type to draw
 * @param strokeWidth - Base stroke width for scaling
 * @param strokeColor - Stroke color for the marker
 * @param fillColor - Fill color for markers (typically background or stroke color)
 */
function drawUMLSequenceMarker(
  ctx: CanvasRenderingContext2D,
  point: Vec2,
  angle: number,
  marker: UMLSequenceMarker,
  strokeWidth: number,
  strokeColor: string,
  _fillColor: string | null
): void {
  if (marker === 'none') return;

  const size = Math.max(12, strokeWidth * 4);

  ctx.save();
  ctx.translate(point.x, point.y);
  ctx.rotate(angle);

  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = strokeWidth;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  switch (marker) {
    case 'sync': {
      // Filled triangle arrow - synchronous call
      const arrowAngle = Math.PI / 6; // 30 degrees
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(-size * Math.cos(arrowAngle), -size * Math.sin(arrowAngle));
      ctx.lineTo(-size * Math.cos(arrowAngle), size * Math.sin(arrowAngle));
      ctx.closePath();
      ctx.fillStyle = strokeColor;
      ctx.fill();
      break;
    }

    case 'async': {
      // Open arrow (V shape) - asynchronous message
      const arrowAngle = Math.PI / 6; // 30 degrees
      ctx.beginPath();
      ctx.moveTo(-size * Math.cos(arrowAngle), -size * Math.sin(arrowAngle));
      ctx.lineTo(0, 0);
      ctx.lineTo(-size * Math.cos(arrowAngle), size * Math.sin(arrowAngle));
      ctx.stroke();
      break;
    }

    case 'reply': {
      // Open arrow with dashed line indicator - return message
      // The dashed line is handled by lineStyle, just draw open arrow
      const arrowAngle = Math.PI / 6;
      ctx.beginPath();
      ctx.moveTo(-size * Math.cos(arrowAngle), -size * Math.sin(arrowAngle));
      ctx.lineTo(0, 0);
      ctx.lineTo(-size * Math.cos(arrowAngle), size * Math.sin(arrowAngle));
      ctx.stroke();
      break;
    }

    case 'create': {
      // Dashed line with filled arrow - object creation
      // Similar to sync but used with dashed line style
      const arrowAngle = Math.PI / 6;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(-size * Math.cos(arrowAngle), -size * Math.sin(arrowAngle));
      ctx.lineTo(-size * Math.cos(arrowAngle), size * Math.sin(arrowAngle));
      ctx.closePath();
      ctx.fillStyle = strokeColor;
      ctx.fill();
      break;
    }

    case 'destroy': {
      // X marker - object destruction
      const xSize = size * 0.6;
      ctx.beginPath();
      ctx.moveTo(-xSize, -xSize);
      ctx.lineTo(xSize, xSize);
      ctx.moveTo(-xSize, xSize);
      ctx.lineTo(xSize, -xSize);
      ctx.stroke();
      break;
    }

    case 'lost': {
      // Filled circle at end - lost message
      const radius = size / 3;
      ctx.beginPath();
      ctx.arc(0, 0, radius, 0, Math.PI * 2);
      ctx.fillStyle = strokeColor;
      ctx.fill();
      break;
    }

    case 'found': {
      // Filled circle at start - found message
      const radius = size / 3;
      ctx.beginPath();
      ctx.arc(-size / 2, 0, radius, 0, Math.PI * 2);
      ctx.fillStyle = strokeColor;
      ctx.fill();
      break;
    }
  }

  ctx.restore();
}

/**
 * Get all points in the connector path (start, waypoints, end).
 */
function getPathPoints(shape: ConnectorShape): Vec2[] {
  const points: Vec2[] = [new Vec2(shape.x, shape.y)];

  // Straight mode ignores any waypoints, so a connector switched to Straight
  // with bends left over (e.g. via the right-click menu, which doesn't clear
  // them) draws as an actual straight line rather than a stale bent path.
  if (shape.routingMode !== 'straight' && shape.waypoints && shape.waypoints.length > 0) {
    for (const wp of shape.waypoints) {
      points.push(new Vec2(wp.x, wp.y));
    }
  }

  points.push(new Vec2(shape.x2, shape.y2));
  return points;
}

/**
 * Bisection steps used to refine the box exit onto a non-rectangular shape's
 * true outline. ~2^-12 of the box span — well under a pixel — and only run for
 * shapes whose outline is inset from their bounding box.
 */
const OUTLINE_CLIP_ITERATIONS = 12;

/**
 * Clip a connector endpoint that sits *inside* its bound shape — e.g. the
 * default `center` anchor — to the shape's edge, along the line toward the next
 * path point. This stops the drawn line and arrowhead at the shape's edge
 * instead of spearing through to its centre. Points already on or outside the
 * shape's bounding box (explicit edge anchors, floating endpoints) are returned
 * unchanged (same reference), so callers can cheaply detect a no-op.
 *
 * The box exit is exact for rectangles. For shapes whose outline is inset from
 * their bounding box — decision diamonds, ellipses, other library shapes — the
 * box exit lands outside the shape, so it is refined onto the true outline by
 * bisecting the handler's hit test along the ray (JP-302).
 */
export function clipPointToShapeBoundary(from: Vec2, toward: Vec2, shape: Shape): Vec2 {
  if (!shapeRegistry.hasHandler(shape.type)) return from;
  const handler = shapeRegistry.getHandler(shape.type);
  const bounds = handler.getBounds(shape);

  const inside =
    from.x > bounds.minX &&
    from.x < bounds.maxX &&
    from.y > bounds.minY &&
    from.y < bounds.maxY;
  if (!inside) return from;

  const dx = toward.x - from.x;
  const dy = toward.y - from.y;
  if (dx === 0 && dy === 0) return from;

  // Smallest positive parameter where the ray from `from` exits the box.
  let t = Infinity;
  if (dx > 0) t = Math.min(t, (bounds.maxX - from.x) / dx);
  else if (dx < 0) t = Math.min(t, (bounds.minX - from.x) / dx);
  if (dy > 0) t = Math.min(t, (bounds.maxY - from.y) / dy);
  else if (dy < 0) t = Math.min(t, (bounds.minY - from.y) / dy);

  if (!Number.isFinite(t) || t <= 0) return from;
  const boxExit = new Vec2(from.x + t * dx, from.y + t * dy);

  // Rectangles fill their box, so the box exit is the answer. For inset outlines
  // it falls outside the shape; refine onto the true edge. `from` is interior,
  // `boxExit` is outside the outline — bisect for the crossing.
  if (handler.hitTest(shape, boxExit)) return boxExit;

  let insidePt: Vec2 = from;
  let outsidePt: Vec2 = boxExit;
  for (let i = 0; i < OUTLINE_CLIP_ITERATIONS; i++) {
    const mid = new Vec2((insidePt.x + outsidePt.x) / 2, (insidePt.y + outsidePt.y) / 2);
    if (handler.hitTest(shape, mid)) insidePt = mid;
    else outsidePt = mid;
  }
  return outsidePt;
}

/**
 * Clip a connector's first and last path points to their bound shapes'
 * boundaries (see {@link clipPointToShapeBoundary}). Returns the input array
 * unchanged when neither endpoint needs clipping.
 */
export function clipConnectorEndpoints(
  points: Vec2[],
  shape: ConnectorShape,
  shapes: Record<string, Shape>
): Vec2[] {
  if (points.length < 2) return points;
  // A connector from a shape back to itself (a sequence self-message) is placed
  // by its anchors and loops outward: clipping each end toward the other, on the
  // same shape, would move them to its far edges.
  if (shape.startShapeId && shape.startShapeId === shape.endShapeId) return points;
  let result = points;

  if (shape.startShapeId) {
    const startShape = shapes[shape.startShapeId];
    if (startShape && startShape.type !== 'connector') {
      const clipped = clipPointToShapeBoundary(points[0]!, points[1]!, startShape);
      if (clipped !== points[0]) {
        if (result === points) result = [...points];
        result[0] = clipped;
      }
    }
  }

  const last = points.length - 1;
  if (shape.endShapeId) {
    const endShape = shapes[shape.endShapeId];
    if (endShape && endShape.type !== 'connector') {
      const clipped = clipPointToShapeBoundary(points[last]!, points[last - 1]!, endShape);
      if (clipped !== points[last]) {
        if (result === points) result = [...points];
        result[last] = clipped;
      }
    }
  }

  return result;
}

/**
 * Calculate the total length of a path.
 */
function calculatePathLength(points: Vec2[]): number {
  let length = 0;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    length += Vec2.distance(prev, curr);
  }
  return length;
}

/** Samples taken along each segment when smoothing a curved connector. */
const CURVE_SAMPLES_PER_SEGMENT = 12;

/**
 * A point on the Catmull-Rom spline (tau = 1/2) through p1→p2, using p0/p3 as
 * the neighbouring tangents. The spline interpolates its control points, so the
 * curve passes through every waypoint.
 */
function catmullRom(p0: Vec2, p1: Vec2, p2: Vec2, p3: Vec2, t: number): Vec2 {
  const t2 = t * t;
  const t3 = t2 * t;
  const x =
    0.5 *
    (2 * p1.x +
      (-p0.x + p2.x) * t +
      (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 +
      (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3);
  const y =
    0.5 *
    (2 * p1.y +
      (-p0.y + p2.y) * t +
      (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 +
      (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3);
  return new Vec2(x, y);
}

/**
 * Smooth a polyline into a dense point list following a Catmull-Rom spline
 * through its points. Endpoints are duplicated as phantom neighbours so the
 * curve starts/ends exactly at the first/last point. Returns the input
 * unchanged for fewer than 3 points (nothing to smooth).
 */
function sampleSmoothCurve(points: Vec2[]): Vec2[] {
  if (points.length < 3) return points;
  const out: Vec2[] = [points[0]!];
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i - 1] ?? points[i]!;
    const p1 = points[i]!;
    const p2 = points[i + 1]!;
    const p3 = points[i + 2] ?? p2;
    for (let s = 1; s <= CURVE_SAMPLES_PER_SEGMENT; s++) {
      out.push(catmullRom(p0, p1, p2, p3, s / CURVE_SAMPLES_PER_SEGMENT));
    }
  }
  return out;
}

/**
 * Stroke a→b but skip every portion that falls inside one of `boxes` (the gaps
 * behind labels). A connector breaks at ALL label boxes in the frame — its own
 * and every other connector's — so no line is ever drawn through a label's text
 * (JP-353). Overlapping boxes are merged before stroking the complement.
 */
function strokeSegmentWithGaps(ctx: CanvasRenderingContext2D, a: Vec2, b: Vec2, boxes: Box[]): void {
  // Collect the [t0,t1] sub-intervals of this segment covered by any box.
  const intervals: Array<[number, number]> = [];
  for (const box of boxes) {
    const overlap = segmentBoxOverlap(a, b, box);
    if (overlap) intervals.push(overlap);
  }

  if (intervals.length === 0) {
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    return;
  }

  // Merge the covered intervals so adjacent/overlapping gaps don't create
  // zero-length stubs, then stroke the complement within [0,1].
  intervals.sort((p, q) => p[0] - q[0]);
  const merged: Array<[number, number]> = [];
  for (const iv of intervals) {
    const last = merged[merged.length - 1];
    if (last && iv[0] <= last[1]) {
      last[1] = Math.max(last[1], iv[1]);
    } else {
      merged.push([iv[0], iv[1]]);
    }
  }

  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) {
      ctx.beginPath();
      ctx.moveTo(a.x + cursor * dx, a.y + cursor * dy);
      ctx.lineTo(a.x + start * dx, a.y + start * dy);
      ctx.stroke();
    }
    cursor = Math.max(cursor, end);
  }
  if (cursor < 1) {
    ctx.beginPath();
    ctx.moveTo(a.x + cursor * dx, a.y + cursor * dy);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
}

/**
 * Get a point along the path at position t (0-1).
 */
export function getPointAlongPath(points: Vec2[], t: number): { point: Vec2; angle: number } {
  if (points.length < 2) {
    return { point: points[0] ?? new Vec2(0, 0), angle: 0 };
  }

  const totalLength = calculatePathLength(points);
  const targetLength = t * totalLength;

  let accumulatedLength = 0;

  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    const segmentLength = Vec2.distance(prev, curr);

    if (accumulatedLength + segmentLength >= targetLength) {
      // Found the segment
      const segmentT = (targetLength - accumulatedLength) / segmentLength;
      const x = prev.x + segmentT * (curr.x - prev.x);
      const y = prev.y + segmentT * (curr.y - prev.y);
      const angle = Math.atan2(curr.y - prev.y, curr.x - prev.x);
      return { point: new Vec2(x, y), angle };
    }

    accumulatedLength += segmentLength;
  }

  // Return end point
  const lastIdx = points.length - 1;
  const lastPoint = points[lastIdx]!;
  const secondLastPoint = points[lastIdx - 1]!;
  const angle = Math.atan2(
    lastPoint.y - secondLastPoint.y,
    lastPoint.x - secondLastPoint.x
  );
  return { point: lastPoint, angle };
}

/**
 * Render a connector label with optional background.
 */
function renderConnectorLabel(
  ctx: CanvasRenderingContext2D,
  label: string,
  position: Vec2,
  fontSize: number,
  color: string,
  backgroundColor?: string,
  offsetX: number = 0,
  offsetY: number = 0,
  overflow?: LabelOverflow,
  strokeColor?: string,
  fontFamily?: string
): void {
  // Background tri-state, resolved here so the label engine stays generic:
  //   undefined            → legacy default white pill (with subtle border)
  //   '' (or 'transparent') → user chose No Fill; no pill
  //   <colour>             → that colour, no border
  // Background tri-state. Unset (undefined) now reads as transparent — no pill —
  // the same as an explicit "No Fill". The connector line is instead broken
  // behind the label (see the line-break in render) so text stays readable
  // without an opaque box. Only an explicit colour draws a pill.
  const noBackground =
    backgroundColor === undefined || backgroundColor === '' || backgroundColor === 'transparent';
  const pillColor = noBackground ? undefined : backgroundColor;
  const textStroke =
    strokeColor && strokeColor !== '' && strokeColor !== 'transparent'
      ? { color: strokeColor, width: Math.max(2, fontSize * 0.16) }
      : undefined;

  ctx.save();
  ctx.translate(position.x, position.y);
  renderLabel(ctx, {
    text: label,
    spec: CONNECTOR_LABEL_SPEC,
    overflow,
    // Bound the label width so long text wraps to a finite pill instead of
    // stretching indefinitely; height allows a few wrapped lines before clip.
    boxWidth: CONNECTOR_LABEL_MAX_WIDTH,
    boxHeight: fontSize * 6,
    fontSize,
    fontFamily,
    color,
    textStroke,
    background: pillColor,
    backgroundBorder: false,
    backgroundPadX: 8,
    backgroundPadY: 8,
    anchor: { textAlign: 'center', textBaseline: 'middle' },
    offsetX,
    offsetY,
  });
  ctx.restore();
}

/**
 * Calculate point-to-line-segment distance.
 */
function pointToLineDistance(point: Vec2, lineStart: Vec2, lineEnd: Vec2): number {
  const dx = lineEnd.x - lineStart.x;
  const dy = lineEnd.y - lineStart.y;
  const lengthSquared = dx * dx + dy * dy;

  if (lengthSquared === 0) {
    // Line segment is a point
    return Vec2.distance(point, lineStart);
  }

  // Calculate projection of point onto line
  const t = Math.max(
    0,
    Math.min(
      1,
      ((point.x - lineStart.x) * dx + (point.y - lineStart.y) * dy) / lengthSquared
    )
  );

  const projection = new Vec2(lineStart.x + t * dx, lineStart.y + t * dy);

  return Vec2.distance(point, projection);
}

// Per-frame memoization of resolved path points. A labeled connector resolves
// its points up to three times a frame (gap-box collection, line draw, label
// overlay); caching collapses that to one compute. Keyed by shape id and scoped
// to the active RenderContext object — a new frame brings a new context, which
// invalidates the cache. Bypassed entirely outside a frame (no context).
let pointsCacheToken: RenderContext | null = null;
const pointsCache = new Map<string, Vec2[]>();

/**
 * Resolve the full set of world-space path points for a connector, applying the
 * same transforms the renderer uses: endpoint clipping to bound shapes (when a
 * render context is active), self-message loop routing, and curved-mode
 * smoothing. Shared by `render` (to draw the line), `renderOverlay` (to place
 * the label), gap-box collection and the minimap, so they all stay in
 * lock-step.
 */
export function resolveConnectorPoints(shape: ConnectorShape): Vec2[] {
  const renderCtx = getRenderContext();
  if (renderCtx) {
    if (renderCtx !== pointsCacheToken) {
      pointsCacheToken = renderCtx;
      pointsCache.clear();
    }
    const cached = pointsCache.get(shape.id);
    if (cached) return cached;
  }

  // Get all path points (handle self-message routing)
  let points = getPathPoints(shape);

  // Clip endpoints bound to a shape with an interior anchor (the default
  // 'center') to that shape's edge, so the line/arrowhead touch the boundary
  // instead of running to the centre. Needs the live shapes from the render
  // context; outside a frame the raw points are used.
  if (renderCtx) {
    points = clipConnectorEndpoints(points, shape, renderCtx.shapes);
  }

  // Self-message routing: when both endpoints connect to the same shape
  // Route the connector as a loop to the right
  if (shape.startShapeId && shape.startShapeId === shape.endShapeId && points.length === 2) {
    const start = points[0]!;
    const end = points[1]!;
    const loopWidth = shape.selfMessageWidth ?? 30;
    const loopHeight = Math.abs(end.y - start.y) || 40;

    // Create a loop that goes to the right and down
    points = [
      start,
      new Vec2(start.x + loopWidth, start.y),
      new Vec2(start.x + loopWidth, start.y + loopHeight),
      new Vec2(end.x, end.y),
    ];
  }

  // Curved mode: smooth the polyline into a dense Catmull-Rom curve through
  // its waypoints. Everything downstream (stroke, arrowhead tangent, label
  // arc-length placement) then operates on the smoothed points with no
  // special-casing. A 2-point path has nothing to smooth and stays straight.
  if (shape.routingMode === 'curved' && points.length >= 3) {
    points = sampleSmoothCurve(points);
  }

  if (renderCtx) pointsCache.set(shape.id, points);
  return points;
}

/**
 * Compute the world-space gap box for a connector's label — the rectangle the
 * line is broken behind so the text reads cleanly. Returns null when the
 * connector has no label, or when its label has an opaque pill (the pill is its
 * own background, so the line is not broken). Mutates `ctx.font` for measuring.
 */
function computeConnectorLabelBox(
  ctx: CanvasRenderingContext2D,
  shape: ConnectorShape,
  points: Vec2[]
): Box | null {
  if (!shape.label || !shape.label.trim() || points.length < 2) return null;
  const labelBg = shape.labelBackground;
  const labelHasPill = labelBg !== undefined && labelBg !== '' && labelBg !== 'transparent';
  if (labelHasPill) return null;

  const { point } = getPointAlongPath(points, shape.labelPosition ?? 0.5);
  const labelFontSize = shape.labelFontSize ?? 12;
  const cx = point.x + (shape.labelOffsetX ?? 0);
  const cy = point.y + (shape.labelOffsetY ?? 0);
  // An equation's own size, once it has been drawn; until then its source shows.
  const equation = isLatexText(shape.label) ? knownSize(extractLatex(shape.label), true) : undefined;
  let halfW: number;
  let halfH = labelFontSize / 2 + 4;
  if (equation) {
    halfW = (equation.width * labelFontSize) / 2 + 6;
    halfH = Math.max(halfH, ((equation.ascent + equation.depth) * labelFontSize) / 2 + 4);
  } else {
    ctx.font = `${labelFontSize}px ${canvasFont(shape.labelFontFamily)}`;
    halfW = ctx.measureText(shape.label).width / 2 + 6;
  }
  return new Box(cx - halfW, cy - halfH, cx + halfW, cy + halfH);
}

/**
 * Collect the label gap boxes for every connector in `shapes` (JP-353). The
 * renderer/exporter publishes the result on the RenderContext so each connector
 * can break its line at all of them, not just its own. Hidden connectors are
 * skipped (their lines are not drawn).
 */
export function collectConnectorLabelGapBoxes(
  ctx: CanvasRenderingContext2D,
  shapes: Record<string, Shape>
): Box[] {
  const boxes: Box[] = [];
  for (const id in shapes) {
    const shape = shapes[id];
    if (!shape || shape.type !== 'connector' || !shape.visible) continue;
    const connector = shape as ConnectorShape;
    const box = computeConnectorLabelBox(ctx, connector, resolveConnectorPoints(connector));
    if (box) boxes.push(box);
  }
  return boxes;
}

/**
 * Connector shape handler implementation.
 */
export const connectorHandler: ShapeHandler<ConnectorShape> = {
  /**
   * Render a connector to the canvas context.
   * Note: This method needs access to all shapes to resolve endpoints.
   * The actual rendering uses cached x, y, x2, y2 values.
   */
  render(ctx: CanvasRenderingContext2D, shape: ConnectorShape): void {
    const { stroke, strokeWidth, opacity, lineStyle, flowType } = shape;
    const startArrowStyle = resolveArrowStyle(shape, 'start');
    const endArrowStyle = resolveArrowStyle(shape, 'end');

    ctx.save();
    ctx.globalAlpha = opacity;

    // Resolve the routed path (endpoint clipping, self-message loop, curve
    // smoothing). The connector label is drawn in a deferred overlay pass
    // (`renderOverlay`) so it sits above other connectors instead of being
    // buried by their lines — see JP-353.
    const points = resolveConnectorPoints(shape);

    // Draw the line(s)
    if (stroke && strokeWidth > 0 && points.length >= 2) {
      ctx.lineWidth = strokeWidth;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      // Apply line style: flowType 'object' uses dashed, otherwise use lineStyle
      const effectiveLineStyle = flowType === 'object' ? 'dashed' : lineStyle;
      if (effectiveLineStyle === 'dashed') {
        ctx.setLineDash([8, 4]);
      } else {
        ctx.setLineDash([]);
      }

      // Break the line behind label text so it reads cleanly without a box (the
      // line is otherwise transparent through the label). A connector breaks at
      // EVERY connector label's box in the frame — not just its own — so an
      // overlapping connector never draws a line through another's label
      // (JP-353). The frame's box set is published on the render context; with
      // no context (standalone render / tests) we fall back to this connector's
      // own label box only.
      const rc = getRenderContext();
      let gapBoxes: Box[];
      if (rc?.connectorLabelGapBoxes) {
        gapBoxes = rc.connectorLabelGapBoxes;
      } else {
        const ownBox = computeConnectorLabelBox(ctx, shape, points);
        gapBoxes = ownBox ? [ownBox] : [];
      }

      if (isAutoColor(stroke)) {
        // Each leg in runs that contrast with what lies beneath them, so a
        // connector crossing dark and light backgrounds reads over both.
        for (let i = 1; i < points.length; i++) {
          const a = points[i - 1]!;
          const b = points[i]!;
          for (const run of resolveLegRuns(stroke, a, b, shape.id, strokeWidth)) {
            ctx.strokeStyle = run.color;
            strokeSegmentWithGaps(ctx, a.lerp(b, run.t0), a.lerp(b, run.t1), gapBoxes);
          }
        }
      } else {
        ctx.strokeStyle = stroke;
        for (let i = 1; i < points.length; i++) {
          strokeSegmentWithGaps(ctx, points[i - 1]!, points[i]!, gapBoxes);
        }
      }

      // Reset dash for markers (they should always be solid)
      ctx.setLineDash([]);

      // Calculate angles for arrows/cardinality/markers
      const arrowSize = strokeWidth * 4;

      // Infer connectorType for backwards compatibility
      // Priority: sequence markers > cardinality > UML class markers
      // If sequence markers are set but no connectorType, treat as 'uml-sequence'
      // If cardinality is set but no connectorType, treat as 'erd'
      // If UML class markers are set but no connectorType, treat as 'uml-class'
      const connectorType = shape.connectorType ||
        ((shape.startSequenceMarker || shape.endSequenceMarker) ? 'uml-sequence' :
        ((shape.startCardinality || shape.endCardinality) ? 'erd' :
        ((shape.startUMLMarker || shape.endUMLMarker) ? 'uml-class' : 'default')));

      // Draw start endpoint
      // Priority: UML sequence markers > UML class markers > ERD cardinality > arrows
      if (points.length >= 2) {
        const p0 = points[0]!;
        const p1 = points[1]!;
        const startAngle = Math.atan2(p1.y - p0.y, p1.x - p0.x);
        // Colour the arrowhead/marker like the run of the line it attaches to,
        // rather than resolving AUTO contrast at the endpoint itself: the
        // endpoint sits on the hitched shape, so a light shape would force a
        // dark tip that disjoints from the (background-resolved) line. A run
        // that only touches the shape's edge folds into the next, so the head
        // stays uniform with the line (JP-137, DSK-215).
        const startStroke = resolveLegRuns(stroke, p0, p1, shape.id, strokeWidth)[0]!.color;

        if (connectorType === 'uml-sequence' && shape.startSequenceMarker && shape.startSequenceMarker !== 'none') {
          // Draw UML sequence marker
          drawUMLSequenceMarker(ctx, p0, startAngle + Math.PI, shape.startSequenceMarker, strokeWidth, startStroke, shape.fill);
        } else if (connectorType === 'uml-class' && shape.startUMLMarker && shape.startUMLMarker !== 'none') {
          // Draw UML class marker
          drawUMLClassMarker(ctx, p0, startAngle + Math.PI, shape.startUMLMarker, strokeWidth, startStroke, shape.fill);
        } else if (connectorType === 'erd' && shape.startCardinality && shape.startCardinality !== 'none') {
          // Draw ERD cardinality symbol
          ctx.strokeStyle = startStroke;
          drawCardinalitySymbol(ctx, p0, startAngle + Math.PI, shape.startCardinality, strokeWidth);
        } else if (startArrowStyle !== 'none') {
          // Draw regular arrowhead in the chosen style.
          ctx.fillStyle = startStroke;
          ctx.strokeStyle = startStroke;
          drawArrowHead(ctx, p0, startAngle + Math.PI, arrowSize, startArrowStyle, strokeWidth);
        }
      }

      // Draw end endpoint
      // Priority: UML sequence markers > UML class markers > ERD cardinality > arrows
      if (points.length >= 2) {
        const lastIdx = points.length - 1;
        const lastPt = points[lastIdx]!;
        const secondLastPt = points[lastIdx - 1]!;
        const endAngle = Math.atan2(lastPt.y - secondLastPt.y, lastPt.x - secondLastPt.x);
        // Match the run the head attaches to (see start endpoint note above) so
        // the arrowhead stays uniform with the line instead of resolving
        // contrast on the hitched shape under the endpoint (JP-137).
        const endRuns = resolveLegRuns(stroke, secondLastPt, lastPt, shape.id, strokeWidth);
        const endStroke = endRuns[endRuns.length - 1]!.color;

        if (connectorType === 'uml-sequence' && shape.endSequenceMarker && shape.endSequenceMarker !== 'none') {
          // Draw UML sequence marker
          drawUMLSequenceMarker(ctx, lastPt, endAngle, shape.endSequenceMarker, strokeWidth, endStroke, shape.fill);
        } else if (connectorType === 'uml-class' && shape.endUMLMarker && shape.endUMLMarker !== 'none') {
          // Draw UML class marker
          drawUMLClassMarker(ctx, lastPt, endAngle, shape.endUMLMarker, strokeWidth, endStroke, shape.fill);
        } else if (connectorType === 'erd' && shape.endCardinality && shape.endCardinality !== 'none') {
          // Draw ERD cardinality symbol
          ctx.strokeStyle = endStroke;
          drawCardinalitySymbol(ctx, lastPt, endAngle, shape.endCardinality, strokeWidth);
        } else if (endArrowStyle !== 'none') {
          // Draw regular arrowhead in the chosen style.
          ctx.fillStyle = endStroke;
          ctx.strokeStyle = endStroke;
          drawArrowHead(ctx, lastPt, endAngle, arrowSize, endArrowStyle, strokeWidth);
        }
      }
    }

    // Draw message number if present (for sequence diagrams)
    if (shape.messageNumber && shape.messageNumber.trim()) {
      const { point, angle } = getPointAlongPath(points, 0.1); // Near the start
      const fontSize = shape.labelFontSize ?? 12;
      const rawColor = shape.labelColor ?? stroke ?? '#000000';
      const color = resolveStrokeAtPoint(rawColor, point, shape.id) ?? rawColor;

      ctx.save();
      ctx.font = `${fontSize}px ${canvasFont(shape.labelFontFamily)}`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillStyle = color;

      // Position above the line
      const offsetY = -8;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const perpX = -sin * offsetY;
      const perpY = cos * offsetY;

      ctx.fillText(shape.messageNumber + ':', point.x + perpX, point.y + perpY);
      ctx.restore();
    }

    // The connector label is intentionally NOT drawn here — it is deferred to
    // `renderOverlay` so it paints above all connector bodies (JP-353). The
    // line was still broken behind it above via `labelGapBox`, so the own-line
    // "cut" is preserved.

    // Draw guard condition if present (for activity diagrams)
    if (shape.guardCondition && shape.guardCondition.trim()) {
      const guardPosition = shape.guardPosition ?? 0.2; // Near the start by default
      const { point } = getPointAlongPath(points, guardPosition);
      const fontSize = shape.labelFontSize ?? 12;
      const rawColor = shape.labelColor ?? stroke ?? '#000000';
      const color = resolveStrokeAtPoint(rawColor, point, shape.id) ?? rawColor;
      const guardText = `[${shape.guardCondition}]`;

      ctx.save();
      ctx.font = `${fontSize}px ${canvasFont(shape.labelFontFamily)}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';

      // Draw with white background for readability
      const metrics = ctx.measureText(guardText);
      const padding = 2;
      const bgWidth = metrics.width + padding * 2;
      const bgHeight = fontSize + padding;

      ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
      ctx.fillRect(
        point.x - bgWidth / 2,
        point.y - bgHeight - 4,
        bgWidth,
        bgHeight
      );

      ctx.fillStyle = color;
      ctx.fillText(guardText, point.x, point.y - 6);
      ctx.restore();
    }

    ctx.restore();
  },

  /**
   * Deferred label render (JP-353). Drawn by the Renderer after every shape has
   * rendered its body, so a connector's label sits above other connectors'
   * lines instead of being buried by them. The own-line gap behind the label is
   * still produced in `render` (via `labelGapBox`); only the text moves here.
   */
  renderOverlay(ctx: CanvasRenderingContext2D, shape: ConnectorShape): void {
    if (!shape.label || !shape.label.trim()) return;

    const points = resolveConnectorPoints(shape);
    if (points.length < 2) return;

    ctx.save();
    // Match the body's opacity exactly (render() uses shape.opacity).
    ctx.globalAlpha = shape.opacity;

    const labelPosition = shape.labelPosition ?? 0.5;
    const { point } = getPointAlongPath(points, labelPosition);
    const fontSize = shape.labelFontSize ?? 12;
    const rawColor = shape.labelColor ?? shape.stroke ?? '#000000';
    const color = resolveStrokeAtPoint(rawColor, point, shape.id) ?? rawColor;
    const backgroundColor = shape.labelBackground;
    const offsetX = shape.labelOffsetX ?? 0;
    const offsetY = shape.labelOffsetY ?? 0;

    renderConnectorLabel(ctx, shape.label, point, fontSize, color, backgroundColor, offsetX, offsetY, shape.labelOverflow, shape.labelStrokeColor, shape.labelFontFamily);

    ctx.restore();
  },

  /**
   * Test if a world point is on the connector line (or any segment).
   */
  hitTest(shape: ConnectorShape, worldPoint: Vec2): boolean {
    const points = getPathPoints(shape);
    const hitTolerance = Math.max(5, shape.strokeWidth);

    // Check each line segment
    for (let i = 1; i < points.length; i++) {
      const prev = points[i - 1]!;
      const curr = points[i]!;
      const distance = pointToLineDistance(worldPoint, prev, curr);
      if (distance <= hitTolerance) {
        return true;
      }
    }

    return false;
  },

  /**
   * Get the axis-aligned bounding box of the connector (including all waypoints).
   */
  getBounds(shape: ConnectorShape): Box {
    const points = getPathPoints(shape);
    const { strokeWidth } = shape;
    const padding = strokeWidth / 2 + 5; // Extra padding for arrows

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const point of points) {
      minX = Math.min(minX, point.x);
      minY = Math.min(minY, point.y);
      maxX = Math.max(maxX, point.x);
      maxY = Math.max(maxY, point.y);
    }

    return new Box(minX - padding, minY - padding, maxX + padding, maxY + padding);
  },

  /**
   * Get the handles for the connector (start and end points).
   */
  getHandles(shape: ConnectorShape): Handle[] {
    return [
      {
        type: 'left',
        x: shape.x,
        y: shape.y,
        cursor: 'move',
      },
      {
        type: 'right',
        x: shape.x2,
        y: shape.y2,
        cursor: 'move',
      },
    ];
  },

  /**
   * Create a new connector at the given position.
   */
  create(position: Vec2, id: string): ConnectorShape {
    return {
      id,
      type: 'connector',
      x: position.x,
      y: position.y,
      x2: position.x + 100,
      y2: position.y,
      rotation: DEFAULT_CONNECTOR.rotation,
      opacity: DEFAULT_CONNECTOR.opacity,
      locked: DEFAULT_CONNECTOR.locked,
      visible: DEFAULT_CONNECTOR.visible,
      fill: DEFAULT_CONNECTOR.fill,
      stroke: DEFAULT_CONNECTOR.stroke,
      strokeWidth: DEFAULT_CONNECTOR.strokeWidth,
      startShapeId: DEFAULT_CONNECTOR.startShapeId,
      startAnchor: DEFAULT_CONNECTOR.startAnchor,
      endShapeId: DEFAULT_CONNECTOR.endShapeId,
      endAnchor: DEFAULT_CONNECTOR.endAnchor,
      startArrow: DEFAULT_CONNECTOR.startArrow,
      endArrow: DEFAULT_CONNECTOR.endArrow,
      routingMode: DEFAULT_CONNECTOR.routingMode,
    };
  },

  /**
   * In-place label edit target: the mid-path point (or `labelPosition` along
   * the route), so double-click edits a connector's midpoint label (JP-102).
   */
  getLabelEditTarget(shape: ConnectorShape) {
    const points = getPathPoints(shape);
    const t = shape.labelPosition ?? 0.5;
    const { point } = getPointAlongPath(points, t);
    const fontSize = shape.labelFontSize ?? 12;
    return {
      field: 'label' as const,
      worldRect: {
        cx: point.x + (shape.labelOffsetX ?? 0),
        cy: point.y + (shape.labelOffsetY ?? 0),
        width: 120,
        height: fontSize * 1.5,
      },
      fontSize,
      align: 'center' as const,
      rotation: 0,
    };
  },
};

// Register the connector handler
shapeRegistry.register('connector', connectorHandler);

/**
 * Update connector endpoints based on connected shapes.
 * Call this when shapes move to keep connectors attached.
 */
export function updateConnectorEndpoints(
  connector: ConnectorShape,
  shapes: Record<string, Shape>
): Partial<ConnectorShape> {
  const updates: Partial<ConnectorShape> = {};

  // Update start point if connected
  if (connector.startShapeId) {
    const startPoint = getConnectorStartPoint(connector, shapes);
    updates.x = startPoint.x;
    updates.y = startPoint.y;
  }

  // Update end point if connected
  if (connector.endShapeId) {
    const endPoint = getConnectorEndPoint(connector, shapes);
    updates.x2 = endPoint.x;
    updates.y2 = endPoint.y;
  }

  return updates;
}

/**
 * Choose the connector anchor *sides* that match the two shapes' current
 * relative geometry — the dominant axis between their centers. Mirrors the
 * relay's `edge_anchors` grid/defensive branch (relay/src/mcp/layout/mod.rs) so
 * a re-layout or route rebuild re-seats a connector on the correct faces rather
 * than honoring the sides baked at create/generate time. Without this, a node
 * move (e.g. a collaborator's edit, or a TB→LR re-layout) leaves the stored
 * `startAnchor`/`endAnchor` facing the wrong way, the endpoints attach to the
 * wrong faces, and the orthogonal route tangles with no re-layout able to
 * recover it (JP-321). Geometry-only ⇒ direction-agnostic and idempotent.
 *
 * Returns `null` for the degenerate case (same shape on both ends, or
 * coincident centers) where there is no meaningful dominant axis — the caller
 * leaves the existing anchors untouched.
 */
export function chooseConnectorAnchors(
  startShape: Shape,
  endShape: Shape
): { startAnchor: AnchorPosition; endAnchor: AnchorPosition } | null {
  if (startShape.id === endShape.id) return null;
  const dx = endShape.x - startShape.x;
  const dy = endShape.y - startShape.y;
  if (dx === 0 && dy === 0) return null;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0
      ? { startAnchor: 'right', endAnchor: 'left' }
      : { startAnchor: 'left', endAnchor: 'right' };
  }
  return dy >= 0
    ? { startAnchor: 'bottom', endAnchor: 'top' }
    : { startAnchor: 'top', endAnchor: 'bottom' };
}

/**
 * The anchors a rebuild gives a connector between two shapes: the sides facing
 * each other (`chooseConnectorAnchors`), except that an anchor naming a place
 * on its shape keeps its place and only turns to face the other shape: an ERD
 * attribute's row (`attr-3-left` becomes `attr-3-right`), a height down a
 * sequence lifeline or activation bar (`lifeline-y120-right`). A place with no
 * side (`lifeline-y120`) is kept as it is. A rebuild used to replace them with
 * plain sides, so a connector lost the row it was attached to.
 */
export function reseatConnectorAnchors(
  connector: Pick<ConnectorShape, 'startAnchor' | 'endAnchor'>,
  startShape: Shape,
  endShape: Shape
): { startAnchor: AnchorPosition; endAnchor: AnchorPosition } | null {
  const chosen = chooseConnectorAnchors(startShape, endShape);
  if (!chosen) return null;
  const rightward = endShape.x - startShape.x >= 0;
  const reseat = (current: AnchorPosition, side: AnchorPosition, facing: 'left' | 'right'): AnchorPosition => {
    if (isStandardAnchorPosition(current)) return side;
    const place = /^(.+)-(?:left|right)$/.exec(current);
    return place ? `${place[1]}-${facing}` : current;
  };
  return {
    startAnchor: reseat(connector.startAnchor, chosen.startAnchor, rightward ? 'right' : 'left'),
    endAnchor: reseat(connector.endAnchor, chosen.endAnchor, rightward ? 'left' : 'right'),
  };
}

/**
 * Find the closest anchor on a shape to a given point.
 */
export function findClosestAnchor(
  shape: Shape,
  point: Vec2,
  maxDistance: number = Infinity
): { anchor: Anchor; distance: number } | null {
  if (!shapeRegistry.hasHandler(shape.type)) return null;
  const handler = shapeRegistry.getHandler(shape.type);
  if (!handler.getAnchors) return null;

  const anchors = handler.getAnchors(shape);
  let closest: { anchor: Anchor; distance: number } | null = null;

  for (const anchor of anchors) {
    const distance = Vec2.distance(new Vec2(anchor.x, anchor.y), point);
    if (distance <= maxDistance && (!closest || distance < closest.distance)) {
      closest = { anchor, distance };
    }
  }

  return closest;
}
