/**
 * Settings → Appearance → Your dictionary (DSK-92): the words "Add to
 * dictionary" collects can be seen, added and removed. Shown with the
 * built-in (Custom) checker, the only one that reads them.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { AppearanceSettings } from './AppearanceSettings';
import { useSpellingDictionaryStore } from '../../store/spellingDictionaryStore';
import { useUIPreferencesStore, type SpellcheckMode } from '../../store/uiPreferencesStore';

function setMode(spellcheck: SpellcheckMode) {
  useUIPreferencesStore.setState((s) => ({ appearancePrefs: { ...s.appearancePrefs, spellcheck } }));
}

const field = () => screen.getByRole('textbox', { name: 'Word to add to your dictionary' });
const list = () => screen.getByRole('list', { name: 'Your dictionary' });

function add(word: string) {
  fireEvent.change(field(), { target: { value: word } });
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
}

beforeEach(() => {
  localStorage.clear();
  useSpellingDictionaryStore.setState({ words: [] });
  setMode('custom');
});

describe('Your dictionary', () => {
  it('appears with the built-in checker only', () => {
    const { unmount } = render(<AppearanceSettings />);
    expect(screen.getByText('Your dictionary')).toBeTruthy();
    unmount();
    setMode('system');
    render(<AppearanceSettings />);
    expect(screen.queryByText('Your dictionary')).toBeNull();
  });

  it('lists the words, sorted, with a count', () => {
    useSpellingDictionaryStore.setState({ words: ['Yjs', 'docushark', 'Tiptap'] });
    render(<AppearanceSettings />);
    const items = within(list()).getAllByRole('listitem').map((li) => li.textContent);
    expect(items).toEqual(['docushark', 'Tiptap', 'Yjs']);
    expect(screen.getByText('3 words')).toBeTruthy();
  });

  it('says how to fill it when empty', () => {
    render(<AppearanceSettings />);
    expect(screen.getByText(/No words yet/)).toBeTruthy();
    expect(screen.getByText('0 words')).toBeTruthy();
  });

  it('adds a word and clears the field', () => {
    render(<AppearanceSettings />);
    add('DocuShark');
    expect(useSpellingDictionaryStore.getState().words).toEqual(['DocuShark']);
    expect(within(list()).getByText('DocuShark')).toBeTruthy();
    expect((field() as HTMLInputElement).value).toBe('');
    expect(screen.getByText('1 word')).toBeTruthy();
  });

  it('says why a word was not added', () => {
    useSpellingDictionaryStore.setState({ words: ['DocuShark'] });
    render(<AppearanceSettings />);
    add('docushark');
    expect(screen.getByRole('status').textContent).toMatch(/already in your dictionary/);
    add('two words');
    expect(screen.getByRole('status').textContent).toMatch(/one word at a time/);
    expect(useSpellingDictionaryStore.getState().words).toEqual(['DocuShark']);
  });

  it('removes a word with its button', () => {
    useSpellingDictionaryStore.setState({ words: ['DocuShark', 'Yjs'] });
    render(<AppearanceSettings />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove DocuShark' }));
    expect(useSpellingDictionaryStore.getState().words).toEqual(['Yjs']);
    expect(within(list()).queryByText('DocuShark')).toBeNull();
  });
});
