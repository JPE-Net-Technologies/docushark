/**
 * An activity shape's name wraps instead of being squeezed (Shape Library
 * Quality Review, resizing and content). The action, the signals, the object,
 * the data store, the buffer and the parameter drew their name with one
 * `fillText` and a maximum width, which the canvas meets by squeezing the
 * glyphs sideways: "Validate the customer order" came out condensed on one
 * line in a default action with room for two. The name now goes through the
 * label engine, which wraps it onto lines (and shrinks it only if it still
 * doesn't fit).
 */
import { describe, expect, it } from 'vitest';
import { Vec2 } from '../../math/Vec2';
import { createLibraryShapeHandler } from './LibraryShapeHandler';
import { activityDiagramShapes } from './activityDiagramShapes';
import type { LibraryShape } from '../Shape';

interface Drawn {
  text: string;
  x: number;
  y: number;
  /** Whether fillText was given a maximum width (which squeezes the glyphs). */
  squeezable: boolean;
}

/**
 * Draw a shape of `type` at the origin with `name` on a stand-in canvas that
 * follows translations; text measures 6px a character.
 */
function draw(type: string, name: string, props: Record<string, unknown> = {}): { shape: LibraryShape; drawn: Drawn[] } {
  const definition = activityDiagramShapes.find((d) => d.type === type)!;
  const handler = createLibraryShapeHandler(definition);
  const shape = { ...handler.create(new Vec2(0, 0), 'x'), x: 0, y: 0, label: name, customProperties: props } as LibraryShape;
  const drawn: Drawn[] = [];
  let tx = 0;
  let ty = 0;
  const stack: Array<[number, number]> = [];
  const state: Record<string, unknown> = {};
  const ctx = new Proxy(state, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (prop === 'measureText') return (text: string) => ({ width: text.length * 6 });
      if (prop === 'getLineDash') return () => [];
      if (prop === 'save') return () => void stack.push([tx, ty]);
      if (prop === 'restore') return () => void ([tx, ty] = stack.pop() ?? [0, 0]);
      if (prop === 'translate') {
        return (dx: number, dy: number) => {
          tx += dx;
          ty += dy;
        };
      }
      if (prop === 'fillText') {
        return (...args: [string, number, number, number?]) =>
          void drawn.push({ text: args[0], x: args[1] + tx, y: args[2] + ty, squeezable: args.length > 3 && args[3] !== undefined });
      }
      return () => {};
    },
    set(target, prop: string, value) {
      target[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  handler.render(ctx, shape);
  return { shape, drawn };
}

/** The drawn lines that make up `name`, in order. */
const linesOf = (drawn: Drawn[], name: string) => drawn.filter((d) => d.text.trim() && name.includes(d.text.replace(/^[▶◀ ]+/, '').trim()));

const SHAPES: Array<[type: string, props?: Record<string, unknown>]> = [
  ['activity-action'],
  ['activity-send-signal'],
  ['activity-receive-signal'],
  ['activity-object'],
  ['activity-datastore'],
  ['activity-buffer'],
  ['activity-parameter', { paramName: 'Validate the customer order' }],
];

describe.each(SHAPES)("%s: the name wraps rather than being squeezed", (type, props) => {
  const name = 'Validate the customer order';

  it('a long name goes onto lines, none of them squeezed', () => {
    const { drawn } = draw(type, name, props);
    const lines = linesOf(drawn, name);
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines.map((l) => l.text.replace(/^[▶◀ ]+/, '')).join(' ')).toBe(name);
    for (const line of lines) expect(line.squeezable).toBe(false);
  });

  it('every line sits inside the shape', () => {
    const { shape, drawn } = draw(type, name, props);
    for (const line of linesOf(drawn, name)) {
      expect(Math.abs(line.y)).toBeLessThan(shape.height / 2);
      expect(Math.abs(line.x)).toBeLessThan(shape.width / 2);
    }
  });
});

describe('a short name keeps its place', () => {
  it.each([
    ['activity-action', 0],
    ['activity-object', 0],
    ['activity-parameter', 0],
  ])('%s: one line in the middle', (type, y) => {
    const props = type === 'activity-parameter' ? { paramName: 'Pay' } : {};
    const lines = linesOf(draw(type, 'Pay', props).drawn, 'Pay');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ x: 0, y });
  });

  it('the send signal: in the middle of its body, left of the point', () => {
    const { shape, drawn } = draw('activity-send-signal', 'Pay');
    const [line] = linesOf(drawn, 'Pay');
    expect(line).toMatchObject({ x: -(shape.width * 0.2) / 2, y: 0 });
  });

  it('the receive signal: in the middle of its body, right of the notch', () => {
    const { shape, drawn } = draw('activity-receive-signal', 'Pay');
    const [line] = linesOf(drawn, 'Pay');
    expect(line).toMatchObject({ x: (shape.width * 0.15) / 2, y: 0 });
  });
});
