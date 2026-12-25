/**
 * A workspace document that can't go live on this device takes no edits, from
 * the socket to the read-only gate: the real provider, hook, stores and Y.Docs.
 * Only the relay is a stand-in, and it speaks the real protocol.
 *
 * Every such edit used to stay outside the document. It was on screen, and
 * gone with the next copy from the workspace.
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as syncProtocol from 'y-protocols/sync';
import { Doc as YDoc } from 'yjs';

const RELAY_URL = 'https://relay.example';
const HOUR = 60 * 60 * 1000;
const b64 = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, '');
const TOKEN = `${b64({ alg: 'none' })}.${b64({ sub: 'me', wsp: [{ id: 'ws1', role: 'member' }] })}.x`;

/** The workspace: its documents, and what it answers. One without a body is in its list, its content lost. */
const relay = vi.hoisted(() => ({
  docs: new Map<string, { live: unknown; body: Record<string, unknown> | null; version: number; permission: string }>(),
  letsIn: true,
  knows: true,
  /** What REST answers a request, when that isn't what it asks for. Called before anything else. */
  rest: null as null | ((path: string, method: string) => number | undefined),
  joins: 0,
  saves: [] as string[],
  conflicts: 0,
}));

vi.mock('../platform/relayFetch', () => ({
  relayFetch: async (input: string | URL, init?: { method?: string; body?: string }) => {
    const answer = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    const { pathname, searchParams } = new URL(String(input));
    const instead = relay.rest?.(pathname, init?.method ?? 'GET');
    if (instead) return answer({ error: 'not now' }, instead);
    if (pathname === '/api/docs') {
      const documents = [...relay.docs].map(([id, { version, permission }]) => ({
        id, name: 'Plan', pageCount: 1, createdAt: 1, modifiedAt: 1, isRelayDocument: true, serverVersion: version,
        ...(permission === 'owner' ? { ownerId: 'me' } : { ownerId: 'you', sharedWith: [{ userId: 'me', userName: 'Me', permission }] }),
      }));
      return answer({ documents });
    }
    const id = /^\/api\/docs\/([^/]+)$/.exec(pathname)?.[1];
    const kept = id ? relay.docs.get(id) : undefined;
    if (id && init?.method === 'PUT') {
      const version = kept?.version ?? 0;
      if (Number(searchParams.get('expectedVersion') ?? version) !== version) {
        relay.conflicts += 1;
        return answer({ errorCode: 'VERSION_CONFLICT', currentVersion: version }, 409);
      }
      relay.saves.push(id);
      relay.docs.set(id, { permission: 'owner', ...kept, live: null, body: JSON.parse(init.body!) as Record<string, unknown>, version: version + 1 });
      return answer({ success: true, newVersion: version + 1 });
    }
    // Nobody has had these open, so there's no sync data to download (`/ydoc`).
    return kept?.body ? answer(kept.body) : answer({ error: 'not found' }, 404);
  },
}));
vi.mock('../api/relayConnection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/relayConnection')>()),
  loadConnection: async () => ({
    relayUrl: RELAY_URL, cloudBaseUrl: null, jwt: TOKEN, jwtExpiresAt: null, workspaceName: null, workspaceSlug: null,
  }),
  saveConnection: async () => {},
}));

import { standUpRestProvider } from '../api/restoreCloudSession';
import { useConnectionStore } from '../store/connectionStore';
import { activeDocReadOnlyReason, useActiveDocReadOnlyReason, useDocumentRegistry } from '../store/documentRegistry';
import { useDocumentStore } from '../store/documentStore';
import { loadDocumentFromStorage, usePersistenceStore } from '../store/persistenceStore';
import { useRelayDocumentStore } from '../store/relayDocumentStore';
import { useUserStore } from '../store/userStore';
import type { Shape } from '../shapes/Shape';
import type { DiagramDocument } from '../types/Document';
import { useCollaborationStore } from './collaborationStore';
import {
  MESSAGE_AUTH, MESSAGE_AUTH_RESPONSE, MESSAGE_ERROR, MESSAGE_JOIN_DOC, MESSAGE_SYNC, encodeMessage,
} from './protocol';
import { useCollaborationSync } from './useCollaborationSync';

