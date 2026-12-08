/**
 * The copies of workspace documents kept on this device (DSK-310): what the
 * Storage page lists, and how one is removed.
 *
 * A copy is several things: the document in the offline cache, the one written
 * to localStorage when it was opened here, its sync database, and the files it
 * uses. Removing it frees them all, and the next opening downloads the
 * document again. So it goes only when the workspace has everything in it:
 * - not while the document is open here;
 * - not with a save still queued, or an edit in the sync database that the
 *   workspace lacks;
 * - not when the workspace can't be asked;
 * - not with whiteboard notes, which never sync (PDF settings don't either:
 *   the person is asked first, see `offlineCopyLoses`).
 */

import { restUrlToWsUrl } from '../api/completeCloudSignIn';
import { loadConnection } from '../api/relayConnection';
import { collabIdbRoom } from '../collaboration/collabRoom';
import { stripSidecarHeader } from '../collaboration/prefetchYdoc';
import { getSyncStateManager } from '../collaboration/SyncStateManager';
import { clearRoomIf, workspaceHasAll } from '../collaboration/syncRoom';
import { RelayDocumentCache } from '../storage/RelayDocumentCache';
import { activeWorkspaceId } from '../store/activeWorkspace';
import { useDeviceStorageStore } from '../store/deviceStorageStore';
import { useDocumentRegistry } from '../store/documentRegistry';
import { deleteDocumentFromStorage, loadDocumentFromStorage, usePersistenceStore } from '../store/persistenceStore';
import { getDocProvider, useRelayDocumentStore } from '../store/relayDocumentStore';
import { reclaimOrphanedBlobs } from '../store/trashStore';
import type { DiagramDocument } from '../types/Document';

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

/** Why a copy stays. */
export type CopyStays = 'open' | 'unsynced' | 'unreachable' | 'notes';

/** The copy written to localStorage when the workspace document was opened here. */
function openedHere(docId: string): DiagramDocument | null {
  const doc = loadDocumentFromStorage(docId);
  // A personal document can have the same id: it was moved out of the workspace.
  return doc?.isRelayDocument ? doc : null;
}

/** Whether PDF settings kept only on this device would go with the copy. */
export function offlineCopyLoses(docId: string): boolean {
  return openedHere(docId)?.pdfSettings !== undefined;
}

function hasWhiteboardNotes(doc: DiagramDocument | null): boolean {
  const whiteboard = doc?.whiteboard as { boards?: Record<string, { notes?: object }>; notes?: object } | undefined;
  // `notes` on its own is the single-board format older documents have.
  const boards = [...Object.values(whiteboard?.boards ?? {}), { notes: whiteboard?.notes }];
  return boards.some((board) => Object.keys(board.notes ?? {}).length > 0);
}

/** Remove a workspace document's copy from this device. Null when it's gone, or why it stays, whole. */
export async function removeOfflineCopy(docId: string): Promise<CopyStays | null> {
  const isOpen = () => usePersistenceStore.getState().currentDocumentId === docId;
  const isQueued = () => getSyncStateManager().hasPendingChanges(docId);
  if (isOpen()) return 'open';
  if (isQueued()) return 'unsynced';
  const workspaceId = activeWorkspaceId();
  if (hasWhiteboardNotes(openedHere(docId)) || hasWhiteboardNotes(await RelayDocumentCache.get(workspaceId, docId))) {
    return 'notes';
  }

  let workspace: Uint8Array | null;
  let room: string;
  try {
    const provider = getDocProvider();
    const connection = await loadConnection();
    if (!provider?.getYdoc || !connection?.relayUrl) return 'unreachable';
    room = collabIdbRoom(restUrlToWsUrl(connection.relayUrl), docId);
    const sidecar = await provider.getYdoc(docId);
    workspace = sidecar && stripSidecarHeader(sidecar);
  } catch {
    return 'unreachable';
  }

  // Asked again here: it may have been opened, or edited, while the workspace
  // was answering.
  const emptied = await clearRoomIf(
    room,
    (updates) => !isOpen() && !isQueued() && workspaceHasAll(workspace, updates),
  ).catch(() => false);
  if (!emptied) return isOpen() ? 'open' : 'unsynced';

  await RelayDocumentCache.remove(workspaceId, docId);
  useRelayDocumentStore.setState((state) => {
    const { [docId]: _gone, ...documentCache } = state.documentCache;
    return { documentCache };
  });
  useDocumentRegistry.getState().invalidateContent(docId);
  if (openedHere(docId)) {
    deleteDocumentFromStorage(docId);
    usePersistenceStore.setState((state) => {
      const { [docId]: _gone, ...documents } = state.documents;
      return { documents };
    });
  }
  await reclaimOrphanedBlobs();
  void useDeviceStorageStore.getState().measure();
  useDeviceStorageStore.getState().measureLater();
  return null;
}
