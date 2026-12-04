/**
 * The Pen (DSK-236): a stroke follows the pointer and is written once, when the
 * pen lifts, as one shape (one undo step, one update to a shared document); the
 * Pen stays on for the next stroke.
 */
import { describe, expect, it, vi } from 'vitest';
import { PenTool } from './PenTool';
import type { ToolContext } from './Tool';
import type { NormalizedPointerEvent } from '../InputHandler';
import { Vec2 } from '../../math/Vec2';
import { inkOf, PEN_STROKE_TYPE, type PenStrokeShape } from '../../shapes/PenStroke';
import type { Shape } from '../../shapes/Shape';

/** Screen and world coincide (zoom 1, no pan). */
function canvas() {
  const added: Shape[] = [];
  const calls = { history: [] as string[], inserted: 0, tool: [] as string[], selected: 0, fills: 0 };
  const ctx = {
    camera: { zoom: 1, worldToScreen: (p: Vec2) => p, screenToWorld: (p: Vec2) => p },
    setIsInteracting: () => {},
    requestRender: () => {},
    setCursor: () => {},
    pushHistory: (d: string) => calls.history.push(d),
    addShape: (shape: Shape) => added.push(shape),
    spatialIndex: { insert: () => calls.inserted++ },
    setActiveTool: (t: string) => calls.tool.push(t),
    select: () => calls.selected++,
  } as unknown as ToolContext;
  return { ctx, added, calls };
}

interface Batched { clientX: number; clientY: number; pressure: number; pointerType: string }

const event = (
  x: number,
  y: number,
  options: { pointerId?: number; pointerType?: string; pressure?: number; batch?: Batched[] } = {},
) =>
  ({
    screenPoint: new Vec2(x, y),
    worldPoint: new Vec2(x, y),
    button: 'left',
    modifiers: { shift: false, ctrl: false, alt: false, meta: false },
    pressure: options.pressure ?? 0.5,
    pointerId: options.pointerId ?? 1,
    isPrimary: true,
    originalEvent: {
      pointerType: options.pointerType ?? 'mouse',
      clientX: x,
      clientY: y,
      getCoalescedEvents: () => options.batch ?? [],
    },
  }) as unknown as NormalizedPointerEvent;

/** The stroke's points back in world coordinates. */
const worldInk = (s: PenStrokeShape) =>
  inkOf(s).map(([x, y, p]) => [Math.round(x + s.x) || 0, Math.round(y + s.y) || 0, p]);

function draw(points: Array<[number, number]>, options: { pointerType?: string; pressure?: number } = {}) {
  const canvasCtx = canvas();
  const tool = new PenTool();
  const [first, ...rest] = points;
  tool.onPointerDown(event(...first!, options), canvasCtx.ctx);
  for (const p of rest) tool.onPointerMove(event(...p, options), canvasCtx.ctx);
  const [lastX, lastY] = points[points.length - 1]!;
  tool.onPointerUp(event(lastX, lastY, options), canvasCtx.ctx);
  return { tool, ...canvasCtx };
}

