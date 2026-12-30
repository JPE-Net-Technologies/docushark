/**
 * Trash store (JP-291)
 *
 * The client-side substrate behind the Documents "Trash" bin. It aggregates the
 * trashed documents the user can recover or purge, and orchestrates the *async*
 * blob reclaim around the otherwise-synchronous `TrashStorage` calls.
 *
 * Three kinds of document end up in the trash (see the parent ask, JP-175):
 *
 *  - **local**    — a personal document the user soft-deleted.
 *  - **stranded** — a relay document hard-deleted out from under us; we kept the
 *    last local copy rather than wiping it.
 *  - (future) **relay-soft** — a relay-side soft-delete still restorable on the
 *    server (JP-294). It lives on the relay, not here; when that lands it gets
 *    its own source and is unioned into the view — this store's shape leaves
 *    room for it without a reshape.
 *
 * **Blob lifetime.** Trashing never releases a document's blobs; they're kept
 * alive while the doc sits in trash because `BlobGarbageCollector` unions the
 * trash mark-set in. Purging / emptying / expiring an entry removes it from that
 * set, so a GC pass right after reclaims the now-unreferenced bytes. Restore
 * puts the document back into the active index, so its blobs stay referenced and
 * are never collected.
 */

import { create } from 'zustand';
import { nanoid } from 'nanoid';
import type { DiagramDocument } from '../types/Document';
import { getDocumentMetadata } from '../types/Document';
import { collectBlobReferences } from '../storage/AssetBundler';
import { blobStorage } from '../storage/BlobStorage';
import { BlobGarbageCollector } from '../storage/BlobGarbageCollector';
import { RelayDocumentCache } from '../storage/RelayDocumentCache';
import {
  getTrashItems,
  getTrashItem,
  isInTrash,
  getTrashedBlobReferences,
  moveToTrash,
  settleTrashMove,
  recoverFromTrash,
  returnToTrash,
  permanentlyDeleteFromTrash,
  emptyTrash,
  cleanupExpiredTrash,
  type MoveToTrashOptions,
  type TrashItem,
  type TrashOrigin,
} from '../storage/TrashStorage';
import { usePersistenceStore, loadDocumentFromStorage } from './persistenceStore';
import { useCollectionStore } from './collectionStore';
import { isStorageFull } from './storageFull';

/**
 * A stranded copy as a new personal document: a new id, with no workspace
 * owner or shares (DSK-13). Its content, blob references included, is kept
 * whole, so its files stay alive.
 */
export function asPersonalCopy(doc: DiagramDocument): DiagramDocument {
  const { ownerId: _owner, sharedWith: _shares, upToDateAt: _from, isInSyncData: _synced, ...rest } = doc;
  return { ...rest, id: nanoid() };
}

/** Reused so the incremental ref cache survives across reclaim passes. */
const gc = new BlobGarbageCollector(blobStorage);

/**
 * Reclaim blobs no longer referenced by any active OR trashed document, or an
 * offline copy. Called after an entry leaves the trash (purge/empty/expire),
 * and after an offline copy is removed. Best-effort — a failure just leaves the
 * bytes for the next sweep; it must never break the trash op.
 */
export async function reclaimOrphanedBlobs(only?: string[]): Promise<void> {
  try {
    await gc.collectGarbageIncremental(only ? { only: new Set(only) } : {});
  } catch (error) {
    console.warn('[trashStore] blob reclaim failed (will retry next sweep):', error);
  }
}

/**
 * Bytes that emptying the Trash would reclaim: blobs referenced *only* by
 * trashed documents (not by any active document). Used by the Trash view's
 * "Empty Trash" affordance to show what the fire button frees (JP-293).
 */
export async function getTrashReclaimableBytes(): Promise<number> {
  const trashRefs = getTrashedBlobReferences();
  if (trashRefs.size === 0) return 0;

  // Blob hashes still referenced by an active (non-trashed) document.
  const activeRefs = new Set<string>();
  for (const meta of usePersistenceStore.getState().getDocumentList()) {
    const doc = loadDocumentFromStorage(meta.id);
    doc?.blobReferences?.forEach((h) => activeRefs.add(h));
  }
  // Or by an offline copy (DSK-310), whose files emptying the Trash keeps.
  (await RelayDocumentCache.blobReferences())?.forEach((h) => activeRefs.add(h));

  const reclaimable = [...trashRefs].filter((h) => !activeRefs.has(h));
  if (reclaimable.length === 0) return 0;

  const sizeByHash = new Map((await blobStorage.listAllBlobs()).map((b) => [b.id, b.size]));
  return reclaimable.reduce((sum, h) => sum + (sizeByHash.get(h) ?? 0), 0);
}

interface TrashState {
  /** Trashed documents, newest first. Mirror of `TrashStorage.getTrashItems()`. */
  items: TrashItem[];
}

interface TrashActions {
  /** Reload the in-memory list from storage. */
  refresh: () => void;

  /** Soft-delete a personal document into the trash (category 2). */
  /** False when the Trash had no room to keep it. */
  trashLocal: (doc: DiagramDocument, options?: Pick<MoveToTrashOptions, 'behind' | 'pending'>) => boolean;

