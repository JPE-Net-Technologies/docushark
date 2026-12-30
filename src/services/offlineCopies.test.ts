/** Removing a workspace document's offline copy from this device (DSK-310). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Doc as YDoc, encodeStateAsUpdate } from 'yjs';
import type { DiagramDocument } from '../types/Document';

const mocks = vi.hoisted(() => ({
  /** The workspace's own copy of a document. */
  getDocument: vi.fn<(id: string) => Promise<DiagramDocument>>(),
  getYdoc: vi.fn<(id: string) => Promise<Uint8Array | null>>(),
  /** Sends the files the workspace lacks. */
  upload: vi.fn<(hashes: string[]) => Promise<{ failed: number }>>(),
  pending: false,
  /** The one that's signed in to. */
  workspace: 'ws1',
  room: [] as Uint8Array[],
  roomCleared: false,
  /** Runs when the sync database is read, before anything is decided. */
  whileReading: () => {},
  /** Runs while the copy is being taken out of the offline cache. */
  whileRemoving: () => {},
  reclaim: vi.fn(async (_: string[]) => {}),
}));

vi.mock('../api/relayConnection', () => ({ loadConnection: async () => ({ relayUrl: 'https://relay.example' }) }));
vi.mock('../store/activeWorkspace', () => ({ activeWorkspaceId: () => mocks.workspace }));
vi.mock('../collaboration/SyncStateManager', () => ({
  getSyncStateManager: () => ({ hasPendingChanges: () => mocks.pending }),
}));
vi.mock('../store/trashStore', () => ({ reclaimOrphanedBlobs: mocks.reclaim }));
vi.mock('../store/deviceStorageStore', () => ({
  useDeviceStorageStore: { getState: () => ({ measure: async () => {}, measureLater: () => {} }) },
}));
vi.mock('../storage/RelayDocumentCache', async () => {
  const cached = new Map<string, unknown>();
  return {
    RelayDocumentCache: {
      put: (doc: { id: string }) => cached.set(doc.id, doc),
      get: async (_: string, id: string) => cached.get(id) ?? null,
      has: (_: string, id: string) => cached.has(id),
      remove: async (_: string, id: string) => {
        mocks.whileRemoving();
        cached.delete(id);
      },
      list: () => [...cached.keys()].map((id) => ({ id, workspaceId: 'ws1', size: 10, cachedAt: 1 })),
    },
  };
});
vi.mock('../store/relayDocumentStore', async () => {
  const { create } = await import('zustand');
  return {
    getDocProvider: () => ({ getDocument: mocks.getDocument, getYdoc: mocks.getYdoc, uploadBlobs: mocks.upload }),
    useRelayDocumentStore: create(() => ({ documentCache: {} as Record<string, unknown> })),
  };
});
vi.mock('../collaboration/syncRoom', async (original) => ({
  ...(await original<typeof import('../collaboration/syncRoom')>()),
  // The database is checked in the browser; what's decided about it is tested here.
  clearRoomIf: async (_: string, decide: (updates: Uint8Array[]) => boolean) => {
    mocks.whileReading();
    mocks.roomCleared = decide(mocks.room);
    return mocks.roomCleared;
  },
}));

import { removeOfflineCopy, type CopyStays } from './offlineCopies';
import { RelayError } from '../api/relayClient';
import { RelayDocumentCache } from '../storage/RelayDocumentCache';
import { doneMaking, startMaking } from '../store/beingMade';
import { usePendingSyncPages } from '../store/pendingSyncPages';
import { loadDocumentFromStorage, saveDocumentToStorage, usePersistenceStore } from '../store/persistenceStore';
import { createBoard, createNote, withBoards, type WhiteboardState } from '../types/Whiteboard';

/** Frame an update as the relay's sidecar is. */
function sidecar(update: Uint8Array): Uint8Array {
  const out = new Uint8Array(16 + update.length);
  out.set([0x44, 0x53, 0x4b, 0x59, 1]);
  out.set(update, 16);
  return out;
}

const plan = (extra: Partial<DiagramDocument> = {}): DiagramDocument => ({
  id: 'plan', name: 'Plan', version: 2, createdAt: 1, modifiedAt: 1, isRelayDocument: true,
  pages: {}, pageOrder: [], activePageId: '', ...extra,
});

