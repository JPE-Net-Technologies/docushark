/**
 * A document saved whole takes the collection it names with it (JP-159), and one that names none is
 * taken out of the one it's in. So each such save names it, and the copy stored here does too, for
 * one made when this device can't tell any more which it is.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const queue = vi.hoisted(() => ({ queueSave: vi.fn(), hasPendingChanges: vi.fn(() => false) }));
vi.mock('../collaboration/SyncStateManager', () => ({ getSyncStateManager: () => queue }));

import type { DiagramDocument, DocumentMetadata } from '../types/Document';
import { activeWorkspaceId } from './activeWorkspace';
import { reconcileFromRelay } from './collectionSync';
import { useCollectionStore } from './collectionStore';
import { useConnectionStore } from './connectionStore';
import { useDocumentRegistry } from './documentRegistry';
import {
  createDocumentFromPageStore,
  loadDocumentFromStorage,
  putBackOnHost,
  saveDocumentToStorage,
  syncCurrentDocToRelayOnConnect,
  usePersistenceStore,
} from './persistenceStore';
import { useRelayDocumentStore } from './relayDocumentStore';
import { collectionsAsked, leaveWorkspaceCollections } from './workspaceCollections';

const RELAY = 'relay:9876';
const stored = (extra: Partial<DiagramDocument> = {}): DiagramDocument => ({
  id: 'doc', name: 'Plan', pages: {}, pageOrder: [], activePageId: '', createdAt: 1, modifiedAt: 1, version: 1, isRelayDocument: true, ...extra,
});
const listed = (collectionId?: string): DocumentMetadata => ({
  id: 'doc', name: 'Plan', pageCount: 1, createdAt: 1, modifiedAt: 1, isRelayDocument: true, ownerId: 'me', ...(collectionId ? { collectionId } : {}),
});
/** The workspace lists the document in this collection, or in none. */
async function workspaceSays(collectionId?: string) {
  useRelayDocumentStore.setState({ relayDocuments: { doc: listed(collectionId) } });
  await reconcileFromRelay([listed(collectionId)], collectionsAsked(activeWorkspaceId()));
}
const saveToHost = vi.fn<(doc: DiagramDocument, version?: number) => Promise<object>>(async () => ({}));

beforeEach(() => {
  localStorage.clear();
  leaveWorkspaceCollections();
  useCollectionStore.getState().reset();
  saveToHost.mockClear();
  useRelayDocumentStore.getState().setProvider({
    getCollections: async () => ({ collections: [{ id: 'c1', name: 'One', order: 0 }, { id: 'c2', name: 'Two', order: 1 }] }),
  } as never);
  useRelayDocumentStore.setState({ authenticated: true, relayDocuments: {}, saveToHost } as never);
  useConnectionStore.setState({ status: 'authenticated', host: { address: RELAY, url: `http://${RELAY}` } });
  usePersistenceStore.getState().newDocument('Plan');
  useDocumentRegistry.getState().registerRemote(listed(), RELAY, 'owner', 'synced');
  return () => useRelayDocumentStore.getState().setProvider(null);
});

describe('a document made from the editor', () => {
  it('is in the collection the workspace has it in, whatever its stored copy says', async () => {
    await workspaceSays('c2');
    expect(createDocumentFromPageStore('doc', 'Plan', stored({ collectionId: 'c1' })).collectionId).toBe('c2');
    await workspaceSays();
    expect('collectionId' in createDocumentFromPageStore('doc', 'Plan', stored({ collectionId: 'c1' }))).toBe(false);
  });

  it('stays in the one it was stored with when nothing says where it is', () => {
    expect(createDocumentFromPageStore('doc', 'Plan', stored({ collectionId: 'c1' })).collectionId).toBe('c1');
  });

  it('has none when it’s personal', async () => {
    await workspaceSays('c1');
    expect(createDocumentFromPageStore('doc', 'Plan', stored({ isRelayDocument: false, collectionId: 'c1' }))).not.toHaveProperty('collectionId');
  });
});

/** The document is open, with changes that aren't saved. */
function open(doc: DiagramDocument) {
  saveDocumentToStorage(doc);
  usePersistenceStore.setState({ currentDocumentId: 'doc', isDirty: true, relayDocContentPending: false });
}

it('saving it names the collection, there and in the copy stored here', async () => {
  await workspaceSays('c1');
  open(stored());
  usePersistenceStore.getState().saveDocument();
  expect(saveToHost.mock.lastCall?.[0].collectionId).toBe('c1');
  expect(loadDocumentFromStorage('doc')?.collectionId).toBe('c1');

  // After that, having left the workspace doesn't take it out.
  leaveWorkspaceCollections();
  useRelayDocumentStore.setState({ relayDocuments: {} });
  usePersistenceStore.setState({ isDirty: true });
  usePersistenceStore.getState().saveDocument();
  expect(saveToHost.mock.lastCall?.[0].collectionId).toBe('c1');
});

it('so does what’s sent when the connection comes back', async () => {
  await workspaceSays('c1');
  open(stored());
  await syncCurrentDocToRelayOnConnect();
  expect(saveToHost.mock.lastCall?.[0].collectionId).toBe('c1');
});

it('so does changing its tags', async () => {
  await workspaceSays('c1');
  open(stored());
  expect(await usePersistenceStore.getState().setDocumentTags('doc', ['plan'])).toEqual({ ok: true });
  expect(saveToHost.mock.lastCall?.[0]).toMatchObject({ collectionId: 'c1', tags: ['plan'] });
});

it('so does putting this device’s copy back', async () => {
  await workspaceSays('c1');
  await putBackOnHost(stored(), 3, new Set());
  expect(saveToHost.mock.lastCall?.[0].collectionId).toBe('c1');
});
