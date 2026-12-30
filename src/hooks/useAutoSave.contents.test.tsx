/**
 * A document's references, its fields and its whiteboard's notes are part of
 * it: changing one saves the document, with nothing else changed. They used to
 * be lost with the tab, unless some other edit happened to save them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { withAutoSaveSuppressed } from '../store/autoSaveGuard';
import { useFieldStore } from '../store/fieldStore';
import { useDocumentSettingsStore } from '../store/documentSettingsStore';
import { AUTO_SAVE_DEBOUNCE, initializePersistence, loadDocumentFromStorage, saveDocumentToStorage, usePersistenceStore } from '../store/persistenceStore';
import { useReferenceStore } from '../store/referenceStore';
import { useWhiteboardStore } from '../store/whiteboardStore';
import { STORAGE_KEYS } from '../types/Document';
import { MAX_DELETED_NOTES, noteKey, type WhiteboardState } from '../types/Whiteboard';
import { useAutoSave } from './useAutoSave';

function Harness() {
  useAutoSave();
  return null;
}

const references = () => useReferenceStore.getState();
const fields = () => useFieldStore.getState();
const board = () => useWhiteboardStore.getState();
const notes = () => Object.values(board().boards[board().activeBoardId!]!.notes);
const unsaved = () => usePersistenceStore.getState().isDirty;

/** A saved document with one of each. */
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  usePersistenceStore.setState({ autoSaveEnabled: true });
  render(<Harness />);
  usePersistenceStore.getState().newDocument('Field trip');
  withAutoSaveSuppressed(() => {
    references().addReference({ id: 'lee', type: 'book', title: 'Tides' });
    fields().setField('site', 'North buoy');
    board().addNote(0, 0);
  });
  usePersistenceStore.getState().saveDocument();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each<[string, () => void]>([
  ['a reference is added', () => references().addReference({ id: 'smith', type: 'book', title: 'Kelp' })],
  ['a reference is corrected', () => references().updateReference('lee', { title: 'Tides and currents' })],
  ['a reference is removed', () => references().removeReference('lee')],
  ['the citation style changes', () => references().setStyle('mla')],
  ['a field is added', () => fields().setField('lead', 'Ana')],
  ['a field changes', () => fields().setField('site', 'South buoy')],
  ['a field is removed', () => fields().removeField('site')],
  ['a note is added', () => void board().addNote(10, 10)],
  ['a note is written', () => board().setNoteContent(notes()[0]!.id, '<p>Bring rope</p>')],
  ['a note is moved', () => board().moveNote(notes()[0]!.id, 40, 40)],
  ['a note is deleted', () => board().deleteNote(notes()[0]!.id)],
  ['a board is added', () => void board().addBoard()],
  ['a board is renamed', () => board().renameBoard(board().activeBoardId!, 'Ideas')],
])('saves the document when %s, and nothing else', (_, change) => {
  expect(unsaved()).toBe(false);
  change();
  expect(unsaved()).toBe(true);
  vi.advanceTimersByTime(60_000);
  expect(unsaved()).toBe(false);
  const saved = loadDocumentFromStorage(usePersistenceStore.getState().currentDocumentId!)!;
  expect(saved.references).toEqual(references().serialize());
  expect(saved.fields).toEqual(fields().serialize());
  expect(saved.whiteboard?.boards).toEqual(board().getSnapshot().boards);
});

it('isn’t changed by opening the whiteboard or another board, or by opening a document', () => {
  board().addBoard();
  usePersistenceStore.getState().saveDocument();
  const saved = usePersistenceStore.getState().currentDocumentId!;

  board().toggleVisibility();
  board().setActiveBoard(board().boardOrder[0]!);
  expect(unsaved()).toBe(false);

  usePersistenceStore.getState().newDocument();
  expect(unsaved()).toBe(false);
  usePersistenceStore.getState().loadDocument(saved);
  expect(notes()).toHaveLength(1);
  expect(unsaved()).toBe(false);
});

it('remembers the latest deleted notes only, so that they don’t add up for as long as the document is used', () => {
  const first = notes()[0]!.id;
  board().deleteNote(first);
  let last = '';
  for (let i = 0; i < MAX_DELETED_NOTES; i++) {
    vi.advanceTimersByTime(1);
    last = board().addNote(0, 0);
    board().deleteNote(last);
  }
  vi.advanceTimersByTime(60_000);
  // A personal document: no workspace has a copy that could bring one back.
  const { deletedNotes } = loadDocumentFromStorage(usePersistenceStore.getState().currentDocumentId!)!.whiteboard!;
  const remembered = Object.keys(deletedNotes!);
  expect(remembered).toHaveLength(MAX_DELETED_NOTES);
  expect(remembered).toContain(noteKey(board().activeBoardId!, last));
  expect(remembered).not.toContain(noteKey(board().activeBoardId!, first));
});

