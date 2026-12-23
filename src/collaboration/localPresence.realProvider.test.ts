/**
 * What the others in a shared document see of you, read off the wire: the
 * awareness messages a real provider sends through a fake WebSocket, applied as
 * another person's browser would. Every session that restores a sign-in or
 * switches documents starts with a placeholder ("You"), which was then never
 * replaced for anyone else.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as decoding from 'lib0/decoding';
import { applyAwarenessUpdate, Awareness } from 'y-protocols/awareness';
import { Doc } from 'yjs';

vi.mock('../platform/relayFetch', () => ({
  relayFetch: () => Promise.reject(new Error('no network in this test')),
}));
const directory = vi.hoisted(() => ({ load: async (): Promise<unknown[]> => [] }));
vi.mock('../api/webClient', async (original) => ({
  ...(await original<typeof import('../api/webClient')>()),
  webClient: { getWorkspaceMembers: () => directory.load() },
}));

import { useCollaborationStore } from './collaborationStore';
import { resetSyncStateManager } from './SyncStateManager';
import { encodeMessage, MESSAGE_AUTH_RESPONSE, MESSAGE_AWARENESS } from './protocol';
import type { AwarenessUserState } from './UnifiedSyncProvider';
import { activeWorkspaceId } from '../store/activeWorkspace';
import { useConnectionStore } from '../store/connectionStore';
import { usePresenceStore } from '../store/presenceStore';
import { UNKNOWN_PERSON, useWorkspaceDirectory } from '../store/workspaceDirectoryStore';
import { __resetForTests as resetTokenRefresh } from '../api/tokenRefresh';
import { PERSON_COLORS } from '../utils/personColor';

/** Another person's browser: it applies each awareness message it is sent. */
class Onlooker {
  awareness = new Awareness(new Doc());
  hear(frame: Uint8Array) {
    const decoder = decoding.createDecoder(frame);
    if (decoding.readVarUint(decoder) !== MESSAGE_AWARENESS) return;
    applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(decoder), 'wire');
  }
  /** The one other person in the document, as shown to this one. */
  sees(): AwarenessUserState | undefined {
    const others = [...this.awareness.getStates()].filter(([id]) => id !== this.awareness.clientID);
    return others[others.length - 1]?.[1]['user'] as AwarenessUserState | undefined;
  }
}
let onlooker = new Onlooker();

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static last: FakeWebSocket;
  readyState = 0;
  binaryType = 'blob';
  onopen: ((e: Event) => void) | null = null;
  onclose: ((e: CloseEvent) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  constructor(public url: string) {
    FakeWebSocket.last = this;
  }
  send(data: Uint8Array | ArrayBuffer) {
    if (this.readyState === 1) onlooker.hear(new Uint8Array(data));
  }
  close() {
    this.readyState = 3;
  }
  connect(userId: string) {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
    this.onmessage?.(
      new MessageEvent('message', {
        // The relay's `username` is the account id: tokens carry no name.
        data: encodeMessage(MESSAGE_AUTH_RESPONSE, { success: true, userId, username: userId }),
      }),
    );
  }
}

const ANA = '5f0c9b0e-ana';
const BEN = '91d2c7aa-ben';
const member = (userId: string, displayName: string) => ({ userId, displayName, email: null, role: 'member' as const });
const ROSTER = [member(BEN, 'Ben Okafor'), member(ANA, 'Ana Duarte')];
const token = (sub: string) => `h.${btoa(JSON.stringify({ sub, wsp: [{ id: 'ws-1', role: 'owner' }] }))}.s`;
const PLACEHOLDER = { id: 'pending', name: 'You', color: '#4a90d9' };

function start(sub = ANA) {
  // `startSession` replaces any session before it, connection store included.
  useCollaborationStore.getState().startSession({
    serverUrl: 'ws://relay.test:9876/ws',
    documentId: 'doc-1',
    token: token(sub),
    user: { ...PLACEHOLDER },
  });
  useConnectionStore.getState().setToken(token(sub), Date.now() + 3_600_000);
}

