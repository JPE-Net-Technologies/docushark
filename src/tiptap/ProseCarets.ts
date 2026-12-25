/**
 * Other people's carets in the writing.
 *
 * Tiptap's extension also writes who the local user is into the shared
 * awareness when an editor opens: the name and colour it was given, in place of
 * whatever was there. That dropped the person's id, pointer and selection, and
 * put back the name it was built with after a newer one had been announced. The
 * collaboration session says who someone is; this only draws the others.
 */
import CollaborationCursor from '@tiptap/extension-collaboration-cursor';
import { Plugin } from '@tiptap/pm/state';
import { yCursorPlugin } from 'y-prosemirror';
import type { Awareness } from 'y-protocols/awareness';

interface Person {
  name: string;
  color: string;
}

function paint(caret: HTMLElement, { name, color }: Person): void {
  caret.style.setProperty('--person-color', color);
  caret.firstElementChild!.textContent = name;
}

export const ProseCarets = CollaborationCursor.extend({
  addProseMirrorPlugins() {
    const awareness = this.options.provider.awareness as Awareness;
    const carets = new Map<number, HTMLElement>();

    const draw = (person: Person, clientId: number): HTMLElement => {
      const caret = document.createElement('span');
      caret.className = 'collaboration-cursor__caret';
      caret.append(document.createElement('div'));
      caret.firstElementChild!.className = 'collaboration-cursor__label';
      paint(caret, person);
      carets.set(clientId, caret);
      return caret;
    };

    // The editor keeps a caret's element for as long as it stays in its
    // paragraph, and a name often arrives after the caret does.
    const repaint = ({ updated, removed }: { updated: number[]; removed: number[] }) => {
      for (const clientId of updated) {
        const person = awareness.getStates().get(clientId)?.['user'] as Person | undefined;
        const caret = carets.get(clientId);
        if (caret && person) paint(caret, person);
      }
      for (const clientId of removed) carets.delete(clientId);
    };

    return [
      yCursorPlugin(awareness, { cursorBuilder: draw, selectionBuilder: this.options.selectionRender }),
      new Plugin({
        view: () => {
          awareness.on('change', repaint);
          return { destroy: () => awareness.off('change', repaint) };
        },
      }),
    ];
  },
});
