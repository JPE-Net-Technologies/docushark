/**
 * Choosing a diagram for the writing (DSK-206), from "/", the ribbon's Insert
 * tab or the right-click menu.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import type { Editor } from '@tiptap/core';
import type { ExportOptions } from '../utils/exportUtils';

const h = vi.hoisted(() => ({ draw: vi.fn<(data: unknown, options: ExportOptions) => Promise<Blob>>(async () => new Blob(['png'])) }));
vi.mock('../utils/exportUtils', async (original) => ({
  ...(await original<typeof import('../utils/exportUtils')>()),
  exportToPng: h.draw,
}));
vi.mock('../paper/usePaperMode', async (original) => ({
  ...(await original<typeof import('../paper/usePaperMode')>()),
  usePaperModeActive: () => true,
}));

import '../shapes/Rectangle';
import '../shapes/Group';
import { useThemeStore } from '../store/themeStore';
import { GroupPickerDialog } from './GroupPickerDialog';
import { INSERT_COMMANDS, SLASH_COMMANDS, registerSlashUiHandler } from '../tiptap/slashCommands';
import { DIAGRAMS_SETTLE_MS } from '../store/diagramSources';
import { useDocumentStore } from '../store/documentStore';
import { usePageStore } from '../store/pageStore';
import type { Shape } from '../shapes/Shape';
import { installFakeVisualViewport, removeFakeVisualViewport } from '../test/fakeVisualViewport';

const group = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, type: 'group', x: 0, y: 0, rotation: 0, opacity: 1, locked: false, visible: true, childIds: ['a', 'b'], ...extra }) as unknown as Shape;
const rect = (id: string) =>
  ({ id, type: 'rectangle', x: 0, y: 0, width: 10, height: 10, rotation: 0, opacity: 1, locked: false, visible: true }) as unknown as Shape;

function fakeEditor() {
  const insertEmbeddedGroup = vi.fn();
  const chain = {
    focus: () => chain,
    insertEmbeddedGroup: (attrs: unknown) => {
      insertEmbeddedGroup(attrs);
      return chain;
    },
    run: () => true,
  };
  return { editor: { chain: () => chain } as unknown as Editor, insertEmbeddedGroup };
}

const options = () => screen.queryAllByRole('option').map((option) => option.textContent);
const search = () => screen.getByRole('combobox', { name: 'Search groups' });
const highlighted = () => {
  const [option, ...others] = screen.getAllByRole('option', { selected: true });
  expect(others).toHaveLength(0);
  // What a screen reader is told is highlighted.
  expect(search().getAttribute('aria-activedescendant')).toBe(option!.id);
  return option!.textContent;
};

beforeEach(() => {
  usePageStore.setState({ pages: {}, pageOrder: [], activePageId: null });
  useDocumentStore.setState({
    shapes: {
      g1: group('g1', { name: 'Login flow', layerColor: '#3366ff' }),
      g2: group('g2', { label: 'Data model' }),
      g3: group('g3'),
      r1: rect('r1'),
    },
    shapeOrder: ['g1', 'r1', 'g2', 'g3'],
  });
});

afterEach(() => {
  cleanup();
  removeFakeVisualViewport();
});

describe('the diagram picker', () => {
  it('draws its preview for the app’s theme, though the page behind it is paper', async () => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:1', revokeObjectURL: () => {} }));
    useThemeStore.setState({ resolvedTheme: 'dark' });
    useDocumentStore.setState({ shapes: { a: rect('a'), g: group('g', { childIds: ['a'] }) }, shapeOrder: ['g'] });
    render(<GroupPickerDialog editor={fakeEditor().editor} onClose={vi.fn()} />);
    await vi.waitFor(() => expect(h.draw).toHaveBeenCalled());
    expect(h.draw.mock.lastCall![1].autoInk).toBe('white');
    useThemeStore.setState({ resolvedTheme: 'light' });
    vi.unstubAllGlobals();
  });

  it('lists the diagram’s groups by name, searches them, and inserts the one chosen', () => {
    const { editor, insertEmbeddedGroup } = fakeEditor();
    const onClose = vi.fn();
    render(<GroupPickerDialog editor={editor} onClose={onClose} />);
    expect(options()).toEqual(['Login flow', 'Data model', 'Group (2 items)']);
    fireEvent.change(search(), { target: { value: 'data' } });
    expect(options()).toEqual(['Data model']);
    fireEvent.click(screen.getByRole('option'));
    expect(insertEmbeddedGroup).toHaveBeenCalledWith({ groupId: 'g2', groupName: 'Data model' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('is worked from the keyboard: the arrows move, Enter inserts', () => {
    const { editor, insertEmbeddedGroup } = fakeEditor();
    render(<GroupPickerDialog editor={editor} onClose={() => {}} />);
    const press = (key: string) => fireEvent.keyDown(search(), { key });
    expect(highlighted()).toBe('Login flow');
    press('ArrowUp');
    expect(highlighted()).toBe('Login flow');
    for (let i = 0; i < 4; i++) press('ArrowDown');
    expect(highlighted()).toBe('Group (2 items)');
    press('ArrowUp');
    expect(highlighted()).toBe('Data model');

    // A new search starts from its first match.
    fireEvent.change(search(), { target: { value: 'o' } });
    expect(highlighted()).toBe('Login flow');
    press('Enter');
    expect(insertEmbeddedGroup.mock.calls).toEqual([[{ groupId: 'g1', groupName: 'Login flow' }]]);
  });

  it('does nothing for Enter with no match, or in the middle of composing a word', () => {
    const { editor, insertEmbeddedGroup } = fakeEditor();
    render(<GroupPickerDialog editor={editor} onClose={() => {}} />);
    fireEvent.keyDown(search(), { key: 'Enter', isComposing: true });
    fireEvent.change(search(), { target: { value: 'nothing like it' } });
    fireEvent.keyDown(search(), { key: 'Enter' });
    expect(screen.getByText('No matching groups.')).toBeTruthy();
    expect(insertEmbeddedGroup).not.toHaveBeenCalled();
  });

  it('lists the groups of every canvas page, with the page’s name to tell them by', () => {
    const page = (id: string, name: string, shapes: Shape[]) =>
      ({ id, name, shapes: Object.fromEntries(shapes.map((s) => [s.id, s])), shapeOrder: shapes.map((s) => s.id), createdAt: 0, modifiedAt: 0 });
    usePageStore.setState({
      pages: { p1: page('p1', 'Canvas', []), p2: page('p2', 'Payments', [group('g4', { name: 'Refunds' })]) },
      pageOrder: ['p1', 'p2'],
      activePageId: 'p1',
    });
    render(<GroupPickerDialog editor={fakeEditor().editor} onClose={() => {}} />);
    expect(options()).toEqual(['Login flowDiagram 1', 'Data modelDiagram 1', 'Group (2 items)Diagram 1', 'RefundsPayments']);
    fireEvent.change(search(), { target: { value: 'pay' } });
    expect(options()).toEqual(['RefundsPayments']);
  });

  it('follows the canvas while it’s open', () => {
    vi.useFakeTimers();
    render(<GroupPickerDialog editor={fakeEditor().editor} onClose={() => {}} />);
    act(() => useDocumentStore.getState().updateShape('g3', { name: 'Named by someone else' } as Partial<Shape>));
    act(() => vi.advanceTimersByTime(DIAGRAMS_SETTLE_MS));
    expect(options()).toContain('Named by someone else');
    vi.useRealTimers();
  });

  it('says how to make a group when the diagram has none', () => {
    useDocumentStore.setState({ shapes: { r1: rect('r1') }, shapeOrder: ['r1'] });
    render(<GroupPickerDialog editor={fakeEditor().editor} onClose={() => {}} />);
    expect(screen.getByText(/has no groups yet/)).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('closes for a press on its backdrop', () => {
    const onClose = vi.fn();
    render(<GroupPickerDialog editor={fakeEditor().editor} onClose={onClose} />);
    const backdrop = document.querySelector('.group-picker-overlay')!;
    fireEvent.pointerDown(backdrop);
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape and gives focus back to what opened it', () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    function Host() {
      const [open, setOpen] = useState(true);
      return open ? <GroupPickerDialog editor={fakeEditor().editor} onClose={() => setOpen(false)} /> : null;
    }
    render(<Host />);
    expect(document.activeElement).toBe(search());

    fireEvent.keyDown(search(), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('is modal, and with no search field its close button takes focus', () => {
    useDocumentStore.setState({ shapes: { r1: rect('r1') }, shapeOrder: ['r1'] });
    render(<GroupPickerDialog editor={fakeEditor().editor} onClose={() => {}} />);
    expect(screen.getByRole('dialog').getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));
  });

  it('sits in what an on-screen keyboard leaves visible, and fills the screen again after', () => {
    const vv = installFakeVisualViewport();
    render(<GroupPickerDialog editor={fakeEditor().editor} onClose={() => {}} />);
    const overlay = document.querySelector('.group-picker-overlay') as HTMLElement;
    expect(overlay.style.height).toBe('');

    act(() => vv.update({ height: window.innerHeight - 300 }));
    expect(overlay.style.top).toBe('0px');
    expect(overlay.style.height).toBe(`${window.innerHeight - 300}px`);

    act(() => vv.update({ height: window.innerHeight }));
    expect(overlay.style.height).toBe('');
  });
});

describe('Diagram in the catalogue', () => {
  it('is something "/" and the ribbon’s Insert tab insert, and it opens the picker', () => {
    const command = SLASH_COMMANDS.find((c) => c.id === 'group')!;
    expect(INSERT_COMMANDS).toContain(command);
    const open = vi.fn();
    const unregister = registerSlashUiHandler('group', open);
    try {
      command.run({} as Editor);
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
    }
  });
});
