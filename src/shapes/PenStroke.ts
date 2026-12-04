/**
 * Pen strokes (DSK-236): freehand ink drawn with the Pen tool.
 *
 * A stroke keeps what was drawn, not its geometry: the points the pen passed
 * through (x, y and pressure, with x and y as fractions of the stroke's box, so
 * resizing the stroke scales it) and the pen's size. Its outline is worked out
 * from them by perfect-freehand when it's drawn, and never stored. The ink is
 * the outline's fill, Automatic by default, so it reads on a light or a dark
 * canvas as lines and connectors do.
 *
 * Built on the declarative shape path (`createShapeHandler`), so selection,
 * resizing, rotation, export and the rest come from the shared handler. A
 * stroke isn't placed from the shape picker: its category is `basic`, and the
 * picker offers only the basic shapes it lists.
 */
import { getStroke } from 'perfect-freehand';
import { Vec2 } from '../math/Vec2';
import type { LibraryShape } from './Shape';
import { isRecordingPaths, RecordedPath } from './path/RecordedPath';
import { createShapeHandler } from './library/LibraryShapeHandler';
import type { ShapeDefinition } from './library/ShapeLibraryTypes';
import type { ShapeMetadata } from './ShapeMetadata';
import { shapeRegistry } from './ShapeRegistry';

export const PEN_STROKE_TYPE = 'pen-stroke';

/** A new stroke's pen diameter, in world units. */
export const DEFAULT_PEN_SIZE = 4;

/** The thickest and thinnest pens the Properties panel offers. */
export const MIN_PEN_SIZE = 1;
export const MAX_PEN_SIZE = 32;

/** Points nearer the line than this, in world units, go when the pen lifts. */
export const SIMPLIFY_TOLERANCE = 0.5;

/** How far from the ink a click still takes the stroke, in world units. */
const HIT_SLOP = 4;

export interface PenStrokeShape extends LibraryShape {
  type: typeof PEN_STROKE_TYPE;
  customProperties: {
    /** x, y and pressure for each point: x and y as fractions (0 to 1) of the box, pressure 0 to 1. */
    points: number[];
    /** The pen's diameter in world units. */
    size: number;
    /** Whether the points carry a pen's pressure; without it, speed stands in for pressure. */
    pressure: boolean;
  };
}

/** A point as the pen drew it: world coordinates and pressure. */
export interface InkPoint {
  x: number;
  y: number;
  pressure: number;
}

export function isPenStroke(shape: { type: string }): shape is PenStrokeShape {
  return shape.type === PEN_STROKE_TYPE;
}

/** Distance from `p` to the segment a–b. */
function distanceToSegment(p: Vec2, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSq = dx * dx + dy * dy;
  const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - ax) * dx + (p.y - ay) * dy) / lengthSq));
  return Math.hypot(p.x - (ax + t * dx), p.y - (ay + t * dy));
}

/**
 * The points that matter to the line's shape (Ramer–Douglas–Peucker): each
 * point nearer the line between its neighbours than `tolerance` goes. The
 * first and last points always stay, and kept points keep their pressure.
 */
export function simplifyInk(points: InkPoint[], tolerance = SIMPLIFY_TOLERANCE): InkPoint[] {
  if (points.length <= 2) return points.slice();
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [first, last] = stack.pop()!;
    const a = points[first]!;
    const b = points[last]!;
    let farthest = -1;
    let farthestDistance = tolerance;
    for (let i = first + 1; i < last; i++) {
      const p = points[i]!;
      const d = distanceToSegment(new Vec2(p.x, p.y), a.x, a.y, b.x, b.y);
      if (d > farthestDistance) {
        farthest = i;
        farthestDistance = d;
      }
    }
    if (farthest >= 0) {
      keep[farthest] = 1;
      stack.push([first, farthest], [farthest, last]);
    }
  }
  return points.filter((_, i) => keep[i] === 1);
}

/**
 * A new stroke of `points` (world coordinates), its box fitted around the ink:
 * the points' bounds grown by the pen's radius on every side.
 */
export function strokeFromInk(
  points: InkPoint[],
  options: { id: string; size: number; pressure: boolean },
): PenStrokeShape {
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const width = maxX - minX + options.size;
  const height = maxY - minY + options.size;
  const left = minX - options.size / 2;
  const top = minY - options.size / 2;
  const flat: number[] = [];
  for (const p of points) {
    flat.push(round4((p.x - left) / width), round4((p.y - top) / height), round4(clamp01(p.pressure)));
  }
  return {
    id: options.id,
    type: PEN_STROKE_TYPE,
    x: left + width / 2,
    y: top + height / 2,
    width,
    height,
    rotation: 0,
    opacity: 1,
    locked: false,
    visible: true,
    fill: 'auto',
    stroke: null,
    strokeWidth: 0,
    customProperties: { points: flat, size: options.size, pressure: options.pressure },
  };
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, Number.isFinite(n) ? n : 0.5));
/** Four decimals: a hundredth of a unit on a stroke 100 units across, and short JSON. */
const round4 = (n: number) => Math.round(n * 10000) / 10000;

