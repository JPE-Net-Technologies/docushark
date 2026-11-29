/**
 * Which groups a shape can be added to from the Layers panel (DSK-25).
 */

import { isGroup, type GroupShape, type Shape } from '../shapes/Shape';
import { findParentGroup, wouldCreateCycle, wouldExceedMaxDepth } from '../shapes/GroupHierarchy';

/** A group on offer, and how deeply it's nested (0 at the top level). */
export interface JoinableGroup {
  id: string;
  depth: number;
}

/**
 * The groups `movingIds` can join, in the Layers panel's order (the top of
 * the stack first), each with its nesting depth. A group is left out when
 * every moving shape is already directly in it, and when the store would
 * refuse the move for any of them: a group can't go inside itself or its own
 * groups, and nesting has a maximum depth.
 */
export function groupsToJoin(
  shapes: Record<string, Shape>,
  shapeOrder: readonly string[],
  movingIds: readonly string[],
): JoinableGroup[] {
  const moving = movingIds.filter((id) => shapes[id]);
  if (moving.length === 0) return [];
  const result: JoinableGroup[] = [];
  const visit = (ids: readonly string[], depth: number) => {
    for (const id of [...ids].reverse()) {
      const shape = shapes[id];
      if (!shape || !isGroup(shape)) continue;
      const refused = moving.some(
        (m) => wouldCreateCycle(m, id, shapes) || wouldExceedMaxDepth(m, id, shapes),
      );
      const alreadyIn = moving.every((m) => findParentGroup(m, shapes)?.id === id);
      if (!refused && !alreadyIn) result.push({ id, depth });
      visit((shape as GroupShape).childIds, depth + 1);
    }
  };
  visit(shapeOrder, 0);
  return result;
}

/**
 * The shapes a Layers menu action moves: the right-clicked shape, or the whole
 * selection when the shape is part of it. A shape whose group is also moving
 * goes with its group, and the rest keep their stacking order (bottom first),
 * so appending them one by one doesn't reorder them.
 */
export function shapesToMove(
  shapes: Record<string, Shape>,
  shapeOrder: readonly string[],
  clickedId: string,
  selectedIds: ReadonlySet<string>,
): string[] {
  const picked = new Set(selectedIds.has(clickedId) && selectedIds.size > 1 ? selectedIds : [clickedId]);
  const result: string[] = [];
  const visit = (ids: readonly string[], insideMoving: boolean) => {
    for (const id of ids) {
      const shape = shapes[id];
      if (!shape) continue;
      const moves = picked.has(id) && !insideMoving;
      if (moves) result.push(id);
      if (isGroup(shape)) visit((shape as GroupShape).childIds, insideMoving || picked.has(id));
    }
  };
  visit(shapeOrder, false);
  return result;
}
