/**
 * Fit to content: the selected classes and entities take the size their
 * members need (`fittedToContent`), and lifelines, time constraints and
 * continuations the width their text needs, in one undo step. Edits in
 * Properties grow a shape as they happen; this fits the ones no edit has
 * touched since, such as an older document's class drawn smaller than its
 * members, and shrinks one made larger than it needs. A locked shape, or one
 * whose size is locked, is left alone. Connectors on a fitted shape follow it
 * as on any resize (the engine re-routes them).
 */
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { pushHistory } from '../store/historyStore';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { fittedToContent } from '../shapes/library/growToFit';
import type { LibraryShape, Shape } from '../shapes/Shape';

/** The updates that fit the selection's classes and entities; empty when there's nothing to fit. */
function fitUpdates(): Array<{ id: string; updates: Partial<Shape> }> {
  const { shapes } = useDocumentStore.getState();
  const updates: Array<{ id: string; updates: Partial<Shape> }> = [];
  for (const id of useSessionStore.getState().getSelectedIds()) {
    const shape = shapes[id];
    if (!shape || shape.locked || shape.lockedSize) continue;
    const metadata = shapeRegistry.getMetadata(shape.type);
    const minimum = { width: metadata?.defaultWidth ?? 0, height: metadata?.defaultHeight ?? 0 };
    const update = fittedToContent(shape as LibraryShape, minimum);
    if (update) updates.push({ id, updates: update as Partial<Shape> });
  }
  return updates;
}

/** True when the selection holds a class or an entity that isn't its content's size. */
export function canFitToContent(): boolean {
  return fitUpdates().length > 0;
}

/** Fit the selected classes and entities to their content. */
export function fitSelectionToContent(): void {
  const updates = fitUpdates();
  if (updates.length === 0) return;
  pushHistory('Fit to content');
  useDocumentStore.getState().updateShapes(updates);
}
