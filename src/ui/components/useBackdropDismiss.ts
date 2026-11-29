import { useRef, type MouseEvent, type PointerEvent } from 'react';
import { isMenuOpen } from './escapeLayers';

/**
 * A dialog's backdrop (DSK-93). `onDismiss` runs for a press that starts and
 * ends on the backdrop itself, while no menu or list was open when it started.
 *
 * The app's selects portal their list to the body, so the press that dismissed
 * an open list also landed on the backdrop and closed the dialog under it,
 * losing an export's settings; a native <select>'s popup kept that press to
 * itself. A press that starts inside the dialog and ends on the backdrop (a text
 * selection dragged out, say) doesn't count either.
 *
 * Spread the result on the backdrop element. React handles the press before the
 * list's own outside-press listener on the document closes it, so the list is
 * still open when the press is read.
 */
export function useBackdropDismiss(onDismiss: () => void): {
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  onClick: (event: MouseEvent<HTMLElement>) => void;
} {
  const pressedHere = useRef(false);
  return {
    onPointerDown: (event) => {
      pressedHere.current = event.target === event.currentTarget && !isMenuOpen();
    },
    onClick: (event) => {
      const fromBackdrop = pressedHere.current;
      pressedHere.current = false;
      if (fromBackdrop && event.target === event.currentTarget) onDismiss();
    },
  };
}
