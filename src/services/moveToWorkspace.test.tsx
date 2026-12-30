/**
 * Move a personal document to the workspace, through the Documents window's own
 * action, against a stand-in workspace (`src/test/workspaceRelay.ts`): the app's
 * stores, session, autosave, transfer service and storage are the real ones.
 *
 * What gets there is the copy from the start of the move. So nothing can be changed
 * in the document until it's open from there, and one that isn't moved after all
 * stays as it was: a personal one, open if it was.
 */
import { act, render, renderHook } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Doc } from 'yjs';

// There's no IndexedDB here. Nothing is kept of a document's sync data.
vi.mock('y-indexeddb', () => ({
  IndexeddbPersistence: class {
    readonly whenSynced = Promise.resolve();
    constructor(readonly room: string, readonly doc: Doc) {}
    async destroy() {}
  },
}));
vi.mock('../ui/DocumentEditorToolbar', () => ({ DocumentEditorToolbar: () => null }));
vi.mock('../ui/mobile/MobileProseToolbar', () => ({ MobileProseToolbar: () => null }));
vi.mock('../ui/ProseSelectionBubble', () => ({ ProseSelectionBubble: () => null }));

import { useCollaborationStore } from '../collaboration/collaborationStore';
import { ensureProseSchema } from '../collaboration/proseSchema';
import { getSyncStateManager } from '../collaboration/SyncStateManager';
import { RelayDocumentCache } from '../storage/RelayDocumentCache';
import { getTrashItems } from '../storage/TrashStorage';
import { useCollectionStore } from '../store/collectionStore';
import { activeDocReadOnlyReason, useDocumentRegistry } from '../store/documentRegistry';
import { useNotificationStore } from '../store/notificationStore';
import { usePageStore } from '../store/pageStore';
import { requestPageDelete } from '../store/pendingPageDeleteStore';
import { isRelayDocId, loadDocumentFromStorage, openWorkspaceDocumentId, usePersistenceStore } from '../store/persistenceStore';
import { useRelayDocumentStore } from '../store/relayDocumentStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { useTransferStore } from '../store/transferStore';
import {
  RelaySocket, autosave, closeApp, draw, drawn, fillStorage, inWorkspace, list, notices, openFromList, openSaved, relay, savedDocument, settle, signInAgain, someoneSaves,
  startApp, writingInWorkspace, ydocOf,
} from '../test/workspaceRelay';
import { getDocumentMetadata } from '../types/Document';
import { useConfirmStore } from '../ui/confirm/confirmStore';
import { DocumentEditorPanel } from '../ui/DocumentEditorPanel';
import { addPage } from '../ui/pages/addPage';
import { useDocumentBrowserModel } from '../ui/settings/useDocumentBrowserModel';
import { getTransferService, resetTransferService } from './DocumentTransferService';
import { startDocumentTransfers } from './documentTransfers';
import { openDocumentById } from './openDocument';

const store = () => usePersistenceStore.getState();
const listedAs = (id: string) => useDocumentRegistry.getState().getRecord(id)?.type;
const shapesOf = (id: string) => Object.values(loadDocumentFromStorage(id)?.pages ?? {}).flatMap((page) => page.shapeOrder).sort();
/** How a document is kept on this device. */
const keptAs = (id: string) => (loadDocumentFromStorage(id)?.isRelayDocument ? 'the workspace’s' : 'personal');

/** What the workspace does with a document that it's sent, or asked to delete, when that isn't what it's asked for. */
type Answer = number | undefined | Promise<number | undefined>;
let answers: { PUT?: () => Answer; DELETE?: () => Answer };
let deletes: string[];

/** A personal document, open, with a shape in it. */
async function openPersonal(): Promise<string> {
  act(() => store().newDocument('Harbour'));
  draw('mine');
  await autosave();
  return store().currentDocumentId!;
}
/** Choose Move to Cloud for a document. What it returns waits until the move ends. */
async function startMove(id: string, choose = () => false): Promise<() => Promise<void>> {
  const { result, unmount } = renderHook(() => useDocumentBrowserModel());
  let isDone = false;
  act(() => void result.current.handlePublishToRelay(id).finally(() => (isDone = true)));
  await settle(100);
  return async () => {
    for (let waited = 0; !isDone && waited < 90_000; waited += 250) {
      await settle(250);
      if (useConfirmStore.getState().current) act(() => useConfirmStore.getState()._resolve(choose()));
    }
    expect(isDone).toBe(true);
    unmount();
  };
}
const move = async (id: string) => (await startMove(id))();

