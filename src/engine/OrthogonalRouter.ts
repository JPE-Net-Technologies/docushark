/**
 * OrthogonalRouter - Calculates orthogonal (right-angle) paths for connectors.
 *
 * This module provides L-shaped and Z-shaped Manhattan routing for connectors
 * that use orthogonal routing mode. The algorithm:
 * 1. Exits horizontally from left/right anchors, vertically from top/bottom
 * 2. Creates minimal-bend paths between endpoints
 * 3. Supports obstacle avoidance using expanded bounding boxes
 */

import { Vec2 } from '../math/Vec2';
import { Box } from '../math/Box';
import { Shape, ConnectorShape, AnchorPosition } from '../shapes/Shape';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import type { SpatialIndex } from './SpatialIndex';
import { routeOrthogonalAvoiding } from './orthogonalRouterCore';

/**
 * Direction vectors for standard anchor positions.
 * Defines the initial exit direction from an anchor.
 */
const STANDARD_ANCHOR_DIRECTIONS: Record<string, Vec2> = {
  top: new Vec2(0, -1),
  bottom: new Vec2(0, 1),
  left: new Vec2(-1, 0),
  right: new Vec2(1, 0),
  center: new Vec2(0, 0), // Center anchor - direction determined by target
};

/**
 * Get the direction vector for an anchor position.
 * Handles both standard anchors ('top', 'left', etc.) and custom anchors
 * with direction suffixes (e.g., 'attr-0-left', 'attr-2-right').
 *
 * @param anchor - The anchor position string
 * @returns Direction vector, or undefined if direction should be inferred
 */
function getAnchorDirection(anchor: AnchorPosition): Vec2 | undefined {
  // Check standard anchors first
  if (anchor in STANDARD_ANCHOR_DIRECTIONS) {
    return STANDARD_ANCHOR_DIRECTIONS[anchor];
  }

  // Handle custom anchors with direction suffixes
  // Pattern: '*-left', '*-right', '*-top', '*-bottom'
  if (anchor.endsWith('-left')) {
    return STANDARD_ANCHOR_DIRECTIONS['left'];
  }
  if (anchor.endsWith('-right')) {
    return STANDARD_ANCHOR_DIRECTIONS['right'];
  }
  if (anchor.endsWith('-top')) {
    return STANDARD_ANCHOR_DIRECTIONS['top'];
  }
  if (anchor.endsWith('-bottom')) {
    return STANDARD_ANCHOR_DIRECTIONS['bottom'];
  }

  // Unknown anchor format - return undefined to trigger inference
  return undefined;
}

/**
 * Minimum distance to extend from anchor before turning.
 */
const MIN_STUB_LENGTH = 20;

/**
 * Padding around shapes for obstacle avoidance.
 */
const OBSTACLE_PADDING = 15;

/**
 * Padding around the two shapes a connector joins, just enough to tell when a
 * route would cross one.
 */
const CONNECTED_SHAPE_PADDING = 2;

/**
 * Calculate an orthogonal path between two points.
 *
 * @param startPoint - Start position
 * @param endPoint - End position
 * @param startAnchor - Anchor position at start (affects exit direction)
 * @param endAnchor - Anchor position at end (affects entry direction)
 * @param shapes - All shapes for obstacle avoidance (optional)
 * @param excludeIds - Shape IDs to exclude from obstacle detection
 * @returns Array of waypoints (excluding start and end points)
 */
