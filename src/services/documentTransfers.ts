/**
 * The app's transfer service: `DocumentTransferService` on the app's own
 * stores. It reads and writes the stored copies directly, so a transfer can be
 * taken back without touching what the editor has open.
 */
import { RelayError } from '../api/relayClient';
import { ensureCollabSessionForDoc } from '../collaboration/ensureCollabSession';
import { activeWorkspaceId } from '../store/activeWorkspace';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useNotificationStore } from '../store/notificationStore';
import { ensureDocBlobsLocal } from '../store/offlineAvailability';
import {
  deleteDocumentFromStorage,
  loadDocumentFromStorage,
  saveDocumentToStorage,
  usePersistenceStore,
} from '../store/persistenceStore';
import { relaySessionUsable, useConnectionStore } from '../store/connectionStore';
import { getDocProvider, hasRelayDocumentProvider, useRelayDocumentStore } from '../store/relayDocumentStore';
import { onOtherTabWrote } from '../store/sharedBetweenTabs';
import { useTransferStore } from '../store/transferStore';
import { useUserStore } from '../store/userStore';
import { getDocumentMetadata } from '../types/Document';
import { initTransferService, TRANSFER_STORAGE_KEY, type DocumentTransferService } from './DocumentTransferService';
import { maybeInWorkspaceText } from './transferErrors';
import { openToMove, takeWhole } from './wholeDocument';

/** Set the service up, and deal with a transfer that a crash or a reload interrupted. */
export function startDocumentTransfers(): void {
  const service = initTransferService({
    loadDocument: (id) => loadDocumentFromStorage(id),
    saveDocument: (doc) => {
      saveDocumentToStorage(doc);
      const metadata = getDocumentMetadata(doc);
      usePersistenceStore.setState((state) => ({
        documents: { ...state.documents, [doc.id]: metadata },
      }));
    },
    removeDocument: (id) => {
      deleteDocumentFromStorage(id);
      usePersistenceStore.setState((state) => {
        const { [id]: _gone, ...documents } = state.documents;
        return { documents };
      });
      useDocumentRegistry.getState().removeDocument(id);
    },
    restorePersonal: (doc) => {
      saveDocumentToStorage(doc);
      const metadata = getDocumentMetadata(doc);
      usePersistenceStore.setState((state) => ({ documents: { ...state.documents, [doc.id]: metadata } }));
      useDocumentRegistry.getState().registerLocal(metadata);
    },
    workspace: activeWorkspaceId,
    takeBackFromHost: async (id) => void (await getDocProvider()?.deleteDocument(id)),
    goOnUnderAnotherId: (id) => void usePersistenceStore.getState().goOnUnderAnotherId(id),
    openDocument: openToMove,
    takeWhole,
    getCurrentUser: () => {
      const user = useUserStore.getState().currentUser;
      if (!user?.id) return null;
      return {
        id: user.id,
        displayName: user.displayName || user.username || 'Unknown',
      };
    },
    saveToHost: async (doc, opts) => {
      await useRelayDocumentStore.getState().saveToHost(doc, undefined, opts);
    },
    deleteFromHost: (id) =>
      useRelayDocumentStore.getState().deleteFromHost(id, { leaveOpenDocument: true, movingToPersonal: true }),
    isOnHost: async (id) => {
      try {
        return (await getDocProvider()?.getDocument(id)) ? true : null;
      } catch (error) {
        // Any other answer can be a passing one: a relay that has just started doesn't know its documents yet.
        return error instanceof RelayError && error.status === 410 ? false : null;
      }
    },
    ensureBlobsAvailableLocally: (doc) => ensureDocBlobsLocal(doc),
    // As the button for it asks, and not whether there's a live connection: a move
    // is made of requests, and one that can't get there has to say so.
    isAuthenticated: () => hasRelayDocumentProvider() && relaySessionUsable(),
    updateMetadata: (docId, metadata) => {
      usePersistenceStore.setState((state) => ({
        documents: { ...state.documents, [docId]: metadata },
      }));
    },
  });
  const seeThrough = (): void => void seeTransferThrough(service).catch((error) => console.error('[transfers] recovery failed:', error));
  seeThrough();
  // Without a lock nothing here says whether the other tab still runs it.
  onOtherTabWrote((key) => key === TRANSFER_STORAGE_KEY && service.noted()?.isLocked && seeThrough());
}

/**
 * Deal with a transfer that this tab doesn't run. A crash or a reload has
 * interrupted it, which is put right here, or another tab runs it: then the
 * document can't be changed here either until it's through, and goes on from the
 * workspace if it has moved there.
 */
async function seeTransferThrough(service: DocumentTransferService): Promise<void> {
  const noted = service.noted();
  if (!noted || useTransferStore.getState().elsewhere) return;
  const { documentId: id, direction } = noted;
  useTransferStore.setState({ elsewhere: { docId: id, direction } });
  // Where it's sent is noted when it is.
  let workspace = noted.sentTo;
  const stop = onOtherTabWrote((key) => key === TRANSFER_STORAGE_KEY && (workspace = service.noted()?.sentTo ?? workspace));
  try {
    const result = await service.recoverPendingTransfer();
    if (result?.unsettled && result.document) {
      useDocumentRegistry.getState().registerLocal(getDocumentMetadata(result.document));
      useNotificationStore.getState().warning(maybeInWorkspaceText(result.document.name), { category: 'permanent' });
    }
    const stored = direction === 'to-relay' ? loadDocumentFromStorage(id) : null;
    if (stored?.isRelayDocument) {
      const { host } = useConnectionStore.getState();
      useDocumentRegistry.getState().registerRemote(getDocumentMetadata(stored), host?.address ?? 'unknown', 'owner', 'synced', workspace ?? undefined);
      await ensureCollabSessionForDoc(id);
    }
  } finally {
    stop();
    useTransferStore.setState({ elsewhere: null });
  }
}
