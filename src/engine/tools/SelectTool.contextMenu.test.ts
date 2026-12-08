/**
 * A right-click, or a press and hold, selects the shape it lands on, so the menu
 * is about that shape. It used to be about whatever was selected before.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Vec2 } from '../../math/Vec2';
import '../../shapes/Group';
import '../../shapes/Rectangle';
import type { Shape } from '../../shapes/Shape';
import { useDocumentStore } from '../../store/documentStore';
import { useSessionStore } from '../../store/sessionStore';
import { HitTester } from '../HitTester';
import { SpatialIndex } from '../SpatialIndex';
import { ToolManager } from '../ToolManager';
import { PanTool } from './PanTool';
import { SelectTool } from './SelectTool';
import type { ToolContext } from './Tool';
import type { NormalizedPointerEvent } from '../InputHandler';

const box = (id: string, x: number) =>
  ({ id, type: 'rectangle', x, y: 0, width: 100, height: 60, rotation: 0, opacity: 1, locked: false, visible: true, fill: '#fff', stroke: '#000', strokeWidth: 1, cornerRadius: 0 }) as Shape;
const group = (id: string, childIds: string[]) => ({ ...box(id, 0), type: 'group', fill: null, stroke: null, childIds }) as unknown as Shape;

const session = () => useSessionStore.getState();
const selected = () => session().getSelectedIds().sort();

describe('the canvas menu', () => {
  let tools: ToolManager;
  let index: SpatialIndex;
  const openAt = (x: number, event = { button: 2, ctrlKey: false }) => tools.handleContextMenu(new Vec2(x, 0), event);
  const press = (type: 'down' | 'move' | 'up', x: number, shift = false) =>
    tools.handlePointerEvent({ type, button: 'left', screenPoint: new Vec2(x, 0), worldPoint: new Vec2(x, 0), modifiers: { shift, ctrl: false, alt: false, meta: false } } as NormalizedPointerEvent);
  /** Draw a shape on top of the rest, or under it. */
  const draw = (shape: Shape, under = false) => {
    useDocumentStore.getState().addShape(shape);
    if (under) useDocumentStore.getState().sendToBack(shape.id);
    index.insert(shape);
  };

  beforeEach(() => {
    // a at 0, b at 200; c (400) and d (600) in a group.
    const shapes = [box('a', 0), box('b', 200), box('c', 400), box('d', 600), group('cd', ['c', 'd'])];
    useDocumentStore.getState().loadSnapshot({ shapes: Object.fromEntries(shapes.map((shape) => [shape.id, shape])), shapeOrder: ['a', 'b', 'cd'], version: 1 });
    index = new SpatialIndex();
    index.rebuild(shapes);
    const context = {
      camera: { zoom: 1 },
      hitTester: new HitTester(index),
      getShapes: () => useDocumentStore.getState().shapes,
      getShapeOrder: () => useDocumentStore.getState().shapeOrder,
      getSelectedIds: () => session().getSelectedIds(),
      getSelectedShapes: () => [],
      select: (ids: string[]) => session().select(ids),
      addToSelection: (ids: string[]) => session().addToSelection(ids),
      clearSelection: () => session().clearSelection(),
      updateShapes: (updates: Array<{ id: string; updates: Partial<Shape> }>) => useDocumentStore.getState().updateShapes(updates),
      getSnapSettings: () => ({ enabled: false, snapToGrid: false, snapToShapes: false, gridSpacing: 20 }),
      pushHistory: vi.fn(),
      markHistory: vi.fn(),
      setCursor: vi.fn(),
      setIsInteracting: vi.fn(),
      requestRender: vi.fn(),
    };
    tools = new ToolManager(context as unknown as ToolContext);
    tools.register(new SelectTool());
    tools.register(new PanTool());
    tools.setActiveTool('select');
    session().clearSelection();
    session().setEditingGroupId(null);
  });

  it('is about the shape under the pointer', () => {
    openAt(0);
    expect(selected()).toEqual(['a']);
    openAt(200);
    expect(selected()).toEqual(['b']);
  });

  it('is about the whole selection on a shape that is part of it, and leaves it on empty canvas', () => {
    session().select(['a', 'b']);
    openAt(200);
    expect(selected()).toEqual(['a', 'b']);
    openAt(5000);
    expect(selected()).toEqual(['a', 'b']);
  });

  it('is about the group, also when that is selected already', () => {
    openAt(400);
    expect(selected()).toEqual(['cd']);
    openAt(600); // a second click would go into the group
    expect(selected()).toEqual(['cd']);
  });

  it('is about one shape while working inside its group', () => {
    session().setEditingGroupId('cd');
    openAt(400);
    expect(selected()).toEqual(['c']);
    openAt(600);
    expect(selected()).toEqual(['d']);
  });

  it('stays about what is selected inside a boundary drawn around it', () => {
    draw({ ...box('around', 300), width: 900, height: 400 } as Shape);
    session().select(['a', 'b']);
    openAt(200);
    expect(selected()).toEqual(['a', 'b']);
    session().select(['cd']);
    openAt(600);
    expect(selected()).toEqual(['cd']);
    openAt(300); // between the shapes, it's about the boundary
    expect(selected()).toEqual(['around']);
  });

  it('is about a shape on a swimlane when the lane is selected', () => {
    draw({ ...box('lane', 100), width: 500, height: 400 } as Shape, true);
    session().select(['lane']);
    openAt(200);
    expect(selected()).toEqual(['b']);
  });

  it('is never about a hidden shape', () => {
    draw({ ...box('hidden', 0), visible: false } as Shape);
    draw({ ...box('alone', 5000), visible: false } as Shape);
    session().select(['hidden']); // in the Layers panel
    openAt(0);
    expect(selected()).toEqual(['a']);
    session().clearSelection();
    openAt(5000);
    expect(selected()).toEqual([]);
  });

  it('is about the selection when the Menu key opens it, wherever that is', () => {
    session().select(['a']);
    openAt(200, { button: 0, ctrlKey: false });
    expect(selected()).toEqual(['a']);
  });

  it('is about what was selected before the press that a hold abandons', () => {
    session().select(['a', 'cd']);
    press('down', 400); // a click here would go into the group
    tools.cancelGesture();
    openAt(400);
    expect(selected()).toEqual(['a', 'cd']);
    press('down', 200);
    tools.cancelGesture();
    openAt(200);
    expect(selected()).toEqual(['b']);
  });

  it('keeps what a press and hold with Shift adds', () => {
    session().select(['a']);
    press('down', 200, true);
    tools.cancelGesture();
    openAt(200);
    expect(selected()).toEqual(['a', 'b']);
  });

  it('opens instead of clicking for Ctrl+click on a Mac, which is a left press', () => {
    for (const before of [['cd'], ['a', 'cd']]) {
      session().select(before);
      press('down', 400);
      openAt(400, { button: 0, ctrlKey: true });
      press('up', 400);
      expect(selected()).toEqual(before);
    }
  });

  it('brings back nothing that was deleted during the press', () => {
    session().select(['a']);
    press('down', 200);
    useDocumentStore.getState().deleteShape('a');
    tools.cancelGesture();
    expect(selected()).toEqual([]);
  });

  it('leaves an ordinary click and a drag alone', () => {
    session().select(['a']);
    press('down', 200);
    press('up', 200);
    press('down', 200);
    tools.cancelGesture();
    expect(selected()).toEqual(['b']);
    press('down', 0);
    press('move', 20);
    press('move', 40);
    expect(useDocumentStore.getState().shapes['a']!.x).toBe(40);
    tools.cancelGesture();
    expect(selected()).toEqual(['a']);
  });

  it('changes nothing with another tool, as in a document you can only view', () => {
    tools.setActiveTool('pan');
    openAt(0);
    expect(selected()).toEqual([]);
  });
});
