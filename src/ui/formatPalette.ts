/**
 * The format catalogue's palette surface (DSK-255): the tools marked for the
 * palette become commands, run on the prose editor on screen. The keys stay
 * the editor's (`shortcut` is display only), so nothing here dispatches twice.
 *
 * The commands are always listed, so the shortcut panel shows Mod+B and the
 * rest; each runs only while an editable prose editor is the surface in use:
 * the one on screen, or the last worked in when both are.
 */
import type { Editor } from '@tiptap/core';
import { registerCommandSource, type Command } from '../engine/CommandRegistry';
import { formatCombo } from '../engine/keybindings';
import { currentView, readScreenInputs } from './pages/pagesOnScreen';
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

/**
 * The editor a format command acts on: editable, and the writing view the
 * surface in use, as the status bar reads it (on screen; the last worked in
 * when both are; the layout's main one before any). Never hidden prose.
 */
function formatTarget(): Editor | null {
  const editor = getActiveProseEditor();
  if (!editor || !editor.isEditable) return null;
  return currentView(readScreenInputs()) === 'prose' ? editor : null;
}

/** The palette's format commands. */
export function formatPaletteCommands(): Command[] {
  return paletteEntries().map((entry) => ({
    id: `format.${entry.id}`,
    label: labelOn(entry, 'palette'),
    category: 'Editing',
    // The writing editor's: the shortcuts overlay lists it while the text is on screen.
    scope: 'prose',
    ...(entry.shortcut ? { shortcut: formatCombo(entry.shortcut) } : {}),
    icon: entry.icon,
    surfaces: ['palette'],
    edits: true,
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
