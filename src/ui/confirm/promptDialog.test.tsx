import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { installFakeVisualViewport, removeFakeVisualViewport } from '../../test/fakeVisualViewport';
import { ConfirmDialogHost } from './ConfirmDialog';
import { promptDialog, confirmDialog, useConfirmStore } from './confirmStore';

describe('promptDialog', () => {
  beforeEach(() => {
    cleanup();
    useConfirmStore.setState({ current: null, queue: [] });
  });

  it('resolves the typed value on submit', async () => {
    render(<ConfirmDialogHost />);
    const p = promptDialog({ title: 'New collection', confirmLabel: 'Create' });

    const input = (await screen.findByRole('textbox')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '  Roadmap  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    // Trimmed.
    await expect(p).resolves.toBe('Roadmap');
  });

  it('pre-fills initialValue (rename) and resolves the edited value', async () => {
    render(<ConfirmDialogHost />);
    const p = promptDialog({ title: 'Rename collection', initialValue: 'Old name' });

    const input = (await screen.findByDisplayValue('Old name')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'New name' } });
    fireEvent.submit(input.closest('form')!);

    await expect(p).resolves.toBe('New name');
  });

  it('resolves null on Cancel', async () => {
    render(<ConfirmDialogHost />);
    const p = promptDialog({ title: 'New collection' });
    await screen.findByRole('textbox');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await expect(p).resolves.toBeNull();
  });

  it('resolves null on Escape', async () => {
    render(<ConfirmDialogHost />);
    const p = promptDialog({ title: 'New collection' });
    await screen.findByRole('textbox');

    fireEvent.keyDown(document, { key: 'Escape' });
    await expect(p).resolves.toBeNull();
  });

  it('disables confirm and does not resolve on empty/whitespace input', async () => {
    render(<ConfirmDialogHost />);
    promptDialog({ title: 'New collection', confirmLabel: 'Create' });
    const input = (await screen.findByRole('textbox')) as HTMLInputElement;

    // Empty initial value → confirm disabled.
    const create = screen.getByRole('button', { name: 'Create' }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);

    // Whitespace stays disabled.
    fireEvent.change(input, { target: { value: '   ' } });
    expect(create.disabled).toBe(true);
  });

  it('with a choice: resolves { value, choice } using the initial selection', async () => {
    render(<ConfirmDialogHost />);
    const p = promptDialog({
      title: 'New collection',
      confirmLabel: 'Create',
      choice: {
        label: 'Save in',
        initialValue: 'workspace',
        options: [
          { value: 'workspace', label: 'Workspace' },
          { value: 'local', label: 'This device' },
        ],
      },
    });

    const input = (await screen.findByRole('textbox')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Roadmap' } });
    // Default selection (workspace) is reflected on the radio.
    expect(screen.getByRole('radio', { name: 'Workspace' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await expect(p).resolves.toEqual({ value: 'Roadmap', choice: 'workspace' });
  });

  it('with a choice: picking a different option changes the resolved choice', async () => {
    render(<ConfirmDialogHost />);
    const p = promptDialog({
      title: 'New collection',
      confirmLabel: 'Create',
      choice: {
        initialValue: 'workspace',
        options: [
          { value: 'workspace', label: 'Workspace' },
          { value: 'local', label: 'This device' },
        ],
      },
    });

    const input = (await screen.findByRole('textbox')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Personal notes' } });
    fireEvent.click(screen.getByRole('radio', { name: 'This device' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await expect(p).resolves.toEqual({ value: 'Personal notes', choice: 'local' });
  });

  it('takes no more characters than it’s told, and any number otherwise', async () => {
    render(<ConfirmDialogHost />);
    void promptDialog({ title: 'New collection', maxLength: 120 });
    expect((await screen.findByRole<HTMLInputElement>('textbox')).maxLength).toBe(120);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    void promptDialog({ title: 'Something else' });
    expect((await screen.findByRole<HTMLInputElement>('textbox')).maxLength).toBe(-1);
  });

  it('with a choice: gives each option whole as a tooltip, since a name may be cut short', async () => {
    render(<ConfirmDialogHost />);
    const options = [{ value: 'workspace', label: 'Harbour Survey' }, { value: 'local', label: 'This device' }];
    void promptDialog({ title: 'New collection', choice: { initialValue: 'workspace', options } });
    await screen.findByRole('textbox');
    expect(screen.getAllByRole('radio').map((option) => option.title)).toEqual(['Harbour Survey', 'This device']);
  });

  it('with a choice: resolves null on cancel', async () => {
    render(<ConfirmDialogHost />);
    const p = promptDialog({
      title: 'New collection',
      choice: { initialValue: 'workspace', options: [{ value: 'workspace', label: 'Workspace' }] },
    });
    await screen.findByRole('textbox');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await expect(p).resolves.toBeNull();
  });

  it('queues behind a confirm dialog, then shows the prompt', async () => {
    render(<ConfirmDialogHost />);
    const c = confirmDialog({ title: 'First confirm' });
    promptDialog({ title: 'Second prompt' });

    // Only the first is visible.
    await screen.findByText('First confirm');
    expect(screen.queryByRole('textbox')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await expect(c).resolves.toBe(false);

    // Now the queued prompt surfaces (its title + text input).
    expect(await screen.findByText('Second prompt')).toBeTruthy();
    expect(screen.getByRole('textbox')).toBeTruthy();
  });
});

/**
 * DSK-206: on a phone the prompt is a sheet at the bottom of the screen, and its
 * field brings up the keyboard, which covered the whole sheet, Save included.
 * Renaming a page on a phone goes through this prompt.
 */
describe('promptDialog with an on-screen keyboard', () => {
  beforeEach(() => {
    cleanup();
    useConfirmStore.setState({ current: null, queue: [] });
  });
  afterEach(() => removeFakeVisualViewport());

  it('sits in what the keyboard leaves visible, and fills the screen again after', async () => {
    const vv = installFakeVisualViewport();
    render(<ConfirmDialogHost />);
    const p = promptDialog({ title: 'Rename page', initialValue: 'Overview', confirmLabel: 'Rename' });
    await screen.findByRole('textbox');
    const overlay = document.querySelector('.confirm-overlay') as HTMLElement;
    expect(overlay.style.height).toBe('');

    act(() => vv.update({ height: window.innerHeight - 330 }));
    expect(overlay.style.top).toBe('0px');
    expect(overlay.style.height).toBe(`${window.innerHeight - 330}px`);

    act(() => vv.update({ height: window.innerHeight }));
    expect(overlay.style.height).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await expect(p).resolves.toBeNull();
  });
});
