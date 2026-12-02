/**
 * The cluster layout (DSK-98) gives a cluster the room its group draws: its
 * box, its padding all round, and its label band on top. The level above
 * places that whole footprint, so the label never runs into what's above.
 */
import { describe, expect, it } from 'vitest';
import { layoutClusters } from './layoutClusters';

const PADDING = 16;
const LABEL_BAND = 24;
const RANK_GAP = 72; // layoutGraph's default

describe('layoutClusters', () => {
  it('a cluster below a node starts a full rank gap under it, counting its label band', () => {
    const { positions, boxes } = layoutClusters(
      { id: 'root', nodes: ['X'], clusters: [{ id: 'S', nodes: ['A'], clusters: [] }] },
      [
        { id: 'X', width: 100, height: 40 },
        { id: 'A', width: 100, height: 40 },
      ],
      [{ from: 'X', to: 'A' }],
      'TB',
      { padding: PADDING, labelBand: LABEL_BAND },
    );
    const x = positions.get('X')!;
    const s = boxes.get('S')!;
    const drawnTop = s.cy - s.height / 2 - s.padding - LABEL_BAND;
    expect(drawnTop - (x.y + 20)).toBeCloseTo(RANK_GAP, 6);
    // The box is the node it holds.
    const a = positions.get('A')!;
    expect([s.cx, s.cy, s.width, s.height]).toEqual([a.x, a.y, 100, 40]);
  });

  it('a cluster above a node leaves a full rank gap under its padded box', () => {
    const { positions, boxes } = layoutClusters(
      { id: 'root', nodes: ['X'], clusters: [{ id: 'S', nodes: ['A'], clusters: [] }] },
      [
        { id: 'X', width: 100, height: 40 },
        { id: 'A', width: 100, height: 40 },
      ],
      [{ from: 'A', to: 'X' }],
      'TB',
      { padding: PADDING, labelBand: LABEL_BAND },
    );
    const x = positions.get('X')!;
    const s = boxes.get('S')!;
    const drawnBottom = s.cy + s.height / 2 + s.padding;
    expect(x.y - 20 - drawnBottom).toBeCloseTo(RANK_GAP, 6);
  });

  it('a long label widens the room a cluster takes', () => {
    const narrow = layoutClusters(
      { id: 'root', nodes: [], clusters: [{ id: 'S', nodes: ['A'], clusters: [] }, { id: 'T', nodes: ['B'], clusters: [] }] },
      [
        { id: 'A', width: 60, height: 40 },
        { id: 'B', width: 60, height: 40 },
      ],
      [],
      'TB',
    );
    const wide = layoutClusters(
      { id: 'root', nodes: [], clusters: [{ id: 'S', labelWidth: 400, nodes: ['A'], clusters: [] }, { id: 'T', nodes: ['B'], clusters: [] }] },
      [
        { id: 'A', width: 60, height: 40 },
        { id: 'B', width: 60, height: 40 },
      ],
      [],
      'TB',
    );
    const gap = (l: ReturnType<typeof layoutClusters>) => Math.abs(l.boxes.get('T')!.cx - l.boxes.get('S')!.cx);
    expect(gap(wide)).toBeGreaterThan(gap(narrow) + 100);
  });
});