/** The workspace takes a document, everybody hears of it, and then the connection breaks. */
async function takeAndSayNothing(id: string): Promise<never> {
  const body = loadDocumentFromStorage(id)!;
  relay.docs.set(id, { live: null, body, permission: 'owner', version: 1, modifiedAt: body.modifiedAt });
  const metadata = { ...getDocumentMetadata(body), ownerId: 'me' };
  RelaySocket.open.forEach((socket) => socket.tell({ eventType: 'created', docId: id, userId: 'me', metadata }));
  await new Promise((resolve) => setTimeout(resolve, 500));
  throw new TypeError('Failed to fetch');
}

/** It's a personal document as before, open, and what's done next is kept. */
async function expectNotMoved(id: string): Promise<void> {
  expect([store().currentDocumentId, store().currentDocumentName, listedAs(id), keptAs(id), drawn()]).toEqual([id, 'Harbour', 'local', 'personal', ['mine']]);
  expect(isRelayDocId(id)).toBe(false);
  expect([activeDocReadOnlyReason(), relay.docs.has(id), localStorage.getItem('docushark-pending-transfer')]).toEqual([null, false, null]);
  draw('after');
  await autosave();
  expect([shapesOf(id), listedAs(id)]).toEqual([['after', 'mine'], 'local']);
}

beforeAll(async () => {
  await ensureProseSchema();
});
beforeEach(async () => {
  answers = {};
  deletes = [];
  await startApp();
  relay.rest = async (path, method) => {
    const id = /^\/api\/docs\/([^/]+)$/.exec(path)?.[1];
    if (!id) return undefined;
    if (method === 'PUT') return answers.PUT?.();
    if (method !== 'DELETE') return undefined;
    deletes.push(id);
    const instead = (await answers.DELETE?.()) ?? (relay.docs.delete(id) ? undefined : 404);
    if (instead) return instead;
    RelaySocket.open.forEach((socket) => socket.tell({ eventType: 'deleted', docId: id, userId: 'me' }));
    return 200;
  };
  vi.stubGlobal('indexedDB', {
    open: () => {
      const request = { error: new Error('no database here') } as { error: Error; onerror?: () => void };
      queueMicrotask(() => request.onerror?.());
      return request;
    },
    deleteDatabase: () => {
      const request = {} as { onsuccess?: () => void };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    },
  });
  startDocumentTransfers();
});
afterEach(() => {
  vi.restoreAllMocks();
  useConfirmStore.setState({ current: null, queue: [] });
  useTransferStore.getState().reset();
  resetTransferService();
  closeApp();
});

it('can’t be changed until it’s open from there, and then it’s live', async () => {
  const id = await openPersonal();
  let answer = () => {};
  answers.PUT = () => new Promise((resolve) => (answer = () => resolve(undefined)));
  const ends = await startMove(id);
  const { renameDocumentById, setDocumentTags } = store();
  const refused = { ok: false, reason: 'moving-to-workspace' };
  expect([activeDocReadOnlyReason(), await renameDocumentById(id, 'New'), await setDocumentTags(id, ['new'])]).toEqual(['moving-to-workspace', refused, refused]);
  // Closed now, the next start knows where it was sent.
  expect(JSON.parse(localStorage.getItem('docushark-pending-transfer')!)).toMatchObject({ documentId: id, state: 'executing', sentTo: 'ws1' });

  // As soon as it can be changed, whatever that is, its session has it.
  const early: unknown[] = [];
  const unsubscribe = [useTransferStore, useDocumentRegistry].map((each) =>
    each.subscribe(() => {
      if (activeDocReadOnlyReason() === null && useCollaborationStore.getState().config?.documentId !== id) early.push(listedAs(id));
    }),
  );
  answers = {};
  answer();
  await ends();
  unsubscribe.forEach((stop) => stop());
  draw('after');
  await autosave();
  expect([early, activeDocReadOnlyReason(), listedAs(id), keptAs(id)]).toEqual([[], null, 'remote', 'the workspace’s']);
  expect([inWorkspace(id), drawn(), store().currentDocumentName, notices()]).toEqual([['after', 'mine'], ['after', 'mine'], 'Harbour', []]);
});

