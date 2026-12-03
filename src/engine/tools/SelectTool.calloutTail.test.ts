/**
 * A callout's tail follows its handle (DSK-237): dragging the handle at the
 * tip points the tail there, in one undo step, and Escape puts it back. Real
 * stores, spatial index and hit tester.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SelectTool } from './SelectTool';
import type { ToolContext } from './Tool';
import type { NormalizedPointerEvent } from '../InputHandler';
import { HitTester } from '../HitTester';
import { SpatialIndex } from '../SpatialIndex';
import { Vec2 } from '../../math/Vec2';
import { useDocumentStore } from '../../store/documentStore';
import { useSessionStore } from '../../store/sessionStore';
import { usePageStore } from '../../store/pageStore';
import { markHistory, pushHistory, rollbackHistory, useHistoryStore, type HistoryMark } from '../../store/historyStore';
import { shapeRegistry } from '../../shapes/ShapeRegistry';
import { createLibraryShapeHandler } from '../../shapes/library/LibraryShapeHandler';
import { calloutShape, calloutTip } from '../../shapes/library/basicShapes';
import type { LibraryShape, Shape } from '../../shapes/Shape';

if (!shapeRegistry.hasHandler('callout')) {
  shapeRegistry.register('callout', createLibraryShapeHandler(calloutShape), calloutShape.metadata);
}

function harness(): ToolContext {
  const index = new SpatialIndex();
  index.rebuild(Object.values(useDocumentStore.getState().shapes));
  const docs = () => useDocumentStore.getState();
  const session = () => useSessionStore.getState();
  return {
    camera: {
      x: 0, y: 0, zoom: 1, screenWidth: 800, screenHeight: 600,
      worldToScreen: (p: Vec2) => p, screenToWorld: (p: Vec2) => p, pan: () => {},
    },
    hitTester: new HitTester(index),
    spatialIndex: index,
    getShapes: () => docs().shapes,
    getShapeOrder: () => docs().shapeOrder,
    getSelectedIds: () => [...session().selectedIds],
    getSelectedShapes: () => [...session().selectedIds].map((id) => docs().shapes[id]).filter(Boolean),
    select: (ids: string[]) => session().select(ids),
    addToSelection: (ids: string[]) => session().addToSelection(ids),
    removeFromSelection: (ids: string[]) => session().removeFromSelection(ids),
    clearSelection: () => session().clearSelection(),
    addShape: (shape: Shape) => docs().addShape(shape),
    updateShape: (id: string, updates: Partial<Shape>) => docs().updateShape(id, updates),
    updateShapes: (updates: Array<{ id: string; updates: Partial<Shape> }>) => docs().updateShapes(updates),
    replaceShape: (shape: Shape) => docs().replaceShape(shape),
    deleteShape: (id: string) => docs().deleteShape(id),
    deleteShapes: (ids: string[]) => docs().deleteShapes(ids),
    setCursor: () => {},
    setIsInteracting: () => {},
    setActiveTool: () => {},
    startTextEdit: () => {},
    openFileViewer: () => {},
    getSnapSettings: () => ({ enabled: false, snapToGrid: false, snapToShapes: false, gridSpacing: 20 }),
    setSnapGuides: () => {},
    clearSnapGuides: () => {},
    requestRender: () => {},
    pushHistory: (description?: string) => pushHistory(description),
    markHistory: () => markHistory(),
    rollbackHistory: (mark: HistoryMark) => rollbackHistory(mark),
  } as unknown as ToolContext;
}

const at = (x: number, y: number) =>
  ({
    type: 'down', screenPoint: new Vec2(x, y), worldPoint: new Vec2(x, y), button: 'left',
    modifiers: { shift: false, ctrl: false, alt: false, meta: false }, pressure: 0.5, pointerId: 1, isPrimary: true,
  }) as unknown as NormalizedPointerEvent;

const escape = () => new KeyboardEvent('keydown', { key: 'Escape' });
const callout = () => useDocumentStore.getState().shapes['c'] as LibraryShape;
const undoCount = () => useHistoryStore.getState().getUndoCount();
let clock = Date.parse('2026-12-03T00:00:00Z');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  clock += 3_600_000;
  vi.setSystemTime(clock);
  usePageStore.getState().reset();
  useDocumentStore.getState().clear();
  useHistoryStore.setState({ pageHistory: {}, activePageId: null, isTracking: true });
  useSessionStore.getState().clearSelection();
  const page = usePageStore.getState().createPage('Page');
  usePageStore.getState().setActivePage(page);
  useHistoryStore.getState().setActivePage(page);
  const made = shapeRegistry.getHandler('callout').create(new Vec2(200, 100), 'c') as Shape;
  useDocumentStore.getState().addShape(made);
  vi.setSystemTime(Date.now() + 1000);
  useSessionStore.getState().select(['c']);
});

afterEach(() => {
  vi.useRealTimers();
});

/** Press on the tail's handle and drag it to `to`. */
function dragTail(to: [number, number]) {
  const ctx = harness();
  const tool = new SelectTool();
  // The tip of a new 160 × 90 callout at (200, 100): (160, 176.5).
  const tip = calloutTip(callout());
  const from: [number, number] = [200 + tip.x, 100 + tip.y];
  tool.onPointerDown(at(...from), ctx);
  tool.onPointerMove(at((from[0] + to[0]) / 2, (from[1] + to[1]) / 2), ctx);
  tool.onPointerMove(at(...to), ctx);
  return { ctx, tool };
}

describe("a callout's tail", () => {
  it('points where its handle is dragged, the box staying put, in one undo step', () => {
    const steps = undoCount();
    const { ctx, tool } = dragTail([400, 100]);
    tool.onPointerUp(at(400, 100), ctx);
    // Off the right edge, level with the centre.
    expect(calloutTip(callout())).toEqual({ x: 200, y: 0 });
    expect([callout().x, callout().y, callout().width, callout().height]).toEqual([200, 100, 160, 90]);
    expect(undoCount()).toBe(steps + 1);
  });

  it('goes back where it was on Escape', () => {
    const before = callout();
    const { ctx, tool } = dragTail([400, 100]);
    expect(tool.onKeyDown(escape(), ctx)).toBe(true);
    expect(callout()).toEqual(before);
  });
});