export function calculateOrthogonalPath(
  startPoint: Vec2,
  endPoint: Vec2,
  startAnchor?: AnchorPosition,
  endAnchor?: AnchorPosition,
  shapes?: Record<string, Shape>,
  excludeIds?: Set<string>,
  startShapeId?: string,
  endShapeId?: string,
  obstacleIndex?: SpatialIndex
): Array<{ x: number; y: number }> {
  // Get exit and entry directions: an edge anchor's side, standard or custom
  // (getAnchorDirection); for a center anchor, no anchor or an unknown one,
  // inferred from the relative position.
  const startSide = startAnchor && startAnchor !== 'center' ? getAnchorDirection(startAnchor) : undefined;
  const endSide = endAnchor && endAnchor !== 'center' ? getAnchorDirection(endAnchor) : undefined;
  const startDir = startSide ?? inferDirection(startPoint, endPoint);
  const endDir = endSide ?? inferDirection(endPoint, startPoint);

  // Calculate stub points (extend from anchors before turning)
  const startStub = new Vec2(
    startPoint.x + startDir.x * MIN_STUB_LENGTH,
    startPoint.y + startDir.y * MIN_STUB_LENGTH
  );
  const endStub = new Vec2(
    endPoint.x + endDir.x * MIN_STUB_LENGTH,
    endPoint.y + endDir.y * MIN_STUB_LENGTH
  );

  // Determine if start direction is horizontal or vertical
  const startHorizontal = Math.abs(startDir.x) > Math.abs(startDir.y);
  const endHorizontal = Math.abs(endDir.x) > Math.abs(endDir.y);

  // Get obstacles for validation. When a spatial index is available, restrict
  // the obstacle lookup to the connector's corridor: the bounding box of the
  // two endpoints and the two joined shapes, grown by the stub length (the
  // farthest a candidate path bends out from an endpoint) plus the obstacle
  // padding (so an obstacle whose padded box just reaches a corridor-edge
  // segment is still included). Every candidate path produced by
  // `generatePathCandidates` lies inside the endpoints' part of it, so the
  // simple candidates meet the same obstacles as with a full scan; the joined
  // shapes' part holds the routes Tier 2 takes around them, which crossed
  // shapes a corridor of the endpoints alone left out. Mirrored by the corridor
  // in relay/src/mcp/layout/mod.rs.
  let obstacles: Box[] = [];
  let connectedShapeObstacles: Box[] = [];
  if (shapes && excludeIds) {
    connectedShapeObstacles = getConnectedShapeObstacles(
      shapes,
      startShapeId,
      endShapeId
    );
    const corridor = obstacleIndex
      ? connectedShapeObstacles
          .reduce((box, joined) => box.union(joined), Box.fromPoints(startPoint, endPoint))
          .expand(MIN_STUB_LENGTH + OBSTACLE_PADDING)
      : undefined;
    obstacles = getObstacles(shapes, excludeIds, obstacleIndex, corridor, [startPoint, endPoint]);
  }

  // Generate multiple candidate paths and pick the shortest valid one
  const candidates = generatePathCandidates(
    startPoint,
    endPoint,
    startStub,
    endStub,
    startHorizontal,
    endHorizontal
  );

  // Tier 1: prefer the canonical anchor-directed route (the first candidate)
  // whenever it is obstacle-free. It is a deterministic function of the anchors
  // and endpoints, so it stays stable as endpoints move — no flip-flopping
  // between similar-length candidates, which is what makes routes look jittery
  // and kinked — and its bend sits at the alley midpoint.
  const canonical = simplifyPath(candidates[0]!);
  if (isRouteValid(startPoint, canonical, endPoint, obstacles, connectedShapeObstacles)) {
    return trimSpikes(startPoint, canonical, endPoint);
  }

  // Otherwise pick the shortest obstacle-free candidate, falling back to nudging
  // around obstacles when none is clear. (This obstacle tier is slated to become
  // a visibility-graph + A* router — see JP-167.)
  let bestPath = candidates[0]!; // Default to first candidate
  let bestLength = Infinity;

  for (const candidate of candidates) {
    const simplified = simplifyPath(candidate);
    if (!isRouteValid(startPoint, simplified, endPoint, obstacles, connectedShapeObstacles)) {
      continue;
    }

    // Calculate path length over the full start -> waypoints -> end path.
    const fullPath = [startPoint, ...simplified.map((wp) => new Vec2(wp.x, wp.y)), endPoint];
    let length = 0;
    for (let i = 0; i < fullPath.length - 1; i++) {
      length += Vec2.distance(fullPath[i]!, fullPath[i + 1]!);
    }

    if (length < bestLength) {
      bestLength = length;
      bestPath = simplified;
    }
  }

  // If no simple candidate is clear, route through the orthogonal visibility
  // graph (Tier 2): between the stubs when both ends sit on a side, else (or
  // when that finds nothing) from the anchors themselves. Fall back to the
  // nudge heuristic only if neither finds a path (or the graph is too large —
  // see MAX_OVG_OBSTACLES).
  if (bestLength === Infinity && obstacles.length > 0) {
    const betweenStubs =
      startSide && endSide
        ? (routeBetweenStubs(startPoint, startDir, endPoint, endDir, obstacles, connectedShapeObstacles, OBSTACLE_PADDING) ??
          routeBetweenStubs(startPoint, startDir, endPoint, endDir, obstacles, connectedShapeObstacles, CONNECTED_SHAPE_PADDING))
        : null;
    bestPath =
      betweenStubs ??
      routeOrthogonalAvoiding(startPoint, endPoint, startDir, obstacles) ??
      avoidObstacles(startPoint, endPoint, simplifyPath(candidates[0]!), obstacles);
  }

  return trimSpikes(startPoint, bestPath, endPoint);
}

