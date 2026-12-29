import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';

// Mock the relay-facing deps; use the REAL collectionStore and notifications.
vi.mock('./relayDocumentStore', () => ({
  getDocProvider: vi.fn(),
  useRelayDocumentStore: { getState: vi.fn() },
}));
vi.mock('../collaboration/SyncStateManager', () => ({
  getSyncStateManager: vi.fn(() => ({ hasPendingChanges: () => false })),
}));
vi.mock('./documentRegistry', () => ({
  useDocumentRegistry: { getState: vi.fn() },
}));

import { syncedActions, reconcileFromRelay, assignDocumentsScoped, mayMoveDocument } from './collectionSync';
import { activeWorkspaceId } from './activeWorkspace';
import { useCollectionStore } from './collectionStore';
import { getDocProvider, useRelayDocumentStore } from './relayDocumentStore';
import { getSyncStateManager } from '../collaboration/SyncStateManager';
import { useDocumentRegistry } from './documentRegistry';
import { useNotificationStore } from './notificationStore';
import { useConnectionStore } from './connectionStore';
import {
  collectionOfDocument,
  collectionsAsked,
  collectionsHere,
  collectionsNotRead,
  leaveWorkspaceCollections,
} from './workspaceCollections';
import type { DocumentMetadata } from '../types/Document';
import type { DocumentRecord } from '../types/DocumentRegistry';
import { RelayError, VersionConflictError, type RelayCollectionDef } from '../api/relayClient';

const getDocProviderMock = getDocProvider as unknown as Mock;
const relayGetState = useRelayDocumentStore.getState as unknown as Mock;
const syncMgrMock = getSyncStateManager as unknown as Mock;
const registryGetState = useDocumentRegistry.getState as unknown as Mock;

/** A workspace that keeps what it's sent. `version: null` = a pre-JP-424 relay whose GET carries no version field. */
function makeProvider(defs: RelayCollectionDef[], version: number | null = 1) {
  const kept = { defs: defs.map((d) => ({ ...d })), members: {} as Record<string, string | null> };
  const provider = {
    kept,
    getCollections: vi.fn(
      async (): Promise<{ collections: RelayCollectionDef[]; version?: number }> => ({
        collections: kept.defs.map((d) => ({ ...d })),
        ...(version !== null ? { version } : {}),
      }),
    ),
    setCollections: vi.fn(async (next: RelayCollectionDef[], _expectedVersion?: number): Promise<void> => {
      kept.defs = next.map((d) => ({ ...d }));
    }),
    setDocumentCollection: vi.fn(async (docId: string, collectionId: string | null): Promise<void> => {
      kept.members[docId] = collectionId;
    }),
  };
  getDocProviderMock.mockReturnValue(provider);
  return provider;
}
function meta(id: string, collectionId?: string): DocumentMetadata {
  return { id, name: id, pageCount: 1, modifiedAt: 1, createdAt: 1, ...(collectionId ? { collectionId } : {}) };
}
const flush = () => new Promise((r) => setTimeout(r, 0));
/** The workspace lists these documents, and its collections are read with them. */
const read = (docs: DocumentMetadata[] = []) => reconcileFromRelay(docs, collectionsAsked(activeWorkspaceId()));
/** A promise and the way to settle it. */
function deferred() {
  let resolve = () => {};
  let reject = (_error: unknown) => {};
  const promise = new Promise<void>((yes, no) => ([resolve, reject] = [yes, no]));
  return { promise, resolve, reject };
}

const state = () => useCollectionStore.getState();
const names = () => Object.values(state().collections).sort((a, b) => a.order - b.order).map((c) => c.name);
const placeOf = (docId: string) => state().assignments[docId];
const said = () => useNotificationStore.getState().notifications.map((n) => n.message);
const signedOut = () => getDocProviderMock.mockReturnValue(null);
/** What a document is, as the document list has it. */
const record = (id: string, type: 'local' | 'remote' | 'cached', permission = 'owner') =>
  ({ id, name: id, type, ...(type === 'local' ? {} : { permission }) }) as DocumentRecord;
function registryOf(types: Record<string, 'local' | 'remote' | 'cached'>, viewOnly: string[] = []) {
  registryGetState.mockReturnValue({
    getRecord: (id: string) => (types[id] ? record(id, types[id], viewOnly.includes(id) ? 'viewer' : 'editor') : undefined),
  });
}

const A: RelayCollectionDef = { id: 'A', name: 'Alpha', order: 0, color: '#ef4444' };
const B: RelayCollectionDef = { id: 'B', name: 'Beta', order: 1 };

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  leaveWorkspaceCollections();
  state().reset();
  useNotificationStore.getState().dismissAll();
  relayGetState.mockReturnValue({ isRelayDocument: () => true });
  syncMgrMock.mockReturnValue({ hasPendingChanges: () => false });
  // Default: no registry record (docScopeOf falls back to isRelayDocument).
  registryGetState.mockReturnValue({ getRecord: () => undefined });
});

