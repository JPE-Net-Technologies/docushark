/**
 * Two Mermaid import details found converting the docs site's diagrams:
 * a long label was cut off, because a node's width is capped but its height
 * counted only the label's own lines, not the lines they wrap into; and edge
 * arrowheads went at the end whatever the edge said (`<--` points at its start,
 * `<-->` at both ends).
 */
import { describe, expect, it } from 'vitest';
import { mermaidAdapter } from './mermaidAdapter';
import { resolveArrowStyle, type ConnectorShape, type Shape } from '../../Shape';

const shapesOf = async (src: string) => (await mermaidAdapter.import(src)).shapes;
const node = (shapes: Shape[], label: string) =>
  shapes.find((s) => (s as { label?: string }).label === label) as Shape & { width: number; height: number };

describe('a long label has room for the lines it wraps into', () => {
  it('a line wider than the box wraps, and the box is tall enough for it', async () => {
    const label = 'Camera, Renderer, InputHandler, ToolManager, SpatialIndex, HitTester';
    const shapes = await shapesOf(`flowchart TB\n  A["${label}"]`);
    const box = node(shapes, label);
    const perLine = Math.floor((box.width - 32) / 8); // the importer's own estimate
    const lines = Math.ceil(label.length / perLine);
    expect(lines).toBeGreaterThan(1);
    expect(box.height).toBeGreaterThanOrEqual(lines * 22 + 24);
  });

  it('a short label keeps its size', async () => {
    const shapes = await shapesOf('flowchart TB\n  A["Short"]');
    expect(node(shapes, 'Short').height).toBe(48);
  });

  it('counts every line of a multi-line label', async () => {
    const shapes = await shapesOf('flowchart TB\n  A["one<br/>two<br/>three"]');
    expect(node(shapes, 'one\ntwo\nthree').height).toBe(3 * 22 + 24);
  });
});

describe('arrowheads go where the edge points', () => {
  it.each([
    ['A --> B', false, true],
    ['A <-- B', true, false],
    ['A <--> B', true, true],
    ['A --- B', false, false],
    ['A -.-> B', false, true],
    ['A <==> B', true, true],
  ])('%s', async (edge, start, end) => {
    const shapes = await shapesOf(`flowchart LR\n  ${edge}`);
    const c = shapes.find((s) => s.type === 'connector') as ConnectorShape;
    // What's drawn, and the flags kept in step with it.
    expect([resolveArrowStyle(c, 'start'), resolveArrowStyle(c, 'end')]).toEqual([start ? 'triangle' : 'none', end ? 'triangle' : 'none']);
    expect([c.startArrow, c.endArrow]).toEqual([start, end]);
  });
});

/**
 * Circle and cross ends (`--o`, `--x`, `o--o`, `x--x`): the importer read `--`
 * and then took the `o` or `x` for a node, so `A --o B` made a node named "o"
 * and left B unjoined. They're edge ends; connectors have no circle or cross
 * heads, so they're drawn plain, and the import report says so.
 */
describe('circle and cross edge ends', () => {
  const imported = async (src: string) => mermaidAdapter.import(src);
  const labels = (shapes: Shape[]) =>
    shapes.filter((s) => s.type !== 'connector').map((s) => (s as { label?: string }).label).sort();

  it.each(['A --o B', 'A --x B', 'A o--o B', 'A x--x B'])('%s joins A and B, with no extra node', async (edge) => {
    const { shapes, warnings } = await imported(`flowchart LR\n  ${edge}`);
    expect(labels(shapes)).toEqual(['A', 'B']);
    const c = shapes.find((s) => s.type === 'connector') as ConnectorShape;
    expect([c.startShapeId, c.endShapeId]).toEqual([shapes[0]!.id, shapes[1]!.id]);
    expect([resolveArrowStyle(c, 'start'), resolveArrowStyle(c, 'end')]).toEqual(['none', 'none']);
    const ends = edge.startsWith('A o') || edge.startsWith('A x') ? 2 : 1;
    expect(warnings?.find((w) => w.kind === 'edge-end')).toMatchObject({ count: ends, note: true });
  });

  it('a node whose name starts with o or x after a plain edge stays a node', async () => {
    const { shapes, warnings } = await imported('flowchart LR\n  A --- oNode\n  B --> xRay');
    expect(labels(shapes)).toEqual(['A', 'B', 'oNode', 'xRay']);
    expect(shapes.filter((s) => s.type === 'connector')).toHaveLength(2);
    expect(warnings?.some((w) => w.kind === 'edge-end')).toBe(false);
  });

  it('a chain keeps its edges', async () => {
    const { shapes } = await imported('flowchart LR\n  A --> B --o C');
    expect(labels(shapes)).toEqual(['A', 'B', 'C']);
    expect(shapes.filter((s) => s.type === 'connector')).toHaveLength(2);
  });
});
