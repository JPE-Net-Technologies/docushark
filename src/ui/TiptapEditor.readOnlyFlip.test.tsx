/**
 * The prose editor without a Y.Doc (personal documents, and a workspace
 * document opened offline) turning read-only, or back, changes nothing in the
 * prose. Tiptap's `setEditable` emits `update` with an empty transaction, and
 * the editor took it for an edit: it marked the prose changed, and autosave
 * saved a document nobody had edited.
 *
 * A real Tiptap editor and stores.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { useDocumentRegistry } from '../store/documentRegistry';
import { setMovingToTrash, useMovingToTrashStore } from '../store/movingToTrash';
import { useRichTextStore } from '../store/richTextStore';
import { TiptapEditor } from './TiptapEditor';

const DOC = 'doc-1';
let editor: Editor | null = null;

const microtasks = () => act(async () => {});
const isDirty = () => useRichTextStore.getState().isDirty;

async function openDocumentInEditor() {
  act(() => {
    useDocumentRegistry.getState().registerLocal({ id: DOC, name: 'Notes', pageCount: 1, createdAt: 1, modifiedAt: 1 } as never);
    useDocumentRegistry.getState().setActiveDocument(DOC);
    useRichTextStore.getState().loadContent({
      version: 1,
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Notes' }] }] },
    } as never);
  });
  await act(async () => {
    render(<TiptapEditor onEditorReady={(ready) => (editor = ready)} />);
  });
  await microtasks();
  expect(editor).not.toBeNull();
  expect(editor!.isEditable).toBe(true);
}

beforeEach(() => {
  editor = null;
  useRichTextStore.getState().reset();
  useMovingToTrashStore.setState({ moving: {} });
});

afterEach(() => {
  cleanup();
  useMovingToTrashStore.setState({ moving: {} });
  useDocumentRegistry.setState({ activeDocumentId: null, entries: {} });
});

describe('the prose editor turning read-only and back', () => {
  it('opening a document marks nothing to save', async () => {
    // The editor sets its editability as it opens, with the same empty update.
    await openDocumentInEditor();
    expect(isDirty()).toBe(false);
  });

  it('leaves the prose unchanged: nothing to save', async () => {
    await openDocumentInEditor();
    const content = JSON.stringify(useRichTextStore.getState().content);
    const updates = vi.fn();
    editor!.on('update', updates);

    act(() => setMovingToTrash(DOC, true));
    await microtasks();
    expect(editor!.isEditable).toBe(false);
    expect(updates).toHaveBeenCalled();
    expect(isDirty()).toBe(false);

    act(() => setMovingToTrash(DOC, false));
    await microtasks();
    expect(editor!.isEditable).toBe(true);
    expect(isDirty()).toBe(false);
    expect(JSON.stringify(useRichTextStore.getState().content)).toBe(content);
  });

  it('a change typed afterwards is still one to save', async () => {
    await openDocumentInEditor();
    act(() => setMovingToTrash(DOC, true));
    act(() => setMovingToTrash(DOC, false));
    await microtasks();

    act(() => {
      editor!.commands.insertContent(' and more');
    });
    await microtasks();
    expect(isDirty()).toBe(true);
    expect(JSON.stringify(useRichTextStore.getState().content)).toContain('and more');
  });
});
