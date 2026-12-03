/**
 * Mermaid `stateDiagram` import: states become rounded boxes, `[*]` the
 * activity library's start and end nodes, composite states groups, choices
 * diamonds and forks and joins bars; transitions connectors with their labels.
 * It used to be reported as not supported.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { mermaidAdapter } from './mermaidAdapter';
import type { ConnectorShape, GroupShape, Shape } from '../../Shape';

const EXAMPLE = readFileSync(resolve(process.cwd(), 'src/shapes/import/adapters/__fixtures__/example-state.mermaid'), 'utf8');

type Labelled = Shape & { label?: string; width: number; height: number };

async function load(src: string) {
  const result = await mermaidAdapter.import(src);
  const all = result.shapes as Labelled[];
  const states = all.filter((s) => s.type === 'rectangle');
  const connectors = result.shapes.filter((s): s is ConnectorShape => s.type === 'connector');
  const groups = result.shapes.filter((s): s is GroupShape => s.type === 'group');
  const named = (label: string) => all.find((s) => s.label === label)!;
  const ofType = (type: string) => all.filter((s) => s.type === type);
  const between = (a: string, b: string) => connectors.find((c) => c.startShapeId === a && c.endShapeId === b);
  return { ...result, all, states, connectors, groups, named, ofType, between };
}

describe('the example state diagram', () => {
  it('draws every state, one start, one end, and every transition with its label', async () => {
    const d = await load(EXAMPLE);
    expect(d.states.map((s) => s.label).sort()).toEqual(
      ['Failed', 'Pending', 'Processing', 'Quarantined', 'Ready', 'Reindexing', 'Rejected'],
    );
    expect(d.states.every((s) => (s as { cornerRadius?: number }).cornerRadius! > 0)).toBe(true);
    const [start] = d.ofType('activity-initial');
    const [finish] = d.ofType('activity-final');
    expect(d.ofType('activity-initial')).toHaveLength(1);
    expect(d.ofType('activity-final')).toHaveLength(1);
    expect(d.connectors).toHaveLength(13);
    expect(d.between(start!.id, d.named('Pending').id)?.label).toBe('upload received');
    expect(d.between(d.named('Quarantined').id, d.named('Processing').id)?.label).toBe('approved by reviewer');
    expect(d.between(d.named('Ready').id, finish!.id)?.label).toBe('archived');
    expect(d.between(d.named('Rejected').id, finish!.id)?.label).toBeUndefined();
    expect(d.connectors.every((c) => c.endArrowStyle === 'triangle' && c.startArrowStyle === 'none')).toBe(true);
    expect(d.warnings ?? []).toEqual([]);
    expect(d.libraryDefs?.map((def) => def.type)).toEqual(
      expect.arrayContaining(['activity-initial', 'activity-final', 'activity-fork-join']),
    );
  });

  it('keeps states apart', async () => {
    const d = await load(EXAMPLE);
    const box = (s: Labelled) => ({ minX: s.x - s.width / 2, maxX: s.x + s.width / 2, minY: s.y - s.height / 2, maxY: s.y + s.height / 2 });
    for (const a of d.states)
      for (const b of d.states) {
        if (a === b) continue;
        const [p, q] = [box(a), box(b)];
        expect(p.minX < q.maxX && q.minX < p.maxX && p.minY < q.maxY && q.minY < p.maxY).toBe(false);
      }
  });
});

describe('syntax', () => {
  it('turns a composite state into a group with its own start and end', async () => {
    const d = await load(`stateDiagram-v2
      [*] --> Active
      state Active {
        [*] --> Idle
        Idle --> Busy : job
        Busy --> [*]
      }
      Active --> [*]`);
    expect(d.groups).toHaveLength(1);
    const group = d.groups[0]!;
    expect(group.label).toBe('Active');
    const held = new Set(group.childIds);
    expect(held.has(d.named('Idle').id) && held.has(d.named('Busy').id)).toBe(true);
    // The diagram's start and end, and the composite's own.
    expect(d.ofType('activity-initial')).toHaveLength(2);
    expect(d.ofType('activity-final')).toHaveLength(2);
    expect(d.ofType('activity-initial').filter((s) => held.has(s.id))).toHaveLength(1);
    // Transitions to the composite attach to a state inside it, and the report says so.
    expect(d.warnings?.some((w) => w.note && /composite state/.test(w.detail) && !/subgraph/.test(w.detail))).toBe(true);
  });

  it('treats a state named in a transition before it is opened as the composite', async () => {
    const d = await load(`stateDiagram-v2
      Start --> Outer
      state Outer {
        Inner
      }`);
    expect(d.groups.map((g) => g.label)).toEqual(['Outer']);
    expect(d.states.some((s) => s.label === 'Outer')).toBe(false);
  });

  it('draws a composite with nothing inside as a plain state, and keeps its transitions', async () => {
    const d = await load(`stateDiagram-v2
      state "Archive" as Arch {
      }
      Ready --> Arch : archive`);
    expect(d.groups).toHaveLength(0);
    expect(d.between(d.named('Ready').id, d.named('Archive').id)?.label).toBe('archive');
  });

  it('names a state with `as`, and puts its descriptions under the name', async () => {
    const d = await load(`stateDiagram-v2
      state "Waiting for payment" as wait
      wait : timeout 15 min
      wait : retried twice
      wait --> paid`);
    expect(d.states.map((s) => s.label)).toContain('Waiting for payment\ntimeout 15 min\nretried twice');
  });

  it('draws a choice as a small diamond, and a fork and a join as bars across the flow', async () => {
    const tb = await load(`stateDiagram-v2
      state check <<choice>>
      state split <<fork>>
      state merge <<join>>
      A --> check
      check --> split : ok
      split --> B
      split --> C
      B --> merge
      C --> merge`);
    const [diamond] = tb.ofType('diamond');
    expect([diamond!.width, diamond!.height]).toEqual([36, 36]);
    expect(diamond!.label).toBe('');
    const bars = tb.ofType('activity-fork-join');
    expect(bars).toHaveLength(2);
    expect(bars.every((b) => b.width > b.height)).toBe(true);
    const lr = await load(`stateDiagram-v2
      direction LR
      state split <<fork>>
      A --> split
      split --> B`);
    expect(lr.ofType('activity-fork-join').every((b) => b.height > b.width)).toBe(true);
  });

  it('keeps labels with brackets and bars intact', async () => {
    const d = await load(`stateDiagram-v2
      state "Wait (retry) [x]" as w
      w --> done : retry (max 3) | backoff`);
    expect(d.states.map((s) => s.label)).toContain('Wait (retry) [x]');
    expect(d.connectors[0]!.label).toBe('retry (max 3) | backoff');
  });

  it('reports notes, concurrent regions and lines it does not understand, and draws neither', async () => {
    const d = await load(`stateDiagram-v2
      accTitle: Order states
      hide empty description
      A --> B
      note right of A : a one-line note
      note left of B
        a note
        over two lines
      end note
      state C {
        D
        --
        E
      }
      A ==> B`);
    expect(d.states.map((s) => s.label).sort()).toEqual(['A', 'B', 'D', 'E']);
    const kinds = Object.fromEntries((d.warnings ?? []).map((w) => [w.kind, w.count]));
    expect(kinds).toMatchObject({ 'state-note': 2, 'state-concurrent': 1, 'state-unread': 1 });
  });

  it('applies classDef styles', async () => {
    const d = await load(`stateDiagram-v2
      classDef bad fill:#f00,color:#fff
      A --> B:::bad
      class A bad`);
    expect((d.named('A') as { fill?: string }).fill).toBe('#f00');
    expect((d.named('B') as { fill?: string }).fill).toBe('#f00');
  });

  it('still reports a kind it does not import, such as a Gantt chart', async () => {
    const d = await load('gantt\n  title A plan');
    expect(d.shapes).toHaveLength(0);
    expect(d.warnings?.[0]).toMatchObject({ kind: 'unsupported-diagram' });
    expect(d.warnings?.[0]?.detail).toMatch(/state and sequence diagrams/);
  });
});
