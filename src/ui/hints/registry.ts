/**
 * The onboarding hints (DSK-22): what each one says. Adding a hint is one
 * entry here, its id in `HintId`, and a trigger (`useHintTriggers`). Keys are
 * spelled as the command registry spells them, so a hint names the real
 * shortcut on this platform.
 */
import { commandShortcut } from '../../engine/CommandRegistry';
import { formatCombo } from '../../engine/keybindings';
import type { HintId } from '../../store/hintStore';

export interface HintDefinition {
  title: string;
  /** The text, read when it shows (shortcuts are spelled for the platform). */
  message: () => string;
}

export const HINTS: Record<HintId, HintDefinition> = {
  'controls-intro': {
    title: 'Getting around the canvas',
    message: () =>
      `Scroll to move around, and ${formatCombo('Mod+Scroll')} to zoom. ` +
      `Drag across empty canvas to select. Press ${commandShortcut('view.shortcuts') ?? '?'} for every shortcut.`,
  },
  'flyout-panels': {
    title: 'Panels at the edges',
    message: () => 'Click a rail at the edge of the canvas to open its panel. Pin a panel to keep it open.',
  },
  'command-palette': {
    title: 'Find anything',
    message: () =>
      `Press ${commandShortcut('view.commandPalette') ?? formatCombo('Mod+K')} to find any command, page or document by name.`,
  },
  'style-profiles': {
    title: 'Style profiles',
    message: () => 'Give the selected shapes a saved look: open Style at the top of Properties and pick a profile.',
  },
};
