/**
 * Move to Personal, through the Documents window's own action, against a
 * stand-in workspace (`src/test/workspaceRelay.ts`): the app's stores, session,
 * autosave, transfer service and storage are the real ones.
 *
 * The workspace's copy is deleted for everybody, so nothing may be missing from
 * the personal one, and until it's stored nothing may be deleted. A move that
 * fails leaves the document where it was, whole, in one place.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyUpdate, Doc, encodeStateAsUpdate, XmlElement, XmlText } from 'yjs';

/** This device's sync data, by room, as y-indexeddb keeps it, and how long it takes to load. */
const rooms = vi.hoisted(() => new Map<string, Uint8Array[]>());
const loading = vi.hoisted(() => ({ takes: 0 }));
/** What happens while a move reads the sync data that other tabs wrote. */
const reading = vi.hoisted(() => ({ meanwhile: null as null | (() => void) }));
vi.mock('y-indexeddb', () => ({
  IndexeddbPersistence: class {
    readonly whenSynced: Promise<void>;
    private readonly keep: (update: Uint8Array, origin: unknown) => void;
    constructor(room: string, private readonly doc: Doc) {
      const kept = rooms.get(room) ?? [];
      rooms.set(room, kept);
      this.keep = (update, origin) => void (origin !== this && kept.push(update));
      doc.on('update', this.keep);
      const isRead = loading.takes > 0 ? new Promise((done) => setTimeout(done, loading.takes)) : Promise.resolve();
      this.whenSynced = isRead.then(() => [...kept].forEach((update) => applyUpdate(doc, update, this)));
    }
    async destroy() {
      this.doc.off('update', this.keep);
    }
  },
}));

vi.mock('../collaboration/syncRoom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../collaboration/syncRoom')>()),
  clearRoomIf: async (room: string, decide: (updates: Uint8Array[]) => boolean) => {
    reading.meanwhile?.();
    if (!decide(rooms.get(room) ?? [])) return false;
    rooms.delete(room);
    return true;
  },
}));

import { useCollaborationStore } from '../collaboration/collaborationStore';
import { ensureProseSchema } from '../collaboration/proseSchema';
import { getSyncStateManager } from '../collaboration/SyncStateManager';
import type { BlobSyncResult } from '../collaboration/BlobSyncService';
import { webClient } from '../api/webClient';
import { blobStorage } from '../storage/BlobStorage';
import { STORAGE_KEYS, type DiagramDocument } from '../types/Document';
import { activeDocReadOnlyReason, useDocumentRegistry } from '../store/documentRegistry';
import { useConnectionStore } from '../store/connectionStore';
import { useHistoryStore } from '../store/historyStore';
import { usePageStore } from '../store/pageStore';
import { requestPageDelete } from '../store/pendingPageDeleteStore';
import { usePendingSyncPages } from '../store/pendingSyncPages';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { isWanted, want } from '../store/wantedDocument';
import { initializePersistence, loadDocumentFromStorage, usePersistenceStore } from '../store/persistenceStore';
import { useReferenceStore } from '../store/referenceStore';
import { REFUSED_SAVES_KEY } from '../store/refusedSaves';
import { useNotificationStore } from '../store/notificationStore';
import { getDocProvider, useRelayDocumentStore } from '../store/relayDocumentStore';
import { isTransferRunning, useTransferStore } from '../store/transferStore';
import { useWhiteboardStore } from '../store/whiteboardStore';
import { useWorkspaceDirectory } from '../store/workspaceDirectoryStore';
import {
  RelaySocket, autosave, box, closeApp, draw, drawn, inWorkspace, lose, notices, openSaved, reconnect, relay, savedDocument, settle, startApp,
  writtenInWorkspace, ydocOf,
} from '../test/workspaceRelay';
import { useConfirmStore } from '../ui/confirm/confirmStore';
import { canMoveToPersonal, useDocumentBrowserModel } from '../ui/settings/useDocumentBrowserModel';
import { resetTransferService } from './DocumentTransferService';
import { startDocumentTransfers } from './documentTransfers';
import { listStoredDocuments } from './otherTabs';
import { putCopyBack } from './putCopyBack';

const FILE = 'a'.repeat(64);
const OTHER_FILE = 'b'.repeat(64);

/** What the workspace does with a delete, when that isn't to delete it. A thrown error is a connection that broke. */
let onDelete: null | (() => number | undefined | Promise<number | undefined>);
const deletedInWorkspace = new Set<string>();
/** What a delete does there: the document goes, and everybody hears of it. */
function deleteInWorkspace(id: string, by = 'me'): void {
  relay.docs.delete(id);
  deletedInWorkspace.add(id);
  RelaySocket.open.forEach((socket) => socket.tell({ eventType: 'deleted', docId: id, userId: by }));
}
const isInWorkspace = (id: string) => relay.docs.has(id);

/** The personal documents on this device, as they're stored. */
const personal = () =>
  Object.values(usePersistenceStore.getState().documents)
    .filter((listed) => !listed.isRelayDocument)
    .map((listed) => loadDocumentFromStorage(listed.id)!);
const shapesOf = (doc: DiagramDocument | undefined) =>
  Object.values(doc?.pages ?? {}).flatMap((page) => page.shapeOrder.filter((id) => page.shapes[id])).sort();
const textOf = (doc: DiagramDocument | undefined, pageId = 'w1') =>
  new DOMParser().parseFromString(doc?.richTextPages?.pages[pageId]?.content ?? '', 'text/html').body.textContent;
const openId = () => usePersistenceStore.getState().currentDocumentId;
const listedAs = (id: string) => useDocumentRegistry.getState().getRecord(id)?.type;

/** Type a paragraph into a writing page of the open document, as its editor does. */
const write = (text: string, pageId = 'w1') =>
  act(() => paragraph(useCollaborationStore.getState().getYjsDocument()!.getDoc(), text, pageId));
function paragraph(doc: Doc, text: string, pageId = 'w1'): void {
  const element = new XmlElement('paragraph');
  element.insert(0, [new XmlText(text)]);
  doc.getXmlFragment(`prose:${pageId}`).push([element]);
}

