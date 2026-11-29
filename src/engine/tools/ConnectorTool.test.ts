/**
 * Connecting shapes with the Connector tool (DSK-283). On a touch screen it was
 * hard: the anchor dots only caught a press within 15 px, as with a mouse,
 * while the canvas's other grab zones grow on touch (JP-101), and only the dots
 * counted, so a finger lifted anywhere else on a shape left a loose end. The
 * guide says "drag from one shape to another", and now that's what connects.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const budget = vi.hoisted(() => ({ hitTargetScale: 1 }));
vi.mock('../../platform/adaptiveBudget', () => ({
  getAdaptiveBudget: () => ({ reduceMotion: false, cursorBroadcastMs: 33, hitTargetScale: budget.hitTargetScale }),
}));

import { ConnectorTool } from './ConnectorTool';
import type { ToolContext } from './Tool';
import type { NormalizedPointerEvent } from '../InputHandler';
import { Vec2 } from '../../math/Vec2';
import { isGroup, type ConnectorShape, type GroupShape, type RectangleShape, type Shape } from '../../shapes/Shape';
import { shapeRegistry } from '../../shapes/ShapeRegistry';
import '../../shapes/Rectangle';
import '../../shapes/Group';

/** A 100 × 60 box centred on (x, y): anchors at its centre and the middle of each side. */
function rect(id: string, x: number, y: number): RectangleShape {
  return {
    id, type: 'rectangle', x, y, width: 100, height: 60, rotation: 0, opacity: 1, locked: false, visible: true,
    fill: '#4a90d9', stroke: '#2c5282', strokeWidth: 2, cornerRadius: 0,
  };
}

function group(id: string, childIds: string[]): GroupShape {
  return {
    id, type: 'group', x: 0, y: 0, rotation: 0, opacity: 1, locked: false, visible: true,
    fill: null, stroke: null, strokeWidth: 0, childIds,
  };
}

/** The topmost shape under a point, looking inside groups, as the hit tester does. */
function hitAt(point: Vec2, shapes: Record<string, Shape>, ids: string[]): { shape: Shape | null; id: string | null } {
  for (let i = ids.length - 1; i >= 0; i--) {
    const shape = shapes[ids[i]!];
    if (!shape) continue;
    if (isGroup(shape)) {
      const inner = hitAt(point, shapes, shape.childIds);
      if (inner.id) return inner;
      continue;
    }
    if (shapeRegistry.getHandler(shape.type).hitTest(shape, point)) return { shape, id: shape.id };
  }
  return { shape: null, id: null };
}

/** Screen and world coincide (zoom 1, no pan). */
function canvas(shapes: Record<string, Shape>, order: string[]) {
  const added: ConnectorShape[] = [];
  const ctx = {
    camera: { zoom: 1, worldToScreen: (p: Vec2) => p, screenToWorld: (p: Vec2) => p },
    getShapes: () => shapes,
    getShapeOrder: () => order,
    hitTester: { hitTestPoint: (p: Vec2) => hitAt(p, shapes, order) },
    setIsInteracting: () => {},
    requestRender: () => {},
    setCursor: () => {},
    pushHistory: () => {},
    addShape: (shape: ConnectorShape) => added.push(shape),
    select: () => {},
  } as unknown as ToolContext;
  return { ctx, added };
}

const at = (x: number, y: number) =>
  ({
    type: 'down', screenPoint: new Vec2(x, y), worldPoint: new Vec2(x, y), button: 'left',
    modifiers: { shift: false, ctrl: false, alt: false, meta: false }, pressure: 0.5, pointerId: 1, isPrimary: true,
  }) as unknown as NormalizedPointerEvent;

/** Draw one connector from one point to another and return it. */
function connect(from: [number, number], to: [number, number], shapes: Record<string, Shape>, order: string[]) {
  const { ctx, added } = canvas(shapes, order);
  const tool = new ConnectorTool();
  tool.onPointerDown(at(...from), ctx);
  tool.onPointerMove(at(...to), ctx);
  tool.onPointerUp(at(...to), ctx);
  expect(added).toHaveLength(1);
  return added[0]!;
}

// A spans x 50–150, y 70–130 (right anchor at 150,100); B spans x 350–450 (left anchor at 350,100).
const two = () => ({ shapes: { A: rect('A', 100, 100), B: rect('B', 400, 100) } as Record<string, Shape>, order: ['A', 'B'] });

