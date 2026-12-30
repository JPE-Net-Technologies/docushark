/**
 * A save that fails, as when this browser's storage is full, is tried again with
 * the next change, whatever that is, and when the app is put away.
 */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usePageStore } from '../store/pageStore';
import { AUTO_SAVE_DEBOUNCE, loadDocumentFromStorage, usePersistenceStore } from '../store/persistenceStore';
import { useRichTextStore } from '../store/richTextStore';
import { useAutoSave } from './useAutoSave';

function Harness() {
  return <p role="status">{useAutoSave().status}</p>;
}
const store = usePersistenceStore.getState;
const type = (text: string) =>
  act(() => useRichTextStore.getState().setContent({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }));
const stored = () => JSON.stringify(loadDocumentFromStorage(store().currentDocumentId!));
const wait = () => act(() => vi.advanceTimersByTimeAsync(AUTO_SAVE_DEBOUNCE + 100));

const isIndex = (key: string) => key === usePersistenceStore.persist.getOptions().name;
const listed = () => JSON.parse(localStorage.getItem(usePersistenceStore.persist.getOptions().name!)!).state.documents;
const isDocument = (key: string) => key === `docushark-doc-${store().currentDocumentId}`;
/** There's no room for more under these keys than there is now. Returns what makes room. */
function fill(isIt: (key: string) => boolean): () => void {
  const write = Storage.prototype.setItem;
  const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    if (isIt(key) && value.length > (this.getItem(key)?.length ?? 0)) throw new DOMException('full', 'QuotaExceededError');
    write.call(this, key, value);
  });
  return () => full.mockRestore();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  localStorage.clear();
  usePersistenceStore.setState({ autoSaveEnabled: true, documents: {} });
  render(<Harness />);
  act(() => store().newDocument('Field trip'));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each([
  ['a document', isDocument, () => act(() => (store().saveDocument(), useRichTextStore.getState().clearDirty()))],
  ['the place of a new one in the list', isIndex, () => undefined],
])('without room for %s', (_, isIt, prepare) => {
  beforeEach(async () => {
    prepare();
  });

  it('typing on saves it once there is', async () => {
    const makeRoom = fill(isIt);
    for (const text of ['Notes', 'Notes of']) {
      type(text);
      await wait();
      expect([screen.getByRole('status').textContent, store().isDirty]).toEqual(['error', true]);
    }
    makeRoom();
    type('Notes of today');
    await wait();
    expect(stored()).toContain('Notes of today');
    expect([screen.getByRole('status').textContent, store().isDirty]).toEqual(['saved', false]);
  });

  it('closing the app asks first', async () => {
    fill(isIt);
    type('Notes');
    await wait();
    const closing = new Event('beforeunload', { cancelable: true });
    act(() => void window.dispatchEvent(closing));
    expect([closing.defaultPrevented, store().isDirty]).toEqual([true, true]);
  });

  it('putting the app away tries again', async () => {
    const makeRoom = fill(isIt);
    act(() => usePageStore.getState().renamePage(usePageStore.getState().pageOrder[0]!, 'Moorings at the north quay'));
    await wait();
    makeRoom();
    act(() => void window.dispatchEvent(new Event('pagehide')));
    expect(stored()).toContain('Moorings');
    expect(listed()).toHaveProperty(store().currentDocumentId!);
  });
});

it('another document that’s opened while the list doesn’t fit is saved by itself once it does', async () => {
  act(() => store().saveDocument());
  const first = store().currentDocumentId!;
  act(() => store().newDocument('Moorings'));
  const makeRoom = fill(isIndex);
  type('Notes');
  await wait();
  act(() => {
    try {
      store().loadDocument(first);
    } catch {
      // It's open, but there's no room to note that either.
    }
  });
  expect(store().currentDocumentId).toBe(first);
  type('High at noon');
  makeRoom();
  await wait();
  expect([stored().includes('High at noon'), store().isDirty]).toEqual([true, false]);
});