const PHOTO = 'a1'.repeat(32);
const OLD_PHOTO = 'b2'.repeat(32);
const NOTES = { boards: { b1: { id: 'b1', name: 'B', notes: { n1: {} } } } } as never;
/** A whiteboard with one board, whose note was changed at `changed` or isn't there, and was deleted at `deleted`. */
const board = (changed?: number, deleted?: number) =>
  ({
    boards: { b1: { id: 'b1', name: 'B', notes: changed ? { n1: { id: 'n1', modifiedAt: changed } } : {}, noteOrder: changed ? ['n1'] : [] } },
    boardOrder: ['b1'],
    ...(deleted && { deletedNotes: { 'b1/n1': deleted } }),
  }) as never;
/** A whiteboard whose boards, by name, have these notes in this order: `n1` says “n1”, and `n1: new text` says that. */
const whiteboard = (boards: Record<string, string[]>, extra: object = {}) =>
  ({
    boards: Object.fromEntries(
      Object.entries(boards).map(([name, notes], i) => {
        const written = notes.map((note) => note.split(': ')).map(([id, content = id], at) => ({ ...createNote(id!, 0, 0), content, zIndex: at + 1, modifiedAt: 1 }));
        return [`b${i}`, { ...createBoard(`b${i}`, name), notes: Object.fromEntries(written.map((note) => [note.id, note])), noteOrder: written.map((note) => note.id) }];
      }),
    ),
    boardOrder: Object.keys(boards).map((_, i) => `b${i}`),
    ...extra,
  }) as unknown as WhiteboardState;
/** The format from before there were several boards. */
const oneBoard = () => ({ notes: { n1: { ...createNote('n1', 0, 0), modifiedAt: 1 } }, noteOrder: ['n1'] }) as unknown as WhiteboardState;
const SETTINGS = { pdfSettings: { paper: 'a4', margins: { top: 10, left: 20 } } as never };

/** What the relay has, and a copy of it here. */
function synced(shape: unknown = 'rect'): YDoc {
  const doc = new YDoc();
  doc.getMap('shapes:p1').set('s1', shape);
  mocks.getYdoc.mockResolvedValue(sidecar(encodeStateAsUpdate(doc)));
  mocks.room = [encodeStateAsUpdate(doc)];
  return doc;
}

/** `plan` is cached, was opened here before, and is closed. */
function cached(extra: Partial<DiagramDocument> = {}): void {
  void RelayDocumentCache.put(plan(extra), 'relay.example', 'ws1');
  saveDocumentToStorage(plan(extra));
  usePersistenceStore.setState({
    currentDocumentId: 'other',
    documents: { plan: { id: 'plan', name: 'Plan', pageCount: 0, createdAt: 1, modifiedAt: 1 } },
  });
}

const here = () => ({
  cached: RelayDocumentCache.has('ws1', 'plan'),
  stored: loadDocumentFromStorage('plan') !== null,
  listed: 'plan' in usePersistenceStore.getState().documents,
  room: !mocks.roomCleared,
});
const EVERYTHING = { cached: true, stored: true, listed: true, room: true };

const STAYS: [string, CopyStays, () => void][] = [
  ['it is open here', 'open', () => void usePersistenceStore.setState({ currentDocumentId: 'plan' })],
  ['a save is queued for it', 'unsynced', () => void (mocks.pending = true)],
  ['a page made offline is still to be sent', 'unsynced', () => usePendingSyncPages.getState().markPending('p9', 'plan')],
  ['it’s a new one, and the workspace doesn’t have all of it yet', 'unsynced', () => startMaking(plan(), 'ws1', () => true)],
  [
    'a save of it was refused for good (DSK-315)',
    'unsynced',
    () => localStorage.setItem('docushark-refused-saves', JSON.stringify({ plan: 1 })),
  ],
  ["the refused saves can't be read", 'unsynced', () => localStorage.setItem('docushark-refused-saves', '{torn')],
  ["the workspace can't be asked", 'unreachable', () => void mocks.getDocument.mockRejectedValue(new Error('offline'))],
  ["its state can't be read", 'unreachable', () => void mocks.getYdoc.mockRejectedValue(new Error('offline'))],
  ...[403, 404, 410].map((status): [string, CopyStays, () => void] => [
    `the workspace answers ${status} for it`,
    'gone',
    () => void mocks.getDocument.mockRejectedValue(new RelayError(status, '/api/docs/plan', 'no')),
  ]),
  ['it has whiteboard notes', 'notes', () => cached({ whiteboard: NOTES })],
  ['its PDF settings are nowhere else', 'settings', () => cached(SETTINGS)],
  [
    "a file it uses can't be sent",
    'files',
    () => {
      synced({ type: 'file', blobRef: PHOTO });
      cached({ blobReferences: [PHOTO] });
      mocks.upload.mockResolvedValue({ failed: 1 });
    },
  ],
];

