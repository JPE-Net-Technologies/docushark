/**
 * MobileSheet's bottom placement (DSK-196): an action sheet that a swipe down
 * on its header dismisses, and that a tap's jitter doesn't.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, cleanup } from '@testing-library/react';
import { MobileSheet } from './MobileSheet';
import { ConfirmDialogHost } from '../confirm/ConfirmDialog';
import { promptDialog, useConfirmStore } from '../confirm/confirmStore';

function renderSheet(onClose = vi.fn(), onBack?: () => void) {
  render(
    <MobileSheet placement="bottom" title="Specs" subtitle="Collection" onClose={onClose} onBack={onBack}>
      <button type="button">Rename…</button>
    </MobileSheet>,
  );
  const header = document.querySelector('.mobile-sheet-header--bottom') as HTMLElement;
  return { onClose, header };
}

function drag(target: HTMLElement, fromY: number, toY: number) {
  fireEvent.pointerDown(target, { pointerId: 1, clientY: fromY, button: 0, pointerType: 'touch' });
  fireEvent.pointerMove(target, { pointerId: 1, clientY: toY, pointerType: 'touch' });
  fireEvent.pointerUp(target, { pointerId: 1, clientY: toY, pointerType: 'touch' });
}

describe('MobileSheet — bottom placement (DSK-196)', () => {
  beforeEach(() => cleanup());

  it('is a labelled modal dialog that takes focus', () => {
    renderSheet();
    const dialog = screen.getByRole('dialog', { name: 'Specs' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(dialog);
    expect(screen.getByText('Collection')).toBeTruthy();
  });

  it('dismisses on a swipe down the header', () => {
    const { onClose, header } = renderSheet();
    drag(header, 100, 220);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('snaps back from a short drag instead of dismissing', () => {
    const { onClose, header } = renderSheet();
    drag(header, 100, 108);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Specs' }).style.transform).toBe('');
  });

  it('ignores an upward drag', () => {
    const { onClose, header } = renderSheet();
    drag(header, 300, 120);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('leaves the header’s buttons their own taps', () => {
    const onBack = vi.fn();
    const { onClose } = renderSheet(vi.fn(), onBack);
    const back = screen.getByRole('button', { name: 'Back' });
    drag(back, 100, 220);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(back);
    expect(onBack).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes from the scrim and Escape', () => {
    const { onClose } = renderSheet();
    fireEvent.click(document.querySelector('.mobile-sheet-scrim') as Element);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

/**
 * Pages (DSK-261) is a bottom sheet that stays open while you work in it: the
 * Rename dialog, a delete's Undo and the menus it opens must show over it, and
 * Escape must close only what's on top.
 */
describe('MobileSheet — stacking (DSK-261)', () => {
  beforeEach(() => {
    cleanup();
    useConfirmStore.setState({ current: null, queue: [] });
  });

  const layerOf = (title: string) => screen.getByRole('dialog', { name: title }).closest('.mobile-sheet-layer');

  it('puts a surface sheet under dialogs and toasts, and a menu sheet on the menu layer', () => {
    render(
      <>
        <MobileSheet placement="bottom" title="Pages" layer="surface" onClose={vi.fn()}>
          <p>Pages</p>
        </MobileSheet>
        <MobileSheet placement="bottom" title="Page 1" onClose={vi.fn()}>
          <p>Menu</p>
        </MobileSheet>
      </>,
    );
    expect(layerOf('Pages')?.classList.contains('mobile-sheet-layer--surface')).toBe(true);
    expect(layerOf('Page 1')?.classList.contains('mobile-sheet-layer--surface')).toBe(false);
  });

  it('closes only the newest open sheet on Escape', () => {
    const closePages = vi.fn();
    const closeMenu = vi.fn();
    const sheets = (withMenu: boolean) => (
      <>
        <MobileSheet placement="bottom" title="Pages" layer="surface" onClose={closePages}>
          <p>Pages</p>
        </MobileSheet>
        {withMenu && (
          <MobileSheet placement="bottom" title="Page 1" onClose={closeMenu}>
            <p>Menu</p>
          </MobileSheet>
        )}
      </>
    );
    const { rerender } = render(sheets(true));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(closeMenu).toHaveBeenCalledTimes(1);
    expect(closePages).not.toHaveBeenCalled();

    rerender(sheets(false));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(closePages).toHaveBeenCalledTimes(1);
  });

  it('keeps its place on top when the page re-renders it with a new onClose', () => {
    const closeMenu = vi.fn();
    const closePages = vi.fn();
    const sheets = (pagesClose: () => void) => (
      <>
        <MobileSheet placement="bottom" title="Pages" layer="surface" onClose={pagesClose}>
          <p>Pages</p>
        </MobileSheet>
        <MobileSheet placement="bottom" title="Page 1" onClose={closeMenu}>
          <p>Menu</p>
        </MobileSheet>
      </>
    );
    const { rerender } = render(sheets(() => closePages()));
    rerender(sheets(() => closePages()));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(closeMenu).toHaveBeenCalledTimes(1);
    expect(closePages).not.toHaveBeenCalled();
  });

  it('leaves the sheet open when Escape closes a dialog over it', async () => {
    const onClose = vi.fn();
    render(
      <>
        <MobileSheet placement="bottom" title="Pages" layer="surface" onClose={onClose}>
          <p>Pages</p>
        </MobileSheet>
        <ConfirmDialogHost />
      </>,
    );
    let answer: Promise<string | null> = Promise.resolve(null);
    act(() => {
      answer = promptDialog({ title: 'Rename page', initialValue: 'Page 1' });
    });
    const input = await screen.findByDisplayValue('Page 1');
    fireEvent.keyDown(input, { key: 'Escape' });
    await expect(answer).resolves.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
});

