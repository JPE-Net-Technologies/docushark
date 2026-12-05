/**
 * Leaving a shared document keeps the workspace session over REST (JP-190,
 * DSK-289), so the workspace's documents stay live. But the closing socket
 * reports "disconnected", which the offline sync manager took for the
 * workspace going offline: every workspace document became an offline copy
 * until a reload. Their cards showed them offline, and their Trash only
 * removed the offline copy, though it said it moved them to the Trash
 * (DSK-308). Trashing the open document leaves it the same way.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionStatus } from '../store/connectionStore';

const fake = vi.hoisted(() => ({
  providers: [] as Array<{ report: (status: ConnectionStatus) => void }>,
}));

// The socket provider, reporting its status the way the real one does: to the
// connection store, then to the session's callback, synchronously.
vi.mock('./UnifiedSyncProvider', async () => {
  const { useConnectionStore } = await import('../store/connectionStore');
  return {
    UnifiedSyncProvider: class {
      private readonly onStatusChange: ((status: ConnectionStatus) => void) | undefined;
      constructor(_doc: unknown, options: { onStatusChange?: (status: ConnectionStatus) => void }) {
        this.onStatusChange = options.onStatusChange;
        fake.providers.push(this);
      }
      report(status: ConnectionStatus) {
        useConnectionStore.getState().setStatus(status);
        this.onStatusChange?.(status);
      }
      connect() {}
      disconnect() {
        this.report('disconnected');
      }
      destroy() {
        this.disconnect();
      }
      isReady() {
        return false;
      }
      setLocalAwareness() {}
      onAwarenessChange() {
        return () => {};
      }
      updateCursor() {}
      updateSelection() {}
      joinDocument() {}
      requestSync() {}
      retryNow() {}
      nudgeLiveness() {}
      setToken() {}
      dropForReconnect() {}
    },
  };
});

// The offline queue's storage, in memory.
vi.mock('../storage/SyncQueueStorage', () => ({
  getSyncQueueStorage: () => ({
    loadAll: async () => ({ success: true, data: [] }),
    saveAll: async () => ({ success: true }),
    removeAll: async () => ({ success: true }),
    clearAll: async () => ({ success: true }),
  }),
}));

import { useCollaborationStore } from './collaborationStore';
import { registerOpenDocumentIdSource } from './openDocumentSource';
import { getSyncStateManager, resetSyncStateManager } from './SyncStateManager';
import { useConnectionStore } from '../store/connectionStore';
import { useRelayDocumentStore } from '../store/relayDocumentStore';
import { __resetForTests as resetTokenRefresh } from '../api/tokenRefresh';
import { useDocumentRegistry } from '../store/documentRegistry';

const HOUR = 60 * 60 * 1000;
const RELAY = 'relay.test:9876';

/** The socket provider of the session started last. */
const lastProvider = () => fake.providers[fake.providers.length - 1]!;

/** A shared document's session whose socket has signed in to the workspace. */
function signedInSession(expiresInMs = HOUR) {
  useCollaborationStore.getState().startSession({
    serverUrl: `ws://${RELAY}/ws`,
    documentId: 'doc-1',
    token: 'tok-1',
    user: { id: 'u1', name: 'U', color: '#000000' },
  });
  useConnectionStore.getState().setToken('tok-1', Date.now() + expiresInMs);
  lastProvider().report('authenticated');
  // What the socket's AUTH response sets.
  useRelayDocumentStore.setState({ authenticated: true });
}

/** Two of the workspace's documents, listed live. */
function listWorkspaceDocuments() {
  for (const id of ['doc-1', 'doc-2']) {
    useDocumentRegistry
      .getState()
      .registerRemote(
        { id, name: id, pageCount: 1, createdAt: 1, modifiedAt: 1, isRelayDocument: true, ownerId: 'u1' },
        RELAY,
        'owner',
      );
  }
}

/** The registry's type for each of those documents. */
function types() {
  const { entries } = useDocumentRegistry.getState();
  return { 'doc-1': entries['doc-1']?.record.type, 'doc-2': entries['doc-2']?.record.type };
}

beforeEach(async () => {
  registerOpenDocumentIdSource(() => useCollaborationStore.getState().config?.documentId ?? null);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  resetSyncStateManager();
  await getSyncStateManager().initialize();
});

afterEach(() => {
  useCollaborationStore.getState().stopSession();
  resetSyncStateManager();
  resetTokenRefresh();
  useRelayDocumentStore.setState({ authenticated: false });
  useRelayDocumentStore.getState().setProvider(null);
  useDocumentRegistry.setState({ entries: {} });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("leaving a shared document keeps the workspace's documents live (DSK-308)", () => {
  it('when the workspace session carries on over REST', () => {
    signedInSession();
    listWorkspaceDocuments();

    useCollaborationStore.getState().leaveDocument();

    expect(useRelayDocumentStore.getState().authenticated).toBe(true);
    expect(types()).toEqual({ 'doc-1': 'remote', 'doc-2': 'remote' });
  });

  it('but they become offline copies when the socket drops on its own', () => {
    signedInSession();
    listWorkspaceDocuments();

    lastProvider().report('disconnected');

    expect(types()).toEqual({ 'doc-1': 'cached', 'doc-2': 'cached' });
  });

  it('and when leaving ends the workspace session, its token having lapsed', () => {
    signedInSession(-1000);
    listWorkspaceDocuments();

    useCollaborationStore.getState().leaveDocument();

    expect(useRelayDocumentStore.getState().authenticated).toBe(false);
    expect(types()).toEqual({ 'doc-1': 'cached', 'doc-2': 'cached' });
  });

  it('and a drop after such a leave still makes them offline copies', () => {
    signedInSession();
    listWorkspaceDocuments();
    useCollaborationStore.getState().leaveDocument();

    signedInSession();
    lastProvider().report('disconnected');

    expect(types()).toEqual({ 'doc-1': 'cached', 'doc-2': 'cached' });
  });
});
