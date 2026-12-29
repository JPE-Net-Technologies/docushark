import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  getTrashItems,
  moveToTrash,
  recoverFromTrash,
  permanentlyDeleteFromTrash,
  emptyTrash,
  cleanupExpiredTrash,
  getTrashItem,
  isInTrash,
  MAX_TRASH_ITEMS,
  getTrashCount,
  getTrashedBlobReferences,
  getStoredTrashDocument,
  settleTrashMove,
  type TrashItem,
} from './TrashStorage';
import type { DiagramDocument, DocumentMetadata } from '../types/Document';

// Mock localStorage
const localStorageMock = (() => {
  let store: Record<string, string> = {};
  return {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => { store[key] = value; },
    removeItem: (key: string) => { delete store[key]; },
    clear: () => { store = {}; },
    get length() { return Object.keys(store).length; },
    key: (i: number) => Object.keys(store)[i] ?? null,
  };
})();

Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock });

// Helper to create test documents
function createTestDocument(id: string, name: string): DiagramDocument {
  return {
    id,
    name,
    pages: {},
    pageOrder: ['page-1'],
    activePageId: 'page-1',
    createdAt: Date.now(),
    modifiedAt: Date.now(),
    version: 1,
  };
}

function createTestMetadata(id: string, name: string): DocumentMetadata {
  return {
    id,
    name,
    createdAt: Date.now(),
    modifiedAt: Date.now(),
    pageCount: 1,
  };
}

