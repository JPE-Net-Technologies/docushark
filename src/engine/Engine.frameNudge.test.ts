/**
 * The arrow keys move a frame with what lies inside it (DSK-238), as a drag
 * does: position-locked and locked shapes stay put, a group moves as its
 * shapes, and a shape selected with its frame moves once. Real engine, keys
 * pressed on its canvas.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../shapes/registerBuiltInShapes';
import { Engine } from './Engine';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { FRAME_TYPE } from '../shapes/library/frameShape';
import { Vec2 } from '../math/Vec2';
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

// A 200 × 100 frame at the origin, its border at x = ±100 and y = ±50.
const frame = (): Shape =>
  ({ ...shapeRegistry.getHandler(FRAME_TYPE).create(new Vec2(0, 0), 'f'), width: 200, height: 100, label: 'Frame 1' }) as Shape;

let engine: Engine;
let canvas: HTMLCanvasElement;

/** A page of `shapes`, stacked in that order, with `nested` (a group's children) off the stack. */
function page(shapes: Shape[], nested: Shape[] = []) {
  useDocumentStore.setState({
    shapes: Object.fromEntries([...shapes, ...nested].map((s) => [s.id, s])),
    shapeOrder: shapes.map((s) => s.id),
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

describe('the arrow keys on a frame', () => {
  it('move what lies inside it, and nothing else', () => {
    page([frame(), box('in', 40, 0), box('edge', 95, 0), box('out', 300, 0)]);
    useSessionStore.getState().select(['f']);
    press('ArrowRight');
    expect(where('f')).toEqual([10, 0]);
    expect(where('in')).toEqual([50, 0]);
    expect(where('edge')).toEqual([95, 0]);
    expect(where('out')).toEqual([300, 0]);
  });

  it('leave locked and position-locked shapes inside where they are', () => {
    page([frame(), box('locked', -40, 0, { locked: true }), box('pinned', 40, 0, { lockedPosition: true })]);
    useSessionStore.getState().select(['f']);
    press('ArrowDown');
    expect(where('f')).toEqual([0, 10]);
    expect(where('locked')).toEqual([-40, 0]);
    expect(where('pinned')).toEqual([40, 0]);
  });

  it('move a group inside it as its shapes', () => {
    const a = box('a', -40, 0);
    const b = box('b', -10, 0);
    const group = {
      id: 'g', type: 'group', x: -25, y: 0, width: 50, height: 20, rotation: 0, opacity: 1, locked: false,
      visible: true, childIds: ['a', 'b'],
    } as unknown as GroupShape;
    page([frame(), group], [a, b]);
    useSessionStore.getState().select(['f']);
    press('ArrowLeft');
    expect(where('a')).toEqual([-50, 0]);
    expect(where('b')).toEqual([-20, 0]);
  });

  it('move a shape selected with its frame once', () => {
    page([frame(), box('in', 40, 0)]);
    useSessionStore.getState().select(['f', 'in']);
    press('ArrowUp');
    expect(where('f')).toEqual([0, -10]);
    expect(where('in')).toEqual([40, -10]);
  });
});
