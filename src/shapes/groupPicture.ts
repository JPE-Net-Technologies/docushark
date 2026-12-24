/**
 * What a picture of a group shows, for the writing and the PDF alike: the group,
 * everything in it at any depth, and the connectors that join two of its shapes,
 * which belong to the drawing whether or not they were grouped with it.
 */
import type { ExportData } from '../utils/exportUtils';
import { isGroup, type ConnectorShape, type GroupShape, type Shape } from './Shape';

/** Room around the shapes. A label outside its group is inside the picture's bounds already. */
export const GROUP_PICTURE_PADDING = 12;

export function groupPicture(
  groupId: string,
  shapes: Record<string, Shape>,
  shapeOrder: readonly string[],
): ExportData | null {
  const group = shapes[groupId];
  if (!group || !isGroup(group)) return null;

  const members: Record<string, Shape> = { [groupId]: group };
  const collect = (parent: GroupShape): void => {
    for (const id of parent.childIds) {
      const child = shapes[id];
      if (!child || members[id]) continue;
      members[id] = child;
      if (isGroup(child)) collect(child);
    }
  };
  collect(group);
  for (const id in shapes) {
    const shape = shapes[id]!;
    if (members[id] || shape.type !== 'connector') continue;
    const { startShapeId, endShapeId } = shape as ConnectorShape;
    if (startShapeId && endShapeId && members[startShapeId] && members[endShapeId]) members[id] = shape;
  }

  const order = shapeOrder.filter((id) => members[id]);
  // A group inside another isn't in the page's order; it is still the picture.
  if (!order.includes(groupId)) order.unshift(groupId);
  // Everything in the order is drawn: a group alone would leave its loose connectors out.
  return { shapes: members, shapeOrder: order, selectedIds: order };
}
