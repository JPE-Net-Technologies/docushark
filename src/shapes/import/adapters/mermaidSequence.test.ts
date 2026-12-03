/**
 * Mermaid `sequenceDiagram` import: participants become lifelines, messages
 * sequence connectors at their own rows (anchors named by their height down
 * the lifeline, or on an activation bar's edge), activations bars, notes UML
 * notes and fragments frames. It used to be reported as not supported.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { mermaidAdapter } from './mermaidAdapter';
import { shapeRegistry } from '../../ShapeRegistry';
import { createLibraryShapeHandler } from '../../library/LibraryShapeHandler';
import { sequenceDiagramShapes } from '../../library/sequenceDiagramShapes';
import { umlClassShapes } from '../../library/umlClassShapes';
import { getConnectorEndPoint, getConnectorStartPoint } from '../../Connector';
import { measureFontText } from '../../label/fontMeasure';
import type { ConnectorShape, LibraryShape, Shape } from '../../Shape';

for (const d of [...sequenceDiagramShapes, ...umlClassShapes]) {
  if (!shapeRegistry.hasHandler(d.type)) shapeRegistry.register(d.type, createLibraryShapeHandler(d), d.metadata);
}

const EXAMPLE = readFileSync(resolve(process.cwd(), 'src/shapes/import/adapters/__fixtures__/example-sequence.mermaid'), 'utf8');

async function load(src: string) {
  const result = await mermaidAdapter.import(src);
  const byId = Object.fromEntries(result.shapes.map((s) => [s.id, s])) as Record<string, Shape>;
  const lifelines = result.shapes.filter((s): s is LibraryShape => s.type === 'seq-lifeline');
  const bars = result.shapes.filter((s): s is LibraryShape => s.type === 'seq-activation');
  const notes = result.shapes.filter((s): s is LibraryShape => s.type === 'uml-note');
  const fragments = result.shapes.filter((s): s is LibraryShape => s.type === 'seq-fragment');
  const messages = result.shapes.filter((s): s is ConnectorShape => s.type === 'connector');
  const lifeline = (name: string) => lifelines.find((l) => l.label === name)!;
  const message = (label: string) => messages.find((m) => m.label === label)!;
  /** Where a message starts and ends, as the editor resolves its anchors. */
  const ends = (m: ConnectorShape) => ({ start: getConnectorStartPoint(m, byId), end: getConnectorEndPoint(m, byId) });
  /** The lifeline a message end is on, through its activation bar if it meets one. */
  const on = (id: string | null) => {
    const shape = byId[id!]!;
    if (shape.type === 'seq-lifeline') return (shape as LibraryShape).label;
    return lifelines.find((l) => Math.abs(l.x - shape.x) < 1)!.label;
  };
  return { ...result, byId, lifelines, bars, notes, fragments, messages, lifeline, message, ends, on };
}

