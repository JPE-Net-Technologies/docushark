/**
 * The command palette finds pages and documents as well as commands
 * (DSK-263): each from a result source, shown once you type, the better match
 * first. Closing it gives focus back to what had it (DSK-299).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';

vi.mock('../services/openDocument', () => ({ openDocumentById: vi.fn(async () => {}) }));

import { CommandPalette, RECENT_SECTION } from './CommandPalette';
import { openDocumentById } from '../services/openDocument';
import {
  dispatchKey,
  getRecentCommandIds,
  recordRecent,
  registerCommandSource,
  unregisterCommandSource,
  type Command,
} from '../engine/CommandRegistry';
import { registerCanvasFocus } from './layout/focusRegions';
import { registerResultSource } from './palette/resultSources';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { usePageStore } from '../store/pageStore';
import { useDocumentStore } from '../store/documentStore';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useSessionStore } from '../store/sessionStore';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import type { DocumentRegistryEntry } from '../types/DocumentRegistry';

const sections = () => Array.from(document.querySelectorAll('.command-palette-section')).map((s) => s.textContent);
const labels = () => Array.from(document.querySelectorAll('.command-palette-item-label')).map((s) => s.textContent);
const field = () => screen.getByPlaceholderText('Search commands, pages and documents…');
const type = (text: string) => fireEvent.change(field(), { target: { value: text } });
const press = (key: string) => fireEvent.keyDown(field(), { key });
const options = () => Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
const selectedLabel = () =>
  document.querySelector('[role="option"][aria-selected="true"] .command-palette-item-label')?.textContent;

/** A command contributed for one test; `unregisterCommandSource('test-palette')` removes it. */
function contribute(...commands: Array<Partial<Command> & { id: string; label: string }>): void {
  registerCommandSource('test-palette', () =>
    commands.map((c) => ({ category: 'Editing' as const, execute: () => {}, ...c })),
  );
}

/**
 * The palette as the app mounts it, with a stand-in for the canvas: a focusable
 * element whose Ctrl+K opens the palette, as the registry's binding does.
 * `opener` is a button that opens it without taking focus.
 */
function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <div
        data-testid="canvas"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'k' && e.ctrlKey) setOpen(true);
        }}
      />
      <button data-testid="elsewhere">Elsewhere</button>
      <button data-testid="opener" onClick={() => setOpen(true)}>
        Open
      </button>
      <CommandPalette isOpen={open} onClose={() => setOpen(false)} />
    </>
  );
}

/**
 * Hold animation frames until `flushFrames`, as a browser does: the palette
 * runs a command a frame after closing, and React commits the close before
 * then. The suite's default runs frames at once, before the close commits.
 */
function holdFrames(): () => void {
  const frames: FrameRequestCallback[] = [];
  vi.mocked(window.requestAnimationFrame).mockImplementation((cb) => {
    frames.push(cb);
    return frames.length;
  });
  return () =>
    act(() => {
      while (frames.length > 0) frames.shift()!(0);
    });
}

/** Focus the stand-in canvas and open the palette from it with Ctrl+K. */
function openFromCanvas(): HTMLElement {
  const canvas = screen.getByTestId('canvas');
  canvas.focus();
  fireEvent.keyDown(canvas, { key: 'k', ctrlKey: true });
  return canvas;
}

let zebra = '';

beforeEach(() => {
  // jsdom doesn't lay out, so it has no scrollIntoView.
  Element.prototype.scrollIntoView = vi.fn();
  // run() defers to the next frame, so the palette closes first.
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
    cb(0);
    return 0;
  });
  useUIPreferencesStore.getState().setDefaultLayout('relaxed');
  useSessionStore.getState().setRelaxedFocus('write');
  useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null });
  useRichTextPagesStore.getState().createPage('Prose', undefined, 'p1');
  useRichTextPagesStore.getState().createPage('Zebra notes', undefined, 'p2');
  useRichTextPagesStore.getState().setActivePage('p1');
  usePageStore.getState().reset();
  useDocumentStore.getState().clear();
  usePageStore.getState().createPage('Canvas');
  zebra = usePageStore.getState().createPage('Zebra flow');
  useDocumentRegistry.setState({
    activeDocumentId: 'doc-open',
    entries: {
      'doc-open': { record: { id: 'doc-open', name: 'Zebra open', type: 'local' }, isLoading: false } as unknown as DocumentRegistryEntry,
      'doc-2': { record: { id: 'doc-2', name: 'Zebra archive', type: 'local' }, isLoading: false } as unknown as DocumentRegistryEntry,
    },
  });
});

afterEach(() => {
  cleanup();
  unregisterCommandSource('test-palette');
  vi.restoreAllMocks();
});

