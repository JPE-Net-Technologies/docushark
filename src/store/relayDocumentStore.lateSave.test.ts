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

import { handleReplayFailure, saveStamp, useRelayDocumentStore, type DocumentProvider } from './relayDocumentStore';
import { syncCurrentDocToRelayOnConnect, usePersistenceStore } from './persistenceStore';
import { useConnectionStore } from './connectionStore';
import { useNotificationStore } from './notificationStore';
import { getTrashItem } from '../storage/TrashStorage';
import { getSyncStateManager } from '../collaboration/SyncStateManager';
import { RelayError } from '../api/relayClient';
import { registerAutoSaveFlush } from './autoSaveGuard';

const gone = () => new RelayError(410, '/api/docs/doc-a', 'document was deleted');
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const trashName = () => {
  const raw = localStorage.getItem('docushark-trash-doc-doc-a');
  return raw ? (JSON.parse(raw) as { name: string }).name : null;
};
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
  it('a 410 for a document this device didn’t delete is still queued, for the strand to deal with', async () => {
    usePersistenceStore.getState().saveDocument();
    await vi.waitFor(() => expect(pendingPut).not.toBeNull());
    pendingPut!.reject(gone());
    await vi.waitFor(() => expect(getSyncStateManager().hasPendingChanges('doc-a')).toBe(true));
    expect(cached.has('doc-a')).toBe(true);
  });

  it('a refused delete settles nothing: a 410 for a save sent before it is still queued', async () => {
    useRelayDocumentStore.getState().setProvider({
      ...(provider as object),
      deleteDocument: async () => {
        throw new RelayError(403, '/api/docs/doc-a', 'Forbidden');
      },
    } as unknown as DocumentProvider);
    usePersistenceStore.getState().saveDocument();
    await vi.waitFor(() => expect(pendingPut).not.toBeNull());
    await expect(useRelayDocumentStore.getState().deleteFromHost('doc-a', { leaveOpenDocument: true })).rejects.toBeInstanceOf(
      RelayError,
    );
    pendingPut!.reject(gone());
    await vi.waitFor(() => expect(getSyncStateManager().hasPendingChanges('doc-a')).toBe(true));
  });

  it('a save sent after the delete is any other: the id came back and went again', async () => {
    await useRelayDocumentStore.getState().deleteFromHost('doc-a', { leaveOpenDocument: true });
    usePersistenceStore.setState({ currentDocumentId: 'doc-a', currentDocumentName: 'Plan' } as never);
    localStorage.setItem('docushark-doc-doc-a', JSON.stringify(plan));
    usePersistenceStore.getState().saveDocument();
    await vi.waitFor(() => expect(pendingPut).not.toBeNull());
    pendingPut!.reject(gone());
    await vi.waitFor(() => expect(getSyncStateManager().hasPendingChanges('doc-a')).toBe(true));
  });

  it('a save sent before Move to Trash isn’t queued, whatever the failure that answers it after', async () => {
    usePersistenceStore.setState({ currentDocumentName: 'Plan (typed)', isDirty: true, relayDocContentPending: false } as never);
    usePersistenceStore.getState().saveDocument();
    await vi.waitFor(() => expect(pendingPut).not.toBeNull());
    await useRelayDocumentStore.getState().trashRelayDocument('doc-a');
    expect(trashName()).toBe('Plan (typed)');

    pendingPut!.reject(new RelayError(503, '/api/docs/doc-a', 'unavailable'));
    await tick();
    expect(getSyncStateManager().hasPendingChanges('doc-a')).toBe(false);
    expect(cached.has('doc-a')).toBe(false);
  });

  it('a clock set back between the send and the delete changes nothing', async () => {
    usePersistenceStore.getState().saveDocument();
    await vi.waitFor(() => expect(pendingPut).not.toBeNull());
    const earlier = Date.now() - 60 * 60 * 1000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(earlier);
    try {
      await useRelayDocumentStore.getState().deleteFromHost('doc-a', { leaveOpenDocument: true });
      pendingPut!.reject(gone());
      await tick();
      expect(getSyncStateManager().hasPendingChanges('doc-a')).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it('typed while Move to Trash waits for the relay: that save reaches Trash on its 410', async () => {
    let deleting: { resolve: () => void } | null = null;
    useRelayDocumentStore.getState().setProvider({
      ...(provider as object),
      deleteDocument: () =>
        new Promise<void>((resolve) => {
          deleting = { resolve };
        }),
    } as unknown as DocumentProvider);
    usePersistenceStore.setState({ isDirty: false, relayDocContentPending: false } as never);
    const moving = useRelayDocumentStore.getState().trashRelayDocument('doc-a');
    await vi.waitFor(() => expect(deleting).not.toBeNull());
    expect(trashName()).toBe('Plan');

    usePersistenceStore.setState({ currentDocumentName: 'Typed meanwhile', isDirty: true } as never);
    usePersistenceStore.getState().saveDocument();
    await vi.waitFor(() => expect(pendingPut).not.toBeNull());
    deleting!.resolve();
    await moving;

    // Newer than Trash's copy, so the delete settled nothing: its 410 is
    // queued, and the replay's puts it in Trash.
    pendingPut!.reject(gone());
    await vi.waitFor(() => expect(getSyncStateManager().hasPendingChanges('doc-a')).toBe(true));
    await handleReplayFailure('doc-a', gone(), saveStamp());
    await vi.waitFor(() => expect(trashName()).toBe('Typed meanwhile'));
  });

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

  it('a replay of one sent before the delete is dropped, not put in Trash', async () => {
    usePersistenceStore.setState({ currentDocumentId: null } as never);
    const sentAt = saveStamp();
    await useRelayDocumentStore.getState().deleteFromHost('doc-a');
    getSyncStateManager().queueSave(plan as never, 'relay');
    const info = vi.spyOn(useNotificationStore.getState(), 'info');

    await handleReplayFailure('doc-a', gone(), sentAt);
    expect(getSyncStateManager().hasPendingChanges('doc-a')).toBe(false);
    expect(getTrashItem('doc-a')).toBeUndefined();
    expect(info).not.toHaveBeenCalled();
  });

  it('a replay sent before the delete is dropped whatever the refusal', async () => {
    usePersistenceStore.setState({ currentDocumentId: null } as never);
    const sentAt = saveStamp();
    await useRelayDocumentStore.getState().deleteFromHost('doc-a');
    getSyncStateManager().queueSave(plan as never, 'relay');

    await handleReplayFailure('doc-a', new RelayError(403, '/api/docs/doc-a', 'Forbidden'), sentAt);
    expect(getSyncStateManager().hasPendingChanges('doc-a')).toBe(false);
    expect(getTrashItem('doc-a')).toBeUndefined();
  });

  it('Delete permanently settles even when the open document couldn’t be left', async () => {
    usePersistenceStore.setState({
      newDocument: vi.fn(() => {
        throw new Error('could not leave');
      }),
    } as never);
    usePersistenceStore.getState().saveDocument();
    await vi.waitFor(() => expect(pendingPut).not.toBeNull());
    await useRelayDocumentStore.getState().deleteFromHost('doc-a', { leaveOpenDocument: true });
    // Its stored copy stays, for its next save, but holds nothing Trash should get.
    expect(localStorage.getItem('docushark-doc-doc-a')).not.toBeNull();

    pendingPut!.reject(gone());
    await tick();
    expect(getSyncStateManager().hasPendingChanges('doc-a')).toBe(false);
  });

  it('a replay sent after the delete is any other refused save: the id came back and went again', async () => {
    usePersistenceStore.setState({ currentDocumentId: null } as never);
    await useRelayDocumentStore.getState().deleteFromHost('doc-a');
    getSyncStateManager().queueSave({ ...plan, name: 'Restored, then edited' } as never, 'relay');

    await handleReplayFailure('doc-a', gone(), saveStamp());
    await vi.waitFor(() => expect(getTrashItem('doc-a')).toBeDefined());
    expect(getSyncStateManager().hasPendingChanges('doc-a')).toBe(false);
  });
});

describe('an open document deleted elsewhere (DSK-315)', () => {
  it('puts the copy its save just wrote in Trash, saves queued or not, and that save’s late 410 brings nothing back', async () => {
    registerAutoSaveFlush(() => usePersistenceStore.getState().saveDocument());
    try {
      usePersistenceStore.setState({ currentDocumentName: 'Latest', isDirty: false, relayDocContentPending: false } as never);
      // Older work queued and cached while offline.
      getSyncStateManager().queueSave({ ...plan, name: 'Queued, older', modifiedAt: 500 } as never, 'relay');
      cached.set('doc-a', { ...plan, name: 'Offline, older', modifiedAt: 500 });

      useRelayDocumentStore.getState().strandOrDemoteDeletedDoc('doc-a', 'someone-else');
      await vi.waitFor(() => expect(getTrashItem('doc-a')).toBeDefined());
      expect(JSON.parse(localStorage.getItem('docushark-trash-doc-doc-a')!).name).toBe('Latest');
      expect(getSyncStateManager().hasPendingChanges('doc-a')).toBe(false);

      // The flush's save is answered after Trash took the copy.
      await vi.waitFor(() => expect(pendingPut).not.toBeNull());
      pendingPut!.reject(gone());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(getSyncStateManager().hasPendingChanges('doc-a')).toBe(false);
      expect(cached.has('doc-a')).toBe(false);
    } finally {
      registerAutoSaveFlush(() => {});
    }
  });

  it('typing: Trash takes the copy the flush just wrote over an older queued one, and its late 410 brings nothing back', async () => {
    registerAutoSaveFlush(() => usePersistenceStore.getState().saveDocument());
    try {
      // A debounced save pending, which the flush runs.
      usePersistenceStore.setState({ currentDocumentName: 'Typed just now', isDirty: true, relayDocContentPending: false } as never);
      getSyncStateManager().queueSave({ ...plan, name: 'Queued, older', modifiedAt: 500 } as never, 'relay');
      cached.set('doc-a', { ...plan, name: 'Offline, older', modifiedAt: 500 });

      useRelayDocumentStore.getState().strandOrDemoteDeletedDoc('doc-a', 'someone-else');
      await vi.waitFor(() => expect(getTrashItem('doc-a')).toBeDefined());
      expect(trashName()).toBe('Typed just now');

      await vi.waitFor(() => expect(pendingPut).not.toBeNull());
      pendingPut!.reject(gone());
      await tick();
      expect(getSyncStateManager().hasPendingChanges('doc-a')).toBe(false);
      expect(cached.has('doc-a')).toBe(false);
    } finally {
      registerAutoSaveFlush(() => {});
    }
  });

  it('saved, with saves queued and no stored copy: Trash takes the offline copy, not the relay’s', async () => {
    localStorage.removeItem('docushark-doc-doc-a');
    usePersistenceStore.setState({ isDirty: false, relayDocContentPending: false } as never);
    getSyncStateManager().queueSave({ ...plan, name: 'Queued offline', modifiedAt: 1500 } as never, 'relay');
    cached.set('doc-a', { ...plan, name: 'Queued offline', modifiedAt: 1500 });

    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc('doc-a', 'someone-else');
    await vi.waitFor(() => expect(getTrashItem('doc-a')).toBeDefined());
    expect(trashName()).toBe('Queued offline');
  });

  it('the push on reconnect, sent before the deletion settled, isn’t queued on its answer', async () => {
    useRelayDocumentStore.setState({ authenticated: true } as never);
    usePersistenceStore.setState({ currentDocumentName: 'Plan (edited offline)', isDirty: true, relayDocContentPending: false } as never);
    const syncing = syncCurrentDocToRelayOnConnect();
    await vi.waitFor(() => expect(pendingPut).not.toBeNull());

    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc('doc-a', 'someone-else');
    await vi.waitFor(() => expect(getTrashItem('doc-a')).toBeDefined());
    expect(trashName()).toBe('Plan (edited offline)');

    pendingPut!.reject(gone());
    await syncing;
    expect(getSyncStateManager().hasPendingChanges('doc-a')).toBe(false);
    expect(cached.has('doc-a')).toBe(false);
  });
});

describe('a document that isn’t open, deleted elsewhere (DSK-315)', () => {
  beforeEach(() => {
    // The user edits it and switches away: the switch's flush saves and sends it.
    usePersistenceStore.setState({ currentDocumentName: 'Saved on the way out', isDirty: true, relayDocContentPending: false } as never);
  });

  const switchAway = async () => {
    usePersistenceStore.getState().saveDocument();
    await vi.waitFor(() => expect(pendingPut).not.toBeNull());
    usePersistenceStore.setState({ currentDocumentId: 'doc-b', isDirty: false } as never);
  };

  it('Trash takes the copy the switch saved, and that save’s late 410 brings nothing back', async () => {
    await switchAway();
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc('doc-a', 'someone-else');
    await vi.waitFor(() => expect(getTrashItem('doc-a')).toBeDefined());
    expect(trashName()).toBe('Saved on the way out');

    pendingPut!.reject(gone());
    await tick();
    expect(getSyncStateManager().hasPendingChanges('doc-a')).toBe(false);
    expect(cached.has('doc-a')).toBe(false);
  });

  it('a newer save still on its way when Trash takes an older queued copy reaches Trash on its 410', async () => {
    // An earlier save failed: queued and cached.
    getSyncStateManager().queueSave({ ...plan, name: 'Queued, older', modifiedAt: 500 } as never, 'relay');
    cached.set('doc-a', { ...plan, name: 'Queued, older', modifiedAt: 500 });
    await switchAway();

    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc('doc-a', 'someone-else');
    await vi.waitFor(() => expect(getTrashItem('doc-a')).toBeDefined());
    expect(trashName()).toBe('Queued, older');

    // The stored copy holds more than Trash's, so nothing settled.
    pendingPut!.reject(gone());
    await vi.waitFor(() => expect(getSyncStateManager().hasPendingChanges('doc-a')).toBe(true));
    await handleReplayFailure('doc-a', gone(), saveStamp());
    await vi.waitFor(() => expect(trashName()).toBe('Saved on the way out'));
    expect(localStorage.getItem('docushark-doc-doc-a')).toBeNull();
  });
});