it('goes without a page that has just been deleted, though that could still be undone', async () => {
  const id = await openPersonal();
  const { createPage } = usePageStore.getState();
  let page = '';
  act(() => (page = createPage('Depths')));
  act(() => requestPageDelete('canvas', page, 'Depths'));
  expect(usePageStore.getState().pageOrder).toHaveLength(2);
  await move(id);
  await settle(20_000);
  expect([relay.saves[0]!.body.pageOrder.length, ydocOf(id).getArray('canvasPageOrder').length, usePageStore.getState().pageOrder.length]).toEqual([1, 1, 1]);
});

it('takes the time it takes: its files go first', async () => {
  const id = await openPersonal();
  relay.savingTakes = 75_000;
  const ends = await startMove(id);
  await act(async () => void (await vi.advanceTimersByTimeAsync(74_000))); // in one go: `settle` goes by small steps
  await ends();
  expect([listedAs(id), keptAs(id), inWorkspace(id), deletes, notices()]).toEqual(['remote', 'the workspace’s', ['mine'], [], []]);
});

/** Asked for its list, the workspace answers with an error, or not at all. */
const noList: [string, () => Answer][] = [['fails', () => 500], ['never comes', () => new Promise(() => undefined)]];
function listWith(answer: () => Answer): void {
  const others = relay.rest!;
  relay.rest = (path, method) => (path === '/api/docs' ? answer() : others(path, method));
}

it.each(noList)('is live there, though the new list %s', async (_, answer) => {
  const id = await openPersonal();
  listWith(answer);
  await move(id);
  draw('after');
  await autosave();
  expect([activeDocReadOnlyReason(), listedAs(id), inWorkspace(id)]).toEqual([null, 'remote', ['after', 'mine']]);
});

it('stays, when what’s on the screen can’t be stored: an older copy would go', async () => {
  const id = await openPersonal();
  draw('after');
  const { saveDocument } = store();
  usePersistenceStore.setState({ saveDocument: () => { throw new DOMException('full', 'QuotaExceededError'); } });
  await move(id);
  expect([relay.saves, listedAs(id), drawn(), activeDocReadOnlyReason()]).toEqual([[], 'local', ['after', 'mine'], null]);
  expect(notices()).toEqual(['There’s no room on this device to save this document first, so it wasn’t moved.']);
  usePersistenceStore.setState({ saveDocument });
  act(() => useNotificationStore.getState().dismissAll());
  await move(id);
  expect([inWorkspace(id), drawn()]).toEqual([['after', 'mine'], ['after', 'mine']]);
});

describe('opened from the list while it’s on its way', () => {
  /** Another document is open when the move begins, and this one is opened before the workspace has answered. */
  async function openMeanwhile(status?: number): Promise<string> {
    const id = await openPersonal();
    act(() => store().newDocument('Elsewhere'));
    await settle();
    let answer = () => {};
    answers.PUT = () => new Promise((resolve) => (answer = () => resolve(status)));
    const ends = await startMove(id);
    await act(() => openDocumentById(id));
    await settle();
    expect([store().currentDocumentId, activeDocReadOnlyReason(), drawn()]).toEqual([id, 'moving-to-workspace', ['mine']]);
    answers = {};
    answer();
    await ends();
    await settle();
    return id;
  }

  it('it’s live once it’s there', async () => {
    const id = await openMeanwhile();
    draw('after');
    await autosave();
    expect([activeDocReadOnlyReason(), listedAs(id), drawn(), inWorkspace(id), notices()]).toEqual([null, 'remote', ['after', 'mine'], ['after', 'mine'], []]);
  });

  it('refused, it’s the personal one that’s open', async () => {
    const id = await openMeanwhile(507);
    await expectNotMoved(id);
    expect(useCollaborationStore.getState().isActive).toBe(false);
  });
});

