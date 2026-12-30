/**
 * Put two changed versions of a stored value together, given what both came from.
 *
 * What only one side changed is taken from that side, down to the items of a
 * list and the fields of an item. Where both changed the same thing, `ours`
 * wins, except that a change beats a removal: what was removed can be removed
 * again, and a lost change can't be made again.
 *
 * Items of a list are told apart by their `id`, or by themselves in a list of
 * names. A list whose items can't be told apart is one value.
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasOwn = Object.prototype.hasOwnProperty;

/** Whether two values are the same as JSON: a missing field and an undefined one are. */
export function isSameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => isSameValue(item, b[i]));
  if (!isRecord(a) || !isRecord(b)) return false;
  // Whole documents are compared at each save, so no maps are made for it.
  return (
    Object.keys(a).every((key) => isSameValue(a[key], b[key])) &&
    Object.keys(b).every((key) => b[key] === undefined || hasOwn.call(a, key))
  );
}

/** The items of a list by what tells them apart, or null if nothing does. */
function itemsOf(list: unknown[]): Map<string, unknown> | null {
  const items = new Map<string, unknown>();
  for (const item of list) {
    const id = isRecord(item) ? item['id'] : item;
    if (typeof id !== 'string' || items.has(id)) return null;
    items.set(id, item);
  }
  return items;
}

type Items = Map<string, unknown>;

function mergeItems(base: Items, theirs: Items, ours: Items): Items {
  const merged: Items = new Map();
  for (const key of new Set([...theirs.keys(), ...ours.keys()])) {
    const value = mergeValue(base.get(key), theirs.get(key), ours.get(key));
    if (value !== undefined) merged.set(key, value);
  }
  return merged;
}

/** Their order, or ours if we changed it, with the other side's additions where they stood. */
function orderOf(base: Items, theirs: Items, ours: Items, kept: Items): string[] {
  const isReordered = !isSameValue(
    [...ours.keys()].filter((id) => base.has(id)),
    [...base.keys()].filter((id) => ours.has(id)),
  );
  const [first, second] = isReordered ? [ours, theirs] : [theirs, ours];
  const order = [...first.keys()].filter((id) => kept.has(id));
  let place = 0;
  for (const id of second.keys()) {
    if (!kept.has(id)) continue;
    const at = order.indexOf(id);
    if (at === -1) order.splice(place, 0, id);
    place = (at === -1 ? place : at) + 1;
  }
  return order;
}

function mergeValue(base: unknown, theirs: unknown, ours: unknown): unknown {
  if (isSameValue(ours, base)) return theirs;
  if (isSameValue(theirs, base)) return ours;
  if (ours === undefined) return theirs;
  if (isRecord(theirs) && isRecord(ours)) {
    const from = isRecord(base) ? base : {};
    return Object.fromEntries(
      mergeItems(new Map(Object.entries(from)), new Map(Object.entries(theirs)), new Map(Object.entries(ours))),
    );
  }
  if (Array.isArray(theirs) && Array.isArray(ours)) {
    const [from, there, here] = [itemsOf(Array.isArray(base) ? base : []), itemsOf(theirs), itemsOf(ours)];
    if (from && there && here) {
      const merged = mergeItems(from, there, here);
      return orderOf(from, there, here, merged).map((id) => merged.get(id));
    }
  }
  return ours;
}

export function mergeChanges<T>(base: T | undefined, theirs: T, ours: T): T {
  return mergeValue(base, theirs, ours) as T;
}
