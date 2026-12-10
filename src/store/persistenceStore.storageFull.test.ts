/**
 * Copies of workspace documents make room in a full localStorage (DSK-315).
 *
 * They never did, so once they'd filled storage no workspace document opened
 * and no personal document could be saved. A write that still doesn't fit
 * throws, as before: the stored copy is what a save the workspace refused, and
 * several other paths, read as current.
 *
 * jsdom's localStorage has a browser's quota: 5,000,000 characters.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ensureCollabSessionForDoc = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../collaboration/ensureCollabSession', () => ({ ensureCollabSessionForDoc }));

const cache = vi.hoisted(() => ({
  put: vi.fn(async () => {}),
  getMeta: vi.fn(() => null),
  list: vi.fn(() => []),
  getCachedIds: vi.fn(() => []),
}));
vi.mock('../storage/RelayDocumentCache', () => ({ RelayDocumentCache: cache }));

const sync = vi.hoisted(() => ({
  queueSave: vi.fn(() => ({ id: 'op-1' })),
  hasPendingChanges: vi.fn(() => false),
  processQueueForHost: vi.fn(async () => []),
}));
vi.mock('../collaboration/SyncStateManager', () => ({ getSyncStateManager: () => sync }));

import type { DiagramDocument } from '../types/Document';
import { useNotificationStore } from './notificationStore';
import { saveDocumentToStorage, usePersistenceStore } from './persistenceStore';
import { useDocumentStore } from './documentStore';
import { useRelayDocumentStore } from './relayDocumentStore';
import { resetHeadroomPause } from './storageRoom';

const key = (id: string) => `docushark-doc-${id}`;

/** A document whose one shape holds `size` characters of text. */
function doc(id: string, size: number, extra: Partial<DiagramDocument> = {}): DiagramDocument {
  const shape = { id: 's1', type: 'rectangle', x: 0, y: 0, width: 10, height: 10, rotation: 0, text: 'x'.repeat(size) };
  return {
    id,
    name: id,
    version: 2,
    createdAt: 1,
    modifiedAt: 1,
    pages: { p1: { id: 'p1', name: 'P', shapes: { s1: shape }, shapeOrder: ['s1'], createdAt: 1, modifiedAt: 1 } },
    pageOrder: ['p1'],
    activePageId: 'p1',
    ...extra,
  } as unknown as DiagramDocument;
}

/** Copies of five workspace documents the workspace has: 4.5 million characters. */
function fillWithCopies(): void {
  const relayDocuments: Record<string, unknown> = {};
  ['a', 'b', 'c', 'd', 'e'].forEach((id, i) => {
    localStorage.setItem(key(id), JSON.stringify(doc(id, 900_000, { isRelayDocument: true, modifiedAt: i + 1 })));
    relayDocuments[id] = { id, name: id, pageCount: 1, createdAt: 1, modifiedAt: i + 1 };
  });
  useRelayDocumentStore.setState({ relayDocuments } as never);
}

beforeEach(() => {
  resetHeadroomPause();
  localStorage.clear();
  vi.clearAllMocks();
  usePersistenceStore.setState({ currentDocumentId: null, documents: {}, isDirty: false });
  useRelayDocumentStore.setState({ relayDocuments: {}, authenticated: false } as never);
  useNotificationStore.setState({ notifications: [] } as never);
});

describe('a personal document too big to store (DSK-315)', () => {
  it("isn't saved, and says so: the edit stays unsaved", () => {
    localStorage.setItem(key('mine'), JSON.stringify(doc('mine', 10)));
    expect(usePersistenceStore.getState().loadDocument('mine')).toBe(true);
    useDocumentStore.getState().updateShape('s1', { text: 'x'.repeat(5_100_000) } as never);
    usePersistenceStore.getState().markDirty();
    expect(() => usePersistenceStore.getState().saveDocument()).toThrow('Storage may be full');
    expect(usePersistenceStore.getState().isDirty).toBe(true);
    expect(JSON.parse(localStorage.getItem(key('mine'))!).pages.p1.shapes.s1.text).toBe('x'.repeat(10));
  });
});

describe('a workspace document that only just fits (DSK-315)', () => {
  it('opens, with room left for the index and the registry', () => {
    fillWithCopies();
    let used = 0;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)!;
      used += k.length + (localStorage.getItem(k) ?? '').length;
    }
    const overhead = JSON.stringify(doc('w', 0, { isRelayDocument: true })).length + key('w').length;
    // Its copy fits with fifty characters to spare: not enough for the index.
    const w = doc('w', 5_000_000 - used - overhead - 50, { isRelayDocument: true });
    expect(() => usePersistenceStore.getState().loadRemoteDocument(w)).not.toThrow();
    expect(usePersistenceStore.getState().currentDocumentId).toBe('w');
    expect(localStorage.getItem(key('w'))).not.toBeNull();
    expect(localStorage.getItem(key('a'))).toBeNull();
  });
});

describe('a personal document, with storage full of workspace copies (DSK-315)', () => {
  it('saves: the oldest copy makes room', () => {
    fillWithCopies();
    localStorage.setItem('docushark-kept-files', JSON.stringify({ mine: ['a1'.repeat(32)] }));
    saveDocumentToStorage(doc('mine', 900_000));
    // Stored again, its copy counts its own files.
    expect(localStorage.getItem('docushark-kept-files')).toBeNull();
    expect(localStorage.getItem(key('mine'))).not.toBeNull();
    expect(localStorage.getItem(key('a'))).toBeNull();
    expect(['b', 'c', 'd', 'e'].every((id) => localStorage.getItem(key(id)) !== null)).toBe(true);
  });

  it("doesn't let the open document's copy go", () => {
    fillWithCopies();
    usePersistenceStore.setState({ currentDocumentId: 'a' });
    saveDocumentToStorage(doc('mine', 900_000));
    expect(localStorage.getItem(key('a'))).not.toBeNull();
    expect(localStorage.getItem(key('b'))).toBeNull();
  });

  it("doesn't let the copy of the document opened last in any tab go: the next start opens it", () => {
    fillWithCopies();
    localStorage.setItem('docushark-current-doc', 'a');
    saveDocumentToStorage(doc('mine', 900_000));
    expect(localStorage.getItem(key('a'))).not.toBeNull();
    expect(localStorage.getItem(key('b'))).toBeNull();
  });

  it('forgets the copies that went from the index', () => {
    fillWithCopies();
    usePersistenceStore.setState({
      documents: { a: { id: 'a', name: 'a', pageCount: 1, createdAt: 1, modifiedAt: 1, isRelayDocument: true } },
    } as never);
    saveDocumentToStorage(doc('mine', 900_000));
    expect(usePersistenceStore.getState().documents['a']).toBeUndefined();
  });

  it("isn't saved when even that doesn't make room: it says so, and the copies stay", () => {
    fillWithCopies();
    expect(() => saveDocumentToStorage(doc('mine', 5_100_000))).toThrow('Storage may be full');
    expect(['a', 'b', 'c', 'd', 'e'].every((id) => localStorage.getItem(key(id)) !== null)).toBe(true);
  });
});
