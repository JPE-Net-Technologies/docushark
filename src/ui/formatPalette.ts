/**
 * The format catalogue's palette surface (DSK-255): the tools marked for the
 * palette become commands, run on the prose editor on screen. The keys stay
 * the editor's (`shortcut` is display only), so nothing here dispatches twice.
 *
 * The commands are always listed, so the shortcut panel shows Mod+B and the
 * rest; each runs only while an editable prose editor is the surface in use.
 */
import type { Editor } from '@tiptap/core';
import { registerCommandSource, type Command } from '../engine/CommandRegistry';
import { formatCombo } from '../engine/keybindings';
import { useSessionStore } from '../store/sessionStore';
import { labelOn, paletteEntries } from './formatCatalogue';

let activeEditor: Editor | null = null;

/** The prose editor on screen, for commands run from outside it. Set by the panel that hosts it. */
export function setActiveProseEditor(editor: Editor | null): void {
  activeEditor = editor;
}

/** The prose editor on screen, or null. */
export function getActiveProseEditor(): Editor | null {
  return activeEditor && !activeEditor.isDestroyed ? activeEditor : null;
}

/** The editor a format command acts on: editable, and not while the canvas is the surface in use. */
function formatTarget(): Editor | null {
  const editor = getActiveProseEditor();
  if (!editor || !editor.isEditable) return null;
  return useSessionStore.getState().lastSurface === 'canvas' ? null : editor;
}

/** The palette's format commands. */
export function formatPaletteCommands(): Command[] {
  return paletteEntries().map((entry) => ({
    id: `format.${entry.id}`,
    label: labelOn(entry, 'palette'),
    category: 'Editing',
    ...(entry.shortcut ? { shortcut: formatCombo(entry.shortcut) } : {}),
    icon: entry.icon,
    surfaces: ['palette'],
    canExecute: () => formatTarget() !== null,
    execute: () => {
      const editor = formatTarget();
      if (!editor) return;
      // No palette tool opens a dialog (link is not offered here).
      entry.run(editor, { openLink: () => undefined });
      editor.commands.focus();
    },
  }));
}

registerCommandSource('format', formatPaletteCommands);
