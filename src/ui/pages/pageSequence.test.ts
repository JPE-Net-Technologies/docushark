/**
 * The one sequence the page bar steps through and the Pages sheet lists
 * (DSK-261): writing pages, then diagrams, without pages waiting out a delete.
 */
import { describe, expect, it } from 'vitest';
import { buildPageSequence, indexInSequence } from './pageSequence';

describe('the page sequence', () => {
  it('runs through the writing pages, then the diagrams', () => {
    expect(buildPageSequence(['w1', 'w2'], ['d1'], new Set())).toEqual([
      { kind: 'prose', id: 'w1' },
      { kind: 'prose', id: 'w2' },
      { kind: 'canvas', id: 'd1' },
    ]);
  });

  it('leaves out a page waiting out its Undo', () => {
    const sequence = buildPageSequence(['w1', 'w2'], ['d1', 'd2'], new Set(['w2', 'd1']));
    expect(sequence.map((p) => p.id)).toEqual(['w1', 'd2']);
  });

  it('finds a page by kind and id', () => {
    // A writing page and a diagram can share an id: the kind tells them apart.
    const sequence = buildPageSequence(['same'], ['same'], new Set());
    expect(indexInSequence(sequence, { kind: 'canvas', id: 'same' })).toBe(1);
    expect(indexInSequence(sequence, { kind: 'prose', id: 'missing' })).toBe(-1);
    expect(indexInSequence(sequence, null)).toBe(-1);
  });
});
