/** A personal copy is kept whole, with its place in the list of documents, or not at all. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STORAGE_KEYS, createDocument } from '../types/Document';
import { useDocumentRegistry } from './documentRegistry';
import { loadDocumentFromStorage, usePersistenceStore } from './persistenceStore';

beforeEach(() => {
  localStorage.clear();
  usePersistenceStore.setState({ documents: {} });
  useDocumentRegistry.setState({ entries: {}, activeDocumentId: null });
});
afterEach(() => vi.restoreAllMocks());

/** The list of documents finds no room for one more, or for a longer name. */
function fillIndex(): void {
  const store = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    if (key === STORAGE_KEYS.DOCUMENT_INDEX && value.length > (this.getItem(key)?.length ?? 0)) throw new DOMException('full', 'QuotaExceededError');
    store.call(this, key, value);
  });
}

describe('adoptDocument', () => {
  it('stores the document, and lists it', () => {
    usePersistenceStore.getState().adoptDocument(createDocument('Plan', 'plan', 'p1'));
    expect(loadDocumentFromStorage('plan')?.name).toBe('Plan');
    expect(usePersistenceStore.getState().documents).toHaveProperty('plan');
    expect(useDocumentRegistry.getState().getRecord('plan')?.type).toBe('local');
  });

  it('leaves nothing of it when the list has no room for it', () => {
    usePersistenceStore.getState().adoptDocument(createDocument('Other', 'other', 'p1'));
    fillIndex();
    expect(() => usePersistenceStore.getState().adoptDocument(createDocument('Plan', 'plan', 'p1'))).toThrow('full');
    expect(localStorage.getItem(`${STORAGE_KEYS.DOCUMENT_PREFIX}plan`)).toBeNull();
    expect(Object.keys(usePersistenceStore.getState().documents)).toEqual(['other']);
    expect(useDocumentRegistry.getState().getRecord('plan')).toBeUndefined();
  });

  it('puts back the one there was under its id', () => {
    usePersistenceStore.getState().adoptDocument(createDocument('Plan', 'plan', 'p1'));
    fillIndex();
    expect(() => usePersistenceStore.getState().adoptDocument(createDocument('Plan, with a longer name', 'plan', 'p1'))).toThrow('full');
    expect(loadDocumentFromStorage('plan')?.name).toBe('Plan');
    expect(usePersistenceStore.getState().documents['plan']?.name).toBe('Plan');
  });
});
