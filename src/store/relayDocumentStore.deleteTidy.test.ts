/**
 * Once the relay has deleted a document, the tidying on this device is
 * best-effort: a failure there (an IndexedDB request refused) isn't a failed
 * delete. It was reported as one, "wasn't deleted", for a document gone for
 * everyone, and the Trash copy the confirm promised was never stashed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const cacheMock = vi.hoisted(() => ({
  get: vi.fn(async () => null as unknown),
  put: vi.fn(async () => {}),
  getCachedIdsForHost: vi.fn(() => [] as string[]),
  getMeta: vi.fn(() => null),
  remove: vi.fn(async () => {}),
}));
vi.mock('../storage/RelayDocumentCache', () => ({ RelayDocumentCache: cacheMock }));
vi.mock('../api/webClient', async (importOriginal) => {
  const original = await importOriginal<typeof import('../api/webClient')>();
  return { ...original, webClient: { ...original.webClient, revokeShareLink: async () => undefined } };
});

import { NoRoomInTrashError, useRelayDocumentStore, type DocumentProvider } from './relayDocumentStore';
import { useTrashStore } from './trashStore';
import { useCollectionStore } from './collectionStore';
import { usePersistenceStore } from './persistenceStore';
import { useCollaborationStore } from '../collaboration/collaborationStore';

const provider = (deleteDocument: () => Promise<void>) => ({ deleteDocument }) as unknown as DocumentProvider;

beforeEach(() => {
  localStorage.clear();
  cacheMock.remove.mockReset().mockResolvedValue(undefined);
  useRelayDocumentStore.getState().setProvider(null);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('deleteFromHost', () => {
  it('resolves once the relay has deleted it, even if tidying this device fails', async () => {
    useRelayDocumentStore.getState().setProvider(provider(async () => undefined));
    cacheMock.remove.mockRejectedValueOnce(new Error('IndexedDB request refused'));

    await expect(useRelayDocumentStore.getState().deleteFromHost('doc-a')).resolves.toBeUndefined();
    expect(cacheMock.remove).toHaveBeenCalled();
  });

  it('removes its stored copy and what was kept for it: nothing lists it any more (DSK-315)', async () => {
    useRelayDocumentStore.getState().setProvider(provider(async () => undefined));
    localStorage.setItem('docushark-doc-doc-a', JSON.stringify({ id: 'doc-a', isRelayDocument: true, modifiedAt: 1 }));
    localStorage.setItem('docushark-kept-files', JSON.stringify({ 'doc-a': ['f'.repeat(64)], other: ['e'.repeat(64)] }));
    localStorage.setItem('docushark-refused-saves', JSON.stringify({ 'doc-a': 1, other: 2 }));

    await useRelayDocumentStore.getState().deleteFromHost('doc-a');
    expect(localStorage.getItem('docushark-doc-doc-a')).toBeNull();
    expect(JSON.parse(localStorage.getItem('docushark-kept-files')!)).toEqual({ other: ['e'.repeat(64)] });
    expect(JSON.parse(localStorage.getItem('docushark-refused-saves')!)).toEqual({ other: 2 });
  });

  it('keeps a stored copy holding a refused save when Trash took another copy: no other has that work', async () => {
    useRelayDocumentStore.getState().setProvider(provider(async () => undefined));
    localStorage.setItem('docushark-doc-doc-a', JSON.stringify({ id: 'doc-a', isRelayDocument: true, modifiedAt: 1 }));
    localStorage.setItem('docushark-refused-saves', JSON.stringify({ 'doc-a': 1 }));

    await useRelayDocumentStore
      .getState()
      .deleteFromHost('doc-a', { copy: { id: 'doc-a', modifiedAt: 5 } as never, isStored: false });
    expect(localStorage.getItem('docushark-doc-doc-a')).not.toBeNull();
    expect(JSON.parse(localStorage.getItem('docushark-refused-saves')!)).toEqual({ 'doc-a': 1 });
  });

  it('keeps a personal document with the same id: Move to Personal deletes the workspace’s', async () => {
    useRelayDocumentStore.getState().setProvider(provider(async () => undefined));
    const personal = JSON.stringify({ id: 'doc-a', isRelayDocument: false, modifiedAt: 1 });
    localStorage.setItem('docushark-doc-doc-a', personal);

    await useRelayDocumentStore.getState().deleteFromHost('doc-a');
    expect(localStorage.getItem('docushark-doc-doc-a')).toBe(personal);
  });

  it('still throws when the relay refuses, and tidies nothing', async () => {
    useRelayDocumentStore.getState().setProvider(
      provider(async () => {
        throw new Error('refused');
      }),
    );

    await expect(useRelayDocumentStore.getState().deleteFromHost('doc-a')).rejects.toThrow('refused');
    expect(cacheMock.remove).not.toHaveBeenCalled();
  });
});

describe('trashRelayDocument (DSK-315)', () => {
  const docA = (extra: Record<string, unknown>) => ({ id: 'doc-a', pages: {}, pageOrder: [], isRelayDocument: true, ...extra });

  it('keeps the newer of memory and the stored copy in Trash: the delete removes the stored one', async () => {
    useRelayDocumentStore.getState().setProvider(provider(async () => undefined));
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'In memory', modifiedAt: 1 }) as never } });
    localStorage.setItem('docushark-doc-doc-a', JSON.stringify(docA({ name: 'Stored, newer', modifiedAt: 2 })));

    await useRelayDocumentStore.getState().trashRelayDocument('doc-a');
    expect(localStorage.getItem('docushark-doc-doc-a')).toBeNull();
    expect(JSON.parse(localStorage.getItem('docushark-trash-doc-doc-a')!).name).toBe('Stored, newer');
  });

  it('keeps a stored copy saved while the delete was on its way: it holds more than Trash got', async () => {
    useRelayDocumentStore.getState().setProvider(
      provider(async () => {
        localStorage.setItem('docushark-doc-doc-a', JSON.stringify(docA({ name: 'Saved meanwhile', modifiedAt: 7 })));
      }),
    );
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'Plan', modifiedAt: 1 }) as never } });

    await useRelayDocumentStore.getState().trashRelayDocument('doc-a');
    expect(JSON.parse(localStorage.getItem('docushark-trash-doc-doc-a')!).name).toBe('Plan');
    expect(JSON.parse(localStorage.getItem('docushark-doc-doc-a')!).name).toBe('Saved meanwhile');
  });

  it('deletes nothing when Trash has no room for the copy, and says why', async () => {
    const deleteDocument = vi.fn(async () => undefined);
    useRelayDocumentStore.getState().setProvider(provider(deleteDocument));
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'Plan', modifiedAt: 1 }) as never } });
    localStorage.setItem('docushark-doc-doc-a', JSON.stringify(docA({ name: 'Plan', modifiedAt: 1 })));
    const trashStranded = useTrashStore.getState().trashStranded;
    useTrashStore.setState({ trashStranded: () => false });
    try {
      await expect(useRelayDocumentStore.getState().trashRelayDocument('doc-a')).rejects.toBeInstanceOf(NoRoomInTrashError);
    } finally {
      useTrashStore.setState({ trashStranded });
    }
    expect(deleteDocument).not.toHaveBeenCalled();
    expect(localStorage.getItem('docushark-doc-doc-a')).not.toBeNull();
  });

  it('keeps a stored copy holding a refused save in Trash, even with a newer copy in memory', async () => {
    useRelayDocumentStore.getState().setProvider(provider(async () => undefined));
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'Workspace version', modifiedAt: 9 }) as never } });
    localStorage.setItem('docushark-doc-doc-a', JSON.stringify(docA({ name: 'Refused work', modifiedAt: 1 })));
    localStorage.setItem('docushark-refused-saves', JSON.stringify({ 'doc-a': 1 }));

    await useRelayDocumentStore.getState().trashRelayDocument('doc-a');
    expect(JSON.parse(localStorage.getItem('docushark-trash-doc-doc-a')!).name).toBe('Refused work');
    expect(localStorage.getItem('docushark-doc-doc-a')).toBeNull();
    expect(localStorage.getItem('docushark-refused-saves')).toBeNull();
  });

  it('takes the copy out of Trash again when the relay refuses the delete, and keeps its collection', async () => {
    useRelayDocumentStore.getState().setProvider(
      provider(async () => {
        throw new Error('refused');
      }),
    );
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'Plan', modifiedAt: 1 }) as never } });
    const { collections, assignments } = useCollectionStore.getState();
    useCollectionStore.setState({ collections: { 'col-1': { id: 'col-1' } as never }, assignments: { 'doc-a': 'col-1' } });
    try {
      await expect(useRelayDocumentStore.getState().trashRelayDocument('doc-a')).rejects.toThrow('refused');
      await vi.waitFor(() => expect(localStorage.getItem('docushark-trash-doc-doc-a')).toBeNull());
      expect(useCollectionStore.getState().assignments['doc-a']).toBe('col-1');
    } finally {
      useCollectionStore.setState({ collections, assignments });
    }
  });

  it('leaves the copy in Trash when it replaced an older one there and the relay refuses the delete', async () => {
    useTrashStore.getState().trashStranded(docA({ name: 'Older', modifiedAt: 0 }) as never, { relayId: 'relay' });
    useRelayDocumentStore.getState().setProvider(
      provider(async () => {
        throw new Error('refused');
      }),
    );
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'Plan', modifiedAt: 1 }) as never } });

    await expect(useRelayDocumentStore.getState().trashRelayDocument('doc-a')).rejects.toThrow('refused');
    expect(JSON.parse(localStorage.getItem('docushark-trash-doc-doc-a')!).name).toBe('Plan');
  });

  it('leaves the open document once it is deleted, without saving it', async () => {
    useRelayDocumentStore.getState().setProvider(provider(async () => undefined));
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'Plan', modifiedAt: 1 }) as never } });
    const newDocument = vi.fn();
    const leaveDocument = vi.fn();
    const persistence = usePersistenceStore.getState();
    const collaboration = useCollaborationStore.getState();
    usePersistenceStore.setState({ currentDocumentId: 'doc-a', newDocument } as never);
    useCollaborationStore.setState({ leaveDocument } as never);
    try {
      await useRelayDocumentStore.getState().trashRelayDocument('doc-a');
      expect(leaveDocument).toHaveBeenCalled();
      expect(newDocument).toHaveBeenCalledWith(undefined, { discardOpen: true });
    } finally {
      usePersistenceStore.setState({ currentDocumentId: persistence.currentDocumentId, newDocument: persistence.newDocument } as never);
      useCollaborationStore.setState({ leaveDocument: collaboration.leaveDocument } as never);
    }
  });
});
