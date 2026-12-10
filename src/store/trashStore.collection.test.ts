/**
 * JP-418 — trashing a document drops its collection enrollment.
 *
 * A collection counts members from `collectionStore.assignments`. Before this
 * fix a trashed doc kept its assignment, so the collection's sidebar count kept
 * including a doc that no longer exists in the active set. `trashLocal` and
 * `trashStranded` (the single funnel for all three trash paths) now clear the
 * assignment. Restore brings the doc back Unassigned.
 *
 * We use the REAL `collectionStore` (a plain zustand store) and mock only the
 * storage layer so no IndexedDB is touched.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ kept: true }));
vi.mock('../storage/TrashStorage', () => ({
  moveToTrash: vi.fn(() => h.kept),
  getTrashItems: vi.fn(() => []),
  getTrashedBlobReferences: vi.fn(() => new Set<string>()),
  recoverFromTrash: vi.fn(),
  permanentlyDeleteFromTrash: vi.fn(),
  emptyTrash: vi.fn(() => 0),
  cleanupExpiredTrash: vi.fn(() => 0),
}));
vi.mock('../storage/AssetBundler', () => ({
  collectBlobReferences: vi.fn(() => []),
}));
vi.mock('../storage/BlobStorage', () => ({
  blobStorage: { listAllBlobs: vi.fn(async () => []) },
}));
vi.mock('../storage/BlobGarbageCollector', () => ({
  BlobGarbageCollector: class {
    collectGarbageIncremental = vi.fn(async () => {});
  },
}));
vi.mock('./persistenceStore', () => ({
  usePersistenceStore: { getState: () => ({ getDocumentList: () => [], adoptDocument: vi.fn() }) },
  loadDocumentFromStorage: vi.fn(() => null),
}));

import { useTrashStore } from './trashStore';
import { useCollectionStore } from './collectionStore';
import type { DiagramDocument } from '../types/Document';

const DOC_ID = 'doc-1';
const makeDoc = (): DiagramDocument =>
  ({ id: DOC_ID, name: 'My Doc', pages: {}, pageOrder: [] }) as unknown as DiagramDocument;

function seedAssignedDoc(): string {
  useCollectionStore.getState().reset();
  const cid = useCollectionStore.getState().createCollection('Research', undefined, 'local');
  useCollectionStore.getState().assignDocument(DOC_ID, cid);
  // Sanity: the doc counts as a member before trashing.
  expect(useCollectionStore.getState().assignments[DOC_ID]).toBe(cid);
  return cid;
}

describe('trashStore drops collection enrollment (JP-418)', () => {
  beforeEach(() => {
    useCollectionStore.getState().reset();
    h.kept = true;
  });

  it('trashLocal clears the doc assignment', () => {
    const cid = seedAssignedDoc();
    useTrashStore.getState().trashLocal(makeDoc());
    expect(useCollectionStore.getState().assignments[DOC_ID]).toBeUndefined();
    // The collection's member count (derived from assignments) drops to 0.
    const count = Object.values(useCollectionStore.getState().assignments).filter((c) => c === cid).length;
    expect(count).toBe(0);
  });

  it('trashLocal keeps the assignment, and says so, when the Trash had no room to keep the document', () => {
    const cid = seedAssignedDoc();
    h.kept = false;
    expect(useTrashStore.getState().trashLocal(makeDoc())).toBe(false);
    expect(useCollectionStore.getState().assignments[DOC_ID]).toBe(cid);
  });

  it('trashStranded keeps the assignment, and says so, when the Trash had no room (DSK-315)', () => {
    const cid = seedAssignedDoc();
    h.kept = false;
    expect(useTrashStore.getState().trashStranded(makeDoc(), { relayId: 'relay-1' })).toBe(false);
    expect(useCollectionStore.getState().assignments[DOC_ID]).toBe(cid);
  });

  it('trashStranded writes through the writer it is given, which makes room (DSK-315)', async () => {
    const { moveToTrash } = await import('../storage/TrashStorage');
    const write = () => true;
    expect(useTrashStore.getState().trashStranded(makeDoc(), { relayId: 'relay-1' }, write)).toBe(true);
    expect(vi.mocked(moveToTrash).mock.lastCall?.[3]).toEqual(expect.objectContaining({ kind: 'stranded', write }));
  });

  it('trashStranded clears the doc assignment', () => {
    const cid = seedAssignedDoc();
    useTrashStore.getState().trashStranded(makeDoc(), { relayId: 'relay-1' });
    expect(useCollectionStore.getState().assignments[DOC_ID]).toBeUndefined();
    const count = Object.values(useCollectionStore.getState().assignments).filter((c) => c === cid).length;
    expect(count).toBe(0);
  });
});
