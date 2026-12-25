/**
 * The format catalogue (DSK-255): one declaration per formatting tool, read by
 * Home, the selection bubble, the phone's bar and the palette.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { Sparkles } from 'lucide-react';

vi.mock('@tiptap/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tiptap/react')>()),
  BubbleMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

import {
  BUBBLE_SECTIONS, FORMAT_CATALOGUE, HOME_FOLD_PRIORITY, HOME_GROUP_ORDER, PHONE_SECTIONS,
  bubbleEntries, homeGroupEntries, normalizeHomeOrder, phoneEntries, type FormatEntry,
} from './formatCatalogue';
import { setActiveProseEditor } from './activeProseEditor';
import { formatPaletteCommands } from './formatPalette';
import { getPaletteCommands } from '../engine/CommandRegistry';
import { useSessionStore } from '../store/sessionStore';
import { extensions } from './TiptapEditor';
import { TiptapEditorProvider } from './TiptapEditorContext';
import { DocumentEditorToolbar } from './DocumentEditorToolbar';
import { ProseSelectionBubble } from './ProseSelectionBubble';
import { MobileProseToolbar } from './mobile/MobileProseToolbar';

let editor: Editor | null = null;
let host: HTMLElement | null = null;

function makeEditor(content = '<p>Some text</p>'): Editor {
  host = document.createElement('div');
  document.body.appendChild(host);
  editor = new Editor({ element: host, extensions, content });
  return editor;
}

afterEach(() => {
  cleanup();
  setActiveProseEditor(null);
  useSessionStore.setState({ lastSurface: null });
  useSessionStore.getState().setRelaxedFocus('write');
  editor?.destroy();
  host?.remove();
  editor = null;
});

describe('the catalogue', () => {
  it('names each tool once, and fills every group and section', () => {
    const ids = FORMAT_CATALOGUE.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const group of HOME_GROUP_ORDER) expect(homeGroupEntries(group).length).toBeGreaterThan(0);
    for (const section of BUBBLE_SECTIONS) expect(bubbleEntries(section).length).toBeGreaterThan(0);
    for (const section of PHONE_SECTIONS) expect(phoneEntries(section).length).toBeGreaterThan(0);
  });

  it('folds the default order exactly as position did: priorities fall along it', () => {
    const priorities = HOME_GROUP_ORDER.map((group) => HOME_FOLD_PRIORITY[group]);
    expect([...priorities].sort((a, b) => b - a)).toEqual(priorities);
    expect(new Set(priorities).size).toBe(priorities.length);
  });
});

describe('a stored Home order', () => {
  it('is the default when there is none', () => {
    expect(normalizeHomeOrder(null)).toEqual([...HOME_GROUP_ORDER]);
  });

  it('keeps the groups it names in its order, dropping unknown and repeated ones', () => {
    expect(normalizeHomeOrder(['align', 'gone', 'style', 'align', ...HOME_GROUP_ORDER])).toEqual([
      'align', 'style', 'inline', 'blocks', 'link', 'colour', 'script', 'document',
    ]);
  });

  it('places a group it doesn’t know (one added since) after its default predecessor', () => {
    expect(normalizeHomeOrder(['align', 'style'])).toEqual([
      'align', 'document', 'style', 'inline', 'blocks', 'link', 'colour', 'script',
    ]);
  });
});

describe('one declaration (DSK-255 acceptance)', () => {
  it('puts a new tool on every surface it names', () => {
    const run = vi.fn();
    const tool: FormatEntry = {
      kind: 'button', id: 'sparkle', label: 'Sparkle', icon: Sparkles, shortcut: 'Mod+Shift+K',
      placements: { home: 'inline', bubble: 'marks', phone: 'marks', palette: true },
      run,
    };
    const catalogue = FORMAT_CATALOGUE as FormatEntry[];
    catalogue.push(tool);
    try {
      const ed = makeEditor();
      const home = render(
        <TiptapEditorProvider value={ed}>
          <DocumentEditorToolbar />
        </TiptapEditorProvider>,
      );
      expect(home.container.querySelector('[data-group="inline"] [aria-label="Sparkle"]')).not.toBeNull();
      home.unmount();

      const bubble = render(
        <TiptapEditorProvider value={ed}>
          <ProseSelectionBubble />
        </TiptapEditorProvider>,
      );
      expect(document.querySelector('.prose-bubble [aria-label="Sparkle"]')).not.toBeNull();
      bubble.unmount();

      render(
        <TiptapEditorProvider value={ed}>
          <MobileProseToolbar />
        </TiptapEditorProvider>,
      );
      act(() => {
        ed.commands.setTextSelection(2);
      });
      expect(document.querySelector('[aria-label="Quick formatting"] [aria-label="Sparkle"]')).not.toBeNull();

      expect(formatPaletteCommands().map((command) => command.label)).toContain('Sparkle');
    } finally {
      catalogue.splice(catalogue.indexOf(tool), 1);
    }
  });
});

describe('the palette', () => {
  const command = (id: string) => formatPaletteCommands().find((c) => c.id === id)!;

  it('declares every tool an edit, so the registry keeps it off a read-only document', () => {
    expect(formatPaletteCommands().filter((c) => c.edits !== true)).toEqual([]);
  });

  it('offers the tools marked for it, with their shortcut shown and alignment named for text', () => {
    const labels = formatPaletteCommands().map((c) => c.label);
    expect(labels).toEqual(expect.arrayContaining(['Bold', 'Heading 1', 'Bullet list', 'Align text left', 'Justify text']));
    expect(labels).not.toContain('Link');
    expect(command('format.bold').shortcut).toBe('Ctrl+B');
  });

  it('runs on the prose editor in use, and not without one or from the canvas', () => {
    expect(command('format.bold').canExecute!()).toBe(false);
    const ed = makeEditor();
    setActiveProseEditor(ed);
    ed.commands.setTextSelection({ from: 1, to: 5 });
    expect(command('format.bold').canExecute!()).toBe(true);
    // The registry offers them too, through its source.
    expect(getPaletteCommands().some((c) => c.id === 'format.bold')).toBe(true);

    command('format.bold').execute();
    expect(ed.getHTML()).toContain('<strong>Some</strong>');

    // Writing and canvas both on screen: the one last worked in decides.
    useSessionStore.getState().setRelaxedFocus('split');
    useSessionStore.setState({ lastSurface: 'canvas' });
    expect(command('format.bold').canExecute!()).toBe(false);
  });

  it('never acts on prose that isn’t on screen, before any click as after', () => {
    const ed = makeEditor();
    setActiveProseEditor(ed);
    useSessionStore.getState().setRelaxedFocus('diagram');
    useSessionStore.setState({ lastSurface: null });
    expect(command('format.bold').canExecute!()).toBe(false);
    useSessionStore.setState({ lastSurface: 'prose' });
    expect(command('format.bold').canExecute!()).toBe(false);
  });

  it('does nothing on a read-only editor', () => {
    const ed = makeEditor();
    ed.setEditable(false);
    setActiveProseEditor(ed);
    expect(command('format.italic').canExecute!()).toBe(false);
  });
});
