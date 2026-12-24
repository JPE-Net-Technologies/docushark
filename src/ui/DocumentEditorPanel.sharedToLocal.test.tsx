/**
 * A workspace document that becomes a local one, under the real editors. Its
 * local editor is a new one, put in the shared one's place, and it has to show
 * the page that was open, not what the last local page left behind.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import type { Editor } from '@tiptap/core';

vi.mock('./DocumentEditorToolbar', () => ({ DocumentEditorToolbar: () => null }));
vi.mock('./mobile/MobileProseToolbar', () => ({ MobileProseToolbar: () => null }));
vi.mock('./ProseSelectionBubble', () => ({ ProseSelectionBubble: () => null }));

import { useCollaborationStore } from '../collaboration/collaborationStore';
import { useDocumentRegistry } from '../store/documentRegistry';
import { loadDocumentFromStorage, saveDocumentToStorage, usePersistenceStore } from '../store/persistenceStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { getDocumentMetadata, type DiagramDocument } from '../types/Document';
import { DocumentEditorPanel } from './DocumentEditorPanel';

const TEXT = { a: 'First page of the plan', b: 'Second page of the plan' };
const editor = () => (window as unknown as { __tiptapEditor?: Editor }).__tiptapEditor!;
const settle = (ms = 80) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
const store = () => usePersistenceStore.getState();
const collab = () => useCollaborationStore.getState();

/** Open a workspace document of two pages; type on the first, then open the second. */
async function openShared() {
  const at = { createdAt: 1, modifiedAt: 1 };
  const page = (id: 'a' | 'b', order: number) => ({ id, name: id, content: `<p>${TEXT[id]}</p>`, order, ...at });
  const doc = {
    id: 'ws', name: 'Plan', version: 1, ...at, isRelayDocument: true,
    pages: { p: { id: 'p', name: 'Canvas', shapes: {}, shapeOrder: [], ...at } }, pageOrder: ['p'], activePageId: 'p',
    richTextPages: { pages: { a: page('a', 0), b: page('b', 1) }, pageOrder: ['a', 'b'], activePageId: 'a' },
  } as unknown as DiagramDocument;
  saveDocumentToStorage(doc);
  usePersistenceStore.setState((s) => ({ documents: { ...s.documents, ws: getDocumentMetadata(doc) } }));
  useDocumentRegistry.getState().registerRemote(getDocumentMetadata(doc), 'relay.test', 'owner', 'synced');
  act(() => {
    collab().startSession({ serverUrl: 'ws://relay.test/ws', documentId: 'ws', user: { id: 'u', name: 'U', color: '#ffffff' } });
    for (const id of ['a', 'b'] as const) {
      collab().getYjsDocument()!.setProse(id, { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: TEXT[id] }] }] });
    }
    store().loadDocument('ws');
  });
  await settle();
  act(() => void editor().commands.insertContentAt(1, 'Edited. '));
  await settle(20);
  act(() => useRichTextPagesStore.getState().setActivePage('b'));
  await settle();
  expect(editor().getText()).toBe(TEXT.b);
}

/** The text of each page as stored, once the open document is saved again. */
function savedPages() {
  act(() => store().saveDocument());
  const { pages } = loadDocumentFromStorage(store().currentDocumentId!)!.richTextPages!;
  return Object.fromEntries(Object.values(pages).map((page) => [page.id, page.content.replace(/<[^>]+>/g, '')]));
}

beforeEach(() => {
  localStorage.clear();
  useDocumentRegistry.setState({ activeDocumentId: null, entries: {} });
  usePersistenceStore.setState({ documents: {}, autoSaveEnabled: true, currentDocumentId: null });
  store().newDocument();
  render(<DocumentEditorPanel />);
});
afterEach(() => {
  cleanup();
  act(() => collab().stopSession());
});

it('Save as shows the open page and keeps them all', async () => {
  await openShared();
  act(() => store().saveDocumentAs('A copy'));
  await settle(200);
  expect(editor().getText()).toBe(TEXT.b);
  expect(savedPages()).toEqual({ a: `Edited. ${TEXT.a}`, b: TEXT.b });
});

it('and so does taking it out of the workspace', async () => {
  await openShared();
  act(() => {
    collab().leaveDocument();
    store().demoteCurrentDocumentToLocal();
  });
  await settle(200);
  expect(editor().getText()).toBe(TEXT.b);
  expect(savedPages()).toEqual({ a: `Edited. ${TEXT.a}`, b: TEXT.b });
});
