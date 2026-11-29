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

/**
 * Where a Layers drop goes (DSK-24): beside a row, or into a group row. Above
 * and below are as the list shows them: every level of the list is front first,
 * so above a row is in front of it (DSK-295).
 */
export interface LayerDrop {
  type: 'above' | 'below' | 'into-group';
  targetId: string;
  /** The container the target row sits in: a group's id, or null for the page's top level. */
  groupId: string | null;
}

/** A drop's outcome: the container the shapes go into, and its new order. */
export interface LayerDropPlan {
  containerId: string | null;
  order: string[];
}

/**
 * Where dropping `moving` lands them (DSK-24), or null when the drop is
 * refused: onto one of the moving shapes, or a group into itself, a group
 * inside it, or past the nesting limit.
 *
 * `moving` comes from shapesToMove, in stacking order, and stays together in
 * that order. Beside a row they go directly above or below it, where the drop
 * line shows; into a group they go in front, where Add to Group puts them.
 *
 * Orders are bottom first, the list front first: above a row means after it in
 * the order (DSK-295, which found the two read the same way).
 */
export function planLayerDrop(
  shapes: Record<string, Shape>,
  shapeOrder: readonly string[],
  moving: readonly string[],
  drop: LayerDrop,
): LayerDropPlan | null {
  // A target that is itself moving is refused below: it isn't in `base`, and
  // a moving group can't take itself in (wouldCreateCycle).
  if (moving.length === 0) return null;
  const containerId = drop.type === 'into-group' ? drop.targetId : drop.groupId;
  if (containerId) {
    const container = shapes[containerId];
    if (!container || !isGroup(container)) return null;
    if (moving.some((m) => wouldCreateCycle(m, containerId, shapes) || wouldExceedMaxDepth(m, containerId, shapes))) {
      return null;
    }
  }
  const current = containerId ? (shapes[containerId] as GroupShape).childIds : shapeOrder;
  const movingSet = new Set(moving);
  const base = current.filter((id) => !movingSet.has(id));
  let index: number;
  if (drop.type === 'into-group') {
    index = base.length;
  } else {
    index = base.indexOf(drop.targetId);
    if (index === -1) return null;
    if (drop.type === 'above') index += 1;
  }
  return { containerId, order: [...base.slice(0, index), ...moving, ...base.slice(index)] };
}

/**
 * The groups that hold these shapes, at any depth (DSK-26): what the Layers list
 * opens to show a selection. One pass maps each child to its group, so a large
 * selection stays cheap; a group already counted ends its climb, which also
 * stops a malformed cycle.
 */
export function groupsHolding(shapes: Record<string, Shape>, ids: readonly string[]): string[] {
  const parentOf = new Map<string, string>();
  for (const shape of Object.values(shapes)) {
    if (isGroup(shape)) for (const child of (shape as GroupShape).childIds) parentOf.set(child, shape.id);
  }
  const holding = new Set<string>();
  for (const id of ids) {
    let parent = parentOf.get(id);
    while (parent !== undefined && !holding.has(parent)) {
      holding.add(parent);
      parent = parentOf.get(parent);
    }
  }
  return [...holding];
}

/**
 * What the Layers list draws, as one string (DSK-26): the order, and for each
 * shape its type, label or text, visibility, lock, and a group's name, colour
 * and children (what views match on, too). The list subscribes to this instead
 * of the shapes, so moving or resizing a shape, every frame of a drag, leaves
 * it alone.
 */
export function layerListKey(shapes: Record<string, Shape>, shapeOrder: readonly string[]): string {
  let key = shapeOrder.join(',');
  for (const id in shapes) {
    const shape = shapes[id]!;
    key += `\n${id}|${shape.type}|${shape.visible ? 1 : 0}${shape.locked ? 1 : 0}|`;
    if ('label' in shape && typeof shape.label === 'string') key += shape.label;
    if ('text' in shape && typeof shape.text === 'string') key += `|${shape.text}`;
    if (isGroup(shape)) {
      const group = shape as GroupShape;
      key += `|${group.name ?? ''}|${group.layerColor ?? ''}|${group.childIds.join(',')}`;
    }
  }
  return key;
}
