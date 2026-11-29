/**
 * Your dictionary (DSK-92): the words you've told the spell-checker to accept,
 * in every document, on this device.
 *
 * It replaces a per-document list (`RichTextContent.customDictionary`) that
 * never survived reopening a document with pages. That list rode the legacy
 * single-page field, which loading ignores once pages exist (JP-428), so the
 * next save overwrote it; a shared document never stored it at all. Words a
 * document still carries are honoured for the session (useProseEditorChrome
 * → SpellcheckService.setDocumentWords).
 *
 * It keeps its own storage key, so an older build (after a rollback) neither
 * reads nor rewrites it, and the UI preferences keep their persist version.
 */

import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export const SPELLING_DICTIONARY_STORAGE_KEY = 'docushark-spelling-dictionary';

/** Longer than any real word; keeps a pasted paragraph out of the list. */
const MAX_WORD_LENGTH = 64;

interface SpellingDictionaryState {
  /** Words as typed, unique ignoring case, in the order they were added. */
  words: string[];
  /** Add a word. False when it's empty, has a space, is too long, or is already there. */
  addWord: (word: string) => boolean;
  /** Remove a word, ignoring case. */
  removeWord: (word: string) => void;
}

/** The word as the dictionary stores it, or null when it can't be one. */
export function dictionaryWord(input: string): string | null {
  const word = input.normalize('NFC').trim();
  if (!word || word.length > MAX_WORD_LENGTH || /\s/u.test(word)) return null;
  return word;
}

export const useSpellingDictionaryStore = create<SpellingDictionaryState>()(
  persist(
    (set, get) => ({
      words: [],
      addWord: (input) => {
        const word = dictionaryWord(input);
        if (!word) return false;
        const lower = word.toLowerCase();
        if (get().words.some((w) => w.toLowerCase() === lower)) return false;
        set({ words: [...get().words, word] });
        return true;
      },
      removeWord: (input) => {
        const lower = input.normalize('NFC').trim().toLowerCase();
        set({ words: get().words.filter((w) => w.toLowerCase() !== lower) });
      },
    }),
    {
      name: SPELLING_DICTIONARY_STORAGE_KEY,
      version: 1,
      partialize: (state) => ({ words: state.words }),
      // Hand-rolled so a damaged entry can't put a non-string in the list.
      merge: (persisted, current) => {
        const stored = (persisted as { words?: unknown } | undefined)?.words;
        const words = Array.isArray(stored) ? stored.filter((w): w is string => typeof w === 'string') : [];
        return { ...current, words };
      },
    },
  ),
);

// A word added in another tab reaches this one without a reload.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === SPELLING_DICTIONARY_STORAGE_KEY) void useSpellingDictionaryStore.persist.rehydrate();
  });
}