describe('it got there, but its answer was lost, and so was the word to delete it', () => {
  /** What happened there is only known once the workspace says that it has the document. */
  async function moveUnheard(): Promise<string> {
    const id = await openPersonal();
    act(() => useCollectionStore.getState().assignDocument(id, useCollectionStore.getState().createCollection('Harbours')));
    answers = { PUT: () => takeAndSayNothing(id), DELETE: () => 503 };
    await move(id);
    act(() => useNotificationStore.getState().dismissAll());
    expect([store().currentDocumentId, listedAs(id), keptAs(id), relay.docs.has(id)]).toEqual([id, 'local', 'personal', true]);
    draw('after');
    return id;
  }

  const listAgain = () => act(async () => void (await useRelayDocumentStore.getState().fetchDocumentList()));

  it('once the workspace lists it, both are here, and the personal one goes on', async () => {
    const id = await moveUnheard();
    await listAgain();
    const own = store().currentDocumentId!;
    draw('later');
    await autosave();
    expect(own).not.toBe(id);
    expect([listedAs(id), listedAs(own), keptAs(own), shapesOf(own), store().currentDocumentName]).toEqual(['remote', 'local', 'personal', ['after', 'later', 'mine'], 'Harbour']);
    expect([useCollectionStore.getState().getCollectionForDocument(own)?.name, useCollectionStore.getState().getCollectionForDocument(id)]).toEqual(['Harbours', undefined]);
    expect([notices(), activeDocReadOnlyReason(), useCollaborationStore.getState().isActive]).toEqual([['“Harbour” is in the workspace too. The personal one stays on this device, as a document of its own.'], null, false]);
    // Opened, the workspace's is as it was when the move began. The personal one is still there.
    await openFromList(id);
    expect([drawn(), shapesOf(own)]).toEqual([['mine'], ['after', 'later', 'mine']]);
  });

  it('what others do in it there doesn’t take the place of the personal one, which isn’t open', async () => {
    const id = await openPersonal();
    await openSaved({ body: savedDocument(['theirs']) });
    await settle();
    answers = { PUT: () => takeAndSayNothing(id), DELETE: () => 503 };
    await move(id);
    someoneSaves({ ...relay.docs.get(id)!.body!, name: 'Theirs', modifiedAt: Date.now() + 5000 });
    await settle();
    expect([listedAs(id), useDocumentRegistry.getState().getRecord(id)?.name, shapesOf(id)]).toEqual(['local', 'Harbour', ['mine']]);
    await listAgain();
    const personal = useDocumentRegistry.getState().getLocalDocuments().filter((each) => each.name === 'Harbour');
    expect([listedAs(id), personal.map((each) => shapesOf(each.id))]).toEqual(['remote', [['mine']]]);
  });

  it('listed while it’s being deleted there, it doesn’t take the place of the personal one', async () => {
    const id = await openPersonal();
    let answer = () => {};
    answers = { PUT: () => takeAndSayNothing(id), DELETE: () => new Promise((resolve) => (answer = () => resolve(undefined))) };
    const ends = await startMove(id);
    await settle(1000);
    await listAgain();
    const own = store().currentDocumentId!;
    expect([listedAs(id), listedAs(own), own === id, drawn()]).toEqual(['remote', 'local', false, ['mine']]);
    answer();
    await ends();
    await listAgain();
    draw('after');
    await autosave();
    expect([deletes, relay.docs.has(id), store().currentDocumentId, listedAs(own), shapesOf(own)]).toEqual([[id], false, own, 'local', ['after', 'mine']]);
  });

  it('listed without access to it, it’s none of this device’s business: the personal one stays as it is', async () => {
    const id = await moveUnheard();
    relay.listed = list().map((each) => ({ ...each, ownerId: 'you', sharedWith: [] }));
    await listAgain();
    expect([store().currentDocumentId, listedAs(id), notices()]).toEqual([id, 'local', []]);
  });

  it('moved once more, it goes there after all', async () => {
    const id = await moveUnheard();
    answers = {};
    await move(id);
    expect([listedAs(id), inWorkspace(id), drawn(), notices()]).toEqual(['remote', ['after', 'mine'], ['after', 'mine'], []]);
  });
});

describe('without a live connection', () => {
  const lose = () => act(() => useRelayDocumentStore.setState({ authenticated: false }));

  it('it isn’t moved while the workspace can’t be reached, and that’s said', async () => {
    const id = await openPersonal();
    lose();
    const gone = () => { throw new TypeError('Failed to fetch'); };
    answers = { PUT: gone, DELETE: gone };
    await move(id);
    expect(notices()).toEqual([expect.stringContaining('Couldn\'t reach the relay')]);
    await expectNotMoved(id);
  });

  it('it’s moved all the same when the workspace answers, and it’s live there', async () => {
    const id = await openPersonal();
    lose();
    await move(id);
    expect([inWorkspace(id), listedAs(id), notices()]).toEqual([['mine'], 'remote', []]);
    draw('after');
    await autosave();
    expect([activeDocReadOnlyReason(), inWorkspace(id)]).toEqual([null, ['after', 'mine']]);
  });
});

