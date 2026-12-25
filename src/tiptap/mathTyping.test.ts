/**
 * Typing `$…$` and `$$…$$` in the editors people write in: the local one, with
 * ProseMirror's undo, and the shared one, with Yjs's.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { Editor, type JSONContent } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Collaboration from '@tiptap/extension-collaboration';
import { extensions, sharedProseExtensions } from '../ui/TiptapEditor';

let editors: Editor[] = [];
afterEach(() => {
  for (const editor of editors) {
    editor.view.dom.parentElement?.remove();
    editor.destroy();
  }
  editors = [];
});

function mount(kind: 'local' | 'shared', html = '<p></p>'): Editor {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const editor =
    kind === 'local'
      ? new Editor({ element, extensions, content: html, parseOptions: { preserveWhitespace: 'full' } })
      : new Editor({
          element,
          extensions: [
            StarterKit.configure({ heading: { levels: [1, 2, 3, 4, 5, 6] }, codeBlock: false, history: false }),
            ...sharedProseExtensions,
            Collaboration.configure({ document: new Y.Doc(), field: 'prose:p1' }),
          ],
        });
  editors.push(editor);
  if (kind === 'shared') editor.commands.setContent(html);
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  return editor;
}

/** Type `text` a character at a time, as the keyboard does: plugins first, then the default insertion. */
function type(editor: Editor, text: string): void {
  for (const ch of text) {
    const { view } = editor;
    const { from, to } = view.state.selection;
    const insert = () => view.state.tr.insertText(ch, from, to);
    if (!view.someProp('handleTextInput', (handle) => handle(view, from, to, ch, insert))) view.dispatch(insert());
  }
}

/** The document in short: `p"text"`, with `<latex>` for an inline equation and `[[latex]]` for a display one. */
function brief(node: JSONContent): string {
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'mathInline') return `<${node.attrs?.['latex']}>`;
  if (node.type === 'mathBlock') return `[[${node.attrs?.['latex']}]]`;
  if (node.type === 'citationInline' || node.type === 'fileRef' || node.type === 'fieldRef') return '@';
  if (node.type === 'hardBreak') return '/';
  const inside = (node.content ?? []).map(brief);
  const short: Record<string, string> = { paragraph: 'p', heading: 'h', codeBlock: 'code', listItem: 'li', bulletList: 'ul' };
  const name = short[node.type ?? ''] ?? node.type ?? '';
  const holdsText = ['paragraph', 'heading', 'codeBlock', 'figcaption'].includes(node.type ?? '');
  return holdsText ? `${name}"${inside.join('')}"` : `${name}(${inside.join(' ')})`;
}
const shown = (editor: Editor): string => (editor.getJSON().content ?? []).map(brief).join(' ');

/** What the caret's paragraph holds, with `|` at the caret. */
function caretLine(editor: Editor): string {
  const { $from } = editor.state.selection;
  const text = $from.parent.textBetween(0, $from.parent.content.size, undefined, '@');
  return `${text.slice(0, $from.parentOffset)}|${text.slice($from.parentOffset)}`;
}

const CITATION = '<span data-citation data-ref-id="knuth1997" data-label="[1]"></span>';

