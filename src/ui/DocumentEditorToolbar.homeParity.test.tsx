/**
 * The Home tab's controls, pinned (DSK-255): every group, and every control's
 * name, tooltip and shortcut, in order. Home moved from hand-written JSX to the
 * format catalogue with no visible change at the default order; this is the
 * contract that says so. A new tool changes this list on purpose.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { extensions as fullProseExtensions } from './TiptapEditor';
import { TiptapEditorProvider } from './TiptapEditorContext';
import { DocumentEditorToolbar } from './DocumentEditorToolbar';

/** What the Home tab showed before the catalogue, read off master's ribbon. */
const HOME_AS_BEFORE: Array<[group: string, controls: string[]]> = [
  ['style', ['Text style: Text']],
  ['inline', ['Bold | Bold | Ctrl+B', 'Italic | Italic | Ctrl+I', 'Underline | Underline | Ctrl+U', 'Strikethrough | Strikethrough']],
  ['blocks', ['Bullet list | Bullet List', 'Numbered list | Numbered List', 'Task list | Task List', 'Block quote | Block Quote']],
  ['link', ['Insert or edit link | Insert / Edit Link']],
  ['colour', ['Text Color | Text Color', 'Highlight | Highlight', 'Clear formatting | Clear Formatting']],
  ['script', ['Subscript | Subscript', 'Superscript | Superscript']],
  ['align', ['Align left | Align Left', 'Align center | Align Center', 'Align right | Align Right', 'Justify | Justify']],
  ['document', ['Document settings (font: Inter)']],
];

/** A control as `aria-label | tooltip | shortcut`, leaving out what it lacks. */
function describeControl(el: Element): string {
  return [el.getAttribute('aria-label'), el.getAttribute('data-tip'), el.getAttribute('data-tip-keys')]
    .filter((part): part is string => !!part)
    .join(' | ');
}

let editor: Editor;
let host: HTMLElement;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  editor = new Editor({ element: host, extensions: fullProseExtensions, content: '<p>Some text</p>' });
});

afterEach(() => {
  cleanup();
  editor.destroy();
  host.remove();
});

describe('Home, at the default order (DSK-255)', () => {
  it('shows the same groups and controls as before, in the same order', () => {
    const { container } = render(
      <TiptapEditorProvider value={editor}>
        <DocumentEditorToolbar />
      </TiptapEditorProvider>,
    );
    const panel = container.querySelector('.ribbon-panel-content[role="tabpanel"]')!;
    const groups = [...panel.querySelectorAll('[data-group]')].map((group): [string, string[]] => [
      group.getAttribute('data-group')!,
      [...group.querySelectorAll('button, [role="combobox"]')]
        .filter((el) => !el.parentElement?.closest('button'))
        .map(describeControl),
    ]);
    expect(groups).toEqual(HOME_AS_BEFORE);
  });
});
