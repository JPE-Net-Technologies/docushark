/**
 * A queued save goes back to the workspace it was made in (DSK-320): one relay
 * can serve many.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const stored = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../storage/SyncQueueStorage', () => ({
  getSyncQueueStorage: () => ({
    loadAll: async () => ({ success: true, data: [...stored.values()] }),
    saveAll: async (operations: { id: string }[]) => {
      for (const operation of operations) stored.set(operation.id, operation);
      return { success: true };
    },
    removeAll: async (ids: string[]) => {
      await new Promise((done) => setTimeout(done));
      for (const id of ids) stored.delete(id);
      return { success: true };
    },
  }),
}));

import { SyncStateManager } from './SyncStateManager';
import { getOfflineQueue, resetOfflineQueue, type QueuedOperation } from './OfflineQueue';
import { clearRememberedWorkspaceId } from '../store/activeWorkspace';
import { useConnectionStore } from '../store/connectionStore';
import { useDocumentRegistry } from '../store/documentRegistry';
import type { DiagramDocument, DocumentMetadata } from '../types/Document';

function signInTo(workspaceId?: string): void {
  const part = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, '');
  const claims = workspaceId ? { wsp: [{ id: workspaceId, role: 'member' }] } : { sub: 'me' };
  useConnectionStore.getState().setToken(`${part({ alg: 'none' })}.${part(claims)}.x`, null);
}
const meta = (id: string): DocumentMetadata => ({ id, name: id, pageCount: 1, createdAt: 1, modifiedAt: 1 });
const doc = (id: string) => ({ ...meta(id), version: 1, pages: {}, pageOrder: [] }) as unknown as DiagramDocument;
function listed(id: string, workspaceId: string): void {
  signInTo(workspaceId);
  useDocumentRegistry.getState().registerRemote(meta(id), 'relay', 'owner', 'synced');
}

let manager: SyncStateManager;
let sent: string[];
const replay = async () => {
  sent.length = 0;
  await manager.processQueueForHost('relay');
  return sent;
};
const queued = () => getOfflineQueue().getAll().map((operation) => operation.documentId);

beforeEach(async () => {
  localStorage.clear();
  stored.clear();
  resetOfflineQueue();
  clearRememberedWorkspaceId();
  useConnectionStore.getState().reset();
  useDocumentRegistry.getState().reset();
  sent = [];
  manager = new SyncStateManager({ autoProcessOnReconnect: false });
  await manager.initialize();
  manager.setProvider({
    isReady: () => true,
    saveDocument: async (d) => void sent.push(d.id),
    deleteDocument: async () => undefined,
  });
  return async () => {
    await manager.whenPersisted();
    manager.destroy();
  };
});

describe('a queued save', () => {
  it('is sent only while its workspace is signed in to, and waits otherwise', async () => {
    listed('plan', 'ws-a');
    useConnectionStore.getState().setToken(null, null); // signed out, then edited
    manager.queueSave(doc('plan'), 'relay');

    signInTo('ws-b');
    expect(await replay()).toEqual([]);
    expect(queued()).toEqual(['plan']);

    signInTo('ws-a');
    expect(await replay()).toEqual(['plan']);
    expect(queued()).toEqual([]);
  });

  it('belongs to its document’s workspace, not the one signed in to', () => {
    listed('plan', 'ws-a');
    signInTo('ws-b');
    expect(manager.queueSave(doc('plan'), 'relay').workspaceId).toBe('ws-a');
    // One made here and now has no other.
    expect(manager.queueSave(doc('new'), 'relay').workspaceId).toBe('ws-b');
  });

  it('from an earlier version goes by its document, and waits when nothing tells', async () => {
    listed('plan', 'ws-a');
    getOfflineQueue().enqueueSave(doc('plan'), 'relay');
    getOfflineQueue().enqueueSave(doc('unheard-of'), 'relay');

    signInTo('ws-b');
    expect(await replay()).toEqual([]);
    signInTo('ws-a');
    expect(await replay()).toEqual(['plan']);
    expect(queued()).toEqual(['unheard-of']);
  });

  it.each([undefined, 'default'])('is always sent on a relay with a single workspace (named %s)', async (named) => {
    listed('plan', 'ws-a');
    manager.queueSave(doc('plan'), 'relay');
    getOfflineQueue().enqueueSave(doc('unheard-of'), 'relay');
    signInTo(named);
    expect((await replay()).sort()).toEqual(['plan', 'unheard-of']);
  });

  it('stays when the workspace is switched while others are being sent', async () => {
    listed('one', 'ws-a');
    listed('two', 'ws-a');
    manager.queueSave(doc('one'), 'relay');
    manager.queueSave(doc('two'), 'relay');
    manager.setProvider({
      isReady: () => true,
      saveDocument: async (d) => {
        sent.push(d.id);
        signInTo('ws-b');
      },
      deleteDocument: async () => undefined,
    });
    expect(await replay()).toHaveLength(1);
    expect(queued()).toHaveLength(1);
  });

  it('goes when its workspace is removed from this device, from storage too', async () => {
    listed('plan', 'ws-a');
    getOfflineQueue().enqueueSave(doc('plan'), 'relay');
    manager.queueSave(doc('draft'), 'relay');
    listed('elsewhere', 'ws-b');
    manager.queueSave(doc('elsewhere'), 'relay');
    await manager.whenPersisted();
    expect(stored.size).toBe(3);

    await manager.discardWorkspace('ws-a');
    expect(queued()).toEqual(['elsewhere']);
    expect([...stored.values()].map((operation) => (operation as QueuedOperation).documentId)).toEqual(['elsewhere']);
  });
});
