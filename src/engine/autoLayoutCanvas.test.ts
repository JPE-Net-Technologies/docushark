/**
 * "Auto-layout canvas" (DSK-298, slice 1): every connected group on the page is
 * tidied and kept apart, a lone shape stays where it is, and one undo puts the
 * page back.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import '../shapes/Rectangle';
import '../shapes/Connector';
import { useHistoryStore } from '../store/historyStore';
import { useDocumentStore } from '../store/documentStore';
import { useCollaborationStore } from '../collaboration/collaborationStore';
import { autoLayoutCanvas, canAutoLayoutCanvas } from './selectionLayout';
import { getAllCommands, isOnSurface } from './CommandRegistry';
import { DEFAULT_CONNECTOR, DEFAULT_RECTANGLE, type Shape } from '../shapes/Shape';

function node(id: string, x: number, y: number): Shape {
  return { ...DEFAULT_RECTANGLE, id, type: 'rectangle', x, y, width: 100, height: 60 } as Shape;
}

function conn(id: string, from: string, to: string): Shape {
  return {
    ...DEFAULT_CONNECTOR, id, type: 'connector', x: 0, y: 0, x2: 0, y2: 0, startShapeId: from, endShapeId: to,
  } as Shape;
}

/** Past the history store's push debounce, as a real command is. */
const later = () => new Promise((r) => setTimeout(r, 350));

/** Where every non-connector shape is. */
const positions = () =>
  JSON.stringify(
    Object.values(useDocumentStore.getState().shapes)
      .filter((s) => s.type !== 'connector')
      .map((s) => [s.id, Math.round(s.x), Math.round(s.y)])
      .sort(),
  );

beforeEach(() => {
  useHistoryStore.setState({ pageHistory: {}, activePageId: 'page-1', isTracking: true });
  useDocumentStore.setState({ shapes: {}, shapeOrder: [] });
  useCollaborationStore.setState({ isActive: false });
});

describe('auto-layout canvas', () => {
  it('tidies each connected group, leaves a lone shape, and undoes in one step', async () => {
    useDocumentStore.getState().addShapes([
      node('a1', 0, 0), node('a2', 300, 80), node('a3', -150, 40), conn('ac1', 'a1', 'a2'), conn('ac2', 'a2', 'a3'),
      node('b1', 60, 30), node('b2', 400, 0), conn('bc', 'b1', 'b2'),
      node('lone', 900, 900),
    ]);
    await later();
    const before = positions();
    expect(canAutoLayoutCanvas()).toBe(true);

    autoLayoutCanvas('TB');
    const s = useDocumentStore.getState().shapes;
    expect(s['a1']!.y).toBeLessThan(s['a2']!.y);
    expect(s['a2']!.y).toBeLessThan(s['a3']!.y);
    expect(s['b1']!.y).toBeLessThan(s['b2']!.y);
    expect([s['lone']!.x, s['lone']!.y]).toEqual([900, 900]);
    expect(positions()).not.toBe(before);

    useHistoryStore.getState().undo();
    expect(positions()).toBe(before);
  });

  it('is unavailable, and does nothing, with nothing connected', () => {
    useDocumentStore.getState().addShapes([node('x', 0, 0), node('y', 300, 0)]);
    const before = positions();
    expect(canAutoLayoutCanvas()).toBe(false);
    autoLayoutCanvas();
    expect(positions()).toBe(before);
  });

  it('is in the command palette and on the empty canvas menu, both ways round', () => {
    for (const id of ['arrange.autoLayoutCanvasTB', 'arrange.autoLayoutCanvasLR']) {
      const command = getAllCommands().find((c) => c.id === id);
      expect(command, id).toBeDefined();
      // Its own guard, behind the read-only gate: on an editable document
      // (none open here) it runs exactly when there is something to tidy.
      expect(command!.edits).toBe(true);
      expect(command!.canExecute!()).toBe(false);
      useDocumentStore.getState().addShapes([node('p', 0, 0), node('q', 300, 0), conn('pq', 'p', 'q')]);
      expect(canAutoLayoutCanvas()).toBe(true);
      expect(command!.canExecute!()).toBe(true);
      useDocumentStore.setState({ shapes: {}, shapeOrder: [] });
      expect(isOnSurface(command!, 'canvasMenu')).toBe(true);
      expect(isOnSurface(command!, 'palette')).toBe(true);
    }
  });
});
