/**
 * Room in localStorage for stored documents (DSK-315).
 *
 * Opening a workspace document stores a copy of it here, and the space is
 * small: about 5 million characters for everything, personal documents, the
 * Trash and settings included. Nothing cleared those copies, so they filled it
 * until no document could be opened or saved.
 *
 * When a write doesn't fit, copies of workspace documents make room, the oldest
 * first. A copy goes only when it holds nothing that isn't kept elsewhere:
 * - not the document being written, nor the one open here;
 * - only when this session's listing shows the workspace's document at least
 *   as new;
 * - not when a save of it was refused for good (`refusedSaves.ts`): that work
 *   is in the copy alone (JP-127), and a listing made newer elsewhere (a
 *   rename, a collaborator's edit, a restore, another device's clock) doesn't
 *   show it was taken;
 * - not with a save queued in this tab, or a page made offline that is still
 *   to be sent from any tab. Another tab's queued save is in its queue and the
 *   offline cache, so its copy isn't all there is;
 * - not with whiteboard notes, a list of deleted ones, or PDF settings, which
 *   don't sync.
 *
 * The workspace has the rest, and the offline cache (IndexedDB) keeps the
 * document meanwhile; the next opening stores it again. If the write doesn't
 * fit even then, the copies are put back: they went for nothing.
 *
 * The file clean-up counts a stored copy's files as in use by reading its text.
 * A copy that goes leaves their ids behind ({@link KEPT_FILES_KEY}), so a file
 * that hasn't reached the workspace yet stays. Removing the copy from the
 * Storage page sends its files first, and lets them go.
 */

import { getSyncStateManager } from '../collaboration/SyncStateManager';
import { STORAGE_KEYS, type DiagramDocument } from '../types/Document';
import { pendingPagesForDoc, usePendingSyncPages } from './pendingSyncPages';
import { useRelayDocumentStore } from './relayDocumentStore';
import { forgetKeptFiles, readKeptFiles, writeKeptFiles } from './keptFiles';
import { readRefusedSaves } from './refusedSaves';

export { KEPT_FILES_KEY, forgetKeptFiles, keptFilesOf } from './keptFiles';

/** A file's id, its content's hash, wherever it's written. */
const FILE_ID = /[0-9a-f]{64}/g;

/** Whether a write was refused because storage is full. */
export function isStorageFull(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { name, code } = error as { name?: unknown; code?: unknown };
  // Firefox named it differently before it took the standard name.
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' || code === 22 || code === 1014;
}

/** Whether a document has a note on any of its boards. */
export function hasNotes(doc: DiagramDocument | null): boolean {
  const whiteboard = doc?.whiteboard as { boards?: Record<string, { notes?: object }>; notes?: object } | undefined;
  // `notes` on its own is the single-board format older documents have.
  const boards = [...Object.values(whiteboard?.boards ?? {}), { notes: whiteboard?.notes }];
  return boards.some((board) => Object.keys(board.notes ?? {}).length > 0);
}

/**
 * Whether a document has whiteboard notes, or remembers which were deleted:
 * both are kept on this device only. Without the second, the workspace's copy
 * would bring the deleted ones back.
 */
export function hasWhiteboardNotes(doc: DiagramDocument | null): boolean {
  return hasNotes(doc) || Object.keys(doc?.whiteboard?.deletedNotes ?? {}).length > 0;
}

interface Copy {
  id: string;
  key: string;
  text: string;
  modifiedAt: number;
}

/**
 * The documents with a page made offline still to be sent, in any tab: read
 * from storage rather than this tab's state. Null when it can't be read.
 */
function documentsWithPendingPages(): Set<string> | null {
  try {
    const name = usePendingSyncPages.persist.getOptions().name!;
    const pending = JSON.parse(localStorage.getItem(name) ?? '{}')?.state?.pending ?? {};
    return new Set(Object.values(pending as Record<string, string>));
  } catch {
    return null;
  }
}

/**
 * The copies that may go to make room, the oldest first. `keep` names the
 * documents that stay whatever they hold: the one being written, the open one.
 */
export function copiesThatMayGo(keep: ReadonlySet<string>): Copy[] {
  const pendingPages = documentsWithPendingPages();
  const refused = readRefusedSaves();
  // Unreadable: no copy can be told to have nothing pending, or nothing refused.
  if (pendingPages === null || refused === null) return [];
  const sync = getSyncStateManager();
  const listed = useRelayDocumentStore.getState().relayDocuments;
  const copies: Copy[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(STORAGE_KEYS.DOCUMENT_PREFIX)) continue;
    const id = key.slice(STORAGE_KEYS.DOCUMENT_PREFIX.length);
    if (keep.has(id) || refused[id] !== undefined) continue;
    const text = localStorage.getItem(key);
    // Written by JSON.stringify, so a workspace document's copy says exactly
    // this: a personal one needn't be parsed to be passed over.
    if (!text?.includes('"isRelayDocument":true')) continue;
    let doc: DiagramDocument;
    try {
      doc = JSON.parse(text) as DiagramDocument;
    } catch {
      continue;
    }
    if (doc?.isRelayDocument !== true) continue;
    // Unlisted, or newer than the listing: the copy may be all there is of it.
    const listedAt = listed[id]?.modifiedAt;
    if (typeof listedAt !== 'number' || typeof doc.modifiedAt !== 'number' || doc.modifiedAt > listedAt) continue;
    if (sync.hasPendingChanges(id) || pendingPagesForDoc(id).length > 0 || pendingPages.has(id)) continue;
    if (hasWhiteboardNotes(doc) || doc.pdfSettings) continue;
    copies.push({ id, key, text, modifiedAt: doc.modifiedAt });
  }
  return copies.sort((a, b) => a.modifiedAt - b.modifiedAt);
}