const asked = () => useConfirmStore.getState().current;
/** Choose Move to personal for a document, and answer the question. What it returns waits until the move ends. */
async function startMove(id: string, answer = true): Promise<() => Promise<void>> {
  const { result, unmount } = renderHook(() => useDocumentBrowserModel());
  let isDone = false;
  act(() => void result.current.handleMoveToPersonal(id).catch(() => {}).then(() => (isDone = true)));
  await settle(25);
  if (asked()) act(() => useConfirmStore.getState()._resolve(answer));
  return async () => {
    for (let waited = 0; !isDone && waited < 90_000; waited += 500) await settle(500);
    expect(isDone).toBe(true);
    await settle();
    unmount();
  };
}
const move = async (id: string, answer?: boolean) => (await startMove(id, answer))();

/** Refuse some of what's written to storage, as a full one does, or lose it without a word. */
function refuseToStore(what: (key: string, value: string, storage: Storage) => boolean, how: 'throw' | 'lose' = 'throw'): void {
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (!what(key, value, this)) setItem.call(this, key, value);
    else if (how === 'throw') throw new DOMException('full', 'QuotaExceededError');
  });
}
const isPersonalCopy = (key: string, value: string) =>
  key.startsWith(STORAGE_KEYS.DOCUMENT_PREFIX) && value.includes('"isRelayDocument":false');

/** The document is a personal one now, whole, and open. */
function expectMoved(id: string): void {
  expect(isInWorkspace(id)).toBe(false);
  expect(listedAs(id)).toBeUndefined();
  expect(personal().map(shapesOf)).toEqual([['mine', 'theirs']]);
  expect(openId()).toBe(personal()[0]!.id);
  expect(notices()).toEqual([]);
}
/** Everything of a move that didn't happen: the document is in the workspace, whole, and nowhere else. */
function expectNothingMoved(id: string): void {
  expect(isInWorkspace(id)).toBe(true);
  expect(personal()).toEqual([]);
  expect(Object.keys(localStorage).filter((key) => key.startsWith(STORAGE_KEYS.DOCUMENT_PREFIX) && !key.endsWith(id))).toEqual([]);
  expect(listedAs(id)).toBe('remote');
  expect(localStorage.getItem('docushark-pending-transfer')).toBeNull();
  expect(useTransferStore.getState().phase).not.toBe('executing');
}

beforeAll(async () => {
  await ensureProseSchema();
});

