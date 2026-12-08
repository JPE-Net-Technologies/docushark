/** Removing a workspace document's offline copy from this device (DSK-310). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Doc as YDoc, encodeStateAsUpdate } from 'yjs';
import type { DiagramDocument } from '../types/Document';

const mocks = vi.hoisted(() => ({
  getYdoc: vi.fn<(id: string) => Promise<Uint8Array | null>>(),
  pending: false,
  room: [] as Uint8Array[],
  roomCleared: false,
  /** Runs when the sync database is read, before anything is decided. */
  whileReading: () => {},
  reclaim: vi.fn(async () => {}),
}));

vi.mock('../api/relayConnection', () => ({ loadConnection: async () => ({ relayUrl: 'https://relay.example' }) }));
vi.mock('../store/activeWorkspace', () => ({ activeWorkspaceId: () => 'ws1' }));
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
      remove: async (_: string, id: string) => void cached.delete(id),
      list: () => [...cached.keys()].map((id) => ({ id, workspaceId: 'ws1', size: 10, cachedAt: 1 })),
    },
  };
});
vi.mock('../store/relayDocumentStore', async () => {
  const { create } = await import('zustand');
  return {
    getDocProvider: () => ({ getYdoc: mocks.getYdoc }),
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

import { offlineCopyLoses, removeOfflineCopy, type CopyStays } from './offlineCopies';
import { RelayDocumentCache } from '../storage/RelayDocumentCache';
import { loadDocumentFromStorage, saveDocumentToStorage, usePersistenceStore } from '../store/persistenceStore';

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

/** What the relay has, and a copy of it here. */
function synced(): YDoc {
  const doc = new YDoc();
  doc.getMap('shapes:p1').set('s1', 'rect');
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
  ["the workspace can't be asked", 'unreachable', () => void mocks.getYdoc.mockRejectedValue(new Error('offline'))],
  ['it has whiteboard notes', 'notes', () => cached({ whiteboard: { boards: { b1: { id: 'b1', name: 'B', notes: { n1: {} } } } } as never })],
];

describe('removing an offline copy (DSK-310)', () => {
  beforeEach(() => {
    localStorage.clear();
    Object.assign(mocks, { pending: false, roomCleared: false, whileReading: () => {} });
    mocks.reclaim.mockClear();
    mocks.getYdoc.mockReset();
    synced();
    cached();
  });

  it('removes everything kept here for it, and then files nothing else uses', async () => {
    expect(await removeOfflineCopy('plan')).toBeNull();
    expect(here()).toEqual({ cached: false, stored: false, listed: false, room: false });
    expect(mocks.reclaim).toHaveBeenCalledOnce();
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

  it('says when PDF settings would go with it', () => {
    expect(offlineCopyLoses('plan')).toBe(false);
    saveDocumentToStorage(plan({ pdfSettings: { paper: 'a4' } as never }));
    expect(offlineCopyLoses('plan')).toBe(true);
    saveDocumentToStorage(plan({ isRelayDocument: false, pdfSettings: { paper: 'a4' } as never }));
    expect(offlineCopyLoses('plan')).toBe(false); // a personal document's, which stays
  });
});