describe('the command palette', () => {
  it('shows commands alone until you type, under their categories', () => {
    render(<CommandPalette isOpen onClose={() => {}} />);
    expect(labels()).not.toContain('Zebra notes');
    expect(sections().length).toBeGreaterThan(0);
    for (const section of sections()) {
      expect([RECENT_SECTION, 'Tools', 'Navigation', 'Editing', 'File', 'Share', 'View']).toContain(section);
    }
  });

  it('puts commands you ran under Recent, first, and not again under their category', () => {
    contribute({ id: 'test.recent', label: 'Tidy the margins' });
    recordRecent('test.recent');
    render(<CommandPalette isOpen onClose={() => {}} />);
    expect(sections()[0]).toBe(RECENT_SECTION);
    expect(labels()[0]).toBe('Tidy the margins');
    expect(labels().filter((label) => label === 'Tidy the margins')).toHaveLength(1);
  });

  it('finds the open document’s pages, writing and diagrams, then other documents', () => {
    render(<CommandPalette isOpen onClose={() => {}} />);
    type('zebra');
    expect(sections()).toEqual(['Pages', 'Documents']);
    expect(labels()).toEqual(['Zebra notes', 'Zebra flow', 'Zebra archive']);
  });

  it('opens a page in the view it needs', () => {
    const onClose = vi.fn();
    render(<CommandPalette isOpen onClose={onClose} />);
    type('zebra flow');
    fireEvent.keyDown(screen.getByPlaceholderText('Search commands, pages and documents…'), { key: 'Enter' });
    expect(onClose).toHaveBeenCalled();
    expect(usePageStore.getState().activePageId).toBe(zebra);
    expect(useSessionStore.getState().relaxedFocus).toBe('diagram');
  });

  it('opens a document from its result', () => {
    render(<CommandPalette isOpen onClose={() => {}} />);
    type('zebra arch');
    // The bold letters split the label's text, so find the row by its whole text.
    fireEvent.click(options().find((o) => o.textContent?.includes('Zebra archive'))!);
    expect(openDocumentById).toHaveBeenCalledWith('doc-2');
  });

  it('puts a run whose name contains the query before one that only spells it', () => {
    const remove = registerResultSource({
      id: 'test-letters',
      section: 'Letters',
      rank: 1,
      limit: 5,
      search: () => [{ id: 'x', label: 'Zone of every bright apple', icon: null, strength: 1, score: 50, run: () => {} }],
    });
    act(() => {
      render(<CommandPalette isOpen onClose={() => {}} />);
    });
    type('zebra');
    // "Letters" ranks before Pages, but its only match spells z-e-b-r-a.
    expect(sections()).toEqual(['Pages', 'Documents', 'Letters']);
    remove();
  });

  it('leaves itself out, and leaves commands run by their keys out of Recent', () => {
    // Ctrl+K, as the app's key handler hears it.
    dispatchKey(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, cancelable: true }), 'global');
    expect(getRecentCommandIds()).not.toContain('view.commandPalette');
    render(<CommandPalette isOpen onClose={() => {}} />);
    expect(labels()).not.toContain('Command palette');
  });

  it('finds a command by its words in any order', () => {
    contribute({ id: 'test.align', label: 'Align shapes to the grid' });
    render(<CommandPalette isOpen onClose={() => {}} />);
    type('grid align');
    expect(labels()).toContain('Align shapes to the grid');
    type('grid zebra');
    expect(labels()).not.toContain('Align shapes to the grid');
  });

  it('draws the letters that matched in bold', () => {
    contribute({ id: 'test.align', label: 'Align shapes to the grid' });
    render(<CommandPalette isOpen onClose={() => {}} />);
    type('zebra');
    const first = options()[0]!;
    expect(Array.from(first.querySelectorAll('.command-palette-match')).map((m) => m.textContent)).toEqual(['Zebra']);
    type('grid align');
    const align = options().find((o) => o.textContent?.includes('Align shapes to the grid'))!;
    expect(Array.from(align.querySelectorAll('.command-palette-match')).map((m) => m.textContent)).toEqual([
      'Align',
      'grid',
    ]);
  });

  it('never draws a matched space in bold', () => {
    render(<CommandPalette isOpen onClose={() => {}} />);
    // z, b, the space, n, t: letters in order through "Zebra notes".
    type('zb nt');
    const notes = options().find((o) => o.textContent?.includes('Zebra notes'))!;
    expect(Array.from(notes.querySelectorAll('.command-palette-match')).map((m) => m.textContent)).toEqual([
      'Z',
      'b',
      'n',
      't',
    ]);
  });

  it('lets a word of one or two letters count only as written', () => {
    contribute({ id: 'test.align', label: 'Align shapes to the grid' }, { id: 'test.zoom', label: 'Zoom out' });
    render(<CommandPalette isOpen onClose={() => {}} />);
    type('to grid');
    expect(labels()).toContain('Align shapes to the grid');
    type('out zo');
    expect(labels()).toContain('Zoom out');
    // "zt" is in "Zoom out" only as letters in order, z…t: that doesn't count.
    type('out zt');
    expect(labels()).not.toContain('Zoom out');
  });

  it('leaves Enter to an input method while it composes', () => {
    const onClose = vi.fn();
    render(<CommandPalette isOpen onClose={onClose} />);
    type('zebra');
    fireEvent.keyDown(field(), { key: 'Enter', isComposing: true });
    fireEvent.keyDown(field(), { key: 'Escape', isComposing: true });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('says what found nothing', () => {
    render(<CommandPalette isOpen onClose={() => {}} />);
    type('qqqzzzxx');
    expect(options()).toHaveLength(0);
    expect(screen.getByRole('status').textContent).toContain('“qqqzzzxx”');
  });

  it('wraps the arrow keys at either end', () => {
    render(<CommandPalette isOpen onClose={() => {}} />);
    type('zebra');
    expect(selectedLabel()).toBe('Zebra notes');
    press('ArrowUp');
    expect(selectedLabel()).toBe('Zebra archive');
    press('ArrowDown');
    expect(selectedLabel()).toBe('Zebra notes');
  });

  it('names the selected row to assistive tech, from the search field', () => {
    render(<CommandPalette isOpen onClose={() => {}} />);
    type('zebra');
    press('ArrowDown');
    const selected = document.querySelector('[role="option"][aria-selected="true"]')!;
    expect(field().getAttribute('role')).toBe('combobox');
    expect(field().getAttribute('aria-activedescendant')).toBe(selected.id);
    expect(document.getElementById(field().getAttribute('aria-controls')!)?.getAttribute('role')).toBe('listbox');
  });

  it('moves the selection with the pointer only when the pointer moves', () => {
    render(<CommandPalette isOpen onClose={() => {}} />);
    type('zebra');
    const third = options()[2]!;
    // The list scrolling under a resting pointer fires mouseenter, not mousemove.
    fireEvent.mouseEnter(third);
    expect(selectedLabel()).toBe('Zebra notes');
    fireEvent.mouseMove(third);
    expect(selectedLabel()).toBe('Zebra archive');
  });

  it('keeps focus in the search field: pressing a row and Tab both stay', () => {
    render(<CommandPalette isOpen onClose={() => {}} />);
    type('zebra');
    // fireEvent returns false when the default (moving focus) was prevented.
    expect(fireEvent.mouseDown(options()[0]!)).toBe(false);
    expect(fireEvent.keyDown(field(), { key: 'Tab' })).toBe(false);
  });
});

