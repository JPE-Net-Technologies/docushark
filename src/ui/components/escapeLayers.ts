/**
 * Escape and the layers above a surface (DSK-93). The app's selects and menus
 * portal their list to the body, so a key pressed in an open one also reaches
 * the dialog, modal or fly-out the select sits in, whose own Escape handler
 * then closed it along with the menu: one Escape lost the whole surface. A
 * native <select> kept its Escape to itself, and the app's own select must too.
 *
 * True when a menu or list that isn't part of `root` is open above it (pass
 * null when the surface holds no menus of its own): the Escape was pressed in
 * it, or it has only just opened and doesn't hold focus yet. The menu closes
 * itself, and the surface under it should stay.
 */
export function isEscapeForMenuAbove(event: KeyboardEvent, root: Element | null): boolean {
  const above = (element: Element | null | undefined): boolean => !!element && !(root && root.contains(element));
  const target = event.target instanceof Element ? event.target : null;
  if (above(target?.closest('[role="menu"], [role="listbox"]'))) return true;
  return [...document.querySelectorAll('[role="menu"][data-state="open"]')].some(above);
}

/**
 * True while one of the app's menus or lists is open (DSK-93). They portal to
 * the body, so the press that dismisses one also lands on whatever is under it:
 * a dialog's backdrop, or a panel that closes on a press outside it. A native
 * <select>'s popup kept that press to itself. Read it at pointerdown, before the
 * menu's own outside-press handling (on the document) closes it.
 */
export function isMenuOpen(): boolean {
  return document.querySelector('[role="menu"][data-state="open"]') !== null;
}
