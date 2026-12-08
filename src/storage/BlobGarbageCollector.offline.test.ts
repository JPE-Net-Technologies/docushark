/**
 * The files of a workspace document saved for offline use are in use (DSK-310).
 *
 * Clean-up counted only the documents in localStorage and the Trash. A document
 * made available offline and not opened here since is in neither, so emptying
 * the Trash, or Clean Up, deleted its images. And when the documents couldn't
 * be read, whatever hadn't been counted yet looked unused.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  offline: [] as string[] | null,
  listFails: false,
}));

vi.mock('../store/persistenceStore', () => ({
  usePersistenceStore: {
    getState: () => ({
      getDocumentList: () => {
        if (state.listFails) throw new Error('the list cannot be read');
        return [{ id: 'mine', modifiedAt: 1, name: 'Mine' }];
      },
    }),
  },
  loadDocumentFromStorage: (id: string) => (id === 'mine' ? { id, blobReferences: ['mine-blob'] } : null),
}));
vi.mock('./TrashStorage', () => ({ getTrashedBlobReferences: () => new Set<string>() }));
vi.mock('./RelayDocumentCache', () => ({
  RelayDocumentCache: { blobReferences: async () => state.offline },
}));

import { BlobGarbageCollector } from './BlobGarbageCollector';
import type { BlobStorage } from './BlobStorage';
import type { BlobMetadata } from './BlobTypes';

function collector() {
  const deleted: string[] = [];
  const blobs = ['mine-blob', 'offline-blob', 'unused-blob'].map(
    (id) => ({ id, size: 10, type: 'image/png', createdAt: 0, usageCount: 0 }) as BlobMetadata,
  );
  const storage = {
    listAllBlobs: async () => blobs.filter((b) => !deleted.includes(b.id)),
    deleteBlob: async (id: string) => void deleted.push(id),
  } as unknown as BlobStorage;
  return { gc: new BlobGarbageCollector(storage), deleted };
}

describe('clean-up and offline copies (DSK-310)', () => {
  beforeEach(() => {
    state.offline = ['offline-blob'];
    state.listFails = false;
  });

  it.each(['collectGarbage', 'collectGarbageIncremental'] as const)('%s keeps the files of offline copies', async (sweep) => {
    const { gc, deleted } = collector();
    expect((await gc.getOrphanedBlobs()).map((b) => b.id)).toEqual(['unused-blob']);
    expect((await gc[sweep]()).blobsDeleted).toBe(1);
    expect(deleted).toEqual(['unused-blob']);

    state.offline = [];
    await gc[sweep]();
    expect(deleted).toEqual(['unused-blob', 'offline-blob']);
  });

  it('deletes only what it was asked about, and not what is in use', async () => {
    state.offline = [];
    const { gc, deleted } = collector();
    await gc.collectGarbageIncremental({ only: new Set(['mine-blob', 'offline-blob']) });
    expect(deleted).toEqual(['offline-blob']);
  });

  it.each([
    ["the offline copies can't be read", () => (state.offline = null)],
    ["the documents can't be listed", () => (state.listFails = true)],
  ])('deletes nothing when %s', async (_, fail) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fail();
    const { gc, deleted } = collector();
    expect(await gc.getOrphanedBlobs()).toEqual([]);
    expect((await gc.collectGarbage()).blobsDeleted).toBe(0);
    expect((await gc.collectGarbageIncremental()).blobsDeleted).toBe(0);
    expect(deleted).toEqual([]);
  });
});
