/**
 * Inserting a diagram from the text: the "/" menu, the ribbon and the
 * right-click menu all run this command once a group is picked.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Editor, type JSONContent } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Table from '@tiptap/extension-table';
import TableCell from '@tiptap/extension-table-cell';
import TableHeader from '@tiptap/extension-table-header';
import TableRow from '@tiptap/extension-table-row';
import { EmbeddedGroup } from './EmbeddedGroupExtension';

let editor: Editor;
afterEach(() => editor.destroy());

/** Open a page, put the caret where `|` is, insert the diagram, and type. */
function insertAt(html: string) {
  editor = new Editor({
    extensions: [StarterKit, Table, TableRow, TableHeader, TableCell, EmbeddedGroup],
    content: html,
  });
  let caret = 0;
  editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.text!.includes('|')) caret = pos + node.text!.indexOf('|');
  });
  editor.chain().setTextSelection({ from: caret, to: caret + 1 }).deleteSelection().run();
  editor.chain().insertEmbeddedGroup({ groupId: 'g' }).run();
  editor.view.dispatch(editor.state.tr.insertText('*'));
  return shown(editor.getJSON());
}
/** `[g]` for the diagram, and what's inside a block that holds blocks. */
const shown = (node: JSONContent): unknown => {
  if (node.type === 'embeddedGroup') return `[${node.attrs!['groupId']}]`;
  if (!node.content) return '';
  if (node.content.every((child) => child.type === 'text')) return node.content.map((child) => child.text).join('');
  return node.content.map(shown);
};

describe('a diagram inserted from the text', () => {
  it.each([
    ['after the paragraph, which stays whole', '<p>One| two</p><p>Three</p>', ['One two', '[g]', '*Three']],
    ['after a heading, which stays whole', '<h1>|Orders</h1><p>One</p>', ['Orders', '[g]', '*One']],
    ['in place of an empty line', '<p>One</p><p>|</p><p>Two</p>', ['One', '[g]', '*Two']],
    ['with a line after it at the end of the page', '<p>One|</p>', ['One', '[g]', '*']],
    ['in the quote the caret is in', '<blockquote><p>One|</p></blockquote><p>Two</p>', [['One', '[g]', '*'], 'Two']],
    ['in the bullet the caret is in', '<ul><li><p>One|</p></li><li><p>Two</p></li></ul>', [[['One', '[g]', '*'], ['Two']]]],
    ['in an empty table cell, with a line after it', '<table><tr><td><p>|</p></td><td><p>B</p></td></tr></table>', [[[['[g]', '*'], ['B']]]]],
    ['before the next list, with the caret in it', '<p>|</p><ul><li><p>Two</p></li></ul>', ['[g]', [['*Two']]]],
    ['before an older one, with a line between them', '<p>|</p><div data-type="embedded-group" data-group-id="old"></div>', ['[g]', '*', '[old]']],
    ['before a rule, with a line between them', '<p>One|</p><hr>', ['One', '[g]', '*', '']],
  ])('goes %s, and is never what the next letter replaces', (_where, html, expected) => {
    expect(insertAt(html)).toEqual(expected);
  });

  it('goes after a diagram that’s selected, which stays', () => {
    insertAt('<p>One|</p>');
    editor.chain().setNodeSelection(5).insertEmbeddedGroup({ groupId: 'h', groupName: 'Steps' }).run();
    expect(shown(editor.getJSON())).toEqual(['One', '[g]', '[h]', '*']);
    expect(editor.getHTML()).toContain('data-group-id="h" data-group-name="Steps"');
  });
});
