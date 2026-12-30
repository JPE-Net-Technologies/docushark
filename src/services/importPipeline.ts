/**
 * Diagram import pipeline (JP-164) — turns an `ImportAdapter`'s parsed result
 * into shapes on the canvas as ONE undoable step, frames them, and reports
 * anything that couldn't be converted ("safe parsing").
 *
 * The engine's `documentStore` subscription (`Engine.ts`) rebuilds the spatial
 * index + repaints on shape changes, so the pipeline only mutates the store
 * (plus an explicit `requestRender`) and frames via the camera.
 */

import { Box } from '../math/Box';
import type { ConnectorShape, GroupShape, Shape } from '../shapes/Shape';
import { getPointAlongPath, resolveConnectorPoints } from '../shapes/Connector';
import { placeLabels, type LabelToPlace } from '../shapes/import/placeLabels';
import { CONNECTOR_LABEL_MAX_WIDTH } from '../shapes/label/specs';
import { measureFontText } from '../shapes/label/fontMeasure';
import { canvasFont } from '../fonts/canvasFont';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { findImportAdapter, type ImportResult, type ImportWarning } from '../shapes/import/ImportAdapter';
import { mustStillBeEditable } from '../store/documentRegistry';
import { useDocumentStore } from '../store/documentStore';
import { mutateDocument } from '../store/writeProvenance';
import { useSessionStore } from '../store/sessionStore';
import { useShapeLibraryStore } from '../store/shapeLibraryStore';
import { useNotificationStore } from '../store/notificationStore';
import { pushHistory } from '../store/historyStore';
import { Vec2 } from '../math/Vec2';
import { translateShape as translatedShape } from '../shapes/utils/transforms';
import { canImportIntoDocument, importFiles, type ImportContext } from './FileImportService';
import { MOVED_ON, samePage } from './stillThere';

/**
 * File extensions that route to diagram import rather than file-embed. Only the
 * formats with a registered adapter (see registerImportAdapters.ts) belong here;
 * an extension without an adapter would hit a dead import path, so unsupported
 * formats (e.g. PlantUML .puml) fall through to the normal file-embed instead.
 */
export const DIAGRAM_EXTENSIONS = [
  '.excalidraw',
  '.drawio',
  '.mmd',
  '.mermaid',
];

export interface ImportReport {
  adapterId: string;
  shapeCount: number;
  warnings: ImportWarning[];
}

/** Union of the world-space bounds of all shapes (for framing). */
function combinedBounds(shapes: Shape[]): Box | null {
  let box: Box | null = null;
  for (const shape of shapes) {
    if (!shapeRegistry.hasHandler(shape.type)) continue;
    const b = shapeRegistry.getHandler(shape.type).getBounds(shape);
    box = box ? box.union(b) : b;
  }
  return box;
}

function reportImport(shapeCount: number, warnings: ImportWarning[]): void {
  const notifications = useNotificationStore.getState();
  if (shapeCount === 0 && warnings.length === 0) {
    notifications.warning('Nothing to import from that file');
    return;
  }
  const noun = (n: number) => `${n} object${n === 1 ? '' : 's'}`;
  const losses = warnings.filter((w) => !w.note);
  const notes = warnings.filter((w) => w.note).map((w) => w.detail).join('; ');
  const noted = notes ? ` (${notes})` : '';
  if (losses.length === 0) {
    notifications.success(`Imported ${noun(shapeCount)}${noted}`);
    return;
  }
  const skipped = losses.reduce((n, w) => n + (w.count ?? 1), 0);
  const detail = losses.map((w) => w.detail).join('; ');
  notifications.warning(`Imported ${noun(shapeCount)}; ${skipped} couldn't be converted: ${detail}${noted}`);
}

/**
 * Above this shape count an import is inserted in chunks across animation
 * frames (with a progress toast) so the main thread stays responsive and the
 * diagram materializes progressively instead of freezing the UI on one giant
 * synchronous write. At or below it, the single-shot path keeps small imports
 * instant. (JP-305 Slice C.)
 */
export const IMPORT_CHUNK_SIZE = 300;

/** Gap left between an import and existing content when nudging clear of it. */
const PLACEMENT_GAP = 80;

/**
 * Shift `shapes` in place so the import lands centered on the current viewport
 * — where the user is looking — instead of at the world origin the adapters
 * emit to. When that would overlap existing canvas content, drop the import
 * into clear space just below that content so it doesn't bury anything
 * (best-effort; an empty canvas / empty view is left exactly centered).
 */
