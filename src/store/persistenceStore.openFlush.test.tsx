/**
 * Opening a workspace document saves the one being left first, once, with
 * the real autosave hook installed (a flush runs only a pending save), and a
 * reload of the open document doesn't save over its fresh copy (DSK-315). An
 * in-place restore that can't be reloaded closes the document unsaved.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';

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
import { useAutoSave } from '../hooks/useAutoSave';
import { flushAutoSaveNow } from './autoSaveGuard';
import { NoRoomToOpenError, reattachAwaitingRelayDocument, usePersistenceStore } from './persistenceStore';
import { useRelayDocumentStore } from './relayDocumentStore';
import { useDocumentStore } from './documentStore';
import { useNotificationStore } from './notificationStore';
import { useConnectionStore } from './connectionStore';
import { usePageStore } from './pageStore';
import { useRichTextPagesStore } from './richTextPagesStore';
import { openRestoredDocument } from '../services/openDocument';
import { resetHeadroomPause } from './storageRoom';
import {
  flushPendingPageDeletes,
  isPageDeletePending,
  requestPageDelete,
  undoPageDelete,
  usePendingPageDeletes,
} from './pendingPageDeleteStore';

const key = (id: string) => `docushark-doc-${id}`;

function Harness() {
  useAutoSave();
  return null;
}

function page(id: string, shapeId: string, size: number) {
  const shape = { id: shapeId, type: 'rectangle', x: 0, y: 0, width: 10, height: 10, rotation: 0, text: 'x'.repeat(size) };
  return { id, name: id.toUpperCase(), shapes: { [shapeId]: shape }, shapeOrder: [shapeId], createdAt: 1, modifiedAt: 1 };
}

function twoPages(id: string, sizeOne: number, sizeTwo: number, extra: Partial<DiagramDocument> = {}): DiagramDocument {
  return {
    id,
    name: id,
    version: 2,
    createdAt: 1,
    modifiedAt: 1,
    pages: { p1: page('p1', 's1', sizeOne), p2: page('p2', 's2', sizeTwo) },
    pageOrder: ['p1', 'p2'],
    activePageId: 'p1',
    ...extra,
  } as unknown as DiagramDocument;
}

function onePage(id: string, size: number, extra: Partial<DiagramDocument> = {}): DiagramDocument {
  return {
    id,
    name: id,
    version: 2,
    createdAt: 1,
    modifiedAt: 1,
    pages: { q1: page('q1', 't1', size) },
    pageOrder: ['q1'],
    activePageId: 'q1',
    ...extra,
  } as unknown as DiagramDocument;
}

function used(): number {
  let n = 0;
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i)!;
    n += k.length + (localStorage.getItem(k) ?? '').length;
  }
  return n;
}

/** Fill with a personal document (never let go) until `free` characters remain. */
function fillLeaving(free: number): void {
  const overhead = JSON.stringify(onePage('filler', 0)).length + key('filler').length;
  localStorage.setItem(key('filler'), JSON.stringify(onePage('filler', 5_000_000 - used() - free - overhead)));
}

const stored = (id: string) => JSON.parse(localStorage.getItem(key(id))!) as DiagramDocument;
const textOf = (d: { pages: Record<string, { shapes: Record<string, unknown> }> }, pageId: string, shapeId: string) =>
  (d.pages[pageId]?.shapes[shapeId] as { text: string } | undefined)?.text;

/** Record the page order of each write of `id`'s stored copy, without changing what is written. */
function recordWrites(id: string): { writes: string[]; restore: () => void } {
  const writes: string[] = [];
  const real = Storage.prototype.setItem;
  Storage.prototype.setItem = function (k: string, v: string) {
    if (k === key(id)) writes.push(JSON.stringify((JSON.parse(v) as DiagramDocument).pageOrder));
    return real.call(this, k, v);
  };
  return { writes, restore: () => { Storage.prototype.setItem = real; } };
}

beforeEach(() => {
  resetHeadroomPause();
  localStorage.clear();
  vi.clearAllMocks();
  usePersistenceStore.setState({
    currentDocumentId: null,
    documents: {},
    isDirty: false,
    autoSaveEnabled: true,
    isAwaitingRelayLoad: false,
    relayDocContentPending: false,
  } as never);
  useRelayDocumentStore.setState({ relayDocuments: {}, authenticated: false } as never);
  useNotificationStore.setState({ notifications: [] } as never);
});

