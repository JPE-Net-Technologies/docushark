/**
 * The groups the Layers panel offers under "Add to Group" (DSK-25).
 */
import { describe, it, expect } from 'vitest';
import { groupsToJoin, planLayerDrop, shapesToMove } from './layerGroups';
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
  // A wider top level for reordering: a, x, y, G1, G3 (bottom to top), which
  // the list shows front first: G3, G1, y, x, a.
  const more: Record<string, Shape> = { ...shapes, x: rect('x'), y: rect('y') };
  const topOrder = ['a', 'x', 'y', 'G1', 'G3'];
  const plan = (moving: string[], type: 'above' | 'below' | 'into-group', targetId: string, groupId: string | null = null) =>
    planLayerDrop(more, topOrder, moving, { type, targetId, groupId });
  /** The list's order, front first, for an order bottom first. */
  const listed = (order: string[]) => [...order].reverse();

  it('puts a shape directly above or below the row, where the line shows (DSK-295)', () => {
    // Above y: in front of it.
    expect(plan(['a'], 'above', 'y')).toEqual({ containerId: null, order: ['x', 'y', 'a', 'G1', 'G3'] });
    expect(listed(plan(['a'], 'above', 'y')!.order)).toEqual(['G3', 'G1', 'a', 'y', 'x']);
    // Below x: behind it.
    expect(listed(plan(['G3'], 'below', 'x')!.order)).toEqual(['G1', 'y', 'x', 'G3', 'a']);
  });

  it('moves a row down onto the next one’s lower half, and to the top above the first', () => {
    // These two left the order as it was, or put the row on the far side of the line.
    expect(listed(plan(['G3'], 'below', 'G1')!.order)).toEqual(['G1', 'G3', 'y', 'x', 'a']);
    expect(listed(plan(['a'], 'above', 'G3')!.order)).toEqual(['a', 'G3', 'G1', 'y', 'x']);
  });

  it('keeps several shapes together, in their stacking order', () => {
    expect(listed(plan(['a', 'y'], 'above', 'G1')!.order)).toEqual(['G3', 'y', 'a', 'G1', 'x']);
  });

  it('puts shapes in front in a group they are dropped into, as Add to Group does', () => {
    expect(plan(['a', 'x'], 'into-group', 'G1')).toEqual({ containerId: 'G1', order: ['b', 'G2', 'a', 'x'] });
  });

  it('moves shapes beside a row inside a group, from another container', () => {
    // G1 holds b, G2 (bottom to top), listed G2, b.
    expect(listed(plan(['a'], 'below', 'b', 'G1')!.order)).toEqual(['G2', 'b', 'a']);
    expect(listed(plan(['a'], 'above', 'b', 'G1')!.order)).toEqual(['G2', 'a', 'b']);
  });

  it('refuses a drop onto a moving shape, or a group into itself or a group inside it', () => {
    expect(plan(['a', 'x'], 'below', 'x')).toBeNull();
    expect(plan(['G1'], 'into-group', 'G1')).toBeNull();
    expect(plan(['G1'], 'into-group', 'G2')).toBeNull();
    expect(plan(['G1'], 'below', 'c', 'G2')).toBeNull();
  });

  it('refuses a drop into something that is not a group', () => {
    expect(plan(['a'], 'into-group', 'x')).toBeNull();
  });
});
