/**
 * The Whiteboard of a read-only document (a viewer's, one moving to Trash, or
 * one that isn't fully on this device yet)
 * shows its boards and notes, and changes none of them. The notes are saved
 * with the document, so before, a viewer's new and edited notes were lost
 * with the next load. Switching boards and closing stay: they change nothing.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Whiteboard } from './Whiteboard';
import { useWhiteboardStore } from '../store/whiteboardStore';
import { readOnlyExplanation } from '../store/documentRegistry';
import { setMovingToTrash } from '../store/movingToTrash';
import { closeDocument, OPEN_DOC_ID, openEditableDocument, openReadOnlyDocument, READ_ONLY_REASONS } from '../test/openDocument';

let first = '';
let second = '';
let note = '';

beforeEach(() => {
  const store = useWhiteboardStore.getState();
  store.reset();
  first = store.addBoard('Ideas');
  note = useWhiteboardStore.getState().addNote(40, 40);
  useWhiteboardStore.getState().setNoteContent(note, 'Plan');
  second = useWhiteboardStore.getState().addBoard('Later');
  useWhiteboardStore.getState().setActiveBoard(first);
  useWhiteboardStore.getState().setVisibility(true);
});

afterEach(() => {
  cleanup();
  closeDocument();
  useWhiteboardStore.getState().reset();
});

const boardsNow = () => JSON.stringify({ boards: useWhiteboardStore.getState().boards, order: useWhiteboardStore.getState().boardOrder });
const noteEl = () => document.querySelector('.sticky-note') as HTMLElement;
const tab = (name: string) => screen.getByText(name).closest('.whiteboard-board-tab') as HTMLElement;

describe.each(READ_ONLY_REASONS)('a read-only Whiteboard (%s)', (why) => {
  beforeEach(() => openReadOnlyDocument(why));

  it('shows the notes, offers no way to add one, and says why', () => {
    render(<Whiteboard />);
    expect(noteEl()).toBeTruthy();
    expect(screen.queryByTitle('Add note')).toBeNull();
    expect(screen.queryByTitle('Add new board')).toBeNull();
    const label = {
      'view-only': 'View only',
      'moving-to-trash': 'Moving to Trash',
      'moving-to-personal': 'Moving to Personal',
      'moving-to-workspace': 'Moving to the workspace',
      'not-here-yet': 'Can’t be edited yet',
      'content-lost': 'Content lost',
    }[why];
    expect(screen.getByText(label).getAttribute('title')).toBe(readOnlyExplanation(why));
    const before = boardsNow();
    fireEvent.doubleClick(document.querySelector('.whiteboard-notes')!);
    expect(boardsNow()).toBe(before);
  });

  it("a note can't be typed in, recoloured, deleted, resized or dragged", () => {
    render(<Whiteboard />);
    const content = noteEl().querySelector('.note-content') as HTMLElement;
    expect(content.getAttribute('contenteditable')).toBe('false');
    expect(noteEl().querySelector('.note-toolbar')).toBeNull();
    expect(noteEl().querySelector('.note-resize-handle')).toBeNull();
    const before = boardsNow();
    fireEvent.pointerDown(noteEl(), { button: 0, isPrimary: true, pointerType: 'mouse', clientX: 50, clientY: 50 });
    fireEvent.pointerMove(document, { clientX: 150, clientY: 150 });
    fireEvent.pointerUp(document, {});
    expect(boardsNow()).toBe(before);
  });

  it("boards can't be renamed, duplicated or deleted, but can be switched", () => {
    render(<Whiteboard />);
    fireEvent.doubleClick(tab('Ideas'));
    expect(document.querySelector('.whiteboard-board-tab-input')).toBeNull();
    fireEvent.contextMenu(tab('Ideas'));
    expect(screen.queryByText('Duplicate')).toBeNull();
    expect(screen.queryByText('Rename')).toBeNull();
    fireEvent.click(tab('Later'));
    expect(useWhiteboardStore.getState().activeBoardId).toBe(second);
  });
});

// A board menu, a tab rename or a note drag can be under way when the document
// turns read-only (a demotion, or a move to Trash starting): each is gated where
// it writes, so finishing it changes nothing.
describe('a Whiteboard whose document turns read-only with a gesture under way', () => {
  beforeEach(() => openEditableDocument());
  const turnReadOnly = () => act(() => setMovingToTrash(OPEN_DOC_ID, true));
  const noteNow = () => useWhiteboardStore.getState().boards[first]!.notes[note]!;

  it.each(['Duplicate', 'Delete', 'Rename'])('%s, from a board menu opened before the switch, changes nothing', (item) => {
    render(<Whiteboard />);
    fireEvent.contextMenu(tab('Ideas'));
    turnReadOnly();
    expect(screen.getByText('Moving to Trash')).toBeTruthy();
    const before = boardsNow();
    fireEvent.click(screen.getByText(item));
    expect(boardsNow()).toBe(before);
    expect(document.querySelector('.whiteboard-board-tab-input')).toBeNull();
  });

  it('a tab rename begun before the switch leaves the name', () => {
    render(<Whiteboard />);
    fireEvent.doubleClick(tab('Ideas'));
    const input = document.querySelector('.whiteboard-board-tab-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Renamed' } });
    turnReadOnly();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(useWhiteboardStore.getState().boards[first]!.name).toBe('Ideas');
  });

  it('a note drag under way stops moving the note at the switch', () => {
    render(<Whiteboard />);
    fireEvent.pointerDown(noteEl(), { button: 0, isPrimary: true, pointerType: 'mouse', clientX: 50, clientY: 50 });
    fireEvent.pointerMove(document, { clientX: 60, clientY: 60 });
    const moved = noteNow().x;
    expect(moved).toBe(50);
    turnReadOnly();
    fireEvent.pointerMove(document, { clientX: 150, clientY: 150 });
    fireEvent.pointerUp(document, {});
    expect(noteNow().x).toBe(moved);
  });
});

describe('an editable Whiteboard (the same controls, for contrast)', () => {
  beforeEach(() => openEditableDocument());

  it('adds, edits and arranges', () => {
    render(<Whiteboard />);
    expect(screen.getByTitle('Add note')).toBeTruthy();
    expect(screen.getByTitle('Add new board')).toBeTruthy();
    const content = noteEl().querySelector('.note-content') as HTMLElement;
    expect(content.getAttribute('contenteditable')).toBe('true');
    expect(noteEl().querySelector('.note-toolbar')).toBeTruthy();
    expect(noteEl().querySelector('.note-resize-handle')).toBeTruthy();
    fireEvent.doubleClick(document.querySelector('.whiteboard-notes')!);
    expect(useWhiteboardStore.getState().boards[first]!.noteOrder).toHaveLength(2);
  });

  it('a note drags, and a tab renames', () => {
    render(<Whiteboard />);
    fireEvent.pointerDown(noteEl(), { button: 0, isPrimary: true, pointerType: 'mouse', clientX: 50, clientY: 50 });
    fireEvent.pointerMove(document, { clientX: 150, clientY: 150 });
    fireEvent.pointerUp(document, {});
    expect(useWhiteboardStore.getState().boards[first]!.notes[note]!.x).toBe(140);
    fireEvent.doubleClick(tab('Ideas'));
    const input = document.querySelector('.whiteboard-board-tab-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Renamed' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(useWhiteboardStore.getState().boards[first]!.name).toBe('Renamed');
  });

  it('the board menu duplicates, deletes and renames', () => {
    render(<Whiteboard />);
    const count = () => useWhiteboardStore.getState().boardOrder.length;
    const start = count();
    fireEvent.contextMenu(tab('Ideas'));
    fireEvent.click(screen.getByText('Duplicate'));
    expect(count()).toBe(start + 1);
    fireEvent.contextMenu(tab('Later'));
    fireEvent.click(screen.getByText('Delete'));
    expect(count()).toBe(start);
    fireEvent.contextMenu(tab('Ideas'));
    fireEvent.click(screen.getByText('Rename'));
    expect(document.querySelector('.whiteboard-board-tab-input')).toBeTruthy();
  });
});
