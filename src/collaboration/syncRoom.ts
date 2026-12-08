/**
 * A workspace document's sync database on this device: the y-indexeddb room
 * named by `collabIdbRoom`, where an open document's CRDT updates are kept so
 * it can be opened and edited offline.
 *
 * Emptying one safely (DSK-310): it can hold edits the workspace doesn't have
 * yet, and another tab may be writing to it.
 */

import { applyUpdate, Doc as YDoc } from 'yjs';

/** The stores y-indexeddb keeps a room in. */
const ROOM_STORES = ['updates', 'custom'];

/**
 * Whether the workspace already has everything `updates` hold: added to its
 * state (`workspace`, or null when it has none), they change nothing. An
 * update that can't be read, or that builds on one found nowhere, counts as
 * something it lacks.
 */
export function workspaceHasAll(workspace: Uint8Array | null, updates: Uint8Array[]): boolean {
  const doc = new YDoc();
  try {
    if (workspace) applyUpdate(doc, workspace);
    let added = false;
    doc.on('update', () => {
      added = true;
    });
    for (const update of updates) applyUpdate(doc, update);
    return !added && doc.store.pendingStructs === null && doc.store.pendingDs === null;
  } catch {
    return false;
  } finally {
    doc.destroy();
  }
}

/** Open an IndexedDB database that exists; null when there is none by that name. */
function openExisting(name: string): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    let missing = false;
    request.onupgradeneeded = () => {
      // Opening a name makes the database: undo that.
      missing = true;
      request.transaction?.abort();
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => (missing ? resolve(null) : reject(request.error));
  });
}

/**
 * Empty a room if `decide` says so, given its updates. Reading, deciding and
 * emptying are one transaction, so an edit another tab saves meanwhile waits
 * until after, and isn't lost with the rest. Emptied rather than deleted:
 * deleting closes the database under a tab that has the document open, whose
 * later edits would then not be kept.
 *
 * Resolves to whether the room is empty now, as one that doesn't exist is.
 */
export async function clearRoomIf(room: string, decide: (updates: Uint8Array[]) => boolean): Promise<boolean> {
  if (typeof indexedDB === 'undefined') return decide([]);
  const db = await openExisting(room);
  if (!db) return decide([]);
  const stores = ROOM_STORES.filter((name) => db.objectStoreNames.contains(name));
  if (!stores.includes('updates')) {
    db.close();
    return decide([]);
  }
  try {
    return await new Promise<boolean>((resolve, reject) => {
      let cleared = false;
      const transaction = db.transaction(stores, 'readwrite');
      transaction.oncomplete = () => resolve(cleared);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
      const updates = transaction.objectStore('updates').getAll();
      updates.onsuccess = () => {
        if (!decide(updates.result as Uint8Array[])) return;
        for (const name of stores) transaction.objectStore(name).clear();
        cleared = true;
      };
    });
  } finally {
    db.close();
  }
}
