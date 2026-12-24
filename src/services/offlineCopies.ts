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
 * - not with a file the workspace lacks: it's sent first;
 * - not with whiteboard notes, which don't sync, unless the workspace has the
 *   same ones, nor when it still has one that was deleted here. PDF settings
 *   don't sync either: the person is asked first.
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
import { forgetKeptFiles, hasNotes, keptFilesOf } from '../store/storageRoom';
import { holdsRefusedSave } from '../store/refusedSaves';
import { getDocProvider, useRelayDocumentStore } from '../store/relayDocumentStore';
import { reclaimOrphanedBlobs } from '../store/trashStore';
import { STORAGE_KEYS, type DiagramDocument } from '../types/Document';
import { bringsBackNotes } from '../types/Whiteboard';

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

/** Why a copy stays. `settings`: it would go, along with PDF settings that are nowhere else. */
export type CopyStays = 'open' | 'unsynced' | 'files' | 'unreachable' | 'gone' | 'notes' | 'settings';

/** The copy written to localStorage when the workspace document was opened here. */
function openedHere(docId: string): DiagramDocument | null {
  const doc = loadDocumentFromStorage(docId);
  // A personal document can have the same id: it was moved out of the workspace.
  return doc?.isRelayDocument ? doc : null;
}

/** The boards and their notes, without which board is open and whether they show. Nothing when there are no notes. */
export function notesOf(doc: DiagramDocument): object {
  const { boards, notes } = (doc.whiteboard ?? {}) as { boards?: unknown; notes?: unknown };
  return hasNotes(doc) ? { boards, notes } : {};
}

/** Whether all of a part of the copy is in the workspace's, whatever order the keys are in. */
export function isThere(here: unknown, there: unknown): boolean {
  if (here === there) return true;
  if (typeof here !== 'object' || typeof there !== 'object' || here === null || there === null) return false;
  return Object.entries(here).every(([key, value]) => isThere(value, (there as Record<string, unknown>)[key]));
}

/**
 * Remove a workspace document's copy from this device. Null when it's gone, or
 * why it stays, whole. With `settings`, PDF settings that are nowhere else go
 * with it.
 */
export async function removeOfflineCopy(docId: string, { settings = false } = {}): Promise<CopyStays | null> {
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
  // A save the workspace refused for good is in the stored copy alone (DSK-315).
  if (isQueued() || holdsRefusedSave(docId)) return 'unsynced';
  const workspaceId = activeWorkspaceId();
  // What's judged below must still be what's stored when it goes: sending a
  // file can take minutes, and a note written meanwhile is nowhere else.
  const stored = () => localStorage.getItem(STORAGE_KEYS.DOCUMENT_PREFIX + docId);
  const judged = stored();
  const copies = [openedHere(docId), await RelayDocumentCache.get(workspaceId, docId)].filter((copy) => copy !== null);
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
    if (copies.some((copy) => !isThere(notesOf(copy), notesOf(there)) || bringsBackNotes(there.whiteboard, copy.whiteboard))) return 'notes';
    if (!settings && copies.some((copy) => copy.pdfSettings && !isThere(copy.pdfSettings, there.pdfSettings))) return 'settings';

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
