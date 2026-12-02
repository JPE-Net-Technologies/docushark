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
