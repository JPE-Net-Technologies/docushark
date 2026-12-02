/**
 * Layout for a graph whose nodes sit in nested clusters (DSK-98): Mermaid's
 * subgraphs, which become DocuShark groups.
 *
 * A flat layout followed by a box around each cluster's nodes lets clusters
 * interleave and overlap. Instead each cluster is laid out bottom-up, as a
 * graph of its own direct members (its nodes, and its child clusters as one
 * node each, the size of everything they hold), with `layoutGraph`; the level
 * above then places it as a single node, and its contents move with it.
 *
 * Positions are centres (DocuShark box shapes are centre-anchored), and each
 * cluster's box is the bounding box of the nodes it holds, which is what a
 * group's bounds are. A group draws its background that box plus its padding,
 * and its label above that, so a cluster takes room for both from the level
 * above, and a cluster's padding grows with the clusters nested inside it:
 * the outer box has to clear the inner one's padding and label, since a
 * group's bounds don't include them.
 */

import { layoutGraph, type GraphDirection, type GraphLayoutEdge, type Point } from './layoutGraph';

export interface ClusterNode {
  id: string;
  width: number;
  height: number;
}

/** A cluster: its own nodes and the clusters directly inside it. */
export interface Cluster {
  id: string;
  /** Flow direction inside the cluster; absent follows the cluster around it. */
  direction?: GraphDirection;
  /** Width of the cluster's label: a long one widens the room the cluster takes. */
  labelWidth?: number;
  nodes: string[];
  clusters: Cluster[];
}

export interface ClusterBox {
  /** Centre and size of the bounding box of every node the cluster holds. */
  cx: number;
  cy: number;
  width: number;
  height: number;
  /** The group padding that keeps the clusters inside clear of this one's edge. */
  padding: number;
}

export interface ClusterLayout {
  positions: Map<string, Point>;
  /** Every cluster but the root. */
  boxes: Map<string, ClusterBox>;
}

export interface ClusterLayoutOptions {
  /** Padding of a cluster with no clusters inside it. */
  padding?: number;
  /** Room a cluster's label takes above its box. */
  labelBand?: number;
}

/** Padding of a group with no groups inside it. */
export const CLUSTER_PADDING = 16;
/** Room a group's label takes above its padded box. */
export const CLUSTER_LABEL_BAND = 24;

interface Laid {
  /** Node centres relative to the centre of the cluster's node box. */
  positions: Map<string, Point>;
  /** Cluster node boxes, relative likewise. */
  boxes: Map<string, ClusterBox>;
  width: number;
  height: number;
  /** Nesting depth below this cluster: 0 with no clusters inside. */
  depth: number;
}

/**
 * Lay out `root`'s nodes and clusters. `root` is the diagram itself: it is
 * placed but draws no box. `edges` may join any two nodes, or a node and a
 * cluster (an edge to a cluster joins it as a whole).
 */
export function layoutClusters(
  root: Cluster,
  nodes: ClusterNode[],
  edges: GraphLayoutEdge[],
  direction: GraphDirection,
  options: ClusterLayoutOptions = {},
): ClusterLayout {
  const padding = options.padding ?? CLUSTER_PADDING;
  const labelBand = options.labelBand ?? CLUSTER_LABEL_BAND;
  const sizes = new Map(nodes.map((n) => [n.id, n]));

  // Where everything sits: each node's and each cluster's parent cluster.
  const parentOf = new Map<string, string>();
  const index = (c: Cluster) => {
    for (const n of c.nodes) parentOf.set(n, c.id);
    for (const k of c.clusters) {
      parentOf.set(k.id, c.id);
      index(k);
    }
  };
  index(root);

  /** The member of cluster `c` that holds `id` (itself, or a cluster around it); null outside `c`. */
  const memberOf = (id: string, c: Cluster): string | null => {
    let current = id;
    for (;;) {
      const parent = parentOf.get(current);
      if (parent === undefined) return null;
      if (parent === c.id) return current;
      current = parent;
    }
  };

  /** Padding that clears `depth` levels of clusters inside. */
  const paddingFor = (depth: number) => padding + depth * (padding + labelBand);

  const lay = (c: Cluster, inherited: GraphDirection): Laid => {
    const flow = c.direction ?? inherited;
    const inner = new Map(c.clusters.map((k) => [k.id, lay(k, flow)]));

    // Each member's footprint: a node's size; a cluster's box, its padding all
    // round, and its label band on top.
    const members = [
      ...c.nodes.filter((n) => sizes.has(n)).map((n) => ({ id: n, width: sizes.get(n)!.width, height: sizes.get(n)!.height })),
      ...c.clusters.map((k) => {
        const l = inner.get(k.id)!;
        const pad = paddingFor(l.depth);
        return { id: k.id, width: Math.max(l.width + 2 * pad, k.labelWidth ?? 0), height: l.height + 2 * pad + labelBand };
      }),
    ];
    const memberEdges: GraphLayoutEdge[] = [];
    for (const e of edges) {
      const from = memberOf(e.from, c);
      const to = memberOf(e.to, c);
      if (from !== null && to !== null && from !== to) memberEdges.push({ from, to });
    }
    const placed = layoutGraph(members, memberEdges, { direction: flow });

    // Every node inside, relative to where its member was placed.
    const positions = new Map<string, Point>();
    const boxes = new Map<string, ClusterBox>();
    for (const n of c.nodes) {
      const p = placed.get(n);
      if (p) positions.set(n, p);
    }
    for (const k of c.clusters) {
      const p = placed.get(k.id)!;
      const l = inner.get(k.id)!;
      // The member's footprint is centred on p; the box sits below the label band.
      const ox = p.x;
      const oy = p.y + labelBand / 2;
      for (const [id, q] of l.positions) positions.set(id, { x: ox + q.x, y: oy + q.y });
      for (const [id, b] of l.boxes) boxes.set(id, { ...b, cx: ox + b.cx, cy: oy + b.cy });
      boxes.set(k.id, { cx: ox, cy: oy, width: l.width, height: l.height, padding: paddingFor(l.depth) });
    }

    // Centre on the box of the nodes held, which is what the group's bounds are.
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [id, p] of positions) {
      const s = sizes.get(id)!;
      minX = Math.min(minX, p.x - s.width / 2);
      maxX = Math.max(maxX, p.x + s.width / 2);
      minY = Math.min(minY, p.y - s.height / 2);
      maxY = Math.max(maxY, p.y + s.height / 2);
    }
    if (positions.size === 0) return { positions, boxes, width: 0, height: 0, depth: 0 };
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    for (const [id, p] of positions) positions.set(id, { x: p.x - cx, y: p.y - cy });
    for (const [id, b] of boxes) boxes.set(id, { ...b, cx: b.cx - cx, cy: b.cy - cy });
    const depth = c.clusters.length === 0 ? 0 : 1 + Math.max(...c.clusters.map((k) => inner.get(k.id)!.depth));
    return { positions, boxes, width: maxX - minX, height: maxY - minY, depth };
  };

  const laid = lay(root, direction);
  return { positions: laid.positions, boxes: laid.boxes };
}
