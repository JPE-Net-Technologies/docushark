/**
 * A read-only canvas (a viewer's document, or one moving to Trash) can't be
 * edited from the keyboard. Real engine, keys pressed on its canvas.
 *
 * - A tool key switched a read-only canvas off the Pan tool: the tool manager
 *   switches through the tool context, which skipped the engine's guard, so a
 *   viewer could draw, or select and drag.
 * - With everything selected (Select all), the arrow keys moved the shapes.
 *   They pan instead.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../shapes/registerBuiltInShapes';
import { Engine } from './Engine';
import { Renderer } from './Renderer';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import type { RectangleShape } from '../shapes/Shape';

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

const box = (id: string, x: number, y: number): RectangleShape => ({
  id, type: 'rectangle', x, y, width: 20, height: 20, rotation: 0, opacity: 1, locked: false, visible: true,
  fill: '#ffffff', stroke: '#000000', strokeWidth: 1, cornerRadius: 0,
});

let engine: Engine;
let canvas: HTMLCanvasElement;

const press = (key: string) => canvas.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
const where = (id: string) => {
  const s = useDocumentStore.getState().shapes[id]!;
  return [s.x, s.y];
};

/** Every drawing tool's key, and V for the Select tool. */
const TOOL_KEYS = ['v', 'r', 'o', 'l', 'p', 't', 'c'];

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  useSessionStore.getState().clearSelection();
  useDocumentStore.setState({ shapes: { a: box('a', 0, 0), b: box('b', 40, 0) }, shapeOrder: ['a', 'b'] });
  canvas = document.createElement('canvas');
  vi.spyOn(canvas, 'getContext').mockReturnValue(stubContext(canvas) as unknown as RenderingContext);
  engine = new Engine(canvas);
});

afterEach(() => {
  engine.destroy();
  useSessionStore.getState().clearSelection();
  useSessionStore.getState().setActiveTool('select');
  useDocumentStore.setState({ shapes: {}, shapeOrder: [] });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a read-only canvas and the keyboard', () => {
  beforeEach(() => engine.setReadOnly(true));

  it('a tool key leaves the Pan tool on', () => {
    for (const key of TOOL_KEYS) {
      press(key);
      expect(engine.getActiveTool(), key).toBe('pan');
      expect(useSessionStore.getState().activeTool, key).toBe('pan');
    }
  });

  it('with everything selected, the arrow keys move nothing', () => {
    useSessionStore.getState().select(['a', 'b']);
    press('ArrowRight');
    press('ArrowDown');
    expect(where('a')).toEqual([0, 0]);
    expect(where('b')).toEqual([40, 0]);
    // The selection stays: selecting is reading.
    expect(useSessionStore.getState().getSelectedIds()).toEqual(['a', 'b']);
  });
});

describe('an editable canvas and the keyboard (the same keys, for contrast)', () => {
  it('a tool key switches tools', () => {
    press('r');
    expect(engine.getActiveTool()).toBe('rectangle');
    press('v');
    expect(engine.getActiveTool()).toBe('select');
  });

  it('the arrow keys move the selected shapes', () => {
    useSessionStore.getState().select(['a', 'b']);
    press('ArrowRight');
    expect(where('a')).toEqual([10, 0]);
    expect(where('b')).toEqual([50, 0]);
  });

  it('leaving read-only gives the tool back', () => {
    press('r');
    engine.setReadOnly(true);
    expect(engine.getActiveTool()).toBe('pan');
    engine.setReadOnly(false);
    expect(engine.getActiveTool()).toBe('rectangle');
  });
});

// Select all still selects on a read-only canvas (to copy), but nothing there
// resizes or rotates: the renderer draws its selection without the handles.
describe('the selection of a read-only canvas', () => {
  it('is drawn without resize or rotation handles, and gets them back after', () => {
    const handles = vi.spyOn(Renderer.prototype, 'setHandlesVisible');
    engine.setReadOnly(true);
    expect(handles).toHaveBeenLastCalledWith(false);
    engine.setReadOnly(false);
    expect(handles).toHaveBeenLastCalledWith(true);
  });
});
