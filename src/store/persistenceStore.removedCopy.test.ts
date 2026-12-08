/**
 * A workspace document stays one when its stored copy is gone (DSK-310):
 * another tab can remove the offline copy while the document is open in this
 * one, and the next save took the document for a personal one.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { DocumentMetadata } from '../types/Document';
import { useDocumentRegistry } from './documentRegistry';
import { deleteDocumentFromStorage, loadDocumentFromStorage, usePersistenceStore } from './persistenceStore';

const store = () => usePersistenceStore.getState();

/** Open `plan` here, saved, as this kind of document; then its stored copy goes. */
function openedThenRemoved(isRelayDocument: boolean) {
  const meta: DocumentMetadata = {
    id: 'plan', name: 'Plan', pageCount: 1, createdAt: 1, modifiedAt: 1, isRelayDocument, tags: ['budget'],
    sharedWith: [{ userId: 'ann', userName: 'Ann', permission: 'edit', sharedAt: 1 }],
  };
  usePersistenceStore.setState({ currentDocumentId: 'plan', currentDocumentName: 'Plan', documents: { plan: meta } });
  store().saveDocument();
  deleteDocumentFromStorage('plan');
}

describe('saving a document whose stored copy is gone (DSK-310)', () => {
  beforeEach(() => {
    localStorage.clear();
    useDocumentRegistry.setState({ entries: {} });
  });

  it.each([
    ['a workspace document', true],
    ['a personal document', false],
  ])('keeps %s what it was', (_, isRelayDocument) => {
    openedThenRemoved(isRelayDocument);
    store().saveDocument();
    expect(loadDocumentFromStorage('plan')?.isRelayDocument ?? false).toBe(isRelayDocument);
    expect(useDocumentRegistry.getState().entries['plan']?.record.type === 'local').toBe(!isRelayDocument);
  });

  // A rename from the Documents list sends the stored copy, so what's missing
  // from it would be taken from everyone.
  it('keeps who it is shared with, its tags and when it was made', () => {
    openedThenRemoved(true);
    store().saveDocument();
    expect(loadDocumentFromStorage('plan')).toMatchObject({ createdAt: 1, tags: ['budget'], sharedWith: [{ userId: 'ann' }] });
  });
});
