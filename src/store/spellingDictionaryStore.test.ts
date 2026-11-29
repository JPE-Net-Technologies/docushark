/**
 * Your dictionary (DSK-92). The repro for the bug it fixes: "Add to dictionary"
 * wrote a per-document list that loading a document with pages ignores, so
 * the word was gone after reopening the document (and from the stored copy at
 * the next save). These words live outside any document.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { SPELLING_DICTIONARY_STORAGE_KEY, dictionaryWord, useSpellingDictionaryStore } from './spellingDictionaryStore';
import { usePersistenceStore, saveDocumentToStorage } from './persistenceStore';
import { DOCUMENT_VERSION } from '../types/Document';
import type { DiagramDocument } from '../types/Document';

function stored(): unknown {
  return JSON.parse(localStorage.getItem(SPELLING_DICTIONARY_STORAGE_KEY) ?? 'null')?.state?.words;
}

beforeEach(() => {
  localStorage.clear();
  useSpellingDictionaryStore.setState({ words: [] });
});

describe('your dictionary', () => {
  it('adds a word once, ignoring case, and keeps it as typed', () => {
    const { addWord } = useSpellingDictionaryStore.getState();
    expect(addWord('DocuShark')).toBe(true);
    expect(addWord('docushark')).toBe(false);
    expect(addWord('  Yjs  ')).toBe(true);
    expect(useSpellingDictionaryStore.getState().words).toEqual(['DocuShark', 'Yjs']);
  });

  it('refuses what cannot be a word', () => {
    const { addWord } = useSpellingDictionaryStore.getState();
    expect(addWord('')).toBe(false);
    expect(addWord('   ')).toBe(false);
    expect(addWord('two words')).toBe(false);
    expect(addWord('x'.repeat(65))).toBe(false);
    expect(useSpellingDictionaryStore.getState().words).toEqual([]);
    expect(dictionaryWord('café')).toBe('café');
  });

  it('removes a word ignoring case', () => {
    const { addWord } = useSpellingDictionaryStore.getState();
    addWord('DocuShark');
    addWord('Yjs');
    useSpellingDictionaryStore.getState().removeWord('docushark');
    expect(useSpellingDictionaryStore.getState().words).toEqual(['Yjs']);
  });

  it('is stored under its own key', () => {
    useSpellingDictionaryStore.getState().addWord('DocuShark');
    expect(stored()).toEqual(['DocuShark']);
  });

  it('reads back what was stored, dropping anything that is not a word', async () => {
    localStorage.setItem(
      SPELLING_DICTIONARY_STORAGE_KEY,
      JSON.stringify({ state: { words: ['Yjs', 42, null, 'Tiptap'] }, version: 1 }),
    );
    await useSpellingDictionaryStore.persist.rehydrate();
    expect(useSpellingDictionaryStore.getState().words).toEqual(['Yjs', 'Tiptap']);
  });

  it('keeps an added word through reopening a document with pages', () => {
    const doc = {
      id: 'doc-dict',
      name: 'Dictionary',
      pages: { p1: { id: 'p1', name: 'Page 1', shapes: {}, shapeOrder: [], createdAt: 1, modifiedAt: 2 } },
      pageOrder: ['p1'],
      activePageId: 'p1',
      createdAt: 1,
      modifiedAt: 2,
      version: DOCUMENT_VERSION,
      richTextPages: {
        pageOrder: ['rt-1'],
        pages: { 'rt-1': { id: 'rt-1', name: 'Notes', content: '<p>docushark</p>', order: 0, createdAt: 1, modifiedAt: 2 } },
        activePageId: 'rt-1',
      },
    } as DiagramDocument;
    saveDocumentToStorage(doc);
    expect(usePersistenceStore.getState().loadDocument(doc.id)).toBe(true);
    useSpellingDictionaryStore.getState().addWord('docushark');
    usePersistenceStore.getState().saveDocument();
    expect(usePersistenceStore.getState().loadDocument(doc.id)).toBe(true);

    expect(useSpellingDictionaryStore.getState().words).toEqual(['docushark']);
    expect(stored()).toEqual(['docushark']);
  });
});
