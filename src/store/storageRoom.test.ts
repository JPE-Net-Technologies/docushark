/**
 * Copies of workspace documents make room in localStorage (DSK-315).
 *
 * jsdom's localStorage has a browser's quota, 5,000,000 characters, and throws
 * the same QuotaExceededError when it's full.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  listed: {} as Record<string, { modifiedAt: number }>,
  queued: new Set<string>(),
}));
vi.mock('./relayDocumentStore', () => ({
  useRelayDocumentStore: { getState: () => ({ relayDocuments: state.listed }) },
}));
vi.mock('../collaboration/SyncStateManager', () => ({
  getSyncStateManager: () => ({ hasPendingChanges: (id: string) => state.queued.has(id) }),
}));

import { usePendingSyncPages } from './pendingSyncPages';
import {
  copiesThatMayGo,
  forgetKeptFiles,
  HEADROOM,
  resetHeadroomPause,
  isStorageFull,
  KEPT_FILES_KEY,
  keptFilesOf,
  setItemMakingRoom,
} from './storageRoom';

const PHOTO = 'a1'.repeat(32);
const SIZE = 900_000;
const key = (id: string) => `docushark-doc-${id}`;

/** A stored copy of a workspace document, about 900,000 characters. */
function store(id: string, modifiedAt: number, extra: Record<string, unknown> = {}): void {
  localStorage.setItem(key(id), JSON.stringify({ id, name: id, isRelayDocument: true, modifiedAt, pad: 'x'.repeat(SIZE), ...extra }));
  state.listed[id] = { modifiedAt };
}

/** Five copies, a (the oldest) to e: 4.5 million characters. */
function fill(): void {
  ['a', 'b', 'c', 'd', 'e'].forEach((id, i) => store(id, i + 1));
}

const stored = (id: string) => localStorage.getItem(key(id)) !== null;
/** Characters left before jsdom's quota. */
function left(): number {
  let used = 0;
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i)!;
    used += k.length + (localStorage.getItem(k) ?? '').length;
  }
  return 5_000_000 - used;
}
const room = (value = 'y'.repeat(SIZE), keep: string[] = ['new']) => setItemMakingRoom(key('new'), value, new Set(keep));

beforeEach(() => {
  resetHeadroomPause();
  localStorage.clear();
  state.listed = {};
  state.queued = new Set();
  usePendingSyncPages.setState({ pending: {} });
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a full storage', () => {
  it('is told by its error', () => {
    let refused: unknown;
    try {
      localStorage.setItem('huge', 'z'.repeat(5_000_001));
    } catch (error) {
      refused = error;
    }
    expect(isStorageFull(refused)).toBe(true);
    expect(isStorageFull({ name: 'QuotaExceededError' })).toBe(true);
    expect(isStorageFull({ name: 'NS_ERROR_DOM_QUOTA_REACHED' })).toBe(true);
    expect(isStorageFull({ code: 22 })).toBe(true);
    expect(isStorageFull({ code: 1014 })).toBe(true);

    expect(isStorageFull(new Error('Storage may be full'))).toBe(false);
    expect(isStorageFull({ name: 'SecurityError', code: 18 })).toBe(false);
    expect(isStorageFull(null)).toBe(false);
    expect(isStorageFull('QuotaExceededError')).toBe(false);
  });
});

