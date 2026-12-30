/**
 * Coverage for `refreshStaleCachedDocuments`'s reconciliation behavior.
 *
 * The cache is host-scoped: every entry remembers which relay it came
 * from. The staleness sweep must only look at entries from the
 * currently-connected relay, and entries that are no longer on that
 * relay are reconciled via the JP-175 strand path — the local copy is
 * preserved in Trash (or demoted if open) and the cache entry removed —
 * rather than being silently dropped on reconnect.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// `vi.mock` is hoisted above all imports, so the mock object has to be
// declared via `vi.hoisted` to be referenceable from inside the factory.
const cacheMock = vi.hoisted(() => ({
  // JP-370: the sweep is now WORKSPACE-scoped — `getCachedIds(workspaceId)`
  // returns only the active workspace's cached docs (was host-scoped).
  getCachedIds: vi.fn<(a0: string) => string[]>(() => []),
  getMeta: vi.fn<(a0: string, a1: string) => { cachedAt: number; relayId: string } | null>(() => null),
  remove: vi.fn<(a0: string, a1: string) => Promise<void>>(async () => {}),
  // The strand path reads the cached bytes before removing. Default: no bytes
  // (nothing to preserve → the entry is just cleaned up).
  get: vi.fn<(a0: string, a1: string) => Promise<unknown>>(async () => null),
}));

vi.mock('../storage/RelayDocumentCache', () => ({
  RelayDocumentCache: cacheMock,
}));

const syncManagerMock = vi.hoisted(() => ({
  hasPendingChanges: vi.fn<(a0: string) => boolean>(() => false),
}));

vi.mock('../collaboration/SyncStateManager', () => ({
  getSyncStateManager: () => syncManagerMock,
}));

const prefetchYdoc = vi.hoisted(() => vi.fn<(docId: string, options: object) => Promise<string>>(async () => 'seeded'));
vi.mock('../collaboration/prefetchYdoc', () => ({ prefetchYdoc }));

import { useRelayDocumentStore } from './relayDocumentStore';
import { useConnectionStore } from './connectionStore';
import { RelayError } from '../api/relayClient';
import type { DocumentProvider } from './relayDocumentStore';
import type { DocumentMetadata } from '../types/Document';

function makeMeta(id: string, modifiedAt = 100): DocumentMetadata {
  return {
    id,
    name: id,
    pageCount: 1,
    ownerId: 'admin-1',
    ownerName: 'admin',
    createdAt: 1,
    modifiedAt,
    isRelayDocument: true,
  };
}

const noopProvider: DocumentProvider = {
  listDocuments: async () => [],
  getDocument: async () => {
    throw new RelayError(404, '', 'not found');
  },
  saveDocument: async () => ({ newVersion: 1 }),
  deleteDocument: async () => {},
};

describe('refreshStaleCachedDocuments — workspace-scoped eviction', () => {
  beforeEach(() => {
    cacheMock.getCachedIds.mockReset();
    cacheMock.getMeta.mockReset();
    cacheMock.remove.mockReset();
    cacheMock.remove.mockResolvedValue(undefined);
    cacheMock.get.mockReset();
    cacheMock.get.mockResolvedValue(null);
    syncManagerMock.hasPendingChanges.mockReset();
    syncManagerMock.hasPendingChanges.mockReturnValue(false);

    useRelayDocumentStore.getState().setProvider(noopProvider);
    useRelayDocumentStore.setState({ relayDocuments: {}, documentCache: {} });
    // No token on the connection → activeWorkspaceId() resolves to 'default'.
    useConnectionStore.setState({
      host: { address: 'localhost:9876', url: 'http://localhost:9876' },
      token: null,
    });
  });

  it('reconciles cached docs that this workspace no longer has (strand + clean up)', async () => {
    cacheMock.getCachedIds.mockReturnValue(['ghost-A', 'ghost-B']);
    // Server returned an empty doc list — both cache entries are orphans.

    await useRelayDocumentStore.getState().refreshStaleCachedDocuments();

    expect(cacheMock.getCachedIds).toHaveBeenCalledWith('default');
    // Removal happens after the strand path reads the bytes (async), so wait
    // for the deferred cleanup to land.
    await vi.waitFor(() => {
      expect(cacheMock.remove).toHaveBeenCalledWith('default', 'ghost-A');
      expect(cacheMock.remove).toHaveBeenCalledWith('default', 'ghost-B');
    });
  });

  describe('the sync data of a copy (DSK-318)', () => {
    const refresh = async () => {
      prefetchYdoc.mockClear();
      await useRelayDocumentStore.getState().refreshStaleCachedDocuments();
      return prefetchYdoc.mock.calls.map(([docId]) => docId);
    };
    const loadRelayDocument = vi.fn(async () => ({}));
    const inWorkspace = (id: string) => localStorage.setItem('docushark-last-workspace-id', id);

    beforeEach(() => {
      localStorage.clear();
      prefetchYdoc.mockReset().mockResolvedValue('seeded');
      loadRelayDocument.mockClear();
      cacheMock.getCachedIds.mockReturnValue(['changed', 'same']);
      cacheMock.getMeta.mockReturnValue({ cachedAt: 200, relayId: 'localhost:9876' });
      useRelayDocumentStore.setState({
        relayDocuments: { changed: makeMeta('changed', 300), same: makeMeta('same', 50) },
        loadRelayDocument,
      } as never);
    });

    it('is refreshed with it, and once for every copy', async () => {
      inWorkspace('first');
      expect(await refresh()).toEqual(['changed', 'same']);
      expect(prefetchYdoc).toHaveBeenCalledWith('same', { refresh: true });
      expect(await refresh()).toEqual(['changed']);
      inWorkspace('second');
      expect(await refresh()).toEqual(['changed', 'same']);
    });

    it.each([['worked', 'seeded', ['changed']], ['failed', 'failed', ['changed', 'same']]])(
      'when all of that %s, the next start does what is left',
      async (_, result, next) => {
        inWorkspace('third');
        prefetchYdoc.mockImplementation(async (docId) => (docId === 'same' ? result : 'seeded'));
        const state = useRelayDocumentStore.getState();
        vi.resetModules(); // a start of the app
        for (const expected of [['changed', 'same'], next]) {
          const { useRelayDocumentStore: started } = await import('./relayDocumentStore');
          started.getState().setProvider(noopProvider);
          started.setState({ relayDocuments: state.relayDocuments, loadRelayDocument } as never);
          for (const tried of [expected, ['changed']]) {
            prefetchYdoc.mockClear();
            await started.getState().refreshStaleCachedDocuments();
            expect(prefetchYdoc.mock.calls.map(([docId]) => docId)).toEqual(tried);
          }
          vi.resetModules();
        }
      },
    );

    it('comes first: while it fails, the copy stays stale and both are tried again', async () => {
      prefetchYdoc.mockResolvedValue('failed');
      await refresh();
      expect(loadRelayDocument).not.toHaveBeenCalled();
      prefetchYdoc.mockResolvedValue('unavailable'); // as without sync data on the relay
      await refresh();
      expect(loadRelayDocument).toHaveBeenCalledExactlyOnceWith('changed');
    });
  });

  // The list can be from just before it was made, or from a relay that has only started.
  it.each([
    ['has it all the same', async () => ({ id: 'made-since' }) as never],
    ['can’t say', async () => { throw new RelayError(503, '', 'busy'); }],
    ['can’t be reached', async () => { throw new TypeError('Failed to fetch'); }],
  ])('keeps one that’s missing from the list when the workspace %s', async (_, getDocument) => {
    cacheMock.getCachedIds.mockReturnValue(['made-since']);
    useRelayDocumentStore.getState().setProvider({ ...noopProvider, getDocument });
    await useRelayDocumentStore.getState().refreshStaleCachedDocuments();
    await new Promise((done) => setTimeout(done, 20));
    expect(cacheMock.remove).not.toHaveBeenCalled();
  });

  it('asks about ten that are missing from the list at a time, and leaves the rest for the next one', async () => {
    const missing = Array.from({ length: 12 }, (_, i) => `missing-${i}`);
    cacheMock.getCachedIds.mockReturnValue(missing);
    const getDocument = vi.fn(noopProvider.getDocument);
    useRelayDocumentStore.getState().setProvider({ ...noopProvider, getDocument });
    await useRelayDocumentStore.getState().refreshStaleCachedDocuments();
    await vi.waitFor(() => expect(cacheMock.remove).toHaveBeenCalledTimes(10));
    expect(getDocument.mock.calls.map(([id]) => id)).toEqual(missing.slice(0, 10));
  });

  it('leaves docs the server still has alone', async () => {
    cacheMock.getCachedIds.mockReturnValue(['present']);
    cacheMock.getMeta.mockReturnValue({ cachedAt: 200, relayId: 'localhost:9876' });
    useRelayDocumentStore.setState({
      relayDocuments: { present: makeMeta('present', 50) }, // modifiedAt < cachedAt → fresh
    });

    await useRelayDocumentStore.getState().refreshStaleCachedDocuments();

    expect(cacheMock.remove).not.toHaveBeenCalled();
  });

  it('never touches entries from other workspaces', async () => {
    // getCachedIds is workspace-scoped: a doc cached under a different
    // workspace simply isn't returned for the active one, so it's safe.
    cacheMock.getCachedIds.mockReturnValue([]);

    await useRelayDocumentStore.getState().refreshStaleCachedDocuments();

    expect(cacheMock.remove).not.toHaveBeenCalled();
  });

  it('preserves an orphan that still has unsynced offline edits queued (JP-106)', async () => {
    // Server no longer lists this doc, but it has edits waiting in the
    // sync queue — evicting it would destroy unsynced work before replay.
    cacheMock.getCachedIds.mockReturnValue(['orphan-with-edits']);
    syncManagerMock.hasPendingChanges.mockImplementation(
      (id) => id === 'orphan-with-edits',
    );

    await useRelayDocumentStore.getState().refreshStaleCachedDocuments();

    expect(syncManagerMock.hasPendingChanges).toHaveBeenCalledWith('orphan-with-edits');
    expect(cacheMock.remove).not.toHaveBeenCalled();
  });

  it('clears any in-memory shadow of the stranded doc', async () => {
    cacheMock.getCachedIds.mockReturnValue(['orphan']);
    useRelayDocumentStore.setState({
      documentCache: {
        orphan: {
          id: 'orphan',
          name: 'orphan',
          pages: {},
          pageOrder: ['p1'],
          activePageId: 'p1',
          createdAt: 0,
          modifiedAt: 0,
          version: 1,
        } as never,
      },
    });

    await useRelayDocumentStore.getState().refreshStaleCachedDocuments();

    expect(useRelayDocumentStore.getState().documentCache).not.toHaveProperty('orphan');
  });
});
