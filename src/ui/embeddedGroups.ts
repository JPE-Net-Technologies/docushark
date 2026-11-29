/**
 * The diagram groups a writing page can show a picture of (DSK-206). One home
 * for the right-click menu's Insert Group and the Diagram group picker ("/" and
 * the ribbon's Insert tab), so both list, name and search them alike.
 */
import { isGroup, type GroupShape } from '../shapes/Shape';

/** The open diagram page's top-level groups, in its order. */
export function availableGroups(shapes: Record<string, unknown>, shapeOrder: readonly string[]): GroupShape[] {
  const groups: GroupShape[] = [];
  for (const id of shapeOrder) {
    const shape = shapes[id];
    if (shape && isGroup(shape as GroupShape)) groups.push(shape as GroupShape);
  }
  return groups;
}

/** A group's name in a list: its name, else its label, else how many shapes it holds. */
export function groupDisplayName(group: GroupShape): string {
  if (group.name) return group.name;
  if (group.label) return group.label;
  return `Group (${group.childIds.length} items)`;
}

/** The groups whose name contains `query`, ignoring case; every group for an empty query. */
export function matchGroups(groups: readonly GroupShape[], query: string): GroupShape[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...groups];
  return groups.filter((group) => groupDisplayName(group).toLowerCase().includes(q));
}
