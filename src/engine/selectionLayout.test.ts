import { describe, it, expect, beforeEach } from 'vitest';
import '../shapes/Rectangle'; // registers the handler computeAutoLayout reads for sizing
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import {
  selectConnectedChain,
  autoLayoutSelection,
  canSelectConnectedChain,
  canAutoLayoutSelection,
  radialLayoutSelection,
  canRadialLayoutSelection,
} from './selectionLayout';
import { DEFAULT_RECTANGLE, DEFAULT_CONNECTOR, type ConnectorShape, type Shape } from '../shapes/Shape';

function node(id: string, x: number, y: number): Shape {
  return { ...DEFAULT_RECTANGLE, id, type: 'rectangle', x, y, width: 100, height: 60 } as Shape;
}

function conn(id: string, from: string, to: string): Shape {
  return {
    ...DEFAULT_CONNECTOR,
    id,
    type: 'connector',
    x: 0,
    y: 0,
    x2: 0,
    y2: 0,
    startShapeId: from,
    endShapeId: to,
  } as Shape;
}

describe('selectionLayout actions (JP-305 Slice D)', () => {
  beforeEach(() => {
    useDocumentStore.getState().clear();
    useSessionStore.getState().clearSelection();
  });

  it('selectConnectedChain expands the selection to the whole chain', () => {
    useDocumentStore.getState().addShapes([
      node('a', 0, 0), node('b', 0, 200), node('c', 0, 400),
      conn('c1', 'a', 'b'), conn('c2', 'b', 'c'),
    ]);
    useSessionStore.getState().select(['a']);
    selectConnectedChain();
    expect(useSessionStore.getState().getSelectedIds().sort()).toEqual(['a', 'b', 'c', 'c1', 'c2']);
  });

  it('selectConnectedChain is a no-op with nothing selected', () => {
    selectConnectedChain();
    expect(useSessionStore.getState().getSelectedIds()).toEqual([]);
  });

  it('autoLayoutSelection ranks a connected selection top-to-bottom', () => {
    useDocumentStore.getState().addShapes([node('a', 500, 0), node('b', 0, 300), conn('c1', 'a', 'b')]);
    useSessionStore.getState().select(['a', 'b']);
    autoLayoutSelection('TB');
    const s = useDocumentStore.getState().shapes;
    expect(s['a']!.y).toBeLessThan(s['b']!.y);
  });

  it('autoLayoutSelection LR flows along x on a shared row', () => {
    useDocumentStore.getState().addShapes([node('a', 0, 0), node('b', 0, 500), conn('c1', 'a', 'b')]);
    useSessionStore.getState().select(['a', 'b']);
    autoLayoutSelection('LR');
    const s = useDocumentStore.getState().shapes;
    expect(s['a']!.x).toBeLessThan(s['b']!.x);
    expect(Math.abs(s['a']!.y - s['b']!.y)).toBeLessThan(1);
  });

  it('guards reflect the selection size', () => {
    expect(canSelectConnectedChain()).toBe(false);
    expect(canAutoLayoutSelection()).toBe(false);

    useDocumentStore.getState().addShapes([node('a', 0, 0), node('b', 0, 0)]);
    useSessionStore.getState().select(['a']);
    expect(canSelectConnectedChain()).toBe(true);
    expect(canAutoLayoutSelection()).toBe(false);

    useSessionStore.getState().select(['a', 'b']);
    expect(canAutoLayoutSelection()).toBe(true);
  });
});

describe('radial layout (DSK-298)', () => {
  beforeEach(() => {
    useDocumentStore.getState().clear();
    useSessionStore.getState().clearSelection();
  });

  /** A hub with three spokes, scattered; one connector points into the hub. */
  function hub(): void {
    useDocumentStore.getState().addShapes([
      node('a', 0, 0), node('b', 900, 50), node('h', 300, 300), node('c', 400, 800),
      conn('c1', 'h', 'a'), conn('c2', 'h', 'b'), conn('c3', 'c', 'h'),
    ]);
  }
  const at = (id: string) => useDocumentStore.getState().shapes[id]!;
  const gap = (p: string, q: string) => Math.hypot(at(p).x - at(q).x, at(p).y - at(q).y);

  it('puts one selected shape in the middle of its connected group, where it already was', () => {
    hub();
    useSessionStore.getState().select(['h']);
    expect(canRadialLayoutSelection()).toBe(true);
    expect(canAutoLayoutSelection()).toBe(false);
    radialLayoutSelection();
    expect([at('h').x, at('h').y]).toEqual([300, 300]);
    const ring = gap('h', 'a');
    expect(ring).toBeGreaterThan(0);
    expect(gap('h', 'b')).toBeCloseTo(ring);
    expect(gap('h', 'c')).toBeCloseTo(ring);
  });

  it('makes a selected spoke the root: the hub goes on its first ring, the other spokes on the second', () => {
    hub();
    useSessionStore.getState().select(['a']);
    radialLayoutSelection();
    expect([at('a').x, at('a').y]).toEqual([0, 0]);
    expect(gap('a', 'b')).toBeGreaterThan(gap('a', 'h'));
    expect(gap('a', 'c')).toBeCloseTo(gap('a', 'b'));
  });

  it('with several selected, puts the most-connected in the middle', () => {
    hub();
    useSessionStore.getState().select(['a', 'b', 'c', 'h']);
    radialLayoutSelection();
    expect([at('h').x, at('h').y]).toEqual([300, 300]);
    expect(gap('h', 'a')).toBeCloseTo(gap('h', 'c'));
  });

  it('has nothing to arrange for a shape with nothing connected', () => {
    useDocumentStore.getState().addShapes([node('x', 10, 20)]);
    useSessionStore.getState().select(['x']);
    expect(canRadialLayoutSelection()).toBe(false);
    radialLayoutSelection();
    expect([at('x').x, at('x').y]).toEqual([10, 20]);
  });

  it('re-routes the connectors to the new positions', () => {
    hub();
    useSessionStore.getState().select(['h']);
    radialLayoutSelection();
    // c1 runs from h to a: each end sits on its shape (100 x 60) at the new positions.
    const c1 = at('c1') as ConnectorShape;
    expect(Math.abs(c1.x - at('h').x)).toBeLessThanOrEqual(50.5);
    expect(Math.abs(c1.y - at('h').y)).toBeLessThanOrEqual(30.5);
    expect(Math.abs(c1.x2 - at('a').x)).toBeLessThanOrEqual(50.5);
    expect(Math.abs(c1.y2 - at('a').y)).toBeLessThanOrEqual(30.5);
  });
});
