import { describe, expect, it } from 'vitest';
import { radialLayout } from './radial';
import type { GraphLayoutEdge, GraphLayoutNode, Point } from '../layoutGraph';

const box = (id: string, width = 100, height = 60): GraphLayoutNode => ({ id, width, height });
const edge = (from: string, to: string): GraphLayoutEdge => ({ from, to });
const dist = (p: Point) => Math.hypot(p.x, p.y);
const angle = (p: Point) => Math.atan2(p.y, p.x);

/** True when no two laid-out boxes overlap. */
function noOverlaps(nodes: GraphLayoutNode[], at: Map<string, Point>): boolean {
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i]!, b = nodes[j]!;
      const pa = at.get(a.id)!, pb = at.get(b.id)!;
      const overlapX = Math.abs(pa.x - pb.x) < (a.width + b.width) / 2;
      const overlapY = Math.abs(pa.y - pb.y) < (a.height + b.height) / 2;
      if (overlapX && overlapY) return false;
    }
  }
  return true;
}

describe('radialLayout', () => {
  it('puts a hub at the centre and its spokes on one ring, evenly spaced, the first at the top', () => {
    const nodes = ['hub', 'a', 'b', 'c', 'd', 'e', 'f'].map((id) => box(id));
    const at = radialLayout(nodes, ['a', 'b', 'c', 'd', 'e', 'f'].map((k) => edge('hub', k)), 'hub');
    expect(at.get('hub')).toEqual({ x: 0, y: 0 });
    const r = dist(at.get('a')!);
    for (const k of ['b', 'c', 'd', 'e', 'f']) expect(dist(at.get(k)!)).toBeCloseTo(r);
    expect(at.get('a')!.x).toBeCloseTo(0);
    expect(at.get('a')!.y).toBeLessThan(0);
    const step = (2 * Math.PI) / 6;
    const angles = ['a', 'b', 'c', 'd', 'e', 'f'].map((k) => angle(at.get(k)!));
    for (let i = 1; i < angles.length; i++) {
      const delta = (angles[i]! - angles[i - 1]! + 2 * Math.PI) % (2 * Math.PI);
      expect(delta).toBeCloseTo(step);
    }
    expect(noOverlaps(nodes, at)).toBe(true);
  });

  it('gives a branch with more leaves a wider angle', () => {
    const nodes = ['root', 'big', 'small', 'b1', 'b2', 'b3', 's1'].map((id) => box(id));
    const edges = [edge('root', 'big'), edge('root', 'small'), edge('big', 'b1'), edge('big', 'b2'), edge('big', 'b3'), edge('small', 's1')];
    const at = radialLayout(nodes, edges, 'root');
    // big has three leaves, small one: big's leaves fan out over three quarters of the turn.
    const spread = (ids: string[]) => {
      const as = ids.map((k) => angle(at.get(k)!)).sort((x, y) => x - y);
      return as[as.length - 1]! - as[0]!;
    };
    expect(spread(['b1', 'b2', 'b3'])).toBeCloseTo((2 * Math.PI * 3) / 4 - (2 * Math.PI) / 4, 1);
    expect(noOverlaps(nodes, at)).toBe(true);
  });

  it('puts each level on its own ring, further out with every level', () => {
    const nodes = ['r', 'a', 'b', 'a1', 'a2', 'b1', 'a1x'].map((id) => box(id));
    const edges = [edge('r', 'a'), edge('r', 'b'), edge('a', 'a1'), edge('a', 'a2'), edge('b', 'b1'), edge('a1', 'a1x')];
    const at = radialLayout(nodes, edges, 'r');
    const ring1 = dist(at.get('a')!);
    expect(dist(at.get('b')!)).toBeCloseTo(ring1);
    const ring2 = dist(at.get('a1')!);
    for (const k of ['a2', 'b1']) expect(dist(at.get(k)!)).toBeCloseTo(ring2);
    expect(ring2).toBeGreaterThan(ring1);
    expect(dist(at.get('a1x')!)).toBeGreaterThan(ring2);
    expect(noOverlaps(nodes, at)).toBe(true);
  });

  it('keeps shapes of different sizes apart on a crowded ring', () => {
    const kids = Array.from({ length: 14 }, (_, i) => box(`k${i}`, 80 + (i % 3) * 60, 40 + (i % 2) * 40));
    const nodes = [box('hub', 160, 90), ...kids];
    const at = radialLayout(nodes, kids.map((k) => edge('hub', k.id)), 'hub');
    expect(noOverlaps(nodes, at)).toBe(true);
  });

  it('ignores a cross-link for the tree: it stays a connector', () => {
    const nodes = ['hub', 'a', 'b', 'c'].map((id) => box(id));
    const tree = [edge('hub', 'a'), edge('hub', 'b'), edge('hub', 'c')];
    expect(radialLayout(nodes, [...tree, edge('a', 'b'), edge('c', 'hub')], 'hub')).toEqual(radialLayout(nodes, tree, 'hub'));
  });

  it('puts shapes the root cannot reach on one more ring', () => {
    const nodes = ['hub', 'a', 'b', 'lone1', 'lone2'].map((id) => box(id));
    const at = radialLayout(nodes, [edge('hub', 'a'), edge('hub', 'b')], 'hub');
    const ring = dist(at.get('a')!);
    expect(dist(at.get('lone1')!)).toBeGreaterThan(ring);
    expect(dist(at.get('lone2')!)).toBeCloseTo(dist(at.get('lone1')!));
    expect(noOverlaps(nodes, at)).toBe(true);
  });

  it('lays out nothing for a root it does not have', () => {
    expect(radialLayout([box('a')], [], 'missing').size).toBe(0);
  });
});
