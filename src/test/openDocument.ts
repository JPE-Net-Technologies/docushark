/**
 * Open a document for a test through the real stores the read-only gate reads
 * (`activeDocReadOnlyReason` in `src/store/documentRegistry.ts`): the document
 * registry, the documents moving to Trash, and the one that isn't here yet.
 */
import { useDocumentRegistry, type ReadOnlyReason } from '../store/documentRegistry';
import { setMovingToTrash, useMovingToTrashStore } from '../store/movingToTrash';
import { setNotHereYet } from '../store/notHereYet';
import type { Permission, RemoteDocument } from '../types/DocumentRegistry';

/** The id the open document has in these tests. */
export const OPEN_DOC_ID = 'open-doc';

/** A workspace document this person holds `permission` on. */
export function workspaceRecord(permission: Permission, id = OPEN_DOC_ID): RemoteDocument {
  return {
    type: 'remote',
    id,
    name: 'Plan',
    pageCount: 1,
    createdAt: 1,
    modifiedAt: 1,
    relayId: 'relay',
    workspaceId: 'ws',
    ownerId: 'owner',
    ownerName: 'Owner',
    permission,
    syncState: 'synced',
    lastSyncedAt: 1,
  };
}

/** Open a workspace document as its editor. */
export function openEditableDocument(): void {
  useDocumentRegistry.setState({
    entries: { [OPEN_DOC_ID]: { record: workspaceRecord('editor'), isLoading: false } },
    activeDocumentId: OPEN_DOC_ID,
  });
}

/**
 * Open a document that can't be edited here: one shared with this person as a
 * viewer, or an editable one on its way to Trash or not fully on this device.
 */
export function openReadOnlyDocument(why: ReadOnlyReason = 'view-only'): void {
  if (why === 'view-only') {
    useDocumentRegistry.setState({
      entries: { [OPEN_DOC_ID]: { record: workspaceRecord('viewer'), isLoading: false } },
      activeDocumentId: OPEN_DOC_ID,
    });
    return;
  }
  openEditableDocument();
  if (why === 'moving-to-trash') setMovingToTrash(OPEN_DOC_ID, true);
  else setNotHereYet(OPEN_DOC_ID);
}

/** No document open, and nothing said of any. */
export function closeDocument(): void {
  useDocumentRegistry.setState({ entries: {}, activeDocumentId: null });
  useMovingToTrashStore.setState({ moving: {} });
  setNotHereYet(null);
}
