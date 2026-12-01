/**
 * The shared test setup (`setup.ts`) fills in what jsdom lacks. These tests
 * cover the gap an editor reaches by itself: jsdom has no geometry for a Range,
 * and ProseMirror measures one to scroll a text caret into view.
 */
import { describe, it, expect } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';

function makeEditor(): { editor: Editor; element: HTMLElement } {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const editor = new Editor({ element, extensions: [StarterKit], content: '<p>Body text.</p>' });
  return { editor, element };
}

/** Resolves on jsdom's next animation frame, after any frame requested before it. */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

describe('Range geometry in jsdom', () => {
  it('measures a position inside text as jsdom measures an element', () => {
    const { editor, element } = makeEditor();
    try {
      // Position 1 is inside "Body text.", so ProseMirror measures a text Range.
      expect(editor.view.coordsAtPos(1)).toMatchObject({ left: 0, right: 0, top: 0, bottom: 0 });
    } finally {
      editor.destroy();
      element.remove();
    }
  });

  it("lets Tiptap's deferred focus scroll a text caret into view", async () => {
    const { editor, element } = makeEditor();
    const errors: unknown[] = [];
    const onError = (event: ErrorEvent) => {
      errors.push(event.error);
      event.preventDefault();
    };
    window.addEventListener('error', onError);
    try {
      // focus() queues view.focus() and scrollIntoView() for the next frame.
      editor.commands.focus('start');
      await nextFrame();

      // That frame ran on the live editor: the editor took focus and owns the
      // DOM selection, so the scroll measured the caret rather than returning early.
      expect(document.activeElement).toBe(editor.view.dom);
      expect(editor.view.dom.contains(document.getSelection()?.focusNode ?? null)).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      window.removeEventListener('error', onError);
      editor.destroy();
      element.remove();
    }
  });
});
