/**
 * The app's transfer service: `DocumentTransferService` on the app's own
 * stores. It reads and writes the stored copies directly, so a transfer can be
 * taken back without touching what the editor has open.
 */
import { RelayError } from '../api/relayClient';
import { activeWorkspaceId } from '../store/activeWorkspace';
import { useDocumentRegistry } from '../store/documentRegistry';
import { movedDocuments, rememberMovedDocument } from '../store/movedDocuments';
import { useNotificationStore } from '../store/notificationStore';
import { ensureDocBlobsLocal } from '../store/offlineAvailability';
import {
  deleteDocumentFromStorage,
  loadDocumentFromStorage,
  saveDocumentToStorage,
  usePersistenceStore,
} from '../store/persistenceStore';
import { relaySessionUsable } from '../store/connectionStore';
import { getDocProvider, hasRelayDocumentProvider, useRelayDocumentStore } from '../store/relayDocumentStore';
import { useUserStore } from '../store/userStore';
import { getDocumentMetadata } from '../types/Document';
import { initTransferService } from './DocumentTransferService';
import { maybeInWorkspaceText } from './transferErrors';
import { openToMove, takeWhole } from './wholeDocument';

/** List the documents that moves made here, where another tab wrote the list without them (`movedDocuments.ts`). */
function listMovedDocuments(): void {
  for (const id of movedDocuments()) {
    if (id in usePersistenceStore.getState().documents) continue;
    const stored = loadDocumentFromStorage(id);
    // Moved to a workspace since: that one lists it.
    if (stored?.isRelayDocument !== false) continue;
    const metadata = getDocumentMetadata(stored);
    const lists = [
      () => usePersistenceStore.setState((state) => ({ documents: { ...state.documents, [id]: metadata } })),
      () => useDocumentRegistry.getState().registerLocal(metadata),
    ];
    for (const addTo of lists) {
      try {
        addTo();
      } catch (error) {
        // No room to write it down. It's listed until DocuShark closes, and again at the next start.
        console.error('[transfers] could not store a list of documents:', error);
      }
    }
  }
}

/** Set the service up, and deal with a transfer that a crash or a reload interrupted. */
export function startDocumentTransfers(): void {
  listMovedDocuments();
  const service = initTransferService({
    loadDocument: (id) => loadDocumentFromStorage(id),
    saveDocument: (doc) => {
      saveDocumentToStorage(doc);
      if (doc.isRelayDocument === false) rememberMovedDocument(doc.id);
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
  service
    .recoverPendingTransfer()
    .then((result) => {
      if (!result?.unsettled || !result.document) return;
      useDocumentRegistry.getState().registerLocal(getDocumentMetadata(result.document));
      useNotificationStore.getState().warning(maybeInWorkspaceText(result.document.name), { category: 'permanent' });
    })
    .catch((error) => console.error('[transfers] recovery failed:', error));
}
