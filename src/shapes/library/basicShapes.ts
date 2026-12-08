/**
 * Basic shapes (DSK-237): the shapes people reach for first, beside the
 * rectangle and the ellipse in the picker's Basic category. A polygon, a
 * trapezoid, a star, block arrows, a callout with a tail you can move, a
 * cylinder, a queue, a cloud and a sticky note. Each fills its box, takes a label and connectors, is hit where
 * it's drawn and exports like any library shape. Their settings are in
 * Properties.
 */

import type { LibraryShapeDefinition, LocalBox } from './ShapeLibraryTypes';
import { createStandardAnchors } from './ShapeLibraryTypes';
import { createStandardProperties, type PropertyDefinition } from '../ShapeMetadata';
import type { Handle, LibraryShape } from '../Shape';
import { DEFAULT_LIBRARY_SHAPE } from '../Shape';
import { RecordedPath } from '../path/RecordedPath';
import { Box } from '../../math/Box';
import { Vec2 } from '../../math/Vec2';
import { localToWorld, worldToLocal } from '../utils/localSpace';

/** A point in a shape's own coordinates, relative to its centre. */
export interface Point {
  x: number;
  y: number;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const whole = (value: unknown, fallback: number, min: number, max: number) =>
  clamp(Math.round(typeof value === 'number' && Number.isFinite(value) ? value : fallback), min, max);
const props = (shape: { customProperties?: unknown } | undefined) =>
  (shape?.customProperties ?? {}) as Record<string, unknown>;

/** `points` scaled and moved to fill a `width` × `height` box centred on the origin. */
function fitToBox(points: Point[], width: number, height: number): Point[] {
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const sx = width / (Math.max(...xs) - minX || 1);
  const sy = height / (Math.max(...ys) - minY || 1);
  return points.map((p) => ({ x: (p.x - minX) * sx - width / 2, y: (p.y - minY) * sy - height / 2 }));
}

function closedPath(points: Point[]): RecordedPath {
  const path = new RecordedPath();
  points.forEach((p, i) => (i === 0 ? path.moveTo(p.x, p.y) : path.lineTo(p.x, p.y)));
  path.closePath();
  return path;
}

/** The labelled properties every basic shape has. */
const standard = () => createStandardProperties({ includeLabel: true, includeIcon: true });

// ---------------------------------------------------------------------------
// Polygon
// ---------------------------------------------------------------------------

/**
 * A regular polygon's corners, filling its box. It sits on a flat edge: a
 * corner at the top for an odd count (a triangle, a pentagon), an edge for an
 * even one (a square, a hexagon with corners left and right).
 */
export function polygonPoints(sides: number, width: number, height: number): Point[] {
  const n = whole(sides, 6, 3, 12);
  const start = -Math.PI / 2 + (n % 2 === 0 ? Math.PI / n : 0);
  const unit = Array.from({ length: n }, (_, i) => {
    const angle = start + (2 * Math.PI * i) / n;
    return { x: Math.cos(angle), y: Math.sin(angle) };
  });
  return fitToBox(unit, width, height);
}

const polygonProperties: PropertyDefinition[] = [
  ...standard(),
  { key: 'customProperties.sides', label: 'Sides', type: 'number', section: 'custom', min: 3, max: 12, step: 1, default: 6 },
];

export const polygonShape: LibraryShapeDefinition = {
  type: 'polygon',
  metadata: {
    type: 'polygon',
    name: 'Polygon',
    category: 'basic',
    icon: '⬡',
    properties: polygonProperties,
    supportsLabel: true,
    supportsIcon: true,
    defaultWidth: 120,
    defaultHeight: 104,
    description: 'A regular polygon: a triangle, a hexagon, any number of sides from 3 to 12',
  },
  pathBuilder: (width, height, shape) => closedPath(polygonPoints(props(shape)['sides'] as number, width, height)),
  anchors: createStandardAnchors(),
};

// ---------------------------------------------------------------------------
// Trapezoid
// ---------------------------------------------------------------------------

/**
 * How far in from its box a trapezoid's short side starts, at each end. At most
 * 24: a connector leaves from half that inside the box, and has to be clear of
 * it within the router's 20px, or it's drawn straight through.
 */
export const trapezoidInset = (width: number, height: number) => Math.min(width * 0.2, height * 0.5, 24);

/** A trapezoid's corners, filling its box, with its long side at the bottom or the top. */
export function trapezoidPoints(wide: 'bottom' | 'top', width: number, height: number): Point[] {
  const hw = width / 2;
  const hh = height / 2;
  const top = hw - (wide === 'top' ? 0 : trapezoidInset(width, height));
  const bottom = hw - (wide === 'top' ? trapezoidInset(width, height) : 0);
  return [
    { x: -top, y: -hh },
    { x: top, y: -hh },
    { x: bottom, y: hh },
    { x: -bottom, y: hh },
  ];
}

const trapezoidProperties: PropertyDefinition[] = [
  ...standard(),
  {
    key: 'customProperties.wide',
    label: 'Long side',
    type: 'select',
    section: 'custom',
    options: [
      { value: 'bottom', label: 'Bottom' },
      { value: 'top', label: 'Top' },
    ],
    default: 'bottom',
  },
];

export const trapezoidShape: LibraryShapeDefinition = {
  type: 'trapezoid',
  metadata: {
    type: 'trapezoid',
    name: 'Trapezoid',
    category: 'basic',
    icon: '⏢',
    properties: trapezoidProperties,
    supportsLabel: true,
    supportsIcon: true,
    defaultWidth: 140,
    defaultHeight: 70,
    description: 'A trapezoid with its long side at the bottom or the top, as for a manual operation in a flowchart',
  },
  pathBuilder: (width, height, shape) => closedPath(trapezoidPoints(props(shape)['wide'] === 'top' ? 'top' : 'bottom', width, height)),
  // Clear of the slanted sides, but for the corners a line of text seldom reaches.
  labelBox: (width, height) => {
    const inset = trapezoidInset(width, height) * 0.75;
    return { minX: -width / 2 + inset, minY: -height / 2, maxX: width / 2 - inset, maxY: height / 2 };
  },
  // Left and right, a connector meets the middle of the slanted side.
  anchors: createStandardAnchors().map((anchor) => {
    if (anchor.position === 'left') return { ...anchor, x: (w: number, h: number) => -(w - trapezoidInset(w, h)) / 2 };
    if (anchor.position === 'right') return { ...anchor, x: (w: number, h: number) => (w - trapezoidInset(w, h)) / 2 };
    return anchor;
  }),
};

// ---------------------------------------------------------------------------
// Star
// ---------------------------------------------------------------------------

/**
 * A star's corners, filling its box: `points` tips, with the corners between
 * them at `innerRadius` of the tips' distance from the centre.
 */
export function starPoints(points: number, innerRadius: number, width: number, height: number): Point[] {
  const n = whole(points, 5, 3, 12);
  const inner = clamp(typeof innerRadius === 'number' && Number.isFinite(innerRadius) ? innerRadius : 0.4, 0.1, 0.9);
  const unit = Array.from({ length: n * 2 }, (_, i) => {
    const radius = i % 2 === 0 ? 1 : inner;
    const angle = -Math.PI / 2 + (Math.PI * i) / n;
    return { x: radius * Math.cos(angle), y: radius * Math.sin(angle) };
  });
  return fitToBox(unit, width, height);
}

const starProperties: PropertyDefinition[] = [
  ...standard(),
  { key: 'customProperties.points', label: 'Points', type: 'number', section: 'custom', min: 3, max: 12, step: 1, default: 5 },
  {
    key: 'customProperties.innerRadius',
    label: 'Inner radius',
    type: 'slider',
    section: 'custom',
    min: 0.1,
    max: 0.9,
    step: 0.05,
    default: 0.4,
  },
];

export const starShape: LibraryShapeDefinition = {
  type: 'star',
  metadata: {
    type: 'star',
    name: 'Star',
    category: 'basic',
    icon: '☆',
    properties: starProperties,
    supportsLabel: true,
    supportsIcon: true,
    defaultWidth: 120,
    defaultHeight: 114,
    description: 'A star with 3 to 12 points and an adjustable inner radius',
  },
  pathBuilder: (width, height, shape) => {
    const p = props(shape);
    return closedPath(starPoints(p['points'] as number, p['innerRadius'] as number, width, height));
  },
  anchors: createStandardAnchors(),
};

// ---------------------------------------------------------------------------
// Block arrow
// ---------------------------------------------------------------------------

export type ArrowDirection = 'right' | 'left' | 'up' | 'down' | 'left-right' | 'up-down';
const ARROW_DIRECTIONS: ArrowDirection[] = ['right', 'left', 'up', 'down', 'left-right', 'up-down'];

const arrowDirection = (shape: { customProperties?: unknown } | undefined): ArrowDirection => {
  const direction = props(shape)['direction'];
  return ARROW_DIRECTIONS.includes(direction as ArrowDirection) ? (direction as ArrowDirection) : 'right';
};

/** Along the arrow (`u`, towards its head) and across it (`v`), for a direction. */
function arrowFrame(direction: ArrowDirection, width: number, height: number) {
  const vertical = direction === 'up' || direction === 'down' || direction === 'up-down';
  const double = direction === 'left-right' || direction === 'up-down';
  const length = vertical ? height : width;
  const across = vertical ? width : height;
  const toLocal = (u: number, v: number): Point => {
    switch (direction) {
      case 'left':
        return { x: -u, y: v };
      case 'down':
      case 'up-down':
        return { x: v, y: u };
      case 'up':
        return { x: v, y: -u };
      default:
        return { x: u, y: v };
    }
  };
  // The head is as long as the arrow is wide at most, and the shaft half as wide.
  const head = Math.min(length * (double ? 0.3 : 0.4), across);
  return { double, half: length / 2, edge: across / 2, shaft: across / 4, head, toLocal };
}

/** A block arrow's corners, filling its box, pointing `direction` (or both ways). */
export function blockArrowPoints(direction: ArrowDirection, width: number, height: number): Point[] {
  const { double, half, edge, shaft, head, toLocal } = arrowFrame(direction, width, height);
  const outline: Array<[number, number]> = double
    ? [
        [-half, 0], [-half + head, -edge], [-half + head, -shaft], [half - head, -shaft], [half - head, -edge],
        [half, 0], [half - head, edge], [half - head, shaft], [-half + head, shaft], [-half + head, edge],
      ]
    : [[-half, -shaft], [half - head, -shaft], [half - head, -edge], [half, 0], [half - head, edge], [half - head, shaft], [-half, shaft]];
  return outline.map(([u, v]) => toLocal(u, v));
}

/** The arrow's shaft, where its label goes. */
function blockArrowLabelBox(width: number, height: number, shape: LibraryShape): LocalBox {
  const { double, half, shaft, head, toLocal } = arrowFrame(arrowDirection(shape), width, height);
  const a = toLocal(double ? -half + head : -half, -shaft);
  const b = toLocal(half - head, shaft);
  return { minX: Math.min(a.x, b.x), minY: Math.min(a.y, b.y), maxX: Math.max(a.x, b.x), maxY: Math.max(a.y, b.y) };
}

const blockArrowProperties: PropertyDefinition[] = [
  ...standard(),
  {
    key: 'customProperties.direction',
    label: 'Direction',
    type: 'select',
    section: 'custom',
    options: [
      { value: 'right', label: 'Right' },
      { value: 'left', label: 'Left' },
      { value: 'up', label: 'Up' },
      { value: 'down', label: 'Down' },
      { value: 'left-right', label: 'Left and right' },
      { value: 'up-down', label: 'Up and down' },
    ],
    default: 'right',
  },
];

export const blockArrowShape: LibraryShapeDefinition = {
  type: 'block-arrow',
  metadata: {
    type: 'block-arrow',
    name: 'Block Arrow',
    category: 'basic',
    icon: '➡',
    properties: blockArrowProperties,
    supportsLabel: true,
    supportsIcon: true,
    defaultWidth: 160,
    defaultHeight: 80,
    description: 'A wide arrow pointing right, left, up or down, or both ways',
  },
  pathBuilder: (width, height, shape) => closedPath(blockArrowPoints(arrowDirection(shape), width, height)),
  labelBox: blockArrowLabelBox,
  anchors: createStandardAnchors(),
};

// ---------------------------------------------------------------------------
// Callout
// ---------------------------------------------------------------------------

/** Where a new callout's tail points: below its box, a quarter of the way in from the left. */
const DEFAULT_TAIL = { x: -0.25, y: 0.85 };

/** The tip of a callout's tail, in its own coordinates. Stored as fractions of its size, so it follows a resize. */
export function calloutTip(shape: { width: number; height: number; customProperties?: unknown }): Point {
  const p = props(shape);
  const fx = typeof p['tailX'] === 'number' && Number.isFinite(p['tailX']) ? (p['tailX'] as number) : DEFAULT_TAIL.x;
  const fy = typeof p['tailY'] === 'number' && Number.isFinite(p['tailY']) ? (p['tailY'] as number) : DEFAULT_TAIL.y;
  return { x: fx * shape.width, y: fy * shape.height };
}

/** The tail's stored position for its tip dragged to `worldPoint`. */
export function calloutTailAt(
  shape: { x: number; y: number; rotation: number; width: number; height: number },
  worldPoint: Vec2,
): { tailX: number; tailY: number } {
  const local = worldToLocal(worldPoint, shape);
  return { tailX: local.x / (shape.width || 1), tailY: local.y / (shape.height || 1) };
}

/**
 * A speech bubble: a rounded box with a tail to `tip`, drawn as one outline. The
 * tail leaves the edge its tip is furthest beyond, clear of the corners; a tip
 * inside the box has no tail.
 */
export function calloutPath(width: number, height: number, tip: Point): RecordedPath {
  const hw = width / 2;
  const hh = height / 2;
  const r = Math.min(10, width / 4, height / 4);
  const beyondX = Math.abs(tip.x) / (hw || 1) - 1;
  const beyondY = Math.abs(tip.y) / (hh || 1) - 1;
  const edge =
    beyondX <= 0 && beyondY <= 0
      ? null
      : beyondY >= beyondX
        ? tip.y < 0 ? 'top' : 'bottom'
        : tip.x < 0 ? 'left' : 'right';
  // The tail's base: up to 16 across, centred where the tip is, clear of the corners.
  const base = (length: number, at: number) => {
    const half = clamp(length * 0.1, 4, 8);
    const limit = Math.max(0, length / 2 - r - half);
    const centre = clamp(at, -limit, limit);
    return { from: centre - half, to: centre + half };
  };
  const path = new RecordedPath();
  path.moveTo(-hw + r, -hh);
  if (edge === 'top') {
    const b = base(width, tip.x);
    path.lineTo(b.from, -hh);
    path.lineTo(tip.x, tip.y);
    path.lineTo(b.to, -hh);
  }
  path.lineTo(hw - r, -hh);
  path.arcTo(hw, -hh, hw, -hh + r, r);
  if (edge === 'right') {
    const b = base(height, tip.y);
    path.lineTo(hw, b.from);
    path.lineTo(tip.x, tip.y);
    path.lineTo(hw, b.to);
  }
  path.lineTo(hw, hh - r);
  path.arcTo(hw, hh, hw - r, hh, r);
  if (edge === 'bottom') {
    const b = base(width, tip.x);
    path.lineTo(b.to, hh);
    path.lineTo(tip.x, tip.y);
    path.lineTo(b.from, hh);
  }
  path.lineTo(-hw + r, hh);
  path.arcTo(-hw, hh, -hw, hh - r, r);
  if (edge === 'left') {
    const b = base(height, tip.y);
    path.lineTo(-hw, b.to);
    path.lineTo(tip.x, tip.y);
    path.lineTo(-hw, b.from);
  }
  path.lineTo(-hw, -hh + r);
  path.arcTo(-hw, -hh, -hw + r, -hh, r);
  path.closePath();
  return path;
}

export const calloutShape: LibraryShapeDefinition = {
  type: 'callout',
  metadata: {
    type: 'callout',
    name: 'Callout',
    category: 'basic',
    icon: '💬',
    properties: standard(),
    supportsLabel: true,
    supportsIcon: true,
    defaultWidth: 160,
    defaultHeight: 90,
    description: 'A speech bubble; drag the handle at the tip of its tail to point it anywhere',
  },
  pathBuilder: (width, height, shape) => calloutPath(width, height, calloutTip({ width, height, customProperties: shape?.customProperties })),
  anchors: createStandardAnchors(),
  // The tail can reach outside the box: the shape's bounds take in its tip.
  customBounds: (shape) => {
    const hw = shape.width / 2;
    const hh = shape.height / 2;
    const tip = calloutTip(shape);
    const points = [
      new Vec2(-hw, -hh),
      new Vec2(hw, -hh),
      new Vec2(hw, hh),
      new Vec2(-hw, hh),
      new Vec2(tip.x, tip.y),
    ].map((p) => localToWorld(p, shape));
    const pad = shape.strokeWidth / 2;
    return new Box(
      Math.min(...points.map((p) => p.x)) - pad,
      Math.min(...points.map((p) => p.y)) - pad,
      Math.max(...points.map((p) => p.x)) + pad,
      Math.max(...points.map((p) => p.y)) + pad,
    );
  },
  customHandles: (shape): Handle[] => {
    const tip = calloutTip(shape);
    const world = localToWorld(new Vec2(tip.x, tip.y), shape);
    return [{ type: 'callout-tail', x: world.x, y: world.y, cursor: 'move', metadata: { style: 'square' } }];
  },
};

// ---------------------------------------------------------------------------
// Cylinder
// ---------------------------------------------------------------------------

/** The depth of a cylinder's ends: the vertical radius of the ellipses top and bottom. */
export const cylinderCap = (width: number, height: number) => Math.min(height * 0.15, width * 0.25);

/** Bézier factor for a quarter ellipse. */
const KAPPA = 0.5522847498;

/** Half an ellipse centred at (0, cy), from one side to the other through its front (below) or its back (above). */
function halfEllipse(path: RecordedPath, hw: number, cy: number, ry: number, half: 'front' | 'back'): void {
  const k = KAPPA;
  if (half === 'front') {
    // Left to right through the bottom.
    path.bezierCurveTo(-hw, cy + k * ry, -k * hw, cy + ry, 0, cy + ry);
    path.bezierCurveTo(k * hw, cy + ry, hw, cy + k * ry, hw, cy);
  } else {
    // Right to left through the top.
    path.bezierCurveTo(hw, cy - k * ry, k * hw, cy - ry, 0, cy - ry);
    path.bezierCurveTo(-k * hw, cy - ry, -hw, cy - k * ry, -hw, cy);
  }
}

export const cylinderShape: LibraryShapeDefinition = {
  type: 'cylinder',
  metadata: {
    type: 'cylinder',
    name: 'Cylinder',
    category: 'basic',
    icon: '⛁',
    properties: standard(),
    supportsLabel: true,
    supportsIcon: true,
    defaultWidth: 100,
    defaultHeight: 120,
    description: 'A cylinder, as for a database or storage',
  },
  // The outline: down the left side, round the bottom's front, up the right
  // side and back over the top's far half.
  pathBuilder: (width, height) => {
    const hw = width / 2;
    const hh = height / 2;
    const ry = cylinderCap(width, height);
    const path = new RecordedPath();
    path.moveTo(-hw, -hh + ry);
    path.lineTo(-hw, hh - ry);
    halfEllipse(path, hw, hh - ry, ry, 'front');
    path.lineTo(hw, -hh + ry);
    halfEllipse(path, hw, -hh + ry, ry, 'back');
    path.closePath();
    return path;
  },
  // The near rim of the top, which the outline doesn't draw.
  customRender: (ctx, shape) => {
    if (!shape.stroke || shape.strokeWidth <= 0) return;
    const hw = shape.width / 2;
    const ry = cylinderCap(shape.width, shape.height);
    const rim = new RecordedPath();
    rim.moveTo(-hw, -shape.height / 2 + ry);
    halfEllipse(rim, hw, -shape.height / 2 + ry, ry, 'front');
    ctx.strokeStyle = shape.stroke;
    ctx.lineWidth = shape.strokeWidth;
    ctx.stroke(rim);
  },
  // Below the rim.
  labelBox: (width, height) => {
    const ry = cylinderCap(width, height);
    return { minX: -width / 2, minY: -height / 2 + 2 * ry, maxX: width / 2, maxY: height / 2 - ry };
  },
  anchors: createStandardAnchors(),
};

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

/** Half an upright ellipse centred at (cx, 0), between its top and its bottom, through its right or its left. */
function halfEllipseAcross(path: RecordedPath, cx: number, hh: number, rx: number, half: 'right' | 'left', down: boolean): void {
  const k = KAPPA;
  const out = half === 'right' ? rx : -rx;
  const from = down ? -hh : hh;
  path.bezierCurveTo(cx + k * out, from, cx + out, k * from, cx + out, 0);
  path.bezierCurveTo(cx + out, -k * from, cx + k * out, -from, cx, -from);
}

/** A queue: a cylinder on its side, its open end to the right. */
export const queueShape: LibraryShapeDefinition = {
  type: 'queue',
  metadata: {
    type: 'queue',
    name: 'Queue',
    category: 'basic',
    icon: '⊂⊃',
    properties: standard(),
    supportsLabel: true,
    supportsIcon: true,
    defaultWidth: 150,
    defaultHeight: 70,
    description: 'A tube on its side, as for messages waiting: a queue, a topic or a stream',
  },
  // The outline: along the top, round the right end, back along the bottom and
  // round the left end.
  pathBuilder: (width, height) => {
    const hw = width / 2;
    const hh = height / 2;
    const rx = cylinderCap(height, width);
    const path = new RecordedPath();
    path.moveTo(-hw + rx, -hh);
    path.lineTo(hw - rx, -hh);
    halfEllipseAcross(path, hw - rx, hh, rx, 'right', true);
    path.lineTo(-hw + rx, hh);
    halfEllipseAcross(path, -hw + rx, hh, rx, 'left', false);
    path.closePath();
    return path;
  },
  // The near rim of the open end, which the outline doesn't draw.
  customRender: (ctx, shape) => {
    if (!shape.stroke || shape.strokeWidth <= 0) return;
    const hh = shape.height / 2;
    const rx = cylinderCap(shape.height, shape.width);
    const rim = new RecordedPath();
    rim.moveTo(shape.width / 2 - rx, -hh);
    halfEllipseAcross(rim, shape.width / 2 - rx, hh, rx, 'left', true);
    ctx.strokeStyle = shape.stroke;
    ctx.lineWidth = shape.strokeWidth;
    ctx.stroke(rim);
  },
  // Left of the rim.
  labelBox: (width, height) => {
    const rx = cylinderCap(height, width);
    return { minX: -width / 2 + rx, minY: -height / 2, maxX: width / 2 - 2 * rx, maxY: height / 2 };
  },
  anchors: createStandardAnchors(),
};

// ---------------------------------------------------------------------------
// Cloud
// ---------------------------------------------------------------------------

/** A cloud's bumps, round a unit circle: the point between bumps, and how far out each bump swells. */
const CLOUD_BUMPS = [1, 0.92, 1, 0.95, 0.9, 1, 0.93, 0.97].map((radius, i, all) => {
  const angle = -Math.PI / 2 + (2 * Math.PI * i) / all.length;
  return { x: radius * Math.cos(angle) * 1.25, y: radius * Math.sin(angle) };
});
const SWELL = 1.38;

/** The cloud as quadratic curves (from, control, to), in its unit layout. */
function unitCloud(): Array<[Point, Point, Point]> {
  return CLOUD_BUMPS.map((from, i) => {
    const to = CLOUD_BUMPS[(i + 1) % CLOUD_BUMPS.length]!;
    const control = { x: ((from.x + to.x) / 2) * SWELL, y: ((from.y + to.y) / 2) * SWELL };
    return [from, control, to];
  });
}

/** The cloud's curves, filling a `width` × `height` box (by the curves, not their control points). */
export function cloudCurves(width: number, height: number): Array<[Point, Point, Point]> {
  const curves = unitCloud();
  const samples: Point[] = [];
  for (const [a, c, b] of curves) {
    for (let t = 0; t <= 1; t += 0.05) {
      const s = 1 - t;
      samples.push({ x: s * s * a.x + 2 * s * t * c.x + t * t * b.x, y: s * s * a.y + 2 * s * t * c.y + t * t * b.y });
    }
  }
  const minX = Math.min(...samples.map((p) => p.x));
  const maxX = Math.max(...samples.map((p) => p.x));
  const minY = Math.min(...samples.map((p) => p.y));
  const maxY = Math.max(...samples.map((p) => p.y));
  const fit = (p: Point): Point => ({
    x: ((p.x - minX) / (maxX - minX)) * width - width / 2,
    y: ((p.y - minY) / (maxY - minY)) * height - height / 2,
  });
  return curves.map(([a, c, b]) => [fit(a), fit(c), fit(b)]);
}

export const cloudShape: LibraryShapeDefinition = {
  type: 'cloud',
  metadata: {
    type: 'cloud',
    name: 'Cloud',
    category: 'basic',
    icon: '☁',
    properties: standard(),
    supportsLabel: true,
    supportsIcon: true,
    defaultWidth: 160,
    defaultHeight: 100,
    description: 'A cloud, as for the internet or a hosted service',
  },
  pathBuilder: (width, height) => {
    const curves = cloudCurves(width, height);
    const path = new RecordedPath();
    path.moveTo(curves[0]![0].x, curves[0]![0].y);
    for (const [, control, to] of curves) path.quadraticCurveTo(control.x, control.y, to.x, to.y);
    path.closePath();
    return path;
  },
  // Inside the bumps.
  labelBox: (width, height) => ({ minX: -width * 0.36, minY: -height * 0.3, maxX: width * 0.36, maxY: height * 0.32 }),
  anchors: createStandardAnchors(),
};

// ---------------------------------------------------------------------------
// Sticky note
// ---------------------------------------------------------------------------

/** A sticky note's paper. */
export const STICKY_NOTE_FILL = '#fde68a';

export const stickyNoteShape: LibraryShapeDefinition = {
  type: 'sticky-note',
  metadata: {
    type: 'sticky-note',
    name: 'Sticky Note',
    category: 'basic',
    icon: '🗒',
    properties: standard(),
    supportsLabel: true,
    supportsIcon: true,
    defaultWidth: 160,
    defaultHeight: 160,
    description: 'A note on the canvas, with a soft shadow; its text shrinks to fit',
  },
  // Paper with no outline, its text shrinking to fit.
  create: (position, id) =>
    ({
      id,
      type: 'sticky-note',
      x: position.x,
      y: position.y,
      width: 160,
      height: 160,
      rotation: DEFAULT_LIBRARY_SHAPE.rotation,
      opacity: DEFAULT_LIBRARY_SHAPE.opacity,
      locked: DEFAULT_LIBRARY_SHAPE.locked,
      visible: DEFAULT_LIBRARY_SHAPE.visible,
      fill: STICKY_NOTE_FILL,
      stroke: null,
      strokeWidth: 1,
      labelOverflow: 'squeeze-into',
    }) as unknown as LibraryShape,
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    path.rect(-width / 2, -height / 2, width, height);
    return path;
  },
  // The renderer draws the paper itself, to put the shadow under it.
  pathIsHitArea: true,
  customRender: (ctx, shape, path) => {
    if (shape.fill) {
      ctx.save();
      ctx.shadowColor = 'rgba(0, 0, 0, 0.18)';
      ctx.shadowBlur = 10;
      ctx.shadowOffsetY = 4;
      ctx.fillStyle = shape.fill;
      ctx.fill(path);
      ctx.restore();
    }
    if (shape.stroke && shape.strokeWidth > 0) {
      ctx.strokeStyle = shape.stroke;
      ctx.lineWidth = shape.strokeWidth;
      ctx.stroke(path);
    }
  },
  anchors: createStandardAnchors(),
};

/** All basic shapes, in the order the picker shows them. */
export const basicShapes: LibraryShapeDefinition[] = [
  polygonShape,
  trapezoidShape,
  starShape,
  blockArrowShape,
  calloutShape,
  cylinderShape,
  queueShape,
  cloudShape,
  stickyNoteShape,
];
