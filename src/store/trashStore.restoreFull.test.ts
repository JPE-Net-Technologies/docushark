/** What finds no room outside the Trash stays in it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STORAGE_KEYS, createDocument, getDocumentMetadata } from '../types/Document';
import { getStoredTrashDocument, getTrashItems, moveToTrash } from '../storage/TrashStorage';
import { useDocumentRegistry } from './documentRegistry';
import { loadDocumentFromStorage, usePersistenceStore } from './persistenceStore';
import { notRestored, useTrashStore } from './trashStore';

/** Three in the Trash, "Plan" in the middle. */
beforeEach(() => {
  localStorage.clear();
  usePersistenceStore.setState({ documents: {} });
  useDocumentRegistry.setState({ entries: {}, activeDocumentId: null });
  vi.useFakeTimers();
  for (const [at, id] of ['older', 'plan', 'newer'].entries()) {
    vi.setSystemTime(Date.UTC(2026, 11, 28, 8 + at));
    const doc = createDocument(id === 'plan' ? 'Plan' : id, id, 'p1');
    moveToTrash(doc, getDocumentMetadata(doc), undefined, id === 'plan' ? { kind: 'stranded' } : {});
  }
  useTrashStore.getState().refresh();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const trashed = () => getTrashItems().map((item) => item.id);
const shown = () => useTrashStore.getState().items.map((item) => item.id);
const stored = () => Object.keys(localStorage).filter((key) => key.startsWith(STORAGE_KEYS.DOCUMENT_PREFIX));

/** The list of documents can't be written, for this reason. */
function refuseTheList(error: Error): void {
  const store = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    if (key === STORAGE_KEYS.DOCUMENT_INDEX && value.length > (this.getItem(key)?.length ?? 0)) throw error;
    store.call(this, key, value);
  });
}

describe('restoring when there is no room for the document outside the Trash', () => {
  it.each(['plan', 'newer', 'older'])('keeps "%s" in the Trash, whole and in its place', async (id) => {
    refuseTheList(new DOMException('full', 'QuotaExceededError'));

    await expect(useTrashStore.getState().restore(id)).resolves.toBe(false);

    expect(trashed()).toEqual(['newer', 'plan', 'older']);
    expect(shown()).toEqual(['newer', 'plan', 'older']);
    expect(getStoredTrashDocument(id)?.id).toBe(id);
    expect(getTrashItems().find((item) => item.id === 'plan')?.kind).toBe('stranded');
    expect(stored()).toEqual([]);
    expect(notRestored(id, 'Plan')).toContain('no room on this device to restore “Plan”. It’s still in the Trash');
  });

  it('restores it once there is room', async () => {
    refuseTheList(new DOMException('full', 'QuotaExceededError'));
    await useTrashStore.getState().restore('newer');
    vi.restoreAllMocks();

    await expect(useTrashStore.getState().restore('newer')).resolves.toBe(true);

    expect(loadDocumentFromStorage('newer')?.name).toBe('newer');
    expect(trashed()).toEqual(['plan', 'older']);
  });

  it('keeps it as well when something else goes wrong, and does not call that a lack of room', async () => {
    refuseTheList(new TypeError('odd'));
    await expect(useTrashStore.getState().restore('newer')).rejects.toThrow('odd');
    expect(trashed()).toEqual(['newer', 'plan', 'older']);
    expect(getStoredTrashDocument('newer')).not.toBeNull();
  });

  it('says so when it is no longer in the Trash', async () => {
    await expect(useTrashStore.getState().restore('gone')).resolves.toBe(false);
    expect(notRestored('gone', 'Gone')).toContain('no longer in the Trash');
  });
});
