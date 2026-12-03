/**
 * The keyboard shortcuts overlay (DSK-22): `?` (the "Keyboard shortcuts"
 * command) opens it and closes it again; Esc or a click closes it, Esc going no
 * further; focus goes back where it was.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ShortcutsOverlay, TOGGLE_SHORTCUTS_EVENT } from './ShortcutsOverlay';

const toggle = () => act(() => void window.dispatchEvent(new CustomEvent(TOGGLE_SHORTCUTS_EVENT)));
const dialog = () => screen.queryByRole('dialog', { name: 'Keyboard shortcuts' });

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

describe('the keyboard shortcuts overlay', () => {
  it('opens on the command, listing shortcuts by group, and closes on it again', () => {
    render(<ShortcutsOverlay />);
    expect(dialog()).toBeNull();
    toggle();
    expect(dialog()).not.toBeNull();
    expect(screen.getByRole('region', { name: 'View' })).not.toBeNull();
    expect(screen.getByText('Keyboard shortcuts', { selector: 'dt' })).not.toBeNull();
    toggle();
    expect(dialog()).toBeNull();
  });

  it('closes on Esc, which goes no further', () => {
    render(<ShortcutsOverlay />);
    toggle();
    let reached = 0;
    const later = () => (reached += 1);
    document.addEventListener('keydown', later);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    document.removeEventListener('keydown', later);
    expect(dialog()).toBeNull();
    expect(reached).toBe(0);
  });

  it('closes on a click', () => {
    render(<ShortcutsOverlay />);
    toggle();
    fireEvent.click(dialog()!);
    expect(dialog()).toBeNull();
  });

  it('takes focus while open and gives it back when it closes', () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    render(<ShortcutsOverlay />);
    toggle();
    expect(document.activeElement).toBe(dialog());
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(document.activeElement).toBe(opener);
  });
});
