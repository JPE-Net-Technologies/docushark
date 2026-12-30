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
  /** What's saved to a shape library. */
  library: [] as { shapeData: unknown }[],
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
vi.mock('./TrashStorage', () => ({
  getTrashedBlobReferences: () => new Set<string>(),
  isInTrash: (id: string) => id === 'old',
}));
vi.mock('./RelayDocumentCache', () => ({
  RelayDocumentCache: { blobReferences: async () => state.offline },
}));

import { BlobGarbageCollector, whileFilesArrive } from './BlobGarbageCollector';
import type { BlobStorage } from './BlobStorage';
import type { BlobMetadata } from './BlobTypes';

const PHOTO = 'a1'.repeat(32);

function collector(ids = ['mine-blob', 'offline-blob', 'unused-blob']) {
  const deleted: string[] = [];
  const blobs = ids.map(
    (id) => ({ id, size: 10, type: 'image/png', createdAt: 0, usageCount: 0 }) as BlobMetadata,
  );
  const storage = {
    listAllBlobs: async () => blobs.filter((b) => !deleted.includes(b.id)),
    deleteBlob: async (id: string) => void deleted.push(id),
    listAllShapeItems: async () => state.library,
  } as unknown as BlobStorage;
  return { gc: new BlobGarbageCollector(storage), deleted, storage };
}

describe('clean-up and offline copies (DSK-310)', () => {
  beforeEach(() => {
    state.offline = ['offline-blob'];
    state.listFails = false;
    state.library = [];
    localStorage.clear();
  });

  it.each([
    ['a document another tab made', () => localStorage.setItem('docushark-doc-theirs', `{"id":"theirs","blobReferences":["${PHOTO}"]}`)],
    ["a document that can't be parsed", () => localStorage.setItem('docushark-doc-torn', `{"id":"torn","blobReferences":["${PHOTO}"]`)],
    ["a document's PDF logo", () => localStorage.setItem('docushark-doc-mine', `{"pdfSettings":{"coverPage":{"logoBlobId":"${PHOTO}"}}}`)],
    ["a trashed document's PDF logo", () => localStorage.setItem('docushark-trash-doc-old', `{"pdfSettings":{"coverPage":{"logoBlobId":"${PHOTO}"}}}`)],
    ["the PDF defaults' logo", () => localStorage.setItem('docushark-pdf-export', `{"state":{"coverPageDefaults":{"logoBlobId":"${PHOTO}"}}}`)],
    ['a stored copy that went to make room (DSK-315)', () => localStorage.setItem('docushark-kept-files', `{"gone":["${PHOTO}"]}`)],
    ['a shape saved to a library', () => state.library.push({ shapeData: { rootShape: { type: 'file', blobRef: PHOTO } } })],
  ])('keeps the files of %s', async (_, arrange) => {
    const { gc, deleted } = collector([PHOTO]);
    arrange();
    await gc.collectGarbageIncremental();
    await gc.collectGarbage();
    expect(deleted).toEqual([]);

    // Nothing else counts: not where a file was last scrolled to, nor what's
    // left of a document whose time in the Trash ran out.
    localStorage.clear();
    state.library = [];
    localStorage.setItem('docushark-file-view-state', `{"${PHOTO}":{"page":3}}`);
    localStorage.setItem('docushark-trash-doc-expired', `{"blobReferences":["${PHOTO}"]}`);
    await gc.collectGarbage();
    expect(deleted).toEqual([PHOTO]);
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

  it.each([
    ['collectGarbage', 1],
    ['collectGarbageIncremental', 10],
  ] as const)('%s stops when files arrive, and they wait for those being deleted', async (sweep, atOnce) => {
    const { gc, deleted, storage } = collector(Array.from({ length: 25 }, (_, n) => `unused-${n}`));
    let go = () => {};
    const held = new Promise<void>((resolve) => (go = resolve));
    const remove = storage.deleteBlob;
    const started = new Promise<void>((resolve) => {
      storage.deleteBlob = async (id) => {
        resolve();
        await held;
        await remove(id);
      };
    });
    const sweeping = gc[sweep]();
    await started;
    const goneByThen = whileFilesArrive(async () => {
      const before = deleted.length;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return [before, deleted.length];
    });
    go();
    expect(await goneByThen).toEqual([atOnce, atOnce]);
    expect(await sweeping).toMatchObject({ blobsDeleted: atOnce, bytesFreed: atOnce * 10 });
    expect(deleted).toHaveLength(atOnce);
  });

  it('lists no files as unused while some arrive, and those wait for every clean-up that’s deleting', async () => {
    const slow = collector(['unused-1']);
    const quick = collector(['unused-2']);
    let go = () => {};
    const held = new Promise<void>((resolve) => (go = resolve));
    const remove = slow.storage.deleteBlob;
    slow.storage.deleteBlob = (id) => held.then(() => remove(id));
    const sweeping = [slow.gc.collectGarbage(), quick.gc.collectGarbage()];
    await vi.waitFor(() => expect(quick.deleted).toEqual(['unused-2']));
    const { gc } = collector(['arriving']);
    const arriving = whileFilesArrive(async () => [slow.deleted.length, (await gc.getOrphanedBlobs()).length]);
    go();
    expect(await arriving).toEqual([1, 0]);
    expect(await gc.getOrphanedBlobs()).toHaveLength(1);
    await Promise.all(sweeping);
  });

  it('counts what it deleted, not what it couldn’t', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { gc, storage } = collector(['unused-1', 'unused-2']);
    const remove = storage.deleteBlob;
    storage.deleteBlob = (id) => (id === 'unused-1' ? Promise.reject(new Error('disk')) : remove(id));
    expect(await gc.collectGarbage()).toMatchObject({ blobsDeleted: 1, bytesFreed: 10 });
  });
});