afterEach(() => {
  for (const id of Object.keys(usePendingPageDeletes.getState().pending)) undoPageDelete(id);
  cleanup();
});

describe('opening another workspace document saves the one being left (DSK-315)', () => {
  it('saves its pending edit first', () => {
    render(<Harness />);
    localStorage.setItem(key('mine'), JSON.stringify(twoPages('mine', 10, 10)));
    expect(usePersistenceStore.getState().loadDocument('mine')).toBe(true);

    useDocumentStore.getState().updateShape('s1', { text: 'edited' } as never);
    usePersistenceStore.getState().loadRemoteDocument(onePage('w', 10, { isRelayDocument: true }));

    expect(usePersistenceStore.getState().currentDocumentId).toBe('w');
    expect(textOf(stored('mine') as never, 'p1', 's1')).toBe('edited');
  });

  it('finishes a page deletion waiting in its Undo window, and saves the document once, without the page', () => {
    render(<Harness />);
    localStorage.setItem(key('mine'), JSON.stringify(twoPages('mine', 10, 10)));
    expect(usePersistenceStore.getState().loadDocument('mine')).toBe(true);

    const { writes, restore } = recordWrites('mine');
    try {
      // The open page: the next one shows, and a save is scheduled.
      expect(requestPageDelete('canvas', 'p1', 'P1')).toBe(true);
      usePersistenceStore.getState().loadRemoteDocument(onePage('w', 10, { isRelayDocument: true }));
    } finally {
      restore();
    }

    expect(writes).toEqual(['["p2"]']);
    expect(stored('mine').pageOrder).toEqual(['p2']);
    expect(isPageDeletePending('p1')).toBe(false);
  });

  it('a workspace document saved over REST is sent once, without the page', () => {
    render(<Harness />);
    localStorage.setItem(key('r'), JSON.stringify(twoPages('r', 10, 10, { isRelayDocument: true })));
    expect(usePersistenceStore.getState().loadDocument('r')).toBe(true);
    const sent: string[] = [];
    const original = useRelayDocumentStore.getState().saveToHost;
    useRelayDocumentStore.setState({
      saveToHost: vi.fn(async (d: DiagramDocument) => {
        sent.push(JSON.stringify(d.pageOrder));
        return {};
      }),
    } as never);
    useConnectionStore.setState({ status: 'authenticated' } as never);
    try {
      expect(requestPageDelete('canvas', 'p1', 'P1')).toBe(true);
      usePersistenceStore.getState().loadRemoteDocument(onePage('w', 10, { isRelayDocument: true }));
    } finally {
      useConnectionStore.setState({ status: 'disconnected' } as never);
      useRelayDocumentStore.setState({ saveToHost: original } as never);
    }

    expect(sent).toEqual(['["p2"]']);
  });

  it("refused for lack of room: the one being left stays open, its deletion and edit saved, and the other isn't stored", () => {
    render(<Harness />);
    localStorage.setItem(key('mine'), JSON.stringify(twoPages('mine', 10, 50_000)));
    expect(usePersistenceStore.getState().loadDocument('mine')).toBe(true);
    fillLeaving(100_000);

    // An edit that didn't fit: its save failed, and the document stays unsaved.
    useDocumentStore.getState().updateShape('s1', { text: 'y'.repeat(120_000) } as never);
    flushAutoSaveNow();
    expect(usePersistenceStore.getState().isDirty).toBe(true);

    // The big page goes, its Undo still open; then another document is opened.
    expect(requestPageDelete('canvas', 'p2', 'P2')).toBe(true);
    expect(() =>
      usePersistenceStore.getState().loadRemoteDocument(onePage('w', 60_000, { isRelayDocument: true, modifiedAt: 7 })),
    ).toThrow(NoRoomToOpenError);

    expect(usePersistenceStore.getState().currentDocumentId).toBe('mine');
    expect(stored('mine').pageOrder).toEqual(['p1']);
    expect(textOf(stored('mine') as never, 'p1', 's1')).toHaveLength(120_000);
    expect(localStorage.getItem(key('w'))).toBeNull();
    expect('w' in usePersistenceStore.getState().documents).toBe(false);
  });
});

