/**
 * A stand-in for the relay and the workspace behind it, which speaks the real
 * protocol: the document calls over REST, and sync over a WebSocket. With it a
 * test runs the real provider, hooks, stores, autosave and Y.Docs. Start with
 * {@link startApp}, and end with {@link closeApp}.
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { vi } from 'vitest';
import * as syncProtocol from 'y-protocols/sync';
import { Doc as YDoc, XmlElement, XmlText, applyUpdate, encodeStateAsUpdate } from 'yjs';
import { standUpRestProvider } from '../api/restoreCloudSession';
import { resetSyncStateManager } from '../collaboration/SyncStateManager';
import { useCollaborationStore } from '../collaboration/collaborationStore';
import { ensureCollabSessionForDoc } from '../collaboration/ensureCollabSession';
import {
  MESSAGE_AUTH, MESSAGE_AUTH_RESPONSE, MESSAGE_DOC_EVENT, MESSAGE_ERROR, MESSAGE_JOIN_DOC, MESSAGE_SYNC, encodeMessage,
} from '../collaboration/protocol';
import { useCollaborationSync } from '../collaboration/useCollaborationSync';
import { useAutoSaveInstall } from '../hooks/useAutoSave';
import { relayFetch } from '../platform/relayFetch';
import { secureStore } from '../platform/secureStore';
import { openDocumentById } from '../services/openDocument';
import type { Shape } from '../shapes/Shape';
import { cancelPendingAutoSave } from '../store/autoSaveGuard';
import { useConnectionStore } from '../store/connectionStore';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useDocumentStore } from '../store/documentStore';
import { useNotificationStore } from '../store/notificationStore';
import { usePendingSyncPages } from '../store/pendingSyncPages';
import { AUTO_SAVE_DEBOUNCE, usePersistenceStore } from '../store/persistenceStore';
import { useRelayDocumentStore } from '../store/relayDocumentStore';
import { useUserStore } from '../store/userStore';
import type { DiagramDocument, DocumentMetadata } from '../types/Document';

const RELAY_URL = 'https://relay.example';
const HOUR = 60 * 60 * 1000;
const b64 = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, '');
const TOKEN = `${b64({ alg: 'none' })}.${b64({ sub: 'me', wsp: [{ id: 'ws1', role: 'member' }] })}.x`;

interface KeptDocument {
  /** As saved. Null when the workspace has lost it: only its place in the list is left. */
  body: DiagramDocument | null;
  /** The relay's Y.Doc: built from the saved body when somebody first joins. */
  live: YDoc | null;
  permission: 'owner' | 'edit' | 'view';
  /** Raised by each save over REST. */
  version: number;
  modifiedAt: number;
  /** The collection it's in, as the body last saved says. Kept when the content is lost. */
  collectionId?: string | undefined;
}

/** The workspace: its documents, what it answers, and what it was sent. */
export const relay = {
  docs: new Map<string, KeptDocument>(),
  /** Whether it accepts a connection. */
  letsIn: true,
  /** Whether it knows its documents, or has only just started. */
  knows: true,
  /** What REST answers a request, when that isn't what it asks for. Called before anything else. */
  rest: null as null | ((path: string, method: string) => number | undefined | Promise<number | undefined>),
  /** Whether everybody hears of a save. A connection that is behind can miss it. */
  tells: true,
  /** How long it takes to answer a save. Who hears of it has by then. */
  savingTakes: 0,
  joins: 0,
  /** The whole documents it was sent, each with the version it was to replace. */
  saves: [] as Array<{ id: string; onto: number | null; body: DiagramDocument }>,
};

/** Every place in its list. */
function list(): DocumentMetadata[] {
  return [...relay.docs].map(([id, { permission, version, modifiedAt, collectionId }]) => ({
    id, name: 'Plan', pageCount: 1, createdAt: 1, modifiedAt, serverVersion: version, isRelayDocument: true,
    ...(collectionId ? { collectionId } : {}),
    ...(permission === 'owner' ? { ownerId: 'me' } : { ownerId: 'you', sharedWith: [{ userId: 'me', userName: 'Me', permission, sharedAt: 1 }] }),
  }));
}

/** Store a whole document, and tell everybody. */
function store(id: string, body: DiagramDocument, by: string): number {
  const kept = relay.docs.get(id) ?? { permission: 'owner', version: 0 };
  const version = kept.version + 1;
  relay.docs.set(id, { ...kept, version, live: null, body, modifiedAt: body.modifiedAt, collectionId: body.collectionId });
  const event = { eventType: 'updated', docId: id, userId: by, metadata: list().find((listed) => listed.id === id) };
  if (relay.tells) RelaySocket.open.forEach((socket) => socket.tell(event));
  return version;
}
/** Somebody else's device puts its copy of a document in the workspace. */
export const someoneSaves = (body: DiagramDocument) => act(() => void store(body.id, body, 'you'));