/**
 * Drop a first or last waypoint the route turns straight back from: a stub
 * that runs past where the route turns (or past the end anchor) and comes
 * back draws a spike beyond the anchor. Only when the point after it lies on
 * the same side of the anchor, so the route still leaves (and enters) along
 * the stub's line, and never back through its own shape. The shortened route
 * runs along part of the one it replaces, so it stays clear. Mirrored by
 * `trim_spikes` in relay/src/mcp/route.rs.
 */
function trimSpikes(
  start: { x: number; y: number },
  waypoints: Array<{ x: number; y: number }>,
  end: { x: number; y: number },
): Array<{ x: number; y: number }> {
  const path = [...waypoints];
  const turnsBack = (a: { x: number; y: number }, b: { x: number; y: number }, c: { x: number; y: number }): boolean => {
    const ux = b.x - a.x, uy = b.y - a.y, vx = c.x - b.x, vy = c.y - b.y;
    // Collinear (orthogonal: one axis shared) and opposite.
    const collinear = (ux === 0 && vx === 0) || (uy === 0 && vy === 0);
    return collinear && ux * vx + uy * vy < 0 && (c.x - a.x) * ux + (c.y - a.y) * uy > 0;
  };
  while (path.length > 0 && turnsBack(start, path[0]!, path[1] ?? end)) path.shift();
  while (path.length > 0 && turnsBack(end, path[path.length - 1]!, path[path.length - 2] ?? start)) path.pop();
  return path;
}

/**
 * Tier 2 between the stubs: the A* runs from a point just out of the start
 * anchor to a point just out of the end anchor, around the other shapes and
 * the two the connector joins, so the route leaves and enters along each
 * anchor's side, as the simple candidates do. Run from the anchors themselves,
 * it ignored the side it entered and the shapes it joined, and could reach the
 * end along the target's own edge. The route keeps `clearance` from the two
 * joined shapes (the caller tries the other shapes' padding first, then the
 * joined shapes' own, for a route that only fits close to them). Null when no
 * route exists between the stubs. Mirrored by `route_between_stubs` in
 * relay/src/mcp/route.rs.
 */
function routeBetweenStubs(
  startPoint: Vec2,
  startDir: Vec2,
  endPoint: Vec2,
  endDir: Vec2,
  obstacles: Box[],
  connected: Box[],
  clearance: number,
): Array<{ x: number; y: number }> | null {
  const startLength = stubLength(startPoint, startDir, obstacles, connected, clearance);
  const endLength = stubLength(endPoint, endDir, obstacles, connected, clearance);
  const startStub = new Vec2(startPoint.x + startDir.x * startLength, startPoint.y + startDir.y * startLength);
  const endStub = new Vec2(endPoint.x + endDir.x * endLength, endPoint.y + endDir.y * endLength);
  // A stub shorter than the clearance ends inside its own shape's grown box,
  // where the A* finds nothing; the caller's attempt with the joined shapes'
  // own padding then routes it.
  const joined = connected.map((box) => grown(box, clearance - CONNECTED_SHAPE_PADDING));
  const middle = routeOrthogonalAvoiding(startStub, endStub, startDir, [...obstacles, ...joined]);
  if (middle === null) return null;
  // With no room to turn at a stub's end, the A* goes back along the stub to
  // turn (or overshoots the end stub and comes back); `trimSpikes` then ends
  // the stub where the route turns.
  return simplifyPath([{ x: startStub.x, y: startStub.y }, ...middle, { x: endStub.x, y: endStub.y }]);
}

