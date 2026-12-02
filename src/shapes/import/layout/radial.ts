/**
 * Radial layout: a tree around its root, for mind maps and hub-and-spoke
 * diagrams. The root sits at the centre and each level on a ring. Every
 * subtree gets an angle in proportion to its leaves, so a branch with more
 * ends gets more room, and each ring is as small as it can be without two
 * shapes overlapping.
 *
 * The tree is breadth-first from the root over the edges, either way round:
 * a cycle or a cross-link stays a connector but doesn't shape the tree.
 * Shapes the root can't reach go on one more ring, evenly spaced.
 *
 * Pure: centre positions with the root at the origin.
 */
import type { GraphLayoutEdge, GraphLayoutNode, Point } from '../layoutGraph';

export interface RadialLayoutOptions {
  /** Space between shapes, along a ring and between rings. Default 48. */
  gap?: number;
}

/** The smallest radius at which a node of `size` fits its sector of `span` radians. */
function fitRadius(size: number, span: number, gap: number): number {
  // Neighbours' centres are a chord apart; the chord across the node's own
  // sector must hold the node and a gap. Beyond a half turn the chord shrinks
  // again, but a node's neighbours are then no nearer than half a turn.
  const half = Math.min(span, Math.PI) / 2;
  return (size + gap) / (2 * Math.sin(half));
}

export function radialLayout(
  nodes: GraphLayoutNode[],
  edges: GraphLayoutEdge[],
  root: string,
  options: RadialLayoutOptions = {},
): Map<string, Point> {
  const gap = options.gap ?? 48;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out = new Map<string, Point>();
  if (!byId.has(root)) return out;

  // A shape's footprint in any direction: its diagonal.
  const size = (id: string): number => {
    const n = byId.get(id)!;
    return Math.hypot(n.width, n.height);
  };

  // Neighbours either way round, in edge order so the result is stable.
  const adjacent = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
  for (const { from, to } of edges) {
    if (from === to || !byId.has(from) || !byId.has(to)) continue;
    adjacent.get(from)!.push(to);
    adjacent.get(to)!.push(from);
  }

  // The breadth-first tree, level by level.
  const children = new Map<string, string[]>();
  const levels: string[][] = [[root]];
  const seen = new Set([root]);
  for (let d = 0; d < levels.length; d++) {
    const next: string[] = [];
    for (const id of levels[d]!) {
      // Checked and marked one at a time: a pair joined twice (both ways, or
      // two connectors) must not make a node its parent's child twice.
      const kids: string[] = [];
      for (const k of adjacent.get(id)!) {
        if (seen.has(k)) continue;
        seen.add(k);
        kids.push(k);
      }
      children.set(id, kids);
      next.push(...kids);
    }
    if (next.length > 0) levels.push(next);
  }

  // Leaves under each node, a leaf counting one: bottom-up.
  const leaves = new Map<string, number>();
  for (let d = levels.length - 1; d >= 0; d--) {
    for (const id of levels[d]!) {
      const kids = children.get(id)!;
      leaves.set(id, kids.length > 0 ? kids.reduce((sum, k) => sum + leaves.get(k)!, 0) : 1);
    }
  }

  // Sectors, top-down: the root's whole turn, starting so its first child is
  // centred at the top; each child a share by its leaves.
  const sector = new Map<string, { start: number; span: number }>();
  const rootKids = children.get(root)!;
  const firstShare = rootKids.length > 0 ? (2 * Math.PI * leaves.get(rootKids[0]!)!) / leaves.get(root)! : 0;
  sector.set(root, { start: -Math.PI / 2 - firstShare / 2, span: 2 * Math.PI });
  for (const level of levels) {
    for (const id of level) {
      const { start, span } = sector.get(id)!;
      let at = start;
      for (const k of children.get(id)!) {
        const share = (span * leaves.get(k)!) / leaves.get(id)!;
        sector.set(k, { start: at, span: share });
        at += share;
      }
    }
  }

  // Rings: clear of the ring inside, and wide enough for every sector.
  out.set(root, { x: 0, y: 0 });
  let radius = 0;
  let inner = size(root);
  for (let d = 1; d < levels.length; d++) {
    const level = levels[d]!;
    const outer = Math.max(...level.map(size));
    let r = radius + (inner + outer) / 2 + gap;
    for (const id of level) r = Math.max(r, fitRadius(size(id), sector.get(id)!.span, gap));
    for (const id of level) {
      const { start, span } = sector.get(id)!;
      const angle = start + span / 2;
      out.set(id, { x: r * Math.cos(angle), y: r * Math.sin(angle) });
    }
    radius = r;
    inner = outer;
  }

  // Shapes the root can't reach: one more ring, evenly spaced.
  const stray = nodes.filter((n) => !seen.has(n.id)).map((n) => n.id);
  if (stray.length > 0) {
    const outer = Math.max(...stray.map(size));
    const span = (2 * Math.PI) / stray.length;
    let r = radius + (inner + outer) / 2 + gap;
    for (const id of stray) r = Math.max(r, fitRadius(size(id), span, gap));
    stray.forEach((id, i) => {
      const angle = -Math.PI / 2 + i * span;
      out.set(id, { x: r * Math.cos(angle), y: r * Math.sin(angle) });
    });
  }
  return out;
}