describe('somebody who only views the workspace', () => {
  const namesAndScopes = () => Object.values(state().collections).map((c) => `${c.name} (${c.scope})`);
  let mine = '';
  let provider: ReturnType<typeof makeProvider>;

  beforeEach(async () => {
    provider = makeProvider([A]);
    await read();
    mine = state().createCollection('Mine', undefined, 'local');
    useConnectionStore.setState({ user: { id: 'dev', username: 'dev', role: 'viewer' } });
    return () => useConnectionStore.setState({ user: null });
  });

  it('makes collections on the device', async () => {
    syncedActions.createCollection('Reading list');
    await flush();
    expect(namesAndScopes()).toContain('Reading list (local)');
    expect(provider.setCollections).not.toHaveBeenCalled();
    expect(said()).toEqual([]);
  });

  it.each([
    ['make', () => syncedActions.createCollection('New', undefined, 'workspace')],
    ['rename', () => syncedActions.renameCollection('A', 'Changed')],
    ['recolour', () => syncedActions.recolorCollection('A', '#ff0000')],
    ['delete', () => syncedActions.deleteCollection('A')],
  ])('can’t %s one of the workspace’s, and is told', async (_what, change) => {
    const before = structuredClone(state().collections);
    change();
    expect(state().collections).toEqual(before);
    await flush();
    expect(state().collections).toEqual(before);
    expect(provider.setCollections).not.toHaveBeenCalled();
    expect(said()).toEqual(['You can only view this workspace, so its collections stay as they are.']);
  });

  it('changes their own as ever, and sends nothing', async () => {
    syncedActions.renameCollection(mine, 'Mine, renamed');
    syncedActions.reorderCollections([mine, 'A']);
    await flush();
    expect(namesAndScopes()).toContain('Mine, renamed (local)');
    syncedActions.recolorCollection(mine, '#10b981');
    expect(state().collections[mine]?.color).toBe('#10b981');
    syncedActions.deleteCollection(mine);
    await flush();
    expect(namesAndScopes()).toEqual(['Alpha (workspace)']);
    expect(provider.setCollections).not.toHaveBeenCalled();
    expect(said()).toEqual([]);
  });
});

describe('collectionSync write-through (JP-159)', () => {
  it('pushes membership for a relay doc, skips a local doc', async () => {
    const provider = makeProvider([A]);
    relayGetState.mockReturnValue({ isRelayDocument: (id: string) => id === 'relayDoc' });
    await read();

    syncedActions.assignDocuments(['relayDoc', 'localDoc'], 'A');
    expect(placeOf('relayDoc')).toBe('A');
    await flush();
    expect(provider.setDocumentCollection.mock.calls).toEqual([['relayDoc', 'A']]);
  });

  it('is read-modify-write — never PUTs a collection of this device, or loses one of the workspace’s', async () => {
    const provider = makeProvider([A]);
    const personal = state().createCollection('Personal');

    const newId = syncedActions.createCollection('Created');
    await vi.waitFor(() => expect(provider.setCollections).toHaveBeenCalled());
    const ids = provider.kept.defs.map((d) => d.id);
    expect(ids).toEqual(['A', newId]);
    expect(ids).not.toContain(personal);
  });

  it('skips a membership push to a collection the workspace doesn’t have', async () => {
    const provider = makeProvider([A]);
    await read();
    syncedActions.assignDocuments(['d'], 'B');
    await flush();
    expect(provider.setDocumentCollection).not.toHaveBeenCalled();
    expect(placeOf('d')).toBeUndefined();

    syncedActions.assignDocuments(['d'], 'A');
    await vi.waitFor(() => expect(provider.setDocumentCollection).toHaveBeenCalledWith('d', 'A'));
  });

  it('puts a new collection after the workspace’s own, whatever this device has', async () => {
    const provider = makeProvider([A, { ...B, order: 4 }]);
    for (let i = 0; i < 9; i++) state().createCollection(`Personal ${i}`);
    const id = syncedActions.createCollection('Last');
    await vi.waitFor(() => expect(provider.setCollections).toHaveBeenCalled());
    expect(provider.kept.defs.find((d) => d.id === id)?.order).toBe(5);
  });

  it('clears a colour, and trims a name', async () => {
    const provider = makeProvider([A]);
    await read();
    syncedActions.recolorCollection('A', undefined);
    syncedActions.renameCollection('A', '  Gamma ');
    syncedActions.renameCollection('A', '   ');
    await vi.waitFor(() => expect(provider.setCollections).toHaveBeenCalledTimes(2));
    expect(provider.kept.defs).toEqual([{ id: 'A', name: 'Gamma', order: 0 }]);
    expect(said()).toEqual([]);
  });
});

