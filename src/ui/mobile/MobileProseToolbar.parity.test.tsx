/**
 * The phone's writing bar, pinned (DSK-255): its controls in order, with the
 * caret in a paragraph and in a list (where indenting joins them). The bar
 * moved to the format catalogue with no visible change; this says so.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { extensions } from '../TiptapEditor';
import { TiptapEditorProvider } from '../TiptapEditorContext';
import { MobileProseToolbar } from './MobileProseToolbar';

const IN_A_PARAGRAPH = [
  'Undo', 'Redo', 'Text style: Body text',
  'Bold', 'Italic', 'Underline', 'Strikethrough',
  'Bullet list', 'Numbered list', 'Task list',
  'Link',
];
const IN_A_LIST = [
  'Undo', 'Redo', 'Text style: Body text',
  'Bold', 'Italic', 'Underline', 'Strikethrough',
  'Bullet list | pressed', 'Numbered list', 'Task list', 'Outdent', 'Indent',
  'Link',
];

const describeEl = (el: Element) =>
  [el.getAttribute('aria-label') ?? el.textContent?.trim(), el.getAttribute('aria-pressed') === 'true' ? 'pressed' : null]
    .filter(Boolean)
    .join(' | ');

let editor: Editor | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  cleanup();
  editor?.destroy();
  host?.remove();
  editor = null;
});

function controls(): string[] {
  const bar = document.querySelector('[role="toolbar"][aria-label="Quick formatting"]')!;
  return [...bar.querySelectorAll('button, select, [role="combobox"]')].map(describeEl);
}

describe("the phone's writing bar (DSK-255)", () => {
  it('shows the same controls as before, in a paragraph and in a list', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    const ed = new Editor({ element: host, extensions, content: '<p>Some text</p><ul><li><p>item</p></li></ul>' });
    editor = ed;
    render(
      <TiptapEditorProvider value={ed}>
        <MobileProseToolbar />
      </TiptapEditorProvider>,
    );
    act(() => {
      ed.commands.setTextSelection(2);
    });
    expect(controls()).toEqual(IN_A_PARAGRAPH);
    let pos = -1;
    ed.state.doc.descendants((node, at) => {
      if (node.isText && node.text === 'item') pos = at + 1;
    });
    act(() => {
      ed.commands.setTextSelection(pos);
    });
    expect(controls()).toEqual(IN_A_LIST);
  });
});