describe('removing an offline copy (DSK-310)', () => {
  beforeEach(() => {
    localStorage.clear();
    doneMaking('plan');
    Object.assign(mocks, { pending: false, workspace: 'ws1', roomCleared: false, whileReading: () => {}, whileRemoving: () => {} });
    usePendingSyncPages.setState({ pending: {} });
    mocks.reclaim.mockClear();
    mocks.getYdoc.mockReset();
    mocks.getDocument.mockReset().mockImplementation(async () => plan());
    mocks.upload.mockReset().mockResolvedValue({ failed: 0 });
    synced();
    cached();
  });

  it('keeps it when another workspace is signed in to by the time its files have been sent', async () => {
    cached({ blobReferences: [PHOTO] });
    mocks.getYdoc.mockResolvedValue(null);
    mocks.upload.mockImplementation(async () => {
      mocks.workspace = 'ws2';
      return { failed: 0 };
    });
    expect(await removeOfflineCopy('plan')).toBe('unreachable');
    expect([mocks.upload.mock.calls.length, here(), mocks.reclaim.mock.calls]).toEqual([1, EVERYTHING, []]);
  });

  it('removes everything kept here for it', async () => {
    expect(await removeOfflineCopy('plan')).toBeNull();
    expect(here()).toEqual({ cached: false, stored: false, listed: false, room: false });
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it('has the files the document uses sent first, and then frees only its own', async () => {
    synced({ type: 'file', blobRef: PHOTO });
    cached({ blobReferences: [PHOTO, OLD_PHOTO] }); // one was taken out of the document since
    expect(await removeOfflineCopy('plan')).toBeNull();
    expect(mocks.upload).toHaveBeenCalledExactlyOnceWith([PHOTO]);
    expect(mocks.reclaim).toHaveBeenCalledExactlyOnceWith([PHOTO, OLD_PHOTO]);
  });

  it('has the files its stored copy left behind sent too, and then forgets them (DSK-315)', async () => {
    synced({ type: 'file', blobRef: PHOTO });
    // Its stored copy went to make room, leaving its files behind.
    localStorage.removeItem('docushark-doc-plan');
    localStorage.setItem('docushark-kept-files', JSON.stringify({ plan: [PHOTO] }));
    expect(await removeOfflineCopy('plan')).toBeNull();
    expect(mocks.upload).toHaveBeenCalledExactlyOnceWith([PHOTO]);
    expect(mocks.reclaim).toHaveBeenCalledExactlyOnceWith([PHOTO]);
    expect(localStorage.getItem('docushark-kept-files')).toBeNull();
  });

  it('has all its files sent when the workspace keeps no sync state for it', async () => {
    mocks.getYdoc.mockResolvedValue(null);
    mocks.room = [];
    cached({ blobReferences: [PHOTO] });
    expect(await removeOfflineCopy('plan')).toBeNull();
    expect(mocks.upload).toHaveBeenCalledExactlyOnceWith([PHOTO]);
  });

  it('removes notes and PDF settings the workspace has too', async () => {
    // They came with the document when it was moved there; keys may be in another order.
    mocks.getDocument.mockResolvedValue(
      plan({ whiteboard: NOTES, pdfSettings: { margins: { left: 20, top: 10 }, paper: 'a4' } as never }),
    );
    // Which board is open, and that it shows, is no one's work.
    cached({ whiteboard: { ...(NOTES as object), activeBoardId: 'b1', isVisible: true } as never, ...SETTINGS });
    expect(await removeOfflineCopy('plan')).toBeNull();
  });

  it.each([
    ['the workspace doesn’t have either', board()],
    ['was changed in the workspace since', board(9)],
    ['the workspace has as deleted too', board(undefined, 5)],
    ['the workspace, with no whiteboard, never had', undefined],
  ])('removes a copy that remembers deleting a note %s', async (_, there) => {
    mocks.getDocument.mockResolvedValue(plan(there && { whiteboard: there }));
    cached({ whiteboard: board(undefined, 5) });
    expect(await removeOfflineCopy('plan')).toBeNull();
  });

  describe('with a whiteboard that differs from the workspace’s, which doesn’t sync', () => {
    const THERE = whiteboard({ Plans: ['n1', 'n2'] });
    /** `n1` changed at this time, in this copy. */
    const changed = (at: number, content: string) => {
      const copy = whiteboard({ Plans: [`n1: ${content}`, 'n2'] });
      copy.boards['b0']!.notes['n1']!.modifiedAt = at;
      return copy;
    };

    it.each<[string, CopyStays, WhiteboardState]>([
      ['a note is only here', 'notes', whiteboard({ Plans: ['n1', 'n2', 'n3'] })],
      ['a note is only here, on a board of its own', 'notes', whiteboard({ Plans: ['n1', 'n2'], Mine: ['n3'] })],
      ['a note was changed here', 'notes', changed(5, 'mine')],
      ['a note was changed here, and another deleted', 'notes', { ...changed(5, 'mine'), deletedNotes: { 'b0/n2': 5 } }],
      ['a note was deleted here that the workspace has', 'whiteboard', whiteboard({ Plans: ['n1'] }, { deletedNotes: { 'b0/n2': 5 } })],
      ['all its notes were deleted here', 'whiteboard', whiteboard({ Plans: [] }, { deletedNotes: { 'b0/n1': 5, 'b0/n2': 5 } })],
      ['a board has another name', 'whiteboard', whiteboard({ Ideas: ['n1', 'n2'] })],
      ['a board without notes is only here', 'whiteboard', whiteboard({ Plans: ['n1', 'n2'], Mine: [] })],
      ['its notes are in another order', 'whiteboard', whiteboard({ Plans: ['n2', 'n1'] })],
    ])('asks first, and then removes it: %s', async (_, asks, mine) => {
      mocks.getDocument.mockResolvedValue(plan({ whiteboard: THERE }));
      cached({ whiteboard: mine });
      expect(await removeOfflineCopy('plan')).toBe(asks);
      expect(here()).toEqual(EVERYTHING);
      expect(await removeOfflineCopy('plan', { [asks]: true })).toBeNull();
      expect(here()).toEqual({ cached: false, stored: false, listed: false, room: false });
    });

    it.each<[string, WhiteboardState, WhiteboardState]>([
      ['changed a note since', whiteboard({ Plans: ['n1', 'n2'] }), changed(5, 'theirs')],
      ['deleted a note since', whiteboard({ Plans: ['n1', 'n2'] }), whiteboard({ Plans: ['n2'] }, { deletedNotes: { 'b0/n1': 5 } })],
      ['added a note since', whiteboard({ Plans: ['n1'] }), whiteboard({ Plans: ['n1', 'n2'] })],
      ['has it in the format with one board', withBoards(oneBoard()), oneBoard()],
      ['has an earlier time for a note, changed here and changed back', changed(5, 'n1'), THERE],
    ])('doesn’t ask when the workspace only %s: opened here, it shows the same', async (_, mine, there) => {
      mocks.getDocument.mockResolvedValue(plan({ whiteboard: there }));
      cached({ whiteboard: mine });
      expect(await removeOfflineCopy('plan')).toBeNull();
    });

    it.each<[string, CopyStays, WhiteboardState, WhiteboardState]>([
      ['a note changed in the one opened here', 'notes', changed(5, 'mine'), THERE],
      ['a note changed in the other', 'notes', THERE, changed(5, 'mine')],
      ['a board’s name in the one opened here, as opening it shows', 'whiteboard', whiteboard({ Ideas: ['n1', 'n2'] }), THERE],
    ])('goes by both copies kept here: %s', async (_, asks, openedHere, other) => {
      mocks.getDocument.mockResolvedValue(plan({ whiteboard: THERE }));
      cached({ whiteboard: openedHere });
      void RelayDocumentCache.put(plan({ whiteboard: other }), 'relay.example', 'ws1');
      expect(await removeOfflineCopy('plan')).toBe(asks);
    });

    it('asks about each thing that goes: a yes to one isn’t a yes to another', async () => {
      mocks.getDocument.mockResolvedValue(plan({ whiteboard: THERE }));
      cached({ whiteboard: changed(5, 'mine'), ...SETTINGS });
      expect(await removeOfflineCopy('plan', { whiteboard: true, settings: true })).toBe('notes');
      expect(await removeOfflineCopy('plan', { notes: true })).toBe('settings');
      expect(here()).toEqual(EVERYTHING);
      expect(await removeOfflineCopy('plan', { notes: true, settings: true })).toBeNull();
    });
  });

  it('removes PDF settings when told to', async () => {
    cached(SETTINGS);
    expect(await removeOfflineCopy('plan', { settings: true })).toBeNull();
    expect(here()).toEqual({ cached: false, stored: false, listed: false, room: false });
  });

  it('leaves the stored copy to a document opened at the last moment', async () => {
    mocks.whileRemoving = () => usePersistenceStore.setState({ currentDocumentId: 'plan' });
    expect(await removeOfflineCopy('plan')).toBeNull();
    expect(here()).toMatchObject({ cached: false, stored: true, listed: true });
  });

  it.each([403, 404, 410])("forgets the files left behind by a copy of a document that's gone (%i), and keeps the rest (DSK-315)", async (status) => {
    localStorage.setItem('docushark-kept-files', JSON.stringify({ plan: [PHOTO], other: [OLD_PHOTO] }));
    mocks.getDocument.mockRejectedValue(new RelayError(status, '/api/docs/plan', 'no'));
    expect(await removeOfflineCopy('plan')).toBe('gone');
    expect(JSON.parse(localStorage.getItem('docushark-kept-files')!)).toEqual({ other: [OLD_PHOTO] });
    expect(here()).toEqual(EVERYTHING);
  });

  it("keeps the files left behind when the workspace can't be asked", async () => {
    localStorage.setItem('docushark-kept-files', JSON.stringify({ plan: [PHOTO] }));
    mocks.getDocument.mockRejectedValue(new Error('offline'));
    expect(await removeOfflineCopy('plan')).toBe('unreachable');
    expect(JSON.parse(localStorage.getItem('docushark-kept-files')!)).toEqual({ plan: [PHOTO] });
  });

  it.each(STAYS)('keeps all of it when %s', async (_, why, arrange) => {
    arrange();
    expect(await removeOfflineCopy('plan')).toBe(why);
    expect(here()).toEqual(EVERYTHING);
    expect(mocks.reclaim).not.toHaveBeenCalled();
  });

  it.each([
    ['an edit', (doc: YDoc) => doc.getMap('shapes:p1').set('s2', 'mine')],
    ['a deletion', (doc: YDoc) => doc.getMap('shapes:p1').delete('s1')],
  ])('keeps all of it when its sync data holds %s the workspace lacks', async (_, change) => {
    const doc = synced();
    change(doc);
    mocks.room = [encodeStateAsUpdate(doc)];
    expect(await removeOfflineCopy('plan')).toBe('unsynced');
    expect(here()).toEqual(EVERYTHING);
  });

  it("keeps all of it when part of its sync data can't be placed yet", async () => {
    const doc = new YDoc();
    doc.getMap('shapes:p1').set('a', 1);
    let last: Uint8Array = new Uint8Array();
    doc.on('update', (update: Uint8Array) => (last = update));
    doc.getMap('shapes:p1').set('b', 2);
    mocks.room = [last]; // what came before it is nowhere
    expect(await removeOfflineCopy('plan')).toBe('unsynced');
    expect(here()).toEqual(EVERYTHING);
  });

  it('keeps all of it when another window has made a page in it offline', async () => {
    usePendingSyncPages.getState().markPending('p1', 'mine'); // this window's own, which the other overwrote
    localStorage.setItem('docushark-pending-sync-pages', JSON.stringify({ state: { pending: { p9: 'plan' } }, version: 0 }));
    expect(await removeOfflineCopy('plan')).toBe('unsynced');
    expect(here()).toEqual(EVERYTHING);
    expect(usePendingSyncPages.getState().pending).toEqual({ p1: 'mine' });
  });

  it('keeps all of it when it was written to while the workspace was being asked', async () => {
    mocks.whileReading = () => saveDocumentToStorage(plan({ whiteboard: NOTES }));
    expect(await removeOfflineCopy('plan')).toBe('unsynced');
    expect(here()).toEqual(EVERYTHING);
  });

  it('keeps all of it when it is opened while the workspace is being asked', async () => {
    mocks.whileReading = () => usePersistenceStore.setState({ currentDocumentId: 'plan' });
    expect(await removeOfflineCopy('plan')).toBe('open');
    expect(here()).toEqual(EVERYTHING);
  });

  it('leaves a personal document alone that has the same id', async () => {
    saveDocumentToStorage(plan({ isRelayDocument: false }));
    expect(await removeOfflineCopy('plan')).toBeNull();
    expect(here()).toMatchObject({ cached: false, stored: true, listed: true });
  });
});
