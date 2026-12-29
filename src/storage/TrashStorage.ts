/**
 * Soft delete and document recovery utilities.
 *
 * Provides a "trash" system for documents, allowing recovery
 * of recently deleted items. Uses localStorage for tracking
 * deleted documents with metadata.
 */

import { nanoid } from 'nanoid';
import type { DiagramDocument, DocumentMetadata } from '../types/Document';

// ============ Storage Keys ============

/** Storage key for trash metadata */
const TRASH_KEY = 'docushark-trash';

/** Storage prefix for trashed documents */
const TRASH_PREFIX = 'docushark-trash-doc-';

// ============ Configuration ============

/** Default retention period in milliseconds (7 days) */
const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Maximum number of items in trash */
export const MAX_TRASH_ITEMS = 50;

/**
 * How long a Move to Trash waits for the workspace's answer before its copy
 * counts toward the limit anyway (DSK-315): the app may have closed mid-move,
 * and no answer would ever come.
 */
const PENDING_MOVE_MS = 5 * 60 * 1000;

// ============ Types ============

/**
 * Why a document is in the trash.
 *
 * - `local`    — a personal document the user soft-deleted (category 2).
 * - `stranded` — a relay document hard-deleted out from under us; we kept the
 *   last local copy here rather than wiping it (category 3, JP-175).
 *
 * A future `relay-soft` kind (category 1, a relay-side soft-delete that's still
 * restorable on the server) is intentionally NOT stored here — it lives on the
 * relay and is unioned into the trash view by its own source. See JP-294.
 */
export type TrashKind = 'local' | 'stranded';

/**
 * Provenance for a stranded relay document, so the trash UI can show where it
 * came from (and a future restore-to-relay path has what it needs).
 */
export interface TrashOrigin {
  relayId: string;
  ownerId?: string;
  /** Last time we were in sync with the relay before it was deleted. */
  lastSyncedAt?: number;
}

/**
 * Metadata for a trashed document.
 */
export interface TrashItem {
  /** Original document ID */
  id: string;
  /** Document name */
  name: string;
  /** When the document was deleted */
  deletedAt: number;
  /** When the document will be permanently deleted */
  expiresAt: number;
  /** Original document metadata */
  originalMetadata: DocumentMetadata;
  /**
   * Why this document is in the trash. Optional for backward-compat with items
   * written before JP-291; absent is treated as `'local'`.
   */
  kind?: TrashKind;
  /** Origin of a stranded relay document (kind === 'stranded'). */
  origin?: TrashOrigin;
  /**
   * Blob hashes this document references, snapshotted at trash time. Lets the
   * blob GC keep these blobs alive while the doc sits in trash WITHOUT loading
   * the full document on every sweep (JP-291). Optional for backward-compat;
   * absent falls back to reading the stored document.
   */
  blobReferences?: string[];
  /**
   * When a Move to Trash the workspace hasn't answered yet put this copy here
   * (DSK-315). Until the answer, or `PENDING_MOVE_MS`, the copy neither counts
   * toward the limit nor goes to make room, so a delete the workspace refuses
   * costs Trash nothing, whatever else is written meanwhile, by any tab. Kept
   * in the list, not in memory, so other tabs and a reload see it too.
   */
  pendingSince?: number;
}

/** Options for {@link moveToTrash} beyond the legacy `retentionMs` positional. */
export interface MoveToTrashOptions {
  kind?: TrashKind;
  origin?: TrashOrigin;
  /**
   * Blob hashes the document references. When omitted, falls back to the
   * document's own `blobReferences` array. Callers that have the canonical
   * whole-document walk (`collectBlobReferences`) should pass it explicitly.
   */
  blobReferences?: string[];
  /**
   * Writes to localStorage, saying whether it fit. A stranded document's copy
   * is often the only one left, so its caller makes room (DSK-315). By default
   * a plain write, which a full storage refuses.
   */
  write?: (key: string, value: string) => boolean;
  /**
   * A Move to Trash the workspace hasn't answered (`TrashItem.pendingSince`):
   * Move to Trash takes the copy before the workspace deletes the document,
   * and a delete it then refuses mustn't have cost Trash an item (DSK-315).
   * `settleTrashMove` or a purge ends it.
   */
  pending?: boolean;
  /**
   * Items this one goes behind, by id. A full Trash drops the last in its
   * list, so of several documents moved at once the last edited stay in front.
   */
  behind?: ReadonlySet<string>;
}

