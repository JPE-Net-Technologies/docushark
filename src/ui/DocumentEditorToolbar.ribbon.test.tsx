/**
 * The ribbon's row (DSK-200) and its contextual tabs (DSK-27): undo and redo
 * first; Table and Image only while the selection is in their context, never
 * chosen for you.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act, within } from '@testing-library/react';

const h = vi.hoisted(() => ({
  inTable: false,
  headingLevel: null as number | null,
  image: null as null | { inGallery: boolean; canLeft: boolean; canRight: boolean },
  canUndo: true,
  canRedo: false,
  undo: vi.fn(),
  redo: vi.fn(),
  removeSelectedImage: vi.fn(),
  moveGalleryImage: vi.fn(),
  listeners: new Map<string, () => void>(),
}));

vi.mock('../store/documentRegistry', () => ({ useActiveDocReadOnly: () => false, useActiveDocMovingToTrash: () => false }));
vi.mock('./TiptapEditorContext', () => ({
  useTiptapEditor: () => ({
    isActive: (name: unknown, attrs?: { level?: number }) =>
      (name === 'table' && h.inTable) || (name === 'heading' && attrs?.level === h.headingLevel),
    on: (event: string, handler: () => void) => h.listeners.set(event, handler),
    off: vi.fn(),
    can: () => ({ chain: () => ({ focus: () => ({ run: () => true }) }) }),
    getAttributes: () => ({}),
    state: { selection: {} },
    commands: { removeSelectedImage: h.removeSelectedImage, moveGalleryImage: h.moveGalleryImage },
  }),
}));
vi.mock('./proseImageActions', () => ({
  selectedImage: () => h.image,
  replaceSelectedImageWithFile: vi.fn(),
}));
vi.mock('./editorCommands', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./editorCommands')>()),
  undo: h.undo,
  redo: h.redo,
  canUndo: () => h.canUndo,
  canRedo: () => h.canRedo,
}));

import { DocumentEditorToolbar, HOME_GROUP_ORDER } from './DocumentEditorToolbar';
import { SLASH_COMMANDS } from '../tiptap/slashCommands';

/** The editor changed: the ribbon re-reads it on each transaction. */
const editorChanged = () => act(() => h.listeners.get('transaction')?.());
const tab = (name: string) => screen.queryByRole('tab', { name });
const selected = () => screen.getAllByRole('tab').find((t) => t.getAttribute('aria-selected') === 'true')?.textContent;

beforeEach(() => {
  h.inTable = false;
  h.headingLevel = null;
  h.image = null;
  h.canUndo = true;
  h.canRedo = false;
  h.listeners.clear();
  vi.clearAllMocks();
});

afterEach(cleanup);

describe('the Home tab', () => {
  it('lays its groups out in the one declared order, most used first', () => {
    render(<DocumentEditorToolbar />);
    const groups = screen.getByRole('tabpanel').querySelectorAll<HTMLElement>('.document-editor-toolbar-group');
    expect([...groups].map((group) => group.dataset['group'])).toEqual([...HOME_GROUP_ORDER]);
  });

  it('shows the text style as a short "Text" or "H2", named in full for screen readers', () => {
    render(<DocumentEditorToolbar />);
    const style = screen.getByRole('button', { name: 'Text style: Text' });
    expect(style.textContent).toBe('Text');
    h.headingLevel = 2;
    editorChanged();
    expect(screen.getByRole('button', { name: 'Text style: Heading 2' }).textContent).toBe('H2');
  });
});

