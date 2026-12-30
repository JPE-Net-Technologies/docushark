/**
 * Hard-remove the current relay workspace (JP-237).
 *
 * The destructive counterpart to Disconnect: where Disconnect is the *soft* path
 * (stays signed out but keeps cached relay docs browsable offline), Remove
 * Workspace means the user wants this relay and its local footprint GONE. It
 * closes the workspace's document if one is open, tears down the live session,
 * purges its documents (registry entries, durable offline copies, the copies
 * stored when they were opened here, queued saves and local CRDT rooms), and
 * forgets the persisted connection.
 *
 * Everything is scoped to the host/`relayId`, so when connection management grows
 * to multiple concurrent workspaces this removes only the targeted relay.
 */
import { useConnectionStore } from '../store/connectionStore';
import { useCollaborationStore } from '../collaboration/collaborationStore';
import { beingMadeFor, doneMaking } from '../store/beingMade';
import { useDocumentRegistry } from '../store/documentRegistry';
import { documentWorkspaceId } from '../store/documentWorkspace';
import { RelayDocumentCache } from '../storage/RelayDocumentCache';
import { activeWorkspaceId, clearRememberedWorkspaceId } from '../store/activeWorkspace';
import {
  deleteDocumentFromStorage,
  loadDocumentFromStorage,
  openWorkspaceDocumentId,
  usePersistenceStore,
} from '../store/persistenceStore';
import { usePendingSyncPages } from '../store/pendingSyncPages';
import { forgetKeptFiles } from '../store/storageRoom';
import { forgetRefusedSaves } from '../store/refusedSaves';
import { wantNone } from '../store/wantedDocument';
import { getSyncStateManager } from '../collaboration/SyncStateManager';
import { purgeLocalDocRoom } from '../collaboration/ensureCollabSession';
import { clearConnection } from '../api/relayConnection';
import { isSyncedDocument } from '../types/DocumentRegistry';

export async function removeCurrentWorkspace(): Promise<void> {
  const host = useConnectionStore.getState().host?.address ?? null;
  // JP-370: the durable offline cache is now workspace-scoped, so removing one
  // workspace never purges a sibling workspace cached on the same relay host.
  const workspaceId = activeWorkspaceId();
  // Capture the workspace's doc ids BEFORE any teardown clears the caches —
  // they're needed to purge their saves, stored copies and rooms below.
  const docIds = new Set(RelayDocumentCache.getCachedIds(workspaceId));
  for (const { record } of Object.values(useDocumentRegistry.getState().entries)) {
    if (isSyncedDocument(record) && record.workspaceId === workspaceId) docIds.add(record.id);
  }
  beingMadeFor(workspaceId).forEach((id) => docIds.add(id));

  // 1. Close its open document, without saving it: a save would put an offline
  //    copy back (DSK-320). Another workspace's is saved, and closed too. And one
  //    that was clicked, and is still being fetched, isn't opened any more.
  wantNone();
  const openDocId = openWorkspaceDocumentId();
  if (openDocId) {
    const isIts = docIds.has(openDocId) || documentWorkspaceId(openDocId) === undefined;
    if (isIts) docIds.add(openDocId);
    usePersistenceStore.getState().newDocument(undefined, { discardOpen: isIts });
  }

  // 2. Drop its queued saves, each of which is a whole document.
  await getSyncStateManager().discardWorkspace(workspaceId);

  // 3. Tear down the live session + in-memory relay identity.
  useCollaborationStore.getState().stopSession();

  if (host) {
    // 4. Drop ALL registry entries for the host — an explicit full purge (never
    //    preserve cached entries here; this is the hard path, unlike disconnect).
    useDocumentRegistry.getState().clearRemoteDocuments(host);
    // 5. Delete the durable offline copies for this workspace.
    await RelayDocumentCache.clearForWorkspace(workspaceId);
  }

  // 6. Delete the copies stored when its documents were opened here. A personal
  //    document can have the same id: it was moved out of the workspace.
  const stored = [...docIds].filter((id) => loadDocumentFromStorage(id)?.isRelayDocument);
  stored.forEach(deleteDocumentFromStorage);
  // …and the files of those that went to make room (DSK-315).
  forgetKeptFiles(docIds);
  forgetRefusedSaves(docIds);
  usePersistenceStore.setState(({ documents }) => ({
    documents: Object.fromEntries(Object.entries(documents).filter(([id]) => !stored.includes(id))),
  }));
  docIds.forEach((id) => usePendingSyncPages.getState().clearDoc(id));
  docIds.forEach(doneMaking);

  // 7. Purge the local CRDT rooms (y-indexeddb `host:docId`) for those docs.
  //    Done before step 8 — `purgeLocalDocRoom` derives the room host from the
  //    still-persisted relay URL.
  await Promise.all([...docIds].map((id) => purgeLocalDocRoom(id)));

  // 8. Forget the relay connection entirely (URLs + token).
  await clearConnection();

  // 9. JP-390: forget the durable workspace-scope fallback last — after the
  //    workspace-scoped teardown above has consumed it — so we never restore
  //    into a workspace whose caches we just purged.
  clearRememberedWorkspaceId();
}
