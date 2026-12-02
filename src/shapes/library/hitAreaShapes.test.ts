/**
 * Glyphs and frames that draw themselves (Shape Library Quality Review, C and B).
 *
 * The sequence actor, destruction marker and coregion are glyphs, and the
 * fragment and the activity expansion and interruptible regions are frames:
 * their renderers draw the whole shape, and the definition's path is only the
 * hit area. The handler painted that path first, so a stick figure stood on a
 * filled box. A new frame starts with no fill, so it never hides what it holds.
 */
import { describe, expect, it } from 'vitest';
import { Vec2 } from '../../math/Vec2';
import { createShapeHandler } from './LibraryShapeHandler';
import { sequenceDiagramShapes } from './sequenceDiagramShapes';
import { activityDiagramShapes } from './activityDiagramShapes';
import { UML_BODY } from './umlLook';
import type { LibraryShape } from '../Shape';
import type { LibraryShapeDefinition } from './ShapeLibraryTypes';

const all = [...sequenceDiagramShapes, ...activityDiagramShapes];
const definition = (type: string): LibraryShapeDefinition => all.find((d) => d.type === type)!;

const GLYPHS = ['seq-actor', 'seq-destruction', 'seq-coregion'];
const FRAMES = ['seq-fragment', 'activity-expansion', 'activity-interruptible'];

/** A 2D context that records every call; enough for the shapes' renderers. */
function recordingContext() {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const state: Record<string, unknown> = {};
  const ctx = new Proxy(state, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (prop === 'measureText') return (text: string) => ({ width: text.length * 6, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2 });
      if (prop === 'getLineDash') return () => [];
      return (...args: unknown[]) => void calls.push({ name: prop, args });
    },
    set(target, prop: string, value) {
      target[prop] = value;
      return true;
    },
  });
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls };
}

/** Render a new shape of `type`, filled, and say whether the handler painted its path. */
function paintsItsPath(type: string): { filled: boolean; stroked: boolean; calls: Array<{ name: string; args: unknown[] }> } {
  const base = definition(type);
  let built: unknown;
  const handler = createShapeHandler({ ...base, pathBuilder: (w, h, s) => (built = base.pathBuilder(w, h, s)) });
  const shape = { ...handler.create(new Vec2(0, 0), 'x'), fill: '#4a90d9', stroke: '#2c5282', strokeWidth: 2 } as LibraryShape;
  const { ctx, calls } = recordingContext();
  handler.render(ctx, shape);
  return {
    filled: calls.some((c) => c.name === 'fill' && c.args[0] === built),
    stroked: calls.some((c) => c.name === 'stroke' && c.args[0] === built),
    calls,
  };
}

describe('glyphs and frames draw themselves: their hit area is never painted', () => {
  it.each([...GLYPHS, ...FRAMES])('%s', (type) => {
    const painted = paintsItsPath(type);
    expect(painted.filled).toBe(false);
    expect(painted.stroked).toBe(false);
    // The renderer still draws the shape.
    expect(painted.calls.some((c) => c.name === 'stroke' || c.name === 'strokeRect')).toBe(true);
  });

  it('a shape whose path is the picture still has it painted (the fork/join bar, an activation)', () => {
    for (const type of ['activity-fork-join', 'seq-activation']) {
      const painted = paintsItsPath(type);
      expect(painted.filled).toBe(true);
    }
  });
});

describe('a new frame starts open, and glyphs and frames with an Automatic outline', () => {
  it.each(FRAMES)('%s: no fill', (type) => {
    const shape = createShapeHandler(definition(type)).create(new Vec2(0, 0), 'x') as LibraryShape;
    expect(shape.fill).toBeNull();
  });

  it.each([...GLYPHS, ...FRAMES])('%s: an outline that contrasts with what is behind it, in either theme', (type) => {
    const shape = createShapeHandler(definition(type)).create(new Vec2(0, 0), 'x') as LibraryShape;
    expect(shape.stroke).toBe('auto');
  });

  it('glyph fills follow the UML look (umlLook.test.ts): the actor box is light, the others have none', () => {
    const create = (type: string) => createShapeHandler(definition(type)).create(new Vec2(0, 0), 'x') as LibraryShape;
    expect(create('seq-actor').fill).toBe(UML_BODY.defaultFill);
    for (const type of ['seq-destruction', 'seq-coregion', 'activity-fork-join']) expect(create(type).fill).toBeNull();
    // The fork/join bar is painted in its outline: Automatic, so it reads on either theme.
    expect(create('activity-fork-join').stroke).toBe('auto');
  });

  it("an unfilled fragment's operator text contrasts with its light tab, whatever the outline resolved to", () => {
    const handler = createShapeHandler(definition('seq-fragment'));
    const shape = { ...handler.create(new Vec2(0, 0), 'x'), stroke: '#ffffff' } as LibraryShape;
    const { ctx, calls } = recordingContext();
    const styles: unknown[] = [];
    const proxy = new Proxy(ctx as unknown as Record<string, unknown>, {
      get: (t, k: string) => (k === 'fillText' ? (...a: unknown[]) => { styles.push(t['fillStyle']); (t[k] as (...x: unknown[]) => void)(...a); } : t[k]),
      set: (t, k: string, v) => ((t[k] = v), true),
    });
    handler.render(proxy as unknown as CanvasRenderingContext2D, shape);
    expect(calls.some((c) => c.name === 'fillText' && c.args[0] === 'LOOP')).toBe(true);
    expect(styles[0]).toBe('#000000');
  });

  it('an unfilled fragment leaves its inside clear: only its label tab has a background', () => {
    const handler = createShapeHandler(definition('seq-fragment'));
    const shape = handler.create(new Vec2(0, 0), 'x') as LibraryShape;
    const { ctx, calls } = recordingContext();
    handler.render(ctx, shape);
    const { width, height } = shape as LibraryShape & { width: number; height: number };
    const frameFills = calls.filter((c) => c.name === 'fillRect' && c.args[2] === width && c.args[3] === height);
    expect(frameFills).toHaveLength(0);
    expect(calls.some((c) => c.name === 'strokeRect' && c.args[2] === width && c.args[3] === height)).toBe(true);
  });
});
