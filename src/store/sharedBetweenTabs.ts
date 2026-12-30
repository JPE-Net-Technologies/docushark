/**
 * Storage for the lists that every open tab keeps in memory: the documents, the
 * style profiles, the shape libraries.
 *
 * A persisted store writes its whole list at every change, as its own tab knows
 * it. With DocuShark open in two tabs, that took out whatever the other tab had
 * added since: a document made in one was gone from the list as soon as the
 * other saved something, and no longer listed anywhere after a restart.
 *
 * So a write here makes this tab's own changes to the list as it is in storage
 * by then, and a tab takes over what the others write as they write it.
 */

import type { StoreApi } from 'zustand';
import { createJSONStorage, type PersistOptions, type PersistStorage, type StorageValue } from 'zustand/middleware';
import { mergeChanges } from './mergeChanges';
import { isStorageFull } from './storageFull';

export interface SharingOptions<Stored> {
  /** How this tab's changes and the others' go together. Usually as `mergeChanges` does it. */
  merge?: (base: Partial<Stored>, theirs: Stored, ours: Stored) => Stored;
  /** Whether a write that finds no room is left out, rather than thrown (`storageFull.ts`). */
  canBeFull?: boolean;
}

interface PersistedStore<State, Stored> extends Pick<StoreApi<State>, 'getState' | 'setState'> {
  persist: { getOptions: () => Partial<PersistOptions<State, Stored>> };
}

export interface SharedBetweenTabs<Stored> {
  /** For the store's `storage` option. Undefined where the browser allows none, as zustand's own. */
  storage: PersistStorage<Stored> | undefined;
  /**
   * Let the store take over what other tabs write. `adopt` says what that is of
   * its state, and `then` what else follows from it.
   */
  follow: <State extends object>(
    store: PersistedStore<State, Stored>,
    adopt?: (stored: Stored, state: State) => Partial<State>,
    then?: () => void,
  ) => void;
}

/** `isShared` marks a list whose writer took over the others' changes first. An older DocuShark, still open in a tab, doesn't. */
type StoredList<Stored> = StorageValue<Stored> & { isShared?: true };

function read<Stored>(text: string | null): StoredList<Stored> | null {
  try {
    return text ? (JSON.parse(text) as StoredList<Stored>) : null;
  } catch {
    return null;
  }
}

const asText = <Stored>(value: StorageValue<Stored>): string => JSON.stringify({ ...value, isShared: true });

/** What another tab's list says to this one. What an older one lacks it may never have heard of, so it isn't taken as removed. */
function saidBy<Stored extends object>({ state, isShared }: StoredList<Stored>, base: Partial<Stored>): Stored {
  return isShared ? state : mergeChanges<Partial<Stored>>({}, base, state) as Stored;
}

/** What to do when another tab writes a key. */
const followers = new Map<string, () => void>();

/** Handlers for every key another tab writes. */
const listeners = new Set<(key: string, text: string | null) => void>();

let isListening = false;

function listen(): void {
  if (isListening || typeof window === 'undefined') return;
  isListening = true;
  // Only the other tabs get this event, never the one that wrote.
  window.addEventListener('storage', ({ key, newValue, storageArea }) => {
    if (!key || (storageArea && storageArea !== localStorage)) return;
    followers.get(key)?.();
    listeners.forEach((listener) => listener(key, newValue));
  });
  // A page that comes back from the browser's cache wasn't told meanwhile.
  window.addEventListener('pageshow', ({ persisted }) => {
    if (!persisted) return;
    followers.forEach((takeOver) => takeOver());
  });
}

/** Be told of the keys that other tabs write, and what. By then it can have been written again. Returns how to stop. */
export function onOtherTabWrote(listener: (key: string, text: string | null) => void): () => void {
  listen();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function sharedBetweenTabs<Stored extends object>(
  name: string,
  { merge = mergeChanges as NonNullable<SharingOptions<Stored>['merge']>, canBeFull = false }: SharingOptions<Stored> = {},
): SharedBetweenTabs<Stored> {
  /** What this tab has in memory, as it would write it. Storage says something else once another tab wrote. */
  let known = '';

  const write = (text: string): boolean => {
    try {
      localStorage.setItem(name, text);
      return true;
    } catch (error) {
      if (!canBeFull || !isStorageFull(error)) throw error;
      console.warn(`[storage] no room to store ${name}:`, error);
      return false;
    }
  };

  const storage: PersistStorage<Stored> = {
    getItem: () => {
      known = localStorage.getItem(name) ?? '';
      return known ? (JSON.parse(known) as StorageValue<Stored>) : null;
    },
    removeItem: () => localStorage.removeItem(name),
    setItem: (_name, value) => {
      const ours = asText(value);
      const stored = localStorage.getItem(name);
      if (stored !== null && ours === known) return;
      const theirs = stored === known ? null : read<Stored>(stored);
      // Another version of DocuShark in the other tab: its list isn't one to change here.
      if (!theirs || theirs.version !== value.version) {
        if (write(ours)) known = ours;
        return;
      }
      const base = read<Stored>(known)?.state ?? {};
      const together = asText({ ...value, state: merge(base, saidBy(theirs, base), value.state) });
      if (together !== stored && !write(together)) return;
      known = ours;
      if (together !== ours) queueMicrotask(() => followers.get(name)?.());
    },
  };

  return {
    storage: createJSONStorage(() => localStorage) && storage,
    follow: (store, adopt = (stored) => stored as object, then) => {
      const takeOver = (): void => {
        const stored = localStorage.getItem(name);
        if (stored === null || stored === known) return;
        const { version = 0, partialize = (state) => state as unknown as Stored } = store.persist.getOptions();
        const theirs = read<Stored>(stored);
        if (!theirs || theirs.version !== version) return;
        const state = store.getState();
        const textWith = (changes: object) => asText({ state: partialize({ ...state, ...changes }), version });
        const base = read<Stored>(known)?.state ?? {};
        // Usually that's `theirs`. A change that found no room is still only here.
        const next = adopt(merge(base, saidBy(theirs, base), partialize(state)), state);
        known = textWith(adopt(theirs.state, state));
        if (textWith(next) === known && known === textWith({})) return;
        // Stores what storage lacks, too.
        store.setState(next);
        then?.();
      };
      followers.set(name, takeOver);
      listen();
    },
  };
}
