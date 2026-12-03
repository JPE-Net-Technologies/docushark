/**
 * The keyboard shortcuts overlay's contents (DSK-22): every command with a
 * shortcut, grouped by category, for what's on screen. App-wide shortcuts
 * always show; the canvas's while the canvas is on screen, the writing
 * editor's while the text is. Read from the command registry, the one source
 * the palette and the tooltips use too, so the list can't drift from the real
 * bindings.
 */
import type { Command } from '../../engine/CommandRegistry';
import type { ShortcutCategory } from '../../engine/KeyboardShortcuts';
import type { EditingSurface } from '../layout/types';

export interface ShortcutRow {
  id: string;
  label: string;
  /** The shortcut as the user should read it ("Ctrl+K", "⌘K"). */
  shortcut: string;
}

export interface ShortcutGroup {
  category: ShortcutCategory;
  rows: ShortcutRow[];
}

/** The order the groups are shown in: the everyday ones first. */
export const SHORTCUT_CATEGORY_ORDER: ShortcutCategory[] = ['Tools', 'Editing', 'Navigation', 'View', 'File', 'Share'];

/** The groups to show for the surfaces on screen; a group with nothing in it is left out. */
export function shortcutGroups(commands: readonly Command[], shown: Record<EditingSurface, boolean>): ShortcutGroup[] {
  const onScreen = (c: Command) => {
    const scope = c.scope ?? 'global';
    return scope === 'global' || shown[scope];
  };
  const rows = new Map<ShortcutCategory, ShortcutRow[]>();
  for (const c of commands) {
    if (!c.shortcut || !onScreen(c)) continue;
    const list = rows.get(c.category) ?? [];
    list.push({ id: c.id, label: c.label, shortcut: c.shortcut });
    rows.set(c.category, list);
  }
  return SHORTCUT_CATEGORY_ORDER.filter((category) => rows.has(category)).map((category) => ({
    category,
    rows: rows.get(category)!,
  }));
}
