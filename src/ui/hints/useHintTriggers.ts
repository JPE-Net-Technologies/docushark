/**
 * When the onboarding hints show (DSK-22). Mounted once, in the editor:
 *
 * - `controls-intro`: the canvas on screen for 3 seconds, the first time;
 * - `command-palette`: 5 minutes in, unless the palette was opened (which
 *   dismisses it: you know it already);
 * - `style-profiles`: the first time shapes are selected;
 * - `flyout-panels`: the first time a fly-out panel's rail shows
 *   (`FlyoutPanel` asks).
 *
 * The store shows one at a time, and none once dismissed or turned off. The
 * first two speak of a mouse and a keyboard, so a touch screen without a fine
 * pointer doesn't get them.
 */
import { useEffect } from 'react';
import { useHintStore } from '../../store/hintStore';
import { useSessionStore } from '../../store/sessionStore';
import { useScreenInputs, viewsShown } from '../pages/pagesOnScreen';
import { device } from '../../platform/device';

export const CONTROLS_HINT_DELAY_MS = 3000;
export const PALETTE_HINT_DELAY_MS = 5 * 60 * 1000;

/** The event the command palette's toggle sends (App opens the palette on it). */
const PALETTE_EVENT = 'docushark:toggle-command-palette';

export function useHintTriggers(): void {
  const canvasShown = viewsShown(useScreenInputs()).canvas;

  // The canvas, on screen for a moment.
  useEffect(() => {
    if (!canvasShown || device.isTouch()) return undefined;
    const timer = setTimeout(() => useHintStore.getState().showHint('controls-intro'), CONTROLS_HINT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [canvasShown]);

  // The palette, after a while without it.
  useEffect(() => {
    if (device.isTouch()) return undefined;
    const opened = () => useHintStore.getState().dismiss('command-palette');
    window.addEventListener(PALETTE_EVENT, opened);
    const timer = setTimeout(() => useHintStore.getState().showHint('command-palette'), PALETTE_HINT_DELAY_MS);
    return () => {
      window.removeEventListener(PALETTE_EVENT, opened);
      clearTimeout(timer);
    };
  }, []);

  // Style profiles, at the first selection.
  useEffect(
    () =>
      useSessionStore.subscribe((state, previous) => {
        if (state.selectedIds.size > 0 && previous.selectedIds.size === 0) {
          useHintStore.getState().showHint('style-profiles');
        }
      }),
    [],
  );
}
