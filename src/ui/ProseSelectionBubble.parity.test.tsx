/**
 * The selection bubble's buttons, pinned (DSK-255): names, tooltips, shortcuts
 * and dividers, in order. The bubble moved to the format catalogue with no
 * visible change; this says so. tippy can't lay out in jsdom, so the BubbleMenu
 * renders its contents in place.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { cleanup, render } from '@testing-library/react';
import { Editor } from '@tiptap/core';

vi.mock('@tiptap/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tiptap/react')>()),
  BubbleMenu: ({ children }: { children: ReactNode }) => <div data-testid="bubble">{children}</div>,
}));

import { extensions } from './TiptapEditor';
import { TiptapEditorProvider } from './TiptapEditorContext';
import { ProseSelectionBubble } from './ProseSelectionBubble';

const BUBBLE_AS_BEFORE = [
  'Bold | Bold | Ctrl+B',
  'Italic | Italic | Ctrl+I',
  'Underline | Underline | Ctrl+U',
  'Strikethrough | Strikethrough',
  '|',
  'Heading 1 | Heading 1',
  'Heading 2 | Heading 2',
  '|',
  'Highlight | Highlight',
  'Link | Link',
  'Clear formatting | Clear formatting',
];

const describeEl = (el: Element) =>
  el.matches('.prose-bubble__divider')
    ? '|'
    : [el.getAttribute('aria-label'), el.getAttribute('data-tip'), el.getAttribute('data-tip-keys')].filter(Boolean).join(' | ');

let editor: Editor | null = null;
afterEach(() => {
  cleanup();
  editor?.destroy();
  editor = null;
});

describe('the selection bubble (DSK-255)', () => {
  it('shows the same buttons as before, in the same order', () => {
    editor = new Editor({ element: document.createElement('div'), extensions, content: '<p>Some text</p>' });
    render(
      <TiptapEditorProvider value={editor}>
        <ProseSelectionBubble />
      </TiptapEditorProvider>,
    );
    const bubble = document.querySelector('.prose-bubble')!;
    expect([...bubble.children].map(describeEl)).toEqual(BUBBLE_AS_BEFORE);
  });
});