describe('making room (DSK-315)', () => {
  it('writes without letting anything go when it fits', () => {
    store('a', 1);
    expect(room()).toEqual({ stored: true, gone: [] });
    expect(stored('a')).toBe(true);
  });

  it('lets the oldest copies go first, and only as many as it needs', () => {
    fill();
    expect(room()).toEqual({ stored: true, gone: ['a'] });
    expect(stored('a')).toBe(false);
    expect(['b', 'c', 'd', 'e'].every(stored)).toBe(true);

    // Nearly twice as much: two more go.
    expect(setItemMakingRoom(key('newer'), 'y'.repeat(2 * SIZE - 1000), new Set(['newer']))).toEqual({
      stored: true,
      gone: ['b', 'c'],
    });
    expect(['d', 'e'].every(stored)).toBe(true);
  });

  it.each([
    ['the open one', () => {}, ['new', 'a']],
    ["one the workspace's listing doesn't have", () => delete state.listed['a']],
    ['one newer than the listing', () => (state.listed['a'] = { modifiedAt: 0.5 })],
    ['one without a time', () => {
      store('a', undefined as unknown as number);
      state.listed['a'] = { modifiedAt: 1 };
    }],
    ['one with a save queued', () => state.queued.add('a')],
    [
      // A rename elsewhere made the listing newer; the refused work is still only here.
      'one whose save the workspace refused for good, though the listing is newer',
      () => {
        state.listed['a'] = { modifiedAt: 99 };
        localStorage.setItem('docushark-refused-saves', JSON.stringify({ a: 1 }));
      },
    ],
    ['one with a page made offline here', () => {
      usePendingSyncPages.setState({ pending: { p1: 'a' } });
      // Not yet written for other tabs to see.
      localStorage.removeItem('docushark-pending-sync-pages');
    }],
    [
      'one with a page made offline in another tab',
      () => localStorage.setItem('docushark-pending-sync-pages', JSON.stringify({ state: { pending: { p1: 'a' } }, version: 0 })),
    ],
    ['one with whiteboard notes', () => store('a', 1, { whiteboard: { boards: { b1: { notes: { n1: { text: 'kept here only' } } } } } })],
    ['one with notes in the older format', () => store('a', 1, { whiteboard: { notes: { n1: { text: 'kept here only' } } } })],
    [
      // The workspace's copy can still have the note, and would bring it back.
      'one with no whiteboard notes, that remembers which were deleted',
      () => store('a', 1, { whiteboard: { boards: { b1: { notes: {} } }, deletedNotes: { 'b1/n1': 5 } } }),
    ],
    ['one with PDF settings', () => store('a', 1, { pdfSettings: { orientation: 'portrait' } })],
    ['a personal document', () => store('a', 1, { isRelayDocument: false })],
    ['a personal document that holds a workspace one', () => store('a', 1, { isRelayDocument: false, imported: { isRelayDocument: true } })],
  ] as Array<[string, () => void, string[]?]>)('keeps %s', (_, arrange, keep) => {
    fill();
    arrange();
    const before = localStorage.getItem(key('a'));
    expect(room(undefined, keep)).toEqual({ stored: true, gone: ['b'] });
    expect(localStorage.getItem(key('a'))).toBe(before);
  });

  it.each([
    ['is empty, with nothing deleted from it', { boards: { b1: { notes: {} } }, deletedNotes: {} }],
    ['has nothing for a board, or for its notes', { boards: { b1: null, b2: {}, b3: { notes: null }, b4: { notes: { n1: null } } }, boardOrder: null }],
  ])('lets a copy go whose whiteboard %s', (_, whiteboard) => {
    fill();
    store('a', 1, { whiteboard });
    expect(room().gone).toEqual(['a']);
  });

  it('keeps every copy when the refused saves can’t be read', () => {
    fill();
    localStorage.setItem('docushark-refused-saves', '{torn');
    expect(copiesThatMayGo(new Set())).toEqual([]);
  });

  it('lets a copy go once its refused save is forgotten, and keeps one refused for another document only', () => {
    fill();
    localStorage.setItem('docushark-refused-saves', JSON.stringify({ b: 2 }));
    expect(copiesThatMayGo(new Set()).map((copy) => copy.id)).toEqual(['a', 'c', 'd', 'e']);
  });

  it('keeps every copy when the pending pages can’t be read', () => {
    fill();
    localStorage.setItem('docushark-pending-sync-pages', '{torn');
    expect(copiesThatMayGo(new Set())).toEqual([]);
  });

  it("leaves a copy's files behind, so clean-up still counts them", () => {
    fill();
    store('a', 1, { blobReferences: [PHOTO] });
    expect(room().gone).toEqual(['a']);
    expect(keptFilesOf('a')).toEqual([PHOTO]);
    expect(localStorage.getItem(KEPT_FILES_KEY)).toContain(PHOTO);

    forgetKeptFiles(['a']);
    expect(keptFilesOf('a')).toEqual([]);
    expect(localStorage.getItem(KEPT_FILES_KEY)).toBeNull();
  });

  it('keeps a copy whose files can’t be written down, and lets another go', () => {
    fill();
    store('a', 1, { blobReferences: [PHOTO] });
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === KEPT_FILES_KEY) throw new DOMException('full', 'QuotaExceededError');
      return setItem.call(this, k, v);
    });
    const before = localStorage.getItem(key('a'));
    expect(room().gone).toEqual(['b']);
    expect(localStorage.getItem(key('a'))).toBe(before);
  });

  it("puts every copy back when even that doesn't make room", () => {
    ['a', 'b', 'c', 'd'].forEach((id, i) => store(id, i + 1));
    store('a', 1, { blobReferences: [PHOTO] });
    store('mine', 1, { isRelayDocument: false });
    const before = ['a', 'b', 'c', 'd'].map((id) => localStorage.getItem(key(id)));
    expect(room('y'.repeat(4_200_000))).toEqual({ stored: false, gone: [] });
    expect(['a', 'b', 'c', 'd'].map((id) => localStorage.getItem(key(id)))).toEqual(before);
    expect(stored('new')).toBe(false);
    expect(keptFilesOf('a')).toEqual([]);
  });

  it('keeps room after a document for the small writes that follow it', () => {
    fill();
    // Fits, with a hundred characters to spare.
    const value = 'y'.repeat(left() - key('new').length - 100);
    expect(setItemMakingRoom(key('new'), value, new Set(['new']), { headroom: true })).toEqual({ stored: true, gone: ['a'] });
    expect(left()).toBeGreaterThanOrEqual(HEADROOM);
    expect(localStorage.getItem('docushark-room-probe')).toBeNull();
  });

  it('asks for no headroom unless told to', () => {
    fill();
    const value = 'y'.repeat(left() - key('new').length - 100);
    expect(setItemMakingRoom(key('new'), value, new Set(['new']))).toEqual({ stored: true, gone: [] });
  });

  it('keeps the write, and what went, when even that leaves too little room', () => {
    store('a', 1);
    localStorage.setItem(key('a'), JSON.stringify({ id: 'a', isRelayDocument: true, modifiedAt: 1, pad: 'x'.repeat(1000) }));
    store('mine', 1, { isRelayDocument: false });
    const value = 'y'.repeat(left() - key('new').length - 100);
    expect(setItemMakingRoom(key('new'), value, new Set(['new']), { headroom: true })).toEqual({ stored: true, gone: ['a'] });
    expect(stored('a')).toBe(false);
    expect(stored('new')).toBe(true);
  });

  it('passes over a personal document without parsing it', () => {
    ['a', 'b', 'c', 'd'].forEach((id, i) => store(id, i + 1));
    store('mine', 0, { isRelayDocument: false, marker: 'personal-marker' });
    const parse = vi.spyOn(JSON, 'parse');
    room();
    expect(parse.mock.calls.some(([text]) => String(text).includes('personal-marker'))).toBe(false);
  });

  it("doesn't look for headroom again for a minute after a look that let nothing go", () => {
    localStorage.setItem(key('mine'), JSON.stringify({ id: 'mine', pad: 'x'.repeat(4_900_000) }));
    // The one copy of a workspace document may not go: it has notes.
    localStorage.setItem(key('a'), JSON.stringify({ id: 'a', isRelayDocument: true, modifiedAt: 1, whiteboard: { notes: { n1: {} } } }));
    state.listed['a'] = { modifiedAt: 1 };
    const value = 'y'.repeat(left() - key('new').length - 100);
    expect(setItemMakingRoom(key('new'), value, new Set(['new']), { headroom: true })).toEqual({ stored: true, gone: [] });
    const parse = vi.spyOn(JSON, 'parse');
    expect(setItemMakingRoom(key('new'), value, new Set(['new']), { headroom: true })).toEqual({ stored: true, gone: [] });
    expect(parse).not.toHaveBeenCalled();
    // A minute on, it looks again.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    setItemMakingRoom(key('new'), value, new Set(['new']), { headroom: true });
    expect(parse).toHaveBeenCalled();
  });

  it('looks for headroom again once the listing arrives, though a minute hasn’t passed', () => {
    localStorage.setItem(key('mine'), JSON.stringify({ id: 'mine', pad: 'x'.repeat(3_900_000) }));
    // Not listed yet: the workspace's listing hasn't arrived, so it may not go.
    store('a', 1);
    delete state.listed['a'];
    const value = 'y'.repeat(left() - key('new').length - 100);
    expect(setItemMakingRoom(key('new'), value, new Set(['new']), { headroom: true })).toEqual({ stored: true, gone: [] });
    state.listed['a'] = { modifiedAt: 1 };
    expect(setItemMakingRoom(key('new'), value, new Set(['new']), { headroom: true })).toEqual({ stored: true, gone: ['a'] });
  });

  it('lets nothing go when the first write fails for another reason', () => {
    fill();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    expect(() => room()).toThrow('denied');
    vi.restoreAllMocks();
    expect(['a', 'b', 'c', 'd', 'e'].every(stored)).toBe(true);
  });

  it("throws an error that isn't about room, with the copies put back", () => {
    fill();
    const setItem = Storage.prototype.setItem;
    let tries = 0;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === key('new') && ++tries > 1) throw new DOMException('denied', 'SecurityError');
      return setItem.call(this, k, v);
    });
    expect(() => room()).toThrow('denied');
    expect(['a', 'b', 'c', 'd', 'e'].every(stored)).toBe(true);
  });
});
