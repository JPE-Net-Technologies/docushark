/**
 * A dialog with a confirmation over it (DSK-273): Escape closes only the dialog
 * it was pressed in, and focus goes back to what opened each one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import { useDialogKeys } from './useDialogKeys';
import { useReturnFocus } from './useReturnFocus';
import { ModalShell } from './ModalShell';
import { ConfirmDialogHost } from '../confirm/ConfirmDialog';
import { confirmDialog, useConfirmStore } from '../confirm/confirmStore';

beforeEach(() => {
  useConfirmStore.setState({ current: null, queue: [] });
});

afterEach(cleanup);

describe('useReturnFocus', () => {
  function Dialog({ field = false }: { field?: boolean }) {
    useReturnFocus();
    return <div role="dialog">{field ? <input aria-label="Field" autoFocus /> : <button>Inside</button>}</div>;
  }

  function Page({ open, field, opener = true }: { open: boolean; field?: boolean; opener?: boolean }) {
    return (
      <>
        {opener && <button>Opener</button>}
        <button>Elsewhere</button>
        {open && <Dialog field={field ?? false} />}
      </>
    );
  }

  it('gives focus back to what opened the dialog when it closes', () => {
    const { rerender } = render(<Page open={false} />);
    screen.getByText('Opener').focus();
    rerender(<Page open />);
    screen.getByText('Inside').focus();
    rerender(<Page open={false} />);
    expect(document.activeElement).toBe(screen.getByText('Opener'));
  });

  it('knows the opener even when a field inside takes focus as the dialog opens', () => {
    const { rerender } = render(<Page open={false} field />);
    screen.getByText('Opener').focus();
    rerender(<Page open field />);
    expect(document.activeElement).toBe(screen.getByLabelText('Field'));
    rerender(<Page open={false} field />);
    expect(document.activeElement).toBe(screen.getByText('Opener'));
  });

  it("doesn't take focus from something that has taken it since", () => {
    const { rerender } = render(<Page open={false} />);
    screen.getByText('Opener').focus();
    rerender(<Page open />);
    screen.getByText('Elsewhere').focus();
    rerender(<Page open={false} />);
    expect(document.activeElement).toBe(screen.getByText('Elsewhere'));
  });

  it('leaves focus alone when the opener has left the page', () => {
    const { rerender } = render(<Page open={false} />);
    screen.getByText('Opener').focus();
    rerender(<Page open />);
    screen.getByText('Inside').focus();
    rerender(<Page open opener={false} />);
    rerender(<Page open={false} opener={false} />);
    expect(document.activeElement).toBe(document.body);
  });
});

describe('useDialogKeys', () => {
  function Panel({ onClose }: { onClose: () => void }) {
    const ref = useRef<HTMLDivElement>(null);
    useDialogKeys(ref, onClose);
    return (
      <div ref={ref} role="dialog">
        <button>In the panel</button>
      </div>
    );
  }

  it('leaves Escape pressed in another dialog to that dialog', () => {
    const onClose = vi.fn();
    render(
      <>
        <Panel onClose={onClose} />
        <div role="alertdialog">
          <button>In the confirmation</button>
        </div>
      </>,
    );
    fireEvent.keyDown(screen.getByText('In the confirmation'), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByText('In the panel'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe('a confirmation over a dialog', () => {
  function Page() {
    const [open, setOpen] = useState(false);
    const [answer, setAnswer] = useState('');
    return (
      <>
        <button onClick={() => setOpen(true)}>Open history</button>
        {open && (
          <ModalShell title="History" onClose={() => setOpen(false)}>
            <button onClick={async () => setAnswer(String(await confirmDialog({ title: 'Restore this version?' })))}>
              Restore
            </button>
          </ModalShell>
        )}
        <ConfirmDialogHost />
        <output>{answer}</output>
      </>
    );
  }

  it('closes one at a time with Escape, giving focus back to what opened each', async () => {
    render(<Page />);
    const openHistory = screen.getByText('Open history');
    openHistory.focus();
    fireEvent.click(openHistory);
    expect(screen.getByRole('dialog', { name: 'History' })).toBeTruthy();

    const restore = screen.getByText('Restore');
    restore.focus();
    await act(async () => {
      fireEvent.click(restore);
    });
    const confirmation = await screen.findByRole('alertdialog');
    expect(confirmation.contains(document.activeElement)).toBe(true);

    await act(async () => {
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByText('false')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'History' })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByText('Restore'));

    await act(async () => {
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    });
    expect(screen.queryByRole('dialog', { name: 'History' })).toBeNull();
    expect(document.activeElement).toBe(openHistory);
  });
});
