/** Notes from two copies of a document, put together: whiteboard notes don't sync. */
import { describe, expect, it } from 'vitest';
import { createNote, mergeNotes, noteKey, type LegacyWhiteboardSnapshot, type WhiteboardNote, type WhiteboardState } from './Whiteboard';

const note = (id: string, modifiedAt: number, extra: Partial<WhiteboardNote> = {}): WhiteboardNote => ({ ...createNote(id, 0, 0), content: `${id} at ${modifiedAt}`, createdAt: 1, modifiedAt, ...extra });
/** Boards by id, each with its notes. */
const boards = (all: Record<string, WhiteboardNote[]>, deletedNotes?: string[]): WhiteboardState => ({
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

describe('mergeNotes', () => {
  it('keeps this device’s notes and boards first, and adds the rest', () => {
    const merged = mergeNotes(boards({ a: [note('1', 1), note('3', 1)], c: [note('4', 1)] }), boards({ b: [], a: [note('2', 1), note('1', 1)] }));
    expect(shown(merged)).toEqual([['b'], ['a', '2 at 1', '1 at 1', '3 at 1'], ['c', '4 at 1']]);
    expect(merged).toMatchObject({ activeBoardId: 'b', boards: { c: { name: 'Board c' } } });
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
    const merged = mergeNotes(theirs, boards({ a: [], copy: [] }, [noteKey('a', '1'), noteKey('gone', '2')]));
    expect(shown(merged)).toEqual([['a'], ['copy', '1 at 1']]);
    expect(merged!.deletedNotes).toEqual([noteKey('a', '1'), noteKey('gone', '2')]);
  });

  it('reads the format with one board in either copy', () => {
    const old = (n: WhiteboardNote) => ({ notes: { [n.id]: n }, noteOrder: [n.id] }) as LegacyWhiteboardSnapshot as unknown as WhiteboardState;
    expect(shown(mergeNotes(old(note('1', 1)), old(note('2', 1))))).toEqual([['migrated-board', '2 at 1', '1 at 1']]);
    expect(shown(mergeNotes(old(note('1', 1)), boards({ a: [note('2', 1)] })))).toEqual([['a', '2 at 1'], ['migrated-board', '1 at 1']]);
  });

  it('is the one copy there is, and changes neither of two', () => {
    const theirs = boards({ a: [note('1', 1)], b: [note('3', 1)] });
    const mine = boards({ a: [note('2', 1)] });
    const before = JSON.stringify([theirs, mine]);
    mergeNotes(theirs, mine);
    expect(JSON.stringify([theirs, mine])).toBe(before);
    expect(mergeNotes(theirs, undefined)).toBe(theirs);
    expect(mergeNotes(undefined, mine)).toBe(mine);
    expect(mergeNotes(undefined, undefined)).toBeUndefined();
  });
});
