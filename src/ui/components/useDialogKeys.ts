/**
 * Escape-to-close + Tab focus trap for a modal dialog (JP-456).
 *
 * This logic previously existed in three independent copies — `ConfirmDialog`
 * (selector `'button, input'`), `CloudSignInModal` (a wider selector, to cover
 * links and a `<details>` summary), and `FlyoutPanel` (a third selector, on
 * `window` rather than `document`) — each re-deriving first/last focusable and
 * the wrap-around. Meanwhile `DocumentPermissionsDialog` and
 * `VersionHistoryPanel` had **neither**: no Escape, no trap, backdrop click only.
 *
 * The selector here is the widest of the three, so a dialog containing links,
 * selects, or a disclosure traps correctly without each caller inventing its own.
 *
 * Used by `ModalShell`, `CloudSignInModal` and, since DSK-273, `ConfirmDialog`
 * and its prompt. `FlyoutPanel` still keeps its own copy.
 */

import { useEffect, useRef, type RefObject } from 'react';
import { isEscapeForMenuAbove } from './escapeLayers';

/**
 * Everything focusable a dialog body might realistically contain. Disabled
 * controls and `tabindex="-1"` are excluded — they are not tab stops, and
 * treating them as the first/last element would trap focus on an inert node.
 */
export const DIALOG_FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), ' +
  'textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

/** The dialogs open now, each over the one before it. */
const openDialogs: RefObject<HTMLElement>[] = [];
const isOnTop = (dialog: RefObject<HTMLElement>): boolean => openDialogs[openDialogs.length - 1] === dialog;
/** The last Escape a dialog closed on. That dialog may be gone before the next one sees the key. */
let answered: KeyboardEvent | null = null;

export interface DialogKeysOptions {
  /** Set false for a dialog that must be dismissed deliberately. Default true. */
  closeOnEscape?: boolean;
}

/**
 * Wire Escape + Tab cycling for the dialog rooted at `ref`.
 *
 * Listens on `document` in the **capture** phase so a dialog rendered over an
 * editor surface wins the key before a canvas/prose handler can swallow it.
 */
export function useDialogKeys(
  ref: RefObject<HTMLElement>,
  onClose: () => void,
  options: DialogKeysOptions = {},
): void {
  const closeOnEscape = options.closeOnEscape ?? true;
  const lastFocused = useRef<HTMLElement | null>(null);

  useEffect(() => {
    openDialogs.push(ref);
    const noteFocus = (e: FocusEvent): void => {
      if (e.target instanceof HTMLElement && ref.current?.contains(e.target)) lastFocused.current = e.target;
    };
    document.addEventListener('focusin', noteFocus);
    return () => {
      openDialogs.splice(openDialogs.indexOf(ref), 1);
      document.removeEventListener('focusin', noteFocus);
    };
  }, [ref]);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        if (!closeOnEscape) return;
        // A select's or menu's list open over the dialog takes its own Escape
        // (DSK-93). This runs in the capture phase, before the menu has.
        if (isEscapeForMenuAbove(e, ref.current)) return;
        // Only the dialog the key was pressed in closes (DSK-273): with a
        // confirmation open over this dialog, Escape is the confirmation's,
        // and closing both at once lost the dialog underneath.
        const target = e.target instanceof Element ? e.target : null;
        const owner = target?.closest('[role="dialog"], [role="alertdialog"]');
        const root = ref.current;
        if (owner && root && owner !== root && !root.contains(owner)) return;
        // Pressed in none of them, it's for the one on top.
        if (!owner && (!isOnTop(ref) || answered === e)) return;
        answered = e;
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== 'Tab') return;

      const focusables = ref.current?.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE);
      if (!focusables || focusables.length === 0) return;
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;

      // Nothing has the focus: the button that had it was disabled while it worked, or
      // went with what it did. Tab carries on from there; on its own the browser may go
      // on in the page behind the dialog.
      if (document.activeElement === document.body) {
        if (!isOnTop(ref)) return;
        e.preventDefault();
        const from = lastFocused.current;
        const onwards = from?.isConnected
          ? [...focusables].find(
              (el) => el === from || (from.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
            )
          : undefined;
        (onwards ?? first).focus();
        return;
      }

      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKey, true);
    return () => document.removeEventListener('keydown', handleKey, true);
  }, [ref, onClose, closeOnEscape]);
}