describe('TrashStorage', () => {
  beforeEach(() => {
    localStorageMock.clear();
  });

  describe('getTrashItems', () => {
    it('returns empty array when no trash', () => {
      expect(getTrashItems()).toEqual([]);
    });

    it('filters out expired items', () => {
      const items: TrashItem[] = [
        {
          id: 'doc-1',
          name: 'Valid Doc',
          deletedAt: Date.now(),
          expiresAt: Date.now() + 10000, // Future
          originalMetadata: createTestMetadata('doc-1', 'Valid Doc'),
        },
        {
          id: 'doc-2',
          name: 'Expired Doc',
          deletedAt: Date.now() - 20000,
          expiresAt: Date.now() - 10000, // Past
          originalMetadata: createTestMetadata('doc-2', 'Expired Doc'),
        },
      ];
      localStorageMock.setItem('docushark-trash', JSON.stringify(items));

      const result = getTrashItems();
      expect(result).toHaveLength(1);
      expect(result[0]?.name).toBe('Valid Doc');
    });
  });

  describe('moveToTrash', () => {
    it('moves document to trash', () => {
      const doc = createTestDocument('doc-1', 'Test Doc');
      const metadata = createTestMetadata('doc-1', 'Test Doc');

      const result = moveToTrash(doc, metadata);

      expect(result).toBe(true);
      expect(getTrashItems()).toHaveLength(1);
      expect(isInTrash('doc-1')).toBe(true);
    });

    it('stores document data for recovery', () => {
      const doc = createTestDocument('doc-1', 'Test Doc');
      const metadata = createTestMetadata('doc-1', 'Test Doc');

      moveToTrash(doc, metadata);

      // Document should be stored
      const stored = localStorageMock.getItem('docushark-trash-doc-doc-1');
      expect(stored).not.toBeNull();

      const parsedDoc = JSON.parse(stored!);
      expect(parsedDoc.id).toBe('doc-1');
      expect(parsedDoc.name).toBe('Test Doc');
    });

    it('replaces the entry of a document already in Trash instead of listing it twice (DSK-282)', () => {
      // A document can be stranded twice: once when it was deleted elsewhere,
      // and again when its left-behind saves are kept.
      const strand = (name: string) =>
        moveToTrash(createTestDocument('doc-1', name), createTestMetadata('doc-1', name), undefined, { kind: 'stranded' });
      strand('Old copy');
      strand('New copy');

      expect(getTrashItems()).toHaveLength(1);
      expect(getTrashItem('doc-1')?.name).toBe('New copy');
      expect(getStoredTrashDocument('doc-1')?.name).toBe('New copy');
    });

    describe('deleted again after a backup brought it back', () => {
      const put = (name: string, options = {}) =>
        moveToTrash(createTestDocument('doc-1', name), createTestMetadata('doc-1', name), undefined, options);
      const versions = () => getTrashItems().map(({ id, name }) => [name, getStoredTrashDocument(id)?.name]);

      it.each([
        ['another version', {}, {}],
        ['one from a workspace it was moved to meanwhile', {}, { kind: 'stranded' }],
        ['one of its own after a workspace’s', { kind: 'stranded' }, {}],
      ])('keeps %s beside the one there, and restores either', (_what, first, then) => {
        expect(put('With today’s work', first)).toBe(true);
        expect(put('As in the backup', then)).toBe(true);
        expect(versions()).toEqual([['As in the backup', 'As in the backup'], ['With today’s work', 'With today’s work']]);
        const [later, earlier] = getTrashItems();
        expect(later!.id).toBe('doc-1');
        expect(earlier!.originalMetadata.id).toBe(earlier!.id);
        expect(recoverFromTrash(earlier!.id).document).toMatchObject({ id: earlier!.id, name: 'With today’s work' });
        expect(recoverFromTrash('doc-1').document).toMatchObject({ id: 'doc-1', name: 'As in the backup' });
        expect(Object.keys(localStorage).filter((key) => key.startsWith('docushark-trash-doc-'))).toEqual([]);
      });

      it('holds one that is the same only once', () => {
        const same = createTestDocument('doc-1', 'Survey');
        for (let n = 0; n < 2; n++) moveToTrash(same, createTestMetadata('doc-1', 'Survey'));
        expect(getTrashItems()).toHaveLength(1);
      });

      it.each([1, 2, 3])('without room for write %i, both the document and Trash stay as they were', (full) => {
        put('With today’s work');
        const before = JSON.stringify(localStorage);
        let writes = 0;
        const write = (key: string, value: string) => {
          writes += 1;
          if (writes === full) return false;
          localStorage.setItem(key, value);
          return true;
        };
        expect(put('As in the backup', { write })).toBe(false);
        expect(writes).toBe(full);
        expect(JSON.stringify(localStorage)).toBe(before);
      });
    });

    it('puts one behind those it’s told to, so a full Trash drops it before them', () => {
      const put = (id: string, options = {}) => moveToTrash(createTestDocument(id, id), createTestMetadata(id, id), undefined, options);
      const ids = () => getTrashItems().map(({ id }) => id);
      put('from before');
      put('today');
      put('yesterday', { behind: new Set(['today']) });
      put('last year', { behind: new Set(['today', 'yesterday']) });
      put('this morning', { behind: new Set(['today', 'no longer there']) });
      expect(ids()).toEqual(['today', 'this morning', 'yesterday', 'last year', 'from before']);
      for (let n = 0; n < MAX_TRASH_ITEMS - 3; n++) put(`n${n}`, { behind: new Set(['today', 'this morning', 'yesterday']) });
      expect(ids()).toHaveLength(MAX_TRASH_ITEMS);
      expect(ids().slice(0, 3)).toEqual(['today', 'this morning', 'yesterday']);
      expect(ids()).not.toContain('last year');
      expect(getStoredTrashDocument('last year')).toBeNull();
    });

    describe('when storage has no room (DSK-315)', () => {
      const TRASH_LIST = 'docushark-trash';
      const BODY = 'docushark-trash-doc-doc-1';
      /** A writer for which the named keys don't fit. */
      const writerRefusing = (...full: string[]) => (key: string, value: string) => {
        if (full.includes(key)) return false;
        localStorage.setItem(key, value);
        return true;
      };

      it('writes through the writer it is given', () => {
        const writes: string[] = [];
        const write = (key: string, value: string) => {
          writes.push(key);
          localStorage.setItem(key, value);
          return true;
        };
        expect(moveToTrash(createTestDocument('doc-1', 'Doc'), createTestMetadata('doc-1', 'Doc'), undefined, { write })).toBe(true);
        expect(writes).toEqual([BODY, TRASH_LIST]);
      });

      it('changes nothing when the document doesn’t fit', () => {
        const write = writerRefusing(BODY);
        expect(moveToTrash(createTestDocument('doc-1', 'Doc'), createTestMetadata('doc-1', 'Doc'), undefined, { write })).toBe(false);
        expect(localStorage.getItem(BODY)).toBeNull();
        expect(getTrashItems()).toEqual([]);
      });

      it('leaves no document nothing lists when the list doesn’t fit', () => {
        const write = writerRefusing(TRASH_LIST);
        expect(moveToTrash(createTestDocument('doc-1', 'Doc'), createTestMetadata('doc-1', 'Doc'), undefined, { write })).toBe(false);
        expect(localStorage.getItem(BODY)).toBeNull();
      });

      it('puts back the copy already in Trash when the list doesn’t fit', () => {
        moveToTrash(createTestDocument('doc-1', 'Old copy'), createTestMetadata('doc-1', 'Old copy'));
        const write = writerRefusing(TRASH_LIST);
        expect(moveToTrash(createTestDocument('doc-1', 'New copy'), createTestMetadata('doc-1', 'New copy'), undefined, { write })).toBe(false);
        expect(getStoredTrashDocument('doc-1')?.name).toBe('Old copy');
        expect(getTrashItem('doc-1')?.name).toBe('Old copy');
      });

      it('deletes no older item when the list doesn’t fit', () => {
        for (let i = 0; i < 50; i++) moveToTrash(createTestDocument(`doc-${i}`, `Doc ${i}`), createTestMetadata(`doc-${i}`, `Doc ${i}`));
        const write = writerRefusing(TRASH_LIST);
        expect(moveToTrash(createTestDocument('doc-new', 'New'), createTestMetadata('doc-new', 'New'), undefined, { write })).toBe(false);
        expect(getTrashItems()).toHaveLength(50);
        expect(getTrashItems().every((item) => getStoredTrashDocument(item.id) !== null)).toBe(true);
      });
    });

    it('enforces max items limit', () => {
      // Add 51 items (over limit of 50)
      for (let i = 0; i < 51; i++) {
        const doc = createTestDocument(`doc-${i}`, `Doc ${i}`);
        const metadata = createTestMetadata(`doc-${i}`, `Doc ${i}`);
        moveToTrash(doc, metadata);
      }

      const items = getTrashItems();
      expect(items.length).toBeLessThanOrEqual(50);
    });
  });

  describe('recoverFromTrash', () => {
    it('recovers document from trash', () => {
      const doc = createTestDocument('doc-1', 'Test Doc');
      const metadata = createTestMetadata('doc-1', 'Test Doc');
      moveToTrash(doc, metadata);

      const result = recoverFromTrash('doc-1');

      expect(result.success).toBe(true);
      expect(result.document?.id).toBe('doc-1');
      expect(result.document?.name).toBe('Test Doc');
      expect(isInTrash('doc-1')).toBe(false);
    });

    it('returns error for missing document', () => {
      const result = recoverFromTrash('nonexistent');

      expect(result.success).toBe(false);
      expect(result.error).toContain('not found');
    });

    it('preserves tags through trash + recover (JP-388)', () => {
      const doc = createTestDocument('doc-tags', 'Tagged Doc');
      doc.tags = ['alpha', 'beta'];
      moveToTrash(doc, createTestMetadata('doc-tags', 'Tagged Doc'));

      const result = recoverFromTrash('doc-tags');

      expect(result.success).toBe(true);
      expect(result.document?.tags).toEqual(['alpha', 'beta']);
    });

    it('removes document from trash storage after recovery', () => {
      const doc = createTestDocument('doc-1', 'Test Doc');
      const metadata = createTestMetadata('doc-1', 'Test Doc');
      moveToTrash(doc, metadata);

      recoverFromTrash('doc-1');

      // Document storage should be removed
      expect(localStorageMock.getItem('docushark-trash-doc-doc-1')).toBeNull();
    });
  });

  describe('permanentlyDeleteFromTrash', () => {
    it('permanently deletes from trash', () => {
      const doc = createTestDocument('doc-1', 'Test Doc');
      const metadata = createTestMetadata('doc-1', 'Test Doc');
      moveToTrash(doc, metadata);

      const result = permanentlyDeleteFromTrash('doc-1');

      expect(result).toBe(true);
      expect(isInTrash('doc-1')).toBe(false);
      expect(localStorageMock.getItem('docushark-trash-doc-doc-1')).toBeNull();
    });
  });

  describe('emptyTrash', () => {
    it('removes all items from trash', () => {
      for (let i = 0; i < 5; i++) {
        const doc = createTestDocument(`doc-${i}`, `Doc ${i}`);
        const metadata = createTestMetadata(`doc-${i}`, `Doc ${i}`);
        moveToTrash(doc, metadata);
      }

      const deleted = emptyTrash();

      expect(deleted).toBe(5);
      expect(getTrashItems()).toHaveLength(0);
    });
  });

  describe('cleanupExpiredTrash', () => {
    it('removes expired items', () => {
      // Create items with explicit past expiry
      const items: TrashItem[] = [
        {
          id: 'doc-1',
          name: 'Expired Doc',
          deletedAt: Date.now() - 20000,
          expiresAt: Date.now() - 1000, // Already expired
          originalMetadata: createTestMetadata('doc-1', 'Expired Doc'),
        },
      ];
      localStorageMock.setItem('docushark-trash', JSON.stringify(items));
      localStorageMock.setItem('docushark-trash-doc-doc-1', JSON.stringify(createTestDocument('doc-1', 'Expired Doc')));

      const cleaned = cleanupExpiredTrash();

      expect(cleaned).toBe(1);
      expect(localStorageMock.getItem('docushark-trash-doc-doc-1')).toBeNull();
    });

    it('keeps non-expired items', () => {
      const doc = createTestDocument('doc-1', 'Test Doc');
      const metadata = createTestMetadata('doc-1', 'Test Doc');

      // Trash with long retention
      moveToTrash(doc, metadata, 3600000);

      const cleaned = cleanupExpiredTrash();

      expect(cleaned).toBe(0);
      expect(getTrashCount()).toBe(1);
    });
  });

  describe('getTrashItem', () => {
    it('returns item by ID', () => {
      const doc = createTestDocument('doc-1', 'Test Doc');
      const metadata = createTestMetadata('doc-1', 'Test Doc');
      moveToTrash(doc, metadata);

      const item = getTrashItem('doc-1');

      expect(item).toBeDefined();
      expect(item?.id).toBe('doc-1');
      expect(item?.name).toBe('Test Doc');
    });

    it('returns undefined for missing item', () => {
      expect(getTrashItem('nonexistent')).toBeUndefined();
    });
  });

  describe('isInTrash', () => {
    it('returns true for trashed documents', () => {
      const doc = createTestDocument('doc-1', 'Test Doc');
      const metadata = createTestMetadata('doc-1', 'Test Doc');
      moveToTrash(doc, metadata);

      expect(isInTrash('doc-1')).toBe(true);
    });

    it('returns false for non-trashed documents', () => {
      expect(isInTrash('doc-1')).toBe(false);
    });
  });

  describe('kind / origin / blobReferences (JP-291)', () => {
    it('defaults to local kind and snapshots blobReferences from the doc', () => {
      const doc = { ...createTestDocument('doc-1', 'Test Doc'), blobReferences: ['blob-a', 'blob-b'] };
      moveToTrash(doc, createTestMetadata('doc-1', 'Test Doc'));

      const item = getTrashItem('doc-1');
      expect(item?.kind).toBe('local');
      expect(item?.blobReferences).toEqual(['blob-a', 'blob-b']);
      expect(item?.origin).toBeUndefined();
    });

    it('records stranded kind + origin + explicit blobReferences', () => {
      const doc = createTestDocument('doc-2', 'Stranded Doc');
      moveToTrash(doc, createTestMetadata('doc-2', 'Stranded Doc'), undefined, {
        kind: 'stranded',
        origin: { relayId: 'relay-1', ownerId: 'user-1', lastSyncedAt: 123 },
        blobReferences: ['blob-c'],
      });

      const item = getTrashItem('doc-2');
      expect(item?.kind).toBe('stranded');
      expect(item?.origin).toEqual({ relayId: 'relay-1', ownerId: 'user-1', lastSyncedAt: 123 });
      expect(item?.blobReferences).toEqual(['blob-c']);
    });

    it('getStoredTrashDocument reads bytes without recovering', () => {
      const doc = createTestDocument('doc-3', 'Test Doc');
      moveToTrash(doc, createTestMetadata('doc-3', 'Test Doc'));

      expect(getStoredTrashDocument('doc-3')?.id).toBe('doc-3');
      expect(isInTrash('doc-3')).toBe(true); // still in trash
      expect(getStoredTrashDocument('missing')).toBeNull();
    });
  });

  describe('getTrashedBlobReferences (GC mark-set source)', () => {
    it('unions blob refs across all non-expired trashed docs', () => {
      moveToTrash(createTestDocument('doc-1', 'A'), createTestMetadata('doc-1', 'A'), undefined, {
        blobReferences: ['blob-a', 'blob-shared'],
      });
      moveToTrash(createTestDocument('doc-2', 'B'), createTestMetadata('doc-2', 'B'), undefined, {
        blobReferences: ['blob-b', 'blob-shared'],
      });

      const refs = getTrashedBlobReferences();
      expect(refs).toEqual(new Set(['blob-a', 'blob-b', 'blob-shared']));
    });

    it('drops a doc\'s refs once it is purged (so the GC can reclaim)', () => {
      moveToTrash(createTestDocument('doc-1', 'A'), createTestMetadata('doc-1', 'A'), undefined, {
        blobReferences: ['blob-a'],
      });
      expect(getTrashedBlobReferences().has('blob-a')).toBe(true);

      permanentlyDeleteFromTrash('doc-1');
      expect(getTrashedBlobReferences().has('blob-a')).toBe(false);
    });

    it('falls back to the stored document for legacy items without blobReferences', () => {
      // Simulate a pre-JP-291 trash entry: list item lacks blobReferences, but
      // the stored document carries them.
      const items: TrashItem[] = [
        {
          id: 'legacy-1',
          name: 'Legacy',
          deletedAt: Date.now(),
          expiresAt: Date.now() + 100000,
          originalMetadata: createTestMetadata('legacy-1', 'Legacy'),
        },
      ];
      localStorageMock.setItem('docushark-trash', JSON.stringify(items));
      localStorageMock.setItem(
        'docushark-trash-doc-legacy-1',
        JSON.stringify({ ...createTestDocument('legacy-1', 'Legacy'), blobReferences: ['legacy-blob'] })
      );

      expect(getTrashedBlobReferences().has('legacy-blob')).toBe(true);
    });
  });

  describe('getTrashCount', () => {
    it('returns correct count', () => {
      expect(getTrashCount()).toBe(0);

      const doc1 = createTestDocument('doc-1', 'Doc 1');
      const doc2 = createTestDocument('doc-2', 'Doc 2');
      moveToTrash(doc1, createTestMetadata('doc-1', 'Doc 1'));
      moveToTrash(doc2, createTestMetadata('doc-2', 'Doc 2'));

      expect(getTrashCount()).toBe(2);
    });
  });
});

