/**
 * What a frame holds (DSK-238), worked out from where shapes sit and never
 * stored: a stored list of children is what caused DSK-221.
 *
 * - **Inside means entirely inside:** a shape belongs to a frame when its whole
 *   box lies within the frame's area (its title aside). A shape across the edge
 *   stays behind when the frame moves.
 * - **Moving a frame moves what's inside**, as if it were all selected, so
 *   locked and position-locked shapes stay put (`SelectTool` and the arrow
 *   keys skip them, as they do in any selection).
 * - **Resizing never moves anything:** it only changes what's inside.
 * - **Nesting:** a frame inside another is a member like any shape (title
 *   included), so moving the outer one carries the inner one and its contents.
 *   A shape's frame is the innermost one around it.
 */

import type { Shape } from './Shape';
import { shapeRegistry } from './ShapeRegistry';
import { FRAME_TYPE, frameBody } from './library/frameShape';
import type { Box } from '../math/Box';

/** True for a frame (DSK-238). Swimlanes, packages and the like hold shapes too, but don't carry them. */
export function isFrame(shape: Shape | null | undefined): boolean {
  return shape?.type === FRAME_TYPE;
}

function boundsOf(shape: Shape): Box | null {
  if (!shapeRegistry.hasHandler(shape.type)) return null;
  return shapeRegistry.getHandler(shape.type).getBounds(shape);
}

/** The ids in `order` whose shapes lie entirely inside `frame`, bottom first. */
export function frameContents(frame: Shape, shapes: Record<string, Shape>, order: readonly string[]): string[] {
  const body = frameBody(frame as Shape & { width: number; height: number });
  const inside: string[] = [];
  for (const id of order) {
    if (id === frame.id) continue;
    const shape = shapes[id];
    const bounds = shape && boundsOf(shape);
    if (bounds && body.containsBox(bounds)) inside.push(id);
  }
  return inside;
}

/**
 * `ids` and what every frame among them holds: what moves when they're dragged
 * or nudged. A nested frame's contents lie inside the outer frame too, so one
 * pass finds them.
 */
export function withFrameContents(
  ids: readonly string[],
  shapes: Record<string, Shape>,
  order: readonly string[],
): string[] {
  const out = new Set(ids);
  for (const id of ids) {
    const shape = shapes[id];
    if (isFrame(shape)) for (const inside of frameContents(shape!, shapes, order)) out.add(inside);
  }
  return [...out];
}

/** The innermost frame `id` lies in (the smallest that holds it), or null. */
export function frameOf(id: string, shapes: Record<string, Shape>, order: readonly string[]): string | null {
  const shape = shapes[id];
  const bounds = shape && boundsOf(shape);
  if (!bounds) return null;
  let best: string | null = null;
  let bestArea = Infinity;
  for (const frameId of order) {
    const frame = shapes[frameId];
    if (frameId === id || !isFrame(frame)) continue;
    const body = frameBody(frame as Shape & { width: number; height: number });
    if (body.containsBox(bounds) && body.area < bestArea) {
      best = frameId;
      bestArea = body.area;
    }
  }
  return best;
}

/**
 * `order` with the frame `frameId` just behind the lowest shape it holds, so a
 * new frame drawn around shapes never covers them. Unchanged when it holds none.
 */
export function placeBehindContents(
  order: readonly string[],
  shapes: Record<string, Shape>,
  frameId: string,
): string[] {
  const frame = shapes[frameId];
  if (!isFrame(frame)) return [...order];
  const inside = new Set(frameContents(frame!, shapes, order));
  const rest = order.filter((id) => id !== frameId);
  const lowest = rest.findIndex((id) => inside.has(id));
  if (lowest < 0) return [...order];
  return [...rest.slice(0, lowest), frameId, ...rest.slice(lowest)];
}

/**
 * A new shape as it goes on the page: a frame gets its "Frame N" title. Every
 * way of making one (drawing it, the shape picker) goes through here.
 */
export function titledIfFrame<T extends Shape>(shape: T, shapes: Record<string, Shape>): T {
  return isFrame(shape) ? { ...shape, label: nextFrameName(shapes) } : shape;
}

/**
 * Once a new shape is on the page: the stacking order that puts it, if it's a
 * frame, just behind what it holds, or null when nothing need change.
 */
export function orderForNewFrame(order: readonly string[], shapes: Record<string, Shape>, id: string): string[] | null {
  if (!isFrame(shapes[id])) return null;
  const placed = placeBehindContents(order, shapes, id);
  return placed.some((value, i) => value !== order[i]) ? placed : null;
}

/** A new frame's title: one past the highest "Frame N" on the page. */
export function nextFrameName(shapes: Record<string, Shape>): string {
  let highest = 0;
  for (const shape of Object.values(shapes)) {
    if (!isFrame(shape)) continue;
    const match = /^Frame (\d+)$/.exec((shape as { label?: string }).label ?? '');
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return `Frame ${highest + 1}`;
}
