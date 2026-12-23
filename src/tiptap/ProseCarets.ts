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
import { yCursorPlugin } from 'y-prosemirror';

export const ProseCarets = CollaborationCursor.extend({
  addProseMirrorPlugins() {
    return [
      yCursorPlugin(this.options.provider.awareness, {
        cursorBuilder: this.options.render,
        selectionBuilder: this.options.selectionRender,
      }),
    ];
  },
});