/**
 * How long a stub out of an anchor is: the usual stub length along `dir`, or
 * half the room ahead when another box is closer than that, so a route still
 * leaves a shape set close to another (a stub inside the other's padding left
 * the A* no start). The other joined shape counts with `clearance` around it;
 * a connected box that holds the anchor is the anchor's own shape, whose edge
 * the anchor sits on, and is passed over. Only boxes closer than a stub change
 * it, and those all lie in the obstacle corridor, so a corridor-restricted
 * obstacle list gives the same stub as a full scan. Mirrored by `stub_length`
 * in relay/src/mcp/route.rs.
 */
function stubLength(anchor: Vec2, dir: Vec2, obstacles: Box[], connected: Box[], clearance: number): number {
  let room = Infinity;
  for (const box of obstacles) room = Math.min(room, roomBefore(anchor, dir, box));
  for (const box of connected) {
    if (holds(box, anchor)) continue;
    room = Math.min(room, roomBefore(anchor, dir, grown(box, clearance - CONNECTED_SHAPE_PADDING)));
  }
  return room >= MIN_STUB_LENGTH ? MIN_STUB_LENGTH : room / 2;
}

/** `box` grown by `by` on every side. */
function grown(box: Box, by: number): Box {
  return new Box(box.minX - by, box.minY - by, box.maxX + by, box.maxY + by);
}

/** Whether `p` lies inside `box` (not on its edge). */
function holds(box: Box, p: Vec2): boolean {
  return p.x > box.minX && p.x < box.maxX && p.y > box.minY && p.y < box.maxY;
}

/**
 * How far a route can run from `anchor` along the axis direction `dir` before
 * it enters `box`: 0 when the box holds the anchor, Infinity when the box is off
 * the anchor's line or behind it. A box whose edge lies on the line doesn't
 * block it (as in the A*, a route may graze an edge).
 */
function roomBefore(anchor: Vec2, dir: Vec2, box: Box): number {
  let near: number;
  let far: number;
  if (dir.x !== 0) {
    if (anchor.y <= box.minY || anchor.y >= box.maxY) return Infinity;
    near = dir.x > 0 ? box.minX - anchor.x : anchor.x - box.maxX;
    far = dir.x > 0 ? box.maxX - anchor.x : anchor.x - box.minX;
  } else {
    if (anchor.x <= box.minX || anchor.x >= box.maxX) return Infinity;
    near = dir.y > 0 ? box.minY - anchor.y : anchor.y - box.maxY;
    far = dir.y > 0 ? box.maxY - anchor.y : anchor.y - box.minY;
  }
  if (far <= 0) return Infinity;
  return Math.max(0, near);
}

/**
 * Whether an orthogonal route (start → waypoints → end) is free of obstacle
 * intersections. The first and last segments exit/enter the connected shapes,
 * so they are only tested against regular obstacles; middle segments are tested
 * against all obstacles, including the connected shapes.
 */
function isRouteValid(
  startPoint: Vec2,
  waypoints: Array<{ x: number; y: number }>,
  endPoint: Vec2,
  obstacles: Box[],
  connectedShapeObstacles: Box[]
): boolean {
  const fullPath = [startPoint, ...waypoints.map((wp) => new Vec2(wp.x, wp.y)), endPoint];
  for (let i = 0; i < fullPath.length - 1; i++) {
    const isExitSegment = i === 0;
    const isEntrySegment = i === fullPath.length - 2;
    if (isExitSegment || isEntrySegment) {
      if (segmentIntersectsObstacles(fullPath[i]!, fullPath[i + 1]!, obstacles)) return false;
    } else {
      const allObstacles = [...obstacles, ...connectedShapeObstacles];
      if (segmentIntersectsObstacles(fullPath[i]!, fullPath[i + 1]!, allObstacles)) return false;
    }
  }
  return true;
}

