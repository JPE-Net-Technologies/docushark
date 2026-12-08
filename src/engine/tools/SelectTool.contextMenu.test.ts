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

const box = (id: string, x: number) =>
  ({ id, type: 'rectangle', x, y: 0, width: 100, height: 60, rotation: 0, opacity: 1, locked: false, visible: true, fill: '#fff', stroke: '#000', strokeWidth: 1, cornerRadius: 0 }) as Shape;
const group = (id: string, childIds: string[]) => ({ ...box(id, 0), type: 'group', fill: null, stroke: null, childIds }) as unknown as Shape;

const session = () => useSessionStore.getState();
const selected = () => session().getSelectedIds().sort();

describe('the canvas menu', () => {
  let tools: ToolManager;
  const openAt = (x: number) => tools.handleContextMenu(new Vec2(x, 0));

  beforeEach(() => {
    // a at 0, b at 200; c (400) and d (600) in a group.
    const shapes = [box('a', 0), box('b', 200), box('c', 400), box('d', 600), group('cd', ['c', 'd'])];
    useDocumentStore.getState().loadSnapshot({ shapes: Object.fromEntries(shapes.map((shape) => [shape.id, shape])), shapeOrder: ['a', 'b', 'cd'], version: 1 });
    const index = new SpatialIndex();
    index.rebuild(shapes);
    const context = {
      hitTester: new HitTester(index),
      getShapes: () => useDocumentStore.getState().shapes,
      getShapeOrder: () => useDocumentStore.getState().shapeOrder,
      getSelectedIds: () => session().getSelectedIds(),
      select: (ids: string[]) => session().select(ids),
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

  it('changes nothing with another tool, as in a document you can only view', () => {
    tools.setActiveTool('pan');
    openAt(0);
    expect(selected()).toEqual([]);
  });
});
