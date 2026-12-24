/**
 * A document's references, its fields and its whiteboard's notes are part of
 * it: changing one saves the document, with nothing else changed. They used to
 * be lost with the tab, unless some other edit happened to save them.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { withAutoSaveSuppressed } from '../store/autoSaveGuard';
import { useFieldStore } from '../store/fieldStore';
import { useDocumentSettingsStore } from '../store/documentSettingsStore';
import { loadDocumentFromStorage, usePersistenceStore } from '../store/persistenceStore';
import { useReferenceStore } from '../store/referenceStore';
import { useWhiteboardStore } from '../store/whiteboardStore';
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
