/**
 * A workspace with no room for this connection (the relay's limits on
 * connections and on editors). The token is good, so the editor stays signed
 * in, says why the document isn't live, and tries again at a calm pace.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { relayFetch } = vi.hoisted(() => ({ relayFetch: vi.fn() }));
vi.mock('../platform/relayFetch', () => ({ relayFetch }));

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
import { resetSyncStateManager } from './SyncStateManager';
import { decodeMessageType, decodePayload, encodeMessage, MESSAGE_AUTH, MESSAGE_AUTH_RESPONSE } from './protocol';
import { useConnectionStore, workspaceFullLately } from '../store/connectionStore';
import { isCloudSignedIn, useRelayDocumentStore } from '../store/relayDocumentStore';
import { registerTokenRefresher, __resetForTests as resetTokenRefresh } from '../api/tokenRefresh';

/** A WebSocket the test plays the relay for. */
class FakeWebSocket {
  static OPEN = 1;
  static all: FakeWebSocket[] = [];
  readyState = 0;
  binaryType = 'blob';
  closed = false;
  sent: Uint8Array[] = [];
  onopen: ((e: Event) => void) | null = null;
  onclose: ((e: CloseEvent) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  constructor(public url: string) {
    FakeWebSocket.all.push(this);
  }
  send(data: Uint8Array) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
    setTimeout(() => this.onclose?.(new CloseEvent('close')), 0);
  }
  open() {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }
  answer(response: object) {
    this.onmessage?.(new MessageEvent('message', { data: encodeMessage(MESSAGE_AUTH_RESPONSE, response) }));
  }
  /** The token this connection signed in with. */
  token() {
    const auth = this.sent.find((frame) => decodeMessageType(frame) === MESSAGE_AUTH);
    return auth && decodePayload<string>(auth);
  }
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const FULL = 'ERR_WORKSPACE_CONNECTION_LIMIT';

const sockets = () => FakeWebSocket.all;
const lastSocket = () => sockets()[sockets().length - 1]!;
const listings = () => relayFetch.mock.calls.filter(([url]) => String(url).endsWith('/api/docs')).length;

/** A shared document's session; its socket is still connecting. */
function startSession(expiresInMs = HOUR) {
  useCollaborationStore.getState().startSession({
    serverUrl: 'ws://relay.test:9876/ws',
    documentId: 'doc-1',
    token: 'tok-1',
    user: { id: 'u1', name: 'U', color: '#000000' },
  });
  useConnectionStore.getState().setToken('tok-1', Date.now() + expiresInMs);
}

/** The relay refuses the connection being made. */
function refuse(error: string) {
  lastSocket().open();
  lastSocket().answer({ success: false, error });
}

/** The relay lets the connection being made in. */
function letIn() {
  lastSocket().open();
  lastSocket().answer({ success: true, userId: 'u1', username: 'U' });
}

/** The next try, which comes within the longest wait. */
async function nextTry() {
  const before = sockets().length;
  await vi.advanceTimersByTimeAsync(40_000);
  expect(sockets()).toHaveLength(before + 1);
}

const refresher = vi.fn(async () => ({ token: 'tok-2', expiresAt: Date.now() + HOUR }));
const realWebSocket = globalThis.WebSocket;

beforeEach(() => {
  vi.useFakeTimers();
  FakeWebSocket.all = [];
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  registerOpenDocumentIdSource(() => useCollaborationStore.getState().config?.documentId ?? null);
  relayFetch.mockReset().mockImplementation(async () => new Response('[]', { status: 200 }));
  refresher.mockClear();
  registerTokenRefresher(refresher);
  for (const method of ['error', 'log', 'warn'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
});

afterEach(() => {
  useCollaborationStore.getState().stopSession();
  resetSyncStateManager();
  resetTokenRefresh();
  useRelayDocumentStore.getState().setProvider(null);
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = realWebSocket;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each([
  [FULL, /^This workspace is full right now: too many people and devices are connected\.$/],
  ['ERR_EDITOR_LIMIT', /^Too many people are editing in this workspace right now\.$/],
])('a workspace refusing with %s', (code, why) => {
  it('is explained in words', () => {
    startSession();
    refuse(code);

    const { status, error } = useConnectionStore.getState();
    expect(status).toBe('error');
    expect(error).toMatch(why);
  });

  it('leaves the person signed in, with the same token', () => {
    startSession();
    refuse(code);

    expect(isCloudSignedIn()).toBe(true);
    expect(useConnectionStore.getState().token).toBe('tok-1');
    expect(refresher).not.toHaveBeenCalled();
  });

  it('is tried again calmly for as long as it takes, and lets the person in once there is room', async () => {
    startSession();
    // Many more tries than a lost connection gets.
    for (let i = 0; i < 25; i++) {
      refuse(code);
      expect(lastSocket().closed, 'a refused connection is given up').toBe(true);
      const before = sockets().length;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(sockets(), 'not in a tight loop').toHaveLength(before);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(sockets()).toHaveLength(before + 1);
    }

    letIn();
    expect(useConnectionStore.getState()).toMatchObject({ status: 'authenticated', error: null });
    expect(isCloudSignedIn()).toBe(true);
  });
});

describe('while the workspace is full', () => {
  it('says so when the network goes, and tries at once when it comes back', () => {
    startSession();
    refuse(FULL);
    expect(useConnectionStore.getState().workspaceFull).toBe('connections');

    useCollaborationStore.getState().handleNetworkOffline();
    expect(useConnectionStore.getState()).toMatchObject({ status: 'disconnected', workspaceFull: null });

    const before = sockets().length;
    useCollaborationStore.getState().handleNetworkOnline();
    expect(sockets()).toHaveLength(before + 1);
  });

  it('each try leaves the sign-in alone, and lists the documents no more than once', async () => {
    startSession();
    refuse(FULL);
    const signedIn: boolean[] = [];
    const unsubscribe = useRelayDocumentStore.subscribe((s) => signedIn.push(s.authenticated));
    for (let i = 0; i < 3; i++) {
      await nextTry();
      refuse(FULL);
    }
    unsubscribe();

    expect(signedIn).not.toContain(false);
    expect(listings()).toBe(1);
  });

  it('the token is renewed before it lapses, and the next try uses the new one', async () => {
    startSession(6 * MINUTE);
    refuse(FULL);
    for (let i = 0; i < 4; i++) {
      await nextTry();
      refuse(FULL);
    }

    expect(refresher).toHaveBeenCalledTimes(1);
    expect(lastSocket().token()).toBe('tok-2');
    expect(isCloudSignedIn()).toBe(true);
  });

  it('leaving the document stays signed in, and stops the tries', async () => {
    startSession();
    refuse(FULL);

    useCollaborationStore.getState().leaveDocument();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);

    expect(sockets()).toHaveLength(1);
    expect(isCloudSignedIn()).toBe(true);
  });

  it('leaving the document makes no room: the refusal counts for two minutes more', async () => {
    startSession();
    refuse(FULL);
    await nextTry();
    refuse(FULL);
    useCollaborationStore.getState().leaveDocument();

    expect(useConnectionStore.getState().workspaceFull).toBeNull();
    await vi.advanceTimersByTimeAsync(2 * MINUTE - 1_000);
    expect(workspaceFullLately()).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(workspaceFullLately()).toBe(false);
  });

  it('being let in ends it', async () => {
    startSession();
    refuse(FULL);
    await nextTry();
    letIn();
    useCollaborationStore.getState().leaveDocument();

    expect(workspaceFullLately()).toBe(false);
  });

  it('says nothing of another workspace', () => {
    const tokenFor = (id: string, tag: string) => `x.${btoa(JSON.stringify({ wsp: [{ id, role: 'member' }], tag }))}.x`;
    startSession();
    useConnectionStore.getState().setToken(tokenFor('ws-1', 'first'), Date.now() + HOUR);
    refuse(FULL);
    useCollaborationStore.getState().leaveDocument();

    useConnectionStore.getState().setToken(tokenFor('ws-1', 'renewed'), Date.now() + HOUR);
    expect(workspaceFullLately()).toBe(true);
    useConnectionStore.getState().setToken(tokenFor('ws-2', 'switched'), Date.now() + HOUR);
    expect(workspaceFullLately()).toBe(false);
  });

  it('coming back to the app tries at once', () => {
    startSession();
    refuse(FULL);

    useCollaborationStore.getState().handleAppWake();

    expect(sockets()).toHaveLength(2);
  });

  it('a try that cannot reach the relay is a lost connection like any other', async () => {
    startSession();
    refuse(FULL);
    await nextTry();
    lastSocket().onerror?.(new Event('error'));
    lastSocket().onclose?.(new CloseEvent('close'));

    expect(useConnectionStore.getState()).toMatchObject({ status: 'disconnected', error: null });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(sockets(), 'retried after the usual second').toHaveLength(3);
  });
});

it('a connection refused for another reason still has its token renewed', async () => {
  startSession();
  refuse('Invalid token');
  await vi.advanceTimersByTimeAsync(0);

  expect(useConnectionStore.getState().error).toBe('Invalid token');
  expect(refresher).toHaveBeenCalledTimes(1);
});
