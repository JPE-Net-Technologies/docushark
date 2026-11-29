/**
 * A dialog's backdrop (DSK-93): a press on it closes the dialog, unless the
 * press only dismissed an open list (a native select's popup kept that press
 * to itself), or it began inside the dialog. Real RichSelect.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useBackdropDismiss } from './useBackdropDismiss';
import { RichSelect } from './RichSelect';

afterEach(cleanup);

function Dialog({ onDismiss }: { onDismiss: () => void }) {
  const backdrop = useBackdropDismiss(onDismiss);
  return (
    <div data-testid="backdrop" {...backdrop}>
      <div role="dialog" aria-label="Export">
        <RichSelect
          label="Format"
          value="png"
          items={[
            { value: 'png', label: 'PNG' },
            { value: 'svg', label: 'SVG' },
          ]}
          onChange={() => {}}
        />
      </div>
    </div>
  );
}

const backdrop = () => screen.getByTestId('backdrop');
const press = (element: Element) => {
  fireEvent.pointerDown(element);
  fireEvent.mouseDown(element);
  fireEvent.click(element);
};
/** Radix puts the list's outside-press listener on the document a tick after it opens. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

describe('useBackdropDismiss', () => {
  it('dismisses for a press on the backdrop', () => {
    const onDismiss = vi.fn();
    render(<Dialog onDismiss={onDismiss} />);
    press(backdrop());
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('leaves the dialog open for a press that only dismisses an open list, and dismisses on the next', async () => {
    const onDismiss = vi.fn();
    render(<Dialog onDismiss={onDismiss} />);
    fireEvent.keyDown(screen.getByRole('button', { name: /^Format:/ }), { key: 'Enter' });
    await settle();
    expect(screen.getByRole('menu')).not.toBeNull();

    press(backdrop());
    await settle();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(onDismiss).not.toHaveBeenCalled();

    press(backdrop());
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('leaves the dialog open for a press that starts inside it and ends on the backdrop', () => {
    const onDismiss = vi.fn();
    render(<Dialog onDismiss={onDismiss} />);
    fireEvent.pointerDown(screen.getByRole('dialog'));
    fireEvent.click(backdrop());
    expect(onDismiss).not.toHaveBeenCalled();
  });
});
