/**
 * The ⋯ menu of a collection: a menu on a computer, and a sheet on a phone (DSK-196). Either way it can be used
 * from the keyboard, and the focus is back on its button when it closes, and when a dialog it opened does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';

const h = vi.hoisted(() => ({ mobile: false }));
vi.mock('../layout/useMobileAdaptation', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../layout/useMobileAdaptation')>();
  return { ...mod, readMobileActive: () => h.mobile };
});

import type { Collection } from '../../store/collectionStore';
import { ConfirmDialogHost } from '../confirm/ConfirmDialog';
import { promptDialog, useConfirmStore } from '../confirm/confirmStore';
import { CollectionActionsMenu } from './CollectionActionsMenu';

const specs = { id: 'c1', name: 'Specs', color: '#3b82f6' } as Collection;
const onRename = vi.fn();
const onDelete = vi.fn();
const onRecolor = vi.fn();

const button = () => screen.getByRole('button', { name: 'Collection actions' });
const show = (collection = specs) => {
  render(<><CollectionActionsMenu collection={collection} onRename={onRename} onDelete={onDelete} onRecolor={onRecolor} /><ConfirmDialogHost /></>);
  // A click with nothing behind it: the button pressed from the keyboard.
  fireEvent.click(button(), { detail: 0 });
};
const press = (...keys: string[]) => keys.forEach((key) => fireEvent.keyDown(document.activeElement!, { key }));
const focused = () => document.activeElement!.getAttribute('aria-label') ?? document.activeElement!.textContent;

beforeEach(() => {
  vi.clearAllMocks();
  useConfirmStore.setState({ current: null, queue: [] });
});
afterEach(cleanup);

describe.each([['on a computer', false], ['on a phone', true]])('%s', (_, mobile) => {
  beforeEach(() => void (h.mobile = mobile));

  it('names each colour, and checks the current one', () => {
    show();
    const colours = within(screen.getByRole('group', { name: 'Colour' })).getAllByRole('menuitemradio');
    expect(colours.map((c) => `${c.getAttribute('aria-label')}${c.getAttribute('aria-checked') === 'true' ? ' *' : ''}`)).toEqual(
      ['Red', 'Amber', 'Emerald', 'Blue *', 'Violet', 'Pink', 'No colour'],
    );
  });

  it('goes up and down with the arrow keys, and along the colours from the current one', () => {
    show();
    expect(focused()).toBe('Rename…');
    press('ArrowDown');
    expect(focused()).toBe('Blue');
    press('ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowRight');
    expect(focused()).toBe('Red');
    press('ArrowLeft');
    expect(focused()).toBe('No colour');
    press('ArrowDown');
    expect(focused()).toBe('Delete collection…');
    press('ArrowDown');
    expect(focused()).toBe('Rename…');
    press('ArrowUp', 'ArrowUp');
    expect(focused()).toBe('Blue');
    press('End');
    expect(focused()).toBe('Delete collection…');
    press('Home');
    expect(focused()).toBe('Rename…');
  });

  it('starts at the first colour when what it has isn’t one of them', () => {
    show({ ...specs, color: '#123456' });
    press('ArrowDown');
    expect(focused()).toBe('Red');
  });

  it('closes with Escape, and gives the focus back', () => {
    show();
    press('ArrowDown', 'Escape');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(button());
  });

  it.each([['Rename…', onRename], ['Delete collection…', onDelete]])('%s closes it before its dialog opens, which gives the focus back too', async (name, action) => {
    action.mockImplementation(() => {
      expect(document.activeElement).toBe(button());
      void promptDialog({ title: 'The next question' });
    });
    show();
    fireEvent.click(screen.getByRole('menuitem', { name }));
    expect(action).toHaveBeenCalledWith(specs);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(await screen.findByRole('textbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(document.activeElement).toBe(button());
  });

  it('recolours, and takes the colour away', () => {
    show();
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Pink' }));
    expect(onRecolor).toHaveBeenLastCalledWith(specs, '#ec4899');
    if (mobile) fireEvent.click(button(), { detail: 0 });
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'No colour' }));
    expect(onRecolor).toHaveBeenLastCalledWith(specs, undefined);
    // The menu stays, to try another; the sheet covers what's coloured.
    expect(screen.queryAllByRole('menu')).toHaveLength(mobile ? 0 : 1);
  });

  it('closes with a click elsewhere', async () => {
    show();
    if (mobile) fireEvent.click(document.querySelector('.mobile-sheet-scrim')!);
    else {
      await act(() => new Promise((done) => setTimeout(done, 0)));
      fireEvent.mouseDown(screen.getByRole('menuitemradio', { name: 'Pink' }));
      expect(screen.queryByRole('menu')).not.toBeNull();
      fireEvent.mouseDown(document.body);
    }
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

it('is a sheet named for the collection on a phone, and a menu beside its button on a computer', () => {
  h.mobile = true;
  show();
  expect(screen.getByRole('dialog', { name: 'Specs' })).toBeTruthy();
  cleanup();
  h.mobile = false;
  show();
  expect(screen.queryByRole('dialog')).toBeNull();
  // Out of the sidebar, which scrolls and would cut it off.
  expect(screen.getByRole('menu').parentElement).toBe(document.body);
});
