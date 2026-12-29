import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { onOtherTabWrote, sharedBetweenTabs, type SharingOptions } from './sharedBetweenTabs';

interface Notes {
  notes: Record<string, string>;
  tab: string;
}

const KEY = 'test-notes';

/** A store as one tab has it. All of them read and write the same storage. */
function openTab(tab: string, options?: SharingOptions<Pick<Notes, 'notes'>>, version = 1) {
  const shared = sharedBetweenTabs<Pick<Notes, 'notes'>>(KEY, options);
  const store = create<Notes>()(
    persist((): Notes => ({ notes: {}, tab }), {
      name: KEY,
      version,
      storage: shared.storage,
      partialize: ({ notes }) => ({ notes }),
    }),
  );
  return {
    store,
    follow: () => shared.follow(store),
    notes: () => store.getState().notes,
    write: (id: string, text = id) => store.setState(({ notes }) => ({ notes: { ...notes, [id]: text } })),
    remove: (id: string) => store.setState(({ notes: { [id]: _gone, ...notes } }) => ({ notes })),
  };
}

const stored = () => JSON.parse(localStorage.getItem(KEY) ?? 'null')?.state?.notes;
/** What a browser does in the other tabs after one has written. */
const tellOthers = (key: string | null = KEY, storageArea: Storage = localStorage) =>
  window.dispatchEvent(new StorageEvent('storage', { key, storageArea }));

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe('sharedBetweenTabs', () => {
  it('keeps what another tab stored, though this one never heard of it', () => {
    const [first, second] = [openTab('first'), openTab('second')];
    first.write('made in the first');
    second.write('made in the second');
    expect(stored()).toEqual({ 'made in the first': 'made in the first', 'made in the second': 'made in the second' });
    // Again, from a list that has only its own.
    second.write('another');
    first.write('one more');
    expect(Object.keys(stored()).sort()).toEqual(['another', 'made in the first', 'made in the second', 'one more']);
  });

  it('removes only what this tab removed', () => {
    const first = openTab('first');
    first.write('a');
    first.write('b');
    const second = openTab('second');
    first.write('c');
    second.remove('a');
    expect(Object.keys(stored()).sort()).toEqual(['b', 'c']);
    first.write('d');
    expect(Object.keys(stored()).sort()).toEqual(['b', 'c', 'd']);
  });

  it('shows what another tab writes, and writes nothing for it', () => {
    const second = openTab('second');
    second.follow();
    const first = openTab('first');
    first.write('a');
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    tellOthers();
    expect(second.notes()).toEqual({ a: 'a' });
    expect(second.store.getState().tab).toBe('second');
    expect(writes).not.toHaveBeenCalled();
    // Told again, it has nothing to change.
    const changes = vi.fn();
    second.store.subscribe(changes);
    tellOthers();
    expect(changes).not.toHaveBeenCalled();
  });

  it('shows the rest after writing to a list that had changed', async () => {
    const second = openTab('second');
    second.follow();
    openTab('first').write('a');
    second.write('b');
    expect(second.notes()).toEqual({ b: 'b' });
    await Promise.resolve();
    expect(second.notes()).toEqual({ a: 'a', b: 'b' });
  });

  it('writes only when this tab changed something', () => {
    const tab = openTab('first');
    tab.write('a');
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    tab.store.setState({ tab: 'renamed' });
    expect(writes).not.toHaveBeenCalled();
    // Emptied meanwhile, as by clearing the site's data: written again.
    localStorage.clear();
    tab.store.setState({ tab: 'again' });
    expect(stored()).toEqual({ a: 'a' });
  });

  it('keeps a change that found no room, and stores it with the next one that does', () => {
    const second = openTab('second', { canBeFull: true });
    second.follow();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    second.write('no room');
    full.mockRestore();
    openTab('first').write('a');
    tellOthers();
    expect(second.notes()).toEqual({ a: 'a', 'no room': 'no room' });
    second.write('b');
    expect(stored()).toEqual({ a: 'a', 'no room': 'no room', b: 'b' });
  });

  it('throws when there’s no room, unless the store allows for it', () => {
    const tab = openTab('first');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    expect(() => tab.write('a')).toThrow('full');
  });

  it('takes nothing over from another version of DocuShark, nor from a damaged list', () => {
    const tab = openTab('first');
    tab.follow();
    tab.write('a');
    localStorage.setItem(KEY, JSON.stringify({ state: { notes: { new: 'shape' } }, version: 2 }));
    tellOthers();
    expect(tab.notes()).toEqual({ a: 'a' });
    localStorage.setItem(KEY, '{');
    tellOthers();
    expect(tab.notes()).toEqual({ a: 'a' });
    tab.write('b');
    expect(stored()).toEqual({ a: 'a', b: 'b' });
  });

  it('catches up when the page comes back from the browser’s cache', () => {
    const second = openTab('second');
    second.follow();
    openTab('first').write('a');
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }));
    expect(second.notes()).toEqual({});
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    expect(second.notes()).toEqual({ a: 'a' });
  });
});

it('tells of each key another tab writes, until stopped', () => {
  const heard = vi.fn();
  const stop = onOtherTabWrote(heard);
  tellOthers('some-key');
  tellOthers('this tab’s own', sessionStorage);
  tellOthers(null);
  stop();
  tellOthers('later');
  expect(heard.mock.calls).toEqual([['some-key']]);
});
