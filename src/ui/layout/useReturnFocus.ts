/**
 * An overlay that takes focus gives it back when it closes (DSK-299).
 *
 * The command palette and the shape search focus their search field when they
 * open. Closing one removed that field, so focus fell to the page body. The
 * canvas hears its shortcuts (undo, delete, the tool keys) only while it has
 * focus (DSK-214), so after running a command from the palette, Ctrl+Z did
 * nothing until the user clicked the canvas.
 *
 * So the overlay notes what had focus when it opened, and gives focus back to
 * it when it closes:
 *
 * - **Only when nothing else has it.** If something took focus while the
 *   overlay was open, or as it closed, that stays.
 * - **The canvas when there's nothing to go back to.** If focus was on the
 *   page body, or the element that had it has gone, the canvas takes it when
 *   it's on screen, since that's where the shortcuts work.
 * - **Before a palette command runs.** The palette runs a command a frame
 *   after closing, so a command that opens a dialog or moves focus itself
 *   still gets the last word.
 */

import { useEffect, useInsertionEffect, useRef } from 'react';

import { focusCanvas, isRegionShown } from './focusRegions';

/** Note what has focus when `isOpen` turns true, and give it back when it turns false or the overlay unmounts. */
export function useReturnFocus(isOpen: boolean): void {
  const opener = useRef<Element | null>(null);

  // The note: an insertion effect runs, in the commit that opens the overlay,
  // before refs are attached and before `autoFocus` and every layout effect,
  // any of which may move focus into the overlay. A layout effect here would
  // run after its children's and could note the overlay's own field.
  useInsertionEffect(() => {
    if (isOpen) opener.current = document.activeElement;
  }, [isOpen]);

  // The return: a passive effect's cleanup, because it runs after the closing
  // commit, when React has already put focus back on an element that had it
  // before the commit and survived it. Earlier, React would undo the move.
  // After a key or a click, React runs it at the end of that commit, before
  // the next frame, where the palette runs the chosen command.
  useEffect(() => {
    if (!isOpen) return undefined;
    return () => {
      returnFocus(opener.current);
      opener.current = null;
    };
  }, [isOpen]);
}

/** Give focus back to `opener` (or, failing that, the canvas), unless something else holds it. */
export function returnFocus(opener: Element | null): void {
  const current = document.activeElement;
  if (current && current !== document.body) return;
  if (opener instanceof HTMLElement && opener !== document.body && opener.isConnected) {
    opener.focus({ preventScroll: true });
    if (document.activeElement === opener) return;
  }
  if (isRegionShown('canvas')) focusCanvas();
}