function placeImport(shapes: Shape[], ctx: ImportContext): void {
  const importBounds = combinedBounds(shapes);
  if (!importBounds) return;

  const target = ctx.engine.camera.getViewportCenter();
  let dx = target.x - importBounds.centerX;
  let dy = target.y - importBounds.centerY;

  const existing = combinedBounds(Object.values(useDocumentStore.getState().shapes));
  if (existing) {
    const placed = new Box(
      importBounds.minX + dx,
      importBounds.minY + dy,
      importBounds.maxX + dx,
      importBounds.maxY + dy,
    );
    if (placed.intersects(existing)) {
      // Push straight down past the existing content's bottom edge.
      dy += existing.maxY + PLACEMENT_GAP - placed.minY;
    }
  }

  if (dx === 0 && dy === 0) return;
  for (const shape of shapes) translateShape(shape, dx, dy);
}

/**
 * Shift a shape and any endpoint/waypoint geometry by (dx, dy), in place,
 * through the shared translation so the two can't disagree on what moves.
 */
function translateShape(shape: Shape, dx: number, dy: number): void {
  Object.assign(shape, translatedShape(shape, new Vec2(dx, dy)));
}

/** Yield to the browser so it can paint a chunk before the next one lands. */
function yieldToFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 0);
    }
  });
}

/**
 * The ids of the shapes a group holds. They draw through their group, so they
 * stay out of the page's top-level order (a Mermaid subgraph is a group,
 * DSK-98); `groupShapes` keeps them out the same way.
 */
function heldByGroups(shapes: Shape[]): Set<string> {
  const held = new Set<string>();
  for (const shape of shapes) {
    if (shape.type === 'group') for (const id of (shape as GroupShape).childIds) held.add(id);
  }
  return held;
}

/** Add `shapes`, ordering only the ones no group holds. */
function addImported(shapes: Shape[], held: Set<string>): void {
  const store = useDocumentStore.getState();
  store.addShapes(shapes.filter((s) => !held.has(s.id)));
  const inGroups = shapes.filter((s) => held.has(s.id));
  if (inGroups.length > 0) store.addPastedShapes(inGroups, []);
}

/**
 * Place the imported connectors' labels along their new routes, clear of the
 * shapes and of each other (`placeLabels`). A label the importer placed itself
 * (it set `labelPosition`) is left where it is.
 */
function placeImportedLabels(imported: Shape[]): void {
  const store = useDocumentStore.getState();
  const shapes = imported.map((s) => store.shapes[s.id]).filter((s): s is Shape => s !== undefined);
  const obstacles = shapes
    .filter((s) => s.type !== 'connector' && s.type !== 'group' && shapeRegistry.hasHandler(s.type))
    .map((s) => shapeRegistry.getHandler(s.type).getBounds(s));
  const labels: LabelToPlace[] = [];
  for (const s of shapes) {
    if (s.type !== 'connector') continue;
    const c = s as ConnectorShape;
    if (!c.label?.trim() || c.labelPosition !== undefined) continue;
    const fontSize = c.labelFontSize ?? 12;
    const font = `${fontSize}px ${canvasFont(c.labelFontFamily)}`;
    // The label engine wraps at CONNECTOR_LABEL_MAX_WIDTH and keeps line breaks.
    const widths = c.label.split('\n').map((line) => measureFontText(line, font));
    const lines = widths.reduce((n, w) => n + Math.max(1, Math.ceil(w / CONNECTOR_LABEL_MAX_WIDTH)), 0);
    labels.push({
      id: c.id,
      points: resolveConnectorPoints(c),
      width: Math.min(Math.max(...widths), CONNECTOR_LABEL_MAX_WIDTH) + 12,
      height: lines * fontSize * 1.25 + 8,
    });
  }
  const places = placeLabels(labels, obstacles, (points, t) => getPointAlongPath(points, t).point);
  const updates = [...places].filter(([, t]) => t !== 0.5).map(([id, t]) => ({ id, updates: { labelPosition: t } as Partial<Shape> }));
  if (updates.length > 0) store.updateShapes(updates);
}

/**
 * Insert `shapes` as one undoable step. Small imports go in a single write;
 * large ones are chunked across frames with a live progress toast. Either way
 * connectors are routed once, after every node is present, so the router sees
 * the full obstacle set.
 *
 * Each chunk is its own synchronous `mutateDocument('programmatic', …)` call:
 * provenance is an ambient flag that does NOT survive the `await` between
 * chunks (see the writeProvenance CONTRACT), so the write must be tagged inside
 * each synchronous step, not around the whole async loop.
 */
