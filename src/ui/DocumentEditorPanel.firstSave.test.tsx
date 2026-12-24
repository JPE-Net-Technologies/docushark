/**
 * A save keeps what's in the editor. The first save gives a new document its
 * id, and Save as gives the open one a new id: neither is another document
 * being opened, so neither puts the saved copy back over what's been typed
 * since, nor empties the undo history. Opening a document does load its page,
 * though most documents share `rt-page-1` (JP-428).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { useEffect } from 'react';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';

const h = vi.hoisted(() => ({ editor: null as unknown }));

vi.mock('./TiptapEditor', () => ({
  TiptapEditor: ({ onEditorReady }: { onEditorReady?: (editor: Editor | null, pageId: string | null) => void }) => {
    useEffect(() => {
      onEditorReady?.(h.editor as Editor, 'rt-page-1');
    }, []);
    return null;
  },
}));
vi.mock('./CollaborativeProseEditor', () => ({ CollaborativeProseEditor: () => null }));
vi.mock('./DocumentEditorToolbar', () => ({ DocumentEditorToolbar: () => null }));
vi.mock('./mobile/MobileProseToolbar', () => ({ MobileProseToolbar: () => null }));
vi.mock('./ProseSelectionBubble', () => ({ ProseSelectionBubble: () => null }));

import { DocumentEditorPanel } from './DocumentEditorPanel';
import { usePersistenceStore } from '../store/persistenceStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';

const editor = () => h.editor as Editor;
const type = (text: string) => act(() => void editor().view.dispatch(editor().state.tr.insertText(text)));
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 60)));
const store = () => usePersistenceStore.getState();
const savedText = () => useRichTextPagesStore.getState().pages['rt-page-1']?.content;

beforeEach(async () => {
  localStorage.clear();
  h.editor = new Editor({ extensions: [StarterKit], content: '' });
  usePersistenceStore.setState({ documents: {}, autoSaveEnabled: true });
  store().newDocument();
  render(<DocumentEditorPanel />);
  await settle();
});

afterEach(() => {
  cleanup();
  editor().destroy();
});

describe('the first save of a new document', () => {
  it('keeps what was typed around it, a space at the end included', async () => {
    type('jumps ');
    act(() => store().saveDocument());
    expect(store().currentDocumentId).not.toBeNull();
    type('over');
    await settle();
    expect(editor().getText()).toBe('jumps over');
  });

  it('keeps the space just typed, with nothing typed after it', async () => {
    type('jumps ');
    act(() => store().saveDocument());
    await settle();
    expect(editor().state.doc.textContent).toBe('jumps ');
  });

  it('keeps the undo history', async () => {
    type('jumps');
    act(() => store().saveDocument());
    await settle();
    act(() => void editor().commands.undo());
    expect(editor().getText()).toBe('');
  });

  it('leaves the caret where it is', async () => {
    type('one three');
    act(() => void editor().commands.setTextSelection(4));
    act(() => store().saveDocument());
    await settle();
    expect(editor().state.selection.from).toBe(4);
  });

  it('goes on saving what the editor holds', async () => {
    type('jumps');
    act(() => store().saveDocument());
    await settle();
    type(' over');
    act(() => store().saveDocument());
    expect(savedText()).toBe('<p>jumps over</p>');
  });
});

it('Save as keeps the undo history and what was typed', async () => {
  type('jumps');
  act(() => store().saveDocument());
  act(() => store().saveDocumentAs('A copy'));
  type(' over');
  await settle();
  expect(editor().getText()).toBe('jumps over');
  act(() => void editor().commands.undo());
  expect(editor().getText()).not.toBe('jumps over');
});

describe('opening a document', () => {
  /** Two saved documents, the second open; both have the page `rt-page-1`. */
  const twoDocuments = async () => {
    type('First');
    act(() => store().saveDocument());
    const first = store().currentDocumentId!;
    act(() => store().newDocument());
    await settle();
    type('Second');
    act(() => store().saveDocument());
    await settle();
    return { first, second: store().currentDocumentId! };
  };

  it('shows its text, whatever page was open before', async () => {
    const { first, second } = await twoDocuments();
    expect(first).not.toBe(second);
    act(() => void store().loadDocument(first));
    await settle();
    expect(editor().getText()).toBe('First');
    // Undo never brings the other document's text back (DSK-201).
    act(() => void editor().commands.undo());
    expect(editor().getText()).toBe('First');
  });

  it('shows its text when it was open already', async () => {
    const { second } = await twoDocuments();
    act(() => void store().loadDocument(second));
    await settle();
    expect(editor().getText()).toBe('Second');
  });

  it('never writes the editor into it before its page has loaded', async () => {
    const { first } = await twoDocuments();
    act(() => {
      store().loadDocument(first);
      // A save before the panel has seen the new document.
      store().saveDocument();
    });
    expect(savedText()).toBe('<p>First</p>');
  });

  it('starts a new one empty', async () => {
    await twoDocuments();
    act(() => store().newDocument());
    await settle();
    expect(editor().getText()).toBe('');
  });
});