describe('collectionSync reconcileFromRelay (JP-159)', () => {
  it('shows relay defs + memberships, leaves this device’s untouched', async () => {
    makeProvider([A]);
    const localCol = state().createCollection('Local', undefined, 'local');
    state().assignDocument('localDoc', localCol);

    await read([meta('d1', 'A'), meta('d2')]);

    expect(state().collections['A']).toMatchObject({ name: 'Alpha', scope: 'workspace', color: '#ef4444' });
    expect(typeof state().collections['A']?.createdAt).toBe('number');
    expect(placeOf('d1')).toBe('A');
    expect(placeOf('d2')).toBeUndefined();
    expect(placeOf('localDoc')).toBe(localCol);
    expect(state().collections[localCol]).toBeDefined();
    expect(state().workspaceId).toBe(activeWorkspaceId());
  });

  it('drops workspace defs the relay no longer has, plus their assignments (JP-424)', async () => {
    const provider = makeProvider([A, B]);
    await read([meta('d9', 'B')]);
    expect(placeOf('d9')).toBe('B');
    provider.kept.defs = [A];
    await read([meta('d9', 'B')]);
    expect(names()).toEqual(['Alpha']);
    expect(placeOf('d9')).toBeUndefined();
  });

  it('takes a document out that the workspace no longer lists', async () => {
    makeProvider([A]);
    await read([meta('d1', 'A')]);
    await read([]);
    expect(placeOf('d1')).toBeUndefined();
  });

  it('does NOT clear a relay doc with a pending queued save (clear-guard)', async () => {
    makeProvider([A]);
    await read([meta('d2', 'A'), meta('gone', 'A')]);
    syncMgrMock.mockReturnValue({ hasPendingChanges: () => true });
    await read([meta('d2')]); // relay reports no membership for d2, and doesn't list the other
    expect([placeOf('d2'), placeOf('gone')]).toEqual(['A', 'A']);
  });

  it('shows what was stored of the workspace until it’s read again, and when it can’t be', async () => {
    useCollectionStore.setState({ workspaceId: activeWorkspaceId(), collections: { A: { ...A, createdAt: 1, scope: 'workspace' } }, assignments: { d1: 'A' } });
    expect(collectionsHere()).toBe('known');
    makeProvider([B]).getCollections.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await read([meta('d1', 'A')]);
    expect([collectionsHere(), names(), placeOf('d1')]).toEqual(['known', ['Alpha'], 'A']);
    await read([meta('d1')]);
    expect([names(), placeOf('d1')]).toEqual([['Beta'], undefined]);
  });

  it('doesn’t guess what an earlier version stored without saying whose it was', async () => {
    useCollectionStore.setState({ workspaceId: null, collections: { A: { ...A, createdAt: 1, scope: 'workspace' } }, assignments: { d1: 'A' } });
    expect(collectionsHere()).toBe('loading');
    // Where a document is, it does say: a save of it before the first read keeps it there.
    expect(collectionOfDocument('d1', undefined)).toBe('A');
    makeProvider([B]).getCollections.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await read();
    expect(collectionsHere()).toBe('failed');
    await read();
    expect([collectionsHere(), names()]).toEqual(['known', ['Beta']]);
  });
});

describe('reading a workspace’s collections', () => {
  it('leaves out a list of another workspace’s documents', async () => {
    makeProvider([A]);
    await read([meta('d1', 'A')]);
    await reconcileFromRelay([meta('theirs', 'A')], { workspaceId: 'another', asked: Number.MAX_SAFE_INTEGER });
    expect([placeOf('d1'), placeOf('theirs')]).toEqual(['A', undefined]);
  });

  it('has failed only when the last one did, and only in the workspace it was of', () => {
    const older = collectionsAsked(activeWorkspaceId());
    const newer = collectionsAsked(activeWorkspaceId());
    collectionsNotRead(older);
    expect(collectionsHere()).toBe('loading');
    collectionsNotRead(newer);
    expect(collectionsHere()).toBe('failed');
    collectionsNotRead(collectionsAsked('another'));
    expect(collectionsHere()).toBe('loading');
  });

  it('still says where the documents are when the collections didn’t come with them', async () => {
    const provider = makeProvider([A, B]);
    await read([meta('d1', 'A')]);
    provider.getCollections.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await read([meta('d1', 'B')]);
    expect(placeOf('d1')).toBe('B');
  });

  it('holds up nothing when it breaks', async () => {
    const provider = makeProvider([A]);
    await read();
    syncMgrMock.mockImplementationOnce(() => { throw new Error('broken'); });
    await expect(read([meta('d1')])).rejects.toThrow('broken');
    syncedActions.renameCollection('A', 'New');
    await vi.waitFor(() => expect(provider.kept.defs[0]?.name).toBe('New'));
  });
});

