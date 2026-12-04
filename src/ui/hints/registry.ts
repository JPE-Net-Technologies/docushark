/**
 * The onboarding hints (DSK-22): what each one says. Adding a hint is one
 * entry here, its id in `HintId`, and a trigger (`useHintTriggers`). Keys are
 * spelled as the command registry spells them, so a hint names the real
 * shortcut on this platform.
 */
import { commandShortcut } from '../../engine/CommandRegistry';
import { formatCombo } from '../../engine/keybindings';
import type { HintId } from '../../store/hintStore';
import { LAYOUT_LABELS } from '../layout/modes';
import { currentPinTarget, pinFlyout } from './flyoutUse';

export interface HintDefinition {
  title: string;
  /** The text, read when it shows (shortcuts are spelled for the platform). */
  message: () => string;
  /** A thing to do about it, beside the dismiss button (the pin suggestion's Pin it). */
  action?: { label: string; run: () => void };
  /** The dismiss button's word, when not "Got it". */
  dismissLabel?: string;
}

/** The hints with fixed words. */
export type FixedHintId = Exclude<HintId, `flyout-pin:${string}`>;

export const HINTS: Record<FixedHintId, HintDefinition> = {
  'controls-intro': {
    title: 'Getting around the canvas',
    message: () =>
      `Scroll to move around, and ${formatCombo('Mod+Scroll')} to zoom. ` +
      `Drag across empty canvas to select. Press ${commandShortcut('view.shortcuts') ?? '?'} for every shortcut.`,
  },
  'flyout-panels': {
    title: 'Panels at the edges',
    message: () => 'The rails at the edges of the canvas open their panels. Pin a panel to keep it open.',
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

/**
 * What a hint says and offers. The pin suggestion (DSK-40) names the panel and
 * the layout it was used in, and its Pin it pins the panel there.
 */
export function hintDefinition(id: HintId): HintDefinition {
  if (id.startsWith('flyout-pin:')) {
    const target = currentPinTarget();
    const label = target?.label ?? 'this panel';
    const layout = target ? `your ${LAYOUT_LABELS[target.mode]} layout` : 'this layout';
    return {
      title: `Pin ${label} to ${layout}?`,
      message: () => 'Pinned, it stays open beside the canvas in this layout. The unpin button in its header puts it back.',
      action: {
        label: 'Pin it',
        run: () => {
          if (target) pinFlyout(target.mode, target.panel);
        },
      },
      dismissLabel: 'Dismiss',
    };
  }
  return HINTS[id as FixedHintId];
}