/**
 * Generate multiple candidate paths using different routing strategies.
 * This allows us to pick the shortest valid path rather than relying on
 * a single strategy that may create inefficient routes.
 */
function generatePathCandidates(
  _startPoint: Vec2,
  _endPoint: Vec2,
  startStub: Vec2,
  endStub: Vec2,
  startHorizontal: boolean,
  endHorizontal: boolean
): Array<Array<{ x: number; y: number }>> {
  const candidates: Array<Array<{ x: number; y: number }>> = [];

  // Strategy 1: Standard path using anchor-directed stubs
  if (startHorizontal === endHorizontal) {
    // Both same orientation - Z-path
    const middleZ = calculateZPathWithStubs(startStub, endStub, new Vec2(0, 0), new Vec2(0, 0), startHorizontal);
    candidates.push([
      { x: startStub.x, y: startStub.y },
      ...middleZ,
      { x: endStub.x, y: endStub.y },
    ]);
  } else {
    // Different orientations - L-path
    const middleL = calculateLPathWithStubs(startStub, endStub, startHorizontal);
    candidates.push([
      { x: startStub.x, y: startStub.y },
      ...middleL,
      { x: endStub.x, y: endStub.y },
    ]);
  }

  // Strategy 2: Z-path with horizontal middle segment
  const midX = (startStub.x + endStub.x) / 2;
  candidates.push([
    { x: startStub.x, y: startStub.y },
    { x: midX, y: startStub.y },
    { x: midX, y: endStub.y },
    { x: endStub.x, y: endStub.y },
  ]);

  // Strategy 3: Z-path with vertical middle segment
  const midY = (startStub.y + endStub.y) / 2;
  candidates.push([
    { x: startStub.x, y: startStub.y },
    { x: startStub.x, y: midY },
    { x: endStub.x, y: midY },
    { x: endStub.x, y: endStub.y },
  ]);

  // Strategy 4: L-path corner at (endStub.x, startStub.y)
  candidates.push([
    { x: startStub.x, y: startStub.y },
    { x: endStub.x, y: startStub.y },
    { x: endStub.x, y: endStub.y },
  ]);

  // Strategy 5: L-path corner at (startStub.x, endStub.y)
  candidates.push([
    { x: startStub.x, y: startStub.y },
    { x: startStub.x, y: endStub.y },
    { x: endStub.x, y: endStub.y },
  ]);

  // Strategy 6: Direct approach - minimal stubs when stubs point toward each other
  // Use when stubs would meet naturally
  const dx = endStub.x - startStub.x;
  const dy = endStub.y - startStub.y;

  // If stubs are in line horizontally or vertically, try direct connection
  if (Math.abs(dx) < 1) {
    // Vertically aligned - single vertical segment
    candidates.push([
      { x: startStub.x, y: startStub.y },
      { x: startStub.x, y: endStub.y },
    ]);
  }

  if (Math.abs(dy) < 1) {
    // Horizontally aligned - single horizontal segment
    candidates.push([
      { x: startStub.x, y: startStub.y },
      { x: endStub.x, y: startStub.y },
    ]);
  }

  return candidates;
}

/**
 * Remove collinear points from a path to simplify it.
 */
function simplifyPath(waypoints: Array<{ x: number; y: number }>): Array<{ x: number; y: number }> {
  if (waypoints.length <= 2) return waypoints;

  const result: Array<{ x: number; y: number }> = [waypoints[0]!];

  for (let i = 1; i < waypoints.length - 1; i++) {
    const prev = result[result.length - 1]!;
    const curr = waypoints[i]!;
    const next = waypoints[i + 1]!;

    // Check if points are collinear (same x or same y for orthogonal paths)
    const sameX = prev.x === curr.x && curr.x === next.x;
    const sameY = prev.y === curr.y && curr.y === next.y;

    // Only keep the point if it's not collinear (i.e., it's a corner)
    if (!sameX && !sameY) {
      result.push(curr);
    }
  }

  result.push(waypoints[waypoints.length - 1]!);
  return result;
}