function plainWrite(key: string, value: string): boolean {
  localStorage.setItem(key, value);
  return true;
}

/**
 * Result of a recovery attempt.
 */
export interface RecoveryResult {
  success: boolean;
  document?: DiagramDocument;
  /** Its place in the list, for {@link returnToTrash}. */
  item?: TrashItem;
  error?: string;
}

// ============ Trash Management ============

/**
 * Get list of items currently in trash.
 */
export function getTrashItems(): TrashItem[] {
  try {
    const json = localStorage.getItem(TRASH_KEY);
    if (!json) return [];

    const items = JSON.parse(json) as TrashItem[];

    // Filter out expired items on read
    const now = Date.now();
    return items.filter((item) => item.expiresAt > now);
  } catch (error) {
    console.error('[Trash] Failed to read trash items:', error);
    return [];
  }
}

/**
 * Get raw trash items without filtering (for cleanup operations).
 */
function getRawTrashItems(): TrashItem[] {
  try {
    const json = localStorage.getItem(TRASH_KEY);
    if (!json) return [];
    return JSON.parse(json) as TrashItem[];
  } catch (error) {
    console.error('[Trash] Failed to read raw trash items:', error);
    return [];
  }
}

/**
 * Save trash items list.
 */
function saveTrashItems(items: TrashItem[]): void {
  try {
    localStorage.setItem(TRASH_KEY, JSON.stringify(items));
  } catch (error) {
    console.error('[Trash] Failed to save trash items:', error);
  }
}

/**
 * Move a document to trash (soft delete).
 *
 * @param doc The document to trash
 * @param metadata The document's metadata
 * @param retentionMs How long to keep in trash (default: 7 days)
 * @returns True if successful
 */
export function moveToTrash(
  doc: DiagramDocument,
  metadata: DocumentMetadata,
  retentionMs: number = DEFAULT_RETENTION_MS,
  options: MoveToTrashOptions = {}
): boolean {
  const write = options.write ?? plainWrite;
  const trashKey = `${TRASH_PREFIX}${doc.id}`;
  // A document can be in Trash already (stranded twice, DSK-282): what it held
  // goes back if this move doesn't finish.
  let previous: string | null = null;
  let written = false;
  let apartKey: string | null = null;
  try {
    const now = Date.now();
    previous = localStorage.getItem(trashKey);
    const body = JSON.stringify(doc);
    const listed = getRawTrashItems();

    // Deleted, brought back from a backup and deleted again, a document comes
    // here twice, and each version can hold work the other doesn't: the earlier
    // one gets an id of its own. Stranded again (DSK-282), or moved while an
    // earlier move waits for its answer, it's the same document further on, and
    // takes the place of the one before.
    const earlier = listed.find((item) => item.id === doc.id);
    const isFurtherOn = earlier?.pendingSince !== undefined || (options.kind === 'stranded' && earlier?.kind === 'stranded');
    const apart = earlier && previous !== null && previous !== body && !isFurtherOn ? underOwnId(earlier, previous) : null;
    if (apart) {
      apartKey = `${TRASH_PREFIX}${apart.item.id}`;
      if (!write(apartKey, apart.body)) return false;
    }

    // Save document to trash storage
    if (!write(trashKey, body)) throw new Error('No room for the document in Trash');
    written = true;

    // Create trash item metadata
    const trashItem: TrashItem = {
      id: doc.id,
      name: doc.name,
      deletedAt: now,
      expiresAt: now + retentionMs,
      originalMetadata: metadata,
      kind: options.kind ?? 'local',
      blobReferences: options.blobReferences ?? doc.blobReferences ?? [],
    };
    if (options.origin) trashItem.origin = options.origin;
    // This move replaces whatever move of the document was pending.
    if (options.pending) trashItem.pendingSince = now;

    // Add to trash list. A document already in Trash is replaced, not listed
    // twice: its body was just overwritten under the same key, and a document
    // can be stranded twice (deleted elsewhere, then its left-behind saves kept,
    // DSK-282).
    const items = listed.flatMap((item) => (item.id !== doc.id ? [item] : apart ? [apart.item] : []));
    items.splice(items.reduce((at, { id }, i) => (options.behind?.has(id) ? i + 1 : at), 0), 0, trashItem);

    const { kept, dropped } = trimmed(items);

    // Listed, or it isn't in Trash: a body nothing lists is never shown, nor
    // ever cleared.
    if (!write(TRASH_KEY, JSON.stringify(kept))) throw new Error('No room to list the document in Trash');

    // Permanently delete what the list dropped, once it no longer names them.
    for (const item of dropped) {
      permanentlyDeleteTrashItem(item.id);
    }
    return true;
  } catch (error) {
    console.error('[Trash] Failed to move document to trash:', error);
    if (apartKey) localStorage.removeItem(apartKey);
    if (written) {
      try {
        if (previous === null) localStorage.removeItem(trashKey);
        else localStorage.setItem(trashKey, previous);
      } catch {
        // The older copy doesn't fit back: the item listed for it now holds
        // this newer one, which loses nothing.
      }
    }
    return false;
  }
}

