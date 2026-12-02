/**
 * Mermaid subgraphs import as groups (DSK-98). The importer used to flatten
 * them, so the docs-site diagrams built around them stayed as Mermaid. Each
 * subgraph is now a group holding its nodes and the subgraphs inside it, laid
 * out as a unit so groups never interleave; membership follows Mermaid's rule;
 * an edge to a subgraph attaches to its nearest node and says so.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { mermaidAdapter } from './mermaidAdapter';
import type { ConnectorShape, GroupShape, Shape } from '../../Shape';

const PIPELINE = readFileSync(resolve(process.cwd(), 'src/shapes/import/adapters/__fixtures__/example-pipeline.mermaid'), 'utf8');

interface Box {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

async function load(source: string) {
  const { shapes, warnings = [] } = await mermaidAdapter.import(source);
  const byId = new Map(shapes.map((s) => [s.id, s]));
  const groups = shapes.filter((s): s is GroupShape => s.type === 'group');
  const connectors = shapes.filter((s): s is ConnectorShape => s.type === 'connector');
  const nodes = shapes.filter((s) => s.type !== 'group' && s.type !== 'connector');
  const labelOf = (s: Shape) => (s as { label?: string }).label;
  const node = (label: string) => nodes.find((s) => labelOf(s) === label)!;
  const group = (label: string) => groups.find((g) => g.label === label)!;
  /** A node's box. */
  const boxOf = (s: Shape): Box => {
    const r = s as { x: number; y: number; width?: number; height?: number; radiusX?: number; radiusY?: number };
    const w = r.width ?? 2 * (r.radiusX ?? 0);
    const h = r.height ?? 2 * (r.radiusY ?? 0);
    return { minX: r.x - w / 2, minY: r.y - h / 2, maxX: r.x + w / 2, maxY: r.y + h / 2 };
  };
  /** Every node a group holds, through the groups inside it. */
  const held = (g: GroupShape): Shape[] =>
    g.childIds.flatMap((id) => {
      const child = byId.get(id)!;
      return child.type === 'group' ? held(child as GroupShape) : [child];
    });
  /** A group's bounds: the union of what it holds, as the group draws them. */
  const boundsOf = (g: GroupShape): Box =>
    held(g).map(boxOf).reduce((a, b) => ({
      minX: Math.min(a.minX, b.minX),
      minY: Math.min(a.minY, b.minY),
      maxX: Math.max(a.maxX, b.maxX),
      maxY: Math.max(a.maxY, b.maxY),
    }));
  /** What a group draws: its bounds plus padding, and its label band above. */
  const drawnBoxOf = (g: GroupShape, labelBand = 20): Box => {
    const b = boundsOf(g);
    const pad = g.backgroundPadding ?? 10;
    return { minX: b.minX - pad, minY: b.minY - pad - labelBand, maxX: b.maxX + pad, maxY: b.maxY + pad };
  };
  const memberLabels = (g: GroupShape) =>
    g.childIds.map((id) => byId.get(id)!).filter((s) => s.type !== 'group').map(labelOf).sort();
  return { shapes, warnings, groups, connectors, nodes, node, group, boxOf, boundsOf, drawnBoxOf, memberLabels, byId };
}

const overlap = (a: Box, b: Box) => a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY;
const inside = (inner: Box, outer: Box) =>
  inner.minX >= outer.minX && inner.maxX <= outer.maxX && inner.minY >= outer.minY && inner.maxY <= outer.maxY;