/**
 * Infer exit direction based on relative position of target.
 */
function inferDirection(from: Vec2, to: Vec2): Vec2 {
  const dx = to.x - from.x;
  const dy = to.y - from.y;

  // Prefer horizontal if dx is larger, vertical otherwise
  if (Math.abs(dx) > Math.abs(dy)) {
    return dx > 0 ? new Vec2(1, 0) : new Vec2(-1, 0);
  } else {
    return dy > 0 ? new Vec2(0, 1) : new Vec2(0, -1);
  }
}

/**
 * Calculate an L-shaped path between stub points.
 * The stubs already extend from the anchors, so we just need to connect them.
 */
function calculateLPathWithStubs(
  startStub: Vec2,
  endStub: Vec2,
  startHorizontal: boolean
): Array<{ x: number; y: number }> {
  if (startHorizontal) {
    // Start went horizontal, end went vertical
    // Connect with a single corner at (endStub.x, startStub.y)
    return [{ x: endStub.x, y: startStub.y }];
  } else {
    // Start went vertical, end went horizontal
    // Connect with a single corner at (startStub.x, endStub.y)
    return [{ x: startStub.x, y: endStub.y }];
  }
}

/**
 * Calculate a Z-shaped path between stub points.
 */
function calculateZPathWithStubs(
  startStub: Vec2,
  endStub: Vec2,
  _startDir: Vec2,
  _endDir: Vec2,
  startHorizontal: boolean
): Array<{ x: number; y: number }> {
  if (startHorizontal) {
    // Both horizontal: connect with a vertical segment in the middle
    const midX = (startStub.x + endStub.x) / 2;
    return [
      { x: midX, y: startStub.y },
      { x: midX, y: endStub.y },
    ];
  } else {
    // Both vertical: connect with a horizontal segment in the middle
    const midY = (startStub.y + endStub.y) / 2;
    return [
      { x: startStub.x, y: midY },
      { x: endStub.x, y: midY },
    ];
  }
}

/**
 * Get obstacle bounding boxes from shapes.
 *
 * When `obstacleIndex` and `corridor` are supplied, only the shapes whose
 * bounds intersect the connector's corridor are considered — an O(log n + k)
 * spatial-index query instead of an O(n) scan over every shape. The corridor
 * is sized (in `calculateOrthogonalPath`) to contain every candidate path, so
 * the resulting obstacle set — and therefore the routed waypoints — is
 * identical to the full scan; only the work done to find it is cheaper.
 * Obstacle order does not affect routing (the consumers test boolean
 * intersection and a commutative combined-bounds), so the index's traversal
 * order is irrelevant.
 */
function getObstacles(
  shapes: Record<string, Shape>,
  excludeIds: Set<string>,
  obstacleIndex?: SpatialIndex,
  corridor?: Box,
  ends: Vec2[] = []
): Box[] {
  const obstacles: Box[] = [];

  const candidateShapes: Shape[] =
    obstacleIndex && corridor
      ? obstacleIndex
          .queryRect(corridor)
          .map((id) => shapes[id])
          .filter((shape): shape is Shape => shape !== undefined)
      : Object.values(shapes);

  for (const shape of candidateShapes) {
    if (excludeIds.has(shape.id)) continue;
    if (shape.type === 'connector') continue; // Don't avoid other connectors

    const handler = shapeRegistry.getHandler(shape.type);
    const bounds = handler.getBounds(shape);
    // A shape that holds an end is what that end sits on (a swimlane, a
    // backdrop), not something in the way: the route starts or ends inside
    // it. As an obstacle it held the A*'s start and failed every simple
    // route, so the route fell back to the nudge and ran through the shapes
    // on it. Mirrored by `route::is_backdrop` in relay/src/mcp/route.rs.
    if (ends.some((p) => p.x > bounds.minX && p.x < bounds.maxX && p.y > bounds.minY && p.y < bounds.maxY)) continue;

    // Expand bounds by padding
    obstacles.push(
      new Box(
        bounds.minX - OBSTACLE_PADDING,
        bounds.minY - OBSTACLE_PADDING,
        bounds.maxX + OBSTACLE_PADDING,
        bounds.maxY + OBSTACLE_PADDING
      )
    );
  }

  return obstacles;
}

