/**
 * Opening a file from its chip in the writing. The click that opens it also
 * selects the chip, and what was typed next replaced it: the file was open and
 * its chip gone. So the caret goes after the chip.
 *
 * A real Tiptap editor and stores.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NodeSelection } from '@tiptap/pm/state';
import type { Editor } from '@tiptap/core';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useRichTextStore } from '../store/richTextStore';
import { useSessionStore } from '../store/sessionStore';
import { TiptapEditor } from './TiptapEditor';

let editor: Editor | null = null;
const text = (words: string) => ({ type: 'text', text: words });
const chip = { type: 'fileRef', attrs: { blobRef: 'blob://a', fileName: 'readings.csv', mimeType: 'text/csv', fileSize: '11' } };

beforeEach(async () => {
  useRichTextStore.getState().reset();
  useDocumentRegistry.getState().registerLocal({ id: 'd1', name: 'Notes', pageCount: 1, createdAt: 1, modifiedAt: 1 } as never);
  useDocumentRegistry.getState().setActiveDocument('d1');
  useRichTextStore.getState().loadContent({
    version: 1,
    content: { type: 'doc', content: [{ type: 'paragraph', content: [text('See '), chip, text(' first.')] }] },
  } as never);
  await act(async () => {
    render(<TiptapEditor onEditorReady={(ready) => (editor = ready)} />);
  });
});

afterEach(() => {
  cleanup();
  useSessionStore.getState().closeFileViewer();
  useDocumentRegistry.setState({ activeDocumentId: null, entries: {} });
});

describe('opening a file from its chip', () => {
  it.each<[string, (el: HTMLElement) => void]>([
    ['a click', (el) => fireEvent.click(el)],
    ['Enter', (el) => fireEvent.keyDown(el, { key: 'Enter' })],
  ])('with %s leaves the caret after it, not on it', async (_how, press) => {
    act(() => {
      editor!.view.dispatch(editor!.state.tr.setSelection(NodeSelection.create(editor!.state.doc, 5)));
    });
    await act(async () => press(screen.getByRole('button', { name: /^Open readings\.csv/ })));
    expect(useSessionStore.getState().viewingFile).toMatchObject({ source: 'prose', descriptor: { fileName: 'readings.csv' } });

    await act(async () => {
      editor!.view.dispatch(editor!.state.tr.replaceSelectionWith(editor!.schema.text('(March)')));
    });
    const line = editor!.getJSON().content![0]!.content!;
    expect(line.map((node) => node.text ?? node.type)).toEqual(['See ', 'fileRef', '(March) first.']);
  });
});