/** An item and its stored document under a new id. Null when what's stored can't be read: nobody could restore it. */
function underOwnId(item: TrashItem, stored: string): { item: TrashItem; body: string } | null {
  try {
    const id = nanoid();
    const body = JSON.stringify({ ...(JSON.parse(stored) as DiagramDocument), id });
    return { item: { ...item, id, originalMetadata: { ...item.originalMetadata, id } }, body };
  } catch {
    return null;
  }
}

/**
 * Recover a document from trash.
 *
 * @param id The document ID to recover
 * @returns Recovery result with document if successful
 */
export function recoverFromTrash(id: string): RecoveryResult {
  try {
    // Load document from trash storage
    const trashKey = `${TRASH_PREFIX}${id}`;
    const json = localStorage.getItem(trashKey);

    if (!json) {
      return { success: false, error: 'Document not found in trash' };
    }

    const doc = JSON.parse(json) as DiagramDocument;
    const item = getRawTrashItems().find((listed) => listed.id === id);

    // Remove from trash
    removeFromTrashList(id);
    localStorage.removeItem(trashKey);

    return { success: true, document: doc, ...(item && { item }) };
  } catch (error) {
    console.error('[Trash] Failed to recover document:', error);
    return { success: false, error: 'Failed to recover document' };
  }
}

/**
 * Put back what {@link recoverFromTrash} took out and found no room outside, in
 * its old place in the list. The room it had here is free again.
 */
export function returnToTrash(item: TrashItem, document: DiagramDocument): void {
  localStorage.setItem(`${TRASH_PREFIX}${item.id}`, JSON.stringify(document));
  const items = getRawTrashItems().filter((other) => other.id !== item.id);
  const older = items.findIndex((other) => other.deletedAt <= item.deletedAt);
  items.splice(older === -1 ? items.length : older, 0, item);
  saveTrashItems(items);
}

/** Whether a pending move's copy still waits for the workspace's answer. */
function isPending(item: TrashItem, now: number): boolean {
  return item.pendingSince !== undefined && Math.abs(now - item.pendingSince) < PENDING_MOVE_MS;
}

/**
 * The list to keep, newest first, and what it drops: expired items, and the
 * oldest past the limit. Pending moves neither count nor go.
 */
function trimmed(items: TrashItem[]): { kept: TrashItem[]; dropped: TrashItem[] } {
  const now = Date.now();
  const kept: TrashItem[] = [];
  const dropped: TrashItem[] = [];
  let counted = 0;
  for (const item of items) {
    if (isPending(item, now)) kept.push(item);
    else if (item.expiresAt <= now || counted >= MAX_TRASH_ITEMS) dropped.push(item);
    else {
      kept.push(item);
      counted += 1;
    }
  }
  return { kept, dropped };
}

/**
 * End a pending Move to Trash: the workspace answered. Its item now counts
 * toward the limit, so the oldest items past it go, once the list no longer
 * names them, with any that expired. Returns how many went: none when the
 * shorter list can't be written.
 */
export function settleTrashMove(id: string): number {
  let settled = false;
  const items = getRawTrashItems().map((item) => {
    if (item.id !== id || item.pendingSince === undefined) return item;
    settled = true;
    const { pendingSince: _answered, ...rest } = item;
    return rest;
  });
  const { kept, dropped } = trimmed(items);
  if (!settled && dropped.length === 0) return 0;
  try {
    localStorage.setItem(TRASH_KEY, JSON.stringify(kept));
  } catch (error) {
    console.error('[Trash] Failed to trim the trash list:', error);
    return 0;
  }
  for (const item of dropped) permanentlyDeleteTrashItem(item.id);
  return dropped.length;
}

