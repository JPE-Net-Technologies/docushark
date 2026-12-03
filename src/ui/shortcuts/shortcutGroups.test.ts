/**
 * The shortcuts overlay's contents (DSK-22): every shortcut for what's on
 * screen, by group, read from the command registry.
 */
import { describe, expect, it } from 'vitest';
import { getAllCommands, getPaletteCommands, findShortcutConflicts, dispatchKey } from '../../engine/CommandRegistry';
import { formatCombo } from '../../engine/keybindings';
import { shortcutGroups, SHORTCUT_CATEGORY_ORDER } from './shortcutGroups';
import '../formatPalette';

const ids = (shown: { canvas: boolean; prose: boolean }) =>
  shortcutGroups(getAllCommands(), shown).flatMap((g) => g.rows.map((r) => r.id));

describe('the shortcuts overlay contents', () => {
  it('lists the canvas tools only while the canvas is on screen, the writing ones only while the text is', () => {
    const canvasOnly = ids({ canvas: true, prose: false });
    expect(canvasOnly).toContain('tool.select');
    expect(canvasOnly.some((id) => id.startsWith('format.'))).toBe(false);
    const proseOnly = ids({ canvas: false, prose: true });
    expect(proseOnly).not.toContain('tool.select');
    expect(proseOnly.some((id) => id.startsWith('format.'))).toBe(true);
    const both = ids({ canvas: true, prose: true });
    expect(both).toContain('tool.select');
    expect(both.some((id) => id.startsWith('format.'))).toBe(true);
  });

  it('always lists the app-wide ones, itself and the palette among them', () => {
    for (const shown of [{ canvas: true, prose: false }, { canvas: false, prose: true }]) {
      expect(ids(shown)).toContain('view.shortcuts');
      expect(ids(shown)).toContain('view.commandPalette');
    }
  });

  it('groups them in order, each row with the shortcut as people read it', () => {
    const groups = shortcutGroups(getAllCommands(), { canvas: true, prose: true });
    const order = groups.map((g) => g.category);
    expect(order).toEqual(SHORTCUT_CATEGORY_ORDER.filter((c) => order.includes(c)));
    const help = groups.flatMap((g) => g.rows).find((r) => r.id === 'view.shortcuts')!;
    expect(help).toEqual({ id: 'view.shortcuts', label: 'Keyboard shortcuts', shortcut: '?' });
    // Nothing without a shortcut.
    expect(groups.every((g) => g.rows.every((r) => r.shortcut))).toBe(true);
    // Zooming takes Ctrl (or Cmd) with the wheel: the wheel alone pans.
    const rows = groups.flatMap((g) => g.rows);
    expect(rows.find((r) => r.id === 'ref.scroll')).toMatchObject({ label: 'Zoom at the pointer', shortcut: expect.stringMatching(/^(Ctrl\+|⌘)Scroll$/) });
    expect(rows.find((r) => r.id === 'ref.pan')!.label).toBe('Pan canvas (W, A, S, D, or scroll)');
  });
});

describe('the ? key', () => {
  const press = (init: KeyboardEventInit) => {
    let opened = 0;
    const count = () => (opened += 1);
    window.addEventListener('docushark:toggle-shortcuts', count);
    const handled = dispatchKey(new KeyboardEvent('keydown', init), 'global');
    window.removeEventListener('docushark:toggle-shortcuts', count);
    return { handled, opened };
  };

  it('opens the overlay on a US keyboard and on one where ? is elsewhere', () => {
    expect(press({ key: '?', code: 'Slash', shiftKey: true })).toEqual({ handled: true, opened: 1 });
    // German: Shift+ß.
    expect(press({ key: '?', code: 'Minus', shiftKey: true })).toEqual({ handled: true, opened: 1 });
  });

  it("doesn't while you're typing, or for a plain slash", () => {
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    expect(press({ key: '?', code: 'Slash', shiftKey: true }).opened).toBe(0);
    input.remove();
    expect(press({ key: '/', code: 'Slash' }).opened).toBe(0);
  });

  it('reads "?", is in the command palette, and takes no other binding\'s keys', () => {
    expect(formatCombo('Shift+? | Shift+/', false)).toBe('?');
    expect(formatCombo('Shift+? | Shift+/', true)).toBe('?');
    // Other shifted keys keep their Shift.
    expect(formatCombo('Shift+/', false)).toBe('Shift+/');
    expect(getPaletteCommands().some((c) => c.id === 'view.shortcuts')).toBe(true);
    expect(findShortcutConflicts()).toEqual([]);
  });
});
