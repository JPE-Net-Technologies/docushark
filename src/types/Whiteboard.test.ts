/** Notes from two copies of a document, put together: whiteboard notes don't sync. */
import { describe, expect, it } from 'vitest';
import {
  bringsBackNotes,
  createNote,
  deletionsToStore,
  MAX_DELETED_NOTES,
  mergeNotes,
  noteKey,
  withBoards,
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

  it('stays on the list however many others there are: only a save shortens it', () => {
    const others = (first: number) => Object.fromEntries(Array.from({ length: MAX_DELETED_NOTES }, (_, i) => [noteKey('a', `n${first + i}`), first + i]));
    for (const merged of eitherWay(boards({ a: [note('1', 1)] }, others(1001)), boards({ a: [] }, { [key]: 2, ...others(3) }))) {
      expect(shown(merged)).toEqual([['a']]);
      expect(merged.deletedNotes).toEqual({ [key]: 2, ...others(3), ...others(1001) });
    }
  });
});

describe('deletionsToStore', () => {
  /** Deleted one after the other: `n1` first. */
  const deleted = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`n${i + 1}`, i + 1]));
  const stored = (count: number, mayBeElsewhere: (key: string) => boolean) => Object.keys(deletionsToStore(deleted(count), mayBeElsewhere).deletedNotes ?? {});

  it('stores the latest deletions of notes that no other copy has, so the list can’t grow without end', () => {
    const latest = stored(MAX_DELETED_NOTES + 2, () => false);
    expect(latest).toHaveLength(MAX_DELETED_NOTES);
    expect(latest).toContain(`n${MAX_DELETED_NOTES + 2}`);
    expect(latest).toContain('n3');
    expect(latest).not.toContain('n2');
  });

  it('stores every deletion of a note that another copy may have, and as many of the rest as without them', () => {
    const old = ['n1', 'n2', 'n3'];
    const kept = stored(MAX_DELETED_NOTES + 5, (key) => old.includes(key));
    expect(kept).toHaveLength(MAX_DELETED_NOTES + 3);
    expect(kept).toEqual(expect.arrayContaining(old));
    expect(kept).not.toContain('n5');
    expect(stored(MAX_DELETED_NOTES + 5, () => true)).toHaveLength(MAX_DELETED_NOTES + 5);
  });

  it('stores no list when nothing was deleted', () => {
    expect(deletionsToStore({}, () => true)).toEqual({});
    expect(deletionsToStore(undefined, () => true)).toEqual({});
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

describe('a whiteboard with parts missing, from a file written by hand or by another program', () => {
  const whole = boards({ a: [note('1', 1)] });
  const board = (extra: object) => ({ ...whole, boards: { a: { ...whole.boards['a'], ...extra } } });
  const { notes } = whole.boards['a']!;
  const one = [['a', '1 at 1']];

  it.each<[string, unknown, string[][]]>([
    ['no order for its boards', { boards: whole.boards }, one],
    ['nothing for the order of its boards', { ...whole, boardOrder: null }, one],
    ['text for the order of its boards', { ...whole, boardOrder: 'a' }, one],
    ['an object for the order of its boards', { ...whole, boardOrder: { 0: 'a' } }, one],
    ['a board its order leaves out', { ...whole, boardOrder: [] }, one],
    ['a board twice in its order', { ...whole, boardOrder: ['a', 'a'] }, one],
    ['a board in its order that isn’t there', { ...whole, boardOrder: ['gone', 'a'] }, one],
    ['nothing for a board', { ...whole, boards: { b: null, ...whole.boards }, boardOrder: ['b', 'a'] }, one],
    ['a board with nothing in it', { ...whole, boards: { ...whole.boards, b: {} }, boardOrder: ['b', 'a'] }, [['b'], ...one]],
    ['a list of boards', { boards: [whole.boards['a']], boardOrder: ['0'] }, [['0', '1 at 1']]],
    ['a board without notes', board({ notes: undefined }), [['a']]],
    ['nothing for a board’s notes', board({ notes: null }), [['a']]],
    ['a board without an order for its notes', board({ noteOrder: undefined }), one],
    ['nothing for the order of a board’s notes', board({ noteOrder: null }), one],
    ['an object for the order of a board’s notes', board({ noteOrder: { 0: '1' } }), one],
    ['a note its order leaves out', board({ noteOrder: [] }), one],
    ['a note twice in its order', board({ noteOrder: ['1', '1'] }), one],
    ['a note in its order that isn’t there', board({ noteOrder: ['gone', '1'] }), one],
    ['nothing for a note', board({ notes: { gone: null, ...notes }, noteOrder: ['gone', '1'] }), one],
    ['one board’s notes, without an order', { notes }, [['migrated-board', '1 at 1']]],
    ['one board’s notes, with nothing for their order', { notes, noteOrder: null }, [['migrated-board', '1 at 1']]],
    ['nothing for its boards', { ...whole, boards: null }, [['board-1']]],
    ['no boards', { boards: {}, boardOrder: [] }, [['board-1']]],
    ['text', 'a', [['board-1']]],
    ['a number', 9, [['board-1']]],
    ['a list', [], [['board-1']]],
  ])('that has %s: its notes are shown, and go together with another copy’s', (_, stored, expected) => {
    const odd = () => structuredClone(stored) as WhiteboardState;
    const read = withBoards(odd());
    expect(shown(read)).toEqual(expected);
    // Something to write on, where the store looks for it.
    expect(read.boards[read.activeBoardId!]).toMatchObject({ id: read.activeBoardId, name: expect.stringMatching(/./) });

    const ofItsOwn = expected.flatMap(([, ...own]) => own);
    for (const merged of eitherWay(odd(), boards({ a: [note('2', 1)] }))) {
      expect(shown(merged)!.flatMap(([, ...all]) => all).sort()).toEqual([...ofItsOwn, '2 at 1'].sort());
    }
  });

  it('fills in what it takes to show a note, and no time of a change it doesn’t say', () => {
    const { notes: read } = withBoards(board({ notes: { 1: { content: 'by hand', color: null, x: 7 } } }) as WhiteboardState).boards['a']!;
    const { createdAt: _c, modifiedAt: _m, ...usual } = createNote('1', 7, 0);
    expect(read).toEqual({ 1: { ...usual, content: 'by hand' } });
  });

  it('that has all its parts is taken as it is', () => {
    expect(withBoards(structuredClone(whole))).toEqual({ ...whole, deletedNotes: {} });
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