/**
 * Get bounding boxes for the connected shapes (start and end shapes).
 * These are treated separately because we need to avoid routing through them
 * but they were excluded from normal obstacle detection.
 */
function getConnectedShapeObstacles(
  shapes: Record<string, Shape>,
  startShapeId?: string,
  endShapeId?: string
): Box[] {
  const obstacles: Box[] = [];

  for (const shapeId of [startShapeId, endShapeId]) {
    if (!shapeId) continue;
    const shape = shapes[shapeId];
    if (!shape || shape.type === 'connector') continue;

    const handler = shapeRegistry.getHandler(shape.type);
    const bounds = handler.getBounds(shape);

    // Use smaller padding for connected shapes - just enough to detect intersection
    obstacles.push(
      new Box(
        bounds.minX - CONNECTED_SHAPE_PADDING,
        bounds.minY - CONNECTED_SHAPE_PADDING,
        bounds.maxX + CONNECTED_SHAPE_PADDING,
        bounds.maxY + CONNECTED_SHAPE_PADDING
      )
    );
  }

  return obstacles;
}

/**
 * Check if a line segment intersects any obstacles.
 */
function segmentIntersectsObstacles(p1: Vec2, p2: Vec2, obstacles: Box[]): boolean {
  for (const obstacle of obstacles) {
    if (lineIntersectsBox(p1, p2, obstacle)) {
      return true;
    }
  }
  return false;
}

/**
 * Check if a line segment intersects a box.
 * Uses Liang-Barsky algorithm.
 */
function lineIntersectsBox(p1: Vec2, p2: Vec2, box: Box): boolean {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;

  let tMin = 0;
  let tMax = 1;

  // Check X bounds
  if (dx !== 0) {
    const t1 = (box.minX - p1.x) / dx;
    const t2 = (box.maxX - p1.x) / dx;

    if (dx > 0) {
      tMin = Math.max(tMin, t1);
      tMax = Math.min(tMax, t2);
    } else {
      tMin = Math.max(tMin, t2);
      tMax = Math.min(tMax, t1);
    }
  } else {
    // Vertical line - check if X is within bounds
    if (p1.x < box.minX || p1.x > box.maxX) {
      return false;
    }
  }

  // Check Y bounds
  if (dy !== 0) {
    const t1 = (box.minY - p1.y) / dy;
    const t2 = (box.maxY - p1.y) / dy;

    if (dy > 0) {
      tMin = Math.max(tMin, t1);
      tMax = Math.min(tMax, t2);
    } else {
      tMin = Math.max(tMin, t2);
      tMax = Math.min(tMax, t1);
    }
  } else {
    // Horizontal line - check if Y is within bounds
    if (p1.y < box.minY || p1.y > box.maxY) {
      return false;
    }
  }

  return tMin <= tMax;
}

/**
 * Attempt to route around obstacles.
 * This is a simplified implementation that checks for intersections
 * and adjusts waypoints if needed.
 */