describe('the example pipeline', () => {
  it('makes a group per subgraph, holding the nodes mentioned in it', async () => {
    const d = await load(PIPELINE);
    expect(d.groups.map((g) => g.label).sort()).toEqual(['Delivery Layer', 'Ingestion Layer', 'Processing Layer']);
    // Classify and Normalize are written first outside, then mentioned inside: inside, as in Mermaid.
    expect(d.memberLabels(d.group('Ingestion Layer'))).toEqual(
      ['Classify document type', 'Document type?', 'Extract text + OCR fallback', 'Parse XML structure', 'Quarantine for review', 'Run OCR engine'].sort(),
    );
    expect(d.memberLabels(d.group('Processing Layer'))).toEqual(
      ['Chunk into segments', 'Extract entities & metadata', 'Generate embeddings', 'Metadata DB', 'Normalize to canonical format', 'Vector DB'].sort(),
    );
    expect(d.memberLabels(d.group('Delivery Layer'))).toEqual(['Fire webhooks', 'Notify downstream services', 'Searchable in app', 'Write audit log'].sort());
    expect(d.warnings.some((w) => w.kind === 'subgraph')).toBe(false);
  });

  it('keeps every group clear of the others and of the nodes it does not hold', async () => {
    const d = await load(PIPELINE);
    for (const a of d.groups) {
      for (const b of d.groups) if (a !== b) expect(overlap(d.drawnBoxOf(a), d.drawnBoxOf(b))).toBe(false);
      const mine = new Set(a.childIds);
      for (const n of d.nodes) if (!mine.has(n.id)) expect(overlap(d.drawnBoxOf(a), d.boxOf(n))).toBe(false);
    }
  });

  it('a group sits where it draws: on the box of what it holds', async () => {
    const d = await load(PIPELINE);
    for (const g of d.groups) {
      const b = d.boundsOf(g);
      expect(g.x).toBeCloseTo((b.minX + b.maxX) / 2, 6);
      expect(g.y).toBeCloseTo((b.minY + b.maxY) / 2, 6);
      expect(g.showBackground).toBe(true);
    }
  });
});

describe('membership', () => {
  it('a node mentioned in an inner and an outer subgraph is the inner one’s; the inner group is in the outer', async () => {
    const d = await load(`flowchart TB
  subgraph Outer
    A --> B
    subgraph Inner
      B --> C
    end
  end`);
    const outer = d.group('Outer');
    const inner = d.group('Inner');
    expect(d.memberLabels(inner)).toEqual(['B', 'C']);
    expect(d.memberLabels(outer)).toEqual(['A']);
    expect(outer.childIds).toContain(inner.id);
  });

  it('a node in two sibling subgraphs is the first one’s', async () => {
    const d = await load(`flowchart TB
  subgraph One
    A --> B
  end
  subgraph Two
    B --> C
  end`);
    expect(d.memberLabels(d.group('One'))).toEqual(['A', 'B']);
    expect(d.memberLabels(d.group('Two'))).toEqual(['C']);
  });

  it('a node only mentioned outside stays outside every group', async () => {
    const d = await load(`flowchart TB
  X --> A
  subgraph S
    A --> B
  end`);
    const s = d.group('S');
    expect(d.memberLabels(s)).toEqual(['A', 'B']);
    expect(overlap(d.drawnBoxOf(s), d.boxOf(d.node('X')))).toBe(false);
  });

  it('reads every header form', async () => {
    const d = await load(`flowchart TB
  subgraph a1["Quoted title"]
    A
  end
  subgraph b1[Bare title]
    B
  end
  subgraph c1
    C
  end
  subgraph A title with spaces
    D
  end`);
    expect(d.groups.map((g) => g.label).sort()).toEqual(['A title with spaces', 'Bare title', 'Quoted title', 'c1']);
  });

  it('a subgraph left open at the end still makes its group; an empty one makes none', async () => {
    const d = await load(`flowchart TB
  subgraph Empty
  end
  subgraph Open
    A --> B`);
    expect(d.groups.map((g) => g.label)).toEqual(['Open']);
    expect(d.memberLabels(d.group('Open'))).toEqual(['A', 'B']);
  });
});

