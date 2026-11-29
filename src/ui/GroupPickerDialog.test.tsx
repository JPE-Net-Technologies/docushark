/**
 * Inserting a diagram group from "/" or the ribbon's Insert tab (DSK-206), so a
 * touch screen can: the right-click menu's Insert Group needs a right-click.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import type { Editor } from '@tiptap/core';
import { GroupPickerDialog } from './GroupPickerDialog';
import { INSERT_COMMANDS, SLASH_COMMANDS, registerSlashUiHandler } from '../tiptap/slashCommands';
import { useDocumentStore } from '../store/documentStore';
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

beforeEach(() => {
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

describe('the diagram group picker', () => {
  it('lists the diagram’s groups by name, searches them, and inserts the one chosen', () => {
    const { editor, insertEmbeddedGroup } = fakeEditor();
    const onClose = vi.fn();
    render(<GroupPickerDialog editor={editor} onClose={onClose} />);
    expect(screen.getAllByRole('button').map((b) => b.textContent).filter((t) => t !== '×')).toEqual([
      'Login flow',
      'Data model',
      'Group (2 items)',
    ]);
    fireEvent.change(screen.getByRole('textbox', { name: 'Search groups' }), { target: { value: 'data' } });
    expect(screen.getAllByRole('button').map((b) => b.textContent).filter((t) => t !== '×')).toEqual(['Data model']);
    fireEvent.click(screen.getByRole('button', { name: 'Data model' }));
    expect(insertEmbeddedGroup).toHaveBeenCalledWith({ groupId: 'g2', groupName: 'Data model' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('says how to make a group when the diagram has none', () => {
    useDocumentStore.setState({ shapes: { r1: rect('r1') }, shapeOrder: ['r1'] });
    render(<GroupPickerDialog editor={fakeEditor().editor} onClose={() => {}} />);
    expect(screen.getByText(/has no groups yet/)).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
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
    const search = screen.getByRole('textbox', { name: 'Search groups' });
    expect(document.activeElement).toBe(search);

    fireEvent.keyDown(search, { key: 'Escape' });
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

describe('Diagram group in the catalogue', () => {
  it('is something "/" and the ribbon’s Insert tab insert, and it opens the group picker', () => {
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