function avoidObstacles(
  start: Vec2,
  end: Vec2,
  waypoints: Array<{ x: number; y: number }>,
  obstacles: Box[]
): Array<{ x: number; y: number }> {
  if (obstacles.length === 0) {
    return waypoints;
  }

  // Build full path for checking
  const fullPath = [start, ...waypoints.map((wp) => new Vec2(wp.x, wp.y)), end];

  // Check each segment for intersections
  let hasIntersection = false;
  for (let i = 0; i < fullPath.length - 1; i++) {
    if (segmentIntersectsObstacles(fullPath[i]!, fullPath[i + 1]!, obstacles)) {
      hasIntersection = true;
      break;
    }
  }

  // If no intersections, return original waypoints
  if (!hasIntersection) {
    return waypoints;
  }

  // Try alternative routing by going around obstacles
  // This is a simplified approach - for complex scenarios,
  // a full pathfinding algorithm (A*, visibility graphs) would be needed

  // Find the combined bounding box of all intersecting obstacles
  let combinedBounds: Box | null = null;
  for (const obstacle of obstacles) {
    for (let i = 0; i < fullPath.length - 1; i++) {
      if (lineIntersectsBox(fullPath[i]!, fullPath[i + 1]!, obstacle)) {
        if (!combinedBounds) {
          combinedBounds = new Box(obstacle.minX, obstacle.minY, obstacle.maxX, obstacle.maxY);
        } else {
          combinedBounds = new Box(
            Math.min(combinedBounds.minX, obstacle.minX),
            Math.min(combinedBounds.minY, obstacle.minY),
            Math.max(combinedBounds.maxX, obstacle.maxX),
            Math.max(combinedBounds.maxY, obstacle.maxY)
          );
        }
      }
    }
  }

  if (!combinedBounds) {
    return waypoints;
  }

  // Try routing around the combined bounds
  // Choose the side that's closest to both start and end
  const routes = [
    // Go above
    [
      { x: start.x, y: combinedBounds.minY - OBSTACLE_PADDING },
      { x: end.x, y: combinedBounds.minY - OBSTACLE_PADDING },
    ],
    // Go below
    [
      { x: start.x, y: combinedBounds.maxY + OBSTACLE_PADDING },
      { x: end.x, y: combinedBounds.maxY + OBSTACLE_PADDING },
    ],
    // Go left
    [
      { x: combinedBounds.minX - OBSTACLE_PADDING, y: start.y },
      { x: combinedBounds.minX - OBSTACLE_PADDING, y: end.y },
    ],
    // Go right
    [
      { x: combinedBounds.maxX + OBSTACLE_PADDING, y: start.y },
      { x: combinedBounds.maxX + OBSTACLE_PADDING, y: end.y },
    ],
  ];

  // Find shortest valid route
  let bestRoute = waypoints;
  let bestLength = Infinity;

  for (const route of routes) {
    const testPath = [start, ...route.map((wp) => new Vec2(wp.x, wp.y)), end];

    // Check if this route has any intersections
    let valid = true;
    for (let i = 0; i < testPath.length - 1; i++) {
      if (segmentIntersectsObstacles(testPath[i]!, testPath[i + 1]!, obstacles)) {
        valid = false;
        break;
      }
    }

    if (valid) {
      // Calculate path length
      let length = 0;
      for (let i = 0; i < testPath.length - 1; i++) {
        length += Vec2.distance(testPath[i]!, testPath[i + 1]!);
      }

      if (length < bestLength) {
        bestLength = length;
        bestRoute = route;
      }
    }
  }

  return bestRoute;
}

/**
 * Calculate orthogonal waypoints for a connector.
 * Main entry point for the Engine to use.
 */
export function calculateConnectorWaypoints(
  connector: ConnectorShape,
  shapes: Record<string, Shape>,
  obstacleIndex?: SpatialIndex
): Array<{ x: number; y: number }> | undefined {
  // Only calculate for orthogonal mode
  if (connector.routingMode !== 'orthogonal') {
    return undefined;
  }

  const startPoint = new Vec2(connector.x, connector.y);
  const endPoint = new Vec2(connector.x2, connector.y2);

  // Get exclude set (connected shapes shouldn't be obstacles)
  const excludeIds = new Set<string>();
  excludeIds.add(connector.id);
  if (connector.startShapeId) excludeIds.add(connector.startShapeId);
  if (connector.endShapeId) excludeIds.add(connector.endShapeId);

  return calculateOrthogonalPath(
    startPoint,
    endPoint,
    connector.startAnchor,
    connector.endAnchor,
    shapes,
    excludeIds,
    connector.startShapeId ?? undefined,
    connector.endShapeId ?? undefined,
    obstacleIndex
  );
}