beforeEach(() => {
  vi.stubGlobal('WebSocket', FakeWebSocket);
  onlooker = new Onlooker();
  directory.load = async () => [];
  useWorkspaceDirectory.getState().clear();
});
afterEach(() => {
  useCollaborationStore.getState().stopSession();
  resetSyncStateManager();
  resetTokenRefresh();
  vi.unstubAllGlobals();
});

describe('who the others see', () => {
  it('is you by name, once the workspace directory has loaded', async () => {
    directory.load = async () => ROSTER;
    start();
    FakeWebSocket.last.connect(ANA);
    await vi.waitFor(() => expect(onlooker.sees()?.name).toBe('Ana Duarte'));
    expect(onlooker.sees()?.id).toBe(ANA);
    expect(usePresenceStore.getState().localUser).toMatchObject({ userId: ANA, name: 'Ana Duarte' });
  });

  it('is never the placeholder or the account id, from the first message on', () => {
    start();
    // Known before the relay answers: an editor that opens now draws carets only
    // if there is someone to be.
    expect(usePresenceStore.getState().localUser).toMatchObject({ userId: ANA, name: UNKNOWN_PERSON });
    const heard: (string | undefined)[] = [];
    onlooker.awareness.on('change', () => heard.push(onlooker.sees()?.name));
    FakeWebSocket.last.connect(ANA);
    expect(heard).toEqual([UNKNOWN_PERSON]);
    expect(onlooker.sees()?.id).toBe(ANA);
  });

  it('is not the account id, though the directory holds it for a name it couldn’t find', async () => {
    directory.load = async () => [member(ANA, ANA)];
    start();
    FakeWebSocket.last.connect(ANA);
    await vi.waitFor(() => expect(useWorkspaceDirectory.getState().loaded).toBe(true));
    expect(onlooker.sees()?.name).toBe(UNKNOWN_PERSON);
  });

  it('is still you after you switch documents', async () => {
    useWorkspaceDirectory.getState().setMembers(ROSTER, 'ws-1');
    start();
    FakeWebSocket.last.connect(ANA);
    onlooker = new Onlooker();
    useCollaborationStore.getState().switchDocument('doc-2');
    FakeWebSocket.last.connect(ANA);
    expect(onlooker.sees()).toMatchObject({ id: ANA, name: 'Ana Duarte' });
  });

  it('keeps your pointer and selection when your name arrives after them', () => {
    start();
    FakeWebSocket.last.connect(ANA);
    useCollaborationStore.getState().updateCursor(120, 80);
    useCollaborationStore.getState().updateSelection(['shape-1']);
    useWorkspaceDirectory.getState().setMembers(ROSTER, 'ws-1');
    expect(onlooker.sees()).toMatchObject({ name: 'Ana Duarte', cursor: { x: 120, y: 80 }, selection: ['shape-1'] });
  });

  it('is the account the relay names, when the token itself says nothing', () => {
    useCollaborationStore.getState().startSession({
      serverUrl: 'ws://relay.test:9876/ws',
      documentId: 'doc-1',
      token: 'an-opaque-token',
      user: { ...PLACEHOLDER },
    });
    // Already loaded, so nothing but the relay's answer can say who this is.
    useWorkspaceDirectory.getState().setMembers(ROSTER, activeWorkspaceId());
    FakeWebSocket.last.connect(ANA);
    expect(onlooker.sees()).toMatchObject({ id: ANA, name: 'Ana Duarte' });
  });

  it('gives people their colours in the roster’s order, so two never match while there are enough', () => {
    useWorkspaceDirectory.getState().setMembers(ROSTER, 'ws-1');
    const colorOf = (sub: string) => {
      onlooker = new Onlooker();
      start(sub);
      useWorkspaceDirectory.getState().setMembers(ROSTER, 'ws-1');
      FakeWebSocket.last.connect(sub);
      return onlooker.sees()?.color;
    };
    expect([colorOf(BEN), colorOf(ANA)]).toEqual(PERSON_COLORS.slice(0, 2));
  });

  it('is nobody once you have left: a directory that loads later says nothing', () => {
    start();
    FakeWebSocket.last.connect(ANA);
    useCollaborationStore.getState().leaveDocument();
    useWorkspaceDirectory.getState().setMembers(ROSTER, 'ws-1');
    expect(usePresenceStore.getState().localUser).toBeNull();
  });
});
