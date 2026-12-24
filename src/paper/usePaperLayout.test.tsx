/**
 * Paper Mode's page breaks follow the diagrams in the writing, which change
 * size on the canvas while the text stays as it is.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';

const h = vi.hoisted(() => ({ whole: vi.fn(), resumed: vi.fn() }));
vi.mock('../utils/pdfExport/paginate', () => ({
  paginate: async () => (h.whole(), {}),
  relayoutFrom: async () => (h.resumed(), {}),
}));
vi.mock('./paperLayout', async (original) => ({
  ...(await original<typeof import('./paperLayout')>()),
  paperPagesFor: () => ({ ends: [], lastFooter: null }),
  fitPages: () => {},
}));

import '../shapes/Rectangle';
import '../shapes/Group';
import { DIAGRAMS_SETTLE_MS } from '../store/diagramSources';
import { useDocumentStore } from '../store/documentStore';
import { usePageStore } from '../store/pageStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { EmbeddedGroup } from '../tiptap/EmbeddedGroupExtension';
import { PaperModeExtension } from '../tiptap/PaperModeExtension';
import { DEFAULT_PDF_OPTIONS } from '../types/PDFExport';
import type { Shape } from '../shapes/Shape';
import { PAPER_LAYOUT_DELAY_MS, usePaperLayout } from './usePaperLayout';

const base = { rotation: 0, opacity: 1, locked: false, visible: true, x: 0, y: 0 };
const rect = (id: string) => ({ ...base, id, type: 'rectangle', width: 100, height: 50, strokeWidth: 2 }) as unknown as Shape;
const change = (id: string, updates: object) => act(() => useDocumentStore.getState().updateShape(id, updates as Partial<Shape>));
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
/** Longer than the diagrams take to settle, and a layout to start. */
const LAID_OUT_MS = DIAGRAMS_SETTLE_MS + 1000;

let editor: Editor;
function Paper() {
  usePaperLayout(editor, true, DEFAULT_PDF_OPTIONS);
  return null;
}

beforeEach(async () => {
  vi.useFakeTimers();
  h.whole.mockClear();
  h.resumed.mockClear();
  usePageStore.setState({ pages: {}, pageOrder: [], activePageId: null });
  usePageStore.getState().setActivePage(usePageStore.getState().createPage('Canvas'));
  useDocumentStore.setState({
    shapes: { a: rect('a'), other: rect('other'), g: { ...base, id: 'g', type: 'group', childIds: ['a'] } as unknown as Shape },
    shapeOrder: ['other', 'g'],
  });
  useRichTextPagesStore.setState({
    pages: { p: { id: 'p', name: 'Prose', content: '', order: 0, createdAt: 0, modifiedAt: 0 } },
    pageOrder: ['p'],
    activePageId: 'p',
  });
  const column = document.body.appendChild(document.createElement('div'));
  editor = new Editor({
    element: column,
    extensions: [StarterKit, EmbeddedGroup, PaperModeExtension],
    content: '<p>Before</p><div data-type="embedded-group" data-group-id="g"></div><p>After</p>',
  });
  render(<Paper />);
  await pass(LAID_OUT_MS);
  expect(h.whole).toHaveBeenCalledTimes(1);
});

afterEach(() => {
  cleanup();
  editor.destroy();
  document.body.replaceChildren();
  vi.useRealTimers();
});

it('lays out again, from the start, when a diagram in the writing grows', async () => {
  change('a', { height: 400 });
  await pass(LAID_OUT_MS);
  expect(h.whole).toHaveBeenCalledTimes(2);
  // Once: it's the size it was laid out for now.
  change('a', { fill: '#ff0000' });
  await pass(LAID_OUT_MS);
  expect(h.whole).toHaveBeenCalledTimes(2);
  // And the next edit goes on from where the text changed, as before.
  act(() => void editor.commands.insertContentAt(1, 'x'));
  await pass(LAID_OUT_MS);
  expect([h.whole.mock.calls.length, h.resumed.mock.calls.length]).toEqual([2, 1]);
});

it('and when it’s hidden, or its group is gone', async () => {
  change('g', { visible: false });
  await pass(LAID_OUT_MS);
  expect(h.whole).toHaveBeenCalledTimes(2);
  change('g', { visible: true });
  await pass(LAID_OUT_MS);
  act(() => useDocumentStore.getState().ungroupShape('g'));
  await pass(LAID_OUT_MS);
  expect(h.whole).toHaveBeenCalledTimes(4);
});

it('and when it grows between a letter typed and the layout for it', async () => {
  act(() => void editor.commands.insertContentAt(editor.state.doc.content.size - 1, 'x'));
  await pass(PAPER_LAYOUT_DELAY_MS / 2);
  change('a', { height: 400 });
  await pass(LAID_OUT_MS);
  expect(h.whole).toHaveBeenCalledTimes(2);
});

it('doesn’t for a change elsewhere on the canvas, or one that keeps its size', async () => {
  change('other', { height: 900 });
  change('a', { x: 500 });
  await pass(LAID_OUT_MS);
  expect(h.whole).toHaveBeenCalledTimes(1);
  expect(h.resumed).not.toHaveBeenCalled();
});

it('still goes on from the change when the text is edited', async () => {
  act(() => void editor.commands.insertContentAt(1, 'x'));
  await pass(LAID_OUT_MS);
  expect(h.resumed).toHaveBeenCalledTimes(1);
  expect(h.whole).toHaveBeenCalledTimes(1);
});