describe('collectionSync scope (JP-366)', () => {
  it('createCollection scope follows auth: workspace when signed in, local when not', () => {
    makeProvider([]);
    const ws = syncedActions.createCollection('Shared');
    expect(state().collections[ws]?.scope).toBe('workspace');

    signedOut();
    const local = syncedActions.createCollection('Personal');
    expect(state().collections[local]?.scope).toBe('local');
  });

  it('assigns when document and collection scopes match (no warning)', async () => {
    makeProvider([A]);
    await read();
    registryOf({ wsDoc: 'remote' });
    assignDocumentsScoped(['wsDoc'], 'A');
    expect(placeOf('wsDoc')).toBe('A');
    expect(said()).toEqual([]);
  });

  it('blocks a local doc from a workspace collection, with a warning', async () => {
    makeProvider([A]);
    await read();
    registryOf({ localDoc: 'local' });
    assignDocumentsScoped(['localDoc'], 'A');
    expect(placeOf('localDoc')).toBeUndefined();
    expect(said()).toEqual(['Documents on this device can’t go in a workspace’s collection.']);
  });

  it('blocks a workspace doc from a local collection, with a warning', () => {
    const local = state().createCollection('Personal', undefined, 'local');
    registryOf({ wsDoc: 'cached' }); // cached relay doc = workspace scope
    assignDocumentsScoped(['wsDoc'], local);
    expect(placeOf('wsDoc')).toBeUndefined();
    expect(said()).toEqual(['A workspace’s documents can’t go in a collection on this device.']);
  });

  it('partitions a mixed selection: assigns matches, skips + warns on the rest', async () => {
    makeProvider([A]);
    await read();
    registryOf({ wsDoc: 'remote', localDoc: 'local' });
    assignDocumentsScoped(['wsDoc', 'localDoc'], 'A');
    expect(placeOf('wsDoc')).toBe('A');
    expect(placeOf('localDoc')).toBeUndefined();
    expect(said()).toHaveLength(1);
  });

  it('takes out of their collections those that are in one, and asks nothing about the rest', async () => {
    const provider = makeProvider([A]);
    await read([meta('wsDoc', 'A'), meta('loose')]);
    registryOf({ wsDoc: 'remote', loose: 'remote' });
    assignDocumentsScoped(['wsDoc', 'loose'], null);
    expect(placeOf('wsDoc')).toBeUndefined();
    await flush();
    expect(provider.setDocumentCollection.mock.calls).toEqual([['wsDoc', null]]);
  });

  it('removal (null) bypasses the guard regardless of scope', async () => {
    makeProvider([A]);
    await read([meta('wsDoc', 'A')]);
    state().assignDocument('localDoc', 'A'); // force a (cross-scope) membership
    registryOf({ localDoc: 'local', wsDoc: 'remote' });
    assignDocumentsScoped(['localDoc', 'wsDoc'], null);
    expect([placeOf('localDoc'), placeOf('wsDoc')]).toEqual([undefined, undefined]);
    expect(said()).toEqual([]);
  });
});

describe('collectionSync versioned definitions (JP-424)', () => {
  it('sends the fetched registry version as expectedVersion on PUT', async () => {
    const provider = makeProvider([A], 7);
    syncedActions.createCollection('Created');
    await vi.waitFor(() => expect(provider.setCollections).toHaveBeenCalled());
    expect(provider.setCollections.mock.calls[0]?.[1]).toBe(7);
  });

  it('a version-less GET (pre-JP-424 relay) degrades to the legacy blind write', async () => {
    const provider = makeProvider([A], null);
    syncedActions.createCollection('Created');
    await vi.waitFor(() => expect(provider.setCollections).toHaveBeenCalled());
    expect(provider.setCollections.mock.calls[0]?.[1]).toBeUndefined();
  });

  it('rebases exactly once on a version conflict: fresh GET, re-applied transform', async () => {
    const provider = makeProvider([]);
    // First GET: v1, set {A}. Second GET (after conflict): v2, set {A, B} —
    // another client added B between our GET and PUT.
    provider.getCollections
      .mockResolvedValueOnce({ collections: [A], version: 1 })
      .mockResolvedValueOnce({ collections: [A, B], version: 2 });
    provider.setCollections.mockRejectedValueOnce(new VersionConflictError('/api/collections', 2));

    const newId = syncedActions.createCollection('Created');
    await vi.waitFor(() => expect(provider.setCollections).toHaveBeenCalledTimes(2));

    const [retryDefs, retryVersion] = provider.setCollections.mock.calls[1]!;
    expect(retryDefs.map((d) => d.id)).toEqual(['A', 'B', newId]);
    expect(retryVersion).toBe(2); // conditional on the fresh version
    await flush();
    expect(names()).toEqual(['Alpha', 'Beta', 'Created']);
    expect(said()).toEqual([]);
  });

  it('gives up after a second conflict in a row, and says so', async () => {
    const provider = makeProvider([A]);
    provider.setCollections.mockRejectedValue(new VersionConflictError('/api/collections', 9));
    syncedActions.createCollection('Created');
    await vi.waitFor(() => expect(said()).toEqual(['“Created” wasn’t created. Try again in a moment.']));
    expect(provider.setCollections).toHaveBeenCalledTimes(2);
    expect(names()).toEqual(['Alpha']);
  });

  it('a created collection goes when it’s deleted by another client later', async () => {
    const provider = makeProvider([]);
    syncedActions.createCollection('Created');
    await vi.waitFor(() => expect(provider.kept.defs).toHaveLength(1));
    provider.kept.defs = [];
    await read();
    expect(names()).toEqual([]);
  });
});