async function fetchFromWorkspace(input: string | URL, init?: { method?: string; body?: string }): Promise<Response> {
  const answer = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  const { pathname, searchParams } = new URL(String(input));
  const instead = await relay.rest?.(pathname, init?.method ?? 'GET');
  if (instead) return answer({ error: 'not now' }, instead);
  if (pathname === '/api/docs') return answer({ documents: list() });
  const id = /^\/api\/docs\/([^/]+)$/.exec(pathname)?.[1];
  const kept = id ? relay.docs.get(id) : undefined;
  if (id && init?.method === 'PUT') {
    const named = searchParams.get('expectedVersion');
    const body = JSON.parse(init.body!) as DiagramDocument;
    relay.saves.push({ id, onto: named === null ? null : Number(named), body });
    const currentVersion = kept?.version ?? 0;
    const response = named !== null && Number(named) !== currentVersion
      ? answer({ error: 'version conflict', errorCode: 'VERSION_CONFLICT', currentVersion }, 409)
      : answer({ success: true, newVersion: store(id, body, 'me') });
    if (relay.savingTakes > 0) await new Promise((done) => setTimeout(done, relay.savingTakes));
    return response;
  }
  // Nobody has had these open, so there's no sync data to download (`/ydoc`).
  return kept?.body ? answer({ ...kept.body, serverVersion: kept.version }) : answer({ error: 'not found' }, 404);
}

/** The relay's Y.Doc of a document. */
export function ydocOf(id: string): YDoc {
  const kept = relay.docs.get(id)!;
  if (kept.live) return kept.live;
  const doc = new YDoc();
  const { pages, pageOrder, richTextPages } = kept.body!;
  for (const pageId of pageOrder) {
    const { name, shapes, shapeOrder } = pages[pageId]!;
    doc.getMap('canvasPages').set(pageId, { id: pageId, name, createdAt: 1, modifiedAt: 1 });
    doc.getArray('canvasPageOrder').push([pageId]);
    for (const shapeId of shapeOrder) doc.getMap(`shapes:${pageId}`).set(shapeId, shapes[shapeId]);
    doc.getArray(`shapeOrder:${pageId}`).push([...shapeOrder]);
  }
  for (const pageId of richTextPages?.pageOrder ?? []) {
    const { name, content } = richTextPages!.pages[pageId]!;
    doc.getMap('prosePages').set(pageId, { id: pageId, name, createdAt: 1, modifiedAt: 1 });
    doc.getArray('prosePageOrder').push([pageId]);
    const { body } = new DOMParser().parseFromString(content, 'text/html');
    doc.getXmlFragment(`prose:${pageId}`).push([...body.children].map((paragraph) => {
      const element = new XmlElement('paragraph');
      element.insert(0, [new XmlText(paragraph.textContent ?? '')]);
      return element;
    }));
  }
  kept.live = doc;
  return doc;
}
/** The shapes the workspace has of a document, on every page. */
export const inWorkspace = (id: string) =>
  [...ydocOf(id).share.keys()].filter((name) => name.startsWith('shapes:')).flatMap((name) => [...ydocOf(id).getMap(name).keys()]).sort();
/** The paragraphs it has of a writing page. */
export const writtenInWorkspace = (id: string, pageId: string) =>
  ydocOf(id).getXmlFragment(`prose:${pageId}`).toArray().map((paragraph) => (paragraph as XmlElement).get(0).toString());

/** The relay's end of a socket. */
export class RelaySocket {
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
  /** Something happened to a document of the workspace. */
  tell(event: object): void {
    if (this.letIn) this.answer(encodeMessage(MESSAGE_DOC_EVENT, event));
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
      this.joined = relay.knows && relay.docs.get(docId)?.body ? docId : null;
      if (!this.joined) this.answer(encodeMessage(MESSAGE_ERROR, { error: 'ERR_UNKNOWN_DOC' }));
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

/** Start the app, signed in, with nothing open. On fake timers: {@link settle} lets things happen. */
export async function startApp(): Promise<void> {
  for (const method of ['error', 'log', 'warn'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
  vi.stubGlobal('WebSocket', RelaySocket);
  vi.stubGlobal('fetch', fetchFromWorkspace);
  // The connection it had last. There's no IndexedDB here to keep it in.
  vi.spyOn(secureStore, 'getItem').mockResolvedValue(JSON.stringify({ relayUrl: RELAY_URL, jwt: TOKEN }));
  vi.spyOn(secureStore, 'setItem').mockResolvedValue();
  localStorage.clear();
  relay.docs.clear();
  Object.assign(relay, { letsIn: true, knows: true, rest: null, tells: true, savingTakes: 0, joins: 0, saves: [] });
  await relayFetch(RELAY_URL); // it's loaded with the first request
  vi.useFakeTimers();
  useUserStore.setState({ currentUser: { id: 'me', username: 'Me', displayName: 'Me', role: 'member' } as never });
  act(() => usePersistenceStore.getState().newDocument());
  await signIn();
  renderHook(() => useCollaborationSync());
  renderHook(() => useAutoSaveInstall());
}
/** Sign in as `completeCloudSignIn` does, with this workspace document open. */
export async function signIn(openDocId?: string): Promise<void> {
  await act(async () => {
    useConnectionStore.getState().setToken(TOKEN, Date.now() + HOUR);
    standUpRestProvider(RELAY_URL, TOKEN, { fetchList: false });
    if (openDocId) await ensureCollabSessionForDoc(openDocId);
  });
}

/** Close it, and leave nothing of it to the next test. */
export function closeApp(): void {
  makeRoom();
  cleanup();
  cancelPendingAutoSave();
  useCollaborationStore.getState().stopSession();
  resetSyncStateManager();
  useRelayDocumentStore.setState({ authenticated: false, relayDocuments: {}, documentCache: {} });
  useDocumentRegistry.setState({ entries: {}, activeDocumentId: null });
  usePersistenceStore.setState({ documents: {}, currentDocumentId: null, isDirty: false, relayDocContentPending: false });
  usePendingSyncPages.setState({ pending: {} });
  useNotificationStore.getState().dismissAll();
  RelaySocket.open.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
}

/** Let what's under way finish. In steps, so that React's effects run in between, as they do in the app. */
export async function settle(ms = 250): Promise<void> {
  for (let passed = 0; passed < ms; passed += 25) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25);
      await vi.dynamicImportSettled();
    });
  }
}
/** Until what has changed is saved by itself. */
export const autosave = () => settle(AUTO_SAVE_DEBOUNCE + 250);
/** The connection goes, and comes back. */
export async function reconnect(): Promise<void> {
  act(() => RelaySocket.open.forEach((socket) => socket.drop()));
  act(() => useCollaborationStore.getState().handleNetworkOnline());
  await settle();
}