describe('the example sequence diagram', () => {
  it('draws the participants side by side in order, the user as an actor', async () => {
    const d = await load(EXAMPLE);
    expect([...d.lifelines].sort((a, b) => a.x - b.x).map((l) => l.label)).toEqual([
      'User',
      'DocuShark API',
      'Processing Queue',
      'Worker',
      'Database',
    ]);
    expect((d.lifeline('User').customProperties as { headType?: string }).headType).toBe('actor');
    expect(d.warnings).toEqual([]);
  });

  it('draws every message at its own row, in order, between the right participants', async () => {
    const d = await load(EXAMPLE);
    expect(d.messages).toHaveLength(13);
    const ys = d.messages.map((m) => d.ends(m).start.y);
    expect([...ys].sort((a, b) => a - b)).toEqual(ys);
    for (const m of d.messages) {
      const { start, end } = d.ends(m);
      if (m.startShapeId === m.endShapeId) {
        expect(end.y).toBeGreaterThan(start.y);
      } else {
        expect(end.y).toBeCloseTo(start.y, 6);
      }
    }
    expect([d.on(d.message('Enqueue job').startShapeId), d.on(d.message('Enqueue job').endShapeId)]).toEqual([
      'DocuShark API',
      'Processing Queue',
    ]);
    expect([d.on(d.message('status: ready').startShapeId), d.on(d.message('status: ready').endShapeId)]).toEqual([
      'Database',
      'DocuShark API',
    ]);
  });

  it("draws Mermaid's arrows: a call's filled head, a reply dashed", async () => {
    const d = await load(EXAMPLE);
    expect(d.message('Enqueue job')).toMatchObject({ endSequenceMarker: 'sync', lineStyle: 'solid', endArrowStyle: 'none' });
    expect(d.message('202 Accepted (job_id)')).toMatchObject({ endSequenceMarker: 'reply', lineStyle: 'dashed' });
  });

  it("puts the worker's activation bar from the job it's given to its last message, and its messages on the bar's edge", async () => {
    const d = await load(EXAMPLE);
    expect(d.bars).toHaveLength(1);
    const bar = d.bars[0]!;
    expect(bar.x).toBe(d.lifeline('Worker').x);
    const dispatch = d.ends(d.message('Dispatch job'));
    const last = d.ends(d.message('Update status: ready'));
    expect(dispatch.end.y).toBeCloseTo(bar.y - bar.height / 2, 6);
    expect(last.start.y).toBeCloseTo(bar.y + bar.height / 2, 6);
    // Arriving on the bar's left edge, leaving from its right edge.
    expect(dispatch.end.x).toBeCloseTo(bar.x - bar.width / 2, 6);
    expect(last.start.x).toBeCloseTo(bar.x + bar.width / 2, 6);
  });
});

