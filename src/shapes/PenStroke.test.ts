/**
 * Pen strokes (DSK-236): what a stroke keeps (its points as fractions of its
 * box, and the pen's size), its outline worked out from them and never stored,
 * hitting it by distance to the line, and staying out of the shape picker.
 */
import { describe, expect, it } from 'vitest';
import { Vec2 } from '../math/Vec2';
import { shapeRegistry } from './ShapeRegistry';
import { withPathRecording, type RecordedPath } from './path/RecordedPath';
import {
  DEFAULT_PEN_SIZE,
  PEN_STROKE_TYPE,
  hitsStroke,
  inkOf,
  penStrokeDefinition,
  penStrokeMetadata,
  simplifyInk,
  strokeFromInk,
  type InkPoint,
  type PenStrokeShape,
} from './PenStroke';
import { buildBuiltinEntries } from '../ui/shapePicker/entries';

/** The path the stroke's definition builds, as the screen and the exports draw it. */
const pathOf = (s: PenStrokeShape): RecordedPath => penStrokeDefinition.pathBuilder(s.width, s.height, s);

const ink = (...xy: Array<[number, number, number?]>): InkPoint[] =>
  xy.map(([x, y, pressure = 0.5]) => ({ x, y, pressure }));

/** A horizontal stroke from (0, 0) to (100, 0), pen 4 wide. */
const line = (): PenStrokeShape => strokeFromInk(ink([0, 0], [50, 0], [100, 0]), { id: 's', size: 4, pressure: false });

describe('simplifying a stroke as the pen lifts', () => {
  it('drops points on the line between their neighbours and keeps the ends', () => {
    expect(simplifyInk(ink([0, 0], [10, 0.1], [20, 0], [30, 0.05], [40, 0]))).toEqual(ink([0, 0], [40, 0]));
  });

  it('keeps a corner, with its pressure', () => {
    expect(simplifyInk(ink([0, 0], [5, 0], [10, 0, 0.9], [10, 5], [10, 10]))).toEqual(ink([0, 0], [10, 0, 0.9], [10, 10]));
  });

  it('keeps a stroke of one or two points as it is', () => {
    expect(simplifyInk(ink([3, 4]))).toEqual(ink([3, 4]));
    expect(simplifyInk(ink([0, 0], [0.1, 0]))).toEqual(ink([0, 0], [0.1, 0]));
  });
});

describe('a new stroke', () => {
  it("fits its box around the ink, the pen's radius out on every side", () => {
    const s = strokeFromInk(ink([10, 20], [110, 70]), { id: 's', size: 6, pressure: false });
    expect([s.x, s.y, s.width, s.height]).toEqual([60, 45, 106, 56]);
    expect(s.type).toBe(PEN_STROKE_TYPE);
  });

  it('keeps its points as fractions of the box, and pressure', () => {
    const s = strokeFromInk(ink([10, 20, 0.2], [110, 70, 1.4]), { id: 's', size: 6, pressure: true });
    expect(s.customProperties.points).toEqual([0.0283, 0.0536, 0.2, 0.9717, 0.9464, 1]);
    expect(s.customProperties.pressure).toBe(true);
    expect(s.customProperties.size).toBe(6);
  });

  it('inks in Automatic, with no outline of its own', () => {
    const s = line();
    expect([s.fill, s.stroke, s.strokeWidth]).toEqual(['auto', null, 0]);
  });

  it('gives back its points about the centre, scaled with the box', () => {
    const s = line();
    const back = inkOf(s).map(([x, y]) => [Math.round(x * 100) / 100, Math.round(y * 100) / 100]);
    expect(back).toEqual([[-50, 0], [0, 0], [50, 0]]);
    const wider = inkOf({ ...s, width: s.width * 2 }).map(([x]) => Math.round(x));
    expect(wider).toEqual([-100, 0, 100]);
  });
});

describe('drawing a stroke', () => {
  const handler = () => shapeRegistry.getHandler(PEN_STROKE_TYPE);

  it('is registered with the shape types', () => {
    expect(shapeRegistry.hasHandler(PEN_STROKE_TYPE)).toBe(true);
  });

  it('outlines the ink as a closed path, a lone point as a dot', () => {
    withPathRecording(() => {
      const path = pathOf(line());
      expect(path.commands!.length).toBeGreaterThan(4);
      expect(path.commands![0]![0]).toBe('moveTo');
      expect(path.commands![path.commands!.length - 1]).toEqual(['closePath']);
      const dot = pathOf(strokeFromInk(ink([5, 5]), { id: 'd', size: 4, pressure: false }));
      expect(dot.commands!.length).toBeGreaterThan(2);
    });
  });

  it('builds the outline once for a stroke drawn again, and again for a new size or box', () => {
    const s = line();
    expect(pathOf(s)).toBe(pathOf(s));
    expect(pathOf({ ...s, customProperties: { ...s.customProperties, size: 10 } })).not.toBe(pathOf(s));
    expect(pathOf({ ...s, width: s.width + 1 })).not.toBe(pathOf(s));
  });

  it('gives an export a path it can replay, after the screen drew the stroke', () => {
    const s = line();
    expect(pathOf(s).commands).toBeNull();
    const exported = withPathRecording(() => pathOf(s));
    expect(exported.commands!.length).toBeGreaterThan(4);
  });

  it('is hit by a click within the pen and a little more of its line, and not beyond', () => {
    const s = line();
    expect(hitsStroke(s, new Vec2(30, 0))).toBe(true);
    expect(hitsStroke(s, new Vec2(30, 5.9))).toBe(true); // 2 (pen) + 4 (slop)
    expect(hitsStroke(s, new Vec2(30, 6.5))).toBe(false);
    expect(hitsStroke(s, new Vec2(120, 0))).toBe(false);
    // The handler hits the same way.
    expect(handler().hitTest(s, new Vec2(30, 1))).toBe(true);
    expect(handler().hitTest(s, new Vec2(30, 20))).toBe(false);
  });

  it("is hit by its line, not anywhere in its box", () => {
    // A V: its box spans 0–100 across and 0–50 down; its middle top is empty.
    const v = strokeFromInk(ink([0, 0], [50, 50], [100, 0]), { id: 'v', size: 4, pressure: false });
    expect(handler().hitTest(v, new Vec2(50, 5))).toBe(false);
    expect(handler().hitTest(v, new Vec2(25, 25))).toBe(true);
  });

  it('is hit along its line when rotated', () => {
    const s = { ...line(), rotation: Math.PI / 2 };
    expect(hitsStroke(s, new Vec2(50, 30))).toBe(true);
    expect(hitsStroke(s, new Vec2(80, 0))).toBe(false);
  });

  it('is hit around a dot', () => {
    const dot = strokeFromInk(ink([5, 5]), { id: 'd', size: DEFAULT_PEN_SIZE, pressure: false });
    expect(hitsStroke(dot, new Vec2(7, 5))).toBe(true);
    expect(hitsStroke(dot, new Vec2(20, 5))).toBe(false);
  });

  it("isn't offered in the shape picker", () => {
    expect(buildBuiltinEntries([penStrokeMetadata])).toEqual([]);
  });
});
