/**
 * The groups the Layers panel offers under "Add to Group" (DSK-25).
 */
import { describe, it, expect } from 'vitest';
import { groupsToJoin, shapesToMove } from './layerGroups';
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
