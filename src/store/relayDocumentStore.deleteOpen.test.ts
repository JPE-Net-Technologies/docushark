/**
 * Deleting the open workspace document leaves it before its stored copy goes
 * (DSK-315). With the copy gone and the document still open, the next save, an
 * autosave or the one on unload, wrote it back as a personal document: Delete
 * permanently never left it, and Move to Trash left it only after the device
 * was tidied, a save away from the same.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../collaboration/ensureCollabSession', () => ({
  ensureCollabSessionForDoc: vi.fn(async () => {}),
  purgeLocalDocRoom: vi.fn(async () => {}),
}));
const hooks = vi.hoisted(() => ({ duringRemove: null as null | (() => void) }));
const cache = vi.hoisted(() => ({
  get: vi.fn(async () => null),
  put: vi.fn(async () => {}),
  getMeta: vi.fn(() => null),
  list: vi.fn(() => []),
  getCachedIds: vi.fn(() => []),
  remove: vi.fn(async () => {
    hooks.duringRemove?.();
  }),
}));
vi.mock('../storage/RelayDocumentCache', () => ({ RelayDocumentCache: cache }));
const sync = vi.hoisted(() => ({
  queueSave: vi.fn(() => ({ id: 'op-1' })),
  hasPendingChanges: vi.fn(() => false),
  processQueueForHost: vi.fn(async () => []),
  discardPending: vi.fn(),
  pendingDocument: vi.fn(() => undefined),
}));
vi.mock('../collaboration/SyncStateManager', () => ({ getSyncStateManager: () => sync }));
vi.mock('../api/webClient', async (importOriginal) => {
  const original = await importOriginal<typeof import('../api/webClient')>();
  return { ...original, webClient: { ...original.webClient, revokeShareLink: async () => undefined } };
});

import { usePersistenceStore } from './persistenceStore';
import { useRelayDocumentStore } from './relayDocumentStore';
import { useDocumentRegistry } from './documentRegistry';

const ID = 'doc-x';

function doc(modifiedAt: number) {
  const shape = { id: 's1', type: 'rectangle', x: 0, y: 0, width: 10, height: 10, rotation: 0, text: 'plan' };
  return {
    id: ID, name: 'Plan', version: 2, createdAt: 1, modifiedAt, isRelayDocument: true,
    pages: { p1: { id: 'p1', name: 'P', shapes: { s1: shape }, shapeOrder: ['s1'], createdAt: 1, modifiedAt: 1 } },
    pageOrder: ['p1'], activePageId: 'p1',
  };
}

/** The open workspace document, as opening it from the workspace leaves it. */
function openWorkspaceDocument(): void {
  const d = doc(100);
  const meta = { id: ID, name: 'Plan', pageCount: 1, createdAt: 1, modifiedAt: 100 };
  useRelayDocumentStore.setState({ documentCache: { [ID]: d as never }, relayDocuments: { [ID]: meta as never } });
  useDocumentRegistry.getState().registerRemote(meta as never, 'relay-1', 'owner' as never);
  usePersistenceStore.getState().loadRemoteDocument(d as never);
  expect(usePersistenceStore.getState().currentDocumentId).toBe(ID);
  useRelayDocumentStore.getState().setProvider({ deleteDocument: async () => undefined } as never);
}

/** An autosave, or the save on unload. */
function save(): void {
  usePersistenceStore.getState().markDirty?.();
  usePersistenceStore.getState().saveDocument();
}

/** The deleted document didn't come back as a personal one. */
function expectNotBack(): void {
  expect(useDocumentRegistry.getState().entries[ID]?.record.type).not.toBe('local');
  const stored = localStorage.getItem(`docushark-doc-${ID}`);
  expect(stored === null || JSON.parse(stored).isRelayDocument === true).toBe(true);
}

beforeEach(() => {
  localStorage.clear();
  hooks.duringRemove = null;
  usePersistenceStore.setState({ currentDocumentId: null, documents: {}, isDirty: false });
});

describe('deleting the open workspace document', () => {
  it('Delete permanently leaves it, so a save after doesn’t bring it back as a personal document', async () => {
    openWorkspaceDocument();
    await useRelayDocumentStore.getState().deleteFromHost(ID, { leaveOpenDocument: true });
    expect(usePersistenceStore.getState().currentDocumentId).not.toBe(ID);
    save();
    expectNotBack();
  });

  it('Move to Trash leaves it before tidying this device, so a save meanwhile doesn’t either', async () => {
    openWorkspaceDocument();
    hooks.duringRemove = save;
    await useRelayDocumentStore.getState().trashRelayDocument(ID);
    expect(cache.remove).toHaveBeenCalled();
    expectNotBack();
  });
});
