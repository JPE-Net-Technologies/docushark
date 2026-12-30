/**
 * The copies of workspace documents kept on this device (DSK-310): what the
 * Storage page lists, and how one is removed.
 *
 * A copy is several things: the document in the offline cache, the one written
 * to localStorage when it was opened here, its sync database, and the files it
 * uses. Removing it frees them all, and the next opening downloads the
 * document again. So it goes only once the workspace has shown that it has
 * everything in it:
 * - not while the document is open here;
 * - not with a save queued, or a page made offline that is still to be sent;
 * - not when the workspace can't be asked, or says it doesn't have the document;
 * - not with an edit in the sync database that the workspace lacks;
 * - not with a file the workspace lacks: it's sent first.
 * Whiteboard notes and PDF settings don't sync, so the workspace may never have
 * this device's: where they differ, the person is asked first.
 */

import { restUrlToWsUrl } from '../api/completeCloudSignIn';
import { RelayError } from '../api/relayClient';
import { loadConnection } from '../api/relayConnection';
import { collabIdbRoom } from '../collaboration/collabRoom';
import { stripSidecarHeader } from '../collaboration/prefetchYdoc';
import { getSyncStateManager } from '../collaboration/SyncStateManager';
import { clearRoomIf, workspaceHasAll } from '../collaboration/syncRoom';
import { collectBlobReferences } from '../storage/AssetBundler';
import { RelayDocumentCache } from '../storage/RelayDocumentCache';
import { activeWorkspaceId } from '../store/activeWorkspace';
import { useDeviceStorageStore } from '../store/deviceStorageStore';
import { useDocumentRegistry } from '../store/documentRegistry';
import { pendingPagesForDoc, usePendingSyncPages } from '../store/pendingSyncPages';
import { deleteDocumentFromStorage, loadDocumentFromStorage, usePersistenceStore } from '../store/persistenceStore';
import { forgetKeptFiles, keptFilesOf } from '../store/storageRoom';
import { isBeingMade } from '../store/beingMade';
import { holdsRefusedSave } from '../store/refusedSaves';
import { getDocProvider, useRelayDocumentStore } from '../store/relayDocumentStore';
import { reclaimOrphanedBlobs } from '../store/trashStore';
import { STORAGE_KEYS, type DiagramDocument } from '../types/Document';
import { mergeNotes, notesByKey, withBoards, type WhiteboardState } from '../types/Whiteboard';

export interface OfflineCopy {
  id: string;
  name: string;
  /** The document's own size; its files are counted with the rest. */
  size: number;
}

/** This workspace's copies on this device, the largest first. */
export function listOfflineCopies(): OfflineCopy[] {
  const workspaceId = activeWorkspaceId();
  const registry = useDocumentRegistry.getState();
  return RelayDocumentCache.list()
    .filter((meta) => meta.workspaceId === workspaceId)
    .map((meta) => ({ id: meta.id, name: registry.getRecord(meta.id)?.name ?? 'A document no longer listed', size: meta.size }))
    .sort((a, b) => b.size - a.size || a.name.localeCompare(b.name));
}

/**
 * What the person is asked about before it goes with a copy. `notes`: whiteboard
 * notes, or changes to them, that are nowhere else. `whiteboard`: none of those,
 * but it's another whiteboard: a note deleted here comes back, or a board's name
 * or an order changes. `settings`: PDF settings that are nowhere else.
 */
export type AskedFirst = 'notes' | 'whiteboard' | 'settings';

/** Why a copy stays. */
export type CopyStays = 'open' | 'unsynced' | 'files' | 'unreachable' | 'gone' | AskedFirst;

/** The copy written to localStorage when the workspace document was opened here. */
function openedHere(docId: string): DiagramDocument | null {
  const doc = loadDocumentFromStorage(docId);
  // A personal document can have the same id: it was moved out of the workspace.
  return doc?.isRelayDocument ? doc : null;
}

/** Whether all of a part of the copy is in the workspace's, whatever order the keys are in. */
export function isThere(here: unknown, there: unknown): boolean {
  if (here === there) return true;
  if (typeof here !== 'object' || typeof there !== 'object' || here === null || there === null) return false;
  return Object.entries(here).every(([key, value]) => isThere(value, (there as Record<string, unknown>)[key]));
}

/** A whiteboard as it's seen: its notes, and how they're arranged. When they were written or changed isn't. */
function asSeen(whiteboard: WhiteboardState | undefined) {
  const { boards, boardOrder } = withBoards(whiteboard ?? {});
  // Which note is on top goes by its board's order.
  const notes = Object.entries(notesByKey(whiteboard)).map(([key, { zIndex: _z, createdAt: _c, modifiedAt: _m, ...note }]) => [key, note]);
  return { notes: Object.fromEntries(notes), arranged: boardOrder.map((id) => [boards[id]!.name, ...boards[id]!.noteOrder]) };
}

/**
 * What goes from a document's whiteboard with its copies here. Opened with
 * them, it shows their notes put together with the workspace's; without them,
 * the workspace's alone.
 */