describe('a reload of the open document (DSK-315)', () => {
  it('stores what the editor shows, and a waiting page deletion finishes against the fresh pages', async () => {
    render(<Harness />);
    localStorage.setItem(key('w'), JSON.stringify(twoPages('w', 10, 10, { isRelayDocument: true, modifiedAt: 1 })));
    expect(usePersistenceStore.getState().loadDocument('w')).toBe(true);
    usePersistenceStore.setState({ isAwaitingRelayLoad: true, relayDocContentPending: false } as never);
    // The workspace's copy is newer: page one says more.
    const original = useRelayDocumentStore.getState().loadRelayDocument;
    useRelayDocumentStore.setState({
      loadRelayDocument: vi.fn(async () => twoPages('w', 20, 10, { isRelayDocument: true, modifiedAt: 5 })),
    } as never);
    expect(requestPageDelete('canvas', 'p2', 'P2')).toBe(true);
    try {
      await reattachAwaitingRelayDocument();
    } finally {
      useRelayDocumentStore.setState({ loadRelayDocument: original } as never);
    }

    // The stored copy is the fresh one the editor shows, and the deletion still waits.
    expect(stored('w').pageOrder).toEqual(['p1', 'p2']);
    expect(textOf(stored('w') as never, 'p1', 's1')).toHaveLength(20);
    expect(textOf(usePageStore.getState() as never, 'p1', 's1')).toHaveLength(20);
    expect(isPageDeletePending('p2')).toBe(true);

    // When it finishes, it applies to the fresh pages, and they are saved.
    flushPendingPageDeletes();
    flushAutoSaveNow();
    expect(stored('w').pageOrder).toEqual(['p1']);
    expect(textOf(stored('w') as never, 'p1', 's1')).toHaveLength(20);
  });

  it('keeps a page waiting to be deleted out of view, and Undo shows it again', () => {
    render(<Harness />);
    localStorage.setItem(key('w'), JSON.stringify(twoPages('w', 10, 10, { isRelayDocument: true, modifiedAt: 1 })));
    expect(usePersistenceStore.getState().loadDocument('w')).toBe(true);
    expect(requestPageDelete('canvas', 'p1', 'P1')).toBe(true);
    expect(usePageStore.getState().activePageId).toBe('p2');

    // The fresh copy still has page one, and shows it.
    usePersistenceStore.getState().loadRemoteDocument(twoPages('w', 20, 10, { isRelayDocument: true, modifiedAt: 5 }));
    expect(usePageStore.getState().activePageId).toBe('p2');
    expect(isPageDeletePending('p1')).toBe(true);

    undoPageDelete('p1');
    expect(usePageStore.getState().activePageId).toBe('p1');
  });

  it('does the same for a writing page', () => {
    render(<Harness />);
    const writing = {
      pageOrder: ['rt-1', 'rt-2'],
      pages: {
        'rt-1': { id: 'rt-1', name: 'One', content: '<p>One</p>', order: 0, createdAt: 1, modifiedAt: 1 },
        'rt-2': { id: 'rt-2', name: 'Two', content: '<p>Two</p>', order: 1, createdAt: 1, modifiedAt: 1 },
      },
      activePageId: 'rt-1',
    };
    const withWriting = (modifiedAt: number) =>
      twoPages('w', 10, 10, { isRelayDocument: true, modifiedAt, richTextPages: writing } as never);
    localStorage.setItem(key('w'), JSON.stringify(withWriting(1)));
    expect(usePersistenceStore.getState().loadDocument('w')).toBe(true);
    expect(requestPageDelete('prose', 'rt-1', 'One')).toBe(true);
    expect(useRichTextPagesStore.getState().activePageId).toBe('rt-2');

    usePersistenceStore.getState().loadRemoteDocument(withWriting(5));
    expect(useRichTextPagesStore.getState().activePageId).toBe('rt-2');
    expect(isPageDeletePending('rt-1')).toBe(true);
  });

  it('moving off a page waiting to be deleted schedules no save', () => {
    render(<Harness />);
    localStorage.setItem(key('w'), JSON.stringify(twoPages('w', 10, 10, { isRelayDocument: true, modifiedAt: 1 })));
    expect(usePersistenceStore.getState().loadDocument('w')).toBe(true);
    const sent: string[] = [];
    const originalSave = useRelayDocumentStore.getState().saveToHost;
    useRelayDocumentStore.setState({
      saveToHost: vi.fn(async (d: DiagramDocument) => {
        sent.push(d.id);
        return {};
      }),
    } as never);
    useConnectionStore.setState({ status: 'authenticated' } as never);
    try {
      expect(requestPageDelete('canvas', 'p1', 'P1')).toBe(true);
      flushAutoSaveNow(); // the save the deletion's own page switch scheduled
      sent.length = 0;
      usePersistenceStore.getState().loadRemoteDocument(twoPages('w', 20, 10, { isRelayDocument: true, modifiedAt: 5 }));
      expect(usePageStore.getState().activePageId).toBe('p2');
      const { writes, restore } = recordWrites('w');
      try {
        flushAutoSaveNow(); // stands for the autosave timer firing later
      } finally {
        restore();
      }
      expect(writes).toEqual([]);
      expect(sent).toEqual([]);
    } finally {
      useRelayDocumentStore.setState({ saveToHost: originalSave } as never);
      useConnectionStore.setState({ status: 'disconnected' } as never);
    }
  });

  it('with no page waiting, shows the page the fresh copy shows', () => {
    render(<Harness />);
    localStorage.setItem(key('w'), JSON.stringify(twoPages('w', 10, 10, { isRelayDocument: true, modifiedAt: 1 })));
    expect(usePersistenceStore.getState().loadDocument('w')).toBe(true);
    usePersistenceStore.getState().loadRemoteDocument(twoPages('w', 20, 10, { isRelayDocument: true, modifiedAt: 5 }));
    expect(usePageStore.getState().activePageId).toBe('p1');
  });
});