describe('a change that isn’t saved is undone, and said', () => {
  const unreachable = new TypeError('Failed to fetch');
  const refused = new RelayError(403, '/api/collections', 'forbidden: role=viewer');
  const OFFLINE = 'DocuShark can’t be reached. Check your connection and try again.';

  /** What the workspace has: Alpha with d1 in it, and Beta. */
  async function workspace() {
    const provider = makeProvider([A, B]);
    registryOf({ d1: 'remote', d2: 'remote', d3: 'cached' });
    await read([meta('d1', 'A'), meta('d2'), meta('d3')]);
    return provider;
  }
  /** What's on the screen. When this device first saw a collection isn't. */
  const shown = () => ({
    collections: Object.values(state().collections).map(({ createdAt: _seen, ...c }) => c),
    assignments: state().assignments,
  });

  it.each<[string, () => unknown, unknown, string]>([
    ['creating', () => syncedActions.createCollection('New'), unreachable, `“New” wasn’t created. ${OFFLINE}`],
    ['renaming', () => syncedActions.renameCollection('A', 'New'), unreachable, `“Alpha” wasn’t renamed. ${OFFLINE}`],
    ['recolouring', () => syncedActions.recolorCollection('A', undefined), unreachable, `The colour of “Alpha” wasn’t changed. ${OFFLINE}`],
    ['deleting', () => syncedActions.deleteCollection('A'), unreachable, `“Alpha” wasn’t deleted. ${OFFLINE}`],
    ['reordering', () => syncedActions.reorderCollections(['B', 'A']), unreachable, `The order of the collections wasn’t saved. ${OFFLINE}`],
    ['what a new role doesn’t allow', () => syncedActions.deleteCollection('A'), refused, '“Alpha” wasn’t deleted. You can’t change this workspace’s collections.'],
    ['what the relay fails at', () => syncedActions.deleteCollection('A'), new RelayError(500, '', 'io'), '“Alpha” wasn’t deleted. Try again in a moment.'],
    ['what the session has ended for', () => syncedActions.deleteCollection('A'), new RelayError(401, '', 'expired'), '“Alpha” wasn’t deleted. You’re signed out of the workspace. Sign in again.'],
  ])('%s', async (_what, change, error, message) => {
    const provider = await workspace();
    provider.setCollections.mockRejectedValue(error);
    const before = shown();
    change();
    expect(shown()).not.toEqual(before); // shown at once
    await vi.waitFor(() => expect(said()).toEqual([message]));
    expect(shown()).toEqual(before);
  });

  it('is said once for several alike, by the name the workspace has', async () => {
    const provider = await workspace();
    const before = shown();
    provider.setCollections.mockRejectedValue(unreachable);
    for (const colour of ['#111111', '#222222', '#333333']) syncedActions.recolorCollection('A', colour);
    for (const name of ['One', 'Two']) syncedActions.renameCollection('A', name);
    // Two of one name are two all the same.
    for (let n = 0; n < 2; n++) syncedActions.createCollection('New', undefined, 'workspace');
    await vi.waitFor(() => expect(said()).toHaveLength(4));
    await vi.waitFor(() => expect(shown()).toEqual(before));
    expect(said().sort()).toEqual([
      `The colour of “Alpha” wasn’t changed. ${OFFLINE}`, `“Alpha” wasn’t renamed. ${OFFLINE}`,
      `“New” wasn’t created. ${OFFLINE}`, `“New” wasn’t created. ${OFFLINE}`,
    ].sort());
  });

  it.each<[string, unknown, string]>([
    ['the workspace can’t be reached', unreachable, `“d1” wasn’t moved. ${OFFLINE}`],
    ['they can only view the document', refused, '“d1” wasn’t moved. You can only view it.'],
    ['it’s gone', new RelayError(404, '', 'not found'), '“d1” wasn’t moved. It’s no longer in this workspace.'],
  ])('moving a document, when %s', async (_why, error, message) => {
    const provider = await workspace();
    provider.setDocumentCollection.mockRejectedValue(error);
    syncedActions.assignDocuments(['d1'], 'B');
    expect(placeOf('d1')).toBe('B');
    await vi.waitFor(() => expect(said()).toEqual([message]));
    expect(placeOf('d1')).toBe('A');
  });

  it('taking a document out of its collection', async () => {
    const provider = await workspace();
    provider.setDocumentCollection.mockRejectedValue(refused);
    syncedActions.assignDocuments(['d1'], null);
    expect(placeOf('d1')).toBeUndefined();
    await vi.waitFor(() => expect(said()).toEqual(['“d1” wasn’t removed from its collection. You can only view it.']));
    expect(placeOf('d1')).toBe('A');
  });

  it('says once how many of several weren’t moved, and leaves the others where they went', async () => {
    const provider = await workspace();
    provider.setDocumentCollection.mockImplementation(async (id) => {
      if (id !== 'd2') throw refused;
    });
    syncedActions.assignDocuments(['d1', 'd2', 'd3'], 'B');
    await vi.waitFor(() => expect(said()).toEqual(['2 of 3 documents weren’t moved. You can only view them.']));
    expect(['d1', 'd2', 'd3'].map(placeOf)).toEqual(['A', 'B', undefined]);
  });

  it('doesn’t try those they can only view, and says so with the rest', async () => {
    const provider = await workspace();
    registryOf({ d1: 'remote', d2: 'remote', d3: 'cached' }, ['d1', 'd3']);
    const places: Array<string | undefined> = [];
    const stop = useCollectionStore.subscribe((s) => places.push(s.assignments['d1']));
    syncedActions.assignDocuments(['d1', 'd2', 'd3'], 'B');
    await vi.waitFor(() => expect(said()).toEqual(['2 of 3 documents weren’t moved. You can only view them.']));
    stop();
    expect(new Set(places)).toEqual(new Set(['A']));
    expect(provider.setDocumentCollection.mock.calls).toEqual([['d2', 'B']]);
  });

  it('gives no single reason for several with different ones', async () => {
    const provider = await workspace();
    provider.setDocumentCollection.mockRejectedValueOnce(refused).mockRejectedValue(new RelayError(500, '', 'io'));
    syncedActions.assignDocuments(['d1', 'd2'], 'B');
    await vi.waitFor(() => expect(said()).toEqual(['2 documents weren’t moved. Try again in a moment.']));
  });

  it('without a session, nothing is even sent', async () => {
    const provider = await workspace();
    signedOut();
    const before = shown();
    syncedActions.renameCollection('A', 'New');
    syncedActions.assignDocuments(['d1'], 'B');
    await vi.waitFor(() => expect(said()).toHaveLength(2));
    expect(said()).toEqual(
      expect.arrayContaining([
        '“Alpha” wasn’t renamed. You’re signed out of the workspace. Sign in again.',
        '“d1” wasn’t moved. You’re signed out of the workspace. Sign in again.',
      ]),
    );
    expect(shown()).toEqual(before);
    expect(provider.setCollections).not.toHaveBeenCalled();
    expect(provider.setDocumentCollection).not.toHaveBeenCalled();
  });

  it('one that couldn’t be created takes with it what was to be done to it, and says it once', async () => {
    const provider = await workspace();
    provider.setCollections.mockRejectedValue(refused);
    const id = syncedActions.createCollection('New', undefined, 'workspace');
    assignDocumentsScoped(['d1', 'd2'], id);
    syncedActions.recolorCollection(id, '#ef4444');
    expect([placeOf('d1'), placeOf('d2')]).toEqual([id, id]);
    await vi.waitFor(() => expect(placeOf('d1')).toBe('A'));
    await flush();
    expect(placeOf('d2')).toBeUndefined();
    expect(state().collections[id]).toBeUndefined();
    expect(said()).toEqual(['“New” wasn’t created. You can’t change this workspace’s collections.']);
    expect(provider.setDocumentCollection).not.toHaveBeenCalled();
  });

  it('undoes only what failed, and shows what the workspace has by then', async () => {
    const provider = await workspace();
    provider.setCollections.mockRejectedValueOnce(refused);
    provider.getCollections.mockResolvedValue({ collections: [{ ...A, name: 'Renamed elsewhere' }, B], version: 5 });
    syncedActions.renameCollection('A', 'Refused');
    syncedActions.recolorCollection('A', '#10b981');
    await vi.waitFor(() => expect(provider.setCollections).toHaveBeenCalledTimes(2));
    await flush();
    expect(state().collections['A']).toMatchObject({ name: 'Renamed elsewhere', color: '#10b981' });
    expect(said()).toHaveLength(1);
  });

  it('says that one deleted elsewhere can’t be renamed, and lets it go', async () => {
    const provider = await workspace();
    provider.kept.defs = [B];
    syncedActions.renameCollection('A', 'New');
    await vi.waitFor(() => expect(said()).toEqual(['“Alpha” wasn’t renamed. It’s no longer in this workspace.']));
    expect(names()).toEqual(['Beta']);
    expect(provider.setCollections).not.toHaveBeenCalled();
  });

  it('that one was deleted already is what was asked for', async () => {
    const provider = await workspace();
    provider.kept.defs = [B];
    syncedActions.deleteCollection('A');
    await flush();
    expect(names()).toEqual(['Beta']);
    expect(said()).toEqual([]);
    expect(provider.setCollections).not.toHaveBeenCalled();
  });

  it('isn’t sent again once the answer has been waited for in vain', async () => {
    const provider = await workspace();
    provider.setCollections.mockRejectedValue(new RelayError(504, '', 'timed out'));
    syncedActions.renameCollection('A', 'New');
    await flush();
    expect(provider.setCollections).toHaveBeenCalledTimes(1);
    expect([names(), said().length]).toEqual([['Alpha', 'Beta'], 1]);
  });

  it('says when the workspace is full, and not that trying again helps', async () => {
    const provider = makeProvider(Array.from({ length: 200 }, (_, i) => ({ id: `c${i}`, name: `C${i}`, order: i })));
    provider.setCollections.mockRejectedValue(new RelayError(400, '', 'workspace exceeds 200 collections'));
    await read();
    syncedActions.createCollection('One more');
    await vi.waitFor(() =>
      expect(said()).toEqual(['“One more” wasn’t created. This workspace has as many collections as it can hold.']),
    );
  });

  it('a change isn’t lost when only its answer was', async () => {
    const provider = await workspace();
    provider.setCollections.mockImplementationOnce(async (next) => {
      provider.kept.defs = next;
      throw unreachable;
    });
    provider.setDocumentCollection.mockRejectedValueOnce(unreachable);
    syncedActions.createCollection('New');
    syncedActions.assignDocuments(['d2'], 'B');
    await vi.waitFor(() => expect(provider.setDocumentCollection).toHaveBeenCalledTimes(2));
    await flush();
    expect(names()).toEqual(['Alpha', 'Beta', 'New']);
    expect(placeOf('d2')).toBe('B');
    expect(said()).toEqual([]);
    expect(provider.setCollections).toHaveBeenCalledTimes(1); // it was there already
  });

  it('is sent all the same when this device has no room to store it', async () => {
    const provider = await workspace();
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    syncedActions.renameCollection('A', 'New');
    syncedActions.assignDocuments(['d1'], 'B');
    await flush();
    full.mockRestore();
    expect(provider.kept.defs[0]?.name).toBe('New');
    expect(provider.kept.members).toEqual({ d1: 'B' });
  });
});