describe('syntax', () => {
  it("draws each of Mermaid's arrows", async () => {
    const d = await load(`sequenceDiagram
      A->>B: call
      A-->>B: reply
      A-)B: async
      A--)B: async reply
      A-xB: lost
      A->B: plain
      A-->B: dotted
      A<<->>B: both ways`);
    const marks = Object.fromEntries(d.messages.map((m) => [m.label, [m.startSequenceMarker, m.endSequenceMarker, m.lineStyle]]));
    expect(marks).toEqual({
      call: ['none', 'sync', 'solid'],
      reply: ['none', 'reply', 'dashed'],
      async: ['none', 'async', 'solid'],
      'async reply': ['none', 'async', 'dashed'],
      lost: ['none', 'destroy', 'solid'],
      plain: ['none', 'none', 'solid'],
      dotted: ['none', 'none', 'dashed'],
      'both ways': ['sync', 'sync', 'solid'],
    });
    expect(d.messages.every((m) => m.startArrowStyle === 'none' && m.endArrowStyle === 'none')).toBe(true);
  });

  it('takes participants in the order they first appear, with their aliases', async () => {
    const d = await load(`sequenceDiagram
      Bob->>Alice: hi
      participant C as Carol
      Alice->>C: hey`);
    expect([...d.lifelines].sort((a, b) => a.x - b.x).map((l) => l.label)).toEqual(['Bob', 'Alice', 'Carol']);
  });

  it('activates with + and deactivates with -, nesting a second bar', async () => {
    const d = await load(`sequenceDiagram
      A->>+B: first
      A->>+B: second
      B-->>-A: done second
      B-->>-A: done first`);
    expect(d.bars.map((b) => (b.customProperties as { nestLevel?: number }).nestLevel).sort()).toEqual([0, 1]);
    const inner = d.bars.find((b) => (b.customProperties as { nestLevel?: number }).nestLevel === 1)!;
    // The second call ends on the inner bar's left edge, shifted right by its nesting.
    expect(d.ends(d.message('second')).end.x).toBeCloseTo(inner.x - inner.width / 2 + 4, 6);
    expect(d.message('second').endShapeId).toBe(inner.id);
  });

  it('loops a message to itself to the right, its label beside the loop', async () => {
    const d = await load('sequenceDiagram\n  A->>A: think');
    const m = d.message('think');
    expect(m.startShapeId).toBe(m.endShapeId);
    expect(m.selfMessageWidth).toBeGreaterThan(0);
    // The label's point is on the loop's far side; its left edge sits just right of it.
    expect(m.labelOffsetX! - measureFontText('think', '12px sans-serif') / 2).toBeGreaterThanOrEqual(8);
    expect(m.labelOffsetY).toBeUndefined();
  });

  it('keeps a message to itself on one shape when it is the last thing an activation does', async () => {
    const d = await load(`sequenceDiagram
      A->>B: start
      activate B
      B->>B: work
      deactivate B`);
    const work = d.message('work');
    expect(work.startShapeId).toBe(work.endShapeId);
    expect(d.byId[work.startShapeId!]!.type).toBe('seq-activation');
    const bar = d.bars[0]!;
    // The bar runs on until the loop comes back to it.
    expect(d.ends(work).end.y).toBeLessThanOrEqual(bar.y + bar.height / 2 + 1e-6);
  });

  it('puts notes beside and over their participants', async () => {
    const d = await load(`sequenceDiagram
      participant A
      participant B
      Note right of A: right
      Note left of B: left
      Note over A,B: across both`);
    const [a, b] = [d.lifeline('A'), d.lifeline('B')];
    const note = (label: string) => d.notes.find((n) => n.label === label)!;
    expect(note('right').x - note('right').width / 2).toBeGreaterThan(a.x);
    expect(note('left').x + note('left').width / 2).toBeLessThan(b.x);
    expect(note('across both').x - note('across both').width / 2).toBeLessThan(a.x);
    expect(note('across both').x + note('across both').width / 2).toBeGreaterThan(b.x);
  });

  it('frames a loop, and splits an alt between the messages its else separates', async () => {
    const d = await load(`sequenceDiagram
      A->>B: before
      loop every minute
        A->>B: poll
      end
      alt is ready
        B->>A: data
      else not ready
        B->>A: wait
      end`);
    const loop = d.fragments.find((f) => (f.customProperties as { fragmentType?: string }).fragmentType === 'loop')!;
    expect(loop.customProperties).toMatchObject({ guardCondition: 'every minute' });
    const poll = d.ends(d.message('poll')).start.y;
    expect(poll).toBeGreaterThan(loop.y - loop.height / 2);
    expect(poll).toBeLessThan(loop.y + loop.height / 2);
    expect(d.ends(d.message('before')).start.y).toBeLessThan(loop.y - loop.height / 2);

    const alt = d.fragments.find((f) => (f.customProperties as { fragmentType?: string }).fragmentType === 'alt')!;
    const { operands } = alt.customProperties as { operands: Array<{ condition?: string; offset?: number }> };
    expect(operands).toHaveLength(1);
    expect(operands[0]!.condition).toBe('not ready');
    const divider = alt.y - alt.height / 2 + operands[0]!.offset!;
    expect(divider).toBeGreaterThan(d.ends(d.message('data')).start.y);
    expect(divider).toBeLessThan(d.ends(d.message('wait')).start.y);
  });

  it('numbers the messages with autonumber', async () => {
    const d = await load('sequenceDiagram\n  autonumber\n  A->>B: one\n  B->>A: two');
    expect(d.messages.map((m) => m.messageNumber)).toEqual(['1', '2']);
  });

  it('reports what it does not draw', async () => {
    const d = await load(`sequenceDiagram
      title Not drawn, not reported
      box Aqua Group
        participant A
      end
      rect rgb(200, 200, 255)
        A->>B: inside
      end
      create participant C
      A->>C: make
      destroy C
      A~>B: not an arrow`);
    const kinds = Object.fromEntries((d.warnings ?? []).map((w) => [w.kind, w.count]));
    expect(kinds).toEqual({ 'sequence-box': 1, 'sequence-rect': 1, 'sequence-lifecycle': 2, 'sequence-unread': 1 });
    expect(d.messages.map((m) => m.label)).toEqual(['inside', 'make']);
  });
});
