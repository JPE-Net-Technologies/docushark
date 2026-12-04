/**
 * Auto-layout canvas (DSK-298, slice 1): each connected group is tidied and
 * placed clear of the others and of everything that stays put.
 */
import { describe, expect, it } from 'vitest';
import './Rectangle';
import './Group';
import { computeCanvasLayout } from './canvasLayout';
import { shapeRegistry } from './ShapeRegistry';
import { createLibraryShapeHandler } from './library/LibraryShapeHandler';
import { activityDiagramShapes } from './library/activityDiagramShapes';
import { Vec2 } from '../math/Vec2';
import { DEFAULT_CONNECTOR, DEFAULT_GROUP, DEFAULT_RECTANGLE, type Shape } from './Shape';

function node(id: string, x: number, y: number, extra: Record<string, unknown> = {}): Shape {
  return { ...DEFAULT_RECTANGLE, id, type: 'rectangle', x, y, width: 100, height: 60, ...extra } as Shape;
}

function conn(id: string, from: string, to: string): Shape {
  return {
    ...DEFAULT_CONNECTOR, id, type: 'connector', x: 0, y: 0, x2: 0, y2: 0, startShapeId: from, endShapeId: to,
  } as Shape;
}

const page = (...shapes: Shape[]) => Object.fromEntries(shapes.map((s) => [s.id, s]));

/** A chain of three boxes, scattered around (x, y). */
function chain(prefix: string, x: number, y: number): Shape[] {
  return [
    node(`${prefix}1`, x, y),
    node(`${prefix}2`, x + 260, y + 90),
    node(`${prefix}3`, x - 140, y + 40),
    conn(`${prefix}c1`, `${prefix}1`, `${prefix}2`),
    conn(`${prefix}c2`, `${prefix}2`, `${prefix}3`),
  ];
}

/** The box a shape takes at the laid-out position, or where it is. */
function placed(shapes: Record<string, Shape>, at: Map<string, { x: number; y: number }>, id: string) {
  const s = shapes[id]!;
  const p = at.get(id) ?? { x: s.x, y: s.y };
  const b = shapeRegistry.getHandler(s.type).getBounds({ ...s, x: p.x, y: p.y } as Shape);
  return { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY };
}

const groupBox = (shapes: Record<string, Shape>, at: Map<string, { x: number; y: number }>, ids: string[]) => {
  const boxes = ids.map((id) => placed(shapes, at, id));
  return {
    minX: Math.min(...boxes.map((b) => b.minX)),
    minY: Math.min(...boxes.map((b) => b.minY)),
    maxX: Math.max(...boxes.map((b) => b.maxX)),
    maxY: Math.max(...boxes.map((b) => b.maxY)),
  };
};

const overlap = (a: ReturnType<typeof groupBox>, b: ReturnType<typeof groupBox>) =>
  a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY;

