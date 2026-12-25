/**
 * The prose editor on screen, for what acts on the writing from outside it:
 * the palette's format commands, and a diagram inserted from the canvas. The
 * panel that hosts it sets it once it holds the page's own content, and clears
 * it while another page loads: a change made in between would be loaded over.
 */
import type { Editor } from '@tiptap/core';

let active: Editor | null = null;
let caretPlaced = false;
let stopListening = () => {};
const waiting = new Set<(editor: Editor) => void>();

export function setActiveProseEditor(editor: Editor | null): void {
  if (editor === active) return;
  stopListening();
  stopListening = () => {};
  active = editor;
  if (!editor) return;

  caretPlaced = editor.isFocused;
  const onFocus = () => {
    caretPlaced = true;
  };
  editor.on('focus', onFocus);
  stopListening = () => editor.off('focus', onFocus);

  const ready = [...waiting];
  waiting.clear();
  for (const resolve of ready) resolve(editor);
}

/** The prose editor on screen, or null. */
export function getActiveProseEditor(): Editor | null {
  return active && !active.isDestroyed ? active : null;
}

/**
 * Whether the caret is where someone put it. A page opens with its caret at one
 * end, unseen, until the text takes focus.
 */
export function isCaretPlaced(): boolean {
  return getActiveProseEditor() !== null && caretPlaced;
}

/** The prose editor on screen, or the next to be, if one comes within `ms`. */
export function whenProseEditorActive(ms: number): Promise<Editor | null> {
  const editor = getActiveProseEditor();
  if (editor) return Promise.resolve(editor);
  return new Promise((resolve) => {
    const settle = (value: Editor | null) => {
      clearTimeout(timer);
      waiting.delete(settle);
      resolve(value);
    };
    const timer = setTimeout(() => settle(null), ms);
    waiting.add(settle);
  });
}
