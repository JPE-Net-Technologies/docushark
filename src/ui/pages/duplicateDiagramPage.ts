/**
 * Duplicate a diagram (DSK-284): the one way the page strip and the Pages
 * sidebar do it.
 *
 * A copy made while the shared document is offline is marked pending-sync, as
 * a new page is (`addPage`, JP-335). Unmarked, the reconnect's page-list
 * adoption took its absence from the relay's list for a delete and dropped it.
 */

import { sharedDocOffline } from '../../collaboration/sharedDocOffline';
import { usePageStore } from '../../store/pageStore';
import { usePendingSyncPages } from '../../store/pendingSyncPages';
import { usePersistenceStore } from '../../store/persistenceStore';

/** Duplicate diagram `pageId` and return the copy's id, or null when it can't. Doesn't open it. */
export function duplicateDiagramPage(pageId: string): string | null {
  const copyId = usePageStore.getState().duplicatePage(pageId);
  if (copyId && sharedDocOffline()) {
    const docId = usePersistenceStore.getState().currentDocumentId;
    if (docId) usePendingSyncPages.getState().markPending(copyId, docId);
  }
  return copyId;
}