it('can’t be deleted while it’s on its way, in any of the ways to do that', async () => {
  const id = await openPersonal();
  answers.PUT = () => new Promise((resolve) => setTimeout(resolve, 5000, 507));
  const ends = await startMove(id);
  const { result } = renderHook(() => useDocumentBrowserModel());
  await act(() => result.current.handleDelete(id));
  await act(() => result.current.handlePermanentDelete(id));
  act(() => result.current.handleSelectToggle(id, { shift: false, meta: false }));
  act(() => void result.current.handleBulkDelete());
  await settle(50);
  act(() => useConfirmStore.getState()._resolve(true));
  await settle(50);
  const said = '“Harbour” is moving. Delete it once it’s there.';
  expect([notices(), getTrashItems()]).toEqual([[said, said, '1 document wasn’t deleted: it’s moving; delete it after that. It’s still selected.'], []]);
  await ends();
  await expectNotMoved(id);
});

it('the next one waits until this one is open from there', async () => {
  const id = await openPersonal();
  act(() => useTransferStore.setState({ phase: 'committed', docId: 'another', direction: 'to-relay' }));
  await move(id);
  expect([notices(), relay.docs.has(id), useTransferStore.getState().docId]).toEqual([['A document transfer is already in progress.'], false, 'another']);
  act(() => useTransferStore.getState().reset());
});

it.each(noList)('a second copy goes in its place, and the new list %s: it’s listed all the same, and the next one can go', async (_, answer) => {
  const next = await openPersonal();
  const id = await openPersonal();
  listWith(answer);
  answers.PUT = () => (answers = {}, 410);
  await (await startMove(id, () => true))();
  const copy = [...relay.docs.keys()][0]!;
  expect([notices(), listedAs(copy), listedAs(id), keptAs(id)]).toEqual([['Uploaded as a new document on the relay.'], 'remote', 'local', 'personal']);
  await move(next);
  expect([listedAs(next), inWorkspace(next)]).toEqual(['remote', ['mine']]);
});

describe('while another tab moves it', () => {
  const NOTE = 'docushark-pending-transfer';
  const tell = (key: string) => act(() => void window.dispatchEvent(new StorageEvent('storage', { key, storageArea: localStorage })));
  /** The other tab is through, or was closed. */
  let letGo: () => void;

  /** The document is open here, and another tab has begun to move it: its copy is stored as it goes there. */
  async function openWhileMoved(workspace = 'ws1'): Promise<string> {
    const over = new Promise<void>((resolve) => (letGo = resolve));
    const request = async (_name: string, options: object, run = options as (lock: object | null) => unknown) =>
      'ifAvailable' in options ? run(null) : (await over, run({}));
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
    resetTransferService();
    startDocumentTransfers();
    const id = await openPersonal();
    const { isRelayDocument: _, ...originalDocument } = loadDocumentFromStorage(id)!;
    const note = { id: 't', documentId: id, direction: 'to-relay', state: 'executing', originalDocument, sentTo: null, isLocked: true, startedAt: 1 };
    localStorage.setItem(NOTE, JSON.stringify(note));
    tell(NOTE);
    localStorage.setItem(NOTE, JSON.stringify({ ...note, sentTo: workspace }));
    tell(NOTE);
    localStorage.setItem(`docushark-doc-${id}`, JSON.stringify({ ...originalDocument, isRelayDocument: true }));
    await settle(5000);
    expect([activeDocReadOnlyReason(), listedAs(id), deletes]).toEqual(['moving-to-workspace', 'local', []]);
    return id;
  }
  afterEach(async () => {
    letGo();
    await settle();
    Reflect.deleteProperty(navigator, 'locks');
  });

  it.each([['has heard of it', true], ['hasn’t heard of it', false]])('it can’t be changed here either, and then it’s live here too (this tab %s from the workspace)', async (_, hears) => {
    const id = await openWhileMoved();
    const body = loadDocumentFromStorage(id)!;
    if (hears) someoneSaves(body);
    else relay.docs.set(id, { live: null, body, permission: 'owner', version: 1, modifiedAt: body.modifiedAt });
    localStorage.removeItem(NOTE);
    letGo();
    await settle(1000);
    draw('after');
    await autosave();
    expect([activeDocReadOnlyReason(), listedAs(id), inWorkspace(id), notices()]).toEqual([null, 'remote', ['after', 'mine'], []]);
  });

  it('it’s listed as of the workspace that it went to, though another one is open here, and another document', async () => {
    const id = await openWhileMoved('ws0');
    const other = await openPersonal();
    localStorage.removeItem(NOTE);
    letGo();
    await settle(1000);
    const { type, workspaceId } = useDocumentRegistry.getState().getRecord(id) as { type: string; workspaceId?: string };
    expect([type, workspaceId, store().currentDocumentId, useCollaborationStore.getState().isActive]).toEqual(['remote', 'ws0', other, false]);
  });

  it('it stays as it was when that tab is closed in the middle of it', async () => {
    const id = await openWhileMoved();
    letGo();
    await settle(1000);
    relay.docs.delete(id);
    await expectNotMoved(store().currentDocumentId!);
  });

  it('it stays as it was when that tab couldn’t move it', async () => {
    const id = await openWhileMoved();
    localStorage.setItem(`docushark-doc-${id}`, JSON.stringify(JSON.parse(localStorage.getItem(NOTE)!).originalDocument));
    localStorage.removeItem(NOTE);
    letGo();
    await settle(1000);
    expect(deletes).toEqual([]);
    await expectNotMoved(id);
  });

  it('no other one can be moved here', async () => {
    await openWhileMoved();
    const next = await openPersonal();
    await move(next);
    expect([notices(), listedAs(next)]).toEqual([['A document transfer is already in progress.'], 'local']);
  });
});