describe('a restore whose document can\'t be shown (DSK-315)', () => {
  const original = {
    load: useRelayDocumentStore.getState().loadRelayDocument,
    save: useRelayDocumentStore.getState().saveToHost,
  };
  /** The workspace documents sent over REST, by id. */
  let sent: string[];

  beforeEach(() => {
    sent = [];
    useRelayDocumentStore.setState({
      saveToHost: vi.fn(async (d: DiagramDocument) => {
        sent.push(d.id);
        return {};
      }),
    } as never);
    useConnectionStore.setState({ status: 'authenticated' } as never);
  });

  afterEach(() => {
    useRelayDocumentStore.setState({ loadRelayDocument: original.load, saveToHost: original.save } as never);
    useConnectionStore.setState({ status: 'disconnected' } as never);
  });

  const restoredAs = (doc: DiagramDocument | Error) =>
    useRelayDocumentStore.setState({
      loadRelayDocument: vi.fn(async () => {
        if (doc instanceof Error) throw doc;
        return doc;
      }),
    } as never);
  const lastMessage = () => {
    const { notifications } = useNotificationStore.getState();
    return notifications[notifications.length - 1]?.message ?? '';
  };

  it('in place, refused for lack of room: the document closes unsaved, so its old view never goes back over the restore', async () => {
    render(<Harness />);
    localStorage.setItem(key('w'), JSON.stringify(twoPages('w', 10, 10, { isRelayDocument: true, modifiedAt: 1 })));
    expect(usePersistenceStore.getState().loadDocument('w')).toBe(true);
    // The restored version's second page is too big to store.
    restoredAs(twoPages('w', 10, 5_100_000, { isRelayDocument: true, modifiedAt: 9 }));
    const openDocuments = vi.fn();

    await openRestoredDocument('w', { inPlace: true }, openDocuments);
    // Whatever is typed next, nothing reaches the workspace for this document.
    useDocumentStore.getState().updateShape('s1', { text: 'edited' } as never);
    flushAutoSaveNow();
    await Promise.resolve();

    expect(usePersistenceStore.getState().currentDocumentId).not.toBe('w');
    expect(sent).not.toContain('w');
    expect(textOf(stored('w') as never, 'p1', 's1')).toHaveLength(10);
    expect(openDocuments).toHaveBeenCalledOnce();
    expect(lastMessage()).toContain('this document couldn’t be reloaded');
    expect(lastMessage()).toContain('so it was closed');
    expect(lastMessage()).toContain('Settings → Storage');
  });

  it('in place, with a page deletion waiting: the deletion ends with the document, and nothing is saved', async () => {
    render(<Harness />);
    localStorage.setItem(key('w'), JSON.stringify(twoPages('w', 10, 10, { isRelayDocument: true, modifiedAt: 1 })));
    expect(usePersistenceStore.getState().loadDocument('w')).toBe(true);
    expect(requestPageDelete('canvas', 'p2', 'P2')).toBe(true);
    restoredAs(twoPages('w', 10, 5_100_000, { isRelayDocument: true, modifiedAt: 9 }));

    await openRestoredDocument('w', { inPlace: true });
    flushAutoSaveNow();
    await Promise.resolve();

    expect(usePersistenceStore.getState().currentDocumentId).not.toBe('w');
    expect(isPageDeletePending('p2')).toBe(false);
    expect(sent).not.toContain('w');
    expect(stored('w').pageOrder).toEqual(['p1', 'p2']);
  });

  for (const outcome of ['refused', 'reloaded'] as const) {
    it(`in place (${outcome}): an edit waiting to be saved, or typed while the restored version loads, never reaches the workspace`, async () => {
      render(<Harness />);
      localStorage.setItem(key('w'), JSON.stringify(twoPages('w', 10, 10, { isRelayDocument: true, modifiedAt: 1 })));
      expect(usePersistenceStore.getState().loadDocument('w')).toBe(true);
      useDocumentStore.getState().updateShape('s1', { text: 'edited before' } as never);
      const restored = twoPages('w', 30, outcome === 'refused' ? 5_100_000 : 10, { isRelayDocument: true, modifiedAt: 9 });
      useRelayDocumentStore.setState({
        loadRelayDocument: vi.fn(async () => {
          flushAutoSaveNow(); // the autosave timer fires while the restored version loads
          useDocumentStore.getState().updateShape('s1', { text: 'typed meanwhile' } as never);
          return restored;
        }),
      } as never);

      await openRestoredDocument('w', { inPlace: true });
      flushAutoSaveNow();
      await Promise.resolve();

      expect(sent).not.toContain('w');
      if (outcome === 'reloaded') {
        expect(usePersistenceStore.getState().currentDocumentId).toBe('w');
        expect(textOf(usePageStore.getState() as never, 'p1', 's1')).toHaveLength(30);
      } else {
        expect(usePersistenceStore.getState().currentDocumentId).not.toBe('w');
      }
    });
  }

  it('in place, refused as newer than this build: it closes too, and says why', async () => {
    render(<Harness />);
    localStorage.setItem(key('w'), JSON.stringify(twoPages('w', 10, 10, { isRelayDocument: true, modifiedAt: 1 })));
    expect(usePersistenceStore.getState().loadDocument('w')).toBe(true);
    restoredAs(twoPages('w', 10, 10, { isRelayDocument: true, modifiedAt: 9, version: 999 }));

    await openRestoredDocument('w', { inPlace: true });

    expect(usePersistenceStore.getState().currentDocumentId).not.toBe('w');
    expect(lastMessage()).toContain('a newer version of DocuShark saved it, so it was closed');
  });

  it('a new copy that can\'t be opened leaves the open document as it is', async () => {
    render(<Harness />);
    localStorage.setItem(key('w'), JSON.stringify(twoPages('w', 10, 10, { isRelayDocument: true, modifiedAt: 1 })));
    expect(usePersistenceStore.getState().loadDocument('w')).toBe(true);
    restoredAs(twoPages('copy', 10, 5_100_000, { isRelayDocument: true, modifiedAt: 9 }));

    await openRestoredDocument('copy', { inPlace: false });

    expect(usePersistenceStore.getState().currentDocumentId).toBe('w');
    expect(lastMessage()).toContain('the new copy couldn’t be opened');
    expect(lastMessage()).not.toContain('closed');
  });

  it('in place, when another document is open by then, that one stays', async () => {
    render(<Harness />);
    localStorage.setItem(key('other'), JSON.stringify(twoPages('other', 10, 10, { isRelayDocument: true, modifiedAt: 1 })));
    expect(usePersistenceStore.getState().loadDocument('other')).toBe(true);
    // Its own edit, still waiting to be saved, is its own: it isn't dropped.
    useDocumentStore.getState().updateShape('s1', { text: 'edited' } as never);
    restoredAs(new Error('offline'));

    await openRestoredDocument('w', { inPlace: true });
    flushAutoSaveNow();
    await Promise.resolve();

    expect(usePersistenceStore.getState().currentDocumentId).toBe('other');
    expect(sent).toContain('other');
    expect(lastMessage()).toBe('Restored, but this document couldn’t be reloaded. Reopen it from Documents.');
  });
});
