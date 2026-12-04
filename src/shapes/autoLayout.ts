/**
 * Auto-layout for a selection of shapes (JP-305 Slice D foundation).
 *
 * Reuses the shared Sugiyama pipeline (`layoutGraph`, the same engine the MCP
 * relay and diagram imports use) to tidy an arbitrary group of canvas shapes:
 * the selected non-connector shapes are the nodes, the connectors among them
 * are the edges. The result is anchored on the group's current centre, so the
 * diagram re-flows *in place* instead of jumping to the world origin.
 *
 * Pure: computes positions only. Applying them to the document (and rerouting
 * connectors) is the caller's job — see `documentStore.autoLayoutShapes`.
 */

import { type Shape, isConnector } from './Shape';
import { shapeRegistry } from './ShapeRegistry';
import { layoutGraph, type GraphDirection } from './import/layoutGraph';
import { radialLayout } from './import/layout/radial';

export interface AutoLayoutOptions {
  /** Flow direction; defaults to top-to-bottom. */
  direction?: GraphDirection;
  /**
   * The node a connector's end counts as. By default the shape it's attached
   * to; a frame laid out as a block stands for the shapes inside it (DSK-302).
   */
  endpointOf?: (id: string) => string;
}

/** Gap between cells when grid-packing a selection that has no connectors. */
const GRID_GAP = 48;

/**
 * Compute tidied **centre** positions for the layout-eligible shapes among
 * `ids`. Nodes are the selected, existing, non-connector shapes; edges are the
 * connectors whose both endpoints are in that node set (whether or not the
 * connector itself is in `ids`). Returns a map of node id → new `{x, y}`.
 *
 * Returns an empty map (a no-op) when there are fewer than two nodes — there's
 * nothing to arrange.
 */
export function computeAutoLayout(
  ids: string[],
  shapes: Record<string, Shape>,
  options: AutoLayoutOptions = {},
): Map<string, { x: number; y: number }> {
  const nodes = ids
    .map((id) => shapes[id])
    .filter((s): s is Shape => s !== undefined && !isConnector(s));
  if (nodes.length < 2) return new Map();

  const nodeIds = new Set(nodes.map((n) => n.id));

  const endpointOf = options.endpointOf ?? ((id: string) => id);
  const edges: Array<{ from: string; to: string }> = [];
  for (const shape of Object.values(shapes)) {
    if (!isConnector(shape)) continue;
    if (!shape.startShapeId || !shape.endShapeId) continue;
    const a = endpointOf(shape.startShapeId);
    const b = endpointOf(shape.endShapeId);
    // Two shapes inside one block: a link within it, not between nodes.
    if (a === b && shape.startShapeId !== shape.endShapeId) continue;
    if (nodeIds.has(a) && nodeIds.has(b)) edges.push({ from: a, to: b });
  }

  const layoutNodes = nodes.map((n) => {
    const b = shapeRegistry.getHandler(n.type).getBounds(n);
    return { id: n.id, width: b.width, height: b.height };
  });

  // Connected selections flow through the Sugiyama pipeline; a selection with
  // no connectors between its nodes has no structure to honour, so pack it
  // into a tidy grid instead of the pipeline's single-row edgeless output.
  const laid = edges.length === 0 ? gridLayout(layoutNodes) : layoutGraph(layoutNodes, edges, options);

  // Anchor: keep the group's current centre fixed (re-flow in place). Both
  // centres are the midpoint of the node-centre spread; node x/y is the centre
  // for box shapes, matching what layoutGraph emits.
  const current = spreadCenter(nodes.map((n) => ({ x: n.x, y: n.y })));
  const next = spreadCenter([...laid.values()]);
  const dx = current.x - next.x;
  const dy = current.y - next.y;

  const out = new Map<string, { x: number; y: number }>();
  for (const [id, p] of laid) out.set(id, { x: p.x + dx, y: p.y + dy });
  return out;
}

export interface RadialLayoutOptions {
  /** The shape at the centre; by default the most-connected one. */
  root?: string;
  /** The node a connector's end counts as (see `AutoLayoutOptions.endpointOf`). */
  endpointOf?: (id: string) => string;
}

/**
 * Compute **centre** positions for a radial layout of the shapes among `ids`
 * (the nodes and edges as `computeAutoLayout` takes them): the root at the
 * centre, each level on a ring around it. The root stays where it is, so
 * the diagram grows around its hub. Empty for fewer than two nodes.
 */
export function computeRadialLayout(
  ids: string[],
  shapes: Record<string, Shape>,
  options: RadialLayoutOptions = {},
): Map<string, { x: number; y: number }> {
  const nodes = ids
    .map((id) => shapes[id])
    .filter((s): s is Shape => s !== undefined && !isConnector(s));
  if (nodes.length < 2) return new Map();
  const nodeIds = new Set(nodes.map((n) => n.id));

  const endpointOf = options.endpointOf ?? ((id: string) => id);
  const edges: Array<{ from: string; to: string }> = [];
  const degree = new Map<string, number>();
  for (const shape of Object.values(shapes)) {
    if (!isConnector(shape)) continue;
    if (!shape.startShapeId || !shape.endShapeId) continue;
    const a = endpointOf(shape.startShapeId);
    const b = endpointOf(shape.endShapeId);
    if (a === b || !nodeIds.has(a) || !nodeIds.has(b)) continue;
    edges.push({ from: a, to: b });
    degree.set(a, (degree.get(a) ?? 0) + 1);
    degree.set(b, (degree.get(b) ?? 0) + 1);
  }

  // The root: the one asked for, else the most-connected (the first such in `ids`).
  let root = options.root !== undefined && nodeIds.has(options.root) ? options.root : undefined;
  if (root === undefined) {
    for (const n of nodes) if (root === undefined || (degree.get(n.id) ?? 0) > (degree.get(root) ?? 0)) root = n.id;
  }
  const hub = nodes.find((n) => n.id === root)!;

  const layoutNodes = nodes.map((n) => {
    const b = shapeRegistry.getHandler(n.type).getBounds(n);
    return { id: n.id, width: b.width, height: b.height };
  });
  const laid = radialLayout(layoutNodes, edges, hub.id);

  const out = new Map<string, { x: number; y: number }>();
  for (const [id, p] of laid) out.set(id, { x: p.x + hub.x, y: p.y + hub.y });
  return out;
}

/**
 * Pack nodes into a near-square grid (row-major), uniform cells sized to the
 * largest node so everything lines up. Centre positions, origin-relative; the
 * caller re-anchors to the selection's current centre.
 */
function gridLayout(
  nodes: Array<{ id: string; width: number; height: number }>,
): Map<string, { x: number; y: number }> {
  const cols = Math.max(1, Math.ceil(Math.sqrt(nodes.length)));
  let cellW = 0;
  let cellH = 0;
  for (const n of nodes) {
    if (n.width > cellW) cellW = n.width;
    if (n.height > cellH) cellH = n.height;
  }
  cellW += GRID_GAP;
  cellH += GRID_GAP;

  const out = new Map<string, { x: number; y: number }>();
  nodes.forEach((n, i) => {
    const row = Math.floor(i / cols);
    const col = i % cols;
    out.set(n.id, { x: col * cellW, y: row * cellH });
  });
  return out;
}

/** Midpoint of the min/max spread of a set of points. */
function spreadCenter(points: Array<{ x: number; y: number }>): { x: number; y: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
}
