/**
 * Frames on the canvas (DSK-238): dragging a frame by its title or border
 * moves what lies entirely inside it, as if it were all selected; a box drawn
 * inside a frame selects what's in it, not the frame; and a frame drawn around
 * shapes is titled "Frame N" and goes just behind them. Real stores, spatial
 * index and hit tester.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import '../../shapes/registerBuiltInShapes';
import { SelectTool } from './SelectTool';
import { LibraryShapeTool } from './LibraryShapeTool';
import type { ToolContext } from './Tool';
import type { NormalizedPointerEvent } from '../InputHandler';
import { HitTester } from '../HitTester';
import { SpatialIndex } from '../SpatialIndex';
import { Vec2 } from '../../math/Vec2';
import { useDocumentStore } from '../../store/documentStore';
import { useSessionStore } from '../../store/sessionStore';
import { usePageStore } from '../../store/pageStore';
import { pushHistory, markHistory, rollbackHistory, useHistoryStore, type HistoryMark } from '../../store/historyStore';
import { shapeRegistry } from '../../shapes/ShapeRegistry';
import { frameShape, FRAME_TYPE } from '../../shapes/library/frameShape';
import type { RectangleShape, Shape } from '../../shapes/Shape';
import { createShapeAtCenter } from '../CommandRegistry';

function harness(snap = false): ToolContext {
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
    reorderShapes: (order: string[]) => docs().reorderShapes(order),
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
    getSnapSettings: () => ({ enabled: snap, snapToGrid: false, snapToShapes: snap, gridSpacing: 20 }),
    setSnapGuides: () => {},
    clearSnapGuides: () => {},
    requestRender: () => {},
    pushHistory: (description?: string) => pushHistory(description),
    markHistory: () => markHistory(),
    rollbackHistory: (mark: HistoryMark) => rollbackHistory(mark),
  } as unknown as ToolContext;
}

const at = (x: number, y: number, type = 'down') =>
  ({
    type, screenPoint: new Vec2(x, y), worldPoint: new Vec2(x, y), button: 'left',
    modifiers: { shift: false, ctrl: false, alt: false, meta: false }, pressure: 0.5, pointerId: 1, isPrimary: true,
  }) as unknown as NormalizedPointerEvent;

const box = (id: string, x: number, y: number, extra: Partial<RectangleShape> = {}): RectangleShape => ({
  id, type: 'rectangle', x, y, width: 20, height: 20, rotation: 0, opacity: 1, locked: false, visible: true,
  fill: '#ffffff', stroke: '#000000', strokeWidth: 1, cornerRadius: 0, ...extra,
});

const frame = (id: string, x: number, y: number, width: number, height: number, label = 'Frame 1'): Shape =>
  ({ ...shapeRegistry.getHandler(FRAME_TYPE).create(new Vec2(x, y), id), width, height, label }) as Shape;

const shape = (id: string) => useDocumentStore.getState().shapes[id]!;
const where = (id: string) => [shape(id).x, shape(id).y];

function put(...shapes: Shape[]) {
  for (const s of shapes) useDocumentStore.getState().addShape(s);
}

/** Press at `from`, drag to `to` and let go. */
function drag(ctx: ToolContext, from: [number, number], to: [number, number]) {
  const tool = new SelectTool();
  tool.onPointerDown(at(...from), ctx);
  tool.onPointerMove(at((from[0] + to[0]) / 2, (from[1] + to[1]) / 2, 'move'), ctx);
  tool.onPointerMove(at(...to, 'move'), ctx);
  tool.onPointerUp(at(...to, 'up'), ctx);
}

beforeEach(() => {
  usePageStore.getState().reset();
  useDocumentStore.getState().clear();
  useHistoryStore.setState({ pageHistory: {}, activePageId: null, isTracking: true });
  useSessionStore.getState().clearSelection();
  const page = usePageStore.getState().createPage('Page');
  usePageStore.getState().setActivePage(page);
  useHistoryStore.getState().setActivePage(page);
});