describe('focus after the palette closes (DSK-299)', () => {
  it('goes back to the canvas after Escape', () => {
    render(<Harness />);
    const canvas = openFromCanvas();
    expect(document.activeElement).toBe(field());
    press('Escape');
    expect(document.activeElement).toBe(canvas);
  });

  it('has the search field focused as it opens, so the next key lands there', () => {
    holdFrames();
    render(<Harness />);
    openFromCanvas();
    // No frame has run: a key pressed now must not reach the canvas.
    expect(document.activeElement).toBe(field());
  });

  it('goes back to the canvas after a click outside the palette', () => {
    render(<Harness />);
    const canvas = openFromCanvas();
    // A browser blurs the field when the press lands on the overlay, before the click.
    field().blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.click(document.querySelector('.command-palette-overlay')!);
    expect(document.querySelector('.command-palette')).toBeNull();
    expect(document.activeElement).toBe(canvas);
  });

  it('is back on the canvas before the command you chose runs', () => {
    let focusedWhenRun: Element | null = null;
    contribute({ id: 'test.run', label: 'Straighten every connector', execute: () => (focusedWhenRun = document.activeElement) });
    const flushFrames = holdFrames();
    render(<Harness />);
    const canvas = openFromCanvas();
    flushFrames();
    type('straighten every');
    press('Enter');
    expect(focusedWhenRun).toBeNull();
    flushFrames();
    expect(focusedWhenRun).toBe(canvas);
    expect(document.activeElement).toBe(canvas);
  });

  it('stays where a command puts it', () => {
    contribute({
      id: 'test.move',
      label: 'Jump somewhere else',
      execute: () => screen.getByTestId('elsewhere').focus(),
    });
    const flushFrames = holdFrames();
    render(<Harness />);
    openFromCanvas();
    flushFrames();
    type('jump somewhere');
    press('Enter');
    flushFrames();
    expect(document.activeElement).toBe(screen.getByTestId('elsewhere'));
  });

  it('goes to the canvas when nothing had focus before', () => {
    const region = document.createElement('div');
    region.dataset['focusRegion'] = 'canvas';
    // jsdom lays nothing out; a region on screen has boxes.
    region.getClientRects = () => [{}] as unknown as DOMRectList;
    document.body.appendChild(region);
    render(<Harness />);
    const canvas = screen.getByTestId('canvas');
    const unregister = registerCanvasFocus(() => canvas.focus());
    fireEvent.click(screen.getByTestId('opener'));
    expect(document.activeElement).toBe(field());
    press('Escape');
    expect(document.activeElement).toBe(canvas);
    unregister();
    region.remove();
  });
});
