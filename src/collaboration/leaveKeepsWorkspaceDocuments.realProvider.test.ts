/**
 * DSK-308 with the real socket provider: a leave that keeps the workspace
 * session keeps the workspace's documents live, through the socket's late
 * close event and its reconnect timers, and so does a document switch. The
 * WebSocket is a fake whose close event is delivered by hand, as the browser
 * queues it. (From the review of the fix.)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Nothing here reaches a relay over REST. (The socket's sign-in lists the
// workspace's documents; the list fails, and the registry stays as listed
// below.)
vi.mock('../platform/relayFetch', () => ({
  relayFetch: () => Promise.reject(new Error('no network in this test')),
}));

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
import { encodeMessage, MESSAGE_AUTH_RESPONSE } from './protocol';
import { useConnectionStore } from '../store/connectionStore';
import { useRelayDocumentStore } from '../store/relayDocumentStore';
import { __resetForTests as resetTokenRefresh } from '../api/tokenRefresh';
import { useDocumentRegistry } from '../store/documentRegistry';
// The end of a session loads these to reset them. Loaded by then, neither is met half-way.
import '../store/collectionSync';
import '../store/styleProfileSync';

/** A WebSocket whose close event the test delivers. */
class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static all: FakeWebSocket[] = [];
  readyState = 0;
  binaryType = 'blob';
  onopen: ((e: Event) => void) | null = null;
  onclose: ((e: CloseEvent) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  constructor(public url: string) {
    FakeWebSocket.all.push(this);
  }
  send() {
    if (this.readyState !== 1) throw new Error('not open');
  }
  close() {
    this.readyState = 2;
  }
  open() {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }
  authenticate() {
    this.onmessage?.(
      new MessageEvent('message', {
        data: encodeMessage(MESSAGE_AUTH_RESPONSE, { success: true, userId: 'u1', username: 'U' }),
      }),
    );
  }
  /** The browser's queued close event, after `close()`. */
  deliverClose() {
    this.readyState = 3;
    this.onclose?.({ code: 1000, reason: '', wasClean: true } as CloseEvent);
  }
}

const RELAY = 'relay.test:9876';
const HOUR = 60 * 60 * 1000;
const lastSocket = () => FakeWebSocket.all[FakeWebSocket.all.length - 1]!;

/** A shared document's session, its socket open and signed in. */
function liveSession(documentId = 'doc-1') {
  useCollaborationStore.getState().startSession({
    serverUrl: `ws://${RELAY}/ws`,
    documentId,
    token: 'tok-1',
    user: { id: 'u1', name: 'U', color: '#000000' },
  });
  useConnectionStore.getState().setToken('tok-1', Date.now() + HOUR);
  lastSocket().open();
  lastSocket().authenticate();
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

const types = () => {
  const { entries } = useDocumentRegistry.getState();
  return [entries['doc-1']?.record.type, entries['doc-2']?.record.type];
};

const realWebSocket = globalThis.WebSocket;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  FakeWebSocket.all = [];
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  registerOpenDocumentIdSource(() => useCollaborationStore.getState().config?.documentId ?? null);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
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
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = realWebSocket;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("leaving a shared document keeps the workspace's documents live, with the real provider (DSK-308)", () => {
  it("through the socket's late close event and a minute of timers", async () => {
    liveSession();
    expect(useRelayDocumentStore.getState().authenticated).toBe(true);
    listWorkspaceDocuments();
    const socket = lastSocket();

    useCollaborationStore.getState().leaveDocument();
    expect(types()).toEqual(['remote', 'remote']);

    socket.deliverClose();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(types()).toEqual(['remote', 'remote']);
    expect(FakeWebSocket.all).toHaveLength(1);
  });

  it('through a switch to another document', async () => {
    liveSession('doc-1');
    listWorkspaceDocuments();
    const socket = lastSocket();

    useCollaborationStore.getState().switchDocument('doc-2');
    expect(types()).toEqual(['remote', 'remote']);

    socket.deliverClose();
    lastSocket().open();
    lastSocket().authenticate();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(types()).toEqual(['remote', 'remote']);
    expect(FakeWebSocket.all).toHaveLength(2);
  });
});
