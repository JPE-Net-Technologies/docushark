/**
 * A document's name and tags change only where the document can be edited.
 *
 * - The open document's title (the toolbar, the phone's title popover, the
 *   "Give this document a name?" prompt, and the Documents card of the open
 *   document all rename through `renameDocument`) went through no read-only
 *   check: a viewer's rename was dropped by the workspace, and a rename while
 *   the document moved to Trash missed the copy Trash had taken.
 * - Any listed document on its way to Trash could still be renamed or tagged
 *   (the Documents card, and bulk tagging), which the copy in Trash then lost.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializePersistence, usePersistenceStore } from './persistenceStore';
import { activeDocReadOnlyReason, useDocumentRegistry } from './documentRegistry';
import { setMovingToTrash } from './movingToTrash';
import { setNotHereYet } from './notHereYet';
import { STORAGE_KEYS } from '../types/Document';
import { OPEN_DOC_ID, closeDocument, openEditableDocument, openReadOnlyDocument, workspaceRecord } from '../test/openDocument';

beforeEach(() => {
  localStorage.clear();
  usePersistenceStore.setState({
    currentDocumentId: OPEN_DOC_ID,
    currentDocumentName: 'Plan',
    documents: { [OPEN_DOC_ID]: { id: OPEN_DOC_ID, name: 'Plan', pageCount: 1, createdAt: 1, modifiedAt: 1 } },
  });
});

afterEach(() => {
  closeDocument();
  localStorage.clear();
});

const shownName = () => usePersistenceStore.getState().currentDocumentName;

describe.each(['view-only', 'moving-to-trash', 'not-here-yet'] as const)('the title of a read-only document (%s)', (why) => {
  beforeEach(() => openReadOnlyDocument(why));

  it("can't be renamed", () => {
    usePersistenceStore.getState().renameDocument('Renamed');
    expect(shownName()).toBe('Plan');
    expect(usePersistenceStore.getState().documents[OPEN_DOC_ID]?.name).toBe('Plan');
    expect(useDocumentRegistry.getState().getRecord(OPEN_DOC_ID)?.name).toBe('Plan');
  });

  it("can't be renamed by id either, and says so", async () => {
    const result = await usePersistenceStore.getState().renameDocumentById(OPEN_DOC_ID, 'Renamed');
    expect(result).toEqual({ ok: false, reason: why === 'view-only' ? 'read-only' : why });
    expect(shownName()).toBe('Plan');
  });

  it("can't be tagged", async () => {
    const result = await usePersistenceStore.getState().setDocumentTags(OPEN_DOC_ID, ['plans']);
    expect(result).toEqual({ ok: false, reason: why === 'view-only' ? 'read-only' : why });
  });
});

describe('a listed document on its way to Trash', () => {
  beforeEach(() => {
    openEditableDocument();
    setMovingToTrash('other-doc', true);
  });

  it("can't be renamed", async () => {
    const result = await usePersistenceStore.getState().renameDocumentById('other-doc', 'Renamed');
    expect(result).toEqual({ ok: false, reason: 'moving-to-trash' });
  });

  it("can't be tagged", async () => {
    const result = await usePersistenceStore.getState().setDocumentTags('other-doc', ['plans']);
    expect(result).toEqual({ ok: false, reason: 'moving-to-trash' });
  });
});

// The last document reopens by name alone when its stored copy went to make
// room. Nothing said it was open, so the gate took it for a new document, and
// what was drawn on it was never saved.
describe('a workspace document reopened at startup without its stored copy', () => {
  function startWith(permission: 'owner' | 'viewer') {
    useDocumentRegistry.setState({
      entries: { [OPEN_DOC_ID]: { record: workspaceRecord(permission), isLoading: false } },
      activeDocumentId: null,
    });
    usePersistenceStore.setState({ currentDocumentId: null, documents: {} });
    localStorage.setItem(STORAGE_KEYS.CURRENT_DOCUMENT, OPEN_DOC_ID);
    initializePersistence();
    expect(usePersistenceStore.getState()).toMatchObject({ currentDocumentId: OPEN_DOC_ID, relayDocContentPending: true });
  }
  afterEach(() => usePersistenceStore.setState({ relayDocContentPending: false, isAwaitingRelayLoad: false }));

  it('is the open one to the read-only gate too', () => {
    startWith('owner');
    expect(activeDocReadOnlyReason()).toBeNull();
    setNotHereYet(OPEN_DOC_ID);
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
  });

  it("is view only when it's a viewer's", () => {
    startWith('viewer');
    expect(activeDocReadOnlyReason()).toBe('view-only');
  });
});

describe('an editable open document (for contrast)', () => {
  beforeEach(() => openEditableDocument());

  it('renames', async () => {
    usePersistenceStore.getState().renameDocument('Renamed');
    expect(shownName()).toBe('Renamed');
    expect(useDocumentRegistry.getState().getRecord(OPEN_DOC_ID)?.name).toBe('Renamed');
    expect(await usePersistenceStore.getState().renameDocumentById(OPEN_DOC_ID, 'Again')).toEqual({ ok: true });
    expect(shownName()).toBe('Again');
  });
});
