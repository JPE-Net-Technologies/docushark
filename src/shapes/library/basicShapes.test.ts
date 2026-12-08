/**
 * Basic shapes (DSK-237): a polygon, a trapezoid, a star, block arrows, a
 * callout, a cylinder, a queue, a cloud and a sticky note. Each fills its box, takes a label and
 * connectors, shows in the picker's Basic category, and draws its settings.
 */
import { describe, expect, it } from 'vitest';
import { Vec2 } from '../../math/Vec2';
import { createShapeHandler } from './LibraryShapeHandler';
import {
  basicShapes,
  blockArrowPoints,
  calloutPath,
  calloutTailAt,
  calloutTip,
  cloudCurves,
  cylinderCap,
  polygonPoints,
  starPoints,
  STICKY_NOTE_FILL,
  trapezoidInset,
  trapezoidPoints,
  type ArrowDirection,
  type Point,
} from './basicShapes';
import { withPathRecording, type PathCommand, type RecordedPath } from '../path/RecordedPath';
import { calculateOrthogonalPath } from '../../engine/OrthogonalRouter';
import { buildBuiltinEntries } from '../../ui/shapePicker/entries';
import { terminatorShape } from './flowchartShapes';
import { exportToSvg } from '../../utils/exportUtils';
import { shapeRegistry } from '../ShapeRegistry';
import { createLibraryShapeHandler } from './LibraryShapeHandler';
import type { LibraryShape } from '../Shape';

const definition = (type: string) => basicShapes.find((d) => d.type === type)!;
const handler = (type: string) => createShapeHandler(definition(type));
const make = (type: string, extra: Partial<LibraryShape> = {}) =>
  ({ ...handler(type).create(new Vec2(0, 0), 's'), ...extra }) as LibraryShape;

/** Every point a recorded path passes through (ends and control points). */
function pointsOf(build: () => RecordedPath): Point[] {
  const path = withPathRecording(build);
  const points: Point[] = [];
  for (const cmd of path.commands as PathCommand[]) {
    const nums = cmd.slice(1) as number[];
    if (cmd[0] === 'moveTo' || cmd[0] === 'lineTo') points.push({ x: nums[0]!, y: nums[1]! });
    if (cmd[0] === 'quadraticCurveTo') points.push({ x: nums[2]!, y: nums[3]! });
    if (cmd[0] === 'bezierCurveTo') points.push({ x: nums[4]!, y: nums[5]! });
    if (cmd[0] === 'arcTo') points.push({ x: nums[2]!, y: nums[3]! });
    if (cmd[0] === 'rect') points.push({ x: nums[0]!, y: nums[1]! }, { x: nums[0]! + nums[2]!, y: nums[1]! + nums[3]! });
  }
  return points;
}
const extent = (points: Point[]) => ({
  minX: Math.min(...points.map((p) => p.x)),
  maxX: Math.max(...points.map((p) => p.x)),
  minY: Math.min(...points.map((p) => p.y)),
  maxY: Math.max(...points.map((p) => p.y)),
});

describe('the basic shapes', () => {
  it('are nine, in the Basic category, each with a label, connection points and a default size', () => {
    expect(basicShapes.map((d) => d.type)).toEqual([
      'polygon', 'trapezoid', 'star', 'block-arrow', 'callout', 'cylinder', 'queue', 'cloud', 'sticky-note',
    ]);
    for (const d of basicShapes) {
      expect(d.metadata.category).toBe('basic');
      expect(d.metadata.supportsLabel).toBe(true);
      expect(d.anchors.map((a) => a.position)).toEqual(['center', 'top', 'right', 'bottom', 'left']);
      const shape = make(d.type);
      expect([shape.width, shape.height]).toEqual([d.metadata.defaultWidth, d.metadata.defaultHeight]);
    }
  });

  it('stay inside their box, the callout but for its tail', () => {
    for (const d of basicShapes.filter((d) => d.type !== 'callout')) {
      const box = extent(pointsOf(() => d.pathBuilder(200, 100, make(d.type))));
      expect(box.minX, d.type).toBeGreaterThanOrEqual(-100 - 1e-9);
      expect(box.maxX, d.type).toBeLessThanOrEqual(100 + 1e-9);
      expect(box.minY, d.type).toBeGreaterThanOrEqual(-50 - 1e-9);
      expect(box.maxY, d.type).toBeLessThanOrEqual(50 + 1e-9);
    }
  });

  it('are offered in the picker under Basic, and found by their everyday names', () => {
    const entries = buildBuiltinEntries(basicShapes.map((d) => d.metadata));
    expect(entries.map((e) => e.id)).toEqual(basicShapes.map((d) => d.type));
    expect(entries.every((e) => e.category === 'basic')).toBe(true);
    const find = (word: string) => entries.filter((e) => e.keywords.includes(word)).map((e) => e.id);
    // Their descriptions, and words people use that the shapes don't.
    expect(find('database')).toEqual(['cylinder']);
    expect(find('pentagon')).toEqual(['polygon']);
    expect(find('rating')).toEqual(['star']);
    expect(find('balloon')).toEqual(['callout']);
    expect(find('db')).toEqual(['cylinder']);
    expect(find('network')).toEqual(['cloud']);
    expect(find('postit')).toEqual(['sticky-note']);
    expect(find('topic')).toEqual(['queue']);
    expect(find('manual')).toEqual(['trapezoid']);
  });
});

