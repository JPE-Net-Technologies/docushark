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
import { usePersistenceStore } from './persistenceStore';
import { useDocumentRegistry } from './documentRegistry';
import { setMovingToTrash } from './movingToTrash';
import { OPEN_DOC_ID, closeDocument, openEditableDocument, openReadOnlyDocument } from '../test/openDocument';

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

describe.each(['view-only', 'moving-to-trash'] as const)('the title of a read-only document (%s)', (why) => {
  beforeEach(() => openReadOnlyDocument(why));

  it("can't be renamed", () => {
    usePersistenceStore.getState().renameDocument('Renamed');
    expect(shownName()).toBe('Plan');
    expect(usePersistenceStore.getState().documents[OPEN_DOC_ID]?.name).toBe('Plan');
    expect(useDocumentRegistry.getState().getRecord(OPEN_DOC_ID)?.name).toBe('Plan');
  });

  it("can't be renamed by id either, and says so", async () => {
    const result = await usePersistenceStore.getState().renameDocumentById(OPEN_DOC_ID, 'Renamed');
    expect(result).toEqual({ ok: false, reason: why === 'view-only' ? 'read-only' : 'moving-to-trash' });
    expect(shownName()).toBe('Plan');
  });

  it("can't be tagged", async () => {
    const result = await usePersistenceStore.getState().setDocumentTags(OPEN_DOC_ID, ['plans']);
    expect(result).toEqual({ ok: false, reason: why === 'view-only' ? 'read-only' : 'moving-to-trash' });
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
