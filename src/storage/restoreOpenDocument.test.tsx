/**
 * Restoring over the open document, with autosave as the app runs it: what the
 * editor shows goes to Trash, and nothing saves it over what came back.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, renderHook } from '@testing-library/react';
import { useAutoSave } from '../hooks/useAutoSave';
import { withAutoSaveSuppressed } from '../store/autoSaveGuard';
import { usePageStore } from '../store/pageStore';
import { AUTO_SAVE_DEBOUNCE, loadDocumentFromStorage, usePersistenceStore } from '../store/persistenceStore';
import type { DiagramDocument } from '../types/Document';
import { restoreDocuments } from './restoreDocuments';
import { getStoredTrashDocument, getTrashItems } from './TrashStorage';

const store = () => usePersistenceStore.getState();
const pagesOf = (doc: DiagramDocument | null) => Object.values(doc?.pages ?? {}).map(({ name }) => name);
const onScreen = () => Object.values(usePageStore.getState().pages).map(({ name }) => name);
const rename = (name: string) => usePageStore.getState().renamePage(usePageStore.getState().activePageId!, name);
/** A new document, saved, with one page named so. */
function document(name: string, page: string): string {
  store().newDocument(name);
  withAutoSaveSuppressed(() => rename(page));
  store().saveDocument();
  return store().currentDocumentId!;
}
const replaceWith = (doc: DiagramDocument) => restoreDocuments([doc], { mode: 'replace', conflictResolutions: {} });

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  store().newDocument();
  usePersistenceStore.setState({ autoSaveEnabled: true, documents: {} });
  renderHook(() => useAutoSave());
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each([['saved a moment ago', AUTO_SAVE_DEBOUNCE + 10], ['not saved yet', 0]])('shows and keeps the backup’s version when its edits were %s', (_when, wait) => {
  const id = document('Survey', 'As in the backup');
  const backup = loadDocumentFromStorage(id)!;
  rename('Edited since');
  vi.advanceTimersByTime(wait);

  const { warnings, trashed } = replaceWith(backup);

  expect([warnings, trashed]).toEqual([[], 1]);
  expect(onScreen()).toEqual(['As in the backup']);
  vi.advanceTimersByTime(AUTO_SAVE_DEBOUNCE * 2);
  expect(pagesOf(loadDocumentFromStorage(id))).toEqual(['As in the backup']);
  expect(getTrashItems().map((item) => pagesOf(getStoredTrashDocument(item.id)))).toEqual([['Edited since']]);
});

it('edits that found no room stay in the editor, and are saved on leaving once there is some', () => {
  const other = document('Another', 'Page 1');
  const id = document('Survey', 'As in the backup');
  const backup = loadDocumentFromStorage(id)!;
  const { setItem } = Storage.prototype;
  const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    if (key.endsWith(id)) throw new DOMException('full', 'QuotaExceededError');
    setItem.call(this, key, value);
  });
  rename('Only in the editor');

  expect(replaceWith(backup).warnings[0]).toContain('your latest edits to it couldn’t be saved');
  expect(onScreen()).toEqual(['Only in the editor']);
  full.mockRestore();
  store().loadDocument(other);
  expect(pagesOf(loadDocumentFromStorage(id))).toEqual(['Only in the editor']);
});
