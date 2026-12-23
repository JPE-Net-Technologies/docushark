/**
 * Dragging the canvas moves the drawing with the pointer: what's under it
 * stays under it, with the Hand tool and with the middle button, at any zoom.
 * It went the other way until 2026-12.
 */
import { describe, expect, it, vi } from 'vitest';
import { MiddleClickPanHandler, PanTool } from './PanTool';
import type { ToolContext } from './Tool';
import type { NormalizedPointerEvent } from '../InputHandler';
import { Camera } from '../Camera';
import { Vec2 } from '../../math/Vec2';

function onCanvas(zoom: number) {
  const camera = new Camera();
  camera.setViewport(800, 600);
  camera.setState({ x: 40, y: -25, zoom });
  const ctx = {
    camera,
    setCursor: vi.fn(),
    setIsInteracting: vi.fn(),
    requestRender: vi.fn(),
  } as unknown as ToolContext;
  const at = (x: number, y: number, button: 'left' | 'middle'): NormalizedPointerEvent =>
    ({ screenPoint: new Vec2(x, y), worldPoint: camera.screenToWorld(new Vec2(x, y)), button }) as NormalizedPointerEvent;
  return { camera, ctx, at };
}

describe.each([0.5, 1, 3])('dragging the canvas at %d× zoom', (zoom) => {
  it('keeps what is under the pointer under it, with the Hand tool', () => {
    const { camera, ctx, at } = onCanvas(zoom);
    const tool = new PanTool();
    const held = camera.screenToWorld(new Vec2(200, 150));
    tool.onPointerDown(at(200, 150, 'left'), ctx);
    tool.onPointerMove(at(260, 210, 'left'), ctx);
    tool.onPointerMove(at(330, 120, 'left'), ctx);
    tool.onPointerUp(at(330, 120, 'left'), ctx);
    const now = camera.worldToScreen(held);
    expect(now.x).toBeCloseTo(330, 6);
    expect(now.y).toBeCloseTo(120, 6);
  });

  it('and with the middle button', () => {
    const { camera, ctx, at } = onCanvas(zoom);
    const pan = new MiddleClickPanHandler();
    const held = camera.screenToWorld(new Vec2(200, 150));
    expect(pan.handlePointerDown(at(200, 150, 'middle'), ctx)).toBe(true);
    pan.handlePointerMove(at(120, 300, 'middle'), ctx);
    pan.handlePointerUp(at(120, 300, 'middle'), ctx);
    const now = camera.worldToScreen(held);
    expect(now.x).toBeCloseTo(120, 6);
    expect(now.y).toBeCloseTo(300, 6);
  });
});

it('stops when the button is let go', () => {
  const { camera, ctx, at } = onCanvas(1);
  const tool = new PanTool();
  tool.onPointerDown(at(200, 150, 'left'), ctx);
  tool.onPointerMove(at(260, 150, 'left'), ctx);
  tool.onPointerUp(at(260, 150, 'left'), ctx);
  const held = camera.screenToWorld(new Vec2(300, 300));
  tool.onPointerMove(at(500, 400, 'left'), ctx);
  expect(camera.worldToScreen(held).x).toBeCloseTo(300, 6);
});
