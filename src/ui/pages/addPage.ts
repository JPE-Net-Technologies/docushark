/**
 * Add a page of either kind (DSK-261): one home for what the tab rows and the
 * phone's Pages sheet do when a page is added.
 *
 * Allowed offline (JP-335): a page created while the shared document is
 * offline is marked pending-sync, so the reconnect's page-list prune spares it
 * and the reconnect handoff uploads it (its fresh id means its content can't
 * collide with anything).
 */

import { sharedDocOffline } from '../../collaboration/sharedDocOffline';
import { usePageStore } from '../../store/pageStore';
import { usePendingSyncPages } from '../../store/pendingSyncPages';
import { usePersistenceStore } from '../../store/persistenceStore';
import { useRichTextPagesStore } from '../../store/richTextPagesStore';
import type { PageKind } from './pageLabel';

/** Where a new writing page goes: a place in the order, and a page it's a subpage of (DSK-262). */
export interface AddPageOptions {
  index?: number;
  parentId?: string;
}

/**
 * Create a page and return its id. Doesn't open it. It goes at the end of its
 * kind's order unless a writing page's `options` place it.
 */
export function addPage(kind: PageKind, options: AddPageOptions = {}): string {
  const id =
    kind === 'prose'
      ? useRichTextPagesStore.getState().createPage(undefined, undefined, undefined, options)
      : usePageStore.getState().createPage();
  if (sharedDocOffline()) {
    const docId = usePersistenceStore.getState().currentDocumentId;
    if (docId) usePendingSyncPages.getState().markPending(id, docId);
  }
  return id;
}