/** Makes room again, if it was filled. */
let makeRoom = () => {};
/** This browser has no room left for anything that grows, or for `only` that. Returns what makes room again. */
export function fillStorage(only?: string): () => void {
  const store = Storage.prototype.setItem;
  const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    if ((only === undefined || key === only) && value.length > (this.getItem(key)?.length ?? 0)) throw new DOMException('full', 'QuotaExceededError');
    store.call(this, key, value);
  });
  return (makeRoom = () => full.mockRestore());
}

/**
 * Open another document, let something happen meanwhile, and open this one again
 * from the list. `synced` is what its sync data on this device has by then.
 */
export async function openAgain(id: string, meanwhile: () => void = () => undefined): Promise<void> {
  const synced = syncDataHere();
  await openSaved({ body: savedDocument() });
  await settle();
  meanwhile();
  await openFromList(id);
  loadSyncData(id, synced);
}
/** What the open document's sync data on this device has. */
export const syncDataHere = () => encodeStateAsUpdate(useCollaborationStore.getState().getYjsDocument()!.getDoc());
export async function openFromList(id: string): Promise<void> {
  await act(async () => {
    await useRelayDocumentStore.getState().fetchDocumentList();
    await openDocumentById(id);
  });
}

export const box = (id: string) =>
  ({ id, type: 'rectangle', x: 0, y: 0, width: 10, height: 10, rotation: 0, opacity: 1, fill: '#111111' }) as unknown as Shape;
export const draw = (id: string) => act(() => useDocumentStore.getState().addShape(box(id)));
export const drawn = () => Object.keys(useDocumentStore.getState().shapes).sort();
export const notices = () => useNotificationStore.getState().notifications.map(({ message }) => message);

let made = 0;
/** A document as it's saved, with these shapes on its first page, and this text on its writing page. */
export function savedDocument(shapes: string[] = ['theirs'], text: string[] = [], id = `plan-${(made += 1)}`): DiagramDocument {
  const page = { id: 'p1', name: 'Page 1', shapes: Object.fromEntries(shapes.map((shape) => [shape, box(shape)])), shapeOrder: shapes, createdAt: 1, modifiedAt: 1 };
  const writing = { id: 'w1', name: 'Notes', content: text.map((line) => `<p>${line}</p>`).join(''), order: 0, createdAt: 1, modifiedAt: 1 };
  return {
    id, name: 'Plan', version: 1, createdAt: 1, modifiedAt: 1, isRelayDocument: true, pageOrder: ['p1'], activePageId: 'p1', pages: { p1: page },
    ...(text.length > 0 ? { richTextPages: { pages: { w1: writing }, pageOrder: ['w1'], activePageId: 'w1' } } : {}),
  };
}

/** Open a document somebody saved to the workspace, and nobody has had open: this device gets its body alone. */
export async function openSaved({ body = savedDocument(), permission = 'owner' as KeptDocument['permission'] } = {}): Promise<string> {
  relay.docs.set(body.id, { live: null, body, permission, version: 1, modifiedAt: body.modifiedAt, collectionId: body.collectionId });
  await act(async () => {
    await useRelayDocumentStore.getState().fetchDocumentList();
    usePersistenceStore.getState().loadRemoteDocument(await useRelayDocumentStore.getState().loadRelayDocument(body.id));
  });
  return body.id;
}
/** This device had the open document live before: its sync data loads. */
export function loadSyncData(id: string, update = encodeStateAsUpdate(ydocOf(id))): void {
  act(() => applyUpdate(useCollaborationStore.getState().getYjsDocument()!.getDoc(), update));
}
/** The workspace loses a document's content. */
export function lose(id: string): void {
  Object.assign(relay.docs.get(id)!, { body: null, live: null });
}
