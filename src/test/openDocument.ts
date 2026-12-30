/**
 * Open a document for a test through the real stores the read-only gate reads
 * (`activeDocReadOnlyReason` in `src/store/documentRegistry.ts`): the document
 * registry, the documents moving to Trash, and the one that can't go live.
 */
import { useConnectionStore } from '../store/connectionStore';
import { useDocumentRegistry, type ReadOnlyReason } from '../store/documentRegistry';
import { setMovingToTrash, useMovingToTrashStore } from '../store/movingToTrash';
import { clearNotLive, setNotLive } from '../store/notLive';
import { useTransferStore } from '../store/transferStore';
import type { Permission, RemoteDocument } from '../types/DocumentRegistry';

/** Every reason the gate can give, for what each surface does about it. */
export const READ_ONLY_REASONS = ['view-only', 'moving-to-trash', 'moving-to-personal', 'moving-to-workspace', 'not-here-yet', 'content-lost'] as const satisfies readonly ReadOnlyReason[];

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
 * viewer, or an editable one on its way elsewhere or that can't go live. This
 * person is signed in: the words for the last go by that.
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
  useConnectionStore.setState({ token: 'signed in' });
  if (why === 'moving-to-trash') setMovingToTrash(OPEN_DOC_ID, true);
  else if (why === 'moving-to-personal') useTransferStore.getState().begin(OPEN_DOC_ID, 'to-personal');
  else if (why === 'moving-to-workspace') useTransferStore.getState().begin(OPEN_DOC_ID, 'to-relay');
  else setNotLive(OPEN_DOC_ID, why);
}

/** No document open, and nothing said of any. */
export function closeDocument(): void {
  useDocumentRegistry.setState({ entries: {}, activeDocumentId: null });
  useMovingToTrashStore.setState({ moving: {} });
  useTransferStore.getState().reset();
  useConnectionStore.setState({ token: null });
  clearNotLive();
}