/** The relay's Y.Doc of a document: built from its saved body when somebody first joins. */
function ydocOf(id: string): YDoc {
  const kept = relay.docs.get(id)!;
  if (kept.live) return kept.live as YDoc;
  const doc = new YDoc();
  const { pages, pageOrder } = kept.body as unknown as DiagramDocument;
  for (const pageId of pageOrder) {
    const { name, shapes, shapeOrder } = pages[pageId]!;
    doc.getMap('canvasPages').set(pageId, { id: pageId, name, createdAt: 1, modifiedAt: 1 });
    doc.getArray('canvasPageOrder').push([pageId]);
    for (const shapeId of shapeOrder) doc.getMap(`shapes:${pageId}`).set(shapeId, shapes[shapeId]);
    doc.getArray(`shapeOrder:${pageId}`).push([...shapeOrder]);
  }
  kept.live = doc;
  return doc;
}
const inWorkspace = (id: string) =>
  [...ydocOf(id).share.keys()].filter((name) => name.startsWith('shapes:')).flatMap((name) => [...ydocOf(id).getMap(name).keys()]).sort();

/** The relay's end of a socket. */
class RelaySocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static open = new Set<RelaySocket>();
  readyState = 0;
  binaryType = 'arraybuffer';
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
  onclose: ((event: object) => void) | null = null;
  onerror: ((event: object) => void) | null = null;
  private letIn = false;
  private joined: string | null = null;
  constructor() {
    setTimeout(() => {
      this.readyState = RelaySocket.OPEN;
      RelaySocket.open.add(this);
      this.onopen?.();
    });
  }
  private answer(data: ArrayBuffer | Uint8Array): void {
    const copy = new Uint8Array(data).slice().buffer;
    setTimeout(() => this.readyState === RelaySocket.OPEN && this.onmessage?.({ data: copy }));
  }
  send(data: ArrayBuffer | Uint8Array): void {
    const frame = new Uint8Array(data);
    if (frame[0] === MESSAGE_AUTH) {
      this.letIn = relay.letsIn;
      this.answer(encodeMessage(MESSAGE_AUTH_RESPONSE, relay.letsIn
        ? { success: true, userId: 'me', username: 'Me' }
        : { success: false, error: 'ERR_WORKSPACE_CONNECTION_LIMIT' }));
    } else if (this.letIn && frame[0] === MESSAGE_JOIN_DOC) {
      const { docId } = JSON.parse(new TextDecoder().decode(frame.subarray(1))) as { docId: string };
      relay.joins += 1;
      if (relay.knows && relay.docs.get(docId)?.body) this.joined = docId;
      else this.answer(encodeMessage(MESSAGE_ERROR, { error: 'ERR_UNKNOWN_DOC' }));
    } else if (this.joined && frame[0] === MESSAGE_SYNC) {
      const doc = ydocOf(this.joined);
      const decoder = decoding.createDecoder(frame);
      decoding.readVarUint(decoder);
      const reply = encoding.createEncoder();
      encoding.writeVarUint(reply, MESSAGE_SYNC);
      const kind = syncProtocol.readSyncMessage(decoder, reply, doc, this);
      if (encoding.length(reply) > 1) this.answer(encoding.toUint8Array(reply));
      if (kind !== syncProtocol.messageYjsSyncStep1) return;
      const ask = encoding.createEncoder();
      encoding.writeVarUint(ask, MESSAGE_SYNC);
      syncProtocol.writeSyncStep1(ask, doc);
      this.answer(encoding.toUint8Array(ask));
    }
  }
  close(): void {
    this.readyState = RelaySocket.CLOSED;
    RelaySocket.open.delete(this);
  }
  /** The connection goes. */
  drop(): void {
    this.close();
    this.onclose?.({ code: 1006 });
  }
}

const box = (id: string) =>
  ({ id, type: 'rectangle', x: 0, y: 0, width: 10, height: 10, rotation: 0, opacity: 1, fill: '#111111' }) as unknown as Shape;
const draw = (id: string) => act(() => useDocumentStore.getState().addShape(box(id)));
const drawn = () => Object.keys(useDocumentStore.getState().shapes).sort();
/** Let what's under way finish. In steps, so that React's effects run in between, as they do in the app. */
async function settle(): Promise<void> {
  for (let step = 0; step < 10; step += 1) await act(async () => void (await vi.advanceTimersByTimeAsync(25)));
}
/** The connection goes, and comes back. */
async function reconnect() {
  act(() => RelaySocket.open.forEach((socket) => socket.drop()));
  act(() => useCollaborationStore.getState().handleNetworkOnline());
  await settle();
}

const realWebSocket = globalThis.WebSocket;

