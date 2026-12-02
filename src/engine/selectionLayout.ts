/**
 * Selection-scoped layout actions (JP-305 Slice D) — the single implementation
 * behind the context menu, command palette, and keyboard shortcuts so all three
 * surfaces behave identically.
 *
 * - `selectConnectedChain` expands the selection to the whole connected
 *   component(s) of what's selected (a pure selection change — not undoable,
 *   so no history entry).
 * - `autoLayoutSelection` tidies the selected shapes with the shared Sugiyama
 *   auto-layout; one history entry, applied through the document store (which
 *   reroutes connectors), matching the alignment commands' pattern.
 * - `radialLayoutSelection` arranges shapes on rings around a root (DSK-298):
 *   one selected shape is the root, with its whole connected group around it;
 *   with several selected, they go around the most-connected one.
 * - `autoLayoutCanvas` tidies every connected group on the page and keeps the
 *   groups apart (DSK-298); one history entry. Page-wide, like the next one.
 * - `rebuildConnectorRoutes` re-seats every connector on the page; one history
 *   entry, the same pattern. (Page-wide rather than selection-scoped, but the
 *   same kind of layout command.)
 */

import { useSessionStore } from '../store/sessionStore';
import { useDocumentStore } from '../store/documentStore';
import { pushHistory } from '../store/historyStore';
import { findConnectedShapes } from '../shapes/connectivity';
import { isConnector } from '../shapes/Shape';
import type { GraphDirection } from '../shapes/import/layoutGraph';

/** True when the current selection touches at least one connector-linked shape. */
export function canSelectConnectedChain(): boolean {
  return useSessionStore.getState().getSelectedIds().length >= 1;
}

/** Expand the selection to the full connected chain(s) of the current selection. */
export function selectConnectedChain(): void {
  const session = useSessionStore.getState();
  const seedIds = session.getSelectedIds();
  if (seedIds.length === 0) return;
  const connected = findConnectedShapes(seedIds, useDocumentStore.getState().shapes);
  if (connected.length > seedIds.length) {
    session.select(connected);
  }
}

/** True when there are enough shapes selected for auto-layout to do anything. */
export function canAutoLayoutSelection(): boolean {
  return useSessionStore.getState().getSelectedIds().length >= 2;
}

/**
 * Tidy the selected shapes with the shared auto-layout. `direction` controls
 * the flow (top-to-bottom by default). No-op for fewer than two shapes.
 */
export function autoLayoutSelection(direction: GraphDirection = 'TB'): void {
  const ids = useSessionStore.getState().getSelectedIds();
  if (ids.length < 2) return;
  pushHistory('Auto-layout');
  useDocumentStore.getState().autoLayoutShapes(ids, { direction });
}

/**
 * What a radial layout arranges, and around which shape (DSK-298). One selected
 * shape is the root, with its whole connected group around it; several are
 * arranged around the most-connected of them. Null when there's nothing to
 * arrange: no selection, or one shape with nothing connected to it.
 */
function radialTargets(): { ids: string[]; root?: string } | null {
  const selected = useSessionStore.getState().getSelectedIds();
  if (selected.length >= 2) return { ids: selected };
  const only = selected[0];
  if (only === undefined) return null;
  const shapes = useDocumentStore.getState().shapes;
  const group = findConnectedShapes([only], shapes);
  const nodes = group.filter((id) => {
    const shape = shapes[id];
    return shape !== undefined && !isConnector(shape);
  });
  return nodes.length >= 2 ? { ids: group, root: only } : null;
}

/** True when a radial layout has something to arrange. */
export function canRadialLayoutSelection(): boolean {
  return radialTargets() !== null;
}

/** Arrange the selection, or the selected shape's group, on rings around its root. */
export function radialLayoutSelection(): void {
  const target = radialTargets();
  if (!target) return;
  pushHistory('Radial layout');
  const { ids, root } = target;
  useDocumentStore.getState().radialLayoutShapes(ids, root !== undefined ? { root } : {});
}

/** True when the page has connected shapes for the canvas auto-layout to tidy. */
export function canAutoLayoutCanvas(): boolean {
  const shapes = useDocumentStore.getState().shapes;
  return Object.values(shapes).some(
    (s) => isConnector(s) && !!s.startShapeId && !!s.endShapeId && s.startShapeId !== s.endShapeId,
  );
}

/**
 * Tidy every connected group on the page in `direction` and keep the groups
 * apart (DSK-298): lone shapes, frames and what's on them, groups and locked
 * shapes stay where they are. One undo step.
 */
export function autoLayoutCanvas(direction: GraphDirection = 'TB'): void {
  if (!canAutoLayoutCanvas()) return;
  pushHistory('Auto-layout canvas');
  useDocumentStore.getState().layoutCanvasShapes({ direction });
}

/**
 * Rebuild every connector route on the page: the canvas toolbar's "Rebuild all
 * connector routes". Like every other command, it opens its own history step
 * first. Without one, undo after a rebuild restored the step before it, so it
 * also reverted the edit made just before; in a collaborative document, the
 * rebuild's writes didn't close an undo step of their own.
 */
export function rebuildConnectorRoutes(): void {
  pushHistory('Rebuild connector routes');
  useDocumentStore.getState().rebuildAllConnectorRoutes();
}
