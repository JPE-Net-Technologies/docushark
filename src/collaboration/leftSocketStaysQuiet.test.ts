/**
 * A socket we're done with stays quiet (DSK-312). Leaving a shared document
 * closes its socket, but its handlers stayed attached: the browser's late
 * `error` (a socket closed while still connecting fails, firing error then
 * close) set the status to `error`, which signed the workspace's REST session
 * out, and the late `close` then scheduled a reconnect, opening a new socket
 * for the document that was left. When that one dropped, every workspace
 * document became an offline copy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Nothing here reaches a relay over REST.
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

import * as Y from 'yjs';
import { useCollaborationStore } from './collaborationStore';
import { UnifiedSyncProvider } from './UnifiedSyncProvider';
import { registerOpenDocumentIdSource } from './openDocumentSource';
import { getSyncStateManager, resetSyncStateManager } from './SyncStateManager';
import { encodeMessage, MESSAGE_AUTH_RESPONSE, MESSAGE_HEARTBEAT } from './protocol';
import { useConnectionStore } from '../store/connectionStore';
import { useRelayDocumentStore } from '../store/relayDocumentStore';
import { __resetForTests as resetTokenRefresh } from '../api/tokenRefresh';
import { useDocumentRegistry } from '../store/documentRegistry';

/** A WebSocket whose events the test delivers, as the browser queues them. */
class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static all: FakeWebSocket[] = [];
  readyState = 0;
  binaryType = 'blob';
  closeCalls: unknown[][] = [];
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
  close(...args: unknown[]) {
    this.closeCalls.push(args);
    if (this.readyState < 2) this.readyState = 2;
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
  /** The relay's answer to a heartbeat. */
  pong() {
    this.onmessage?.(new MessageEvent('message', { data: new Uint8Array([MESSAGE_HEARTBEAT]).buffer }));
  }
  /** The browser's queued events after `close()`: for a socket that was still connecting, an error first. */
  deliverCloseEvents(withError: boolean, code = 1006) {
    this.readyState = 3;
    if (withError) this.onerror?.(new Event('error'));
    this.onclose?.({ code, reason: '', wasClean: false } as CloseEvent);
  }
}

const RELAY = 'relay.test:9876';
const HOUR = 60 * 60 * 1000;
const lastSocket = () => FakeWebSocket.all[FakeWebSocket.all.length - 1]!;

/** A shared document's session; its socket is still connecting. */
function startSession() {
  useCollaborationStore.getState().startSession({
    serverUrl: `ws://${RELAY}/ws`,
    documentId: 'doc-1',
    token: 'tok-1',
    user: { id: 'u1', name: 'U', color: '#000000' },
  });
  useConnectionStore.getState().setToken('tok-1', Date.now() + HOUR);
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
/** Every connection status the store passed through. */
let statuses: string[] = [];
let unsubscribe: (() => void) | null = null;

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
  statuses = [];
  unsubscribe = useConnectionStore.subscribe((s, p) => {
    if (s.status !== p.status) statuses.push(s.status);
  });
});

afterEach(() => {
  unsubscribe?.();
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

describe('a socket left behind stays quiet (DSK-312)', () => {
  it('after a leave while it was still connecting', async () => {
    startSession();
    const socket = lastSocket();

    useCollaborationStore.getState().leaveDocument();
    statuses = [];
    socket.deliverCloseEvents(true);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(FakeWebSocket.all).toHaveLength(1);
    expect(statuses).toEqual([]);
    expect(useConnectionStore.getState().status).toBe('disconnected');
    expect(useCollaborationStore.getState().connectionStatus).toBe('disconnected');
  });

  it('after Cancel during a reconnect attempt: no more retries', async () => {
    startSession();
    lastSocket().open();
    lastSocket().authenticate();
    lastSocket().deliverCloseEvents(true); // the connection drops
    await vi.advanceTimersByTimeAsync(1500); // the first retry
    expect(FakeWebSocket.all).toHaveLength(2);
    const attempt = lastSocket();

    useCollaborationStore.getState().cancelReconnect();
    statuses = [];
    attempt.deliverCloseEvents(true);
    await vi.advanceTimersByTimeAsync(120_000);

    expect(FakeWebSocket.all).toHaveLength(2);
    expect(statuses).toEqual([]);
    expect(useConnectionStore.getState().status).toBe('disconnected');
  });

  it('after a leave of a signed-in session, with an error in its close events', async () => {
    startSession();
    lastSocket().open();
    lastSocket().authenticate();
    listWorkspaceDocuments();
    const socket = lastSocket();

    useCollaborationStore.getState().leaveDocument();
    socket.deliverCloseEvents(true);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(FakeWebSocket.all).toHaveLength(1);
    expect(useRelayDocumentStore.getState().authenticated).toBe(true);
    expect(types()).toEqual(['remote', 'remote']);
  });

  it('and a destroyed provider never connects again, whoever asks', async () => {
    const provider = new UnifiedSyncProvider(new Y.Doc(), {
      url: `ws://${RELAY}/ws`,
      documentId: 'doc-1',
      token: 'tok-1',
      reconnectJitter: false,
    });
    provider.connect();
    expect(FakeWebSocket.all).toHaveLength(1);

    provider.destroy();
    provider.retryNow();
    provider.connect();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(FakeWebSocket.all).toHaveLength(1);
  });

  it('while a socket dropped for going offline still reconnects', async () => {
    startSession();
    lastSocket().open();
    lastSocket().authenticate();
    const socket = lastSocket();

    useCollaborationStore.getState().handleNetworkOffline();
    expect(socket.closeCalls).toEqual([[4001, 'network offline']]);
    socket.deliverCloseEvents(false, 4001);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(FakeWebSocket.all.length).toBeGreaterThan(1);
  });

  it('and so does one dropped for a missed heartbeat', async () => {
    startSession();
    lastSocket().open();
    lastSocket().authenticate();
    const socket = lastSocket();
    await vi.advanceTimersByTimeAsync(15_000); // a heartbeat
    socket.pong(); // the relay answers heartbeats
    await vi.advanceTimersByTimeAsync(20_000); // the next goes unanswered
    expect(socket.closeCalls).toEqual([[4000, 'heartbeat timeout']]);
    socket.deliverCloseEvents(true);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(FakeWebSocket.all.length).toBeGreaterThan(1);
  });

  it('while a socket that drops on its own still reconnects', async () => {
    startSession();
    lastSocket().open();
    lastSocket().authenticate();
    const socket = lastSocket();

    socket.deliverCloseEvents(false);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(FakeWebSocket.all.length).toBeGreaterThan(1);
  });
});