describe('a document on its way', () => {
  it('into a collection that’s still being created goes once it’s there', async () => {
    const provider = makeProvider([]);
    const creating = deferred();
    provider.setCollections.mockImplementationOnce(() => creating.promise);
    const id = syncedActions.createCollection('New');
    syncedActions.assignDocuments(['d1'], id);
    await flush();
    expect(provider.setDocumentCollection).not.toHaveBeenCalled();
    creating.resolve();
    await vi.waitFor(() => expect(provider.setDocumentCollection).toHaveBeenCalledWith('d1', id));
    expect(placeOf('d1')).toBe(id);
  });

  it('ends where it was moved last, however slow the moves before are', async () => {
    const provider = makeProvider([A, B]);
    await read([meta('d1')]);
    const first = deferred();
    provider.setDocumentCollection.mockImplementationOnce(() => first.promise);
    syncedActions.assignDocuments(['d1'], 'A');
    await flush();
    syncedActions.assignDocuments(['d1'], null);
    syncedActions.assignDocuments(['d1'], 'B');
    await flush();
    expect(provider.setDocumentCollection.mock.calls).toEqual([['d1', 'A']]);
    first.resolve();
    await vi.waitFor(() => expect(provider.kept.members).toEqual({ d1: 'B' }));
    // The one in between was never needed.
    expect(provider.setDocumentCollection.mock.calls).toEqual([['d1', 'A'], ['d1', 'B']]);
  });

  it('ends there too when the move before fails, which nobody needs to know', async () => {
    const provider = makeProvider([A, B]);
    await read([meta('d1')]);
    const first = deferred();
    provider.setDocumentCollection.mockImplementationOnce(() => first.promise);
    syncedActions.assignDocuments(['d1'], 'A');
    await flush();
    syncedActions.assignDocuments(['d1'], 'B');
    first.reject(new RelayError(403, '', 'no'));
    await vi.waitFor(() => expect(provider.kept.members).toEqual({ d1: 'B' }));
    expect([placeOf('d1'), said()]).toEqual(['B', []]);
  });

  it('goes back to where the move before took it, when that one was saved', async () => {
    const provider = makeProvider([A, B]);
    await read([meta('d1')]);
    provider.setDocumentCollection.mockResolvedValueOnce(undefined).mockRejectedValue(new RelayError(403, '', 'no'));
    syncedActions.assignDocuments(['d1'], 'A');
    await flush();
    syncedActions.assignDocuments(['d1'], 'B');
    expect(placeOf('d1')).toBe('B');
    await vi.waitFor(() => expect(said()).toHaveLength(1));
    expect(placeOf('d1')).toBe('A');
  });

  it('isn’t put back by a list that was asked for before the move', async () => {
    const provider = makeProvider([A, B]);
    await read([meta('d1', 'A'), meta('d2', 'A')]);
    const asked = collectionsAsked(activeWorkspaceId());
    // One arrives before the list does, the other is still on its way.
    syncedActions.assignDocuments(['d1'], 'B');
    await flush();
    const slow = deferred();
    provider.setDocumentCollection.mockImplementationOnce(() => slow.promise);
    syncedActions.assignDocuments(['d2'], 'B');
    await reconcileFromRelay([meta('d1', 'A'), meta('d2', 'A')], asked);
    expect([placeOf('d1'), placeOf('d2')]).toEqual(['B', 'B']);
    slow.resolve();
    // A list asked for since is right about both.
    await flush();
    await read([meta('d1', 'B'), meta('d2')]);
    expect([placeOf('d1'), placeOf('d2')]).toEqual(['B', undefined]);
  });

  it('with changes that aren’t sent yet stays where it was put, and is moved there when the workspace answers', async () => {
    const provider = makeProvider([A, B]);
    await read([meta('d1', 'A')]);
    syncMgrMock.mockReturnValue({ hasPendingChanges: () => true });
    provider.setDocumentCollection.mockRejectedValue(new TypeError('Failed to fetch'));
    syncedActions.assignDocuments(['d1'], 'B');
    await flush();
    expect(placeOf('d1')).toBe('B');
    expect(said()).toEqual([]);

    provider.setDocumentCollection.mockReset();
    await read([meta('d1', 'A')]);
    expect(placeOf('d1')).toBe('B');
    await vi.waitFor(() => expect(provider.setDocumentCollection).toHaveBeenCalledWith('d1', 'B'));
  });

  // 410: the document has been deleted.
  it.each([403, 410])('is undone all the same when the workspace refuses it (%i), or the collection never came', async (status) => {
    const provider = makeProvider([A, B]);
    await read([meta('d1', 'A'), meta('d2', 'A')]);
    syncMgrMock.mockReturnValue({ hasPendingChanges: () => true });
    provider.setDocumentCollection.mockRejectedValue(new RelayError(status, '', 'no'));
    provider.setCollections.mockRejectedValue(new RelayError(403, '', 'no'));
    syncedActions.assignDocuments(['d1'], 'B');
    syncedActions.assignDocuments(['d2'], syncedActions.createCollection('New'));
    await vi.waitFor(() => expect(said()).toHaveLength(2));
    await flush();
    expect([placeOf('d1'), placeOf('d2')]).toEqual(['A', 'A']);
  });
});