describe('drawing with the Pen', () => {
  it('writes one stroke when the pen lifts: one shape, one undo step, the Pen still on', () => {
    const { added, calls } = draw([[0, 0], [30, 10], [60, 0], [90, 10]]);
    expect(added).toHaveLength(1);
    const stroke = added[0] as PenStrokeShape;
    expect(stroke.type).toBe(PEN_STROKE_TYPE);
    expect(worldInk(stroke).map(([x, y]) => [x, y])).toEqual([[0, 0], [30, 10], [60, 0], [90, 10]]);
    expect(calls.history).toEqual(['Draw']);
    expect(calls.inserted).toBe(1);
    expect(calls.tool).toEqual([]);
    expect(calls.selected).toBe(0);
  });

  it('writes nothing until the pen lifts', () => {
    const { ctx, added, calls } = canvas();
    const tool = new PenTool();
    tool.onPointerDown(event(0, 0), ctx);
    tool.onPointerMove(event(40, 0), ctx);
    expect(added).toHaveLength(0);
    expect(calls.history).toEqual([]);
  });

  it('makes a dot of a tap', () => {
    const { added } = draw([[5, 5]]);
    expect(worldInk(added[0] as PenStrokeShape).map(([x, y]) => [x, y])).toEqual([[5, 5]]);
  });

  it('simplifies the stroke: points on the line between their neighbours go', () => {
    const { added } = draw([[0, 0], [10, 0], [20, 0], [30, 0], [40, 0]]);
    expect(worldInk(added[0] as PenStrokeShape).map(([x, y]) => [x, y])).toEqual([[0, 0], [40, 0]]);
  });

  it('skips a position less than a pixel from the last, which simplifying alone would keep', () => {
    const { ctx, added } = canvas();
    const tool = new PenTool();
    tool.onPointerDown(event(0, 0), ctx);
    tool.onPointerMove(event(10, 0), ctx);
    // 0.67 px from the last position, yet 0.6 off the line: simplifying keeps it.
    tool.onPointerMove(event(10.3, 0.6), ctx);
    tool.onPointerMove(event(20, 0), ctx);
    tool.onPointerUp(event(20, 0), ctx);
    expect(worldInk(added[0] as PenStrokeShape).map(([x, y]) => [x, y])).toEqual([[0, 0], [20, 0]]);
  });

  it('takes every position a browser batched into one event', () => {
    const { ctx, added } = canvas();
    const tool = new PenTool();
    tool.onPointerDown(event(0, 0), ctx);
    const batch = [
      { clientX: 10, clientY: 10, pressure: 0.5, pointerType: 'mouse' },
      { clientX: 20, clientY: 0, pressure: 0.5, pointerType: 'mouse' },
      { clientX: 30, clientY: 10, pressure: 0.5, pointerType: 'mouse' },
    ];
    tool.onPointerMove(event(30, 10, { batch }), ctx);
    tool.onPointerUp(event(30, 10), ctx);
    expect(worldInk(added[0] as PenStrokeShape).map(([x, y]) => [x, y])).toEqual([[0, 0], [10, 10], [20, 0], [30, 10]]);
  });

  it("keeps a pen's pressure at each batched position", () => {
    const { ctx, added } = canvas();
    const tool = new PenTool();
    tool.onPointerDown(event(0, 0, { pointerType: 'pen', pressure: 0.3 }), ctx);
    const batch = [
      { clientX: 10, clientY: 10, pressure: 0.2, pointerType: 'pen' },
      { clientX: 20, clientY: 0, pressure: 0.9, pointerType: 'pen' },
    ];
    tool.onPointerMove(event(20, 0, { pointerType: 'pen', pressure: 0.9, batch }), ctx);
    tool.onPointerUp(event(20, 0, { pointerType: 'pen', pressure: 0.9 }), ctx);
    expect(worldInk(added[0] as PenStrokeShape).map(([, , p]) => p)).toEqual([0.3, 0.2, 0.9]);
  });

  it("keeps a pen's pressure, and simulates it for a mouse or a finger", () => {
    const pen = draw([[0, 0], [20, 20]], { pointerType: 'pen', pressure: 0.8 }).added[0] as PenStrokeShape;
    expect(pen.customProperties.pressure).toBe(true);
    expect(worldInk(pen).map(([, , p]) => p)).toEqual([0.8, 0.8]);
    const finger = draw([[0, 0], [20, 20]], { pointerType: 'touch' }).added[0] as PenStrokeShape;
    expect(finger.customProperties.pressure).toBe(false);
  });

  it("ignores another pointer's moves and lift while drawing", () => {
    const { ctx, added } = canvas();
    const tool = new PenTool();
    tool.onPointerDown(event(0, 0), ctx);
    tool.onPointerMove(event(80, 80, { pointerId: 2 }), ctx);
    tool.onPointerUp(event(80, 80, { pointerId: 2 }), ctx);
    expect(added).toHaveLength(0);
    tool.onPointerMove(event(20, 0), ctx);
    tool.onPointerUp(event(20, 0), ctx);
    expect(worldInk(added[0] as PenStrokeShape).map(([x, y]) => [x, y])).toEqual([[0, 0], [20, 0]]);
  });

  it('writes a stroke whose lift was lost as far as it went, when the next press comes', () => {
    const { ctx, added, calls } = canvas();
    const tool = new PenTool();
    tool.onPointerDown(event(0, 0), ctx);
    tool.onPointerMove(event(20, 0), ctx);
    // A pinch swallowed that finger's lift; a new finger presses.
    tool.onPointerDown(event(50, 50, { pointerId: 3 }), ctx);
    expect(worldInk(added[0] as PenStrokeShape).map(([x, y]) => [x, y])).toEqual([[0, 0], [20, 0]]);
    tool.onPointerMove(event(80, 50, { pointerId: 3 }), ctx);
    tool.onPointerUp(event(80, 50, { pointerId: 3 }), ctx);
    expect(worldInk(added[1] as PenStrokeShape).map(([x, y]) => [x, y])).toEqual([[50, 50], [80, 50]]);
    expect(calls.history).toEqual(['Draw', 'Draw']);
  });

  it('writes the stroke as far as it went when another tool is picked', () => {
    const { ctx, added } = canvas();
    const tool = new PenTool();
    tool.onPointerDown(event(0, 0), ctx);
    tool.onPointerMove(event(30, 0), ctx);
    tool.onDeactivate(ctx);
    expect(worldInk(added[0] as PenStrokeShape).map(([x, y]) => [x, y])).toEqual([[0, 0], [30, 0]]);
    // Nothing open: picking another tool writes nothing.
    tool.onDeactivate(ctx);
    expect(added).toHaveLength(1);
  });

  it('drops the stroke on Escape', () => {
    const { ctx, added } = canvas();
    const tool = new PenTool();
    tool.onPointerDown(event(0, 0), ctx);
    tool.onPointerMove(event(40, 0), ctx);
    expect(tool.onKeyDown(new KeyboardEvent('keydown', { key: 'Escape' }), ctx)).toBe(true);
    tool.onPointerUp(event(40, 0), ctx);
    expect(added).toHaveLength(0);
    // Escape with no stroke is someone else's.
    expect(tool.onKeyDown(new KeyboardEvent('keydown', { key: 'Escape' }), ctx)).toBe(false);
  });

  it('shows the stroke while drawing, and nothing otherwise', () => {
    const { ctx } = canvas();
    const tool = new PenTool();
    const ctx2d = { save: vi.fn(), restore: vi.fn(), fill: vi.fn(), fillStyle: '' } as unknown as CanvasRenderingContext2D;
    tool.renderOverlay(ctx2d, ctx);
    expect(ctx2d.fill).not.toHaveBeenCalled();
    tool.onPointerDown(event(0, 0), ctx);
    tool.onPointerMove(event(40, 0), ctx);
    tool.renderOverlay(ctx2d, ctx);
    expect(ctx2d.fill).toHaveBeenCalledTimes(1);
    tool.onPointerUp(event(40, 0), ctx);
    tool.renderOverlay(ctx2d, ctx);
    expect(ctx2d.fill).toHaveBeenCalledTimes(1);
  });

  it('answers to P', () => {
    expect(new PenTool().shortcut).toBe('p');
  });
});
