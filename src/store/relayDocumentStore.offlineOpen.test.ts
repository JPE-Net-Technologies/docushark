/**
 * JP-422 follow-up — opening a relay doc while offline.
 *
 * `docProvider` stays set on a mere disconnect, so it can't be the offline
 * signal; `loadRelayDocument` now treats `navigator.onLine === false` as
 * offline. Offline it (a) serves the persistent cache even if the relay's
 * metadata looks newer, and (b) never attempts a doomed network fetch — it
 * throws a typed error the open path turns into a friendly message.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const cacheMock = vi.hoisted(() => ({
  get: vi.fn(async () => null as unknown),
  put: vi.fn(async () => {}),
  getCachedIdsForHost: vi.fn(() => [] as string[]),
  getMeta: vi.fn(() => null),
  remove: vi.fn(async () => {}),
}));

vi.mock('../storage/RelayDocumentCache', () => ({ RelayDocumentCache: cacheMock }));
vi.mock('../collaboration/SyncStateManager', () => ({
  getSyncStateManager: () => ({ hasPendingChanges: () => false }),
}));

import {
  useRelayDocumentStore,
  RelayDocumentUnavailableOfflineError,
  type DocumentProvider,
} from './relayDocumentStore';
import { RelayError } from '../api/relayClient';
import type { DiagramDocument } from '../types/Document';
import { saveDocumentToStorage } from './persistenceStore';

function doc(id: string, modifiedAt: number): DiagramDocument {
  return {
    id,
    name: id,
    pages: { p1: { id: 'p1', name: 'P1', shapes: {}, shapeOrder: [], createdAt: 0, modifiedAt } },
    pageOrder: ['p1'],
    activePageId: 'p1',
    createdAt: 0,
    modifiedAt,
    version: 1,
  } as unknown as DiagramDocument;
}

function setOnline(online: boolean): void {
  Object.defineProperty(navigator, 'onLine', { value: online, configurable: true });
}

const getDocument = vi.fn(async () => doc('d', 999));
const provider = { getDocument } as unknown as DocumentProvider;

describe('loadRelayDocument — offline open (JP-422)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cacheMock.get.mockResolvedValue(null);
    useRelayDocumentStore.setState({ documentCache: {}, relayDocuments: {}, loadingDocs: new Set() });
    useRelayDocumentStore.getState().setProvider(provider);
  });
  afterEach(() => setOnline(true));

  it('throws a typed error and does NOT fetch when offline and uncached', async () => {
    setOnline(false);
    await expect(useRelayDocumentStore.getState().loadRelayDocument('d')).rejects.toBeInstanceOf(
      RelayDocumentUnavailableOfflineError,
    );
    expect(getDocument).not.toHaveBeenCalled(); // no doomed network fetch
  });

  it('serves a STALE persistent cache when offline (beats failing to open)', async () => {
    // Relay metadata is newer than the cached copy → `isFresh` is false, so
    // online this would refetch. Offline it must still serve the local copy.
    useRelayDocumentStore.setState({ relayDocuments: { d: { modifiedAt: 500 } as never } });
    cacheMock.get.mockResolvedValue(doc('d', 100));
    setOnline(false);

    const loaded = await useRelayDocumentStore.getState().loadRelayDocument('d');
    expect(loaded.id).toBe('d');
    expect(getDocument).not.toHaveBeenCalled();
  });

  it('still fetches over the network when online and uncached (control)', async () => {
    setOnline(true);
    await useRelayDocumentStore.getState().loadRelayDocument('d');
    expect(getDocument).toHaveBeenCalledWith('d');
  });
});

describe('loadRelayDocument — content that is nowhere in the workspace', () => {
  const answers = (status: number) => getDocument.mockRejectedValueOnce(new RelayError(status, '/api/docs/d', 'no'));
  const load = (opts?: { orCopyHere?: boolean }) => useRelayDocumentStore.getState().loadRelayDocument('d', opts);
  const store = (modifiedAt: number, isRelayDocument = true) => saveDocumentToStorage({ ...doc('d', modifiedAt), isRelayDocument });

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    cacheMock.get.mockResolvedValue(null);
    // The list has a later time than any copy here.
    useRelayDocumentStore.setState({ documentCache: {}, relayDocuments: { d: { modifiedAt: 500 } as never }, loadingDocs: new Set() });
    useRelayDocumentStore.getState().setProvider(provider);
  });

  it.each([
    ['the stored one, the newer', 100, 200, 200],
    ['the offline one, the newer', 200, 100, 200],
    ['the only one, stored', null, 100, 100],
    ['the only one, offline', 100, null, 100],
  ])('gives the copy this device has when it may: %s', async (_, offline, stored, expected) => {
    if (offline) cacheMock.get.mockResolvedValue(doc('d', offline));
    if (stored) store(stored);
    answers(404);
    expect((await load({ orCopyHere: true })).modifiedAt).toBe(expected);
  });

  it('fails without a copy, with a personal document of that id, and for whoever wants the workspace’s copy', async () => {
    answers(404);
    await expect(load({ orCopyHere: true })).rejects.toMatchObject({ status: 404 });
    store(200, false);
    answers(404);
    await expect(load({ orCopyHere: true })).rejects.toMatchObject({ status: 404 });
    store(200);
    answers(404);
    await expect(load()).rejects.toMatchObject({ status: 404 });
  });

  it('fails when the workspace couldn’t say, whatever is here', async () => {
    store(200);
    answers(503);
    await expect(load({ orCopyHere: true })).rejects.toMatchObject({ status: 503 });
  });
});