describe('the collection a document is in, for a save of the whole of it', () => {
  it('is known once the workspace has said, or it was moved here', async () => {
    const provider = makeProvider([A, B]);
    await read([meta('in', 'A'), meta('loose')]);
    expect([collectionOfDocument('in', undefined), collectionOfDocument('loose', undefined)]).toEqual(['A', null]);

    // On its way, and still there when the listing it's checked against is older.
    const slow = deferred();
    provider.setDocumentCollection.mockImplementation(() => slow.promise);
    syncedActions.assignDocuments(['in'], null);
    syncedActions.assignDocuments(['loose'], 'B');
    expect([collectionOfDocument('in', meta('in', 'A')), collectionOfDocument('loose', meta('loose'))]).toEqual([null, 'B']);
  });

  it('is what the workspace’s list says of one it was told of since', async () => {
    makeProvider([A]);
    await read();
    expect(collectionOfDocument('new', meta('new', 'A'))).toBe('A');
    expect(collectionOfDocument('new', meta('new'))).toBeNull();
  });

  it('isn’t known otherwise, which isn’t the same as none', () => {
    expect(collectionOfDocument('d1', undefined)).toBeUndefined();
  });

  it('comes from what an earlier run of the app stored', () => {
    useCollectionStore.setState({
      workspaceId: activeWorkspaceId(),
      collections: { A: { ...A, createdAt: 1, scope: 'workspace' }, mine: { id: 'mine', name: 'Mine', order: 0, createdAt: 1, scope: 'local' } },
      assignments: { d1: 'A', d2: 'mine' },
    });
    expect(collectionOfDocument('d1', undefined)).toBe('A');
    // A personal collection is never a workspace document's.
    expect(collectionOfDocument('d2', undefined)).toBeUndefined();
  });

  it('isn’t taken from what’s stored of another workspace', () => {
    useCollectionStore.setState({
      workspaceId: 'another',
      collections: { A: { ...A, createdAt: 1, scope: 'workspace' } },
      assignments: { d1: 'A' },
    });
    expect(collectionOfDocument('d1', undefined)).toBeUndefined();
    expect(collectionsHere()).toBe('loading');
  });
});

describe('what may be moved to a collection, or out of one', () => {
  const may = (...args: Parameters<typeof record>) => mayMoveDocument(record(...args));

  it('is a personal document, signed in or not', () => {
    signedOut();
    expect(may('d', 'local')).toBe(true);
  });

  it.each(['remote', 'cached'] as const)('is a workspace’s (%s) for somebody who can edit it', (type) => {
    makeProvider([]);
    expect(['owner', 'editor', 'viewer', 'none'].map((permission) => may('d', type, permission))).toEqual([true, true, false, false]);
  });

  it('without a session, is one whose next save carries it there', () => {
    signedOut();
    expect(may('d', 'cached')).toBe(false);
    syncMgrMock.mockReturnValue({ hasPendingChanges: (id: string) => id === 'd' });
    expect([may('d', 'cached'), may('other', 'cached'), may('d', 'cached', 'viewer')]).toEqual([true, false, false]);
  });
});