/**
 * Remove a copy, leaving its files' ids behind first. False when they can't be
 * written down even with the copy gone: the copy is put back, and stays.
 */
function letGo(copy: Copy): boolean {
  const files = [...new Set(copy.text.match(FILE_ID) ?? [])];
  if (files.length > 0) {
    const kept = readKeptFiles();
    kept[copy.id] = [...new Set([...(kept[copy.id] ?? []), ...files])];
    try {
      writeKeptFiles(kept);
    } catch {
      // No room even for this: the copy holds every one of these ids, and
      // more, so it fits once the copy is gone.
      localStorage.removeItem(copy.key);
      try {
        writeKeptFiles(kept);
        return true;
      } catch {
        try {
          localStorage.setItem(copy.key, copy.text);
        } catch {
          // Another tab took the room meanwhile. The offline cache still
          // counts the files as in use, if it has the document.
          console.error(`[storageRoom] The copy of ${copy.id} went, and its files couldn't be written down.`);
          return true;
        }
        return false;
      }
    }
  }
  localStorage.removeItem(copy.key);
  return true;
}

/** Put a copy back, and forget the files it left behind. */
function putBack(copy: Copy): void {
  try {
    localStorage.setItem(copy.key, copy.text);
    forgetKeptFiles([copy.id]);
  } catch {
    // Its files stay written down, so they stay in use.
  }
}

export interface MadeRoom {
  /** Whether the value was written. */
  stored: boolean;
  /** The documents whose copies went to make room for it. */
  gone: string[];
}

/**
 * What a document's write leaves free for the small writes that follow it:
 * the document index, the registry, the open document's id. Without it, a
 * write that just fits makes the next one fail, and that one makes no room.
 */
export const HEADROOM = 16_384;
const PROBE_KEY = 'docushark-room-probe';

/**
 * Until when looking for headroom is pointless: the last look let nothing go.
 * Every save would otherwise read and parse every copy again. A listing that
 * arrives or changes size meanwhile can let copies go, so it ends the pause:
 * before the first listing, nothing is listed, and no copy may go.
 */
let noHeadroom: { until: number; listed: number } | null = null;
const NO_HEADROOM_PAUSE_MS = 60_000;

function listedCount(): number {
  return Object.keys(useRelayDocumentStore.getState().relayDocuments).length;
}

function headroomPaused(): boolean {
  return noHeadroom !== null && Date.now() < noHeadroom.until && noHeadroom.listed === listedCount();
}

/** Tests: forget the pause. */
export function resetHeadroomPause(): void {
  noHeadroom = null;
}

/** Whether `HEADROOM` characters fit now. */
function hasHeadroom(): boolean {
  try {
    localStorage.setItem(PROBE_KEY, 'x'.repeat(HEADROOM));
    return true;
  } catch (error) {
    if (!isStorageFull(error)) throw error;
    return false;
  } finally {
    localStorage.removeItem(PROBE_KEY);
  }
}

/** Write, or say it didn't fit. Errors other than a full storage are thrown. */
function tryToWrite(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch (error) {
    if (!isStorageFull(error)) throw error;
    return false;
  }
}

/**
 * Write to localStorage, letting copies of workspace documents go to make room
 * when it's full. With `headroom`, they also go until `HEADROOM` characters are
 * left after it. If the write doesn't fit even then, they're put back. Errors
 * other than a full storage are thrown, with the copies put back.
 */
export function setItemMakingRoom(
  key: string,
  value: string,
  keep: ReadonlySet<string>,
  { headroom = false } = {},
): MadeRoom {
  let stored = tryToWrite(key, value);
  if (stored && (!headroom || headroomPaused() || hasHeadroom())) return { stored: true, gone: [] };
  const gone: Copy[] = [];
  try {
    for (const copy of copiesThatMayGo(keep)) {
      if (!letGo(copy)) continue;
      gone.push(copy);
      stored ||= tryToWrite(key, value);
      if (stored && (!headroom || hasHeadroom())) break;
    }
  } catch (error) {
    gone.forEach(putBack);
    throw error;
  }
  // Written, perhaps with less room after it than wanted: what went, went.
  if (stored) {
    if (headroom && !hasHeadroom()) noHeadroom = { until: Date.now() + NO_HEADROOM_PAUSE_MS, listed: listedCount() };
    return { stored: true, gone: gone.map((copy) => copy.id) };
  }
  gone.forEach(putBack);
  return { stored: false, gone: [] };
}
