/** Notes from two copies of a document, put together: whiteboard notes don't sync. */
import { describe, expect, it } from 'vitest';
import {
  bringsBackNotes,
  createNote,
  MAX_DELETED_NOTES,
  mergeNotes,
  noteKey,
  type LegacyWhiteboardSnapshot,
  type WhiteboardNote,
  type WhiteboardState,
} from './Whiteboard';

const note = (id: string, modifiedAt: number, extra: Partial<WhiteboardNote> = {}): WhiteboardNote => ({ ...createNote(id, 0, 0), content: `${id} at ${modifiedAt}`, createdAt: 1, modifiedAt, ...extra });
/** Boards by id, each with its notes. */
const boards = (all: Record<string, WhiteboardNote[]>, deletedNotes?: Record<string, number>): WhiteboardState => ({
  boards: Object.fromEntries(
    Object.entries(all).map(([id, notes]) => [id, { id, name: `Board ${id}`, createdAt: 1, notes: Object.fromEntries(notes.map((n) => [n.id, n])), noteOrder: notes.map((n) => n.id) }]),
  ),
  boardOrder: Object.keys(all),
  activeBoardId: Object.keys(all)[0] ?? null,
  isVisible: false,
  ...(deletedNotes && { deletedNotes }),
});
/** What each board shows, in its order. */
const shown = (state: WhiteboardState | undefined) =>
  state?.boardOrder.map((id) => [id, ...state.boards[id]!.noteOrder.map((n) => state.boards[id]!.notes[n]!.content)]);
/** Two copies put together, each in turn the one on this device. */
const eitherWay = (one: WhiteboardState, other: WhiteboardState) => [mergeNotes(one, other)!, mergeNotes(other, one)!];

describe('mergeNotes', () => {
  it('keeps this device’s notes and boards first, and adds the rest', () => {
    const merged = mergeNotes(boards({ a: [note('1', 1), note('3', 1)], c: [note('4', 1)] }), boards({ b: [], a: [note('2', 1), note('1', 1)] }));
    expect(shown(merged)).toEqual([['b'], ['a', '2 at 1', '1 at 1', '3 at 1'], ['c', '4 at 1']]);
    expect(merged).toMatchObject({ activeBoardId: 'b', boards: { c: { name: 'Board c' } } });
    // Nothing was deleted, and nothing is said about it.
    expect(merged).not.toHaveProperty('deletedNotes');
  });

  it('keeps the note that was changed last, and this device’s when neither was', () => {
    const merged = mergeNotes(
      boards({ a: [note('1', 9), note('2', 1), note('3', 5, { zIndex: 1 })] }),
      boards({ a: [note('1', 1), note('2', 9), note('3', 5, { zIndex: 7 })] }),
    );
    expect(shown(merged)).toEqual([['a', '1 at 9', '2 at 9', '3 at 5']]);
    expect(merged!.boards['a']!.notes['3']!.zIndex).toBe(7);
  });

  it('leaves out what was deleted here, on the board it was deleted from, and a board with nothing left', () => {
    // A duplicated board's notes have the ids of the first's.
    const theirs = boards({ a: [note('1', 9)], copy: [note('1', 1)], gone: [note('2', 1)], empty: [] });
    const deleted = { [noteKey('a', '1')]: 10, [noteKey('gone', '2')]: 10 };
    const merged = mergeNotes(theirs, boards({ a: [], copy: [] }, deleted));
    expect(shown(merged)).toEqual([['a'], ['copy', '1 at 1']]);
    expect(merged!.deletedNotes).toEqual(deleted);
  });

  it('reads the format with one board in either copy', () => {
    const old = (n: WhiteboardNote) => ({ notes: { [n.id]: n }, noteOrder: [n.id] }) as LegacyWhiteboardSnapshot as unknown as WhiteboardState;
    expect(shown(mergeNotes(old(note('1', 1)), old(note('2', 1))))).toEqual([['migrated-board', '2 at 1', '1 at 1']]);
    expect(shown(mergeNotes(old(note('1', 1)), boards({ a: [note('2', 1)] })))).toEqual([['a', '2 at 1'], ['migrated-board', '1 at 1']]);
  });

  it('is the one copy there is, and changes neither of two', () => {
    const theirs = boards({ a: [note('1', 1), note('4', 1)], b: [note('3', 1)] }, { [noteKey('a', '2')]: 5 });
    const mine = boards({ a: [note('2', 1), note('4', 9)] }, { [noteKey('a', '1')]: 5, [noteKey('a', '4')]: 5 });
    const before = JSON.stringify([theirs, mine]);
    mergeNotes(theirs, mine);
    expect(JSON.stringify([theirs, mine])).toBe(before);
    expect(mergeNotes(theirs, undefined)).toBe(theirs);
    expect(mergeNotes(undefined, mine)).toBe(mine);
    expect(mergeNotes(undefined, undefined)).toBeUndefined();
  });
});