describe('a polygon', () => {
  it('has as many corners as sides, filling its box', () => {
    for (const sides of [3, 5, 6, 8, 12]) {
      const points = polygonPoints(sides, 200, 100);
      expect(points).toHaveLength(sides);
      expect(extent(points)).toEqual({ minX: -100, maxX: 100, minY: -50, maxY: 50 });
    }
  });

  it('sits on a flat edge: a triangle points up, a hexagon has corners left and right', () => {
    const triangle = polygonPoints(3, 100, 100);
    expect(triangle[0]).toEqual({ x: 0, y: -50 });
    expect(triangle.filter((p) => Math.abs(p.y - 50) < 1e-9)).toHaveLength(2);
    const hexagon = polygonPoints(6, 120, 104);
    expect(hexagon.filter((p) => Math.abs(p.y - 52) < 1e-9)).toHaveLength(2);
    expect(hexagon.some((p) => Math.abs(p.x + 60) < 1e-9 && Math.abs(p.y) < 1e-9)).toBe(true);
  });

  it('keeps its sides between 3 and 12, and starts as a hexagon', () => {
    expect(polygonPoints(1, 100, 100)).toHaveLength(3);
    expect(polygonPoints(40, 100, 100)).toHaveLength(12);
    expect(polygonPoints(Number.NaN, 100, 100)).toHaveLength(6);
    expect(pointsOf(() => definition('polygon').pathBuilder(120, 104, make('polygon')))).toHaveLength(6);
    expect(pointsOf(() => definition('polygon').pathBuilder(120, 104, make('polygon', { customProperties: { sides: 4 } })))).toHaveLength(4);
  });
});

describe('a star', () => {
  it('alternates its tips with inner corners at the inner radius, filling its box', () => {
    const points = starPoints(5, 0.4, 120, 114);
    expect(points).toHaveLength(10);
    expect(extent(points).minX).toBeCloseTo(-60);
    expect(extent(points).maxY).toBeCloseTo(57);
    // The first tip at the top; an inner corner nearer the centre than the tips.
    expect(points[0]!.x).toBeCloseTo(0);
    expect(points[0]!.y).toBeCloseTo(-57);
    const distance = (p: Point) => Math.hypot(p.x / 60, p.y / 57);
    expect(distance(points[1]!)).toBeLessThan(distance(points[0]!) * 0.6);
  });

  it('takes its points and inner radius from its settings', () => {
    const shape = make('star', { customProperties: { points: 7, innerRadius: 0.7 } });
    expect(pointsOf(() => definition('star').pathBuilder(100, 100, shape))).toHaveLength(14);
    const fat = starPoints(5, 0.7, 100, 100);
    const thin = starPoints(5, 0.2, 100, 100);
    expect(Math.abs(fat[1]!.x)).toBeGreaterThan(Math.abs(thin[1]!.x));
  });
});