describe('nesting', () => {
  it('an outer group clears the inner one, its padding and its label', async () => {
    const d = await load(`flowchart TB
  subgraph Outer
    subgraph Middle
      subgraph Inner
        A --> B
      end
      C
    end
    D
  end
  E --> A`);
    const [outer, middle, inner] = ['Outer', 'Middle', 'Inner'].map((l) => d.group(l));
    expect(inside(d.drawnBoxOf(inner!), d.drawnBoxOf(middle!))).toBe(true);
    expect(inside(d.drawnBoxOf(middle!), d.drawnBoxOf(outer!))).toBe(true);
    // Not by luck: the outer padding exceeds the inner padding plus a label band.
    expect(middle!.backgroundPadding!).toBeGreaterThan(inner!.backgroundPadding! + 20);
    expect(outer!.backgroundPadding!).toBeGreaterThan(middle!.backgroundPadding! + 20);
  });
});

describe('edges to a subgraph', () => {
  it('attach to the node it holds nearest the other end, and say so', async () => {
    const d = await load(`flowchart LR
  A --> S
  subgraph S
    X --> Y
  end`);
    expect(d.nodes.map((n) => (n as { label?: string }).label).sort()).toEqual(['A', 'X', 'Y']); // no node named S
    const joined = d.connectors.find((c) => c.startShapeId === d.node('A').id)!;
    expect(joined.endShapeId).toBe(d.node('X').id); // left to right: X is the near side
    // A note on how it was converted, not something lost.
    expect(d.warnings.find((w) => w.kind === 'subgraph-edge')).toMatchObject({ count: 1, note: true });
  });

  it('an edge joining a node to the subgraph it is in draws nothing, and is reported as left out', async () => {
    const d = await load(`flowchart TB
  subgraph S
    A
  end
  A --> S`);
    expect(d.connectors).toHaveLength(0);
    expect(d.warnings.find((w) => w.kind === 'subgraph-edge-inside')).toMatchObject({ count: 1 });
    expect(d.warnings.find((w) => w.kind === 'subgraph-edge-inside')?.note).toBeUndefined();
    expect(d.warnings.some((w) => w.kind === 'subgraph-edge')).toBe(false);
  });

  it('join two subgraphs through their nearest nodes', async () => {
    const d = await load(`flowchart TB
  subgraph One
    A --> B
  end
  subgraph Two
    C --> D
  end
  One --> Two`);
    const joined = d.connectors.find((c) => c.startShapeId === d.node('B').id && c.endShapeId === d.node('C').id);
    expect(joined).toBeDefined();
    expect(overlap(d.drawnBoxOf(d.group('One')), d.drawnBoxOf(d.group('Two')))).toBe(false);
  });

  it('an edge to an empty subgraph keeps the plain node it always made', async () => {
    const d = await load(`flowchart TB
  subgraph S
  end
  A --> S`);
    expect(d.groups).toHaveLength(0);
    expect(d.nodes.map((n) => (n as { label?: string }).label).sort()).toEqual(['A', 'S']);
  });
});

describe('direction', () => {
  const spread = (d: Awaited<ReturnType<typeof load>>, labels: string[]) => {
    const xs = labels.map((l) => d.node(l).x);
    const ys = labels.map((l) => d.node(l).y);
    return { across: Math.max(...xs) - Math.min(...xs), down: Math.max(...ys) - Math.min(...ys) };
  };

  it('a subgraph keeps its own direction while no edge crosses its border', async () => {
    const d = await load(`flowchart TB
  subgraph S
    direction LR
    A --> B --> C
  end`);
    const s = spread(d, ['A', 'B', 'C']);
    expect(s.down).toBe(0);
    expect(s.across).toBeGreaterThan(0);
  });

  it('an edge to the subgraph itself keeps it', async () => {
    const d = await load(`flowchart TB
  X --> S
  subgraph S
    direction LR
    A --> B --> C
  end`);
    expect(spread(d, ['A', 'B', 'C']).down).toBe(0);
  });

  it('an edge crossing its border makes it follow the flow around it, as in Mermaid', async () => {
    const d = await load(`flowchart TB
  X --> A
  subgraph S
    direction LR
    A --> B --> C
  end`);
    const s = spread(d, ['A', 'B', 'C']);
    expect(s.across).toBe(0);
    expect(s.down).toBeGreaterThan(0);
  });
});
