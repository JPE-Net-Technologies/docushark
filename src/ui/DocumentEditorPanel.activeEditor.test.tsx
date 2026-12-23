/**
 * The panel says which editor is on screen, for what acts on the writing from
 * outside it, and only while that editor holds the page being shown. A change
 * made any earlier would be loaded over; a diagram inserted as the writing came
 * on screen was.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';

type Ready = (editor: Editor | null, pageId: string | null) => void;
const newEditor = (content: string) => new Editor({ extensions: [StarterKit], content });

// Each stand-in opens a real editor and reports it as the real one does.
vi.mock('./TiptapEditor', () => ({
  TiptapEditor: ({ onEditorReady }: { onEditorReady: Ready }) => {
    const [editor] = useState(() => newEditor('<p>What the last page left</p>'));
    useEffect(() => {
      onEditorReady(editor, null);
      return () => onEditorReady(null, null);
    }, [editor]);
    return null;
  },
}));
vi.mock('./CollaborativeProseEditor', () => ({
  CollaborativeProseEditor: ({ pageId, onEditorReady }: { pageId: string; onEditorReady: Ready }) => {
    const [editor] = useState(() => newEditor(`<p>${pageId} in the shared document</p>`));
    useEffect(() => {
      onEditorReady(editor, pageId);
      return () => onEditorReady(null, pageId);
    }, [editor]);
    return null;
  },
}));
vi.mock('./DocumentEditorToolbar', () => ({ DocumentEditorToolbar: () => null }));
vi.mock('./mobile/MobileProseToolbar', () => ({ MobileProseToolbar: () => null }));
vi.mock('./ProseSelectionBubble', () => ({ ProseSelectionBubble: () => null }));

import { useCollaborationStore } from '../collaboration/collaborationStore';
import { YjsDocument } from '../collaboration/YjsDocument';
import { usePersistenceStore } from '../store/persistenceStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { getActiveProseEditor, isCaretPlaced, whenProseEditorActive } from './activeProseEditor';
import { DocumentEditorPanel } from './DocumentEditorPanel';

const page = (id: string) => ({ id, name: id, content: `<p>${id}</p>`, createdAt: 0, modifiedAt: 0 });
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 60)));
const shown = () => getActiveProseEditor()?.getText();
const openPage = (id: string) => act(() => useRichTextPagesStore.getState().setActivePage(id));
const collaboration = useCollaborationStore.getState();
/** Make a document the shared one, its text in step. */
function share(documentId = 'doc-b') {
  const doc = new YjsDocument();
  useCollaborationStore.setState({
    isActive: true,
    isSynced: true,
    isIdbSynced: true,
    config: { documentId } as never,
    getYjsDocument: () => doc,
  });
}

beforeEach(() => {
  usePersistenceStore.setState({ currentDocumentId: 'doc-a' });
  useRichTextPagesStore.setState({ pages: { one: page('one'), two: page('two') }, pageOrder: ['one', 'two'], activePageId: 'one' } as never);
});

afterEach(() => {
  cleanup();
  useCollaborationStore.setState(collaboration, true);
  usePersistenceStore.setState({ currentDocumentId: null });
});

describe('the editor on screen', () => {
  it('is there once it holds the page, and not before', async () => {
    const next = whenProseEditorActive(1000);
    render(<DocumentEditorPanel />);
    expect(getActiveProseEditor()).toBeNull();
    // Whoever waited for it changes the page, not what was there before it.
    (await act(() => next))!.commands.insertContentAt(0, '<p>Added</p>');
    await settle();
    expect(shown()).toBe('Added\n\none');
  });

  it('is nobody’s while the next page loads, and has no caret of the last page’s', async () => {
    render(<DocumentEditorPanel />);
    await settle();
    const editor = getActiveProseEditor()!;
    editor.emit('focus', { editor, event: new FocusEvent('focus'), transaction: editor.state.tr });
    expect(isCaretPlaced()).toBe(true);
    openPage('two');
    expect(getActiveProseEditor()).toBeNull();
    await settle();
    expect(shown()).toBe('two');
    expect(isCaretPlaced()).toBe(false);
  });

  it('in a shared document is the page’s own editor, never the one it replaced', async () => {
    share('doc-a');
    render(<DocumentEditorPanel />);
    await settle();
    expect(shown()).toBe('one in the shared document');
    openPage('two');
    expect([undefined, 'two in the shared document']).toContain(shown());
    await settle();
    expect(shown()).toBe('two in the shared document');
  });

  it('goes to whoever waits for it only once it’s the shared document’s own', async () => {
    const next = whenProseEditorActive(1000);
    render(<DocumentEditorPanel />);
    // Before the page has loaded, another document opens: a shared one.
    act(() => {
      share();
      usePersistenceStore.setState({ currentDocumentId: 'doc-b' });
      useRichTextPagesStore.getState().setActivePage('two');
    });
    expect((await act(() => next))!.getText()).toBe('two in the shared document');
  });

  it('is gone with the panel', async () => {
    const view = render(<DocumentEditorPanel />);
    await settle();
    view.unmount();
    expect(getActiveProseEditor()).toBeNull();
    expect(isCaretPlaced()).toBe(false);
  });
});