describe('a block arrow', () => {
  const tips: Array<[ArrowDirection, Point[]]> = [
    ['right', [{ x: 80, y: 0 }]],
    ['left', [{ x: -80, y: 0 }]],
    ['up', [{ x: 0, y: -40 }]],
    ['down', [{ x: 0, y: 40 }]],
    ['left-right', [{ x: -80, y: 0 }, { x: 80, y: 0 }]],
    ['up-down', [{ x: 0, y: -40 }, { x: 0, y: 40 }]],
  ];

  it.each(tips)('points %s', (direction, expected) => {
    const points = blockArrowPoints(direction, 160, 80);
    for (const tip of expected) {
      expect(points.some((p) => Math.abs(p.x - tip.x) < 1e-9 && Math.abs(p.y - tip.y) < 1e-9), JSON.stringify(tip)).toBe(true);
    }
  });

  it('has a shaft half as thick as the arrow, its label inside the shaft', () => {
    const points = blockArrowPoints('right', 160, 80);
    expect(points[0]).toEqual({ x: -80, y: -20 });
    const shape = make('block-arrow');
    const box = definition('block-arrow').labelBox!(160, 80, shape);
    expect(box).toEqual({ minX: -80, minY: -20, maxX: 80 - 64, maxY: 20 });
    const up = definition('block-arrow').labelBox!(80, 160, make('block-arrow', { customProperties: { direction: 'up' } }));
    expect(up.minX).toBe(-20);
    expect(up.maxX).toBe(20);
  });

  it('draws the direction set in Properties', () => {
    const shape = make('block-arrow', { customProperties: { direction: 'left' } });
    const points = pointsOf(() => definition('block-arrow').pathBuilder(160, 80, shape));
    expect(extent(points).minX).toBe(-80);
    expect(points.some((p) => p.x === -80 && p.y === 0)).toBe(true);
  });
});

describe('a callout', () => {
  it("points its tail below the box by default, and the tail moves with the box's size", () => {
    const shape = make('callout');
    expect(calloutTip(shape)).toEqual({ x: -40, y: 76.5 });
    expect(calloutTip({ ...shape, width: 320, height: 180 })).toEqual({ x: -80, y: 153 });
  });

  it('draws one outline from the box to the tip, leaving the edge nearest the tip', () => {
    const below = pointsOf(() => calloutPath(160, 90, { x: -40, y: 76.5 }));
    expect(below.some((p) => p.x === -40 && p.y === 76.5)).toBe(true);
    // The tail's base on the bottom edge, around the tip's x.
    expect(below.filter((p) => p.y === 45 && Math.abs(p.x + 40) <= 8)).toHaveLength(2);
    const right = pointsOf(() => calloutPath(160, 90, { x: 150, y: 0 }));
    expect(right.filter((p) => p.x === 80 && Math.abs(p.y) <= 8)).toHaveLength(2);
    // A tip inside the box: no tail.
    const inside = pointsOf(() => calloutPath(160, 90, { x: 10, y: 10 }));
    expect(inside.some((p) => p.x === 10 && p.y === 10)).toBe(false);
  });

  it("keeps the tail's base clear of the corners", () => {
    // Below the box and far to its left: the tail still leaves the bottom edge,
    // its base stopping short of the rounded corner (radius 10).
    const far = pointsOf(() => calloutPath(160, 90, { x: -150, y: 200 }));
    const base = new Set(far.filter((p) => p.y === 45 && p.x < -40).map((p) => p.x));
    expect([...base].sort((a, b) => a - b)).toEqual([-80 + 10, -80 + 10 + 16]);
  });

  it('takes in its tail in its bounds, however it is turned', () => {
    const shape = make('callout', { x: 500, y: 300 });
    const bounds = handler('callout').getBounds(shape);
    expect(bounds.maxY).toBeCloseTo(300 + 76.5 + shape.strokeWidth / 2);
    expect(bounds.minX).toBeCloseTo(500 - 80 - shape.strokeWidth / 2);
    const turned = handler('callout').getBounds({ ...shape, rotation: Math.PI });
    expect(turned.minY).toBeCloseTo(300 - 76.5 - shape.strokeWidth / 2);
  });

  it('has a handle at the tip of its tail, which maps a drag back to its stored place', () => {
    const shape = make('callout', { x: 500, y: 300, rotation: Math.PI / 2 });
    const handle = handler('callout').getHandles(shape).find((h) => h.type === 'callout-tail')!;
    // Turned a quarter: the tip below the box ends up to its left.
    expect(handle.x).toBeCloseTo(500 - 76.5);
    expect(handle.y).toBeCloseTo(300 - 40);
    expect(calloutTailAt(shape, new Vec2(handle.x, handle.y))).toEqual({ tailX: expect.closeTo(-0.25), tailY: expect.closeTo(0.85) });
  });
});