  /**
   * Strand a relay document into the trash (category 3): it was hard-deleted on
   * the relay, but we keep our last local copy here rather than wiping it.
   */
  /**
   * Keep a workspace document's copy in Trash. False when Trash couldn't take
   * it (storage full): nothing changed, and the copy is still all there is.
   * `write` makes room for it (DSK-315).
   */
  trashStranded: (
    doc: DiagramDocument,
    origin: TrashOrigin,
    write?: (key: string, value: string) => boolean,
    options?: { pending?: boolean },
  ) => boolean;

  /**
   * Finish a `pending` move once the document was deleted: Trash keeps to its
   * limit again, and the document leaves its collection. Until then a refused
   * delete costs nothing: no older item went, and the collection stayed.
   */
  settle: (id: string) => Promise<void>;

  /**
   * End a `pending` move whose copy stays in Trash though the document wasn't
   * deleted (it replaced an older copy there): it counts toward the limit
   * again. The document keeps its collection.
   */
  release: (id: string) => Promise<void>;

  /**
   * Restore a trashed document. Both kinds come back as a *local* document — a
   * stranded relay doc can't return to a relay that deleted it. Returns false
   * if the bytes couldn't be read, or if there's no room for it outside, and
   * then it stays in the Trash. {@link notRestored} has the words.
   */
  restore: (id: string) => Promise<boolean>;

  /** Permanently delete one entry and reclaim its blobs. */
  purge: (id: string) => Promise<void>;

  /** Empty the entire trash and reclaim freed blobs. Returns items removed. */
  emptyAll: () => Promise<number>;

  /**
   * Remove expired entries and reclaim their blobs. Safe to call on app start.
   * Returns the number of entries swept.
   */
  expireSweep: () => Promise<number>;
}

export const useTrashStore = create<TrashState & TrashActions>((set, get) => ({
  items: [],

  refresh: () => set({ items: getTrashItems() }),

  trashLocal: (doc, options) => {
    const kept = moveToTrash(doc, getDocumentMetadata(doc), undefined, {
      ...options,
      kind: 'local',
      blobReferences: collectBlobReferences(doc),
    });
    if (!kept) return false;
    get().refresh();
    // Trashing removes the doc from the active set, so drop its collection
    // enrollment too — otherwise the collection keeps counting it as a member
    // (JP-418). Restore brings it back Unassigned.
    useCollectionStore.getState().assignDocument(doc.id, null);
    return true;
  },

  trashStranded: (doc, origin, write, options) => {
    const pending = options?.pending === true;
    const kept = moveToTrash(doc, getDocumentMetadata(doc), undefined, {
      kind: 'stranded',
      origin,
      blobReferences: collectBlobReferences(doc),
      ...(write ? { write } : {}),
      ...(pending ? { pending: true } : {}),
    });
    if (!kept) return false;
    get().refresh();
    // See trashLocal: drop collection enrollment for the stranded doc (JP-418).
    // A pending move keeps it until `settle`.
    if (!pending) useCollectionStore.getState().assignDocument(doc.id, null);
    return true;
  },

  settle: async (id) => {
    const dropped = settleTrashMove(id);
    get().refresh();
    useCollectionStore.getState().assignDocument(id, null);
    if (dropped > 0) await reclaimOrphanedBlobs();
  },

  release: async (id) => {
    const dropped = settleTrashMove(id);
    get().refresh();
    if (dropped > 0) await reclaimOrphanedBlobs();
  },

  restore: async (id) => {
    const kind = getTrashItem(id)?.kind;
    const result = recoverFromTrash(id);
    if (!result.success || !result.document) return false;
    // A stranded copy came from a workspace document that may still exist (its
    // access was revoked, DSK-13). Under the old id it would collide with that
    // document as soon as it's moved back to a workspace, so it comes back as a
    // personal copy with a new id (JP-183's restore-as-a-new-id). The user's own
    // trashed documents keep theirs, unless a backup has brought the document
    // back meanwhile: the two then stand side by side.
    const copy = kind === 'stranded' || loadDocumentFromStorage(id) !== null;
    const doc = copy ? asPersonalCopy(result.document) : result.document;
    try {
      usePersistenceStore.getState().adoptDocument(doc);
    } catch (error) {
      // It isn't stored outside then, not even in part: back to where it was.
      if (result.item) returnToTrash(result.item, result.document);
      get().refresh();
      if (isStorageFull(error)) return false;
      throw error;
    }
    get().refresh();
    return true;
  },

  purge: async (id) => {
    permanentlyDeleteFromTrash(id);
    get().refresh();
    await reclaimOrphanedBlobs();
  },

  emptyAll: async () => {
    const removed = emptyTrash();
    get().refresh();
    await reclaimOrphanedBlobs();
    return removed;
  },

  expireSweep: async () => {
    const swept = cleanupExpiredTrash();
    if (swept > 0) {
      get().refresh();
      await reclaimOrphanedBlobs();
    }
    return swept;
  },
}));

/** What to say when `restore` answers false. */
export function notRestored(id: string, name: string): string {
  return isInTrash(id)
    ? `There’s no room on this device to restore “${name}”. It’s still in the Trash. Settings → Storage shows what uses the space.`
    : 'Couldn’t restore — the document is no longer in the Trash.';
}

export default useTrashStore;