describe('dragging a frame', () => {
  // A 200 × 100 frame at the origin, its border at x = ±100 and y = ±50.
  beforeEach(() => {
    put(frame('f', 0, 0, 200, 100), box('in', 40, 0), box('edge', 95, 0), box('out', 300, 0));
  });

  it('by its border moves what lies inside it, and nothing else', () => {
    drag(harness(), [-100, 0], [-70, 20]);
    expect(where('f')).toEqual([30, 20]);
    expect(where('in')).toEqual([70, 20]);
    expect(where('edge')).toEqual([95, 0]);
    expect(where('out')).toEqual([300, 0]);
  });

  it('by its title does the same', () => {
    drag(harness(), [-95, -62], [-95, -32]);
    expect(where('f')).toEqual([0, 30]);
    expect(where('in')).toEqual([40, 30]);
  });

  it('leaves locked and position-locked shapes inside where they are', () => {
    put(box('locked', -40, 0, { locked: true }), box('pinned', -70, 0, { lockedPosition: true }));
    drag(harness(), [-100, 0], [-70, 0]);
    expect(where('in')).toEqual([70, 0]);
    expect(where('locked')).toEqual([-40, 0]);
    expect(where('pinned')).toEqual([-70, 0]);
  });

  it('carries a frame inside it, with what that holds', () => {
    put(frame('inner', -40, 10, 80, 50, 'Inner'), box('deep', -40, 15));
    drag(harness(), [-100, 0], [-90, 0]);
    expect(where('inner')).toEqual([-30, 10]);
    expect(where('deep')).toEqual([-30, 15]);
  });

  it('puts everything back on Escape', () => {
    const ctx = harness();
    const tool = new SelectTool();
    tool.onPointerDown(at(-100, 0), ctx);
    tool.onPointerMove(at(-85, 0, 'move'), ctx);
    tool.onPointerMove(at(-70, 20, 'move'), ctx);
    expect(where('in')).toEqual([70, 20]);
    expect(tool.onKeyDown(new KeyboardEvent('keydown', { key: 'Escape' }), ctx)).toBe(true);
    expect(where('f')).toEqual([0, 0]);
    expect(where('in')).toEqual([40, 0]);
  });

  it('is one undo step', () => {
    const steps = useHistoryStore.getState().getUndoCount();
    drag(harness(), [-100, 0], [-70, 20]);
    expect(useHistoryStore.getState().getUndoCount()).toBe(steps + 1);
  });

  it('moves only a shape inside it when that shape is dragged', () => {
    drag(harness(), [40, 0], [60, 0]);
    expect(where('in')).toEqual([60, 0]);
    expect(where('f')).toEqual([0, 0]);
  });
});

describe('snapping a frame', () => {
  it("doesn't snap it to what it carries", () => {
    // Centred in the frame, the shape it carries would pull a short move back to where it started.
    put(frame('f', 0, 0, 200, 100), box('in', 0, 0));
    drag(harness(true), [-100, 0], [-93, 0]);
    expect(where('f')).toEqual([7, 0]);
    expect(where('in')).toEqual([7, 0]);
  });
});

describe('a selection box', () => {
  beforeEach(() => {
    put(frame('f', 0, 0, 200, 100), box('a', -40, 0), box('b', 40, 0));
  });

  it("drawn inside a frame selects what's in it, not the frame", () => {
    drag(harness(), [-80, -40], [80, 40]);
    expect([...useSessionStore.getState().selectedIds].sort()).toEqual(['a', 'b']);
  });

  it('around all of a frame, title too, selects it', () => {
    drag(harness(), [-120, -90], [120, 60]);
    expect([...useSessionStore.getState().selectedIds].sort()).toEqual(['a', 'b', 'f']);
  });
});

describe('drawing a frame', () => {
  function draw(from: [number, number], to: [number, number]) {
    const ctx = harness();
    const tool = new LibraryShapeTool(frameShape);
    tool.onPointerDown(at(...from), ctx);
    tool.onPointerMove(at(...to, 'move'), ctx);
    tool.onPointerUp(at(...to, 'up'), ctx);
    return useSessionStore.getState().selectedIds.values().next().value as string;
  }

  it("around shapes puts it just behind the lowest of them, titled after the page's frames", () => {
    put(box('out', 400, 0), box('a', 0, 0), box('b', 40, 0));
    const id = draw([-100, -100], [200, 100]);
    expect(shape(id)).toMatchObject({ type: FRAME_TYPE, label: 'Frame 1', width: 300, height: 200 });
    expect(useDocumentStore.getState().shapeOrder).toEqual(['out', id, 'a', 'b']);
    const second = draw([300, -100], [500, 100]);
    expect(shape(second)).toMatchObject({ label: 'Frame 2' });
    // Drawn around the bottom shape, it goes to the very back.
    expect(useDocumentStore.getState().shapeOrder).toEqual([second, 'out', id, 'a', 'b']);
  });

  it('in an empty place leaves it on top, in one undo step', () => {
    put(box('out', 400, 0));
    const steps = useHistoryStore.getState().getUndoCount();
    const id = draw([-100, -100], [100, 100]);
    expect(useDocumentStore.getState().shapeOrder).toEqual(['out', id]);
    expect(useHistoryStore.getState().getUndoCount()).toBe(steps + 1);
  });
});

describe("the shape picker's frame", () => {
  it('lands in the middle of the view, titled, behind what it lands around', () => {
    put(box('a', 0, 0), frame('old', 2000, 0, 100, 100, 'Frame 1'));
    useSessionStore.getState().setCamera({ x: 0, y: 0, zoom: 1 });
    createShapeAtCenter(FRAME_TYPE);
    const id = [...useSessionStore.getState().selectedIds][0]!;
    expect(shape(id)).toMatchObject({ type: FRAME_TYPE, label: 'Frame 2', x: 0, y: 0 });
    expect(useDocumentStore.getState().shapeOrder).toEqual([id, 'a', 'old']);
  });
});
