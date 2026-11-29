/**
 * An open editor follows your dictionary (DSK-92): a word added or removed
 * anywhere (Settings, or another editor) updates the underlines here at once.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, cleanup, screen, act } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { useSpellingDictionaryStore } from '../store/spellingDictionaryStore';

vi.mock('../services/SpellcheckService', async () => {
  const { useSpellingDictionaryStore: dictionary } = await import('../store/spellingDictionaryStore');
  return {
    SpellcheckService: {
      prepare: vi.fn(() => Promise.resolve(null)),
      isReady: () => true,
      isMisspelled: (w: string) => w === 'mispeled' && !dictionary.getState().words.includes('mispeled'),
      suggest: () => [],
      setDocumentWords: vi.fn(),
    },
  };
});

import { extensions } from './TiptapEditor';
import { useProseEditorChrome } from './useProseEditorChrome';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';

let editor: Editor | null = null;

beforeEach(() => {
  localStorage.clear();
  useSpellingDictionaryStore.setState({ words: [] });
  useUIPreferencesStore.setState((s) => ({ appearancePrefs: { ...s.appearancePrefs, spellcheck: 'custom' as const } }));
});

afterEach(() => {
  cleanup();
  editor?.destroy();
  editor = null;
});

function ChromeHarness({ ed }: { ed: Editor }) {
  const { onContextMenu, overlay } = useProseEditorChrome(ed);
  return (
    <div data-testid="prose-host" onContextMenu={onContextMenu}>
      {overlay}
    </div>
  );
}

const flush = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

describe('an open editor and your dictionary', () => {
  it('drops an underline when the word is added elsewhere, and restores it when removed', async () => {
    const element = document.createElement('div');
    const ed = new Editor({ element, extensions, content: '<p>one mispeled word</p>' });
    editor = ed;
    render(<ChromeHarness ed={ed} />);
    screen.getByTestId('prose-host').appendChild(element);
    await flush();
    const squiggles = () => ed.view.dom.querySelectorAll('.spellcheck-error').length;
    expect(squiggles()).toBe(1);

    // As Settings does: straight to the store, not through this editor.
    act(() => {
      useSpellingDictionaryStore.getState().addWord('mispeled');
    });
    await flush();
    expect(squiggles()).toBe(0);

    act(() => {
      useSpellingDictionaryStore.getState().removeWord('mispeled');
    });
    await flush();
    expect(squiggles()).toBe(1);
  });
});
