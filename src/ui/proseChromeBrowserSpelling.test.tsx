/**
 * The browser's own spelling suggestions stay reachable (DSK-92).
 *
 * The web app now uses the browser's spell-checker by default, and only the
 * browser's own context menu holds its suggestions; the app's menu replaces
 * that menu on a right-click. So Shift+right-click gives the browser its menu,
 * and with System spellcheck the app's menu says so when a word is
 * right-clicked. Each case has a control, so removing a gate fails a test.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, fireEvent, cleanup, screen, act } from '@testing-library/react';
import { Editor } from '@tiptap/core';

vi.mock('../services/SpellcheckService', () => ({
  SpellcheckService: {
    prepare: vi.fn(() => Promise.resolve(null)),
    isReady: () => true,
    isMisspelled: (w: string) => w.toLowerCase() === 'mispeled',
    suggest: () => ['misspelled'],
    setDocumentWords: vi.fn(),
  },
}));

import { extensions } from './TiptapEditor';
import { useProseEditorChrome } from './useProseEditorChrome';
import { useUIPreferencesStore, type SpellcheckMode } from '../store/uiPreferencesStore';

let editor: Editor | null = null;

function setMode(spellcheck: SpellcheckMode) {
  useUIPreferencesStore.setState((s) => ({ appearancePrefs: { ...s.appearancePrefs, spellcheck } }));
}

beforeEach(() => setMode('custom'));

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

/**
 * A real editor inside the chrome's container. `pointAt` stands in for
 * ProseMirror's hit-testing, which needs layout that jsdom lacks.
 */
async function mount(content: string, pointAt?: number): Promise<Editor> {
  const element = document.createElement('div');
  const ed = new Editor({ element, extensions, content });
  editor = ed;
  if (pointAt !== undefined) ed.view.posAtCoords = () => ({ pos: pointAt, inside: -1 });
  render(<ChromeHarness ed={ed} />);
  screen.getByTestId('prose-host').appendChild(element);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return ed;
}

/** Right-click `target`; true when the browser keeps its own menu. */
function rightClick(target: Element, init: MouseEventInit = {}): boolean {
  let notPrevented = true;
  act(() => {
    notPrevented = fireEvent.contextMenu(target, { clientX: 10, clientY: 10, ...init });
  });
  return notPrevented;
}

const appMenu = () => screen.queryByText('Paste without formatting');
const note = () => screen.queryByText('Browser spelling suggestions');

describe('Shift+right-click', () => {
  it("leaves the browser's own menu alone", async () => {
    const ed = await mount('<p>one mispeled word</p>');
    const word = ed.view.dom.querySelector('.spellcheck-error')!;
    expect(rightClick(word, { shiftKey: true })).toBe(true);
    expect(appMenu()).toBeNull();
  });

  it("Shift+F10 still opens the app's menu: the keyboard holds Shift too", async () => {
    const ed = await mount('<p>one mispeled word</p>');
    act(() => {
      fireEvent.keyDown(ed.view.dom, { key: 'F10', shiftKey: true });
    });
    expect(rightClick(ed.view.dom.querySelector('p')!, { shiftKey: true })).toBe(false);
    expect(appMenu()).not.toBeNull();
  });

  it("a keyboard-raised menu with no position opens the app's menu", async () => {
    const ed = await mount('<p>one mispeled word</p>');
    expect(rightClick(ed.view.dom.querySelector('p')!, { shiftKey: true, clientX: 0, clientY: 0 })).toBe(false);
    expect(appMenu()).not.toBeNull();
  });

  it("a plain right-click opens the app's menu (control)", async () => {
    const ed = await mount('<p>one mispeled word</p>');
    const word = ed.view.dom.querySelector('.spellcheck-error')!;
    expect(rightClick(word)).toBe(false);
    expect(appMenu()).not.toBeNull();
    // With the built-in checker the word's own fixes head the menu.
    expect(screen.getByText('misspelled')).toBeTruthy();
  });
});

describe("with System spellcheck, the app's menu points to the browser's suggestions", () => {
  it('on a word', async () => {
    setMode('system');
    // Position 3 sits inside "one".
    const ed = await mount('<p>one two</p>', 3);
    rightClick(ed.view.dom.querySelector('p')!);
    expect(note()).not.toBeNull();
    expect(screen.getByText('Shift+right-click')).toBeTruthy();
  });

  it('not off a word', async () => {
    setMode('system');
    // Position 10 is inside the empty second paragraph.
    const ed = await mount('<p>one two</p><p></p>', 10);
    rightClick(ed.view.dom.querySelectorAll('p')[1]!);
    expect(appMenu()).not.toBeNull();
    expect(note()).toBeNull();
  });

  it('not on a link, whose own actions lead', async () => {
    setMode('system');
    const ed = await mount('<p><a href="https://example.com">site</a> text</p>', 3);
    rightClick(ed.view.dom.querySelector('a')!);
    expect(screen.getByText('Open link')).toBeTruthy();
    expect(note()).toBeNull();
  });

  it('not with the built-in checker, which has its own suggestions (control)', async () => {
    const ed = await mount('<p>one two</p>', 3);
    rightClick(ed.view.dom.querySelector('p')!);
    expect(appMenu()).not.toBeNull();
    expect(note()).toBeNull();
  });
});
