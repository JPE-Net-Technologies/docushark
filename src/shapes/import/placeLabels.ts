/**
 * Where an imported connector's label goes along its path (`labelPosition`),
 * so that labels sit neither on one another nor on a shape. Every label at the
 * middle of its path met the next wherever edges share an end, or run both
 * ways between two shapes: a Mermaid state diagram's transitions often do, and
 * so do flowcharts with cycles (seven overlapping pairs on the state example).
 *
 * Placed after the routes are built, on the real paths: each label takes the
 * first place along its line, from the middle outwards, that is clear of the
 * shapes and of the labels placed before it; failing that, the least crowded.
 */
import { Box } from '../../math/Box';
import type { Vec2 } from '../../math/Vec2';

/** A label to place: its connector's path, and the size of its box. */
export interface LabelToPlace {
  id: string;
  points: Vec2[];
  width: number;
  height: number;
}

/** The places tried along a label's line, from the middle outwards. */
export const LABEL_PLACES = [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8] as const;

/** How much of `box` other boxes cover: the sum of the overlapping areas. */
function crowding(box: Box, others: Box[]): number {
  let area = 0;
  for (const o of others) {
    const w = Math.min(box.maxX, o.maxX) - Math.max(box.minX, o.minX);
    const h = Math.min(box.maxY, o.maxY) - Math.max(box.minY, o.minY);
    if (w > 0 && h > 0) area += w * h;
  }
  return area;
}

/**
 * The place along its path (0 to 1) for each label, in the order given.
 * `pointAt` is the renderer's own walk along a path, so a label is placed
 * where it will be drawn.
 */
export function placeLabels(
  labels: LabelToPlace[],
  obstacles: Box[],
  pointAt: (points: Vec2[], t: number) => Vec2,
): Map<string, number> {
  const placed: Box[] = [];
  const result = new Map<string, number>();
  for (const label of labels) {
    let best: { t: number; box: Box; crowding: number } | null = null;
    for (const t of LABEL_PLACES) {
      const p = pointAt(label.points, t);
      const box = new Box(p.x - label.width / 2, p.y - label.height / 2, p.x + label.width / 2, p.y + label.height / 2);
      const c = crowding(box, obstacles) + crowding(box, placed);
      if (!best || c < best.crowding) best = { t, box, crowding: c };
      if (c === 0) break;
    }
    if (!best) continue;
    placed.push(best.box);
    result.set(label.id, best.t);
  }
  return result;
}
