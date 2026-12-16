/**
 * The Whiteboard of a read-only document (a viewer's, or one moving to Trash)
 * shows its boards and notes, and changes none of them. The notes are saved
 * with the document, so before, a viewer's new and edited notes were lost
 * with the next load. Switching boards and closing stay: they change nothing.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Whiteboard } from './Whiteboard';
import { useWhiteboardStore } from '../store/whiteboardStore';
import { closeDocument, openEditableDocument, openReadOnlyDocument } from '../test/openDocument';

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

describe.each(['view-only', 'moving-to-trash'] as const)('a read-only Whiteboard (%s)', (why) => {
  beforeEach(() => openReadOnlyDocument(why));

  it('shows the notes, offers no way to add one, and says why', () => {
    render(<Whiteboard />);
    expect(noteEl()).toBeTruthy();
    expect(screen.queryByTitle('Add note')).toBeNull();
    expect(screen.queryByTitle('Add new board')).toBeNull();
    expect(screen.getByText(why === 'view-only' ? 'View only' : 'Moving to Trash')).toBeTruthy();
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
    expect(document.querySelector('.whiteboard-board-tab-input')).toBeTruthy();
  });
});