describe('pending moves and the limit (DSK-315)', () => {
  beforeEach(() => {
    localStorageMock.clear();
  });

  const trash = (id: string, options = {}) =>
    moveToTrash(createTestDocument(id, id), createTestMetadata(id, id), undefined, options);

  it('a pending move neither counts toward the limit nor goes to make room, until it settles', () => {
    for (let i = 0; i < 50; i++) expect(trash(`old-${i}`)).toBe(true);
    expect(trash('pending', { pending: true })).toBe(true);
    expect(getTrashItems()).toHaveLength(51);
    // Another write meanwhile lets one item go, as it would alone.
    expect(trash('other')).toBe(true);
    expect(getTrashItem('old-0')).toBeUndefined();
    expect(getTrashItem('old-1')).toBeDefined();
    expect(getTrashItems()).toHaveLength(51);
    // Settled: it counts, and the oldest goes with its body.
    expect(settleTrashMove('pending')).toBe(1);
    expect(getTrashItems()).toHaveLength(50);
    expect(getTrashItem('old-1')).toBeUndefined();
    expect(localStorageMock.getItem('docushark-trash-doc-old-1')).toBeNull();
    expect(getTrashItem('pending')).toBeDefined();
  });

  it('a plain write over a pending move ends it: the item counts again', () => {
    for (let i = 0; i < 50; i++) expect(trash(`old-${i}`)).toBe(true);
    expect(trash('doc', { pending: true, kind: 'stranded' })).toBe(true);
    expect(getTrashItems()).toHaveLength(51);
    // A strand replaces it, as when the document is deleted elsewhere
    // meanwhile: it counts at once, and for every later write.
    expect(trash('doc', { kind: 'stranded' })).toBe(true);
    expect(getTrashItems()).toHaveLength(50);
    expect(getTrashItem('old-0')).toBeUndefined();
    expect(trash('newest')).toBe(true);
    expect(getTrashItems()).toHaveLength(50);
    expect(getTrashItem('old-1')).toBeUndefined();
  });

  it('another tab, or the app after a reload, sees the pending move too', async () => {
    for (let i = 0; i < 50; i++) expect(trash(`old-${i}`)).toBe(true);
    expect(trash('pending', { pending: true })).toBe(true);
    // A fresh copy of the module shares nothing in memory with this one.
    vi.resetModules();
    const otherTab = await import('./TrashStorage');
    expect(otherTab.moveToTrash(createTestDocument('other', 'O'), createTestMetadata('other', 'O'))).toBe(true);
    expect(getTrashItem('old-0')).toBeUndefined();
    expect(getTrashItem('old-1')).toBeDefined();
    expect(getTrashItems()).toHaveLength(51);
  });

  it('a move left unanswered for five minutes counts again: the app may have closed mid-move', () => {
    for (let i = 0; i < 50; i++) expect(trash(`old-${i}`)).toBe(true);
    expect(trash('pending', { pending: true })).toBe(true);
    const realNow = Date.now;
    const later = realNow() + 5 * 60 * 1000 + 1;
    Date.now = () => later;
    try {
      expect(trash('newest')).toBe(true);
      // Both count: the two oldest go.
      expect(getTrashItems()).toHaveLength(50);
      expect(getTrashItem('old-1')).toBeUndefined();
      expect(getTrashItem('pending')).toBeDefined();
    } finally {
      Date.now = realNow;
    }
  });

  it('a clock set back a little leaves a move pending', () => {
    for (let i = 0; i < 50; i++) expect(trash(`old-${i}`)).toBe(true);
    expect(trash('pending', { pending: true })).toBe(true);
    const realNow = Date.now;
    const earlier = realNow() - 1000;
    Date.now = () => earlier;
    try {
      expect(trash('newest')).toBe(true);
      // Still pending: it neither counts nor goes, so one old item makes room.
      expect(getTrashItem('pending')).toBeDefined();
      expect(getTrashItem('old-0')).toBeUndefined();
      expect(getTrashItem('old-1')).toBeDefined();
      expect(getTrashItems()).toHaveLength(51);
    } finally {
      Date.now = realNow;
    }
  });

  it('a clock set back can’t hold a move pending for longer than five minutes', () => {
    for (let i = 0; i < 50; i++) expect(trash(`old-${i}`)).toBe(true);
    // Read before the pending write, so the move is at least this old.
    const before = Date.now();
    expect(trash('pending', { pending: true })).toBe(true);
    const realNow = Date.now;
    const earlier = before - 5 * 60 * 1000 - 1;
    Date.now = () => earlier;
    try {
      expect(trash('newest')).toBe(true);
      expect(getTrashItems()).toHaveLength(50);
      expect(getTrashItem('old-1')).toBeUndefined();
    } finally {
      Date.now = realNow;
    }
  });

  it('removing one item keeps an expired one listed, so the sweep removes it with its copy', () => {
    // One clock for the writes: a millisecond passing between them would let
    // the second write's trim take the expiring item first.
    const realNow = Date.now;
    const start = realNow();
    Date.now = () => start;
    try {
      expect(moveToTrash(createTestDocument('expiring', 'E'), createTestMetadata('expiring', 'E'), 1)).toBe(true);
      expect(trash('other')).toBe(true);
    } finally {
      Date.now = realNow;
    }
    const later = start + 10;
    Date.now = () => later;
    try {
      expect(permanentlyDeleteFromTrash('other')).toBe(true);
      expect(cleanupExpiredTrash()).toBe(1);
      expect(localStorageMock.getItem('docushark-trash-doc-expiring')).toBeNull();
    } finally {
      Date.now = realNow;
    }
  });

  it('Empty Trash removes expired copies too, and counts only those Trash showed', () => {
    const realNow = Date.now;
    const start = realNow();
    Date.now = () => start;
    try {
      expect(moveToTrash(createTestDocument('expiring', 'E'), createTestMetadata('expiring', 'E'), 1)).toBe(true);
      expect(trash('shown')).toBe(true);
    } finally {
      Date.now = realNow;
    }
    // Still listed, though expired: Empty Trash is what removes it.
    expect(JSON.parse(localStorageMock.getItem('docushark-trash')!).map((i: { id: string }) => i.id)).toContain('expiring');
    const later = start + 10;
    Date.now = () => later;
    try {
      expect(emptyTrash()).toBe(1);
      expect(localStorageMock.getItem('docushark-trash-doc-expiring')).toBeNull();
      expect(localStorageMock.getItem('docushark-trash-doc-shown')).toBeNull();
    } finally {
      Date.now = realNow;
    }
  });

  it('drops an expired item with its body, rather than leaving the body unlisted', () => {
    const now = Date.now();
    expect(moveToTrash(createTestDocument('expiring', 'E'), createTestMetadata('expiring', 'E'), 1)).toBe(true);
    const later = now + 10;
    const realNow = Date.now;
    Date.now = () => later;
    try {
      expect(trash('pending', { pending: true })).toBe(true);
      expect(localStorageMock.getItem('docushark-trash-doc-expiring')).toBeNull();
      expect(getTrashItem('expiring')).toBeUndefined();
      expect(settleTrashMove('pending')).toBe(0);
    } finally {
      Date.now = realNow;
    }
  });
});
