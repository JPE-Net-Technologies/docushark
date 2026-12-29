import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';

// Mock the relay-facing deps; use the REAL collectionStore.
vi.mock('./relayDocumentStore', () => ({
  getDocProvider: vi.fn(),
  isCloudSignedIn: vi.fn(() => true),
  useRelayDocumentStore: { getState: vi.fn() },
}));
vi.mock('../collaboration/SyncStateManager', () => ({
  getSyncStateManager: vi.fn(() => ({ hasPendingChanges: () => false })),
}));
vi.mock('./documentRegistry', () => ({
  useDocumentRegistry: { getState: vi.fn() },
}));
vi.mock('./notificationStore', () => ({
  useNotificationStore: { getState: vi.fn() },
}));

import {
  syncedActions,
  reconcileFromRelay,
  assignDocumentsScoped,
  resetWorkspaceSync,
} from './collectionSync';
import { useCollectionStore } from './collectionStore';
import { getDocProvider, isCloudSignedIn, useRelayDocumentStore } from './relayDocumentStore';
import { getSyncStateManager } from '../collaboration/SyncStateManager';
import { useDocumentRegistry } from './documentRegistry';
import { useNotificationStore } from './notificationStore';
import { useConnectionStore } from './connectionStore';
import type { DocumentMetadata } from '../types/Document';
import type { RelayCollectionDef } from '../api/relayClient';

const getDocProviderMock = getDocProvider as unknown as Mock;
const relayGetState = useRelayDocumentStore.getState as unknown as Mock;
const authedMock = isCloudSignedIn as unknown as Mock;
const syncMgrMock = getSyncStateManager as unknown as Mock;
const registryGetState = useDocumentRegistry.getState as unknown as Mock;
const notifyGetState = useNotificationStore.getState as unknown as Mock;
const warningSpy = vi.fn();

// `version: null` = a pre-JP-424 relay whose GET carries no version field.
function makeProvider(defs: RelayCollectionDef[], version: number | null = 1) {
  return {
    getCollections: vi.fn(
      async (): Promise<{ collections: RelayCollectionDef[]; version?: number }> => ({
        collections: defs.map((d) => ({ ...d })),
        ...(version !== null ? { version } : {}),
      }),
    ),
    setCollections: vi.fn(
      async (_defs: RelayCollectionDef[], _expectedVersion?: number): Promise<void> => {},
    ),
    setDocumentCollection: vi.fn(async (_docId: string, _collectionId: string | null): Promise<void> => {}),
  };
}
function meta(id: string, collectionId?: string): DocumentMetadata {
  return { id, name: id, pageCount: 1, modifiedAt: 1, createdAt: 1, ...(collectionId ? { collectionId } : {}) };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  vi.clearAllMocks();
  useCollectionStore.getState().reset();
  authedMock.mockReturnValue(true);
  relayGetState.mockReturnValue({ isRelayDocument: () => true });
  syncMgrMock.mockReturnValue({ hasPendingChanges: () => false });
  warningSpy.mockClear();
  notifyGetState.mockReturnValue({ warning: warningSpy });
  // Default: no registry record (docScopeOf falls back to isRelayDocument).
  registryGetState.mockReturnValue({ getRecord: () => undefined });
});