describe('typing an equation on its own line: $$…$$', () => {
  it('leaves no dollar sign behind', () => {
    const editor = mount('local');
    type(editor, '$$x^2$$');
    expect(shown(editor)).toBe('[[x^2]] p""');
    expect(caretLine(editor)).toBe('|');
  });

  it('waits for the second closing dollar sign', () => {
    const editor = mount('local');
    type(editor, '$$x^2$');
    expect(shown(editor), 'one closing $ makes nothing').toBe('p"$$x^2$"');
    type(editor, ' and on');
    expect(shown(editor)).toBe('p"$$x^2$ and on"');
  });

  it('keeps the text typed before it, and what is typed next goes below', () => {
    const editor = mount('local');
    type(editor, 'So $$x^2$$as shown');
    expect(shown(editor)).toBe('p"So " [[x^2]] p"as shown"');
  });

  it('keeps the text after the caret, in a paragraph below', () => {
    const editor = mount('local', '<p id="blk-1">Before after</p>');
    editor.commands.setTextSelection(8);
    type(editor, '$$x$$');
    expect(shown(editor)).toBe('p"Before " [[x]] p"after"');
    expect(caretLine(editor)).toBe('|after');
    const [before, , after] = editor.getJSON().content!.map((block) => block.attrs?.['id'] as string);
    expect(before).toBe('blk-1');
    expect(after, 'the second half is a block of its own').toMatch(/^blk-(?!1$)/);
  });

  it('takes spaces and escaped dollar signs inside', () => {
    const editor = mount('local');
    type(editor, '$$ \\text{costs \\$5} + x $$');
    expect(shown(editor)).toBe('[[\\text{costs \\$5} + x]] p""');
  });

  it('counts positions past equations, citations and line breaks earlier in the paragraph', () => {
    const editor = mount('local', `<p>See ${CITATION} and <span data-math-inline data-latex="a"></span><br>so </p>`);
    type(editor, '$$b$$');
    expect(shown(editor)).toBe('p"See @ and <a>/so " [[b]] p""');
  });

  it('keeps a list item headed by a line of text', () => {
    const editor = mount('local', '<ul><li><p></p></li></ul>');
    editor.commands.setTextSelection(3);
    type(editor, '$$x$$');
    expect(shown(editor)).toBe('ul(li(p"" [[x]] p""))');
  });

  it('turns an empty heading into the equation, and splits one with text', () => {
    const empty = mount('local', '<h2></h2>');
    type(empty, '$$x$$');
    expect(shown(empty)).toBe('[[x]] p""');
    const full = mount('local', '<h2 id="blk-a">Energy </h2>');
    type(full, '$$x$$');
    expect(shown(full)).toBe('h"Energy " [[x]] p""');
    expect(full.getJSON().content![0]!.attrs!['id']).toBe('blk-a');
  });

  it('uses an empty line below rather than adding another', () => {
    const editor = mount('local', '<p>a</p><p></p><p>c</p>');
    editor.commands.setTextSelection(2);
    type(editor, '$$x$$');
    expect(shown(editor)).toBe('p"a" [[x]] p"" p"c"');
  });

  it('stays as typed in a caption, which holds only text', () => {
    const editor = mount('local', '<figure><img src="data:,x"><figcaption>Fig</figcaption></figure>');
    let end = 0;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'figcaption') end = pos + node.nodeSize - 1;
    });
    editor.commands.setTextSelection(end);
    type(editor, '$$x$$');
    expect(shown(editor)).toContain('figcaption"Fig$$x$$"');
  });
});

