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
import { Doc as YDoc, applyUpdate, encodeStateAsUpdate } from 'yjs';

const RELAY_URL = 'https://relay.example';
const HOUR = 60 * 60 * 1000;
const b64 = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, '');
const TOKEN = `${b64({ alg: 'none' })}.${b64({ sub: 'me', wsp: [{ id: 'ws1', role: 'member' }] })}.x`;

/** The workspace: its documents, and what it answers. One without a body is in its list, its content lost. */
const relay = vi.hoisted(() => ({
  docs: new Map<string, { live: unknown; body: Record<string, unknown> | null; permission: string }>(),
  letsIn: true,
  knows: true,
  /** What REST answers a request, when that isn't what it asks for. Called before anything else. */
  rest: null as null | ((path: string, method: string) => number | undefined | Promise<number | undefined>),
  joins: 0,
  saves: [] as string[],
}));

vi.mock('../platform/relayFetch', () => ({
  relayFetch: async (input: string | URL, init?: { method?: string; body?: string }) => {
    const answer = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    const { pathname } = new URL(String(input));
    const instead = await relay.rest?.(pathname, init?.method ?? 'GET');
    if (instead) return answer({ error: 'not now' }, instead);
    if (pathname === '/api/docs') {
      const documents = [...relay.docs].map(([id, { permission }]) => ({
        id, name: 'Plan', pageCount: 1, createdAt: 1, modifiedAt: 1, isRelayDocument: true,
        ...(permission === 'owner' ? { ownerId: 'me' } : { ownerId: 'you', sharedWith: [{ userId: 'me', userName: 'Me', permission }] }),
      }));
      return answer({ documents });
    }
    const id = /^\/api\/docs\/([^/]+)$/.exec(pathname)?.[1];
    const kept = id ? relay.docs.get(id) : undefined;
    if (id && init?.method === 'PUT') {
      relay.saves.push(id);
      relay.docs.set(id, { permission: 'owner', ...kept, live: null, body: JSON.parse(init.body!) as Record<string, unknown> });
      return answer({ success: true, newVersion: relay.saves.length });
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
import { useAutoSaveInstall } from '../hooks/useAutoSave';
import { useConnectionStore } from '../store/connectionStore';
import { activeDocReadOnlyReason, useDocumentRegistry } from '../store/documentRegistry';
import { useDocumentStore } from '../store/documentStore';
import { usePageStore } from '../store/pageStore';
import { AUTO_SAVE_DEBOUNCE, loadDocumentFromStorage, usePersistenceStore } from '../store/persistenceStore';
import { useRelayDocumentStore } from '../store/relayDocumentStore';
import { useUserStore } from '../store/userStore';
import type { Shape } from '../shapes/Shape';
import type { DiagramDocument } from '../types/Document';
import { useCollaborationStore } from './collaborationStore';
import { openSavedDocument } from './refusedDocument';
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
async function settle(ms = 250): Promise<void> {
  for (let passed = 0; passed < ms; passed += 25) await act(async () => void (await vi.advanceTimersByTimeAsync(25)));
}
/** Until what has changed is saved by itself. */
const autosave = () => settle(AUTO_SAVE_DEBOUNCE + 250);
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
  Object.assign(relay, { letsIn: true, knows: true, rest: null, joins: 0, saves: [] });
  useUserStore.setState({ currentUser: { id: 'me', username: 'Me', displayName: 'Me', role: 'member' } as never });
  useDocumentRegistry.setState({ entries: {}, activeDocumentId: null });
  act(() => usePersistenceStore.getState().newDocument());
  useConnectionStore.getState().setToken(TOKEN, Date.now() + HOUR);
  standUpRestProvider(RELAY_URL, TOKEN, { fetchList: false });
  renderHook(() => useCollaborationSync());
  renderHook(() => useAutoSaveInstall());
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
  relay.docs.set('plan', { live: null, body: saved('theirs'), permission });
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

  async function changeAndSave(change: () => void): Promise<void> {
    act(change);
    await autosave();
  }
  /** This device had the document live before: its sync data loads. */
  function loadSyncData(id: string): void {
    const update = encodeStateAsUpdate(ydocOf(id));
    act(() => applyUpdate(useCollaborationStore.getState().getYjsDocument()!.getDoc(), update));
  }

  // The list is stored apart from the documents, so it can outlast one.
  it('and whose content the workspace lost can be edited, and is live once it is saved', async () => {
    const id = await openSaved();
    relay.docs.get(id)!.body = null;
    // The list comes after the refusal, and has nothing to say about that.
    relay.rest = (path) => (path === '/api/docs' ? new Promise((done) => setTimeout(() => done(undefined), 100)) : undefined);
    await settle();
    expect(activeDocReadOnlyReason()).toBeNull();

    await changeAndSave(() => usePageStore.getState().renamePage('p1', 'Moorings'));
    expect(relay.saves).toEqual([id]);
    expect(relay.docs.get(id)!.body).toMatchObject({ pages: { p1: { name: 'Moorings' } } });
    expect(useCollaborationStore.getState().isAdopted).toBe(true);
    expect(usePageStore.getState().pages['p1']!.name).toBe('Moorings');
    await changeAndSave(() => useDocumentStore.getState().addShape(box('later')));
    expect(inWorkspace(id)).toEqual(['later', 'theirs']);
    expect(relay.saves).toEqual([id]); // the relay has all of it since
  });

  // Its sync data loading counts as a change, so it's saved with none made here.
  it('comes back by being opened where it was live before', async () => {
    const id = await openSaved();
    loadSyncData(id);
    relay.docs.get(id)!.body = null;
    await autosave();
    expect(relay.saves).toEqual([id]);
    expect(useCollaborationStore.getState().isAdopted).toBe(true);
    expect(inWorkspace(id)).toEqual(['theirs']);
  });

  // Saved there, it would be a new document, this person's own, whoever's it was.
  it("and that the workspace doesn't list either can be edited, on this device alone, as before", async () => {
    const id = await openSaved();
    relay.docs.delete(id);
    act(() => useDocumentRegistry.getState().convertToCached(id)); // as from the start, when no list has it
    await settle();
    expect(activeDocReadOnlyReason()).toBeNull();
    await changeAndSave(() => useDocumentStore.getState().addShape(box('mine')));
    expect(relay.saves).toEqual([]);
    expect(Object.keys(loadDocumentFromStorage(id)!.pages['p1']!.shapes).sort()).toEqual(['mine', 'theirs']);
    relay.letsIn = false;
    await reconnect();
    expect(activeDocReadOnlyReason()).toBeNull();
  });

  it('and takes edits through a lost connection then, which replaces none with what this device last had', async () => {
    const id = await openSaved();
    loadSyncData(id);
    relay.docs.get(id)!.body = null;
    await settle();
    relay.letsIn = false;
    await reconnect();
    expect(activeDocReadOnlyReason()).toBeNull();
    act(() => usePageStore.getState().renamePage('p1', 'Moorings'));

    relay.letsIn = true;
    await reconnect(); // its content is still missing
    expect(activeDocReadOnlyReason()).toBeNull();
    await changeAndSave(() => useDocumentStore.getState().addShape(box('later')));
    expect(relay.docs.get(id)!.body).toMatchObject({ pages: { p1: { name: 'Moorings', shapeOrder: ['theirs', 'later'] } } });
    expect(useCollaborationStore.getState().isAdopted).toBe(true);
  });

  it('is left as it is when the workspace cannot say whether it has the content', async () => {
    const id = await openSaved();
    relay.docs.get(id)!.body = null;
    relay.rest = (path) => (path === `/api/docs/${id}` ? 503 : undefined);
    await settle();
    expect(relay.joins).toBe(1);
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
  });

  it("is left as it is by a relay that isn't its own, which can't have it", async () => {
    const id = await openSaved();
    relay.docs.get(id)!.body = null;
    const { record } = useDocumentRegistry.getState().entries[id]!;
    act(() => useDocumentRegistry.setState({ entries: { [id]: { record: { ...record, relayId: 'other.example' } as never, isLoading: false } } }));
    await settle();
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
  });

  it('stays view only for someone who may only view it', async () => {
    const id = await openSaved('view');
    relay.docs.get(id)!.body = null;
    await settle();
    expect(activeDocReadOnlyReason()).toBe('view-only');
  });

  /** Hold back the first answer to whether the workspace has it, until this is called. */
  function holdBackTheAnswer(id: string): (status?: number) => void {
    let give: ((status?: number) => void) | undefined;
    relay.rest = (path) => (path === `/api/docs/${id}` && !give ? new Promise((done) => (give = done)) : undefined);
    return (status) => give!(status);
  }

  it("doesn't come back over a document made meanwhile, and refused as well", async () => {
    relay.knows = false;
    const answer = holdBackTheAnswer(await openSaved());
    await settle();
    const other = await newWorkspaceDocument();
    await settle();
    expect(useCollaborationStore.getState().joinRefusal).toBe('refused');
    answer();
    await settle();
    expect(useCollaborationStore.getState().config?.documentId).toBe(other);
  });

  it("isn't saved whole once it's live, whatever the answer about it was before that", async () => {
    relay.knows = false;
    const id = await openSaved();
    const answer = holdBackTheAnswer(id);
    await settle();
    relay.knows = true;
    await reconnect();
    answer(404);
    await settle();
    expect(useCollaborationStore.getState()).toMatchObject({ isAdopted: true, joinRefusal: null });
    await changeAndSave(() => useDocumentStore.getState().addShape(box('later')));
    expect(inWorkspace(id)).toEqual(['later', 'theirs']);
    expect(relay.saves).toEqual([]);
  });

  it.each([
    ['of another document', 'another', null],
    ['of its own, when nothing was missing', 'plan', saved('theirs')],
  ])("doesn't start again after a save %s", async (_, savedId, body) => {
    const id = await openSaved();
    relay.docs.get(id)!.body = body;
    await settle();
    const { sessionEpoch } = useCollaborationStore.getState();
    openSavedDocument(savedId);
    expect(useCollaborationStore.getState().sessionEpoch).toBe(sessionEpoch);
  });

  it('sends nothing that was drawn before the refusal over what the workspace has', async () => {
    relay.knows = false;
    const id = await openSaved();
    draw('early');
    await autosave();
    expect(relay.saves).toEqual([]);
    relay.knows = true;
    await reconnect();
    expect(inWorkspace(id)).toEqual(['early', 'theirs']);
  });

  it('goes on as it was if it had been live, its edits kept for when the relay takes it again', async () => {
    const id = await openSaved();
    await settle();
    const { sessionEpoch } = useCollaborationStore.getState();
    relay.knows = false;
    await reconnect();
    expect(useCollaborationStore.getState()).toMatchObject({ joinRefusal: 'refused', isAdopted: true, sessionEpoch });
    expect(activeDocReadOnlyReason()).toBeNull();
    draw('meanwhile');
    relay.knows = true;
    await reconnect();
    expect(inWorkspace(id)).toEqual(['meanwhile', 'theirs']);
    expect(relay.saves).toEqual([]);
  });
});