it.each([
  ['there are no locks here', undefined],
  ['a tab of an earlier DocuShark, which takes none, moves it', { request: async (_: string, options: object, run = options as (lock: object) => unknown) => run({}) }],
])('where nothing says whether another tab still moves it, this one leaves that alone: %s', async (_, locks) => {
  if (locks) Object.defineProperty(navigator, 'locks', { configurable: true, value: locks });
  try {
    const id = await openPersonal();
    const { isRelayDocument: _relay, ...originalDocument } = loadDocumentFromStorage(id)!;
    localStorage.setItem('docushark-pending-transfer', JSON.stringify({ id: 't', documentId: id, direction: 'to-relay', state: 'executing', originalDocument, sentTo: 'ws1', startedAt: 1 }));
    act(() => void window.dispatchEvent(new StorageEvent('storage', { key: 'docushark-pending-transfer', storageArea: localStorage })));
    await settle(1000);
    expect([deletes, localStorage.getItem('docushark-pending-transfer') === null]).toEqual([[], false]);
  } finally {
    Reflect.deleteProperty(navigator, 'locks');
  }
});

it.each([
  ['after the workspace refused it', async (id: string) => {
    answers.PUT = () => 403;
    await move(id);
  }],
  ['after it had to take an id of its own', async (id: string) => void act(() => void store().goOnUnderAnotherId(id))],
])('what another tab saves of a personal document is followed here %s', async (_, happens) => {
  await happens(await openPersonal());
  const id = store().currentDocumentId!;
  const doc = loadDocumentFromStorage(id)!;
  const [page] = Object.keys(doc.pages) as [string];
  const theirs = { ...doc.pages[page]!, shapes: { ...doc.pages[page]!.shapes, theirs: { ...doc.pages[page]!.shapes['mine']!, id: 'theirs' } }, shapeOrder: ['mine', 'theirs'] };
  localStorage.setItem(`docushark-doc-${id}`, ` ${JSON.stringify({ ...doc, pages: { ...doc.pages, [page]: theirs }, modifiedAt: doc.modifiedAt + 5000 })}`);
  draw('after');
  await autosave();
  expect([shapesOf(id), shapesOf(store().currentDocumentId!), store().currentDocumentName]).toEqual([['mine', 'theirs'], ['after', 'mine'], 'Harbour (other version)']);
});

