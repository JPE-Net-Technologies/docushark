/**
 * Connector routing parity with the relay (DSK-15).
 *
 * The relay routes the connectors of a diagram an agent generates
 * (`route_orthogonal`, relay/src/mcp/route.rs); the editor routes them again
 * when the diagram is rebuilt (`calculateOrthogonalPath`). Two implementations
 * of one router drift unless something pins them together, and they had: the
 * relay measured shapes without their outline, so routes differed by up to half
 * the outline. `relay/tests/route-fixtures/orthogonal.json` holds layouts and
 * the waypoints both sides must produce; this is the editor's half, and the
 * relay's runs the same cases.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { calculateOrthogonalPath } from './OrthogonalRouter';
import { routeOrthogonalAvoiding } from './orthogonalRouterCore';
import { Box } from '../math/Box';
import { Vec2 } from '../math/Vec2';
import type { AnchorPosition, Shape } from '../shapes/Shape';
import '../shapes/Rectangle';

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
interface Case {
  name: string;
  rects: Rect[];
  from: number;
  to: number;
  fromAnchor: AnchorPosition;
  toAnchor: AnchorPosition;
  waypoints: Array<[number, number]>;
}

const fixture = JSON.parse(
  readFileSync(resolve(process.cwd(), 'relay/tests/route-fixtures/orthogonal.json'), 'utf8'),
) as { strokeWidth: number; cases: Case[]; core: CoreCase[] };

interface CoreCase {
  name: string;
  start: [number, number];
  end: [number, number];
  dir: [number, number];
  obstacles: Array<{ minX: number; minY: number; maxX: number; maxY: number }>;
  waypoints: Array<[number, number]>;
}

/** Where an anchor sits on a rectangle: an edge's middle, or its centre. */
function anchorPoint(r: Rect, side: AnchorPosition): Vec2 {
  switch (side) {
    case 'center':
      return new Vec2(r.x, r.y);
    case 'right':
      return new Vec2(r.x + r.w / 2, r.y);
    case 'left':
      return new Vec2(r.x - r.w / 2, r.y);
    case 'top':
      return new Vec2(r.x, r.y - r.h / 2);
    default:
      return new Vec2(r.x, r.y + r.h / 2);
  }
}

/** The route the editor draws for a case's connector. */
function editorRoute(c: Case, strokeWidth: number): Array<[number, number]> {
  const shapes: Record<string, Shape> = {};
  c.rects.forEach((r, i) => {
    shapes[`s${i}`] = {
      id: `s${i}`, type: 'rectangle', x: r.x, y: r.y, width: r.w, height: r.h, rotation: 0, opacity: 1,
      locked: false, visible: true, fill: '#ffffff', stroke: '#000000', strokeWidth, cornerRadius: 0,
    } as Shape;
  });
  const from = c.rects[c.from]!;
  const to = c.rects[c.to]!;
  return calculateOrthogonalPath(
    anchorPoint(from, c.fromAnchor),
    anchorPoint(to, c.toAnchor),
    c.fromAnchor,
    c.toAnchor,
    shapes,
    new Set([`s${c.from}`, `s${c.to}`]),
    `s${c.from}`,
    `s${c.to}`,
  ).map((p) => [p.x, p.y]);
}

describe('connector routing parity with the relay (cross-language)', () => {
  it('loads the shared fixture', () => {
    expect(fixture.cases.length).toBeGreaterThanOrEqual(30);
  });

  it.each(fixture.cases.map((c) => [c.name, c] as const))('%s: the editor draws the declared route', (_name, c) => {
    expect(editorRoute(c, fixture.strokeWidth)).toEqual(c.waypoints);
  });

  it.each(fixture.cases.map((c) => [c.name, c] as const))('%s: a backdrop under the whole layout changes nothing', (_name, c) => {
    // A shape that holds an end is what that end sits on, not an obstacle
    // (getObstacles; the relay's route::is_backdrop), so drawing a box under
    // the whole diagram, as a swimlane or a background, leaves every route as
    // it was.
    const minX = Math.min(...c.rects.map((r) => r.x - r.w / 2)) - 60;
    const maxX = Math.max(...c.rects.map((r) => r.x + r.w / 2)) + 60;
    const minY = Math.min(...c.rects.map((r) => r.y - r.h / 2)) - 60;
    const maxY = Math.max(...c.rects.map((r) => r.y + r.h / 2)) + 60;
    const backdrop = { x: (minX + maxX) / 2, y: (minY + maxY) / 2, w: maxX - minX, h: maxY - minY };
    const onBackdrop = { ...c, rects: [backdrop, ...c.rects], from: c.from + 1, to: c.to + 1 };
    expect(editorRoute(onBackdrop, fixture.strokeWidth)).toEqual(c.waypoints);
  });

  it.each(fixture.core.map((c) => [c.name, c] as const))('%s: the A* stage finds the declared route', (_name, c) => {
    const route = routeOrthogonalAvoiding(
      new Vec2(c.start[0], c.start[1]),
      new Vec2(c.end[0], c.end[1]),
      new Vec2(c.dir[0], c.dir[1]),
      c.obstacles.map((o) => new Box(o.minX, o.minY, o.maxX, o.maxY)),
    );
    expect(route?.map((p) => [p.x, p.y])).toEqual(c.waypoints);
  });
});