describe('typing an equation in a line: $…$', () => {
  it('makes an equation when no space touches either dollar sign from the inside', () => {
    const editor = mount('local');
    type(editor, 'Mass and energy are one: $E = mc^2$ holds.');
    expect(shown(editor)).toBe('p"Mass and energy are one: <E = mc^2> holds."');
  });

  it('makes one of the guide’s own example', () => {
    const editor = mount('local');
    type(editor, 'The groups differed, $F(2, 57) = 8.1,\\ p < .01$.');
    expect(shown(editor)).toBe('p"The groups differed, <F(2, 57) = 8.1,\\ p < .01>."');
  });

  it('makes one after a bracket, and of a number alone', () => {
    const editor = mount('local');
    type(editor, '($x$) is $5$ or $10,000$');
    expect(shown(editor)).toBe('p"(<x>) is <5> or <10,000>"');
  });

  it('makes one that ends in a prime or an opening bracket', () => {
    const editor = mount('local');
    type(editor, "$f'$ on $[0, 1[$, $t \\in (0, 1]$ and a lone $($");
    expect(shown(editor)).toBe('p"<f\'> on <[0, 1[>, <t \\in (0, 1]> and a lone <(>"');
  });

  for (const [typed, made] of [
    ['CO$_2$ and H$_2$O', 'CO<_2> and H<_2>O'],
    ['m$^2$, 10$^{-3}$ and the n$^{th}$', 'm<^2>, 10<^{-3}> and the n<^{th}>'],
    ['5$\\times$3, 25$^\\circ$C and a p$K_a$ of 4', '5<\\times>3, 25<^\\circ>C and a p<K_a> of 4'],
    ['p$<$0.05, n$=$24', 'p<<>0.05, n<=>24'],
    ['设$x$为实数，则$y$也是', '设<x>为实数，则<y>也是'],
  ] as const) {
    it(`makes one that touches the word before it: ${typed}`, () => {
      const editor = mount('local');
      type(editor, typed);
      expect(shown(editor)).toBe(`p"${made}"`);
    });
  }

  for (const prices of [
    'It costs $5 and then $10 more.',
    'It costs $5 and $10.',
    'It costs $5-$10.',
    'It costs US$5-$10.',
    'It costs $5 ($10 for two), or $7($12).',
    'It costs $5 (A$7), $5-$10, or US$5-$10.',
    'It costs $5/kg–$10/kg.',
    'It costs $5—$10, $5+$3, $5=$5 or $5;$10.',
    'It costs $1,000–$2,500, or $20k–$30k.',
    'Pay $5, $10, or $5/$10.',
    'It costs US$5 or US$10, A$7 or A$8.',
    'It costs US$5 (or \\$7) or US$10.',
    'It costs A$5, \\$7 or A$9.',
    'It costs 5$ and then 10$.',
    'It costs 5$/10$, or 5$-10$.',
    'He has $ 5 and she has $ 6 .',
    'Set $HOME/$USER and $PATH:$HOME.',
    'Set "$SRC" "$DST", or ["$a","$b"].',
    "Set '$a' and '$b'.",
    'Set “$a” and “$b”, or ‘$a’ and ‘$b’.',
    'Write \\$x\\$ for it.',
    'Write $x\\$ here.',
  ]) {
    it(`keeps as text: ${prices}`, () => {
      const editor = mount('local');
      type(editor, prices);
      expect(shown(editor)).toBe(`p"${prices}"`);
    });
  }

  it('counts positions past an equation, a citation and a file earlier in the paragraph', () => {
    const editor = mount('local', `<p>Say <span data-math-inline data-latex="a"></span> per ${CITATION}: </p>`);
    type(editor, 'then $b$ ends');
    expect(shown(editor)).toBe('p"Say <a> per @: then <b> ends"');
  });

  it('knows code from what comes after it, past citations earlier in the paragraph', () => {
    const editor = mount('local', `<p>${CITATION}${CITATION}<code>ab</code> </p>`);
    type(editor, '$x$');
    expect(shown(editor)).toBe('p"@@ab <x>"');
  });

  it('never swallows a citation between the dollar signs', () => {
    const editor = mount('local', `<p>$a${CITATION}</p>`);
    type(editor, 'b$');
    expect(shown(editor)).toBe('p"$a@b$"');
  });

  it('keeps the text after the caret', () => {
    const editor = mount('local', '<p>Let  be real.</p>');
    editor.commands.setTextSelection(5);
    type(editor, '$x$');
    expect(shown(editor)).toBe('p"Let <x> be real."');
  });

  it('goes on in the style the text had', () => {
    const editor = mount('local');
    editor.commands.toggleBold();
    type(editor, 'So $x$ on');
    const line = editor.getJSON().content![0]!.content!;
    expect(line.map((n) => [n.type, n.text, n.marks?.map((m) => m.type)])).toEqual([
      ['text', 'So ', ['bold']],
      ['mathInline', undefined, undefined],
      ['text', ' on', ['bold']],
    ]);
  });

  it('leaves code alone', () => {
    const block = mount('local', '<pre><code>echo </code></pre>');
    type(block, '$a$');
    expect(shown(block)).toBe('code"echo $a$"');
    const inline = mount('local', '<p><code>echo </code></p>');
    type(inline, '$a$');
    expect(shown(inline)).toBe('p"echo $a$"');
    const chosen = mount('local');
    type(chosen, '$a');
    chosen.commands.toggleCode();
    type(chosen, '$');
    expect(shown(chosen)).toBe('p"$a$"');
  });
});

describe('undo right after gives back what was typed', () => {
  for (const kind of ['local', 'shared'] as const) {
    it(`${kind} editor: an equation in a line`, () => {
      const editor = mount(kind);
      type(editor, 'So $x^2$');
      expect(shown(editor)).toBe('p"So <x^2>"');
      editor.commands.undo();
      expect(shown(editor)).toBe('p"So $x^2$"');
      expect(caretLine(editor)).toBe('So $x^2$|');
      editor.commands.redo();
      expect(shown(editor)).toBe('p"So <x^2>"');
    });

    it(`${kind} editor: and what was typed on after it goes first`, () => {
      const editor = mount(kind);
      type(editor, 'So $x^2$ is');
      editor.commands.undo();
      expect(shown(editor)).toBe('p"So <x^2>"');
      editor.commands.undo();
      expect(shown(editor)).toBe('p"So $x^2$"');
      editor.commands.redo();
      editor.commands.redo();
      expect(shown(editor)).toBe('p"So <x^2> is"');
    });

    it(`${kind} editor: an equation on its own line`, () => {
      const editor = mount(kind);
      type(editor, 'So $$x^2$$');
      expect(shown(editor)).toBe('p"So " [[x^2]] p""');
      editor.commands.undo();
      expect(shown(editor)).toBe('p"So $$x^2$$"');
      expect(caretLine(editor)).toBe('So $$x^2$$|');
    });

    it(`${kind} editor: and typing on doesn't make it again`, () => {
      const editor = mount(kind);
      type(editor, '$x$');
      editor.commands.undo();
      type(editor, ' costs $5');
      expect(shown(editor)).toBe('p"$x$ costs $5"');
    });
  }
});
