/**
 * Leaving a writing page keeps what was typed on it. A local document has one
 * editor for all its pages, and until the next page loads it still holds the
 * one being left, so that page is saved first. A save every two seconds hid
 * the loss: only what was typed since the last one went missing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import type { Editor } from '@tiptap/core';

vi.mock('./DocumentEditorToolbar', () => ({ DocumentEditorToolbar: () => null }));
vi.mock('./mobile/MobileProseToolbar', () => ({ MobileProseToolbar: () => null }));
vi.mock('./ProseSelectionBubble', () => ({ ProseSelectionBubble: () => null }));

import { DocumentEditorPanel } from './DocumentEditorPanel';
import { usePersistenceStore } from '../store/persistenceStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';

const editor = () => (window as unknown as { __tiptapEditor?: Editor }).__tiptapEditor!;
const type = (text: string) => act(() => void editor().commands.insertContent(text));
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 60)));
const pages = () => useRichTextPagesStore.getState();
const text = (id: string) => pages().pages[id]?.content.replace(/<[^>]+>/g, '');

let first: string;
let second: string;

beforeEach(async () => {
  localStorage.clear();
  usePersistenceStore.setState({ documents: {}, currentDocumentId: null });
  usePersistenceStore.getState().newDocument();
  render(<DocumentEditorPanel />);
  await settle();
  first = pages().activePageId!;
  second = pages().createPage('Second');
});

afterEach(cleanup);

describe('leaving a page of a local document', () => {
  it('keeps what was just typed, and shows it again on coming back', async () => {
    type('one');
    act(() => pages().setActivePage(second));
    await settle();
    expect(text(first)).toBe('one');
    expect(editor().getText()).toBe('');
    type('two');
    act(() => pages().setActivePage(first));
    await settle();
    expect(editor().getText()).toBe('one');
    expect(text(second)).toBe('two');
  });

  it('keeps it when the page opened is a new one', async () => {
    type('one');
    act(() => pages().setActivePage(pages().createPage('Third')));
    await settle();
    expect(text(first)).toBe('one');
  });

  it('keeps each page its own through quick switches', async () => {
    type('one');
    act(() => pages().setActivePage(second));
    act(() => pages().setActivePage(first));
    act(() => pages().setActivePage(second));
    await settle();
    expect([text(first), text(second)]).toEqual(['one', '']);
    expect(editor().getText()).toBe('');
  });

  it('does not bring back a page that was deleted, or give its text to the next', async () => {
    type('one');
    act(() => pages().deletePage(first));
    await settle();
    expect(Object.keys(pages().pages)).toEqual([second]);
    expect(editor().getText()).toBe('');
  });

  it('never carries text into another document', async () => {
    act(() => usePersistenceStore.getState().saveDocument());
    await settle();
    type('one');
    act(() => usePersistenceStore.getState().newDocument());
    await settle();
    expect(editor().getText()).toBe('');
    expect(Object.values(pages().pages).map((p) => p.content).join('')).not.toContain('one');
  });
});
