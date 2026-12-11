/**
 * A save already on its way when this device deletes the document (DSK-315).
 * The relay answers its PUT with 410 after the delete: queued for replay, it
 * brought the document back into Trash, even after Empty Trash, and after
 * Delete permanently.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const cached = vi.hoisted(() => new Map<string, unknown>());
const cacheMock = vi.hoisted(() => ({
  get: vi.fn(async (_ws: string, id: string) => cached.get(id) ?? null),
  put: vi.fn(async (doc: { id: string }) => {
    cached.set(doc.id, doc);
  }),
  getCachedIdsForHost: vi.fn(() => [] as string[]),
  getMeta: vi.fn(() => null),
  remove: vi.fn(async (_ws: string, id: string) => {
    cached.delete(id);
  }),
  blobReferences: vi.fn(async () => new Set<string>()),
  list: vi.fn(() => []),
}));
vi.mock('../storage/RelayDocumentCache', () => ({ RelayDocumentCache: cacheMock }));
vi.mock('../api/webClient', async (importOriginal) => {
  const original = await importOriginal<typeof import('../api/webClient')>();
  return { ...original, webClient: { ...original.webClient, revokeShareLink: async () => undefined } };
});

import { handleReplayFailure, useRelayDocumentStore, type DocumentProvider } from './relayDocumentStore';
import { usePersistenceStore } from './persistenceStore';
import { useConnectionStore } from './connectionStore';
import { useNotificationStore } from './notificationStore';
import { getTrashItem } from '../storage/TrashStorage';
import { getSyncStateManager } from '../collaboration/SyncStateManager';
import { RelayError } from '../api/relayClient';

const gone = () => new RelayError(410, '/api/docs/doc-a', 'document was deleted');
const plan = { id: 'doc-a', name: 'Plan', pages: {}, pageOrder: [], isRelayDocument: true, modifiedAt: 1000, createdAt: 0 };

let pendingPut: { reject: (e: unknown) => void } | null = null;
const provider = {
  saveDocument: () =>
    new Promise((_, reject) => {
      pendingPut = { reject };
    }),
  deleteDocument: async () => undefined,
} as unknown as DocumentProvider;

beforeEach(() => {
  localStorage.clear();
  cached.clear();
  pendingPut = null;
  getSyncStateManager().discardPending('doc-a');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  useRelayDocumentStore.getState().setProvider(provider);
  useConnectionStore.setState({ status: 'authenticated', host: { address: 'relay' } } as never);
  localStorage.setItem('docushark-doc-doc-a', JSON.stringify(plan));
  useRelayDocumentStore.setState({ documentCache: { 'doc-a': plan as never } });
  usePersistenceStore.setState({
    currentDocumentId: 'doc-a',
    currentDocumentName: 'Plan',
    newDocument: vi.fn(() => usePersistenceStore.setState({ currentDocumentId: null })),
  } as never);
});

describe('a save on its way when this device deletes the document', () => {
  it('isn’t queued after its 410: Move to Trash', async () => {
    usePersistenceStore.getState().saveDocument();
    await vi.waitFor(() => expect(pendingPut).not.toBeNull());
    await useRelayDocumentStore.getState().trashRelayDocument('doc-a');

    pendingPut!.reject(gone());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getSyncStateManager().hasPendingChanges('doc-a')).toBe(false);
    expect(cached.has('doc-a')).toBe(false);
    expect(getTrashItem('doc-a')).toBeDefined();
  });

  it('isn’t queued after its 410: Delete permanently', async () => {
    usePersistenceStore.getState().saveDocument();
    await vi.waitFor(() => expect(pendingPut).not.toBeNull());
    await useRelayDocumentStore.getState().deleteFromHost('doc-a', { leaveOpenDocument: true });

    pendingPut!.reject(gone());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getSyncStateManager().hasPendingChanges('doc-a')).toBe(false);
    expect(getTrashItem('doc-a')).toBeUndefined();
  });

  it('a replay of one is dropped, not put in Trash, once this device deleted the document', async () => {
    usePersistenceStore.setState({ currentDocumentId: null } as never);
    await useRelayDocumentStore.getState().deleteFromHost('doc-a');
    getSyncStateManager().queueSave(plan as never, 'relay');
    const info = vi.spyOn(useNotificationStore.getState(), 'info');

    await handleReplayFailure('doc-a', gone());
    expect(getSyncStateManager().hasPendingChanges('doc-a')).toBe(false);
    expect(getTrashItem('doc-a')).toBeUndefined();
    expect(info).not.toHaveBeenCalled();
  });
});