beforeEach(async () => {
  rooms.clear();
  loading.takes = 0;
  reading.meanwhile = null;
  deletedInWorkspace.clear();
  onDelete = null;
  await startApp();
  relay.rest = async (path, method) => {
    const id = /^\/api\/docs\/([^/]+)$/.exec(path)?.[1];
    if (!id) return undefined;
    if (method === 'DELETE') {
      const instead = await onDelete?.();
      if (instead) return instead;
    }
    if (deletedInWorkspace.has(id)) return 410;
    if (method !== 'DELETE') return undefined;
    deleteInWorkspace(id);
    return 200;
  };
  // What's sent for a document that is gone goes nowhere.
  const { send } = RelaySocket.prototype;
  vi.spyOn(RelaySocket.prototype, 'send').mockImplementation(function (this: RelaySocket, data) {
    try {
      send.call(this, data);
    } catch (error) {
      if (deletedInWorkspace.size === 0) throw error;
    }
  });
  // The rooms above, and nothing else, are kept on this device.
  vi.stubGlobal('indexedDB', {
    open: () => {
      const request = { error: new Error('no database here') } as { error: Error; onerror?: () => void };
      queueMicrotask(() => request.onerror?.());
      return request;
    },
    deleteDatabase: (room: string) => {
      const request = {} as { onsuccess?: () => void };
      rooms.delete(room);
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

describe('everything typed is in the personal copy', () => {
  it('what was typed just before, which the workspace hasn’t stored yet', async () => {
    const id = await openSaved({ body: savedDocument(['theirs'], ['before']) });
    await settle();
    draw('mine');
    write('typed just now');
    await move(id);

    const [copy, ...others] = personal();
    expect(others).toEqual([]);
    expect(shapesOf(copy)).toEqual(['mine', 'theirs']);
    expect(textOf(copy)).toBe('beforetyped just now');
    expect(isInWorkspace(id)).toBe(false);
  });

  it('what was typed offline in a document closed since, which this device hasn’t sent', async () => {
    const id = await openSaved({ body: savedDocument(['theirs'], ['before']) });
    await settle();
    relay.letsIn = false;
    act(() => RelaySocket.open.forEach((socket) => socket.drop()));
    draw('offline');
    write('typed offline');
    await autosave();
    act(() => usePersistenceStore.getState().newDocument());
    relay.letsIn = true;
    await settle();
    expect(inWorkspace(id)).toEqual(['theirs']);
    await move(id);

    expect(shapesOf(personal()[0])).toEqual(['offline', 'theirs']);
    expect(textOf(personal()[0])).toBe('beforetyped offline');
    expect(isInWorkspace(id)).toBe(false);
  });

  it('what a colleague did on pages that aren’t open here', async () => {
    const body = savedDocument(['theirs'], ['before']);
    const second = { ...body.pages['p1']!, id: 'p2', name: 'Page 2', shapes: {}, shapeOrder: [] };
    const other = { ...body.richTextPages!.pages['w1']!, id: 'w2', name: 'More', content: '<p>older</p>', order: 1 };
    const id = await openSaved({
      body: {
        ...body, pages: { ...body.pages, p2: second }, pageOrder: ['p1', 'p2'],
        richTextPages: { ...body.richTextPages!, pages: { ...body.richTextPages!.pages, w2: other }, pageOrder: ['w1', 'w2'] },
      },
    });
    await settle();
    act(() => {
      ydocOf(id).getMap('shapes:p2').set('colleague', box('colleague'));
      ydocOf(id).getArray('shapeOrder:p2').push(['colleague']);
      paragraph(ydocOf(id), 'and newer', 'w2');
      ydocOf(id).getMap('metadata').set('tags', ['theirs']);
    });
    sendAll(id);
    await move(id);

    expect(personal()[0]?.pages['p2']?.shapeOrder).toEqual(['colleague']);
    expect(textOf(personal()[0], 'w2')).toBe('olderand newer');
    expect(personal()[0]?.tags).toEqual(['theirs']);
  });

  it('a page a colleague made while the document was closed here, however long this device’s own data takes to load', async () => {
    const id = await openSaved();
    await settle();
    act(() => usePersistenceStore.getState().newDocument());
    ydocOf(id).getMap('canvasPages').set('p2', { id: 'p2', name: 'Page 2', createdAt: 1, modifiedAt: 1 });
    ydocOf(id).getArray('canvasPageOrder').push(['p2']);
    ydocOf(id).getMap('shapes:p2').set('colleague', box('colleague'));
    ydocOf(id).getArray('shapeOrder:p2').push(['colleague']);
    loading.takes = 3000;
    await move(id);
    expect(shapesOf(personal()[0])).toEqual(['colleague', 'theirs']);
  });

  it('what came in while its files were being fetched', async () => {
    const id = await openSaved({ body: withFile() });
    await settle();
    const { fetched } = files();
    const end = await startMove(id);
    void fetched.then(() => {
      ydocOf(id).getMap('shapes:p1').set('late', box('late'));
      ydocOf(id).getArray('shapeOrder:p1').push(['late']);
      sendAll(id);
    });
    await end();
    expect(shapesOf(personal()[0])).toContain('late');
  });

  it('a picture a colleague added while the files were being fetched, with its file', async () => {
    const id = await openSaved({ body: withFile() });
    await settle();
    const { fetched, here } = files();
    const end = await startMove(id);
    void fetched.then(() => {
      ydocOf(id).getMap('shapes:p1').set('picture', { ...box('picture'), blobRef: OTHER_FILE });
      ydocOf(id).getArray('shapeOrder:p1').push(['picture']);
      sendAll(id);
    });
    await end();
    expect(shapesOf(personal()[0])).toEqual(['picture', 'theirs']);
    expect([...here]).toEqual([FILE, OTHER_FILE]);
  });

  it('and not a page that was deleted a moment ago, its Undo still on offer', async () => {
    const body = savedDocument(['theirs']);
    const second = { ...body.pages['p1']!, id: 'p2', name: 'Page 2', shapes: {}, shapeOrder: [] };
    const id = await openSaved({ body: { ...body, pages: { ...body.pages, p2: second }, pageOrder: ['p1', 'p2'] } });
    await settle();
    act(() => void requestPageDelete('canvas', 'p2', 'Page 2'));
    expect(usePageStore.getState().pageOrder).toContain('p2');
    await move(id);
    expect(personal()[0]!.pageOrder).toEqual(['p1']);
  });

  it('its notes, references, tags and settings, and none of the workspace’s own marks', async () => {
    const body = { ...savedDocument(['theirs']), tags: ['plan'], collectionId: 'shelf', pdfSettings: { margin: 7 } } as unknown as DiagramDocument;
    const id = await openSaved({ body });
    await settle();
    act(() => {
      useWhiteboardStore.getState().addNote(0, 0);
      useReferenceStore.getState().addReference({ id: 'knuth', type: 'book', title: 'TAOCP' } as never);
    });
    await autosave();
    expect(loadDocumentFromStorage(id)).toHaveProperty('upToDateAt');
    await move(id);

    const [copy] = personal();
    expect(Object.values(copy!.whiteboard!.boards).flatMap((board) => board.noteOrder)).toHaveLength(1);
    expect(copy!.references!.itemOrder).toEqual(['knuth']);
    expect(copy).toMatchObject({ name: 'Plan', tags: ['plan'], pdfSettings: { margin: 7 }, isRelayDocument: false });
    for (const mark of ['ownerId', 'ownerName', 'sharedWith', 'collectionId', 'serverVersion', 'upToDateAt', 'isInSyncData']) {
      expect(copy).not.toHaveProperty(mark);
    }
  });
});

/** What the workspace has of the open document arrives here, as others' changes do. */
function sendAll(id: string): void {
  const { getSyncProvider, getYjsDocument } = useCollaborationStore.getState();
  act(() => applyUpdate(getYjsDocument()!.getDoc(), encodeStateAsUpdate(ydocOf(id)), getSyncProvider()));
}

/** A document with a file in it. */
function withFile(): DiagramDocument {
  const body = savedDocument(['theirs']);
  const shape = { ...box('theirs'), blobRef: FILE } as never;
  return { ...body, pages: { p1: { ...body.pages['p1']!, shapes: { theirs: shape } } }, blobReferences: [FILE] };
}
/** This device's files: none at first. Fetching one takes a moment, or fails. */
function files({ fails = false } = {}) {
  const here = new Set<string>();
  let isFetched = () => {};
  const fetched = new Promise<void>((resolve) => (isFetched = resolve));
  vi.spyOn(blobStorage, 'hasBlob').mockImplementation(async (hash) => here.has(hash));
  getDocProvider()!.downloadBlobs = async (hashes) => {
    await new Promise((done) => setTimeout(done, 200));
    if (fails) throw new TypeError('Failed to fetch');
    hashes.forEach((hash) => here.add(hash));
    isFetched();
    await new Promise((done) => setTimeout(done, 200));
    return { success: hashes.length } as BlobSyncResult;
  };
  return { fetched, here };
}

it('has what another tab of this browser typed and hasn’t sent', async () => {
  const id = await openSaved({ body: savedDocument(['theirs'], ['before']) });
  await settle();
  const elsewhere = new Doc();
  applyUpdate(elsewhere, encodeStateAsUpdate(ydocOf(id)));
  elsewhere.on('update', (update: Uint8Array) => [...rooms.values()][0]!.push(update));
  paragraph(elsewhere, 'in the other tab');
  await move(id);
  expect(textOf(personal()[0])).toBe('beforein the other tab');
});

it('has the notes another tab of this browser saved, too', async () => {
  const id = await openSaved();
  await settle();
  act(() => void useWhiteboardStore.getState().addNote(0, 0));
  const stored = loadDocumentFromStorage(id)!;
  const whiteboard = structuredClone(useWhiteboardStore.getState().getSnapshot());
  const [board] = Object.values(whiteboard.boards);
  const [note] = Object.values(board!.notes);
  board!.notes = { theirs: { ...note!, id: 'theirs', content: 'from the other tab' } };
  board!.noteOrder = ['theirs'];
  localStorage.setItem(STORAGE_KEYS.DOCUMENT_PREFIX + id, JSON.stringify({ ...stored, whiteboard }));
  await move(id);
  expect(Object.values(personal()[0]!.whiteboard!.boards)[0]!.noteOrder).toHaveLength(2);
});

describe('nothing is deleted until the personal copy is stored', () => {
  /** The document, open and live, with something just typed. */
  async function openAndTyped(): Promise<string> {
    const id = await openSaved({ body: savedDocument(['theirs'], ['before']) });
    await settle();
    draw('mine');
    write('typed just now');
    return id;
  }
  /** It's still open here, live, can be edited, and what's done next reaches the workspace. */
  async function expectStillOpen(id: string): Promise<void> {
    expect(openId()).toBe(id);
    expect(drawn()).toEqual(['mine', 'theirs']);
    expect(activeDocReadOnlyReason()).toBeNull();
    draw('next');
    await settle();
    expect(inWorkspace(id)).toEqual(['mine', 'next', 'theirs']);
    expect(writtenInWorkspace(id, 'w1')).toEqual(['before', 'typed just now']);
  }

  it('has no room on this device', async () => {
    const id = await openAndTyped();
    refuseToStore(isPersonalCopy);
    await move(id);
    expectNothingMoved(id);
    expect(notices().join()).toMatch(/“Plan” is still in your workspace.*no room/);
    await expectStillOpen(id);
  });

  it('is stored, but not as it was written', async () => {
    const id = await openAndTyped();
    refuseToStore(isPersonalCopy, 'lose');
    await move(id);
    expectNothingMoved(id);
    expect(notices().join()).toContain('“Plan” is still in your workspace');
    await expectStillOpen(id);
  });

  it('is stored, but there’s no room to list it', async () => {
    const id = await openAndTyped();
    refuseToStore((key, value, storage) => key === STORAGE_KEYS.DOCUMENT_INDEX && value.length > (storage.getItem(key)?.length ?? 0));
    await move(id);
    expectNothingMoved(id);
    await expectStillOpen(id);
  });

  it.each([
    ['refuses the delete: a Viewer’s own document, say', 403],
    ['fails', 500],
    ['wants a new sign-in', 401],
  ])('and then the workspace %s', async (_case, status) => {
    const linkOff = vi.spyOn(webClient, 'revokeShareLink').mockResolvedValue({} as never);
    const id = await openAndTyped();
    onDelete = () => status;
    await move(id);
    expectNothingMoved(id);
    // Its published link still works.
    expect(linkOff).not.toHaveBeenCalled();
    expect(notices().join()).toContain('“Plan” is still in your workspace');
    await expectStillOpen(id);
  });

  it('nor when some of its files can’t be fetched', async () => {
    const id = await openSaved({ body: withFile() });
    await settle();
    files({ fails: true });
    await move(id);
    expectNothingMoved(id);
    expect(notices().join()).toMatch(/“Plan” is still in your workspace.*files/);
  });

  it('nor when the workspace can’t be reached for the latest of it', async () => {
    const id = await openAndTyped();
    relay.letsIn = false;
    act(() => RelaySocket.open.forEach((socket) => socket.drop()));
    draw('offline');
    await move(id);
    expectNothingMoved(id);
    expect(notices().join()).toContain('“Plan” is still in your workspace');
    expect(drawn()).toEqual(['mine', 'offline', 'theirs']);
    relay.letsIn = true;
    await reconnect();
    expect(inWorkspace(id)).toEqual(['mine', 'offline', 'theirs']);
  });
});

it.each(['open', 'closed'])('a document that was clicked before, and is still being fetched, doesn’t open over the one that moves: %s', async (how) => {
  const id = await openSaved();
  await settle();
  if (how === 'closed') act(() => usePersistenceStore.getState().newDocument());
  const clicked = want('another');
  await move(id);
  expect([isWanted(clicked), isInWorkspace(id), personal().length]).toEqual([false, false, 1]);
});

describe('a step before that fails', () => {
  it('nobody is signed in any more', async () => {
    const id = await openSaved();
    await settle();
    act(() => useConnectionStore.getState().setToken(null));
    const clicked = want('another');
    await move(id);
    // Nothing was opened, so what was clicked before still can.
    expect(isWanted(clicked)).toBe(true);
    expect(isInWorkspace(id)).toBe(true);
    expect(personal()).toEqual([]);
    expect(notices().join()).toContain('“Plan” is still in your workspace, as it was. You’re signed out');
  });

  it.each([['diagram', usePageStore], ['writing', useRichTextPagesStore]])('a %s page made here offline hasn’t been handed over', async (_, pages) => {
    const id = await openSaved();
    await settle();
    act(() => usePendingSyncPages.getState().markPending(pages.getState().createPage('Made offline'), id));
    await move(id);
    expectNothingMoved(id);
    expect(notices().join()).toMatch(/“Plan” is still in your workspace.*couldn’t get the latest of it/);
  });

  it.each(['another tab hands it over', 'no tab has it any more'])('a page made offline that isn’t here: %s', async (what) => {
    const id = await openSaved();
    await settle();
    act(() => usePendingSyncPages.getState().markPending('not-here', id));
    const ended = await startMove(id);
    await settle(15_000);
    expect([isTransferRunning(useTransferStore.getState().phase), isInWorkspace(id), personal()]).toEqual([true, true, []]);
    if (what === 'another tab hands it over') {
      act(() => usePendingSyncPages.getState().clearPending('not-here'));
      await settle(1_000);
      expect(personal()).toHaveLength(1);
    }
    await ended();
    expect([isInWorkspace(id), personal().length]).toEqual([false, 1]);
    act(() => usePendingSyncPages.getState().clearPending('not-here'));
  });

  describe('it can’t go live on this device, or its content is lost: it says so at once', () => {
    /** Ask for the move, and give it a moment, not the time a document gets to be in step. */
    const moveAtOnce = async (id: string) => {
      const ended = await startMove(id);
      await settle(1_000);
      expect(isTransferRunning(useTransferStore.getState().phase)).toBe(false);
      await ended();
    };
    const STOPPED = '“Plan” is still in your workspace, as it was. This device couldn’t get the latest of it. Check your connection and try again.';
    const LOST = '“Plan” wasn’t moved: your workspace has lost its content. Open it, put a copy back, and try again.';

    it('the workspace is out of reach, and has been since it was opened', async () => {
      relay.letsIn = false;
      act(() => RelaySocket.open.forEach((socket) => socket.drop()));
      const id = await openSaved();
      await settle(10_000);
      expect(activeDocReadOnlyReason()).toBe('not-here-yet');
      await moveAtOnce(id);
      expectNothingMoved(id);
      expect(notices()).toContain(STOPPED);
      expect(activeDocReadOnlyReason()).toBe('not-here-yet');
    });

    it('that shows only while the move waits for it', async () => {
      relay.letsIn = false;
      act(() => RelaySocket.open.forEach((socket) => socket.drop()));
      const id = await openSaved();
      const ended = await startMove(id);
      expect(activeDocReadOnlyReason()).toBe('moving-to-personal');
      expect(isTransferRunning(useTransferStore.getState().phase)).toBe(true);
      await settle(10_000);
      expect(isTransferRunning(useTransferStore.getState().phase)).toBe(false);
      await ended();
      expectNothingMoved(id);
      expect(notices()).toContain(STOPPED);
    });

    it('the connection goes right before the copy is taken', async () => {
      const id = await openSaved();
      await settle();
      reading.meanwhile = () => {
        relay.letsIn = false;
        RelaySocket.open.forEach((socket) => socket.drop());
      };
      await moveAtOnce(id);
      expectNothingMoved(id);
      expect(notices()).toContain(STOPPED);
    });

    it('it’s open, and the workspace has lost its content', async () => {
      const id = await openSaved();
      await settle();
      lose(id);
      await reconnect();
      expect(activeDocReadOnlyReason()).toBe('content-lost');
      await moveAtOnce(id);
      expect(personal()).toEqual([]);
      expect(notices()).toContain(LOST);
      expect(notices().join()).not.toContain('still in your workspace');
      expect(activeDocReadOnlyReason()).toBe('content-lost');
      expect(drawn()).toEqual(['theirs']);
    });

    it.each([true, false])('it’s closed, and the workspace has lost its content (a copy at hand: %s)', async (hasCopy) => {
      const id = await openSaved();
      await settle();
      act(() => usePersistenceStore.getState().newDocument());
      if (!hasCopy) {
        act(() => {
          useRelayDocumentStore.setState({ documentCache: {} });
          useDocumentRegistry.getState().invalidateContent(id);
        });
      }
      lose(id);
      await moveAtOnce(id);
      expect(personal()).toEqual([]);
      expect(notices()).toContain(LOST);
    });

    it('it’s closed, and its content is there again a moment later, as with a relay that has only just started', async () => {
      const id = await openSaved();
      await settle();
      act(() => usePersistenceStore.getState().newDocument());
      act(() => {
        useRelayDocumentStore.setState({ documentCache: {} });
        useDocumentRegistry.getState().invalidateContent(id);
      });
      const { rest } = relay;
      let asked = 0;
      relay.rest = (path, method) => (method === 'GET' && path.endsWith(id) && (asked += 1) === 1 ? 404 : rest?.(path, method));
      await moveAtOnce(id);
      expect(asked).toBe(2);
      expectNothingMoved(id);
      expect(notices()).toContain(STOPPED);
    });

    it('it’s closed, and no longer in the workspace’s list, which this device doesn’t know yet', async () => {
      const id = await openSaved();
      await settle();
      act(() => usePersistenceStore.getState().newDocument());
      act(() => {
        useRelayDocumentStore.setState({ documentCache: {} });
        useDocumentRegistry.getState().invalidateContent(id);
      });
      const { rest } = relay;
      relay.rest = (path, method) => {
        if (method === 'GET' && path.endsWith(id)) relay.docs.delete(id);
        return rest?.(path, method);
      };
      await moveAtOnce(id);
      expect(listedAs(id)).toBe('remote');
      expect(notices()).toContain('“Plan” wasn’t moved: it can’t be opened in your workspace.');
    });

    it('it’s open, and no longer in the workspace’s list either', async () => {
      const id = await openSaved();
      await settle();
      relay.docs.delete(id);
      await reconnect();
      expect(useCollaborationStore.getState().joinRefusal).toBe('unlisted');
      await moveAtOnce(id);
      expect(personal()).toEqual([]);
      expect(notices()).toContain('“Plan” wasn’t moved: it can’t be opened in your workspace.');
    });

    it('and once a copy has been put back, it moves', async () => {
      const id = await openSaved();
      await settle();
      draw('mine');
      await autosave();
      lose(id);
      await reconnect();
      await act(() => putCopyBack());
      await settle(1_000);
      expect(activeDocReadOnlyReason()).toBeNull();
      act(() => useNotificationStore.getState().dismissAll());
      await move(id);
      expectMoved(id);
    });
  });

  it('it’s closed, and its copy here has a save that the workspace refused', async () => {
    const id = await openSaved();
    await settle();
    act(() => usePersistenceStore.getState().newDocument());
    localStorage.setItem(REFUSED_SAVES_KEY, JSON.stringify({ [id]: 1 }));
    const kept = localStorage.getItem(STORAGE_KEYS.DOCUMENT_PREFIX + id);
    await move(id);
    expectNothingMoved(id);
    expect(notices().join()).toMatch(/“Plan” is still in your workspace.*changes to it that your workspace doesn’t have/);
    expect(localStorage.getItem(STORAGE_KEYS.DOCUMENT_PREFIX + id)).toBe(kept);
    expect(openId()).toBeNull();
  });

  it('it’s closed, and a save of it is still queued here', async () => {
    const id = await openSaved();
    await settle();
    act(() => usePersistenceStore.getState().newDocument());
    vi.spyOn(getSyncStateManager(), 'hasPendingChanges').mockImplementation((other) => other === id);
    await move(id);
    expectNothingMoved(id);
    expect(notices().join()).toMatch(/“Plan” is still in your workspace.*changes to it that your workspace doesn’t have/);
  });

  it.each([410, 404, 403])('it’s closed, and can’t be opened there any more (%s)', async (status) => {
    const id = await openSaved();
    await settle();
    act(() => usePersistenceStore.getState().newDocument());
    act(() => {
      useRelayDocumentStore.setState({ documentCache: {} });
      useDocumentRegistry.getState().invalidateContent(id);
    });
    const { rest } = relay;
    relay.rest = (path, method) => (method === 'GET' && path.endsWith(id) ? status : rest?.(path, method));
    if (status !== 403) relay.docs.delete(id);
    await move(id);
    expect(personal()).toEqual([]);
    expect(notices().join()).toContain('“Plan” wasn’t moved: it can’t be opened in your workspace.');
    expect(notices().join()).not.toContain('still in your workspace');
  });

  it('a colleague deletes it while its files are being fetched', async () => {
    const id = await openSaved({ body: withFile() });
    await settle();
    const { fetched } = files();
    const end = await startMove(id);
    void fetched.then(() => deleteInWorkspace(id, 'you'));
    await end();
    expect(personal()).toEqual([]);
    expect(notices()).toEqual([
      '“Plan” was deleted, or replaced by a restored version. Your copy is in Trash.',
      '“Plan” wasn’t moved: it can’t be opened in your workspace.',
    ]);
  });

  it('it’s closed, and there’s no room to open the latest of it', async () => {
    const id = await openSaved();
    await settle();
    act(() => usePersistenceStore.getState().newDocument());
    act(() => useRelayDocumentStore.setState({ documentCache: {} }));
    const kept = localStorage.getItem(STORAGE_KEYS.DOCUMENT_PREFIX + id);
    refuseToStore((key) => key === STORAGE_KEYS.DOCUMENT_PREFIX + id);
    await move(id);
    expectNothingMoved(id);
    expect(notices().join()).toMatch(/“Plan” is still in your workspace.*no room for it on this device.*Settings → Storage/);
    expect(localStorage.getItem(STORAGE_KEYS.DOCUMENT_PREFIX + id)).toBe(kept);
    expect(openId()).toBeNull();
  });

  it('another document is opened before the copy was made', async () => {
    const id = await openSaved({ body: withFile() });
    await settle();
    files();
    const end = await startMove(id);
    act(() => usePersistenceStore.getState().newDocument());
    draw('something else');
    await end();
    expectNothingMoved(id);
    expect(notices().join()).toMatch(/“Plan” is still in your workspace.*Another document was opened/);
    expect(drawn()).toEqual(['something else']);
  });

  it('another document takes its place right before the copy, while its session is still up', async () => {
    const id = await openSaved({ body: withFile() });
    await settle();
    const { fetched } = files();
    const end = await startMove(id);
    void fetched.then(() => usePersistenceStore.setState({ currentDocumentId: 'another' }));
    await end();
    expect(isInWorkspace(id)).toBe(true);
    expect(personal()).toEqual([]);
    expect(notices().join()).toMatch(/“Plan” is still in your workspace.*Another document was opened/);
  });

  it('a writing page has something this version can’t read', async () => {
    const id = await openSaved({ body: savedDocument(['theirs'], ['before']) });
    await settle();
    act(() => useCollaborationStore.getState().getYjsDocument()!.getDoc().getXmlFragment('prose:w1').push([new XmlElement('hologram')]));
    await move(id);
    expectNothingMoved(id);
    expect(notices().join()).toMatch(/“Plan” is still in your workspace.*can’t be read here/);
    // And it's still there for whoever can.
    expect(ydocOf(id).getXmlFragment('prose:w1').toString()).toContain('hologram');
  });
});

describe('the workspace’s answer gets lost', () => {
  const lost = () => {
    throw new TypeError('Failed to fetch');
  };
  async function openAndDrawn(): Promise<string> {
    const id = await openSaved();
    await settle();
    draw('mine');
    return id;
  }
  it('after the document was deleted', async () => {
    const id = await openAndDrawn();
    onDelete = () => {
      if (!deletedInWorkspace.has(id)) deleteInWorkspace(id);
      return lost();
    };
    // The next time the workspace says that it's gone.
    const first = onDelete;
    onDelete = () => {
      onDelete = null;
      return first();
    };
    await move(id);
    expectMoved(id);
  });

  it('after the document was deleted, and it says that something failed', async () => {
    const id = await openAndDrawn();
    onDelete = () => {
      onDelete = null;
      deleteInWorkspace(id);
      return 500;
    };
    await move(id);
    expectMoved(id);
  });

  /** A colleague writes, and it arrives here. */
  function colleagueWrites(id: string, text: string): void {
    act(() => paragraph(ydocOf(id), text));
    sendAll(id);
  }
  it.each([
    ['no answer', lost, 1000],
    ['silence', () => new Promise<undefined>(() => {}), 20_000],
  ])('and what others wrote before it’s asked again is in the personal copy (%s)', async (_case, first, after) => {
    const id = await openSaved({ body: savedDocument(['theirs'], ['before']) });
    await settle();
    onDelete = () => {
      onDelete = null;
      return first();
    };
    const end = await startMove(id);
    await settle(after);
    colleagueWrites(id, 'meanwhile');
    await end();
    expect(isInWorkspace(id)).toBe(false);
    expect(personal().map((doc) => textOf(doc))).toEqual(['beforemeanwhile']);
  });

  it('and what others wrote until the end is in it, when both stay', async () => {
    const id = await openSaved({ body: savedDocument(['theirs'], ['before']) });
    await settle();
    onDelete = () => new Promise(() => {});
    const end = await startMove(id);
    await settle(40_000);
    colleagueWrites(id, 'while it’s asked again');
    await end();
    expect(isInWorkspace(id)).toBe(true);
    expect(personal().map((doc) => textOf(doc))).toEqual(['beforewhile it’s asked again']);
  });

  it.each([
    ['', undefined],
    [', and it doesn’t say whether it has the document', 500],
  ])('and isn’t asked again when what’s there now can’t be copied: another document was opened%s', async (_also, onGet) => {
    const id = await openAndDrawn();
    const { rest } = relay;
    relay.rest = (path, method) => (onGet && method === 'GET' && path.endsWith(id) ? onGet : rest?.(path, method));
    let asks = 0;
    onDelete = () => {
      asks += 1;
      return lost();
    };
    const end = await startMove(id);
    await settle(1000);
    act(() => usePersistenceStore.getState().newDocument());
    draw('something else');
    await end();
    expect(asks).toBe(1);
    expect(isInWorkspace(id)).toBe(true);
    expect(notices().join()).toMatch(/“Plan”.*may still be there/);
    expect(drawn()).toEqual(['something else']);
  });

  it('after the document was deleted, and then it wants a new sign-in: the only copy stays', async () => {
    const id = await openAndDrawn();
    onDelete = () => {
      onDelete = () => 401;
      relay.docs.delete(id);
      deletedInWorkspace.add(id);
      return lost();
    };
    await move(id);
    expect(personal().map(shapesOf)).toEqual([['mine', 'theirs']]);
    expect(notices().join()).toMatch(/“Plan”.*may still be there/);
  });

  it.each([
    ['it never says whether it’s there', () => new Promise<undefined>(() => {}), null],
    ['then it wants a new sign-in', () => 401, () => 401],
  ])('after the document was deleted, it says that something failed, and %s: the only copy stays', async (_what, onGet, next) => {
    const id = await openAndDrawn();
    const { rest } = relay;
    relay.rest = (path, method) =>
      deletedInWorkspace.has(id) && method === 'GET' && path.endsWith(id) ? onGet() : rest?.(path, method);
    onDelete = () => {
      onDelete = next;
      relay.docs.delete(id);
      deletedInWorkspace.add(id);
      return 500;
    };
    await move(id);
    expect(personal().map(shapesOf)).toEqual([['mine', 'theirs']]);
  });

  it.each([403, 500])('and the second one is answered %s, with the document still there: the first may yet delete it', async (status) => {
    const id = await openAndDrawn();
    onDelete = () => {
      onDelete = () => status;
      return lost();
    };
    await move(id);
    expect(isInWorkspace(id)).toBe(true);
    expect(personal().map(shapesOf)).toEqual([['mine', 'theirs']]);
    expect(notices().join()).toMatch(/“Plan”.*may still be there/);
  });

  it('before the workspace heard: it’s asked again', async () => {
    const id = await openAndDrawn();
    onDelete = () => {
      onDelete = null;
      return lost();
    };
    await move(id);
    expectMoved(id);
  });

  it.each([
    ['no answer', lost],
    ['a gateway’s', () => 503],
    ['silence', () => new Promise<undefined>(() => {})],
  ])('again and again (%s): both stay, and it says so', async (_case, answer) => {
    const id = await openAndDrawn();
    onDelete = answer;
    await move(id);
    expect(isInWorkspace(id)).toBe(true);
    expect(personal().map(shapesOf)).toEqual([['mine', 'theirs']]);
    expect(listedAs(personal()[0]!.id)).toBe('local');
    expect(listedAs(id)).toBe('remote');
    expect(notices().join()).toMatch(/“Plan”.*may still be there.*personal document/);
    // What's typed next is in the one that can't go.
    expect(openId()).toBe(personal()[0]!.id);
    expect(localStorage.getItem('docushark-pending-transfer')).toBeNull();
  });
});

it('stays when this device’s storage fills up as the document is deleted', async () => {
  const id = await openSaved();
  await settle();
  draw('mine');
  let isFull = false;
  refuseToStore(() => isFull);
  onDelete = () => {
    isFull = true;
    return undefined;
  };
  await move(id);
  expect(isInWorkspace(id)).toBe(false);
  // As it's listed at the next start.
  const listed = JSON.parse(localStorage.getItem(STORAGE_KEYS.DOCUMENT_INDEX)!).state.documents as Record<string, { isRelayDocument?: boolean }>;
  const [copy] = Object.keys(listed).filter((other) => !listed[other]!.isRelayDocument);
  expect(shapesOf(loadDocumentFromStorage(copy!)!)).toEqual(['mine', 'theirs']);
});

it('is a success when somebody else deleted the document meanwhile', async () => {
  const id = await openSaved();
  await settle();
  draw('mine');
  onDelete = () => {
    relay.docs.delete(id);
    deletedInWorkspace.add(id);
    return 410;
  };
  await move(id);
  expectMoved(id);
});

describe('the question before it', () => {
  const people = (...names: string[]) => names.map((name) => ({ userId: `user-${name}`, userName: name, permission: 'edit', sharedAt: 1 }));
  it.each([
    ['nobody else', {}, 'for everyone who can open it there.'],
    ['one person', { sharedWith: people('Ana') }, 'for everyone: Ana will lose it.'],
    ['its owner, too', { ownerId: 'user-Ben', ownerName: 'Ben', sharedWith: people('Ana') }, 'for everyone: Ben and Ana will lose it.'],
    ['the workspace’s owner, who can open every document', { sharedWith: people('Ana') }, 'for everyone: Ana and Olga will lose it.', ['Olga']],
    ['many', { sharedWith: people('Ana', 'Ben', 'Cem', 'Dee', 'Eli') }, 'for everyone: Ana, Ben, Cem and 2 other people will lose it.'],
    // Never an account's id.
    ['somebody unknown', { sharedWith: [{ ...people('Ana')[0]!, userName: 'user-Ana' }] }, 'for everyone: 1 other person will lose it.'],
  ])('says who loses the document (%s), and that its link stops', async (_who, record, who, owners = [] as string[]) => {
    const id = await openSaved();
    await settle();
    act(() => useDocumentRegistry.getState().updateRecord(id, record as never));
    const { workspaceId } = useDocumentRegistry.getState().getRecord(id) as { workspaceId: string };
    const members = owners.map((name) => ({ userId: `user-${name}`, displayName: name, role: 'owner' }));
    act(() => useWorkspaceDirectory.setState({ workspaceId, members: Object.fromEntries(members.map((one) => [one.userId, one])) as never }));
    const { result } = renderHook(() => useDocumentBrowserModel());
    act(() => void result.current.handleMoveToPersonal(id));
    await settle(25);
    expect(asked()).toMatchObject({
      title: 'Move “Plan” to Personal?',
      message: `It leaves the workspace ${who} It stays on this device only.`,
      details: 'Its earlier versions are deleted, and a link you published stops working.',
    });
    act(() => useConfirmStore.getState()._resolve(false));
  });

  it('changes nothing when the answer is no', async () => {
    const id = await openSaved();
    await settle();
    await move(id, false);
    expectNothingMoved(id);
    expect(openId()).toBe(id);
  });
});

it('isn’t offered to a Viewer, whose own document the workspace won’t delete either', () => {
  const own = { id: 'x', type: 'remote', permission: 'viewer', ownerId: 'me' } as never;
  expect(canMoveToPersonal(own, true, 'me', 'viewer')).toBe(false);
  expect(canMoveToPersonal(own, true, 'me', 'member')).toBe(true);
});

describe('in the editor', () => {
  it('takes no edits while the document moves, and the personal copy takes its place', async () => {
    const id = await openSaved({ body: savedDocument(['theirs'], ['before']) });
    await settle();
    draw('mine');
    const linkOff = vi.spyOn(webClient, 'revokeShareLink').mockResolvedValue({} as never);
    const during: unknown[] = [];
    onDelete = async () => {
      const { renameDocumentById, setDocumentTags } = usePersistenceStore.getState();
      during.push(activeDocReadOnlyReason(), await renameDocumentById(id, 'New'), await setDocumentTags(id, ['new']));
      return undefined;
    };
    await move(id);
    const refused = { ok: false, reason: 'moving-to-personal' };
    expect(during).toEqual(['moving-to-personal', refused, refused]);
    expect(linkOff).toHaveBeenCalledTimes(1);

    const [copy] = personal();
    expect(openId()).toBe(copy!.id);
    expect(copy!.id).not.toBe(id);
    expect(listedAs(copy!.id)).toBe('local');
    expect(listedAs(id)).toBeUndefined();
    expect(loadDocumentFromStorage(id)).toBeNull();
    expect(rooms.size).toBe(0);
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(useCollaborationStore.getState().isActive).toBe(false);
    expect(drawn()).toEqual(['mine', 'theirs']);

    // Undo starts afresh, and what's done next is kept here alone.
    expect(useHistoryStore.getState().canUndo()).toBe(false);
    draw('after');
    await autosave();
    expect(shapesOf(personal()[0])).toEqual(['after', 'mine', 'theirs']);
    expect(relay.saves).toEqual([]);
    expect(isInWorkspace(id)).toBe(false);
  });

  it('leaves alone a document that was opened meanwhile', async () => {
    const id = await openSaved();
    await settle();
    let answer = () => {};
    onDelete = () => new Promise((resolve) => (answer = () => resolve(undefined)));
    const end = await startMove(id);
    await settle();
    act(() => usePersistenceStore.getState().newDocument());
    draw('something else');
    await autosave();
    answer();
    await end();
    expect(drawn()).toEqual(['something else']);
    expect(personal().map(shapesOf).sort()).toEqual([['something else'], ['theirs']]);
    expect(personal().map((doc) => listedAs(doc.id))).toEqual(['local', 'local']);
  });

  it('can go back to the workspace, as a document there again', async () => {
    const id = await openSaved();
    await settle();
    await move(id);
    const [copy] = personal();
    const { result } = renderHook(() => useDocumentBrowserModel());
    await act(async () => void result.current.handlePublishToRelay(copy!.id));
    await settle(1000);
    expect(isInWorkspace(copy!.id)).toBe(true);
    expect(asked()).toBeNull();
  });
});

describe('another tab, open since before the move, writes its list last, and DocuShark starts again', () => {
  /** What the other tab's writes and a new start come to. `meanwhile`: what somebody does with the document first. */
  async function startAgain(meanwhile: (copy: DiagramDocument) => void = () => {}, isFull = false): Promise<DiagramDocument> {
    const id = await openSaved();
    await settle();
    draw('mine');
    await autosave();
    const lists: string[] = [STORAGE_KEYS.DOCUMENT_INDEX, 'docushark-document-registry'];
    const others = lists.map((key) => [key, localStorage.getItem(key)!] as const);
    await move(id);
    const copy = personal()[0]!;
    meanwhile(copy);
    act(() => usePersistenceStore.getState().newDocument(undefined, { discardOpen: true }));
    others.forEach(([key, list]) => localStorage.setItem(key, list));
    await act(async () => {
      await usePersistenceStore.persist.rehydrate();
      await useDocumentRegistry.persist.rehydrate();
    });
    if (isFull) refuseToStore((key) => lists.includes(key));
    listStoredDocuments();
    startDocumentTransfers();
    vi.mocked(Storage.prototype.setItem).mockRestore?.();
    act(() => initializePersistence());
    await settle();
    return copy;
  }

  it('the personal copy is listed all the same, and opens', async () => {
    const { id } = await startAgain();
    expect(listedAs(id)).toBe('local');
    expect(personal().map(shapesOf)).toEqual([['mine', 'theirs']]);
    expect(openId()).toBe(id);
    expect(drawn()).toEqual(['mine', 'theirs']);
  });

  it('and so it is when there’s no room to write the list down', async () => {
    const { id } = await startAgain(undefined, true);
    expect(listedAs(id)).toBe('local');
    expect(openId()).toBe(id);
  });

  it.each([
    ['moved to Trash', (id: string) => void usePersistenceStore.getState().deleteDocument(id)],
    ['deleted for good', (id: string) => usePersistenceStore.getState().permanentlyDeleteDocument(id)],
  ])('one that was %s stays so, unless the other tab had it open, and saved it again', async (_what, deleteIt) => {
    const gone = await startAgain((copy) => act(() => deleteIt(copy.id)));
    expect(listedAs(gone.id)).toBeUndefined();
    expect(personal()).toEqual([]);
    const { id } = await startAgain((copy) => {
      act(() => deleteIt(copy.id));
      localStorage.setItem(STORAGE_KEYS.DOCUMENT_PREFIX + copy.id, JSON.stringify(copy));
    });
    expect(listedAs(id)).toBe('local');
  });

  it('one that went back to a workspace is that workspace’s to list', async () => {
    const { id } = await startAgain((copy) =>
      localStorage.setItem(STORAGE_KEYS.DOCUMENT_PREFIX + copy.id, JSON.stringify({ ...copy, isRelayDocument: true })),
    );
    expect(listedAs(id)).toBeUndefined();
    expect(personal()).toEqual([]);
  });

  it('and nothing else stored here is listed as a personal document', async () => {
    const other = { ...savedDocument(['another'], [], 'another'), isRelayDocument: true };
    await startAgain(() => localStorage.setItem(`${STORAGE_KEYS.DOCUMENT_PREFIX}another`, JSON.stringify(other)));
    expect(personal().map(shapesOf)).toEqual([['mine', 'theirs']]);
  });
});

describe('the app closes in the middle of a move', () => {
  /** It closes as the workspace is asked to delete the document, and starts again. */
  async function closeInTheMiddle(id: string, isDeleted: boolean): Promise<void> {
    onDelete = () => {
      if (isDeleted) deleteInWorkspace(id);
      return new Promise(() => {});
    };
    const { result, unmount } = renderHook(() => useDocumentBrowserModel());
    act(() => void result.current.handleMoveToPersonal(id));
    await settle(25);
    act(() => useConfirmStore.getState()._resolve(true));
    await settle(1000);
    unmount();
    // What's in storage is all there is of it then.
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEYS.DOCUMENT_INDEX)!).state.documents;
    useTransferStore.getState().reset();
    act(() => usePersistenceStore.getState().newDocument(undefined, { discardOpen: true }));
    useDocumentRegistry.setState({ entries: {} });
    usePersistenceStore.setState({ documents: stored });
    startDocumentTransfers();
    await settle();
  }

  it.each([true, false])('and the personal copy is there afterwards (the document was deleted: %s)', async (isDeleted) => {
    const id = await openSaved();
    await settle();
    draw('mine');
    await closeInTheMiddle(id, isDeleted);
    expect(isInWorkspace(id)).toBe(!isDeleted);
    expect(shapesOf(personal()[0])).toEqual(['mine', 'theirs']);
    expect(listedAs(personal()[0]!.id)).toBe('local');
    expect(notices().join()).toMatch(/“Plan”.*may still be there.*personal document/);
    // Said once.
    expect(localStorage.getItem('docushark-pending-transfer')).toBeNull();
  });
});

