/**
 * Grouping shapes and naming a group, one undo step each: the keyboard, the
 * menus, the Layers panel and the selection bar all do it here.
 */
import { nanoid } from 'nanoid';
import { isGroup, type GroupShape, type Shape } from '../shapes/Shape';
import { useDocumentStore } from '../store/documentStore';
import { pushHistory } from '../store/historyStore';
import { useSessionStore } from '../store/sessionStore';

/** The selected shapes that can go in a group: a shape already in one can't be taken out of it this way. */
export function groupableSelection(): string[] {
  const { shapeOrder } = useDocumentStore.getState();
  const selected = useSessionStore.getState().selectedIds;
  return shapeOrder.filter((id) => selected.has(id));
}

/** Group the selected shapes, and select the group. Null when fewer than two can be. */
export function groupSelection(): GroupShape | null {
  const ids = groupableSelection();
  if (ids.length < 2) return null;
  pushHistory('Group shapes');
  const groupId = nanoid();
  useDocumentStore.getState().groupShapes(ids, groupId);
  useSessionStore.getState().select([groupId]);
  return useDocumentStore.getState().shapes[groupId] as GroupShape;
}

/** The selected group, when it's all that is selected. */
export function selectedGroup(): GroupShape | null {
  const { selectedIds } = useSessionStore.getState();
  if (selectedIds.size !== 1) return null;
  const [id] = selectedIds;
  const shape = useDocumentStore.getState().shapes[id!];
  return shape && isGroup(shape) ? shape : null;
}

/** Name a group. An empty name takes it away. */
export function renameGroup(groupId: string, typed: string): void {
  const group = useDocumentStore.getState().shapes[groupId];
  if (!group || !isGroup(group)) return;
  const name = typed.trim() || undefined;
  if (name === group.name) return;
  pushHistory('Rename group');
  useDocumentStore.getState().updateShape(groupId, { name } as Partial<Shape>);
}
