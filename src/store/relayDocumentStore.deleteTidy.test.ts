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
  list: vi.fn(() => [] as unknown[]),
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
import { getTrashItem, getTrashItems, moveToTrash } from '../storage/TrashStorage';
import { registerAutoSaveFlush } from './autoSaveGuard';
import { getSyncStateManager } from '../collaboration/SyncStateManager';
import { RelayError } from '../api/relayClient';
import { webClient } from '../api/webClient';
import { usePageStore } from './pageStore';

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
      .deleteFromHost('doc-a', { kept: { copy: { id: 'doc-a', modifiedAt: 5 } as never, holdsStored: false } });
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

  it('leaves the open document first when asked, while its stored copy is still there', async () => {
    useRelayDocumentStore.getState().setProvider(provider(async () => undefined));
    localStorage.setItem('docushark-doc-doc-a', JSON.stringify({ id: 'doc-a', isRelayDocument: true, modifiedAt: 1 }));
    let storedWhenLeft: string | null = 'not left';
    const newDocument = vi.fn(() => {
      storedWhenLeft = localStorage.getItem('docushark-doc-doc-a');
      usePersistenceStore.setState({ currentDocumentId: null });
    });
    const leaveDocument = vi.fn();
    const persistence = usePersistenceStore.getState();
    const collaboration = useCollaborationStore.getState();
    usePersistenceStore.setState({ currentDocumentId: 'doc-a', newDocument } as never);
    useCollaborationStore.setState({ leaveDocument } as never);
    try {
      await useRelayDocumentStore.getState().deleteFromHost('doc-a', { leaveOpenDocument: true });
      expect(leaveDocument).toHaveBeenCalled();
      expect(newDocument).toHaveBeenCalledWith(undefined, { discardOpen: true });
      expect(storedWhenLeft).not.toBeNull();
      expect(localStorage.getItem('docushark-doc-doc-a')).toBeNull();
    } finally {
      usePersistenceStore.setState({ currentDocumentId: persistence.currentDocumentId, newDocument: persistence.newDocument } as never);
      useCollaborationStore.setState({ leaveDocument: collaboration.leaveDocument } as never);
    }
  });

  it('tidies the rest when leaving fails, and keeps the stored copy of the document still open', async () => {
    useRelayDocumentStore.getState().setProvider(provider(async () => undefined));
    localStorage.setItem('docushark-doc-doc-a', JSON.stringify({ id: 'doc-a', isRelayDocument: true, modifiedAt: 1 }));
    const discardPending = vi.spyOn(getSyncStateManager(), 'discardPending');
    const persistence = usePersistenceStore.getState();
    const collaboration = useCollaborationStore.getState();
    usePersistenceStore.setState({ currentDocumentId: 'doc-a', newDocument: vi.fn() } as never);
    useCollaborationStore.setState({
      leaveDocument: () => {
        throw new Error('leave failed');
      },
    } as never);
    try {
      await useRelayDocumentStore.getState().deleteFromHost('doc-a', { leaveOpenDocument: true });
      // Its next save stays a workspace one, which the relay refuses and Trash takes.
      expect(localStorage.getItem('docushark-doc-doc-a')).not.toBeNull();
      expect(cacheMock.remove).toHaveBeenCalled();
      expect(discardPending).toHaveBeenCalledWith('doc-a');
    } finally {
      discardPending.mockRestore();
      usePersistenceStore.setState({ currentDocumentId: persistence.currentDocumentId, newDocument: persistence.newDocument } as never);
      useCollaborationStore.setState({ leaveDocument: collaboration.leaveDocument } as never);
    }
  });

  it('drops the deleted document’s queued saves: replayed, they would bring it back into Trash', async () => {
    useRelayDocumentStore.getState().setProvider(provider(async () => undefined));
    const discardPending = vi.spyOn(getSyncStateManager(), 'discardPending');
    try {
      await useRelayDocumentStore.getState().deleteFromHost('doc-a');
      expect(discardPending).toHaveBeenCalledWith('doc-a');
    } finally {
      discardPending.mockRestore();
    }
  });

  it('keeps the open document when not asked: Move to Personal keeps it as the personal copy', async () => {
    useRelayDocumentStore.getState().setProvider(provider(async () => undefined));
    const newDocument = vi.fn();
    const leaveDocument = vi.fn();
    const persistence = usePersistenceStore.getState();
    const collaboration = useCollaborationStore.getState();
    usePersistenceStore.setState({ currentDocumentId: 'doc-a', newDocument } as never);
    useCollaborationStore.setState({ leaveDocument } as never);
    try {
      await useRelayDocumentStore.getState().deleteFromHost('doc-a');
      expect(leaveDocument).not.toHaveBeenCalled();
      expect(newDocument).not.toHaveBeenCalled();
    } finally {
      usePersistenceStore.setState({ currentDocumentId: persistence.currentDocumentId, newDocument: persistence.newDocument } as never);
      useCollaborationStore.setState({ leaveDocument: collaboration.leaveDocument } as never);
    }
  });

  it('doesn’t wait on a share-link revoke that never answers: the delete goes ahead', async () => {
    vi.useFakeTimers();
    const revoke = vi.spyOn(webClient, 'revokeShareLink').mockImplementation(() => new Promise(() => {}));
    const deleteDocument = vi.fn(async () => undefined);
    useRelayDocumentStore.getState().setProvider({ deleteDocument } as unknown as DocumentProvider);
    try {
      const deleting = useRelayDocumentStore.getState().deleteFromHost('doc-a');
      await vi.advanceTimersByTimeAsync(10_000);
      await deleting;
      expect(deleteDocument).toHaveBeenCalledWith('doc-a');
    } finally {
      revoke.mockRestore();
      vi.useRealTimers();
    }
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
    const { collections, assignments } = useCollectionStore.getState();
    useCollectionStore.setState({ collections: { 'col-1': { id: 'col-1' } as never }, assignments: { 'doc-a': 'col-1' } });
    try {
      await expect(useRelayDocumentStore.getState().trashRelayDocument('doc-a')).rejects.toThrow('refused');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(JSON.parse(localStorage.getItem('docushark-trash-doc-doc-a')!).name).toBe('Plan');
      // Not deleted: it keeps its collection.
      expect(useCollectionStore.getState().assignments['doc-a']).toBe('col-1');
    } finally {
      useCollectionStore.setState({ collections, assignments });
    }
  });

  it('takes only its own copy out again when an earlier version stays beside it in Trash', async () => {
    useTrashStore.getState().trashLocal(docA({ name: 'Before it was shared', modifiedAt: 0 }) as never);
    useRelayDocumentStore.getState().setProvider(
      provider(async () => {
        throw new Error('refused');
      }),
    );
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'Plan', modifiedAt: 1 }) as never } });
    await expect(useRelayDocumentStore.getState().trashRelayDocument('doc-a')).rejects.toThrow('refused');
    await vi.waitFor(() => expect(getTrashItems().map(({ name }) => name)).toEqual(['Before it was shared']));
  });

  const fillTrash = (n: number) => {
    for (let i = 0; i < n; i++) {
      const old = { id: `old-${i}`, name: `Old ${i}`, pages: {}, pageOrder: [], modifiedAt: i, createdAt: 0 };
      const meta = { id: old.id, name: old.name, modifiedAt: i, createdAt: 0, pageCount: 0 };
      expect(moveToTrash(old as never, meta as never, undefined, { kind: 'stranded', origin: { relayId: 'r' } })).toBe(true);
    }
  };

  it('costs Trash nothing when the relay refuses the delete with Trash full: its oldest item stays', async () => {
    fillTrash(50);
    useRelayDocumentStore.getState().setProvider(
      provider(async () => {
        throw new Error('refused');
      }),
    );
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'Plan', modifiedAt: 1 }) as never } });

    await expect(useRelayDocumentStore.getState().trashRelayDocument('doc-a')).rejects.toThrow('refused');
    await vi.waitFor(() => expect(getTrashItem('doc-a')).toBeUndefined());
    expect(getTrashItems()).toHaveLength(50);
    expect(getTrashItem('old-0')).toBeDefined();
    expect(localStorage.getItem('docushark-trash-doc-old-0')).not.toBeNull();
  });

  it('lets the oldest item go once the delete went through with Trash full', async () => {
    fillTrash(50);
    useRelayDocumentStore.getState().setProvider(provider(async () => undefined));
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'Plan', modifiedAt: 1 }) as never } });

    await useRelayDocumentStore.getState().trashRelayDocument('doc-a');
    await vi.waitFor(() => expect(getTrashItems()).toHaveLength(50));
    expect(getTrashItem('doc-a')).toBeDefined();
    expect(getTrashItem('old-0')).toBeUndefined();
    expect(localStorage.getItem('docushark-trash-doc-old-0')).toBeNull();
  });

  it('costs Trash nothing when another Trash write comes while the delete is on its way, then it is refused', async () => {
    fillTrash(50);
    const other = { id: 'personal-1', name: 'Personal', pages: {}, pageOrder: [], modifiedAt: 1, createdAt: 0 };
    useRelayDocumentStore.getState().setProvider(
      provider(async () => {
        // A personal document goes to Trash meanwhile: it alone lets the oldest go.
        expect(useTrashStore.getState().trashLocal(other as never)).toBe(true);
        throw new Error('refused');
      }),
    );
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'Plan', modifiedAt: 1 }) as never } });

    await expect(useRelayDocumentStore.getState().trashRelayDocument('doc-a')).rejects.toThrow('refused');
    await vi.waitFor(() => expect(getTrashItem('doc-a')).toBeUndefined());
    expect(getTrashItems()).toHaveLength(50);
    expect(getTrashItem('old-0')).toBeUndefined();
    expect(getTrashItem('old-1')).toBeDefined();
    expect(localStorage.getItem('docushark-trash-doc-old-1')).not.toBeNull();
  });

  it('costs Trash nothing when two moves overlap and the second is refused', async () => {
    fillTrash(50);
    let refuseB: () => void = () => {};
    const deleteDocument = vi.fn(async (id: string) => {
      if (id === 'doc-b') await new Promise<void>((_, reject) => (refuseB = () => reject(new Error('refused'))));
    });
    useRelayDocumentStore.getState().setProvider({ deleteDocument } as unknown as DocumentProvider);
    useRelayDocumentStore.setState({
      documentCache: { 'doc-a': docA({ name: 'A', modifiedAt: 1 }) as never, 'doc-b': { ...docA({ name: 'B', modifiedAt: 1 }), id: 'doc-b' } as never },
    });

    const b = useRelayDocumentStore.getState().trashRelayDocument('doc-b');
    await vi.waitFor(() => expect(deleteDocument).toHaveBeenCalledWith('doc-b'));
    await useRelayDocumentStore.getState().trashRelayDocument('doc-a');
    refuseB();
    await expect(b).rejects.toThrow('refused');
    await vi.waitFor(() => expect(getTrashItem('doc-b')).toBeUndefined());
    // As if doc-a alone had moved: only the oldest went.
    expect(getTrashItems()).toHaveLength(50);
    expect(getTrashItem('doc-a')).toBeDefined();
    expect(getTrashItem('old-0')).toBeUndefined();
    expect(getTrashItem('old-1')).toBeDefined();
  });

  it('keeps the copy in Trash when the relay says the document was deleted already (410)', async () => {
    useRelayDocumentStore.getState().setProvider(
      provider(async () => {
        throw new RelayError(410, '/documents/doc-a', 'Gone');
      }),
    );
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'Plan', modifiedAt: 1 }) as never } });

    await expect(useRelayDocumentStore.getState().trashRelayDocument('doc-a')).rejects.toBeInstanceOf(RelayError);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getTrashItem('doc-a')).toBeDefined();
    expect(JSON.parse(localStorage.getItem('docushark-trash-doc-doc-a')!).name).toBe('Plan');
  });

  it('leaves a copy a strand put in Trash meanwhile when the delete then fails', async () => {
    useRelayDocumentStore.getState().setProvider(
      provider(async () => {
        // Deleted elsewhere meanwhile: the strand keeps its own copy.
        useTrashStore.getState().trashStranded(docA({ name: 'Stranded', modifiedAt: 2 }) as never, { relayId: 'relay' });
        throw new Error('network');
      }),
    );
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'Plan', modifiedAt: 1 }) as never } });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const pending = useRelayDocumentStore.getState().trashRelayDocument('doc-a');
      clock.mockReturnValue(now + 5);
      await expect(pending).rejects.toThrow('network');
    } finally {
      clock.mockRestore();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(JSON.parse(localStorage.getItem('docushark-trash-doc-doc-a')!).name).toBe('Stranded');
  });

  it('takes the editor’s own copy when the open document’s last save didn’t reach storage', async () => {
    useRelayDocumentStore.getState().setProvider(provider(async () => undefined));
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'In memory', modifiedAt: 1 }) as never } });
    localStorage.setItem('docushark-doc-doc-a', JSON.stringify(docA({ name: 'Stored', modifiedAt: 2 })));
    // A full storage refused the autosave: nothing is pending, and the editor stays dirty.
    registerAutoSaveFlush(() => {});
    const persistence = usePersistenceStore.getState();
    usePersistenceStore.setState({
      currentDocumentId: 'doc-a',
      currentDocumentName: 'Editor work',
      isDirty: true,
      relayDocContentPending: false,
      newDocument: vi.fn(),
    } as never);
    try {
      await useRelayDocumentStore.getState().trashRelayDocument('doc-a');
      const trashed = JSON.parse(localStorage.getItem('docushark-trash-doc-doc-a')!);
      expect(trashed.name).toBe('Editor work');
      expect(trashed.isRelayDocument).toBe(true);
    } finally {
      usePersistenceStore.setState({
        currentDocumentId: persistence.currentDocumentId,
        currentDocumentName: persistence.currentDocumentName,
        isDirty: persistence.isDirty,
        newDocument: persistence.newDocument,
      } as never);
    }
  });

  it('the editor’s copy holds a refused save’s stored copy: the stored copy and its mark go with the document', async () => {
    useRelayDocumentStore.getState().setProvider(provider(async () => undefined));
    localStorage.setItem('docushark-doc-doc-a', JSON.stringify(docA({ name: 'Stored (refused save)', modifiedAt: 1 })));
    localStorage.setItem('docushark-refused-saves', JSON.stringify({ 'doc-a': 1 }));
    registerAutoSaveFlush(() => {});
    const persistence = usePersistenceStore.getState();
    const pages = usePageStore.getState().getSnapshot();
    const file = 'c'.repeat(64);
    // On a page that isn't the active one: the snapshot takes the active
    // page's shapes from the canvas.
    usePageStore.setState({
      pages: {
        'page-1': {
          id: 'page-1',
          name: 'Page 1',
          shapes: { f1: { id: 'f1', type: 'file', x: 0, y: 0, width: 40, height: 40, blobRef: file } },
          shapeOrder: ['f1'],
          createdAt: 0,
          modifiedAt: 0,
        },
        'page-2': { id: 'page-2', name: 'Page 2', shapes: {}, shapeOrder: [], createdAt: 0, modifiedAt: 0 },
      },
      pageOrder: ['page-1', 'page-2'],
      activePageId: 'page-2',
    } as never);
    usePersistenceStore.setState({
      currentDocumentId: 'doc-a',
      currentDocumentName: 'Editor work',
      isDirty: true,
      relayDocContentPending: false,
      documents: { ...persistence.documents, 'doc-a': { id: 'doc-a', name: 'Stored', modifiedAt: 1, createdAt: 0, isRelayDocument: true } },
      newDocument: vi.fn(() => usePersistenceStore.setState({ currentDocumentId: null })),
    } as never);
    try {
      await useRelayDocumentStore.getState().trashRelayDocument('doc-a');
      const trashed = JSON.parse(localStorage.getItem('docushark-trash-doc-doc-a')!);
      expect(trashed.name).toBe('Editor work');
      // As a save would, it carries the files it references.
      expect(trashed.blobReferences).toEqual([file]);
      expect(localStorage.getItem('docushark-doc-doc-a')).toBeNull();
      expect(JSON.parse(localStorage.getItem('docushark-refused-saves') ?? '{}')['doc-a']).toBeUndefined();
      expect('doc-a' in usePersistenceStore.getState().documents).toBe(false);
    } finally {
      usePersistenceStore.setState({
        currentDocumentId: persistence.currentDocumentId,
        currentDocumentName: persistence.currentDocumentName,
        isDirty: persistence.isDirty,
        documents: persistence.documents,
        newDocument: persistence.newDocument,
      } as never);
      usePageStore.setState(pages as never);
    }
  });

  it('a second Move to Trash of the same document waits for the first: refused, both cost Trash nothing', async () => {
    fillTrash(50);
    let refuse: (e: unknown) => void = () => {};
    const deleteDocument = vi.fn(() => new Promise<void>((_, reject) => (refuse = reject)));
    useRelayDocumentStore.getState().setProvider({ deleteDocument } as unknown as DocumentProvider);
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'Plan', modifiedAt: 1 }) as never } });

    const first = useRelayDocumentStore.getState().trashRelayDocument('doc-a');
    await vi.waitFor(() => expect(deleteDocument).toHaveBeenCalledTimes(1));
    const second = useRelayDocumentStore.getState().trashRelayDocument('doc-a');
    expect(second).toBe(first);
    refuse(new RelayError(403, '/documents/doc-a', 'Forbidden'));
    await expect(first).rejects.toBeInstanceOf(RelayError);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deleteDocument).toHaveBeenCalledTimes(1);
    expect(getTrashItem('doc-a')).toBeUndefined();
    expect(getTrashItems()).toHaveLength(50);
    expect(getTrashItem('old-0')).toBeDefined();
  });

  it('leaves an entry another tab’s move wrote meanwhile when its own delete is refused', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    useRelayDocumentStore.getState().setProvider(
      provider(async () => {
        clock.mockReturnValue(now + 5);
        expect(
          useTrashStore.getState().trashStranded(docA({ name: 'Other tab', modifiedAt: 2 }) as never, { relayId: 'relay' }, undefined, { pending: true }),
        ).toBe(true);
        throw new RelayError(403, '/documents/doc-a', 'Forbidden');
      }),
    );
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'Plan', modifiedAt: 1 }) as never } });
    try {
      await expect(useRelayDocumentStore.getState().trashRelayDocument('doc-a')).rejects.toBeInstanceOf(RelayError);
      await new Promise((resolve) => setTimeout(resolve, 0));
      // Still that move's, and still waiting for its own answer.
      expect(JSON.parse(localStorage.getItem('docushark-trash-doc-doc-a')!).name).toBe('Other tab');
      expect(getTrashItem('doc-a')?.pendingSince).toBeDefined();
    } finally {
      clock.mockRestore();
    }
  });

  it('puts the editor’s own copy in Trash for an open document deleted elsewhere whose last save failed', async () => {
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'In memory', modifiedAt: 1 }) as never } });
    localStorage.setItem('docushark-doc-doc-a', JSON.stringify(docA({ name: 'Stored (refused save)', modifiedAt: 2 })));
    localStorage.setItem('docushark-refused-saves', JSON.stringify({ 'doc-a': 2 }));
    registerAutoSaveFlush(() => {});
    const persistence = usePersistenceStore.getState();
    usePersistenceStore.setState({
      currentDocumentId: 'doc-a',
      currentDocumentName: 'Editor work',
      isDirty: true,
      relayDocContentPending: false,
      newDocument: vi.fn(() => usePersistenceStore.setState({ currentDocumentId: null })),
    } as never);
    try {
      useRelayDocumentStore.getState().strandOrDemoteDeletedDoc('doc-a');
      await vi.waitFor(() => expect(localStorage.getItem('docushark-trash-doc-doc-a')).not.toBeNull());
      expect(JSON.parse(localStorage.getItem('docushark-trash-doc-doc-a')!).name).toBe('Editor work');
      // It holds the stored copy's work, refused save and all.
      expect(localStorage.getItem('docushark-doc-doc-a')).toBeNull();
    } finally {
      usePersistenceStore.setState({
        currentDocumentId: persistence.currentDocumentId,
        currentDocumentName: persistence.currentDocumentName,
        isDirty: persistence.isDirty,
        newDocument: persistence.newDocument,
      } as never);
    }
  });

  it('puts the editor’s own copy in Trash for an open document deleted elsewhere, even with saves queued and an offline copy', async () => {
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'In memory', modifiedAt: 1 }) as never } });
    localStorage.setItem('docushark-doc-doc-a', JSON.stringify(docA({ name: 'Stored', modifiedAt: 2 })));
    cacheMock.get.mockResolvedValueOnce(docA({ name: 'Offline copy', modifiedAt: 3 }));
    getSyncStateManager().queueSave(docA({ name: 'Queued', modifiedAt: 3 }) as never, 'relay');
    registerAutoSaveFlush(() => {});
    const persistence = usePersistenceStore.getState();
    const newDocument = vi.fn(() => usePersistenceStore.setState({ currentDocumentId: null }));
    usePersistenceStore.setState({
      currentDocumentId: 'doc-a',
      currentDocumentName: 'Editor work',
      isDirty: true,
      relayDocContentPending: false,
      newDocument,
    } as never);
    try {
      useRelayDocumentStore.getState().strandOrDemoteDeletedDoc('doc-a');
      await vi.waitFor(() => expect(localStorage.getItem('docushark-trash-doc-doc-a')).not.toBeNull());
      expect(JSON.parse(localStorage.getItem('docushark-trash-doc-doc-a')!).name).toBe('Editor work');
      expect(localStorage.getItem('docushark-doc-doc-a')).toBeNull();
      expect(getSyncStateManager().hasPendingChanges('doc-a')).toBe(false);
      expect(newDocument).toHaveBeenCalledWith(undefined, { discardOpen: true });
    } finally {
      getSyncStateManager().discardPending('doc-a');
      usePersistenceStore.setState({
        currentDocumentId: persistence.currentDocumentId,
        currentDocumentName: persistence.currentDocumentName,
        isDirty: persistence.isDirty,
        newDocument: persistence.newDocument,
      } as never);
    }
  });

  it('takes the offline copy for an open document whose content is still loading, with saves queued: its stored copy isn’t the editor’s', async () => {
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'In memory', modifiedAt: 1 }) as never } });
    localStorage.setItem('docushark-doc-doc-a', JSON.stringify(docA({ name: 'Stored', modifiedAt: 2 })));
    cacheMock.get.mockResolvedValueOnce(docA({ name: 'Offline copy', modifiedAt: 3 }));
    getSyncStateManager().queueSave(docA({ name: 'Queued', modifiedAt: 3 }) as never, 'relay');
    registerAutoSaveFlush(() => {});
    const persistence = usePersistenceStore.getState();
    usePersistenceStore.setState({
      currentDocumentId: 'doc-a',
      isDirty: false,
      relayDocContentPending: true,
      newDocument: vi.fn(() => usePersistenceStore.setState({ currentDocumentId: null })),
    } as never);
    try {
      useRelayDocumentStore.getState().strandOrDemoteDeletedDoc('doc-a');
      await vi.waitFor(() => expect(localStorage.getItem('docushark-trash-doc-doc-a')).not.toBeNull());
      expect(JSON.parse(localStorage.getItem('docushark-trash-doc-doc-a')!).name).toBe('Offline copy');
    } finally {
      getSyncStateManager().discardPending('doc-a');
      usePersistenceStore.setState({
        currentDocumentId: persistence.currentDocumentId,
        isDirty: persistence.isDirty,
        relayDocContentPending: persistence.relayDocContentPending,
        newDocument: persistence.newDocument,
      } as never);
    }
  });

  it('keeps its collection while the delete is on its way, and leaves it once deleted', async () => {
    // A save on its way meanwhile sends the document's collection.
    const during: (string | null)[] = [];
    useRelayDocumentStore.getState().setProvider(
      provider(async () => {
        during.push(useCollectionStore.getState().assignments['doc-a'] ?? null);
      }),
    );
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'Plan', modifiedAt: 1 }) as never } });
    const { collections, assignments } = useCollectionStore.getState();
    useCollectionStore.setState({ collections: { 'col-1': { id: 'col-1' } as never }, assignments: { 'doc-a': 'col-1' } });
    try {
      await useRelayDocumentStore.getState().trashRelayDocument('doc-a');
      expect(during).toEqual(['col-1']);
      await vi.waitFor(() => expect(useCollectionStore.getState().assignments['doc-a'] ?? null).toBeNull());
    } finally {
      useCollectionStore.setState({ collections, assignments });
    }
  });

  it('puts a newer copy in Trash when the refused-save marks can’t be read, and keeps the stored one', async () => {
    useRelayDocumentStore.getState().setProvider(provider(async () => undefined));
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'Latest', modifiedAt: 9 }) as never } });
    localStorage.setItem('docushark-doc-doc-a', JSON.stringify(docA({ name: 'Stored', modifiedAt: 1 })));
    localStorage.setItem('docushark-refused-saves', '{not json');

    await useRelayDocumentStore.getState().trashRelayDocument('doc-a');
    expect(JSON.parse(localStorage.getItem('docushark-trash-doc-doc-a')!).name).toBe('Latest');
    // It may hold a refused save that nothing can tell of: it stays.
    expect(JSON.parse(localStorage.getItem('docushark-doc-doc-a')!).name).toBe('Stored');
  });

  it('puts the newer copy in Trash for a document deleted elsewhere when the marks can’t be read', async () => {
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'Latest', modifiedAt: 9 }) as never } });
    localStorage.setItem('docushark-doc-doc-a', JSON.stringify(docA({ name: 'Stored', modifiedAt: 1 })));
    localStorage.setItem('docushark-refused-saves', '{not json');

    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc('doc-a');
    await vi.waitFor(() => expect(localStorage.getItem('docushark-trash-doc-doc-a')).not.toBeNull());
    expect(JSON.parse(localStorage.getItem('docushark-trash-doc-doc-a')!).name).toBe('Latest');
  });

  it('saves the open document before taking its copy: its latest work goes to Trash', async () => {
    useRelayDocumentStore.getState().setProvider(provider(async () => undefined));
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'In memory', modifiedAt: 1 }) as never } });
    // The pending autosave, run now: the editor's latest work reaches the stored copy.
    registerAutoSaveFlush(() => {
      localStorage.setItem('docushark-doc-doc-a', JSON.stringify(docA({ name: 'Latest edits', modifiedAt: 5 })));
    });
    const persistence = usePersistenceStore.getState();
    usePersistenceStore.setState({ currentDocumentId: 'doc-a', newDocument: vi.fn() } as never);
    try {
      await useRelayDocumentStore.getState().trashRelayDocument('doc-a');
      expect(JSON.parse(localStorage.getItem('docushark-trash-doc-doc-a')!).name).toBe('Latest edits');
    } finally {
      registerAutoSaveFlush(() => {});
      usePersistenceStore.setState({ currentDocumentId: persistence.currentDocumentId, newDocument: persistence.newDocument } as never);
    }
  });

  it('a copy left in Trash after a refused delete counts toward the limit again', async () => {
    fillTrash(49);
    useTrashStore.getState().trashStranded(docA({ name: 'Older', modifiedAt: 0 }) as never, { relayId: 'relay' });
    useRelayDocumentStore.getState().setProvider(
      provider(async () => {
        throw new Error('refused');
      }),
    );
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'Plan', modifiedAt: 1 }) as never } });
    await expect(useRelayDocumentStore.getState().trashRelayDocument('doc-a')).rejects.toThrow('refused');
    await new Promise((resolve) => setTimeout(resolve, 0));
    // One more item: with doc-a counted, the oldest goes.
    expect(useTrashStore.getState().trashLocal({ id: 'p', name: 'P', pages: {}, pageOrder: [], modifiedAt: 1, createdAt: 0 } as never)).toBe(true);
    expect(getTrashItems()).toHaveLength(50);
    expect(getTrashItem('old-0')).toBeUndefined();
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
