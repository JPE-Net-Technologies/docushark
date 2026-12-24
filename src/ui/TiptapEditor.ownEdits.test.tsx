/**
 * The prose editor of a personal document tells the store what it holds, and
 * shows what the store is given. Its own edits must not come back to it: with
 * two in one go, the first reached the store, and was put back in the editor
 * over the second. React draws code blocks, files and diagrams at once, which
 * is what made the editor look at the store in between.
 *
 * "/code" was one of these: the menu takes out what was typed, then puts the
 * code block in.
 *
 * A real Tiptap editor and stores.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useRichTextStore } from '../store/richTextStore';
import { TiptapEditor } from './TiptapEditor';

let editor: Editor | null = null;

const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const load = (...content: object[]) =>
  useRichTextStore.getState().loadContent({ version: 1, content: { type: 'doc', content } } as never);
const file = { blobRef: 'blob://a', fileName: 'readings.csv', mimeType: 'text/csv', fileSize: '11' };

/** What the page shows, and what would be saved. */
const shown = () => editor!.getJSON();
const stored = () => useRichTextStore.getState().content.content;
/** Everything that follows an edit has happened, in the order it does in a browser: `act` holds back what React draws. */
const settle = () => new Promise((done) => setTimeout(done, 20));

const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
beforeAll(() => {
  environment.IS_REACT_ACT_ENVIRONMENT = false;
});
afterAll(() => {
  environment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(async () => {
  editor = null;
  useRichTextStore.getState().reset();
  useDocumentRegistry.getState().registerLocal({ id: 'd1', name: 'Notes', pageCount: 1, createdAt: 1, modifiedAt: 1 } as never);
  useDocumentRegistry.getState().setActiveDocument('d1');
  load(paragraph('Notes'));
  render(<TiptapEditor onEditorReady={(ready) => (editor = ready)} />);
  await settle();
});

afterEach(() => {
  cleanup();
  useDocumentRegistry.setState({ activeDocumentId: null, entries: {} });
});

describe('two edits in one go', () => {
  it.each<[string, (e: Editor) => void, string]>([
    ['a code block', (e) => e.chain().setTextSelection(1).toggleCodeBlock().run(), 'codeBlock'],
    ['a file', (e) => e.chain().insertFileRef(file).run(), 'fileRef'],
    ['a diagram', (e) => e.chain().insertEmbeddedGroup({ groupId: 'g1' }).run(), 'embeddedGroup'],
  ])('both stay when the second adds %s', async (_what, second, type) => {
    editor!.commands.insertContentAt(6, ' and more');
    second(editor!);
    await settle();
    expect(JSON.stringify(shown())).toContain(type);
    expect(JSON.stringify(shown())).toContain('and more');
    expect(stored()).toEqual(shown());
    expect(editor!.can().undo(), 'and can be undone').toBe(true);
  });

  it('"/code" leaves a code block to write in', async () => {
    editor!.chain().focus('end').splitBlock().insertContent('/code').run();
    await settle();
    expect(document.querySelector('.slash-menu'), 'the menu is open').not.toBeNull();
    // Not `fireEvent`, which goes through `act` too.
    editor!.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await settle();
    editor!.commands.insertContent('x = 1');
    await settle();
    expect(shown().content!.map((block) => [block.type, block.content?.[0]?.text])).toEqual([
      ['paragraph', 'Notes'],
      ['codeBlock', 'x = 1'],
    ]);
    expect(stored()).toEqual(shown());
  });
});

describe('what the store is given', () => {
  it('still shows: another document, or this one restored', async () => {
    editor!.commands.insertContent(' first');
    editor!.commands.insertContent(' second');
    await settle();
    load(paragraph('Another document'));
    await settle();
    expect(editor!.getText()).toBe('Another document');
    expect(editor!.can().undo(), 'with nothing of the last one to undo').toBe(false);
  });
});