describe('the Document menu on Home', () => {
  it('comes last, so in a narrow panel it folds into More tools before any formatting', () => {
    render(<DocumentEditorToolbar />);
    const groups = screen.getByRole('tabpanel').querySelectorAll<HTMLElement>('.document-editor-toolbar-group');
    const last = groups[groups.length - 1]!;
    expect(within(last).getByRole('button', { name: /^Document settings/ })).toBeTruthy();
    expect(within(last).queryAllByRole('button')).toHaveLength(1);
  });

  it('leaves the text style beside the formatting, not a font box', () => {
    render(<DocumentEditorToolbar />);
    const groups = screen.getByRole('tabpanel').querySelectorAll<HTMLElement>('.document-editor-toolbar-group');
    expect(within(groups[1]!).getByRole('button', { name: 'Bold' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Document font' })).toBeNull();
  });
});

describe('the ribbon (DSK-200, DSK-27)', () => {
  it('starts with undo and redo, each enabled only when it can run', () => {
    render(<DocumentEditorToolbar />);
    const undo = screen.getByRole<HTMLButtonElement>('button', { name: 'Undo' });
    const redo = screen.getByRole<HTMLButtonElement>('button', { name: 'Redo' });
    expect(undo.disabled).toBe(false);
    expect(redo.disabled).toBe(true);
    fireEvent.click(undo);
    expect(h.undo).toHaveBeenCalledTimes(1);

    h.canRedo = true;
    editorChanged();
    fireEvent.click(redo);
    expect(h.redo).toHaveBeenCalledTimes(1);
  });

  it('shows the Table tab only in a table, without switching to it', () => {
    render(<DocumentEditorToolbar />);
    expect(tab('Table')).toBeNull();
    h.inTable = true;
    editorChanged();
    expect(tab('Table')).not.toBeNull();
    expect(selected()).toBe('Home');
  });

  it('goes back to the tab you were on when the selection leaves, and stays there', () => {
    render(<DocumentEditorToolbar />);
    fireEvent.click(tab('Insert')!);
    h.inTable = true;
    editorChanged();
    fireEvent.click(tab('Table')!);
    expect(selected()).toBe('Table');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Delete table' }).disabled).toBe(false);

    h.inTable = false;
    editorChanged();
    expect(tab('Table')).toBeNull();
    expect(selected()).toBe('Insert');

    // Back in a table later: its tab returns, but you stay where you were.
    h.inTable = true;
    editorChanged();
    expect(tab('Table')).not.toBeNull();
    expect(selected()).toBe('Insert');
  });

  it('offers the image actions while an image is selected', () => {
    h.image = { inGallery: true, canLeft: false, canRight: true };
    render(<DocumentEditorToolbar />);
    expect(selected()).toBe('Home');
    fireEvent.click(tab('Image')!);
    screen.getByRole('button', { name: 'Replace image' });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Move image left' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Move image right' }));
    expect(h.moveGalleryImage).toHaveBeenCalledWith(1);
    fireEvent.click(screen.getByRole('button', { name: 'Remove image' }));
    expect(h.removeSelectedImage).toHaveBeenCalledTimes(1);
  });

  it('offers on Insert everything "/" inserts, code included', () => {
    render(<DocumentEditorToolbar />);
    // Home keeps the formatting toggles; code moved to Insert.
    expect(screen.queryByRole('button', { name: 'Inline code' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Insert code block' })).toBeNull();

    fireEvent.click(tab('Insert')!);
    const panel = screen.getByRole('tabpanel');
    const offered = [...panel.querySelectorAll('[data-slash-id]')].map((item) => item.getAttribute('data-slash-id'));
    const inserts = SLASH_COMMANDS.filter((command) => command.place === 'insert').map((command) => command.id);
    expect(offered).toEqual(inserts);
    within(panel).getByRole('button', { name: 'Inline code' });
    within(panel).getByRole('button', { name: 'Insert code block' });
  });

  it("explains each less familiar insert in its tooltip, from the registry's description (DSK-217)", () => {
    render(<DocumentEditorToolbar />);
    fireEvent.click(tab('Insert')!);
    const panel = screen.getByRole('tabpanel');
    const described = SLASH_COMMANDS.filter((command) => command.place === 'insert' && command.description);
    expect(described.length).toBeGreaterThan(0);
    for (const command of described) {
      const control = panel.querySelector(`[data-slash-id="${command.id}"] [data-tip]`);
      expect(control?.getAttribute('data-tip-description')).toBe(command.description);
    }
  });

  it('ends the row with Find', () => {
    render(<DocumentEditorToolbar />);
    const buttons = within(screen.getByRole('tablist').parentElement!).getAllByRole('button');
    expect(buttons[buttons.length - 1]!.getAttribute('aria-label')).toBe('Find and replace');
  });
});

describe('the wrap layout (DSK-275)', () => {
  it('keeps every control in the flow, with no More tools, where the desktop folds them', () => {
    render(<DocumentEditorToolbar layout="wrap" />);
    expect(screen.queryByRole('button', { name: /^More tools/ })).toBeNull();
    expect(document.querySelector('.document-editor-toolbar--wrap')).not.toBeNull();
    cleanup();
    render(<DocumentEditorToolbar />);
    expect(screen.getByRole('button', { name: /^More tools/ })).toBeTruthy();
    expect(document.querySelector('.document-editor-toolbar--wrap')).toBeNull();
  });
});

