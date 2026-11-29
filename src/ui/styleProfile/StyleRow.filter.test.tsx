/**
 * The style gallery's collection filter (DSK-93). Its list portals to the body,
 * so the gallery took a choice in it for a press outside and closed, and took
 * its Escape too. A native select kept both to itself. Real panel and stores.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';

vi.mock('../confirm/confirmStore', () => ({ confirmDialog: async () => true }));

import '../../shapes/Rectangle';
import { PropertyPanel } from '../PropertyPanel';
import { useDocumentStore } from '../../store/documentStore';
import { useSessionStore } from '../../store/sessionStore';
import { useCollectionStore } from '../../store/collectionStore';
import type { RectangleShape } from '../../shapes/Shape';

const gallery = () => screen.queryByRole('dialog', { name: 'Style profiles' });
const filter = () => within(gallery()!).getByRole('button', { name: /^Filter style profiles by collection:/ });
/** Radix puts the list's outside-press listener on the document a tick after it opens. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

beforeEach(() => {
  useDocumentStore.getState().clear();
  act(() => useSessionStore.getState().clearSelection());
  useCollectionStore.setState({
    collections: { c1: { id: 'c1', name: 'Brand', order: 0, createdAt: 0, scope: 'workspace' } },
    assignments: {},
  } as never);
  const shape: RectangleShape = {
    id: 'a', type: 'rectangle', x: 0, y: 0, width: 100, height: 50, rotation: 0, opacity: 1,
    locked: false, visible: true, fill: '#123456', stroke: '#654321', strokeWidth: 3, cornerRadius: 1,
  };
  useDocumentStore.getState().addShape(shape);
  act(() => useSessionStore.getState().select(['a']));
  render(<PropertyPanel />);
  fireEvent.click(screen.getByRole('button', { name: /^Style profile:/ }));
});

afterEach(cleanup);

async function openFilter(): Promise<HTMLElement> {
  fireEvent.keyDown(filter(), { key: 'Enter' });
  await settle();
  return screen.getByRole('menu');
}

describe('the collection filter in the style gallery', () => {
  it('takes a choice and leaves the gallery open', async () => {
    const option = within(await openFilter()).getByRole('menuitemradio', { name: 'Brand' });
    fireEvent.pointerDown(option);
    fireEvent.click(option);
    await settle();
    expect(gallery()).not.toBeNull();
    expect(filter().getAttribute('aria-label')).toMatch(/Brand$/);
  });

  it('takes its own Escape, and the gallery stays', async () => {
    const menu = await openFilter();
    fireEvent.keyDown(menu, { key: 'Escape' });
    await settle();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(gallery()).not.toBeNull();
  });

  it('stays open for a press in a picker it raised, which portals to the body', () => {
    const picker = document.createElement('div');
    picker.setAttribute('data-flyout-keep-open', '');
    document.body.appendChild(picker);
    try {
      fireEvent.pointerDown(picker);
      expect(gallery()).not.toBeNull();
    } finally {
      picker.remove();
    }
  });

  it('closes for a press outside, which leaves the gallery open; the next press closes it', async () => {
    await openFilter();
    fireEvent.pointerDown(document.body);
    await settle();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(gallery()).not.toBeNull();
    fireEvent.pointerDown(document.body);
    expect(gallery()).toBeNull();
  });
});