describe('whether the whiteboard is open isn’t part of the document', () => {
  const open = () => usePersistenceStore.getState().currentDocumentId!;
  const stored = () => loadDocumentFromStorage(open())!;
  /** The app is closed and started again: what's stored stays. */
  const startAgain = () => {
    usePersistenceStore.setState({ currentDocumentId: null, isDirty: false });
    board().reset();
    initializePersistence();
  };

  it('so it’s closed at the next start, though a note was saved while it was open', () => {
    board().setVisibility(true);
    board().addNote(10, 10);
    vi.advanceTimersByTime(60_000);
    // Older versions open it when a document says so.
    expect(stored().whiteboard!.isVisible).toBe(false);
    board().setVisibility(false);
    startAgain();
    expect(notes()).toHaveLength(2);
    expect(board().isVisible).toBe(false);
  });

  it.each<[string, (whiteboard: WhiteboardState) => object]>([
    ['a document', (whiteboard) => whiteboard],
    ['one in the format with one board', ({ boards, boardOrder }) => ({ notes: boards[boardOrder[0]!]!.notes, noteOrder: boards[boardOrder[0]!]!.noteOrder })],
  ])('so it’s closed when %s is opened that an older version saved with it open', (_, as) => {
    saveDocumentToStorage({ ...stored(), whiteboard: { ...as(stored().whiteboard!), isVisible: true } as WhiteboardState });
    startAgain();
    expect(notes()).toHaveLength(1);
    expect(board().isVisible).toBe(false);
  });
});

/** The saved document's one note, as it was saved. */
const savedNote = () => {
  const { boards, activeBoardId } = loadDocumentFromStorage(usePersistenceStore.getState().currentDocumentId!)!.whiteboard!;
  return Object.values(boards[activeBoardId!]!.notes)[0]!;
};

it('writes the list of documents when the note is saved, not at every step of its drag', () => {
  const writes = vi.spyOn(Storage.prototype, 'setItem');
  for (let step = 1; step <= 100; step++) board().moveNote(notes()[0]!.id, step, step);
  const listWrites = () => writes.mock.calls.filter(([key]) => key === STORAGE_KEYS.DOCUMENT_INDEX);
  expect(listWrites()).toHaveLength(0);
  vi.advanceTimersByTime(60_000);
  expect(listWrites()).toHaveLength(1);
  expect(savedNote()).toMatchObject({ x: 100, y: 100 });
});

/** Storage refuses the document until the function this gives is called. */
function fullStorage(): () => void {
  const real = Storage.prototype.setItem;
  const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key.startsWith(STORAGE_KEYS.DOCUMENT_PREFIX)) throw new DOMException('full', 'QuotaExceededError');
    real.call(this, key, value);
  });
  return () => full.mockRestore();
}

// The first change marks the document as unsaved. The second finds it marked,
// or not, and is saved either way.
it.each<[string, (change: () => void) => void]>([
  ['made while the first waits to be saved', (change) => {
    vi.advanceTimersByTime(AUTO_SAVE_DEBOUNCE - 1);
    expect(unsaved()).toBe(true);
    change();
  }],
  ['made shortly after the first was saved', (change) => {
    vi.advanceTimersByTime(AUTO_SAVE_DEBOUNCE + 1);
    expect(unsaved()).toBe(false);
    change();
    expect(unsaved()).toBe(true);
  }],
  ['made after the first couldn’t be saved', (change) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const empty = fullStorage();
    vi.advanceTimersByTime(AUTO_SAVE_DEBOUNCE + 1);
    expect(unsaved()).toBe(true);
    empty();
    change();
  }],
])('saves a second change to a note %s', (_, second) => {
  const { id } = notes()[0]!;
  board().setNoteContent(id, 'first');
  second(() => board().setNoteContent(id, 'second'));
  vi.advanceTimersByTime(60_000);
  expect(savedNote().content).toBe('second');
  expect(unsaved()).toBe(false);
});

it.each([
  ['citation style', () => references().setStyle('mla')],
  ['font', () => useDocumentSettingsStore.getState().set('font', 'Georgia, serif')],
])('doesn’t count an empty untitled document as saved, which isn’t kept, when its %s was chosen', (_, choose) => {
  usePersistenceStore.getState().newDocument();
  choose();
  vi.advanceTimersByTime(5000);
  expect(usePersistenceStore.getState().currentDocumentId).toBeNull();
  expect(unsaved()).toBe(true);
});