async function insertShapes(shapes: Shape[]): Promise<void> {
  const isHere = samePage('canvas');
  const held = heldByGroups(shapes);
  if (shapes.length <= IMPORT_CHUNK_SIZE) {
    mutateDocument('programmatic', () => {
      addImported(shapes, held);
      useDocumentStore.getState().rebuildAllConnectorRoutes();
      placeImportedLabels(shapes);
    });
    return;
  }

  const notifications = useNotificationStore.getState();
  const total = shapes.length;
  const progressId = notifications.notify({
    message: `Importing 0/${total}…`,
    severity: 'info',
    duration: 0,
  });

  try {
    for (let offset = 0; offset < total; offset += IMPORT_CHUNK_SIZE) {
      const chunk = shapes.slice(offset, offset + IMPORT_CHUNK_SIZE);
      mutateDocument('programmatic', () => {
        addImported(chunk, held);
      });
      const done = Math.min(offset + IMPORT_CHUNK_SIZE, total);
      notifications.update(progressId, { message: `Importing ${done}/${total}…` });
      await yieldToFrame();
      if (!isHere()) throw new Error(`only ${done} of ${total} shapes were added, as ${MOVED_ON}`);
      mustStillBeEditable();
    }
    mutateDocument('programmatic', () => {
      useDocumentStore.getState().rebuildAllConnectorRoutes();
      placeImportedLabels(shapes);
    });
  } finally {
    notifications.dismiss(progressId);
  }
}

/**
 * Insert a parsed result onto the canvas as one undoable step: register any new
 * shape kinds, place the import at the viewport (not the world origin), batch-
 * add the shapes (chunked for large imports), select + frame them, and notify.
 */
export async function applyImportResult(
  adapterId: string,
  result: ImportResult,
  ctx: ImportContext,
): Promise<ImportReport> {
  // Nothing lands on a document that can't be edited here (the read-only gate).
  if (!canImportIntoDocument()) return { adapterId, shapeCount: 0, warnings: [] };
  const { shapes, libraryDefs, warnings = [] } = result;

  // One snapshot before any insertion → one undo reverts the whole import,
  // however many chunks it lands in.
  pushHistory(`Import ${adapterId}`);

  if (libraryDefs && libraryDefs.length > 0) {
    useShapeLibraryStore.getState().registerShapes(libraryDefs);
  }

  placeImport(shapes, ctx);

  // An import is app-generated content, not a keystroke — the writes inside
  // insertShapes route through the provenance entrypoint (JP-192) so they
  // propagate to collaborators as `programmatic`, not as user edits.
  await insertShapes(shapes);

  const ids = shapes.map((s) => s.id);
  if (ids.length > 0) {
    // A group stands for what it holds, so the selection is the top level.
    const held = heldByGroups(shapes);
    useSessionStore.getState().select(ids.filter((id) => !held.has(id)));
    useSessionStore.getState().setActiveTool('select');
  }

  const bounds = combinedBounds(shapes);
  if (bounds) ctx.engine.camera.zoomToFit(bounds, 80);
  ctx.engine.requestRender();

  reportImport(ids.length, warnings);
  return { adapterId, shapeCount: ids.length, warnings };
}

/**
 * Parse + import source text via the first matching registered adapter.
 * Returns the report, or `null` if no adapter recognizes the text (so the
 * caller can fall back to embedding the file).
 */
export async function importDiagramText(raw: string, ctx: ImportContext, isHere = samePage('canvas')): Promise<ImportReport | null> {
  const adapter = findImportAdapter(raw);
  if (!adapter) return null;
  try {
    const result = await adapter.import(raw);
    if (!isHere()) throw new Error(MOVED_ON);
    // `await` (not bare return) so a rejection from the async insert is caught
    // here and surfaced as an error toast, not leaked as an unhandled rejection.
    return await applyImportResult(adapter.id, result, ctx);
  } catch (err) {
    useNotificationStore
      .getState()
      .error(`Import failed: ${err instanceof Error ? err.message : String(err)}`);
    return { adapterId: adapter.id, shapeCount: 0, warnings: [] };
  }
}

/**
 * Import any diagram files (by extension + adapter sniff) and return the files
 * that were NOT diagrams, for the caller to embed as usual. Keeps the existing
 * file-embed path intact — we branch, not replace.
 */
export async function importDiagramFiles(files: File[], ctx: ImportContext): Promise<File[]> {
  const isHere = samePage('canvas');
  const passthrough: File[] = [];
  for (const file of files) {
    const lower = file.name.toLowerCase();
    if (!DIAGRAM_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
      passthrough.push(file);
      continue;
    }
    const text = await file.text();
    const report = await importDiagramText(text, ctx, isHere);
    // Extension looked like a diagram but no adapter claimed it → embed instead.
    if (report === null) passthrough.push(file);
  }
  return passthrough;
}

/**
 * Single entry point for dropped/picked files: import any diagrams, then embed
 * the rest via the existing file-embed path. Keeps embedding behavior intact.
 */
export async function routeImportFiles(
  files: File[],
  worldPosition: Vec2,
  ctx: ImportContext,
): Promise<void> {
  // Asked once here, so a drop of diagrams and files says why only once.
  if (!canImportIntoDocument()) return;
  const isHere = samePage('canvas');
  const remaining = await importDiagramFiles(files, ctx);
  if (remaining.length > 0) await importFiles(remaining, worldPosition, ctx, isHere);
}
