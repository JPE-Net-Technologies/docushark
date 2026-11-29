/**
 * Spelling fixes, shared by the right-click menu and the phone bar (DSK-202).
 *
 * The built-in checker marks each misspelled word with an inline decoration
 * (SpellcheckExtension). On a desktop a right-click on one opens the context
 * menu with the word's fixes at its head (DSK-213; it used to open a separate
 * popover). On a phone a long-press is the system's selection gesture,
 * so the bar offers the same fixes while the caret is in the word. Both read the
 * word from the checker's own decorations and fix it through the functions here,
 * so the two surfaces cannot drift apart.
 */

import type { Editor } from '@tiptap/core';
import type { EditorState } from '@tiptap/pm/state';
import { SPELLCHECK_PLUGIN_KEY, rebuildSpellcheck } from '../tiptap/SpellcheckExtension';
import { useSpellingDictionaryStore } from '../store/spellingDictionaryStore';

/** A misspelled word and its document range. */
export interface Misspelling {
  word: string;
  from: number;
  to: number;
}

/**
 * The underlined word the selection sits in, or null. A caret at either end
 * counts, since a tap on a word's last letter puts the caret after it; a range
 * selection must lie within the word.
 */
export function misspellingAtSelection(state: EditorState): Misspelling | null {
  const decorations = SPELLCHECK_PLUGIN_KEY.getState(state);
  if (!decorations) return null;
  const { from, to } = state.selection;
  const hit = decorations.find(from, to).find((d) => d.from <= from && to <= d.to);
  return hit ? { word: state.doc.textBetween(hit.from, hit.to), from: hit.from, to: hit.to } : null;
}

/** Replace a misspelled word, then re-check so its underline goes. */
export function replaceMisspelling(
  editor: Editor,
  range: { from: number; to: number },
  replacement: string,
): void {
  // Neither surface offers this to a viewer, but a permission flip can land
  // while one is open, and `insertContent` is a programmatic write that
  // `editable: false` does not block on its own.
  if (!editor.isEditable) return;
  editor.chain().focus().setTextSelection(range).insertContent(replacement).run();
  rebuildSpellcheck(editor.view);
}

/**
 * Accept a word in every document: it joins your dictionary (DSK-92), which
 * Settings lists. The store's change reaches the checker at once, so the
 * re-check below already sees the word.
 */
export function addToDictionary(editor: Editor, word: string): void {
  // Same fail-closed rule: neither surface offers this to a viewer, who sees
  // no underlines.
  if (!editor.isEditable) return;
  useSpellingDictionaryStore.getState().addWord(word);
  rebuildSpellcheck(editor.view);
}
