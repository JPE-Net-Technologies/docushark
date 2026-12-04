/**
 * Auto-layout a whole canvas page (DSK-298, slice 1). Every connected group of
 * shapes is tidied with the shared layered layout, then placed so it overlaps
 * neither another group nor anything that stays put, as near as it can be to
 * where it was, groups taken in reading order.
 *
 * What stays put (decided 2026-12-02): lone shapes (nothing connected to
 * them), frames (a swimlane, a fragment, a package, a region: shapes that
 * hold others), groups and the shapes in them, locked and hidden shapes, and
 * any connected group that overlaps a frame. A diagram drawn inside a swimlane
 * keeps its lanes, so it is left alone rather than pushed out of its frame.
 *
 * Pure: centre positions for the shapes that move.
 */
import { type Shape, isConnector, isGroup } from './Shape';
import { shapeRegistry } from './ShapeRegistry';
import { computeAutoLayout } from './autoLayout';
import type { GraphDirection } from './import/layoutGraph';

export interface CanvasLayoutOptions {
  /** The flow within each group. Default top to bottom. */
  direction?: GraphDirection;
  /** Space kept between a group and anything else. Default 48. */
  gap?: number;
}

export interface Rect {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const boundsOf = (shape: Shape): Rect => {
  const b = shapeRegistry.getHandler(shape.type).getBounds(shape);
  return { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY };
};

const unionOf = (rects: Rect[]): Rect => ({
  minX: Math.min(...rects.map((r) => r.minX)),
  minY: Math.min(...rects.map((r) => r.minY)),
  maxX: Math.max(...rects.map((r) => r.maxX)),
  maxY: Math.max(...rects.map((r) => r.maxY)),
});

/** True when `a` and `b` overlap or come closer than `gap`. */
const crowds = (a: Rect, b: Rect, gap: number): boolean =>
  a.minX < b.maxX + gap && a.maxX + gap > b.minX && a.minY < b.maxY + gap && a.maxY + gap > b.minY;

const shifted = (r: Rect, dx: number, dy: number): Rect => ({
  minX: r.minX + dx,
  minY: r.minY + dy,
  maxX: r.maxX + dx,
  maxY: r.maxY + dy,
});

/** True for a shape that holds others: a swimlane, a fragment, a package. */
export function isFrameShape(shape: Shape): boolean {
  return shapeRegistry.hasHandler(shape.type) && shapeRegistry.getHandler(shape.type).isFrame?.(shape) === true;
}

/**
 * The offset nearest to (0, 0) that keeps `box` clear of every obstacle,
 * searched ring by ring on a grid of `step`, nearest first. Past the search
 * radius, below everything.
 */
export function nearestFree(box: Rect, obstacles: Rect[], gap: number): { dx: number; dy: number } {
  const fits = (dx: number, dy: number) => obstacles.every((o) => !crowds(shifted(box, dx, dy), o, gap));
  if (fits(0, 0)) return { dx: 0, dy: 0 };
  const step = gap;
  for (let ring = 1; ring <= 60; ring++) {
    const candidates: Array<[number, number]> = [];
    for (let i = -ring; i <= ring; i++) {
      candidates.push([i, -ring], [i, ring]);
      if (i !== -ring && i !== ring) candidates.push([-ring, i], [ring, i]);
    }
    // Nearest first; between equals, reading order (up before down, left before right).
    candidates.sort((a, b) => a[0] * a[0] + a[1] * a[1] - (b[0] * b[0] + b[1] * b[1]) || a[1] - b[1] || a[0] - b[0]);
    for (const [i, j] of candidates) {
      if (fits(i * step, j * step)) return { dx: i * step, dy: j * step };
    }
  }
  const bottom = Math.max(...obstacles.map((o) => o.maxY));
  return { dx: 0, dy: bottom + gap - box.minY };
}

export function computeCanvasLayout(
  shapes: Record<string, Shape>,
  options: CanvasLayoutOptions = {},
): Map<string, { x: number; y: number }> {
  const gap = options.gap ?? 48;
  const direction = options.direction ?? 'TB';
  const out = new Map<string, { x: number; y: number }>();

  // Groups and everything in them stay put.
  const grouped = new Set<string>();
  const addGroup = (id: string) => {
    const g = shapes[id];
    if (!g || grouped.has(id)) return;
    grouped.add(id);
    if (isGroup(g)) for (const child of g.childIds) addGroup(child);
  };
  for (const s of Object.values(shapes)) if (isGroup(s)) addGroup(s.id);

  const frames = Object.values(shapes).filter((s) => !isConnector(s) && s.visible !== false && isFrameShape(s));
  const frameIds = new Set(frames.map((f) => f.id));
  const movable = (s: Shape) =>
    !isConnector(s) && !isGroup(s) && !grouped.has(s.id) && !frameIds.has(s.id) && !s.locked && s.visible !== false;

  // Connected groups among the movable shapes (union-find over connectors).
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(id, root);
    return root;
  };
  for (const s of Object.values(shapes)) if (movable(s)) parent.set(s.id, s.id);
  for (const c of Object.values(shapes)) {
    if (!isConnector(c) || !c.startShapeId || !c.endShapeId || c.startShapeId === c.endShapeId) continue;
    if (!parent.has(c.startShapeId) || !parent.has(c.endShapeId)) continue;
    parent.set(find(c.startShapeId), find(c.endShapeId));
  }
  const members = new Map<string, string[]>();
  for (const id of parent.keys()) {
    const root = find(id);
    (members.get(root) ?? members.set(root, []).get(root)!).push(id);
  }

  // A group overlapping a frame stays put, with its frame.
  const frameRects = frames.map(boundsOf);
  const complexes = [...members.values()]
    .filter((ids) => ids.length >= 2)
    .map((ids) => ({ ids, box: unionOf(ids.map((id) => boundsOf(shapes[id]!))) }))
    .filter((c) => !frameRects.some((f) => crowds(c.box, f, 0)));
  const moving = new Set(complexes.flatMap((c) => c.ids));

  // Everything else that's drawn is in the way.
  const obstacles: Rect[] = Object.values(shapes)
    .filter((s) => !isConnector(s) && s.visible !== false && !moving.has(s.id) && !(grouped.has(s.id) && !isGroup(s)))
    .map(boundsOf);

  // Reading order: top to bottom, then left to right.
  complexes.sort((a, b) => a.box.minY - b.box.minY || a.box.minX - b.box.minX);
  for (const complex of complexes) {
    const laid = computeAutoLayout(complex.ids, shapes, { direction });
    if (laid.size === 0) continue;
    const box = unionOf(
      complex.ids.map((id) => {
        const s = shapes[id]!;
        const to = laid.get(id) ?? { x: s.x, y: s.y };
        return shifted(boundsOf(s), to.x - s.x, to.y - s.y);
      }),
    );
    const { dx, dy } = nearestFree(box, obstacles, gap);
    for (const [id, p] of laid) out.set(id, { x: p.x + dx, y: p.y + dy });
    obstacles.push(shifted(box, dx, dy));
  }
  return out;
}