/** The stroke's points in its own coordinates (origin at the box's centre), as perfect-freehand takes them. */
export function inkOf(shape: PenStrokeShape, width = shape.width, height = shape.height): Array<[number, number, number]> {
  const flat = shape.customProperties?.points ?? [];
  const out: Array<[number, number, number]> = [];
  for (let i = 0; i + 2 < flat.length; i += 3) {
    out.push([flat[i]! * width - width / 2, flat[i + 1]! * height - height / 2, flat[i + 2]!]);
  }
  return out;
}

const sizeOf = (shape: PenStrokeShape) => {
  const size = shape.customProperties?.size;
  return typeof size === 'number' && size > 0 ? size : DEFAULT_PEN_SIZE;
};

/** The outline perfect-freehand draws around `ink` for a pen of `size`. */
export function outlineOf(ink: Array<[number, number, number]>, size: number, pressure: boolean): number[][] {
  return getStroke(ink, {
    size,
    thinning: 0.5,
    smoothing: 0.5,
    streamline: 0.5,
    simulatePressure: !pressure,
    last: true,
  });
}

/**
 * The outline as a closed path, curved through the midpoints of its points
 * (perfect-freehand's own recipe for a smooth edge). A lone point is a dot.
 */
export function pathOfOutline(outline: number[][]): RecordedPath {
  const path = new RecordedPath();
  if (outline.length === 0) return path;
  const [first] = outline;
  path.moveTo(first![0]!, first![1]!);
  for (let i = 0; i < outline.length; i++) {
    const [x0, y0] = outline[i]!;
    const [x1, y1] = outline[(i + 1) % outline.length]!;
    path.quadraticCurveTo(x0!, y0!, (x0! + x1!) / 2, (y0! + y1!) / 2);
  }
  path.closePath();
  return path;
}

/**
 * The last outline built for each stroke's points: the shape is drawn every
 * frame, and its points only change when the stroke does (a new array). Only
 * the screen's paths are kept: an export records a path's commands to replay
 * them, and a path built for the screen recorded none.
 */
const outlines = new WeakMap<number[], { key: string; path: RecordedPath }>();

function strokePath(width: number, height: number, shape?: PenStrokeShape): RecordedPath {
  if (!shape || !Array.isArray(shape.customProperties?.points)) return new RecordedPath();
  const size = sizeOf(shape);
  const pressure = shape.customProperties.pressure === true;
  const build = () => pathOfOutline(outlineOf(inkOf(shape, width, height), size, pressure));
  if (isRecordingPaths()) return build();
  const key = `${width}|${height}|${size}|${pressure}`;
  const cached = outlines.get(shape.customProperties.points);
  if (cached?.key === key) return cached.path;
  const path = build();
  outlines.set(shape.customProperties.points, { key, path });
  return path;
}

/** Whether `worldPoint` is on the ink: within the pen's radius of the line, and a little more. */
export function hitsStroke(shape: PenStrokeShape, worldPoint: Vec2): boolean {
  const angle = -(shape.rotation ?? 0);
  const dx = worldPoint.x - shape.x;
  const dy = worldPoint.y - shape.y;
  const local = new Vec2(dx * Math.cos(angle) - dy * Math.sin(angle), dx * Math.sin(angle) + dy * Math.cos(angle));
  const reach = sizeOf(shape) / 2 + HIT_SLOP;
  const ink = inkOf(shape);
  if (ink.length === 0) return false;
  if (ink.length === 1) return Math.hypot(local.x - ink[0]![0], local.y - ink[0]![1]) <= reach;
  for (let i = 1; i < ink.length; i++) {
    const [ax, ay] = ink[i - 1]!;
    const [bx, by] = ink[i]!;
    if (distanceToSegment(local, ax, ay, bx, by) <= reach) return true;
  }
  return false;
}

export const penStrokeMetadata: ShapeMetadata = {
  type: PEN_STROKE_TYPE,
  name: 'Pen stroke',
  category: 'basic',
  icon: '✎',
  description: 'Freehand ink drawn with the Pen',
  properties: [
    { key: 'fill', label: 'Ink', type: 'color', section: 'appearance' },
    { key: 'opacity', label: 'Opacity', type: 'slider', section: 'appearance', min: 0, max: 1, step: 0.05 },
    // In the custom section, which Properties reads and writes in customProperties.
    {
      key: 'customProperties.size',
      label: 'Thickness',
      type: 'slider',
      section: 'custom',
      min: MIN_PEN_SIZE,
      max: MAX_PEN_SIZE,
      step: 1,
    },
  ],
  supportsLabel: false,
  supportsIcon: false,
  defaultWidth: DEFAULT_PEN_SIZE,
  defaultHeight: DEFAULT_PEN_SIZE,
};

export const penStrokeDefinition: ShapeDefinition<PenStrokeShape> = {
  type: PEN_STROKE_TYPE,
  metadata: penStrokeMetadata,
  pathBuilder: strokePath,
  // Nothing to attach a connector to, and no label.
  anchors: [],
  customLabelRendering: true,
  customHitTest: hitsStroke,
  create: (position, id) => strokeFromInk([{ x: position.x, y: position.y, pressure: 0.5 }], { id, size: DEFAULT_PEN_SIZE, pressure: false }),
};

shapeRegistry.register(PEN_STROKE_TYPE, createShapeHandler(penStrokeDefinition), penStrokeMetadata);