describe('auto-layout canvas', () => {
  it('tidies three flowcharts, keeps them apart and leaves two lone notes where they are', () => {
    const shapes = page(
      ...chain('a', 0, 0),
      ...chain('b', 120, 60), // tangled with the first
      ...chain('c', 900, 0),
      node('n1', 300, 40, { label: 'note' }),
      node('n2', 1000, 700, { label: 'note' }),
    );
    const at = computeCanvasLayout(shapes, { direction: 'TB' });

    for (const p of ['a', 'b', 'c']) {
      // Each chain flows top to bottom.
      expect(at.get(`${p}1`)!.y).toBeLessThan(at.get(`${p}2`)!.y);
      expect(at.get(`${p}2`)!.y).toBeLessThan(at.get(`${p}3`)!.y);
    }
    expect(at.has('n1')).toBe(false);
    expect(at.has('n2')).toBe(false);

    const boxes = ['a', 'b', 'c'].map((p) => groupBox(shapes, at, [`${p}1`, `${p}2`, `${p}3`]));
    const notes = ['n1', 'n2'].map((id) => placed(shapes, at, id));
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) expect(overlap(boxes[i]!, boxes[j]!), `${i} and ${j}`).toBe(false);
      for (const n of notes) expect(overlap(boxes[i]!, n)).toBe(false);
    }
  });

  it('moves a group only as far as it must from a shape in its way', () => {
    // Laid out where it is, the chain would cover the lone box at its centre.
    const shapes = page(...chain('a', 0, 0), node('lone', 40, 120));
    const at = computeCanvasLayout(shapes, { gap: 48 });
    const box = groupBox(shapes, at, ['a1', 'a2', 'a3']);
    const lone = placed(shapes, at, 'lone');
    expect(overlap(box, lone)).toBe(false);
    // The nearest free spot: within a few rings of where it was laid out.
    const inPlace = computeCanvasLayout(page(...chain('a', 0, 0)), { gap: 48 });
    const moved = Math.hypot(at.get('a1')!.x - inPlace.get('a1')!.x, at.get('a1')!.y - inPlace.get('a1')!.y);
    expect(moved).toBeGreaterThan(0);
    expect(moved).toBeLessThan(600);
  });

  it('leaves locked, hidden and grouped shapes where they are, and works around them', () => {
    const group: Shape = { ...DEFAULT_GROUP, id: 'g', type: 'group', x: 0, y: 0, childIds: ['g1', 'g2'] } as Shape;
    const shapes = page(
      ...chain('a', 0, 0),
      node('locked1', 200, 0, { locked: true }),
      node('locked2', 400, 0, { locked: true }),
      conn('lc', 'locked1', 'locked2'),
      node('g1', 600, 300),
      node('g2', 800, 300),
      conn('gc', 'g1', 'g2'),
      group,
    );
    const at = computeCanvasLayout(shapes);
    for (const id of ['locked1', 'locked2', 'g1', 'g2', 'g']) expect(at.has(id), id).toBe(false);
    const box = groupBox(shapes, at, ['a1', 'a2', 'a3']);
    for (const id of ['locked1', 'locked2', 'g1', 'g2']) expect(overlap(box, placed(shapes, at, id)), id).toBe(false);
  });

  it('leaves a frame, and a diagram drawn on it, where they are', () => {
    const swimlane = activityDiagramShapes.find((d) => d.type === 'activity-swimlane')!;
    if (!shapeRegistry.hasHandler(swimlane.type)) {
      shapeRegistry.register(swimlane.type, createLibraryShapeHandler(swimlane), swimlane.metadata);
    }
    const lane = { ...createLibraryShapeHandler(swimlane).create(new Vec2(0, 0), 'lane'), width: 600, height: 400 } as Shape;
    // One diagram drawn on the lane; another just right of it, clear of it.
    const shapes = page(lane, ...chain('in', -60, -40), ...chain('out', 560, 0));
    expect(overlap(groupBox(shapes, new Map(), ['out1', 'out2', 'out3']), placed(shapes, new Map(), 'lane'))).toBe(false);
    const at = computeCanvasLayout(shapes, { direction: 'LR' });
    for (const id of ['lane', 'in1', 'in2', 'in3']) expect(at.has(id), id).toBe(false);
    // Laid out left to right where it is, the free diagram would crowd the
    // lane, so it's placed clear of it.
    expect(at.has('out1')).toBe(true);
    expect(overlap(groupBox(shapes, at, ['out1', 'out2', 'out3']), placed(shapes, at, 'lane'))).toBe(false);
  });

  it('has nothing to do on a page with no connected shapes', () => {
    expect(computeCanvasLayout(page(node('x', 0, 0), node('y', 300, 0))).size).toBe(0);
    expect(computeCanvasLayout({}).size).toBe(0);
  });

  it('gives the same result for the same page', () => {
    const shapes = page(...chain('a', 0, 0), ...chain('b', 50, 50), node('n', 100, 100));
    expect([...computeCanvasLayout(shapes)]).toEqual([...computeCanvasLayout(shapes)]);
  });
});

// DSK-302: the page-wide layout keeps its rule (DSK-298) that frames, and
// anything touching one, stay put; so a frame's shapes never leave it.
describe('auto-layout canvas and frames (DSK-238)', () => {
  it("leaves a frame and the diagram inside it where they are", async () => {
    await import('./registerBuiltInShapes');
    const { FRAME_TYPE } = await import('./library/frameShape');
    const f = { ...shapeRegistry.getHandler(FRAME_TYPE).create(new Vec2(0, 0), 'F'), width: 600, height: 400 } as Shape;
    const shapes = page(f, ...chain('in', -50, -50), node('out1', 1200, 0), node('out2', 1500, 300), conn('oc', 'out1', 'out2'), conn('io', 'in1', 'out1'));
    const at = computeCanvasLayout(shapes);
    for (const id of ['F', 'in1', 'in2', 'in3', 'out1', 'out2']) expect(at.has(id)).toBe(false);
  });
});