it('moved in another tab, it’s listed as the workspace’s here too, once it’s heard of', async () => {
  const id = await openPersonal();
  await openSaved({ body: savedDocument(['theirs']) });
  await settle();
  const body = { ...loadDocumentFromStorage(id)!, isRelayDocument: true };
  localStorage.setItem(`docushark-doc-${id}`, JSON.stringify(body)); // as the other tab stores it
  someoneSaves(body);
  await settle();
  expect([listedAs(id), notices()]).toEqual(['remote', []]);
});

describe('moved again after it had to take an id of its own', () => {
  const writing = () => useRichTextPagesStore.getState();
  const editor = () => (window as unknown as { __tiptapEditor?: Editor }).__tiptapEditor!;
  const type = (text: string) => act(() => void editor().view.dispatch(editor().state.tr.insertText(text, editor().state.doc.content.size - 1)));
  async function show(page: string): Promise<void> {
    act(() => writing().setActivePage(page));
    await settle();
  }

  it.each<[string, () => Promise<void> | void, string, string[]]>([
    ['more has been written in it', () => type(' page, and more'), 'First page, and more', ['First page, and more', 'Second page']],
    ['its other page is open', () => show(writing().pageOrder[1]!), 'Second page', ['First', 'Second page']],
  ])('%s: it’s all there', async (_, goOn, shown, pages) => {
    render(<DocumentEditorPanel />);
    const id = await openPersonal();
    const first = writing().activePageId!;
    type('First');
    await show(addPage('prose'));
    type('Second page');
    await show(first);
    await autosave();
    answers.PUT = () => takeAndSayNothing(id);
    await move(id);
    answers = {};
    const own = store().currentDocumentId!;
    await goOn();
    await autosave();
    await move(own);
    await autosave();
    expect(own).not.toBe(id);
    expect([editor().getText(), writingInWorkspace(own).map(([, text]) => text)]).toEqual([shown, pages]);
  });
});

describe('an id of its own', () => {
  it('for a personal document: with what isn’t saved yet, open as it was, in its collection', async () => {
    const id = await openPersonal();
    act(() => useCollectionStore.getState().assignDocument(id, useCollectionStore.getState().createCollection('Harbours')));
    draw('unsaved');
    let isDone = false;
    act(() => void (isDone = store().goOnUnderAnotherId(id)));
    expect(isDone).toBe(true);
    const own = store().currentDocumentId!;
    expect([own === id, drawn(), store().currentDocumentName, store().isDirty]).toEqual([false, ['mine', 'unsaved'], 'Harbour', true]);
    await autosave();
    expect([shapesOf(own), listedAs(own), loadDocumentFromStorage(id), store().documents[id], listedAs(id)]).toEqual([['mine', 'unsaved'], 'local', null, undefined, undefined]);
    const { assignments, getCollectionForDocument } = useCollectionStore.getState();
    expect([getCollectionForDocument(own)?.name, assignments[id]]).toEqual(['Harbours', undefined]);
  });

  it('not for a workspace document, nor for one that isn’t here', async () => {
    const id = await openSaved();
    await settle();
    expect([store().goOnUnderAnotherId(id), store().goOnUnderAnotherId('nowhere')]).toEqual([false, false]);
    expect([store().currentDocumentId, listedAs(id), keptAs(id)]).toEqual([id, 'remote', 'the workspace’s']);
  });
});

it('another workspace is signed in to meanwhile: it’s there, and listed as the first one’s', async () => {
  const id = await openPersonal();
  let answer = () => {};
  answers.PUT = () => new Promise((resolve) => (answer = () => resolve(undefined)));
  const ends = await startMove(id);
  expect(openWorkspaceDocumentId()).toBe(id);
  act(() => store().newDocument()); // as `switchWorkspace` does
  // This one hears nothing of it, and doesn't list it.
  Object.assign(relay, { tells: false, listed: [] });
  await signInAgain('ws2');
  answer();
  await ends();
  await settle(1000);
  const record = useDocumentRegistry.getState().getRecord(id);
  const copies = RelayDocumentCache.list().filter((copy) => copy.id === id);
  expect([relay.saves.map((save) => save.id), deletes, record && 'workspaceId' in record && record.workspaceId]).toEqual([[id], [], 'ws1']);
  expect(copies.map((copy) => copy.workspaceId)).toEqual(['ws1']);
});