describe('a cylinder', () => {
  it("has ends a fraction of its height deep, and its label below the top's rim", () => {
    expect(cylinderCap(100, 120)).toBe(18);
    expect(cylinderCap(40, 400)).toBe(10);
    expect(definition('cylinder').labelBox!(100, 120, make('cylinder'))).toEqual({ minX: -50, minY: -60 + 36, maxX: 50, maxY: 60 - 18 });
  });

  it("strokes the top's near rim over the outline, and nothing without an outline", () => {
    const strokes: unknown[] = [];
    const ctx = { stroke: (p: unknown) => strokes.push(p), set strokeStyle(_v: string) {}, set lineWidth(_v: number) {} };
    const render = definition('cylinder').customRender!;
    withPathRecording(() => render(ctx as unknown as CanvasRenderingContext2D, make('cylinder'), null as unknown as Path2D));
    expect(strokes).toHaveLength(1);
    const rim = (strokes[0] as RecordedPath).commands!;
    expect(rim[0]).toEqual(['moveTo', -50, -42]);
    render(ctx as unknown as CanvasRenderingContext2D, make('cylinder', { stroke: null }), null as unknown as Path2D);
    expect(strokes).toHaveLength(1);
  });
});

describe('a queue', () => {
  const queue = definition('queue');

  it('is a cylinder on its side, its label left of the open end', () => {
    expect(cylinderCap(70, 150)).toBe(17.5);
    expect(queue.labelBox!(150, 70, make('queue'))).toEqual({ minX: -75 + 17.5, minY: -35, maxX: 75 - 35, maxY: 35 });
    const box = extent(pointsOf(() => queue.pathBuilder(150, 70, make('queue'))));
    expect(box).toEqual({ minX: -75, maxX: 75, minY: -35, maxY: 35 });
  });

  it("strokes the open end's near rim over the outline, and nothing without an outline", () => {
    const strokes: RecordedPath[] = [];
    const ctx = { stroke: (p: RecordedPath) => strokes.push(p), set strokeStyle(_v: string) {}, set lineWidth(_v: number) {} };
    const render = (extra: Partial<LibraryShape> = {}) =>
      withPathRecording(() => queue.customRender!(ctx as unknown as CanvasRenderingContext2D, make('queue', extra), null as unknown as Path2D));
    render();
    // From the top of the open end to its bottom, through the point furthest left.
    const ends = strokes[0]!.commands!.map((cmd) => (cmd.slice(1) as number[]).slice(-2));
    expect(ends).toEqual([[57.5, -35], [40, 0], [57.5, 35]]);
    render({ stroke: null });
    expect(strokes).toHaveLength(1);
  });
});

describe('a trapezoid', () => {
  it('fills its box, its long side at the bottom or, when set so, the top', () => {
    expect(trapezoidInset(100, 60)).toBe(20);
    expect(trapezoidPoints('bottom', 100, 60).map((p) => p.x)).toEqual([-30, 30, 50, -50]);
    expect(trapezoidPoints('top', 100, 60).map((p) => p.x)).toEqual([-50, 50, 30, -30]);
    const drawn = (wide?: string) =>
      pointsOf(() => definition('trapezoid').pathBuilder(100, 60, make('trapezoid', wide ? { customProperties: { wide } } : {}))).map((p) => p.x);
    expect(drawn()).toEqual([-30, 30, 50, -50]);
    expect(drawn('top')).toEqual([-50, 50, 30, -30]);
    expect(trapezoidInset(400, 40)).toBe(20); // a long flat one keeps its slant
  });

  it('joins connectors to the middle of its slanted sides', () => {
    const at = (position: string) => {
      const anchor = definition('trapezoid').anchors.find((a) => a.position === position)!;
      return [anchor.x(100, 60), anchor.y(100, 60)];
    };
    expect([at('left'), at('right'), at('top')]).toEqual([[-40, 0], [40, 0], [0, -30]]);
  });

  it.each([[140, 70], [200, 100], [600, 400]])('lets a connector out of its side and round it, at %i by %i', (width, height) => {
    const shapes = {
      from: make('trapezoid', { id: 'from', width, height }),
      to: make('trapezoid', { id: 'to', width: 100, height: 60, y: height / 2 + 150 }),
    };
    const start = new Vec2(-(width - trapezoidInset(width, height)) / 2, 0);
    const end = new Vec2(0, shapes.to.y - 30);
    const path = [start, ...calculateOrthogonalPath(start, end, 'left', 'top', shapes, new Set(['from', 'to']), 'from', 'to'), end];
    // Nowhere between the two short ends of the slants, inside the shape.
    const through = path.slice(1).some((to, i) => {
      const from = path[i]!;
      const within = (a: number, b: number, half: number) => Math.min(a, b) < half && Math.max(a, b) > -half;
      return within(from.x, to.x, width / 2 - trapezoidInset(width, height)) && within(from.y, to.y, height / 2);
    });
    expect(through).toBe(false);
  });
});

