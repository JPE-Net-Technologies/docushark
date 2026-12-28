/**
 * The part of a viewer that scrolls takes the keyboard once it's there, so the
 * arrows and Page Down move through the file. Not when the keyboard has left
 * the file while it was loading: someone went back to their page to type.
 *
 * Call it in a layout effect. After a plain one the file could be on screen for
 * a moment with its keys doing nothing.
 *
 * F6 goes to the same part, which `focusRegions` finds by its class.
 */
export function takeKeyboard(scroller: HTMLElement | null): void {
  const file = scroller?.closest('.file-viewer-content');
  if (!file || file.contains(document.activeElement)) scroller?.focus({ preventScroll: true });
}
