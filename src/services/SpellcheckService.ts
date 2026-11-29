/**
 * The built-in spell-checker's dictionary: nspell with the English Hunspell
 * dictionary, plus a supplement of words it lacks (DSK-92), plus the words the
 * user accepts.
 *
 * Accepted words come from two lists. Your dictionary
 * (`useSpellingDictionaryStore`) is persisted on this device and applies in
 * every document. A document may also still carry the legacy per-document list,
 * which is honoured while that document is open (`setDocumentWords`).
 *
 * Which words in a text get checked is `findMisspellings`'s business
 * (spellTokens.ts); this service only answers for single words.
 */

import { useSpellingDictionaryStore } from '../store/spellingDictionaryStore';

type NSpellInstance = {
  correct(word: string): boolean;
  suggest(word: string): string[];
  add(word: string, model?: string): void;
  remove(word: string): void;
  /** Lines of `word` or `word/model`, the model lending its endings. */
  personal(text: string): void;
};

let loadPromise: Promise<NSpellInstance | null> | null = null;
let instance: NSpellInstance | null = null;

/** The open document's own words, lowercased. */
let documentWords = new Map<string, string>();

/** Accepted words added to nspell so it can suggest them, by lowercase form. */
const suggestable = new Map<string, string>();

let userWordsSource: readonly string[] | null = null;
let userWordsLower = new Set<string>();

/** Your dictionary, lowercased (rebuilt only when the list changes). */
function userWords(): Set<string> {
  const words = useSpellingDictionaryStore.getState().words;
  if (words !== userWordsSource) {
    userWordsSource = words;
    userWordsLower = new Set(words.map((w) => w.toLowerCase()));
  }
  return userWordsLower;
}

function isAccepted(word: string): boolean {
  const lower = word.toLowerCase();
  return userWords().has(lower) || documentWords.has(lower);
}

/**
 * Make nspell's own word list match the accepted words, so they can be
 * suggested ("DocuShrak" → "DocuShark"). Only words it didn't know are added,
 * so removing one never takes out a real dictionary word.
 */
function syncSuggestions(): void {
  if (!instance) return;
  const wanted = new Map<string, string>(documentWords);
  for (const word of useSpellingDictionaryStore.getState().words) wanted.set(word.toLowerCase(), word);
  for (const [lower, word] of suggestable) {
    if (!wanted.has(lower)) {
      instance.remove(word);
      suggestable.delete(lower);
    }
  }
  for (const [lower, word] of wanted) {
    if (suggestable.has(lower) || instance.correct(word)) continue;
    instance.add(word);
    suggestable.set(lower, word);
  }
}

useSpellingDictionaryStore.subscribe(syncSuggestions);

async function fetchAsText(url: string): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to load ${url}: ${res.status}`);
  return res.text();
}

async function loadDictionary(): Promise<NSpellInstance | null> {
  if (instance) return instance;
  // Files are copied into /public/dictionaries/en/ at install time.
  const base = `${import.meta.env.BASE_URL ?? '/'}dictionaries/en`;
  try {
    const [aff, dic, supplement] = await Promise.all([
      fetchAsText(`${base}/en.aff`),
      fetchAsText(`${base}/en.dic`),
      // The supplement only adds words, so the checker still works without it.
      fetchAsText(`${base}/en-supplement.txt`).catch((err: unknown) => {
        console.warn(`[Spellcheck] Failed to load the word supplement from ${base}:`, err);
        return '';
      }),
    ]);
    // Dynamically import nspell so it isn't bundled into the main chunk —
    // it loads alongside the dictionary on first spellcheck use.
    const { default: nspell } = await import('nspell');
    const sp = nspell(aff, dic) as NSpellInstance;
    if (supplement) sp.personal(supplement);
    instance = sp;
    syncSuggestions();
    return sp;
  } catch (err) {
    // Surface the failure (was a silent console.warn) so a dictionary
    // regression is visible rather than spell-check just doing nothing.
    console.error(`[Spellcheck] Failed to load dictionary from ${base}:`, err);
    return null;
  }
}

export const SpellcheckService = {
  /** Start loading the dictionary (idempotent). Resolves when ready. */
  prepare(): Promise<NSpellInstance | null> {
    if (!loadPromise) loadPromise = loadDictionary();
    return loadPromise;
  },

  /** True only when the dictionary is loaded and the word is unknown. */
  isMisspelled(word: string): boolean {
    if (!instance) return false;
    const w = word.normalize('NFC');
    if (isAccepted(w)) return false;
    return !instance.correct(w);
  },

  suggest(word: string, max = 5): string[] {
    if (!instance) return [];
    return instance.suggest(word.normalize('NFC')).slice(0, max);
  },

  /**
   * The open document's own words (the legacy per-document list), replacing
   * the previous document's.
   */
  setDocumentWords(words: readonly string[]): void {
    documentWords = new Map(words.map((w) => [w.normalize('NFC').toLowerCase(), w.normalize('NFC')]));
    syncSuggestions();
  },

  isReady(): boolean {
    return instance !== null;
  },
};
