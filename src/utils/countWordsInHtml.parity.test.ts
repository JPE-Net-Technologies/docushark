/**
 * `countWordsInHtml` against the editor itself (DSK-273).
 *
 * Version history, Document stats and a page's hover card count a page that
 * isn't open from its saved HTML; the status bar counts the open page from the
 * editor (`countProse`). For each fixture, the count read from the HTML the
 * editor saves must equal the count the editor shows. Each fixture names a
 * node it must produce, so one the schema drops can't pass by accident.
 */
import { describe, it, expect } from 'vitest';
import { Editor } from '@tiptap/core';
import { extensions as fullProseExtensions } from '../ui/TiptapEditor';
import { countProse } from '../services/proseStats';
import { countWordsInHtml } from './versionSummary';

const FIXTURES: Array<[name: string, html: string, node: string]> = [
  ['formatting inside words', '<p><strong>Word</strong>s and <em>re</em>use, <code>inline</code> code</p>', 'paragraph'],
  ['headings', '<h1>Title here</h1><p>First para.</p><h2>Sub</h2><p>Second</p>', 'heading'],
  [
    'nested lists',
    '<ul><li><p>one two</p></li><li><p>three</p><ul><li><p>nested</p></li></ul></li></ul><ol><li><p>four</p></li></ol>',
    'bulletList',
  ],
  ['a task list', '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>Buy milk</p></li></ul>', 'taskItem'],
  ['a quote and a rule', '<blockquote><p>Quoted words here</p></blockquote><hr><p>after</p>', 'horizontalRule'],
  ['a code block', '<pre><code>const a = 1;\nreturn a;</code></pre>', 'codeBlock'],
  ['a line break', '<p>line one<br>line two</p>', 'hardBreak'],
  [
    'a table',
    '<table><tbody><tr><th><p>Name</p></th><th><p>Role</p></th></tr><tr><td><p>Ada</p></td><td><p>Engineer</p></td></tr></tbody></table>',
    'tableCell',
  ],
  [
    'a citation',
    '<p>as shown <span data-citation data-ref-id="knuth1997" data-label="(Knuth, 1997)">(Knuth, 1997)</span>.</p>',
    'citationInline',
  ],
  ['a field', '<p>The <span data-field data-name="Company" data-label="Acme Inc.">Acme Inc.</span> plan</p>', 'fieldRef'],
  [
    'a file chip',
    '<p>See <span data-file-ref data-blob-ref="abc" data-file-name="report final.pdf">report final.pdf</span> now</p>',
    'fileRef',
  ],
  ['an inline formula', '<p>where <span data-math-inline data-latex="a &gt; b"></span>holds</p>', 'mathInline'],
  ['a block formula', '<p>before</p><div data-math-block data-latex="E = mc^2"></div><p>after</p>', 'mathBlock'],
  ['an image', '<p>text</p><img src="https://example.com/a.png" alt="A diagram"><p>more</p>', 'image'],
  ['entities', '<p>AT&amp;T &lt;tags&gt; one&nbsp;two</p>', 'paragraph'],
];

function withEditor<T>(content: string, read: (editor: Editor) => T): T {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const editor = new Editor({ element, editable: false, extensions: fullProseExtensions, content });
  try {
    return read(editor);
  } finally {
    editor.destroy();
    element.remove();
  }
}

function hasNode(editor: Editor, type: string): boolean {
  let found = false;
  editor.state.doc.descendants((node) => {
    if (node.type.name === type) found = true;
    return !found;
  });
  return found;
}

describe('countWordsInHtml matches the editor (DSK-273)', () => {
  it.each(FIXTURES)('%s', (_name, content, node) => {
    withEditor(content, (editor) => {
      expect(hasNode(editor, node)).toBe(true);
      const shown = countProse(editor.state.doc).words;
      expect(shown).toBeGreaterThan(0);
      expect(countWordsInHtml(editor.getHTML())).toBe(shown);
    });
  });

  it('matches on a page with all of them at once', () => {
    const content = FIXTURES.map(([, html]) => html).join('');
    withEditor(content, (editor) => {
      expect(countWordsInHtml(editor.getHTML())).toBe(countProse(editor.state.doc).words);
    });
  });
});
