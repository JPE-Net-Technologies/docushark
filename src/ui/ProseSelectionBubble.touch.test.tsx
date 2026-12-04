/**
 * Where the bubble may sit before it flips below the selection (DSK-305).
 * With a mouse, inside the editor: on the first lines it flips below rather
 * than cover the ribbon. On a touch screen, inside the screen: iOS's own edit
 * menu (Copy, Paste…) met the bubble only where it flipped below, on the
 * first line, so there it stays above as it does on every other line.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ReactNode } from 'react';
import { render, cleanup } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';

const h = vi.hoisted(() => ({
  editor: null as unknown,
  touch: false,
  tippy: null as null | { popperOptions?: { modifiers?: Array<{ name: string; options?: { boundary?: unknown } }> } },
}));
vi.mock('./TiptapEditorContext', () => ({ useTiptapEditor: () => h.editor }));
vi.mock('./layout/useBreakpoint', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./layout/useBreakpoint')>()),
  useBreakpoint: () => ({ band: 'medium', short: false, isTouch: h.touch, standalone: false, screenShortSide: 820 }),
}));
vi.mock('@tiptap/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tiptap/react')>()),
  BubbleMenu: ({ children, tippyOptions }: { children: ReactNode; tippyOptions: typeof h.tippy }) => {
    h.tippy = tippyOptions;
    return <div data-testid="bubble">{children}</div>;
  },
}));

import { ProseSelectionBubble, bubbleFlipBoundary } from './ProseSelectionBubble';

let editor: Editor | undefined;
let scroller: HTMLElement;

function mount() {
  // As in the app: the editor's DOM inside the `.tiptap-editor` scroller.
  scroller = document.createElement('div');
  scroller.className = 'tiptap-editor';
  const host = document.createElement('div');
  scroller.append(host);
  document.body.append(scroller);
  editor = new Editor({ element: host, extensions: [StarterKit], content: '<p>Hello world</p>' });
  h.editor = editor;
  render(<ProseSelectionBubble />);
}

const flipBoundary = () => h.tippy?.popperOptions?.modifiers?.find((m) => m.name === 'flip')?.options?.boundary;

afterEach(() => {
  cleanup();
  editor?.destroy();
  editor = undefined;
  scroller?.remove();
  h.touch = false;
  h.tippy = null;
});

describe('the bubble before it flips below the selection', () => {
  it('keeps within the editor with a mouse, off the ribbon', () => {
    mount();
    expect(flipBoundary()).toBe(scroller);
  });

  it('keeps within the screen on a touch screen, so the first line keeps it above too', () => {
    h.touch = true;
    mount();
    expect(flipBoundary()).toBe('clippingParents');
  });
});

describe('bubbleFlipBoundary', () => {
  it("falls back to the screen outside an editor's scroller", () => {
    const loose = document.createElement('div');
    expect(bubbleFlipBoundary(false, loose)).toBe('clippingParents');
    expect(bubbleFlipBoundary(true, loose)).toBe('clippingParents');
  });
});