describe('a note deleted in one copy', () => {
  const key = noteKey('a', '1');

  it.each([
    ['after it was last changed: gone, and remembered as deleted', 5, 6, [], { [key]: 6 }],
    ['and changed in the other since: kept, and no longer remembered as deleted', 7, 6, ['1 at 7'], undefined],
    ['at the very moment it was changed in the other: kept', 6, 6, ['1 at 6'], undefined],
  ])('%s', (_, changed, deleted, kept, remembered) => {
    const has = boards({ a: [note('0', 1), note('1', changed)] });
    const hasNot = boards({ a: [note('0', 1)] }, { [key]: deleted });
    for (const merged of eitherWay(has, hasNot)) {
      expect(shown(merged)).toEqual([['a', '0 at 1', ...kept]]);
      expect(merged.deletedNotes).toEqual(remembered);
    }
  });

  it('comes to the same whichever of three copies are put together first', () => {
    // All a copy can say about a note: when it was last changed, or when it was deleted, or nothing.
    type Says = { changed?: number; deleted?: number };
    const says: Says[] = [{}, ...[1, 2, 3].flatMap((at) => [{ changed: at }, { deleted: at }])];
    const copy = ({ changed, deleted }: Says) => boards({ a: changed ? [note('1', changed)] : [] }, deleted ? { [key]: deleted } : undefined);
    const last = (times: (number | undefined)[]) => Math.max(...times.map((at) => at ?? 0));

    for (const three of says.flatMap((x) => says.flatMap((y) => says.map((z) => [x, y, z] as const)))) {
      const changed = last(three.map((s) => s.changed));
      const deleted = last(three.map((s) => s.deleted));
      const isKept = changed > 0 && changed >= deleted;
      const [x, y, z] = [copy(three[0]), copy(three[1]), copy(three[2])];
      for (const merged of [mergeNotes(mergeNotes(x, y), z)!, mergeNotes(x, mergeNotes(y, z))!]) {
        expect({ three, shown: shown(merged), deleted: merged.deletedNotes }).toEqual({
          three,
          shown: [isKept ? ['a', `1 at ${changed}`] : ['a']],
          deleted: isKept || !deleted ? undefined : { [key]: deleted },
        });
      }
    }
  });

  it('is remembered among the latest deletions only, so the list can’t grow without end', () => {
    const from = (first: number) => Object.fromEntries(Array.from({ length: MAX_DELETED_NOTES }, (_, i) => [noteKey('a', `n${first + i}`), first + i]));
    for (const merged of eitherWay(boards({ a: [] }, from(1)), boards({ a: [] }, from(101)))) {
      expect(merged.deletedNotes).toEqual(from(101));
    }
    // One too old to be remembered from here on still counts between these two.
    for (const merged of eitherWay(boards({ a: [note('1', 1)] }, from(101)), boards({ a: [] }, { [key]: 2 }))) {
      expect(shown(merged)).toEqual([['a']]);
      expect(merged.deletedNotes).toEqual(from(101));
    }
  });
});

describe('a copy that isn’t as this app writes it', () => {
  it('has a note without a time of change: it’s older than any that has one, and any deletion', () => {
    const undated = note('1', 0, { content: 'undated' });
    delete (undated as Partial<WhiteboardNote>).modifiedAt;
    for (const merged of eitherWay(boards({ a: [undated] }), boards({ a: [note('1', 1)] }))) expect(shown(merged)).toEqual([['a', '1 at 1']]);
    for (const merged of eitherWay(boards({ a: [undated] }), boards({ a: [] }, { [noteKey('a', '1')]: 1 }))) expect(shown(merged)).toEqual([['a']]);
    expect(shown(mergeNotes(boards({ a: [undated] }), boards({ a: [{ ...undated, content: 'undated here' }] })))).toEqual([['a', 'undated here']]);
    expect(shown(mergeNotes(boards({ a: [undated] }), boards({ a: [] })))).toEqual([['a', 'undated']]);
  });

  it.each<[string, unknown]>([
    ['a list', ['a/1', 'a/2']],
    ['nothing', null],
    ['text', 'a/1'],
    ['a number', 9],
    ['times as text', { 'a/1': '9', 'a/2': '2026-12-24' }],
    ['anything but times', { 'a/1': null, 'a/2': { at: 9 } }],
    ['notes it still has', { 'a/1': 9 }],
  ])('has %s for its deletions: no note is lost', (_, deletedNotes) => {
    const odd = { ...boards({ a: [note('1', 1)] }), deletedNotes } as WhiteboardState;
    for (const merged of eitherWay(odd, boards({ a: [note('1', 1), note('2', 1)] }, { [noteKey('a', '3')]: 5 }))) {
      expect(shown(merged)).toEqual([['a', '1 at 1', '2 at 1']]);
      expect(merged.deletedNotes).toEqual({ [noteKey('a', '3')]: 5 });
    }
  });
});

describe('bringsBackNotes', () => {
  const mine = boards({ a: [note('1', 1)] }, { [noteKey('a', '2')]: 5, [noteKey('b', '1')]: 5 });
  it.each([
    ['has a note deleted here', true, boards({ a: [note('1', 1), note('2', 4)] })],
    ['has one deleted here with its board', true, boards({ b: [note('1', 4)] })],
    ['has one of that id on another board', false, boards({ a: [note('1', 1)], c: [note('2', 4)] })],
    ['has it as it was changed since', false, boards({ a: [note('2', 6)] })],
    ['hasn’t got it', false, boards({ a: [note('1', 1)] })],
  ])('a copy that %s: %s', (_, expected, theirs) => {
    expect(bringsBackNotes(theirs, mine)).toBe(expected);
  });

  it('takes two copies, one of them with deletions', () => {
    expect(bringsBackNotes(undefined, mine)).toBe(false);
    expect(bringsBackNotes(mine, undefined)).toBe(false);
    expect(bringsBackNotes(mine, boards({ a: [] }))).toBe(false);
  });
});
