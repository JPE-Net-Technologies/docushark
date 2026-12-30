import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { installFakeVisualViewport, removeFakeVisualViewport } from '../../test/fakeVisualViewport';
import { ConfirmDialogHost } from './ConfirmDialog';
import { confirmDialog, useConfirmStore } from './confirmStore';

describe('ConfirmDialogHost', () => {
  beforeEach(() => {
    cleanup();
    useConfirmStore.setState({ current: null, queue: [] });
  });

  it('renders nothing when idle', () => {
    const { container } = render(<ConfirmDialogHost />);
    expect(container.firstChild).toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('shows the active prompt (title, message, details) and resolves true on confirm', async () => {
    render(<ConfirmDialogHost />);
    const p = confirmDialog({
      title: 'Delete 3 documents?',
      message: 'They’ll be moved to Trash.',
      details: 'Cloud documents are removed from the workspace.',
      confirmLabel: 'Delete',
      danger: true,
    });

    expect(await screen.findByText('Delete 3 documents?')).toBeTruthy();
    expect(screen.getByText('They’ll be moved to Trash.')).toBeTruthy();
    expect(screen.getByText('Cloud documents are removed from the workspace.')).toBeTruthy();
    // A screen reader reads all of it.
    const describedBy = screen.getByRole('alertdialog').getAttribute('aria-describedby')!.split(' ');
    expect(describedBy.map((id) => document.getElementById(id)?.textContent)).toEqual([
      'They’ll be moved to Trash.',
      'Cloud documents are removed from the workspace.',
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await expect(p).resolves.toBe(true);
  });

  it('resolves false on Cancel', async () => {
    render(<ConfirmDialogHost />);
    const p = confirmDialog({ title: 'Question?' });
    await screen.findByText('Question?');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await expect(p).resolves.toBe(false);
  });

  it('resolves false on Escape', async () => {
    render(<ConfirmDialogHost />);
    const p = confirmDialog({ title: 'Escape me' });
    await screen.findByText('Escape me');

    fireEvent.keyDown(document, { key: 'Escape' });
    await expect(p).resolves.toBe(false);
  });

  it('uses the default labels when none are given', async () => {
    render(<ConfirmDialogHost />);
    void confirmDialog({ title: 'Defaults' });
    await screen.findByText('Defaults');

    expect(screen.getByRole('button', { name: 'Confirm' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
  });
});

describe('ConfirmDialogHost with an on-screen keyboard (DSK-206)', () => {
  beforeEach(() => {
    cleanup();
    useConfirmStore.setState({ current: null, queue: [] });
  });
  afterEach(() => removeFakeVisualViewport());

  it('sits in what the keyboard leaves visible, so its buttons can be tapped', async () => {
    const vv = installFakeVisualViewport();
    render(<ConfirmDialogHost />);
    const p = confirmDialog({ title: 'Delete the page?', confirmLabel: 'Delete', danger: true });
    await screen.findByRole('alertdialog');
    const overlay = document.querySelector('.confirm-overlay') as HTMLElement;

    act(() => vv.update({ height: window.innerHeight - 300 }));
    expect(overlay.style.height).toBe(`${window.innerHeight - 300}px`);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await expect(p).resolves.toBe(false);
  });
});
