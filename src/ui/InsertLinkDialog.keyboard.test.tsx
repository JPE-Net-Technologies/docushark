/**
 * The link dialog stays in what an on-screen keyboard leaves visible, so its
 * Insert button isn't under the keyboard on a phone (DSK-206).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { extensions } from './TiptapEditor';
import { InsertLinkDialog } from './InsertLinkDialog';
import { installFakeVisualViewport, removeFakeVisualViewport } from '../test/fakeVisualViewport';

let editor: Editor | null = null;

beforeEach(() => {
  const element = document.createElement('div');
  document.body.appendChild(element);
  editor = new Editor({ element, extensions, content: '<p>text</p>' });
});

afterEach(() => {
  cleanup();
  editor?.destroy();
  editor = null;
  removeFakeVisualViewport();
});

describe('the link dialog with an on-screen keyboard', () => {
  it('sits in what the keyboard leaves visible, and fills the screen again after', () => {
    const vv = installFakeVisualViewport();
    render(<InsertLinkDialog editor={editor!} onClose={() => {}} />);
    const overlay = document.querySelector('.link-dialog-overlay') as HTMLElement;
    expect(overlay.style.height).toBe('');

    // A keyboard 330px tall, with the browser scrolling the view 40px down.
    act(() => vv.update({ offsetTop: 40, height: window.innerHeight - 330 - 40 }));
    expect(overlay.style.top).toBe('40px');
    expect(overlay.style.height).toBe(`${window.innerHeight - 370}px`);

    act(() => vv.update({ offsetTop: 0, height: window.innerHeight }));
    expect(overlay.style.top).toBe('');
    expect(overlay.style.height).toBe('');
  });
});
