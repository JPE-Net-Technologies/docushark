import { describe, expect, it } from 'vitest';
import { isSameValue, mergeChanges } from './mergeChanges';

const item = (id: string, name = id) => ({ id, name });

describe('mergeChanges', () => {
  it('takes what only one side changed', () => {
    const base = { a: 1, b: [item('x')] };
    const changed = { a: 2, b: [item('x'), item('y')] };
    expect(mergeChanges(base, changed, base)).toBe(changed);
    expect(mergeChanges(base, base, changed)).toBe(changed);
  });

  it('keeps what both sides added, by key and in a list', () => {
    expect(mergeChanges({ a: 1 }, { a: 1, b: 2 }, { a: 1, c: 3 })).toEqual({ a: 1, b: 2, c: 3 });
    expect(mergeChanges([item('x')], [item('x'), item('t')], [item('x'), item('o')])).toEqual([item('x'), item('o'), item('t')]);
    expect(mergeChanges(undefined, { list: [item('t')] }, { list: [item('o')] })).toEqual({ list: [item('o'), item('t')] });
  });

  it('removes what one side removed and the other left as it was', () => {
    expect(mergeChanges({ a: 1, b: 2 }, { b: 2, t: 1 }, { a: 1, b: 2, o: 1 })).toEqual({ b: 2, t: 1, o: 1 });
    expect(mergeChanges([item('x'), item('y')], [item('x'), item('y'), item('t')], [item('y')])).toEqual([item('y'), item('t')]);
  });

  it('keeps a change to what the other side removed', () => {
    expect(mergeChanges({ a: { n: 1 } }, { t: 1 }, { a: { n: 2 } })).toEqual({ a: { n: 2 }, t: 1 });
    expect(mergeChanges({ a: { n: 1 } }, { a: { n: 2 } }, { o: 1 })).toEqual({ a: { n: 2 }, o: 1 });
  });

  it('puts changes to different fields of one item together, and lets ours win in the same one', () => {
    const base = [{ id: 'x', name: 'Old', colour: 'red', at: 1 }];
    const theirs = [{ id: 'x', name: 'Theirs', colour: 'red', at: 2 }];
    const ours = [{ id: 'x', name: 'Old', colour: 'blue', at: 3 }];
    expect(mergeChanges(base, theirs, ours)).toEqual([{ id: 'x', name: 'Theirs', colour: 'blue', at: 3 }]);
  });

  it('keeps names in their places: the latest first stays first', () => {
    expect(mergeChanges(['b', 'a'], ['t', 'b', 'a'], ['o', 'b', 'a'])).toEqual(['o', 't', 'b', 'a']);
    // Ours is another order: theirs still comes after the one it was added to.
    expect(mergeChanges(['a', 'b'], ['a', 'b', 't'], ['b', 'a'])).toEqual(['b', 't', 'a']);
  });

  it('takes ours whole where the items can’t be told apart', () => {
    expect(mergeChanges([1], [1, 2], [1, 3])).toEqual([1, 3]);
    expect(mergeChanges(['a'], ['a', 'a'], ['a', 'b'])).toEqual(['a', 'b']);
    expect(mergeChanges<unknown>({ a: 1 }, [item('t')], { a: 2 })).toEqual({ a: 2 });
  });

  it('takes ours whole where two items have the same id', () => {
    const [a, b] = [{ id: 'a', n: 1 }, { id: 'a', n: 2 }];
    expect(mergeChanges([a], [a, { id: 'c' }], [a, b])).toEqual([a, b]);
  });

  it('isn’t confused by a key that every object has', () => {
    expect(mergeChanges<object>({}, { constructor: 1 }, { toString: 2 })).toEqual({ constructor: 1, toString: 2 });
    expect(Object.keys(mergeChanges<object>({ constructor: 1 }, {}, { constructor: 1, o: 1 }))).toEqual(['o']);
  });

  it('loses no change, whatever both sides do', () => {
    let seed = 20261229;
    const random = (below: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % below;
    };
    type Item = ReturnType<typeof item>;
    const edited = (list: Item[], side: string) => {
      const [next, added, changed, removed] = [[...list], new Set<string>(), new Map<string, string>(), new Set<string>()];
      for (let i = 0; i < 1 + random(4); i++) {
        const at = random(next.length || 1);
        const what = random(3);
        if (what === 0 || !next[at]) {
          const id = `${side}${i}`;
          next.splice(at, 0, item(id));
          added.add(id);
        } else if (what === 1) {
          next[at] = item(next[at].id, `${side}-${i}`);
          changed.set(next[at].id, next[at].name);
        } else {
          removed.add(next.splice(at, 1)[0]!.id);
        }
      }
      return { next, added, changed, removed };
    };
    for (let round = 0; round < 500; round++) {
      const base = Array.from({ length: random(6) }, (_, i) => item(`base${i}`));
      const [theirs, ours] = [edited(base, 't'), edited(base, 'o')];
      const merged = mergeChanges(base, theirs.next, ours.next);
      const names = new Map(merged.map(({ id, name }) => [id, name]));
      expect(names.size).toBe(merged.length);
      for (const side of [theirs, ours]) {
        const other = side === ours ? theirs : ours;
        for (const { id, name } of side.next) {
          // Everything a side has is there, unless the other removed it and this one left it alone.
          if (!names.has(id)) expect([other.removed.has(id), side.changed.has(id), side.added.has(id)]).toEqual([true, false, false]);
          if (side === ours && side.changed.has(id)) expect(names.get(id)).toBe(name);
          if (side === theirs && side.changed.has(id) && !other.changed.has(id)) expect(names.get(id)).toBe(name);
        }
        for (const id of side.removed) if (!other.changed.has(id)) expect(names.has(id)).toBe(false);
      }
    }
  });
});

describe('isSameValue', () => {
  it('goes by content, and takes a missing field for an undefined one', () => {
    expect(isSameValue({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBe(true);
    expect(isSameValue({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(isSameValue({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(isSameValue([1, 2], [2, 1])).toBe(false);
    expect(isSameValue([], {})).toBe(false);
    expect(isSameValue(null, {})).toBe(false);
  });
});