/**
 * Permanently delete a document from trash.
 *
 * @param id The document ID to permanently delete
 * @returns True if successful
 */
export function permanentlyDeleteFromTrash(id: string): boolean {
  try {
    removeFromTrashList(id);
    permanentlyDeleteTrashItem(id);
    return true;
  } catch (error) {
    console.error('[Trash] Failed to permanently delete:', error);
    return false;
  }
}

/**
 * Empty the entire trash (permanent delete all).
 *
 * @returns Number of items deleted
 */
export function emptyTrash(): number {
  const now = Date.now();
  let deleted = 0;

  // Every listed copy goes, expired ones too: once the list is empty nothing
  // would ever find them (DSK-315). Only those Trash still showed are counted.
  for (const item of getRawTrashItems()) {
    try {
      permanentlyDeleteTrashItem(item.id);
      if (item.expiresAt > now) deleted++;
    } catch (error) {
      console.error(`[Trash] Failed to delete ${item.id}:`, error);
    }
  }

  saveTrashItems([]);
  return deleted;
}

/**
 * Clean up expired trash items.
 * Call this periodically to free storage.
 *
 * @returns Number of items cleaned up
 */
export function cleanupExpiredTrash(): number {
  const items = getRawTrashItems(); // Use raw items to see expired ones
  const now = Date.now();
  let cleaned = 0;

  const validItems: TrashItem[] = [];

  for (const item of items) {
    if (item.expiresAt <= now) {
      // Expired - permanently delete
      try {
        permanentlyDeleteTrashItem(item.id);
        cleaned++;
      } catch (error) {
        console.error(`[Trash] Failed to cleanup ${item.id}:`, error);
      }
    } else {
      validItems.push(item);
    }
  }

  if (cleaned > 0) {
    saveTrashItems(validItems);
  }

  return cleaned;
}

/**
 * Get a single trash item by ID.
 */
export function getTrashItem(id: string): TrashItem | undefined {
  return getTrashItems().find((item) => item.id === id);
}

/**
 * Check if a document is in trash.
 */
export function isInTrash(id: string): boolean {
  return getTrashItems().some((item) => item.id === id);
}

/**
 * Get the number of items in trash.
 */
export function getTrashCount(): number {
  return getTrashItems().length;
}

/**
 * Read the full stored document for a trashed item, without recovering it
 * (leaves it in trash). Returns null if the bytes aren't present.
 */
export function getStoredTrashDocument(id: string): DiagramDocument | null {
  try {
    const json = localStorage.getItem(`${TRASH_PREFIX}${id}`);
    return json ? (JSON.parse(json) as DiagramDocument) : null;
  } catch (error) {
    console.error('[Trash] Failed to read stored trash document:', error);
    return null;
  }
}

/**
 * Collect every blob hash referenced by the documents currently in trash.
 *
 * This is the trash half of the blob GC mark-set (JP-291): the
 * `BlobGarbageCollector` is scan-based off the *active* document index, so a
 * trashed document would otherwise lose its blobs on the next sweep. Unioning
 * this into the mark-set keeps a trashed doc's blobs alive until it's purged,
 * emptied, or expires — at which point it leaves this set and the next sweep
 * reclaims them.
 *
 * Reads each item's snapshotted `blobReferences` (cheap); only falls back to
 * loading the stored document for legacy items written before JP-291.
 */
export function getTrashedBlobReferences(): Set<string> {
  const refs = new Set<string>();
  for (const item of getTrashItems()) {
    if (item.blobReferences) {
      item.blobReferences.forEach((hash) => refs.add(hash));
    } else {
      const doc = getStoredTrashDocument(item.id);
      doc?.blobReferences?.forEach((hash) => refs.add(hash));
    }
  }
  return refs;
}

// ============ Internal Helpers ============

/**
 * Remove an item from the trash list (but not storage).
 */
function removeFromTrashList(id: string): void {
  // The whole list: an expired item stays listed until the sweep removes it
  // with its copy. Writing back the filtered list left that copy where nothing
  // would ever find it (DSK-315).
  const items = getRawTrashItems();
  const filtered = items.filter((item) => item.id !== id);
  saveTrashItems(filtered);
}

/**
 * Permanently delete the document data from trash storage.
 */
function permanentlyDeleteTrashItem(id: string): void {
  const trashKey = `${TRASH_PREFIX}${id}`;
  localStorage.removeItem(trashKey);
}
