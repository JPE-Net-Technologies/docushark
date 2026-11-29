/**
 * The groups the Layers panel offers under "Add to Group" (DSK-25).
 */
import { describe, it, expect } from 'vitest';
import { groupsHolding, groupsToJoin, layerListKey, planLayerDrop, shapesToMove } from './layerGroups';
import type { GroupShape, RectangleShape, Shape } from '../shapes/Shape';

function rect(id: string): RectangleShape {
  return {
    id, type: 'rectangle', x: 0, y: 0, width: 10, height: 10, rotation: 0, opacity: 1,
    locked: false, visible: true, fill: '#fff', stroke: '#000', strokeWidth: 1, cornerRadius: 0,
  };
}

function group(id: string, childIds: string[]): GroupShape {
  return { ...rect(id), type: 'group', childIds } as unknown as GroupShape;
}

// Top level (bottom → top): a, G1 (b, G2 (c)), G3 ()
const shapes: Record<string, Shape> = {
  a: rect('a'),
  b: rect('b'),
  c: rect('c'),
  G1: group('G1', ['b', 'G2']),
  G2: group('G2', ['c']),
  G3: group('G3', []),
};
const order = ['a', 'G1', 'G3'];

const ids = (moving: string[]) => groupsToJoin(shapes, order, moving).map((g) => `${g.id}@${g.depth}`);

describe('groupsToJoin', () => {
  it('lists every group, top of the stack first, nested ones indented', () => {
    expect(ids(['a'])).toEqual(['G3@0', 'G1@0', 'G2@1']);
  });

  it("leaves out the group a shape is already in", () => {
    expect(ids(['c'])).toEqual(['G3@0', 'G1@0']);
    expect(ids(['b'])).toEqual(['G3@0', 'G2@1']);
  });

  it('keeps a group that only some of the moving shapes are in', () => {
    expect(ids(['b', 'a'])).toEqual(['G3@0', 'G1@0', 'G2@1']);
  });

  it('never offers a group itself or a group inside it', () => {
    expect(ids(['G1'])).toEqual(['G3@0']);
    expect(ids(['G2'])).toEqual(['G3@0']);
  });

  it('offers nothing for shapes that no longer exist', () => {
    expect(groupsToJoin(shapes, order, ['gone'])).toEqual([]);
  });
});

describe('shapesToMove', () => {
  const move = (clicked: string, selected: string[]) => shapesToMove(shapes, order, clicked, new Set(selected));

  it('moves the right-clicked shape alone when it is not part of the selection', () => {
    expect(move('a', ['b', 'c'])).toEqual(['a']);
    expect(move('a', [])).toEqual(['a']);
  });

  it('moves the whole selection when the right-clicked shape is part of it, bottom first', () => {
    expect(move('a', ['c', 'a'])).toEqual(['a', 'c']);
  });

  it('moves a shape with its group, not out of it', () => {
    expect(move('G1', ['G1', 'b', 'c'])).toEqual(['G1']);
  });
});

describe('planLayerDrop', () => {
  // A wider top level for reordering: a, x, y, G1, G3 (bottom to top).
  const more: Record<string, Shape> = { ...shapes, x: rect('x'), y: rect('y') };
  const topOrder = ['a', 'x', 'y', 'G1', 'G3'];
  const plan = (moving: string[], type: 'before' | 'after' | 'into-group', targetId: string, groupId: string | null = null) =>
    planLayerDrop(more, topOrder, moving, { type, targetId, groupId });

  it('places one shape where the single drag did', () => {
    expect(plan(['a'], 'after', 'y')).toEqual({ containerId: null, order: ['x', 'y', 'a', 'G1', 'G3'] });
    expect(plan(['G3'], 'before', 'x')).toEqual({ containerId: null, order: ['a', 'G3', 'x', 'y', 'G1'] });
  });

  it('keeps several shapes together, in their stacking order', () => {
    expect(plan(['a', 'y'], 'after', 'G1')).toEqual({ containerId: null, order: ['x', 'G1', 'a', 'y', 'G3'] });
  });

  it('puts shapes first in a group they are dropped into', () => {
    expect(plan(['a', 'x'], 'into-group', 'G1')).toEqual({ containerId: 'G1', order: ['a', 'x', 'b', 'G2'] });
  });

  it('moves shapes beside a row inside a group, from another container', () => {
    expect(plan(['a'], 'after', 'b', 'G1')).toEqual({ containerId: 'G1', order: ['b', 'a', 'G2'] });
  });

  it('refuses a drop onto a moving shape, or a group into itself or a group inside it', () => {
    expect(plan(['a', 'x'], 'before', 'x')).toBeNull();
    expect(plan(['G1'], 'into-group', 'G1')).toBeNull();
    expect(plan(['G1'], 'into-group', 'G2')).toBeNull();
    expect(plan(['G1'], 'before', 'c', 'G2')).toBeNull();
  });

  it('refuses a drop into something that is not a group', () => {
    expect(plan(['a'], 'into-group', 'x')).toBeNull();
  });
});

describe('groupsHolding', () => {
  it('climbs from each shape to the top-level group that holds it', () => {
    expect(groupsHolding(shapes, ['c']).sort()).toEqual(['G1', 'G2']);
    expect(groupsHolding(shapes, ['b'])).toEqual(['G1']);
    expect(groupsHolding(shapes, ['b', 'c']).sort()).toEqual(['G1', 'G2']);
  });

  it('holds nothing for top-level shapes and unknown ids', () => {
    expect(groupsHolding(shapes, ['a', 'G1', 'G3', 'missing'])).toEqual([]);
  });

  it('stops on a malformed cycle', () => {
    const looped: Record<string, Shape> = { X: group('X', ['Y']), Y: group('Y', ['X', 'z']), z: rect('z') };
    expect(groupsHolding(looped, ['z']).sort()).toEqual(['X', 'Y']);
  });
});

describe('layerListKey', () => {
  const key = (next: Record<string, Shape>, nextOrder = order) => layerListKey(next, nextOrder);
  const base = key(shapes);
  const edit = (id: string, patch: Record<string, unknown>) => ({ ...shapes, [id]: { ...shapes[id]!, ...patch } as Shape });

  it('ignores what the list doesn’t draw: moving, sizing, turning, styling', () => {
    expect(key(edit('a', { x: 40, y: -3, width: 99, height: 5, rotation: 30, fill: '#f00', opacity: 0.5 }))).toBe(base);
  });

  it('changes with what the rows show and what views match on', () => {
    for (const [id, patch] of [
      ['a', { visible: false }],
      ['a', { locked: true }],
      ['a', { label: 'Start' }],
      ['a', { text: 'Note' }],
      ['a', { type: 'ellipse' }],
      ['G1', { name: 'Header' }],
      ['G1', { layerColor: '#22c55e' }],
      ['G1', { childIds: ['G2', 'b'] }],
    ] as const) {
      expect(key(edit(id, patch)), `${id} ${JSON.stringify(patch)}`).not.toBe(base);
    }
  });

  it('changes with the order and with shapes added or removed', () => {
    expect(key(shapes, ['G1', 'a', 'G3'])).not.toBe(base);
    expect(key({ ...shapes, d: rect('d') })).not.toBe(base);
    const { c: _c, ...withoutC } = shapes;
    expect(key(withoutC)).not.toBe(base);
  });
});