describe('a terminator', () => {
  it.each([[120, 50], [60, 200]])('stays inside its box, wide or tall: %i by %i', (width, height) => {
    const path = withPathRecording(() => terminatorShape.pathBuilder(width, height, make('trapezoid'))) as RecordedPath;
    const arcs = path.commands!.filter((command) => command[0] === 'arc');
    expect(arcs).toHaveLength(4);
    for (const [, x, y, radius] of arcs) {
      expect(radius).toBe(Math.min(width, height) / 2);
      expect(Math.abs(x) + radius).toBeLessThanOrEqual(width / 2);
      expect(Math.abs(y) + radius).toBeLessThanOrEqual(height / 2);
    }
  });
});

describe('a cloud', () => {
  it('fills its box with its bumps', () => {
    const samples: Point[] = [];
    for (const [a, c, b] of cloudCurves(160, 100)) {
      for (let t = 0; t <= 1; t += 0.01) {
        const s = 1 - t;
        samples.push({ x: s * s * a.x + 2 * s * t * c.x + t * t * b.x, y: s * s * a.y + 2 * s * t * c.y + t * t * b.y });
      }
    }
    const box = extent(samples);
    expect(box.minX).toBeCloseTo(-80, 0);
    expect(box.maxX).toBeCloseTo(80, 0);
    expect(box.minY).toBeCloseTo(-50, 0);
    expect(box.maxY).toBeCloseTo(50, 0);
  });
});

describe('a sticky note', () => {
  it('is yellow paper with no outline, its label Automatic and shrinking to fit', () => {
    const note = make('sticky-note');
    expect(note).toMatchObject({ fill: STICKY_NOTE_FILL, stroke: null, labelOverflow: 'squeeze-into', labelColor: 'auto' });
    expect([note.width, note.height]).toEqual([160, 160]);
  });

  it('draws its paper with a shadow under it, and the shadow gone before its text', () => {
    const calls: Array<{ op: string; blur: number }> = [];
    const state: Record<string, unknown> = { shadowBlur: 0 };
    const stack: Array<Record<string, unknown>> = [];
    const ctx = new Proxy(state, {
      get(target, prop: string) {
        if (prop === 'save') return () => stack.push({ ...target });
        if (prop === 'restore') return () => Object.assign(target, stack.pop());
        if (prop in target) return target[prop];
        if (prop === 'measureText') return (text: string) => ({ width: text.length * 7, actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 3 });
        return () => calls.push({ op: prop, blur: target['shadowBlur'] as number });
      },
      set(target, prop: string, value) {
        target[prop] = value;
        return true;
      },
    }) as unknown as CanvasRenderingContext2D;
    handler('sticky-note').render(ctx, { ...make('sticky-note'), label: 'Ship it' });
    const fill = calls.find((c) => c.op === 'fill')!;
    expect(fill.blur).toBeGreaterThan(0);
    const text = calls.find((c) => c.op === 'fillText')!;
    expect(text.blur).toBe(0);
    // The paper is filled once: the handler leaves its painting to the shape.
    expect(calls.filter((c) => c.op === 'fill')).toHaveLength(1);
  });
});

describe('exporting the basic shapes', () => {
  it('draws each as a vector outline in an SVG, its label as text', () => {
    for (const d of basicShapes) {
      if (!shapeRegistry.hasHandler(d.type)) shapeRegistry.register(d.type, createLibraryShapeHandler(d), d.metadata);
    }
    const shapes = basicShapes.map((d, i) => ({ ...make(d.type), id: `s${i}`, x: i * 220, label: `Label${i}` }));
    const svg = exportToSvg(
      { shapes: Object.fromEntries(shapes.map((s) => [s.id, s])), shapeOrder: shapes.map((s) => s.id), selectedIds: [] },
      { format: 'svg', scope: 'all', scale: 1, background: '#ffffff', padding: 0, filename: 'basic' },
    );
    expect(svg.match(/<path /g)!.length).toBeGreaterThanOrEqual(basicShapes.length);
    for (let i = 0; i < basicShapes.length; i++) expect(svg).toContain(`Label${i}`);
    expect(svg).not.toContain('<image');
  });
});
