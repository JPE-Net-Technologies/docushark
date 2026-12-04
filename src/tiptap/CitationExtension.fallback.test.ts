/**
 * When the citation formatter can't load (offline, a stale service worker, a
 * chunk served with the wrong type), a citation shows a readable author and
 * year rather than a reference id, and caches nothing.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { CitationInline } from './CitationExtension';
import { useReferenceStore } from '../store/referenceStore';
import type { CSLItem } from '../types/Citation';

vi.mock('../services/citations/format', () => {
  throw new Error('the format chunk failed to load');
});

const smith: CSLItem = {
  id: 'smith2020',
  type: 'article-journal',
  title: 'On the Behaviour of Things',
  author: [{ family: 'Smith', given: 'Jane' }],
  issued: { 'date-parts': [[2020]] },
};
const lamport: CSLItem = {
  id: 'lamport1994',
  type: 'book',
  title: 'A Document Preparation System',
  author: [{ family: 'Lamport', given: 'Leslie' }],
  issued: { 'date-parts': [[1994]] },
};

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

beforeEach(() => {
  useReferenceStore.getState().clear();
  useReferenceStore.getState().addReference(smith);
  useReferenceStore.getState().addReference(lamport);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('a citation without its formatter', () => {
  it('shows each reference of a cluster by author and year, in order', async () => {
    const element = document.createElement('div');
    document.body.appendChild(element);
    const items = JSON.stringify([{ refId: 'smith2020' }, { refId: 'lamport1994' }]).replace(/"/g, '&quot;');
    const editor = new Editor({
      element,
      extensions: [StarterKit.configure({ history: false }), CitationInline],
      content:
        `<p><span data-citation data-ref-id="smith2020" data-items="${items}"></span> and ` +
        '<span data-citation data-ref-id="smith2020"></span></p>',
    });
    const cites = () => Array.from(element.querySelectorAll('.citation-inline'));

    await waitFor(() => cites().every((el) => el.textContent?.startsWith('(')));
    expect(cites().map((el) => el.textContent)).toEqual(['(Smith, 2020; Lamport, 1994)', '(Smith, 2020)']);
    // A reference naming no author or year shows its id, as it always has.
    useReferenceStore.getState().addReference({ id: 'untitled', type: 'book', title: 'No author here' });
    editor.commands.setContent('<p><span data-citation data-ref-id="untitled"></span></p>');
    await waitFor(() => cites()[0]?.textContent === '[untitled]');
    // A stand-in, not the formatted citation: nothing is cached.
    expect(editor.getHTML()).not.toContain('data-label');

    editor.destroy();
    element.remove();
  });
});
