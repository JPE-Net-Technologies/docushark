/**
 * Give focus back to what opened a dialog when the dialog closes (DSK-273).
 *
 * Without it, closing a dialog leaves focus on the page's body: a keyboard or
 * screen-reader user is put back at the top of the document, behind any dialog
 * still open underneath (a confirmation over the version history panel), and
 * has to find their place again.
 */

import { useEffect, useState } from 'react';

/** What has focus now, if it's an element that can take it back. */
function focusedElement(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const active = document.activeElement;
  return active instanceof HTMLElement && active !== document.body ? active : null;
}

/**
 * Call at the top of a dialog component. The opener is read during the first
 * render, before anything inside the dialog takes focus (an `autoFocus` field
 * takes it as the dialog mounts, before any effect runs). On close, focus goes
 * back to it only when the dialog's closing lost it, so nothing that has since
 * taken focus on purpose loses it, and only while the opener is still on the
 * page.
 */
export function useReturnFocus(): void {
  const [opener] = useState(focusedElement);
  useEffect(
    () => () => {
      if (!opener?.isConnected) return;
      const active = document.activeElement;
      if (active && active !== document.body && active.isConnected) return;
      opener.focus();
    },
    [opener],
  );
}