beforeEach(async () => {
  vi.useFakeTimers();
  for (const method of ['error', 'log', 'warn'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = RelaySocket;
  localStorage.clear();
  relay.docs.clear();
  Object.assign(relay, { letsIn: true, knows: true, rest: null, joins: 0, saves: [], conflicts: 0 });
  useUserStore.setState({ currentUser: { id: 'me', username: 'Me', displayName: 'Me', role: 'member' } as never });
  useDocumentRegistry.setState({ entries: {}, activeDocumentId: null });
  act(() => usePersistenceStore.getState().newDocument());
  useConnectionStore.getState().setToken(TOKEN, Date.now() + HOUR);
  standUpRestProvider(RELAY_URL, TOKEN, { fetchList: false });
  renderHook(() => useCollaborationSync());
});

afterEach(() => {
  cleanup();
  useCollaborationStore.getState().stopSession();
  useRelayDocumentStore.setState({ authenticated: false, relayDocuments: {}, documentCache: {} });
  useDocumentRegistry.setState({ entries: {}, activeDocumentId: null });
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = realWebSocket;
  RelaySocket.open.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Make a document in the workspace, as New does. Its session has only just started. */
async function newWorkspaceDocument(): Promise<string> {
  let made!: Awaited<ReturnType<ReturnType<typeof usePersistenceStore.getState>['newWorkspaceDocument']>>;
  await act(async () => void (made = await usePersistenceStore.getState().newWorkspaceDocument()));
  if (!made.ok) throw new Error(made.error);
  return made.docId;
}

/** A document as it's saved, with this one shape. */
const saved = (shape: string) => ({
  id: 'plan', name: 'Plan', version: 1, createdAt: 1, modifiedAt: 1, isRelayDocument: true, pageOrder: ['p1'], activePageId: 'p1',
  pages: { p1: { id: 'p1', name: 'Page 1', shapes: { [shape]: box(shape) }, shapeOrder: [shape], createdAt: 1, modifiedAt: 1 } },
});
/** Open a document somebody saved to the workspace, and nobody has had open: this device gets its body alone. */
async function openSaved(permission = 'owner'): Promise<string> {
  relay.docs.set('plan', { live: null, body: saved('theirs'), version: 7, permission });
  await act(async () => {
    await useRelayDocumentStore.getState().fetchDocumentList();
    usePersistenceStore.getState().loadRemoteDocument(await useRelayDocumentStore.getState().loadRelayDocument('plan'));
  });
  return 'plan';
}

describe.each([
  ['made with New', newWorkspaceDocument, []],
  ['opened for the first time', () => openSaved(), ['theirs']],
])('a workspace document %s', (_, open, content) => {
  it.each([
    ['whose connection is refused', { letsIn: false }],
    ['whose join is refused', { knows: false }],
  ])('and %s takes no edits until it goes live, and keeps what was drawn before', async (__, refusal) => {
    Object.assign(relay, refusal);
    const id = await open();
    expect(activeDocReadOnlyReason()).toBeNull();
    draw('early');

    await settle();
    expect(useCollaborationStore.getState().isAdopted).toBe(false);
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
    await reconnect(); // refused once more
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
    expect(drawn()).toEqual([...content, 'early'].sort());

    Object.assign(relay, { letsIn: true, knows: true });
    await reconnect();
    expect(activeDocReadOnlyReason()).toBeNull();
    draw('later');
    await settle();
    expect(drawn()).toEqual([...content, 'early', 'later'].sort());
    expect(inWorkspace(id)).toEqual([...content, 'early', 'later'].sort());
  });

  it('that goes live at once is editable all along', async () => {
    const given: unknown[] = [];
    const stop = [useDocumentRegistry, useCollaborationStore, useConnectionStore].map((store) =>
      (store as typeof useConnectionStore).subscribe(() => given.push(activeDocReadOnlyReason())),
    );
    const id = await open();
    draw('early');
    await settle();
    stop.forEach((unsubscribe) => unsubscribe());
    expect(useCollaborationStore.getState().isAdopted).toBe(true);
    expect(given.length).toBeGreaterThan(0);
    expect(given.filter((reason) => reason === 'not-here-yet')).toEqual([]);
    expect(inWorkspace(id)).toEqual([...content, 'early'].sort());
  });
});

/** Every answer the read-only gate gives, once `open` has the document on screen. */
async function answersFrom(during: () => Promise<void>): Promise<Array<string | null>> {
  const given: Array<string | null> = [];
  const { unmount } = renderHook(() => given.push(useActiveDocReadOnlyReason()));
  await during();
  unmount();
  return given;
}

describe('a workspace document whose join is refused, as one the relay does not know', () => {
  it('opens by itself when that was a passing thing', async () => {
    relay.knows = false;
    const id = await openSaved();
    draw('early');
    while (relay.joins === 0) await act(async () => void (await vi.advanceTimersByTimeAsync(5)));
    relay.knows = true;
    await settle();
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(inWorkspace(id)).toEqual(['early', 'theirs']);
    expect(relay.saves).toEqual([]); // the workspace had it all along
  });

  it('is asked for once more, not again and again', async () => {
    relay.knows = false;
    await openSaved();
    for (let wait = 0; wait < 5; wait += 1) await settle();
    expect(relay.joins).toBe(2);
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
  });

  // The list is stored apart from the documents, so it can outlast one.
  it('goes back to a workspace that lost its content, with nothing changed here, and opens', async () => {
    const id = await openSaved();
    relay.docs.get(id)!.body = null;
    await settle();
    expect(relay.saves).toEqual([id]);
    expect(relay.docs.get(id)!.version).toBe(8);
    expect(useCollaborationStore.getState().isAdopted).toBe(true);
    expect(activeDocReadOnlyReason()).toBeNull();
    draw('later');
    await settle();
    expect(inWorkspace(id)).toEqual(['later', 'theirs']);
    expect(relay.saves).toEqual([id]);
  });

  it('is not written over when another device gave it back first', async () => {
    const id = await openSaved();
    relay.docs.get(id)!.body = null;
    relay.rest = (_path, method) => {
      if (method === 'PUT') Object.assign(relay.docs.get(id)!, { body: saved('newer'), version: 8 }); // a moment before this one
      return undefined;
    };
    await settle();
    expect(relay.conflicts).toBe(1);
    expect(relay.saves).toEqual([]);
    expect(drawn()).toEqual(['newer']);
    expect(activeDocReadOnlyReason()).toBeNull();
  });

  it("isn't sent to a workspace that doesn't list it, and can be edited here as before", async () => {
    const id = await openSaved();
    relay.docs.delete(id);
    const given = await answersFrom(settle);
    expect(relay.saves).toEqual([]);
    expect(given.at(-1)).toBeNull();
    draw('mine');
    await act(async () => void (await vi.advanceTimersByTimeAsync(3_000)));
    act(() => usePersistenceStore.getState().saveDocument());
    expect(Object.keys(loadDocumentFromStorage(id)!.pages['p1']!.shapes).sort()).toEqual(['mine', 'theirs']);
  });

  it('is left as it is when the workspace cannot say whether it has it', async () => {
    const id = await openSaved();
    relay.docs.get(id)!.body = null;
    relay.rest = (path) => (path.startsWith('/api/docs/') ? 503 : undefined);
    await settle();
    expect(relay.saves).toEqual([]);
    expect(relay.joins).toBe(1);
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
  });

  it("isn't given back by someone who may only view it", async () => {
    const id = await openSaved('view');
    relay.docs.get(id)!.body = null;
    await settle();
    expect(relay.saves).toEqual([]);
    expect(activeDocReadOnlyReason()).toBe('view-only');
  });

  it("isn't given to a relay that isn't its own", async () => {
    const id = await openSaved();
    relay.docs.get(id)!.body = null;
    const { record } = useDocumentRegistry.getState().entries[id]!;
    act(() => useDocumentRegistry.setState({ entries: { [id]: { record: { ...record, relayId: 'other.example' } as never, isLoading: false } } }));
    await settle();
    expect(relay.saves).toEqual([]);
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
  });

  it("doesn't come back over another document opened meanwhile", async () => {
    const id = await openSaved();
    relay.docs.get(id)!.body = null;
    let other = '';
    relay.rest = (path) => {
      // As it's asked for, the person makes a new document.
      if (path === `/api/docs/${id}` && !other) {
        other = 'being made';
        void usePersistenceStore.getState().newWorkspaceDocument().then((made) => void (other = made.ok ? made.docId : made.error));
      }
      return undefined;
    };
    await settle();
    await settle();
    expect(relay.saves).toContain(other);
    expect(useCollaborationStore.getState().config?.documentId).toBe(other);
    expect(useCollaborationStore.getState().isAdopted).toBe(true);
  });

  it('goes on as it was if it had been live, its edits kept for when the relay takes it again', async () => {
    const id = await openSaved();
    await settle();
    const { sessionEpoch } = useCollaborationStore.getState();
    relay.knows = false;
    await reconnect();
    expect(useCollaborationStore.getState()).toMatchObject({ isJoinRefused: true, isAdopted: true, sessionEpoch });
    expect(activeDocReadOnlyReason()).toBeNull();
    draw('meanwhile');
    relay.knows = true;
    await reconnect();
    expect(inWorkspace(id)).toEqual(['meanwhile', 'theirs']);
    expect(relay.saves).toEqual([]);
  });
});
