/**
 * Escape and the layers above a surface (DSK-93): a select's list portals to
 * the body, so its Escape also reached the dialog or modal the select sits in,
 * which closed with it. The list takes its own Escape; the surface stays.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useRef } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { isEscapeForMenuAbove } from './escapeLayers';
import { useDialogKeys } from './useDialogKeys';
import { RichSelect } from './RichSelect';

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

const escapeAt = (target: Element) => {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
  Object.defineProperty(event, 'target', { value: target });
  return event;
};

describe('isEscapeForMenuAbove', () => {
  it('is true for an Escape pressed in a menu outside the surface', () => {
    document.body.innerHTML = '<div id="dialog"><button id="b"></button></div><div role="menu"><div id="item"></div></div>';
    const dialog = document.getElementById('dialog')!;
    expect(isEscapeForMenuAbove(escapeAt(document.getElementById('item')!), dialog)).toBe(true);
    expect(isEscapeForMenuAbove(escapeAt(document.getElementById('b')!), dialog)).toBe(false);
  });

  it('is false for a menu that is part of the surface itself', () => {
    document.body.innerHTML = '<div id="panel"><div role="menu"><div id="item"></div></div></div>';
    expect(isEscapeForMenuAbove(escapeAt(document.getElementById('item')!), document.getElementById('panel')!)).toBe(false);
  });

  it('is true while a menu above has just opened and doesn’t hold focus yet', () => {
    document.body.innerHTML = '<div id="dialog"><button id="b"></button></div><div role="menu" data-state="open"></div>';
    expect(isEscapeForMenuAbove(escapeAt(document.getElementById('b')!), document.getElementById('dialog')!)).toBe(true);
  });
});

function Dialog({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useDialogKeys(ref, onClose);
  return (
    <div ref={ref} role="dialog" aria-label="Settings">
      <RichSelect label="Dock" value="left" items={[{ value: 'left', label: 'Left' }, { value: 'right', label: 'Right' }]} onChange={() => {}} />
    </div>
  );
}

describe('a dialog with a select in it', () => {
  it('stays open when Escape closes the select’s list, and closes on the next one', async () => {
    const onClose = vi.fn();
    render(<Dialog onClose={onClose} />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Dock: Left' }), { key: 'Enter' });
    const menu = screen.getByRole('menu');
    fireEvent.keyDown(document.activeElement && menu.contains(document.activeElement) ? document.activeElement : menu, { key: 'Escape' });
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(screen.queryByRole('menu')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByRole('button', { name: 'Dock: Left' }), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
