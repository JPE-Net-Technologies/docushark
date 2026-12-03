/**
 * The arrow keys move what a drag moves: a selected group moves as its
 * shapes (nested groups too), and locked or position-locked shapes stay put.
 * Before, a nudged group's record moved and its shapes didn't, so nothing
 * on screen did. Real engine, keys pressed on its canvas.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../shapes/registerBuiltInShapes';
import { Engine } from './Engine';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import type { GroupShape, RectangleShape, Shape } from '../shapes/Shape';

/** A 2D context that takes any call and draws nothing: jsdom has none. */
function stubContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const target = () => undefined;
  const stub: unknown = new Proxy(target, {
    get: (_target, prop) => {
      if (prop === 'canvas') return canvas;
      if (prop === 'measureText') return () => ({ width: 0, actualBoundingBoxAscent: 0, actualBoundingBoxDescent: 0 });
      if (prop === 'valueOf') return () => 0;
      if (prop === 'toString') return () => '';
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      return stub;
    },
    set: () => true,
    apply: () => stub,
  });
  return stub as CanvasRenderingContext2D;
}

const box = (id: string, x: number, y: number, extra: Partial<RectangleShape> = {}): RectangleShape => ({
  id, type: 'rectangle', x, y, width: 20, height: 20, rotation: 0, opacity: 1, locked: false, visible: true,
  fill: '#ffffff', stroke: '#000000', strokeWidth: 1, cornerRadius: 0, ...extra,
});

const group = (id: string, childIds: string[]): GroupShape =>
  ({ id, type: 'group', x: 0, y: 0, width: 0, height: 0, rotation: 0, opacity: 1, locked: false, visible: true, childIds }) as unknown as GroupShape;

let engine: Engine;
let canvas: HTMLCanvasElement;

/** A page of `stacked` shapes, with `nested` (groups' children) off the stack. */
function page(stacked: Shape[], nested: Shape[] = []) {
  useDocumentStore.setState({
    shapes: Object.fromEntries([...stacked, ...nested].map((s) => [s.id, s])),
    shapeOrder: stacked.map((s) => s.id),
  });
}

const press = (key: string) => canvas.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
const where = (id: string) => {
  const s = useDocumentStore.getState().shapes[id]!;
  return [s.x, s.y];
};

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  useSessionStore.getState().clearSelection();
  canvas = document.createElement('canvas');
  vi.spyOn(canvas, 'getContext').mockReturnValue(stubContext(canvas) as unknown as RenderingContext);
  engine = new Engine(canvas);
});

afterEach(() => {
  engine.destroy();
  useSessionStore.getState().clearSelection();
  useDocumentStore.setState({ shapes: {}, shapeOrder: [] });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the arrow keys on a selected group', () => {
  it('move its shapes, and leave the group record where it was', () => {
    page([group('g', ['a', 'b'])], [box('a', 0, 0), box('b', 40, 0)]);
    useSessionStore.getState().select(['g']);
    press('ArrowRight');
    expect(where('a')).toEqual([10, 0]);
    expect(where('b')).toEqual([50, 0]);
    expect(where('g')).toEqual([0, 0]);
  });

  it('move the shapes of a group inside it', () => {
    page([group('outer', ['a', 'inner'])], [box('a', 0, 0), group('inner', ['b']), box('b', 40, 0)]);
    useSessionStore.getState().select(['outer']);
    press('ArrowDown');
    expect(where('a')).toEqual([0, 10]);
    expect(where('b')).toEqual([40, 10]);
  });

  it('leave a locked or position-locked shape in it where it is', () => {
    page([group('g', ['a', 'locked', 'pinned'])], [box('a', 0, 0), box('locked', 40, 0, { locked: true }), box('pinned', 80, 0, { lockedPosition: true })]);
    useSessionStore.getState().select(['g']);
    press('ArrowLeft');
    expect(where('a')).toEqual([-10, 0]);
    expect(where('locked')).toEqual([40, 0]);
    expect(where('pinned')).toEqual([80, 0]);
  });
});

describe('the arrow keys on selected shapes', () => {
  it('leave a position-locked one where it is', () => {
    page([box('a', 0, 0), box('pinned', 80, 0, { lockedPosition: true })]);
    useSessionStore.getState().select(['a', 'pinned']);
    press('ArrowUp');
    expect(where('a')).toEqual([0, -10]);
    expect(where('pinned')).toEqual([80, 0]);
  });

  it('move a shape selected with its group once', () => {
    page([group('g', ['a'])], [box('a', 0, 0)]);
    useSessionStore.getState().select(['g', 'a']);
    press('ArrowRight');
    expect(where('a')).toEqual([10, 0]);
  });
});