describe('one that isn’t moved after all stays open, a personal one, as it was', () => {
  it.each([
    ['there’s no room for it', 507, 'no storage left'],
    ['it isn’t allowed', 403, 'Only the document owner'],
    ['it was deleted there, and isn’t to be put back', 410, null],
    ['the workspace fails', 500, 'Move to Relay failed'],
  ])('%s', async (_, status, says) => {
    const id = await openPersonal();
    answers.PUT = () => status;
    await move(id);
    expect([deletes, notices().length]).toEqual([[], says === null ? 0 : 1]);
    if (says !== null) expect(notices()[0]).toContain(says);
    await expectNotMoved(id);
  });

  it.each([['is deleted there', undefined], ['can’t be deleted there now', 500]])('the workspace takes it, and its answer gets lost: it %s', async (_, status) => {
    const id = await openPersonal();
    answers.PUT = () => takeAndSayNothing(id);
    if (status) answers.DELETE = () => status;
    await move(id);
    expect([deletes, notices().length]).toEqual([[id], 1]);
    if (status) relay.docs.delete(id); // which is checked with the others
    // A document that was deleted there can't be put there again without asking. One with an id of its own can.
    const own = store().currentDocumentId!;
    expect(own === id).toBe(status === 500);
    await expectNotMoved(own);
    answers = {};
    act(() => useNotificationStore.getState().dismissAll());
    await move(own);
    expect([inWorkspace(own), notices()]).toEqual([['after', 'mine'], []]);
  });

  it('refused after a while, nothing sends it there later', async () => {
    const id = await openPersonal();
    answers.PUT = () => new Promise((resolve) => setTimeout(resolve, 5000, 507));
    await move(id);
    answers = {};
    // Whatever waits to be sent goes once a workspace document is open.
    await openSaved({ body: savedDocument(['theirs']) });
    await settle(5000);
    expect([relay.docs.has(id), relay.saves, getSyncStateManager().hasPendingChanges(id), listedAs(id), keptAs(id)]).toEqual([false, [], false, 'local', 'personal']);
  });

  it('there’s no room here for the second copy that’s to go instead', async () => {
    const id = await openPersonal();
    answers.PUT = () => 410;
    let makeRoom = () => {};
    await (await startMove(id, () => { makeRoom = fillStorage(); return true; }))();
    expect(notices()).toEqual(['There’s no room on this device for a second copy, so nothing was moved.']);
    makeRoom();
    await expectNotMoved(id);
  });

  it('something goes wrong that nobody thought of', async () => {
    const id = await openPersonal();
    vi.spyOn(getTransferService()!, 'transferToRelay').mockRejectedValueOnce(new Error('Odd'));
    await move(id);
    expect(notices()).toEqual(['Move to Relay failed: Odd']);
    await expectNotMoved(id);
  });

  it('from the list, with a workspace document open: that one stays, and it’s listed as before', async () => {
    const id = await openPersonal();
    const open = await openSaved({ body: savedDocument(['theirs']) });
    await settle();
    answers.PUT = () => takeAndSayNothing(id);
    await move(id);
    await settle(1000);
    expect([deletes, store().currentDocumentId, drawn(), listedAs(id)]).toEqual([[id], open, ['theirs'], undefined]);
    const { id: own } = useDocumentRegistry.getState().getLocalDocuments().find((each) => each.name === 'Harbour')!;
    expect([keptAs(own), shapesOf(own)]).toEqual(['personal', ['mine']]);
  });

  it.each([
    ['with a note where it was sent', 'ws1'], ['by a version that made no such note', undefined],
    ['before it was sent', null], ['and it was sent to another workspace than this', 'ws0'],
  ])(
    'the app was closed meanwhile, %s',
    async (_, sentTo) => {
      const id = await openPersonal();
      const { isRelayDocument: _before, ...originalDocument } = loadDocumentFromStorage(id)!;
      relay.docs.set(id, { live: null, body: null, permission: 'owner', version: 1, modifiedAt: 1 });
      resetTransferService();
      localStorage.setItem('docushark-pending-transfer', JSON.stringify({ id: 't', documentId: id, direction: 'to-relay', state: 'executing', originalDocument, sentTo, startedAt: 1 }));
      startDocumentTransfers();
      await settle(500);
      const isDeleted = sentTo === 'ws1' || sentTo === undefined;
      const own = store().currentDocumentId!;
      expect([deletes, own === id]).toEqual([isDeleted ? [id] : [], !isDeleted]);
      relay.docs.delete(id);
      await expectNotMoved(own);
    },
  );
});
