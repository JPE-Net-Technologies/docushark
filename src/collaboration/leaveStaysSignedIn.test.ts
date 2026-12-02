/**
 * Leaving a shared document for a local one keeps the relay token on purpose
 * (JP-190), so the workspace stays usable. But destroying the per-document
 * socket reports "disconnected", which cleared the relay store's signed-in flag:
 * from a local document the editor acted signed out of the workspace, and the
 * New menu's workspace items went dark (DSK-289). The token also stopped
 * renewing, since only a socket session renewed it.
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

import { useCollaborationStore } from './collaborationStore';
import { registerOpenDocumentIdSource } from './openDocumentSource';
import { useConnectionStore } from '../store/connectionStore';
import { useRelayDocumentStore } from '../store/relayDocumentStore';
import { registerTokenRefresher, __resetForTests as resetTokenRefresh } from '../api/tokenRefresh';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useUserStore } from '../store/userStore';

const HOUR = 60 * 60 * 1000;

/** The socket provider of the session started last. */
const lastProvider = () => fake.providers[fake.providers.length - 1]!;

/** A shared document's session whose socket has signed in to the workspace. */
function signedInSession(expiresInMs = HOUR) {
  useCollaborationStore.getState().startSession({
    serverUrl: 'ws://relay.test:9876/ws',
    documentId: 'doc-1',
    token: 'tok-1',
    user: { id: 'u1', name: 'U', color: '#000000' },
  });
  useConnectionStore.getState().setToken('tok-1', Date.now() + expiresInMs);
  lastProvider().report('authenticated');
  // What the socket's AUTH response sets.
  useRelayDocumentStore.setState({ authenticated: true });
}

beforeEach(() => {
  registerOpenDocumentIdSource(() => useCollaborationStore.getState().config?.documentId ?? null);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  useCollaborationStore.getState().stopSession();
  resetTokenRefresh();
  useRelayDocumentStore.setState({ authenticated: false });
  useRelayDocumentStore.getState().setProvider(null);
  useDocumentRegistry.setState({ entries: {} });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('leaving a shared document (DSK-289)', () => {
  it('stays signed in to the workspace, with the same token, over REST', () => {
    signedInSession();

    useCollaborationStore.getState().leaveDocument();

    expect(useCollaborationStore.getState().isActive).toBe(false);
    expect(useConnectionStore.getState().status).toBe('disconnected');
    expect(useRelayDocumentStore.getState().authenticated).toBe(true);
    expect(useConnectionStore.getState().token).toBe('tok-1');
  });

  it('keeps the token renewing once no socket session does', async () => {
    vi.useFakeTimers();
    const refresher = vi.fn(async () => ({ token: 'tok-2', expiresAt: Date.now() + HOUR }));
    registerTokenRefresher(refresher);
    signedInSession(10 * 60 * 1000);

    useCollaborationStore.getState().leaveDocument();
    await vi.advanceTimersByTimeAsync(6 * 60 * 1000);

    expect(refresher).toHaveBeenCalled();
    expect(useConnectionStore.getState().token).toBe('tok-2');
    expect(useRelayDocumentStore.getState().authenticated).toBe(true);
  });

  it('does not claim a session whose socket had already dropped', () => {
    signedInSession();
    lastProvider().report('disconnected');

    useCollaborationStore.getState().leaveDocument();

    expect(useRelayDocumentStore.getState().authenticated).toBe(false);
  });

  it("keeps the user, so the user's own documents keep their actions (DSK-19)", async () => {
    signedInSession();
    // What the socket's AUTH response sets. The session's token here is not a
    // JWT, so nothing could rebuild the user from it: leaving must keep it.
    useConnectionStore.getState().setUser({ id: 'u1', username: 'u1', role: 'member' });

    useCollaborationStore.getState().leaveDocument();

    expect(useUserStore.getState().currentUser?.id).toBe('u1');
    useDocumentRegistry.setState({ entries: {} });
    useRelayDocumentStore.getState().setProvider({
      listDocuments: vi.fn(async () => [
        { id: 'mine', name: 'mine', pageCount: 1, createdAt: 1, modifiedAt: 1, isRelayDocument: true, ownerId: 'u1' },
      ]),
      getDocument: vi.fn(),
      saveDocument: vi.fn(),
      deleteDocument: vi.fn(),
    } as never);
    await useRelayDocumentStore.getState().fetchDocumentList();
    const record = useDocumentRegistry.getState().entries['mine']?.record;
    expect(record && 'permission' in record ? record.permission : undefined).toBe('owner');
  });

  it('does not claim a session whose token has lapsed', () => {
    signedInSession(-1000);

    useCollaborationStore.getState().leaveDocument();

    expect(useRelayDocumentStore.getState().authenticated).toBe(false);
  });
});
