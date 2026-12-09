/**
 * The offline queue's storage follows the queue (DSK-282). It used to be only
 * ever added to, so every operation ever queued was loaded and replayed again
 * on every start: on staging, five saves the relay had refused for good were
 * sent again on each reload, and a save that had synced would be sent again
 * over whatever the document had become since. Storage here is a stand-in that
 * behaves like the real IndexedDB store: put by id, delete by id.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueuedOperation } from './OfflineQueue';

const stored = vi.hoisted(() => new Map<string, unknown>());

vi.mock('../storage/SyncQueueStorage', () => ({
  getSyncQueueStorage: () => ({
    loadAll: async () => ({ success: true, data: [...stored.values()].map((op) => structuredClone(op)) }),
    saveAll: async (operations: { id: string }[]) => {
      for (const operation of operations) stored.set(operation.id, structuredClone(operation));
      return { success: true };
    },
    removeAll: async (ids: string[]) => {
      for (const id of ids) stored.delete(id);
      return { success: true };
    },
    clearAll: async () => {
      stored.clear();
      return { success: true };
    },
  }),
}));
vi.mock('../store/documentRegistry', () => ({
  useDocumentRegistry: {
    getState: () => ({
      hasDocument: () => false,
      getRecord: () => undefined,
      isRemoteDocument: () => false,
      setSyncState: () => {},
      incrementPendingChanges: () => {},
      resetPendingChanges: () => {},
    }),
  },
}));
vi.mock('../store/connectionStore', () => ({
  useConnectionStore: { getState: () => ({ status: 'disconnected', host: null }), subscribe: () => () => {} },
}));

import { SyncStateManager, newestPerDocument } from './SyncStateManager';
import { resetOfflineQueue } from './OfflineQueue';
import type { DiagramDocument } from '../types/Document';

const doc = (id: string, name = id): DiagramDocument =>
  ({ id, name, pages: {}, pageOrder: [], createdAt: 1, modifiedAt: 1, version: 1 }) as unknown as DiagramDocument;

const provider = (save: (d: DiagramDocument) => Promise<unknown> = async () => undefined) => ({
  isReady: () => true,
  saveDocument: vi.fn(save),
  deleteDocument: vi.fn(async () => undefined),
});

let manager: SyncStateManager;

/** A new start of the app: a fresh queue loaded from storage. */
async function restart(): Promise<SyncStateManager> {
  manager.destroy();
  resetOfflineQueue();
  manager = new SyncStateManager({ autoProcessOnReconnect: false });
  await manager.initialize();
  return manager;
}

beforeEach(async () => {
  stored.clear();
  resetOfflineQueue();
  manager = new SyncStateManager({ autoProcessOnReconnect: false });
  await manager.initialize();
});

afterEach(() => manager.destroy());

const storedDocs = () => [...stored.values()].map((op) => (op as QueuedOperation).documentId);

describe('the offline queue’s storage (DSK-282)', () => {
  it('forgets a save once it has replayed, so the next start doesn’t send it again', async () => {
    manager.queueSave(doc('doc-1'), 'relay');
    await manager.whenPersisted();
    expect(storedDocs()).toEqual(['doc-1']);

    manager.setProvider(provider());
    await manager.processQueue();
    await manager.whenPersisted();
    expect(stored.size).toBe(0);

    const next = await restart();
    const later = provider();
    next.setProvider(later);
    await next.processQueue();
    expect(later.saveDocument).not.toHaveBeenCalled();
  });

  it('forgets a save dropped while it replayed (refused for good)', async () => {
    manager.queueSave(doc('doc-1'), 'relay');
    manager.setProvider(
      provider(async (d) => {
        manager.discardPending(d.id);
        throw new Error('document was deleted');
      }),
    );
    await manager.processQueue();
    await manager.whenPersisted();
    expect(stored.size).toBe(0);
  });

  it('keeps only the newer of two saves of a document', async () => {
    manager.queueSave(doc('doc-1', 'first'), 'relay');
    manager.queueSave(doc('doc-1', 'second'), 'relay');
    await manager.whenPersisted();
    const saves = [...stored.values()] as Array<QueuedOperation & { document: DiagramDocument }>;
    expect(saves.map((op) => op.document.name)).toEqual(['second']);
  });

  it('forgets each save as it’s dealt with, not at the end of the run (DSK-320)', async () => {
    manager.queueSave(doc('first'), 'relay');
    manager.queueSave(doc('second'), 'relay');
    await manager.whenPersisted();
    let during: string[] = [];
    manager.setProvider(
      provider(async (d) => {
        if (d.id !== 'second') return;
        await manager.whenPersisted();
        during = storedDocs();
      }),
    );
    await manager.processQueue();
    expect(during).toEqual(['second']);
  });

  it('keeps a save that failed for now, across a start', async () => {
    manager.queueSave(doc('doc-1'), 'relay');
    manager.setProvider(provider(async () => Promise.reject(new Error('Network down'))));
    await manager.processQueue();
    await manager.whenPersisted();
    expect(storedDocs()).toEqual(['doc-1']);

    const next = await restart();
    expect(next.hasPendingChanges('doc-1')).toBe(true);
  });

  it('on start, loads only each document’s newest save and deletes the rest', async () => {
    const save = (id: string, documentId: string, timestamp: number) => ({
      id, type: 'save', documentId, document: doc(documentId, id), timestamp, retryCount: 6, relayId: 'relay',
    });
    stored.set('old', save('old', 'doc-1', 1));
    stored.set('new', save('new', 'doc-1', 2));
    stored.set('other', save('other', 'doc-2', 1));

    const next = await restart();
    expect(next.pendingDocument('doc-1')?.name).toBe('new');
    expect([...stored.keys()].sort()).toEqual(['new', 'other']);
  });

  it('leaves alone what another window stored after this one started', async () => {
    stored.set('theirs', {
      id: 'theirs', type: 'save', documentId: 'doc-9', document: doc('doc-9'), timestamp: 5, retryCount: 0, relayId: 'relay',
    });
    manager.queueSave(doc('doc-1'), 'relay');
    manager.setProvider(provider());
    await manager.processQueue();
    await manager.whenPersisted();
    expect([...stored.keys()]).toEqual(['theirs']);
  });
});

describe('newestPerDocument', () => {
  it('keeps each document’s latest operation, in their stored order', () => {
    const op = (id: string, documentId: string, timestamp: number) =>
      ({ id, documentId, timestamp }) as unknown as QueuedOperation;
    expect(newestPerDocument([op('a', 'd1', 1), op('b', 'd2', 1), op('c', 'd1', 3), op('d', 'd1', 2)]).map((o) => o.id)).toEqual(['b', 'c']);
  });
});
