/**
 * EmbeddedGroupExtension - Tiptap extension for embedding canvas groups in the rich text editor.
 *
 * The document keeps the group's id (and its name when inserted, for copies as
 * text); the picture is drawn from the shapes in each window (useGroupImage).
 */

import { Node, mergeAttributes } from '@tiptap/core';
import { Selection } from '@tiptap/pm/state';
import { ReactNodeViewRenderer } from '@tiptap/react';
import { EmbeddedGroupComponent } from '../ui/EmbeddedGroupComponent';
import { diagramPlace, leaveCaret, placeDiagram } from './diagramPlace';

/**
 * EmbeddedGroup Tiptap extension.
 *
 * Usage in editor:
 * ```
 * editor.chain().focus().insertEmbeddedGroup({ groupId: 'some-group-id' }).run()
 * ```
 */
export const EmbeddedGroup = Node.create({
  name: 'embeddedGroup',

  group: 'block',

  atom: true, // Cannot contain other content

  draggable: true,

  addAttributes() {
    return {
      groupId: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-group-id'),
        renderHTML: (attributes) => {
          if (!attributes['groupId']) {
            return {};
          }
          return { 'data-group-id': attributes['groupId'] };
        },
      },
      groupName: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-group-name'),
        renderHTML: (attributes) => {
          if (!attributes['groupName']) {
            return {};
          }
          return { 'data-group-name': attributes['groupName'] };
        },
      },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'div[data-type="embedded-group"]',
      },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, { 'data-type': 'embedded-group' }),
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(EmbeddedGroupComponent);
  },

  addCommands() {
    return {
      insertEmbeddedGroup:
        (attrs: { groupId: string; groupName?: string }) =>
        ({ tr, dispatch }) => {
          const place = diagramPlace(tr.selection.$to, this.type);
          if (!place) return false;
          if (dispatch) {
            const after = placeDiagram(tr, place, attrs);
            leaveCaret(tr, after, Selection.findFrom(tr.doc.resolve(after), 1, true));
            tr.scrollIntoView();
          }
          return true;
        },
    };
  },
});

/**
 * Extend Tiptap's Commands interface for TypeScript support.
 */
declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    embeddedGroup: {
      /** Insert a diagram where the caret is, and leave the caret on the text after it. */
      insertEmbeddedGroup: (attrs: {
        groupId: string;
        groupName?: string;
      }) => ReturnType;
    };
  }
}