beforeEach(() => {
  budget.hitTargetScale = 1;
});

describe('connector anchors on a touch screen (DSK-283)', () => {
  it('start on an anchor a finger lands 20 px from, where a mouse must be within 15', () => {
    const { shapes, order } = two();
    budget.hitTargetScale = 1.6;
    const touched = connect([170, 100], [350, 100], shapes, order);
    expect([touched.startShapeId, touched.startAnchor]).toEqual(['A', 'right']);

    budget.hitTargetScale = 1;
    expect(connect([170, 100], [350, 100], shapes, order).startShapeId).toBeNull();
  });

  it('end on an anchor a finger lifts 20 px from', () => {
    const { shapes, order } = two();
    budget.hitTargetScale = 1.6;
    const touched = connect([150, 100], [330, 100], shapes, order);
    expect([touched.endShapeId, touched.endAnchor]).toEqual(['B', 'left']);

    budget.hitTargetScale = 1;
    expect(connect([150, 100], [330, 100], shapes, order).endShapeId).toBeNull();
  });

  it('start on the anchor of a shape inside a group', () => {
    const shapes: Record<string, Shape> = { G: group('G', ['A']), A: rect('A', 100, 100), B: rect('B', 400, 100) };
    // Just outside A, so only its anchor dot can catch the press.
    const made = connect([160, 100], [350, 100], shapes, ['G', 'B']);
    expect([made.startShapeId, made.startAnchor]).toEqual(['A', 'right']);
  });
});

describe('a shape as a whole is a target (DSK-283)', () => {
  it('ends on the side facing the start when released anywhere on a shape', () => {
    const { shapes, order } = two();
    // Inside B, more than 15 px from all its dots.
    const made = connect([150, 100], [430, 118], shapes, order);
    expect([made.endShapeId, made.endAnchor]).toEqual(['B', 'left']);
    expect([made.x2, made.y2]).toEqual([350, 100]);
  });

  it('starts on the side facing the end when pressed anywhere on a shape', () => {
    const { shapes, order } = two();
    const made = connect([75, 82], [350, 100], shapes, order);
    expect([made.startShapeId, made.startAnchor]).toEqual(['A', 'right']);
    expect([made.x, made.y]).toEqual([150, 100]);
  });

  it('faces the other shape whichever way it lies', () => {
    const shapes: Record<string, Shape> = { A: rect('A', 100, 100), C: rect('C', 100, 400) };
    const made = connect([75, 82], [120, 415], shapes, ['A', 'C']);
    expect([made.startAnchor, made.endAnchor]).toEqual(['bottom', 'top']);
  });

  it('still lets a dot choose: the centre dot, pressed on, is the centre', () => {
    const { shapes, order } = two();
    const made = connect([102, 100], [350, 100], shapes, order);
    expect(made.startAnchor).toBe('center');
  });

  it('ends where the finger lifts, even with no move reported there', () => {
    const { shapes, order } = two();
    const { ctx, added } = canvas(shapes, order);
    const tool = new ConnectorTool();
    tool.onPointerDown(at(150, 100), ctx);
    tool.onPointerMove(at(300, 100), ctx);
    tool.onPointerUp(at(352, 101), ctx);
    expect([added[0]!.endShapeId, added[0]!.endAnchor]).toEqual(['B', 'left']);
  });

  it('never leaves a shape from its centre when caught by the body', () => {
    // A large box: a press 40 px from its centre is off every dot, and the
    // centre is the nearest anchor to where the end lands.
    const big: RectangleShape = { ...rect('A', 300, 300), width: 400, height: 300 };
    const made = connect([340, 300], [255, 312], { A: big }, ['A']);
    expect(made.startShapeId).toBe('A');
    expect(made.startAnchor).not.toBe('center');
  });

  it('never catches a hidden shape by its body', () => {
    const { shapes, order } = two();
    shapes['B'] = { ...shapes['B']!, visible: false } as Shape;
    expect(connect([150, 100], [430, 118], shapes, order).endShapeId).toBeNull();
  });

  it('never connects a shape to itself', () => {
    const { shapes, order } = two();
    const made = connect([150, 100], [75, 82], shapes, order);
    expect(made.endShapeId).toBeNull();
  });
});