describe('somebody who only views the workspace', () => {
  const infoSpy = vi.fn();
  const names = () => Object.values(useCollectionStore.getState().collections).map((c) => `${c.name} (${c.scope})`);

  beforeEach(() => {
    infoSpy.mockClear();
    notifyGetState.mockReturnValue({ warning: warningSpy, info: infoSpy });
    const theirs = useCollectionStore.getState().createCollection('Theirs', undefined, 'workspace');
    const mine = useCollectionStore.getState().createCollection('Mine', undefined, 'local');
    useConnectionStore.setState({ user: { id: 'dev', username: 'dev', role: 'viewer' } });
    ids = { theirs, mine };
    return () => useConnectionStore.setState({ user: null });
  });
  let ids = { theirs: '', mine: '' };

  it('makes collections on the device', async () => {
    const provider = makeProvider([]);
    getDocProviderMock.mockReturnValue(provider);
    syncedActions.createCollection('Reading list');
    await flush();
    expect(names()).toContain('Reading list (local)');
    expect(provider.setCollections).not.toHaveBeenCalled();
    expect(infoSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['make', () => syncedActions.createCollection('New', undefined, 'workspace')],
    ['rename', () => syncedActions.renameCollection(ids.theirs, 'Changed')],
    ['recolour', () => syncedActions.recolorCollection(ids.theirs, '#ff0000')],
    ['delete', () => syncedActions.deleteCollection(ids.theirs)],
  ])('can’t %s one of the workspace’s, and is told', async (_what, change) => {
    const provider = makeProvider([{ id: ids.theirs, name: 'Theirs', order: 0 }]);
    getDocProviderMock.mockReturnValue(provider);
    const before = structuredClone(useCollectionStore.getState().collections);
    change();
    await flush();
    expect(useCollectionStore.getState().collections).toEqual(before);
    expect(provider.setCollections).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalledWith('You can only view this workspace, so its collections stay as they are.');
  });

  it('changes their own as ever, and sends nothing', async () => {
    const provider = makeProvider([{ id: ids.theirs, name: 'Theirs', order: 0 }]);
    getDocProviderMock.mockReturnValue(provider);
    syncedActions.renameCollection(ids.mine, 'Mine, renamed');
    syncedActions.reorderCollections([ids.mine, ids.theirs]);
    await flush();
    expect(names()).toContain('Mine, renamed (local)');
    syncedActions.deleteCollection(ids.mine);
    await flush();
    expect(names()).toEqual(['Theirs (workspace)']);
    expect(provider.setCollections).not.toHaveBeenCalled();
    expect(infoSpy).not.toHaveBeenCalled();
  });
});

describe('collectionSync write-through (JP-159)', () => {
  it('pushes membership for a relay doc, skips a local doc', async () => {
    const provider = makeProvider([{ id: 'A', name: 'A', order: 0 }]);
    getDocProviderMock.mockReturnValue(provider);
    relayGetState.mockReturnValue({ isRelayDocument: (id: string) => id === 'relayDoc' });
    await reconcileFromRelay([]); // knownCollectionIds = {A}

    syncedActions.assignDocuments(['relayDoc'], 'A');
    await vi.waitFor(() => expect(provider.setDocumentCollection).toHaveBeenCalledWith('relayDoc', 'A'));

    syncedActions.assignDocuments(['localDoc'], 'A');
    await flush();
    expect(provider.setDocumentCollection).not.toHaveBeenCalledWith('localDoc', 'A');
  });

  it('pushDefinitions is read-modify-write — never PUTs foreign store collections', async () => {
    const provider = makeProvider([{ id: 'A', name: 'A', order: 0 }]);
    getDocProviderMock.mockReturnValue(provider);
    // A foreign collection exists in the GLOBAL store (e.g. another workspace).
    const foreignId = useCollectionStore.getState().createCollection('Foreign');

    const newId = syncedActions.createCollection('Created');
    await vi.waitFor(() => expect(provider.setCollections).toHaveBeenCalled());
    const putCalls = provider.setCollections.mock.calls;
    const put = putCalls[putCalls.length - 1]![0] as RelayCollectionDef[];
    const ids = put.map((d) => d.id);
    expect(ids).toContain('A'); // the workspace's existing def, from getCollections
    expect(ids).toContain(newId); // the new one
    expect(ids).not.toContain(foreignId); // the global-store foreign def is never pushed
  });

  it('skips a membership push to a collection not in the connected workspace', async () => {
    const provider = makeProvider([{ id: 'A', name: 'A', order: 0 }]);
    getDocProviderMock.mockReturnValue(provider);
    await reconcileFromRelay([]); // known = {A}

    syncedActions.assignDocuments(['d'], 'B'); // B not in workspace
    await flush();
    expect(provider.setDocumentCollection).not.toHaveBeenCalled();

    syncedActions.assignDocuments(['d'], 'A'); // A is known
    await vi.waitFor(() => expect(provider.setDocumentCollection).toHaveBeenCalledWith('d', 'A'));
  });

  it('offline (unauthenticated) is a no-op, never throws', async () => {
    authedMock.mockReturnValue(false);
    const provider = makeProvider([]);
    getDocProviderMock.mockReturnValue(provider);

    expect(() => syncedActions.createCollection('X')).not.toThrow();
    syncedActions.assignDocuments(['d'], 'X');
    await flush();
    expect(provider.setCollections).not.toHaveBeenCalled();
    expect(provider.setDocumentCollection).not.toHaveBeenCalled();
  });
});

describe('collectionSync reconcileFromRelay (JP-159)', () => {
  it('hydrates relay defs + memberships, leaves local-doc assignments untouched', async () => {
    const provider = makeProvider([{ id: 'A', name: 'Alpha', order: 0, color: '#fff' }]);
    getDocProviderMock.mockReturnValue(provider);
    // Seed a genuinely local-scoped collection + assignment that reconcile
    // must NOT touch (JP-424: workspace-scoped defs absent from the relay are
    // pruned, so the seam matters).
    const localCol = useCollectionStore.getState().createCollection('Local', undefined, 'local');
    useCollectionStore.getState().assignDocument('localDoc', localCol);

    await reconcileFromRelay([meta('d1', 'A'), meta('d2')]);

    const st = useCollectionStore.getState();
    expect(st.collections['A']?.name).toBe('Alpha');
    expect(typeof st.collections['A']?.createdAt).toBe('number');
    expect(st.assignments['d1']).toBe('A'); // relay membership applied
    expect(st.assignments['d2']).toBeUndefined(); // relay-absent → cleared
    expect(st.assignments['localDoc']).toBe(localCol); // local doc untouched
    expect(st.collections[localCol]).toBeDefined(); // local def preserved
  });

  it('prunes workspace defs the relay no longer has, plus their assignments (JP-424)', async () => {
    // Seed a workspace def that another client has since deleted on the relay.
    useCollectionStore.getState().hydrateFromRelay({
      definitions: [{ id: 'gone', name: 'Gone', order: 0, createdAt: 1 }],
      memberships: { d9: 'gone' },
    });
    const provider = makeProvider([{ id: 'A', name: 'A', order: 0 }]);
    getDocProviderMock.mockReturnValue(provider);

    await reconcileFromRelay([]);

    const st = useCollectionStore.getState();
    expect(st.collections['gone']).toBeUndefined(); // ghost def pruned
    expect(st.assignments['d9']).toBeUndefined(); // its assignment dropped
    expect(st.collections['A']).toBeDefined(); // relay set hydrated
  });

  it('keeps an unconfirmed created def across a prune when its push failed (JP-424)', async () => {
    const provider = makeProvider([]);
    provider.setCollections.mockRejectedValue(new Error('relay down'));
    getDocProviderMock.mockReturnValue(provider);

    const newId = syncedActions.createCollection('Fresh');
    await flush();
    expect(useCollectionStore.getState().collections[newId]).toBeDefined();

    // Reconcile sees a relay set without the new id — it must survive.
    await reconcileFromRelay([]);
    expect(useCollectionStore.getState().collections[newId]).toBeDefined();
  });

  it('does NOT clear a relay doc with a pending queued save (clear-guard)', async () => {
    syncMgrMock.mockReturnValue({ hasPendingChanges: (id: string) => id === 'd2' });
    const provider = makeProvider([{ id: 'A', name: 'A', order: 0 }]);
    getDocProviderMock.mockReturnValue(provider);
    useCollectionStore.getState().hydrateFromRelay({
      definitions: [{ id: 'A', name: 'A', order: 0, createdAt: 1 }],
      memberships: { d2: 'A' },
    });

    await reconcileFromRelay([meta('d2')]); // relay reports no membership for d2

    expect(useCollectionStore.getState().assignments['d2']).toBe('A'); // preserved (pending save)
  });

  it('tags reconciled definitions workspace-scoped', async () => {
    const provider = makeProvider([{ id: 'A', name: 'A', order: 0 }]);
    getDocProviderMock.mockReturnValue(provider);
    await reconcileFromRelay([]);
    expect(useCollectionStore.getState().collections['A']?.scope).toBe('workspace');
  });
});

describe('collectionSync scope (JP-366)', () => {
  function registryOf(scopeById: Record<string, 'local' | 'remote' | 'cached'>) {
    registryGetState.mockReturnValue({
      getRecord: (id: string) => (scopeById[id] ? { type: scopeById[id] } : undefined),
    });
  }

  it('createCollection scope follows auth: workspace when signed in, local when not', () => {
    authedMock.mockReturnValue(true);
    getDocProviderMock.mockReturnValue(makeProvider([]));
    const ws = syncedActions.createCollection('Team');
    expect(useCollectionStore.getState().collections[ws]?.scope).toBe('workspace');

    authedMock.mockReturnValue(false);
    const local = syncedActions.createCollection('Personal');
    expect(useCollectionStore.getState().collections[local]?.scope).toBe('local');
  });

  it('assigns when document and collection scopes match (no warning)', () => {
    const ws = syncedActions.createCollection('Team', undefined, 'workspace');
    registryOf({ wsDoc: 'remote' });

    assignDocumentsScoped(['wsDoc'], ws);

    expect(useCollectionStore.getState().assignments['wsDoc']).toBe(ws);
    expect(warningSpy).not.toHaveBeenCalled();
  });

  it('blocks a local doc from a workspace collection, with a warning', () => {
    const ws = syncedActions.createCollection('Team', undefined, 'workspace');
    registryOf({ localDoc: 'local' });

    assignDocumentsScoped(['localDoc'], ws);

    expect(useCollectionStore.getState().assignments['localDoc']).toBeUndefined();
    expect(warningSpy).toHaveBeenCalledTimes(1);
  });

  it('blocks a workspace doc from a local collection, with a warning', () => {
    const local = syncedActions.createCollection('Personal', undefined, 'local');
    registryOf({ wsDoc: 'cached' }); // cached relay doc = workspace scope

    assignDocumentsScoped(['wsDoc'], local);

    expect(useCollectionStore.getState().assignments['wsDoc']).toBeUndefined();
    expect(warningSpy).toHaveBeenCalledTimes(1);
  });

  it('partitions a mixed selection: assigns matches, skips + warns on the rest', () => {
    const ws = syncedActions.createCollection('Team', undefined, 'workspace');
    registryOf({ wsDoc: 'remote', localDoc: 'local' });

    assignDocumentsScoped(['wsDoc', 'localDoc'], ws);

    const st = useCollectionStore.getState();
    expect(st.assignments['wsDoc']).toBe(ws); // matched
    expect(st.assignments['localDoc']).toBeUndefined(); // skipped
    expect(warningSpy).toHaveBeenCalledTimes(1);
  });

  it('removal (null) bypasses the guard regardless of scope', () => {
    const ws = syncedActions.createCollection('Team', undefined, 'workspace');
    useCollectionStore.getState().assignDocument('localDoc', ws); // force a (cross-scope) membership
    registryOf({ localDoc: 'local' });

    assignDocumentsScoped(['localDoc'], null);

    expect(useCollectionStore.getState().assignments['localDoc']).toBeUndefined();
    expect(warningSpy).not.toHaveBeenCalled();
  });

  it('resetWorkspaceSync forgets the known workspace set so the membership gate reopens (JP-366)', async () => {
    const provider = makeProvider([{ id: 'A', name: 'A', order: 0 }]);
    getDocProviderMock.mockReturnValue(provider);
    await reconcileFromRelay([]); // known = {A}

    syncedActions.assignDocuments(['d'], 'B'); // B not in workspace → gated out
    await flush();
    expect(provider.setDocumentCollection).not.toHaveBeenCalled();

    resetWorkspaceSync(); // forget {A}

    syncedActions.assignDocuments(['d'], 'B'); // gate empty now → push allowed
    await vi.waitFor(() => expect(provider.setDocumentCollection).toHaveBeenCalledWith('d', 'B'));
  });
});

describe('collectionSync versioned definitions (JP-424)', () => {
  it('sends the fetched registry version as expectedVersion on PUT', async () => {
    const provider = makeProvider([{ id: 'A', name: 'A', order: 0 }], 7);
    getDocProviderMock.mockReturnValue(provider);

    syncedActions.createCollection('Created');
    await vi.waitFor(() => expect(provider.setCollections).toHaveBeenCalled());

    const [, expectedVersion] = provider.setCollections.mock.calls[0]!;
    expect(expectedVersion).toBe(7);
  });

  it('a version-less GET (pre-JP-424 relay) degrades to the legacy blind write', async () => {
    const provider = makeProvider([{ id: 'A', name: 'A', order: 0 }], null);
    getDocProviderMock.mockReturnValue(provider);

    syncedActions.createCollection('Created');
    await vi.waitFor(() => expect(provider.setCollections).toHaveBeenCalled());

    const [, expectedVersion] = provider.setCollections.mock.calls[0]!;
    expect(expectedVersion).toBeUndefined();
  });

  it('rebases exactly once on a version conflict: fresh GET, re-applied transform', async () => {
    const { VersionConflictError } = await import('../api/relayClient');
    const provider = makeProvider([]);
    // First GET: v1, set {A}. Second GET (after conflict): v2, set {A, B} —
    // another client added B between our GET and PUT.
    provider.getCollections
      .mockResolvedValueOnce({ collections: [{ id: 'A', name: 'A', order: 0 }], version: 1 })
      .mockResolvedValueOnce({
        collections: [
          { id: 'A', name: 'A', order: 0 },
          { id: 'B', name: 'B', order: 1 },
        ],
        version: 2,
      });
    provider.setCollections
      .mockRejectedValueOnce(new VersionConflictError('/api/collections', 2))
      .mockResolvedValueOnce(undefined);
    getDocProviderMock.mockReturnValue(provider);

    const newId = syncedActions.createCollection('Created');
    await vi.waitFor(() => expect(provider.setCollections).toHaveBeenCalledTimes(2));

    const [retryDefs, retryVersion] = provider.setCollections.mock.calls[1]! as [
      RelayCollectionDef[],
      number | undefined,
    ];
    const ids = retryDefs.map((d) => d.id);
    expect(ids).toContain('B'); // rebase picked up the other client's write
    expect(ids).toContain(newId); // and re-applied our transform
    expect(retryVersion).toBe(2); // conditional on the fresh version
  });

  it('a second consecutive conflict is swallowed (best-effort, heals on reconcile)', async () => {
    const { VersionConflictError } = await import('../api/relayClient');
    const provider = makeProvider([{ id: 'A', name: 'A', order: 0 }]);
    provider.setCollections.mockRejectedValue(new VersionConflictError('/api/collections', 9));
    getDocProviderMock.mockReturnValue(provider);

    expect(() => syncedActions.createCollection('Created')).not.toThrow();
    await vi.waitFor(() => expect(provider.setCollections).toHaveBeenCalledTimes(2));
    await flush(); // no third attempt, no unhandled rejection
    expect(provider.setCollections).toHaveBeenCalledTimes(2);
  });

  it('a successful push confirms the created id (later prune may drop it if relay-deleted)', async () => {
    const provider = makeProvider([]);
    getDocProviderMock.mockReturnValue(provider);

    const newId = syncedActions.createCollection('Created');
    await vi.waitFor(() => expect(provider.setCollections).toHaveBeenCalled());

    // Push confirmed → the id is no longer shielded: a reconcile whose relay
    // set lacks it (deleted by another client) now prunes it.
    await reconcileFromRelay([]);
    expect(useCollectionStore.getState().collections[newId]).toBeUndefined();
  });
});