function goesFromWhiteboard(copies: DiagramDocument[], there: DiagramDocument): 'notes' | 'whiteboard' | null {
  const now = asSeen(copies.reduce((joined, copy) => mergeNotes(joined, copy.whiteboard), there.whiteboard));
  const then = asSeen(there.whiteboard);
  if (!isThere(now.notes, then.notes)) return 'notes';
  // Boards without a note on them, here and there, are nobody's work.
  if (Object.keys(then.notes).length === 0) return null;
  return isThere(then, now) && isThere(now, then) ? null : 'whiteboard';
}

/**
 * Remove a workspace document's copy from this device. Null when it's gone, or
 * why it stays, whole. `agreed`: what the person has been asked about, and lets
 * go with it.
 */
export async function removeOfflineCopy(
  docId: string,
  agreed: Partial<Record<AskedFirst, boolean>> = {},
): Promise<CopyStays | null> {
  const isOpen = () => usePersistenceStore.getState().currentDocumentId === docId;
  // A page made offline is in the copy alone until it's handed over (JP-335).
  const isQueued = () => {
    // Another tab may have made one: read what's stored, without taking it over.
    // That could drop this tab's own, which another tab's write left out.
    const name = usePendingSyncPages.persist.getOptions().name!;
    const pending = JSON.parse(localStorage.getItem(name) ?? '{}').state?.pending ?? {};
    return getSyncStateManager().hasPendingChanges(docId) || pendingPagesForDoc(docId).length > 0 || Object.values(pending).includes(docId);
  };
  if (isOpen()) return 'open';
  // A save the workspace refused for good is in the stored copy alone (DSK-315),
  // and so can a new document be.
  if (isQueued() || holdsRefusedSave(docId) || isBeingMade(docId)) return 'unsynced';
  const workspaceId = activeWorkspaceId();
  // What's judged below must still be what's stored when it goes: sending a
  // file can take minutes, and a note written meanwhile is nowhere else.
  const stored = () => localStorage.getItem(STORAGE_KEYS.DOCUMENT_PREFIX + docId);
  const judged = stored();
  const opened = openedHere(docId);
  // The one opened here last: put together, its board names and orders count.
  const copies = [await RelayDocumentCache.get(workspaceId, docId), opened].filter((copy) => copy !== null);
  // A stored copy that went to make room left its files behind (DSK-315).
  const files = [...new Set([...copies.flatMap(collectBlobReferences), ...keptFilesOf(docId)])];

  let workspace: Uint8Array | null;
  let room: string;
  try {
    const provider = getDocProvider();
    const connection = await loadConnection();
    if (!provider?.getYdoc || !provider.uploadBlobs || !connection?.relayUrl) return 'unreachable';
    room = collabIdbRoom(restUrlToWsUrl(connection.relayUrl), docId);

    // Throws unless the workspace has the document.
    const answer = await provider.getDocument(docId);
    const there = 'document' in answer ? answer.document : answer;
    const goes = goesFromWhiteboard(copies, there);
    if (goes && !agreed[goes]) return goes;
    if (!agreed.settings && copies.some((copy) => copy.pdfSettings && !isThere(copy.pdfSettings, there.pdfSettings))) return 'settings';

    const sidecar = await provider.getYdoc(docId);
    workspace = sidecar && stripSidecarHeader(sidecar);
    // The files the document uses now: their hashes are in its state as text.
    // One it no longer uses needn't be sent.
    const state = workspace && new TextDecoder('latin1').decode(workspace);
    const needed = files.filter((hash) => state === null || state.includes(hash));
    if (needed.length > 0 && (await provider.uploadBlobs(needed)).failed > 0) return 'files';
  } catch (error) {
    if (!(error instanceof RelayError && [403, 404, 410].includes(error.status))) return 'unreachable';
    // Files a copy left behind can't reach a document that's gone, and no copy
    // that stays uses them: those it uses, it counts itself (DSK-315).
    forgetKeptFiles([docId]);
    return 'gone';
  }

  // Another workspace may be signed in to by now, and the last of its files may have gone there.
  if (activeWorkspaceId() !== workspaceId) return 'unreachable';

  // Asked again here: it may have been opened, or edited, while the workspace
  // was answering.
  const emptied = await clearRoomIf(
    room,
    (updates) => !isOpen() && !isQueued() && stored() === judged && workspaceHasAll(workspace, updates),
  ).catch(() => false);
  if (!emptied) return isOpen() ? 'open' : 'unsynced';

  await RelayDocumentCache.remove(workspaceId, docId);
  useRelayDocumentStore.setState((state) => {
    const { [docId]: _gone, ...documentCache } = state.documentCache;
    return { documentCache };
  });
  useDocumentRegistry.getState().invalidateContent(docId);
  // Opened this very moment, it saves to the stored copy, which then stays.
  if (!isOpen() && openedHere(docId)) {
    deleteDocumentFromStorage(docId);
    usePersistenceStore.setState((state) => {
      const { [docId]: _gone, ...documents } = state.documents;
      return { documents };
    });
  }
  // They're in the workspace now, or no longer used.
  forgetKeptFiles([docId]);
  await reclaimOrphanedBlobs(files);
  void useDeviceStorageStore.getState().measure();
  useDeviceStorageStore.getState().measureLater();
  return null;
}
