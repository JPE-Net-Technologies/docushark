/**
 * Escape cancels a move, resize or rotate (DSK-29). It used to stop the
 * operation and leave the shapes where the drag had put them, with an undo step
 * for it: the person had to undo by hand. Now the shapes go back, nothing is
 * left to undo, and redo survives. Real stores, spatial index and hit tester.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SelectTool, operationFootprint } from './SelectTool';
import type { ToolContext } from './Tool';
import type { NormalizedPointerEvent } from '../InputHandler';
import { HitTester } from '../HitTester';
import { SpatialIndex } from '../SpatialIndex';
import { Vec2 } from '../../math/Vec2';
import { useDocumentStore } from '../../store/documentStore';
import { useSessionStore } from '../../store/sessionStore';
import { usePageStore } from '../../store/pageStore';
import { markHistory, pushHistory, rollbackHistory, useHistoryStore, type HistoryMark } from '../../store/historyStore';
import type { ConnectorShape, GroupShape, RectangleShape, Shape } from '../../shapes/Shape';
import '../../shapes/Rectangle';
import '../../shapes/Group';
import '../../shapes/Connector';

function rect(id: string, x: number, y: number): RectangleShape {
  return {
    id, type: 'rectangle', x, y, width: 100, height: 60, rotation: 0, opacity: 1, locked: false, visible: true,
    fill: '#4a90d9', stroke: '#2c5282', strokeWidth: 2, cornerRadius: 0,
  };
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
const shape = (id: string) => useDocumentStore.getState().shapes[id]!;
const undoCount = () => useHistoryStore.getState().getUndoCount();
const later = () => vi.setSystemTime(Date.now() + 1000);

let clock = Date.parse('2026-11-29T00:00:00Z');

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
  useDocumentStore.getState().addShape(rect('A', 100, 100));
  useDocumentStore.getState().addShape(rect('B', 400, 100));
  later();
});

afterEach(() => {
  vi.useRealTimers();
});

/** Press, drag and Escape, with the tool and context made fresh. */
function dragThenEscape(from: [number, number], to: [number, number], select: string[] = ['A']) {
  useSessionStore.getState().select(select);
  const ctx = harness();
  const tool = new SelectTool();
  tool.onPointerDown(at(...from), ctx);
  // The first move past the threshold starts the operation; the next one moves.
  tool.onPointerMove(at((from[0] + to[0]) / 2, (from[1] + to[1]) / 2), ctx);
  tool.onPointerMove(at(...to), ctx);
  return { ctx, tool, cancel: () => tool.onKeyDown(escape(), ctx) };
}

describe('Escape during an operation (DSK-29)', () => {
  it('puts moved shapes back and leaves nothing to undo', () => {
    const before = shape('A');
    const steps = undoCount();
    const { cancel } = dragThenEscape([100, 100], [160, 130]);
    expect([shape('A').x, shape('A').y]).not.toEqual([100, 100]);
    expect(undoCount()).toBe(steps + 1);

    expect(cancel()).toBe(true);
    expect(shape('A')).toEqual(before);
    expect(undoCount()).toBe(steps);
    expect([...useSessionStore.getState().selectedIds]).toEqual(['A']);
  });

  it('puts a resized shape back', () => {
    const before = shape('A');
    const steps = undoCount();
    // The bottom-right resize handle of a 100 × 60 box centred on (100, 100).
    const { cancel } = dragThenEscape([150, 130], [190, 170]);
    expect((shape('A') as RectangleShape).width).not.toBe(100);

    cancel();
    expect(shape('A')).toEqual(before);
    expect(undoCount()).toBe(steps);
  });

  it('puts a rotated shape back', () => {
    const before = shape('A');
    // The rotation handle sits 30 px above the top edge.
    const { cancel } = dragThenEscape([100, 40], [170, 100]);
    expect(shape('A').rotation).not.toBe(0);

    cancel();
    expect(shape('A')).toEqual(before);
  });

  it('keeps the redo steps the operation would have cleared', () => {
    pushHistory('Nudge');
    useDocumentStore.getState().updateShape('A', { x: 120 });
    later();
    useHistoryStore.getState().undo();
    expect(useHistoryStore.getState().canRedo()).toBe(true);

    const { cancel } = dragThenEscape([100, 100], [160, 130]);
    expect(useHistoryStore.getState().canRedo()).toBe(false);
    cancel();
    expect(useHistoryStore.getState().canRedo()).toBe(true);
  });

  it('puts back an attached connector, and leaves alone a shape changed elsewhere meanwhile', () => {
    const wire: ConnectorShape = {
      id: 'W', type: 'connector', x: 150, y: 100, x2: 350, y2: 100, rotation: 0, opacity: 1, locked: false,
      visible: true, fill: null, stroke: '#333', strokeWidth: 2, startShapeId: 'A', endShapeId: 'B',
      startAnchor: 'right', endAnchor: 'left', startArrow: false, endArrow: true, routingMode: 'straight',
    };
    useDocumentStore.getState().addShape(wire);
    later();
    const wireBefore = shape('W');
    const { cancel } = dragThenEscape([100, 100], [160, 130]);
    // The connector follows its moved end (as the app's follower does), and a
    // collaborator recolours B during the drag.
    useDocumentStore.getState().updateShape('W', { x: 210, y: 130 });
    useDocumentStore.getState().updateShape('B', { fill: '#ff0000' });

    cancel();
    expect(shape('W')).toEqual(wireBefore);
    expect(shape('B').fill).toBe('#ff0000');
  });

  it('leaves the revert to the undo manager in a shared document', () => {
    useSessionStore.getState().select(['A']);
    const mark = { kind: 'crdt' as const, mark: { pageId: 'p', undoDepth: 0 } };
    const ctx = harness();
    const replaceShape = vi.fn();
    const rollbackHistory = vi.fn();
    Object.assign(ctx, { markHistory: () => mark, replaceShape, rollbackHistory });
    const tool = new SelectTool();
    tool.onPointerDown(at(100, 100), ctx);
    tool.onPointerMove(at(130, 115), ctx);
    tool.onPointerMove(at(160, 130), ctx);
    tool.onKeyDown(escape(), ctx);
    expect(rollbackHistory).toHaveBeenCalledWith(mark);
    expect(replaceShape).not.toHaveBeenCalled();
  });

  it('still clears the selection when nothing is in progress', () => {
    useSessionStore.getState().select(['A']);
    const ctx = harness();
    expect(new SelectTool().onKeyDown(escape(), ctx)).toBe(true);
    expect(useSessionStore.getState().selectedIds.size).toBe(0);
  });
});

describe('operationFootprint', () => {
  it('covers the roots, their children, their enclosing groups and attached connectors', () => {
    const g: GroupShape = {
      id: 'G', type: 'group', x: 0, y: 0, rotation: 0, opacity: 1, locked: false, visible: true,
      fill: null, stroke: null, strokeWidth: 0, childIds: ['A'],
    };
    const shapes: Record<string, Shape> = {
      A: rect('A', 100, 100), B: rect('B', 400, 100), C: rect('C', 700, 100), G: g,
      W: { id: 'W', type: 'connector', startShapeId: 'B', endShapeId: 'C' } as unknown as Shape,
      X: { id: 'X', type: 'connector', startShapeId: 'A', endShapeId: null } as unknown as Shape,
    };
    expect([...operationFootprint(['A'], shapes)].sort()).toEqual(['A', 'G', 'X']);
  });
});
