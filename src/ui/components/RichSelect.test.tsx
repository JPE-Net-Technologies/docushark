/**
 * RichSelect, the app's own select (JP-149). Since DSK-93 it replaces every
 * native <select>, so it does what they did: headings over runs of options,
 * options that can't be chosen, a prompt, a name that carries the current
 * choice, and focus back on the trigger after a choice. Its menu portals to the
 * body, so it must also keep a fly-out open while it's in use.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { RichSelect, type RichSelectItem } from './RichSelect';

afterEach(cleanup);

const items: RichSelectItem<string>[] = [
  { value: 'tl', label: 'Top Left', group: 'Corners' },
  { value: 'tr', label: 'Top Right', group: 'Corners' },
  { value: 'top', label: 'Top Center', group: 'Edges' },
  { value: 'gone', label: 'Unavailable', group: 'Edges', disabled: true },
];
const trigger = () => screen.getByRole('button');
const open = () => fireEvent.keyDown(trigger(), { key: 'Enter' });
/** Radix hands focus back once its focus scope has unmounted, a tick later. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

describe('RichSelect', () => {
  it('is named with what it sets and the current choice, as a native select is read', () => {
    render(<RichSelect label="Position" value="tr" items={items} onChange={() => {}} />);
    expect(trigger().getAttribute('aria-label')).toBe('Position: Top Right');
    expect(trigger().textContent).toContain('Top Right');
  });

  it('shows its prompt when no option has the value', () => {
    render(<RichSelect label="Preset" value="" placeholder="Apply preset…" items={items} onChange={() => {}} />);
    expect(trigger().textContent).toContain('Apply preset…');
    expect(trigger().getAttribute('aria-label')).toBe('Preset: Apply preset…');
  });

  it('puts each run of options under its heading, with a line between runs', () => {
    render(<RichSelect label="Position" value="tl" items={items} onChange={() => {}} />);
    open();
    const menu = screen.getByRole('menu');
    expect([...menu.querySelectorAll('.rich-select-group')].map((h) => h.textContent)).toEqual(['Corners', 'Edges']);
    expect(menu.querySelectorAll('[role="separator"]')).toHaveLength(1);
  });

  it('lists an option that can’t be chosen without letting it be chosen', () => {
    const onChange = vi.fn();
    render(<RichSelect label="Position" value="tl" items={items} onChange={onChange} />);
    open();
    const unavailable = screen.getByRole('menuitemradio', { name: 'Unavailable' });
    expect(unavailable.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(unavailable);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('doesn’t open when disabled', () => {
    render(<RichSelect label="Position" value="tl" items={items} onChange={() => {}} disabled />);
    expect((trigger() as HTMLButtonElement).disabled).toBe(true);
    open();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('keeps a fly-out open while its menu is in use', () => {
    render(<RichSelect label="Position" value="tl" items={items} onChange={() => {}} />);
    open();
    expect(screen.getByRole('menu').closest('[data-flyout-keep-open]')).not.toBeNull();
  });

  it('gives focus back to the trigger after a choice, as a native select does', async () => {
    const onChange = vi.fn();
    render(<RichSelect label="Position" value="tl" items={items} onChange={onChange} />);
    trigger().focus();
    open();
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Top Center' }));
    await settle();
    expect(onChange).toHaveBeenCalledWith('top');
    expect(document.activeElement).toBe(trigger());
  });

  it('leaves focus where a choice put it (the ribbon puts it back in the editor)', async () => {
    const elsewhere = document.createElement('input');
    document.body.appendChild(elsewhere);
    try {
      render(<RichSelect label="Style" value="tl" items={items} onChange={() => elsewhere.focus()} />);
      open();
      fireEvent.click(screen.getByRole('menuitemradio', { name: 'Top Center' }));
      await settle();
      expect(document.activeElement).toBe(elsewhere);
    } finally {
      elsewhere.remove();
    }
  });
});
